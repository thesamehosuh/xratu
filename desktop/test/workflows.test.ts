import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NotificationPolicy } from '../host/notification-policy';
import { UsageLedger } from '../host/usage-ledger';
import { PullRequestManager } from '../host/pr-manager';
import { DownloadManager } from '../host/download-manager';
import { SchedulerManager } from '../host/scheduler-manager';
import { ProjectStore, scratchFolderName } from '../host/project-store';
import { LocalSessionStore } from '../../packages/engine/src/local/localSessionStore';
import { createGitWorktree, removeGitWorktree } from '../host/git-ops';
import { listProjectDirectory } from '../host/browse-project-folders';
import { applyNetworkConfig, buildProxyEnvForSubprocess } from '../host/network-policy';
import { detectCliEngines } from '../host/cli-engines';
import { credentialRequest } from '../shared/credential-broker';
import { defaultDesktopPrefs, desktopPrefsSchema } from '../shared/workflow-contracts';
import { formatModelDisplayName, safeConnectionDisplayLabel } from '../../webview-ui/src/desktopConnections';

test('notification ownership follows external origin across clients and desktop takeover', () => {
    const policy = new NotificationPolicy(false);
    assert.equal(policy.allows('project', 'desktop'), true);
    for (const client of ['telegram', 'discord', 'cli', 'mcp', 'sdk']) {
        policy.observe('project', client, true);
        assert.equal(policy.allows('project', client), false);
        assert.equal(policy.allows('another-project', client), true);
        policy.observe('project', client, true); // persisted completion/reconnection
        assert.equal(policy.allows('project', client), false);
        policy.observe('project', client, false); // a subsequent desktop turn
        assert.equal(policy.allows('project', client), true);
    }
    const apiOnly = new NotificationPolicy(true);
    apiOnly.observe('project', 'desktop', false);
    assert.equal(apiOnly.allows('project', 'desktop'), false);
    assert.equal(apiOnly.allows('project', 'unobserved-child'), false);
});

test('UsageLedger persists dual USD + IRT spend strictly separately with gateway rates & model overrides', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-usage-test-'));
    try {
        const ledger = new UsageLedger(dir);

        // Configure Iranian gateway Toman/USD rate for api.avalai.ir
        await ledger.saveGatewayRate({
            host: 'api.avalai.ir',
            tomanPerUsd: 90_000,
            markupPercent: 10,
        });

        // Record international USD turn (OpenAI gpt-4o)
        await ledger.record({
            model: 'gpt-4o',
            endpoint: 'https://api.openai.com/v1',
            inputTokens: 1_000_000,
            outputTokens: 500_000,
            cachedTokens: 0,
        });

        // Record Iranian Toman turn (Avalai gpt-4o)
        await ledger.record({
            model: 'gpt-4o',
            endpoint: 'https://api.avalai.ir/v1',
            inputTokens: 1_000_000,
            outputTokens: 0,
        });

        // Reload from disk in a fresh instance to verify durability
        const reloaded = new UsageLedger(dir);
        const state = await reloaded.getState();

        // USD = 2.5 + 5.0 = 7.50
        assert.ok(Math.abs(state.allTime.USD - 7.5) < 0.001);
        // IRT = 2.5 * 90000 * 1.1 = 247500
        assert.equal(Math.round(state.allTime.IRT), 247_500);
        assert.equal(state.providers.length, 2);
        assert.equal(state.gatewayRates.length, 1);
        assert.equal(state.gatewayRates[0].host, 'api.avalai.ir');

        // Model override persistence & removal
        const afterOverride = await reloaded.saveModelPricing('local-custom', 100, 200, null, 'IRT');
        const customRate = afterOverride.rates.find((r) => r.id === 'local-custom');
        assert.equal(customRate?.source, 'override');
        assert.equal(customRate?.currency, 'IRT');

        const afterRemove = await reloaded.removeModelPricing('local-custom');
        assert.equal(afterRemove.rates.find((r) => r.id === 'local-custom'), undefined);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('Native Codex uses verified cached-token rates and keeps explicit zero provider costs', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-native-rates-'));
    try {
        // A catalog entry inferred from another provider must not price a native subscription.
        const ledger = new UsageLedger(dir, () => ({ input: 99, output: 99 }));
        await ledger.record({ model: 'gpt-6.1-terra', endpoint: 'cli://codex', inputTokens: 1_000_000, cachedTokens: 900_000, outputTokens: 10_000 });
        await ledger.record({ model: 'gpt-6-luna', endpoint: 'cli://codex', inputTokens: 2_000_000, cachedTokens: 1_900_000, outputTokens: 10_000 });
        await ledger.record({ model: 'gpt-4o', endpoint: 'cli://opencode', inputTokens: 1000, outputTokens: 100, costUsd: 0 });
        const state = await ledger.getState();
        const terra = state.rates.find(rate => rate.id === 'gpt-6.1-terra');
        const luna = state.rates.find(rate => rate.id === 'gpt-6-luna');
        assert.equal(terra?.inputRate, 1);
        assert.equal(terra?.cachedRate, 0.05);
        assert.equal(terra?.outputRate, 5);
        assert.ok(Math.abs((terra?.USD ?? 0) - 0.195) < 1e-10);
        assert.ok(Math.abs((luna?.USD ?? 0) - 0.034) < 1e-10);
        assert.equal(state.providers.find(provider => provider.host === 'codex')?.label, 'Codex');
        assert.equal(state.providers.find(provider => provider.host === 'opencode')?.label, 'OpenCode');
        assert.equal(state.rates.find(rate => rate.id === 'gpt-4o')?.USD, 0);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('PullRequestManager links, persists, watches, refreshes, and unlinks GitHub PRs cleanly', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-pr-test-'));
    const events: unknown[] = [];
    let fetchCount = 0;
    try {
        const mgr = new PullRequestManager(dir, (ev) => events.push(ev), async (target) => {
            fetchCount++;
            return {
                title: `PR #${target.number} title`,
                state: 'open',
                isDraft: false,
                headBranch: 'feat/d3',
                baseBranch: 'main',
                headSha: 'a'.repeat(40),
                mergeability: 'clean',
                reviewDecision: 'APPROVED',
                checks: [{ name: 'test', status: fetchCount === 1 ? 'pending' : 'success', required: true, url: null }],
                comments: [],
                commentCount: 0,
                author: { login: 'hosuh' },
                syncedAt: new Date().toISOString(),
            };
        });

        const projectId = '11111111-1111-4111-8111-111111111111';
        const sessionId = '22222222-2222-4222-8222-222222222222';
        const linked = await mgr.link(projectId, sessionId, 'https://github.com/TheSameHosuh/xratu-desktop/pull/77', { watch: true });
        assert.equal(linked.links.length, 1);
        assert.equal(linked.links[0].snapshot?.title, 'PR #77 title');
        assert.equal(linked.links[0].watch, true);
        assert.equal(linked.links[0].snapshot?.checks[0].status, 'pending');

        const refreshed = await mgr.refresh(projectId, sessionId);
        assert.equal(refreshed.links[0].snapshot?.checks[0].status, 'success');

        const unwatched = await mgr.setWatch(projectId, sessionId, linked.links[0].url, false);
        assert.equal(unwatched.links[0].watch, false);

        const unlinked = await mgr.unlink(projectId, sessionId, linked.links[0].url);
        assert.equal(unlinked.links.length, 0);
        assert.ok(events.length >= 4);
        mgr.shutdown();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('DownloadManager downloads loopback files, verifies SHA-256 checksums, and rejects mismatches', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-dl-test-'));
    const payload = Buffer.from('Hello from Xratu Desktop verified download!\n', 'utf8');
    const goodHash = createHash('sha256').update(payload).digest('hex');
    const badHash = '0'.repeat(64);

    const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
        res.end(payload);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/artifact.txt`;

    try {
        const mgr = new DownloadManager(dir, () => undefined);
        const owner = { projectId: '33333333-3333-4333-8333-333333333333', sessionId: '44444444-4444-4444-8444-444444444444' };
        const [goodStart, badStart] = await Promise.all([
            mgr.start({ url, filename: 'good.txt', sha256: goodHash, route: 'direct' }, undefined, owner),
            mgr.start({ url, filename: 'bad.txt', sha256: badHash, route: 'direct' }, undefined, owner),
        ]);
        assert.notEqual(goodStart.id, badStart.id);
        assert.equal(path.basename(goodStart.path), 'good.txt');
        assert.equal(path.basename(badStart.path), 'bad.txt');

        const signal = AbortSignal.timeout(5_000);
        const [good, bad, otherThread] = await Promise.all([
            mgr.wait(goodStart.id, owner, signal),
            mgr.wait(badStart.id, owner, signal),
            mgr.wait(goodStart.id, { ...owner, sessionId: owner.projectId }, signal),
        ]);
        assert.equal(otherThread, undefined);
        assert.equal(good?.status, 'completed');
        assert.equal(await readFile(good!.path, 'utf8'), payload.toString('utf8'));
        assert.equal(bad?.status, 'failed');
        assert.equal(bad?.error, 'downloadChecksumError');
        const reloaded = await new DownloadManager(dir, () => undefined).list();
        assert.deepEqual(new Set(reloaded.map(record => record.id)), new Set([goodStart.id, badStart.id]));
        mgr.shutdown();
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
    }
});

test('DownloadManager has no 512 MiB default cap and honors explicit maxBytes when provided', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-dl-large-'));
    const twoGiB = 2 * 1024 * 1024 * 1024;
    let openLargeRes: http.ServerResponse | undefined;
    let firstChunkDelivered!: () => void;
    const firstChunkPromise = new Promise<void>((resolve) => { firstChunkDelivered = resolve; });

    const server = http.createServer((req, res) => {
        if (req.url === '/large.bin') {
            openLargeRes = res;
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(twoGiB) });
            res.write(Buffer.alloc(4096, 0x41), () => firstChunkDelivered());
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '1024' });
        res.end(Buffer.alloc(1024, 0x42));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
        // Default DownloadManager streams > 512 MiB files without failing with downloadTooLarge.
        let sawReceivingLarge = false;
        const unlimited = new DownloadManager(path.join(dir, 'unlimited'), (ev) => {
            if (ev.type === 'downloadsChanged' && ev.downloads.some((d) => d.total === twoGiB && d.received >= 4096)) {
                sawReceivingLarge = true;
            }
        });
        const started = await unlimited.start({ url: `http://127.0.0.1:${port}/large.bin`, route: 'direct' });
        await firstChunkPromise;
        await new Promise((resolve) => setTimeout(resolve, 60));
        const active = (await unlimited.list()).find((d) => d.id === started.id);
        assert.equal(active?.status, 'downloading');
        assert.equal(active?.total, twoGiB);
        assert.equal(active?.error, undefined);
        assert.ok(sawReceivingLarge || (active?.received ?? 0) >= 4096);
        await unlimited.act(started.id, 'cancel');
        openLargeRes?.destroy();
        unlimited.shutdown();

        // Explicit maxBytes cap still rejects oversized files cleanly.
        const owner = { projectId: '33333333-3333-4333-8333-333333333333', sessionId: '44444444-4444-4444-8444-444444444444' };
        const capped = new DownloadManager(path.join(dir, 'capped'), () => undefined, { maxBytes: 512 });
        const cappedStart = await capped.start({ url: `http://127.0.0.1:${port}/small.bin`, route: 'direct' }, undefined, owner);
        const cappedDone = await capped.wait(cappedStart.id, owner, AbortSignal.timeout(5_000));
        assert.equal(cappedDone?.status, 'failed');
        assert.equal(cappedDone?.error, 'downloadTooLarge');
        capped.shutdown();
    } finally {
        openLargeRes?.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
    }
});

test('Stopping a download wait leaves the transfer available for a later wait', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-download-wait-'));
    let incoming!: (res: http.ServerResponse) => void;
    const startedRequest = new Promise<http.ServerResponse>(resolve => { incoming = resolve; });
    const server = http.createServer((_req, res) => {
        res.write('part one');
        incoming(res);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const manager = new DownloadManager(dir, () => undefined);
    try {
        const owner = { projectId: '33333333-3333-4333-8333-333333333333', sessionId: '44444444-4444-4444-8444-444444444444' };
        const started = await manager.start({ url: `http://127.0.0.1:${port}/artifact.txt`, route: 'direct' }, undefined, owner);
        const controller = new AbortController();
        const rejected = assert.rejects(manager.wait(started.id, owner, controller.signal), { name: 'AbortError' });
        const response = await startedRequest;
        controller.abort();
        await rejected;
        assert.equal((await manager.list())[0].status, 'downloading');
        const final = manager.wait(started.id, owner, AbortSignal.timeout(5_000));
        response.end(' and part two');
        const done = await final;
        assert.equal(done?.status, 'completed');
        assert.equal(await readFile(started.path, 'utf8'), 'part one and part two');
    } finally {
        manager.shutdown();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
    }
});

test('SchedulerManager creates, pauses, manually triggers, ticks due routines, and persists across restart', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-sched-test-'));
    const ran: string[] = [];
    const projectId = '33333333-3333-4333-8333-333333333333';
    const sessionId = '44444444-4444-4444-8444-444444444444';
    try {
        const mgr = new SchedulerManager(
            dir,
            () => undefined,
            async (routine) => {
                ran.push(routine.title);
                return { sessionId };
            },
            async () => 'DemoRepo',
        );

        const created = await mgr.save({
            title: 'Nightly lint check',
            projectId,
            prompt: 'Run npm run lint and summarize issues.',
            mode: 'plan',
            schedule: { type: 'interval', everyMs: 60_000 },
        });
        assert.equal(created.length, 1);
        assert.equal(created[0].projectName, 'DemoRepo');
        assert.ok(created[0].nextRunAt && created[0].nextRunAt > Date.now());

        const afterRun = await mgr.runNow(created[0].id);
        assert.deepEqual(ran, ['Nightly lint check']);
        assert.equal(afterRun[0].lastStatus, 'completed');
        assert.equal(afterRun[0].lastSessionId, sessionId);

        const paused = await mgr.toggle(created[0].id, false);
        assert.equal(paused[0].enabled, false);
        assert.equal(paused[0].nextRunAt, null);

        // Reload in new manager instance to confirm persistence
        const reloaded = new SchedulerManager(dir, () => undefined, async () => ({}), async () => 'DemoRepo');
        const list = await reloaded.list();
        assert.equal(list.length, 1);
        assert.equal(list[0].title, 'Nightly lint check');

        const afterDelete = await reloaded.delete(list[0].id);
        assert.equal(afterDelete.length, 0);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('ProjectStore persists resilience preferences (keepAwakeWhileWorking & desktopNotifications)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-resil-test-'));
    try {
        const store = new ProjectStore(dir, 'en');
        const saved = await store.handle({
            type: 'saveResilienceConfig',
            config: { keepAwakeWhileWorking: false, desktopNotifications: true },
        });
        assert.equal(saved.status, 'ok');
        if (saved.status === 'ok') {
            assert.deepEqual(saved.snapshot.resilience, {
                keepAwakeWhileWorking: false,
                desktopNotifications: true,
            });
        }
        const fresh = new ProjectStore(dir, 'en');
        const read = await fresh.handle({ type: 'read' });
        assert.equal(read.status, 'ok');
        if (read.status === 'ok') {
            assert.deepEqual(read.snapshot.resilience, {
                keepAwakeWhileWorking: false,
                desktopNotifications: true,
            });
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('desktopPrefsSchema validates strictly and ProjectStore persists desktopPrefs across reloads', async () => {
    assert.equal(desktopPrefsSchema.safeParse(defaultDesktopPrefs).success, true);
    assert.equal(desktopPrefsSchema.safeParse({ ...defaultDesktopPrefs, worktreeBranchPrefix: '../evil' }).success, false);
    assert.equal(desktopPrefsSchema.safeParse({ ...defaultDesktopPrefs, extraKey: true }).success, false);
    assert.equal(desktopPrefsSchema.safeParse({ ...defaultDesktopPrefs, wallpaperBlur: 99 }).success, false);
    assert.equal(desktopPrefsSchema.safeParse({ ...defaultDesktopPrefs, wallpaperOpacity: 150 }).success, false);

    // Legacy Phase E desktopPrefs without Phase F themePreset/wallpaper fields upgrade cleanly with defaults.
    const legacy = { ...defaultDesktopPrefs } as Record<string, unknown>;
    delete legacy.themePreset;
    delete legacy.wallpaper;
    delete legacy.wallpaperBlur;
    delete legacy.wallpaperOpacity;
    delete legacy.doubleEnterToSteer;
    const upgraded = desktopPrefsSchema.parse(legacy);
    assert.equal(upgraded.themePreset, 'xratu');
    assert.equal(upgraded.wallpaper, 'obsidian-mist');
    assert.equal(upgraded.wallpaperBlur, 0);
    assert.equal(upgraded.wallpaperOpacity, 20);
    assert.equal(upgraded.doubleEnterToSteer, true);
    assert.deepEqual(upgraded.keybindings, {});

    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-prefs-test-'));
    try {
        const store = new ProjectStore(dir, 'en');
        const nextPrefs = {
            ...defaultDesktopPrefs,
            replyLanguage: 'fa' as const,
            sendShortcut: 'mod-enter' as const,
            followUpBehavior: 'steer' as const,
            doubleEnterToSteer: false,
            toolDisplay: 'errors' as const,
            diffLayout: 'split' as const,
            diffHideWhitespace: true,
            autoWatchPrs: false,
            browserAgentAccess: false,
            browserDefaultViewport: 'mobile' as const,
            worktreeBranchPrefix: 'feat',
            worktreeRunSetupScripts: false,
            inAppToasts: false,
            confirmDeleteThread: false,
            wallpaper: 'custom' as const,
            wallpaperBlur: 0,
            wallpaperOpacity: 45,
            keybindings: { sidebar: 'Mod+Shift+B', palette: 'Mod+Shift+P' },
        };
        const saved = await store.handle({ type: 'saveDesktopPrefs', prefs: nextPrefs });
        assert.equal(saved.status, 'ok');
        if (saved.status === 'ok') {
            assert.deepEqual(saved.snapshot.desktopPrefs, nextPrefs);
        }
        const reloaded = new ProjectStore(dir, 'en');
        assert.deepEqual(await reloaded.getDesktopPrefs(), nextPrefs);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('createGitWorktree honors custom worktreeBranchPrefix cleanly', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-wt-prefix-'));
    const repo = path.join(dir, 'repo');
    const storage = path.join(dir, 'wt-store');
    const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Xratu Test',
        GIT_AUTHOR_EMAIL: 'test@xratu.local',
        GIT_COMMITTER_NAME: 'Xratu Test',
        GIT_COMMITTER_EMAIL: 'test@xratu.local',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    };
    try {
        execFileSync('git', ['init', '-b', 'main', repo], { env: gitEnv, windowsHide: true });
        execFileSync('git', ['-C', repo, 'config', 'user.name', 'Xratu Test'], { env: gitEnv, windowsHide: true });
        execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@xratu.local'], { env: gitEnv, windowsHide: true });
        await writeFile(path.join(repo, 'README.md'), '# test\n', 'utf8');
        execFileSync('git', ['-C', repo, 'add', '.'], { env: gitEnv, windowsHide: true });
        execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { env: gitEnv, windowsHide: true });

        const created = await createGitWorktree(storage, repo, { branchPrefix: 'dev' });
        assert.equal(created.ok, true);
        if (created.ok) {
            assert.ok(created.branch.startsWith('dev/'), `Expected branch starting with dev/, got ${created.branch}`);
            await removeGitWorktree(repo, created.worktreePath, false);
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('scratchFolderName emits a zero-padded, Windows-safe local timestamp', () => {
    assert.equal(scratchFolderName(new Date(2026, 0, 2, 3, 4, 5)), '2026-01-02_03-04-05');
    assert.doesNotMatch(scratchFolderName(new Date(2026, 11, 31, 23, 59, 59)), /[:\\/]/);
});

test('ProjectStore openScratch creates a timestamped folder under ~/.xratu/scratch, reuses it idempotently, and allows browsing Files tab', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-scratch-test-'));
    const home = await mkdtemp(path.join(os.tmpdir(), 'xratu-scratch-home-'));
    try {
        const store = new ProjectStore(dir, 'en', home);
        const first = await store.handle({ type: 'openScratch' });
        assert.equal(first.status, 'ok');
        if (first.status !== 'ok') return;
        assert.equal(first.snapshot.projects.length, 1);
        const scratch = first.snapshot.projects[0];
        assert.equal(scratch.scratch, true);
        const canonicalRoot = await realpath(path.join(await realpath(home), '.xratu', 'scratch'));
        assert.equal(path.dirname(scratch.path), canonicalRoot);
        // Windows-safe timestamp name: digits, dashes and underscores only (no ':').
        assert.match(path.basename(scratch.path), /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/);
        if (process.platform !== 'win32') {
            // Scratch folders hold chat files, so keep them owner-only.
            assert.equal((await stat(canonicalRoot)).mode & 0o777, 0o700);
            assert.equal((await stat(scratch.path)).mode & 0o777, 0o700);
        }
        assert.equal(first.snapshot.selectedFolderAvailable, true);
        // Files tab listing on scratch must succeed even with appData guard active
        const listing = await listProjectDirectory(scratch.path, dir, []);
        assert.equal(listing.status, 'directoryEntries');

        // Idempotent: the same scratch folder and project ID are reused, no new folder.
        const second = await store.handle({ type: 'openScratch' });
        assert.equal(second.status, 'ok');
        if (second.status === 'ok') {
            assert.equal(second.snapshot.projects.length, 1);
            assert.equal(second.snapshot.projects[0].scratch, true);
            assert.equal(second.snapshot.projects[0].path, scratch.path);
            assert.equal(second.snapshot.projects[0].id, scratch.id);
            assert.deepEqual(await readdir(canonicalRoot), [path.basename(scratch.path)]);
        }

        // A vanished scratch folder is recreated under the same root, keeping the project ID.
        await rm(scratch.path, { recursive: true, force: true });
        const third = await store.handle({ type: 'openScratch' });
        assert.equal(third.status, 'ok');
        if (third.status === 'ok') {
            assert.equal(third.snapshot.projects.length, 1);
            const recreated = third.snapshot.projects[0];
            assert.equal(recreated.id, scratch.id);
            assert.equal(path.dirname(recreated.path), canonicalRoot);
            assert.equal(third.snapshot.selectedFolderAvailable, true);
            assert.deepEqual(await readdir(canonicalRoot), [path.basename(recreated.path)]);
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
        await rm(home, { recursive: true, force: true });
    }
});

test('ProjectStore openScratch unarchives and reuses a scratch folder under the scratch root', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-scratch-archived-'));
    const home = await mkdtemp(path.join(os.tmpdir(), 'xratu-scratch-archived-home-'));
    const scratchId = '11111111-2222-4333-8444-555555555555';
    try {
        const canonicalHome = await realpath(home);
        await mkdir(path.join(canonicalHome, '.xratu', 'scratch', '2026-01-02_03-04-05'), { recursive: true });
        const scratchFolder = await realpath(path.join(canonicalHome, '.xratu', 'scratch', '2026-01-02_03-04-05'));
        await writeFile(path.join(dir, 'projects.json'), JSON.stringify({
            version: 1,
            locale: 'en',
            projects: [{ id: scratchId, name: 'Scratch', path: scratchFolder, scratch: true, archived: true }],
        }), 'utf8');
        const store = new ProjectStore(dir, 'en', home);
        const reply = await store.handle({ type: 'openScratch' });
        assert.equal(reply.status, 'ok');
        if (reply.status !== 'ok') return;
        assert.equal(reply.snapshot.projects.length, 1);
        const scratch = reply.snapshot.projects[0];
        assert.equal(scratch.id, scratchId);
        assert.equal(scratch.path, scratchFolder);
        assert.equal(scratch.archived, undefined);
        assert.equal(reply.snapshot.selectedFolderAvailable, true);
        // The archived folder is reused instead of creating a new timestamped one.
        assert.deepEqual(await readdir(path.dirname(scratchFolder)), ['2026-01-02_03-04-05']);
    } finally {
        await rm(dir, { recursive: true, force: true });
        await rm(home, { recursive: true, force: true });
    }
});

test('ProjectStore openScratch migrates stored scratch threads onto the new workspace', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-scratch-threads-'));
    const home = await mkdtemp(path.join(os.tmpdir(), 'xratu-scratch-threads-home-'));
    const legacyId = '22222222-3333-4444-8555-666666666666';
    const sessionId = '33333333-4444-4555-8666-777777777777';
    try {
        const legacyWorkspace = await realpath(home);
        const projectStorage = path.join(dir, 'projects', legacyId);
        const legacyStore = new LocalSessionStore(projectStorage);
        const created = await legacyStore.create(legacyWorkspace, 'xratu');
        await legacyStore.save(created.id, {
            workspace: legacyWorkspace,
            model: null,
            summary: null,
            localHistory: [{ role: 'user', content: 'legacy scratch' }],
            uiHistory: [{ id: sessionId, role: 'user', content: 'legacy scratch' }],
        });
        await writeFile(path.join(dir, 'projects.json'), JSON.stringify({
            version: 1,
            locale: 'en',
            projects: [{ id: legacyId, name: 'Scratch', path: legacyWorkspace, scratch: true, sessionId: created.id }],
        }), 'utf8');
        const store = new ProjectStore(dir, 'en', home);
        const reply = await store.handle({ type: 'openScratch' });
        assert.equal(reply.status, 'ok');
        if (reply.status !== 'ok') return;
        const scratch = reply.snapshot.projects[0];
        assert.equal(scratch.id, legacyId);
        assert.notEqual(scratch.path, legacyWorkspace);
        assert.equal(scratch.sessionId, created.id);

        const migratedStore = new LocalSessionStore(projectStorage);
        assert.equal((await migratedStore.list(legacyWorkspace)).length, 0, 'old workspace no longer owns the thread');
        const listed = await migratedStore.list(scratch.path);
        assert.equal(listed.length, 1);
        assert.equal(listed[0].id, created.id);
        assert.equal(listed[0].workspace, scratch.path);
        const loaded = await migratedStore.load(created.id);
        assert.equal(loaded?.workspace, scratch.path);
        assert.equal(loaded?.uiHistory[0].content, 'legacy scratch');
        assert.equal((await migratedStore.findCurrent(scratch.path, scratch.sessionId))?.id, created.id);
    } finally {
        await rm(dir, { recursive: true, force: true });
        await rm(home, { recursive: true, force: true });
    }
});

test('ProjectStore openScratch migrates legacy home, appData/scratch and deleted scratch entries onto the scratch root, preserving IDs', async () => {
    const legacyId = '11111111-2222-4333-8444-555555555555';
    const seed = async (legacyPath: (home: string, dir: string) => Promise<string>) => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-scratch-migrate-'));
        const home = await mkdtemp(path.join(os.tmpdir(), 'xratu-scratch-migrate-home-'));
        try {
            await writeFile(path.join(dir, 'projects.json'), JSON.stringify({
                version: 1,
                locale: 'en',
                projects: [{ id: legacyId, name: 'Scratch', path: await legacyPath(home, dir), scratch: true }],
            }), 'utf8');
            const store = new ProjectStore(dir, 'en', home);
            const migrated = await store.handle({ type: 'openScratch' });
            assert.equal(migrated.status, 'ok');
            if (migrated.status !== 'ok') return;
            const scratch = migrated.snapshot.projects[0];
            assert.equal(scratch.id, legacyId, 'migration must preserve the project ID so threads stay linked');
            assert.equal(scratch.scratch, true);
            const canonicalRoot = await realpath(path.join(await realpath(home), '.xratu', 'scratch'));
            assert.equal(path.dirname(scratch.path), canonicalRoot);
            assert.match(path.basename(scratch.path), /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/);
            assert.equal(migrated.snapshot.selectedFolderAvailable, true);
            // After migration the entry is reusable: a second call must not create another folder.
            const again = await store.handle({ type: 'openScratch' });
            assert.equal(again.status, 'ok');
            if (again.status === 'ok') {
                assert.equal(again.snapshot.projects.length, 1);
                assert.equal(again.snapshot.projects[0].path, scratch.path);
                assert.equal(again.snapshot.projects[0].id, legacyId);
                assert.deepEqual(await readdir(canonicalRoot), [path.basename(scratch.path)]);
            }
        } finally {
            await rm(dir, { recursive: true, force: true });
            await rm(home, { recursive: true, force: true });
        }
    };

    // Legacy 1: scratch pointed at the user's home directory.
    await seed(async (home) => realpath(home));

    // Legacy 2: scratch pointed at the old appData/scratch folder.
    await seed(async (_home, dir) => {
        const legacyScratch = path.join(dir, 'scratch');
        await mkdir(legacyScratch, { recursive: true });
        return realpath(legacyScratch);
    });

    // Legacy 3: the scratch folder was deleted; a fresh timestamped folder replaces it.
    await seed(async (_home, dir) => path.join(dir, 'deleted-scratch'));
});

test('buildProxyEnvForSubprocess avoids ALL_PROXY=http:// TLS breaks and strips mixed-case proxy/NO_PROXY on direct/offline', () => {
    try {
        applyNetworkConfig({
            offline: false,
            proxyMode: 'custom',
            proxyUrl: 'http://127.0.0.1:7890',
            noProxy: 'localhost',
        });
        const httpEnv = buildProxyEnvForSubprocess('proxy', { Http_Proxy: 'http://stale:1', NO_PROXY: 'stale.local', PATH: '/usr/bin' });
        assert.equal(httpEnv.HTTP_PROXY, 'http://127.0.0.1:7890');
        assert.equal(httpEnv.HTTPS_PROXY, 'http://127.0.0.1:7890');
        assert.equal(httpEnv.ALL_PROXY, undefined, 'must not set ALL_PROXY for http:// proxy URLs');
        assert.equal(httpEnv.all_proxy, undefined);
        assert.equal(httpEnv.Http_Proxy, undefined);

        const directEnv = buildProxyEnvForSubprocess('direct', { HTTP_PROXY: 'http://stale:1', NO_PROXY: 'stale.local', PATH: '/usr/bin' });
        assert.equal(directEnv.HTTP_PROXY, undefined);
        assert.equal(directEnv.NO_PROXY, undefined);
        assert.equal(directEnv.no_proxy, undefined);

        applyNetworkConfig({
            offline: false,
            proxyMode: 'custom',
            proxyUrl: 'socks5h://127.0.0.1:1080',
            noProxy: '',
        });
        const socksEnv = buildProxyEnvForSubprocess('proxy', { PATH: '/usr/bin' });
        assert.equal(socksEnv.ALL_PROXY, 'socks5h://127.0.0.1:1080');
    } finally {
        applyNetworkConfig({ offline: false, proxyMode: 'off', proxyUrl: '', noProxy: '' });
    }
});

test('formatModelDisplayName normalizes hyphenated slugs and safeConnectionDisplayLabel masks user emails', () => {
    assert.equal(formatModelDisplayName('gpt-6.2-sol', 'GPT-6.2-Sol'), 'GPT 6.2 Sol');
    assert.equal(formatModelDisplayName('gpt-6.1-terra', 'GPT-6.1 Terra'), 'GPT-6.1 Terra');
    assert.equal(formatModelDisplayName('claude-sonnet-4-6'), 'Claude Sonnet 4.6');
    assert.equal(safeConnectionDisplayLabel({ providerId: 'chatgpt-codex', auth: 'oauth', label: 'alice@example.com' }), 'ChatGPT Codex');
    assert.equal(safeConnectionDisplayLabel({ providerId: 'openai', label: 'bob@company.io', endpoint: 'https://api.openai.com/v1' }), 'OpenAI');
    assert.equal(safeConnectionDisplayLabel({ providerId: 'openai', label: 'Work Key', endpoint: 'https://api.openai.com/v1' }), 'Work Key');
    // Confirm OAuth keyring ownerId UUID format matches credentialRequest schema
    const parsed = credentialRequest.safeParse({
        operation: 'unseal',
        id: '11111111-1111-4111-8111-111111111111',
        ownerId: '8d4f2b5a-6e7c-4f91-a2b3-9c8d7e6f5a4b',
        endpoint: 'xratu-oauth://openai-chatgpt/acct-1',
        sealed: 'YWJjZGVm',
    });
    assert.equal(parsed.success, true);
});

test('detectCliEngines polls real Codex models from CODEX_HOME/models_cache.json in priority order', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-codex-cache-'));
    const prevCodexHome = process.env.CODEX_HOME;
    try {
        const fakeCodex = path.join(tmp, process.platform === 'win32' ? 'codex.cmd' : 'codex');
        await writeFile(
            fakeCodex,
            process.platform === 'win32' ? '@echo off\r\necho codex-cli 0.99.0\r\n' : '#!/bin/sh\necho "codex-cli 0.99.0"\n',
            { mode: 0o755 },
        );
        await writeFile(
            path.join(tmp, 'config.toml'),
            'model = "gpt-6-luna"\n',
            'utf8',
        );
        await writeFile(
            path.join(tmp, 'models_cache.json'),
            JSON.stringify({
                models: [
                    { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide', priority: 0 },
                    { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', visibility: 'list', priority: 2 },
                    { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', priority: 1 },
                    { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', priority: 3, context_window: 272000, effective_context_window_percent: 95 },
                ],
            }),
            'utf8',
        );
        process.env.CODEX_HOME = tmp;
        const detected = await detectCliEngines({
            activeEngine: 'xratu',
            customPaths: { codex: fakeCodex },
        });
        const codex = detected.find((e) => e.id === 'codex');
        assert.ok(codex?.available);
        assert.deepEqual(
            codex?.models?.map((m) => m.id),
            ['default', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-luna'],
        );
        assert.equal(codex?.models?.find((m) => m.id === 'gpt-6-luna')?.contextWindow, 272000);
        assert.equal(codex?.models?.find((m) => m.id === 'default')?.contextWindow, 272000);
    } finally {
        if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = prevCodexHome;
        await rm(tmp, { recursive: true, force: true });
    }
});
