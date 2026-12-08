import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createGitWorktree, getGitFileDiff } from '../host/git-ops';
import { acquireProfileLock, ProfileAlreadyOwnedError } from '../host/external-api-auth';
import { createXratuServiceCore } from '../host/service-core';
import { workspaceFiles, resolveTextFile } from '../host/workspace-context';
import { listProjectDirectory, readProjectFilePreview } from '../host/browse-project-folders';
import type { ProjectedProject } from '../shared/contracts';
import type { ServiceEventPayload, ThreadSnapshot } from '../shared/thread-contracts';
import { classifyOpenCodeCliRetryError, GEO_BLOCK_TEXT_RE, Threads } from '../host/threads';
import { UsageLedger } from '../host/usage-ledger';
import { PullRequestManager } from '../host/pr-manager';
import { DownloadManager, publishExclusive, safeDownloadFilename } from '../host/download-manager';
import { applyNetworkConfig, getActiveNetworkConfig, resolveProxyUrlForRoute, setMihomoManager } from '../host/network-policy';
import type { MihomoManager } from '../host/mihomo-manager';
import { resolveWindowsCliSpawn } from '../host/cli-engines';
import { startCliMcpBridge } from '../host/cli-mcp-bridge';
import { inAppData } from '../host/project-edit';
import { editFileLimit, readEditCheckpoint, resetCheckpointGitCache, saveEditCheckpoint } from '../host/edit-checkpoints';
import {
    commitFileMutation,
    createWebToolTransport,
    executeNonEditTool,
    globToRegExp,
    prepareFileMutation,
    ReadTracker,
    reconcilePendingEditCheckpoint,
    restoreFileMutation,
} from '../host/workspace-tools';
import { LocalSessionStore } from '../../packages/engine/src/local/localSessionStore';
import { defaultDesktopPrefs, desktopPrefsSchema } from '../shared/workflow-contracts';
import { UNPARSED_ARGS_KEY } from '../../packages/engine/src/tooling/editFileArgs';
import { spawnTerminalJob } from '../../packages/engine/src/tooling/backgroundJobs';

async function withTempDirs<T>(fn: (workspace: string, appData: string) => Promise<T>): Promise<T> {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-hardening-host-'));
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

test('workspace tools: view_image, .git guards, glob brace expansion, single-file grep, batch error & patch diagnostics', async () => {
    await withTempDirs(async (workspace, appData) => {
        await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
        await fs.mkdir(path.join(workspace, '.git'), { recursive: true });
        await fs.writeFile(path.join(workspace, '.git', 'config'), '[core]\n');
        await fs.writeFile(path.join(workspace, 'src', 'a.ts'), 'export const alpha = 1;\nexport const alpha2 = 1;\n');
        await fs.writeFile(path.join(workspace, 'src', 'b.tsx'), 'export const beta = 2;\n');
        // Minimal valid 1x1 PNG header + bytes
        const pngBytes = Buffer.from([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        ]);
        await fs.writeFile(path.join(workspace, 'shot.png'), pngBytes);
        await fs.writeFile(path.join(workspace, 'not-img.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

        const tracker = new ReadTracker();
        const ctx = { workspaceRoot: workspace, appData, sessionId: 'sess-a', callId: 'c1', readTracker: tracker };

        // view_image succeeds on PNG and refuses non-image binary
        const imgRes = await executeNonEditTool('view_image', { path: 'shot.png' }, ctx);
        assert.equal(imgRes.isError, undefined);
        assert.equal(imgRes.images?.length, 1);
        assert.equal(imgRes.images?.[0].mimeType, 'image/png');
        const badImg = await executeNonEditTool('view_image', { path: 'not-img.bin' }, ctx);
        assert.equal(badImg.isError, true);

        // .git root path blocked for list_files, glob_search, grep_search
        assert.equal((await executeNonEditTool('list_files', { path: '.git' }, ctx)).isError, true);
        assert.equal((await executeNonEditTool('glob_search', { pattern: '*', path: '.git' }, ctx)).isError, true);
        assert.equal((await executeNonEditTool('grep_search', { pattern: 'core', path: '.git' }, ctx)).isError, true);

        // globToRegExp supports braces and char classes
        const braceRe = globToRegExp('src/*.{ts,tsx}');
        assert.equal(braceRe.test('src/a.ts'), true);
        assert.equal(braceRe.test('src/b.tsx'), true);
        assert.equal(braceRe.test('src/c.js'), false);
        const rangeRe = globToRegExp('file[1-2].txt');
        assert.equal(rangeRe.test('file1.txt'), true);
        assert.equal(rangeRe.test('file3.txt'), false);

        // Single-file grep_search includes the filename
        const singleGrep = await executeNonEditTool('grep_search', { pattern: 'alpha', path: 'src/a.ts' }, ctx);
        assert.equal(singleGrep.isError, undefined);
        assert.ok(singleGrep.output.includes('src/a.ts:1:'));

        // read_file rejects UNPARSED_ARGS_KEY and marks all-failed batch as isError
        const unparsed = await executeNonEditTool('read_file', { [UNPARSED_ARGS_KEY]: '{"path":' }, ctx);
        assert.equal(unparsed.isError, true);
        const failedBatch = await executeNonEditTool('read_file', { files: [{ path: 'missing1.ts' }, { path: 'missing2.ts' }] }, ctx);
        assert.equal(failedBatch.isError, true);

        // apply_patch reports specific block-level zero-match diagnostic
        await assert.rejects(
            () => prepareFileMutation(workspace, appData, 'apply_patch', {
                path: 'src/a.ts',
                patch: '<<<<<<< SEARCH\nnonexistent line\n=======\nreplaced\n>>>>>>> REPLACE',
            }, tracker),
            /Patch block #1 did not match/,
        );

        // run_terminal_command rejects non-existent cwd and blocks background for subagents
        const missingCwd = await executeNonEditTool('run_terminal_command', { command: 'echo hi', cwd: 'does-not-exist' }, ctx);
        assert.equal(missingCwd.isError, true);
        assert.match(missingCwd.output, /working directory does not exist/i);

        const subBg = await executeNonEditTool(
            'run_terminal_command',
            { command: 'sleep 5', background: true },
            { ...ctx, allowBackground: false },
        );
        assert.equal(subBg.isError, true);
        assert.match(subBg.output, /disabled for subagents/i);
    });
});

test('managed child worktrees allow workspace tools without exposing private app data or sibling checkouts', async () => {
    await withTempDirs(async (workspace, appData) => {
        const git = (args: string[]) => execFileSync('git', args, { cwd: workspace, stdio: 'ignore' });
        git(['init', '-b', 'main']);
        git(['config', 'user.name', 'Xratu Test']);
        git(['config', 'user.email', 'test@xratu.local']);
        await fs.writeFile(path.join(workspace, 'AGENTS.md'), 'Read the fixture ledger.\n');
        git(['add', 'AGENTS.md']);
        git(['commit', '-m', 'Add fixture']);
        const child = await createGitWorktree(appData, workspace, { slugHint: 'child' });
        const sibling = await createGitWorktree(appData, workspace, { slugHint: 'sibling' });
        assert.ok(child.ok && sibling.ok);
        const tracker = new ReadTracker();
        const ctx = { workspaceRoot: child.worktreePath, appData, sessionId: 'child', callId: 'read', readTracker: tracker };
        for (const [name, args] of [
            ['read_file', { path: 'AGENTS.md' }],
            ['read_file', { files: [{ path: 'AGENTS.md' }] }],
            ['list_files', { path: '.' }],
            ['glob_search', { pattern: '*.md' }],
            ['grep_search', { pattern: 'ledger' }],
        ] as const) {
            const result = await executeNonEditTool(name, args, ctx);
            assert.equal(result.isError, undefined, `${name}: ${result.output}`);
            assert.match(result.output, /AGENTS.md/);
        }
        const prepared = await prepareFileMutation(child.worktreePath, appData, 'edit_file', {
            path: 'AGENTS.md', edits: [{ old_text: 'ledger', new_text: 'instructions' }],
        }, tracker);
        await commitFileMutation(child.worktreePath, path.join(appData, 'checkpoints.git'), prepared, tracker);
        assert.match(await fs.readFile(path.join(child.worktreePath, 'AGENTS.md'), 'utf8'), /instructions/);
        assert.match(await fs.readFile(path.join(workspace, 'AGENTS.md'), 'utf8'), /ledger/);
        assert.ok((await workspaceFiles(child.worktreePath, appData)).names.includes('AGENTS.md'));
        assert.equal((await listProjectDirectory(child.worktreePath, appData, [])).status, 'directoryEntries');
        assert.equal((await readProjectFilePreview(child.worktreePath, appData, 'AGENTS.md')).status, 'fileContent');
        assert.match((await resolveTextFile(child.worktreePath, appData, { kind: 'reference', path: 'AGENTS.md' })).text, /instructions/);

        await fs.writeFile(path.join(appData, 'credentials.json'), 'PRIVATE');
        for (const target of ['.git', path.join(appData, 'credentials.json'), path.join(sibling.worktreePath, 'AGENTS.md')]) {
            assert.equal((await executeNonEditTool('read_file', { path: target }, ctx)).isError, true);
            await assert.rejects(() => prepareFileMutation(child.worktreePath, appData, 'write_file', { path: target, new_content: 'denied' }, tracker));
        }
        if (process.platform !== 'win32') {
            await fs.symlink(appData, path.join(child.worktreePath, 'private-link'));
            await fs.symlink(sibling.worktreePath, path.join(child.worktreePath, 'sibling-link'));
            for (const target of ['private-link/credentials.json', 'sibling-link/AGENTS.md']) {
                assert.equal((await executeNonEditTool('read_file', { path: target }, ctx)).isError, true);
                assert.equal((await executeNonEditTool('list_files', { path: path.dirname(target) }, ctx)).isError, true);
            }
        }
        const privateCtx = { ...ctx, workspaceRoot: appData };
        assert.equal((await executeNonEditTool('read_file', { path: 'credentials.json' }, privateCtx)).isError, true);
        await assert.rejects(() => workspaceFiles(appData, appData));
    });
});

test('child foreground commands ignore yield handoff, remain cancellable, and refuse background or interactive execution', async () => {
    await withTempDirs(async (workspace, appData) => {
        const ctx = { workspaceRoot: workspace, appData, sessionId: 'child', callId: 'foreground', readTracker: new ReadTracker(), allowBackground: false };
        const command = `"${process.execPath}" -e "setTimeout(() => console.log('foreground-finished'), 60)"`;
        const result = await executeNonEditTool('run_terminal_command', { command, yield_ms: 0, background: false, interactive: false, timeout_seconds: 5 }, ctx);
        assert.equal(result.isError, false, result.output);
        assert.match(result.output, /foreground-finished/);
        assert.doesNotMatch(result.output, /running in the background/i);
        for (const option of ['background', 'detach', 'interactive']) {
            const denied = await executeNonEditTool('run_terminal_command', { command, [option]: true }, ctx);
            assert.equal(denied.isError, true, option);
        }
        const abort = new AbortController();
        const running = executeNonEditTool('run_terminal_command', {
            command: `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`, yield_ms: 0, timeout_seconds: 5,
        }, { ...ctx, callId: 'cancel', signal: abort.signal });
        setTimeout(() => abort.abort(), 80);
        const cancelled = await running;
        assert.equal(cancelled.isError, true);
        assert.doesNotMatch(cancelled.output, /running in the background/i);
    });
});

test('process tool isolates jobs per session and aborts wait on AbortSignal', async () => {
    await withTempDirs(async (workspace, appData) => {
        const tracker = new ReadTracker();
        const job = spawnTerminalJob({
            workspaceRoot: workspace,
            command: 'sleep 20',
            background: true,
            sessionId: 'session-owner',
        });
        try {
            // Another session cannot see or kill session-owner's job
            const otherList = await executeNonEditTool('process', { action: 'list' }, {
                workspaceRoot: workspace, appData, sessionId: 'session-other', callId: 'c1', readTracker: tracker,
            });
            assert.ok(!otherList.output.includes(job.id));
            const otherKill = await executeNonEditTool('process', { action: 'kill', jobId: job.id }, {
                workspaceRoot: workspace, appData, sessionId: 'session-other', callId: 'c2', readTracker: tracker,
            });
            assert.equal(otherKill.isError, true);

            // Owner sees the job and wait aborts cleanly on signal
            const ac = new AbortController();
            setTimeout(() => ac.abort(), 80);
            await assert.rejects(() => executeNonEditTool('process', { action: 'wait', jobId: job.id, timeout: 30 }, {
                workspaceRoot: workspace, appData, sessionId: 'session-owner', callId: 'c3', readTracker: tracker, signal: ac.signal,
            }));
        } finally {
            job.kill('test cleanup');
            await job.finished;
        }
    });
});

test('cross-platform helpers: inAppData, Windows reserved download names, Windows .cmd shim unwrapping, and checkpoint round-trip', async () => {
    await withTempDirs(async (workspace, appData) => {
        assert.equal(inAppData(appData, path.join(appData, 'nested', 'file.json')), true);
        assert.equal(inAppData(appData, path.join(workspace, 'file.ts')), false);

        assert.equal(safeDownloadFilename('https://example.com/CON'), '_CON');
        assert.equal(safeDownloadFilename('https://example.com/file.bin', 'NUL.txt'), '_NUL.txt');
        assert.equal(safeDownloadFilename('https://example.com/file.bin', 'report.txt... '), 'report.txt');

        // Unwrap a Windows npm .cmd shim to node + script (simulated with platform='win32')
        const shimDir = path.join(workspace, 'bin');
        await fs.mkdir(shimDir, { recursive: true });
        const scriptFile = path.join(shimDir, 'cli.js');
        const cmdFile = path.join(shimDir, 'claude.cmd');
        await fs.writeFile(scriptFile, 'console.log("ok");\n');
        await fs.writeFile(cmdFile, '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\cli.js" %*\r\n');
        const unwrapped = resolveWindowsCliSpawn(cmdFile, ['-p', '--verbose'], 'win32');
        assert.equal(unwrapped.windowsVerbatimArguments, false);
        assert.equal(unwrapped.args[0], scriptFile);
        assert.deepEqual(unwrapped.args.slice(1), ['-p', '--verbose']);

        // Arbitrary .bat without node script uses safe cmd.exe /d /s /c quoting
        const batFile = path.join(shimDir, 'tool.bat');
        await fs.writeFile(batFile, '@echo hi\r\n');
        const batSpec = resolveWindowsCliSpawn(batFile, ['hello & world'], 'win32');
        assert.equal(batSpec.windowsVerbatimArguments, true);
        assert.equal(batSpec.args[0], '/d');
        assert.ok(batSpec.args[3].includes('"hello & world"'));

        // Checkpoints save & read reliably
        const cpDir = path.join(appData, 'checkpoints');
        const saved = await saveEditCheckpoint(cpDir, Buffer.from('before-v1'), Buffer.from('after-v2'));
        assert.equal((await readEditCheckpoint(cpDir, saved.before)).toString('utf8'), 'before-v1');
        assert.equal((await readEditCheckpoint(cpDir, saved.after)).toString('utf8'), 'after-v2');
    });
});

test('startCliMcpBridge enforces bearer auth and executes desktop tools over JSON-RPC 2.0', async () => {
    const bridge = await startCliMcpBridge({
        tools: [{
            name: 'proxy_status',
            description: 'Inspect proxy status',
            inputSchema: { type: 'object', properties: {} },
        }],
        execute: async (name) => ({ output: `bridge-ok:${name}` }),
    });
    try {
        // Reject missing/invalid bearer token
        const unauth = await fetch(bridge.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        assert.equal(unauth.status, 401);

        const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${bridge.token}` };
        const listRes = await fetch(bridge.url, {
            method: 'POST',
            headers,
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        });
        const listJson = await listRes.json() as { result: { tools: Array<{ name: string }> } };
        assert.equal(listJson.result.tools[0].name, 'proxy_status');

        const callRes = await fetch(bridge.url, {
            method: 'POST',
            headers,
            body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'proxy_status', arguments: {} } }),
        });
        const callJson = await callRes.json() as { result: { content: Array<{ text: string }> } };
        assert.equal(callJson.result.content[0].text, 'bridge-ok:proxy_status');
    } finally {
        await bridge.close();
    }
});

test('Threads: batched same-file edits succeed, update_task_list feeds live reminder, download_file validates sha256, and PR lookup returns matched link', async () => {
    await withTempDirs(async (workspace, appData) => {
        await fs.writeFile(path.join(workspace, 'demo.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');

        let round = 0;
        const capturedBodies: Array<Record<string, unknown>> = [];
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (c: Buffer) => chunks.push(c));
            req.on('end', () => {
                capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                round++;
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                if (round === 1) {
                    // Emit TWO edits to demo.ts in the SAME batch + update_task_list + invalid download_file sha256 + link_pull_request
                    const calls = [
                        { index: 0, id: 'tc-task', function: { name: 'update_task_list', arguments: JSON.stringify({ tasks: [{ label: 'Edit demo.ts', status: 'in_progress' }] }) } },
                        { index: 1, id: 'tc-e1', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'demo.ts', edits: [{ old_text: 'a = 1', new_text: 'a = 10' }] }) } },
                        { index: 2, id: 'tc-e2', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'demo.ts', edits: [{ old_text: 'b = 2', new_text: 'b = 20' }] }) } },
                        { index: 3, id: 'tc-dl', function: { name: 'download_file', arguments: JSON.stringify({ url: 'https://example.com/a.bin', sha256: 'not-a-valid-hash' }) } },
                    ];
                    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: calls }, finish_reason: 'tool_calls' }] })}\n\n`);
                    res.write('data: [DONE]\n\n');
                    res.end();
                    return;
                }
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'All edits applied.' }, finish_reason: 'stop' }] })}\n\n`);
                res.write('data: [DONE]\n\n');
                res.end();
            });
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        const port = (server.address() as { port: number }).port;

        const events: ServiceEventPayload[] = [];
        const emit = (e: ServiceEventPayload) => { events.push(e); };
        const usageLedger = new UsageLedger(appData);
        const prManager = new PullRequestManager(appData, emit, async (target) => ({
            title: `PR #${target.number}`,
            state: 'open',
            isDraft: false,
            headBranch: 'feat',
            baseBranch: 'main',
            headSha: 'a'.repeat(40),
            mergeability: 'clean',
            reviewDecision: null,
            checks: [],
            comments: [],
            author: { login: 'dev' },
            syncedAt: new Date().toISOString(),
        }));
        const downloadManager = new DownloadManager(appData, emit);
        const threads = new Threads(
            appData,
            emit,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            usageLedger,
            prManager,
            undefined,
            undefined,
            downloadManager,
        );
        const project: ProjectedProject = {
            id: randomUUID(),
            name: 'HardeningRepo',
            path: workspace,
        };

        const waitForIdle = async (sessionId: string): Promise<ThreadSnapshot> => {
            const deadline = Date.now() + 8_000;
            while (Date.now() < deadline) {
                const reply = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId });
                if (reply.status === 'thread' && !reply.thread.run) return reply.thread;
                await new Promise((r) => setTimeout(r, 25));
            }
            throw new Error('Timed out waiting for thread to finish');
        };

        try {
            const started = await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId: null,
                runId: randomUUID(),
                prompt: 'Update demo.ts in two batched edits',
                mode: 'full',
                endpoint: `http://127.0.0.1:${port}/v1`,
                model: 'fixture-model',
            });
            assert.equal(started.status, 'thread');
            const sessionId = started.thread.sessionId!;
            await waitForIdle(sessionId);

            // Both batched edits to demo.ts succeeded without EditConflict!
            assert.equal(
                await fs.readFile(path.join(workspace, 'demo.ts'), 'utf8'),
                'export const a = 10;\nexport const b = 20;\n',
            );

            // Round 2 request contains the live [Task list: ...] reminder AND the sha256 validation error!
            const round2Json = JSON.stringify(capturedBodies[1]);
            assert.ok(round2Json.includes('[Task list: 0/1 done, current: Edit demo.ts]'), 'live taskListProvider must feed round 2 reminder');
            assert.ok(round2Json.includes('64-character hexadecimal SHA-256'), 'invalid sha256 must be rejected explicitly');

            // Verify link_pull_request is NOT exposed in Plan mode
            round = 0;
            capturedBodies.length = 0;
            const planTurn = await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId,
                runId: randomUUID(),
                prompt: 'Inspect plan tools',
                mode: 'plan',
                endpoint: `http://127.0.0.1:${port}/v1`,
                model: 'fixture-model',
            });
            assert.equal(planTurn.status, 'thread');
            await waitForIdle(sessionId);
            const planTools = (capturedBodies[0]?.tools as Array<{ function?: { name?: string } }> | undefined) ?? [];
            const planToolNames = planTools.map((t) => t.function?.name);
            assert.ok(planToolNames.includes('list_pull_requests'));
            assert.ok(!planToolNames.includes('link_pull_request'));
            assert.ok(planToolNames.includes('view_image'));
        } finally {
            await threads.shutdown();
            downloadManager.shutdown();
            prManager.shutdown();
            await new Promise<void>((r) => server.close(() => r()));
        }
    });
});

test('shadow-git checkpoints: concurrent init, dir recreation self-heal, GIT_* isolation, size guard, sequential restore & default prefs', async () => {
    assert.equal(defaultDesktopPrefs.showContextMeter, false, 'context window meter must be hidden by default');
    const parsedPrefs = desktopPrefsSchema.parse({
        ...defaultDesktopPrefs,
        showContextMeter: undefined,
    });
    assert.equal(parsedPrefs.showContextMeter, false);

    await withTempDirs(async (workspace, appData) => {
        resetCheckpointGitCache();
        const cpDir = path.join(appData, 'checkpoints.git');

        // Concurrent saves on a brand-new shadow-git directory must not race on `git init --bare`
        const savedBatch = await Promise.all(
            Array.from({ length: 6 }, (_, i) =>
                saveEditCheckpoint(cpDir, Buffer.from(`before-${i}`), Buffer.from(`after-${i}`)),
            ),
        );
        for (let i = 0; i < savedBatch.length; i++) {
            assert.equal((await readEditCheckpoint(cpDir, savedBatch[i].before)).toString('utf8'), `before-${i}`);
            assert.equal((await readEditCheckpoint(cpDir, savedBatch[i].after)).toString('utf8'), `after-${i}`);
        }
        // Empty config file exists for cross-platform GIT_CONFIG_GLOBAL/SYSTEM neutralization
        assert.ok((await fs.stat(path.join(cpDir, 'xratu-empty-config'))).isFile());

        // Self-heal after directory deletion and recreation (no stale initializedBareRepos cache)
        await fs.rm(cpDir, { recursive: true, force: true });
        const healed = await saveEditCheckpoint(cpDir, Buffer.from('v0'), Buffer.from('v1'));
        assert.equal((await readEditCheckpoint(cpDir, healed.before)).toString('utf8'), 'v0');
        assert.equal((await readEditCheckpoint(cpDir, healed.after)).toString('utf8'), 'v1');

        // Inherited GIT_DIR / GIT_CONFIG_GLOBAL pollution must not break or redirect shadow-git
        const prevGitDir = process.env.GIT_DIR;
        const prevGitGlobal = process.env.GIT_CONFIG_GLOBAL;
        process.env.GIT_DIR = path.join(workspace, 'nonexistent-outer.git');
        process.env.GIT_CONFIG_GLOBAL = path.join(workspace, 'broken-config');
        try {
            const isolated = await saveEditCheckpoint(cpDir, Buffer.from('iso-0'), Buffer.from('iso-1'));
            assert.equal((await readEditCheckpoint(cpDir, isolated.after)).toString('utf8'), 'iso-1');
        } finally {
            if (prevGitDir === undefined) delete process.env.GIT_DIR;
            else process.env.GIT_DIR = prevGitDir;
            if (prevGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
            else process.env.GIT_CONFIG_GLOBAL = prevGitGlobal;
        }

        // Oversized payload is rejected on save rather than writing an unreadable blob
        await assert.rejects(
            () => saveEditCheckpoint(cpDir, Buffer.alloc(editFileLimit + 1, 0x61), Buffer.from('small')),
            /file size limit/i,
        );

        // Sequential multi-edit restore: out-of-order returns conflict, reverse-order restores cleanly
        const filePath = path.join(workspace, 'seq.ts');
        await fs.writeFile(filePath, 'export const n = 0;\n', 'utf8');
        const tracker = new ReadTracker();
        await tracker.recordFromDisk(filePath);
        const prep1 = await prepareFileMutation(workspace, appData, 'edit_file', {
            path: 'seq.ts',
            edits: [{ old_text: 'n = 0', new_text: 'n = 1' }],
        }, tracker);
        const c1 = await commitFileMutation(workspace, cpDir, prep1, tracker);
        const prep2 = await prepareFileMutation(workspace, appData, 'edit_file', {
            path: 'seq.ts',
            edits: [{ old_text: 'n = 1', new_text: 'n = 2' }],
        }, tracker);
        const c2 = await commitFileMutation(workspace, cpDir, prep2, tracker);

        assert.equal(await restoreFileMutation(workspace, appData, cpDir, 'seq.ts', c1.checkpoint), 'conflict');
        assert.equal(await restoreFileMutation(workspace, appData, cpDir, 'seq.ts', c2.checkpoint), 'restored');
        assert.equal(await fs.readFile(filePath, 'utf8'), 'export const n = 1;\n');
        assert.equal(await restoreFileMutation(workspace, appData, cpDir, 'seq.ts', c1.checkpoint), 'restored');
        assert.equal(await fs.readFile(filePath, 'utf8'), 'export const n = 0;\n');
    });
});

test('host caching & compaction: >40KB tool replay stability, steer persistence, manual compactThread with large tools, fork summary hygiene, and multi-round usage ledger', async () => {
    await withTempDirs(async (workspace, appData) => {
        // Create a 55KB file so Turn 1 reads >40KB (above IN_MEMORY_CONTENT_CAP) on a 200k model.
        const bigPayload = 'LINE_MARKER_START\n' + 'a'.repeat(55_000) + '\nLINE_MARKER_END\n';
        await fs.writeFile(path.join(workspace, 'big.txt'), bigPayload, 'utf8');

        const recordedRequests: Array<Record<string, unknown>> = [];
        let streamCall = 0;
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (c: Buffer) => chunks.push(c));
            req.on('end', () => {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
                recordedRequests.push(body);
                if (body.stream === false) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        choices: [{ message: { content: '## Goal\nManual compacted summary' } }],
                        usage: { prompt_tokens: 500, completion_tokens: 40, total_tokens: 540 },
                    }));
                    return;
                }
                streamCall++;
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                if (streamCall === 1) {
                    // Turn 1 Round 1: read big.txt
                    res.write(`data: ${JSON.stringify({
                        choices: [{
                            index: 0,
                            delta: {
                                tool_calls: [{
                                    index: 0,
                                    id: 'call_big',
                                    type: 'function',
                                    function: { name: 'read_file', arguments: JSON.stringify({ path: 'big.txt', max_chars: 60000 }) },
                                }],
                            },
                            finish_reason: 'tool_calls',
                        }],
                        usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 },
                    })}\n\n`);
                } else if (streamCall === 2) {
                    // Turn 1 Round 2: finish with cached tokens + cache write tokens
                    res.write(`data: ${JSON.stringify({
                        choices: [{ index: 0, delta: { content: 'Read big file.' }, finish_reason: 'stop' }],
                        usage: {
                            prompt_tokens: 18000,
                            completion_tokens: 15,
                            total_tokens: 18015,
                            prompt_tokens_details: { cached_tokens: 1000, cache_write_tokens: 17000 },
                        },
                    })}\n\n`);
                } else {
                    // Turn 2: reply after replaying Turn 1
                    res.write(`data: ${JSON.stringify({
                        choices: [{ index: 0, delta: { content: 'Second turn complete.' }, finish_reason: 'stop' }],
                        usage: {
                            prompt_tokens: 18500,
                            completion_tokens: 10,
                            total_tokens: 18510,
                            prompt_tokens_details: { cached_tokens: 18000 },
                        },
                    })}\n\n`);
                }
                res.write('data: [DONE]\n\n');
                res.end();
            });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;
        const endpoint = `http://127.0.0.1:${port}/v1`;

        const usageLedger = new UsageLedger(appData);
        const threads = new Threads(
            appData,
            () => undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            usageLedger,
            undefined,
            undefined,
            async () => ({ ...defaultDesktopPrefs, contextWindowOverride: 200_000 }),
        );
        const project: ProjectedProject = { id: randomUUID(), name: 'CacheProj', path: workspace };

        try {
            const created = await threads.navigate(project, { type: 'newThread', projectId: project.id });
            assert.ok('sessionId' in created);
            const sessionId = created.sessionId;

            const waitSettled = async (minMessages: number) => {
                for (let i = 0; i < 80; i++) {
                    const snap = await threads.handle(project, { type: 'readThread', projectId: project.id, sessionId });
                    if (snap.status === 'thread' && snap.thread.run === null && snap.thread.messages.length >= minMessages) {
                        return snap.thread;
                    }
                    await new Promise((r) => setTimeout(r, 30));
                }
                throw new Error('Timed out waiting for turn settlement');
            };

            // Turn 1: reads 55KB file (>40KB default cap)
            await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId,
                runId: randomUUID(),
                endpoint,
                model: 'claude-sonnet-4-6',
                mode: 'auto-edit',
                prompt: 'Read big.txt',
            });
            await waitSettled(2);

            // Turn 2: replayed tool result must NOT have been clipped to 40KB (prefix cache preserved!)
            await threads.handle(project, {
                type: 'startTurn',
                projectId: project.id,
                sessionId,
                runId: randomUUID(),
                endpoint,
                model: 'claude-sonnet-4-6',
                mode: 'auto-edit',
                prompt: 'Follow up',
            });
            const afterTurn2 = await waitSettled(4);

            const turn1ToolMsg = (recordedRequests[1].messages as Array<{ role: string; content?: string }>).find((m) => m.role === 'tool');
            const turn2ToolMsg = (recordedRequests[2].messages as Array<{ role: string; content?: string }>).find((m) => m.role === 'tool');
            assert.ok(turn1ToolMsg?.content && turn1ToolMsg.content.length > 50_000);
            assert.equal(turn2ToolMsg?.content, turn1ToolMsg.content, 'large tool output on 200k model must replay byte-identically without 40KB clipping');

            // Usage ledger must have recorded ALL rounds (Round 1: 1000, Round 2: 18000, Turn 2: 18500 = 37500 input)
            const usageBeforeCompact = await usageLedger.getState();
            assert.equal(usageBeforeCompact.allTime.input, 37_500, 'all rounds of multi-round turns must be recorded in usage ledger');
            assert.equal(usageBeforeCompact.allTime.cached, 19_000);

            // Seed many large tool results into persisted localHistory, then run manual compactThread:
            // cheap elision must NOT short-circuit manual compaction with a fake modelConnectionFailed error!
            const store = new LocalSessionStore(path.join(appData, 'projects', project.id));
            const snap = await store.load(sessionId);
            assert.ok(snap);
            const paddedHistory = [...snap.localHistory];
            for (let i = 0; i < 10; i++) {
                paddedHistory.push(
                    { role: 'user', content: `extra turn ${i}` },
                    { role: 'assistant', content: '', tool_calls: [{ id: `extra-${i}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
                    { role: 'tool', tool_call_id: `extra-${i}`, content: 'x'.repeat(25_000) },
                    { role: 'assistant', content: `done ${i}` },
                );
            }
            await store.save(sessionId, { ...snap, localHistory: paddedHistory }, undefined, 200_000);

            const compacted = await threads.handle(project, {
                type: 'compactThread',
                projectId: project.id,
                sessionId,
                endpoint,
                model: 'claude-sonnet-4-6',
            });
            assert.equal(compacted.status, 'thread', 'manual compactThread must succeed even with large tool results');
            const reloadedAfterCompact = await store.load(sessionId);
            assert.equal(reloadedAfterCompact?.summary, '## Goal\nManual compacted summary');
            assert.equal(reloadedAfterCompact?.replayUserTurns, 1);

            // Usage ledger also records manual compaction spend (+500 input = 38,000)
            const usageAfterCompact = await usageLedger.getState();
            assert.equal(usageAfterCompact.allTime.input, 38_000);

            // Forking from the first user message (before the compacted turns) must clear stale summary/replayUserTurns
            const firstUserMsgId = afterTurn2.messages[0]?.id;
            assert.ok(firstUserMsgId);
            const forked = await threads.forkThread(project, {
                projectId: project.id,
                sessionId,
                messageId: firstUserMsgId,
            });
            assert.ok('sessionId' in forked);
            const forkedSnap = await store.load(forked.sessionId);
            assert.equal(forkedSnap?.summary, null, 'forking before compacted prefix must clear stale future summary');
            assert.equal(forkedSnap?.replayUserTurns, null, 'forking before compacted prefix must reset replayUserTurns');
        } finally {
            await threads.shutdown();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});

test('security & lifecycle hardening: downloads escape/overwrite, profile lock grace & sidecar guard, app-data exclusion in git diff & rg, durable pre-write receipts & checkout leases', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-sec-hardening-'));
    try {
        // 1. DownloadManager rejects symlink escape & refuses to overwrite existing files
        const dlServer = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('downloaded-payload');
        });
        await new Promise<void>((resolve) => dlServer.listen(0, '127.0.0.1', resolve));
        const dlPort = (dlServer.address() as { port: number }).port;
        try {
            const dlData = path.join(base, 'dl-data');
            const dlProj = path.join(base, 'dl-proj');
            const outsideDir = path.join(base, 'outside');
            await fs.mkdir(dlData, { recursive: true });
            await fs.mkdir(dlProj, { recursive: true });
            await fs.mkdir(outsideDir, { recursive: true });
            await fs.symlink(outsideDir, path.join(dlProj, 'downloads'));

            const dm = new DownloadManager(dlData, () => undefined);
            await assert.rejects(
                dm.start({ url: `http://127.0.0.1:${dlPort}/escape.txt`, filename: 'escape.txt', route: 'direct' }, dlProj),
                /downloadUnsafeDestination/,
            );

            // Existing destination file must never be overwritten
            const safeProj = path.join(base, 'dl-safe');
            await fs.mkdir(path.join(safeProj, 'downloads'), { recursive: true });
            const existingFile = path.join(safeProj, 'downloads', 'keep.txt');
            await fs.writeFile(existingFile, 'precious-user-data', 'utf8');
            await assert.rejects(
                dm.start({ url: `http://127.0.0.1:${dlPort}/keep.txt`, filename: 'keep.txt', route: 'direct' }, safeProj),
                /already exists/i,
            );
            assert.equal(await fs.readFile(existingFile, 'utf8'), 'precious-user-data');
            dm.shutdown();
        } finally {
            await new Promise<void>((resolve) => dlServer.close(() => resolve()));
        }

        // 2. Profile lock preserves fresh unreadable lockfile & rejected second service never deletes Mihomo runtime
        const lockDir = path.join(base, 'lock-grace');
        await fs.mkdir(lockDir, { recursive: true });
        await fs.writeFile(path.join(lockDir, 'xratu-service.lock'), '', 'utf8');
        await assert.rejects(acquireProfileLock(lockDir, 'desktop'), /actively being initialized/i);

        const sharedProfile = path.join(base, 'shared-profile');
        const firstCore = createXratuServiceCore({ dataDirectory: sharedProfile, defaultLocale: 'en', headless: true });
        await firstCore.ready();
        const proxyDir = path.join(sharedProfile, 'proxy');
        await fs.mkdir(proxyDir, { recursive: true });
        const runtimeMarker = path.join(proxyDir, 'runtime.json');
        await fs.writeFile(runtimeMarker, JSON.stringify({ sentinel: true }), 'utf8');
        const secondCore = createXratuServiceCore({ dataDirectory: sharedProfile, defaultLocale: 'en', headless: true });
        await assert.rejects(secondCore.ready(), ProfileAlreadyOwnedError);
        await secondCore.shutdown();
        assert.equal(JSON.parse(await fs.readFile(runtimeMarker, 'utf8')).sentinel, true, 'rejected instance must not delete active owner runtime files');
        await firstCore.shutdown();

        // 3. Git diff fallback & ripgrep exclude appData even when appData sits inside workspace
        const parentWs = path.join(base, 'ws-with-appdata');
        const nestedAppData = path.join(parentWs, '.xratu-appdata');
        await fs.mkdir(nestedAppData, { recursive: true });
        execFileSync('git', ['init', '-b', 'main'], { cwd: parentWs, stdio: 'ignore' });
        await fs.writeFile(path.join(parentWs, 'public.txt'), 'PUBLIC_NEEDLE_123\n', 'utf8');
        await fs.writeFile(path.join(nestedAppData, 'secret.txt'), 'SECRET_NEEDLE_999\n', 'utf8');

        const diffHidden = await getGitFileDiff(parentWs, '.xratu-appdata/secret.txt', false, nestedAppData);
        assert.deepEqual(diffHidden.lines, [], 'git diff fallback must not read files inside appData');

        const tracker = new ReadTracker();
        const grepRes = await executeNonEditTool('grep_search', { pattern: 'SECRET_NEEDLE_999', hidden: true }, {
            workspaceRoot: parentWs,
            appData: nestedAppData,
            readTracker: tracker,
            sessionId: randomUUID(),
            callId: 'grep-1',
        });
        assert.ok(!grepRes.output.includes('SECRET_NEEDLE_999'), `grep_search leaked appData: ${grepRes.output}`);
        const globRes = await executeNonEditTool('glob_search', { pattern: '**/*', hidden: true }, {
            workspaceRoot: parentWs,
            appData: nestedAppData,
            readTracker: tracker,
            sessionId: randomUUID(),
            callId: 'glob-1',
        });
        assert.ok(!globRes.output.includes('secret.txt'), `glob_search leaked appData: ${globRes.output}`);

        // 4. commitFileMutation persists checkpoint via beforeReplace BEFORE replacing file on disk,
        //    records canonical workspace, and restoreFileMutation refuses wrong worktree
        const wtA = path.join(base, 'wt-a');
        const wtB = path.join(base, 'wt-b');
        const cpDir = path.join(base, 'cp.git');
        await fs.mkdir(wtA, { recursive: true });
        await fs.mkdir(wtB, { recursive: true });
        await fs.writeFile(path.join(wtA, 'doc.txt'), 'before\n', 'utf8');
        await fs.writeFile(path.join(wtB, 'doc.txt'), 'after\n', 'utf8');

        const rt = new ReadTracker();
        const beforeBuf = await fs.readFile(path.join(wtA, 'doc.txt'));
        rt.record(path.join(wtA, 'doc.txt'), beforeBuf, Date.now());
        const prepared = await prepareFileMutation(wtA, nestedAppData, 'write_file', { path: 'doc.txt', content: 'after\n' }, rt);

        let sawOriginalOnDiskDuringBeforeReplace = false;
        const committed = await commitFileMutation(wtA, cpDir, prepared, rt, undefined, async (cp) => {
            assert.ok(cp.workspace, 'checkpoint must always record canonical workspace');
            sawOriginalOnDiskDuringBeforeReplace = (await fs.readFile(path.join(wtA, 'doc.txt'), 'utf8')) === 'before\n';
        });
        assert.equal(sawOriginalOnDiskDuringBeforeReplace, true, 'durable receipt must be persisted before file replacement hits disk');
        assert.equal(await fs.readFile(path.join(wtA, 'doc.txt'), 'utf8'), 'after\n');

        // Wrong worktree restore must be rejected
        const wrongWtOutcome = await restoreFileMutation(wtB, nestedAppData, cpDir, 'doc.txt', committed.checkpoint);
        assert.equal(wrongWtOutcome, 'conflict');
        assert.equal(await fs.readFile(path.join(wtB, 'doc.txt'), 'utf8'), 'after\n');

        // Canonical checkout writer lease blocks concurrent lease acquisition
        const threads = new Threads(path.join(base, 'threads-lease'));
        const release1 = threads.tryAcquireCheckoutLease(wtA);
        assert.ok(release1);
        assert.equal(threads.isCheckoutBusy(wtA), true);
        assert.equal(threads.tryAcquireCheckoutLease(wtA), null);
        release1();
        assert.equal(threads.isCheckoutBusy(wtA), false);
        await threads.shutdown();
    } finally {
        await fs.rm(base, { recursive: true, force: true });
    }
});

test('host verification regressions: download staging/pinning, lock reclaim race, git literal pathspecs, geo retry, live mode lease, pending edit reconciliation, web SSRF', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-host-regressions-'));
    const prevNet = getActiveNetworkConfig();
    try {
        // 1. DownloadManager: symlinked root rejection, sync reservation race, transfer-owned staging preserves existing .part, strict atomic publish
        let releaseSlowResponse!: () => void;
        const slowServer = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '10' });
            res.write('01234');
            releaseSlowResponse = () => {
                if (!res.writableEnded) res.end('56789');
            };
        });
        await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
        const port = (slowServer.address() as { port: number }).port;
        try {
            const dlData = path.join(base, 'dl-data');
            const realProj = path.join(base, 'dl-proj');
            const symlinkRoot = path.join(base, 'dl-root-link');
            await fs.mkdir(dlData, { recursive: true });
            await fs.mkdir(path.join(realProj, 'downloads'), { recursive: true });
            await fs.symlink(realProj, symlinkRoot);

            const dm = new DownloadManager(dlData, () => undefined);
            // Symlinked authorized root must be rejected
            await assert.rejects(
                dm.start({ url: `http://127.0.0.1:${port}/a.bin`, filename: 'a.bin', route: 'direct' }, symlinkRoot),
                /downloadUnsafeDestination/,
            );

            // Existing user `report.zip.part` must never be deleted when starting or cancelling `report.zip`
            const userExistingPart = path.join(realProj, 'downloads', 'report.zip.part');
            await fs.writeFile(userExistingPart, 'unrelated-valid-part', 'utf8');

            // Two concurrent starts for the same destination: synchronous reservation blocks the second
            const start1 = dm.start({ url: `http://127.0.0.1:${port}/report.zip`, filename: 'report.zip', route: 'direct' }, realProj);
            const start2 = dm.start({ url: `http://127.0.0.1:${port}/report.zip`, filename: 'report.zip', route: 'direct' }, realProj);
            const [res1, res2] = await Promise.allSettled([start1, start2]);
            assert.equal(res1.status, 'fulfilled');
            assert.equal(res2.status, 'rejected');
            assert.match(String(res2.reason), /already uses this destination/i);

            // Cancel transfer and confirm user's unrelated report.zip.part is untouched
            await dm.act(res1.value.id, 'cancel');
            releaseSlowResponse?.();
            assert.equal(await fs.readFile(userExistingPart, 'utf8'), 'unrelated-valid-part');

            // publishExclusive must fail cleanly on EXDEV/EPERM/ENOTSUP without falling back to copyFile
            const stageFile = path.join(realProj, 'downloads', '.xratu-dl-test.part');
            const finalFile = path.join(realProj, 'downloads', 'atomic-only.bin');
            await fs.writeFile(stageFile, 'payload', 'utf8');
            for (const code of ['EXDEV', 'EPERM', 'ENOTSUP'] as const) {
                await assert.rejects(
                    publishExclusive(stageFile, finalFile, async () => {
                        const err = new Error(`simulated ${code}`) as NodeJS.ErrnoException;
                        err.code = code;
                        throw err;
                    }),
                    /downloadAtomicPublishUnsupported/,
                );
                await assert.rejects(fs.lstat(finalFile), { code: 'ENOENT' });
            }
            dm.shutdown();
        } finally {
            releaseSlowResponse?.();
            await new Promise<void>((resolve) => slowServer.close(() => resolve()));
        }

        // 2. Concurrent stale profile lock reclamation: exactly one wins and winner's lock remains intact
        const lockRaceDir = path.join(base, 'lock-race');
        await fs.mkdir(lockRaceDir, { recursive: true });
        const lockFile = path.join(lockRaceDir, 'xratu-service.lock');
        await fs.writeFile(lockFile, `${JSON.stringify({
            version: 1,
            pid: 999_999_999,
            host: 'desktop',
            startedAt: '2020-01-01T00:00:00.000Z',
        })}\n`, 'utf8');
        const raceResults = await Promise.allSettled([
            acquireProfileLock(lockRaceDir, 'desktop'),
            acquireProfileLock(lockRaceDir, 'headless'),
            acquireProfileLock(lockRaceDir, 'desktop'),
        ]);
        const winners = raceResults.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof acquireProfileLock>>> => r.status === 'fulfilled');
        const losers = raceResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        assert.equal(winners.length, 1, `expected exactly 1 lock winner, got ${winners.length}`);
        assert.equal(losers.length, 2);
        for (const loser of losers) {
            assert.ok(loser.reason instanceof ProfileAlreadyOwnedError, `expected ProfileAlreadyOwnedError, got ${loser.reason}`);
        }
        const liveLockContent = JSON.parse(await fs.readFile(lockFile, 'utf8')) as { pid: number };
        assert.equal(liveLockContent.pid, process.pid, 'winner lockfile must still exist and belong to current process');
        await winners[0].value.release();

        // 3. Git literal pathspec enforcement: wildcards / :(glob) never expand to tracked private files
        const gitWs = path.join(base, 'git-literal');
        const nestedApp = path.join(gitWs, '.xratu-appdata');
        await fs.mkdir(nestedApp, { recursive: true });
        execFileSync('git', ['init', '-b', 'main'], { cwd: gitWs, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitWs, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitWs, stdio: 'ignore' });
        await fs.writeFile(path.join(gitWs, 'tracked.txt'), 'v1\n', 'utf8');
        await fs.writeFile(path.join(nestedApp, 'secret.txt'), 'secret-v1\n', 'utf8');
        execFileSync('git', ['add', 'tracked.txt', '.xratu-appdata/secret.txt'], { cwd: gitWs, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'init'], { cwd: gitWs, stdio: 'ignore' });
        await fs.writeFile(path.join(gitWs, 'tracked.txt'), 'v2\n', 'utf8');
        await fs.writeFile(path.join(nestedApp, 'secret.txt'), 'secret-v2\n', 'utf8');

        const globDiff = await getGitFileDiff(gitWs, ':(glob)**', false, nestedApp);
        assert.deepEqual(globDiff.lines, [], ':(glob)** pathspec magic must not expand to tracked files');
        const starDiff = await getGitFileDiff(gitWs, '*', false, nestedApp);
        assert.deepEqual(starDiff.lines, [], 'wildcard * must be treated literally and not expand to tracked files');
        const secretWildcard = await getGitFileDiff(gitWs, '.xratu-appdata/*', false, nestedApp);
        assert.deepEqual(secretWildcard.lines, [], 'private wildcard must never leak tracked appData file');
        const normalDiff = await getGitFileDiff(gitWs, 'tracked.txt', false, nestedApp);
        assert.ok(normalDiff.lines.some((l) => l.includes('+v2')), 'normal literal tracked file diff still works');

        // 4. Geo-block retry regex & OpenCode CLI retry classification
        assert.equal(GEO_BLOCK_TEXT_RE.test('This model is not supported in your country/region'), true);
        assert.equal(GEO_BLOCK_TEXT_RE.test('Service is not supported in your region'), true);
        const retryGeo = classifyOpenCodeCliRetryError('Provider error: not supported in your country/region');
        assert.equal(retryGeo.rotatable, true);
        assert.equal(retryGeo.kind, 'geo_blocked');
        const retry429 = classifyOpenCodeCliRetryError('HTTP 429 Free usage exceeded');
        assert.equal(retry429.rotatable, true);
        assert.equal(retry429.kind, 'rate_limited');
        const retry401 = classifyOpenCodeCliRetryError('HTTP 401 Invalid API key');
        assert.equal(retry401.rotatable, false);

        // 5. Pending edit receipt reconciliation on load/recovery (applied vs failed vs created-missing)
        const recWs = path.join(base, 'reconcile-ws');
        const recData = path.join(base, 'reconcile-data');
        const projectId = randomUUID();
        const storageRoot = path.join(recData, 'projects', projectId);
        const cpDir = path.join(storageRoot, 'checkpoints.git');
        await fs.mkdir(recWs, { recursive: true });
        await fs.mkdir(storageRoot, { recursive: true });
        await fs.writeFile(path.join(recWs, 'applied.txt'), 'post-edit\n', 'utf8');
        await fs.writeFile(path.join(recWs, 'rolled.txt'), 'pre-edit\n', 'utf8');

        const cpApplied = await saveEditCheckpoint(cpDir, Buffer.from('pre-edit\n'), Buffer.from('post-edit\n'));
        const cpFailed = await saveEditCheckpoint(cpDir, Buffer.from('pre-edit\n'), Buffer.from('post-edit\n'));
        const cpCreatedMissing = await saveEditCheckpoint(cpDir, Buffer.alloc(0), Buffer.from('brand-new\n'));

        assert.equal(
            await reconcilePendingEditCheckpoint(recWs, recData, 'applied.txt', { ...cpApplied, workspace: recWs }),
            'applied',
        );
        assert.equal(
            await reconcilePendingEditCheckpoint(recWs, recData, 'rolled.txt', { ...cpFailed, workspace: recWs }),
            'failed',
        );
        assert.equal(
            await reconcilePendingEditCheckpoint(recWs, recData, 'missing-new.txt', { ...cpCreatedMissing, created: true, workspace: recWs }),
            'failed',
        );

        const sessionStore = new LocalSessionStore(storageRoot);
        const createdSession = await sessionStore.create(recWs, 'xratu');
        const loaded = await sessionStore.load(createdSession.id);
        assert.ok(loaded);
        const runId = randomUUID();
        const editAppliedId = randomUUID();
        const editFailedId = randomUUID();
        await sessionStore.save(createdSession.id, {
            ...loaded,
            uiHistory: [{
                id: runId,
                role: 'assistant',
                content: '',
                status: 'interrupted',
                createdAt: Date.now(),
                edit: {
                    id: editAppliedId,
                    state: 'pending',
                    diff: { file: 'applied.txt', added: 1, removed: 1, lines: ['-pre-edit', '+post-edit'] },
                    toolName: 'edit_file',
                },
                edits: [
                    {
                        id: editAppliedId,
                        state: 'pending',
                        diff: { file: 'applied.txt', added: 1, removed: 1, lines: ['-pre-edit', '+post-edit'] },
                        toolName: 'edit_file',
                    },
                    {
                        id: editFailedId,
                        state: 'pending',
                        diff: { file: 'rolled.txt', added: 1, removed: 1, lines: ['-pre-edit', '+post-edit'] },
                        toolName: 'edit_file',
                    },
                ],
                checkpoint: { ...cpApplied, workspace: recWs },
                checkpoints: {
                    [editAppliedId]: { ...cpApplied, workspace: recWs },
                    [editFailedId]: { ...cpFailed, workspace: recWs },
                },
            }],
        });

        const recThreads = new Threads(recData);
        const project: ProjectedProject = { id: projectId, name: 'rec', path: recWs, sessionId: createdSession.id };
        const readReply = await recThreads.handle(project, { type: 'readThread', projectId, sessionId: createdSession.id });
        assert.equal(readReply.status, 'thread');
        const msg = readReply.thread.messages[0];
        assert.equal(msg.edits?.[0].state, 'applied', 'pending edit matching post-edit hash must reconcile to applied');
        assert.equal(msg.edits?.[1].state, 'failed', 'pending edit matching pre-edit hash must reconcile to failed');

        // Reconciled applied edit must remain restorable via restoreEdit
        const restoreReply = await recThreads.handle(project, {
            type: 'restoreEdit',
            projectId,
            sessionId: createdSession.id,
            runId,
            editId: editAppliedId,
        });
        assert.equal(restoreReply.status, 'thread');
        assert.equal(await fs.readFile(path.join(recWs, 'applied.txt'), 'utf8'), 'pre-edit\n');

        // 6. Live mode change enforces checkout writer lease & CLI engine confirmation before mutating turn.mode
        const liveSessionId = randomUUID();
        let cliModeCalls = 0;
        let cliReturnOk = false;
        const fakeRun = {
            id: randomUUID(),
            projectId,
            projectName: 'rec',
            workspace: recWs,
            workspaceIdentity: recWs.toLowerCase(),
            checkpointDir: cpDir,
            engineId: 'codex' as const,
            mode: 'plan' as const,
            createdAt: Date.now(),
            abort: new AbortController(),
            snapshot: loaded,
            text: '',
            pendingTextDelta: '',
            pendingThinkingDelta: '',
            pendingToolDeltas: new Map<string, string>(),
            filesRead: new Set<string>(),
            edits: [],
            steps: [],
            queued: [],
            workWaits: new Set<string>(),
            checkpoints: {},
            preparedEdits: new Map(),
            denialFeedback: new Map(),
            readTracker: new ReadTracker(),
            mcpTools: new Map(),
            disabledSkills: [],
            childNotices: new Map(),
            deliveredChildNotices: new Set<string>(),
            done: Promise.resolve(),
            activeCliHandle: {
                steer: async () => false,
                interrupt: async () => undefined,
                updateLiveOptions: async () => {
                    cliModeCalls += 1;
                    return cliReturnOk;
                },
                done: Promise.resolve({ exitCode: 0, stderr: '' }),
            },
            commandContext: { endpoint: 'http://127.0.0.1:1/v1', model: 'codex' },
        };
        // Inject active run into Threads' active map via normalized workspace identity
        const canonId = (await fs.realpath(recWs));
        fakeRun.workspaceIdentity = process.platform === 'win32' ? canonId.toLowerCase() : canonId;
        (recThreads as unknown as { active: Map<string, unknown> }).active.set(liveSessionId, fakeRun);

        // Busy checkout lease must reject promoting plan -> ask BEFORE calling CLI engine
        const releaseBusy = recThreads.tryAcquireCheckoutLease(recWs);
        assert.ok(releaseBusy);
        const busyRes = await recThreads.handle(project, {
            type: 'updateLiveSessionOptions',
            projectId,
            sessionId: liveSessionId,
            mode: 'ask',
        });
        assert.equal(busyRes.status, 'error');
        assert.equal(busyRes.code, 'turnBusy');
        assert.equal(fakeRun.mode, 'plan');
        assert.equal(cliModeCalls, 0);
        releaseBusy();

        // When CLI engine rejects updateLiveOptions (returns false), turn.mode must remain 'plan'
        cliReturnOk = false;
        const deniedLive = await recThreads.handle(project, {
            type: 'updateLiveSessionOptions',
            projectId,
            sessionId: liveSessionId,
            mode: 'ask',
        });
        assert.equal(deniedLive.status, 'error');
        assert.equal(deniedLive.code, 'invalidRequest');
        assert.equal(fakeRun.mode, 'plan');
        assert.equal(cliModeCalls, 1);

        // When CLI engine confirms updateLiveOptions (returns true), turn.mode updates
        cliReturnOk = true;
        const okLive = await recThreads.handle(project, {
            type: 'updateLiveSessionOptions',
            projectId,
            sessionId: liveSessionId,
            mode: 'ask',
        });
        assert.equal(okLive.status, 'thread');
        assert.equal(fakeRun.mode, 'ask');
        (recThreads as unknown as { active: Map<string, unknown> }).active.delete(liveSessionId);
        await recThreads.shutdown();

        // 7. Web tool SSRF guard on pinned Mihomo & custom proxy routes
        // 7a. Custom proxy must enforce local public-IP validation before forwarding
        applyNetworkConfig({ offline: false, proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890', noProxy: '' });
        let forwardedCustom = false;
        const customTransport = createWebToolTransport('inherit', {
            validatePublicUrl: async () => { throw new Error('Blocked host resolving to private address.'); },
            fetcher: async () => { forwardedCustom = true; return new Response('ok'); },
        });
        assert.equal(customTransport.proxied, false);
        await assert.rejects(customTransport.fetcher('https://rebind.example.test/secret'), /private address/i);
        assert.equal(forwardedCustom, false, 'custom proxy route must not forward blocked SSRF URL');

        // 7b. Built-in Mihomo pinned node does NOT enforce remote SSRF rules -> must validate locally before forwarding
        const fakeMihomo = {
            isRunning: () => true,
            isBypassingVpnTunnel: () => false,
            getNodeById: (id: string) => (id === 'us-1' ? { id: 'us-1', enabled: true, name: 'US-1' } : undefined),
            getMuxProxyUrl: (user: string) => `http://${user}:secret@127.0.0.1:17890`,
            describeRoute: () => 'US-1',
        } as unknown as MihomoManager;
        setMihomoManager(fakeMihomo);
        applyNetworkConfig({ offline: false, proxyMode: 'builtin', proxyUrl: '', noProxy: '' });

        const pinnedDecision = resolveProxyUrlForRoute('https://rebind.example.test/', 'node:us-1', { subsystem: 'threads', isWebTool: true });
        assert.equal(pinnedDecision.enforcesRemoteSsrfGuard, false);
        let forwardedPinned = false;
        const pinnedTransport = createWebToolTransport('node:us-1', {
            validatePublicUrl: async () => { throw new Error('Blocked host resolving to private address.'); },
            fetcher: async () => { forwardedPinned = true; return new Response('ok'); },
        });
        assert.equal(pinnedTransport.proxied, false);
        await assert.rejects(pinnedTransport.fetcher('https://rebind.example.test/secret'), /private address/i);
        assert.equal(forwardedPinned, false, 'pinned Mihomo node must not forward blocked SSRF URL');

        // 7c. Built-in Mihomo `web` mux route DOES enforce remote SSRF guard
        const webDecision = resolveProxyUrlForRoute('https://example.com/', 'auto', { subsystem: 'threads', isWebTool: true });
        assert.equal(webDecision.enforcesRemoteSsrfGuard, true);
        let localDnsCalledForWebMux = false;
        let forwardedWebMux = false;
        const webTransport = createWebToolTransport('auto', {
            validatePublicUrl: async () => { localDnsCalledForWebMux = true; return new URL('https://example.com/'); },
            fetcher: async () => { forwardedWebMux = true; return new Response('ok'); },
        });
        assert.equal(webTransport.proxied, true);
        await webTransport.fetcher('https://example.com/');
        assert.equal(localDnsCalledForWebMux, false);
        assert.equal(forwardedWebMux, true);
    } finally {
        setMihomoManager(null);
        applyNetworkConfig(prevNet);
        await fs.rm(base, { recursive: true, force: true });
    }
});
