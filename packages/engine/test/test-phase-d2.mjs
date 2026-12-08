import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
    createAgentProfile,
    deleteAgentProfile,
    discoverSubagents,
    filterToolsForSubagent,
    knownAgentRoots,
    parseSubagentDefinition,
    parseTaskToolArgs,
    readAgentProfile,
    saveAgentProfile,
} from '../out/subagents.js';
import { SessionCoordinator } from '../out/sessions/coordinator.js';
import { FileCoordinatorStore } from '../out/sessions/store.js';
import { childSessionView } from '../out/sessions/view.js';
import { executeSessionTool, sessionToolDefinitions } from '../out/sessions/tools.js';
import {
    buildCliEngineInvocation,
    CLI_ENGINES,
    parseCliEngineLine,
    shouldTriggerFallbackModel,
} from '../out/engines/cliEngines.js';
import { knownModelKnowledge } from '../out/modelKnowledge.js';
import { terminalSpawn } from '../out/tooling/shellPlatform.js';
import { isSafeRelativeGitPath } from '../out/tooling/gitStatus.js';

test('subagents discovers built-ins + .xratu/.claude agents, validates tools, and enforces CRUD root containment', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-d2-agents-'));
    const workspace = path.join(tmp, 'repo');
    const home = path.join(tmp, 'home');
    try {
        await fs.mkdir(workspace, { recursive: true });
        await fs.mkdir(home, { recursive: true });

        const filePath = createAgentProfile({
            scope: 'project',
            workspaceRoot: workspace,
            homedir: home,
            name: 'perf-auditor',
            description: 'Audits bundle size and performance regressions',
            prompt: 'Inspect performance hotspots and return exact file paths.',
            tools: ['read_file', 'grep_search'],
            isolation: 'worktree',
            maxRounds: 20,
        });
        const defs = discoverSubagents({
            workspaceRoot: workspace,
            homedir: home,
            validation: { toolNames: new Set(['read_file', 'grep_search', 'edit_file']) },
        });
        const perf = defs.find((d) => d.name === 'perf-auditor');
        assert.ok(perf);
        assert.equal(perf.isolation, 'worktree');
        assert.equal(perf.maxRounds, 20);
        assert.deepEqual(perf.tools, ['read_file', 'grep_search']);

        // Structural recursion deny strips spawn_agent/task even when allow-list is absent
        const filtered = filterToolsForSubagent([
            { name: 'read_file' },
            { name: 'task' },
            { name: 'spawn_agent' },
            { name: 'send_agent' },
            { name: 'edit_file' },
        ], undefined);
        assert.deepEqual(filtered.map((t) => t.name), ['read_file', 'edit_file']);

        const roots = knownAgentRoots({ workspaceRoot: workspace, homedir: home });
        const raw = readAgentProfile(filePath, roots);
        assert.match(raw, /isolation: worktree/);
        saveAgentProfile(filePath, raw.replace('max_rounds: 20', 'max_rounds: 25'), roots);
        assert.equal(parseSubagentDefinition(readAgentProfile(filePath, roots)).maxRounds, 25);

        // Escape outside agent roots must throw
        const outside = path.join(workspace, 'README.md');
        await fs.writeFile(outside, 'secret');
        assert.throws(() => readAgentProfile(outside, roots));

        deleteAgentProfile(filePath, roots);
        assert.equal(discoverSubagents({ workspaceRoot: workspace, homedir: home }).some((d) => d.name === 'perf-auditor'), false);

        const parsed = parseTaskToolArgs({
            subagent_type: 'general',
            prompt: 'Fix tests',
            isolation: 'worktree',
            reasoning_effort: 'high',
        });
        assert.equal(parsed.ok, true);
        if (parsed.ok) {
            assert.equal(parsed.value.isolation, 'worktree');
            assert.equal(parsed.value.reasoningEffort, 'high');
        }
        const inherited = parseTaskToolArgs({ subagent_type: 'explore', prompt: 'Reply OK', model: '' });
        assert.equal(inherited.ok && inherited.value.model, undefined);
        assert.equal(parseTaskToolArgs({ task_id: 'existing', prompt: 'Reply OK', model: ' ' }).ok, true);
        assert.equal(parseTaskToolArgs({ task_id: 'existing', prompt: 'Reply OK', model: 'alternate' }).ok, false);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('SessionCoordinator persists durable child sub-sessions, worktree metadata, follow-ups, wait and views', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-d2-coord-'));
    const storeFile = path.join(tmp, 'children.json');
    try {
        const store = new FileCoordinatorStore(storeFile);
        const coord = await SessionCoordinator.open(store, 2);
        const driver = {
            execute: async (ctx) => {
                await ctx.checkpoint({
                    definition: { model: 'fixture-model', maxRounds: 15 },
                    rows: [
                        { role: 'user', content: JSON.stringify({ sender: 'parent', instruction: 'Audit module' }) },
                        { role: 'assistant', content: 'Audit complete: 0 issues.' },
                    ],
                });
                return 'Audit complete: 0 issues.';
            },
        };
        const child = await coord.create(
            'parent-1',
            'explore',
            'Audit module',
            driver,
            'call-1',
            undefined,
            { path: '/tmp/wt-1', branch: 'xratu/child-1' },
        );
        await coord.send(child.id, 'Audit module', 'parent', 'msg-1');
        const settled = await coord.wait(child.id);
        assert.equal(settled.executions.at(-1)?.state, 'completed');
        assert.equal(settled.worktreeBranch, 'xratu/child-1');
        const view = childSessionView(settled);
        assert.equal(view.worktreeBranch, 'xratu/child-1');
        assert.equal(view.reportState, 'pending');
        assert.ok(view.startedAt > 0);
        assert.ok(view.endedAt >= view.startedAt);
        assert.equal(view.messages.length, 2);

        const tools = sessionToolDefinitions([]);
        assert.deepEqual(tools.map((t) => t.name), ['spawn_agent', 'list_agent_targets', 'send_agent', 'inspect_agents', 'wait_agents', 'stop_agent']);
        const inspect = await executeSessionTool('inspect_agents', {}, {
            run: async () => ({ output: 'ok' }),
            sessions: async () => coord.list(),
        });
        assert.match(inspect.output, /xratu\/child-1/);
        assert.equal(JSON.parse(inspect.output)[0].session_id, coord.list()[0].id);
        await coord.close();

        // Reload persisted durable child sessions from disk
        const reloaded = await SessionCoordinator.open(new FileCoordinatorStore(storeFile), 2);
        assert.equal(reloaded.list().length, 1);
        assert.equal(reloaded.list()[0].worktreeBranch, 'xratu/child-1');
        await reloaded.close();
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('cliEngines builds safe argv arrays and parses Claude Code, Codex and OpenCode JSONL streams + fallback triggers', () => {
    assert.deepEqual(CLI_ENGINES.map((e) => e.id), ['claude', 'codex', 'opencode', 'antigravity']);

    const claudeArgs = buildCliEngineInvocation('claude', {
        prompt: 'Explain auth',
        mode: 'plan',
        model: 'claude-sonnet-4-6',
        nativeSessionId: 'sess-c1',
        cwd: '/repo',
    }).args;
    assert.ok(claudeArgs.includes('--permission-mode') && claudeArgs.includes('plan'));
    assert.ok(claudeArgs.includes('--include-partial-messages'));
    assert.ok(claudeArgs.includes('--settings') && claudeArgs.some((a) => a.includes('"showThinkingSummaries":true')));
    assert.ok(claudeArgs.includes('--resume') && claudeArgs.includes('sess-c1'));
    const startThinkingEvents = parseCliEngineLine('claude', JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '**Planning**\nStart' } },
    }));
    assert.equal(startThinkingEvents.length, 1);
    assert.equal(startThinkingEvents[0].type, 'thinking');
    assert.equal(startThinkingEvents[0].newBlock, true);

    const codexArgs = buildCliEngineInvocation('codex', {
        prompt: 'Run tests',
        mode: 'ask',
        cwd: '/repo',
    }).args;
    assert.deepEqual(codexArgs.slice(0, 5), ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write']);
    assert.ok(codexArgs.includes('sandbox_workspace_write.network_access=true'));

    const codexFullArgs = buildCliEngineInvocation('codex', {
        prompt: 'Download file',
        mode: 'full',
        cwd: '/repo',
    }).args;
    assert.ok(codexFullArgs.includes('--dangerously-bypass-approvals-and-sandbox'));

    const resumedCodexArgs = buildCliEngineInvocation('codex', {
        prompt: 'Continue', mode: 'ask', cwd: '/non-git', nativeSessionId: 'session-1',
    }).args;
    assert.ok(resumedCodexArgs.includes('--skip-git-repo-check'));
    assert.ok(resumedCodexArgs.includes('sandbox_mode="workspace-write"'));
    assert.ok(resumedCodexArgs.includes('sandbox_workspace_write.network_access=true'));

    const resumedCodexPlanArgs = buildCliEngineInvocation('codex', {
        prompt: 'Inspect', mode: 'plan', cwd: '/repo', nativeSessionId: 'session-1',
    }).args;
    assert.ok(resumedCodexPlanArgs.includes('sandbox_mode="read-only"'));
    assert.ok(!resumedCodexPlanArgs.includes('sandbox_workspace_write.network_access=true'));

    const resumedCodexFullArgs = buildCliEngineInvocation('codex', {
        prompt: 'Ship it', mode: 'full', cwd: '/repo', nativeSessionId: 'session-1',
    }).args;
    assert.ok(resumedCodexFullArgs.includes('--dangerously-bypass-approvals-and-sandbox'));

    // Cross-platform Windows quoting & git path traversal guards
    const winSpawn = terminalSpawn('win32', '"C:\\Program Files\\nodejs\\node.exe" "a.js"');
    assert.equal(winSpawn.file.split(/[\\/]/).pop().toLowerCase(), 'cmd.exe');
    assert.equal(winSpawn.windowsVerbatimArguments, true);
    assert.equal(winSpawn.args[3], '""C:\\Program Files\\nodejs\\node.exe" "a.js""');
    assert.equal(isSafeRelativeGitPath('src/app.ts'), true);
    assert.equal(isSafeRelativeGitPath('foo\\..\\bar'), false);
    assert.equal(isSafeRelativeGitPath('..\\secret.txt'), false);

    const openCodeArgs = buildCliEngineInvocation('opencode', {
        prompt: 'Fix typo',
        mode: 'auto-edit',
        model: 'openai/gpt-5',
        cwd: '/repo',
    }).args;
    assert.deepEqual(openCodeArgs.slice(0, 4), ['--standalone', 'run', '--format', 'json']);

    // Reasoning effort propagation across Claude Code, Codex (new + resumed), and OpenCode
    const claudeEffortArgs = buildCliEngineInvocation('claude', {
        prompt: 'Reason deeply',
        mode: 'ask',
        model: 'opus',
        reasoningEffort: 'xhigh',
        cwd: '/repo',
    }).args;
    assert.equal(claudeEffortArgs[claudeEffortArgs.indexOf('--effort') + 1], 'xhigh');

    const claudeUltraArgs = buildCliEngineInvocation('claude', {
        prompt: 'Max effort',
        mode: 'ask',
        reasoningEffort: 'ultra',
        cwd: '/repo',
    }).args;
    assert.equal(claudeUltraArgs[claudeUltraArgs.indexOf('--effort') + 1], 'max');

    // Delegated Claude Code child preserves native tools & settings (never hollows out `--tools ""`)
    // and omits `--strict-mcp-config` when enterprise `managed-mcp.json` is installed.
    const claudeChildArgs = buildCliEngineInvocation('claude', {
        prompt: 'Inspect repo',
        mode: 'plan',
        cwd: '/repo',
        restrictedChild: true,
        mcpConfigPath: '/tmp/mcp.json',
        hasManagedMcpConfig: false,
    }).args;
    assert.equal(claudeChildArgs[claudeChildArgs.indexOf('--tools') + 1], 'Read,Glob,Grep');
    assert.equal(claudeChildArgs[claudeChildArgs.indexOf('--allowedTools') + 1], 'Read,Glob,Grep,mcp__xratu__*');
    assert.ok(!claudeChildArgs.includes('--setting-sources'));
    assert.ok(claudeChildArgs.includes('--strict-mcp-config'));

    const claudeManagedMcpChildArgs = buildCliEngineInvocation('claude', {
        prompt: 'Inspect repo',
        mode: 'plan',
        cwd: '/repo',
        restrictedChild: true,
        mcpConfigPath: '/tmp/mcp.json',
        hasManagedMcpConfig: true,
    }).args;
    assert.ok(!claudeManagedMcpChildArgs.includes('--strict-mcp-config'));

    const codexEffortArgs = buildCliEngineInvocation('codex', {
        prompt: 'Audit',
        mode: 'ask',
        model: 'gpt-6-luna',
        reasoningEffort: 'xhigh',
        cwd: '/repo',
    }).args;
    assert.ok(codexEffortArgs.includes('model_reasoning_effort="xhigh"'));

    const codexResumedEffortArgs = buildCliEngineInvocation('codex', {
        prompt: 'Continue',
        mode: 'ask',
        nativeSessionId: 'session-1',
        reasoningEffort: 'high',
        cwd: '/repo',
    }).args;
    assert.ok(codexResumedEffortArgs.includes('model_reasoning_effort="high"'));

    const openCodeEffortArgs = buildCliEngineInvocation('opencode', {
        prompt: 'Fix bug',
        mode: 'ask',
        model: 'openai/gpt-5',
        reasoningEffort: 'high',
        cwd: '/repo',
    }).args;
    assert.equal(openCodeEffortArgs[openCodeEffortArgs.indexOf('--model') + 1], 'openai/gpt-5#high');

    // Parse Claude stream-json events (partial stream_event deltas, assistant segment, and multi-model result window)
    const cEvents = [
        ...parseCliEngineLine('claude', JSON.stringify({
            type: 'stream_event',
            event: { delta: { type: 'thinking_delta', thinking: 'Checking...' } },
        })),
        ...parseCliEngineLine('claude', JSON.stringify({
            type: 'stream_event',
            event: { delta: { type: 'text_delta', text: 'Done!' } },
        })),
        ...parseCliEngineLine('claude', JSON.stringify({
            type: 'assistant',
            session_id: 'claude-s1',
            message: {
                content: [
                    { type: 'thinking', thinking: 'Checking files...' },
                    { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'README.md' } },
                    { type: 'text', text: 'Done!' },
                ],
                usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 20 },
            },
        })),
        ...parseCliEngineLine('claude', JSON.stringify({
            type: 'user',
            message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'hello' }] },
        })),
        ...parseCliEngineLine('claude', JSON.stringify({
            type: 'result',
            usage: { input_tokens: 500, output_tokens: 120 },
            modelUsage: {
                'claude-haiku-4-5': { inputTokens: 10, outputTokens: 5, contextWindow: 200000 },
                'claude-sonnet-4-6[1m]': { inputTokens: 490, outputTokens: 115, contextWindow: 1000000 },
            },
        })),
    ];
    assert.ok(cEvents.some((e) => e.type === 'session' && e.nativeSessionId === 'claude-s1'));
    assert.ok(cEvents.some((e) => e.type === 'thinking' && e.fromDelta === true && e.text === 'Checking...'));
    assert.ok(cEvents.some((e) => e.type === 'text' && e.fromDelta === true && e.text === 'Done!'));
    assert.ok(cEvents.some((e) => e.type === 'text' && e.segment === true && e.text === 'Done!'));
    assert.ok(cEvents.some((e) => e.type === 'toolCall' && e.tool === 'Read'));
    assert.ok(cEvents.some((e) => e.type === 'toolResult' && e.id === 'tu1' && e.output === 'hello'));
    assert.ok(cEvents.some((e) => e.type === 'usage' && e.scope === 'context' && e.inputTokens === 120 && e.outputTokens === 40));
    assert.ok(cEvents.some((e) => e.type === 'usage' && e.scope === 'billing' && e.contextWindow === 1000000));

    // Claude alias & [1m] context windows
    assert.equal(knownModelKnowledge('sonnet')?.contextWindow, 200_000);
    assert.equal(knownModelKnowledge('opus[1m]')?.contextWindow, 1_000_000);
    assert.equal(knownModelKnowledge('claude-sonnet-4-6[1m]')?.contextWindow, 1_000_000);

    // Parse Codex exec --json events (including item.updated, bash unwrapping, file_change path, segment & billing scope)
    const xEvents = [
        ...parseCliEngineLine('codex', JSON.stringify({ type: 'thread.started', thread_id: 'codex-t1' })),
        ...parseCliEngineLine('codex', JSON.stringify({ type: 'item.started', item: { id: 'cmd1', type: 'command_execution', command: "/usr/bin/bash -lc 'npm test'" } })),
        ...parseCliEngineLine('codex', JSON.stringify({ type: 'item.updated', item: { id: 'cmd1', type: 'command_execution', aggregated_output: 'running...' } })),
        ...parseCliEngineLine('codex', JSON.stringify({ type: 'item.completed', item: { id: 'cmd1', type: 'command_execution', command: "/usr/bin/bash -lc 'npm test'", aggregated_output: 'PASS', exit_code: 0 } })),
        ...parseCliEngineLine('codex', JSON.stringify({ type: 'item.completed', item: { id: 'fc1', type: 'file_change', changes: [{ path: 'src/game.ts', kind: 'update', diff: '+console.log(1)' }] } })),
        ...parseCliEngineLine('codex', JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'All tests passed.' } })),
        ...parseCliEngineLine('codex', JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 80, output_tokens: 25, cached_input_tokens: 10 } })),
    ];
    assert.ok(xEvents.some((e) => e.type === 'session' && e.nativeSessionId === 'codex-t1'));
    assert.ok(xEvents.some((e) => e.type === 'toolCall' && e.tool === 'run_terminal_command' && e.args?.command === 'npm test'));
    assert.ok(xEvents.some((e) => e.type === 'toolOutput' && e.id === 'cmd1' && e.output === 'running...'));
    assert.ok(xEvents.some((e) => e.type === 'toolCall' && e.tool === 'apply_patch' && e.args?.path === 'src/game.ts'));
    assert.ok(xEvents.some((e) => e.type === 'text' && e.text === 'All tests passed.' && e.segment === true));
    assert.ok(xEvents.some((e) => e.type === 'usage' && e.scope === 'billing' && e.inputTokens === 80));

    // Codex fallback context windows
    assert.equal(knownModelKnowledge('gpt-6.2-sol')?.contextWindow, 500_000);
    assert.equal(knownModelKnowledge('gpt-6-luna')?.contextWindow, 272_000);

    // Parse OpenCode JSON events
    const oEvents = [
        ...parseCliEngineLine('opencode', JSON.stringify({ type: 'text', sessionID: 'oc-1', part: { text: 'OpenCode reply' } })),
        ...parseCliEngineLine('opencode', JSON.stringify({ type: 'step_finish', part: { tokens: { input: 50, output: 15, cache: { read: 5 } } } })),
    ];
    assert.ok(oEvents.some((e) => e.type === 'session' && e.nativeSessionId === 'oc-1'));
    assert.ok(oEvents.some((e) => e.type === 'text' && e.text === 'OpenCode reply' && e.segment === true));
    assert.ok(oEvents.some((e) => e.type === 'usage' && e.scope === 'context' && e.inputTokens === 55));

    // Fallback model trigger rules
    assert.equal(shouldTriggerFallbackModel(429, undefined, ''), true);
    assert.equal(shouldTriggerFallbackModel(undefined, 'errRateLimited', ''), true);
    assert.equal(shouldTriggerFallbackModel(500, undefined, 'insufficient_quota for model'), true);
    assert.equal(shouldTriggerFallbackModel(401, 'errAuth', 'invalid api key'), false);
});
