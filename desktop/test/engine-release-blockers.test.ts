/**
 * Targeted regression tests for cross-engine and per-engine release blockers
 * across Xratu, Claude Code, Codex, OpenCode, and Antigravity.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildCliEngineInvocation } from '../../packages/engine/src/engines/cliEngines';
import { LocalSessionStore } from '../../packages/engine/src/local/localSessionStore';
import { setOfflineMode } from '../../packages/engine/src/networkPolicy';
import { FileCoordinatorStore } from '../../packages/engine/src/sessions/store';
import { CoordinatedSubagents } from '../../packages/engine/src/sessions/subagents';
import { isSupportedOpenCodeVersion, resolveWindowsCliSpawn } from '../host/cli-engines';
import { startCliMcpBridge } from '../host/cli-mcp-bridge';
import { AcpStdioConnection } from '../host/cli-sessions/acp-client';
import { AntigravityPersistentSession } from '../host/cli-sessions/antigravity-session';
import { ClaudePersistentSession } from '../host/cli-sessions/claude-session';
import { CodexAppServerClient } from '../host/cli-sessions/codex-app-server';
import { OpenCodeServerClient } from '../host/cli-sessions/opencode-session';
import { CliSessionPool } from '../host/cli-sessions/session-pool';
import { isNonFallbackCliError } from '../host/cli-sessions/types';
import { EditConflict } from '../host/project-edit';
import { Threads } from '../host/threads';
import { commitFileMutation, prepareFileMutation, ReadTracker } from '../host/workspace-tools';

async function writeNodeShim(dir: string, name: string, scriptBody: string): Promise<string> {
    const jsPath = path.join(dir, `${name}.cjs`);
    await fs.writeFile(jsPath, scriptBody, 'utf8');
    const binPath = path.join(dir, process.platform === 'win32' ? `${name}.cmd` : name);
    if (process.platform === 'win32') {
        await fs.writeFile(binPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    } else {
        await fs.writeFile(binPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, { mode: 0o755 });
    }
    return binPath;
}

test('Xratu P0: commitFileMutation catches external writes during receipt persistence and no-clobbers new files', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-toctou-'));
    const ws = path.join(tmp, 'ws');
    const appData = path.join(tmp, 'app');
    const cpDir = path.join(appData, 'checkpoints');
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(appData, { recursive: true });
    try {
        const target = path.join(ws, 'app.ts');
        await fs.writeFile(target, 'const v = 1;\n', 'utf8');
        const tracker = new ReadTracker();
        tracker.record(target, Buffer.from('const v = 1;\n'), Date.now());

        const prepared = await prepareFileMutation(
            ws,
            appData,
            'write_file',
            { path: 'app.ts', content: 'const v = 2;\n' },
            tracker,
        );
        await assert.rejects(
            () => commitFileMutation(ws, cpDir, prepared, tracker, undefined, async () => {
                // External editor saves a newer version while recovery receipt is being persisted.
                await fs.writeFile(target, 'const v = 999;\n', 'utf8');
            }),
            EditConflict,
        );
        assert.equal(await fs.readFile(target, 'utf8'), 'const v = 999;\n');

        // Newly created file must fail with EditConflict if created concurrently before commit.
        const newTarget = path.join(ws, 'fresh.ts');
        const preparedCreate = await prepareFileMutation(
            ws,
            appData,
            'write_file',
            { path: 'fresh.ts', content: 'export const a = 1;\n' },
            tracker,
        );
        await assert.rejects(
            () => commitFileMutation(ws, cpDir, preparedCreate, tracker, undefined, async () => {
                await fs.writeFile(newTarget, 'export const a = "external";\n', 'utf8');
            }),
            EditConflict,
        );
        assert.equal(await fs.readFile(newTarget, 'utf8'), 'export const a = "external";\n');
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Xratu P0: LocalSessionStore.save CAS rejects stale compaction writes after newer turn', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-cas-'));
    try {
        const store = new LocalSessionStore(tmp);
        const created = await store.create('/repo', 'xratu');
        const snap1 = (await store.load(created.id))!;
        const saved1 = await store.save(created.id, {
            ...snap1,
            uiHistory: [{ id: randomUUID(), role: 'user', content: 'Turn 1', status: 'complete' }],
        });
        assert.ok(saved1);
        const revisionBeforeCompaction = saved1.meta.updatedAt;

        // A newer turn lands while compaction is running.
        const saved2 = await store.save(created.id, {
            ...snap1,
            uiHistory: [
                { id: randomUUID(), role: 'user', content: 'Turn 1', status: 'complete' },
                { id: randomUUID(), role: 'user', content: 'Turn 2', status: 'complete' },
            ],
        });
        assert.ok(saved2);
        assert.ok(saved2.meta.updatedAt > revisionBeforeCompaction);

        // Stale compaction save with expectedUpdatedAt must be rejected.
        const stale = await store.save(
            created.id,
            { ...snap1, summary: 'stale summary' },
            undefined,
            undefined,
            { expectedUpdatedAt: revisionBeforeCompaction },
        );
        assert.equal(stale, null);
        const current = await store.load(created.id);
        assert.equal(current?.uiHistory.length, 2);
        assert.equal(current?.summary, null);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Xratu P0: CoordinatedSubagents blocks worktrees in Plan mode and never falls back to parent checkout on failure', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-subagent-wt-'));
    try {
        let prepareCalls = 0;
        const makeRunner = (readOnly: boolean) => new CoordinatedSubagents(
            {
                store: new FileCoordinatorStore(path.join(tmp, `coord-${readOnly ? 'plan' : 'rw'}.json`)),
                maxParallel: 2,
                readOnly,
                parentSessionId: randomUUID(),
                prepareWorktree: async () => {
                    prepareCalls += 1;
                    return null;
                },
                baseRequest: () => ({
                    baseUrl: 'http://127.0.0.1:1/v1',
                    model: 'test',
                    sessionId: 'child',
                    fetch: (async () => { throw new Error('should not execute model'); }) as unknown as typeof fetch,
                }),
                tools: () => [],
                systemPrompt: () => 'child',
                executor: () => ({ execute: async () => ({ output: 'ok' }) }),
                approvalGate: { requestApproval: async () => ({}) },
            },
            [{ name: 'worker', description: 'worker', prompt: 'work', tools: ['edit_file'], isolation: 'worktree', source: 'builtin' }],
            new Map(),
        );

        // Plan mode blocks worktree provisioning before calling prepareWorktree.
        const planRunner = makeRunner(true);
        const planRes = await planRunner.run({
            subagentType: 'worker',
            description: 'Attempt worktree in plan',
            prompt: 'do work',
            isolation: 'worktree',
        });
        assert.equal(planRes.isError, true);
        assert.match(planRes.output, /Plan mode/i);
        assert.equal(prepareCalls, 0);

        // Failed worktree provisioning fails closed instead of running in parent checkout.
        const rwRunner = makeRunner(false);
        const rwRes = await rwRunner.run({
            subagentType: 'worker',
            description: 'Worktree creation fails',
            prompt: 'do work',
            isolation: 'worktree',
        });
        assert.equal(rwRes.isError, true);
        assert.match(rwRes.output, /parent checkout/i);
        assert.equal(prepareCalls, 1);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Shared P0/P1: MCP bridge rejects JSON null safely, Windows Electron shim avoids Electron binary, OpenCode rejects v1', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-shared-blockers-'));
    try {
        // 1. Authenticated JSON `null` request returns JSON-RPC Invalid Request (-32600) instead of crashing.
        const bridge = await startCliMcpBridge({
            tools: [],
            execute: async () => ({ output: 'ok' }),
        });
        try {
            const res = await fetch(bridge.url, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${bridge.token}`,
                    'Content-Type': 'application/json',
                },
                body: 'null',
            });
            assert.equal(res.status, 400);
            const payload = await res.json() as { error?: { code?: number } };
            assert.equal(payload.error?.code, -32600);
        } finally {
            await bridge.close();
        }

        // 2. Windows npm .cmd shim inside packaged Electron resolves node.exe from PATH instead of Xratu.exe.
        const npmBin = path.join(tmp, 'npm-bin');
        const nodeDir = path.join(tmp, 'nodejs');
        await fs.mkdir(npmBin, { recursive: true });
        await fs.mkdir(nodeDir, { recursive: true });
        const scriptFile = path.join(npmBin, 'codex.js');
        const cmdFile = path.join(npmBin, 'codex.cmd');
        const fakeNodeExe = path.join(nodeDir, 'node.exe');
        await fs.writeFile(scriptFile, 'console.log("ok");\n');
        await fs.writeFile(cmdFile, '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\codex.js" %*\r\n');
        await fs.writeFile(fakeNodeExe, '');

        const withPathNode = resolveWindowsCliSpawn(cmdFile, ['app-server'], 'win32', {
            env: { PATH: nodeDir },
            execPath: 'C:\\Program Files\\Xratu\\Xratu.exe',
            isElectron: true,
        });
        assert.equal(withPathNode.file, fakeNodeExe);
        assert.equal(withPathNode.args[0], scriptFile);

        const withoutPathNode = resolveWindowsCliSpawn(cmdFile, ['app-server'], 'win32', {
            env: { PATH: '' },
            execPath: 'C:\\Program Files\\Xratu\\Xratu.exe',
            isElectron: true,
        });
        assert.notEqual(withoutPathNode.file, 'C:\\Program Files\\Xratu\\Xratu.exe');

        // 3. OpenCode v1 rejected, v2 accepted.
        assert.equal(isSupportedOpenCodeVersion('opencode 1.4.9'), false);
        assert.equal(isSupportedOpenCodeVersion('0.9.0'), false);
        assert.equal(isSupportedOpenCodeVersion('opencode v2.0.30'), true);
        assert.equal(isSupportedOpenCodeVersion('2.4.3'), true);

        // 4. Claude disableProjectConfig gates repo hooks/settings while preserving user auth.
        const gated = buildCliEngineInvocation('claude', {
            prompt: 'Inspect',
            mode: 'plan',
            cwd: tmp,
            disableProjectConfig: true,
        });
        assert.equal(gated.args[gated.args.indexOf('--setting-sources') + 1], 'user');
        const settingsJson = JSON.parse(gated.args[gated.args.indexOf('--settings') + 1]) as Record<string, unknown>;
        assert.equal(settingsJson.disableAllHooks, true);
        assert.equal(settingsJson.enableAllProjectMcpServers, false);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Claude P0/P1: rejects Plan mutations, respawns on rejected mode switch, keeps session grants host-only, and reports partial crash as error', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-claude-blockers-'));
    const spawnLog = path.join(tmp, 'spawns.jsonl');
    const mockClaude = await writeNodeShim(tmp, 'mock-claude', `
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
const permMode = args[args.indexOf('--permission-mode') + 1];
fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ pid: process.pid, permMode, args }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.type === 'control_request') {
        if (msg.request.subtype === 'initialize') {
            send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { commands: [] } } });
            return;
        }
        if (msg.request.subtype === 'set_permission_mode') {
            // Simulate mode rejection so adapter must respawn instead of sending Plan under Full.
            send({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'mode rejected' } });
            return;
        }
        send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
        return;
    }
    if (msg.type === 'control_response') {
        const resp = msg.response?.response || {};
        send({ type: 'assistant', session_id: 'cl_sess_1', message: { content: [{ type: 'text', text: 'PermResp=' + JSON.stringify(resp) }] } });
        send({ type: 'result', subtype: 'success', session_id: 'cl_sess_1', is_error: false });
        return;
    }
    if (msg.type === 'user') {
        const text = msg.message?.content?.[0]?.text || '';
        if (text === 'FULL_SESSION_GRANT') {
            send({ type: 'control_request', request_id: 'req_bash', request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu_1', input: { command: 'echo hi' } } });
            return;
        }
        if (text === 'PLAN_EDIT_ATTEMPT') {
            send({ type: 'control_request', request_id: 'req_edit', request: { subtype: 'can_use_tool', tool_name: 'Edit', tool_use_id: 'tu_2', input: { file_path: 'a.ts' } } });
            return;
        }
        if (text === 'PARTIAL_CRASH') {
            send({ type: 'assistant', session_id: 'cl_sess_1', message: { content: [{ type: 'text', text: 'Halfway answer...' }] } });
            process.exit(1);
        }
        send({ type: 'assistant', session_id: 'cl_sess_1', message: { content: [{ type: 'text', text: 'Mode=' + permMode }] } });
        send({ type: 'result', subtype: 'success', session_id: 'cl_sess_1', is_error: false });
    }
});
`);

    const session = new ClaudePersistentSession(mockClaude, tmp);
    try {
        // 1. Ask mode sessionApprove must NOT emit native updatedPermissions.
        const ev1: string[] = [];
        const h1 = await session.startTurn({
            prompt: 'FULL_SESSION_GRANT',
            cwd: tmp,
            mode: 'ask',
            signal: new AbortController().signal,
        }, {
            onEvent: (e) => { if (e.type === 'text') ev1.push(e.text); },
            onApprovalRequest: async () => ({ approved: true, sessionApprove: true }),
            onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
        });
        const r1 = await h1.done;
        assert.equal(r1.exitCode, 0);
        assert.ok(!ev1.join('').includes('updatedPermissions'), 'must not install unrevocable native session grant');

        // 2. Switching to Plan when set_permission_mode is rejected must respawn in Plan mode,
        //    and Plan mode must deny Edit directly without invoking onApprovalRequest.
        let promptCalledInPlan = false;
        const ev2: string[] = [];
        const h2 = await session.startTurn({
            prompt: 'PLAN_EDIT_ATTEMPT',
            cwd: tmp,
            mode: 'plan',
            nativeSessionId: 'cl_sess_1',
            disableProjectConfig: true,
            signal: new AbortController().signal,
        }, {
            onEvent: (e) => { if (e.type === 'text') ev2.push(e.text); },
            onApprovalRequest: async () => {
                promptCalledInPlan = true;
                return { approved: true };
            },
            onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
        });
        const r2 = await h2.done;
        assert.equal(r2.exitCode, 0);
        assert.equal(promptCalledInPlan, false, 'Plan mode must deny mutating tools before prompting');
        assert.match(ev2.join(''), /"behavior":"deny"/);

        const spawns = (await fs.readFile(spawnLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { permMode: string; args: string[] });
        assert.equal(spawns.length, 2, 'rejected set_permission_mode must force respawn');
        assert.equal(spawns[1].permMode, 'plan');
        assert.equal(spawns[1].args[spawns[1].args.indexOf('--setting-sources') + 1], 'user');

        // 3. Rewind (nativeSessionId cleared) must respawn a fresh process.
        const h3 = await session.startTurn({
            prompt: 'AFTER_REWIND',
            cwd: tmp,
            mode: 'plan',
            disableProjectConfig: true,
            signal: new AbortController().signal,
        }, {
            onEvent: () => undefined,
            onApprovalRequest: async () => ({ approved: false }),
            onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
        });
        await h3.done;
        const spawnsAfterRewind = (await fs.readFile(spawnLog, 'utf8')).trim().split('\n');
        assert.equal(spawnsAfterRewind.length, 3, 'clearing nativeSessionId after rewind must respawn Claude');

        // 4. Crash after partial text must report non-zero exitCode and terminalResultReceived=false.
        const h4 = await session.startTurn({
            prompt: 'PARTIAL_CRASH',
            cwd: tmp,
            mode: 'plan',
            nativeSessionId: 'cl_sess_1',
            disableProjectConfig: true,
            signal: new AbortController().signal,
        }, {
            onEvent: () => undefined,
            onApprovalRequest: async () => ({ approved: false }),
            onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
        });
        const r4 = await h4.done;
        assert.notEqual(r4.exitCode, 0);
        assert.equal(r4.terminalResultReceived, false);
    } finally {
        await session.dispose();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Codex P0/P1: ignores foreign threadId completion, blocks Plan escalation, reloads on cwd change, and refuses Ask one-shot fallback', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-codex-blockers-'));
    const ws1 = path.join(tmp, 'ws1');
    const ws2 = path.join(tmp, 'ws2');
    await fs.mkdir(ws1, { recursive: true });
    await fs.mkdir(ws2, { recursive: true });
    const rpcLog = path.join(tmp, 'rpcs.jsonl');

    const mockCodex = await writeNodeShim(tmp, 'mock-codex', `
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let permResp = null;
rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if ('id' in msg && !msg.method) {
        permResp = msg.result;
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'thr_active', itemId: 'm1', delta: 'Perm=' + JSON.stringify(permResp) } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_active', turn: { id: 'turn_1', status: 'completed' } } });
        return;
    }
    if (!msg.method) return;
    fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
    if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-cli/0.117.0' } });
    } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_active', model: 'gpt-6-luna' } } });
    } else if (msg.method === 'turn/start') {
        const text = msg.params?.input?.[0]?.text || '';
        if (text === 'CRASH_BEFORE_REPLY') {
            process.exit(1);
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_1' } } });
        if (text === 'FOREIGN_AND_PLAN') {
            // 1. Emit stale completion for an unrelated cancelled thread first - must be ignored!
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_foreign', turn: { id: 'turn_old', status: 'completed' } } });
            // 2. Emit permissions escalation in Plan mode - must be denied without prompting!
            send({ jsonrpc: '2.0', id: 901, method: 'item/permissions/requestApproval', params: { threadId: 'thr_active', itemId: 'p1', permissions: { fileSystem: { write: ['/repo'] } } } });
            return;
        }
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_active', turn: { id: 'turn_1', status: 'completed' } } });
    }
});
`);

    const client = new CodexAppServerClient(mockCodex);
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
        let approvalPrompted = false;
        const textChunks: string[] = [];
        const h1 = await client.startTurn({
            prompt: 'FOREIGN_AND_PLAN',
            cwd: ws1,
            mode: 'plan',
            model: 'default',
            serviceTier: 'standard',
            signal: new AbortController().signal,
        }, {
            onEvent: (e) => { if (e.type === 'text') textChunks.push(e.text); },
            onApprovalRequest: async () => {
                approvalPrompted = true;
                return { approved: true };
            },
            onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
        });
        const r1 = await h1.done;
        assert.equal(r1.nativeSessionId, 'thr_active', 'must not adopt thr_foreign nativeSessionId');
        assert.equal(approvalPrompted, false, 'Plan mode must reject item/permissions/requestApproval without prompting');
        assert.equal(textChunks.join(''), 'Perm={"permissions":{}}');

        // Turn 2 in a new checkout (ws2) must reload thread/resume with ws2 and pass cwd on turn/start.
        const h2 = await client.startTurn({
            prompt: 'IN_WORKTREE',
            cwd: ws2,
            mode: 'full',
            nativeSessionId: 'thr_active',
            serviceTier: 'standard',
            signal: new AbortController().signal,
        }, {
            onEvent: () => undefined,
            onApprovalRequest: async () => ({ approved: true }),
            onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
        });
        await h2.done;

        const rpcs = (await fs.readFile(rpcLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> });
        const resumeRpc = rpcs.find((r) => r.method === 'thread/resume');
        assert.equal(resumeRpc?.params.cwd, ws2);
        const turnStarts = rpcs.filter((r) => r.method === 'turn/start');
        assert.equal(turnStarts[0].params.cwd, ws1);
        assert.equal(turnStarts[0].params.serviceTier, null, 'Standard serviceTier must serialize as explicit null reset');
        assert.equal((turnStarts[0].params.collaborationMode as { settings?: { model?: string } })?.settings?.model, 'gpt-6-luna');
        assert.equal(turnStarts[1].params.cwd, ws2);

        // Early crash before turn/start reply must reject startTurn cleanly with ZERO unhandled rejections.
        await assert.rejects(() => client.startTurn({
            prompt: 'CRASH_BEFORE_REPLY',
            cwd: ws2,
            mode: 'full',
            signal: new AbortController().signal,
        }, {
            onEvent: () => undefined,
            onApprovalRequest: async () => ({ approved: true }),
            onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
        }));
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(unhandled.length, 0, 'early app-server exit must not trigger unhandledRejection');

        // Pool refuses silent one-shot fallback in Ask mode when app-server fails.
        const pool = new CliSessionPool();
        try {
            const badBin = await writeNodeShim(tmp, 'broken-codex', 'process.exit(1);');
            await assert.rejects(
                () => pool.tryStartPersistentTurn('codex', 'thr-ask', badBin, {
                    prompt: 'edit file',
                    cwd: ws1,
                    mode: 'ask',
                    signal: new AbortController().signal,
                }, {
                    onEvent: () => undefined,
                    onApprovalRequest: async () => ({ approved: true }),
                    onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
                }),
                (err: unknown) => isNonFallbackCliError(err) && err.reason === 'interactive_required',
            );
        } finally {
            await pool.disposeAll();
        }
    } finally {
        process.off('unhandledRejection', onUnhandled);
        await client.dispose();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('OpenCode P0/P1: rejects unauthenticated v1 server, fails closed on moved checkout or failed policy update, and scopes pool disposal', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-oc-blockers-'));
    const ws1 = path.join(tmp, 'ws1');
    const ws2 = path.join(tmp, 'ws2');
    await fs.mkdir(ws1, { recursive: true });
    await fs.mkdir(ws2, { recursive: true });
    try {
        // 1. Unauthenticated v1 mock server (returns 200 on /api/info without Authorization).
        const v1Bin = await writeNodeShim(tmp, 'oc-v1', `
const http = require('node:http');
const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '1.2.0' }));
});
srv.listen(0, '127.0.0.1', () => {
    console.log('opencode server listening on http://127.0.0.1:' + srv.address().port);
});
`);
        const v1Client = new OpenCodeServerClient(v1Bin);
        try {
            await assert.rejects(
                () => v1Client.ensureReady(5_000),
                (err: unknown) => isNonFallbackCliError(err) && err.reason === 'unsupported_version',
            );
            assert.equal(v1Client.isAlive, false);
        } finally {
            await v1Client.dispose();
        }

        // 2. Authenticated v2 server that simulates a moved session & failed policy patch.
        const v2Bin = await writeNodeShim(tmp, 'oc-v2', `
const http = require('node:http');
const expectedAuth = 'Basic ' + Buffer.from('opencode:' + (process.env.OPENCODE_PASSWORD || '')).toString('base64');
const srv = http.createServer((req, res) => {
    if (req.headers.authorization !== expectedAuth) { res.writeHead(401); res.end(); return; }
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '2.0.30' }));
        return;
    }
    if (req.method === 'GET' && u.pathname === '/api/event') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': ok\\n\\n');
        return;
    }
    if (req.method === 'GET' && u.pathname === '/api/session/moved_sess') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: 'moved_sess', location: { directory: ${JSON.stringify(ws2)} } } }));
        return;
    }
    if (req.method === 'GET' && u.pathname === '/api/session/policy_fail_sess') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: 'policy_fail_sess', location: { directory: ${JSON.stringify(ws1)} } } }));
        return;
    }
    if (req.method === 'POST' && u.pathname === '/api/session/policy_fail_sess/agent') {
        res.writeHead(500); res.end('agent switch failed'); return;
    }
    res.writeHead(404); res.end();
});
srv.listen(0, '127.0.0.1', () => {
    console.log('opencode server listening on http://127.0.0.1:' + srv.address().port);
});
`);
        const v2Client = new OpenCodeServerClient(v2Bin);
        try {
            await assert.rejects(
                () => v2Client.startTurn({
                    prompt: 'hi',
                    cwd: ws1,
                    mode: 'ask',
                    nativeSessionId: 'moved_sess',
                    signal: new AbortController().signal,
                }, {
                    onEvent: () => undefined,
                    onApprovalRequest: async () => ({ approved: false }),
                    onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
                }),
                (err: unknown) => isNonFallbackCliError(err) && err.reason === 'checkout_mismatch',
            );

            await assert.rejects(
                () => v2Client.startTurn({
                    prompt: 'hi',
                    cwd: ws1,
                    mode: 'plan',
                    nativeSessionId: 'policy_fail_sess',
                    signal: new AbortController().signal,
                }, {
                    onEvent: () => undefined,
                    onApprovalRequest: async () => ({ approved: false }),
                    onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
                }),
                (err: unknown) => isNonFallbackCliError(err) && err.reason === 'policy',
            );
        } finally {
            await v2Client.dispose();
        }

        // 3. Pool isolates OpenCode clients per thread and scopes disposal.
        const pool = new CliSessionPool();
        try {
            const cA = pool.getOpenCodeClient(v2Bin, undefined, { threadKey: 'thread-a', disableProjectConfig: true });
            const cB = pool.getOpenCodeClient(v2Bin, undefined, { threadKey: 'thread-b', disableProjectConfig: false });
            assert.notEqual(cA, cB);
            await Promise.all([cA.ensureReady(5_000), cB.ensureReady(5_000)]);
            await pool.disposeOpenCodeClientsFor({ threadKey: 'thread-a' });
            assert.equal(cA.isAlive, false);
            assert.equal(cB.isAlive, true, 'disposing thread-a must not kill unrelated thread-b OpenCode server');
        } finally {
            await pool.disposeAll();
        }
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Antigravity P0/P1: stdout EOF fails pending RPC immediately, rejected live upgrade keeps Plan, and transient resume error preserves session ID', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-agy-blockers-'));
    try {
        // 1. Subprocess that closes stdout while staying alive with stdin open.
        const eofBin = await writeNodeShim(tmp, 'agy-eof', `
process.stdin.resume();
setTimeout(() => { process.stdout.end(); }, 40);
setTimeout(() => { process.exit(0); }, 10_000);
`);
        let exited = false;
        const conn = new AcpStdioConnection({
            binary: eofBin,
            args: [],
            cwd: tmp,
            env: process.env,
            onExit: () => { exited = true; },
        });
        conn.start();
        try {
            await assert.rejects(() => conn.request('session/prompt', { sessionId: 's1' }), /stdout|closed|disposed/i);
            assert.equal(conn.isAlive, false);
            assert.equal(exited, true);
        } finally {
            await conn.dispose();
        }

        // 2. Transient session/resume failure followed by session/load -32601 must preserve session ID (not call session/new).
        let sessionNewCalled = false;
        const agyBin = await writeNodeShim(tmp, 'agy-mock', `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let permTimer = null;
rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (!msg.method) return;
    if (msg.method === 'initialize') {
        send({
            jsonrpc: '2.0', id: msg.id, result: {
                protocolVersion: 1,
                agentInfo: { name: 'antigravity-acp', version: '2.0.0' },
                agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
            },
        });
    } else if (msg.method === 'authenticate') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/resume') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'temporary upstream timeout' } });
    } else if (msg.method === 'session/load') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    } else if (msg.method === 'session/new') {
        send({
            jsonrpc: '2.0', id: msg.id, result: {
                sessionId: 'agy_s1',
                configOptions: [{ id: 'model', currentValue: 'gemini-4', options: [{ value: 'gemini-4', label: 'Gemini 4' }] }],
                modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
            },
        });
    } else if (msg.method === 'session/set_config_option') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'unknown model' } });
    } else if (msg.method === 'session/set_model') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'unknown model' } });
    } else if (msg.method === 'session/prompt') {
        // Wait 80ms so caller tries a failing live upgrade (plan -> full with invalid model), then request edit permission.
        permTimer = setTimeout(() => {
            send({
                jsonrpc: '2.0', id: 500, method: 'session/request_permission',
                params: {
                    sessionId: 'agy_s1',
                    toolCall: { toolCallId: 'tc_w1', title: 'Edit a.ts', kind: 'edit', locations: [{ path: 'a.ts' }] },
                    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
                },
            });
            rl.once('line', (respLine) => {
                const resp = JSON.parse(respLine);
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy_s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Outcome=' + JSON.stringify(resp.result?.outcome) } } } });
                send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            });
        }, 80);
    }
});
`);

        const agy = new AntigravityPersistentSession(agyBin, tmp, tmp, { method: 'oauth-personal' });
        try {
            await assert.rejects(
                () => agy.startTurn({
                    prompt: 'continue',
                    cwd: tmp,
                    mode: 'plan',
                    nativeSessionId: 'orig_sess_123',
                    signal: new AbortController().signal,
                }, {
                    onEvent: (e) => { if (e.type === 'session' && e.nativeSessionId === 'agy_s1') sessionNewCalled = true; },
                    onApprovalRequest: async () => ({ approved: false }),
                    onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
                }),
                /temporary upstream timeout/i,
            );
            assert.equal(sessionNewCalled, false, 'transient resume error must not fall through to session/new');

            // 3. Rejected live mode upgrade (plan -> full + bad model) must keep Plan active!
            const out: string[] = [];
            const handle = await agy.startTurn({
                prompt: 'plan test',
                cwd: tmp,
                mode: 'plan',
                signal: new AbortController().signal,
            }, {
                onEvent: (e) => { if (e.type === 'text') out.push(e.text); },
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
            });
            const upgraded = await handle.updateLiveOptions?.({ mode: 'full', model: 'bad-model-id' });
            assert.equal(upgraded, false);
            const res = await handle.done;
            assert.equal(res.exitCode, 0);
            assert.match(out.join(''), /"optionId":"deny"/, 'Plan mode must stay enforced after rejected live upgrade');
        } finally {
            await agy.dispose();
        }
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Host P0: failed turn retains acknowledged queued follow-up messages and Offline blocks live steer', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-host-blockers-'));
    const ws = path.join(tmp, 'ws');
    const dataDir = path.join(tmp, 'data');
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    let releaseProviderFail!: () => void;
    const providerEntered = new Promise<void>((r) => { releaseProviderFail = r; });
    let failNow!: () => void;
    const holdFail = new Promise<void>((r) => { failNow = r; });

    const server = http.createServer((_req, res) => {
        releaseProviderFail();
        void holdFail.then(() => {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'upstream boom' } }));
        });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;

    const project = { id: randomUUID(), name: 'Queue Test', path: ws };
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => { resolveDone = r; });
    const threads = new Threads(dataDir, (ev) => {
        if (ev.type === 'threadUpdated' && !ev.thread.run) resolveDone();
    });
    try {
        const sessionId = (await new LocalSessionStore(path.join(dataDir, 'projects', project.id)).create(ws, 'xratu')).id;
        const runId = randomUUID();
        const started = await threads.handle(project, {
            type: 'startTurn',
            projectId: project.id,
            sessionId,
            runId,
            endpoint: `http://127.0.0.1:${port}/v1`,
            model: 'test-model',
            engineId: 'xratu',
            mode: 'plan',
            prompt: 'Initial prompt',
        });
        assert.equal(started.status, 'thread');
        await providerEntered;

        const queuedId = randomUUID();
        const queuedReply = await threads.handle(project, {
            type: 'steerTurn',
            projectId: project.id,
            sessionId,
            runId,
            itemId: queuedId,
            text: 'Do not lose this follow-up',
            mode: 'queue',
        });
        assert.equal(queuedReply.status, 'thread');

        // Fail the turn and verify the acknowledged follow-up is retained on disk and in readThread.
        failNow();
        await donePromise;

        const readBack = await threads.handle(project, {
            type: 'readThread',
            projectId: project.id,
            sessionId,
        });
        assert.equal(readBack.status, 'thread');
        assert.equal(readBack.thread.queued?.length, 1);
        assert.equal(readBack.thread.queued?.[0].id, queuedId);
        assert.equal(readBack.thread.queued?.[0].text, 'Do not lose this follow-up');
    } finally {
        setOfflineMode(false);
        await threads.shutdown();
        server.close();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('WIN-1/WIN-2: resolveWindowsCliSpawn unwraps direct node .cmd shims and .cjs/.mjs scripts without cmd.exe', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-win-shim-'));
    try {
        const fakeNodeDir = path.join(tmp, 'nodejs');
        await fs.mkdir(fakeNodeDir, { recursive: true });
        const fakeNodeExe = path.join(fakeNodeDir, 'node.exe');
        await fs.writeFile(fakeNodeExe, 'MZ', 'utf8');

        const scriptCjs = path.join(tmp, 'mock-cli.cjs');
        await fs.writeFile(scriptCjs, 'console.log("ok");\n', 'utf8');
        const directCmd = path.join(tmp, 'mock-cli.cmd');
        await fs.writeFile(directCmd, `@echo off\r\n"${fakeNodeExe}" "${scriptCjs}" %*\r\n`, 'utf8');

        const resolvedDirect = resolveWindowsCliSpawn(directCmd, ['--flag', 'hello world'], 'win32', {
            env: { PATH: fakeNodeDir },
            isElectron: false,
        });
        assert.equal(resolvedDirect.file, fakeNodeExe);
        assert.deepEqual(resolvedDirect.args, [scriptCjs, '--flag', 'hello world']);
        assert.equal(resolvedDirect.windowsVerbatimArguments, false);

        const resolvedJs = resolveWindowsCliSpawn(scriptCjs, ['--version'], 'win32', {
            env: { PATH: fakeNodeDir },
            isElectron: false,
        });
        assert.equal(resolvedJs.file, fakeNodeExe);
        assert.deepEqual(resolvedJs.args, [scriptCjs, '--version']);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});
