import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { watch } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    XratuApiError,
    XratuClient,
    discoverRuntimeState,
} from '../../packages/sdk/src/index';
import {
    ExternalApiAuthStore,
    ProfileAlreadyOwnedError,
    readRuntimeState,
    writeRuntimeState,
} from '../host/external-api-auth';
import { isModeWithinLimit } from '../shared/api-contracts';
import { createXratuServiceCore } from '../host/service-core';
import { defaultDesktopPrefs } from '../shared/workflow-contracts';

interface MockLlmTurn {
    text?: string;
    delayMs?: number;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

async function startMockOpenAiServer(turns: () => MockLlmTurn): Promise<{
    url: string;
    close: () => Promise<void>;
}> {
    const server = http.createServer((req, res) => {
        if (req.url === '/v1/models') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-coder', object: 'model' }] }));
            return;
        }
        if (req.url === '/v1/chat/completions' && req.method === 'POST') {
            const chunks: Buffer[] = [];
            req.on('data', (c: Buffer) => chunks.push(c));
            req.on('end', () => {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { stream?: boolean };
                const spec = turns();
                const respond = () => {
                    if (body.stream) {
                        res.writeHead(200, {
                            'Content-Type': 'text/event-stream',
                            'Cache-Control': 'no-cache',
                            Connection: 'keep-alive',
                        });
                        if (spec.toolCalls?.length) {
                            const chunk = {
                                id: 'chatcmpl-mock',
                                object: 'chat.completion.chunk',
                                choices: [{
                                    index: 0,
                                    delta: {
                                        role: 'assistant',
                                        tool_calls: spec.toolCalls.map((tc, index) => ({
                                            index,
                                            id: tc.id,
                                            type: 'function',
                                            function: {
                                                name: tc.name,
                                                arguments: JSON.stringify(tc.arguments),
                                            },
                                        })),
                                    },
                                    finish_reason: null,
                                }],
                            };
                            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
                            res.write(`data: ${JSON.stringify({
                                id: 'chatcmpl-mock',
                                object: 'chat.completion.chunk',
                                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
                            })}\n\n`);
                        } else {
                            const text = spec.text ?? 'Hello from mock Xratu model!';
                            const half = Math.max(1, Math.floor(text.length / 2));
                            for (const part of [text.slice(0, half), text.slice(half)]) {
                                if (!part) continue;
                                res.write(`data: ${JSON.stringify({
                                    id: 'chatcmpl-mock',
                                    object: 'chat.completion.chunk',
                                    choices: [{ index: 0, delta: { content: part }, finish_reason: null }],
                                })}\n\n`);
                            }
                            res.write(`data: ${JSON.stringify({
                                id: 'chatcmpl-mock',
                                object: 'chat.completion.chunk',
                                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                                usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
                            })}\n\n`);
                        }
                        res.write('data: [DONE]\n\n');
                        res.end();
                        return;
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        id: 'chatcmpl-mock',
                        object: 'chat.completion',
                        choices: [{
                            index: 0,
                            message: { role: 'assistant', content: spec.text ?? 'Hello from mock Xratu model!' },
                            finish_reason: 'stop',
                        }],
                    }));
                };
                if (spec.delayMs && spec.delayMs > 0) {
                    setTimeout(respond, spec.delayMs);
                } else {
                    respond();
                }
            });
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

async function runCliProcess(
    cliEntry: string,
    args: string[],
    opts?: { stdin?: string; env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cliEntry, ...args], {
            cwd: opts?.cwd,
            env: { ...process.env, ...(opts?.env ?? {}) },
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
        child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
        child.once('error', reject);
        child.once('close', (code) => resolve({ code, stdout, stderr }));
        if (opts?.stdin !== undefined) {
            child.stdin.write(opts.stdin);
        }
        child.stdin.end();
    });
}

test('background serve starts one profile server for concurrent launchers and reuses it', { skip: process.platform === 'win32' }, async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'xratu-background-'));
    const cliEntry = path.resolve(process.cwd(), 'out/desktop/host/xratu-cli.cjs');
    let pid: number | undefined;
    try {
        const replies = await Promise.all([0, 1].map(() => runCliProcess(cliEntry, [
            'serve', '--background', '--json', '--data-dir', dataDir, '--port', '0',
        ])));
        for (const reply of replies) assert.equal(reply.code, 0, reply.stderr);
        const first = JSON.parse(replies[0].stdout) as { pid: number; ready: boolean };
        const second = JSON.parse(replies[1].stdout) as { pid: number; ready: boolean };
        pid = first.pid;
        assert.equal(first.ready, true);
        assert.equal(second.pid, first.pid);
        const client = await XratuClient.connect({ dataDir });
        assert.equal((await client.health()).pid, first.pid);
        assert.ok((await client.snapshot()).projects);
    } finally {
        const state = await discoverRuntimeState(dataDir);
        pid ??= state?.pid;
        if (pid) {
            // On macOS directory notifications can coalesce or miss the unlink.
            // Watch the lock inode and verify the actual postcondition even if
            // the notification never arrives. Only ENOENT proves release.
            const lock = path.join(dataDir, 'xratu-service.lock');
            const watcher = watch(lock);
            try {
                const released = new Promise<void>((resolve, reject) => {
                    const check = () => void readFile(lock).catch((err: NodeJS.ErrnoException) => {
                        if (err.code === 'ENOENT') resolve();
                    });
                    watcher.on('change', check);
                    watcher.once('error', (err: NodeJS.ErrnoException) => {
                        if (err.code === 'ENOENT') resolve();
                        else reject(err);
                    });
                });
                process.kill(pid, 'SIGTERM');
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                    await Promise.race([released, new Promise<void>(resolve => {
                        timer = setTimeout(resolve, 10_000);
                    })]);
                } finally {
                    clearTimeout(timer);
                }
                await assert.rejects(readFile(lock), { code: 'ENOENT' }, 'Background server did not release its profile');
            } finally {
                watcher.close();
            }
        }
        await rm(dataDir, { recursive: true, force: true });
    }
});

test('Desktop retries a busy profile without restarting or taking the live lock', async t => {
    const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'xratu-profile-retry-'));
    const owner = createXratuServiceCore({ dataDirectory, defaultLocale: 'en', headless: true });
    await owner.ready();
    const desktop = createXratuServiceCore({ dataDirectory, defaultLocale: 'en', headless: false });
    t.after(async () => {
        await desktop.shutdown();
        await owner.shutdown();
        await rm(dataDirectory, { recursive: true, force: true });
    });
    await assert.rejects(desktop.ready(), ProfileAlreadyOwnedError);
    assert.deepEqual(await desktop.handle({ type: 'read' }), { status: 'error', code: 'backgroundProfileBusy' });
    assert.equal((await owner.handle({ type: 'read' })).status, 'ok');
    await owner.shutdown();
    const replies = await Promise.all([desktop.handle({ type: 'read' }), desktop.handle({ type: 'read' })]);
    assert.deepEqual(replies.map(r => r.status), ['ok', 'ok']);
});

test('external API security: discovery, CSRF/Host, private search guard, scopes, plan allowlist, revocation, and profile lock', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-api-sec-'));
    // Nest dataDir INSIDE projectDir (mirrors Scratch = $HOME containing ~/.config/Xratu Desktop!)
    const projectDir = path.join(tmp, 'home-workspace');
    const dataDir = path.join(projectDir, '.config', 'xratu-profile');
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(projectDir, 'hello.txt'), 'world from xratu\n', 'utf8');

    // Stale runtime-state with non-existent PID must be ignored.
    await writeRuntimeState(dataDir, {
        version: 1,
        pid: 999_999_991,
        host: '127.0.0.1',
        port: 49999,
        origin: 'http://127.0.0.1:49999',
        rpcUrl: 'http://127.0.0.1:49999/v1/rpc',
        sseUrl: 'http://127.0.0.1:49999/v1/events',
        mcpUrl: 'http://127.0.0.1:49999/mcp',
        startedAt: new Date().toISOString(),
        appVersion: '0.1.6',
        capabilities: { browser: false, keyring: false },
    });
    assert.equal(await readRuntimeState(dataDir), undefined);
    assert.equal(await discoverRuntimeState(dataDir), undefined);

    const browserCalls: Array<{ action: string; locator?: string }> = [];
    const core = createXratuServiceCore({
        dataDirectory: dataDir,
        defaultLocale: 'en',
        headless: false,
        hasBrowserCapability: true,
        hasKeyringCapability: false,
        browserBroker: async (cmd) => {
            browserCalls.push({ action: cmd.action, locator: cmd.locator });
            return {
                status: 'browserResult',
                state: {
                    browserId: 'b1',
                    status: 'ready',
                    url: cmd.url ?? 'http://127.0.0.1:3000',
                    title: 'Test',
                    loading: false,
                    viewport: { width: 1280, height: 800 },
                    viewportMode: 'fixed',
                    consoleErrors: [],
                    failedRequests: [],
                },
            };
        },
    });

    try {
        await core.ready();

        // Second core on same dataDir must fail profile lock acquisition!
        const rival = createXratuServiceCore({
            dataDirectory: dataDir,
            defaultLocale: 'en',
            headless: true,
        });
        await assert.rejects(
            () => rival.ready(),
            (err: unknown) => err instanceof ProfileAlreadyOwnedError,
        );
        await rival.shutdown().catch(() => undefined);

        // Disabled by default (opt-in).
        const initial = await core.handle({ type: 'getExternalApiState' });
        assert.equal(initial.status, 'externalApiState');
        assert.equal(initial.state.running, false);

        // Enable via desktop IPC command.
        const enabled = await core.handle({
            type: 'saveExternalApiConfig',
            config: { enabled: true, port: 0, allowLocalAutoAuth: true, defaultModeLimit: 'ask' },
        });
        assert.equal(enabled.status, 'externalApiState');
        assert.equal(enabled.state.running, true);
        const discovered = await discoverRuntimeState(dataDir);
        assert.ok(discovered);

        // Register projectDir that encloses dataDir!
        const opened = await core.handle({ type: 'open', path: projectDir });
        assert.equal(opened.status, 'ok');
        const projectId = opened.snapshot.projects[0].id;

        // 1. P0 Regression: searchProjectContent MUST NOT return lines from local-api-secret inside dataDir!
        const localClient = await XratuClient.connect({ dataDir });
        const secretSearch = await localClient.projects.search(projectId, 'xratu_local_');
        assert.equal(secretSearch.matches.length, 0, 'local-api-secret must never leak via searchProjectContent');
        const normalSearch = await localClient.projects.search(projectId, 'world from xratu');
        assert.equal(normalSearch.matches.length, 1);

        // 2. P0 Regression: local-auto does NOT grant admin -> cannot self-escalate or run blocked commands.
        await assert.rejects(
            () => localClient.rpc({ type: 'createApiToken', label: 'escalate', scopes: ['admin'], modeLimit: 'full' }),
            (err: unknown) => err instanceof XratuApiError && err.httpStatus === 403 && err.code === 'insufficient_scope',
        );
        await assert.rejects(
            () => localClient.rpc({ type: 'terminalCreate', projectId, command: 'echo pwned' }),
            (err: unknown) => err instanceof XratuApiError && err.httpStatus === 403 && err.code === 'command_not_allowed',
        );
        await assert.rejects(
            () => localClient.rpc({ type: 'shutdown' }),
            (err: unknown) => err instanceof XratuApiError && err.httpStatus === 403 && err.code === 'command_not_allowed',
        );
        await assert.rejects(
            () => localClient.rpc({ type: 'saveExternalApiConfig', config: { enabled: true, port: 0, allowLocalAutoAuth: true, defaultModeLimit: 'full' } }),
            (err: unknown) => err instanceof XratuApiError && err.httpStatus === 403 && err.code === 'command_not_allowed',
        );

        // 3. P0 Regression: local-api-secret must NOT be sent to a spoofed server at another URL!
        const fakeServer = http.createServer((req, res) => {
            if (req.url === '/v1/health') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, app: 'xratu-desktop', version: '0.1.6', pid: process.pid, headless: false, capabilities: { browser: false, keyring: false } }));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise<void>((resolve) => fakeServer.listen(0, '127.0.0.1', resolve));
        const fakePort = (fakeServer.address() as AddressInfo).port;
        try {
            await assert.rejects(
                () => XratuClient.connect({ url: `http://127.0.0.1:${fakePort}`, dataDir }),
                (err: unknown) => err instanceof XratuApiError && err.code === 'missing_token',
            );
        } finally {
            await new Promise<void>((resolve) => fakeServer.close(() => resolve()));
        }

        // 4. P0 Regression: plan-capped operate token blocked from direct shell, live escalation, routines, gitCommit, worktree, child sessions.
        const planOperateTok = await core.handle({
            type: 'createApiToken',
            label: 'Plan Operate',
            scopes: ['read', 'operate', 'mcp'],
            modeLimit: 'plan',
        });
        assert.equal(planOperateTok.status, 'apiTokenCreated');
        const planClient = await XratuClient.connect({ url: discovered.origin, token: planOperateTok.token });

        const dummySessionId = randomUUID();
        const planBlockedCommands = [
            { type: 'gitCommit', projectId, message: 'pwn' },
            { type: 'createWorktree', projectId, sessionId: dummySessionId, branch: 'pwn' },
            { type: 'updateLiveSessionOptions', projectId, sessionId: dummySessionId, mode: 'full' },
            { type: 'saveRoutine', title: 'r', projectId, prompt: 'x', mode: 'auto-edit', schedule: { type: 'interval', everyMs: 60_000 } },
            { type: 'createChildSession', projectId, sessionId: dummySessionId, profile: 'general', prompt: 'x' },
            { type: 'decideApproval', projectId, sessionId: dummySessionId, runId: randomUUID(), approvalId: 'a1', decisions: { c1: true } },
            { type: 'browserCommand', action: 'click', locator: '#btn' },
        ];
        for (const cmd of planBlockedCommands) {
            await assert.rejects(
                () => planClient.rpc(cmd),
                (err: unknown) => err instanceof XratuApiError && err.httpStatus === 403 && err.code === 'mode_limit_exceeded',
                `Expected 403 mode_limit_exceeded for ${cmd.type} under plan`,
            );
        }

        // 5. P0 Regression: MCP xratu_thread_approve cannot approve via decision="deny" + decisions={id:true}!
        const mcpApproveBypass = await planClient.mcp.callTool('xratu_tool_call', {
            name: 'xratu_thread_approve',
            arguments: {
                projectId,
                sessionId: dummySessionId,
                runId: randomUUID(),
                approvalId: 'a1',
                decision: 'deny',
                decisions: { call_1: true },
            },
        });
        assert.equal(mcpApproveBypass.isError, true);
        assert.match(mcpApproveBypass.content[0]?.text ?? '', /cannot include true entries/i);

        // 6. P0 Regression: read-only token blocked from previewHistory, discoverLocalRuntimes, listMcpState(connect:true), getExternalApiState.
        const readTok = await core.handle({
            type: 'createApiToken',
            label: 'Read Only',
            scopes: ['read'],
            modeLimit: 'plan',
        });
        assert.equal(readTok.status, 'apiTokenCreated');
        const readClient = await XratuClient.connect({ url: discovered.origin, token: readTok.token });
        for (const cmd of [
            { type: 'previewHistory', projectId, folder: projectDir },
            { type: 'discoverLocalRuntimes' },
            { type: 'listMcpState', projectId, connect: true },
            { type: 'getExternalApiState' },
        ]) {
            await assert.rejects(
                () => readClient.rpc(cmd),
                (err: unknown) => err instanceof XratuApiError && err.httpStatus === 403 && err.code === 'insufficient_scope',
                `Expected 403 insufficient_scope for ${cmd.type} with read token`,
            );
        }

        // 7. P0 Regression: admin token capped at `plan` cannot mint an `ask`/`full` token!
        const planAdminTok = await core.handle({
            type: 'createApiToken',
            label: 'Plan Admin',
            scopes: ['read', 'operate', 'mcp', 'admin'],
            modeLimit: 'plan',
        });
        assert.equal(planAdminTok.status, 'apiTokenCreated');
        const planAdminClient = await XratuClient.connect({ url: discovered.origin, token: planAdminTok.token });
        await assert.rejects(
            () => planAdminClient.rpc({ type: 'createApiToken', label: 'bad', scopes: ['operate'], modeLimit: 'full' }),
            (err: unknown) => err instanceof XratuApiError && err.httpStatus === 403 && err.code === 'mode_limit_exceeded',
        );

        // 8. P0 Regression: browserAgentAccess=false blocks external browser commands; browserAgentAccess=true accepts locator & selector alias.
        await core.handle({ type: 'saveDesktopPrefs', prefs: { ...defaultDesktopPrefs, browserAgentAccess: false } });
        const blockedBrowserRpc = await localClient.browser.click('#submit');
        assert.equal(blockedBrowserRpc.status, 'error');
        assert.match(String(blockedBrowserRpc.detail ?? ''), /browser access is disabled/i);
        assert.equal(browserCalls.length, 0);

        await core.handle({ type: 'saveDesktopPrefs', prefs: { ...defaultDesktopPrefs, browserAgentAccess: true } });
        const okBrowserRpc = await localClient.browser.click('#submit');
        assert.equal(okBrowserRpc.status, 'browserResult');
        assert.deepEqual(browserCalls.at(-1), { action: 'click', locator: '#submit' });

        const okBrowserMcp = await localClient.mcp.callTool('xratu_tool_call', {
            name: 'xratu_browser_command',
            arguments: { action: 'click', selector: '#via-alias' },
        });
        assert.notEqual(okBrowserMcp.isError, true);
        assert.deepEqual(browserCalls.at(-1), { action: 'click', locator: '#via-alias' });

        // 9. P1 Regression: revoked token immediately closes active SSE stream!
        const sseAbort = new AbortController();
        const streamRes = await fetch(discovered.sseUrl, {
            headers: { Authorization: `Bearer ${readTok.token}` },
            signal: sseAbort.signal,
        });
        assert.equal(streamRes.status, 200);
        const reader = streamRes.body!.getReader();
        const firstChunk = await reader.read();
        assert.equal(firstChunk.done, false);

        await core.handle({ type: 'revokeApiToken', tokenId: readTok.info.id });
        const nextChunk = await Promise.race([
            reader.read(),
            new Promise<{ done: boolean }>((_, reject) => setTimeout(() => reject(new Error('SSE did not close after revocation')), 2000)),
        ]);
        assert.equal(nextChunk.done, true, 'SSE stream must close immediately when token is revoked');
        sseAbort.abort();

        // 10. P2 Regression: unknown/deleted Mcp-Session-Id returns HTTP 404!
        const badSessionRes = await fetch(discovered.mcpUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${planOperateTok.token}`,
                'Mcp-Session-Id': 'non-existent-session-id',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        assert.equal(badSessionRes.status, 404);

        // 11. P0 Regression: CSRF Origin blocked with 403.
        const csrfRes = await fetch(`${discovered.origin}/v1/health`, {
            headers: { Origin: 'https://evil.example' },
        });
        assert.equal(csrfRes.status, 403);

        await planClient.mcp.close();
        await localClient.mcp.close();
    } finally {
        await core.shutdown();
        await rm(tmp, { recursive: true, force: true });
    }
});

test('auth store: concurrent authenticate() lastUsedAt write never resurrects a revoked token', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-auth-race-'));
    try {
        const store = new ExternalApiAuthStore(tmp);
        const created = await store.createToken({ label: 'race-test', scopes: ['read'], modeLimit: 'plan' });

        // Authenticate triggers queued lastUsedAt write; immediately revoke concurrently!
        const authResult = await store.authenticate(created.token, { allowLocalAutoAuth: false, defaultModeLimit: 'plan' });
        assert.ok(authResult);
        const revoked = await store.revokeToken(created.info.id);
        assert.equal(revoked, true);

        // Wait for any queued background writes to flush, then verify token stays gone both in cache and on disk.
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(await store.authenticate(created.token, { allowLocalAutoAuth: false, defaultModeLimit: 'plan' }), undefined);

        const freshStore = new ExternalApiAuthStore(tmp);
        assert.equal(await freshStore.authenticate(created.token, { allowLocalAutoAuth: false, defaultModeLimit: 'plan' }), undefined);
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
});

test('SDK + MCP: multi-turn wait() on same thread never returns stale Turn 1 reply, plus streaming & approval callback', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-sdk-e2e-'));
    const dataDir = path.join(tmp, 'data');
    const projectDir = path.join(tmp, 'repo');
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8');
    await mkdir(projectDir, { recursive: true });
    await writeFile(path.join(projectDir, 'README.md'), '# Xratu SDK Test\n', 'utf8');

    let step = 0;
    const mockLlm = await startMockOpenAiServer(() => {
        step += 1;
        if (step === 1) return { text: 'Turn 1 reply' };
        if (step === 2) return { text: 'Turn 2 reply after delay', delayMs: 120 };
        if (step === 3) {
            return {
                toolCalls: [{
                    id: 'call_write_1',
                    name: 'write_file',
                    arguments: {
                        path: 'created-by-sdk.txt',
                        content: 'approved via @xratu/sdk\n',
                    },
                }],
            };
        }
        if (step === 4) {
            return { text: 'Created created-by-sdk.txt after your approval.' };
        }
        return { text: 'Should be cancelled before finishing', delayMs: 2_500 };
    });

    const core = createXratuServiceCore({
        dataDirectory: dataDir,
        defaultLocale: 'en',
        headless: true,
        externalApiOverride: {
            enabled: true,
            port: 0,
            allowLocalAutoAuth: true,
            defaultModeLimit: 'ask',
        },
    });

    try {
        await core.ready();
        // Configure local model connection via internal host handle (since local-auto is non-admin).
        const saveConn = await core.handle({
            type: 'saveConnection',
            label: 'Mock Local',
            endpoint: mockLlm.url,
            model: 'mock-coder',
            setActive: true,
        });
        assert.equal(saveConn.status, 'ok');

        const client = await XratuClient.connect({ dataDir });
        const project = await client.projects.open(projectDir);

        // External clients need independent threads, without selecting another
        // window's composer or reusing its empty selected thread.
        const selectedBefore = (await client.snapshot()).projects.find(p => p.id === project.id)?.sessionId;
        const detached = await Promise.all([
            client.threads.createDetached(project.id),
            client.threads.createDetached(project.id),
        ]);
        assert.ok(detached[0].sessionId);
        assert.ok(detached[1].sessionId);
        assert.notEqual(detached[0].sessionId, detached[1].sessionId);
        assert.equal((await client.snapshot()).projects.find(p => p.id === project.id)?.sessionId, selectedBefore);

        const planToken = await core.handle({ type: 'createApiToken', label: 'Plan run regression', scopes: ['read', 'operate'], modeLimit: 'plan' });
        assert.equal(planToken.status, 'apiTokenCreated');
        const planClient = await XratuClient.connect({ dataDir, token: planToken.token });
        const planRun = await planClient.threads.run({ projectId: project.id, prompt: 'Plan admission', mode: 'plan', proxyRoute: 'direct' });
        const planResult = await planRun.wait({ timeoutMs: 15_000 });
        assert.equal(planResult.outcome, 'completed');
        assert.equal((await client.threads.read(project.id, planResult.sessionId)).proxyRoute ?? 'inherit', 'inherit');
        step = 0;

        // Turn 1 via easy `ask()` helper.
        const turn1 = await client.ask('First turn', { projectId: project.id, mode: 'ask', timeoutMs: 15_000 });
        assert.equal(turn1.outcome, 'completed');
        assert.equal(turn1.text, 'Turn 1 reply');
        assert.equal(turn1.thread.externalOrigin, true, 'all external transports retain their origin after completion');
        assert.equal((await client.threads.read(project.id, turn1.sessionId)).externalOrigin, true);

        // Turn 2 on the SAME sessionId with 120ms model delay: must NOT return Turn 1's stale reply!
        const deltas2: string[] = [];
        const run2 = await client.threads.run({
            projectId: project.id,
            sessionId: turn1.sessionId,
            prompt: 'Second turn on same thread',
            mode: 'ask',
        });
        const turn2 = await run2.wait({
            timeoutMs: 15_000,
            onDelta: (d) => deltas2.push(d),
        });
        assert.equal(turn2.outcome, 'completed');
        assert.equal(turn2.runId, run2.runId);
        assert.equal(turn2.text, 'Turn 2 reply after delay');
        assert.ok(deltas2.join('').includes('Turn 2 reply'));

        // Turn 3: programmatic write_file approval via onApproval callback.
        let approvalSeen = false;
        const turn3 = await client.ask('Create created-by-sdk.txt', {
            projectId: project.id,
            mode: 'ask',
            timeoutMs: 15_000,
            onApproval: async (batch) => {
                approvalSeen = true;
                assert.equal(batch.approvals[0]?.toolName, 'write_file');
                return 'once';
            },
        });
        assert.equal(approvalSeen, true);
        assert.equal(turn3.outcome, 'completed');
        assert.equal(await readFile(path.join(projectDir, 'created-by-sdk.txt'), 'utf8'), 'approved via @xratu/sdk\n');

        // Explicit non-existent connectionId must fail (never silently fall back!).
        await assert.rejects(
            () => client.threads.run({ projectId: project.id, prompt: 'test', connectionId: 'missing-conn-id' }),
            (err: unknown) => err instanceof XratuApiError && err.code === 'connection_not_found',
        );

        // Progressive MCP search + tool call.
        const searchRes = await client.mcp.searchTools('read_file');
        assert.notEqual(searchRes.isError, true);
        const readViaMcp = await client.mcp.callTool('xratu_tool_call', {
            name: 'xratu_project_read_file',
            arguments: { projectId: project.id, filePath: 'created-by-sdk.txt' },
        });
        assert.notEqual(readViaMcp.isError, true);
        assert.match(readViaMcp.content[0]?.text ?? '', /approved via @xratu\/sdk/);

        // MCP HTTP notifications/cancelled closes the original POST promptly AND stops the active model turn!
        const discovered = await discoverRuntimeState(dataDir);
        assert.ok(discovered);
        const secret = (await readFile(path.join(dataDir, 'local-api-secret'), 'utf8')).trim();
        const initRes = await fetch(discovered.mcpUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 'c-init',
                method: 'initialize',
                params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cancel-test', version: '1.0' } },
            }),
        });
        const mcpSid = initRes.headers.get('mcp-session-id');
        assert.ok(mcpSid);

        const cancelThread = await client.threads.create(project.id);
        const startedAt = Date.now();
        const slowPost = fetch(discovered.mcpUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${secret}`,
                'Mcp-Session-Id': mcpSid,
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 'c-slow',
                method: 'tools/call',
                params: {
                    name: 'xratu_run_task',
                    arguments: {
                        projectId: project.id,
                        sessionId: cancelThread.sessionId,
                        prompt: 'Take a long time',
                        mode: 'ask',
                    },
                },
            }),
        });
        await new Promise((r) => setTimeout(r, 120));
        const notifRes = await fetch(discovered.mcpUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${secret}`,
                'Mcp-Session-Id': mcpSid,
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/cancelled',
                params: { requestId: 'c-slow' },
            }),
        });
        assert.equal(notifRes.status, 202);

        const slowRes = await slowPost;
        const elapsedMs = Date.now() - startedAt;
        assert.ok(elapsedMs < 1500, `Cancelled MCP POST must complete promptly, took ${elapsedMs}ms`);
        const slowBody = (await slowRes.json()) as { error?: { code: number } };
        assert.equal(slowBody.error?.code, -32800);

        // Give stopTurn a brief moment to settle, then confirm the turn was stopped (NOT completed!).
        await new Promise((r) => setTimeout(r, 150));
        const afterCancel = await client.threads.read(project.id, cancelThread.sessionId);
        assert.equal(afterCancel.run, null);
        const lastMsg = [...afterCancel.messages].reverse().find((m) => m.role === 'assistant');
        assert.notEqual(lastMsg?.status, 'complete', 'Cancelled xratu_run_task turn must not finish as complete');

        await client.mcp.close();
        // A subsequent native desktop turn takes notification ownership back.
        const desktopRunId = randomUUID();
        const desktopTurn = await core.handle({
            type: 'startTurn', projectId: project.id, sessionId: turn1.sessionId,
            runId: desktopRunId, endpoint: mockLlm.url, model: 'mock-coder',
            engineId: 'xratu', mode: 'ask', prompt: 'Desktop takeover',
        });
        assert.equal(desktopTurn.status, 'thread');
        if (desktopTurn.status === 'thread') assert.notEqual(desktopTurn.thread.externalOrigin, true);
        assert.notEqual((await client.threads.read(project.id, turn1.sessionId)).externalOrigin, true);
        await core.handle({ type: 'stopTurn', projectId: project.id, sessionId: turn1.sessionId, runId: desktopRunId });
    } finally {
        await core.shutdown();
        await mockLlm.close();
        await rm(tmp, { recursive: true, force: true });
    }
});

test('xratu CLI: headless `serve` stays alive, `--project .` & `--json "prompt"`, concurrent mcp-stdio, exit code 2', async () => {
    const cliEntry = path.resolve(process.cwd(), 'out/desktop/host/xratu-cli.cjs');
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-cli-e2e-'));
    const dataDir = path.join(tmp, 'data');
    const projectDir = path.join(tmp, 'repo');
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8');
    await mkdir(projectDir, { recursive: true });
    await writeFile(path.join(projectDir, 'note.txt'), 'cli test file\n', 'utf8');

    let turn = 0;
    const mockLlm = await startMockOpenAiServer(() => {
        turn += 1;
        if (turn === 1) return { text: 'CLI turn ok' };
        if (turn === 2) return { text: 'Slow MCP turn', delayMs: 250 };
        return {
            toolCalls: [{
                id: 'call_cli_write',
                name: 'write_file',
                arguments: { path: 'needs-approval.txt', content: 'hi\n' },
            }],
        };
    });

    // 1. P1 Regression: verify `xratu serve` actually stays alive until SIGTERM (does not exit immediately!).
    const serveChild = spawn(process.execPath, [
        cliEntry, 'serve',
        '--data-dir', dataDir,
        '--port', '0',
        '--mode-limit', 'ask',
        '--json',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let serveExitedEarly = false;
    serveChild.once('exit', () => { serveExitedEarly = true; });

    try {
        const readyLine = await new Promise<string>((resolve, reject) => {
            let buf = '';
            const timer = setTimeout(() => reject(new Error('xratu serve timed out starting')), 10_000);
            serveChild.stdout.on('data', (chunk: Buffer) => {
                buf += chunk.toString('utf8');
                const nl = buf.indexOf('\n');
                if (nl !== -1) {
                    clearTimeout(timer);
                    resolve(buf.slice(0, nl));
                }
            });
            serveChild.once('exit', (code) => {
                clearTimeout(timer);
                reject(new Error(`xratu serve exited prematurely with code ${code}`));
            });
        });

        const serveInfo = JSON.parse(readyLine) as { ready: boolean; origin: string };
        assert.equal(serveInfo.ready, true);
        // Confirm it stays alive for 300ms without exiting!
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(serveExitedEarly, false, 'xratu serve must remain alive until signaled');

        // 2. `xratu status --json` verifies /v1/health.
        const statusOut = await runCliProcess(cliEntry, ['status', '--data-dir', dataDir, '--json']);
        assert.equal(statusOut.code, 0, statusOut.stderr);
        const statusJson = JSON.parse(statusOut.stdout) as { running: boolean; origin: string };
        assert.equal(statusJson.running, true);
        assert.equal(statusJson.origin, serveInfo.origin);

        // Stop headless serve cleanly and verify runtime-state cleanup.
        serveChild.kill('SIGTERM');
        await new Promise<void>((resolve) => serveChild.once('exit', () => resolve()));
        assert.equal(await discoverRuntimeState(dataDir), undefined, 'SIGTERM must clean up runtime-state.json');

        // Boot core with mock connection configured so we test `--project .`, `--json "prompt"`, concurrent mcp-stdio, exit code 2.
        const core = createXratuServiceCore({
            dataDirectory: dataDir,
            defaultLocale: 'en',
            headless: true,
            externalApiOverride: {
                enabled: true,
                port: 0,
                allowLocalAutoAuth: true,
                defaultModeLimit: 'ask',
            },
        });
        try {
            await core.ready();
            const connSaved = await core.handle({
                type: 'saveConnection',
                label: 'CLI Mock',
                endpoint: mockLlm.url,
                model: 'mock-coder',
                setActive: true,
            });
            assert.equal(connSaved.status, 'ok');

            // 3. P1 Regression: `--json` BEFORE positional prompt AND `--project .` (relative path)!
            const runOk = await runCliProcess(
                cliEntry,
                ['run', '--json', 'Say hi', '--project', '.', '--mode', 'ask', '--data-dir', dataDir],
                { cwd: projectDir },
            );
            assert.equal(runOk.code, 0, runOk.stderr);
            const runOkJson = JSON.parse(runOk.stdout) as { outcome: string; text: string; projectId: string };
            assert.equal(runOkJson.outcome, 'completed');
            assert.equal(runOkJson.text, 'CLI turn ok');

            // 4. P1 Regression: concurrent `xratu mcp-stdio` answers `ping` BEFORE a 250ms `xratu_run_task` completes!
            const stdioInput = [
                JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'initialize',
                    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
                }),
                JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
                JSON.stringify({
                    jsonrpc: '2.0',
                    id: 2,
                    method: 'tools/call',
                    params: { name: 'xratu_run_task', arguments: { projectId: runOkJson.projectId, prompt: 'slow task', mode: 'ask' } },
                }),
                JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
            ].join('\n') + '\n';
            const stdioOut = await runCliProcess(cliEntry, ['mcp-stdio', '--data-dir', dataDir], { stdin: stdioInput });
            assert.equal(stdioOut.code, 0, stdioOut.stderr);
            const respLines = stdioOut.stdout.trim().split('\n').map((l) => JSON.parse(l) as { id: number });
            assert.equal(respLines.length, 3);
            assert.equal(respLines[0].id, 1, 'initialize responds first');
            assert.equal(respLines[1].id, 3, 'ping must NOT be head-of-line blocked behind slow xratu_run_task');
            assert.equal(respLines[2].id, 2, 'slow xratu_run_task finishes afterward');

            // 5. `xratu run` pausing on tool approval exits with code 2!
            const runPause = await runCliProcess(
                cliEntry,
                ['run', 'Write a file', '--project', '.', '--mode', 'ask', '--data-dir', dataDir, '--json'],
                { cwd: projectDir },
            );
            assert.equal(runPause.code, 2, `Expected exit code 2, got ${runPause.code}: ${runPause.stderr}`);
            const runPauseJson = JSON.parse(runPause.stdout) as { outcome: string; pendingApproval?: { approvalId: string } };
            assert.equal(runPauseJson.outcome, 'needs_approval');
            assert.ok(runPauseJson.pendingApproval?.approvalId);
        } finally {
            await core.shutdown();
        }
    } finally {
        if (!serveExitedEarly) serveChild.kill('SIGKILL');
        await mockLlm.close();
        await rm(tmp, { recursive: true, force: true });
    }
});

test('external API security regressions: mode ranking, live-run ceilings, proxy credential redaction, MCP envelope validation, SSE gap & concurrent SDK cursors', async () => {
    // 1. Mode ranking distinguishes auto-edit from auto
    assert.equal(isModeWithinLimit('auto', 'auto-edit'), false);
    assert.equal(isModeWithinLimit('auto-edit', 'auto'), true);
    assert.equal(isModeWithinLimit('auto', 'full'), true);

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-ext-sec-reg-'));
    const dataDir = path.join(tmp, 'appdata');
    const repoDir = path.join(tmp, 'repo');
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, 'a.txt'), 'hello\n', 'utf8');

    const mockLlm = await startMockOpenAiServer(() => ({
        toolCalls: [{ id: 'tc-1', name: 'run_terminal_command', arguments: { command: 'echo hi' } }],
    }));

    const core = createXratuServiceCore({
        dataDirectory: dataDir,
        defaultLocale: 'en',
        headless: true,
        externalApiOverride: {
            enabled: true,
            port: 0,
            allowLocalAutoAuth: true,
            defaultModeLimit: 'full',
        },
    });
    try {
        await core.ready();
        const status = await core.getExternalApiStatus();
        assert.ok(status.origin);
        const origin = status.origin;

        // Mint tokens with different scopes & mode ceilings
        const readTok = await core.handle({ type: 'createApiToken', label: 'reader', scopes: ['read'], modeLimit: 'plan' });
        assert.equal(readTok.status, 'apiTokenCreated');
        const askTok = await core.handle({ type: 'createApiToken', label: 'ask-op', scopes: ['read', 'operate', 'mcp'], modeLimit: 'ask' });
        assert.equal(askTok.status, 'apiTokenCreated');
        const fullTok = await core.handle({ type: 'createApiToken', label: 'full-op', scopes: ['read', 'operate', 'mcp', 'admin'], modeLimit: 'full' });
        assert.equal(fullTok.status, 'apiTokenCreated');

        // 2. Proxy credentials redacted in read-scoped getNetworkState & snapshot, preserved across unrelated saves
        const savedNet = await core.handle({
            type: 'saveNetworkConfig',
            config: {
                offline: false,
                proxyMode: 'custom',
                proxyUrl: 'http://alice:topsecret@127.0.0.1:8888',
                noProxy: '',
            },
        });
        assert.equal(savedNet.status, 'ok');
        assert.ok(!JSON.stringify(savedNet.snapshot.network).includes('topsecret'), 'snapshot must redact proxy credentials');

        const netStateRes = await fetch(`${origin}/v1/rpc`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${readTok.token}` },
            body: JSON.stringify({ type: 'getNetworkState' }),
        });
        assert.equal(netStateRes.status, 200);
        const netStateBody = await netStateRes.text();
        assert.ok(!netStateBody.includes('topsecret'), 'getNetworkState must not leak proxy credentials');
        assert.ok(!netStateBody.includes('alice'), 'getNetworkState must not leak proxy username');

        // Typed SDK proxy settings preserve credential redaction and the server's scope gates.
        const readerProxy = new XratuClient(origin, readTok.token).proxy;
        const operatorProxy = new XratuClient(origin, askTok.token).proxy;
        const adminProxy = new XratuClient(origin, fullTok.token).proxy;
        const settings = await readerProxy.getSettings();
        assert.ok(!JSON.stringify(settings).includes('topsecret'));
        assert.ok(Array.isArray(await readerProxy.listNodes()));
        await assert.rejects(() => operatorProxy.selectDefaultNode(null),
            (err: unknown) => err instanceof XratuApiError && err.code === 'insufficient_scope');
        await assert.rejects(() => readerProxy.setThreadRoute(randomUUID(), randomUUID(), 'direct'),
            (err: unknown) => err instanceof XratuApiError && err.code === 'insufficient_scope');
        await assert.rejects(() => operatorProxy.saveSettings(settings),
            (err: unknown) => err instanceof XratuApiError && err.code === 'insufficient_scope');
        const savedSettings = await adminProxy.saveSettings(settings);
        assert.ok(!JSON.stringify(savedSettings.network).includes('topsecret'));

        // 3. Malformed JSON-RPC envelopes to /mcp return HTTP 400 / -32600 (never 500)
        for (const payload of ['null', '123', '[]', '{}', JSON.stringify({ jsonrpc: '1.0', method: 'ping', id: 1 }), JSON.stringify({ jsonrpc: '2.0', method: 42, id: 1 }), JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: { bad: true } })]) {
            const badMcp: Response = await fetch(`${origin}/mcp`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${askTok.token}` },
                body: payload,
            });
            assert.equal(badMcp.status, 400, `expected 400 for malformed MCP payload ${payload}`);
            const parsed = (await badMcp.json()) as { error?: { code?: number } };
            assert.equal(parsed.error?.code, -32600);
        }

        // 4. Live-run mode ceiling blocks lower-mode caller from steering or approving a higher-mode run
        const opened = await core.handle({ type: 'open', path: repoDir });
        assert.equal(opened.status, 'ok');
        const projectId = opened.snapshot.projects[0].id;
        const conn = await core.handle({
            type: 'saveConnection',
            providerId: 'local',
            label: 'mock',
            endpoint: mockLlm.url,
            model: 'mock-coder',
            setActive: true,
        });
        assert.equal(conn.status, 'ok');
        const createdThread = await core.handle({ type: 'newThread', projectId });
        assert.equal(createdThread.status, 'ok');
        const sessionId = createdThread.snapshot.projects.find((p) => p.id === projectId)!.sessionId!;
        const runId = randomUUID();
        const started = await core.handle({
            type: 'startTurn',
            projectId,
            sessionId,
            runId,
            endpoint: mockLlm.url,
            model: 'mock-coder',
            mode: 'auto',
            prompt: 'run a tool',
        });
        assert.equal(started.status, 'thread');

        const steerBlocked = await fetch(`${origin}/v1/rpc`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${askTok.token}` },
            body: JSON.stringify({
                type: 'steerTurn',
                projectId,
                sessionId,
                runId,
                itemId: randomUUID(),
                text: 'pivot to full access',
                mode: 'steer',
            }),
        });
        assert.equal(steerBlocked.status, 403);
        const steerErr = (await steerBlocked.json()) as { error?: string };
        assert.equal(steerErr.error, 'mode_limit_exceeded');

        await core.handle({ type: 'stopTurn', projectId, sessionId, runId });

        // 5. SSE replay emits explicit `event: gap` when requested afterSeq predates the ring buffer
        for (let i = 0; i < 530; i += 1) {
            await core.handle({ type: 'renameThread', projectId, sessionId, title: `t-${i}` });
        }
        const sseAbort = new AbortController();
        const sseRes = await fetch(`${origin}/v1/events?afterSeq=0`, {
            headers: { Authorization: `Bearer ${readTok.token}` },
            signal: sseAbort.signal,
        });
        assert.equal(sseRes.status, 200);
        const reader = sseRes.body!.getReader();
        const firstChunk = new TextDecoder().decode((await reader.read()).value);
        sseAbort.abort();
        await reader.cancel().catch(() => undefined);
        assert.match(firstChunk, /event:\s*gap/);

        // 6. Concurrent SDK calls isolate per-request SSE replay cursors
        let seqCounter = 10;
        const observedAfterSeq: string[] = [];
        const fakeClient = new XratuClient('http://127.0.0.1:1', 'tok', {
            fetchImpl: async (input, init) => {
                const reqUrl = String(input);
                if (reqUrl.includes('/v1/events')) {
                    const parsedUrl = new URL(reqUrl);
                    observedAfterSeq.push(parsedUrl.searchParams.get('afterSeq') ?? '');
                    return new Response(': connected\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
                }
                const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
                if (body.type === 'read') {
                    return new Response(JSON.stringify({
                        status: 'ok',
                        snapshot: {
                            locale: 'en',
                            projects: [{ id: projectId, name: 'repo', path: repoDir, sessionId }],
                            connections: [{ id: 'c1', providerId: 'local', label: 'm', endpoint: mockLlm.url, model: 'mock-coder', createdAt: 1, updatedAt: 1 }],
                            activeConnectionId: 'c1',
                            selectedFolderAvailable: true,
                        },
                    }), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Xratu-Event-Seq-Before': '999' } });
                }
                if (body.type === 'startTurn') {
                    const mySeq = seqCounter;
                    seqCounter += 100;
                    // First call finishes slower than second call to catch shared cursor clobbering
                    await new Promise((r) => setTimeout(r, mySeq === 10 ? 50 : 5));
                    return new Response(JSON.stringify({
                        status: 'thread',
                        thread: { projectId, sessionId, messages: [] },
                    }), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Xratu-Event-Seq-Before': String(mySeq) } });
                }
                if (body.type === 'readThread') {
                    return new Response(JSON.stringify({
                        status: 'thread',
                        thread: { projectId, sessionId, messages: [], run: { id: 'live', text: '', stopping: false, filesRead: [], mode: 'ask', engineId: 'xratu', createdAt: 1 } },
                    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                }
                if (body.type === 'proxySetThreadRoute') {
                    return Response.json({ status: 'thread', thread: { projectId, sessionId, messages: [], proxyRoute: 'direct' } });
                }
                return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
            },
        });
        const [h1, h2] = await Promise.all([
            fakeClient.threads.run({ projectId, sessionId, prompt: 'first', newThread: false }),
            fakeClient.threads.run({ projectId, sessionId, prompt: 'second', newThread: false }),
        ]);
        await h1.wait({ timeoutMs: 200 });
        await h2.wait({ timeoutMs: 200 });
        assert.deepEqual(observedAfterSeq, ['10', '110'], 'concurrent SDK run() calls must keep independent replay cursors');
    } finally {
        await core.shutdown();
        await mockLlm.close();
        await rm(tmp, { recursive: true, force: true });
    }
});

test('SDK & MCP continuations preserve saved thread model/connection and keep legacy memory aliases working', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-ext-compat-'));
    const dataDir = path.join(tmp, 'data');
    const repoDir = path.join(tmp, 'repo');
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8');
    await mkdir(repoDir, { recursive: true });

    const observedRequests: Array<{ endpoint: string; model?: string }> = [];
    const makeLlm = (tag: string) => new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
        const srv = http.createServer((req, res) => {
            if (req.url === '/v1/models') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ object: 'list', data: [{ id: 'default-a' }, { id: 'custom-thread-model' }] }));
                return;
            }
            const chunks: Buffer[] = [];
            req.on('data', (c: Buffer) => chunks.push(c));
            req.on('end', () => {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string };
                observedRequests.push({ endpoint: tag, model: body.model });
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `ok:${tag}:${body.model}` }, finish_reason: null }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
                res.write('data: [DONE]\n\n');
                res.end();
            });
        });
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address() as AddressInfo;
            resolve({
                url: `http://127.0.0.1:${addr.port}/v1`,
                close: () => new Promise<void>((r) => srv.close(() => r())),
            });
        });
    });

    const llmA = await makeLlm('connA');
    const llmB = await makeLlm('connB');
    const core = createXratuServiceCore({
        dataDirectory: dataDir,
        defaultLocale: 'en',
        headless: true,
        externalApiOverride: {
            enabled: true,
            port: 0,
            allowLocalAutoAuth: true,
            defaultModeLimit: 'full',
        },
    });
    try {
        await core.ready();
        const apiStatus = await core.getExternalApiStatus();
        assert.ok(apiStatus.origin);
        const baseOrigin = apiStatus.origin;

        const opened = await core.handle({ type: 'open', path: repoDir });
        assert.equal(opened.status, 'ok');
        const projectId = opened.snapshot.projects[0].id;

        const connAReply = await core.handle({
            type: 'saveConnection',
            providerId: 'local',
            label: 'Conn A',
            endpoint: llmA.url,
            model: 'default-a',
            setActive: true,
        });
        assert.equal(connAReply.status, 'ok');
        const connAId = connAReply.snapshot.connections![0].id;

        const connBReply = await core.handle({
            type: 'saveConnection',
            providerId: 'local',
            label: 'Conn B',
            endpoint: llmB.url,
            model: 'default-b',
            setActive: false,
        });
        assert.equal(connBReply.status, 'ok');
        const connBId = connBReply.snapshot.connections!.find((c) => c.id !== connAId)!.id;

        const tokReply = await core.handle({
            type: 'createApiToken',
            label: 'compat-test',
            scopes: ['read', 'operate', 'mcp', 'admin'],
            modeLimit: 'full',
        });
        assert.equal(tokReply.status, 'apiTokenCreated');
        const token = tokReply.token;
        const client = new XratuClient(baseOrigin, token);

        // 1. Seed a thread with saved composerModel pinned to connB + 'custom-thread-model' (differs from active connA and connB default 'default-b')
        const created = await client.threads.create(projectId);
        const sessionId = created.sessionId;
        const pinned = await core.handle({
            type: 'setComposerModel',
            projectId,
            sessionId,
            selection: { engineId: 'xratu', connectionId: connBId, model: 'custom-thread-model' },
        });
        assert.equal(pinned.status, 'composerModelSaved');

        // 2. SDK continuation omitting engineId/model/connectionId preserves connB + 'custom-thread-model'
        const sdkCont = await client.threads.run({
            projectId,
            sessionId,
            newThread: false,
            prompt: 'sdk follow-up',
        });
        await sdkCont.wait({ timeoutMs: 10_000 });
        assert.deepEqual(observedRequests.at(-1), { endpoint: 'connB', model: 'custom-thread-model' });

        // 3. SDK continuation passing engineId + explicit model while omitting connectionId still preserves connB!
        const sdkOverrideModel = await client.threads.run({
            projectId,
            sessionId,
            newThread: false,
            engineId: 'xratu',
            model: 'override-on-connB',
            prompt: 'sdk override model',
        });
        await sdkOverrideModel.wait({ timeoutMs: 10_000 });
        assert.deepEqual(observedRequests.at(-1), { endpoint: 'connB', model: 'override-on-connB' });

        // 4. MCP xratu_run_task continuation omitting model/connection preserves connB + saved model ('custom-thread-model')
        const mcpInit = await fetch(`${baseOrigin}/mcp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 'init',
                method: 'initialize',
                params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'compat-test', version: '1.0' } },
            }),
        });
        assert.equal(mcpInit.status, 200);
        const mcpSid = mcpInit.headers.get('mcp-session-id');
        assert.ok(mcpSid);
        const mcpHeaders = {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'Mcp-Session-Id': mcpSid,
        };

        const mcpRun = await fetch(`${baseOrigin}/mcp`, {
            method: 'POST',
            headers: mcpHeaders,
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                    name: 'xratu_run_task',
                    arguments: { projectId, sessionId, newThread: false, prompt: 'mcp follow-up', wait: true },
                },
            }),
        });
        assert.equal(mcpRun.status, 200);
        assert.deepEqual(observedRequests.at(-1), { endpoint: 'connB', model: 'custom-thread-model' });

        // 4b. MCP xratu_run_task passing engineId + explicit model while omitting connectionId still preserves connB!
        const mcpOverrideModel = await fetch(`${baseOrigin}/mcp`, {
            method: 'POST',
            headers: mcpHeaders,
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 11,
                method: 'tools/call',
                params: {
                    name: 'xratu_run_task',
                    arguments: {
                        projectId,
                        sessionId,
                        newThread: false,
                        engineId: 'xratu',
                        model: 'mcp-override-on-connB',
                        prompt: 'mcp override model',
                        wait: true,
                    },
                },
            }),
        });
        assert.equal(mcpOverrideModel.status, 200);
        assert.deepEqual(observedRequests.at(-1), { endpoint: 'connB', model: 'mcp-override-on-connB' });

        // 5. Legacy SDK `client.memory.*` and MCP `xratu_memory_get` compatibility aliases work
        const savedLegacy = await client.memory.save('global', 'Compat global instruction', projectId) as {
            status: string;
            memory?: { globalMemory?: string };
        };
        assert.equal(savedLegacy.status, 'rulesAndMemory');
        assert.equal(savedLegacy.memory?.globalMemory, 'Compat global instruction');

        const instr = await client.instructions.get(projectId) as { status: string; globalInstructions?: string };
        assert.equal(instr.status, 'instructionsState');
        assert.equal(instr.globalInstructions, 'Compat global instruction');

        const mcpMem = await fetch(`${baseOrigin}/mcp`, {
            method: 'POST',
            headers: mcpHeaders,
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: {
                    name: 'xratu_tool_call',
                    arguments: { name: 'xratu_memory_get', arguments: { projectId } },
                },
            }),
        });
        assert.equal(mcpMem.status, 200);
        const mcpMemJson = (await mcpMem.json()) as { result?: { content?: Array<{ text?: string }>; isError?: boolean } };
        assert.notEqual(mcpMemJson.result?.isError, true);
        assert.match(mcpMemJson.result?.content?.[0]?.text ?? '', /Compat global instruction/);
    } finally {
        await core.shutdown();
        await llmA.close();
        await llmB.close();
        await rm(tmp, { recursive: true, force: true });
    }
});

test('MCP-SYNC-1 & WIN-CLI-1: external mutations broadcast snapshotChanged and `xratu status` detects desktopRunning when API is off', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-mcp-sync-'));
    const dataDir = path.join(tmp, 'data');
    const repoDir = path.join(tmp, 'external-repo');
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    const events: Array<{ type: string }> = [];
    const core = createXratuServiceCore({
        dataDirectory: dataDir,
        defaultLocale: 'en',
        headless: true,
        onEvent: (ev) => { events.push({ type: ev.type }); },
    });
    try {
        await core.ready();
        // 1. MCP-SYNC-1: external caller opening a project emits snapshotChanged for live windows
        events.length = 0;
        const opened = await core.handle(
            { type: 'open', path: repoDir },
            { callerId: 'mcp-test', scopes: ['operate'], modeLimit: 'full' },
        );
        assert.equal(opened.status, 'ok');
        assert.ok(events.some((e) => e.type === 'snapshotChanged'), 'external open must broadcast snapshotChanged');

        // 2. WIN-CLI-1: `xratu status --json` detects live xratu-service.lock when External API is disabled
        await writeFile(path.join(dataDir, 'xratu-service.lock'), JSON.stringify({
            version: 1,
            pid: process.pid,
            host: 'desktop',
            startedAt: new Date().toISOString(),
        }), 'utf8');
        const cliEntry = path.resolve(process.cwd(), 'out/desktop/host/xratu-cli.cjs');
        const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
            const child = spawn(process.execPath, [cliEntry, 'status', '--data-dir', dataDir, '--json'], {
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
            child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
            child.once('error', reject);
            child.once('exit', (code) => resolve({ code, stdout, stderr }));
        });
        assert.equal(out.code, 1);
        const parsed = JSON.parse(out.stdout.trim()) as {
            running: boolean;
            desktopRunning?: boolean;
            externalApiEnabled?: boolean;
            desktopPid?: number;
        };
        assert.equal(parsed.running, false);
        assert.equal(parsed.desktopRunning, true);
        assert.equal(parsed.externalApiEnabled, false);
        assert.equal(parsed.desktopPid, process.pid);
    } finally {
        await core.shutdown();
        await rm(tmp, { recursive: true, force: true });
    }
});

test('HTTP disconnection aborts admission before a delayed command can activate', async t => {
    const { ExternalApiServer } = await import('../host/external-api-server');
    const { defaultExternalApiConfig } = await import('../shared/api-contracts');
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'xratu-disconnect-'));
    const entered = Promise.withResolvers<AbortSignal>();
    const cancelled = Promise.withResolvers<void>();
    const server = new ExternalApiServer({
        dataDir, headless: true,
        async handle(_command, _external, signal) {
            assert.ok(signal);
            entered.resolve(signal);
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
            cancelled.resolve();
            return { status: 'error', code: 'invalidRequest' };
        },
        subscribeEvents: () => () => undefined,
        getCurrentEventSeq: () => 0,
        getCapabilities: () => ({ browser: false, keyring: false }),
    }, { ...defaultExternalApiConfig, enabled: true, port: 0, allowLocalAutoAuth: true });
    t.after(async () => { await server.stop(); await rm(dataDir, { recursive: true, force: true }); });
    await server.start();
    const state = await discoverRuntimeState(dataDir);
    assert.ok(state);
    const secret = (await readFile(path.join(dataDir, 'local-api-secret'), 'utf8')).trim();
    const abort = new AbortController();
    const response = fetch(state.rpcUrl, { method: 'POST', signal: abort.signal,
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'read' }) });
    const rejected = assert.rejects(response);
    const signal = await entered.promise;
    abort.abort();
    await rejected;
    await Promise.race([cancelled.promise, new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('Admission did not cancel')), 3000); timer.unref();
    })]);
    assert.equal(signal.aborted, true);
});
