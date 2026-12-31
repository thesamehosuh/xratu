import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ProjectedProject } from '../shared/contracts';
import {
    defaultBuiltinProxyConfig,
    defaultNetworkConfig,
    isAnthropicUnsupportedRegion,
    isClaudeAutoSwitchRoute,
    normalizeBuiltinProxyConfig,
    resolveClaudeSafeProxyRoute,
    type NetworkConfig,
    type ResolvedBuiltinProxyConfig,
} from '../shared/network';
import type { ServiceEventPayload, ThreadSnapshot } from '../shared/thread-contracts';
import { DownloadManager } from '../host/download-manager';
import {
    CLAUDE_HOST_SESSION_VARIABLES,
    isClaudeCrossEngineSubagentBlocked,
    isClaudeScheduledRoutineBlocked,
    probeOpenCodeCliModel,
    sanitizeClaudeProcessEnv,
} from '../host/cli-engines';
import { MihomoManager, resolveMihomoBinary, type ProxyKeyringAdapter } from '../host/mihomo-manager';
import { extractFileFromTar } from '../host/opencode-installer';
import { isOpenCodeFreeModel, shouldTriggerFallbackModel } from '../../packages/engine/src/engines/cliEngines';
import { generateMihomoConfig } from '../../packages/engine/src/network/mihomoConfig';
import { classifyOpenCodeRotatableError, isLikelyInfoBannerNode } from '../../packages/engine/src/network/smartHunter';
import { parseSubscriptionPayload } from '../../packages/engine/src/network/subscriptionParser';
import {
    applyNetworkConfig,
    buildProxyEnvForSubprocess,
    resolveProxyUrlForRoute, getProxyDispatcherForUrlAsync,
    getBrowserProxyConfig,
    selectDownloadRoute,
    setMihomoManager,
    testNetworkRouteNow,
} from '../host/network-policy';
import {
    classifyOpenCodeCliRetryError,
    resolveNativeOpenCodeRouteNode,
    resolveOpenCodeCliAttemptedNode,
    Threads,
} from '../host/threads';
import { defaultEngineConfig } from '../shared/orchestration-contracts';

function makeMockKeyring(): ProxyKeyringAdapter {
    const store = new Map<string, string>();
    return {
        async seal(ownerId, endpoint, key) {
            const token = `sealed:${randomUUID()}`;
            store.set(`${ownerId}:${endpoint}:${token}`, key);
            return token;
        },
        async unseal(ownerId, endpoint, sealed) {
            return store.get(`${ownerId}:${endpoint}:${sealed}`);
        },
    };
}

function parseBasicProxyAuth(header: string | undefined): { user: string; pass: string } | null {
    if (!header || !header.toLowerCase().startsWith('basic ')) return null;
    const raw = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const idx = raw.indexOf(':');
    if (idx < 0) return null;
    return { user: raw.slice(0, idx), pass: raw.slice(idx + 1) };
}

async function startMockMihomoController(delayForNode?: (id: string) => number | null) {
    const selected: Record<string, string> = {};
    const tested: string[] = [];
    let reloadCount = 0;
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
            const url = req.url || '/';
            if (url === '/version') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ version: 'v1.19.34-mock' }));
                return;
            }
            if (url.startsWith('/configs') && req.method === 'PUT') {
                reloadCount += 1;
                res.writeHead(204);
                res.end();
                return;
            }
            if (url.startsWith('/proxies/') && req.method === 'PUT') {
                const group = decodeURIComponent(url.slice('/proxies/'.length));
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { name?: string };
                if (body.name) selected[group] = body.name;
                res.writeHead(204);
                res.end();
                return;
            }
            if (url.startsWith('/proxies/') && url.includes('/delay')) {
                const nodeId = decodeURIComponent(url.slice('/proxies/'.length).split('/delay')[0]);
                tested.push(nodeId);
                const delay = delayForNode ? delayForNode(nodeId) : 38;
                if (delay === null) {
                    res.writeHead(504);
                    res.end();
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ delay }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ proxies: {} }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    return {
        url: `http://127.0.0.1:${port}`,
        selected,
        tested,
        getReloadCount: () => reloadCount,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

async function startMockHttpsConnectProxy(
    tmpDir: string,
    handler: (ctx: {
        method: string;
        targetUrl: string;
        proxyUser: string;
        bodyText: string;
        res: http.ServerResponse;
    }) => void,
) {
    const keyFile = path.join(tmpDir, 'mock-tls-key.pem');
    const certFile = path.join(tmpDir, 'mock-tls-cert.pem');
    execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', keyFile,
        '-out', certFile,
        '-days', '1',
        '-subj', '/CN=opencode.ai',
        '-addext', 'subjectAltName=DNS:opencode.ai,DNS:api.openai.com',
    ], { stdio: 'ignore' });
    const [key, cert] = await Promise.all([fs.readFile(keyFile), fs.readFile(certFile)]);

    // Map internal upstream client ephemeral port -> CONNECT Proxy-Authorization user + target host
    const tunnelMeta = new Map<number, { user: string; host: string }>();

    const tlsServer = https.createServer({ key, cert }, (req, res) => {
        const meta = tunnelMeta.get(req.socket.remotePort ?? -1) ?? { user: '', host: '' };
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
            handler({
                method: req.method || 'GET',
                targetUrl: `https://${meta.host}${req.url || ''}`,
                proxyUser: meta.user,
                bodyText: Buffer.concat(chunks).toString('utf8'),
                res,
            });
        });
    });
    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
    const tlsPort = (tlsServer.address() as { port: number }).port;

    const proxyServer = http.createServer((_req, res) => {
        res.writeHead(405);
        res.end();
    });
    proxyServer.on('connect', (req, clientSocket, head) => {
        const auth = parseBasicProxyAuth(req.headers['proxy-authorization'] as string | undefined);
        const host = String(req.url || '').split(':')[0] || '';
        const upstream = net.connect(tlsPort, '127.0.0.1', () => {
            if (upstream.localPort) {
                tunnelMeta.set(upstream.localPort, { user: auth?.user ?? '', host });
            }
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head?.length) upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });
        const cleanup = () => {
            if (upstream.localPort) tunnelMeta.delete(upstream.localPort);
        };
        upstream.on('close', cleanup);
        upstream.on('error', () => { cleanup(); clientSocket.destroy(); });
        clientSocket.on('error', () => { cleanup(); upstream.destroy(); });
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const port = (proxyServer.address() as { port: number }).port;

    return {
        port,
        close: async () => {
            await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
            await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
        },
    };
}

async function waitForThreadIdle(
    threads: Threads,
    project: ProjectedProject,
    sessionId: string,
    timeoutMs = 15_000,
): Promise<ThreadSnapshot> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const snap = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId });
        if (snap.status === 'thread' && snap.thread.run === null && snap.thread.messages.length >= 2) {
            return snap.thread;
        }
        await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('Timed out waiting for thread to finish');
}

const SAMPLE_TWO_NODES = [
    'vless://11111111-2222-3333-4444-555555555555@de-alpha.example.net:443?security=tls&sni=de-alpha.example.net#DE%20Alpha',
    'trojan://topsecret-password-999@nl-beta.example.net:443?sni=nl-beta.example.net#NL%20Beta',
].join('\n');

test('Opening-thread latency probes cover the whole pool, coalesce, stream results, and preserve sticky routes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-passive-latency-'));
    let pinnedId = '';
    const ctrl = await startMockMihomoController(id => id === pinnedId ? null : 12);
    let netCfg: NetworkConfig = { ...defaultNetworkConfig, proxyMode: 'builtin', builtin: { ...defaultBuiltinProxyConfig } };
    const events: ServiceEventPayload[] = [];
    const mgr = new MihomoManager({
        dataDir: dir, emitEvent: event => events.push(event), getNetworkConfig: () => netCfg,
        saveBuiltinConfig: async builtin => { netCfg = { ...netCfg, builtin }; },
        getSystemProxy: async () => null,
        mockEndpoints: { controllerUrl: ctrl.url, controllerSecret: 'test', muxPort: 18890, muxPassword: 'test', browserPort: 18891, terminalPort: 18892 },
    });
    try {
        await mgr.addSubscription({ source: Array.from({ length: 121 }, (_, i) =>
            `trojan://fixture-password@node-${i}.example.net:443#Node%20${i}`).join('\n') });
        await mgr.ensureCoreRunning();
        pinnedId = mgr.allNodes()[0].id;
        await mgr.selectDefaultNode(pinnedId);
        await mgr.setProviderScopeRoute('foreign', `node:${pinnedId}`);
        const before = mgr.getStatus();
        const selections = { ...ctrl.selected };
        const eventCount = events.length;
        const first = mgr.testNodes({ target: 'general' });
        const simultaneous = mgr.testNodes({ target: 'general' });
        assert.equal(first, simultaneous, 'Rapid navigation shares the in-flight pool probe');
        const after = await first;
        assert.equal(new Set(ctrl.tested).size, 121, 'No 16/48/100-node truncation');
        assert.equal(ctrl.tested.length, 121, 'Overlapping probes do not duplicate traffic');
        assert.ok(after.nodes.every(node => node.testedAt !== null));
        assert.equal(after.activeNodeId, before.activeNodeId, 'A failed ping does not replace a sticky node');
        assert.equal(after.opencodeNodeId, before.opencodeNodeId);
        assert.equal(after.builtinConfig.foreignThreadRoute, `node:${pinnedId}`);
        assert.deepEqual(ctrl.selected, selections, 'Probes never write select-group routes');
        assert.ok(events.length > eventCount + 10, 'Probe progress is pushed in batches');
    } finally {
        await mgr.shutdown();
        await ctrl.close();
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('MihomoManager encrypts subscriptions with keyring master key, masks secrets, and supports memory-only fallback', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-proxy-vault-'));
    try {
        let netCfg: NetworkConfig = { ...defaultNetworkConfig, proxyMode: 'off' };
        const keyring = makeMockKeyring();

        const makeManager = (useKeyring: boolean) => new MihomoManager({
            dataDir: dir,
            emitEvent: () => undefined,
            keyring: useKeyring ? keyring : undefined,
            getNetworkConfig: () => netCfg,
            saveBuiltinConfig: async (next: ResolvedBuiltinProxyConfig) => {
                netCfg = { ...netCfg, builtin: next };
            },
            getSystemProxy: async () => null,
        });

        const mgr = makeManager(true);
        const imported = await mgr.addSubscription({ name: 'My Sub', source: SAMPLE_TWO_NODES });
        assert.equal(imported.importedCount, 2);
        assert.equal(imported.status.nodes.length, 2);

        // On-disk vault must exist and NEVER contain plaintext UUID, password, or server hostname
        const rawVault = await fs.readFile(path.join(dir, 'proxy', 'subscriptions.enc'), 'utf8');
        assert.ok(!rawVault.includes('11111111-2222'));
        assert.ok(!rawVault.includes('topsecret-password-999'));
        assert.ok(!rawVault.includes('de-alpha.example.net'));

        // Public status view masks source & server host
        assert.ok(!imported.status.subscriptions[0].maskedSource.includes('11111111'));
        assert.ok(!imported.status.nodes[0].serverMasked.includes('de-alpha'));

        // Fresh manager instance decrypts vault cleanly via keyring
        const reloaded = makeManager(true);
        await reloaded.initialize();
        assert.equal(reloaded.getStatus().nodes.length, 2);
        assert.equal(reloaded.getStatus().vaultState, 'unlocked');
        assert.equal(reloaded.getStatus().subscriptions[0].name, 'My Sub');

        netCfg = { ...netCfg, proxyMode: 'builtin' };
        const apiOnly = new MihomoManager({
            dataDir: dir, emitEvent: () => undefined, keyring, autoStart: false,
            getNetworkConfig: () => netCfg, saveBuiltinConfig: async () => undefined,
            getSystemProxy: async () => null,
        });
        await apiOnly.initialize();
        assert.equal(apiOnly.getStatus().nodes.length, 2);
        assert.equal(apiOnly.getStatus().coreState, 'stopped', 'API-only initialization must not start the built-in proxy');
        await apiOnly.shutdown();
        netCfg = { ...netCfg, proxyMode: 'off' };

        // A Node API host without Desktop's keyring must not call a saved vault empty
        // or generate a new master key over it when a subscription is imported.
        const keyBefore = await fs.readFile(path.join(dir, 'proxy', 'vault-key.json'));
        const vaultBefore = await fs.readFile(path.join(dir, 'proxy', 'subscriptions.enc'));
        for (const adapter of [undefined, { seal: async () => 'new-key', unseal: async () => undefined }]) {
            const locked = new MihomoManager({
                dataDir: dir, emitEvent: () => undefined, keyring: adapter,
                getNetworkConfig: () => netCfg, saveBuiltinConfig: async () => undefined,
                getSystemProxy: async () => null,
            });
            await locked.initialize();
            assert.equal(locked.getStatus().vaultState, 'locked');
            assert.equal(locked.getStatus().vaultMode, 'memory');
            await assert.rejects(() => locked.addSubscription({ source: SAMPLE_TWO_NODES }), /could not be unlocked/);
            assert.deepEqual(await fs.readFile(path.join(dir, 'proxy', 'vault-key.json')), keyBefore);
            assert.deepEqual(await fs.readFile(path.join(dir, 'proxy', 'subscriptions.enc')), vaultBefore);
            await locked.shutdown();
        }

        let available = false;
        const ctrl = await startMockMihomoController();
        try {
            netCfg = { ...netCfg, proxyMode: 'builtin' };
            const delayed = new MihomoManager({
                dataDir: dir, emitEvent: () => undefined, autoStart: false,
                keyring: { ...keyring, unseal: async (...args) => available ? keyring.unseal(...args) : undefined },
                getNetworkConfig: () => netCfg, saveBuiltinConfig: async () => undefined,
                getSystemProxy: async () => null,
                mockEndpoints: {
                    controllerUrl: ctrl.url, controllerSecret: 'ctrl-sec',
                    muxPort: 18893, muxPassword: 'mux-pw', browserPort: 18894, terminalPort: 18895,
                },
            });
            await delayed.initialize();
            assert.equal(delayed.getStatus().vaultState, 'locked');
            assert.equal(await delayed.ensureCoreRunning(), false, 'locked vault must not start Mihomo with 0 nodes');
            assert.equal(delayed.getStatus().coreState, 'stopped');
            available = true;
            await Promise.all([delayed.retryLockedVault(), delayed.retryLockedVault()]);
            assert.equal(delayed.getStatus().vaultState, 'unlocked');
            assert.equal(delayed.getStatus().nodes.length, 2);
            assert.equal(await delayed.ensureCoreRunning(), true);
            assert.equal(delayed.getStatus().coreState, 'running');
            assert.deepEqual(await fs.readFile(path.join(dir, 'proxy', 'subscriptions.enc')), vaultBefore);
            await delayed.shutdown();
            netCfg = { ...netCfg, proxyMode: 'off' };
        } finally {
            await ctrl.close();
        }

        // Memory-only fallback when no keyring is available (nothing written to subscriptions.enc)
        const memDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-proxy-mem-'));
        try {
            const memMgr = new MihomoManager({
                dataDir: memDir,
                emitEvent: () => undefined,
                getNetworkConfig: () => netCfg,
                saveBuiltinConfig: async (next) => { netCfg = { ...netCfg, builtin: next }; },
                getSystemProxy: async () => null,
            });
            const res = await memMgr.addSubscription({ source: SAMPLE_TWO_NODES });
            assert.equal(res.status.nodes.length, 2);
            assert.equal(res.status.vaultState, 'memory');
            await assert.rejects(() => fs.stat(path.join(memDir, 'proxy', 'subscriptions.enc')));
        } finally {
            await fs.rm(memDir, { recursive: true, force: true });
        }
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('NetworkPolicy multiplexes per-route IN-USER proxy URLs, bypasses Iranian gateways, and builds subprocess proxy env', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-proxy-mux-'));
    const ctrl = await startMockMihomoController();
    try {
        let netCfg: NetworkConfig = {
            ...defaultNetworkConfig,
            proxyMode: 'builtin',
            builtin: { ...defaultBuiltinProxyConfig, iranDirectBypass: true },
        };
        const mgr = new MihomoManager({
            dataDir: dir,
            emitEvent: () => undefined,
            getNetworkConfig: () => netCfg,
            saveBuiltinConfig: async (next) => { netCfg = { ...netCfg, builtin: next }; },
            getSystemProxy: async () => null,
            mockEndpoints: {
                controllerUrl: ctrl.url,
                controllerSecret: 'ctrl-sec',
                muxPort: 18890,
                muxPassword: 'mux-pw',
                browserPort: 18891,
                terminalPort: 18892,
            },
        });
        await mgr.addSubscription({ source: SAMPLE_TWO_NODES });
        await mgr.ensureCoreRunning();
        setMihomoManager(mgr);
        applyNetworkConfig(netCfg);

        const [nodeA, nodeB] = mgr.allNodes();
        assert.ok(nodeA && nodeB);

        // A refresh queued behind a selection must read the new pointer.
        const group = 'XRATU-OPENCODE';
        const selection = mgr.selectGroupProxy(group, nodeB.id);
        const refresh = mgr.selectGroupProxy(group, () => mgr.getStatus().opencodeNodeId ?? nodeA.id);
        assert.deepEqual(await Promise.all([selection, refresh]), [true, true]);
        assert.equal(ctrl.selected[group], nodeB.id);
        assert.equal(mgr.getStatus().opencodeNodeId, nodeB.id);
        await mgr.selectGroupProxy(group, nodeA.id);

        // Verify geo-block auto-rotation is ON by default and provider scopes default cleanly:
        // foreign -> fastest, Iranian -> auto (direct bypass), with independent saved choices.
        assert.equal(defaultBuiltinProxyConfig.geoBlockAutoRotation, true);
        assert.equal(defaultBuiltinProxyConfig.foreignThreadRoute, 'fastest');
        assert.equal(defaultBuiltinProxyConfig.iranianThreadRoute, 'auto');

        assert.equal(
            resolveProxyUrlForRoute('https://api.openai.com/v1/chat/completions', 'inherit', { subsystem: 'threads' }).proxyUrl,
            'http://fastest:mux-pw@127.0.0.1:18890',
        );
        assert.equal(
            resolveProxyUrlForRoute('https://api.avalai.ir/v1/chat/completions', 'inherit', { subsystem: 'threads' }).proxyUrl,
            null,
        );

        await mgr.setProviderScopeRoute('foreign', `node:${nodeA.id}`);
        applyNetworkConfig(netCfg);
        assert.equal(
            resolveProxyUrlForRoute('https://api.openai.com/v1/chat/completions', 'inherit', { subsystem: 'threads' }).proxyUrl,
            `http://n-${nodeA.id}:mux-pw@127.0.0.1:18890`,
        );
        // Foreign save must not overwrite Iranian scope
        assert.equal(
            resolveProxyUrlForRoute('https://api.avalai.ir/v1/chat/completions', 'inherit', { subsystem: 'threads' }).proxyUrl,
            null,
        );

        await mgr.setProviderScopeRoute('iranian', `node:${nodeB.id}`);
        applyNetworkConfig(netCfg);
        assert.equal(
            resolveProxyUrlForRoute('https://api.avalai.ir/v1/chat/completions', 'inherit', { subsystem: 'threads' }).proxyUrl,
            `http://n-${nodeB.id}:mux-pw@127.0.0.1:18890`,
        );
        // Iranian save must not overwrite foreign scope
        assert.equal(
            resolveProxyUrlForRoute('https://api.openai.com/v1/chat/completions', 'inherit', { subsystem: 'threads' }).proxyUrl,
            `http://n-${nodeA.id}:mux-pw@127.0.0.1:18890`,
        );

        assert.throws(() => resolveProxyUrlForRoute('https://opencode.ai/zen/v1', 'node:missing'), /unavailable/);
        assert.throws(() => buildProxyEnvForSubprocess('node:missing', {}, { subsystem: 'threads', isOpenCodeCli: true }), /unavailable/);

        // Per-entity IN-USER URLs
        assert.equal(
            resolveProxyUrlForRoute('https://api.openai.com/v1/chat/completions', `node:${nodeA.id}`).proxyUrl,
            `http://n-${nodeA.id}:mux-pw@127.0.0.1:18890`,
        );
        assert.equal(
            resolveProxyUrlForRoute('https://api.openai.com/v1/chat/completions', `node:${nodeB.id}`).proxyUrl,
            `http://n-${nodeB.id}:mux-pw@127.0.0.1:18890`,
        );
        assert.equal(
            resolveProxyUrlForRoute('https://api.openai.com/v1/chat/completions', 'fastest').proxyUrl,
            'http://fastest:mux-pw@127.0.0.1:18890',
        );
        assert.equal(
            resolveProxyUrlForRoute('https://api.openai.com/v1/chat/completions', 'direct').proxyUrl,
            null,
        );

        // Iranian domestic gateway automatically bypasses proxy when iranDirectBypass is enabled
        assert.equal(
            resolveProxyUrlForRoute('https://api.avalai.ir/v1/chat/completions', 'auto').proxyUrl,
            null,
        );
        assert.equal(
            resolveProxyUrlForRoute('https://api.kayaai.ir/v1/chat/completions', 'auto').proxyUrl,
            null,
        );

        // Subprocess env sets upper+lower proxy vars for pinned node, includes .ir bypass in auto mode, and clears them for direct
        const pinnedEnv = buildProxyEnvForSubprocess(`node:${nodeB.id}`, {});
        assert.equal(pinnedEnv.HTTP_PROXY, `http://n-${nodeB.id}:mux-pw@127.0.0.1:18890`);
        assert.equal(pinnedEnv.HTTPS_PROXY, `http://n-${nodeB.id}:mux-pw@127.0.0.1:18890`);
        if (process.platform !== 'win32') {
            assert.equal(pinnedEnv.https_proxy, `http://n-${nodeB.id}:mux-pw@127.0.0.1:18890`);
        }
        const autoEnv = buildProxyEnvForSubprocess('auto', {});
        assert.ok(String(autoEnv.NO_PROXY).includes('.ir'));

        const directEnv = buildProxyEnvForSubprocess(
            'direct',
            { HTTP_PROXY: 'http://stale:8080', https_proxy: 'http://stale:8080' },
        );
        assert.equal(directEnv.HTTP_PROXY, undefined);
        assert.equal(directEnv.https_proxy, undefined);
    } finally {
        setMihomoManager(null);
        applyNetworkConfig(defaultNetworkConfig);
        await ctrl.close();
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('Threads executes mid-turn OpenCode Smart Exit-IP Rotation and honors separate Geo-Block Auto-Rotation toggle', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-proxy-rotate-'));
    const workspace = path.join(tmp, 'repo');
    const appData = path.join(tmp, 'appdata');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(appData, { recursive: true });
    await fs.writeFile(path.join(workspace, 'note.txt'), 'hello-rotation-test\n', 'utf8');

    const ctrl = await startMockMihomoController();
    let nodeAId = '';
    let nodeBId = '';
    let mode: 'opencode_mid_turn' | 'geo_block' = 'opencode_mid_turn';
    let round1Done = false;
    const proxyRequests: Array<{ user: string; url: string }> = [];

    const proxyServer = await startMockHttpsConnectProxy(tmp, ({ targetUrl, proxyUser, bodyText, res }) => {
        proxyRequests.push({ user: proxyUser, url: targetUrl });
        const parsedBody = bodyText ? JSON.parse(bodyText) as { stream?: boolean } : {};
        const isProbe = parsedBody.stream === false;

        if (mode === 'opencode_mid_turn') {
            if (isProbe) {
                if (proxyUser === `n-${nodeBId}`) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ id: 'probe-ok', choices: [{ message: { content: 'ok' } }] }));
                } else {
                    res.writeHead(429, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { type: 'FreeUsageLimitError', message: 'Free limit reached' } }));
                }
                return;
            }
            if (!round1Done) {
                round1Done = true;
                // Round 1 succeeds via Node A and invokes read_file tool
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write(`data: ${JSON.stringify({
                    choices: [{
                        index: 0,
                        delta: {
                            tool_calls: [{
                                index: 0,
                                id: 'call_read_1',
                                type: 'function',
                                function: { name: 'read_file', arguments: JSON.stringify({ path: 'note.txt' }) },
                            }],
                        },
                        finish_reason: null,
                    }],
                })}\n\n`);
                res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
                res.write('data: [DONE]\n\n');
                res.end();
                return;
            }
            // Round 2 fails with 429 FreeUsageLimitError on Node A, succeeds on Node B!
            if (proxyUser !== 'opencode' || ctrl.selected['XRATU-OPENCODE'] !== nodeBId) {
                res.writeHead(429, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { type: 'FreeUsageLimitError', message: 'Free usage limit exceeded' } }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ROTATED_OPENCODE_OK' }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
        }

        // Geo-block scenario (non-OpenCode OpenAI endpoint)
        if (proxyUser !== `n-${nodeBId}`) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'unsupported_country_region_territory', message: 'Region not supported' } }));
            return;
        }
        if (targetUrl.endsWith('/chat/completions')) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ROTATED_GEO_OK' }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
        }
        // Geo probe GET
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
    });

    const prevTlsReject = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
        let netCfg: NetworkConfig = {
            ...defaultNetworkConfig,
            proxyMode: 'builtin',
            builtin: {
                ...defaultBuiltinProxyConfig,
                opencodeSmartRotation: true,
                geoBlockAutoRotation: false,
            },
        };
        const events: ServiceEventPayload[] = [];
        const mgr = new MihomoManager({
            dataDir: appData,
            emitEvent: (ev) => events.push(ev),
            getNetworkConfig: () => netCfg,
            saveBuiltinConfig: async (next) => {
                netCfg = { ...netCfg, builtin: next };
                applyNetworkConfig(netCfg);
            },
            getSystemProxy: async () => null,
            mockEndpoints: {
                controllerUrl: ctrl.url,
                controllerSecret: 'ctrl-sec',
                muxPort: proxyServer.port,
                muxPassword: 'mux-pw',
                browserPort: proxyServer.port,
                terminalPort: proxyServer.port,
            },
        });
        await mgr.addSubscription({ source: SAMPLE_TWO_NODES });
        await mgr.ensureCoreRunning();
        [nodeAId, nodeBId] = mgr.allNodes().map((n) => n.id);
        await mgr.selectDefaultNode(nodeAId);
        setMihomoManager(mgr);
        applyNetworkConfig(netCfg);

        const threads = new Threads(appData, (ev) => events.push(ev));
        const project: ProjectedProject = {
            id: randomUUID(),
            name: 'RotateProj',
            path: workspace,
        };

        // 1. OpenCode mid-turn rotation: Round 1 reads note.txt on Node A, Round 2 hits 429 on Node A -> hunts -> rotates to Node B -> completes!
        const created1 = await threads.navigate(project, { type: 'newThread', projectId: project.id });
        assert.ok('sessionId' in created1);
        await threads.setThreadProxyRoute(project, created1.sessionId, 'opencode-smart');
        const sent1 = await threads.handle(project, {
            type: 'startTurn',
            projectId: project.id,
            sessionId: created1.sessionId,
            runId: randomUUID(),
            prompt: 'Read note.txt and confirm.',
            endpoint: 'https://opencode.ai/zen/v1',
            model: 'big-pickle',
            mode: 'auto-edit',
        }, 'public');
        assert.equal(sent1.status, 'thread');
        const final1 = await waitForThreadIdle(threads, project, created1.sessionId);
        const lastAssistant1 = [...final1.messages].reverse().find((m) => m.role === 'assistant');
        assert.equal(lastAssistant1?.status, 'complete');
        assert.ok(lastAssistant1?.content.includes('ROTATED_OPENCODE_OK'));
        assert.equal(final1.proxyRoute, 'opencode-smart');
        assert.equal(mgr.getOpenCodeNodeState(nodeBId, 'big-pickle').status, 'clean');
        assert.equal(ctrl.selected['XRATU-OPENCODE'], nodeBId);

        // A pinned free model reports the limit and never starts another hunt.
        const pinned = await threads.navigate(project, { type: 'newThread', projectId: project.id });
        assert.ok('sessionId' in pinned);
        await threads.setThreadProxyRoute(project, pinned.sessionId, `node:${nodeAId}`);
        const beforePin = proxyRequests.length;
        await threads.handle(project, {
            type: 'startTurn', projectId: project.id, sessionId: pinned.sessionId, runId: randomUUID(),
            prompt: 'Stay pinned', endpoint: 'https://opencode.ai/zen/v1', model: 'big-pickle', mode: 'auto-edit',
        }, 'public');
        const limited = await waitForThreadIdle(threads, project, pinned.sessionId);
        assert.equal(limited.proxyRoute, `node:${nodeAId}`);
        assert.equal(limited.messages.at(-1)?.status, 'failed');
        assert.ok(proxyRequests.length > beforePin && proxyRequests.slice(beforePin).every(r => r.user === `n-${nodeAId}`));

        // 2. Geo-Block toggle OFF -> 403 must NOT rotate!
        mode = 'geo_block';
        const created2 = await threads.navigate(project, { type: 'newThread', projectId: project.id });
        assert.ok('sessionId' in created2);
        await threads.setThreadProxyRoute(project, created2.sessionId, `node:${nodeAId}`);
        await threads.handle(project, {
            type: 'startTurn',
            projectId: project.id,
            sessionId: created2.sessionId,
            runId: randomUUID(),
            prompt: 'Say hello',
            endpoint: 'https://api.openai.com/v1',
            model: 'gpt-4o',
            mode: 'auto-edit',
        }, 'sk-test-geo-1');
        const final2 = await waitForThreadIdle(threads, project, created2.sessionId);
        const lastAssistant2 = [...final2.messages].reverse().find((m) => m.role === 'assistant');
        assert.equal(lastAssistant2?.status, 'failed');
        assert.equal(final2.proxyRoute, `node:${nodeAId}`, 'Geo-block rotation must stay off when geoBlockAutoRotation is false');

        // 3. Geo-Block toggle ON -> 403 automatically hunts, switches to Node B, and succeeds!
        netCfg = {
            ...netCfg,
            builtin: { ...netCfg.builtin!, geoBlockAutoRotation: true },
        };
        applyNetworkConfig(netCfg);
        const created3 = await threads.navigate(project, { type: 'newThread', projectId: project.id });
        assert.ok('sessionId' in created3);
        await threads.setThreadProxyRoute(project, created3.sessionId, 'proxy');
        await threads.handle(project, {
            type: 'startTurn',
            projectId: project.id,
            sessionId: created3.sessionId,
            runId: randomUUID(),
            prompt: 'Say hello again',
            endpoint: 'https://api.openai.com/v1',
            model: 'gpt-4o',
            mode: 'auto-edit',
        }, 'sk-test-geo-2');
        const final3 = await waitForThreadIdle(threads, project, created3.sessionId);
        const lastAssistant3 = [...final3.messages].reverse().find((m) => m.role === 'assistant');
        assert.equal(lastAssistant3?.status, 'complete');
        assert.ok(lastAssistant3?.content.includes('ROTATED_GEO_OK'));
        assert.equal(final3.proxyRoute, `node:${nodeBId}`);
        assert.ok(events.some((e) => e.type === 'proxyStateChanged'));

        await threads.shutdown();
    } finally {
        if (prevTlsReject === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTlsReject;
        setMihomoManager(null);
        applyNetworkConfig(defaultNetworkConfig);
        await proxyServer.close();
        await ctrl.close();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('DownloadManager persists per-download proxy route and allows switching route before retry', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-dl-proxy-'));
    const payload = Buffer.from('xratu-proxied-download-payload\n', 'utf8');
    const expectedSha = createHash('sha256').update(payload).digest('hex');

    let failFirst = true;
    const server = http.createServer((_req, res) => {
        if (failFirst) {
            failFirst = false;
            res.writeHead(503);
            res.end('temporary upstream failure');
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
        res.end(payload);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
        const mgr = new DownloadManager(dir, () => undefined);
        const started = await mgr.start({
            url: `http://127.0.0.1:${port}/artifact.bin`,
            filename: 'artifact.bin',
            sha256: expectedSha,
            route: 'auto',
        });
        assert.ok(started);
        assert.equal(started.route, 'auto');

        // Wait for initial 503 failure
        const waitStatus = async (want: string) => {
            const deadline = Date.now() + 5_000;
            while (Date.now() < deadline) {
                const list = await mgr.list();
                const found = list.find((d) => d.id === started.id);
                if (found && found.status === want) return found;
                await new Promise((r) => setTimeout(r, 30));
            }
            throw new Error(`Timed out waiting for download status=${want}`);
        };
        await waitStatus('failed');

        // Switch route before restart
        const switchedList = await mgr.setRoute(started.id, 'direct');
        const switched = switchedList.find((d) => d.id === started.id);
        assert.equal(switched?.route, 'direct');

        await mgr.act(started.id, 'restart');
        const done = await waitStatus('completed');
        assert.equal(done.route, 'direct');
        assert.equal(done.sha256, expectedSha);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('Automatic downloads check eligible nodes against the origin and keep the fastest route through redirects', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-download-route-'));
    const ctrl = await startMockMihomoController();
    const seen: Array<{ method: string; url: string; node: string }> = [];
    let slowUser = '';
    const proxy = await startMockHttpsConnectProxy(dir, ({ method, targetUrl, proxyUser, res }) => {
        seen.push({ method, url: targetUrl, node: proxyUser });
        if (method === 'HEAD') {
            setTimeout(() => { res.writeHead(204); res.end(); }, proxyUser === slowUser ? 220 : 5);
        } else if (targetUrl.includes('/artifact?')) {
            res.writeHead(302, { location: '/cdn?signature=private' });
            res.end();
        } else {
            res.end('verified download');
        }
    });
    const previousTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // Loopback fixture certificate.
    let routeConfig: NetworkConfig = { ...defaultNetworkConfig, proxyMode: 'builtin' };
    const mihomo = new MihomoManager({
        dataDir: dir,
        emitEvent: () => undefined,
        getNetworkConfig: () => routeConfig,
        saveBuiltinConfig: async builtin => { routeConfig = { ...routeConfig, builtin }; },
        getSystemProxy: async () => null,
        mockEndpoints: {
            controllerUrl: ctrl.url, controllerSecret: 'test', muxPort: proxy.port, muxPassword: 'test',
            browserPort: proxy.port, terminalPort: proxy.port,
        },
    });
    const manager = new DownloadManager(dir, () => undefined);
    try {
        await mihomo.addSubscription({ source: SAMPLE_TWO_NODES });
        assert.equal(await mihomo.ensureCoreRunning(), true);
        setMihomoManager(mihomo);
        applyNetworkConfig(routeConfig);
        const [slow, fast] = mihomo.allNodes();
        const signal = AbortSignal.timeout(8_000);
        const url = new URL('https://93.184.216.34/artifact?signature=private');
        slowUser = new URL(resolveProxyUrlForRoute(url.href, `node:${slow.id}`).proxyUrl!).username;
        const fastUser = new URL(resolveProxyUrlForRoute(url.href, `node:${fast.id}`).proxyUrl!).username;
        assert.equal(await selectDownloadRoute(url, 'direct', signal), 'direct');
        assert.equal(await selectDownloadRoute(url, `node:${slow.id}`, signal), `node:${slow.id}`);
        assert.equal(seen.length, 0);

        const owner = { projectId: randomUUID(), sessionId: randomUUID() };
        const started = await manager.start({ url: url.href, route: 'auto' }, undefined, owner);
        const done = await manager.wait(started.id, owner, signal);
        assert.equal(done?.status, 'completed', JSON.stringify(done));
        assert.equal(done?.effectiveNodeName, fast.name);
        assert.equal(done?.route, 'auto');
        assert.deepEqual(new Set(seen.filter(item => item.method === 'HEAD').map(item => item.node)), new Set([slowUser, fastUser]));
        assert.ok(seen.filter(item => item.method === 'HEAD').every(item => item.url === url.origin + '/'));
        assert.deepEqual(seen.filter(item => item.method === 'GET').map(item => item.node), [fastUser, fastUser]);
        assert.equal(await fs.readFile(done.path, 'utf8'), 'verified download');
    } finally {
        manager.shutdown();
        setMihomoManager(null);
        applyNetworkConfig(defaultNetworkConfig);
        await mihomo.shutdown();
        await ctrl.close();
        await proxy.close();
        if (previousTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousTls;
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('Real bundled Mihomo binary boots, exposes IN-USER groups via REST API, switches groups zero-reload, and shuts down cleanly', async (t) => {
    const resolved = await resolveMihomoBinary();
    if (!resolved) {
        t.skip('Bundled Mihomo binary not present on this host (run npm run fetch:mihomo)');
        return;
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-mihomo-live-'));
    let netCfg: NetworkConfig = {
        ...defaultNetworkConfig,
        proxyMode: 'builtin',
        builtin: { ...defaultBuiltinProxyConfig },
    };
    const mgr = new MihomoManager({
        dataDir: dir,
        emitEvent: () => undefined,
        getNetworkConfig: () => netCfg,
        saveBuiltinConfig: async (next) => { netCfg = { ...netCfg, builtin: next }; },
        getSystemProxy: async () => null,
    });
    try {
        await mgr.addSubscription({ name: 'Live Smoke', source: SAMPLE_TWO_NODES });
        const started = await mgr.ensureCoreRunning();
        assert.equal(started, true, 'Real Mihomo sidecar must start cleanly');

        const status = mgr.getStatus();
        assert.equal(status.coreState, 'running');
        assert.ok(status.coreVersion && status.coreVersion.length > 0);
        assert.ok(status.ports.mux && status.ports.browser && status.ports.terminal);

        // Switch default node & subsystem routes zero-reload
        const nodes = mgr.allNodes();
        assert.equal(nodes.length, 2);
        const afterSelect = await mgr.selectDefaultNode(nodes[1].id);
        assert.equal(afterSelect.activeNodeId, nodes[1].id);
        const afterBrowser = await mgr.setSubsystemRoute('browser', 'direct');
        assert.equal(afterBrowser.subsystemDefaults.browser, 'direct');
        const afterTerm = await mgr.setSubsystemRoute('terminal', 'fastest');
        assert.equal(afterTerm.subsystemDefaults.terminal, 'fastest');

        // Verify clean shutdown
        await mgr.shutdown();
        assert.equal(mgr.isRunning(), false);
    } finally {
        await mgr.shutdown();
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('MihomoManager boots cleanly with 0 nodes, hot-reloads when nodes are added, reconciles disabled active node, and testNetworkRouteNow fails honestly when engine is stopped', async (t) => {
    const resolved = await resolveMihomoBinary();
    if (!resolved) {
        t.skip('Bundled Mihomo binary not present on this host (run npm run fetch:mihomo)');
        return;
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-mihomo-zero-'));
    let netCfg: NetworkConfig = {
        ...defaultNetworkConfig,
        proxyMode: 'builtin',
        builtin: { ...defaultBuiltinProxyConfig },
    };
    const mgr = new MihomoManager({
        dataDir: dir,
        emitEvent: () => undefined,
        getNetworkConfig: () => netCfg,
        saveBuiltinConfig: async (next) => { netCfg = { ...netCfg, builtin: next }; },
        getSystemProxy: async () => null,
    });
    try {
        applyNetworkConfig(netCfg);
        setMihomoManager(mgr);

        // Before engine starts, testNetworkRouteNow must fail honestly instead of silently passing via direct
        const stoppedTest = await testNetworkRouteNow('https://example.com');
        assert.equal(stoppedTest.status, 'networkTest');
        if (stoppedTest.status === 'networkTest') {
            assert.equal(stoppedTest.ok, false);
            assert.equal(stoppedTest.detailKey, 'proxyDetailProxyDead');
        }

        // Boot with 0 nodes -> mux listener port MUST actually accept TCP connections!
        const started = await mgr.ensureCoreRunning();
        assert.equal(started, true);
        const st0 = mgr.getStatus();
        assert.equal(st0.coreState, 'running');
        assert.equal(st0.vaultMode, 'memory');
        assert.ok(st0.ports.mux);
        await new Promise<void>((resolve, reject) => {
            const sock = net.connect(st0.ports.mux!, '127.0.0.1', () => {
                sock.destroy();
                resolve();
            });
            sock.on('error', reject);
        });

        // Hot-reload after adding nodes & test opencode-smart on browser/terminal groups
        await mgr.addSubscription({ name: 'Hot Sub', source: SAMPLE_TWO_NODES });
        const nodes = mgr.allNodes();
        assert.equal(nodes.length, 2);
        const stOcBrowser = await mgr.setSubsystemRoute('browser', 'opencode-smart');
        assert.equal(stOcBrowser.subsystemDefaults.browser, 'opencode-smart');

        // Disabling active node reconciles activeNodeId to remaining enabled node & persists it
        const firstId = mgr.getStatus().activeNodeId;
        assert.ok(firstId);
        const afterDisable = await mgr.toggleNode(firstId, false);
        assert.notEqual(afterDisable.activeNodeId, firstId);
        assert.equal(netCfg.builtin?.activeNodeId, afterDisable.activeNodeId);

        // If this host has an active VPN/TUN (like Clash Verge), Mihomo must isolate onto a physical NIC
        // and route built-in direct/Iran-direct traffic through its `direct` mux slot (not raw OS TUN).
        const liveStatus = mgr.getStatus();
        if (mgr.isBypassingVpnTunnel()) {
            assert.equal(liveStatus.vpnCoexistence, 'isolated');
            assert.ok(liveStatus.uplinkInterface);
            const directDecision = resolveProxyUrlForRoute('https://api.avalai.ir/v1/chat/completions', 'auto');
            assert.equal(directDecision.effectiveRoute, 'direct');
            assert.ok(directDecision.proxyUrl?.includes('direct:'), 'Iran-direct must use isolated Mihomo direct mux when OS VPN TUN is active');
        }
    } finally {
        setMihomoManager(null);
        applyNetworkConfig(defaultNetworkConfig);
        await mgr.shutdown();
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('MihomoManager stages, masks, deduplicates, and commits selective imports from external proxy clients without modifying source files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-ext-import-'));
    try {
        const fakeHome = path.join(dir, 'home');
        const cvDir = path.join(fakeHome, '.local', 'share', 'io.github.clash-verge-rev.clash-verge-rev');
        await fs.mkdir(path.join(cvDir, 'profiles'), { recursive: true });
        const profilesYaml = [
            'items:',
            '- uid: R1',
            '  type: remote',
            '  name: Work Sub',
            '  file: R1.yaml',
            '  url: https://sub.work.example/secret-token-xyz',
            '- uid: L2',
            '  type: local',
            '  name: Backup Local',
            '  file: L2.yaml',
        ].join('\n');
        await fs.writeFile(path.join(cvDir, 'profiles.yaml'), profilesYaml, 'utf8');
        await fs.writeFile(path.join(cvDir, 'profiles', 'R1.yaml'), [
            'proxies:',
            '  - name: "DE Work"',
            '    type: trojan',
            '    server: work-de.example.net',
            '    port: 443',
            '    password: work-password-secret',
        ].join('\n'), 'utf8');
        await fs.writeFile(path.join(cvDir, 'profiles', 'L2.yaml'), [
            'proxies:',
            '  - name: "NL Backup"',
            '    type: ss',
            '    server: backup-nl.example.net',
            '    port: 8388',
            '    cipher: aes-256-gcm',
            '    password: nl-password-secret',
        ].join('\n'), 'utf8');

        let netCfg: NetworkConfig = { ...defaultNetworkConfig, proxyMode: 'off' };
        const keyring = makeMockKeyring();
        const mgr = new MihomoManager({
            dataDir: path.join(dir, 'data'),
            emitEvent: () => undefined,
            keyring,
            getNetworkConfig: () => netCfg,
            saveBuiltinConfig: async (next) => { netCfg = { ...netCfg, builtin: next }; },
            getSystemProxy: async () => null,
        });

        const scan1 = await mgr.scanExternalClients({
            homeDir: fakeHome,
            appDataDir: path.join(fakeHome, '.local', 'share'),
            platform: 'linux',
        });
        assert.equal(scan1.items.length, 2);
        assert.ok(scan1.items.every((i) => !i.alreadyImported));
        assert.ok(scan1.items.every((i) => !JSON.stringify(i).includes('secret-token-xyz')));
        assert.ok(scan1.items.every((i) => !JSON.stringify(i).includes('work-password-secret')));

        // Selectively commit ONLY the remote profile first
        const remoteItem = scan1.items.find((i) => i.sourceType === 'url')!;
        const committed = await mgr.commitExternalImport(scan1.token, [remoteItem.id]);
        assert.equal(committed.importedCount, 1);
        assert.equal(committed.status.subscriptions.length, 1);
        assert.equal(committed.status.subscriptions[0].name, 'Work Sub');
        assert.equal(committed.status.subscriptions[0].sourceType, 'url');
        assert.equal(committed.status.nodes.length, 1);

        // Second scan marks Work Sub as alreadyImported and Backup Local as new
        const scan2 = await mgr.scanExternalClients({
            homeDir: fakeHome,
            appDataDir: path.join(fakeHome, '.local', 'share'),
            platform: 'linux',
        });
        assert.equal(scan2.items.find((i) => i.name === 'Work Sub')?.alreadyImported, true);
        assert.equal(scan2.items.find((i) => i.name === 'Backup Local')?.alreadyImported, false);

        // Source client files must remain untouched
        assert.equal(await fs.readFile(path.join(cvDir, 'profiles.yaml'), 'utf8'), profilesYaml);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('isOpenCodeFreeModel strictly scopes OpenCode Smart to OpenCode free models only', () => {
    // OpenCode CLI free models -> true
    assert.equal(isOpenCodeFreeModel({ engineId: 'opencode', model: 'opencode/big-pickle' }), true);
    assert.equal(isOpenCodeFreeModel({ engineId: 'opencode', model: 'opencode/minimax-m2.5-free' }), true);
    assert.equal(isOpenCodeFreeModel({ engineId: 'opencode', model: 'opencode/gpt-5-nano' }), true);
    assert.equal(isOpenCodeFreeModel({ engineId: 'opencode', model: 'opencode/custom-free-tier', free: true }), true);
    assert.equal(isOpenCodeFreeModel({ engineId: 'opencode', model: 'default', opencodeFreeOnly: true }), true);

    // OpenCode CLI paid / third-party / default without free-only -> false
    assert.equal(isOpenCodeFreeModel({ engineId: 'opencode', model: 'default', opencodeFreeOnly: false }), false);
    assert.equal(isOpenCodeFreeModel({ engineId: 'opencode', model: 'opencode/claude-opus-4-6' }), false);
    assert.equal(isOpenCodeFreeModel({ engineId: 'opencode', model: 'anthropic/claude-sonnet-4-6' }), false);
    assert.equal(isOpenCodeFreeModel({ engineId: 'opencode', model: 'openai/gpt-5' }), false);
    assert.equal(isOpenCodeFreeModel({ engineId: 'opencode', model: 'openrouter/qwen:free', free: true }), false);

    // Xratu native engine with OpenCode Zen free vs paid vs Go vs other providers
    assert.equal(isOpenCodeFreeModel({ engineId: 'xratu', endpoint: 'https://opencode.ai/zen/v1', model: 'big-pickle' }), true);
    assert.equal(isOpenCodeFreeModel({ engineId: 'xratu', endpoint: 'https://opencode.ai/zen/v1', model: 'minimax-m2.5-free' }), true);
    assert.equal(isOpenCodeFreeModel({ engineId: 'xratu', endpoint: 'https://opencode.ai/zen/v1', model: 'claude-sonnet-4-5' }), false);
    assert.equal(isOpenCodeFreeModel({ engineId: 'xratu', endpoint: 'https://opencode.ai/zen/go/v1', model: 'big-pickle', free: true }), false);
    assert.equal(isOpenCodeFreeModel({ engineId: 'xratu', endpoint: 'https://api.openai.com/v1', model: 'gpt-5-nano', free: true }), false);
    assert.equal(isOpenCodeFreeModel({ engineId: 'xratu', endpoint: 'https://openrouter.ai/api/v1', model: 'qwen-free', free: true }), false);

    // Other CLI engines -> always false
    assert.equal(isOpenCodeFreeModel({ engineId: 'claude', model: 'sonnet', free: true }), false);
    assert.equal(isOpenCodeFreeModel({ engineId: 'codex', model: 'gpt-5-nano', free: true }), false);
});

test('opencode-free scope isolates OpenCode Smart routing from foreign/iranian scopes and degrades stale opencode-smart', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-proxy-oc-scope-'));
    try {
        let netCfg: NetworkConfig = {
            ...defaultNetworkConfig,
            proxyMode: 'builtin',
            builtin: {
                ...defaultBuiltinProxyConfig,
                foreignThreadRoute: 'fastest',
                iranianThreadRoute: 'auto',
                opencodeFreeThreadRoute: 'opencode-smart',
                opencodeSmartRotation: true,
            },
        };
        const ctrl = await startMockMihomoController();
        try {
            const mgr = new MihomoManager({
                dataDir: dir,
                emitEvent: () => undefined,
                keyring: makeMockKeyring(),
                getNetworkConfig: () => netCfg,
                saveBuiltinConfig: async (next) => { netCfg = { ...netCfg, builtin: next }; },
                getSystemProxy: async () => null,
                mockEndpoints: {
                    controllerUrl: ctrl.url,
                    controllerSecret: 'test-secret',
                    muxPort: 18891,
                    muxPassword: 'mux-pw',
                    browserPort: 18892,
                    terminalPort: 18893,
                },
            });
            await mgr.addSubscription({ name: 'Pool', source: SAMPLE_TWO_NODES });
            await mgr.ensureCoreRunning();
            setMihomoManager(mgr);
            applyNetworkConfig(netCfg);

            // OpenCode free scope uses opencode mux slot
            assert.equal(
                resolveProxyUrlForRoute('https://opencode.ai/zen/v1/chat/completions', 'inherit', {
                    subsystem: 'threads',
                    providerScope: 'opencode-free',
                    isOpenCode: true,
                }).proxyUrl,
                'http://opencode:mux-pw@127.0.0.1:18891',
            );

            // Non-OpenCode foreign provider with stale opencode-smart degrades to fastest (never opencode slot)
            assert.equal(
                resolveProxyUrlForRoute('https://api.openai.com/v1/chat/completions', 'opencode-smart', {
                    subsystem: 'threads',
                    providerScope: 'foreign',
                    isOpenCode: false,
                }).proxyUrl,
                'http://fastest:mux-pw@127.0.0.1:18891',
            );

            // Non-OpenCode subprocess with stale opencode-smart degrades to fastest
            const nonOcEnv = buildProxyEnvForSubprocess('opencode-smart', {}, { subsystem: 'threads', isOpenCodeCli: false });
            assert.equal(nonOcEnv.HTTPS_PROXY, 'http://fastest:mux-pw@127.0.0.1:18891');
            if (process.platform !== 'win32') {
                assert.equal(nonOcEnv.https_proxy, 'http://fastest:mux-pw@127.0.0.1:18891');
            }

            // OpenCode free CLI subprocess inherits opencode-free scope -> opencode slot
            const ocFreeEnv = buildProxyEnvForSubprocess('inherit', {}, { subsystem: 'threads', isOpenCodeCli: true });
            assert.equal(ocFreeEnv.HTTPS_PROXY, 'http://opencode:mux-pw@127.0.0.1:18891');
            if (process.platform !== 'win32') {
                assert.equal(ocFreeEnv.https_proxy, 'http://opencode:mux-pw@127.0.0.1:18891');
            }

            await mgr.shutdown();
        } finally {
            setMihomoManager(null);
            applyNetworkConfig(defaultNetworkConfig);
            await ctrl.close();
        }
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('Disabling built-in Mihomo resolves persisted thread and subsystem routes to Direct', () => {
    try {
        const builtin = normalizeBuiltinProxyConfig({
            ...defaultBuiltinProxyConfig,
            foreignThreadRoute: 'fastest',
            iranianThreadRoute: 'node:ir-node',
            opencodeFreeThreadRoute: 'opencode-smart',
            subsystemDefaults: {
                ...defaultBuiltinProxyConfig.subsystemDefaults,
                downloads: 'node:dl-node',
                browser: 'node:br-node',
                git: 'fastest',
                terminal: 'proxy',
            },
        });
        applyNetworkConfig({ ...defaultNetworkConfig, offline: false, proxyMode: 'off', builtin });

        for (const route of ['inherit', 'auto', 'fastest', 'opencode-smart', 'proxy', 'node:saved-node'] as const) {
            const decision = resolveProxyUrlForRoute('https://api.openai.com/v1/chat/completions', route, { subsystem: 'threads' });
            assert.equal(decision.effectiveRoute, 'direct', `route ${route} must fall back to direct when built-in Mihomo is off`);
            assert.equal(decision.proxyUrl, null);
            const env = buildProxyEnvForSubprocess(route, { HTTPS_PROXY: 'http://stale:9999' }, {
                subsystem: 'threads',
                isOpenCodeCli: true,
            });
            assert.equal(env.HTTPS_PROXY, undefined, `subprocess route ${route} must not inherit a stale proxy`);
        }
        assert.equal(
            resolveProxyUrlForRoute('https://opencode.ai/zen/v1/chat/completions', 'inherit', {
                subsystem: 'threads', providerScope: 'opencode-free', isOpenCode: true,
            }).effectiveRoute,
            'direct',
        );
        assert.equal(
            resolveProxyUrlForRoute('https://example.com/archive.zip', 'inherit', { subsystem: 'downloads' }).effectiveRoute,
            'direct',
        );
        assert.equal(getBrowserProxyConfig().mode, 'direct');

        // Explicit built-in routes saved while another external proxy mode is active also fall back.
        applyNetworkConfig({
            ...defaultNetworkConfig,
            offline: false,
            proxyMode: 'custom',
            proxyUrl: 'http://127.0.0.1:7890',
            builtin: {
                ...defaultBuiltinProxyConfig,
                foreignThreadRoute: 'fastest',
                subsystemDefaults: { ...defaultBuiltinProxyConfig.subsystemDefaults, browser: 'node:br-node' },
            },
        });
        for (const route of ['fastest', 'opencode-smart', 'node:saved-node'] as const) {
            assert.equal(
                resolveProxyUrlForRoute('https://api.openai.com/v1/chat/completions', route, { subsystem: 'threads' }).effectiveRoute,
                'direct',
                `explicit built-in route ${route} must fall back to direct outside built-in mode`,
            );
        }
        assert.equal(getBrowserProxyConfig().mode, 'direct');
        // An inherited default still honors the user's configured external proxy.
        const inherited = resolveProxyUrlForRoute('https://api.openai.com/v1/chat/completions', 'inherit', { subsystem: 'threads' });
        assert.equal(inherited.effectiveRoute, 'proxy');
        assert.equal(inherited.proxyUrl, 'http://127.0.0.1:7890');
        // Claude keeps external-proxy inheritance, but retired built-in presets/nodes go Direct.
        for (const route of ['fastest', 'opencode-smart', 'node:saved-node'] as const) {
            const claudeEnv = buildProxyEnvForSubprocess(route, { HTTPS_PROXY: 'http://stale:9999' }, {
                subsystem: 'threads',
                isClaudeCli: true,
            });
            assert.equal(claudeEnv.HTTPS_PROXY, undefined, `Claude retired route ${route} must fall back to direct`);
        }
        const claudeInherit = buildProxyEnvForSubprocess('inherit', {}, {
            subsystem: 'threads',
            isClaudeCli: true,
        });
        assert.equal(claudeInherit.HTTPS_PROXY, 'http://127.0.0.1:7890');
    } finally {
        applyNetworkConfig(defaultNetworkConfig);
    }
});

test('extractFileFromTar extracts managed OpenCode binary from ustar archive', () => {
    const payload = Buffer.from('#!/bin/sh\necho opencode 2.0.30\n', 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write('package/bin/opencode', 0, 'utf8');
    header.write('0000755\0', 100, 'utf8');
    header.write(`${payload.length.toString(8).padStart(11, '0')}\0`, 124, 'utf8');
    header[156] = '0'.charCodeAt(0);
    header.write('ustar\0', 257, 'utf8');
    const dataBlock = Buffer.alloc(512, 0);
    payload.copy(dataBlock, 0);
    const eof = Buffer.alloc(1024, 0);
    const tarBuf = Buffer.concat([header, dataBlock, eof]);

    const extracted = extractFileFromTar(tarBuf, (p) => p === 'package/bin/opencode');
    assert.ok(extracted);
    assert.equal(extracted.toString('utf8'), payload.toString('utf8'));
    assert.equal(extractFileFromTar(tarBuf, (p) => p === 'package/bin/missing'), null);
});

test('MihomoManager probes the exact selected OpenCode free model, catches 429/wrapped-200 limits, and tracks per-model reputation', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-proxy-model-probe-'));
    const ctrl = await startMockMihomoController();
    let nodeAId = '';
    let nodeBId = '';
    const seenProbes: Array<{ user: string; url: string; model?: string; maxTokens?: number }> = [];

    const proxyServer = await startMockHttpsConnectProxy(tmp, ({ targetUrl, proxyUser, bodyText, res }) => {
        const parsed = bodyText ? JSON.parse(bodyText) as { model?: string; max_tokens?: number } : {};
        seenProbes.push({ user: proxyUser, url: targetUrl, model: parsed.model, maxTokens: parsed.max_tokens });
        // Node A and Direct are rate-limited for minimax-m2.5-free; Node A is clean for big-pickle.
        // Node B is clean for minimax-m2.5-free! Delay Node B slightly so concurrent hunts always
        // observe Node A's FreeUsageLimitError before Node B wins and cancels sibling probes.
        if ((proxyUser === `n-${nodeAId}` || proxyUser === 'direct') && parsed.model === 'minimax-m2.5-free') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { type: 'FreeUsageLimitError', message: 'Free usage quota exceeded' } }));
            return;
        }
        const replyOk = () => {
            if (res.writableEnded) return;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'probe-ok', content: [{ type: 'text', text: 'ok' }] }));
        };
        if (proxyUser === `n-${nodeBId}` && parsed.model === 'minimax-m2.5-free') {
            setTimeout(replyOk, 40);
            return;
        }
        replyOk();
    });

    const prevTlsReject = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
        let netCfg: NetworkConfig = {
            ...defaultNetworkConfig,
            proxyMode: 'builtin',
            builtin: { ...defaultBuiltinProxyConfig, opencodeSmartRotation: true },
        };
        const mgr = new MihomoManager({
            dataDir: path.join(tmp, 'appdata'),
            emitEvent: () => undefined,
            getNetworkConfig: () => netCfg,
            saveBuiltinConfig: async (next) => { netCfg = { ...netCfg, builtin: next }; },
            getSystemProxy: async () => null,
            mockEndpoints: {
                controllerUrl: ctrl.url,
                controllerSecret: 'ctrl-sec',
                muxPort: proxyServer.port,
                muxPassword: 'mux-pw',
                browserPort: proxyServer.port,
                terminalPort: proxyServer.port,
            },
        });
        await mgr.addSubscription({ source: SAMPLE_TWO_NODES });
        await mgr.ensureCoreRunning();
        [nodeAId, nodeBId] = mgr.allNodes().map((n) => n.id);
        await mgr.selectDefaultNode(nodeAId);

        const routeBefore = mgr.getStatus().opencodeNodeId;
        const probe = await mgr.huntWorkingNode({
            target: 'opencode',
            reason: 'manual',
            model: 'opencode/minimax-m2.5-free',
            applyToGroup: false,
        });
        assert.equal(probe.nodeId, nodeBId);
        assert.equal(mgr.getStatus().opencodeNodeId, routeBefore);
        assert.equal(mgr.getStatus().activeNodeId, nodeAId);

        // Manual hunt for opencode/minimax-m2.5-free probes /messages with bare model "minimax-m2.5-free" and max_tokens=1,
        // detects wrapped FreeUsageLimitError on Node A, and selects clean Node B!
        const outcome = await mgr.huntWorkingNode({
            target: 'opencode',
            reason: 'manual',
            model: 'opencode/minimax-m2.5-free',
        });
        assert.equal(outcome.found, true);
        assert.equal(outcome.nodeId, nodeBId);
        assert.ok(seenProbes.some((p) => p.url.endsWith('/zen/v1/messages') && p.model === 'minimax-m2.5-free' && p.maxTokens === 1));

        const st = mgr.getStatus();
        const viewA = st.nodes.find((n) => n.id === nodeAId);
        const viewB = st.nodes.find((n) => n.id === nodeBId);
        assert.equal(viewA?.opencodeModels?.['minimax-m2.5-free']?.status, 'rate_limited');
        assert.equal(viewB?.opencodeModels?.['minimax-m2.5-free']?.status, 'clean');
        // Manual hunt for a different model (big-pickle) on Node A must NOT be poisoned by minimax-m2.5-free!
        const stAfterTest = await mgr.testNodes({ nodeIds: [nodeAId], target: 'opencode', model: 'opencode/big-pickle' });
        const viewAAfter = stAfterTest.nodes.find((n) => n.id === nodeAId);
        assert.equal(viewAAfter?.opencodeModels?.['big-pickle']?.status, 'clean');
        assert.equal(viewAAfter?.opencodeModels?.['minimax-m2.5-free']?.status, 'rate_limited');

        await mgr.shutdown();
    } finally {
        if (prevTlsReject === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTlsReject;
        await proxyServer.close();
        await ctrl.close();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('OpenCode Smart probes Direct (no proxy) as a candidate and switches XRATU-OPENCODE to DIRECT when proxy nodes are limited', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-proxy-direct-probe-'));
    const ctrl = await startMockMihomoController();
    const seenUsers: string[] = [];

    const proxyServer = await startMockHttpsConnectProxy(tmp, ({ proxyUser, res }) => {
        seenUsers.push(proxyUser);
        if (proxyUser === 'direct') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'direct-ok', choices: [{ message: { content: 'ok' } }] }));
            return;
        }
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'FreeUsageLimitError', message: 'Free usage limit exceeded' } }));
    });

    const prevTlsReject = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
        let netCfg: NetworkConfig = {
            ...defaultNetworkConfig,
            proxyMode: 'builtin',
            builtin: { ...defaultBuiltinProxyConfig, opencodeSmartRotation: true },
        };
        const mgr = new MihomoManager({
            dataDir: path.join(tmp, 'appdata'),
            emitEvent: () => undefined,
            getNetworkConfig: () => netCfg,
            saveBuiltinConfig: async (next) => { netCfg = { ...netCfg, builtin: next }; },
            getSystemProxy: async () => null,
            mockEndpoints: {
                controllerUrl: ctrl.url,
                controllerSecret: 'ctrl-sec',
                muxPort: proxyServer.port,
                muxPassword: 'mux-pw',
                browserPort: proxyServer.port,
                terminalPort: proxyServer.port,
            },
        });
        await mgr.addSubscription({ source: SAMPLE_TWO_NODES });
        await mgr.ensureCoreRunning();

        const outcome = await mgr.huntWorkingNode({
            target: 'opencode',
            reason: 'manual',
            model: 'opencode/big-pickle',
        });
        assert.equal(outcome.found, true);
        assert.equal(outcome.nodeId, 'DIRECT');
        assert.ok(seenUsers.includes('direct'));
        assert.equal(ctrl.selected['XRATU-OPENCODE'], 'DIRECT');
        assert.equal(mgr.getStatus().opencodeNodeId, 'DIRECT');

        const threadId = randomUUID();
        const exhausted = await mgr.huntWorkingNode({
            target: 'opencode', reason: 'manual', model: 'opencode/big-pickle', excludeCurrentNode: true, threadId,
        });
        assert.equal(exhausted.found, false);
        assert.equal(mgr.getStatus().hunt?.phase, 'exhausted');
        await mgr.recordOpenCodeTurnSuccess('DIRECT', 'opencode/big-pickle', randomUUID());
        await mgr.recordOpenCodeTurnSuccess('DIRECT', 'opencode/minimax-m2.5-free', threadId);
        assert.equal(mgr.getStatus().hunt?.phase, 'exhausted');
        await mgr.recordOpenCodeTurnSuccess('DIRECT', 'opencode/big-pickle', threadId);
        assert.equal(mgr.getStatus().hunt, null);

        await mgr.shutdown();
    } finally {
        if (prevTlsReject === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTlsReject;
        await proxyServer.close();
        await ctrl.close();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('OpenCode Smart clears stale quota state, rotates on a live CLI limit, and reuses the clean exit', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-proxy-cli-probe-'));
    const ctrl = await startMockMihomoController();
    const appData = path.join(tmp, 'appdata');
    const workspace = path.join(tmp, 'workspace');
    const script = path.join(tmp, 'opencode.cjs');
    const binary = process.platform === 'win32' ? path.join(tmp, 'opencode.cmd') : script;
    const model = 'opencode/deepseek-v4.1-flash-free';
    const slug = 'deepseek-v4.1-flash-free';
    const probeLog = path.join(tmp, 'probes.log');
    const quotaHit = path.join(tmp, 'quota-hit');
    try {
        await fs.mkdir(workspace);
        if (process.platform === 'win32') {
            await fs.writeFile(binary, '@echo off\r\nnode "%~dp0\\opencode.cjs" %*\r\n');
        }
        await fs.writeFile(script, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
assert.equal(args[0], '--standalone');
assert.equal(args[args.indexOf('--model') + 1], ${JSON.stringify(model)});
const user = new URL(process.env.HTTPS_PROXY).username;
const emit = (event) => console.log(JSON.stringify({ sessionID: 'fixture-open-code-session', ...event }));
const sawQuota = fs.existsSync(${JSON.stringify(quotaHit)});
if (args.includes('--archived')) {
    assert.equal(process.env.OPENCODE_DISABLE_PROJECT_CONFIG, 'true');
    fs.appendFileSync(${JSON.stringify(probeLog)}, user + '\\n');
    if (user.startsWith('n-')) {
        emit({ type: 'text', part: { text: 'OK' } });
        emit({ type: 'retry', error: { name: 'FreeUsageLimitError', data: { statusCode: 429 } } });
        setTimeout(() => process.exit(1), 60_000);
    } else if (user === 'opencode-formatted') {
        emit({ type: 'text', part: { text: '**Okay.**' } });
    } else if (user === 'opencode-warn-quota') {
        console.error('harmless startup warning');
        emit({ type: 'text', part: { text: 'FreeUsageLimitError HTTP 429' } });
    } else if (user === 'opencode-ok-proxy-stderr') {
        console.error('INFO: using proxy http://127.0.0.1:18899');
        emit({ type: 'text', part: { text: 'OK' } });
    } else if (user === 'opencode' || (user === 'direct' && sawQuota)) {
        emit({ type: 'text', part: { text: 'OK' } });
    } else {
        // A successful CLI exit without any model output cannot confirm the route.
        emit({ type: 'step_start' });
    }
} else if (args.at(-1).includes('Follow up on the same pin')) {
    assert.ok(args.at(-1).includes('Pinned quota'));
    emit({ type: 'text', part: { text: 'Reply through the active exit' } });
} else if (args.at(-1).includes('Pinned quota')) {
    assert.ok(user.startsWith('n-'));
    emit({ type: 'error', error: { name: 'FreeUsageLimitError', data: { statusCode: 429 } } });
} else if (args.at(-1).includes('Trigger quota') && !sawQuota) {
    fs.writeFileSync(${JSON.stringify(quotaHit)}, '429');
    emit({ type: 'retry', error: { name: 'APIError', data: { statusCode: 429 } } });
    setTimeout(() => process.exit(1), 60_000);
} else if (args.at(-1).includes('Trigger a network error')) {
    emit({ type: 'error', error: { name: 'APIError', data: { statusCode: 502 } } });
} else {
    emit({ type: 'text', part: { text: 'Reply through the active exit' } });
}
`, { mode: 0o755 });
        const [legacyNode] = parseSubscriptionPayload(SAMPLE_TWO_NODES).nodes;
        await fs.mkdir(path.join(appData, 'proxy'), { recursive: true });
        await fs.writeFile(path.join(appData, 'proxy', 'reputation.json'), JSON.stringify([{
            nodeId: legacyNode.id,
            serverHost: legacyNode.server,
            latencyMs: 61,
            alive: true,
            geoBlockedHosts: ['example.com'],
            opencodeStatus: 'rate_limited',
            opencodeModels: { [slug]: { status: 'rate_limited', cooldownUntil: Date.now() + 60_000 } },
        }]));
        let netCfg: NetworkConfig = {
            ...defaultNetworkConfig,
            proxyMode: 'builtin',
            builtin: { ...defaultBuiltinProxyConfig, opencodeSmartRotation: true },
        };
        const mgr = new MihomoManager({
            dataDir: appData,
            emitEvent: () => undefined,
            getNetworkConfig: () => netCfg,
            saveBuiltinConfig: async (next) => { netCfg = { ...netCfg, builtin: next }; },
            getSystemProxy: async () => null,
            probeOpenCodeCli: (input) => probeOpenCodeCliModel({ ...input, customBinaryPath: binary }),
            mockEndpoints: {
                controllerUrl: ctrl.url,
                controllerSecret: 'ctrl-sec',
                muxPort: 18899,
                muxPassword: 'mux-pw',
                browserPort: 18900,
                terminalPort: 18901,
            },
        });
        await mgr.addSubscription({ source: SAMPLE_TWO_NODES });
        await mgr.ensureCoreRunning();
        const migratedNode = mgr.getStatus().nodes.find((node) => node.id === legacyNode.id);
        assert.equal(migratedNode?.opencodeStatus, 'unknown');
        assert.equal(migratedNode?.latencyMs, 61);
        assert.deepEqual(migratedNode?.geoBlockedHosts, ['example.com']);
        const healthy = await probeOpenCodeCliModel({
            customBinaryPath: binary, proxyUrl: mgr.getMuxProxyUrl('opencode')!, model, signal: new AbortController().signal,
        });
        assert.equal(healthy.ok, true);
        const formattedHealthy = await probeOpenCodeCliModel({
            customBinaryPath: binary, proxyUrl: mgr.getMuxProxyUrl('opencode-formatted')!, model, signal: new AbortController().signal,
        });
        assert.equal(formattedHealthy.ok, true, 'formatted OK/Okay probe reply must count as healthy');
        const warnWithQuota = await probeOpenCodeCliModel({
            customBinaryPath: binary, proxyUrl: mgr.getMuxProxyUrl('opencode-warn-quota')!, model, signal: new AbortController().signal,
        });
        assert.equal(warnWithQuota.ok, false);
        assert.equal(warnWithQuota.kind, 'rate_limited', 'stderr warnings must not mask stdout quota classification');
        const okWithProxyStderr = await probeOpenCodeCliModel({
            customBinaryPath: binary, proxyUrl: mgr.getMuxProxyUrl('opencode-ok-proxy-stderr')!, model, signal: new AbortController().signal,
        });
        assert.equal(okWithProxyStderr.ok, true, 'benign proxy notice on stderr must not fail an OK probe');
        setMihomoManager(mgr);
        applyNetworkConfig(netCfg);
        const threads = new Threads(appData, undefined, undefined, undefined, undefined, async () => ({
            ...defaultEngineConfig,
            activeEngine: 'opencode',
            customPaths: { opencode: binary },
            cliModels: { opencode: model },
        }));
        const project: ProjectedProject = { id: randomUUID(), name: 'OpenCode Smart', path: workspace };
        const created = await threads.navigate(project, { type: 'newThread', projectId: project.id });
        assert.ok('sessionId' in created);
        const sessionId = created.sessionId;
        const activeNodeId = mgr.getActiveOpenCodeNode()!.id;

        const outcome = await mgr.huntWorkingNode({
            target: 'opencode', reason: 'manual', model, useOpenCodeCli: true, threadId: sessionId,
        });
        assert.equal(outcome.found, false);
        assert.equal(outcome.tested, 3);
        assert.equal(mgr.getOpenCodeNodeState(activeNodeId, 'cli:' + slug).status, 'rate_limited');
        assert.equal(mgr.getOpenCodeNodeState('DIRECT', 'cli:' + slug).status, 'unknown');
        assert.equal(mgr.getStatus().hunt?.model, slug);

        const send = async (prompt: string, status: 'complete' | 'failed' = 'complete') => {
            const sent = await threads.handle(project, {
                type: 'startTurn', projectId: project.id, sessionId, runId: randomUUID(),
                prompt, endpoint: 'https://opencode.ai', engineId: 'opencode', model, mode: 'ask',
            });
            assert.equal(sent.status, 'thread');
            const final = await waitForThreadIdle(threads, project, sessionId);
            const assistant = final.messages.findLast((message) => message.role === 'assistant');
            assert.equal(assistant?.status, status);
            if (status === 'complete') assert.equal(assistant?.content, 'Reply through the active exit');
        };
        const initialProbes = await fs.readFile(probeLog, 'utf8');
        await send('Say hello');
        assert.equal(mgr.getOpenCodeNodeState(activeNodeId, 'cli:' + slug).status, 'clean');
        assert.equal(mgr.getStatus().hunt, null);
        assert.equal(await fs.readFile(probeLog, 'utf8'), initialProbes);

        await send('Trigger quota');
        assert.equal(mgr.getStatus().hunt?.phase, 'switched');
        assert.equal(ctrl.selected['XRATU-OPENCODE'], 'DIRECT');
        const probesAfterRotation = await fs.readFile(probeLog, 'utf8');
        assert.equal(probesAfterRotation, initialProbes + 'direct\n');
        await send('A normal follow-up');
        assert.equal(await fs.readFile(probeLog, 'utf8'), probesAfterRotation);
        assert.equal(mgr.getOpenCodeNodeState('DIRECT', 'cli:' + slug).status, 'clean');
        await send('Trigger a network error', 'failed');
        assert.equal(await fs.readFile(probeLog, 'utf8'), probesAfterRotation);

        await mgr.setProviderScopeRoute('opencode-free', `node:${activeNodeId}`);
        applyNetworkConfig(netCfg);
        await send('Pinned quota', 'failed');
        assert.equal(mgr.getOpenCodeNodeState(activeNodeId, 'cli:' + slug).status, 'rate_limited');
        await send('Follow up on the same pin');
        assert.equal(mgr.getOpenCodeNodeState(activeNodeId, 'cli:' + slug).status, 'clean');
        assert.equal(await fs.readFile(probeLog, 'utf8'), probesAfterRotation, 'No probes after pinning, including on 429 and a new turn');

        await mgr.shutdown();
    } finally {
        setMihomoManager(null);
        applyNetworkConfig(defaultNetworkConfig);
        await ctrl.close();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Claude Code static-IP proxy guards, env sanitization, and scheduled routine restrictions', async () => {
    // 1. Auto-switch preset detection and safe route resolution
    assert.equal(isClaudeAutoSwitchRoute('fastest'), true);
    assert.equal(isClaudeAutoSwitchRoute('opencode-smart'), true);
    assert.equal(isClaudeAutoSwitchRoute('auto'), true);
    assert.equal(isClaudeAutoSwitchRoute('proxy'), true);
    assert.equal(isClaudeAutoSwitchRoute('direct'), false);
    assert.equal(isClaudeAutoSwitchRoute('inherit'), false);
    assert.equal(isClaudeAutoSwitchRoute('node:de-static'), false);

    assert.equal(resolveClaudeSafeProxyRoute('inherit'), 'inherit');
    assert.equal(resolveClaudeSafeProxyRoute('fastest'), 'inherit');
    assert.equal(resolveClaudeSafeProxyRoute('opencode-smart'), 'inherit');
    assert.equal(resolveClaudeSafeProxyRoute('auto'), 'inherit');
    assert.equal(resolveClaudeSafeProxyRoute('proxy'), 'inherit');
    assert.equal(resolveClaudeSafeProxyRoute('direct'), 'direct');
    assert.equal(resolveClaudeSafeProxyRoute('node:de-static'), 'node:de-static');

    // 2. Unsupported region detection
    assert.equal(isAnthropicUnsupportedRegion('IR'), true);
    assert.equal(isAnthropicUnsupportedRegion('hk'), true);
    assert.equal(isAnthropicUnsupportedRegion('CN'), true);
    assert.equal(isAnthropicUnsupportedRegion('RU'), true);
    assert.equal(isAnthropicUnsupportedRegion('DE'), false);
    assert.equal(isAnthropicUnsupportedRegion('US'), false);
    assert.equal(isAnthropicUnsupportedRegion(null), false);

    // 3. Scheduled routine & cross-engine subagent blocks for Claude Code without explicit ANTHROPIC_API_KEY
    assert.equal(isClaudeScheduledRoutineBlocked('claude', {}), true);
    assert.equal(isClaudeScheduledRoutineBlocked('claude', { ANTHROPIC_API_KEY: '  ' }), true);
    assert.equal(isClaudeScheduledRoutineBlocked('claude', { ANTHROPIC_API_KEY: 'sk-ant-test' }), false);
    assert.equal(isClaudeScheduledRoutineBlocked('xratu', {}), false);
    assert.equal(isClaudeScheduledRoutineBlocked('codex', {}), false);

    assert.equal(isClaudeCrossEngineSubagentBlocked('xratu', 'claude', {}), true);
    assert.equal(isClaudeCrossEngineSubagentBlocked('codex', 'claude', {}), true);
    assert.equal(isClaudeCrossEngineSubagentBlocked('opencode', 'claude', {}), true);
    assert.equal(isClaudeCrossEngineSubagentBlocked('claude', 'claude', {}), false);
    assert.equal(isClaudeCrossEngineSubagentBlocked('xratu', 'claude', { ANTHROPIC_API_KEY: 'sk-ant-test' }), false);
    assert.equal(isClaudeCrossEngineSubagentBlocked('xratu', 'codex', {}), false);

    // 4. Env sanitization strips leaked host Claude session vars + ELECTRON_RUN_AS_NODE,
    //    sets honest CLAUDE_CODE_ENTRYPOINT=xratu-desktop, and respects user settings.json override.
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-claude-safety-'));
    try {
        const fakeClaudeDir = path.join(tmp, 'claude-cfg');
        await fs.mkdir(fakeClaudeDir, { recursive: true });
        const dirtyEnv: NodeJS.ProcessEnv = {
            PATH: process.env.PATH,
            ELECTRON_RUN_AS_NODE: '1',
            CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
            KEEP_ME: 'ok',
        };
        for (const key of CLAUDE_HOST_SESSION_VARIABLES) dirtyEnv[key] = 'leaked';
        const cleaned = sanitizeClaudeProcessEnv(dirtyEnv, fakeClaudeDir);
        assert.equal(cleaned.CLAUDE_CODE_ENTRYPOINT, 'xratu-desktop');
        assert.equal(cleaned.ELECTRON_RUN_AS_NODE, undefined);
        assert.equal(cleaned.KEEP_ME, 'ok');
        for (const key of CLAUDE_HOST_SESSION_VARIABLES) assert.equal(cleaned[key], undefined);

        await fs.writeFile(
            path.join(fakeClaudeDir, 'settings.json'),
            JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: 'custom-team-entry' } }),
        );
        const overridden = sanitizeClaudeProcessEnv(dirtyEnv, fakeClaudeDir);
        assert.equal(overridden.CLAUDE_CODE_ENTRYPOINT, 'custom-team-entry');

        // 5. Subprocess proxy env for Claude defaults to External Proxy (user's own external proxy / OS network),
        //    never routes through built-in `fastest`/`auto`/`opencode-smart`, supports explicit `direct`,
        //    and only honors an explicitly pinned enabled node (never falling back to rotating pool).
        let netCfg: NetworkConfig = {
            ...defaultNetworkConfig,
            proxyMode: 'builtin',
            proxyUrl: 'http://127.0.0.1:10809',
            builtin: {
                ...defaultBuiltinProxyConfig,
                foreignThreadRoute: 'fastest',
            },
        };
        const ctrl = await startMockMihomoController();
        try {
            const mgr = new MihomoManager({
                dataDir: path.join(tmp, 'mihomo'),
                emitEvent: () => undefined,
                keyring: makeMockKeyring(),
                getNetworkConfig: () => netCfg,
                saveBuiltinConfig: async (next) => { netCfg = { ...netCfg, builtin: next }; },
                getSystemProxy: async () => null,
                mockEndpoints: {
                    controllerUrl: ctrl.url,
                    controllerSecret: 'test-secret',
                    muxPort: 18911,
                    muxPassword: 'mux-pw',
                    browserPort: 18912,
                    terminalPort: 18913,
                },
            });
            await mgr.addSubscription({ name: 'Static Pool', source: SAMPLE_TWO_NODES });
            await mgr.ensureCoreRunning();
            setMihomoManager(mgr);
            applyNetworkConfig(netCfg);

            const enabledNodeId = mgr.getStatus().nodes.find((n) => n.enabled)?.id;
            assert.ok(enabledNodeId);

            for (const route of ['inherit', 'fastest', 'opencode-smart', 'auto', 'proxy'] as const) {
                const env = buildProxyEnvForSubprocess(route, {}, {
                    subsystem: 'threads',
                    isClaudeCli: true,
                });
                assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:10809', `Claude route ${route} should use external proxy`);
                assert.doesNotMatch(env.HTTPS_PROXY ?? '', /18911/, `Claude route ${route} must not use Mihomo rotating pool`);
            }

            const directEnv = buildProxyEnvForSubprocess('direct', { HTTP_PROXY: 'http://stale:9999' }, {
                subsystem: 'threads',
                isClaudeCli: true,
            });
            assert.equal(directEnv.HTTP_PROXY, undefined);
            assert.equal(directEnv.HTTPS_PROXY, undefined);

            const pinnedEnv = buildProxyEnvForSubprocess(`node:${enabledNodeId}`, {}, {
                subsystem: 'threads',
                isClaudeCli: true,
            });
            assert.match(pinnedEnv.HTTPS_PROXY ?? '', new RegExp(`n-${enabledNodeId}`));
            assert.ok(pinnedEnv.NO_PROXY?.includes('localhost'));
            if (process.platform === 'win32') assert.equal(pinnedEnv.no_proxy, undefined);
            else assert.equal(pinnedEnv.NO_PROXY, pinnedEnv.no_proxy);

            assert.throws(() => buildProxyEnvForSubprocess('node:does-not-exist', {}, {
                subsystem: 'threads',
                isClaudeCli: true,
            }), /unavailable|not available|disabled|missing/i);

            // 6. Threads.setThreadProxyRoute rejects auto-switch presets on Claude threads
            const repo = path.join(tmp, 'repo');
            await fs.mkdir(repo, { recursive: true });
            const project: ProjectedProject = { id: randomUUID(), name: 'Claude Project', path: repo };
            const threads = new Threads(
                path.join(tmp, 'threads-data'),
                () => undefined,
                undefined,
                undefined,
                undefined,
                async () => ({ ...defaultEngineConfig, activeEngine: 'claude', enabledEngines: ['claude'] }),
            );
            try {
                const created = await threads.navigate(project, { type: 'newThread', projectId: project.id });
                assert.ok('sessionId' in created);
                const rejected = await threads.setThreadProxyRoute(project, created.sessionId, 'fastest');
                assert.equal(rejected.status, 'error');
                const okExternal = await threads.setThreadProxyRoute(project, created.sessionId, 'inherit');
                assert.equal(okExternal.status, 'thread');
                const okDirect = await threads.setThreadProxyRoute(project, created.sessionId, 'direct');
                assert.equal(okDirect.status, 'thread');
                const okNode = await threads.setThreadProxyRoute(project, created.sessionId, `node:${enabledNodeId}`);
                assert.equal(okNode.status, 'thread');
            } finally {
                await threads.shutdown();
            }
            await mgr.shutdown();
        } finally {
            setMihomoManager(null);
            applyNetworkConfig(defaultNetworkConfig);
            await ctrl.close();
        }
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('MihomoManager catches child spawn error cleanly without crashing utility process', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-mihomo-spawn-err-'));
    const badBin = path.join(tmp, 'not-executable-mihomo');
    await fs.writeFile(badBin, '#!/bin/sh\necho nope\n', 'utf8');
    await fs.chmod(badBin, 0o600);
    let netCfg: NetworkConfig = {
        ...defaultNetworkConfig,
        proxyMode: 'builtin',
        builtin: {
            ...defaultBuiltinProxyConfig,
            customBinaryPath: badBin,
        },
    };
    const mgr = new MihomoManager({
        dataDir: tmp,
        emitEvent: () => undefined,
        getNetworkConfig: () => netCfg,
        saveBuiltinConfig: async (builtin) => { netCfg = { ...netCfg, builtin }; },
        getSystemProxy: async () => null,
    });
    try {
        const started = await mgr.ensureCoreRunning();
        assert.equal(started, false);
        const st = mgr.getStatus();
        assert.equal(st.coreState, 'error');
        assert.ok(st.coreError && st.coreError.length > 0);
    } finally {
        await mgr.shutdown();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('CLI geo-block error without HTTP status classifies as errGeoBlocked with authFailure=false', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-cli-geoblock-'));
    const repo = path.join(tmp, 'repo');
    const dataDir = path.join(tmp, 'data');
    await fs.mkdir(repo, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    const fakeCodex = path.join(tmp, 'fake-codex.mjs');
    await fs.writeFile(fakeCodex, [
        '#!/usr/bin/env node',
        'process.stderr.write("Error: unsupported_country_region_territory - Country, region, or territory not supported\\n");',
        'process.exit(1);',
    ].join('\n'), 'utf8');
    await fs.chmod(fakeCodex, 0o755);

    const project: ProjectedProject = { id: randomUUID(), name: 'GeoRepo', path: repo };
    const threads = new Threads(
        dataDir,
        () => undefined,
        undefined,
        undefined,
        undefined,
        async () => ({
            ...defaultEngineConfig,
            activeEngine: 'codex',
            enabledEngines: ['codex'],
            customPaths: { codex: fakeCodex },
        }),
    );
    try {
        const created = await threads.navigate(project, { type: 'newThread', projectId: project.id });
        assert.ok('sessionId' in created);
        const started = await threads.handle(project, {
            type: 'startTurn',
            projectId: project.id,
            sessionId: created.sessionId,
            runId: randomUUID(),
            endpoint: 'http://127.0.0.1:1',
            model: 'gpt-5.3-codex',
            engineId: 'codex',
            mode: 'ask',
            prompt: 'hi',
        });
        assert.equal(started.status, 'thread');
        const deadline = Date.now() + 8_000;
        let lastAssistant: { status?: string; errorKey?: string; authFailure?: boolean } | undefined;
        while (Date.now() < deadline) {
            const read = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId: created.sessionId });
            if (read.status === 'thread' && !read.thread.run) {
                lastAssistant = read.thread.messages.at(-1) as typeof lastAssistant;
                break;
            }
            await new Promise((r) => setTimeout(r, 40));
        }
        assert.equal(lastAssistant?.status, 'failed');
        assert.equal(lastAssistant?.errorKey, 'errGeoBlocked');
        assert.notEqual(lastAssistant?.authFailure, true);
    } finally {
        await threads.shutdown();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Win11 QA proxy regressions: Fake-IP DoH fallback, Marzban info-banner filtering, and OpenCode free usage limit rotation', async () => {
    const subText = [
        'vless://11111111-1111-1111-1111-111111111111@1.1.1.1:443?encryption=none#%E2%9C%85%205780_exampleuser%20%F0%9F%91%A4',
        'vless://22222222-2222-2222-2222-222222222222@198.51.100.25:443?encryption=none#DE-Real-01',
    ].join('\n');
    const parsedSub = parseSubscriptionPayload(subText);

    // 1. PROXY-2: Mihomo config includes IP-based DoH fallback with Fake-IP filter (198.18.0.0/15)
    const yaml = generateMihomoConfig({
        nodes: parsedSub.nodes,
        controllerPort: 19090,
        controllerSecret: 'sec',
        muxPort: 18890,
        muxPassword: 'pw',
        browserPort: 18891,
        terminalPort: 18892,
        iranDirectBypass: true,
        fragmentMode: 'off',
    });
    assert.match(yaml, /fallback:/);
    assert.match(yaml, /https:\/\/1\.1\.1\.1\/dns-query/);
    assert.match(yaml, /198\.18\.0\.0\/15/);

    // 2. PROXY-4: Marzban / 3x-ui / Hiddify user-account banners and dummy hosts are filtered out
    assert.equal(isLikelyInfoBannerNode('✅ 5780_exampleuser 👤'), true);
    assert.equal(isLikelyInfoBannerNode('👤 testuser'), true);
    assert.equal(isLikelyInfoBannerNode('🇩🇪 DE-Frankfurt-01', '127.0.0.1', 443), true);
    assert.equal(isLikelyInfoBannerNode('🇩🇪 DE-Frankfurt-01', 'example.com', 1), true);
    assert.equal(isLikelyInfoBannerNode('🇩🇪 DE-Frankfurt-01', '198.51.100.10', 443), false);

    // 3. PROXY-5: OpenCode "Free usage limit reached" rotates even on HTTP 400 and triggers fallback classification
    const freeLimit400 = classifyOpenCodeRotatableError({
        endpoint: 'https://opencode.ai/zen/v1',
        status: 400,
        body: JSON.stringify({ error: { message: 'Free usage limit reached for this IP' } }),
    });
    assert.equal(freeLimit400.rotatable, true);
    assert.equal(freeLimit400.kind, 'rate_limited');
    const cliFreeLimit = classifyOpenCodeCliRetryError('Free usage limit reached');
    assert.equal(cliFreeLimit.rotatable, true);
    assert.equal(cliFreeLimit.kind, 'rate_limited');
    const cliDead = classifyOpenCodeCliRetryError('fetch failed: ECONNRESET while connecting to proxy');
    assert.equal(cliDead.rotatable, true);
    assert.equal(cliDead.kind, 'dead');
    assert.equal(shouldTriggerFallbackModel(undefined, undefined, 'Free usage limit reached'), true);

    // 4. PROXY-4: MihomoManager never auto-selects an info banner node as activeNode when a real node exists
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-banner-skip-'));
    let netCfg: NetworkConfig = {
        ...defaultNetworkConfig,
        proxyMode: 'builtin',
        builtin: { ...defaultBuiltinProxyConfig },
    };
    const mgr = new MihomoManager({
        dataDir: tmp,
        keyring: makeMockKeyring(),
        getNetworkConfig: () => netCfg,
        saveBuiltinConfig: async (next) => {
            netCfg = { ...netCfg, builtin: next };
        },
        getSystemProxy: async () => null,
        emitEvent: () => undefined,
    });
    try {
        await mgr.addSubscription({ name: 'TestSub', source: subText });
        const status = mgr.getStatus();
        assert.equal(status.activeNodeName, 'DE-Real-01', 'must prefer real node over info banner');
        assert.equal(status.opencodeNodeName, 'DE-Real-01', 'must prefer real node for OpenCode too');

        // 5. OpenCode turn failure immediately demotes a previously clean node to rate_limited
        // even when auto-rotation does not run, and an older concurrent success never erases it.
        const realNodeId = status.activeNodeId!;
        const model = 'opencode/subq-savant-1.4-free';
        const olderTurnStartedAt = Date.now() - 5_000;
        await mgr.recordOpenCodeTurnSuccess(realNodeId, model, 'thread-1');
        assert.equal(mgr.getOpenCodeNodeState(realNodeId, 'subq-savant-1.4-free').status, 'clean');
        await mgr.recordOpenCodeTurnFailure(realNodeId, model, 'rate_limited', Date.now() + 60_000);
        assert.equal(mgr.getOpenCodeNodeState(realNodeId, 'subq-savant-1.4-free').status, 'rate_limited');
        const updatedNode = mgr.getStatus().nodes.find((n) => n.id === realNodeId);
        assert.equal(updatedNode?.opencodeModels?.['subq-savant-1.4-free']?.status, 'rate_limited');
        await mgr.recordOpenCodeTurnSuccess(realNodeId, model, 'thread-2', olderTurnStartedAt);
        assert.equal(
            mgr.getOpenCodeNodeState(realNodeId, 'subq-savant-1.4-free').status,
            'rate_limited',
            'an older concurrent turn finishing later must not clear a newer rate-limit failure',
        );
    } finally {
        await mgr.shutdown();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('OpenCode route attribution never blames default node on fastest route and attributes inherited direct to DIRECT', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-oc-attr-'));
    let netCfg: NetworkConfig = {
        ...defaultNetworkConfig,
        proxyMode: 'builtin',
        builtin: {
            ...defaultBuiltinProxyConfig,
            opencodeSmartRotation: false,
            opencodeFreeThreadRoute: 'direct',
        },
    };
    const mgr = new MihomoManager({
        dataDir: tmp,
        keyring: makeMockKeyring(),
        getNetworkConfig: () => netCfg,
        saveBuiltinConfig: async (next) => {
            netCfg = { ...netCfg, builtin: next };
        },
        getSystemProxy: async () => null,
        emitEvent: () => undefined,
    });
    try {
        await mgr.addSubscription({ name: 'TwoNodes', source: SAMPLE_TWO_NODES });
        const [nodeA, nodeB] = mgr.allNodes();
        assert.ok(nodeA && nodeB && nodeA.id !== nodeB.id);
        await mgr.selectDefaultNode(nodeA.id);
        const model = 'opencode/subq-savant-1.4-free';
        const slug = 'subq-savant-1.4-free';

        // Default node A starts clean; node B (distinct fastest exit) starts unknown.
        await mgr.recordOpenCodeTurnSuccess(nodeA.id, model, 'seed-clean');
        assert.equal(mgr.getOpenCodeNodeState(nodeA.id, slug).status, 'clean');
        assert.equal(mgr.getOpenCodeNodeState(nodeB.id, slug).status, 'unknown');

        // 1. Dynamic `fastest` route with smart rotation off: attempted exit is unknown,
        // so neither a failure nor a success mutates default node A or node B.
        const fastestCli = resolveOpenCodeCliAttemptedNode(mgr, 'fastest', false);
        assert.equal(fastestCli.nodeId, undefined);
        await mgr.recordOpenCodeTurnFailure(fastestCli.nodeId, model, 'rate_limited', Date.now() + 60_000);
        assert.equal(mgr.getOpenCodeNodeState(nodeA.id, slug).status, 'clean', 'fastest-route failure must not demote default node A');
        assert.equal(mgr.getOpenCodeNodeState(nodeB.id, slug).status, 'unknown');

        // Also ensure a fastest-route success cannot mark an unknown default node clean.
        const freshModel = 'opencode/big-pickle';
        assert.equal(mgr.getOpenCodeNodeState(nodeA.id, 'big-pickle').status, 'unknown');
        await mgr.recordOpenCodeTurnSuccess(fastestCli.nodeId, freshModel, 'fastest-ok', Date.now());
        assert.equal(mgr.getOpenCodeNodeState(nodeA.id, 'big-pickle').status, 'unknown', 'fastest-route success must not mark default node A clean');

        // 2. Native turn inheriting `opencodeFreeThreadRoute: 'direct'` with smart rotation off:
        // a 429 must be attributed to DIRECT, leaving active proxy node A clean.
        const inheritedDirect = resolveNativeOpenCodeRouteNode(mgr, 'inherit', normalizeBuiltinProxyConfig(netCfg.builtin));
        assert.equal(inheritedDirect.effectiveRoute, 'direct');
        assert.equal(inheritedDirect.nodeId, 'DIRECT');
        await mgr.recordOpenCodeTurnFailure(inheritedDirect.nodeId, model, 'rate_limited', Date.now() + 60_000);
        assert.equal(mgr.getOpenCodeNodeState('DIRECT', slug).status, 'rate_limited');
        assert.equal(mgr.getOpenCodeNodeState(nodeA.id, slug).status, 'clean', 'inherited direct 429 must leave active proxy node A clean');
    } finally {
        await mgr.shutdown();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Overlapping profiles keep independent node identities, pins and CLI verdicts across reload', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-profile-overlap-'));
    const ctrl = await startMockMihomoController(() => null);
    let config: NetworkConfig = { ...defaultNetworkConfig, proxyMode: 'builtin' };
    const keyring = makeMockKeyring();
    const seen = new Set<string>();
    const started = Promise.withResolvers<void>();
    let waitForPin = false;
    const manager = () => new MihomoManager({
        dataDir: dir, keyring, emitEvent: () => undefined, getNetworkConfig: () => config,
        saveBuiltinConfig: async builtin => { config = { ...config, builtin }; },
        getSystemProxy: async () => null,
        mockEndpoints: { controllerUrl: ctrl.url, controllerSecret: 'test', muxPort: 18890, muxPassword: 'test', browserPort: 18891, terminalPort: 18892 },
        probeOpenCodeCli: async ({ proxyUrl, model, signal }) => {
            if (waitForPin) {
                started.resolve();
                await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
                return { ok: true };
            }
            assert.equal(model, 'big-pickle');
            const user = new URL(proxyUrl).username;
            seen.add(user);
            return user === winner ? { ok: true, latencyMs: 120 } : { ok: false, kind: 'rate_limited' };
        },
    });
    let winner = '';
    let mgr = manager();
    try {
        const profile = (suffix: string) => Array.from({ length: 15 }, (_, i) =>
            `vless://11111111-2222-3333-4444-555555555555@relay.example.net:443?security=tls&type=ws&path=/${i}&host=${suffix}.example.net#${suffix}-${i}`).join('\n');
        const first = await mgr.addSubscription({ name: 'First', source: profile('one') });
        const pin = first.status.nodes[0].id;
        await mgr.setProviderScopeRoute('opencode-free', `node:${pin}`);
        const second = await mgr.addSubscription({ name: 'Second', source: profile('two') });
        const ids = second.status.nodes.map(node => node.id);
        assert.equal(new Set(ids).size, 30);
        assert.equal(second.status.builtinConfig.opencodeSmartRotation, false);
        assert.equal(mgr.getNodeById(pin)?.name, 'one-0');
        const secondId = second.status.subscriptions[0].id;
        assert.equal((await mgr.toggleSubscription(secondId, false)).nodes.length, 15);
        await mgr.toggleSubscription(secondId, true);
        await mgr.shutdown();
        mgr = manager();
        await mgr.initialize();
        assert.deepEqual(mgr.getStatus().nodes.map(n => n.id), ids);
        assert.equal(mgr.getStatus().builtinConfig.opencodeFreeThreadRoute, `node:${pin}`);
        winner = 'n-' + ids.at(-1);
        await mgr.testNodes({ target: 'general' });
        const result = await mgr.testNodes({ target: 'opencode', model: 'opencode/big-pickle', useOpenCodeCli: true });
        assert.equal(seen.size, 31);
        assert.equal(result.nodes.filter(n => n.opencodeModels?.['cli:big-pickle']?.status === 'clean').length, 1);
        assert.equal(result.nodes.at(-1)?.opencodeModels?.['cli:big-pickle']?.status, 'clean');
        assert.equal(result.nodes.at(-1)?.opencodeModels?.['big-pickle'], undefined);
        assert.equal((await mgr.setProviderScopeRoute('opencode-free', 'opencode-smart')).builtinConfig.opencodeSmartRotation, true);
        waitForPin = true;
        const hunt = mgr.huntWorkingNode({ target: 'opencode', reason: 'manual', model: 'big-pickle', useOpenCodeCli: true,
            wallClockMs: 3000 });
        await Promise.race([started.promise, hunt.then(result => { throw new Error('Hunt ended before probe start: ' + result.reason); }),
            new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Probe did not start')), 5000); timer.unref(); })]);
        await mgr.setProviderScopeRoute('opencode-free', `node:${pin}`);
        assert.equal((await hunt).reason, 'aborted');
        assert.equal(mgr.getStatus().hunt, null);
        assert.equal(mgr.getStatus().opencodeNodeId, pin);
    } finally {
        await mgr.shutdown();
        await ctrl.close();
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('Bundled Mihomo forwards simultaneous node-specific CONNECT requests to different upstreams after profile reload', async t => {
    if (!await resolveMihomoBinary()) return t.skip('No bundled Mihomo');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-real-mux-'));
    const upstreams = ['one', 'two'].map(name => {
        const server = http.createServer();
        server.on('connect', (req, socket) => {
            socket.on('error', () => undefined);
            socket.end('HTTP/1.1 200 Connection Established\r\n\r\n' + name);
        });
        return server;
    });
    const mgr = new MihomoManager({
        dataDir: dir, emitEvent: () => undefined, getSystemProxy: async () => null,
        getNetworkConfig: () => ({ ...defaultNetworkConfig, proxyMode: 'builtin' }),
        saveBuiltinConfig: async () => undefined,
    });
    try {
        // Only this fixture substitutes loopback after subscription validation.
        const nodes = mgr.allNodes.bind(mgr);
        mgr.allNodes = () => nodes().map(n => ({ ...n, mihomo: { ...n.mihomo, server: '127.0.0.1' } }));
        for (const [i, server] of upstreams.entries()) {
            await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
            const port = (server.address() as net.AddressInfo).port;
            await mgr.addSubscription({ name: String(i), source: `http://user:pass@fixture.example.net:${port}#node-${i}` });
        }
        assert.equal(mgr.getStatus().coreError, null);
        const replies = await Promise.all(mgr.allNodes().map(node => new Promise<string>((resolve, reject) => {
            const url = new URL(mgr.getMuxProxyUrl('n-' + node.id)!);
            const auth = Buffer.from(url.username + ':' + url.password).toString('base64');
            const socket = net.connect(Number(url.port), '127.0.0.1', () => {
                socket.write('CONNECT opencode.ai:443 HTTP/1.1\r\nHost: opencode.ai:443\r\nProxy-Authorization: Basic ' + auth + '\r\n\r\n');
            });
            let body = '';
            socket.on('data', chunk => { body += chunk; });
            socket.on('error', reject);
            socket.setTimeout(5000, () => socket.destroy(new Error('No CONNECT reply')));
            socket.on('end', () => resolve(body.split('\r\n\r\n').at(-1)!));
        })));
        assert.deepEqual(replies, ['two', 'one']);
    } finally {
        await mgr.shutdown();
        upstreams.forEach(server => server.close());
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('inherited model routes cannot fall back to direct when the built-in core fails', async () => {
    applyNetworkConfig({ ...defaultNetworkConfig, proxyMode: 'builtin', builtin: {
        ...defaultBuiltinProxyConfig, foreignThreadRoute: 'direct', opencodeFreeThreadRoute: 'opencode-smart',
    } });
    setMihomoManager({ isRunning: () => false, isBypassingVpnTunnel: () => false,
        ensureCoreRunning: async () => false } as unknown as MihomoManager);
    try {
        const url = 'https://opencode.ai/zen/v1/chat/completions';
        await assert.rejects(getProxyDispatcherForUrlAsync(url, 'inherit', { isOpenCode: true }), /could not start/);
        assert.equal(await getProxyDispatcherForUrlAsync(url, 'inherit', { isOpenCode: false }), undefined);
        assert.equal(await getProxyDispatcherForUrlAsync(url, 'direct'), undefined);
    } finally {
        setMihomoManager(null);
        applyNetworkConfig(defaultNetworkConfig);
    }
});

test('headless download selection starts the built-in core before probing or resuming', async () => {
    let running = false;
    applyNetworkConfig({ ...defaultNetworkConfig, proxyMode: 'builtin' });
    setMihomoManager({ isRunning: () => running, ensureCoreRunning: async () => (running = true),
        getMuxProxyUrl: () => 'http://127.0.0.1:8888', describeRoute: () => 'fastest',
        findFastestDownloadNode: async () => 'chosen' } as unknown as MihomoManager);
    try {
        const url = new URL('https://example.com/file');
        const signal = new AbortController().signal;
        assert.equal(await selectDownloadRoute(url, 'fastest', signal), 'node:chosen');
        running = false;
        assert.equal(await selectDownloadRoute(url, 'fastest', signal, true), 'fastest');
        assert.equal(running, true);
    } finally {
        setMihomoManager(null);
        applyNetworkConfig(defaultNetworkConfig);
    }
});

test('OpenCode Smart regressions: locked-vault race, per-probe timeout classification, and manual preemption of auto hunt', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-oc-smart-reg-'));
    const ctrl = await startMockMihomoController();
    let netCfg: NetworkConfig = {
        ...defaultNetworkConfig,
        proxyMode: 'builtin',
        builtin: { ...defaultBuiltinProxyConfig, opencodeSmartRotation: true },
    };
    try {
        // 1. Concurrent ensureCoreRunning() waits for initialize() and fails closed if the vault is locked.
        const lockedDir = path.join(tmp, 'locked');
        const seedKeyring = makeMockKeyring();
        const seedMgr = new MihomoManager({
            dataDir: lockedDir,
            keyring: seedKeyring,
            emitEvent: () => undefined,
            getNetworkConfig: () => ({ ...netCfg, proxyMode: 'off' }),
            saveBuiltinConfig: async () => undefined,
            getSystemProxy: async () => null,
        });
        await seedMgr.addSubscription({ name: 'Seed', source: SAMPLE_TWO_NODES });
        await seedMgr.shutdown();

        const slowLockedKeyring: ProxyKeyringAdapter = {
            seal: async () => 'sealed-unused',
            unseal: async () => {
                await new Promise((r) => setTimeout(r, 30));
                return undefined;
            },
        };
        const lockedMgr = new MihomoManager({
            dataDir: lockedDir,
            keyring: slowLockedKeyring,
            emitEvent: () => undefined,
            getNetworkConfig: () => netCfg,
            saveBuiltinConfig: async (builtin) => { netCfg = { ...netCfg, builtin }; },
            getSystemProxy: async () => null,
            mockEndpoints: {
                controllerUrl: ctrl.url, controllerSecret: 'sec',
                muxPort: 18940, muxPassword: 'pw', browserPort: 18941, terminalPort: 18942,
            },
        });
        const [, startA, startB] = await Promise.all([
            lockedMgr.initialize(),
            lockedMgr.ensureCoreRunning(),
            lockedMgr.ensureCoreRunning(),
        ]);
        assert.equal(startA, false);
        assert.equal(startB, false);
        assert.equal(lockedMgr.getStatus().vaultState, 'locked');
        assert.equal(lockedMgr.getStatus().coreState, 'stopped');
        await lockedMgr.shutdown();

        // 2. Manual OpenCode hunt preempts an active automatic hunt instead of joining it,
        //    and runNodeTests supports DIRECT + preserves per-probe dead timeout classification.
        const huntDir = path.join(tmp, 'hunt');
        const autoProbeStarted = Promise.withResolvers<void>();
        let mode: 'auto-stall' | 'manual-win' | 'test-timeout' = 'auto-stall';
        const mgr = new MihomoManager({
            dataDir: huntDir,
            keyring: makeMockKeyring(),
            emitEvent: () => undefined,
            getNetworkConfig: () => netCfg,
            saveBuiltinConfig: async (builtin) => { netCfg = { ...netCfg, builtin }; },
            getSystemProxy: async () => null,
            mockEndpoints: {
                controllerUrl: ctrl.url, controllerSecret: 'sec',
                muxPort: 18943, muxPassword: 'pw', browserPort: 18944, terminalPort: 18945,
            },
            probeOpenCodeCli: async ({ proxyUrl, signal }) => {
                const user = new URL(proxyUrl).username;
                if (mode === 'auto-stall') {
                    autoProbeStarted.resolve();
                    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
                    return { ok: false, detail: 'aborted' };
                }
                if (mode === 'test-timeout') {
                    return { ok: false, kind: 'dead', detail: 'Timed out after 25s' };
                }
                return user === 'direct' ? { ok: true, latencyMs: 55 } : { ok: false, kind: 'rate_limited' };
            },
        });
        await mgr.addSubscription({ name: 'Two', source: SAMPLE_TWO_NODES });
        await mgr.ensureCoreRunning();

        const autoHunt = mgr.huntWorkingNode({
            target: 'opencode', reason: 'opencode_limit', model: 'opencode/big-pickle', useOpenCodeCli: true, wallClockMs: 10_000,
        });
        await autoProbeStarted.promise;
        mode = 'manual-win';
        const manualHunt = await mgr.huntWorkingNode({
            target: 'opencode', reason: 'manual', model: 'opencode/big-pickle', useOpenCodeCli: true, wallClockMs: 5_000,
        });
        const autoOutcome = await autoHunt;
        assert.equal(autoOutcome.reason, 'aborted', 'manual hunt must preempt running automatic hunt');
        assert.equal(manualHunt.found, true);
        assert.equal(manualHunt.nodeId, 'DIRECT');

        // 3. Explicit nodeIds=['DIRECT'] tests DIRECT and preserves dead classification from probeOpenCodeCli.
        mode = 'test-timeout';
        await mgr.testNodes({
            target: 'opencode',
            model: 'opencode/big-pickle',
            useOpenCodeCli: true,
            nodeIds: ['DIRECT'],
        });
        assert.equal(mgr.getOpenCodeNodeState('DIRECT', 'cli:big-pickle').status, 'dead');
        await mgr.shutdown();
    } finally {
        await ctrl.close();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});
