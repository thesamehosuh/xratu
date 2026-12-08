import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
    discoverSlashCommands,
    expandSlashCommandTemplate,
    parseSlashCommandMd,
} from '../out/slashCommands.js';
import { parseCliEngineLine } from '../out/engines/cliEngines.js';

test('parseSlashCommandMd parses YAML frontmatter, Persian aliases, and template body', () => {
    const parsed = parseSlashCommandMd([
        '---',
        'name: ship',
        'aliases: [انتشار, deploy]',
        'description: Run tests and prepare a release tag',
        'description-fa: اجرای تست ها و آماده سازی انتشار',
        'argument-hint: <version>',
        'mode: ask',
        '---',
        'Prepare release $1 with notes: $ARGUMENTS',
    ].join('\n'));
    assert.equal(parsed.name, 'ship');
    assert.deepEqual(parsed.aliases, ['انتشار', 'deploy']);
    assert.equal(parsed.description, 'Run tests and prepare a release tag');
    assert.equal(parsed.descriptionFa, 'اجرای تست ها و آماده سازی انتشار');
    assert.equal(parsed.argumentHint, '<version>');
    assert.equal(parsed.mode, 'ask');
    assert.equal(parsed.body, 'Prepare release $1 with notes: $ARGUMENTS');
});

test('expandSlashCommandTemplate expands $ARGUMENTS, positional $1/$2, {{args}}, and appends fallback args', () => {
    assert.equal(
        expandSlashCommandTemplate('Deploy $1 to $2 ($ARGUMENTS)', 'v2.4 staging'),
        'Deploy v2.4 to staging (v2.4 staging)',
    );
    assert.equal(
        expandSlashCommandTemplate('Summarize: {{args}}', 'auth flow'),
        'Summarize: auth flow',
    );
    assert.equal(
        expandSlashCommandTemplate('Audit the router carefully.', 'focus on middleware'),
        'Audit the router carefully.\n\nfocus on middleware',
    );
});

test('discoverSlashCommands scans Xratu, Claude, Codex, OpenCode dirs + JSONC + engine native + live CLI commands', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-slash-eng-'));
    const workspace = path.join(root, 'repo');
    const home = path.join(root, 'home');
    try {
        await fs.mkdir(path.join(workspace, '.xratu', 'commands', 'git'), { recursive: true });
        await fs.mkdir(path.join(workspace, '.claude', 'commands'), { recursive: true });
        await fs.mkdir(path.join(workspace, '.codex', 'prompts'), { recursive: true });
        await fs.mkdir(path.join(workspace, '.opencode', 'commands'), { recursive: true });
        await fs.mkdir(path.join(home, '.xratu', 'commands'), { recursive: true });

        await fs.writeFile(
            path.join(workspace, '.xratu', 'commands', 'git', 'ship.md'),
            '---\naliases: [انتشار]\ndescription: Ship current branch\n---\nShip $ARGUMENTS',
        );
        await fs.writeFile(
            path.join(workspace, '.claude', 'commands', 'api-check.md'),
            '---\ndescription: Validate OpenAPI contracts\n---\nCheck API contracts for $ARGUMENTS',
        );
        await fs.writeFile(
            path.join(workspace, '.codex', 'prompts', 'bench.md'),
            'Run micro-benchmarks on $ARGUMENTS',
        );
        await fs.writeFile(
            path.join(workspace, '.opencode', 'commands', 'lint-fix.md'),
            'Fix lint issues in $ARGUMENTS',
        );
        await fs.writeFile(
            path.join(workspace, 'opencode.jsonc'),
            '// OpenCode project config\n{ "command": { "migrate": { "description": "Run DB migration", "template": "Migrate $ARGUMENTS" } } }\n',
        );
        await fs.writeFile(
            path.join(home, '.xratu', 'commands', 'standup.md'),
            'Draft a concise daily standup.',
        );

        const claudeList = discoverSlashCommands({
            workspaceRoot: workspace,
            homedir: home,
            activeEngine: 'claude',
            liveEngineCommands: { claude: ['custom-live-plugin'] },
        });
        const names = new Set(claudeList.map((c) => c.name));
        assert.ok(names.has('git:ship'), 'nested .xratu/commands/git/ship.md discovered');
        assert.ok(names.has('api-check'), '.claude/commands/api-check.md discovered');
        assert.ok(names.has('bench'), '.codex/prompts/bench.md discovered');
        assert.ok(names.has('lint-fix'), '.opencode/commands/lint-fix.md discovered');
        assert.ok(names.has('migrate'), 'opencode.jsonc command discovered');
        assert.ok(names.has('standup'), 'global ~/.xratu/commands/standup.md discovered');
        assert.ok(names.has('pr-comments'), 'Claude Code native slash command exposed when claude engine is active');
        assert.ok(names.has('custom-live-plugin'), 'Live runtime-discovered Claude slash command merged');

        const ship = claudeList.find((c) => c.name === 'git:ship');
        assert.deepEqual(ship?.aliases, ['انتشار']);

        const opencodeList = discoverSlashCommands({
            workspaceRoot: workspace,
            homedir: home,
            activeEngine: 'opencode',
        });
        assert.ok(opencodeList.some((c) => c.name === 'share' && c.source === 'engine-opencode'));
        assert.equal(opencodeList.some((c) => c.name === 'pr-comments'), false, 'Claude native commands hidden when OpenCode is active');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('parseCliEngineLine extracts Claude system.init slash_commands', () => {
    const line = JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-123',
        slash_commands: ['/compact', 'pr-comments', 'team:deploy'],
    });
    const events = parseCliEngineLine('claude', line);
    assert.ok(events.some((e) => e.type === 'session' && e.nativeSessionId === 'sess-123'));
    const slashEv = events.find((e) => e.type === 'slashCommands');
    assert.deepEqual(slashEv, { type: 'slashCommands', commands: ['compact', 'pr-comments', 'team:deploy'] });
});
