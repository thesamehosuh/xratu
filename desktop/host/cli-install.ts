import * as fs from 'node:fs';
import { isNewerVersion } from '../shared/updater-contracts';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

export interface DesktopRuntime { command: string; args: string[]; cwd?: string }
export interface CliInstallOptions {
    source: string;
    root: string;
    bin: string;
    version: string;
    runtime: DesktopRuntime;
    platform?: NodeJS.Platform;
}
interface Manifest { version: string; files: Record<string, string> }
const marker = '.xratu-managed.json';
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export function cliInstallPaths(home = os.homedir(), platform = process.platform, localAppData = process.env.LOCALAPPDATA) {
    const root = platform === 'win32' ? path.join(localAppData || path.join(home, 'AppData', 'Local'), 'Xratu', 'cli')
        : path.join(home, '.local', 'share', 'xratu-cli');
    return { root, bin: platform === 'win32' ? path.join(root, 'bin', 'xratu.cmd') : path.join(home, '.local', 'bin', 'xratu') };
}

/** Unwrap the installed Windows launcher without passing user arguments through cmd.exe. */
export function managedCliInvocation(binary: string, args: string[], platform = process.platform) {
    if (platform !== 'win32' || !/\.cmd$/i.test(binary)) return { file: binary, args, env: process.env };
    const text = fs.readFileSync(binary, 'utf8');
    const match = /^"([^"\r\n]+)" "([^"\r\n]+launcher\.cjs)" %\*\s*$/m.exec(text);
    if (!text.includes('rem Xratu managed CLI v1') || !match) throw new Error('Use an installed Xratu CLI wrapper or set server_command to an executable');
    return { file: match[1].replace(/%%/g, '%'), args: [match[2].replace(/%%/g, '%'), ...args],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } };
}

function atomicWrite(file: string, data: string, mode = 0o600): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${randomUUID()}`;
    try { fs.writeFileSync(tmp, data, { mode }); fs.renameSync(tmp, file); }
    finally { fs.rmSync(tmp, { force: true }); }
}

function filesIn(root: string, prefix = ''): Record<string, string> {
    const result: Record<string, string> = {};
    for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const name = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) throw new Error(`Refusing symlink in managed bundle: ${name}`);
        if (entry.isDirectory()) Object.assign(result, filesIn(root, name));
        else if (entry.isFile() && name !== marker) result[name] = hash(fs.readFileSync(path.join(root, name)));
    }
    return result;
}

function readJson<T>(file: string): T { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; }
function validManifest(value: Manifest): boolean {
    return typeof value.version === 'string' && !!value.files && Object.entries(value.files).every(([name, digest]) =>
        !path.isAbsolute(name) && !name.includes('\\') && name.split('/').every(part => part && part !== '.' && part !== '..') && /^[a-f0-9]{64}$/.test(digest));
}

function verifiedManifest(source: string): Manifest {
    const manifest = readJson<Manifest>(path.join(source, marker));
    if (!validManifest(manifest) || JSON.stringify(filesIn(source)) !== JSON.stringify(manifest.files)) throw new Error('Invalid Hermes bundle manifest');
    return manifest;
}

function entryExists(file: string): boolean {
    try { fs.lstatSync(file); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
function rejectLinkAncestors(root: string, name: string): void {
    let file = path.join(root, name);
    for (;;) {
        if (entryExists(file) && fs.lstatSync(file).isSymbolicLink()) throw new Error(`Preserving symlink in plugin: ${file}`);
        if (file === root) break;
        file = path.dirname(file);
    }
}

/** Replace only files owned by the previous bundle; preserve local additions and edits. */
function refreshPlugin(source: string, target: string, adopt = false, checkOnly = false): void {
    const manifest = verifiedManifest(source);
    let previous: Manifest | undefined;
    if (entryExists(target)) {
        if (fs.lstatSync(target).isSymbolicLink()) throw new Error(`Preserving symlinked plugin: ${target}`);
        const markerPath = path.join(target, marker);
        if (entryExists(markerPath)) {
            if (fs.lstatSync(markerPath).isSymbolicLink()) throw new Error(`Preserving symlink in plugin: ${target}`);
            previous = readJson<Manifest>(markerPath);
            if (!validManifest(previous)) throw new Error(`Invalid ownership manifest: ${target}`);
            if (isNewerVersion(previous.version, manifest.version)) throw new Error(`Preserving newer Hermes plugin: ${target}`);
            for (const [name, digest] of Object.entries(previous.files)) {
                rejectLinkAncestors(target, name);
                const file = path.join(target, name);
                if (!fs.existsSync(file) || hash(fs.readFileSync(file)) !== digest) throw new Error(`Preserving locally edited plugin: ${target} (${name})`);
            }
            for (const name of Object.keys(manifest.files)) {
                if (!adopt && !(name in previous.files) && entryExists(path.join(target, name))) throw new Error(`Preserving local plugin file: ${target} (${name})`);
            }
        } else if (!adopt) throw new Error(`Existing plugin needs explicit --adopt: ${target}`);
    }
    if (checkOnly) return;
    const stage = `${target}.stage-${randomUUID()}`;
    const backup = `${target}.previous-${randomUUID()}`;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
        if (fs.existsSync(target)) fs.cpSync(target, stage, { recursive: true, dereference: false });
        else fs.mkdirSync(stage);
        for (const name of Object.keys(previous?.files ?? {})) {
            if (!(name in manifest.files)) { rejectLinkAncestors(stage, name); fs.rmSync(path.join(stage, name), { force: true }); }
        }
        for (const name of [...Object.keys(manifest.files), marker]) {
            const dest = path.join(stage, name);
            // cp above can preserve local symlinks. Never follow one while updating.
            let parent = path.dirname(dest);
            while (parent !== stage) {
                if (entryExists(parent) && fs.lstatSync(parent).isSymbolicLink()) throw new Error(`Preserving symlink in plugin: ${target}`);
                parent = path.dirname(parent);
            }
            if (entryExists(dest) && fs.lstatSync(dest).isSymbolicLink()) throw new Error(`Preserving symlink in plugin: ${target}`);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(path.join(source, name), dest);
        }
        if (fs.existsSync(target)) fs.renameSync(target, backup);
        try { fs.renameSync(stage, target); }
        catch (error) { if (fs.existsSync(backup)) fs.renameSync(backup, target); throw error; }
        fs.rmSync(backup, { recursive: true, force: true });
    } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

function hermesOwnsPlugin(home: string): boolean {
    return fs.existsSync(path.join(home, 'plugins', 'xratu', 'plugin.yaml'));
}

export function canInstallHermesPlugin(source: string, home: string): boolean {
    if (hermesOwnsPlugin(home)) return false;
    for (const [kind, relative] of [['provider', 'model-providers/xratu'], ['controls', 'xratu-controls']]) {
        const target = path.join(home, 'plugins', relative);
        if (!entryExists(target)) continue;
        try { refreshPlugin(path.join(source, kind), target, false, true); }
        catch { return false; }
    }
    return true;
}

export function hermesPluginAction(source: string, home: string): 'install' | 'update' | 'none' {
    if (hermesOwnsPlugin(home)) return 'none';
    let action: 'install' | 'update' | 'none' = 'none';
    for (const [kind, relative] of [['provider', 'model-providers/xratu'], ['controls', 'xratu-controls']]) {
        const bundled = verifiedManifest(path.join(source, kind));
        const target = path.join(home, 'plugins', relative);
        if (!entryExists(target)) { action = 'install'; continue; }
        if (!entryExists(path.join(target, marker))) return 'none';
        const installed = readJson<Manifest>(path.join(target, marker));
        if (!validManifest(installed) || isNewerVersion(installed.version, bundled.version)) return 'none';
        try { refreshPlugin(path.join(source, kind), target, false, true); }
        catch { return 'none'; }
        if (action !== 'install' && JSON.stringify(installed.files) !== JSON.stringify(bundled.files)) action = 'update';
    }
    return action;
}

function updateHermes(source: string, home: string, adopt: boolean): void {
    refreshPlugin(path.join(source, 'provider'), path.join(home, 'plugins', 'model-providers', 'xratu'), adopt, true);
    refreshPlugin(path.join(source, 'controls'), path.join(home, 'plugins', 'xratu-controls'), adopt, true);
    refreshPlugin(path.join(source, 'provider'), path.join(home, 'plugins', 'model-providers', 'xratu'), adopt);
    refreshPlugin(path.join(source, 'controls'), path.join(home, 'plugins', 'xratu-controls'), adopt);
}

export function installHermesIntegration(source: string, root: string, home: string, adopt = false): void {
    if (!path.isAbsolute(home)) throw new Error('Hermes home must be absolute');
    if (hermesOwnsPlugin(home)) throw new Error('Hermes already manages Xratu in this profile. Use hermes plugins update xratu.');
    updateHermes(source, home, adopt);
    const registryFile = path.join(root, 'hermes-integrations.json');
    const homes = fs.existsSync(registryFile) ? readJson<string[]>(registryFile) : [];
    atomicWrite(registryFile, JSON.stringify([...new Set([...homes, home])]));
}

const launcher = `// Xratu managed launcher v1\nconst fs = require('node:fs');\nconst path = require('node:path');\nconst current = JSON.parse(fs.readFileSync(path.join(__dirname, 'current.json'), 'utf8'));\nif (!/^[a-f0-9]{64}$/.test(current.generation)) throw new Error('Invalid Xratu CLI generation');\nconst entry = path.join(__dirname, 'releases', current.generation, 'xratu-cli.cjs');\nprocess.argv[1] = entry;\nrequire(entry);\n`;
const shQuote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;

/** An immutable generation keeps a running CLI's code/assets intact during an app update. */
export function refreshCliInstallation(options: CliInstallOptions): { generation: string; warnings: string[] } {
    const { source, root, bin, version, runtime } = options;
    const platform = options.platform ?? process.platform;
    if (!path.isAbsolute(runtime.command) || !Array.isArray(runtime.args) || !runtime.args.every(arg => typeof arg === 'string')) throw new Error('Invalid desktop runtime');
    // Validate the entire input before changing the current installation.
    if (!fs.existsSync(path.join(source, 'xratu-cli.cjs'))) throw new Error('Missing bundled Xratu CLI');
    verifiedManifest(path.join(source, 'integrations', 'hermes', 'provider'));
    verifiedManifest(path.join(source, 'integrations', 'hermes', 'controls'));
    const owned: Record<string, string> = {
        'xratu-cli.cjs': hash(fs.readFileSync(path.join(source, 'xratu-cli.cjs'))),
        ...(fs.existsSync(path.join(source, 'safe_directory.node')) ? { 'safe_directory.node': hash(fs.readFileSync(path.join(source, 'safe_directory.node'))) } : {}),
        ...filesIn(source, 'bundled-skills'), ...filesIn(source, 'integrations/hermes'),
    };
    const descriptor = JSON.stringify(runtime);
    const generation = hash(JSON.stringify({ version, files: owned, runtime }));
    const release = path.join(root, 'releases', generation);
    fs.mkdirSync(path.join(root, 'releases'), { recursive: true });
    const warnings: string[] = [];
    if (!fs.existsSync(release)) {
        const stage = `${release}.stage-${randomUUID()}`;
        try {
            fs.mkdirSync(stage);
            for (const name of Object.keys(owned)) {
                const dest = path.join(stage, name);
                fs.mkdirSync(path.dirname(dest), { recursive: true });
                fs.copyFileSync(path.join(source, name), dest);
                if (hash(fs.readFileSync(dest)) !== owned[name]) throw new Error(`CLI copy verification failed: ${name}`);
            }
            fs.writeFileSync(path.join(stage, 'desktop-runtime.json'), descriptor, { mode: 0o600 });
            fs.writeFileSync(path.join(stage, 'version.json'), JSON.stringify({ version, generation }), { mode: 0o600 });
            fs.renameSync(stage, release);
        } finally { fs.rmSync(stage, { recursive: true, force: true }); }
    }
    // Existing generations are immutable: refuse to activate one that was modified.
    for (const [name, digest] of Object.entries(owned)) {
        if (hash(fs.readFileSync(path.join(release, name))) !== digest) throw new Error(`Modified CLI generation: ${name}`);
    }
    if (fs.readFileSync(path.join(release, 'desktop-runtime.json'), 'utf8') !== descriptor) throw new Error('Modified CLI runtime descriptor');
    atomicWrite(path.join(root, 'launcher.cjs'), launcher);
    atomicWrite(path.join(root, 'current.json'), JSON.stringify({ version, generation }));
    // Also repair discovery for a legacy CLI already running during the upgrade.
    atomicWrite(path.join(root, 'desktop-runtime.json'), descriptor);
    const compatibility = "// Xratu managed compatibility entry\nrequire('./launcher.cjs');\n";
    const entry = path.join(root, 'xratu-cli.cjs');
    const oldWrapper = '#!/usr/bin/env bash\nexec node "$HOME/.local/share/xratu-cli/xratu-cli.cjs" "$@"\n';
    const existing = fs.existsSync(bin) ? fs.readFileSync(bin, 'utf8') : '';
    const wrapper = platform === 'win32'
            ? `@echo off\r\nrem Xratu managed CLI v1\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"${runtime.command.replace(/%/g, '%%')}" "${path.join(root, 'launcher.cjs').replace(/%/g, '%%')}" %*\r\n`
            : `#!/usr/bin/env sh\n# Xratu managed CLI v1\nexec node ${shQuote(path.join(root, 'launcher.cjs'))} "$@"\n`;
    const ownershipFile = path.join(root, 'wrapper.json');
    const ownership = fs.existsSync(ownershipFile) ? readJson<{ bin: string; hash: string }>(ownershipFile) : undefined;
    const wrapperOwned = ownership?.bin === bin && ownership.hash === hash(existing);
    if ((!fs.existsSync(bin) || !fs.lstatSync(bin).isSymbolicLink()) && (!existing || existing === oldWrapper || existing === wrapper || wrapperOwned)) {
        if (!fs.existsSync(entry) || fs.readFileSync(entry, 'utf8') === compatibility) atomicWrite(entry, compatibility);
        else if (existing === oldWrapper && fs.readFileSync(entry, 'utf8').includes('Xratu CLI & External Agent Bridge')) {
            const old = fs.readFileSync(entry);
            const backup = path.join(root, 'backups', `legacy-${hash(old)}.cjs`);
            if (!fs.existsSync(backup)) atomicWrite(backup, old.toString('utf8'));
            atomicWrite(entry, compatibility);
        }
        atomicWrite(bin, wrapper, 0o755);
        atomicWrite(ownershipFile, JSON.stringify({ bin, hash: hash(wrapper) }));
    } else warnings.push(`Preserved custom CLI wrapper: ${bin}`);
    const registry = path.join(root, 'hermes-integrations.json');
    if (fs.existsSync(registry)) {
        for (const home of readJson<string[]>(registry)) {
            if (!path.isAbsolute(home)) { warnings.push('Skipped invalid Hermes home'); continue; }
            // A profile may have switched to the single Hermes-managed plugin
            // or removed both Desktop components since the last app update.
            if (hermesOwnsPlugin(home) || (!fs.existsSync(path.join(home, 'plugins', 'model-providers', 'xratu'))
                && !fs.existsSync(path.join(home, 'plugins', 'xratu-controls')))) continue;
            try { updateHermes(path.join(release, 'integrations', 'hermes'), home, false); }
            catch (error) { warnings.push(error instanceof Error ? error.message : String(error)); }
        }
    }
    return { generation, warnings };
}
