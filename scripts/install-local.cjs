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
 *   - ~/.local/share/xratu-cli/xratu-cli.cjs + bundled-skills/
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
    console.log(`  SHA-256: ${dstHash.slice(0, 16)}…`);
    if (fs.existsSync(prevBackup)) {
        console.log(`  Backup:  ${prevBackup}`);
    }
}

if (!appOnly) {
    const cliSrc = path.join(ROOT, 'out', 'desktop', 'host', 'xratu-cli.cjs');
    const skillsSrc = path.join(ROOT, 'out', 'desktop', 'host', 'bundled-skills');
    if (!fs.existsSync(cliSrc)) {
        console.error('Missing out/desktop/host/xratu-cli.cjs. Run without --no-build first.');
        process.exit(1);
    }

    const cliDir = path.join(HOME, '.local', 'share', 'xratu-cli');
    const cliDest = path.join(cliDir, 'xratu-cli.cjs');
    const skillsDest = path.join(cliDir, 'bundled-skills');
    fs.mkdirSync(cliDir, { recursive: true });
    atomicCopyFile(cliSrc, cliDest, 0o644);

    if (fs.existsSync(skillsSrc)) {
        const skillsTmp = `${skillsDest}.tmp-${randomUUID().slice(0, 8)}`;
        const skillsOld = `${skillsDest}.old-${randomUUID().slice(0, 8)}`;
        try {
            fs.cpSync(skillsSrc, skillsTmp, { recursive: true });
            if (fs.existsSync(skillsDest)) fs.renameSync(skillsDest, skillsOld);
            fs.renameSync(skillsTmp, skillsDest);
            fs.rmSync(skillsOld, { recursive: true, force: true });
        } catch (err) {
            fs.rmSync(skillsTmp, { recursive: true, force: true });
            if (!fs.existsSync(skillsDest) && fs.existsSync(skillsOld)) {
                fs.renameSync(skillsOld, skillsDest);
            }
            throw err;
        }
    }

    const binWrapper = path.join(HOME, '.local', 'bin', 'xratu');
    const wrapperBody = '#!/usr/bin/env bash\nexec node "$HOME/.local/share/xratu-cli/xratu-cli.cjs" "$@"\n';
    fs.mkdirSync(path.dirname(binWrapper), { recursive: true });
    const wrapperTmp = `${binWrapper}.tmp-${randomUUID().slice(0, 8)}`;
    fs.writeFileSync(wrapperTmp, wrapperBody, { mode: 0o755 });
    fs.renameSync(wrapperTmp, binWrapper);

    console.log(`Installed CLI:      ${binWrapper} -> ${cliDest}`);
}
