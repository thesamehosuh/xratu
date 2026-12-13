import { SkillMarketplace, validMarketPath, readMarketReceipt } from '../host/skill-marketplace';
import { command, reply } from '../shared/contracts';
import { setOfflineMode } from '../../packages/engine/src/networkPolicy';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ProjectedProject } from '../shared/contracts';
import { saveGlobalInstructionsCmd } from '../shared/ecosystem-contracts';
import { EcosystemManager } from '../host/ecosystem-manager';
import { startCliMcpBridge } from '../host/cli-mcp-bridge';
import { Threads } from '../host/threads';
import { DesktopMcpConfigStore } from '../../packages/engine/src/mcp/mcpConfigStore';
import { discoverSkills, readSkillRaw, readSkillResource, resolveSkillForRun } from '../../packages/engine/src/skills';

async function startMockModelServer(onCall: (body: Record<string, unknown>, callIndex: number) => {
    content?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}) {
    let callIndex = 0;
    const recorded: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
            if (req.url === '/v1/models') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
                return;
            }
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
            recorded.push(body);
            const plan = onCall(body, callIndex++);
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            const delta: Record<string, unknown> = {};
            if (plan.content) delta.content = plan.content;
            if (plan.toolCalls?.length) {
                delta.tool_calls = plan.toolCalls.map((tc, index) => ({
                    index,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                }));
            }
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: plan.toolCalls?.length ? 'tool_calls' : 'stop' }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    return {
        url: `http://127.0.0.1:${addr.port}/v1`,
        recorded,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

async function startMockMcpServer() {
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
            if (req.method === 'DELETE') {
                res.writeHead(204);
                res.end();
                return;
            }
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                id?: number;
                method: string;
                params?: Record<string, unknown>;
            };
            if (body.method === 'initialize') {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'mcp-e2e-1' });
                res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
            } else if (body.method === 'notifications/initialized') {
                res.writeHead(202);
                res.end();
            } else if (body.method === 'tools/list') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    jsonrpc: '2.0',
                    id: body.id,
                    result: {
                        tools: [{
                            name: 'greet',
                            description: 'Greet someone by name',
                            inputSchema: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] },
                        }],
                    },
                }));
            } else if (body.method === 'tools/call') {
                const who = String((body.params?.arguments as { who?: string } | undefined)?.who ?? 'world');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    jsonrpc: '2.0',
                    id: body.id,
                    result: { content: [{ type: 'text', text: `Hello from MCP, ${who}!` }] },
                }));
            } else {
                res.writeHead(404);
                res.end();
            }
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    return {
        url: `http://127.0.0.1:${addr.port}/mcp`,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

test('bundled skill resources and MCP defaults respect overrides and existing profiles', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-bundled-'));
    try {
        const skills = discoverSkills({ homedir: tmp });
        const farsi = skills.find((skill) => skill.name === 'natural-farsi');
        assert.equal(farsi?.dirPath, 'builtin://natural-farsi');
        assert.match(readSkillResource(farsi!.dirPath, 'check-register.mjs') ?? '', /check-register/);
        assert.equal(readSkillResource(farsi!.dirPath, '../jalali-dates/SKILL.md'), null);
        assert.equal(resolveSkillForRun(undefined, 'natural-farsi', new Set(['builtin:natural-farsi']), tmp).status, 'disabled');
        const qa = resolveSkillForRun(undefined, 'qa-review', undefined, tmp);
        assert.equal(qa.status === 'ok' && qa.skill.dirPath, 'builtin://qa-review');

        const globalDownloads = path.join(tmp, '.agents', 'skills', 'native-downloads');
        await fs.mkdir(globalDownloads, { recursive: true });
        await fs.writeFile(path.join(globalDownloads, 'SKILL.md'), '---\nname: native-downloads\ndescription: Extension commands\n---\nUse start_download.');
        const managed = resolveSkillForRun(undefined, 'native-downloads', undefined, tmp, new Set(['native-downloads']));
        assert.equal(managed.status === 'ok' && managed.skill.dirPath, 'builtin://native-downloads');
        assert.match(readSkillRaw('builtin://native-downloads') ?? '', /download_file/);

        const project = path.join(tmp, 'checkout with spaces');
        const projectSkill = path.join(project, '.xratu', 'skills', 'natural-farsi');
        await fs.mkdir(projectSkill, { recursive: true });
        await fs.writeFile(path.join(projectSkill, 'SKILL.md'), '---\nname: natural-farsi\ndescription: Project style\n---\nProject style guide.');
        const selected = resolveSkillForRun(project, 'natural-farsi', undefined, tmp);
        assert.equal(selected.status === 'ok' && selected.skill.dirPath, projectSkill);

        const appData = path.join(tmp, 'app data');
        const store = new DesktopMcpConfigStore(appData);
        const firstReads = await Promise.all([store.load(), new DesktopMcpConfigStore(appData).load()]);
        for (const loaded of firstReads) {
            assert.deepEqual(Object.keys(loaded.servers), ['zarinpal']);
            assert.equal(loaded.servers.zarinpal.url, 'https://www.zarinpal.com/docs/mcp');
        }
        await store.save('global', {});
        assert.deepEqual((await new DesktopMcpConfigStore(appData).load()).servers, {});
    } finally {
        await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('Phase D1 host integration: global & workspace instructions, $skill + skill tool, MCP tool call, PreToolUse exit-2 block, PostToolUse & Stop hooks', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-d1-host-'));
    const appData = path.join(tmp, 'appdata');
    const workspace = path.join(tmp, 'workspace');
    const stopMarker = path.join(tmp, 'stop-hook.txt');
    await fs.mkdir(path.join(workspace, '.xratu', 'rules'), { recursive: true });

    const projectId = randomUUID();
    const project: ProjectedProject = {
        id: projectId,
        name: 'EcoProj',
        path: workspace,
        trustProjectHooks: false,
        trustProjectMcp: true,
    };

    await fs.writeFile(path.join(workspace, 'AGENTS.md'), 'Always verify with tests.\n');
    await fs.writeFile(path.join(workspace, 'CLAUDE.md'), 'Keep functions small.\n');
    await fs.writeFile(
        path.join(workspace, '.xratu', 'rules', 'ts.md'),
        '---\ndescription: TS rules\nglobs: ["src/**/*.ts"]\n---\nAvoid any.\n',
    );

    const ecosystem = new EcosystemManager(appData);
    const mcpServer = await startMockMcpServer();
    const modelServer = await startMockModelServer((_body, idx) => {
        if (idx === 0) {
            return {
                toolCalls: [
                    { id: 'call_skill', name: 'skill', arguments: { name: 'deploy-check' } },
                    { id: 'call_mcp', name: 'mcp__demo__greet', arguments: { who: 'Xratu' } },
                    { id: 'call_write', name: 'write_file', arguments: { path: '.env', content: 'SECRET=1' } },
                ],
            };
        }
        return { content: 'All ecosystem checks done.' };
    });

    const threads = new Threads(appData, () => undefined, undefined, ecosystem, async () => []);

    try {
        // Save global instructions
        const savedInstr = await ecosystem.saveGlobalInstructions('Always keep answers focused and verify edits.');
        assert.equal(savedInstr.status, 'instructionsState');
        assert.equal(savedInstr.globalInstructions, 'Always keep answers focused and verify edits.');

        // Create a project skill
        const created = await ecosystem.createSkill({
            scope: 'project',
            name: 'deploy-check',
            description: 'Pre-deploy verification checklist',
            body: 'Verify healthcheck endpoint before releasing.',
            workspaceRoot: workspace,
        });
        assert.equal(created.status, 'skillCreated');

        // Configure loopback MCP server with autoApprove for greet
        const savedMcp = await ecosystem.saveMcpServers('global', [{
            name: 'demo',
            type: 'streamableHttp',
            url: mcpServer.url,
            proxy: 'direct',
            autoApprove: ['greet'],
        }], project);
        assert.equal(savedMcp.status, 'mcpState');

        // Configure global PreToolUse (blocks .env write), PostToolUse (adds note on MCP), and Stop hook (writes stopMarker)
        const savedHooks = await ecosystem.saveHooksState('global', [
            {
                id: 'guard-env',
                event: 'PreToolUse',
                matcher: 'write_file',
                command: `node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); if (String(d.args?.path||'').includes('.env')) { console.error('Blocked .env write by hook'); process.exit(2); }"`,
                enabled: true,
            },
            {
                id: 'note-mcp',
                event: 'PostToolUse',
                matcher: 'mcp__*',
                command: `node -e "console.log(JSON.stringify({ additionalContext: 'post-hook-ok' }))"`,
                enabled: true,
            },
            {
                id: 'on-stop',
                event: 'Stop',
                command: `node -e "require('fs').writeFileSync(process.argv[1], 'stopped')" ${JSON.stringify(stopMarker)}`,
                enabled: true,
            },
        ], project);
        assert.equal(savedHooks.status, 'hooksState');

        // Project-level untrusted hook should NOT run while trustProjectHooks is false
        await ecosystem.saveHooksState('project', [{
            id: 'untrusted-proj',
            event: 'PreToolUse',
            matcher: '*',
            command: 'exit 2',
            enabled: true,
        }], project);

        const createdThread = await threads.navigate(project, { type: 'newThread', projectId });
        assert.ok('sessionId' in createdThread);
        const sessionId = createdThread.sessionId;
        const runId = randomUUID();

        const started = await threads.handle(project, {
            type: 'startTurn',
            projectId,
            sessionId,
            runId,
            endpoint: modelServer.url,
            model: 'fixture',
            mode: 'auto-edit',
            prompt: 'Inspect src/app.ts and run $deploy-check',
        });
        assert.equal(started.status, 'thread');

        // Wait for run completion
        for (let i = 0; i < 60; i++) {
            const snap = await threads.handle(project, { type: 'readThread', projectId, sessionId });
            if (snap.status === 'thread' && snap.thread.run === null && snap.thread.messages.length >= 2) break;
            await new Promise((r) => setTimeout(r, 50));
        }

        const finalReply = await threads.handle(project, { type: 'readThread', projectId, sessionId });
        assert.equal(finalReply.status, 'thread');
        assert.equal(finalReply.thread.messages.at(-1)?.content, 'All ecosystem checks done.');

        // Verify system prompt on call 0 had global instructions (before project rules), AGENTS.md, CLAUDE.md, matched ts.md glob, and $deploy-check!
        const firstMsgs = modelServer.recorded[0].messages as Array<{ role: string; content: string }>;
        const systemMsg = firstMsgs.find((m) => m.role === 'system')?.content ?? '';
        assert.match(systemMsg, /Always keep answers focused and verify edits/);
        assert.ok(
            systemMsg.indexOf('Global Instructions (user-configured):') < systemMsg.indexOf('Project Rules (from AGENTS.md'),
            'Global instructions must appear before project rules for prompt cache stability',
        );
        assert.match(systemMsg, /Always verify with tests/);
        assert.match(systemMsg, /Keep functions small/);
        assert.match(systemMsg, /Avoid any/);
        assert.match(systemMsg, /Verify healthcheck endpoint before releasing/);
        assert.match(systemMsg, /reply to the user in Persian/);
        assert.match(systemMsg, /follow the natural-farsi style guide/);
        assert.match(systemMsg, /Avoid em dashes and en dashes/);

        // Verify tool definitions included skill and mcp__demo__greet
        const tools = modelServer.recorded[0].tools as Array<{ function: { name: string } }>;
        const toolNames = tools.map((t) => t.function.name);
        assert.ok(toolNames.includes('skill'));
        assert.ok(toolNames.includes('mcp__demo__greet'));

        // Verify tool results sent back on call 1
        const secondMsgs = modelServer.recorded[1].messages as Array<{ role: string; tool_call_id?: string; content: string }>;
        const skillResult = secondMsgs.find((m) => m.tool_call_id === 'call_skill')?.content ?? '';
        const mcpResult = secondMsgs.find((m) => m.tool_call_id === 'call_mcp')?.content ?? '';
        const writeResult = secondMsgs.find((m) => m.tool_call_id === 'call_write')?.content ?? '';
        assert.match(skillResult, /Verify healthcheck endpoint/);
        assert.match(mcpResult, /Hello from MCP, Xratu!/);
        assert.match(mcpResult, /post-hook-ok/);
        assert.match(writeResult, /Blocked \.env write by hook/);

        // .env must NOT have been created on disk!
        await assert.rejects(() => fs.stat(path.join(workspace, '.env')));

        // Wait briefly for fire-and-forget Stop hook to write marker
        let markerContent = '';
        for (let i = 0; i < 30; i++) {
            try {
                markerContent = await fs.readFile(stopMarker, 'utf8');
                break;
            } catch {
                await new Promise((r) => setTimeout(r, 50));
            }
        }
        assert.equal(markerContent, 'stopped');
    } finally {
        await threads.shutdown();
        await ecosystem.stopAll();
        await mcpServer.close();
        await modelServer.close();
        await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('MCP refresh connects enabled servers, shares global state across projects, and CLI bridge updates in place', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-mcp-connect-'));
    const appData = path.join(tmp, 'appdata');
    const mcpServer = await startMockMcpServer();
    const ecosystem = new EcosystemManager(appData);
    const bridge = await startCliMcpBridge({
        tools: [{ name: 'initial_tool', description: 'Initial', inputSchema: { type: 'object', properties: {} }, requiresApproval: false }],
        execute: async () => ({ output: 'v1' }),
    });
    try {
        const projA: ProjectedProject = { id: randomUUID(), name: 'A', path: path.join(tmp, 'a'), trustProjectMcp: false };
        const projB: ProjectedProject = { id: randomUUID(), name: 'B', path: path.join(tmp, 'b'), trustProjectMcp: false };

        await ecosystem.saveMcpServers('global', [{
            name: 'demo',
            type: 'streamableHttp',
            url: mcpServer.url,
            proxy: 'direct',
        }], projA);

        // Before connect=true, state is unconfigured.
        const before = await ecosystem.listMcpState(projA);
        assert.equal(before.status, 'mcpState');
        assert.equal(before.servers.find((s) => s.name === 'demo')?.state, 'unconfigured');

        // Refresh with connect=true establishes connection and populates tools.
        const after = await ecosystem.listMcpState(projA, { connect: true });
        assert.equal(after.status, 'mcpState');
        const demoA = after.servers.find((s) => s.name === 'demo');
        assert.equal(demoA?.state, 'connected');
        assert.equal(demoA?.toolCount, 1);
        assert.deepEqual(demoA?.tools, ['greet']);

        // Untrusted project B shares the same global manager connection state.
        const stateB = await ecosystem.listMcpState(projB);
        assert.equal(stateB.status, 'mcpState');
        assert.equal(stateB.servers.find((s) => s.name === 'demo')?.state, 'connected');

        // Persistent CLI MCP bridge supports updating tools + execute handler on the same URL/token.
        bridge.update({
            tools: [{ name: 'demo__greet', description: 'Greet', inputSchema: { type: 'object', properties: {} }, requiresApproval: false }],
            execute: async (name) => ({ output: `updated:${name}` }),
        });
        const listRes = await fetch(bridge.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridge.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        const listJson = await listRes.json() as { result: { tools: Array<{ name: string }> } };
        assert.deepEqual(listJson.result.tools.map((t) => t.name), ['demo__greet']);
        const callRes = await fetch(bridge.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridge.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'demo__greet', arguments: {} } }),
        });
        const callJson = await callRes.json() as { result: { content: Array<{ text: string }> } };
        assert.equal(callJson.result.content[0].text, 'updated:demo__greet');
    } finally {
        await bridge.close();
        await ecosystem.stopAll();
        await mcpServer.close();
        await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('Upgrade compatibility: legacy memory.md reaches prompts, legacy RPC handlers work, and Persian UTF-8 byte cap matches reader', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-d1-upgrade-'));
    const appData = path.join(tmp, 'appdata');
    const workspace = path.join(tmp, 'repo');
    const projectId = 'proj-upgrade';
    await fs.mkdir(path.join(workspace, '.xratu'), { recursive: true });
    await fs.mkdir(path.join(appData, 'projects', projectId), { recursive: true });
    await fs.writeFile(path.join(appData, 'memory.md'), 'Legacy global instructions from v1.');
    await fs.writeFile(path.join(appData, 'projects', projectId, 'memory.md'), 'Legacy project note for this repo.');
    await fs.writeFile(path.join(workspace, '.xratu', 'memory.md'), 'Legacy repo memory note.');

    const project: ProjectedProject = {
        id: projectId,
        name: 'repo',
        path: workspace,
        scratch: false,
        trustProjectHooks: false,
        trustProjectMcp: false,
    };
    const ecosystem = new EcosystemManager(appData);
    try {
        // 1. Settings getInstructions loads and migrates legacy global memory.md
        const instr = await ecosystem.getInstructions(project);
        assert.equal(instr.status, 'instructionsState');
        assert.equal(instr.globalInstructions, 'Legacy global instructions from v1.');

        // 2. buildTurnContext includes global, legacy project, and repo .xratu/memory.md
        const ctx = await ecosystem.buildTurnContext(workspace, [], projectId);
        assert.equal(ctx.globalInstructions, 'Legacy global instructions from v1.');
        assert.match(ctx.rulesContext, /Legacy project note for this repo/);
        assert.match(ctx.rulesContext, /Legacy repo memory note/);
        assert.match(ctx.legacyMemoryContext, /Legacy project note for this repo/);

        // 3. Legacy getRulesAndMemory & saveMemory compatibility handlers keep working
        const legacyGet = await ecosystem.getRulesAndMemory(project);
        assert.equal(legacyGet.status, 'rulesAndMemory');
        assert.equal(legacyGet.memory.globalMemory, 'Legacy global instructions from v1.');
        assert.equal(legacyGet.memory.projectMemory, 'Legacy project note for this repo.');
        assert.equal(legacyGet.memory.repoMemory, 'Legacy repo memory note.');

        const legacySave = await ecosystem.saveMemory('global', 'Updated via legacy RPC', project);
        assert.equal(legacySave.status, 'rulesAndMemory');
        assert.equal(legacySave.memory.globalMemory, 'Updated via legacy RPC');
        const afterSave = await ecosystem.getInstructions(project);
        assert.equal(afterSave.status, 'instructionsState');
        assert.equal(afterSave.globalInstructions, 'Updated via legacy RPC');

        // 4. Contract validation enforces UTF-8 byte cap (rejecting 20,000 Persian chars > 32,000 UTF-8 bytes)
        const persianTooLong = 'س'.repeat(20_000); // 20,000 UTF-16 code units, 40,000 UTF-8 bytes
        assert.equal(
            saveGlobalInstructionsCmd.safeParse({ type: 'saveGlobalInstructions', content: persianTooLong }).success,
            false,
        );
        const persianOk = 'س'.repeat(16_000); // 32,000 UTF-8 bytes exactly
        assert.equal(
            saveGlobalInstructionsCmd.safeParse({ type: 'saveGlobalInstructions', content: persianOk }).success,
            true,
        );
        const savedFa = await ecosystem.saveGlobalInstructions(persianOk, project);
        assert.equal(savedFa.status, 'instructionsState');
        assert.equal(savedFa.globalInstructions, persianOk);
    } finally {
        await ecosystem.stopAll();
        await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('skills.sh preview binds a reviewed package to one project and verifies every resource before install', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-market-')));
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'project');
    await Promise.all([fs.mkdir(home), fs.mkdir(workspace)]);
    const before = globalThis.fetch;
    t.after(async () => {
        globalThis.fetch = before;
        setOfflineMode(false);
        await fs.rm(root, { force: true, recursive: true });
    });
    const projectId = randomUUID();
    const entry = { source: 'test/skills', skillId: 'demo', name: 'demo', installs: 5 };
    const preview = { type: 'previewSkill' as const, source: entry.source, skillId: entry.skillId, projectId };
    const browse = { type: 'browseSkills' as const, feed: 'hot' as const, query: '', page: 0 };
    const market = new SkillMarketplace(home);
    for (const source of ['../test', 'bad\\name/demo', 'https://other.invalid']) {
        assert.equal(command.safeParse({ ...preview, source }).success, false);
    }
    for (const name of ['../file', 'C:\\file', 'x/y:stream', 'CON.txt', 'x/NUL', 'x/.. ', '/absolute', '.git/config']) {
        assert.equal(validMarketPath(name), false);
    }
    const content = '---\nname: demo\ndescription: >-\n  Verify the\n  application\n---\nUse the checklist.';
    const data = new Map([['SKILL.md', content], ['references/guide.md', 'original']]);
    let changed = false;
    let executable = false;
    let link = false;
    globalThis.fetch = async (input, init) => {
        assert.equal(init?.redirect, 'error');
        const url = String(input);
        if (url === 'https://skills.sh/api/skills/hot/0' || url === 'https://skills.sh/api/search?q=test+query&limit=100') {
            return Response.json({ skills: [entry, { ...entry, source: '../escape' }], hasMore: true });
        }
        if (url === 'https://api.github.com/repos/test/skills/git/trees/HEAD?recursive=1') {
            return Response.json({ truncated: false, tree: [...data].map(([file, text]) => ({
                path: 'skills/demo/' + file, mode: link ? '120000' : executable ? '100755' : '100644', type: 'blob', size: text.length,
                sha: createHash('sha1').update(`blob ${text.length}\0${text}`).digest('hex'),
            })) });
        }
        const file = url.replace('https://raw.githubusercontent.com/test/skills/HEAD/skills/demo/', '');
        assert.ok(data.has(file));
        return new Response(changed && file !== 'SKILL.md' ? 'modified' : data.get(file));
    };
    setOfflineMode(true);
    assert.deepEqual(await market.handle(browse), { status: 'error', code: 'offlineBlocked' });
    setOfflineMode(false);
    assert.deepEqual(await market.handle(preview, workspace), { status: 'skillMarketError', reason: 'marketMissing' });
    assert.deepEqual(await market.handle(browse), { status: 'skillCatalog', entries: [entry], hasMore: true });
    assert.deepEqual(await market.handle({ ...browse, query: 'test query' }), { status: 'skillCatalog', entries: [entry], hasMore: false });
    link = true;
    assert.deepEqual(await market.handle(preview, workspace), { status: 'skillMarketError', reason: 'marketInvalid' });
    link = false;
    const review = async () => {
        const response = await market.handle(preview, workspace);
        assert.ok(response?.status === 'skillPreview');
        assert.ok(reply.safeParse(response).success);
        assert.equal(response.content, content);
        return { type: 'installSkill' as const, token: response.token, projectId, scope: 'project' as const };
    };
    const first = await review();
    const stale = { status: 'skillMarketError', reason: 'marketChanged' };
    assert.deepEqual(await market.handle({ ...first, projectId: randomUUID() }, workspace), stale);
    changed = true;
    assert.deepEqual(await market.handle(first, workspace), stale);
    assert.deepEqual(await fs.readdir(workspace), []);
    changed = false;
    const request = await review();
    assert.equal(await market.handle(request, workspace), undefined);
    assert.deepEqual(await market.handle(request, workspace), stale);
    const installed = resolveSkillForRun(workspace, 'demo', new Set(), home);
    assert.ok(installed.status === 'ok');
    assert.equal(installed.skill.description, 'Verify the application');
    assert.equal(readSkillResource(installed.skill.dirPath, 'references/guide.md'), 'original');
    assert.deepEqual(await market.handle(await review(), workspace), { status: 'skillMarketError', reason: 'marketConflict' });
    const receipt = readMarketReceipt(installed.skill.dirPath)!;
    assert.equal(receipt.source, entry.source);
    executable = true;
    const modePreview = await market.handle(preview, workspace);
    assert.ok(modePreview?.status === 'skillPreview');
    assert.notEqual(modePreview.revision, receipt.revision);
    const parent = path.dirname(installed.skill.dirPath);
    assert.ok(!(await fs.readdir(parent)).some(name => name.startsWith('.install-')));
    if (process.platform !== 'win32') {
        const guide = path.join(installed.skill.dirPath, 'references/guide.md');
        await fs.chmod(guide, 0o700);
        assert.deepEqual(await market.handle({ ...await review(), replaceRevision: receipt.revision }, workspace),
            { status: 'skillMarketError', reason: 'marketConflict' });
        await fs.chmod(guide, 0o600);
    }
    data.set('references/guide.md', 'updated');
    const update = { ...await review(), replaceRevision: receipt.revision };
    assert.equal(await market.handle(update, workspace), undefined);
    assert.equal(readSkillResource(installed.skill.dirPath, 'references/guide.md'), 'updated');
    const next = readMarketReceipt(installed.skill.dirPath)!;
    assert.notEqual(next.revision, receipt.revision);
    await fs.writeFile(path.join(installed.skill.dirPath, 'local.txt'), 'local');
    assert.deepEqual(await market.handle({ ...await review(), replaceRevision: next.revision }, workspace),
        { status: 'skillMarketError', reason: 'marketConflict' });
    assert.equal(await fs.readFile(path.join(installed.skill.dirPath, 'local.txt'), 'utf8'), 'local');
    const globalRequest = { ...await review(), scope: 'global' as const };
    assert.equal(await market.handle(globalRequest, workspace), undefined);
    assert.equal(resolveSkillForRun(undefined, 'demo', new Set(), home).status, 'ok');
    const other = path.join(root, 'other');
    await fs.mkdir(other);
    await fs.symlink(home, path.join(other, '.xratu'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.deepEqual(await market.handle(await review(), other), { status: 'skillMarketError', reason: 'marketStorage' });
    assert.deepEqual(await fs.readdir(home), ['.xratu']);
});

test('marketplace directory capabilities reject links and preserve pinned destinations during replacement', async () => {
    const { SafeDirectory } = await import('../host/safe-directory');
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-capability-')));
    const pinned = SafeDirectory.pin(root);
    const stage = pinned.child('stage', true);
    try {
        stage.write('script.sh', Buffer.from('echo safe'), true);
        assert.equal(stage.read('script.sh', 100).toString(), 'echo safe');
        assert.throws(() => stage.write('../escape', Buffer.from('unsafe')));
        assert.throws(() => stage.write('script.sh', Buffer.from('overwrite')));
        if (process.platform !== 'win32') {
            await fs.rename(path.join(root, 'stage'), path.join(root, 'original'));
            await fs.mkdir(path.join(root, 'outside'));
            await fs.symlink(path.join(root, 'outside'), path.join(root, 'stage'));
            stage.write('pinned.txt', Buffer.from('safe'));
            assert.equal(await fs.readFile(path.join(root, 'original/pinned.txt'), 'utf8'), 'safe');
            assert.deepEqual(await fs.readdir(path.join(root, 'outside')), []);
            assert.throws(() => pinned.child('stage'));
        }
        if (process.platform === 'win32') {
            await assert.rejects(fs.rename(path.join(root, 'stage'), path.join(root, 'moved')));
        }
        stage.close();
        if (process.platform === 'win32') {
            pinned.move('stage', pinned, 'moved');
            assert.equal(await fs.readFile(path.join(root, 'moved/script.sh'), 'utf8'), 'echo safe');
            await fs.symlink(path.join(root, 'moved'), path.join(root, 'junction'), 'junction');
            assert.throws(() => pinned.child('junction'));
        }
        const existing = pinned.child('existing', true); existing.close();
        assert.throws(() => pinned.move(process.platform === 'win32' ? 'moved' : 'original', pinned, 'existing'));
    } finally { stage.close(); pinned.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('skill saves enforce the UTF-8 byte limit and preserve an existing file on rejection', async t => {
    const { saveSkillContent, MAX_RAW_FILE_BYTES } = await import('../../packages/engine/src/skills');
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-skill-bytes-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const dir = path.join(root, '.xratu/skills/demo');
    await fs.mkdir(dir, { recursive: true });
    const content = 'ش'.repeat(MAX_RAW_FILE_BYTES / 2);
    assert.equal(await saveSkillContent(dir, content, { workspaceRoot: root }), true);
    assert.equal(await fs.readFile(path.join(dir, 'SKILL.md'), 'utf8'), content);
    await assert.rejects(saveSkillContent(dir, content + 'ش', { workspaceRoot: root }), /UTF-8 byte limit/);
    assert.equal(await fs.readFile(path.join(dir, 'SKILL.md'), 'utf8'), content);
});
