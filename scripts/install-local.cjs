#!/usr/bin/env node
/**
 * Build and install Xratu Desktop (AppImage) and the `xratu` CLI locally on Linux.
 *
 * Usage:
 *   npm run install:local
 *   node scripts/install-local.cjs [--no-build] [--cli-only] [--app-only]
 *
 * Installs:
 *   - ~/Applications/Xratu-Desktop.AppImage (keeps one rotating .previous backup)
 *   - ~/.local/share/applications/xratu-desktop.desktop (created if absent)
 *   - ~/.local/share/icons/hicolor/512x512/apps/xratu-desktop.png (updated from asset)
 *   - ~/.local/share/xratu-cli/releases/<hash>/ (CLI, SDK, skills, Hermes integration)
 *   - ~/.local/bin/xratu wrapper script
 */

'use strict';

const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const HOME = os.homedir();
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const args = new Set(process.argv.slice(2));
const skipBuild = args.has('--no-build');
const cliOnly = args.has('--cli-only');
const appOnly = args.has('--app-only');

if (args.has('-h') || args.has('--help')) {
    console.log('Usage: node scripts/install-local.cjs [--no-build] [--cli-only] [--app-only]');
    process.exit(0);
}

if (process.platform !== 'linux') {
    console.error(`install-local currently supports Linux AppImage + CLI installs (got ${process.platform}).`);
    process.exit(1);
}

function run(cmd, cmdArgs) {
    const res = spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit' });
    if (res.error) throw res.error;
    if (res.status !== 0) {
        process.exit(res.status ?? 1);
    }
}

function sha256File(filePath) {
    const hash = createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
}

function atomicCopyFile(src, dest, mode) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp-${randomUUID().slice(0, 8)}`;
    try {
        fs.copyFileSync(src, tmp);
        if (mode !== undefined) fs.chmodSync(tmp, mode);
        fs.renameSync(tmp, dest);
    } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
    }
}

function findBuiltAppImage() {
    const installersDir = path.join(ROOT, 'out', 'installers');
    if (!fs.existsSync(installersDir)) return null;
    const archSuffix = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    const expected = path.join(installersDir, `xratu-${pkg.version}-linux-${archSuffix}.AppImage`);
    if (fs.existsSync(expected)) return expected;
    const candidates = fs.readdirSync(installersDir)
        .filter((name) => name.endsWith('.AppImage'))
        .map((name) => path.join(installersDir, name))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return candidates[0] ?? null;
}

if (!skipBuild) {
    run('npm', ['run', 'build']);
    if (!cliOnly) {
        const ebBin = path.join(ROOT, 'node_modules', '.bin', 'electron-builder');
        run(ebBin, ['--linux', 'AppImage', '--publish', 'never']);
    }
}

if (!cliOnly) {
    const builtAppImage = findBuiltAppImage();
    if (!builtAppImage) {
        console.error('No built AppImage found under out/installers/. Run without --no-build first.');
        process.exit(1);
    }
    const appsDir = path.join(HOME, 'Applications');
    const targetAppImage = path.join(appsDir, 'Xratu-Desktop.AppImage');
    const prevBackup = `${targetAppImage}.previous`;
    fs.mkdirSync(appsDir, { recursive: true });

    if (fs.existsSync(targetAppImage)) {
        // Keep one rotating rollback copy without accumulating unbounded AppImage backups.
        atomicCopyFile(targetAppImage, prevBackup, 0o755);
    }
    atomicCopyFile(builtAppImage, targetAppImage, 0o755);

    const srcHash = sha256File(builtAppImage);
    const dstHash = sha256File(targetAppImage);
    if (srcHash !== dstHash) {
        throw new Error('Installed AppImage SHA-256 verification failed.');
    }

    const iconSrc = path.join(ROOT, 'desktop', 'renderer', 'assets', 'xratu.png');
    if (fs.existsSync(iconSrc)) {
        const iconDest = path.join(HOME, '.local', 'share', 'icons', 'hicolor', '512x512', 'apps', 'xratu-desktop.png');
        atomicCopyFile(iconSrc, iconDest, 0o644);
    }

    const desktopFile = path.join(HOME, '.local', 'share', 'applications', 'xratu-desktop.desktop');
    if (!fs.existsSync(desktopFile)) {
        fs.mkdirSync(path.dirname(desktopFile), { recursive: true });
        fs.writeFileSync(desktopFile, [
            '[Desktop Entry]',
            'Type=Application',
            'Name=Xratu',
            'Comment=Local coding workspace',
            'Name[fa]=اکسراتو',
            'Comment[fa]=محیط کدنویسی محلی',
            `Exec="${targetAppImage}"`,
            `TryExec=${targetAppImage}`,
            'Icon=xratu-desktop',
            'Terminal=false',
            'Categories=Development;IDE;',
            'StartupWMClass=xratu-desktop',
            'StartupNotify=true',
            '',
        ].join('\n'), { mode: 0o644 });
    }

    console.log(`Installed AppImage: ${targetAppImage}`);
    const runtimeDir = path.join(HOME, '.local', 'share', 'xratu-cli');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const runtimeFile = path.join(runtimeDir, 'desktop-runtime.json');
    const runtimeTemp = `${runtimeFile}.tmp-${randomUUID()}`;
    fs.writeFileSync(runtimeTemp, JSON.stringify({ command: targetAppImage, args: [], cwd: HOME }), { mode: 0o600 });
    fs.renameSync(runtimeTemp, runtimeFile);
    console.log(`  SHA-256: ${dstHash.slice(0, 16)}…`);
    if (fs.existsSync(prevBackup)) {
        console.log(`  Backup:  ${prevBackup}`);
    }
}

if (!appOnly) {
    const source = path.join(ROOT, 'out', 'desktop', 'host');
    const { cliInstallPaths, refreshCliInstallation } = require(path.join(source, 'cli-install.cjs'));
    const paths = cliInstallPaths(HOME);
    const descriptor = path.join(paths.root, 'desktop-runtime.json');
    const appImage = path.join(HOME, 'Applications', 'Xratu-Desktop.AppImage');
    const runtime = fs.existsSync(descriptor) && cliOnly
        ? JSON.parse(fs.readFileSync(descriptor, 'utf8'))
        : fs.existsSync(appImage) ? { command: appImage, args: [], cwd: HOME }
            : { command: require('electron'), args: [ROOT], cwd: ROOT };
    const result = refreshCliInstallation({ ...paths, source, version: pkg.version, runtime });
    for (const warning of result.warnings) console.warn(warning);
    console.log(`Installed CLI: ${paths.bin} (generation ${result.generation.slice(0, 12)})`);
}
