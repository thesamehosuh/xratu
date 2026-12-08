import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { LocalSessionStore } from '../../packages/engine/src/local/localSessionStore';
import { EcosystemManager } from '../host/ecosystem-manager';
import { cloneGitRepository, initGitRepository, isSafeGitCloneUrl } from '../host/git-ops';
import { detectCliEngines, runCliEngineTurn } from '../host/cli-engines';
import { Threads } from '../host/threads';
import type { ProjectedProject } from '../shared/contracts';
import type { EngineConfig } from '../shared/orchestration-contracts';
import type { ServiceEventPayload } from '../shared/thread-contracts';

function gitInitCommit(dir: string) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@xratu.dev'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Xratu Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function startMockSseProvider(handler: (reqBody: Record<string, unknown>, res: http.ServerResponse) => void) {
    return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
        const server = http.createServer((req, res) => {
            let body = '';
            req.on('data', (chunk) => { body += chunk; });
            req.on('end', () => {
                let parsed: Record<string, unknown> = {};
                try { parsed = JSON.parse(body); } catch { /* ignore */ }
                handler(parsed, res);
            });
        });
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address() as { port: number };
            resolve({
                url: `http://127.0.0.1:${addr.port}/v1`,
                close: () => new Promise<void>((r) => server.close(() => r())),
            });
        });
    });
}

function sendSseText(res: http.ServerResponse, text: string, model = 'mock-model') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'c1', model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'c1', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 12 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
}

test('Parent routes children through saved providers, inherits by default, and reads failed model feedback', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-child-routing-'));
    const appData = path.join(tmp, 'appdata');
    const repo = path.join(tmp, 'repo');
    await fs.mkdir(appData);
    await fs.mkdir(repo);
    await fs.writeFile(path.join(appData, 'mcp.json'), '{"mcpServers":{}}');
    await fs.writeFile(path.join(repo, 'AGENTS.md'), 'Check the fixture ledger before reporting.\n');
    const alternateId = randomUUID();
    const primaryId = randomUUID();
    const toolOutput = new Map<string, string>();
    const observedModels: string[] = [];
    const systemPrompts: string[] = [];
    const alternate = await startMockSseProvider((body, res) => {
        observedModels.push(String(body.model));
        sendSseText(res, 'Alternate OK', String(body.model));
    });
    const primary = await startMockSseProvider((body, res) => {
        const messages = body.messages as Array<{ role: string; content: string; tool_call_id?: string }>;
        const system = String(messages[0]?.content);
        if (system.includes('You are a codebase research sub-session')) {
            observedModels.push(String(body.model));
            if (body.model === 'unavailable-model') {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end('{"error":{"code":"model_not_found","message":"This model is unavailable"}}');
            } else {
                sendSseText(res, 'Inherited OK', String(body.model));
            }
            return;
        }
        systemPrompts.push(system);
        for (const message of messages) if (message.tool_call_id) toolOutput.set(message.tool_call_id, message.content);
        const steps: Array<[string, string, Record<string, unknown>]> = [
            ['targets', 'list_agent_targets', {}],
            ['bad', 'spawn_agent', { subagent_type: 'explore', model: 'unavailable-model', prompt: 'Reply OK' }],
            ['bad-wait', 'wait_agents', { session_ids: [toolOutput.has('bad') ? JSON.parse(toolOutput.get('bad')!).session_id : ''] }],
            ['own', 'spawn_agent', { subagent_type: 'explore', model: '', reasoning_effort: 'low', prompt: 'Reply OK' }],
            ['own-wait', 'wait_agents', { session_ids: [toolOutput.has('own') ? JSON.parse(toolOutput.get('own')!).session_id : ''] }],
            ['alternate', 'spawn_agent', { subagent_type: 'explore', connection_id: alternateId, model: 'alternate-model', prompt: 'Reply OK' }],
            ['alternate-wait', 'wait_agents', { session_ids: [toolOutput.has('alternate') ? JSON.parse(toolOutput.get('alternate')!).session_id : ''] }],
        ];
        const next = steps.find(([id]) => !toolOutput.has(id));
        if (!next) {
            sendSseText(res, 'Child routing verified.');
            return;
        }
        const [id, name, args] = next;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({
            choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function',
                function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
        })}\n\ndata: [DONE]\n\n`);
    });
    const project = { id: randomUUID(), name: 'Child routing', path: repo };
    const threads = new Threads(appData, () => undefined, undefined, new EcosystemManager(appData), undefined, undefined,
        async (id, model) => id === alternateId ? { connectionId: id, endpoint: alternate.url, model: model ?? 'alternate-default' } : null,
        undefined, undefined, undefined, undefined, undefined, undefined,
        async () => ({ defaultId: primaryId, connections: [
            { id: primaryId, providerId: 'primary', label: 'Primary', model: 'parent-model' },
            { id: alternateId, providerId: 'alternate', label: 'Alternate', model: 'alternate-default' },
        ] }));
    try {
        const created = await threads.navigate(project, { type: 'newThread', projectId: project.id });
        assert.ok('sessionId' in created);
        const sessionId = created.sessionId;
        const turn = await threads.handle(project, {
            type: 'startTurn', projectId: project.id, sessionId, runId: randomUUID(),
            endpoint: primary.url, connectionId: primaryId, model: 'parent-model', mode: 'ask', prompt: 'Verify routing',
        });
        assert.equal(turn.status, 'thread');
        for (let attempt = 0; attempt < 300; attempt++) {
            const read = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId });
            if (read.status === 'thread' && !read.thread.run) break;
            await new Promise(resolve => setTimeout(resolve, 30));
        }
        assert.match(toolOutput.get('targets') ?? '', new RegExp(alternateId));
        const failed = JSON.parse(toolOutput.get('bad-wait') ?? '[]')[0];
        assert.equal(failed.state, 'failed');
        assert.equal(failed.model, 'unavailable-model');
        assert.match(failed.error, /model_not_found/);
        assert.match(failed.next_action, /inherit/);
        assert.match(toolOutput.get('own-wait') ?? '', /Inherited OK/);
        assert.match(toolOutput.get('alternate-wait') ?? '', /Alternate OK/);
        assert.deepEqual(observedModels, ['unavailable-model', 'parent-model', 'alternate-model']);
        assert.equal(new Set(systemPrompts).size, 1, 'stable system prefix across tool calls');
        assert.match(systemPrompts[0], /Check the fixture ledger before reporting/);
    } finally {
        await threads.shutdown();
        await primary.close();
        await alternate.close();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Native child engines preserve their model, effort, scoped tool bridge and native session on follow-up', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-native-child-'));
    const appData = path.join(tmp, 'data');
    const repo = path.join(tmp, 'repo');
    const program = path.join(tmp, 'child.cjs');
    const capture = path.join(tmp, 'argv.jsonl');
    await fs.mkdir(appData);
    await fs.mkdir(repo);
    const engines = ['claude', 'codex', 'opencode'] as const;
    const customPaths: NonNullable<EngineConfig['customPaths']> = {};
    await fs.writeFile(program, `
        const fs = require('node:fs');
        const [engine, ...args] = process.argv.slice(2);
        const id = 'fixture-' + engine;
        const emit = value => console.log(JSON.stringify(value));
        fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ engine, args, cwd: process.cwd(),
            entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
            leakedClaude: process.env.CLAUDECODE ?? process.env.CLAUDE_CODE_SESSION_ID ?? process.env.ELECTRON_RUN_AS_NODE,
            opencode: process.env.OPENCODE_CONFIG_CONTENT && JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) }) + '\\n');
        if (engine === 'claude') {
            emit({ type: 'system', subtype: 'init', session_id: id });
            emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-read-1', name: 'Read', input: { file_path: 'README.md' } }] } });
            emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-read-1', content: 'fixture contents' }] } });
            emit({ type: 'result', result: 'Claude fixture report' });
        } else if (engine === 'codex') {
            emit({ type: 'thread.started', thread_id: id });
            emit({ type: 'item.completed', item: { id: 'report', type: 'agent_message', text: 'Codex fixture report' } });
        } else {
            emit({ type: 'text', sessionID: id, part: { text: 'OpenCode fixture report' } });
        }
    `);
    for (const engine of engines) {
        const binary = path.join(tmp, process.platform === 'win32' ? `${engine}.cmd` : engine);
        await fs.writeFile(binary, process.platform === 'win32'
            ? `@echo off\r\n"${process.execPath}" "${program}" ${engine} %*\r\n`
            : `#!/bin/sh\nexec "${process.execPath}" "${program}" "${engine}" "$@"\n`, { mode: 0o755 });
        customPaths[engine] = binary;
    }
    let activeEngine: EngineConfig['activeEngine'] = 'xratu';
    const threads = new Threads(appData, () => undefined, undefined, new EcosystemManager(appData),
        undefined, async () => ({ activeEngine, enabledEngines: [...engines], customPaths }));
    const project = { id: randomUUID(), name: 'Native children', path: repo };
    const connection = { endpoint: '', model: '' };
    const savedAnthropicKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
        const created = await threads.navigate(project, { type: 'newThread', projectId: project.id });
        assert.ok('sessionId' in created);
        const sessionId = created.sessionId;
        // Cross-engine delegation from a non-Claude engine onto Claude Code must be blocked
        // without an explicit pay-as-you-go ANTHROPIC_API_KEY.
        const blockedCrossEngine = await threads.createChildSession(project, {
            projectId: project.id, sessionId, engineId: 'claude', profile: 'explore', model: 'fixture-model',
            reasoningEffort: 'xhigh', prompt: 'Should be blocked from xratu parent',
        }, connection);
        assert.equal(blockedCrossEngine.status, 'error');
        assert.match(blockedCrossEngine.detail ?? '', /Claude Code/);

        async function waitFor(id: string, length: number) {
            for (let attempt = 0; attempt < 120; attempt++) {
                const reply = await threads.listChildSessions(project, sessionId);
                const child = reply.status === 'childSessions' && reply.sessions.find(item => item.id === id);
                if (child && child.state === 'failed') assert.fail(child.error);
                if (child && child.state === 'completed' && child.messages.length >= length) return child;
                await new Promise(resolve => setTimeout(resolve, 25));
            }
            throw new Error('Native child did not settle.');
        }
        for (const engine of engines) {
            // Same-engine Claude sessions are allowed; other engines test cross-engine delegation cleanly.
            activeEngine = engine === 'claude' ? 'claude' : 'xratu';
            const model = engine === 'opencode' ? 'fixture/native' : 'fixture-model';
            const effort = engine === 'opencode' ? 'turbo' : 'xhigh';
            const reply = await threads.createChildSession(project, {
                projectId: project.id, sessionId, engineId: engine, profile: 'explore', model,
                reasoningEffort: effort, prompt: 'Inspect the fixture',
            }, connection);
            assert.equal(reply.status, 'childSessions');
            const id = reply.sessions.find(item => item.engineId === engine)?.id;
            assert.ok(id);
            const child = await waitFor(id, 2);
            assert.equal(child.model, model);
            assert.equal(child.effort, effort);
            assert.match(child.latestReport ?? '', /fixture report/);
            if (engine === 'claude') {
                assert.ok((child.toolCalls ?? 0) >= 1, 'Claude subagent tool calls should project into UI');
                assert.ok(child.messages.some(m => m.toolCalls?.some(tc => tc.name === 'Read')));
                assert.ok(child.messages.some(m => m.role === 'tool' && m.content.includes('fixture contents')));
            }
            const followup = await threads.sendChildSession(project, sessionId, id, 'Follow up', undefined, connection);
            assert.equal(followup.status, 'childSessions');
            await waitFor(id, child.messages.length + 2);
        }
        const calls: Array<{
            engine: string; args: string[]; cwd: string;
            entrypoint?: string;
            leakedClaude?: string;
            opencode?: { agents: Record<string, { permissions: Array<{ action: string; effect: string }> }> };
        }> = (await fs.readFile(capture, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
        const canonRepo = await fs.realpath(repo);
        const canonAppData = await fs.realpath(appData);
        for (const engine of engines) {
            const [initial, resume] = calls.filter(call => call.engine === engine);
            const initialCwd = await fs.realpath(initial.cwd).catch(() => initial.cwd);
            assert.ok(resume.args.includes(`fixture-${engine}`));
            if (engine === 'claude') {
                assert.equal(initialCwd, canonRepo);
                assert.ok(initial.args.includes('--tools'));
                assert.equal(initial.args[initial.args.indexOf('--tools') + 1], 'Read,Glob,Grep');
                assert.equal(initial.args[initial.args.indexOf('--setting-sources') + 1], 'user');
                assert.ok(initial.args.includes('xhigh'));
                assert.equal(initial.entrypoint, 'xratu-desktop');
                assert.equal(initial.leakedClaude, undefined);
            } else if (engine === 'codex') {
                assert.ok(initialCwd.startsWith(canonAppData));
                assert.ok(initial.args.includes('read-only'));
                assert.ok(initial.args.includes('features.shell_tool=false'));
                assert.ok(initial.args.includes('model_reasoning_effort="xhigh"'));
            } else {
                assert.ok(initialCwd.startsWith(canonAppData));
                assert.ok(initial.args.includes('fixture/native#turbo'));
                const permissions = initial.opencode?.agents['xratu-child'].permissions;
                assert.equal(permissions?.[0].effect, 'deny');
                assert.ok(permissions?.some(item => item.action === 'xratu_read_file'));
                assert.ok(!permissions?.some(item => item.action === 'xratu_run_terminal_command'));
            }
        }
    } finally {
        if (savedAnthropicKey !== undefined) process.env.ANTHROPIC_API_KEY = savedAnthropicKey;
        await threads.shutdown();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Phase D2 host: durable sub-sessions with worktree isolation, report handoff, thread fork & organize', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-d2-host-'));
    const appData = path.join(tmp, 'appdata');
    const repo = path.join(tmp, 'repo');
    await fs.mkdir(appData, { recursive: true });
    await fs.writeFile(path.join(appData, 'mcp.json'), '{"mcpServers":{}}');
    await fs.mkdir(repo, { recursive: true });
    await fs.writeFile(path.join(repo, 'hello.txt'), 'hello from main\n');
    gitInitCommit(repo);

    let childFileOutput = '';
    const provider = await startMockSseProvider((body, res) => {
        const messages = body.messages as Array<{ role: string; content: string; tool_call_id?: string }>;
        if (messages.some(message => typeof message.content === 'string' && message.content.includes('Inspect repo files'))) {
            const read = messages.find(message => message.tool_call_id === 'child-read');
            if (!read) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{
                    index: 0, id: 'child-read', type: 'function',
                    function: { name: 'read_file', arguments: JSON.stringify({ path: 'hello.txt' }) },
                }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
                return;
            }
            childFileOutput = read.content;
        }
        sendSseText(res, 'Child sub-session completed inspection cleanly.');
    });

    const events: ServiceEventPayload[] = [];
    const ecosystem = new EcosystemManager(appData);
    const project: ProjectedProject = {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'SubRepo',
        path: repo,
    };
    const threads = new Threads(appData, (ev) => events.push(ev), undefined, ecosystem);

    try {
        // Create initial parent thread
        const created = await threads.navigate(project, { type: 'newThread', projectId: project.id });
        assert.ok('sessionId' in created);
        const sessionId = created.sessionId;

        // Run one turn on parent so history exists for forking
        const started = await threads.handle(project, {
            type: 'startTurn',
            projectId: project.id,
            sessionId,
            runId: '22222222-2222-4222-8222-222222222222',
            endpoint: provider.url,
            model: 'mock-model',
            mode: 'ask',
            prompt: 'Summarize hello.txt',
        });
        assert.equal(started.status, 'thread');

        // Wait until parent turn completes
        for (let i = 0; i < 60; i++) {
            const read = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId });
            if (read.status === 'thread' && !read.thread.run) break;
            await new Promise((r) => setTimeout(r, 50));
        }

        // Completion is an unread notification, not a permanent status badge.
        const unread = await threads.navigate(project, { type: 'listThreads', projectId: project.id, offset: 0 });
        assert.ok('status' in unread && unread.status === 'threads');
        assert.equal(unread.sessions[0].unreadStatus, 'complete');
        await threads.navigate(project, { type: 'markThreadRead', projectId: project.id, sessionId });
        const read = await threads.navigate(project, { type: 'listThreads', projectId: project.id, offset: 0 });
        assert.ok('status' in read && read.status === 'threads');
        assert.equal(read.sessions[0].unreadStatus, undefined);
        assert.equal(read.sessions[0].lastAssistantStatus, 'complete');

        // Launch a durable child sub-session with Git worktree isolation!
        const childReply = await threads.createChildSession(
            project,
            {
                projectId: project.id,
                sessionId,
                profile: 'explore',
                prompt: 'Inspect repo files',
                isolation: 'worktree',
            },
            { endpoint: provider.url, model: 'mock-model' },
        );
        assert.equal(childReply.status, 'childSessions');
        assert.equal(childReply.sessions.length, 1);
        const childId = childReply.sessions[0].id;
        assert.ok(childReply.sessions[0].worktreeBranch?.startsWith('xratu/'));
        assert.ok(childReply.sessions[0].worktreePath);

        // Wait for child sub-session to settle
        let settledChild = childReply.sessions[0];
        for (let i = 0; i < 80; i++) {
            const list = await threads.listChildSessions(project, sessionId);
            if (list.status === 'childSessions' && list.sessions[0].state === 'completed') {
                settledChild = list.sessions[0];
                break;
            }
            await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(settledChild.state, 'completed');
        assert.equal(settledChild.reportState, 'pending');
        assert.match(settledChild.latestReport ?? '', /completed inspection cleanly/i);
        assert.match(childFileOutput, /hello from main/);
        assert.doesNotMatch(childFileOutput, /Error:/);

        // Push report into parent thread
        const reported = await threads.reportChildSession(project, sessionId, childId);
        assert.equal(reported.status, 'childSessions');
        assert.equal(reported.sessions[0].reportState, 'delivered');

        // Verify childSessionsChanged event was pushed
        assert.ok(events.some((e) => e.type === 'childSessionsChanged' && e.sessionId === sessionId));

        // Thread organization: pin + snooze + settle + archive
        const pinned = await threads.organizeThread(project, { projectId: project.id, sessionId, action: 'pin' });
        assert.equal(pinned.status, 'thread');
        assert.ok(pinned.thread.pinnedAt);

        const settled = await threads.organizeThread(project, { projectId: project.id, sessionId, action: 'settle' });
        assert.equal(settled.status, 'thread');
        assert.ok(settled.thread.settledAt);

        // Fork the settled thread into a new thread
        const forked = await threads.forkThread(project, {
            projectId: project.id,
            sessionId,
            title: 'Experiment branch',
        });
        assert.ok('sessionId' in forked);
        assert.notEqual(forked.sessionId, sessionId);
        const forkedRead = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId: forked.sessionId });
        assert.equal(forkedRead.status, 'thread');
        assert.equal(forkedRead.thread.title, 'Experiment branch');
        assert.equal(forkedRead.thread.forkedFrom?.sessionId, sessionId);
        assert.ok(forkedRead.thread.messages.length >= 2);
    } finally {
        await threads.shutdown();
        await ecosystem.stopAll();
        await provider.close();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Phase D2 host: automatic Fallback Model recovers transparently from HTTP 429 rate limits', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-d2-fallback-'));
    const appData = path.join(tmp, 'appdata');
    const repo = path.join(tmp, 'repo');
    await fs.mkdir(appData, { recursive: true });
    await fs.mkdir(repo, { recursive: true });

    const primary = await startMockSseProvider((_body, res) => {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
    });
    const fallback = await startMockSseProvider((_body, res) => {
        sendSseText(res, 'Recovered smoothly on fallback model!', 'fallback-fast');
    });

    const fallbackConnId = '33333333-3333-4333-8333-333333333333';
    const engineCfg: EngineConfig = {
        activeEngine: 'xratu',
        fallback: { enabled: true, connectionId: fallbackConnId, model: 'fallback-fast' },
    };
    const project: ProjectedProject = {
        id: '44444444-4444-4444-8444-444444444444',
        name: 'FallbackRepo',
        path: repo,
    };
    const threads = new Threads(
        appData,
        () => undefined,
        undefined,
        undefined,
        undefined,
        async () => engineCfg,
        async (connId, model) => (connId === fallbackConnId ? { endpoint: fallback.url, model: model ?? 'fallback-fast', connectionId: connId } : null),
    );

    try {
        const created = await threads.navigate(project, { type: 'newThread', projectId: project.id });
        assert.ok('sessionId' in created);
        await threads.handle(project, {
            type: 'startTurn',
            projectId: project.id,
            sessionId: created.sessionId,
            runId: '55555555-5555-4555-8555-555555555555',
            endpoint: primary.url,
            model: 'primary-limited',
            mode: 'ask',
            prompt: 'Hello fallback',
        });

        let doneSnap = null;
        for (let i = 0; i < 80; i++) {
            const read = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId: created.sessionId });
            if (read.status === 'thread' && !read.thread.run) {
                doneSnap = read.thread;
                break;
            }
            await new Promise((r) => setTimeout(r, 50));
        }
        assert.ok(doneSnap);
        const reply = doneSnap.messages.at(-1);
        assert.equal(reply?.status, 'complete');
        assert.match(reply?.content ?? '', /Recovered smoothly on fallback model/);
        assert.match(reply?.fallbackNotice ?? '', /fallback-fast/);
    } finally {
        await threads.shutdown();
        await primary.close();
        await fallback.close();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Phase D2 host: ToS-safe CLI engine runner streams deterministic mock CLI JSONL & init/clone URL guards', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-d2-cli-'));
    const mockCli = path.join(tmp, process.platform === 'win32' ? 'mock-claude.cmd' : 'mock-claude.sh');
    try {
        const script = process.platform === 'win32'
            ? `@echo off\r\nif "%1"=="--version" (echo claude 2.1.0-mock & exit /b 0)\r\necho {"type":"assistant","session_id":"cli-sess-42","message":{"content":[{"type":"text","text":"Mock Claude reply"}],"usage":{"input_tokens":15,"output_tokens":7}}}\r\n`
            : `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "claude 2.1.0-mock"; exit 0; fi\necho '{"type":"assistant","session_id":"cli-sess-42","message":{"content":[{"type":"text","text":"Mock Claude reply"}],"usage":{"input_tokens":15,"output_tokens":7}}}'\n`;
        await fs.writeFile(mockCli, script, { mode: 0o755 });

        const detected = await detectCliEngines({ activeEngine: 'xratu', customPaths: { claude: mockCli } });
        const claude = detected.find((e) => e.id === 'claude');
        assert.equal(claude?.available, true);
        assert.match(claude?.version ?? '', /2\.1\.0-mock/);

        const seen: string[] = [];
        let capturedSession = '';
        const res = await runCliEngineTurn({
            engineId: 'claude',
            binary: mockCli,
            cwd: tmp,
            prompt: 'Say hi',
            mode: 'plan',
            signal: new AbortController().signal,
            onEvent: (ev) => {
                if (ev.type === 'session') capturedSession = ev.nativeSessionId;
                if (ev.type === 'text') seen.push(ev.text);
            },
        });
        assert.equal(res.exitCode, 0);
        assert.equal(capturedSession, 'cli-sess-42');
        assert.deepEqual(seen, ['Mock Claude reply']);

        // Git init & URL safety validation
        const inited = await initGitRepository(tmp, 'fresh-project');
        assert.equal(inited.ok, true);
        assert.equal(isSafeGitCloneUrl('https://github.com/org/repo.git'), true);
        assert.equal(isSafeGitCloneUrl('git@github.com:org/repo.git'), true);
        assert.equal(isSafeGitCloneUrl('file:///etc/passwd'), false);
        assert.equal(isSafeGitCloneUrl('ext::sh -c id'), false);
        assert.equal(isSafeGitCloneUrl('--upload-pack=evil'), false);
        const badClone = await cloneGitRepository('file:///tmp/evil', tmp);
        assert.equal(badClone.ok, false);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('OpenCode launches and resumes in the bound checkout, with a fresh session for old bindings', { timeout: 15_000 }, async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-opencode-cwd-'));
    const workspace = path.join(root, 'Checkout with spaces');
    const data = path.join(root, 'data');
    const project: ProjectedProject = { id: randomUUID(), name: 'Example', path: workspace };
    await fs.mkdir(workspace);
    const entry = path.join(root, 'opencode-fixture.cjs');
    await fs.writeFile(entry, `
        const args = process.argv.slice(2);
        const session = args.indexOf('--session');
        const text = JSON.stringify({
            cwd: process.cwd(), pwd: process.env.PWD,
            session: session < 0 ? null : args[session + 1],
            model: args.includes('--model')
        });
        console.log(JSON.stringify({ type: 'text', sessionID: 'fresh-session', part: { text } }));
    `);
    const binary = path.join(root, process.platform === 'win32' ? 'opencode-fixture.cmd' : 'opencode-fixture');
    await fs.writeFile(binary, process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${entry}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`, { mode: 0o755 });
    const env = { ...process.env, PWD: root, Pwd: root };
    let output = '';
    const spawned = await runCliEngineTurn({
        engineId: 'opencode', binary, cwd: workspace, env, prompt: 'Inspect checkout', mode: 'plan',
        signal: new AbortController().signal,
        onEvent: event => { if (event.type === 'text') output += event.text; },
    });
    assert.equal(spawned.exitCode, 0);
    const parsedOut = JSON.parse(output) as { cwd: string; pwd: string; session: string | null; model: boolean };
    const normWin = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    assert.deepEqual(
        { ...parsedOut, cwd: normWin(await fs.realpath(parsedOut.cwd)), pwd: normWin(parsedOut.pwd) },
        { cwd: normWin(await fs.realpath(workspace)), pwd: normWin(workspace), session: null, model: false },
    );
    assert.equal(env.PWD, root, 'other subprocesses keep their own environment');

    const store = new LocalSessionStore(path.join(data, 'projects', project.id));
    const { id: sessionId } = await store.create(workspace, 'opencode');
    await store.save(sessionId, {
        workspace, model: 'old-model', summary: null, localHistory: [],
        uiHistory: [{ id: randomUUID(), role: 'user', content: 'Previous audit', status: 'complete', createdAt: Date.now() }],
        engineSession: { engineId: 'opencode', nativeSessionId: 'misbound-session', workspace },
    });
    let settle: (content: string) => void = () => undefined;
    const threads = new Threads(data, event => {
        if (event.type === 'threadUpdated' && event.sessionId === sessionId && !event.thread.run) {
            settle(event.thread.messages.at(-1)?.content ?? '');
        }
    }, undefined, undefined, undefined,
    async () => ({ activeEngine: 'opencode', customPaths: { opencode: binary }, cliModels: { opencode: 'configured-model' } }));
    t.after(async () => {
        await threads.shutdown();
        await fs.rm(root, { recursive: true, force: true });
    });
    async function turn() {
        const final = new Promise<string>(resolve => { settle = resolve; });
        const started = await threads.handle(project, {
            type: 'startTurn', projectId: project.id, sessionId, runId: randomUUID(), engineId: 'opencode',
            endpoint: 'http://127.0.0.1:11434', model: 'default', mode: 'plan', prompt: 'Inspect checkout',
        });
        assert.equal(started.status, 'thread');
        return JSON.parse(await final);
    }
    const realWs = normWin(await fs.realpath(workspace));
    const normTurn = async () => {
        const res = await turn() as { cwd: string; pwd: string; session: string | null; model: boolean };
        return { ...res, cwd: normWin(await fs.realpath(res.cwd)), pwd: normWin(res.pwd) };
    };
    assert.deepEqual(await normTurn(), { cwd: realWs, pwd: normWin(workspace), session: null, model: false });
    assert.equal((await store.load(sessionId))?.uiHistory[0]?.content, 'Previous audit');
    assert.equal((await store.load(sessionId))?.engineSession?.opencodeWorkspaceBound, true);
    assert.deepEqual(await normTurn(), { cwd: realWs, pwd: normWin(workspace), session: 'fresh-session', model: false });
});

for (const engineId of ['claude', 'codex', 'opencode'] as const) {
    test(`${engineId} steering resumes the native session inside the same desktop run`, { timeout: 25_000 }, async (t) => {
        const data = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-cli-steer-'));
        const entry = path.join(data, 'fixture.cjs');
        const binary = path.join(data, process.platform === 'win32' ? 'fixture.cmd' : 'fixture');
        const workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-steer-workspace-')));
        const log = path.join(data, 'attempts.jsonl');
        const toolGate = path.join(data, 'finish-tool');
        const project = { id: randomUUID(), name: 'Steering fixture', path: workspace };
        const sessionId = (await new LocalSessionStore(path.join(data, 'projects', project.id)).create(workspace, engineId)).id;
        await fs.writeFile(entry, `
            const fs = require('node:fs');
            const args = process.argv.slice(2);
            const engine = ${JSON.stringify(engineId)};
            if ((engine === 'opencode' && args[0] === 'serve') || (engine === 'codex' && args[0] === 'app-server')) {
                process.exit(1);
            }
            const emit = row => console.log(JSON.stringify(row));
            async function run() {
                let prompt = '';
                let input;
                if (engine === 'opencode') prompt = args.at(-1);
                else if (engine === 'claude') {
                    const reader = require('node:readline').createInterface({ input: process.stdin });
                    input = reader[Symbol.asyncIterator]();
                    prompt = JSON.parse((await input.next()).value).message.content[0].text;
                }
                else for await (const chunk of process.stdin) prompt += chunk.toString();
                const session = 'fixture-session';
                fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, prompt, pid: process.pid, cwd: process.cwd() }) + '\\n');
                const original = prompt.endsWith('Original prompt');
                const text = original ? 'Working on the original' : 'Handled the correction';
                if (engine === 'opencode') emit({ type: 'text', sessionID: session, part: { text } });
                else if (engine === 'claude') emit({ type: 'assistant', session_id: session, message: { content: [{ type: 'text', text }] } });
                else {
                    emit({ type: 'thread.started', thread_id: session });
                    if (original) {
                        const path = require('node:path');
                        const gate = ${JSON.stringify(toolGate)};
                        const watcher = fs.watch(path.dirname(gate), (_event, name) => {
                            if (name !== path.basename(gate)) return;
                            watcher.close();
                            emit({ type: 'item.completed', item: { type: 'command_execution', id: 'fixture-tool', exit_code: 0 } });
                        });
                        emit({ type: 'item.started', item: { type: 'command_execution', id: 'fixture-tool', command: 'fixture-tool' } });
                    }
                    emit({ type: 'item.completed', item: { type: 'agent_message', id: 'answer', text } });
                }
                if (engine === 'claude') {
                    if (original) {
                        const request = JSON.parse((await input.next()).value);
                        require('node:assert/strict').equal(request.request.subtype, 'interrupt');
                    }
                    emit({ type: 'result', session_id: session, result: text });
                    await input.next();
                } else if (original) setInterval(() => {}, 1000);
            }
            void run();
        `);
        await fs.writeFile(binary, process.platform === 'win32'
            ? `@echo off\r\n"${process.execPath}" "${entry}" %*\r\n`
            : `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`, { mode: 0o755 });

        const { promise: progress, resolve: started } = Promise.withResolvers<void>();
        const { promise: completion, resolve: finished } = Promise.withResolvers<Extract<ServiceEventPayload, { type: 'threadUpdated' }>>();
        const runId = randomUUID();
        const threads = new Threads(data, (event) => {
            if (event.type === 'threadUpdated' && event.thread.run?.id === runId
                && event.thread.run.text.includes('Working on the original')) started();
            if (event.type === 'threadUpdated' && event.sessionId === sessionId && !event.thread.run) finished(event);
        }, undefined, undefined, undefined, async () => ({ activeEngine: engineId, customPaths: { [engineId]: binary } }));
        t.after(async () => {
            await threads.shutdown();
            await fs.rm(workspace, { recursive: true, force: true });
            await fs.rm(data, { recursive: true, force: true });
        });

        const scope = { projectId: project.id, sessionId, runId };
        const reply = await threads.handle(project, {
            type: 'startTurn', ...scope, engineId, endpoint: 'http://127.0.0.1:11434',
            model: 'default', mode: 'plan', prompt: 'Original prompt',
        });
        assert.equal(reply.status, 'thread');
        await progress;
        const itemId = randomUUID();
        const queued = await threads.handle(project, { type: 'steerTurn', ...scope, itemId, text: 'Change direction', mode: 'queue' });
        assert.ok(queued.status === 'thread' && queued.thread.run?.queued?.[0]?.mode === 'queue');
        assert.equal((await fs.readFile(log, 'utf8')).trim().split('\n').length, 1);
        const stale = await threads.handle(project, { type: 'updateQueuedTurn', ...scope, runId: randomUUID(), itemId, action: 'steerNow' });
        assert.deepEqual(stale, { status: 'error', code: 'invalidRequest' });
        await threads.handle(project, { type: 'updateQueuedTurn', ...scope, itemId, action: 'steerNow' });
        if (engineId === 'codex') {
            const pending = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId });
            assert.ok(pending.status === 'thread' && pending.thread.run?.queued?.[0]?.mode === 'steer');
            await fs.writeFile(toolGate, '');
        }
        const { thread } = await completion;
        const corrections = thread.messages.filter(message => message.steered);
        assert.deepEqual(corrections.map(message => message.content), ['Change direction']);
        assert.equal(thread.messages.at(-1)?.id, runId);
        assert.match(thread.messages.at(-1)?.content ?? '', /Handled the correction/);
        const attempts = (await fs.readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
        assert.equal(attempts.length, 2);
        assert.match(attempts[0].prompt, /Original prompt$/);
        assert.match(attempts[1].prompt, /Change direction$/);
        assert.doesNotMatch(attempts[1].prompt, /Original prompt/);
        assert.ok(attempts[1].args.includes('fixture-session'));
        assert.equal(attempts[1].cwd, workspace);
        assert.throws(() => process.kill(attempts[0].pid, 0), { code: 'ESRCH' });
    });
}

test('fast native steering preserves the original prompt and attachment before the CLI has produced any progress', { timeout: 15_000 }, async (t) => {
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-fast-steer-'));
    const workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-fast-steer-workspace-')));
    const entry = path.join(data, 'fixture.cjs');
    const binary = path.join(data, process.platform === 'win32' ? 'fixture.cmd' : 'fixture');
    const log = path.join(data, 'prompts.jsonl');
    await fs.writeFile(entry, `
        const fs = require('node:fs');
        if (process.argv[2] === 'app-server') process.exit(1);
        let prompt = '';
        async function main() {
            for await (const chunk of process.stdin) prompt += chunk;
            const imageIndex = process.argv.indexOf('-i');
            const image = imageIndex < 0 ? null : fs.readFileSync(process.argv[imageIndex + 1]).toString('base64');
            fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ prompt, image }) + '\\n');
            console.log(JSON.stringify({ type: 'thread.started', thread_id: 'early-session' }));
            console.log(JSON.stringify({ type: 'turn.started' }));
            if (!process.argv.includes('resume')) setInterval(() => {}, 1000);
            else console.log(JSON.stringify({ type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: 'Handled both instructions' } }));
        }
        void main();
    `);
    await fs.writeFile(binary, process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${entry}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`, { mode: 0o755 });
    const project = { id: randomUUID(), name: 'Fast steering', path: workspace };
    const sessionId = (await new LocalSessionStore(path.join(data, 'projects', project.id)).create(workspace, 'codex')).id;
    const runId = randomUUID();
    const { promise: completion, resolve: finished } = Promise.withResolvers<Extract<ServiceEventPayload, { type: 'threadUpdated' }>>();
    const threads = new Threads(data, event => {
        if (event.type === 'threadUpdated' && event.sessionId === sessionId && !event.thread.run) finished(event);
    }, undefined, undefined, undefined, async () => ({ activeEngine: 'codex', customPaths: { codex: binary } }));
    t.after(async () => {
        await threads.shutdown();
        await fs.rm(workspace, { recursive: true, force: true });
        await fs.rm(data, { recursive: true, force: true });
    });
    const scope = { projectId: project.id, sessionId, runId };
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal((await threads.handle(project, {
        type: 'startTurn', ...scope, engineId: 'codex', endpoint: 'http://127.0.0.1:11434',
        model: 'default', mode: 'plan', prompt: 'Inspect the original target before changing anything',
        image: { name: 'target.png', mime_type: 'image/png', size: image.length, dataBase64: image.toString('base64') },
    })).status, 'thread');
    assert.equal((await threads.handle(project, {
        type: 'steerTurn', ...scope, itemId: randomUUID(), text: 'Include the replacement target too', mode: 'steer',
    })).status, 'thread');
    const { thread } = await completion;
    assert.equal(thread.messages.at(-1)?.status, 'complete');
    const prompts = (await fs.readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { prompt: string; image: string | null });
    assert.equal(prompts.length, 2);
    assert.match(prompts[1].prompt, /Inspect the original target before changing anything/);
    assert.match(prompts[1].prompt, /Include the replacement target too/);
    assert.equal(prompts[0].image, image.toString('base64'));
    assert.equal(prompts[1].image, prompts[0].image);
    assert.equal(thread.messages.filter(message => message.steered).length, 1);
});
