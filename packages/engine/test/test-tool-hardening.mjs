import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { requestStreamingCompletion, sanitizeGoogleSchema } from '../out/local/wireAdapters.js';
import { ExternalMcpManager, sanitizeMcpWireName } from '../out/mcp/mcpClient.js';
import { BROWSER_TOOL_DEFINITIONS, browserScrollDelta } from '../out/browserPolicy.js';
import { PR_TOOL_DEFINITIONS } from '../out/pullRequests.js';
import { isAvailableTool, toolRequiresApprovalForMode } from '../out/tooling/toolPolicy.js';
import { mutatesWorkspace } from '../out/sessions/resources.js';
import { sessionApprovalKind } from '../out/tooling/sessionApproval.js';
import { spawnTerminalJob, waitForTerminalJob } from '../out/tooling/backgroundJobs.js';
import {
    assertPublicWebUrl,
    isPrivateIpAddress,
    parseDuckDuckGoHtml,
    runWebSearchTool,
} from '../out/web/desktopWeb.js';
import { parseTaskListArgs } from '../out/taskList.js';
import { readSkillResource } from '../out/skills.js';
import { buildCliEngineInvocation, parseCliEngineLine } from '../out/engines/cliEngines.js';

test('sanitizeGoogleSchema strips Gemini-rejected keywords recursively and wires cleanly in toGoogleBody', async () => {
    for (const def of [...BROWSER_TOOL_DEFINITIONS, ...PR_TOOL_DEFINITIONS]) {
        const clean = sanitizeGoogleSchema(def.inputSchema, true);
        const serialized = JSON.stringify(clean);
        assert.ok(!serialized.includes('additionalProperties'), `${def.name} must not leak additionalProperties to Gemini`);
        assert.equal(clean.type, 'object');
        assert.equal(typeof clean.properties, 'object');
    }

    const complex = sanitizeGoogleSchema({
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        additionalProperties: false,
        properties: {
            mode: { const: 'fast', default: 'fast' },
            maybe: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }], description: 'Optional label' },
            nested: {
                type: 'object',
                additionalProperties: false,
                properties: { count: { type: 'integer', minimum: 0 } },
                required: ['count', 'missing_field'],
            },
        },
        required: ['mode', 'ghost_field'],
    }, true);
    assert.equal(complex.additionalProperties, undefined);
    assert.equal(complex.$schema, undefined);
    assert.deepEqual(complex.required, ['mode']);
    assert.deepEqual(complex.properties.mode.enum, ['fast']);
    assert.equal(complex.properties.maybe.type, 'string');
    assert.equal(complex.properties.maybe.nullable, true);
    assert.equal(complex.properties.nested.additionalProperties, undefined);
    assert.deepEqual(complex.properties.nested.required, ['count']);

    // Verify wire request body for apiStyle: 'google' uses sanitized schemas
    const origFetch = globalThis.fetch;
    let sentBody = null;
    try {
        globalThis.fetch = async (_url, init) => {
            sentBody = JSON.parse(init.body);
            return new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })}\n\n`, {
                headers: { 'Content-Type': 'text/event-stream' },
            });
        };
        await requestStreamingCompletion({
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
            model: 'gemini-2.5-pro',
            apiStyle: 'google',
            systemPrompt: 'sys',
            tools: BROWSER_TOOL_DEFINITIONS.map((d) => ({ ...d, requiresApproval: false })),
        }, [{ role: 'user', content: 'hi' }], '', () => {});
        assert.ok(sentBody?.tools?.[0]?.functionDeclarations?.length > 0);
        assert.ok(!JSON.stringify(sentBody.tools).includes('additionalProperties'));
    } finally {
        globalThis.fetch = origFetch;
    }
});

test('sanitizeMcpWireName enforces 64-char [a-zA-Z0-9_-] wire names and round-trips through ExternalMcpManager', async () => {
    assert.equal(sanitizeMcpWireName('github', 'list_issues'), 'mcp__github__list_issues');
    const dotted = sanitizeMcpWireName('io.acme/my server', 'tools.search/v2');
    assert.match(dotted, /^[a-zA-Z0-9_-]{1,64}$/);
    const longName = sanitizeMcpWireName('very_long_server_name_exceeding_limits', 'extremely_verbose_tool_name_that_exceeds_sixty_four_characters');
    assert.ok(longName.length <= 64);
    assert.match(longName, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.equal(longName, sanitizeMcpWireName('very_long_server_name_exceeding_limits', 'extremely_verbose_tool_name_that_exceeds_sixty_four_characters'));

    // Round-trip against a live loopback HTTP MCP server with a dotted/long tool name
    let invokedName = '';
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
            const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const reply = (result) => {
                const body = JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(body);
            };
            if (rpc.method === 'initialize') return reply({ protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 't', version: '1' } });
            if (rpc.method === 'tools/list') {
                return reply({
                    tools: [{
                        name: 'namespace.very_long_tool_action_exceeding_provider_limit_1234567890',
                        description: 'Long tool',
                        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
                    }],
                });
            }
            if (rpc.method === 'tools/call') {
                invokedName = rpc.params.name;
                return reply({ content: [{ type: 'text', text: `called:${rpc.params.name}:${rpc.params.arguments?.q ?? ''}` }] });
            }
            res.writeHead(202);
            res.end();
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const manager = new ExternalMcpManager({
        loadConfig: async () => ({
            servers: { 'io.example/srv': { url: `http://127.0.0.1:${port}/mcp`, type: 'streamableHttp' } },
            sources: { 'io.example/srv': 'global' },
            globalPath: '/tmp/mcp.json',
            workspacePath: null,
            shadowedGlobalEntries: {},
        }),
    });
    try {
        const tools = await manager.listTools();
        assert.equal(tools.length, 1);
        assert.match(tools[0].name, /^[a-zA-Z0-9_-]{1,64}$/);
        const bound = manager.bindTools(tools);
        const res = await bound.callTool(tools[0].name, { q: 'hello' });
        assert.equal(res.isError, undefined);
        assert.equal(invokedName, 'namespace.very_long_tool_action_exceeding_provider_limit_1234567890');
        assert.match(res.text, /called:namespace\.very_long_tool_action/);
    } finally {
        await manager.stopAll();
        await new Promise((r) => server.close(r));
    }
});

test('TOOL_POLICY, mutatesWorkspace, and sessionApprovalKind close policy & shell-wrapper holes', () => {
    assert.equal(isAvailableTool('skill', 'plan'), true);
    assert.equal(isAvailableTool('view_image', 'plan'), true);
    assert.equal(isAvailableTool('browser_wait_for', 'plan'), true);
    assert.equal(isAvailableTool('list_pull_requests', 'plan'), true);
    assert.equal(isAvailableTool('link_pull_request', 'plan'), false);
    assert.equal(isAvailableTool('browser_click', 'plan'), false);
    assert.equal(toolRequiresApprovalForMode('skill', 'ask'), false);
    assert.equal(toolRequiresApprovalForMode('view_image', 'ask'), false);
    assert.equal(mutatesWorkspace('skill'), false);
    assert.equal(mutatesWorkspace('view_image'), false);
    assert.equal(mutatesWorkspace('edit_file'), true);

    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'bash -c "echo hi"' }), null);
    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'sh -c "id"' }), null);
    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'powershell -Command "dir"' }), null);
    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'cmd /c dir' }), null);
    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'sudo npm test' }), null);
    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'env FOO=1 bar' }), null);
    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'echo ok\rwhoami' }), null);
    assert.equal(sessionApprovalKind('run_terminal_command', { command: 'npm test' }), 'cmd:npm test');

    assert.deepEqual(browserScrollDelta(10, -250), { deltaX: 10, deltaY: -250 });
    assert.throws(() => browserScrollDelta(0, 999_999), /between -20000 and 20000/);
});

test('desktopWeb blocks IPv4-mapped IPv6 hex SSRF, trailing-dot localhost, parses href-first DDG, and detects bot challenges', async () => {
    assert.equal(isPrivateIpAddress('::ffff:7f00:1'), true);
    assert.equal(isPrivateIpAddress('::ffff:a9fe:a9fe'), true);
    assert.equal(isPrivateIpAddress('::ffff:0a00:0001'), true);
    assert.equal(isPrivateIpAddress('64:ff9b::7f00:1'), true);
    assert.equal(isPrivateIpAddress('198.18.0.1'), true);
    assert.equal(isPrivateIpAddress('::ffff:5db8:d822'), false); // 93.184.216.34

    await assert.rejects(() => assertPublicWebUrl('http://[::ffff:127.0.0.1]/admin'), /Blocked/);
    await assert.rejects(() => assertPublicWebUrl('http://[::ffff:169.254.169.254]/latest'), /Blocked/);
    await assert.rejects(() => assertPublicWebUrl('http://localhost./secret'), /Blocked/);
    await assert.rejects(() => assertPublicWebUrl('http://sub.localhost/secret'), /Blocked/);

    const hrefFirstHtml = `<a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fdocs" class="result__a">Node Docs</a><span class="result__snippet">Official docs.</span>`;
    const parsed = parseDuckDuckGoHtml(hrefFirstHtml, 5);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].url, 'https://nodejs.org/docs');
    assert.equal(parsed[0].excerpts[0], 'Official docs.');

    let capturedUrl = '';
    const challengeRes = await runWebSearchTool(
        { query: 'electron ipc', domains: ['electronjs.org', 'nodejs.org'] },
        {
            proxied: true,
            fetcher: async (input) => {
                capturedUrl = String(input);
                return new Response('<html><body>Unfortunately, bots use DuckDuckGo too. Please complete the following challenge.</body></html>', {
                    status: 200,
                    headers: { 'content-type': 'text/html' },
                });
            },
        },
    );
    assert.ok(decodeURIComponent(capturedUrl).includes('(site:electronjs.org OR site:nodejs.org)'));
    assert.equal(challengeRes.isError, true);
    assert.equal(challengeRes.research.outcome, 'blocked');
});

test('taskList parses stringified tasks, readSkillResource blocks binary, and waitForTerminalJob honors AbortSignal', async () => {
    const parsed = parseTaskListArgs({
        tasks: JSON.stringify([{ label: 'Inspect tools', status: 'in_progress' }]),
    });
    assert.ok(parsed && parsed.length === 1 && parsed[0].label === 'Inspect tools');

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-hardening-skill-'));
    try {
        await fs.writeFile(path.join(tmp, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]));
        await fs.writeFile(path.join(tmp, 'guide.md'), '# Guide\nText ok.\n');
        assert.equal(readSkillResource(tmp, 'logo.png'), null);
        assert.match(readSkillResource(tmp, 'guide.md') ?? '', /Text ok/);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-hardening-wait-'));
    const job = spawnTerminalJob({ workspaceRoot: dir, command: 'sleep 20', background: true });
    try {
        const ac = new AbortController();
        const t0 = Date.now();
        setTimeout(() => ac.abort(), 80);
        const done = await waitForTerminalJob(job, 10_000, ac.signal);
        assert.equal(done, false);
        assert.ok(Date.now() - t0 < 2_000, 'waitForTerminalJob should wake immediately on abort');
    } finally {
        job.kill('test cleanup');
        await job.finished;
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('cliEngines uses stdin prompts, enforces OpenCode plan mode, strips default model sentinel, and parses extended events', () => {
    const claude = buildCliEngineInvocation('claude', {
        prompt: 'Line 1 & | > %PATH%\nLine 2',
        mode: 'ask',
        model: 'default',
        mcpConfigPath: '/tmp/mcp.json',
        appendSystemPrompt: 'Reply in Persian.',
        cwd: '/repo',
    });
    assert.equal(claude.stdinText, 'Line 1 & | > %PATH%\nLine 2');
    assert.ok(!claude.args.includes('--model'));
    assert.ok(claude.args.includes('--mcp-config') && claude.args.includes('/tmp/mcp.json'));
    assert.ok(claude.args.includes('--append-system-prompt'));

    const codex = buildCliEngineInvocation('codex', {
        prompt: 'Fix & test',
        mode: 'ask',
        model: 'default',
        codexConfigOverrides: ['mcp_servers.xratu.url="http://127.0.0.1:9999/mcp"'],
        imagePaths: ['/tmp/screen.png'],
        cwd: '/repo',
    });
    assert.equal(codex.stdinText, 'Fix & test');
    assert.equal(codex.args.at(-1), '-');
    assert.ok(!codex.args.includes('--model'));
    assert.ok(codex.args.includes('-i') && codex.args.includes('/tmp/screen.png'));

    const ocPlan = buildCliEngineInvocation('opencode', {
        prompt: 'Analyze repo',
        mode: 'plan',
        model: 'default',
        cwd: '/repo',
    });
    assert.ok(ocPlan.args.includes('--agent') && ocPlan.args.includes('plan'));
    assert.ok(!ocPlan.args.includes('--model'));

    // Claude result usage includes cache_creation_input_tokens
    const claudeRes = parseCliEngineLine('claude', JSON.stringify({
        type: 'result',
        result: 'Done',
        usage: { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, output_tokens: 15 },
    }));
    assert.ok(claudeRes.some((e) => e.type === 'usage' && e.inputTokens === 150 && e.outputTokens === 15));

    // Codex web_search & todo_list events
    const codexExtra = [
        ...parseCliEngineLine('codex', JSON.stringify({ type: 'item.started', item: { id: 'ws1', type: 'web_search', query: 'node 22' } })),
        ...parseCliEngineLine('codex', JSON.stringify({ type: 'item.completed', item: { id: 'ws1', type: 'web_search', query: 'node 22', result: 'found' } })),
        ...parseCliEngineLine('codex', JSON.stringify({ type: 'item.completed', item: { id: 'td1', type: 'todo_list', items: [{ text: 'Step 1', completed: true }] } })),
    ];
    assert.ok(codexExtra.some((e) => e.type === 'toolCall' && e.tool === 'web_search'));
    assert.ok(codexExtra.some((e) => e.type === 'toolCall' && e.tool === 'update_task_list'));
});
