import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EcosystemManager } from '../host/ecosystem-manager';
import { Threads } from '../host/threads';
import type { ProjectedProject } from '../shared/contracts';

function gitInitCommit(dir: string) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@xratu.dev'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Xratu Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function startMockProvider(handler: (body: Record<string, unknown>, res: http.ServerResponse) => void) {
    return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
        const server = http.createServer((req, res) => {
            let raw = '';
            req.on('data', (chunk) => { raw += chunk; });
            req.on('end', () => {
                let parsed: Record<string, unknown> = {};
                try { parsed = JSON.parse(raw); } catch { /* ignore */ }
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

function sendSseReply(res: http.ServerResponse, text: string) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'c1', model: 'mock-model', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'c1', model: 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 12 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
}

function sendSseToolCall(res: http.ServerResponse, callId: string, name: string, args: Record<string, unknown>) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({
        id: 'tc1',
        model: 'mock-model',
        choices: [{
            index: 0,
            delta: {
                role: 'assistant',
                tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
            },
            finish_reason: null,
        }],
    })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'tc1', model: 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
}

test('Slash commands host: sideChat forks concurrently while parent streams, hides from sidebar until promoted, and rewind restores files', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-slash-host-'));
    const appData = path.join(tmp, 'appdata');
    const repo = path.join(tmp, 'repo');
    await fs.mkdir(path.join(repo, '.xratu', 'commands'), { recursive: true });
    await fs.mkdir(appData, { recursive: true });
    await fs.writeFile(path.join(appData, 'mcp.json'), '{"mcpServers":{}}');
    await fs.writeFile(path.join(repo, 'app.ts'), 'export const version = 1;\n');
    await fs.writeFile(
        path.join(repo, '.xratu', 'commands', 'release.md'),
        '---\naliases: [انتشار]\ndescription: Release workflow\n---\nRelease $ARGUMENTS',
    );
    gitInitCommit(repo);

    const slowParent: { release: (() => void) | null } = { release: null };
    let lastCompactionPrompt = '';
    let editCalled = false;

    const provider = await startMockProvider((body, res) => {
        const msgs = Array.isArray(body.messages) ? body.messages as Array<{ role?: string; content?: unknown }> : [];
        const textOf = (c: unknown) => typeof c === 'string' ? c : JSON.stringify(c ?? '');
        const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
        const userText = textOf(lastUser?.content);

        // Non-streaming compaction summary call
        if (body.stream === false) {
            lastCompactionPrompt = userText;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                choices: [{ message: { role: 'assistant', content: '## Goal\nFocused auth summary\n## State\n- Done: ok\n## Next\n- Continue\n## Files\n- app.ts' } }],
            }));
            return;
        }

        if (userText.includes('SLOW_PARENT_TASK')) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ id: 'slow', model: 'mock-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'Working...' }, finish_reason: null }] })}\n\n`);
            slowParent.release = () => {
                res.write(`data: ${JSON.stringify({ id: 'slow', model: 'mock-model', choices: [{ index: 0, delta: { content: ' done.' }, finish_reason: 'stop' }] })}\n\n`);
                res.write('data: [DONE]\n\n');
                res.end();
            };
            return;
        }

        if (userText.includes('BUMP_VERSION')) {
            const hasToolResult = msgs.some((m) => m.role === 'tool');
            if (!hasToolResult && !editCalled) {
                editCalled = true;
                sendSseToolCall(res, 'call_edit_1', 'write_file', {
                    path: 'app.ts',
                    content: 'export const version = 2;\n',
                });
                return;
            }
            sendSseReply(res, 'Updated app.ts to version 2.');
            return;
        }

        sendSseReply(res, `Side answer for: ${userText.slice(0, 60)}`);
    });

    const ecosystem = new EcosystemManager(appData);
    const project: ProjectedProject = {
        id: '33333333-3333-4333-8333-333333333333',
        name: 'SlashRepo',
        path: repo,
    };
    const threads = new Threads(appData, () => undefined, undefined, ecosystem);

    try {
        // 1. Custom + engine slash command discovery
        const slashReply = ecosystem.listSlashCommands({ workspaceRoot: repo, activeEngine: 'claude' });
        assert.equal(slashReply.status, 'slashCommandsState');
        assert.ok(slashReply.commands.some((c) => c.name === 'release' && c.aliases?.includes('انتشار')));
        assert.ok(slashReply.commands.some((c) => c.name === 'pr-comments' && c.source === 'engine-claude'));

        // 2. Run Turn 1 modifying app.ts so shadow-Git checkpoint exists
        const created = await threads.navigate(project, { type: 'newThread', projectId: project.id });
        assert.ok('sessionId' in created);
        const parentId = created.sessionId;

        const t1 = await threads.handle(project, {
            type: 'startTurn',
            projectId: project.id,
            sessionId: parentId,
            runId: '44444444-4444-4444-8444-444444444444',
            endpoint: provider.url,
            model: 'mock-model',
            mode: 'full',
            prompt: 'BUMP_VERSION please',
        });
        assert.equal(t1.status, 'thread');
        for (let i = 0; i < 80; i++) {
            const read = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId: parentId });
            if (read.status === 'thread' && !read.thread.run) break;
            await new Promise((r) => setTimeout(r, 40));
        }
        assert.equal(await fs.readFile(path.join(repo, 'app.ts'), 'utf8'), 'export const version = 2;\n');

        // 3. Start a second slow turn on parent (active writer!), then fork a `/btw` / `/راستی` side chat CONCURRENTLY!
        const t2 = await threads.handle(project, {
            type: 'startTurn',
            projectId: project.id,
            sessionId: parentId,
            runId: '55555555-5555-4555-8555-555555555555',
            endpoint: provider.url,
            model: 'mock-model',
            mode: 'full',
            prompt: 'SLOW_PARENT_TASK',
        });
        assert.equal(t2.status, 'thread');
        await new Promise((r) => setTimeout(r, 80));

        // Ordinary fork rejects while busy, but sideChat fork succeeds immediately!
        const normalFork = await threads.forkThread(project, { projectId: project.id, sessionId: parentId });
        assert.ok('status' in normalFork && normalFork.status === 'error' && normalFork.code === 'turnBusy');

        const sideFork = await threads.forkThread(project, {
            projectId: project.id,
            sessionId: parentId,
            sideChat: true,
            title: 'این چجوری میشه؟',
        });
        assert.ok('sideChat' in sideFork && sideFork.sideChat === true);
        const sideId = sideFork.sessionId;

        // Run a concurrent read-only (`plan`) question in the side chat WHILE parent is still streaming!
        const sideTurn = await threads.handle(project, {
            type: 'startTurn',
            projectId: project.id,
            sessionId: sideId,
            runId: '66666666-6666-4666-8666-666666666666',
            endpoint: provider.url,
            model: 'mock-model',
            mode: 'plan',
            prompt: 'این چجوری میشه؟',
        });
        assert.equal(sideTurn.status, 'thread');
        for (let i = 0; i < 80; i++) {
            const read = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId: sideId });
            if (read.status === 'thread' && !read.thread.run) {
                assert.match(read.thread.messages.at(-1)?.content ?? '', /Side answer/);
                break;
            }
            await new Promise((r) => setTimeout(r, 40));
        }

        // Release parent turn and wait for settle
        slowParent.release?.();
        for (let i = 0; i < 80; i++) {
            const read = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId: parentId });
            if (read.status === 'thread' && !read.thread.run) break;
            await new Promise((r) => setTimeout(r, 40));
        }

        // Side chat is hidden from main listThreads until promoted
        const beforePromote = await threads.navigate(project, { type: 'listThreads', projectId: project.id, offset: 0 });
        assert.ok('status' in beforePromote && beforePromote.status === 'threads');
        assert.equal(beforePromote.sessions.some((s) => s.id === sideId), false, 'Side chat hidden from sidebar');

        await threads.organizeThread(project, { projectId: project.id, sessionId: sideId, action: 'promote' });
        const afterPromote = await threads.navigate(project, { type: 'listThreads', projectId: project.id, offset: 0 });
        assert.ok('status' in afterPromote && afterPromote.status === 'threads');
        assert.equal(afterPromote.sessions.some((s) => s.id === sideId), true, 'Promoted side chat appears in sidebar');

        // 4. Focused compaction (`/compact keep auth details`) passes focus to summarizer
        const compacted = await threads.handle(project, {
            type: 'compactThread',
            projectId: project.id,
            sessionId: parentId,
            endpoint: provider.url,
            model: 'mock-model',
            focus: 'keep auth details',
        });
        assert.equal(compacted.status, 'thread');
        assert.match(lastCompactionPrompt, /keep auth details/);

        // 5. Rewind 2 turns -> drops both turns and restores app.ts back to version 1!
        const rewound = await threads.handle(project, {
            type: 'rewindThread',
            projectId: project.id,
            sessionId: parentId,
            turns: 2,
            restoreFiles: true,
        });
        assert.equal(rewound.status, 'threadRewound');
        assert.equal(rewound.removedTurns, 2);
        assert.equal(rewound.restoredFiles, 1);
        assert.deepEqual(rewound.conflicts, []);
        assert.equal(rewound.thread.messages.length, 0);
        assert.equal(await fs.readFile(path.join(repo, 'app.ts'), 'utf8'), 'export const version = 1;\n');
    } finally {
        await threads.shutdown();
        await provider.close();
        await fs.rm(tmp, { recursive: true, force: true });
    }
});
