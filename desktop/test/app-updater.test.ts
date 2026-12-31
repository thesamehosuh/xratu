import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
    AppUpdater,
    buildCleanAppImageRelaunchEnv,
    buildMissedReleaseNotes,
    isAllowedUpdateUrl,
    parseContentRange,
    PASSIVE_CHECK_COOLDOWN_MS,
    swapAppImageAtomic,
} from '../host/app-updater';
import { applyNetworkConfig, resolveProxyUrlForRoute } from '../host/network-policy';
import { defaultNetworkConfig, normalizeBuiltinProxyConfig, subsystemDefaultsSchema } from '../shared/network';
import type { ServiceEventPayload } from '../shared/thread-contracts';
import {
    compareSemver,
    isNewerVersion,
    MAX_RELEASE_HISTORY_ENTRIES,
    parseSemver,
    resolvePlatformAssetKey,
    updateManifestSchema,
    updateReleaseHistorySchema,
    type AppUpdateState,
} from '../shared/updater-contracts';
import { XRATU_UPDATE_MANIFEST_URL } from '../shared/version';

const execFileAsync = promisify(execFile);

function sha256Hex(buf: Buffer | string): string {
    return createHash('sha256').update(buf).digest('hex');
}

test('semver parsing and comparison covers stable, prerelease, and invalid versions', () => {
    assert.deepEqual(parseSemver('0.1.0'), { major: 0, minor: 1, patch: 0, prerelease: [] });
    assert.deepEqual(parseSemver('v1.2.3-beta.4'), { major: 1, minor: 2, patch: 3, prerelease: ['beta', 4] });
    assert.equal(parseSemver('not-a-version'), null);

    assert.equal(compareSemver('0.2.0', '0.1.0'), 1);
    assert.equal(compareSemver('0.1.0', '0.1.0'), 0);
    assert.equal(compareSemver('0.2.0-beta.1', '0.2.0'), -1);
    assert.equal(compareSemver('0.2.0-beta.2', '0.2.0-beta.1'), 1);
    assert.equal(compareSemver('0.2.0-rc.1', '0.2.0-beta.9'), 1);

    assert.equal(isNewerVersion('0.1.1', '0.1.0'), true);
    assert.equal(isNewerVersion('0.1.0', '0.1.0'), false);
    assert.equal(isNewerVersion('0.1.0-beta.1', '0.1.0'), false);
    assert.equal(isNewerVersion('0.2.0-beta.1', '0.1.0'), true);
    assert.equal(isNewerVersion('bad', '0.1.0'), false);
});

test('resolvePlatformAssetKey maps win32, darwin, linux AppImage vs deb, and unsupported arch', () => {
    assert.equal(resolvePlatformAssetKey('win32', 'x64', {}), 'win32-x64');
    assert.equal(resolvePlatformAssetKey('darwin', 'arm64', {}), 'darwin-arm64');
    assert.equal(resolvePlatformAssetKey('darwin', 'x64', {}), 'darwin-x64');
    assert.equal(resolvePlatformAssetKey('linux', 'x64', { APPIMAGE: '/home/u/Applications/Xratu.AppImage' }), 'linux-x64-appimage');
    assert.equal(resolvePlatformAssetKey('linux', 'x64', {}), 'linux-x64-deb');
    assert.equal(resolvePlatformAssetKey('linux', 'arm64', {}), null);
});

test('isAllowedUpdateUrl enforces strict GitHub release CDN allowlist on default feed', () => {
    assert.equal(isAllowedUpdateUrl(XRATU_UPDATE_MANIFEST_URL, XRATU_UPDATE_MANIFEST_URL), true);
    assert.equal(
        isAllowedUpdateUrl(
            'https://github.com/thesamehosuh/xratu/releases/download/v0.2.0/xratu-0.2.0-win-x64.exe',
            XRATU_UPDATE_MANIFEST_URL,
        ),
        true,
    );
    assert.equal(
        isAllowedUpdateUrl(
            'https://objects.githubusercontent.com/github-production-release-asset-2e65be/xratu.exe',
            XRATU_UPDATE_MANIFEST_URL,
        ),
        true,
    );
    // Reject HTTP, API endpoint, wrong repo, embedded credentials, and third-party hosts
    assert.equal(
        isAllowedUpdateUrl(
            'http://github.com/thesamehosuh/xratu/releases/latest/download/latest.json',
            XRATU_UPDATE_MANIFEST_URL,
        ),
        false,
    );
    assert.equal(
        isAllowedUpdateUrl(
            'https://api.github.com/repos/thesamehosuh/xratu/releases/latest',
            XRATU_UPDATE_MANIFEST_URL,
        ),
        false,
    );
    assert.equal(
        isAllowedUpdateUrl(
            'https://github.com/evil/xratu/releases/download/v0.2.0/xratu.exe',
            XRATU_UPDATE_MANIFEST_URL,
        ),
        false,
    );
    assert.equal(
        isAllowedUpdateUrl(
            'https://user:pass@github.com/thesamehosuh/xratu/releases/latest/download/latest.json',
            XRATU_UPDATE_MANIFEST_URL,
        ),
        false,
    );
    assert.equal(
        isAllowedUpdateUrl(
            'https://evil.example.com/xratu.exe',
            XRATU_UPDATE_MANIFEST_URL,
        ),
        false,
    );
});

test('updates proxy subsystem is backwards-compatible and defaults to direct', () => {
    // Legacy persisted projects.json without `updates` key must still parse cleanly.
    const legacy = subsystemDefaultsSchema.parse({
        threads: 'fastest',
        downloads: 'fastest',
        browser: 'auto',
        terminal: 'auto',
        git: 'auto',
    });
    const normalized = normalizeBuiltinProxyConfig({ subsystemDefaults: legacy });
    assert.equal(normalized.subsystemDefaults.updates, 'direct');

    applyNetworkConfig({
        ...defaultNetworkConfig,
        offline: false,
        proxyMode: 'custom',
        proxyUrl: 'http://127.0.0.1:7890',
        builtin: { subsystemDefaults: normalized.subsystemDefaults },
    });
    const directDecision = resolveProxyUrlForRoute(XRATU_UPDATE_MANIFEST_URL, 'inherit', { subsystem: 'updates' });
    assert.equal(directDecision.effectiveRoute, 'direct');
    assert.equal(directDecision.proxyUrl, null);

    // When the user explicitly routes updates via proxy, it honors that route.
    applyNetworkConfig({
        ...defaultNetworkConfig,
        offline: false,
        proxyMode: 'custom',
        proxyUrl: 'http://127.0.0.1:7890',
        builtin: {
            subsystemDefaults: { ...normalized.subsystemDefaults, updates: 'proxy' },
        },
    });
    const proxiedDecision = resolveProxyUrlForRoute(XRATU_UPDATE_MANIFEST_URL, 'inherit', { subsystem: 'updates' });
    assert.equal(proxiedDecision.effectiveRoute, 'proxy');
    assert.equal(proxiedDecision.proxyUrl, 'http://127.0.0.1:7890');

    applyNetworkConfig(defaultNetworkConfig);
});

for (const platform of ['linux', 'win32'] as const) {
const windows = platform === 'win32';
const filename = windows ? 'xratu-0.2.0-win-x64.exe' : 'xratu-0.2.0-linux-x64.AppImage';
const kind = windows ? 'nsis' : 'appimage';
test(platform + ' AppUpdater full CDN flow: ETag/304, passive cooldown, download + SHA-256 verification, restart cache, tamper rejection, cancel, and offline guard', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'xratu-updater-test-'));
    t.after(async () => {
        applyNetworkConfig(defaultNetworkConfig);
        await rm(tmpDir, { recursive: true, force: true });
    });

    const payload = windows && process.env.XRATU_TEST_NSIS
        ? await readFile(process.env.XRATU_TEST_NSIS)
        : Buffer.from(`synthetic-xratu-0.2.0-${kind}-payload\n`.repeat(1024), 'utf8');
    const goodHash = sha256Hex(payload);
    let manifestHits = 0;
    let notModifiedHits = 0;
    let serveTampered = false;
    let slowDownload = false;
    let untrustedAssetUrl = false;
    let fakeNow = 1_700_000_000_000;

    const server = http.createServer((req, res) => {
        const urlPath = req.url ?? '/';
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

        if (urlPath === '/latest.json') {
            res.writeHead(302, { Location: `${origin}/cdn/latest.json` });
            res.end();
            return;
        }

        if (urlPath === '/cdn/latest.json') {
            manifestHits += 1;
            const etag = '"v0.2.0-etag"';
            if (req.headers['if-none-match'] === etag && !untrustedAssetUrl) {
                notModifiedHits += 1;
                res.writeHead(304, { ETag: etag });
                res.end();
                return;
            }
            const manifest = {
                schemaVersion: 1,
                version: '0.2.0',
                tag: 'v0.2.0',
                publishedAt: '2026-12-08T20:00:00Z',
                releaseUrl: 'https://github.com/thesamehosuh/xratu/releases/tag/v0.2.0',
                notes: 'Faster startup and built-in updater.',
                assets: {
                    [windows ? 'win32-x64' : 'linux-x64-appimage']: {
                        filename,
                        url: untrustedAssetUrl
                            ? `https://evil.example.com/${filename}`
                            : `${origin}/assets/${filename}`,
                        sha256: goodHash,
                        size: payload.byteLength,
                        installKind: kind,
                    },
                },
            };
            res.writeHead(200, { 'Content-Type': 'application/json', ETag: etag });
            res.end(JSON.stringify(manifest));
            return;
        }

        if (urlPath === `/assets/${filename}`) {
            if (slowDownload) {
                res.writeHead(200, { 'Content-Length': String(payload.byteLength) });
                res.write(payload.subarray(0, 1024));
                const timer = setTimeout(() => {
                    res.end(payload.subarray(1024));
                }, 5_000);
                req.on('close', () => clearTimeout(timer));
                return;
            }
            const body = serveTampered ? Buffer.from('TAMPERED-PAYLOAD') : payload;
            res.writeHead(200, { 'Content-Length': String(body.byteLength) });
            res.end(body);
            return;
        }

        res.writeHead(404);
        res.end('Not found');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const port = (server.address() as AddressInfo).port;
    const manifestUrl = `http://127.0.0.1:${port}/latest.json`;
    const events: ServiceEventPayload[] = [];
    const dataDir = path.join(tmpDir, 'profile');
    const fakeEnv = windows ? {} : { APPIMAGE: path.join(tmpDir, 'Xratu.AppImage') };

    applyNetworkConfig({ ...defaultNetworkConfig, offline: false });

    const updater = new AppUpdater(dataDir, (ev) => events.push(ev), {
        currentVersion: '0.1.0',
        manifestUrl,
        platform,
        arch: 'x64',
        env: fakeEnv,
        now: () => fakeNow,
    });

    // 1. Offline mode blocks manual checks cleanly
    applyNetworkConfig({ ...defaultNetworkConfig, offline: true });
    const offlineCheck = await updater.check({ force: true, silent: false });
    assert.equal(offlineCheck.phase, 'error');
    assert.equal(offlineCheck.errorCode, 'offline');
    assert.equal(manifestHits, 0);
    applyNetworkConfig({ ...defaultNetworkConfig, offline: false });

    // 2. First check discovers v0.2.0
    const avail = await updater.check({ force: true, silent: false });
    assert.equal(avail.phase, 'available');
    assert.equal(avail.latestVersion, '0.2.0');
    assert.equal(avail.canAutoInstall, true);
    assert.equal(manifestHits, 1);

    // 3. Passive check within 6h cooldown makes zero HTTP requests
    fakeNow += 60_000;
    const cached = await updater.check({ force: false, silent: true });
    assert.equal(cached.phase, 'available');
    assert.equal(manifestHits, 1);

    // 4. After cooldown, conditional ETag request through 302 -> 304 succeeds without missing Location error
    fakeNow += PASSIVE_CHECK_COOLDOWN_MS + 1000;
    const rechecked = await updater.check({ force: true, silent: false });
    assert.equal(rechecked.phase, 'available');
    assert.equal(rechecked.error, undefined);
    assert.equal(rechecked.checkedAt, fakeNow);
    assert.equal(manifestHits, 2);
    assert.equal(notModifiedHits, 1, 'conditional check must receive HTTP 304');

    // 4b. After upgrading to 0.2.0, a manual check hitting 304 settles to up-to-date
    const upgraded = new AppUpdater(dataDir, () => undefined, {
        currentVersion: '0.2.0',
        manifestUrl,
        platform,
        arch: 'x64',
        env: fakeEnv,
        now: () => fakeNow + 5_000,
    });
    const upgradedCheck = await upgraded.check({ force: true, silent: false });
    assert.equal(upgradedCheck.phase, 'up-to-date');
    assert.equal(upgradedCheck.error, undefined);
    assert.equal(upgradedCheck.checkedAt, fakeNow + 5_000);
    assert.equal(manifestHits, 3);
    assert.equal(notModifiedHits, 2, 'upgraded check must receive HTTP 304 via cached ETag');

    // 5. Tampered payload fails SHA-256 verification and cleans up partial file
    serveTampered = true;
    const tamperedState = await updater.download();
    assert.equal(tamperedState.phase, 'error');
    assert.equal(tamperedState.errorCode, 'checksumMismatch');
    const stagingDir = path.join(dataDir, 'updates', 'staging');
    const afterTamper = await readdir(stagingDir).catch(() => []);
    assert.equal(afterTamper.length, 0, 'Tampered partial download must be removed');
    serveTampered = false;

    // 6. Cancel in-flight download aborts and cleans up `.part`
    slowDownload = true;
    const dlPromise = updater.download();
    await new Promise((resolve) => setTimeout(resolve, 60));
    updater.cancel();
    const cancelledState = await dlPromise;
    assert.equal(cancelledState.phase, 'available');
    const afterCancel = await readdir(stagingDir).catch(() => []);
    assert.equal(afterCancel.length, 0, 'Cancelled .part file must be removed');
    slowDownload = false;

    // 7. Clean download verifies SHA-256 and prepares install plan
    const readyState = await updater.download();
    assert.equal(readyState.phase, 'ready');
    assert.equal(readyState.verified, true);
    assert.equal(readyState.sha256, goodHash);

    const plan = await updater.prepareInstall();
    assert.ok(plan);
    assert.equal(plan.installKind, kind);
    assert.equal(path.extname(plan.filePath), path.extname(filename));
    assert.equal(plan.sha256, goodHash);
    assert.equal(plan.version, '0.2.0');

    // 8. New AppUpdater instance restores verified ready state from disk cache
    const restarted = new AppUpdater(dataDir, () => undefined, {
        currentVersion: '0.1.0',
        manifestUrl,
        platform,
        arch: 'x64',
        env: fakeEnv,
        now: () => fakeNow,
    });
    const restored = await restarted.getState();
    assert.equal(restored.phase, 'ready');
    assert.equal(restored.verified, true);

    // 9. Untrusted third-party asset URL is rejected
    untrustedAssetUrl = true;
    const untrustedUpdater = new AppUpdater(path.join(tmpDir, 'profile-untrusted'), () => undefined, {
        currentVersion: '0.1.0',
        manifestUrl,
        platform,
        arch: 'x64',
        env: fakeEnv,
    });
    await untrustedUpdater.check({ force: true, silent: false });
    const blocked = await untrustedUpdater.download();
    assert.equal(blocked.phase, 'error');
    assert.equal(blocked.errorCode, 'untrustedUrl');
});

}

test('swapAppImageAtomic preserves .previous backup and installs executable binary', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'xratu-appimage-swap-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const currentPath = path.join(tmpDir, 'Xratu.AppImage');
    const stagedPath = path.join(tmpDir, 'xratu-0.2.0-linux-x64.AppImage');
    await writeFile(currentPath, 'old-version-0.1.0', 'utf8');
    await chmod(currentPath, 0o755);
    await writeFile(stagedPath, 'new-version-0.2.0', 'utf8');

    const { backupPath } = await swapAppImageAtomic(stagedPath, currentPath);
    assert.equal(backupPath, `${currentPath}.previous`);
    assert.equal(await readFile(backupPath, 'utf8'), 'old-version-0.1.0');
    assert.equal(await readFile(currentPath, 'utf8'), 'new-version-0.2.0');

    if (process.platform !== 'win32') {
        const mode = (await stat(currentPath)).mode & 0o777;
        assert.equal(mode & 0o111, 0o111, 'Swapped AppImage must be executable');
    }
});

test('scripts/generate-release-manifest.mjs produces valid SHA256SUMS.txt and latest.json', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'xratu-manifest-gen-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const winBytes = Buffer.from('win-nsis-installer-bytes');
    const appImageBytes = Buffer.from('linux-appimage-bytes');
    const debBytes = Buffer.from('linux-deb-bytes');
    const macArmBytes = Buffer.from('darwin-arm64-dmg-bytes');
    const macX64Bytes = Buffer.from('darwin-x64-dmg-bytes');

    await writeFile(path.join(tmpDir, 'xratu-0.2.0-win-x64.exe'), winBytes);
    await writeFile(path.join(tmpDir, 'xratu-0.2.0-linux-x64.AppImage'), appImageBytes);
    await writeFile(path.join(tmpDir, 'xratu-0.2.0-linux-x64.deb'), debBytes);
    await writeFile(path.join(tmpDir, 'xratu-0.2.0-mac-arm64.dmg'), macArmBytes);
    await writeFile(path.join(tmpDir, 'xratu-0.2.0-mac-x64.dmg'), macX64Bytes);

    const scriptPath = path.resolve(process.cwd(), 'scripts', 'generate-release-manifest.mjs');
    await execFileAsync(process.execPath, [
        scriptPath,
        '--dir', tmpDir,
        '--tag', 'v0.2.0',
        '--repo', 'thesamehosuh/xratu',
        '--published-at', '2026-12-08T21:00:00Z',
    ]);

    const manifestRaw = JSON.parse(await readFile(path.join(tmpDir, 'latest.json'), 'utf8'));
    const manifest = updateManifestSchema.parse(manifestRaw);
    assert.equal(manifest.version, '0.2.0');
    assert.equal(manifest.tag, 'v0.2.0');
    assert.equal(manifest.releaseUrl, 'https://github.com/thesamehosuh/xratu/releases/tag/v0.2.0');
    assert.equal(manifest.assets['win32-x64']?.sha256, sha256Hex(winBytes));
    assert.equal(manifest.assets['win32-x64']?.installKind, 'nsis');
    assert.equal(manifest.assets['linux-x64-appimage']?.sha256, sha256Hex(appImageBytes));
    assert.equal(manifest.assets['linux-x64-deb']?.sha256, sha256Hex(debBytes));
    assert.equal(manifest.assets['darwin-arm64']?.sha256, sha256Hex(macArmBytes));
    assert.equal(manifest.assets['darwin-x64']?.sha256, sha256Hex(macX64Bytes));

    const sums = await readFile(path.join(tmpDir, 'SHA256SUMS.txt'), 'utf8');
    assert.ok(sums.includes(`${sha256Hex(winBytes)}  xratu-0.2.0-win-x64.exe`));
    assert.ok(sums.includes(`${sha256Hex(appImageBytes)}  xratu-0.2.0-linux-x64.AppImage`));
});

test('scripts/generate-release-manifest.mjs writes release-history.json merged newest-first', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'xratu-history-gen-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const artifactsDir = path.join(tmpDir, 'artifacts');
    await mkdir(artifactsDir, { recursive: true });
    await writeFile(path.join(artifactsDir, 'xratu-0.3.0-win-x64.exe'), 'installer');
    const notesPath = path.join(tmpDir, 'notes.md');
    await writeFile(notesPath, '**v0.3.0** · 1 change\n\n### Fixes\n- Latest fix.');
    const historyPath = path.join(tmpDir, 'previous-history.json');
    await writeFile(historyPath, JSON.stringify([
        {
            version: '0.1.0',
            tag: 'v0.1.0',
            releaseUrl: 'https://github.com/thesamehosuh/xratu/releases/tag/v0.1.0',
            notes: '**v0.1.0** · Initial release.',
        },
        {
            version: '0.2.0',
            tag: 'v0.2.0',
            releaseUrl: 'https://github.com/thesamehosuh/xratu/releases/tag/v0.2.0',
            notes: '**v0.2.0** · Mid release.',
        },
    ]));

    const scriptPath = path.resolve(process.cwd(), 'scripts', 'generate-release-manifest.mjs');
    await execFileAsync(process.execPath, [
        scriptPath,
        '--dir', artifactsDir,
        '--tag', 'v0.3.0',
        '--repo', 'thesamehosuh/xratu',
        '--notes-file', notesPath,
        '--history-file', historyPath,
    ]);

    const history = JSON.parse(await readFile(path.join(artifactsDir, 'release-history.json'), 'utf8'));
    assert.deepEqual(history.map((entry: { version: string }) => entry.version), ['0.3.0', '0.2.0', '0.1.0']);
    assert.match(history[0].notes, /Latest fix/);
    const sums = await readFile(path.join(artifactsDir, 'SHA256SUMS.txt'), 'utf8');
    assert.doesNotMatch(sums, /release-history\.json/);
});

test('scripts/generate-release-manifest.mjs retains more than 64 releases and excludes prereleases', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'xratu-history-many-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const artifactsDir = path.join(tmpDir, 'artifacts');
    await mkdir(artifactsDir, { recursive: true });
    await writeFile(path.join(artifactsDir, 'xratu-0.9.0-win-x64.exe'), 'installer');
    const notesPath = path.join(tmpDir, 'notes.md');
    await writeFile(notesPath, '**v0.9.0** · Current release.');
    const releasesPath = path.join(tmpDir, 'releases.json');
    const releases = Array.from({ length: 70 }, (_, index) => {
        const patch = index + 1;
        return {
            tag_name: `v0.1.${patch}`,
            html_url: `https://github.com/thesamehosuh/xratu/releases/tag/v0.1.${patch}`,
            body: `Release 0.1.${patch}`,
            draft: false,
            prerelease: false,
        };
    });
    releases.push({
        tag_name: 'v0.2.0-beta.1',
        html_url: 'https://github.com/thesamehosuh/xratu/releases/tag/v0.2.0-beta.1',
        body: 'Prerelease should not be in stable skip list',
        draft: false,
        prerelease: true,
    });
    await writeFile(releasesPath, JSON.stringify(releases));

    const scriptPath = path.resolve(process.cwd(), 'scripts', 'generate-release-manifest.mjs');
    await execFileAsync(process.execPath, [
        scriptPath,
        '--dir', artifactsDir,
        '--tag', 'v0.9.0',
        '--repo', 'thesamehosuh/xratu',
        '--notes-file', notesPath,
        '--releases-file', releasesPath,
    ]);

    const historyRaw = JSON.parse(await readFile(path.join(artifactsDir, 'release-history.json'), 'utf8'));
    const history = updateReleaseHistorySchema.parse(historyRaw);
    assert.equal(history.length, 71);
    assert.equal(history[0].version, '0.9.0');
    assert.ok(history.some((entry) => entry.version === '0.1.1'));
    assert.ok(!history.some((entry) => entry.version.includes('-')));
});

test('buildMissedReleaseNotes keeps every version between current and latest, newest first', () => {
    const notes = buildMissedReleaseNotes({
        schemaVersion: 1,
        version: '0.3.0',
        tag: 'v0.3.0',
        publishedAt: '2026-12-31T00:00:00Z',
        releaseUrl: 'https://github.com/thesamehosuh/xratu/releases/tag/v0.3.0',
        notes: '**v0.3.0** · latest',
        assets: {},
    }, '0.1.0', [
        { version: '0.1.5', tag: 'v0.1.5', releaseUrl: 'https://example.test/v0.1.5', notes: 'skipped middle' },
        { version: '0.2.0-beta.1', tag: 'v0.2.0-beta.1', releaseUrl: 'https://example.test/v0.2.0-beta.1', notes: 'prerelease skipped' },
        { version: '0.1.0', tag: 'v0.1.0', releaseUrl: 'https://example.test/v0.1.0', notes: 'already installed' },
        { version: '0.3.0', tag: 'v0.3.0', releaseUrl: 'https://example.test/v0.3.0', notes: 'stale history copy' },
        { version: '0.4.0', tag: 'v0.4.0', releaseUrl: 'https://example.test/v0.4.0', notes: 'newer than manifest' },
    ]);
    assert.deepEqual(notes.map((entry) => entry.version), ['0.3.0', '0.1.5']);
    assert.equal(notes[0].notes, '**v0.3.0** · latest');
});

test('buildMissedReleaseNotes caps output at the schema limit while keeping the manifest entry', () => {
    const manifest = {
        schemaVersion: 1 as const,
        version: '1.0.0',
        tag: 'v1.0.0',
        publishedAt: '2026-12-31T00:00:00Z',
        releaseUrl: 'https://github.com/thesamehosuh/xratu/releases/tag/v1.0.0',
        notes: '**v1.0.0** · manifest notes',
        assets: {},
    };
    const history = Array.from({ length: MAX_RELEASE_HISTORY_ENTRIES + 5 }, (_, index) => {
        const patch = index + 1;
        return {
            version: `0.1.${patch}`,
            tag: `v0.1.${patch}`,
            releaseUrl: `https://example.test/v0.1.${patch}`,
            notes: `Notes for 0.1.${patch}`,
        };
    });
    const notes = buildMissedReleaseNotes(manifest, '0.0.1', history);
    assert.equal(notes.length, MAX_RELEASE_HISTORY_ENTRIES);
    assert.equal(notes[0].version, '1.0.0');
    assert.equal(notes[0].notes, manifest.notes);
    // The capped result must pass the strict schema used by appUpdateState.
    assert.equal(updateReleaseHistorySchema.parse(notes).length, MAX_RELEASE_HISTORY_ENTRIES);
});

test('AppUpdater exposes missed release notes from release-history.json', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'xratu-history-updater-'));
    t.after(async () => {
        applyNetworkConfig(defaultNetworkConfig);
        await rm(tmpDir, { recursive: true, force: true });
    });

    const server = http.createServer((req, res) => {
        const urlPath = req.url ?? '/';
        if (urlPath === '/latest.json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                schemaVersion: 1,
                version: '0.3.0',
                tag: 'v0.3.0',
                publishedAt: '2026-12-31T00:00:00Z',
                releaseUrl: 'https://github.com/thesamehosuh/xratu/releases/tag/v0.3.0',
                notes: 'Latest notes.',
                assets: {},
            }));
            return;
        }
        if (urlPath === '/release-history.json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([
                { version: '0.2.0', tag: 'v0.2.0', releaseUrl: 'https://example.test/v0.2.0', notes: 'Middle notes.' },
                { version: '0.1.0', tag: 'v0.1.0', releaseUrl: 'https://example.test/v0.1.0', notes: 'Old notes.' },
            ]));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const port = (server.address() as AddressInfo).port;
    applyNetworkConfig({ ...defaultNetworkConfig, offline: false });
    let resolveNotes!: (state: AppUpdateState) => void;
    const notesReady = new Promise<AppUpdateState>((resolve) => { resolveNotes = resolve; });
    const updater = new AppUpdater(path.join(tmpDir, 'profile'), (event) => {
        if (event.type === 'appUpdateChanged' && event.state.releaseNotes?.some((entry) => entry.version === '0.2.0')) {
            resolveNotes(event.state);
        }
    }, {
        currentVersion: '0.1.0',
        manifestUrl: `http://127.0.0.1:${port}/latest.json`,
        platform: 'linux',
        arch: 'x64',
        env: { APPIMAGE: path.join(tmpDir, 'Xratu.AppImage') },
    });
    const state = await updater.check({ force: true, silent: false });
    // Manifest availability is published without waiting on the best-effort history fetch.
    assert.equal(state.phase, 'available');
    assert.equal(state.releaseNotes?.[0].version, '0.3.0');
    const finalState = await notesReady;
    assert.deepEqual(finalState.releaseNotes?.map((entry) => entry.version), ['0.3.0', '0.2.0']);
    assert.equal(finalState.releaseNotes?.[0].notes, 'Latest notes.');
    assert.equal(finalState.releaseNotes?.[1].notes, 'Middle notes.');
});

test('AppUpdater accepts release histories larger than 256 KiB', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'xratu-history-large-'));
    t.after(async () => {
        applyNetworkConfig(defaultNetworkConfig);
        await rm(tmpDir, { recursive: true, force: true });
    });
    const bigNotes = 'x'.repeat(16_000);
    const history = Array.from({ length: 20 }, (_, index) => ({
        version: `0.2.${index + 1}`,
        tag: `v0.2.${index + 1}`,
        releaseUrl: `https://example.test/v0.2.${index + 1}`,
        notes: bigNotes,
    }));
    const server = http.createServer((req, res) => {
        if (req.url === '/latest.json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                schemaVersion: 1,
                version: '0.3.0',
                tag: 'v0.3.0',
                publishedAt: '2026-12-31T00:00:00Z',
                releaseUrl: 'https://github.com/thesamehosuh/xratu/releases/tag/v0.3.0',
                notes: 'Latest notes.',
                assets: {},
            }));
            return;
        }
        if (req.url === '/release-history.json') {
            const payload = JSON.stringify(history);
            assert.ok(Buffer.byteLength(payload, 'utf8') > 256 * 1024);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(payload);
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
    const port = (server.address() as AddressInfo).port;
    applyNetworkConfig({ ...defaultNetworkConfig, offline: false });
    let resolveNotes!: (state: AppUpdateState) => void;
    const notesReady = new Promise<AppUpdateState>((resolve) => { resolveNotes = resolve; });
    const updater = new AppUpdater(path.join(tmpDir, 'profile'), (event) => {
        if (event.type === 'appUpdateChanged' && event.state.releaseNotes?.some((entry) => entry.version === '0.2.20')) {
            resolveNotes(event.state);
        }
    }, {
        currentVersion: '0.1.0',
        manifestUrl: `http://127.0.0.1:${port}/latest.json`,
        platform: 'linux',
        arch: 'x64',
        env: { APPIMAGE: path.join(tmpDir, 'Xratu.AppImage') },
    });
    await updater.check({ force: true, silent: false });
    const finalState = await notesReady;
    assert.ok(finalState.releaseNotes?.some((entry) => entry.version === '0.2.20' && entry.notes.length === 16_000));
});

test('buildCleanAppImageRelaunchEnv strips stale AppImage FUSE mount variables without touching system paths', () => {
    const clean = buildCleanAppImageRelaunchEnv({
        HOME: '/home/tester',
        DISPLAY: ':0',
        APPIMAGE: '/home/tester/Applications/Xratu-Desktop.AppImage',
        APPDIR: '/tmp/.mount_Xratu-AbCdEf',
        ARGV0: '/home/tester/Applications/Xratu-Desktop.AppImage',
        OWD: '/home/tester',
        APPIMAGE_UUID: '1234',
        ELECTRON_RUN_AS_NODE: '1',
        LD_LIBRARY_PATH: '/tmp/.mount_Xratu-AbCdEf/usr/lib:/usr/local/lib:/tmp/appimage_extracted_999/lib',
        PATH: '/tmp/.mount_Xratu-AbCdEf/usr/bin:/usr/bin:/bin',
        XDG_DATA_DIRS: '/tmp/.mount_Xratu-AbCdEf/usr/share',
    });

    assert.equal(clean.HOME, '/home/tester');
    assert.equal(clean.DISPLAY, ':0');
    assert.equal(clean.APPIMAGE, undefined);
    assert.equal(clean.APPDIR, undefined);
    assert.equal(clean.ARGV0, undefined);
    assert.equal(clean.OWD, undefined);
    assert.equal(clean.APPIMAGE_UUID, undefined);
    assert.equal(clean.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(clean.LD_LIBRARY_PATH, '/usr/local/lib');
    assert.equal(clean.PATH, '/usr/bin:/bin');
    assert.equal(clean.XDG_DATA_DIRS, undefined);
});

test('scripts/generate-release-notes.mjs produces T3-style summary and folded full changelog', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'xratu-notes-gen-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Hosuh',
        GIT_AUTHOR_EMAIL: 'hosuh@example.com',
        GIT_COMMITTER_NAME: 'Hosuh',
        GIT_COMMITTER_EMAIL: 'hosuh@example.com',
    };
    await execFileAsync('git', ['init'], { cwd: tmpDir, env: gitEnv });
    await writeFile(path.join(tmpDir, 'a.txt'), 'v1\n');
    await execFileAsync('git', ['add', '.'], { cwd: tmpDir, env: gitEnv });
    await execFileAsync('git', ['commit', '-m', 'feat: initial release'], { cwd: tmpDir, env: gitEnv });
    await execFileAsync('git', ['tag', 'v0.1.0'], { cwd: tmpDir, env: gitEnv });

    await writeFile(path.join(tmpDir, 'a.txt'), 'v2\n');
    await execFileAsync('git', ['add', '.'], { cwd: tmpDir, env: gitEnv });
    await execFileAsync('git', ['commit', '-m', 'feat(updater): inline circular progress button (#15)'], { cwd: tmpDir, env: gitEnv });
    await writeFile(path.join(tmpDir, 'b.txt'), 'fix\n');
    await execFileAsync('git', ['add', '.'], { cwd: tmpDir, env: gitEnv });
    await execFileAsync('git', ['commit', '-m', 'fix(linux): clean AppImage relaunch env (#16)'], { cwd: tmpDir, env: gitEnv });
    await execFileAsync('git', ['tag', 'v0.1.1'], { cwd: tmpDir, env: gitEnv });

    const scriptPath = path.resolve(process.cwd(), 'scripts', 'generate-release-notes.mjs');
    const fullPath = path.join(tmpDir, 'release-notes.md');
    const summaryPath = path.join(tmpDir, 'release-summary.md');

    await execFileAsync(process.execPath, [
        scriptPath,
        '--tag', 'v0.1.1',
        '--repo', 'thesamehosuh/xratu',
        '--output', fullPath,
        '--summary-output', summaryPath,
    ], { cwd: tmpDir, env: gitEnv });

    const summary = await readFile(summaryPath, 'utf8');
    const full = await readFile(fullPath, 'utf8');
    assert.match(summary, /^\*\*v0\.1\.1\*\* · 2 changes from 1 contributor/);
    assert.match(summary, /### Features[\s\S]*\*\*Updater:\*\* Inline circular progress button\. \(\[#15\]/);
    assert.match(summary, /### Fixes[\s\S]*\*\*Linux:\*\* Clean AppImage relaunch env\. \(\[#16\]/);
    assert.doesNotMatch(summary, /<details>/);
    assert.match(full, /<details>\s*<summary>Full changelog<\/summary>/);
    assert.match(full, /compare\/v0\.1\.0\.\.\.v0\.1\.1/);
});

test('parseContentRange validates RFC 9110 byte ranges and rejects malformed headers', () => {
    assert.deepEqual(parseContentRange('bytes 1024-4095/8192'), { start: 1024, end: 4095, total: 8192 });
    assert.deepEqual(parseContentRange('bytes 0-0/*'), { start: 0, end: 0, total: null });
    assert.equal(parseContentRange('bytes */8192'), null);
    assert.equal(parseContentRange('bytes 500-400/1000'), null);
    assert.equal(parseContentRange('bytes 0-1000/1000'), null);
    assert.equal(parseContentRange('items 0-5/10'), null);
    assert.equal(parseContentRange(null), null);
});

test('AppUpdater pause/resume uses HTTP Range, survives app restart, and supports explicit cancel while paused', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'xratu-updater-resume-'));
    t.after(async () => {
        applyNetworkConfig(defaultNetworkConfig);
        await rm(tmpDir, { recursive: true, force: true });
    });

    const payload = Buffer.alloc(64 * 1024);
    for (let i = 0; i < payload.byteLength; i += 1) {
        payload[i] = (i * 31 + 17) & 0xff;
    }
    const goodHash = sha256Hex(payload);
    const filename = 'xratu-0.3.0-linux-x64.AppImage';
    const assetEtag = '"asset-v0.3.0-strong"';
    const seenRanges: Array<string | undefined> = [];
    const seenIfRanges: Array<string | undefined> = [];
    let holdAfterFirstChunk = true;
    let firstChunkSent!: () => void;
    const firstChunkPromise = new Promise<void>((resolve) => { firstChunkSent = resolve; });

    const server = http.createServer((req, res) => {
        const urlPath = req.url ?? '/';
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

        if (urlPath === '/latest.json') {
            res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"manifest-0.3.0"' });
            res.end(JSON.stringify({
                schemaVersion: 1,
                version: '0.3.0',
                tag: 'v0.3.0',
                publishedAt: '2026-12-15T10:00:00Z',
                releaseUrl: 'https://github.com/thesamehosuh/xratu/releases/tag/v0.3.0',
                notes: 'Resumable downloads.',
                assets: {
                    'linux-x64-appimage': {
                        filename,
                        url: `${origin}/assets/${filename}`,
                        sha256: goodHash,
                        size: payload.byteLength,
                        installKind: 'appimage',
                    },
                },
            }));
            return;
        }

        if (urlPath === `/assets/${filename}`) {
            const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
            const ifRangeHeader = typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined;
            seenRanges.push(rangeHeader);
            seenIfRanges.push(ifRangeHeader);

            let start = 0;
            if (rangeHeader) {
                const m = /^bytes=(\d+)-$/i.exec(rangeHeader);
                if (m) start = Number.parseInt(m[1], 10);
            }

            if (start > 0 && (!ifRangeHeader || ifRangeHeader === assetEtag)) {
                const slice = payload.subarray(start);
                res.writeHead(206, {
                    'Content-Length': String(slice.byteLength),
                    'Content-Range': `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}`,
                    'Accept-Ranges': 'bytes',
                    ETag: assetEtag,
                });
                res.end(slice);
                return;
            }

            res.writeHead(200, {
                'Content-Length': String(payload.byteLength),
                'Accept-Ranges': 'bytes',
                ETag: assetEtag,
            });
            res.write(payload.subarray(0, 16 * 1024), () => {
                if (holdAfterFirstChunk) firstChunkSent();
            });
            if (holdAfterFirstChunk) {
                const timer = setTimeout(() => {
                    res.end(payload.subarray(16 * 1024));
                }, 10_000);
                req.on('close', () => clearTimeout(timer));
                return;
            }
            res.end(payload.subarray(16 * 1024));
            return;
        }

        res.writeHead(404);
        res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const port = (server.address() as AddressInfo).port;
    const manifestUrl = `http://127.0.0.1:${port}/latest.json`;
    const dataDir = path.join(tmpDir, 'profile');
    const fakeEnv = { APPIMAGE: path.join(tmpDir, 'Xratu.AppImage') };
    applyNetworkConfig({ ...defaultNetworkConfig, offline: false });

    const updater = new AppUpdater(dataDir, () => undefined, {
        currentVersion: '0.1.0',
        manifestUrl,
        platform: 'linux',
        arch: 'x64',
        env: fakeEnv,
        retryBaseDelayMs: 10,
        retryMaxDelayMs: 30,
    });

    const checked = await updater.check({ force: true, silent: false });
    assert.equal(checked.phase, 'available');

    // Start downloading, wait for first 16 KiB chunk to flush, then pause.
    const dlPromise = updater.download();
    await firstChunkPromise;
    await new Promise((resolve) => setTimeout(resolve, 40));
    const paused = await updater.pause();
    const dlResult = await dlPromise;

    assert.equal(paused.phase, 'paused');
    assert.equal(dlResult.phase, 'paused');
    assert.equal(paused.downloadedBytes, 16 * 1024);
    assert.equal(paused.totalBytes, payload.byteLength);

    const partPath = path.join(dataDir, 'updates', 'staging', `${filename}.part`);
    assert.equal((await stat(partPath)).size, 16 * 1024, '.part file must stay on disk when paused');

    // Simulate app restart: new AppUpdater restores paused state from disk + cache.
    const restarted = new AppUpdater(dataDir, () => undefined, {
        currentVersion: '0.1.0',
        manifestUrl,
        platform: 'linux',
        arch: 'x64',
        env: fakeEnv,
        retryBaseDelayMs: 10,
        retryMaxDelayMs: 30,
    });
    const restored = await restarted.getState();
    assert.equal(restored.phase, 'paused');
    assert.equal(restored.downloadedBytes, 16 * 1024);
    assert.equal(restored.totalBytes, payload.byteLength);

    // Resume from the restarted instance - must request Range: bytes=16384- with If-Range.
    holdAfterFirstChunk = false;
    const resumed = await restarted.download();
    assert.equal(resumed.phase, 'ready');
    assert.equal(resumed.verified, true);
    assert.equal(resumed.sha256, goodHash);
    assert.equal(seenRanges[0], undefined);
    assert.equal(seenRanges[1], `bytes=${16 * 1024}-`);
    assert.equal(seenIfRanges[1], assetEtag);

    // Explicit cancel while paused removes `.part` and returns to `available` at 0 bytes.
    const dataDir2 = path.join(tmpDir, 'profile-cancel-paused');
    let chunk2Sent!: () => void;
    const chunk2Promise = new Promise<void>((resolve) => { chunk2Sent = resolve; });
    holdAfterFirstChunk = true;
    firstChunkSent = chunk2Sent;

    const updater2 = new AppUpdater(dataDir2, () => undefined, {
        currentVersion: '0.1.0',
        manifestUrl,
        platform: 'linux',
        arch: 'x64',
        env: fakeEnv,
    });
    await updater2.check({ force: true, silent: false });
    const dl2 = updater2.download();
    await chunk2Promise;
    await new Promise((resolve) => setTimeout(resolve, 40));
    const paused2 = await updater2.pause();
    await dl2;
    assert.equal(paused2.phase, 'paused');
    assert.equal(paused2.downloadedBytes, 16 * 1024);

    const discarded = await updater2.cancel();
    assert.equal(discarded.phase, 'available');
    assert.equal(discarded.downloadedBytes, 0);
    const leftFiles = await readdir(path.join(dataDir2, 'updates', 'staging')).catch(() => []);
    assert.equal(leftFiles.length, 0, 'cancel() while paused must remove .part');
});

test('AppUpdater recovers automatically from weak connections: repeated mid-stream drops, stalls, 503s, retry exhaustion preserving .part, and 200 fallback', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'xratu-updater-flaky-'));
    t.after(async () => {
        applyNetworkConfig(defaultNetworkConfig);
        await rm(tmpDir, { recursive: true, force: true });
    });

    const payload = Buffer.alloc(40 * 1024);
    for (let i = 0; i < payload.byteLength; i += 1) {
        payload[i] = (i * 13 + 7) & 0xff;
    }
    const goodHash = sha256Hex(payload);
    const filename = 'xratu-0.4.0-win-x64.exe';

    type ServerMode = 'flaky' | 'stallOnce' | 'hardFailAfterChunk' | 'ignoreRange';
    let mode: ServerMode = 'flaky';
    let assetRequests = 0;
    let transient503Remaining = 2;
    let stalledOnce = false;
    let failAll = false;
    const rangesSeen: Array<string | undefined> = [];

    const server = http.createServer((req, res) => {
        const urlPath = req.url ?? '/';
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

        if (urlPath === '/latest.json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                schemaVersion: 1,
                version: '0.4.0',
                tag: 'v0.4.0',
                publishedAt: '2026-12-15T11:00:00Z',
                releaseUrl: 'https://github.com/thesamehosuh/xratu/releases/tag/v0.4.0',
                assets: {
                    'win32-x64': {
                        filename,
                        url: `${origin}/assets/${filename}`,
                        sha256: goodHash,
                        size: payload.byteLength,
                        installKind: 'nsis',
                    },
                },
            }));
            return;
        }

        if (urlPath === `/assets/${filename}`) {
            assetRequests += 1;
            const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
            rangesSeen.push(rangeHeader);

            let start = 0;
            if (rangeHeader) {
                const m = /^bytes=(\d+)-$/i.exec(rangeHeader);
                if (m) start = Number.parseInt(m[1], 10);
            }

            if (failAll) {
                res.writeHead(503, { 'Retry-After': '0' });
                res.end('down');
                return;
            }

            if (mode === 'flaky') {
                // Inject 503s mid-download, plus drop TCP every 8 KiB (5 drops across 40 KiB,
                // exceeding maxConsecutiveRetries=2 to prove progress resets the retry counter).
                if (start > 0 && transient503Remaining > 0) {
                    transient503Remaining -= 1;
                    res.writeHead(503, { 'Retry-After': '0' });
                    res.end('temporarily unavailable');
                    return;
                }
                const remaining = payload.subarray(start);
                const status = start > 0 ? 206 : 200;
                const headers: Record<string, string> = {
                    'Content-Length': String(remaining.byteLength),
                    'Accept-Ranges': 'bytes',
                };
                if (start > 0) {
                    headers['Content-Range'] = `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}`;
                }
                res.writeHead(status, headers);
                const chunkSize = 8 * 1024;
                if (remaining.byteLength > chunkSize) {
                    res.write(remaining.subarray(0, chunkSize), () => {
                        // Brief delay lets the client consume the 8 KiB chunk before TCP drops mid-stream.
                        setTimeout(() => res.socket?.destroy(), 15);
                    });
                    return;
                }
                res.end(remaining);
                return;
            }

            if (mode === 'stallOnce') {
                const remaining = payload.subarray(start);
                const status = start > 0 ? 206 : 200;
                const headers: Record<string, string> = {
                    'Content-Length': String(remaining.byteLength),
                    'Accept-Ranges': 'bytes',
                };
                if (start > 0) {
                    headers['Content-Range'] = `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}`;
                }
                res.writeHead(status, headers);
                if (!stalledOnce) {
                    stalledOnce = true;
                    res.write(remaining.subarray(0, 10 * 1024));
                    // Intentionally hang without ending; client stall watchdog must recover!
                    return;
                }
                res.end(remaining);
                return;
            }

            if (mode === 'hardFailAfterChunk') {
                if (start === 0) {
                    res.writeHead(200, { 'Content-Length': String(payload.byteLength) });
                    res.write(payload.subarray(0, 12 * 1024), () => {
                        failAll = true;
                        setTimeout(() => res.socket?.destroy(), 15);
                    });
                    return;
                }
                const remaining = payload.subarray(start);
                res.writeHead(206, {
                    'Content-Length': String(remaining.byteLength),
                    'Content-Range': `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}`,
                });
                res.end(remaining);
                return;
            }

            if (mode === 'ignoreRange') {
                // Server ignores Range and always sends 200 OK with full payload.
                res.writeHead(200, { 'Content-Length': String(payload.byteLength) });
                if (assetRequests === 1) {
                    res.write(payload.subarray(0, 10 * 1024), () => {
                        setTimeout(() => res.socket?.destroy(), 15);
                    });
                    return;
                }
                res.end(payload);
                return;
            }
        }

        res.writeHead(404);
        res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const port = (server.address() as AddressInfo).port;
    const manifestUrl = `http://127.0.0.1:${port}/latest.json`;
    applyNetworkConfig({ ...defaultNetworkConfig, offline: false });

    // 1. Repeated mid-stream drops + 503s: completes cleanly and verifies SHA-256.
    const events: ServiceEventPayload[] = [];
    const flakyUpdater = new AppUpdater(path.join(tmpDir, 'p-flaky'), (ev) => events.push(ev), {
        currentVersion: '0.1.0',
        manifestUrl,
        platform: 'win32',
        arch: 'x64',
        maxConsecutiveRetries: 2,
        maxTotalAttempts: 15,
        retryBaseDelayMs: 5,
        retryMaxDelayMs: 20,
    });
    await flakyUpdater.check({ force: true, silent: false });
    const flakyRes = await flakyUpdater.download();
    assert.equal(flakyRes.phase, 'ready');
    assert.equal(flakyRes.verified, true);
    assert.equal(flakyRes.sha256, goodHash);
    assert.ok(rangesSeen.includes('bytes=8192-'), 'Must resume from 8 KiB after first drop');
    assert.ok(rangesSeen.includes('bytes=32768-'), 'Must advance across all 5 drops');
    assert.ok(
        events.some((ev) => ev.type === 'appUpdateChanged' && ev.state.retryAttempt === 1),
        'Must emit retry telemetry during transient failures',
    );

    // 2. Silent socket stall: watchdog aborts stalled socket and resumes cleanly via Range.
    mode = 'stallOnce';
    rangesSeen.length = 0;
    const stallUpdater = new AppUpdater(path.join(tmpDir, 'p-stall'), () => undefined, {
        currentVersion: '0.1.0',
        manifestUrl,
        platform: 'win32',
        arch: 'x64',
        stallTimeoutMs: 80,
        retryBaseDelayMs: 5,
        retryMaxDelayMs: 20,
    });
    await stallUpdater.check({ force: true, silent: false });
    const stallRes = await stallUpdater.download();
    assert.equal(stallRes.phase, 'ready');
    assert.equal(stallRes.verified, true);
    assert.ok(rangesSeen.includes(`bytes=${10 * 1024}-`), 'Stall watchdog must resume from 10 KiB');

    // 3. Exhausting retries preserves `.part` and `downloadedBytes` so user can resume later.
    mode = 'hardFailAfterChunk';
    failAll = false;
    rangesSeen.length = 0;
    const exhaustUpdater = new AppUpdater(path.join(tmpDir, 'p-exhaust'), () => undefined, {
        currentVersion: '0.1.0',
        manifestUrl,
        platform: 'win32',
        arch: 'x64',
        maxConsecutiveRetries: 2,
        retryBaseDelayMs: 5,
        retryMaxDelayMs: 10,
    });
    await exhaustUpdater.check({ force: true, silent: false });
    const failedRes = await exhaustUpdater.download();
    assert.equal(failedRes.phase, 'error');
    assert.equal(failedRes.errorCode, 'downloadFailed');
    assert.equal(failedRes.downloadedBytes, 12 * 1024, 'Must preserve partial bytes on retry exhaustion');

    // Once network recovers, clicking download again resumes from 12 KiB instead of 0!
    failAll = false;
    rangesSeen.length = 0;
    const recoveredRes = await exhaustUpdater.download();
    assert.equal(recoveredRes.phase, 'ready');
    assert.equal(recoveredRes.verified, true);
    assert.equal(rangesSeen[0], `bytes=${12 * 1024}-`);

    // 4. Server that ignores Range (returns 200 OK) cleanly truncates and verifies without corruption.
    mode = 'ignoreRange';
    assetRequests = 0;
    const fallbackUpdater = new AppUpdater(path.join(tmpDir, 'p-fallback'), () => undefined, {
        currentVersion: '0.1.0',
        manifestUrl,
        platform: 'win32',
        arch: 'x64',
        retryBaseDelayMs: 5,
        retryMaxDelayMs: 10,
    });
    await fallbackUpdater.check({ force: true, silent: false });
    const fallbackRes = await fallbackUpdater.download();
    assert.equal(fallbackRes.phase, 'ready');
    assert.equal(fallbackRes.verified, true);
    assert.equal(fallbackRes.sha256, goodHash);
});
