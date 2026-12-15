import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ProjectedProject } from '../shared/contracts';
import type { ServiceEventPayload, ThreadSnapshot } from '../shared/thread-contracts';
import { Threads } from '../host/threads';
import {
    commitFileMutation,
    executeNonEditTool,
    prepareFileMutation,
    ReadTracker,
    restoreFileMutation,
} from '../host/workspace-tools';

async function withTempWorkspace<T>(fn: (workspace: string, appData: string) => Promise<T>): Promise<T> {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-c1-host-'));
    const workspace = path.join(base, 'repo');
    const appData = path.join(base, 'appdata');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(appData, { recursive: true });
    try {
        return await fn(workspace, appData);
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
}

test('workspace-tools: read_file, list_files, glob_search, grep_search, edit_file, apply_patch, write_file, cliff guard & stale-read conflict', async () => {
    await withTempWorkspace(async (workspace, appData) => {
        const checkpointDir = path.join(appData, 'checkpoints.git');
        await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
        await fs.writeFile(path.join(workspace, 'src', 'hello.ts'), 'export const greeting = "hello";\nexport const count = 1;\n', 'utf8');
        await fs.writeFile(path.join(workspace, 'src', 'big.txt'), Array.from({ length: 40 }, (_, i) => `row-${i + 1}`).join('\n') + '\n', 'utf8');
        await fs.writeFile(path.join(workspace, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

        const tracker = new ReadTracker();
        const baseCtx = { workspaceRoot: workspace, appData, sessionId: 'sess-1', callId: 'c-1', readTracker: tracker };

        // read_file + binary refusal + batch
        const readRes = await executeNonEditTool('read_file', { path: 'src/hello.ts' }, baseCtx);
        assert.equal(readRes.isError, undefined);
        assert.ok(readRes.output.includes('export const greeting = "hello";'));

        const binRes = await executeNonEditTool('read_file', { path: 'bin.dat' }, baseCtx);
        assert.equal(binRes.isError, true);
        assert.match(binRes.output, /binary file/i);

        const batchRes = await executeNonEditTool('read_file', { files: [{ path: 'src/hello.ts' }, { path: 'src/big.txt', start_line: 1, max_lines: 5 }] }, baseCtx);
        assert.ok(batchRes.output.includes('row-5'));
        assert.ok(batchRes.output.includes('start_line=6'));

        // list_files, glob_search, grep_search
        const listRes = await executeNonEditTool('list_files', { max_depth: 2 }, baseCtx);
        assert.ok(listRes.output.includes('src/hello.ts'));

        const globRes = await executeNonEditTool('glob_search', { pattern: '*.ts' }, baseCtx);
        assert.ok(globRes.output.includes('src/hello.ts'));

        const grepRes = await executeNonEditTool('grep_search', { pattern: 'greeting', literal: true }, baseCtx);
        assert.ok(grepRes.output.includes('src/hello.ts'));

        // Stale-read detection: modify src/hello.ts externally after read_file
        await fs.writeFile(path.join(workspace, 'src', 'hello.ts'), 'export const greeting = "external";\nexport const count = 1;\n', 'utf8');
        await assert.rejects(
            () => prepareFileMutation(workspace, appData, 'edit_file', {
                path: 'src/hello.ts',
                edits: [{ old_text: 'count = 1', new_text: 'count = 2' }],
            }, tracker),
            /changed on disk since you last read it/i,
        );

        // Re-read refreshes tracker, then atomic multi-edit succeeds
        await executeNonEditTool('read_file', { path: 'src/hello.ts' }, baseCtx);
        const preparedEdit = await prepareFileMutation(workspace, appData, 'edit_file', {
            path: 'src/hello.ts',
            edits: [
                { old_text: 'greeting = "external"', new_text: 'greeting = "updated"' },
                { old_text: 'count = 1', new_text: 'count = 42' },
            ],
        }, tracker);
        const committedEdit = await commitFileMutation(workspace, checkpointDir, preparedEdit, tracker);
        assert.match(committedEdit.output, /Applied 2 replacement/);
        assert.equal(
            await fs.readFile(path.join(workspace, 'src', 'hello.ts'), 'utf8'),
            'export const greeting = "updated";\nexport const count = 42;\n',
        );

        // apply_patch creates a new file via empty SEARCH block, and restore deletes it cleanly
        const preparedCreate = await prepareFileMutation(workspace, appData, 'apply_patch', {
            path: 'src/created.ts',
            patch: '<<<<<<< SEARCH\n=======\nexport const fresh = true;\n>>>>>>> REPLACE',
        }, tracker);
        assert.equal(preparedCreate.created, true);
        const committedCreate = await commitFileMutation(workspace, checkpointDir, preparedCreate, tracker);
        assert.equal(await fs.readFile(path.join(workspace, 'src', 'created.ts'), 'utf8'), 'export const fresh = true;');
        const restoreNew = await restoreFileMutation(workspace, appData, checkpointDir, 'src/created.ts', committedCreate.checkpoint);
        assert.equal(restoreNew, 'restored');
        await assert.rejects(() => fs.stat(path.join(workspace, 'src', 'created.ts')));

        // write_file cliff guard blocks drastic shrink unless confirm_overwrite: true, and supports >32 KiB
        await assert.rejects(
            () => prepareFileMutation(workspace, appData, 'write_file', {
                path: 'src/big.txt',
                mode: 'overwrite',
                new_content: 'only one line\n',
            }, tracker),
            /refusing to overwrite/i,
        );
        const largeText = 'x'.repeat(45_000) + '\n';
        const preparedLarge = await prepareFileMutation(workspace, appData, 'write_file', {
            path: 'src/large.txt',
            mode: 'create',
            new_content: largeText,
        }, tracker);
        await commitFileMutation(workspace, checkpointDir, preparedLarge, tracker);
        assert.equal((await fs.readFile(path.join(workspace, 'src', 'large.txt'), 'utf8')).length, largeText.length);
    });
});

test('Threads: multi-tool turn, multi-action approval with session grant & deny-with-feedback, modes, background terminal, and steering', async () => {
    await withTempWorkspace(async (workspace, appData) => {
        await fs.writeFile(path.join(workspace, 'note.txt'), 'alpha\nbeta\n', 'utf8');

        const seenToolOutputs: string[] = [];
        const seenSteers: string[] = [];
        let reqCount = 0;

        const server = http.createServer(async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk as Buffer);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            reqCount++;

            const write = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
                res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
            const done = (text: string, usage?: { prompt_tokens: number; completion_tokens: number }) => {
                write({ content: text }, 'stop');
                if (usage) res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
                res.end('data: [DONE]\n\n');
            };

            res.writeHead(200, { 'content-type': 'text/event-stream' });
            const messages: Array<{ role: string; content?: string; tool_call_id?: string }> = body.messages ?? [];
            const last = messages.at(-1);

            if (last?.role === 'tool') {
                seenToolOutputs.push(String(last.content ?? ''));
            }

            const firstUser = messages.find((m) => m.role === 'user')?.content ?? '';
            const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';

            // Scenario 1: deny-with-feedback on terminal command, then succeed with session approval
            if (lastUser === 'run echo test') {
                if (last?.role === 'user') {
                    write({ reasoning_content: 'Planning to run echo command.' });
                    write({
                        tool_calls: [{
                            index: 0,
                            id: 'tc_cmd_1',
                            type: 'function',
                            function: { name: 'run_terminal_command', arguments: JSON.stringify({ command: 'echo first-run' }) },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                if (last?.tool_call_id === 'tc_cmd_1') {
                    // Model sees denial feedback and retries with requested text
                    write({
                        tool_calls: [{
                            index: 0,
                            id: 'tc_cmd_2',
                            type: 'function',
                            function: { name: 'run_terminal_command', arguments: JSON.stringify({ command: 'echo approved-text' }) },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                if (last?.tool_call_id === 'tc_cmd_2') {
                    // Second echo should now auto-run via session grant!
                    write({
                        tool_calls: [{
                            index: 0,
                            id: 'tc_cmd_3',
                            type: 'function',
                            function: { name: 'run_terminal_command', arguments: JSON.stringify({ command: 'echo second-auto' }) },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                done('All commands handled.', { prompt_tokens: 420, completion_tokens: 35 });
                return;
            }

            // Scenario 2: auto-edit mode edits file without prompting, then runs catastrophic command which is hard-refused
            if (lastUser === 'auto edit and bad cmd') {
                if (last?.role === 'user') {
                    write({
                        tool_calls: [{
                            index: 0,
                            id: 'tc_auto_edit',
                            type: 'function',
                            function: {
                                name: 'edit_file',
                                arguments: JSON.stringify({
                                    path: 'note.txt',
                                    edits: [{ old_text: 'alpha', new_text: 'ALPHA' }],
                                }),
                            },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                if (last?.tool_call_id === 'tc_auto_edit') {
                    write({
                        tool_calls: [{
                            index: 0,
                            id: 'tc_catastrophic',
                            type: 'function',
                            function: { name: 'run_terminal_command', arguments: JSON.stringify({ command: 'rm -rf /' }) },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                done('Auto-edit done and catastrophic blocked.');
                return;
            }

            // Scenario 3: mid-turn steer after a slow tool call
            if (firstUser === 'slow tool then steer' || lastUser === 'steered instruction') {
                if (last?.role === 'user' && last.content === 'slow tool then steer') {
                    write({
                        tool_calls: [{
                            index: 0,
                            id: 'tc_sleep',
                            type: 'function',
                            function: { name: 'run_terminal_command', arguments: JSON.stringify({ command: 'node -e "setTimeout(()=>console.log(\'slept\'),150)"' }) },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                if (last?.role === 'user' && last.content === 'steered instruction') {
                    seenSteers.push(last.content);
                    done('Received steered instruction.');
                    return;
                }
                done('Finished without steer.');
                return;
            }

            done(`Echo: ${lastUser}`);
        });

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;
        const endpoint = `http://127.0.0.1:${port}/v1`;

        const events: ServiceEventPayload[] = [];
        const threads = new Threads(appData, (ev) => events.push(ev));
        const project: ProjectedProject = {
            id: randomUUID(),
            name: 'repo',
            path: workspace,
        };

        const waitForSnapshot = async (
            sessionId: string,
            predicate: (snap: ThreadSnapshot) => boolean,
            timeoutMs = 8000,
        ): Promise<ThreadSnapshot> => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const reply = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId });
                if (reply.status === 'thread' && predicate(reply.thread)) return reply.thread;
                await new Promise((r) => setTimeout(r, 25));
            }
            throw new Error('Timed out waiting for thread snapshot condition');
        };

        try {
            // 1. Test Ask mode: deny with feedback -> retry -> allow for session -> auto-run 2nd echo
            const run1Id = randomUUID();
            const start1 = await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId: null,
                runId: run1Id,
                endpoint,
                model: 'fixture',
                mode: 'ask',
                prompt: 'run echo test',
            });
            assert.equal(start1.status, 'thread');
            const sessionId = start1.thread.sessionId!;

            const pending1 = await waitForSnapshot(sessionId, (t) => Boolean(t.run?.pendingApproval));
            const batch1 = pending1.run!.pendingApproval!;
            assert.equal(batch1.approvals[0].toolName, 'run_terminal_command');
            assert.equal(batch1.approvals[0].sessionKind, 'cmd:echo');

            // Deny with feedback!
            await threads.handle(project, {
                type: 'decideApproval',
                projectId: project.id,
                sessionId,
                runId: run1Id,
                approvalId: batch1.approvalId,
                decisions: { [batch1.approvals[0].toolCallId]: false },
                feedback: 'Use approved-text instead',
            });

            // Wait for 2nd approval prompt and approve WITH sessionApprove=true
            const pending2 = await waitForSnapshot(
                sessionId,
                (t) => Boolean(t.run?.pendingApproval && t.run.pendingApproval.approvalId !== batch1.approvalId),
            );
            const batch2 = pending2.run!.pendingApproval!;
            await threads.handle(project, {
                type: 'decideApproval',
                projectId: project.id,
                sessionId,
                runId: run1Id,
                approvalId: batch2.approvalId,
                decisions: { [batch2.approvals[0].toolCallId]: true },
                sessionApprove: true,
            });

            // 3rd echo call should auto-run without another approval!
            const done1 = await waitForSnapshot(sessionId, (t) => t.run === null);
            assert.equal(done1.messages.at(-1)?.content, 'All commands handled.');
            assert.ok(done1.sessionGrants?.includes('cmd:echo'));
            assert.ok(seenToolOutputs.some((out) => out.includes('User feedback: Use approved-text instead')));
            assert.ok(seenToolOutputs.some((out) => out.includes('second-auto')));
            // Verify thinking + tool steps + usage persisted!
            const assistantMsg = done1.messages.at(-1)!;
            assert.ok(assistantMsg.steps?.some((s) => s.kind === 'thinking' && s.text.includes('Planning')));
            assert.ok(assistantMsg.steps?.some((s) => s.kind === 'toolCall' && s.tool === 'run_terminal_command'));
            assert.equal(assistantMsg.usage?.inputTokens, 420);

            // Revoke session grant
            const revoked = await threads.handle(project, {
                type: 'revokeSessionGrant',
                projectId: project.id,
                sessionId,
                kind: 'cmd:echo',
            });
            assert.equal(revoked.status, 'thread');
            assert.ok(!revoked.thread.sessionGrants?.includes('cmd:echo'));

            // 2. Test auto-edit mode + catastrophic command hard block + edit restore
            const run2Id = randomUUID();
            await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId,
                runId: run2Id,
                endpoint,
                model: 'fixture',
                mode: 'auto-edit',
                prompt: 'auto edit and bad cmd',
            });
            const done2 = await waitForSnapshot(sessionId, (t) => t.run === null);
            assert.equal(done2.messages.at(-1)?.content, 'Auto-edit done and catastrophic blocked.');
            assert.equal(await fs.readFile(path.join(workspace, 'note.txt'), 'utf8'), 'ALPHA\nbeta\n');
            assert.ok(seenToolOutputs.some((out) => /irreversible system destruction/i.test(out)));

            // Restore the applied edit!
            const appliedEdit = done2.messages.at(-1)?.edits?.[0];
            assert.ok(appliedEdit && appliedEdit.state === 'applied');
            const restored = await threads.handle(project, {
                type: 'restoreEdit',
                projectId: project.id,
                sessionId,
                runId: run2Id,
                editId: appliedEdit.id,
            });
            assert.equal(restored.status, 'thread');
            assert.equal(await fs.readFile(path.join(workspace, 'note.txt'), 'utf8'), 'alpha\nbeta\n');

            // 3. Test full mode + mid-turn steering!
            const createdNav = await threads.navigate(project, { type: 'newThread', projectId: project.id });
            assert.ok('sessionId' in createdNav);
            const steerSessionId = createdNav.sessionId;
            const run3Id = randomUUID();
            await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId: steerSessionId,
                runId: run3Id,
                endpoint,
                model: 'fixture',
                mode: 'full',
                prompt: 'slow tool then steer',
            });
            await waitForSnapshot(steerSessionId, (t) => Boolean(t.run?.steps?.some((s) => s.tool === 'run_terminal_command')));
            await threads.handle(project, {
                type: 'steerTurn',
                projectId: project.id,
                sessionId: steerSessionId,
                runId: run3Id,
                itemId: 'steer-1',
                text: 'steered instruction',
                mode: 'steer',
            });
            const done3 = await waitForSnapshot(steerSessionId, (t) => t.run === null);
            assert.deepEqual(seenSteers, ['steered instruction']);
            assert.equal(done3.messages.at(-1)?.content, 'Received steered instruction.');
            const correction = done3.messages.find(message => message.steered && message.content === 'steered instruction');
            assert.equal(correction?.steerAfter?.runId, run3Id);
            assert.ok(correction?.steerAfter?.stepId);
            assert.ok(reqCount >= 6);
        } finally {
            await threads.shutdown();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});

test('workspace-tools: edit_file aliases, replace_all, trailing-whitespace fallback, diagnostics, read_file dir error, and grep long-line preview', async () => {
    await withTempWorkspace(async (workspace, appData) => {
        const checkpointDir = path.join(appData, 'checkpoints.git');
        await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
        await fs.writeFile(
            path.join(workspace, 'src', 'sample.ts'),
            'const foo = 1;  \nconst bar = foo + 1;\nconst baz = foo + 2;\n',
            'utf8',
        );
        const longLine = `${'a'.repeat(340)}NEEDLE_IN_LONG_LINE${'b'.repeat(60)}\n`;
        await fs.writeFile(path.join(workspace, 'src', 'long.txt'), longLine, 'utf8');

        const tracker = new ReadTracker();
        const baseCtx = { workspaceRoot: workspace, appData, sessionId: 'sess-e2', callId: 'c-e2', readTracker: tracker };

        // read_file on a directory returns a clear directory hint
        const dirRes = await executeNonEditTool('read_file', { path: 'src' }, baseCtx);
        assert.equal(dirRes.isError, true);
        assert.match(dirRes.output, /directory.*list_files/i);

        // grep_search on a >300 char line includes preview instead of [Omitted long matching line]
        const grepLong = await executeNonEditTool('grep_search', { pattern: 'NEEDLE_IN_LONG_LINE', literal: true }, baseCtx);
        assert.equal(grepLong.isError, undefined);
        assert.ok(!grepLong.output.includes('Omitted long matching line'));

        // edit_file trailing-whitespace fallback matches uniquely even when a line has trailing spaces
        const prepTrim = await prepareFileMutation(workspace, appData, 'edit_file', {
            path: 'src/sample.ts',
            old_text: 'const foo = 1;\nconst bar = foo + 1;',
            new_text: 'const foo = 10;\nconst bar = foo + 1;',
        }, tracker);
        await commitFileMutation(workspace, checkpointDir, prepTrim, tracker);
        assert.match(await fs.readFile(path.join(workspace, 'src', 'sample.ts'), 'utf8'), /^const foo = 10;\nconst bar = foo \+ 1;\n/);

        // edit_file ambiguous match reports exact line numbers & replace_all hint
        await assert.rejects(
            () => prepareFileMutation(workspace, appData, 'edit_file', {
                path: 'src/sample.ts',
                edits: [{ old_text: 'foo', new_text: 'qux' }],
            }, tracker),
            /matched 3 times.*lines 1, 2, 3.*replace_all: true/i,
        );

        // edit_file with replace_all replaces every occurrence cleanly
        const prepAll = await prepareFileMutation(workspace, appData, 'edit_file', {
            path: 'src/sample.ts',
            edits: [{ old_string: 'foo', new_string: 'qux', replace_all: true }],
        }, tracker);
        const committedAll = await commitFileMutation(workspace, checkpointDir, prepAll, tracker);
        assert.match(committedAll.output, /Applied 3 replacement/);
        assert.equal(
            await fs.readFile(path.join(workspace, 'src', 'sample.ts'), 'utf8'),
            'const qux = 10;\nconst bar = qux + 1;\nconst baz = qux + 2;\n',
        );

        // edit_file non-match reports edit index + closest line hint
        await assert.rejects(
            () => prepareFileMutation(workspace, appData, 'edit_file', {
                path: 'src/sample.ts',
                edits: [
                    { old_text: 'const qux = 10;', new_text: 'const qux = 11;' },
                    { old_text: 'const bar = qux + 999;', new_text: 'const bar = qux + 2;' },
                ],
            }, tracker),
            /Edit #2 of 2:.*Closest line \(2\)/i,
        );
    });
});

test('Threads: multi-chunk thinking does not duplicate quadratically, provider switch preserves memory, and stopped turns keep completed work', async () => {
    await withTempWorkspace(async (workspace, appData) => {
        await fs.writeFile(path.join(workspace, 'memo.txt'), 'secret-token-42\n', 'utf8');
        const seenBodiesA: Array<Array<{ role: string; content?: unknown }>> = [];
        const seenBodiesB: Array<Array<{ role: string; content?: unknown }>> = [];

        const makeServer = (sink: typeof seenBodiesA) => http.createServer(async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk as Buffer);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            sink.push(body.messages ?? []);
            if (body.messages.at(-1)?.content === 'remember this failed request') {
                res.writeHead(400, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'fixture rejected request' } }));
                return;
            }
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            const write = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
                res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
            const messages: Array<{ role: string; content?: string; tool_call_id?: string }> = body.messages ?? [];
            const last = messages.at(-1);
            const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';

            if (lastUser === 'think in chunks') {
                write({ reasoning_content: 'Step 1. ' });
                write({ reasoning_content: 'Step 2. ' });
                write({ reasoning_content: 'Step 3.' });
                write({ content: 'Thought cleanly.' }, 'stop');
                res.end('data: [DONE]\n\n');
                return;
            }
            if (lastUser === 'read then sleep') {
                if (last?.role === 'user') {
                    write({
                        tool_calls: [{
                            index: 0,
                            id: 'tc_read_memo',
                            type: 'function',
                            function: { name: 'read_file', arguments: JSON.stringify({ path: 'memo.txt' }) },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                if (last?.tool_call_id === 'tc_read_memo') {
                    write({
                        tool_calls: [{
                            index: 0,
                            id: 'tc_long_wait',
                            type: 'function',
                            function: { name: 'run_terminal_command', arguments: JSON.stringify({ command: 'node -e "setTimeout(()=>console.log(\'done\'), 8000)"' }) },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
            }
            write({ content: `Seen ${messages.length} messages.` }, 'stop');
            res.end('data: [DONE]\n\n');
        });

        const serverA = makeServer(seenBodiesA);
        const serverB = makeServer(seenBodiesB);
        await new Promise<void>((resolve) => serverA.listen(0, '127.0.0.1', resolve));
        await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
        const endpointA = `http://127.0.0.1:${(serverA.address() as { port: number }).port}/v1`;
        const endpointB = `http://127.0.0.1:${(serverB.address() as { port: number }).port}/v1`;

        const threads = new Threads(appData);
        const project: ProjectedProject = { id: randomUUID(), name: 'repo', path: workspace };
        const waitForSnapshot = async (sessionId: string, predicate: (snap: ThreadSnapshot) => boolean, timeoutMs = 8000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const reply = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId });
                if (reply.status === 'thread' && predicate(reply.thread)) return reply.thread;
                await new Promise((r) => setTimeout(r, 25));
            }
            throw new Error('Timed out waiting for thread snapshot');
        };

        try {
            // 1. Multi-chunk thinking must produce exact concatenated text without quadratic duplication
            const start1 = await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId: null,
                runId: randomUUID(),
                endpoint: endpointA,
                model: 'model-a',
                mode: 'full',
                prompt: 'think in chunks',
            });
            assert.equal(start1.status, 'thread');
            const sessionId = start1.thread.sessionId!;
            const done1 = await waitForSnapshot(sessionId, (t) => t.run === null);
            const thinkStep = done1.messages.at(-1)?.steps?.find((s) => s.kind === 'thinking');
            assert.equal(thinkStep?.text, 'Step 1. Step 2. Step 3.');

            // 2. Switching to a different provider endpoint on Xratu native engine preserves conversation history
            await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId,
                runId: randomUUID(),
                endpoint: endpointB,
                model: 'model-b',
                mode: 'full',
                prompt: 'remember turn 1?',
            });
            await waitForSnapshot(sessionId, (t) => t.run === null && t.messages.length >= 4);
            const sentToB = seenBodiesB.at(-1) ?? [];
            assert.ok(
                sentToB.some((m) => m.role === 'assistant' && m.content === 'Thought cleanly.'),
                'switching providers on Xratu native engine must preserve prior assistant history',
            );

            // 3. Stopping a turn mid-way after read_file preserves the completed read_file in localHistory
            const stopRunId = randomUUID();
            await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId,
                runId: stopRunId,
                endpoint: endpointB,
                model: 'model-b',
                mode: 'full',
                prompt: 'read then sleep',
            });
            await waitForSnapshot(sessionId, (t) => Boolean(t.run?.steps?.some((s) => s.tool === 'run_terminal_command')));
            await threads.handle(project, {
                type: 'stopTurn',
                projectId: project.id,
                sessionId,
                runId: stopRunId,
            });
            await waitForSnapshot(sessionId, (t) => t.run === null);

            await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId,
                runId: randomUUID(),
                endpoint: endpointB,
                model: 'model-b',
                mode: 'full',
                prompt: 'what did memo.txt contain?',
            });
            await waitForSnapshot(sessionId, (t) => t.run === null && t.messages.length >= 8);
            const afterStopSent = seenBodiesB.at(-1) ?? [];
            assert.ok(
                afterStopSent.some((m) => m.role === 'tool' && String(m.content ?? '').includes('secret-token-42')),
                'stopped turn must preserve completed tool outputs in localHistory for the next turn',
            );
            for (const prompt of ['remember this failed request', 'remember this failed request', 'now continue']) {
                const reply = await threads.handle(project, {
                    type: 'startTurn', projectId: project.id, sessionId, runId: randomUUID(),
                    endpoint: endpointB, model: 'model-b', mode: 'full', prompt,
                });
                assert.equal(reply.status, 'thread');
                const done = await waitForSnapshot(sessionId, t => !t.run);
                if (prompt.startsWith('remember')) assert.equal(done.messages.at(-1)?.status, 'failed');
            }
            // Identical retry of the failed prompt must not duplicate it in the wire messages.
            assert.equal(seenBodiesB.at(-2)?.at(-1)?.content, 'remember this failed request');
            assert.ok(seenBodiesB.at(-1)?.some(m => m.role === 'user' && String(m.content).includes('remember this failed request')));
        } finally {
            await threads.shutdown();
            await new Promise<void>((resolve) => serverA.close(() => resolve()));
            await new Promise<void>((resolve) => serverB.close(() => resolve()));
        }
    });
});
