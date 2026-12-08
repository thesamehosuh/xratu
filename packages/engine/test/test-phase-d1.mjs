import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    discoverWorkspaceInstructions,
    formatLegacyProjectAndRepoMemoryPrompt,
    formatWorkspaceInstructionsPrompt,
    globalMemoryFilePath,
    matchRuleGlob,
    MAX_GLOBAL_INSTRUCTIONS_BYTES,
    parseRuleFrontmatter,
    projectMemoryFilePath,
    readGlobalInstructions,
    readMemoryState,
    saveGlobalInstructionsFile,
    truncateUtf8Bytes,
} from '../out/rulesMemory.js';
import {
    buildSkillToolDescription,
    buildSkillToolSchema,
    createSkillScaffold,
    deleteSkillDir,
    discoverSkills,
    extractMentionedSkillNames,
    listableSkills,
    readSkillBody,
    readSkillResource,
    skillId,
} from '../out/skills.js';
import {
    hookMatchesTarget,
    loadHooks,
    runHooksForEvent,
    saveHooks,
} from '../out/hooks.js';
import {
    curatedMarketplaceEntries,
    detectInstallFromReadme,
    parseClineCatalog,
    parseOfficialRegistry,
    searchMarketplaceEntries,
} from '../out/mcp/mcpMarketplace.js';
import {
    DesktopMcpConfigStore,
    isMcpSecretRef,
    resolveMcpSecrets,
} from '../out/mcp/mcpConfigStore.js';
import { ExternalMcpManager } from '../out/mcp/mcpClient.js';

test('rulesMemory discovers AGENTS.md, CLAUDE.md, path-scoped .xratu/rules/*.md and manages global instructions', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-d1-rules-'));
    const workspace = path.join(tmp, 'repo');
    const appData = path.join(tmp, 'appdata');
    await fs.mkdir(path.join(workspace, '.xratu', 'rules'), { recursive: true });
    try {
        await fs.writeFile(path.join(workspace, 'AGENTS.md'), '# Repo Guide\nAlways run typecheck.\n');
        await fs.writeFile(path.join(workspace, 'CLAUDE.md'), 'Use TypeScript strict mode.\n');
        await fs.writeFile(
            path.join(workspace, '.xratu', 'rules', 'frontend.md'),
            '---\ndescription: React styling rules\nglobs: ["src/ui/**/*.tsx", "*.css"]\n---\nUse CSS tokens.\n',
        );

        const parsed = parseRuleFrontmatter('---\nglobs:\n  - "a/*.ts"\n  - "b/**"\n---\nBody text');
        assert.deepEqual(parsed.globs, ['a/*.ts', 'b/**']);
        assert.equal(parsed.body, 'Body text');
        assert.equal(matchRuleGlob('src/ui/**/*.tsx', 'src/ui/views/App.tsx'), true);
        assert.equal(matchRuleGlob('src/ui/**/*.tsx', 'server/index.ts'), false);

        const rules = await discoverWorkspaceInstructions(workspace);
        assert.equal(rules.length, 3);
        const promptWithoutMatch = formatWorkspaceInstructionsPrompt(rules, ['server/api.ts']);
        assert.match(promptWithoutMatch, /Always run typecheck/);
        assert.match(promptWithoutMatch, /Use TypeScript strict mode/);
        assert.match(promptWithoutMatch, /React styling rules/);
        assert.doesNotMatch(promptWithoutMatch, /Use CSS tokens/);

        const promptWithMatch = formatWorkspaceInstructionsPrompt(rules, ['src/ui/Button.tsx']);
        assert.match(promptWithMatch, /Use CSS tokens/);

        await saveGlobalInstructionsFile(appData, '\uFEFFPrefer strict TypeScript.\r\nKeep diffs small.\r\n');
        assert.equal(await readGlobalInstructions(appData), 'Prefer strict TypeScript.\nKeep diffs small.\n');

        // Persian multibyte instructions at the 32,000 UTF-8 byte boundary round-trip without truncation or corruption.
        const persianLine = 'همیشه پیش از پایان کار تست‌ها را اجرا کن.\n';
        const lineBytes = Buffer.byteLength(persianLine, 'utf8');
        const exactCount = Math.floor(MAX_GLOBAL_INSTRUCTIONS_BYTES / lineBytes);
        const persianAtLimit = persianLine.repeat(exactCount);
        assert.ok(Buffer.byteLength(persianAtLimit, 'utf8') <= MAX_GLOBAL_INSTRUCTIONS_BYTES);
        await saveGlobalInstructionsFile(appData, persianAtLimit);
        assert.equal(await readGlobalInstructions(appData), persianAtLimit);
        // Exceeding 32,000 UTF-8 bytes truncates cleanly on a character boundary (zero U+FFFD).
        const overLimit = persianLine.repeat(exactCount + 50);
        assert.ok(Buffer.byteLength(overLimit, 'utf8') > MAX_GLOBAL_INSTRUCTIONS_BYTES);
        assert.equal(truncateUtf8Bytes(overLimit, MAX_GLOBAL_INSTRUCTIONS_BYTES).includes('\uFFFD'), false);
        await saveGlobalInstructionsFile(appData, overLimit);
        const reloadedOver = await readGlobalInstructions(appData);
        assert.ok(Buffer.byteLength(reloadedOver, 'utf8') <= MAX_GLOBAL_INSTRUCTIONS_BYTES);
        assert.equal(reloadedOver.includes('\uFFFD'), false);

        // Upgrade migration: legacy memory.md (global, project, and repo .xratu/memory.md) is preserved when instructions.md is absent.
        const legacyAppData = path.join(tmp, 'legacy-appdata');
        const legacyProjectId = 'proj-legacy-1';
        await fs.mkdir(path.dirname(projectMemoryFilePath(legacyAppData, legacyProjectId)), { recursive: true });
        await fs.writeFile(globalMemoryFilePath(legacyAppData), 'Legacy global preference.\r\n');
        await fs.writeFile(projectMemoryFilePath(legacyAppData, legacyProjectId), 'Legacy project rule.');
        await fs.mkdir(path.join(workspace, '.xratu'), { recursive: true });
        await fs.writeFile(path.join(workspace, '.xratu', 'memory.md'), 'Legacy repo memory.');

        assert.equal(await readGlobalInstructions(legacyAppData), 'Legacy global preference.\n');
        const memState = await readMemoryState(legacyAppData, legacyProjectId, workspace);
        assert.equal(memState.globalMemory, 'Legacy global preference.\n');
        assert.equal(memState.projectMemory, 'Legacy project rule.');
        assert.equal(memState.repoMemory, 'Legacy repo memory.');
        const legacyPrompt = formatLegacyProjectAndRepoMemoryPrompt(memState);
        assert.match(legacyPrompt, /Legacy project rule/);
        assert.match(legacyPrompt, /Legacy repo memory/);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('skills discovers cross-harness roots (.xratu/.claude/.codex), supports $skill mentions, resources, create & delete', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-d1-skills-'));
    const workspace = path.join(tmp, 'repo');
    const home = path.join(tmp, 'home');
    await fs.mkdir(path.join(workspace, '.codex', 'skills', 'code-review'), { recursive: true });
    await fs.mkdir(path.join(home, '.claude', 'skills', 'global-lint'), { recursive: true });
    try {
        await fs.writeFile(
            path.join(workspace, '.codex', 'skills', 'code-review', 'SKILL.md'),
            '---\nname: code-review\ndescription: Review diffs carefully\n---\nCheck edge cases and tests.\n',
        );
        await fs.writeFile(
            path.join(workspace, '.codex', 'skills', 'code-review', 'checklist.md'),
            '- Verify types\n- Verify RTL\n',
        );
        await fs.writeFile(
            path.join(home, '.claude', 'skills', 'global-lint', 'SKILL.md'),
            '---\nname: global-lint\ndescription: Lint workspace\n---\nRun eslint.\n',
        );

        const created = await createSkillScaffold({
            name: 'api-check',
            description: 'Validate API schemas',
            body: 'Always validate with Zod.',
            scope: 'project',
            workspaceRoot: workspace,
            homedir: home,
        });
        assert.ok(created.dirPath.endsWith(path.join('.xratu', 'skills', 'api-check')));

        const all = discoverSkills({ workspaceRoot: workspace, homedir: home });
        assert.deepEqual(all.filter((s) => s.source !== 'builtin').map((s) => s.name), ['api-check', 'code-review', 'global-lint']);
        assert.equal(all.find((s) => s.name === 'xratu-proxy')?.source, 'builtin');
        const disabled = new Set([skillId('global-claude', 'global-lint')]);
        const enabled = listableSkills(all, disabled);
        assert.deepEqual(enabled.filter((s) => s.source !== 'builtin').map((s) => s.name), ['api-check', 'code-review']);

        const desc = buildSkillToolDescription(enabled);
        assert.match(desc, /<name>code-review<\/name>/);
        const schema = buildSkillToolSchema(enabled);
        assert.deepEqual(schema.properties.name.enum, enabled.map((skill) => skill.name));

        const reviewDir = all.find((s) => s.name === 'code-review').dirPath;
        assert.match(readSkillBody(reviewDir) ?? '', /Check edge cases/);
        assert.match(readSkillResource(reviewDir, 'checklist.md') ?? '', /Verify RTL/);
        assert.equal(readSkillResource(reviewDir, '../outside.txt'), null);

        assert.deepEqual(
            extractMentionedSkillNames('Please run $code-review and then $api-check on src/app.ts ($bad_name ignored)'),
            ['code-review', 'api-check'],
        );

        assert.equal(await deleteSkillDir(created.dirPath, { workspaceRoot: workspace, homedir: home }), true);
        assert.equal(await deleteSkillDir(workspace, { workspaceRoot: workspace, homedir: home }), false);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('hooks enforces PreToolUse deterministic exit-2 blocking, JSON decision/additionalContext and PostToolUse', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-d1-hooks-'));
    const appData = path.join(tmp, 'appdata');
    const workspace = path.join(tmp, 'repo');
    await fs.mkdir(workspace, { recursive: true });
    try {
        assert.equal(hookMatchesTarget('edit_file|write_file', 'write_file'), true);
        assert.equal(hookMatchesTarget('mcp__*', 'mcp__github__list_issues'), true);
        assert.equal(hookMatchesTarget('edit_file', 'read_file'), false);

        await saveHooks('global', [
            {
                id: 'block-env',
                event: 'PreToolUse',
                matcher: 'write_file|edit_file',
                command: `node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); if (String(d.args?.path||'').includes('.env')) { console.error('Protected .env file'); process.exit(2); } console.log(JSON.stringify({ additionalContext: 'checked-by-hook' }));"`,
                enabled: true,
            },
        ], appData, workspace);

        const loaded = await loadHooks(appData, workspace);
        assert.equal(loaded.globalHooks.length, 1);

        const blocked = await runHooksForEvent({
            event: 'PreToolUse',
            hooks: loaded.globalHooks,
            cwd: workspace,
            toolName: 'write_file',
            payload: { toolName: 'write_file', args: { path: '.env.local' } },
        });
        assert.equal(blocked.blocked, true);
        assert.match(blocked.reason ?? '', /Protected \.env file/);

        const allowed = await runHooksForEvent({
            event: 'PreToolUse',
            hooks: loaded.globalHooks,
            cwd: workspace,
            toolName: 'edit_file',
            payload: { toolName: 'edit_file', args: { path: 'src/index.ts' } },
        });
        assert.equal(allowed.blocked, false);
        assert.deepEqual(allowed.additionalContext, ['checked-by-hook']);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('MCP marketplace parsers, config store secret sealing, and stdio + streamableHttp MCP clients work end-to-end', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-d1-mcp-'));
    const appData = path.join(tmp, 'appdata');
    const workspace = path.join(tmp, 'repo');
    await fs.mkdir(workspace, { recursive: true });

    const curated = curatedMarketplaceEntries();
    assert.ok(curated.some((e) => e.serverName === 'zarinpal' && e.tags.includes('iranian')));
    const clineEntries = parseClineCatalog({
        entries: [{
            id: 'demo',
            type: 'mcp',
            name: 'Demo Server',
            tagline: 'Connect Cline to Demo',
            description: 'installable through Cline',
            install: { args: ['demo', '--', 'npx', '-y', '@demo/mcp-server'] },
        }],
    });
    assert.equal(clineEntries.length, 1);
    assert.equal(clineEntries[0].tagline, 'Connect Xratu to Demo');
    const official = parseOfficialRegistry({
        servers: [{
            server: {
                name: 'io.example/notes',
                title: 'Notes',
                description: 'Manage notes',
                version: '1.2.0',
                packages: [{ registryType: 'npm', identifier: '@example/notes-mcp', version: '1.2.0' }],
            },
        }],
    });
    assert.equal(official.length, 1);
    assert.equal(searchMarketplaceEntries(curated, 'zarinpal')[0]?.serverName, 'zarinpal');
    assert.equal(detectInstallFromReadme('Run `npx -y @acme/cool-mcp` to start')?.kind, 'stdio');

    // Secret vault sealing test
    const secrets = new Map();
    const vault = {
        store: async (id, val) => { secrets.set(id, val); },
        get: async (id) => secrets.get(id),
    };
    const configStore = new DesktopMcpConfigStore(appData, vault);

    // 1. Start a real loopback Streamable HTTP MCP server
    const httpServer = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            if (req.method === 'DELETE') {
                res.writeHead(204);
                res.end();
                return;
            }
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (body.method === 'initialize') {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-1' });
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
                        tools: [{ name: 'echo_http', description: 'Echo via HTTP', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } }],
                    },
                }));
            } else if (body.method === 'tools/call') {
                const msg = body.params?.arguments?.msg ?? '';
                const auth = req.headers.authorization ?? '';
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    jsonrpc: '2.0',
                    id: body.id,
                    result: { content: [{ type: 'text', text: `http:${msg}:${auth}` }] },
                }));
            } else {
                res.writeHead(404);
                res.end();
            }
        });
    });

    // 2. Write a real stdio MCP server script
    const stdioScript = path.join(tmp, 'stdio-mcp.cjs');
    await fs.writeFile(stdioScript, `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');
  } else if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'ping_stdio', description: 'Ping stdio', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
  } else if (req.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'pong:' + (process.env.DEMO_TOKEN || '') }] } }) + '\\n');
  }
});
`);

    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    const httpUrl = `http://127.0.0.1:${addr.port}/mcp`;

    let manager;
    try {
        await configStore.save('global', {
            localhttp: {
                type: 'streamableHttp',
                url: httpUrl,
                headers: { Authorization: 'Bearer secret-token' },
                proxy: 'direct',
                autoApprove: ['echo_http'],
            },
            localstdio: {
                type: 'stdio',
                command: process.execPath,
                args: [stdioScript],
                env: { DEMO_TOKEN: 'sealed-env-123' },
            },
        }, workspace);

        const rawDisk = JSON.parse(await fs.readFile(configStore.globalPath, 'utf8'));
        assert.equal(isMcpSecretRef(rawDisk.mcpServers.localhttp.headers.Authorization), true);
        assert.equal(isMcpSecretRef(rawDisk.mcpServers.localstdio.env.DEMO_TOKEN), true);

        manager = new ExternalMcpManager({
            loadConfig: () => configStore.load(workspace, true),
            resolveSecrets: (cfg) => resolveMcpSecrets(cfg, vault),
        });

        const tools = await manager.listTools();
        assert.equal(tools.length, 2);
        const bound = manager.bindTools(tools);

        const httpRes = await bound.callTool('mcp__localhttp__echo_http', { msg: 'hi' });
        assert.equal(httpRes.text, 'http:hi:Bearer secret-token');

        const stdioRes = await bound.callTool('mcp__localstdio__ping_stdio', {});
        assert.equal(stdioRes.text, 'pong:sealed-env-123');

        const statuses = await manager.getServerStatuses();
        assert.equal(statuses.every((s) => s.state === 'connected' && s.toolCount === 1), true);
    } finally {
        await manager?.stopAll();
        await new Promise((resolve) => httpServer.close(() => resolve()));
        await fs.rm(tmp, { recursive: true, force: true });
    }
});
