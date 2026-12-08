import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { strict as assert } from 'node:assert';
import test from 'node:test';
import { MessageItem } from '../src/components/MessageItem';
import { CompactSteps } from '../src/components/CompactSteps';
import { renderDesktopMarkdown } from '../src/desktopMarkdown';
import { setLocale } from '../src/i18n';
import {
    compactThoughtPreview,
    hasThoughtContent,
    liveThoughtLine,
    THOUGHT_PREVIEW_MAX_LENGTH,
} from '../src/thoughtSummary';
import { commandProgramName, liveToolActivityLabel } from '../src/liveToolLabel';
import type { ChatMessage, Step } from '../src/types';

const desktopPrefs = {
    expand: {},
    options: { detail: 'balanced' as const, commands: 'collapsed' as const, reasoning: 'collapsed' as const, compactCompleted: true },
};

const renderMd = (value: string) => renderDesktopMarkdown(value, 'Copy');

test('liveThoughtLine extracts bold headings, latest live headings, and first sentences across scripts', () => {
    assert.equal(liveThoughtLine('**Checking auth flow**\nInspecting token refresh logic.'), 'Checking auth flow');
    assert.equal(
        liveThoughtLine('**First heading**\nDetails.\n\n**Second heading**\nMore details.', { preferLatestHeading: true }),
        'Second heading',
    );
    assert.equal(
        liveThoughtLine('**First heading**\nDetails.\n\n**Second heading**\nMore details.'),
        'First heading',
    );
    assert.equal(
        liveThoughtLine('Let me inspect [app.ts](file:///app.ts) first. Then I will update tests.'),
        'Let me inspect app.ts first.',
    );
    assert.equal(
        liveThoughtLine('آیا این فایل تغییر کرده است؟ بیایید بررسی کنیم.'),
        'آیا این فایل تغییر کرده است؟',
    );
    assert.equal(
        liveThoughtLine('設定を確認します。次にテストを実行します。'),
        '設定を確認します。',
    );
    assert.equal(
        liveThoughtLine('### Inspecting layout\nChecking sidebar tokens.'),
        'Inspecting layout',
    );
    assert.equal(
        liveThoughtLine('### First section\nDetails.\n\n## Latest section\nMore details.', { preferLatestHeading: true }),
        'Latest section',
    );
    assert.equal(liveThoughtLine('   '), '');
    assert.equal(liveThoughtLine('**Old heading**\n' + 'Long explanation. '.repeat(1000) + '\n\n**Current work**\nNow checking tests.', { preferLatestHeading: true }), 'Current work');
    assert.equal(hasThoughtContent('   \n  '), false);
    assert.equal(hasThoughtContent('Checking'), true);
});

test('compactThoughtPreview flattens Markdown, preserves surrogate pairs, and falls back when empty', () => {
    assert.equal(
        compactThoughtPreview(
            '## Reasoning\n\nUse **bold**, *em*, `code`, [a link](https://example.com) and ![alt](x.png)\n- one\n- two\n> quote\n<!-- comment -->',
            'Thought',
        ),
        'Reasoning Use bold, em, code, a link and alt one two quote',
    );
    assert.equal(compactThoughtPreview('<div></div>', 'Thought'), 'Thought');
    const nearCap = `${'x'.repeat(THOUGHT_PREVIEW_MAX_LENGTH - 1)}😀 tail`;
    assert.equal(compactThoughtPreview(nearCap, 'Thought'), 'x'.repeat(THOUGHT_PREVIEW_MAX_LENGTH - 1));
});

test('streaming MessageItem renders live thought summaries standalone and above active work groups', () => {
    setLocale('en');
    const thinkingOnly: ChatMessage = {
        id: 'live-think',
        role: 'assistant',
        status: 'streaming',
        text: '',
        createdAt: 1000,
        steps: [
            {
                id: 'th-1',
                kind: 'thinking',
                text: '**Inspecting layout**\nChecking sidebar tokens.\n\n**Updating chat rows**\nWiring previews now.',
                startedAt: 1000,
            },
        ],
    };
    const liveHtml = renderToString(createElement(MessageItem, {
        message: thinkingOnly,
        transcriptPrefs: desktopPrefs,
        renderAssistantMarkdown: renderMd,
    }));
    assert.match(liveHtml, /class="thought-live-text"[^>]*>Updating chat rows</);
    assert.match(liveHtml, /class="working-row"/);
    assert.match(liveHtml, /Thinking…/);

    // Multiple consecutive thinking steps while streaming replace the top summary in-place
    // rather than stacking duplicate thought rows above the bottom Thinking… indicator.
    const multiStreamingThink: ChatMessage = {
        id: 'live-think-multi',
        role: 'assistant',
        status: 'streaming',
        text: '',
        createdAt: 1000,
        steps: [
            { id: 'th-1', kind: 'thinking', text: '**All tests pass**\nEarlier reasoning.', startedAt: 1000, endedAt: 3000 },
            { id: 'th-2', kind: 'thinking', text: '**Reviewing regression coverage**\nChecking edge cases now.', startedAt: 3000 },
        ],
    };
    const multiLiveHtml = renderToString(createElement(MessageItem, {
        message: multiStreamingThink,
        transcriptPrefs: desktopPrefs,
        renderAssistantMarkdown: renderMd,
    }));
    assert.match(multiLiveHtml, /class="thought-live-text"[^>]*>Reviewing regression coverage</);
    assert.doesNotMatch(multiLiveHtml, /All tests pass/);
    assert.match(multiLiveHtml, /class="working-row"/);
    assert.match(multiLiveHtml, /Thinking…/);

    // Multi-thought all-thinking groups expand directly into ReasoningTraceBody
    // without nesting <details> accordions inside <details>, and tag rendered
    // markdown with msg-content-thinking so prose typography never leaks in.
    const expandedMultiThinkHtml = renderToString(createElement(MessageItem, {
        message: multiStreamingThink,
        transcriptPrefs: {
            expand: {},
            options: { detail: 'balanced', commands: 'collapsed', reasoning: 'expanded', compactCompleted: true },
        },
        renderAssistantMarkdown: renderMd,
    }));
    assert.match(expandedMultiThinkHtml, /class="step-think-body compact-think-trace"/);
    assert.match(expandedMultiThinkHtml, /class="msg-content msg-content-thinking"/);
    assert.equal((expandedMultiThinkHtml.match(/<details\b/g) ?? []).length, 1, 'multi-thought group expands directly without nested accordions');

    // Superseded thinking/mixed groups before intermediate prose settle cleanly:
    // no stale live 4-line thought-live-text or thought-live-row remains on earlier groups.
    const supersededTurn: ChatMessage = {
        id: 'superseded-turn',
        role: 'assistant',
        status: 'streaming',
        text: '',
        createdAt: 1000,
        steps: [
            { id: 'th-early', kind: 'thinking', text: '**Early plan**\nInspecting initial files.', startedAt: 1000 },
            { id: 'tx-mid', kind: 'text', text: 'Checking implementation now.', startedAt: 1500 },
            { id: 'c-late', kind: 'toolCall', tool: 'read_file', text: '{"path":"src/index.ts"}', startedAt: 2000 },
        ],
    };
    const supersededHtml = renderToString(createElement(MessageItem, {
        message: supersededTurn,
        transcriptPrefs: desktopPrefs,
        renderAssistantMarkdown: renderMd,
    }));
    assert.match(supersededHtml, /class="step-think-preview"[^>]*>Early plan Inspecting initial files\.</);
    assert.doesNotMatch(supersededHtml, /class="thought-live-text"/);

    const mixedLive: ChatMessage = {
        id: 'live-mixed',
        role: 'assistant',
        status: 'streaming',
        text: '',
        createdAt: 1000,
        steps: [
            { id: 'th-1', kind: 'thinking', text: '**Scanning tests**\nReading test suite.', startedAt: 1000, endedAt: 2000 },
            { id: 'c-1', kind: 'toolCall', tool: 'read_file', text: '{"path":"src/app.ts"}', startedAt: 2000 },
        ],
    };
    const mixedHtml = renderToString(createElement(MessageItem, {
        message: mixedLive,
        transcriptPrefs: desktopPrefs,
        renderAssistantMarkdown: renderMd,
    }));
    assert.doesNotMatch(mixedHtml, /class="thought-live-row"|Scanning tests/);
    assert.match(mixedHtml, /Reading app\.ts/);

    const runningNpmLive: ChatMessage = {
        id: 'live-npm',
        role: 'assistant',
        status: 'streaming',
        text: '',
        createdAt: 1000,
        steps: [
            { id: 'c-0', kind: 'toolCall', tool: 'read_file', text: '{"path":"package.json"}', result: 'ok', startedAt: 1000 },
            { id: 'th-2', kind: 'thinking', text: 'Initial validation suites pass cleanly with zero type or lint errors.', startedAt: 1500, endedAt: 1800 },
            { id: 'c-2', kind: 'toolCall', tool: 'run_terminal_command', text: JSON.stringify({ command: 'cd /repo && NODE_ENV=test npm run typecheck && npm test' }), startedAt: 2000 },
        ],
    };
    const npmHtml = renderToString(createElement(MessageItem, {
        message: runningNpmLive,
        transcriptPrefs: desktopPrefs,
        renderAssistantMarkdown: renderMd,
    }));
    assert.doesNotMatch(npmHtml, /Initial validation suites pass cleanly/);
    assert.match(npmHtml, />Running npm</);
    assert.doesNotMatch(npmHtml, /1 read/);

    // Completing a tool is not a response boundary: keep showing current work.
    const settledNpm: ChatMessage = {
        ...runningNpmLive,
        steps: runningNpmLive.steps.map((s) => (s.id === 'c-2' ? { ...s, result: 'Exit code: 0' } : s)),
    };
    const settledHtml = renderToString(createElement(MessageItem, {
        message: settledNpm,
        transcriptPrefs: desktopPrefs,
        renderAssistantMarkdown: renderMd,
    }));
    assert.doesNotMatch(settledHtml, /1 read|Ran 1 command/);
    assert.match(settledHtml, /Thinking/);
    const responseHtml = renderToString(createElement(MessageItem, {
        message: { ...settledNpm, steps: [...settledNpm.steps, { id: 'response', kind: 'text', text: 'Validation passed.\n\n' }] },
        transcriptPrefs: desktopPrefs, renderAssistantMarkdown: renderMd,
    }));
    assert.match(responseHtml, /1 read/);
    assert.match(responseHtml, /Ran 1 command/);

    // A new thought after completed tools replaces the live label and expands
    // directly to its complete trace, without another disclosure click.
    const thinkingAgain = { ...settledNpm, steps: [...settledNpm.steps,
        { id: 'latest-think', kind: 'thinking' as const, text: '**Reviewing results**\nFull latest reasoning marker.', startedAt: 4000 }] };
    const latestHtml = renderToString(createElement(MessageItem, { message: thinkingAgain, transcriptPrefs: desktopPrefs, renderAssistantMarkdown: renderMd }));
    assert.match(latestHtml, /is-current-thinking/);
    assert.match(latestHtml, /Reviewing results/);
    assert.doesNotMatch(latestHtml, /Ran 1 command|1 read/);
    const expandedLatest = renderToString(createElement(MessageItem, { message: thinkingAgain,
        transcriptPrefs: { expand: {}, options: { ...desktopPrefs.options, reasoning: 'expanded' } }, renderAssistantMarkdown: renderMd }));
    assert.match(expandedLatest, /Full latest reasoning marker/);
});

test('commandProgramName and liveToolActivityLabel describe live actions in EN and FA', () => {
    assert.equal(commandProgramName('npm run typecheck && npm test'), 'npm');
    assert.equal(commandProgramName('cd /tmp && ENV=1 /usr/bin/env bash -lc "rg liveThoughtLine src"'), 'rg');
    assert.equal(commandProgramName('sudo -n timeout 30s pytest -q'), 'pytest');
    assert.equal(commandProgramName('cmd.exe /c git.exe status'), 'git');
    assert.equal(commandProgramName('export FOO=1; cd ..'), null);

    setLocale('en');
    assert.equal(liveToolActivityLabel({ tool: 'run_terminal_command', text: '{"command":"npm test"}' }), 'Running npm');
    assert.equal(liveToolActivityLabel({ tool: 'read_file', text: '{"path":"webview-ui/src/MessageItem.tsx"}' }), 'Reading MessageItem.tsx');
    assert.equal(liveToolActivityLabel({ tool: 'edit_file', text: '{"path":"webview-ui/src/CompactSteps.tsx"}' }), 'Editing CompactSteps.tsx');
    assert.equal(liveToolActivityLabel({ tool: 'grep_search', text: '{"pattern":"liveThoughtLine"}' }), 'Searching liveThoughtLine');
    assert.equal(liveToolActivityLabel({ tool: 'fetch_url', text: '{"url":"https://www.docs.anthropic.com/en/api"}' }), 'Fetching docs.anthropic.com');

    setLocale('fa');
    assert.equal(liveToolActivityLabel({ tool: 'run_terminal_command', text: '{"command":"npm test"}' }), 'در حال اجرای npm');
    assert.equal(liveToolActivityLabel({ tool: 'read_file', text: '{"path":"src/app.ts"}' }), 'در حال خواندن app.ts');
    assert.equal(liveToolActivityLabel({ tool: 'edit_file', text: '{"path":"src/app.ts"}' }), 'در حال ویرایش app.ts');
    setLocale('en');
});

test('completed MessageItem and CompactSteps show T3-style thought previews and Persian labels', () => {
    setLocale('en');
    const singleThoughtDone: ChatMessage = {
        id: 'done-think',
        role: 'assistant',
        status: 'done',
        text: 'All set.',
        createdAt: 1000,
        completedAt: 5000,
        steps: [
            { id: 'th-1', kind: 'thinking', text: '**Verifying fix**\nEverything passes cleanly.', startedAt: 1000, endedAt: 3500 },
            { id: 'tx-1', kind: 'text', text: 'All set.', final: true },
        ],
    };
    const singleHtml = renderToString(createElement(MessageItem, {
        message: singleThoughtDone,
        transcriptPrefs: desktopPrefs,
        renderAssistantMarkdown: renderMd,
    }));
    assert.match(singleHtml, /class="completed-steps is-thought-only"/);
    assert.match(singleHtml, /Verifying fix Everything passes cleanly\./);
    assert.match(singleHtml, /All set\./);

    const multiThoughts: Step[] = [
        { id: 'th-1', kind: 'thinking', text: '**Step one**\nFirst reasoning.', startedAt: 1000, endedAt: 2000 },
        { id: 'th-2', kind: 'thinking', text: '**Step two**\nSecond reasoning.', startedAt: 2000, endedAt: 3000 },
    ];
    const multiHtml = renderToString(createElement(CompactSteps, {
        steps: multiThoughts,
        failed: () => false,
        createdAt: 1000,
        completedAt: 4000,
        renderMarkdown: renderMd,
        children: null,
    }));
    assert.match(multiHtml, /Thought \(×2\)/);
    assert.match(multiHtml, /Step two Second reasoning\./);

    setLocale('fa');
    const faHtml = renderToString(createElement(CompactSteps, {
        steps: multiThoughts,
        failed: () => false,
        createdAt: 1000,
        completedAt: 4000,
        renderMarkdown: renderMd,
        children: null,
    }));
    assert.match(faHtml, /تفکر \(×2\)/);
    assert.match(faHtml, /Step two Second reasoning\./);
    setLocale('en');

    const mixedCompleted: Step[] = [
        { id: 'th-1', kind: 'thinking', text: '**Checking imports**\nTracing dependencies.', startedAt: 1000, endedAt: 1800 },
        { id: 'c-1', kind: 'toolCall', tool: 'read_file', text: '{"path":"src/app.ts"}', result: 'ok', startedAt: 1800, endedAt: 2200 },
        { id: 'th-2', kind: 'thinking', text: '**Applying minimal patch**\nUpdating CompactSteps summary.', startedAt: 2200, endedAt: 2800 },
        { id: 'c-2', kind: 'toolCall', tool: 'run_terminal_command', text: '{"command":"npm test"}', result: 'Exit code: 0', startedAt: 2800, endedAt: 3900 },
    ];
    const mixedHtml = renderToString(createElement(CompactSteps, {
        steps: mixedCompleted,
        failed: () => false,
        createdAt: 1000,
        completedAt: 4000,
        renderMarkdown: renderMd,
        children: null,
    }));
    assert.match(mixedHtml, /class="completed-steps"/);
    assert.doesNotMatch(mixedHtml, /class="thought-live-row"/);
    assert.doesNotMatch(mixedHtml, /Applying minimal patch/);
    assert.match(mixedHtml, /1 read/);
    assert.match(mixedHtml, /Ran 1 command/);
});
