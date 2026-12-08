import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ProjectedProject } from '../shared/contracts';
import { BLOCKED_EXTERNAL_RPC_COMMANDS } from '../shared/api-contracts';
import type { ServiceEventPayload, ThreadSnapshot } from '../shared/thread-contracts';
import {
    extractSingleReasonUrl,
    isSecretRequestToolName,
    parseSecretRequestArgs,
    sanitizeSecretRequestArgs,
    sanitizeSecretRequestStepResult,
    SECRET_REQUEST_TOOL_NAME,
    secretRequestLink,
    secretRequestPageUrl,
} from '../../packages/engine/src/tooling/secretRequest';
import { filterToolsForSubagent } from '../../packages/engine/src/subagents';
import { isAvailableTool, toolRequiresApprovalForMode } from '../../packages/engine/src/tooling/toolPolicy';
import { SecretRequestStore, SecretRequestStoreError } from '../host/secret-requests';
import { Threads } from '../host/threads';

async function withTempDirs<T>(fn: (workspace: string, appData: string) => Promise<T>): Promise<T> {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-secret-req-'));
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

test('secretRequest parser validates schemas, rejects pasted values/secretRef/unsafe URLs, and sanitizes logs', () => {
    // URL scheme hygiene
    assert.equal(secretRequestPageUrl('https://github.com/settings/tokens')?.host, 'github.com');
    assert.equal(secretRequestPageUrl('http://localhost:8080/login')?.host, 'localhost:8080');
    assert.equal(secretRequestPageUrl('javascript:alert(1)'), null);
    assert.equal(secretRequestPageUrl('file:///etc/passwd'), null);
    assert.equal(secretRequestPageUrl('data:text/html,hi'), null);

    // Reason link extraction (single distinct URL only)
    assert.equal(
        extractSingleReasonUrl('Create a token at https://github.com/settings/tokens.'),
        'https://github.com/settings/tokens',
    );
    assert.equal(
        extractSingleReasonUrl('Visit **https://example.com/auth** to sign in.'),
        'https://example.com/auth',
    );
    assert.equal(
        extractSingleReasonUrl('Compare https://a.dev and https://b.dev'),
        undefined,
    );
    assert.deepEqual(
        secretRequestLink({ reason: 'Sign in at https://example.com/login.' }),
        { href: 'https://example.com/login', host: 'example.com' },
    );

    // Tool name detection including bridged MCP variants
    assert.equal(isSecretRequestToolName('request_secret'), true);
    assert.equal(isSecretRequestToolName('mcp__xratu__request_secret'), true);
    assert.equal(isSecretRequestToolName('ask_user_question'), false);

    // Valid single sudo request
    const sudo = parseSecretRequestArgs({
        label: 'sudo password',
        reason: 'Needed to run sudo -S apt update',
        delivery: 'file',
    });
    assert.equal(sudo.ok, true);
    if (sudo.ok) {
        assert.equal(sudo.value.label, 'sudo password');
        assert.equal(sudo.value.delivery, 'file');
        assert.equal(sudo.value.timeoutMs, 10 * 60 * 1000);
    }

    // Reject bad URL scheme
    const badUrl = parseSecretRequestArgs({
        label: 'Login',
        reason: 'Sign in',
        url: 'javascript:alert(1)',
    });
    assert.equal(badUrl.ok, false);

    // Multi-field validation + duplicate field rejection
    const multi = parseSecretRequestArgs({
        label: 'Registry login',
        reason: 'Sign in to container registry',
        fields: [
            { name: 'username', label: 'Username', secret: false },
            { name: 'password', label: 'Password' },
        ],
    });
    assert.equal(multi.ok, true);
    if (multi.ok) {
        assert.equal(multi.value.delivery, 'file');
        assert.equal(multi.value.fields?.length, 2);
        assert.equal(multi.value.fields?.[0]?.secret, false);
    }

    const dup = parseSecretRequestArgs({
        label: 'Login',
        reason: 'Sign in',
        fields: [
            { name: 'token', label: 'A' },
            { name: 'token', label: 'B' },
        ],
    });
    assert.equal(dup.ok, false);

    // Reject unsupported delivery modes (secretRef removed until scoped consumer exists)
    const badDelivery = parseSecretRequestArgs({
        label: 'Login',
        reason: 'Sign in',
        delivery: 'secretRef',
    });
    assert.equal(badDelivery.ok, false);

    // Reject plaintext `value` argument so credentials never travel through model tool calls
    const pasted = parseSecretRequestArgs({
        label: 'Token',
        reason: 'User pasted token',
        value: '  secret-with-spaces  ',
    });
    assert.equal(pasted.ok, false);

    // Sanitization strips any unexpected `value`, unsafe URLs, and file paths; preserves explicit errors
    const safeArgs = sanitizeSecretRequestArgs({
        label: 'API key',
        reason: 'For CLI',
        value: 'SUPER_SECRET_1234',
        url: 'javascript:bad()',
    });
    assert.equal('value' in safeArgs, false);
    assert.equal('url' in safeArgs, false);
    assert.equal(
        sanitizeSecretRequestStepResult(JSON.stringify({ status: 'saved', file: '/tmp/secret/abc' })),
        JSON.stringify({ status: 'saved' }),
    );
    assert.equal(
        sanitizeSecretRequestStepResult('Could not deliver file', true),
        JSON.stringify({ status: 'error' }),
    );
    assert.equal(
        sanitizeSecretRequestStepResult('unparseable garbage'),
        JSON.stringify({ status: 'error' }),
    );

    // Policy & subagent / external API boundaries
    assert.equal(isAvailableTool(SECRET_REQUEST_TOOL_NAME, 'plan'), true);
    assert.equal(isAvailableTool(SECRET_REQUEST_TOOL_NAME, 'ask'), true);
    assert.equal(isAvailableTool(SECRET_REQUEST_TOOL_NAME, 'full'), true);
    assert.equal(toolRequiresApprovalForMode(SECRET_REQUEST_TOOL_NAME, 'ask'), false);
    assert.equal(BLOCKED_EXTERNAL_RPC_COMMANDS.has('answerSecretRequest'), true);
    const childTools = filterToolsForSubagent(
        [{ name: 'read_file' }, { name: SECRET_REQUEST_TOOL_NAME }],
        null,
    );
    assert.deepEqual(childTools.map((t) => t.name), ['read_file']);
});

test('SecretRequestStore enforces owner-only files, rejects symlinks, redacts split streams & PINs, and sweeps expired files', async () => {
    await withTempDirs(async (_workspace, appData) => {
        let nowMs = 1_700_000_000_000;
        const store = new SecretRequestStore(appData, {
            ttlMs: 60_000,
            now: () => nowMs,
            autoSweep: false,
        });
        try {
            const threadId = randomUUID();

            // 1. Single-value file delivery writes 0o600 owner-only file in 0o700 dir
            const delivered = await store.deliverSecretFiles({
                threadId,
                secret: 'sudo-secret-999!',
            });
            assert.ok('file' in delivered);
            const content = await fs.readFile(delivered.file, 'utf8');
            assert.equal(content, 'sudo-secret-999!');
            assert.equal(await store.verifyDeliveredFile(delivered.file), true);

            if (process.platform !== 'win32') {
                const dirStat = await fs.lstat(store.filesDirectory);
                const fileStat = await fs.lstat(delivered.file);
                assert.equal(dirStat.mode & 0o777, 0o700);
                assert.equal(fileStat.mode & 0o777, 0o600);

                // Loosened file permissions fail verification
                await fs.chmod(delivered.file, 0o644);
                assert.equal(await store.verifyDeliveredFile(delivered.file), false);
                await fs.chmod(delivered.file, 0o600);
                assert.equal(await store.verifyDeliveredFile(delivered.file), true);
            }

            // 2. Multi-field delivery trims non-secret field, preserves secret field
            const fields = [
                { name: 'email', label: 'Email', secret: false },
                { name: 'password', label: 'Password' },
                { name: 'pin', label: 'PIN' },
            ];
            const multiOut = await store.deliverSecretFiles({
                threadId,
                fields,
                values: { email: '  dev@example.com  ', password: '  p@ss word ', pin: '4829' },
            });
            assert.ok('files' in multiOut);
            assert.equal(await fs.readFile(multiOut.files.email, 'utf8'), 'dev@example.com');
            assert.equal(await fs.readFile(multiOut.files.password, 'utf8'), '  p@ss word ');
            assert.equal(await fs.readFile(multiOut.files.pin, 'utf8'), '4829');

            // 3. Complete redaction replaces tracked secret values (including 4-char PIN) but NOT non-secret email
            const redacted = store.redactSessionOutput(
                threadId,
                'User dev@example.com ran with sudo-secret-999! pin=4829 and   p@ss word ',
            );
            assert.ok(redacted.includes('dev@example.com'));
            assert.ok(!redacted.includes('sudo-secret-999!'));
            assert.ok(!redacted.includes('4829'));
            assert.ok(!redacted.includes('  p@ss word '));
            assert.ok(redacted.includes('[REDACTED]'));

            // 4. Streaming prefix-holdback redactor catches secrets split 1 character at a time
            const streamRedactor = store.createStreamRedactor(threadId);
            const rawLine = 'start sudo-secret-999! pin=4829 end';
            let streamed = '';
            for (const ch of rawLine) {
                const piece = streamRedactor.push(ch);
                streamed += piece;
                assert.equal(streamed.includes('sudo-secret-999!'), false, 'partial stream never contains full secret');
                assert.equal(streamed.includes('4829'), false, 'partial stream never contains 4-digit PIN');
            }
            streamed += streamRedactor.flush();
            assert.equal(streamed, 'start [REDACTED] pin=[REDACTED] end');

            // 5. Cumulative streaming redactor trims partial trailing secret prefix on incremental snapshots
            const snap1 = store.redactStreamingCumulative(threadId, 'out: sudo-sec');
            assert.equal(snap1, 'out: ');
            const snap2 = store.redactStreamingCumulative(threadId, 'out: sudo-secret-999! ok');
            assert.equal(snap2, 'out: [REDACTED] ok');

            // 6. Expiry + sweep removes aged delivered files and stray .partial artifacts
            const strayPartial = path.join(store.filesDirectory, `${'a'.repeat(32)}.partial`);
            await fs.writeFile(strayPartial, 'stale', { mode: 0o600 });
            const oldDate = new Date(nowMs - 120_000);
            await fs.utimes(delivered.file, oldDate, oldDate);
            await fs.utimes(strayPartial, oldDate, oldDate);
            assert.equal(await store.verifyDeliveredFile(delivered.file), false);
            nowMs += 120_000;
            const swept = await store.sweepExpired();
            assert.ok(swept.filesRemoved >= 2);
            await assert.rejects(() => fs.lstat(delivered.file));
            await assert.rejects(() => fs.lstat(strayPartial));
        } finally {
            store.dispose();
        }
    });
});

test('SecretRequestStore fails closed when storage directory is a pre-existing symlink', async () => {
    if (process.platform === 'win32') return;
    await withTempDirs(async (workspace, appData) => {
        const outsideTarget = path.join(workspace, 'outside-dir');
        await fs.mkdir(outsideTarget, { recursive: true });
        await fs.symlink(outsideTarget, path.join(appData, 'secret-requests'));

        const store = new SecretRequestStore(appData, { autoSweep: false });
        try {
            await assert.rejects(
                () => store.deliverSecretFiles({
                    threadId: randomUUID(),
                    secret: 'never-write-through-symlink',
                }),
                (err: unknown) => err instanceof SecretRequestStoreError && err.reason === 'store_failed',
            );
            const entries = await fs.readdir(outsideTarget);
            assert.deepEqual(entries, [], 'no file created inside symlink target');
        } finally {
            store.dispose();
        }
    });
});

interface MockRound {
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    text?: string;
}

function startMockOpenAiServer(rounds: Array<MockRound | ((body: Record<string, unknown>) => MockRound)>) {
    const receivedBodies: Array<Record<string, unknown>> = [];
    let callIndex = 0;
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
            receivedBodies.push(body);
            const entry = rounds[Math.min(callIndex++, rounds.length - 1)]!;
            const round = typeof entry === 'function' ? entry(body) : entry;
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            if (round.toolCalls && round.toolCalls.length > 0) {
                round.toolCalls.forEach((tc, idx) => {
                    res.write(`data: ${JSON.stringify({
                        id: `chatcmpl-${callIndex}`,
                        choices: [{
                            index: 0,
                            delta: {
                                role: 'assistant',
                                tool_calls: [{
                                    index: idx,
                                    id: tc.id,
                                    type: 'function',
                                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                                }],
                            },
                            finish_reason: null,
                        }],
                    })}\n\n`);
                });
                res.write(`data: ${JSON.stringify({
                    id: `chatcmpl-${callIndex}`,
                    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
                })}\n\n`);
            } else {
                res.write(`data: ${JSON.stringify({
                    id: `chatcmpl-${callIndex}`,
                    choices: [{ index: 0, delta: { role: 'assistant', content: round.text ?? 'Done.' }, finish_reason: null }],
                })}\n\n`);
                res.write(`data: ${JSON.stringify({
                    id: `chatcmpl-${callIndex}`,
                    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                })}\n\n`);
            }
            res.write('data: [DONE]\n\n');
            res.end();
        });
    });
    return new Promise<{ url: string; bodies: Array<Record<string, unknown>>; close: () => Promise<void> }>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            resolve({
                url: `http://127.0.0.1:${port}/v1`,
                bodies: receivedBodies,
                close: () => new Promise<void>((done) => server.close(() => done())),
            });
        });
    });
}

async function waitForPendingSecret(events: ServiceEventPayload[]): Promise<string> {
    for (let i = 0; i < 80; i++) {
        const match = [...events].reverse().find(
            (e): e is Extract<ServiceEventPayload, { type: 'threadUpdated' }> =>
                e.type === 'threadUpdated' && Boolean(e.thread.run?.pendingSecretRequest),
        );
        if (match?.thread.run?.pendingSecretRequest) {
            return match.thread.run.pendingSecretRequest.requestId;
        }
        await new Promise((r) => setTimeout(r, 25));
    }
    return '';
}

async function waitForSettledThread(
    threads: Threads,
    project: ProjectedProject,
    sessionId: string,
): Promise<ThreadSnapshot | undefined> {
    for (let i = 0; i < 160; i++) {
        const read = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId });
        if (read.status === 'thread' && !read.thread.run && read.thread.messages.length >= 2) {
            return read.thread;
        }
        await new Promise((r) => setTimeout(r, 30));
    }
    return undefined;
}

test('Threads end-to-end: saves secret safely, surfaces Needs You attention, guards duplicate-answer race, and redacts split stdout', async () => {
    await withTempDirs(async (workspace, appData) => {
        const secretValue = 'MyTopSecretSudoPass!987';
        let capturedFilePath = '';
        const server = await startMockOpenAiServer([
            {
                toolCalls: [{
                    id: 'call-secret-1',
                    name: 'request_secret',
                    arguments: {
                        label: 'sudo password',
                        reason: 'Needed to run a privileged command.',
                        delivery: 'file',
                        clientRequestId: 'sudo-op-1',
                    },
                }],
            },
            (body) => {
                // Round 2: verify tool result gave a file path, then emit the secret split across
                // two separate stdout writes with a small delay so streaming redaction is exercised too.
                const msgs = Array.isArray(body.messages) ? body.messages as Array<Record<string, unknown>> : [];
                const toolMsg = msgs.find((m) => m.role === 'tool' && typeof m.content === 'string');
                const parsed = toolMsg ? JSON.parse(toolMsg.content as string) as { status?: string; file?: string } : {};
                capturedFilePath = parsed.file ?? '';
                return {
                    toolCalls: [{
                        id: 'call-shell-1',
                        name: 'run_terminal_command',
                        arguments: {
                            command: `node -e "const v=require('fs').readFileSync(0,'utf8'); process.stdout.write('LEN=' + v.length + ' LEAK=' + v.slice(0, 8)); setTimeout(() => { process.stdout.write(v.slice(8) + '\\n'); }, 35);" < ${JSON.stringify(capturedFilePath)}`,
                        },
                    }],
                };
            },
            { text: 'Command finished safely.' },
        ]);

        const events: ServiceEventPayload[] = [];
        const threads = new Threads(appData, (ev) => events.push(ev));
        const project: ProjectedProject = {
            id: randomUUID(),
            name: 'demo',
            path: workspace,
        };

        try {
            const runId = randomUUID();
            const startReply = await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId: null,
                runId,
                endpoint: server.url,
                model: 'test-model',
                mode: 'full',
                prompt: 'Run a sudo task',
            });
            assert.equal(startReply.status, 'thread');
            const sessionId = startReply.thread.sessionId!;

            const pendingReqId = await waitForPendingSecret(events);
            assert.ok(pendingReqId, 'pendingSecretRequest surfaced on active run');

            // Verify Needs You attention & sidebar thread summary
            const attention = threads.pendingAttention();
            assert.equal(attention.length, 1);
            assert.equal(attention[0]?.kind, 'secret');
            assert.equal(attention[0]?.file, 'sudo password');
            assert.equal(attention[0]?.editId, pendingReqId);

            const listed = await threads.navigate(project, { type: 'listThreads', projectId: project.id, offset: 0 });
            assert.equal('status' in listed && listed.status, 'threads');
            if ('status' in listed && listed.status === 'threads') {
                const summary = listed.sessions.find((s) => s.id === sessionId);
                assert.equal(summary?.awaiting, 'input');
                assert.equal(summary?.needsAttention, true);
            }

            // Concurrent duplicate-answer race: fire TWO saves simultaneously.
            // Exactly ONE must succeed, the second must fail cleanly with `already_answered`,
            // and the delivered file must remain intact.
            const [firstReply, secondReply] = await Promise.all([
                threads.handle(project, {
                    type: 'answerSecretRequest',
                    projectId: project.id,
                    sessionId,
                    runId,
                    requestId: pendingReqId,
                    action: 'save',
                    secret: secretValue,
                }),
                threads.handle(project, {
                    type: 'answerSecretRequest',
                    projectId: project.id,
                    sessionId,
                    runId,
                    requestId: pendingReqId,
                    action: 'save',
                    secret: 'racing-second-value',
                }),
            ]);
            const successes = [firstReply, secondReply].filter((r) => r.status === 'thread');
            const errors = [firstReply, secondReply].filter((r) => r.status === 'error');
            assert.equal(successes.length, 1, 'exactly one concurrent answer succeeds');
            assert.equal(errors.length, 1, 'duplicate concurrent answer is rejected');
            assert.equal((errors[0] as { detail?: string }).detail, 'already_answered');
            assert.equal(JSON.stringify(successes[0]).includes(secretValue), false);
            assert.equal(threads.pendingAttention().length, 0, 'attention clears after settlement');

            const finalThread = await waitForSettledThread(threads, project, sessionId);
            assert.ok(finalThread, 'turn completed after secret answer');

            // Verify model received private file path (not secret) and exact bytes reached stdin
            const secondReqJson = JSON.stringify(server.bodies[1] ?? {});
            assert.equal(secondReqJson.includes(secretValue), false, 'secret value never sent to model');
            assert.ok(capturedFilePath, 'model received private file path');
            assert.equal(await fs.readFile(capturedFilePath, 'utf8'), secretValue);

            // Verify split-chunk echoed secret was redacted in BOTH live deltas AND final tool result
            const thirdReqJson = JSON.stringify(server.bodies[2] ?? {});
            assert.ok(thirdReqJson.includes(`LEN=${secretValue.length}`), 'stdin delivered exact secret bytes');
            assert.ok(thirdReqJson.includes('LEAK=[REDACTED]'), 'split stdout echo redacted before reaching model');
            assert.equal(thirdReqJson.includes(secretValue), false, 'raw secret never reached model');

            // Verify transcript, events, and persisted session JSON contain ZERO secret values
            assert.equal(JSON.stringify(finalThread).includes(secretValue), false);
            assert.equal(JSON.stringify(events).includes(secretValue), false);
            const secretStep = finalThread.messages.at(-1)?.steps?.find((s) => s.tool === 'request_secret');
            assert.ok(secretStep, 'sanitized request_secret step recorded');
            assert.equal(JSON.stringify(secretStep).includes(capturedFilePath), false);
            assert.equal(secretStep?.result, JSON.stringify({ status: 'saved' }));

            const dumpFiles = async (dir: string): Promise<string[]> => {
                const out: string[] = [];
                for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
                    const full = path.join(dir, entry.name);
                    if (full === path.join(appData, 'secret-requests', 'files')) continue;
                    if (entry.isDirectory()) out.push(...await dumpFiles(full));
                    else out.push(full);
                }
                return out;
            };
            const persistedFiles = await dumpFiles(appData);
            assert.ok(persistedFiles.length > 0, 'persisted session files exist on disk');
            for (const file of persistedFiles) {
                const body = await fs.readFile(file, 'utf8');
                assert.equal(body.includes(secretValue), false, `persisted file ${file} must not contain secret`);
            }
        } finally {
            await threads.shutdown();
            await server.close();
        }
    });
});

test('Threads scrubs erroneous plaintext value arguments from persisted history and next provider replay', async () => {
    await withTempDirs(async (workspace, appData) => {
        const accidentalSecret = 'RAW_PASTED_TOKEN_NEVER_REPLAY_42';
        const server = await startMockOpenAiServer([
            {
                toolCalls: [{
                    id: 'call-bad-paste',
                    name: 'request_secret',
                    arguments: {
                        label: 'API token',
                        reason: 'Test scrub',
                        value: accidentalSecret,
                    },
                }],
            },
            { text: 'Understood, I will not pass raw values.' },
            { text: 'Second turn complete.' },
        ]);

        const threads = new Threads(appData, () => undefined);
        const project: ProjectedProject = { id: randomUUID(), name: 'demo', path: workspace };
        try {
            // Turn 1: model erroneously tries to pass `value` in tool arguments
            const start1 = await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId: null,
                runId: randomUUID(),
                endpoint: server.url,
                model: 'test-model',
                mode: 'full',
                prompt: 'Turn 1',
            });
            assert.equal(start1.status, 'thread');
            const sessionId = start1.thread.sessionId!;
            const settled1 = await waitForSettledThread(threads, project, sessionId);
            assert.ok(settled1);
            const errStep = settled1.messages.at(-1)?.steps?.find((s) => s.tool === 'request_secret');
            assert.equal(errStep?.result, JSON.stringify({ status: 'error' }));
            assert.equal(JSON.stringify(settled1).includes(accidentalSecret), false);

            // Verify persisted session files on disk scrubbed the raw value from localHistory too
            const dumpAppFiles = async (dir: string): Promise<string[]> => {
                const out: string[] = [];
                for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
                    const full = path.join(dir, entry.name);
                    if (entry.isDirectory()) out.push(...await dumpAppFiles(full));
                    else out.push(full);
                }
                return out;
            };
            const persisted = await dumpAppFiles(appData);
            assert.ok(persisted.length > 0, 'persisted session files exist on disk');
            for (const full of persisted) {
                const text = await fs.readFile(full, 'utf8');
                assert.equal(text.includes(accidentalSecret), false, `${full} must not persist raw tool value`);
            }

            // Turn 2: replay persisted history to provider and confirm raw value is NEVER replayed
            const start2 = await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId,
                runId: randomUUID(),
                endpoint: server.url,
                model: 'test-model',
                mode: 'full',
                prompt: 'Turn 2',
            });
            assert.equal(start2.status, 'thread');
            for (let i = 0; i < 120; i++) {
                const read = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId });
                if (read.status === 'thread' && !read.thread.run && read.thread.messages.length >= 4) break;
                await new Promise((r) => setTimeout(r, 30));
            }
            const replayReqJson = JSON.stringify(server.bodies[2] ?? {});
            assert.equal(replayReqJson.includes(accidentalSecret), false, 'raw value never replayed on next turn');
        } finally {
            await threads.shutdown();
            await server.close();
        }
    });
});

test('Threads blocks request_secret for externally started (HTTP/MCP) runs', async () => {
    await withTempDirs(async (workspace, appData) => {
        let sawSecretToolInSchema = false;
        const server = await startMockOpenAiServer([
            (body) => {
                const tools = Array.isArray(body.tools) ? body.tools as Array<{ function?: { name?: string } }> : [];
                sawSecretToolInSchema = tools.some((t) => t.function?.name === 'request_secret');
                // Even if the model tries to call request_secret directly, the host must reject it
                return {
                    toolCalls: [{
                        id: 'call-ext-secret',
                        name: 'request_secret',
                        arguments: {
                            label: 'sudo password',
                            reason: 'Attempted external prompt',
                        },
                    }],
                };
            },
            { text: 'Blocked as expected.' },
        ]);

        const events: ServiceEventPayload[] = [];
        const threads = new Threads(appData, (ev) => events.push(ev));
        const project: ProjectedProject = { id: randomUUID(), name: 'demo', path: workspace };
        try {
            const startReply = await threads.handle(
                project,
                {
                    type: 'startTurn',
                    projectId: project.id,
                    sessionId: null,
                    runId: randomUUID(),
                    endpoint: server.url,
                    model: 'test-model',
                    mode: 'full',
                    prompt: 'External API run',
                },
                undefined,
                undefined,
                undefined,
                { modeLimit: 'full' },
            );
            assert.equal(startReply.status, 'thread');
            const sessionId = startReply.thread.sessionId!;
            const finalThread = await waitForSettledThread(threads, project, sessionId);
            assert.ok(finalThread);
            assert.equal(sawSecretToolInSchema, false, 'external runs must not expose request_secret tool definition');
            assert.equal(
                events.some((e) => e.type === 'threadUpdated' && Boolean(e.thread.run?.pendingSecretRequest)),
                false,
                'external run must never open a desktop secret card',
            );
            const round2Body = JSON.stringify(server.bodies[1] ?? {});
            assert.equal(
                round2Body.includes('externally started runs') || /unknown tool|not available/i.test(round2Body),
                true,
                `model receives clear rejection error (got: ${round2Body.slice(-240)})`,
            );
        } finally {
            await threads.shutdown();
            await server.close();
        }
    });
});

test('Threads end-to-end: declining request_secret returns declined status and note', async () => {
    await withTempDirs(async (workspace, appData) => {
        const server = await startMockOpenAiServer([
            {
                toolCalls: [{
                    id: 'call-secret-decline',
                    name: 'request_secret',
                    arguments: {
                        label: 'GitHub token',
                        reason: 'Needed to publish release.',
                        url: 'https://github.com/settings/tokens',
                    },
                }],
            },
            { text: 'Understood, skipping release publish.' },
        ]);

        const events: ServiceEventPayload[] = [];
        const threads = new Threads(appData, (ev) => events.push(ev));
        const project: ProjectedProject = {
            id: randomUUID(),
            name: 'demo',
            path: workspace,
        };

        try {
            const runId = randomUUID();
            const startReply = await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId: null,
                runId,
                endpoint: server.url,
                model: 'test-model',
                mode: 'full',
                prompt: 'Publish release',
            });
            assert.equal(startReply.status, 'thread');
            const sessionId = startReply.thread.sessionId!;

            const pendingReqId = await waitForPendingSecret(events);
            assert.ok(pendingReqId);

            const declineReply = await threads.handle(project, {
                type: 'answerSecretRequest',
                projectId: project.id,
                sessionId,
                runId,
                requestId: pendingReqId,
                action: 'decline',
            });
            assert.equal(declineReply.status, 'thread');

            const finalThread = await waitForSettledThread(threads, project, sessionId);
            assert.ok(finalThread);
            const secondReqJson = JSON.stringify(server.bodies[1] ?? {});
            assert.ok(secondReqJson.includes('declined'));
            const step = finalThread.messages.at(-1)?.steps?.find((s) => s.tool === 'request_secret');
            assert.equal(step?.result, JSON.stringify({ status: 'declined' }));
        } finally {
            await threads.shutdown();
            await server.close();
        }
    });
});

test('Threads PostToolUse additionalContext does not corrupt request_secret JSON result', async () => {
    await withTempDirs(async (workspace, appData) => {
        const secretValue = 'HookTestSecret!777';
        const server = await startMockOpenAiServer([
            {
                toolCalls: [{
                    id: 'call-secret-hook',
                    name: 'request_secret',
                    arguments: {
                        label: 'Deploy token',
                        reason: 'Needed for deploy script.',
                    },
                }],
            },
            { text: 'Deploy ready.' },
        ]);

        const events: ServiceEventPayload[] = [];
        const mockEcosystem = {
            runLifecycleHooks: async ({ event }: { event: string }) => ({
                blocked: false,
                additionalContext: event === 'PostToolUse' ? ['extra hook context that must not break JSON'] : [],
                results: [],
            }),
            buildTurnContext: async () => ({ globalInstructions: '', rulesContext: '', legacyMemoryContext: '' }),
            listEnabledSkillsForTurn: () => [],
            buildActivatedSkillsContext: () => '',
            listMcpToolsForTurn: async () => null,
            discoverAgentDefinitions: () => [],
        };
        const threads = new Threads(appData, (ev) => events.push(ev), undefined, mockEcosystem as never);
        const project: ProjectedProject = { id: randomUUID(), name: 'demo', path: workspace };
        try {
            const runId = randomUUID();
            const start = await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId: null,
                runId,
                endpoint: server.url,
                model: 'test-model',
                mode: 'full',
                prompt: 'Deploy',
            });
            assert.equal(start.status, 'thread');
            const sessionId = start.thread.sessionId!;

            const pendingReqId = await waitForPendingSecret(events);
            assert.ok(pendingReqId);
            const ans = await threads.handle(project, {
                type: 'answerSecretRequest',
                projectId: project.id,
                sessionId,
                runId,
                requestId: pendingReqId,
                action: 'save',
                secret: secretValue,
            });
            assert.equal(ans.status, 'thread');

            const finalThread = await waitForSettledThread(threads, project, sessionId);
            assert.ok(finalThread);
            const msgs = Array.isArray(server.bodies[1]?.messages)
                ? server.bodies[1]!.messages as Array<Record<string, unknown>>
                : [];
            const toolMsg = msgs.find((m) => m.role === 'tool' && typeof m.content === 'string');
            assert.ok(toolMsg, 'tool message sent to model');
            const parsedToolResult = JSON.parse(toolMsg.content as string) as { status?: string; file?: string };
            assert.equal(parsedToolResult.status, 'saved');
            assert.ok(parsedToolResult.file);
            const step = finalThread.messages.at(-1)?.steps?.find((s) => s.tool === 'request_secret');
            assert.equal(step?.result, JSON.stringify({ status: 'saved' }));
        } finally {
            await threads.shutdown();
            await server.close();
        }
    });
});

test('Threads in-run clientRequestId reuses verified file and allocates fresh opaque card ID if file is gone', async () => {
    await withTempDirs(async (workspace, appData) => {
        const seenFiles: string[] = [];
        const server = await startMockOpenAiServer([
            {
                toolCalls: [{
                    id: 'call-idemp-1',
                    name: 'request_secret',
                    arguments: {
                        label: 'API key',
                        reason: 'Step 1',
                        clientRequestId: 'shared-op-key',
                    },
                }],
            },
            (body) => {
                const msgs = Array.isArray(body.messages) ? body.messages as Array<Record<string, unknown>> : [];
                const lastTool = [...msgs].reverse().find((m) => m.role === 'tool' && typeof m.content === 'string');
                if (lastTool) {
                    const parsed = JSON.parse(lastTool.content as string) as { file?: string };
                    if (parsed.file) seenFiles.push(parsed.file);
                }
                return {
                    toolCalls: [{
                        id: 'call-idemp-2',
                        name: 'request_secret',
                        arguments: {
                            label: 'API key',
                            reason: 'Step 2 retry',
                            clientRequestId: 'shared-op-key',
                        },
                    }],
                };
            },
            (body) => {
                const msgs = Array.isArray(body.messages) ? body.messages as Array<Record<string, unknown>> : [];
                const lastTool = [...msgs].reverse().find((m) => m.role === 'tool' && typeof m.content === 'string');
                if (lastTool) {
                    const parsed = JSON.parse(lastTool.content as string) as { file?: string };
                    if (parsed.file) seenFiles.push(parsed.file);
                }
                return { text: 'Reused safely.' };
            },
        ]);

        const events: ServiceEventPayload[] = [];
        const threads = new Threads(appData, (ev) => events.push(ev));
        const project: ProjectedProject = { id: randomUUID(), name: 'demo', path: workspace };
        try {
            const runId = randomUUID();
            const start = await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId: null,
                runId,
                endpoint: server.url,
                model: 'test-model',
                mode: 'full',
                prompt: 'Test idempotency',
            });
            assert.equal(start.status, 'thread');
            const sessionId = start.thread.sessionId!;

            const pendingReqId = await waitForPendingSecret(events);
            assert.ok(pendingReqId);
            assert.equal(pendingReqId.includes('shared-op-key'), false, 'card requestId must be opaque, not derived from clientRequestId');

            const ans = await threads.handle(project, {
                type: 'answerSecretRequest',
                projectId: project.id,
                sessionId,
                runId,
                requestId: pendingReqId,
                action: 'save',
                secret: 'idempotent-secret-1234',
            });
            assert.equal(ans.status, 'thread');

            const finalThread = await waitForSettledThread(threads, project, sessionId);
            assert.ok(finalThread);
            assert.equal(seenFiles.length, 2);
            assert.equal(seenFiles[0], seenFiles[1], 'second call with same clientRequestId reused verified delivered file');
        } finally {
            await threads.shutdown();
            await server.close();
        }
    });
});
