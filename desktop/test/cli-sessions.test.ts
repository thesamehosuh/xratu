/**
 * Deterministic end-to-end protocol tests for persistent bidirectional CLI engine clients:
 * - Codex `app-server` JSON-RPC 2.0 (approvals + execpolicy, questions, steer, thread/sample Tab suggestions, quota, fork/compact/goal/review)
 * - Claude Code bidirectional `stream-json` control protocol (can_use_tool AskUserQuestion/ExitPlanMode/Bash, live set_model/fastMode, steer, prompt_suggestion, rate_limit_event)
 * - OpenCode v2 HTTP + SSE server (SSE deltas, permission/form replies, steer, session.generate Tab suggestions, quota, fork/compact/revert)
 */

import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    buildCliEngineInvocation,
    parseCliEngineLine,
    type CliParsedEvent,
} from '../../packages/engine/src/engines/cliEngines';
import {
    CodexAppServerClient,
    parseCodexModelList,
    parseCodexRateLimits,
} from '../host/cli-sessions/codex-app-server';
import {
    ClaudePersistentSession,
    parseClaudeUsageResponse,
    probeClaudeCapabilities,
} from '../host/cli-sessions/claude-session';
import {
    buildOpenCodePermissions,
    OpenCodeServerClient,
    parseOpenCodeUsageLimits,
} from '../host/cli-sessions/opencode-session';
import { normalizePromptSuggestionText } from '../host/cli-sessions/types';
import { desktopToolDefinitions } from '../host/workspace-tools';
import { isAvailableTool } from '../../packages/engine/src/tooling/toolPolicy';

async function makeMockScript(dir: string, name: string, source: string): Promise<string> {
    if (process.platform === 'win32') {
        const scriptFile = path.join(dir, `${name}.cjs`);
        const shimPath = path.join(dir, `${name}.cmd`);
        await writeFile(scriptFile, `${source}\n`, 'utf8');
        await writeFile(shimPath, `@echo off\r\n"${process.execPath}" "${scriptFile}" %*\r\n`, 'utf8');
        return shimPath;
    }
    const scriptPath = path.join(dir, name);
    const body = `#!${process.execPath}\n${source}\n`;
    await writeFile(scriptPath, body, 'utf8');
    await chmod(scriptPath, 0o755);
    return scriptPath;
}

test('CLI prompt suggestion normalization, quota parsers, and extended CLI flags work deterministically', () => {
    assert.equal(normalizePromptSuggestionText('  "Run the test suite now"  '), 'Run the test suite now');
    assert.equal(normalizePromptSuggestionText('Nothing'), null);
    assert.equal(normalizePromptSuggestionText('Delegated task finished'), null);

    const codexQuota = parseCodexRateLimits({
        rateLimits: {
            planType: 'plus',
            primary: { usedPercent: 42.4, windowDurationMins: 300, resetsAt: 1_900_000_000 },
            secondary: { usedPercent: 18, windowDurationMins: 10_080 },
        },
    });
    assert.ok(codexQuota);
    assert.equal(codexQuota.plan, 'plus');
    assert.equal(codexQuota.windows.length, 2);
    assert.equal(codexQuota.windows[0].kind, 'session');
    assert.equal(codexQuota.windows[0].usedPercent, 42);
    assert.equal(codexQuota.windows[1].kind, 'weekly');

    const codexModels = parseCodexModelList({
        data: [
            {
                id: 'gpt-5.3-codex',
                displayName: 'GPT-5.3 Codex',
                contextWindow: 400_000,
                supportedReasoningEfforts: [{ effort: 'low' }, { effort: 'high' }, { effort: 'xhigh' }],
                serviceTiers: ['standard', 'fast', 'ultrafast'],
            },
        ],
    });
    assert.equal(codexModels[1].id, 'gpt-5.3-codex');
    assert.deepEqual(codexModels[1].serviceTiers, ['standard', 'fast', 'ultrafast']);
    assert.equal(codexModels[1].supportsFastMode, true);

    const claudeQuota = parseClaudeUsageResponse({
        rate_limits: {
            five_hour: { utilization: 61, resets_at: '2026-12-01T22:00:00Z' },
            seven_day: { utilization: 25 },
            extra_usage: { is_enabled: true, utilization: 12 },
        },
    }, { plan: 'max', email: 'dev@example.com' });
    assert.ok(claudeQuota);
    assert.equal(claudeQuota.plan, 'max');
    assert.equal(claudeQuota.windows.length, 3);
    assert.equal(claudeQuota.windows[0].usedPercent, 61);

    const ocQuota = parseOpenCodeUsageLimits({
        plan: 'go',
        windows: [{ id: 'w1', kind: 'session', label: '5h limit', usedPercent: 33 }],
    });
    assert.ok(ocQuota);
    assert.equal(ocQuota.plan, 'go');
    assert.equal(ocQuota.windows[0].usedPercent, 33);

    const claudeInv = buildCliEngineInvocation('claude', {
        prompt: 'check tests',
        mode: 'auto',
        cwd: '/tmp',
        promptSuggestions: true,
        fastMode: true,
    });
    assert.ok(claudeInv.args.includes('auto'));
    assert.ok(claudeInv.args.includes('--prompt-suggestions'));
    assert.ok(claudeInv.args.includes('--settings'));

    const codexInv = buildCliEngineInvocation('codex', {
        prompt: 'check tests',
        mode: 'auto',
        cwd: '/tmp',
        serviceTier: 'fast',
    });
    assert.ok(codexInv.args.includes('approvals_reviewer="auto_review"'));
    assert.ok(codexInv.args.includes('service_tier="fast"'));

    const sugEvents = parseCliEngineLine('claude', JSON.stringify({
        type: 'prompt_suggestion',
        suggestion: 'Add unit tests for the new parser',
    }));
    assert.deepEqual(sugEvents, [{ type: 'promptSuggestion', text: 'Add unit tests for the new parser' }]);

    const rlEvents = parseCliEngineLine('claude', JSON.stringify({
        type: 'rate_limit_event',
        rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.72 },
    }));
    assert.equal(rlEvents[0]?.type, 'rateLimit');
    if (rlEvents[0]?.type === 'rateLimit') {
        assert.equal(rlEvents[0].utilization, 72);
    }
});

test('CodexAppServerClient handles handshake, approvals, questions, steer, Tab thread/sample, quota, fork, compact, and goals', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-codex-rpc-'));
    try {
        const mockBin = await makeMockScript(tmp, 'mock-codex', `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let pendingServerReq = new Map();
let nextSrvId = 1000;
const askClient = (method, params) => new Promise((resolve) => {
    const id = nextSrvId++;
    pendingServerReq.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
});

let lastSteer = null;
let lastTurnParams = null;

rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (typeof msg.id === 'number' && !msg.method) {
        const cb = pendingServerReq.get(msg.id);
        if (cb) {
            pendingServerReq.delete(msg.id);
            cb(msg.result);
        }
        return;
    }
    if (!msg.method) return;
    const { id, method, params } = msg;
    if (method === 'initialize') {
        send({ jsonrpc: '2.0', id, result: { userAgent: 'codex-cli/0.172.0' } });
    } else if (method === 'account/read') {
        send({ jsonrpc: '2.0', id, result: { account: { email: 'test@openai.local', planType: 'pro' } } });
    } else if (method === 'model/list') {
        send({ jsonrpc: '2.0', id, result: { data: [{ id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', contextWindow: 400000, serviceTiers: ['standard', 'fast'] }] } });
    } else if (method === 'account/rateLimits/read') {
        send({ jsonrpc: '2.0', id, result: { rateLimits: { planType: 'pro', primary: { usedPercent: 28, windowDurationMins: 300 } } } });
    } else if (method === 'skills/list') {
        send({ jsonrpc: '2.0', id, result: { skills: [{ name: 'triage', description: 'Triage failing tests' }] } });
    } else if (method === 'thread/start') {
        if (params?.config?.['features.default_mode_request_user_input'] !== true) {
            send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'missing default_mode_request_user_input' } });
            return;
        }
        if (params?.config?.model_reasoning_summary !== 'detailed') {
            send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'missing detailed model_reasoning_summary' } });
            return;
        }
        send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_codex_1' } } });
    } else if (method === 'thread/resume') {
        send({ jsonrpc: '2.0', id, result: { thread: { id: params.threadId } } });
    } else if (method === 'thread/name/set' || method === 'thread/settings/update' || method === 'thread/compact/start') {
        send({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'thread/fork') {
        send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_codex_fork_1' } } });
    } else if (method === 'thread/goal/set') {
        send({ jsonrpc: '2.0', id, result: { goal: { objective: params.objective, status: params.status } } });
        send({ jsonrpc: '2.0', method: 'thread/goal/updated', params: { threadId: params.threadId, goal: { objective: params.objective, status: params.status } } });
    } else if (method === 'thread/goal/clear') {
        send({ jsonrpc: '2.0', id, result: {} });
        send({ jsonrpc: '2.0', method: 'thread/goal/cleared', params: { threadId: params.threadId } });
    } else if (method === 'turn/steer') {
        lastSteer = params.input?.[0]?.text ?? '';
        send({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'thread/sample') {
        send({ jsonrpc: '2.0', id, result: { text: 'Run npm test to verify the refactor' } });
    } else if (method === 'turn/start') {
        if (params.additionalContext && (Array.isArray(params.additionalContext) || params.additionalContext?.xratu_context?.kind !== 'application' || typeof params.additionalContext?.xratu_context?.value !== 'string')) {
            send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'invalid additionalContext map' } });
            return;
        }
        lastTurnParams = params;
        send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn_1' } } });
        send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: params.threadId, turn: { id: 'turn_1' } } });
        send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { threadId: params.threadId, itemId: 'r1', summaryIndex: 0, delta: '**Checking workspace**\\nScanning files.' } });
        send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { threadId: params.threadId, itemId: 'r1', summaryIndex: 1, delta: '**Running tests**\\nPreparing command.' } });
        const appr = await askClient('item/commandExecution/requestApproval', {
            threadId: params.threadId,
            turnId: 'turn_1',
            itemId: 'cmd1',
            approvalId: 'appr_cmd1',
            command: 'npm test',
            cwd: '/tmp',
            reason: 'Verify test suite',
            proposedExecpolicyAmendment: ['npm', 'test'],
        });
        const qRes = await askClient('item/tool/requestUserInput', {
            threadId: params.threadId,
            turnId: 'turn_1',
            itemId: 'q1',
            questions: [{ id: 'scope', header: 'Scope', question: 'Run unit or full tests?', options: [{ label: 'Unit', recommended: true }, { label: 'Full' }] }],
        });
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: params.threadId, itemId: 'm1', delta: 'Approved=' + JSON.stringify(appr.decision) + ' Answer=' + (qRes.answers?.scope?.answers?.[0] ?? '') + ' Mode=' + lastTurnParams.approvalsReviewer + ' Summary=' + lastTurnParams.summary } });
        send({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: params.threadId, tokenUsage: { modelContextWindow: 400000, last: { inputTokens: 1200, outputTokens: 80, cachedInputTokens: 400 } } } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'turn_1', status: 'completed' } } });
    }
});
`);

        const client = new CodexAppServerClient(mockBin);
        try {
            const probe = await client.probe(tmp);
            assert.equal(probe.version, 'codex-cli 0.172.0');
            assert.equal(probe.accountPlan, 'pro');
            assert.equal(probe.quota?.windows[0].usedPercent, 28);
            assert.ok(probe.models?.some((m) => m.id === 'gpt-5.3-codex' && m.supportsFastMode));
            assert.ok(probe.slashCommands?.some((c) => c.name === 'triage'));

            const events: CliParsedEvent[] = [];
            let gotSuggestion = '';
            let gotSuggestedRule = '';
            const ac = new AbortController();
            const handle = await client.startTurn({
                prompt: 'Refactor auth',
                cwd: tmp,
                mode: 'auto',
                model: 'gpt-5.3-codex',
                serviceTier: 'fast',
                additionalContext: 'Remember user prefers Vitest.',
                promptSuggestions: true,
                signal: ac.signal,
            }, {
                onEvent: (ev) => events.push(ev),
                onApprovalRequest: async (req) => {
                    gotSuggestedRule = req.suggestedRule ?? '';
                    return { approved: true, sessionApprove: true };
                },
                onQuestionRequest: async (req) => {
                    assert.equal(req.questions[0].id, 'scope');
                    return { answers: { scope: ['Unit'] } };
                },
                onPromptSuggestion: (text) => { gotSuggestion = text; },
            });

            const res = await handle.done;
            assert.equal(res.exitCode, 0);
            assert.equal(res.nativeSessionId, 'thr_codex_1');
            assert.equal(await handle.updateLiveOptions?.({ mode: 'ask', serviceTier: 'fast' }), false, 'Codex must return false when live mode change is requested');
            assert.equal(await handle.updateLiveOptions?.({ serviceTier: 'fast' }), true, 'Codex still allows serviceTier-only live updates');
            assert.equal(gotSuggestedRule, 'npm test');
            const textOut = events.filter((e) => e.type === 'text').map((e) => e.text).join('');
            assert.match(textOut, /acceptWithExecpolicyAmendment/);
            assert.match(textOut, /Answer=Unit/);
            assert.match(textOut, /Mode=auto_review/);
            assert.match(textOut, /Summary=detailed/);
            const thinkingEvents = events.filter((e): e is Extract<CliParsedEvent, { type: 'thinking' }> => e.type === 'thinking');
            assert.equal(thinkingEvents.length, 2, 'emits both Codex reasoning summary parts');
            assert.equal(thinkingEvents[0].newBlock, undefined);
            assert.equal(thinkingEvents[1].newBlock, true, 'starts a new reasoning block when summaryIndex changes');

            // Wait briefly for the forked out-of-band thread/sample prompt suggestion
            await new Promise((r) => setTimeout(r, 80));
            assert.equal(gotSuggestion, 'Run npm test to verify the refactor');

            const forkedId = await client.forkThread('thr_codex_1', tmp);
            assert.equal(forkedId, 'thr_codex_fork_1');
            assert.equal(await client.compactThread('thr_codex_1', tmp), true);
            const goal = await client.manageGoal('thr_codex_1', tmp, 'set', 'Make all tests green');
            assert.deepEqual(goal, { objective: 'Make all tests green', status: 'active' });
            assert.equal(await client.manageGoal('thr_codex_1', tmp, 'clear'), null);
        } finally {
            await client.dispose();
        }
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
});

test('Codex bills turn deltas across repeated snapshots, warm turns, and cold resume replay', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-codex-billing-'));
    const mockBin = await makeMockScript(tmp, 'mock-codex-billing', `
const readline = require('node:readline');
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const totals = new Map([['resumed', { inputTokens: 10000, outputTokens: 1000, cachedInputTokens: 9000 }]]);
let seq = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') send({ id, result: {} });
    else if (method === 'thread/start') {
        totals.set('fresh', { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 });
        send({ id, result: { thread: { id: 'fresh' } } });
    } else if (method === 'thread/resume') {
        send({ id, result: { thread: { id: params.threadId } } });
        send({ method: 'thread/tokenUsage/updated', params: { threadId: params.threadId, turnId: 'old', tokenUsage: { total: totals.get(params.threadId) } } });
    } else if (method === 'turn/start') {
        const turnId = 'turn-' + ++seq;
        send({ id, result: { turn: { id: turnId } } });
        send({ method: 'turn/started', params: { threadId: params.threadId, turn: { id: turnId } } });
        for (const input of [1000, 2000]) {
            const last = { inputTokens: input, outputTokens: input / 10, cachedInputTokens: input * 0.8 };
            const total = totals.get(params.threadId);
            for (const key of Object.keys(last)) total[key] += last[key];
            const snapshot = { method: 'thread/tokenUsage/updated', params: { threadId: params.threadId, turnId, tokenUsage: { total, last, modelContextWindow: 272000 } } };
            send(snapshot);
            send(snapshot);
        }
        send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: turnId, status: 'completed' } } });
    } else if (id !== undefined) send({ id, result: {} });
});
`);
    const client = new CodexAppServerClient(mockBin);
    try {
        for (const nativeSessionId of [undefined, 'fresh', 'resumed']) {
            const events: CliParsedEvent[] = [];
            const handle = await client.startTurn({
                prompt: 'Check billing', cwd: tmp, mode: 'auto', model: 'gpt-6-luna',
                nativeSessionId, promptSuggestions: false, signal: new AbortController().signal,
            }, {
                onEvent: event => events.push(event),
                onApprovalRequest: async () => ({ approved: false }),
                onQuestionRequest: async () => ({ answers: {} }),
            });
            await handle.done;
            const billing = events.filter((event): event is Extract<CliParsedEvent, { type: 'usage' }> => event.type === 'usage' && event.scope === 'billing');
            assert.deepEqual(billing.map(event => [event.inputTokens, event.outputTokens, event.cachedTokens]), [
                [1000, 100, 800], [1000, 100, 800], [3000, 300, 2400], [3000, 300, 2400],
            ], `Only this turn is billed (${nativeSessionId ?? 'new'})`);
            assert.ok(events.some(event => event.type === 'usage' && event.scope === 'context' && event.inputTokens === 2000));
        }
    } finally {
        await client.dispose();
        await rm(tmp, { recursive: true, force: true });
    }
});

test('ClaudePersistentSession handles control handshake, AskUserQuestion, ExitPlanMode, live fastMode/steer, prompt_suggestion, and probe', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-claude-ctl-'));
    try {
        const mockBin = await makeMockScript(tmp, 'mock-claude', `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let pending = new Map();
let seq = 1;
const askHost = (request) => new Promise((resolve) => {
    const request_id = 'cli_' + (seq++);
    pending.set(request_id, resolve);
    send({ type: 'control_request', request_id, request });
});
let liveSettings = {};

rl.on('line', async (line) => {
    const t = line.trim();
    if (!t) return;
    const frame = JSON.parse(t);
    if (frame.type === 'control_response') {
        const cb = pending.get(frame.response?.request_id);
        if (cb) {
            pending.delete(frame.response.request_id);
            cb(frame.response.response);
        }
        return;
    }
    if (frame.type === 'control_request') {
        const sub = frame.request?.subtype;
        if (sub === 'initialize') {
            send({
                type: 'control_response',
                response: {
                    subtype: 'success',
                    request_id: frame.request_id,
                    response: {
                        account: { email: 'dev@anthropic.local', subscriptionType: 'max' },
                        commands: [{ name: 'compact', description: 'Compact context' }],
                        models: [{ value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', supportedEffortLevels: ['low', 'medium', 'high'] }],
                    },
                },
            });
        } else if (sub === 'get_usage') {
            send({
                type: 'control_response',
                response: {
                    subtype: 'success',
                    request_id: frame.request_id,
                    response: {
                        rate_limits_available: true,
                        rate_limits: { five_hour: { utilization: 44 }, seven_day: { utilization: 19 } },
                    },
                },
            });
        } else if (sub === 'apply_flag_settings') {
            liveSettings = { ...liveSettings, ...(frame.request.settings || {}) };
            send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } });
        } else {
            send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } });
        }
        return;
    }
    if (frame.type === 'user') {
        const txt = frame.message?.content?.[0]?.text || '';
        if (frame.priority === 'next') {
            send({ type: 'stream_event', session_id: 'claude_sess_1', event: { delta: { type: 'text_delta', text: ' [Steered:' + txt + ']' } } });
            return;
        }
        const qResp = await askHost({
            subtype: 'can_use_tool',
            tool_name: 'AskUserQuestion',
            tool_use_id: 'tu_q1',
            input: { questions: [{ header: 'Format', question: 'JSON or YAML?', options: [{ label: 'JSON' }, { label: 'YAML' }] }] },
        });
        const bridgeResp = await askHost({
            subtype: 'can_use_tool',
            tool_name: 'mcp__xratu__browser_snapshot',
            tool_use_id: 'tu_mcp1',
            input: {},
        });
        const planResp = await askHost({
            subtype: 'can_use_tool',
            tool_name: 'ExitPlanMode',
            tool_use_id: 'tu_plan',
            input: { plan: '## Plan\\n1. Add parser\\n2. Run tests' },
        });
        send({ type: 'rate_limit_event', session_id: 'claude_sess_1', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.51 } });
        send({ type: 'stream_event', session_id: 'claude_sess_1', event: { delta: { type: 'text_delta', text: 'Picked=' + (qResp.updatedInput?.answers?.['JSON or YAML?'] || '') + ' Bridge=' + bridgeResp.behavior + ' PlanHold=' + planResp.behavior + ' Fast=' + Boolean(liveSettings.fastMode) + ' AllowBypass=' + process.argv.includes('--allow-dangerously-skip-permissions') } } });
        send({ type: 'result', session_id: 'claude_sess_1', is_error: false, result: '' });
        send({ type: 'prompt_suggestion', session_id: 'claude_sess_1', suggestion: 'Implement step 1 of the plan' });
    }
});
`);

        const probe = await probeClaudeCapabilities(mockBin, tmp);
        assert.equal(probe.accountPlan, 'max');
        assert.equal(probe.quota?.windows[0].usedPercent, 44);
        assert.ok(probe.models?.some((m) => m.id === 'claude-sonnet-4-6'));

        const session = new ClaudePersistentSession(mockBin, tmp);
        try {
            const events: CliParsedEvent[] = [];
            let proposedPlan = '';
            let suggestion = '';
            let liveQuotaPct = 0;

            let approvalCalls = 0;
            const h1 = await session.startTurn({
                prompt: 'Design config format',
                cwd: tmp,
                mode: 'plan',
                promptSuggestions: true,
                signal: new AbortController().signal,
            }, {
                onEvent: (ev) => events.push(ev),
                onApprovalRequest: async () => { approvalCalls++; return { approved: true }; },
                onQuestionRequest: async () => ({ answers: { Format: ['JSON'] } }),
                onProposedPlan: (md) => { proposedPlan = md; },
                onPromptSuggestion: (text) => { suggestion = text; },
                onQuota: (q) => { liveQuotaPct = q.windows[0]?.usedPercent ?? 0; },
            });
            const r1 = await h1.done;
            assert.equal(r1.nativeSessionId, 'claude_sess_1');
            assert.equal(approvalCalls, 0, 'mcp__xratu__* tools do not double-prompt through Claude can_use_tool');
            const out1 = events.filter((e) => e.type === 'text').map((e) => e.text).join('');
            assert.match(out1, /Bridge=allow/);
            assert.match(out1, /AllowBypass=true/);
            await new Promise((r) => setTimeout(r, 60));
            assert.match(proposedPlan, /Add parser/);
            assert.equal(suggestion, 'Implement step 1 of the plan');
            assert.equal(liveQuotaPct, 51);

            // Second turn reuses the SAME live Claude process and flips fastMode live!
            const events2: CliParsedEvent[] = [];
            const h2 = await session.startTurn({
                prompt: 'Now build it',
                cwd: tmp,
                mode: 'auto',
                fastMode: true,
                nativeSessionId: 'claude_sess_1',
                signal: new AbortController().signal,
            }, {
                onEvent: (ev) => events2.push(ev),
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: { Format: ['YAML'] } }),
            });
            await h2.done;
            const out2 = events2.filter((e) => e.type === 'text').map((e) => e.text).join('');
            assert.match(out2, /Picked=YAML/);
            assert.match(out2, /Fast=true/);
        } finally {
            await session.dispose();
        }
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
});

test('OpenCodeServerClient handles HTTP+SSE streaming, permissions, forms, live steer, Tab session.generate, and quota', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-opencode-srv-'));
    try {
        const mockBin = await makeMockScript(tmp, 'mock-opencode', `
const http = require('node:http');
const expectedAuth = 'Basic ' + Buffer.from('opencode:' + (process.env.OPENCODE_PASSWORD || '')).toString('base64');
const sseClients = new Set();
const sendSse = (type, data) => {
    const frame = 'data: ' + JSON.stringify({ type, data }) + '\\n\\n';
    for (const res of sseClients) res.write(frame);
};
let permReply = null;
let formReply = null;
let steerText = null;
let mcpSynced = false;
let instrValue = '';
let sessionPermissions = null;

const readJson = (req) => new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => body += c);
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { resolve({}); } });
});

const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== expectedAuth) {
        res.writeHead(401); res.end('Unauthorized'); return;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/api/event') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
    }
    if (req.method === 'GET' && u.pathname === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '2.4.3' }));
        return;
    }
    if (req.method === 'GET' && u.pathname === '/api/command') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ name: 'review', description: 'Review diff' }] }));
        return;
    }
    if (req.method === 'GET' && u.pathname === '/api/experimental/usage/limits') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ plan: 'go', windows: [{ id: 'oc5h', kind: 'session', label: '5h session', usedPercent: 35 }] }));
        return;
    }
    if (req.method === 'PUT' && u.pathname === '/api/experimental/mcp/xratu') {
        const body = await readJson(req);
        if (!body.config || body.config.type !== 'remote' || !u.searchParams.get('location[directory]')) {
            res.writeHead(400); res.end('invalid mcp payload'); return;
        }
        mcpSynced = true;
        res.writeHead(204); res.end();
        return;
    }
    if (req.method === 'POST' && u.pathname === '/api/experimental/mcp/xratu/connect') {
        res.writeHead(204); res.end();
        return;
    }
    if (req.method === 'PUT' && u.pathname === '/api/experimental/session/oc_sess_1/instructions/entries/xratu') {
        const body = await readJson(req);
        if (typeof body.value !== 'string') { res.writeHead(400); res.end('missing value'); return; }
        instrValue = body.value;
        res.writeHead(204); res.end();
        return;
    }
    if (req.method === 'PATCH' && u.pathname === '/api/session/oc_sess_1') {
        const body = await readJson(req);
        if (Array.isArray(body.permissions)) sessionPermissions = body.permissions;
        res.writeHead(204); res.end();
        return;
    }
    if (req.method === 'POST' && u.pathname === '/api/session') {
        const body = await readJson(req);
        if (Array.isArray(body.permissions)) sessionPermissions = body.permissions;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: 'oc_sess_1' } }));
        return;
    }
    if (req.method === 'POST' && u.pathname === '/api/session/oc_sess_1/prompt') {
        const body = await readJson(req);
        if ('system' in body) { res.writeHead(400); res.end('unexpected system property'); return; }
        res.writeHead(204); res.end();
        if (body.delivery === 'steer') {
            steerText = body.text;
            return;
        }
        setTimeout(() => {
            sendSse('session.execution.started', { sessionID: 'oc_sess_1' });
            sendSse('session.reasoning.started', { sessionID: 'oc_sess_1', id: 'r1' });
            sendSse('session.reasoning.delta', { sessionID: 'oc_sess_1', id: 'r1', delta: '**Planning database**\\nChecking schema.' });
            sendSse('session.tool.input.started', { sessionID: 'oc_sess_1', id: 't_shell', name: 'shell' });
            sendSse('session.tool.called', { sessionID: 'oc_sess_1', id: 't_shell', input: { command: 'npm test' } });
            sendSse('session.tool.input.started', { sessionID: 'oc_sess_1', id: 't_q', name: 'question' });
            sendSse('permission.asked', { sessionID: 'oc_sess_1', id: 'perm_1', action: 'shell', resources: ['npm test'] });
        }, 25);
        return;
    }
    if (req.method === 'POST' && u.pathname === '/api/session/oc_sess_1/permission/perm_1/reply') {
        permReply = await readJson(req);
        res.writeHead(204); res.end();
        sendSse('session.tool.success', { sessionID: 'oc_sess_1', id: 't_shell', content: [{ type: 'text', text: 'tests passed' }] });
        sendSse('form.created', {
            form: {
                id: 'form_1',
                sessionID: 'oc_sess_1',
                fields: [{ key: 'db', title: 'Database', description: 'Which DB?', type: 'string', options: [{ label: 'SQLite', value: 'sqlite' }, { label: 'Postgres', value: 'pg' }] }],
            },
        });
        return;
    }
    if (req.method === 'POST' && u.pathname === '/api/session/oc_sess_1/form/form_1/reply') {
        formReply = await readJson(req);
        res.writeHead(204); res.end();
        sendSse('session.tool.success', { sessionID: 'oc_sess_1', id: 't_q', content: [{ type: 'text', text: 'answered' }] });
        sendSse('session.text.delta', { sessionID: 'oc_sess_1', delta: 'Perm=' + permReply.decision + ' DB=' + formReply.answer.db + ' Steer=' + (steerText || '') + ' MCP=' + mcpSynced + ' Instr=' + instrValue + ' QAllow=' + Boolean(sessionPermissions?.some((r) => r.action === 'question' && r.effect === 'allow')) });
        sendSse('session.step.ended', { sessionID: 'oc_sess_1', tokens: { input: 500, output: 45, cache: { read: 100, write: 0 } } });
        sendSse('session.execution.succeeded', { sessionID: 'oc_sess_1' });
        return;
    }
    if (req.method === 'POST' && u.pathname === '/api/session/oc_sess_1/generate') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { text: 'Add migration tests for SQLite' } }));
        return;
    }
    if (req.method === 'POST' && u.pathname === '/api/session/oc_sess_1/fork') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: 'oc_sess_fork_1' } }));
        return;
    }
    if (req.method === 'POST' && (u.pathname.endsWith('/compact') || u.pathname.endsWith('/model') || u.pathname.endsWith('/agent'))) {
        res.writeHead(204); res.end();
        return;
    }
    res.writeHead(404); res.end();
});
server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    console.log('opencode server listening on http://127.0.0.1:' + addr.port);
});
`);

        const client = new OpenCodeServerClient(mockBin);
        try {
            const probe = await client.probe(tmp);
            assert.equal(probe.version, 'opencode v2.4.3');
            assert.equal(probe.quota?.windows[0].usedPercent, 35);
            assert.ok(probe.slashCommands?.some((c) => c.name === 'review'));

            const events: CliParsedEvent[] = [];
            let suggestion = '';
            const handle = await client.startTurn({
                prompt: 'Setup DB',
                cwd: tmp,
                mode: 'ask',
                additionalContext: 'Prefer SQLite',
                mcpBridge: { url: 'http://127.0.0.1:41234/mcp', token: 'tok', timeoutMs: 30_000 },
                promptSuggestions: true,
                signal: new AbortController().signal,
            }, {
                onEvent: (ev) => events.push(ev),
                onApprovalRequest: async (req) => {
                    assert.equal(req.toolName, 'run_terminal_command');
                    return { approved: true, sessionApprove: true };
                },
                onQuestionRequest: async (req) => {
                    assert.equal(req.questions[0].id, 'db');
                    assert.equal(await handle.steer('Use WAL mode'), true);
                    return { answers: { db: ['SQLite'] } };
                },
                onPromptSuggestion: (text) => { suggestion = text; },
            });

            const res = await handle.done;
            assert.equal(res.exitCode, 0);
            assert.equal(res.nativeSessionId, 'oc_sess_1');
            const out = events.filter((e) => e.type === 'text').map((e) => e.text).join('');
            assert.equal(out, 'Perm=once DB=sqlite Steer=Use WAL mode MCP=true Instr=Prefer SQLite QAllow=true');
            assert.ok(events.some((e) => e.type === 'thinking' && e.text.includes('Planning database')));
            const toolCalls = events.filter((e): e is Extract<CliParsedEvent, { type: 'toolCall' }> => e.type === 'toolCall');
            assert.ok(toolCalls.some((e) => e.id === 't_shell' && e.tool === 'run_terminal_command' && e.args.command === 'npm test'));
            assert.ok(!toolCalls.some((e) => e.id === 't_q'), 'suppresses raw question tool rows handled via form.created');
            assert.ok(events.some((e) => e.type === 'toolResult' && e.id === 't_shell' && e.output === 'tests passed'));

            await new Promise((r) => setTimeout(r, 80));
            assert.equal(suggestion, 'Add migration tests for SQLite');
            assert.equal(await client.forkSession('oc_sess_1'), 'oc_sess_fork_1');
            assert.equal(await client.compactSession('oc_sess_1'), true);
        } finally {
            await client.dispose();
        }
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
});

test('Xratu built-in tools and OpenCode permissions expose question & plan tools consistently across modes', () => {
    const askTools = desktopToolDefinitions('ask', false).map((t) => t.name);
    const planTools = desktopToolDefinitions('plan', false).map((t) => t.name);
    assert.ok(askTools.includes('ask_user_question'), 'ask_user_question exposed in Ask mode');
    assert.ok(!askTools.includes('exit_plan_mode'), 'exit_plan_mode hidden outside Plan mode');
    assert.ok(planTools.includes('ask_user_question'), 'ask_user_question exposed in Plan mode');
    assert.ok(planTools.includes('exit_plan_mode'), 'exit_plan_mode exposed in Plan mode');
    assert.equal(isAvailableTool('ask_user_question', 'full'), true);
    assert.equal(isAvailableTool('exit_plan_mode', 'full'), false);
    assert.equal(isAvailableTool('exit_plan_mode', 'plan'), true);

    for (const mode of ['ask', 'auto-edit', 'auto', 'plan', 'full'] as const) {
        const rules = buildOpenCodePermissions(mode);
        const allowsQuestion = rules.some((r) => (r.action === 'question' || r.action === '*') && r.effect === 'allow');
        assert.ok(allowsQuestion, `OpenCode ${mode} permissions allow question tool`);
        const allowsBridge = rules.some((r) => (r.action === 'xratu_*' || r.action === '*') && r.effect === 'allow');
        assert.ok(allowsBridge, `OpenCode ${mode} permissions allow xratu MCP bridge`);
    }
    const claudeFull = buildCliEngineInvocation('claude', { prompt: 'hi', cwd: '/tmp', mode: 'full' });
    assert.ok(claudeFull.args.includes('--allow-dangerously-skip-permissions'));
});
