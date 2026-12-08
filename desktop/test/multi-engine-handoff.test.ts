import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readCodexRolloutUsage } from '../host/cli-engines';
import {
    buildCrossEngineHandoff,
    compactHandoffText,
    withInlineHandoffContext,
} from '../../packages/engine/src/engines/contextHandoff';
import {
    defaultEngineConfig,
    isCliEngineEnabled,
    type EngineConfig,
} from '../shared/orchestration-contracts';

test('isCliEngineEnabled supports enabling multiple CLI engines simultaneously without exclusivity', () => {
    // External CLI engines are strictly opt-in and stay disabled until enabled in Settings
    assert.equal(isCliEngineEnabled(defaultEngineConfig, 'claude', true), false);
    assert.equal(isCliEngineEnabled(defaultEngineConfig, 'codex', true), false);
    assert.equal(isCliEngineEnabled(defaultEngineConfig, 'opencode', false), false);

    // Explicit multi-engine enablement allows Claude + Codex + OpenCode concurrently
    const multi: EngineConfig = {
        activeEngine: 'xratu',
        enabledEngines: ['claude', 'codex'],
        disabledEngines: ['opencode'],
    };
    assert.equal(isCliEngineEnabled(multi, 'claude', false), true);
    assert.equal(isCliEngineEnabled(multi, 'codex', false), true);
    assert.equal(isCliEngineEnabled(multi, 'opencode', true), false);

    // Hidden engines stay disabled even if installed
    const hidden: EngineConfig = {
        activeEngine: 'xratu',
        hiddenEngines: ['codex'],
    };
    assert.equal(isCliEngineEnabled(hidden, 'codex', true), false);
});

test('buildCrossEngineHandoff produces compact portable context with messages, edits, and commands', () => {
    const handoff = buildCrossEngineHandoff({
        fromEngine: 'xratu',
        toEngine: 'claude',
        threadTitle: 'Auth refactor',
        summary: 'Migrated session store to SQLite.',
        messages: [
            { role: 'user', content: 'Audit login.ts and fix token refresh.' },
            {
                role: 'assistant',
                content: 'Updated refresh logic and added retry guard.',
                status: 'complete',
                engineId: 'xratu',
                edits: [{ state: 'applied', diff: { file: 'src/login.ts', added: 18, removed: 4 } }],
                steps: [{ kind: 'toolCall', tool: 'run_terminal_command', text: '{"command":"npm test"}' }],
            },
            {
                role: 'assistant',
                content: 'Temporary network error',
                status: 'failed',
                engineId: 'xratu',
            },
        ],
    });

    assert.match(handoff, /Context handoff from Xratu Native Engine to Claude Code CLI/);
    assert.match(handoff, /Thread: Auth refactor/);
    assert.match(handoff, /Earlier summary: Migrated session store to SQLite\./);
    assert.match(handoff, /- User: Audit login\.ts and fix token refresh\./);
    assert.match(handoff, /- Assistant \(Xratu Native Engine\): Updated refresh logic/);
    assert.match(handoff, /- File changes: src\/login\.ts \(\+18\/-4\)/);
    assert.match(handoff, /- Commands: run_terminal_command/);
    assert.doesNotMatch(handoff, /Temporary network error/);

    const combined = withInlineHandoffContext(handoff, 'Now add unit tests for token expiry.');
    assert.match(combined, /User message:\nNow add unit tests for token expiry\.$/);
});

test('buildCrossEngineHandoff respects character budget by keeping newest turns', () => {
    const messages = Array.from({ length: 20 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `Turn ${i}: ${'x'.repeat(300)}`,
        status: 'complete',
    }));
    const handoff = buildCrossEngineHandoff({
        fromEngine: 'claude',
        toEngine: 'codex',
        messages,
        maxChars: 1600,
    });
    assert.ok(handoff.length <= 1800);
    assert.match(handoff, /Turn 19:/);
    assert.match(handoff, /earlier messages? omitted for context budget/);
});

test('compactHandoffText collapses whitespace and never splits UTF-16 surrogate pairs', () => {
    const emoji = '🚀';
    const text = `${'a'.repeat(10)}${emoji}${'b'.repeat(20)}`;
    const result = compactHandoffText(text, 14); // end = 11 -> lands between high/low surrogate of emoji
    assert.ok(!/[\uD800-\uDBFF]$/.test(result.slice(0, -3)), 'Should not end with a lone high surrogate');
    assert.ok(result.endsWith('...'));
});

test('readCodexRolloutUsage reads last_token_usage occupancy and model_context_window instead of cumulative total_token_usage', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-codex-rollout-'));
    try {
        const now = new Date();
        const yyyy = String(now.getFullYear());
        const mm = String(now.getMonth() + 1).padStart(2, '0');
        const dd = String(now.getDate()).padStart(2, '0');
        const sessDir = path.join(tmp, 'sessions', yyyy, mm, dd);
        await mkdir(sessDir, { recursive: true });
        const sessionId = '01a21832-5cda-7911-b89c-5bb3d9418bdd';
        const rolloutFile = path.join(sessDir, `rollout-${yyyy}-${mm}-${dd}T12-00-00-${sessionId}.jsonl`);
        const lines = [
            JSON.stringify({
                type: 'event_msg',
                payload: {
                    type: 'token_count',
                    info: {
                        total_token_usage: { input_tokens: 18369, cached_input_tokens: 0, output_tokens: 210 },
                        last_token_usage: { input_tokens: 18369, cached_input_tokens: 0, output_tokens: 210 },
                        model_context_window: 258400,
                    },
                },
            }),
            JSON.stringify({
                type: 'event_msg',
                payload: {
                    type: 'token_count',
                    info: {
                        total_token_usage: { input_tokens: 454487, cached_input_tokens: 390000, output_tokens: 4200 },
                        last_token_usage: { input_tokens: 45773, cached_input_tokens: 41000, output_tokens: 180 },
                        model_context_window: 258400,
                    },
                },
            }),
            // Trailing null info entry should be skipped in favor of the latest real token_count
            JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: null } }),
        ];
        await writeFile(rolloutFile, `${lines.join('\n')}\n`, 'utf8');

        const usage = await readCodexRolloutUsage(sessionId, tmp);
        assert.ok(usage);
        assert.equal(usage.lastInputTokens, 45773);
        assert.equal(usage.lastOutputTokens, 180);
        assert.equal(usage.lastCachedTokens, 41000);
        assert.equal(usage.totalInputTokens, 454487);
        assert.equal(usage.totalOutputTokens, 4200);
        assert.equal(usage.contextWindow, 258400);
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
});
