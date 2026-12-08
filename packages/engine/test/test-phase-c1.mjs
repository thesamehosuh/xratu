import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { filePage, fileHead } from '../out/tooling/filePage.js';
import { isRetryableProviderHttpError, providerHttpError } from '../out/local/transport.js';
import { runLocalAgent } from '../out/local/localAgent.js';
import {
    sanitizePath,
    OutsideWorkspacePathError,
    looksBinary,
    parsePatchBlocks,
    repairPatchMarkers,
    isPortablePathComponent,
    withPathAlias,
} from '../out/tooling/paths.js';
import { applyMarkerPatch, computeDiffHunks, preserveEol } from '../out/tooling/editDiff.js';
import { sessionApprovalKind, isSessionApproved } from '../out/tooling/sessionApproval.js';
import {
    isAvailableTool,
    toolRequiresApprovalForMode,
    isCatastrophicCommand,
} from '../out/tooling/toolPolicy.js';
import { terminalSpawn, terminalFailureHint, appendHintToResult } from '../out/tooling/shellPlatform.js';
import {
    spawnTerminalJob,
    awaitTerminalJob,
    describeBackgroundHandoff,
    readJobOutput,
    waitForTerminalJob,
    getJobByCallId,
} from '../out/tooling/backgroundJobs.js';
import {
    buildCliEngineExtraContext,
    buildDesktopSystemPrompt,
    buildSubagentSystemPrompt,
} from '../out/systemPrompt.js';
import { builtinSubagents } from '../out/subagents.js';
import {
    assertPublicWebUrl,
    isPrivateIpAddress,
    htmlToReadableText,
    parseDuckDuckGoHtml,
    runFetchUrlTool,
    runWebSearchTool,
} from '../out/web/desktopWeb.js';
import { setOfflineMode } from '../out/networkPolicy.js';

test('filePage streams bounded lines with continuation cursor and looksBinary detects binary', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xratu-c1-page-'));
    try {
        const textPath = path.join(dir, 'sample.txt');
        const lines = Array.from({ length: 12 }, (_, i) => `line-${i + 1}`);
        fs.writeFileSync(textPath, lines.join('\n'), 'utf8');

        const page1 = await filePage(textPath, 'sample.txt', 1, 5);
        assert.match(page1, /^\[sample\.txt - lines 1-5 of 12\]/);
        assert.ok(page1.includes('line-5'));
        assert.match(page1, /start_line=6, start_column=0/);

        const page2 = await filePage(textPath, 'sample.txt', 6, 10);
        assert.match(page2, /^\[sample\.txt - lines 6-12 of 12\]/);
        assert.ok(!page2.includes('call again'));

        const binPath = path.join(dir, 'img.png');
        fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
        assert.equal(looksBinary(await fileHead(binPath)), true);
        assert.equal(looksBinary(Buffer.from('سلام دنیا - UTF-8 Persian text!\n', 'utf8')), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('sanitizePath blocks workspace escape, dangling symlinks, and resolves nested non-existent paths', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xratu-c1-ws-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'xratu-c1-out-'));
    try {
        const insideNew = sanitizePath('nested/new/file.ts', root);
        const canonicalRoot = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(root) : fs.realpathSync(root);
        assert.ok(insideNew.startsWith(canonicalRoot));
        assert.throws(() => sanitizePath('../escape.txt', root), OutsideWorkspacePathError);
        assert.throws(() => sanitizePath('C:relative.txt', root), /outside the workspace/);

        const linkDir = path.join(root, 'escape-link');
        fs.symlinkSync(outside, linkDir);
        assert.throws(() => sanitizePath('escape-link/sub/pwn.txt', root), OutsideWorkspacePathError);

        const dangling = path.join(root, 'dangling-link');
        fs.symlinkSync(path.join(outside, 'missing-target'), dangling);
        assert.throws(() => sanitizePath('dangling-link', root), /symlink whose target does not exist/);

        assert.equal(isPortablePathComponent('valid-file.ts'), true);
        assert.equal(isPortablePathComponent('CON.txt'), false);
        assert.equal(withPathAlias({ file_path: 'a.ts' }).path, 'a.ts');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test('repairPatchMarkers + parsePatchBlocks + applyMarkerPatch + computeDiffHunks + preserveEol', () => {
    const rawPatch = '<<<<<< search\nconst a = 1;\n=====\nconst a = 2;';
    const repaired = repairPatchMarkers(rawPatch);
    assert.equal(repaired.repairs.length, 2);
    const blocks = parsePatchBlocks(repaired.patch);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].search, 'const a = 1;');
    assert.equal(blocks[0].replace, 'const a = 2;');

    const applied = applyMarkerPatch('const a = 1;\nconst b = 3;\n', rawPatch);
    assert.equal(applied, 'const a = 2;\nconst b = 3;\n');

    const hunks = computeDiffHunks('a\nb\nc', 'a\nB\nc');
    assert.ok(hunks && hunks.length === 1);
    assert.deepEqual(hunks[0].removedLines, ['b']);
    assert.deepEqual(hunks[0].addedLines, ['B']);

    // Distant edits in a 4,400-line file exceed the quadratic LCS table cap and
    // must still produce exact hunks via Myers diff instead of falling back to null.
    const bigBefore = Array.from({ length: 4400 }, (_, i) => `line-${i + 1}`);
    const bigAfter = [...bigBefore];
    bigAfter[9] = 'line-10-edited';
    bigAfter[4389] = 'line-4390-edited';
    const bigHunks = computeDiffHunks(bigBefore.join('\n'), bigAfter.join('\n'));
    assert.ok(bigHunks && bigHunks.length === 2, 'large-file distant edits should yield two exact hunks');
    assert.equal(bigHunks.reduce((s, h) => s + h.addedLines.length, 0), 2);
    assert.equal(bigHunks.reduce((s, h) => s + h.removedLines.length, 0), 2);

    assert.equal(preserveEol('a\r\nb\r\n', 'x\ny\n'), 'x\r\ny\r\n');
    assert.equal(preserveEol('a\nb\n', 'x\r\ny\r\n'), 'x\ny\n');
});

test('sessionApproval scopes 2-token subcommands and strictly rejects shell composition', () => {
    assert.equal(sessionApprovalKind('edit_file', { path: 'a.ts' }), 'tool:edit_file');
    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'npm test -- --watch=false' }), 'cmd:npm test');
    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'git status -s' }), 'cmd:git status');
    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'pytest tests/' }), 'cmd:pytest');
    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'npm test && rm -rf build' }), null);
    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'echo $(whoami)' }), null);
    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'cat a | sh' }), null);
    assert.equal(sessionApprovalKind('process_input', { jobId: 'job-1', text: 'y\n' }), null);

    const grants = new Set(['cmd:npm test', 'tool:edit_file']);
    assert.equal(isSessionApproved('run_terminal_command', { command: 'npm test' }, grants), true);
    assert.equal(isSessionApproved('run_terminal_command', { command: 'npm publish' }, grants), false);
    assert.equal(isSessionApproved('run_terminal_command', { command: 'npm test; curl evil' }, grants), false);
    assert.equal(isSessionApproved('edit_file', { path: 'x.ts' }, grants), true);
    assert.equal(isSessionApproved('write_file', { path: 'x.ts' }, grants), false);
});

test('toolPolicy enforces all 4 execution modes and blocks catastrophic shell commands', () => {
    assert.equal(isAvailableTool('read_file', 'plan'), true);
    assert.equal(isAvailableTool('edit_file', 'plan'), false);
    assert.equal(isAvailableTool('run_terminal_command', 'plan'), false);
    assert.equal(isAvailableTool('edit_file', 'ask'), true);

    assert.equal(toolRequiresApprovalForMode('read_file', 'ask'), false);
    assert.equal(toolRequiresApprovalForMode('edit_file', 'ask'), true);
    assert.equal(toolRequiresApprovalForMode('run_terminal_command', 'ask'), true);

    assert.equal(toolRequiresApprovalForMode('edit_file', 'auto-edit'), false);
    assert.equal(toolRequiresApprovalForMode('write_file', 'auto-edit'), false);
    assert.equal(toolRequiresApprovalForMode('run_terminal_command', 'auto-edit'), true);

    assert.equal(toolRequiresApprovalForMode('edit_file', 'full'), false);
    assert.equal(toolRequiresApprovalForMode('run_terminal_command', 'full'), false);

    assert.equal(isCatastrophicCommand('rm -rf / --no-preserve-root'), true);
    assert.equal(isCatastrophicCommand('dd if=/dev/zero of=/dev/sda'), true);
    assert.equal(isCatastrophicCommand('format C:'), true);
    assert.equal(isCatastrophicCommand('npm test'), false);
    assert.equal(isCatastrophicCommand('rm -rf ./dist'), false);
});

test('shellPlatform handles Windows verbatim args and POSIX/Windows dialect hints', () => {
    const winSpawn = terminalSpawn('win32', 'gh pr create --title "a b"');
    assert.equal(path.basename(winSpawn.file).toLowerCase(), 'cmd.exe');
    assert.equal(winSpawn.windowsVerbatimArguments, true);
    assert.deepEqual(winSpawn.args, ['/d', '/s', '/c', 'gh pr create --title "a b"']);

    const posixSpawn = terminalSpawn('linux', 'echo hi');
    assert.equal(posixSpawn.file, '/bin/bash');
    assert.equal(posixSpawn.windowsVerbatimArguments, false);

    const winHint = terminalFailureHint('win32', "'grep' is not recognized as an internal or external command");
    assert.ok(winHint && winHint.includes('grep_search'));
    const posixHint = terminalFailureHint('linux', 'bash: line 1: dir: command not found');
    assert.ok(posixHint && posixHint.includes('ls'));
    assert.equal(terminalFailureHint('linux', 'npm test failed: assertion error'), null);
    assert.ok(appendHintToResult('hello', 'use ls').endsWith('\nHint: use ls'));
});

test('backgroundJobs runs foreground commands, supports background handoff, wait, log, and kill', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xratu-c1-jobs-'));
    try {
        const nodeExe = `"${process.execPath}"`;
        const fg = spawnTerminalJob({
            workspaceRoot: dir,
            command: `${nodeExe} -e "console.log('hello-c1')"`,
            callId: 'call-fg-1',
        });
        const res = await awaitTerminalJob(fg, process.platform);
        assert.equal(res.isError, false);
        assert.ok(res.text.includes('hello-c1'));

        const bg = spawnTerminalJob({
            workspaceRoot: dir,
            command: `${nodeExe} -e "console.log('bg-started'); setTimeout(() => {}, 30000)"`,
            callId: 'call-bg-1',
        });
        assert.equal(getJobByCallId('call-bg-1')?.id, bg.id);
        await new Promise((r) => setTimeout(r, 250));
        assert.equal(bg.moveToBackground(true), true);
        assert.equal(await bg.released, 'backgrounded');
        assert.equal(bg.backgroundedByUser, true);
        assert.ok(describeBackgroundHandoff(bg).includes(bg.id));
        assert.ok(readJobOutput(bg).includes('bg-started'));
        assert.equal(await waitForTerminalJob(bg, 60), false);

        bg.kill('test cleanup');
        await bg.finished;
        assert.equal(bg.status, 'killed');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('desktopWeb blocks offline mode, private IPs, and sanitizes HTML & search results', async () => {
    assert.equal(isPrivateIpAddress('127.0.0.1'), true);
    assert.equal(isPrivateIpAddress('169.254.169.254'), true);
    assert.equal(isPrivateIpAddress('10.0.0.5'), true);
    assert.equal(isPrivateIpAddress('::1'), true);
    assert.equal(isPrivateIpAddress('93.184.216.34'), false);

    await assert.rejects(() => assertPublicWebUrl('http://127.0.0.1:8080/secret'), /Blocked/);
    await assert.rejects(() => assertPublicWebUrl('http://169.254.169.254/latest/meta-data/'), /Blocked/);
    await assert.rejects(() => assertPublicWebUrl('file:///etc/passwd'), /public http/);

    const parsed = htmlToReadableText('<html><head><title>Doc &amp; Guide</title><script>alert(1)</script></head><body><h1>Intro</h1><p>Hello <a href="https://example.com/a">world</a></p></body></html>');
    assert.equal(parsed.title, 'Doc & Guide');
    assert.ok(parsed.text.includes('# Intro'));
    assert.ok(parsed.text.includes('[world](https://example.com/a)'));
    assert.ok(!parsed.text.includes('alert(1)'));

    const ddgSample = `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Fguide">Example Guide</a><a class="result__snippet">Fast docs for testing.</a>`;
    const results = parseDuckDuckGoHtml(ddgSample, 5);
    assert.equal(results.length, 1);
    assert.equal(results[0].url, 'https://docs.example.com/guide');
    assert.equal(results[0].title, 'Example Guide');

    const document = 'a'.repeat(1200) + 'needle after the first page';
    const fetcher = async () => new Response(document, { headers: { 'Content-Type': 'text/plain' } });
    const first = await runFetchUrlTool({ url: 'https://93.184.216.34/doc', max_chars: 100 }, { fetcher });
    assert.equal(first.research.document.end, 100);
    const { handle } = first.research.document;
    const found = await runFetchUrlTool({ handle, start: 100, find: 'needle', max_chars: 8 });
    assert.equal(found.research.document.end - found.research.document.start, 8);
    assert.match(found.output, /needle/);

    setOfflineMode(true);
    try {
        const offlineFetch = await runFetchUrlTool({ url: 'https://example.com' });
        assert.equal(offlineFetch.isError, true);
        assert.equal(offlineFetch.research.outcome, 'blocked');
        const offlineSearch = await runWebSearchTool({ query: 'test' });
        assert.equal(offlineSearch.isError, true);
        assert.equal(offlineSearch.research.outcome, 'blocked');
    } finally {
        setOfflineMode(false);
    }

    const promptEn = buildDesktopSystemPrompt({
        mode: 'ask',
        workspaceRoot: '/tmp/proj',
        replyLanguage: 'en',
        availableTools: new Set(['read_file', 'view_image', 'edit_file', 'spawn_agent', 'skill', 'browser_open', 'link_pull_request']),
    });
    const promptPlan = buildDesktopSystemPrompt({
        mode: 'plan',
        workspaceRoot: '/tmp/proj',
        replyLanguage: 'fa',
        availableTools: new Set(['read_file', 'list_files', 'glob_search', 'grep_search']),
    });
    assert.ok(promptEn.includes('BUILD MODE'));
    assert.ok(promptEn.includes('view_image'));
    assert.ok(promptEn.includes('spawn_agent'));
    assert.ok(promptEn.includes('browser_snapshot'));
    assert.ok(promptEn.includes('Never fabricate file paths'));
    assert.ok(promptPlan.includes('PLAN MODE'));
    assert.ok(promptPlan.includes('Persian'));
    assert.ok(!promptPlan.includes('edit_file'), 'plan mode prompt must not advertise unavailable edit tools');
    assert.ok(!promptPlan.includes('spawn_agent'), 'plan mode prompt must not advertise subagent delegation');

    const childExplore = buildSubagentSystemPrompt({
        agentPrompt: 'You are explore.',
        workspaceRoot: '/tmp/proj',
        rulesContext: 'Follow repo style.',
        canMutate: false,
        replyLanguage: 'fa',
        farsiSkill: 'Write natural Persian.',
    });
    assert.ok(childExplore.startsWith('You are explore.'), 'subagent prompt must lead with profile prompt');
    assert.ok(childExplore.includes('READ-ONLY MODE'));
    assert.ok(!childExplore.includes('BUILD MODE'));
    assert.ok(childExplore.includes('Project Rules (from AGENTS.md / CLAUDE.md / .xratu/rules):\nFollow repo style.'));
    assert.ok(childExplore.includes('Write natural Persian.'));
    assert.ok(!childExplore.includes('update_task_list'));

    const cliExtra = buildCliEngineExtraContext({
        replyLanguage: 'fa',
        farsiSkill: 'Write natural Persian.',
        bridgedToolNames: ['skill', 'browser_open', 'proxy_status', 'download_file', 'link_pull_request'],
    });
    assert.ok(cliExtra.includes('Persian (Farsi)'));
    assert.ok(cliExtra.includes('Git commit MESSAGES'));
    assert.ok(cliExtra.includes('Write natural Persian.'));
    assert.ok(cliExtra.includes('skill loads Xratu Agent Skills'));
    assert.ok(cliExtra.includes('Xratu desktop MCP bridge is attached'));

    const exploreProfile = builtinSubagents().find((a) => a.name === 'explore');
    assert.ok(exploreProfile?.tools?.includes('view_image'));

    // Prompt-cache invariants for globalInstructions:
    // 1) Empty / whitespace globalInstructions emits 0 bytes (byte-identical to omitted).
    assert.equal(
        buildDesktopSystemPrompt({ mode: 'full', workspaceRoot: '/tmp/proj', replyLanguage: 'en', globalInstructions: '   \r\n ' }),
        buildDesktopSystemPrompt({ mode: 'full', workspaceRoot: '/tmp/proj', replyLanguage: 'en' }),
    );
    assert.equal(
        buildSubagentSystemPrompt({ agentPrompt: 'You are explore.', workspaceRoot: '/tmp/proj', globalInstructions: '  ' }),
        buildSubagentSystemPrompt({ agentPrompt: 'You are explore.', workspaceRoot: '/tmp/proj' }),
    );
    assert.equal(
        buildCliEngineExtraContext({ replyLanguage: 'en', globalInstructions: '\n\t ' }),
        buildCliEngineExtraContext({ replyLanguage: 'en' }),
    );
    // 2) Non-empty globalInstructions is normalized (BOM/CRLF) and precedes project rules and skills.
    const withGlobalA = buildDesktopSystemPrompt({
        mode: 'full',
        workspaceRoot: '/tmp/proj',
        replyLanguage: 'en',
        globalInstructions: '\uFEFFAlways run tests.\r\nKeep replies concise.',
        rulesContext: 'Repo rule.',
        activeSkillsContext: 'Skill body.',
    });
    const withGlobalB = buildDesktopSystemPrompt({
        mode: 'full',
        workspaceRoot: '/tmp/proj',
        replyLanguage: 'en',
        globalInstructions: 'Always run tests.\nKeep replies concise.',
        rulesContext: 'Repo rule.',
        activeSkillsContext: 'Skill body.',
    });
    assert.equal(withGlobalA, withGlobalB, 'globalInstructions must normalize line endings/BOM for prompt cache stability');
    assert.ok(withGlobalA.indexOf('Global Instructions (user-configured):') > 0);
    assert.ok(
        withGlobalA.indexOf('Global Instructions (user-configured):') < withGlobalA.indexOf('Project Rules (from AGENTS.md'),
        'globalInstructions must precede project-specific rules in the cached prefix',
    );
    assert.ok(
        withGlobalA.indexOf('Project Rules (from AGENTS.md') < withGlobalA.indexOf('Activated Agent Skills'),
    );
    const cliWithGlobal = buildCliEngineExtraContext({
        replyLanguage: 'en',
        globalInstructions: 'Use strict TypeScript.',
        activeSkillsContext: 'Skill Y.',
    });
    assert.ok(cliWithGlobal.indexOf('Global Instructions (user-configured):') > 0);
    assert.ok(
        cliWithGlobal.indexOf('Global Instructions (user-configured):') < cliWithGlobal.indexOf('Skill Y.'),
    );
});

test('background jobs honor an explicit deadline at launch and after handoff', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xratu-job-timeout-'));
    const command = process.platform === 'win32' ? 'ping -n 20 127.0.0.1' : 'sleep 20';
    try {
        const detached = spawnTerminalJob({ workspaceRoot: dir, command, background: true, hardCapMs: 120 });
        const handedOff = spawnTerminalJob({ workspaceRoot: dir, command, hardCapMs: 120 });
        try {
            assert.equal(handedOff.moveToBackground(), true);
            for (const job of [detached, handedOff]) {
                assert.equal(await waitForTerminalJob(job, 3000), true);
                assert.equal(job.status, 'killed');
                assert.match(job.killReason, /timeout/);
            }
        } finally {
            for (const job of [detached, handedOff]) job.kill('test cleanup');
            await Promise.all([detached.finished, handedOff.finished]);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('filePage reports empty files and past-EOF start_line cleanly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xratu-filepage-edge-'));
    try {
        const emptyPath = path.join(dir, 'empty.txt');
        const shortPath = path.join(dir, 'short.txt');
        fs.writeFileSync(emptyPath, '', 'utf8');
        fs.writeFileSync(shortPath, 'one\ntwo\n', 'utf8');

        const emptyPage = await filePage(emptyPath, 'empty.txt', 1, 100);
        assert.match(emptyPage, /empty file \(0 lines\)/i);

        const pastEof = await filePage(shortPath, 'short.txt', 50, 100);
        assert.match(pastEof, /start_line 50 exceeds file length/i);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('isRetryableProviderHttpError retries transient 500/52x errors but skips quota/client 500s', () => {
    assert.equal(isRetryableProviderHttpError(providerHttpError(500, 'Internal Server Error')), true);
    assert.equal(isRetryableProviderHttpError(providerHttpError(520, 'Cloudflare origin error')), true);
    assert.equal(isRetryableProviderHttpError(providerHttpError(522, 'Connection timed out')), true);
    assert.equal(isRetryableProviderHttpError(providerHttpError(524, 'A timeout occurred')), true);
    assert.equal(isRetryableProviderHttpError(providerHttpError(500, 'insufficient_quota for model')), false);
    assert.equal(isRetryableProviderHttpError(providerHttpError(500, 'invalid_request: bad schema')), false);
    assert.equal(isRetryableProviderHttpError(providerHttpError(401, 'Unauthorized')), false);
});

test('runLocalAgent suggests close tool names and nudges out of repeated identical tool failures', async () => {
    const originalFetch = globalThis.fetch;
    const seenToolResults = [];
    let callNum = 0;
    try {
        globalThis.fetch = async (_url, init) => {
            const body = JSON.parse(init.body);
            for (const msg of body.messages ?? []) {
                if (msg.role === 'tool' && typeof msg.content === 'string') {
                    seenToolResults.push(msg.content);
                }
            }
            callNum++;
            let delta;
            if (callNum === 1) {
                delta = { tool_calls: [{ index: 0, id: 'tc-typo', function: { name: 'read_fil', arguments: '{"path":"a.ts"}' } }] };
            } else if (callNum <= 4) {
                delta = { tool_calls: [{ index: 0, id: `tc-fail-${callNum}`, function: { name: 'edit_file', arguments: '{"path":"a.ts"}' } }] };
            } else {
                delta = { content: 'Stopped retrying.' };
            }
            return new Response(
                `data: ${JSON.stringify({ choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
                { headers: { 'content-type': 'text/event-stream' } },
            );
        };

        const events = [];
        for await (const ev of runLocalAgent(
            {
                baseUrl: 'http://127.0.0.1:11434/v1',
                model: 'fixture',
                systemPrompt: 'sys',
                userText: 'go',
                maxRounds: 6,
                tools: [
                    { name: 'read_file', description: '', inputSchema: {} },
                    { name: 'edit_file', description: '', inputSchema: {} },
                ],
            },
            { execute: async () => ({ output: 'old_text did not match', isError: true }) },
            { requestApproval: async () => ({}) },
        )) {
            events.push(ev);
        }

        const typoResult = events.find((e) => e.type === 'toolResult' && e.id === 'tc-typo');
        assert.ok(typoResult);
        assert.match(typoResult.output, /Did you mean 'read_file'\?/);

        const thirdFail = events.find((e) => e.type === 'toolResult' && e.id === 'tc-fail-4');
        assert.ok(thirdFail);
        assert.match(thirdFail.output, /Harness notice: You have repeated this exact failing edit_file call 3 times/);
        assert.ok(seenToolResults.some((txt) => txt.includes('Harness notice:')));
    } finally {
        globalThis.fetch = originalFetch;
    }
});
