/**
 * Deterministic end-to-end tests for Google Antigravity ACP integration:
 * - Official release manifest validation (macOS/Linux/glibc/musl/Windows + bucket/hash guards)
 * - Google OAuth URL, code, and loopback callback validation
 * - ToS-safe `agy -p "/usage"` CLI usage probe & parser (zero internal APIs, zero token extraction)
 * - Full bidirectional ACP v2 stdio session with mock `agy` binary:
 *   - `agy acp --login` sign-in flow -> ACP verify -> multi-model + per-model `thought_level` discovery
 *   - Streaming thinking/text/tool calls/plans/usage
 *   - Interactive approvals (`agy.security.warning`) and `interaction_*` fixed-choice questions (even in Full access)
 *   - Native mid-turn steering (`agy >= 1.5.0`), session resume, `refusal` quota error, and official ACP `logout`
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import type { CliParsedEvent } from '../../packages/engine/src/engines/cliEngines';
import {
    antigravityCliTarget,
    extractBinaryFromTarGzStream,
    fetchWithAllowedRedirects,
    getManagedAntigravityInfo,
    isAllowedAntigravityArchiveUrl,
    managedAntigravityRoot,
    parseAntigravityCliRelease,
} from '../host/antigravity-installer';
import { AcpStdioConnection } from '../host/cli-sessions/acp-client';
import {
    AntigravityAuthManager,
    AntigravityPersistentSession,
    buildPromptBlocks,
    evaluateAcpPermissionDisposition,
    extractAntigravityModelsFromSetup,
    normalizeAntigravityUsage,
    parseAntigravityAuthorizationUrl,
    parseAntigravityCliUsageOutput,
    parseAntigravityLoginResponse,
    probeAntigravityCapabilities,
    probeAntigravityUsageViaCli,
    redactAntigravitySecrets,
    validateAntigravityLoopbackCallback,
} from '../host/cli-sessions/antigravity-session';
import { ModelCatalogStore } from '../host/model-catalog-store';
import { CliSessionPool } from '../host/cli-sessions/session-pool';
import { Threads } from '../host/threads';
import { UsageLedger } from '../host/usage-ledger';
import type { ProjectedProject } from '../shared/contracts';
import type { ProjectApprovalRule } from '../shared/workbench-contracts';

async function makeMockScript(dir: string, name: string, source: string): Promise<string> {
    if (process.platform === 'win32') {
        const scriptFile = path.join(dir, `${name}.cjs`);
        const shimPath = path.join(dir, `${name}.cmd`);
        await writeFile(scriptFile, `${source}\n`, 'utf8');
        await writeFile(shimPath, `@echo off\r\n"${process.execPath}" "${scriptFile}" %*\r\n`, 'utf8');
        return shimPath;
    }
    const scriptPath = path.join(dir, name);
    await writeFile(scriptPath, `#!${process.execPath}\n${source}\n`, 'utf8');
    await chmod(scriptPath, 0o755);
    return scriptPath;
}

test('Antigravity release manifest parser validates targets, Google storage URLs, and SHA-512', () => {
    const sha = 'a'.repeat(128);
    assert.equal(antigravityCliTarget('linux', 'x64', false), 'linux_amd64');
    assert.equal(antigravityCliTarget('linux', 'arm64', true), 'linux_arm64_musl');
    assert.equal(antigravityCliTarget('darwin', 'arm64', false), 'darwin_arm64');
    assert.equal(antigravityCliTarget('win32', 'x64', false), 'windows_amd64');
    assert.equal(antigravityCliTarget('freebsd', 'x64', false), null);

    const linuxAsset = parseAntigravityCliRelease({
        version: '1.5.14',
        url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.14-9988/linux-x64/cli_linux_x64.tar.gz',
        sha512: sha.toUpperCase(),
    }, 'linux', 'x64', false);
    assert.ok(linuxAsset);
    assert.equal(linuxAsset.version, '1.5.14');
    assert.equal(linuxAsset.sha512, sha);
    assert.equal(linuxAsset.format, 'tar.gz');
    assert.equal(linuxAsset.executableName, 'antigravity');

    const winAsset = parseAntigravityCliRelease({
        version: '1.5.14',
        url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.14-9988/windows-x64/cli_windows_x64.exe',
        sha512: sha,
    }, 'win32', 'x64', false);
    assert.ok(winAsset);
    assert.equal(winAsset.format, 'executable');
    assert.equal(winAsset.executableName, 'agy.exe');

    // Reject untrusted bucket or bad hash
    assert.equal(parseAntigravityCliRelease({
        version: '1.5.14',
        url: 'https://storage.googleapis.com/evil-bucket/antigravity-cli/1.5.14-9988/linux-x64/cli_linux_x64.tar.gz',
        sha512: sha,
    }, 'linux', 'x64', false), null);
    assert.equal(parseAntigravityCliRelease({
        version: '1.5.14',
        url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.14-9988/linux-x64/cli_linux_x64.tar.gz',
        sha512: 'not-a-sha512',
    }, 'linux', 'x64', false), null);
});

test('Antigravity OAuth URL, code response, and loopback callback validators reject unsafe inputs', () => {
    const codeUrl = 'https://accounts.google.com/o/oauth2/auth?response_type=code&state=abc123&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback';
    const parsedCode = parseAntigravityAuthorizationUrl(codeUrl, 'code');
    assert.ok(parsedCode);
    assert.equal(parsedCode.state, 'abc123');
    assert.equal(parseAntigravityLoginResponse(parsedCode, '4/0AcvDMr_valid_code'), '4/0AcvDMr_valid_code');
    assert.equal(
        parseAntigravityLoginResponse(parsedCode, 'https://antigravity.google/oauth-callback?state=abc123&code=xyz'),
        'https://antigravity.google/oauth-callback?state=abc123&code=xyz',
    );
    assert.equal(
        parseAntigravityLoginResponse(parsedCode, 'https://antigravity.google/oauth-callback?state=WRONG&code=xyz'),
        null,
    );
    assert.equal(parseAntigravityAuthorizationUrl('https://evil.example/o/oauth2/auth?response_type=code&state=x&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback', 'code'), null);

    const loopbackUrl = 'https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=st9&redirect_uri=http%3A%2F%2F127.0.0.1%3A44123%2F';
    const parsedLoop = parseAntigravityAuthorizationUrl(loopbackUrl, 'loopback');
    assert.ok(parsedLoop);
    assert.ok(validateAntigravityLoopbackCallback(parsedLoop, 'http://127.0.0.1:44123/?state=st9&code=ok&iss=https%3A%2F%2Faccounts.google.com'));
    assert.equal(validateAntigravityLoopbackCallback(parsedLoop, 'http://127.0.0.1:44123/?state=bad&code=ok'), null);
    assert.equal(validateAntigravityLoopbackCallback(parsedLoop, 'http://127.0.0.1:9999/?state=st9&code=ok'), null);
});

test('parseAntigravityCliUsageOutput parses both text and JSON output from official `agy -p "/usage"`', () => {
    const textQuota = parseAntigravityCliUsageOutput(`
Plan: Google AI Ultra
Gemini
  5-hour window: 80% remaining (resets 2026-12-03T18:00:00Z)
  Weekly limit: 35% used
Claude & GPT (shared)
  5-hour window: 60% remaining
`);
    assert.ok(textQuota);
    assert.equal(textQuota.plan, 'Google AI Ultra');
    assert.equal(textQuota.windows.length, 3);
    assert.equal(textQuota.windows[0].usedPercent, 20);
    assert.equal(textQuota.windows[0].kind, 'session');
    assert.equal(textQuota.windows[0].resetsAt, '2026-12-03T18:00:00.000Z');
    assert.equal(textQuota.windows[1].usedPercent, 35);
    assert.equal(textQuota.windows[1].kind, 'weekly');
    assert.equal(textQuota.windows[2].usedPercent, 40);

    const jsonQuota = parseAntigravityCliUsageOutput(JSON.stringify({
        plan: 'Pro',
        windows: [
            { id: 'gem-5h', label: 'Gemini · 5-hour', window: '5h', remainingFraction: 0.75 },
        ],
    }));
    assert.ok(jsonQuota);
    assert.equal(jsonQuota.plan, 'Pro');
    assert.equal(jsonQuota.windows[0].usedPercent, 25);
});

test('Antigravity ACP ToS guard: zero internal API calls and zero token-file reading in implementation', async () => {
    const sessionSrc = await readFile(path.join(process.cwd(), 'desktop/host/cli-sessions/antigravity-session.ts'), 'utf8');
    const installerSrc = await readFile(path.join(process.cwd(), 'desktop/host/antigravity-installer.ts'), 'utf8');
    const combined = `${sessionSrc}\n${installerSrc}`;
    assert.equal(/cloudcode-pa\.googleapis\.com/i.test(combined), false);
    assert.equal(/v1internal:/i.test(combined), false);
    assert.equal(/retrieveUserQuotaSummary/i.test(combined), false);
    assert.equal(/@napi-rs\/keyring/i.test(combined), false);
});

test('Antigravity ACP end-to-end: --login auth, per-model thinking discovery, approvals, questions, steer, /usage, and logout', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-agy-acp-'));
    const dataDir = path.join(tmp, 'data');
    try {
        const mockAgy = await makeMockScript(tmp, 'agy', `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const args = process.argv.slice(2);
const geminiDirIdx = args.indexOf('--gemini-dir');
const geminiDir = geminiDirIdx >= 0 ? args[geminiDirIdx + 1] : process.cwd();
const markerFile = path.join(geminiDir, '.mock-signed-in');

// 1. Official headless CLI usage probe: agy --gemini-dir ... -p "/usage"
const pIdx = args.indexOf('-p');
if (pIdx >= 0 && args[pIdx + 1] === '/usage') {
    process.stdout.write('Plan: AI Pro\\nGemini\\n  5-hour: 70% remaining (resets 2026-12-04T00:00:00Z)\\n  Weekly: 15% used\\n');
    process.exit(0);
}

// 2. Official login flow: agy acp --gemini-dir ... --login
if (args.includes('--login')) {
    process.stdout.write('https://accounts.google.com/o/oauth2/auth?response_type=code&state=st42&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback\\n');
    const rl = readline.createInterface({ input: process.stdin });
    rl.once('line', (line) => {
        if (line.trim() === 'valid-code-123') {
            fs.writeFileSync(markerFile, 'ok');
            process.exit(0);
        }
        process.stderr.write('Invalid code\\n');
        process.exit(1);
    });
    return;
}

// 3. Official ACP server: agy acp ...
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let nextSrvId = 500;
const pending = new Map();
const askClient = (method, params) => new Promise((resolve) => {
    const id = nextSrvId++;
    pending.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
});

let currentModel = 'gemini-4-neon';
let currentThought = 'high';
let steerNote = '';

function makeConfigOptions() {
    const thoughtOpts = currentModel === 'claude-sonnet-4-6'
        ? [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }]
        : [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }];
    return [
        {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: currentModel,
            options: [
                { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
            ],
        },
        {
            id: 'thought_level',
            category: 'thought_level',
            type: 'select',
            currentValue: currentThought,
            options: thoughtOpts,
        },
    ];
}

rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && !msg.method) {
        const cb = pending.get(msg.id);
        if (cb) {
            pending.delete(msg.id);
            cb(msg.result);
        }
        return;
    }
    if (msg.method === 'initialize') {
        send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                protocolVersion: 2,
                agentInfo: { name: 'Antigravity ACP Server', title: 'Google Antigravity', version: '1.5.14' },
                agentCapabilities: {
                    loadSession: true,
                    promptCapabilities: { image: true, audio: true, embeddedContext: true },
                    mcpCapabilities: { http: true, sse: true },
                    sessionCapabilities: { list: {}, resume: {} },
                    auth: { logout: {} },
                },
                authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
            },
        });
        return;
    }
    if (msg.method === 'authenticate') {
        if (!fs.existsSync(markerFile)) {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Sign-in required' } });
            return;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
    }
    if (msg.method === 'logout') {
        if (fs.existsSync(markerFile)) fs.unlinkSync(markerFile);
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
    }
    if (msg.method === 'session/new' || msg.method === 'session/resume') {
        const sessionId = msg.params?.sessionId || 'agy_sess_1';
        send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                sessionId,
                configOptions: makeConfigOptions(),
                modes: {
                    currentModeId: 'default',
                    availableModes: [{ id: 'default', name: 'Default' }, { id: 'auto', name: 'Auto' }],
                },
            },
        });
        send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
                sessionId,
                update: {
                    sessionUpdate: 'available_commands_update',
                    availableCommands: [
                        { name: 'plan', description: 'Plan before coding' },
                        { name: 'goal', description: 'Autonomous goal' },
                    ],
                },
            },
        });
        return;
    }
    if (msg.method === 'session/set_config_option') {
        if (msg.params?.configId === 'model') currentModel = msg.params.value;
        if (msg.params?.configId === 'thought_level') currentThought = msg.params.value;
        send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: makeConfigOptions() } });
        return;
    }
    if (msg.method === 'session/set_mode') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
    }
    if (msg.method === 'session/prompt') {
        const text = (msg.params?.prompt || []).map((b) => b.text || '').join(' ');
        if (text.includes('STEER:')) {
            steerNote = text;
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            return;
        }
        if (text.includes('TRIGGER_QUOTA')) {
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'refusal', reason: 'QUOTA_EXHAUSTED' } });
            return;
        }
        if (text.includes('TRIGGER_REFUSAL')) {
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'refusal' } });
            return;
        }
        const sessionId = msg.params.sessionId;
        send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Inspecting files...' } } },
        });
        // Ask for shell command permission with agy.security.warning
        const perm = await askClient('session/request_permission', {
            sessionId,
            toolCall: {
                toolCallId: 'tc_exec_1',
                title: 'Run npm test',
                kind: 'execute',
                rawInput: { CommandLine: 'npm test' },
            },
            options: [
                { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'always', name: 'Allow always', kind: 'allow_always', _meta: { 'agy.security.warning': { message: 'Runs shell commands automatically' } } },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
        });
        send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_exec_1', title: 'Run npm test', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'npm test' } } },
        });
        send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_exec_1', status: 'completed', rawOutput: { combinedOutput: 'All tests passed' } } },
        });
        // Ask a native fixed-choice question (interaction_*)
        const q = await askClient('session/request_permission', {
            sessionId,
            toolCall: { toolCallId: 'interaction_q1', title: 'Pick database engine' },
            options: [
                { optionId: 'opt_pg', name: 'PostgreSQL', kind: 'allow_once' },
                { optionId: 'opt_sq', name: 'SQLite', kind: 'allow_once' },
            ],
        });
        send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
                sessionId,
                update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Model=' + currentModel + ' Effort=' + currentThought + ' Perm=' + perm?.outcome?.optionId + ' Q=' + q?.outcome?.optionId + ' Steer=' + steerNote },
                },
            },
        });
        send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 45 } },
        });
    }
});
`);

        // 1. Before sign-in, probe reports unauthenticated cleanly
        const preProbe = await probeAntigravityCapabilities(mockAgy, tmp, dataDir, { method: 'oauth-personal' });
        assert.equal(preProbe.authStatus, 'unauthenticated');
        assert.equal(preProbe.version, '1.5.14');

        // 2. Sign in via official `agy acp --login` flow
        const authEvents: string[] = [];
        let waitingFlowId = '';
        let signedInResolve!: () => void;
        const signedInDone = new Promise<void>((r) => { signedInResolve = r; });
        let verifiedProbeModels = 0;

        const authMgr = new AntigravityAuthManager(dataDir, (ev) => {
            if (ev.type === 'antigravityAuthProgress') {
                authEvents.push(ev.state.phase);
                if (ev.state.phase === 'waiting' && ev.state.flowId) {
                    waitingFlowId = ev.state.flowId;
                    assert.ok(ev.state.authorizationUrl?.startsWith('https://accounts.google.com/o/oauth2/auth'));
                    assert.equal(ev.state.expectsCode, true);
                    void authMgr.submitResponse(waitingFlowId, 'valid-code-123');
                }
                if (ev.state.phase === 'signed_in') {
                    signedInResolve();
                }
            }
        });

        await authMgr.startSignIn({
            binary: mockAgy,
            cwd: tmp,
            authConfig: { method: 'oauth-personal' },
            onVerified: (probe) => {
                verifiedProbeModels = probe.models?.length ?? 0;
                const claude = probe.models?.find((m) => m.id === 'claude-sonnet-4-6');
                assert.deepEqual(claude?.reasoningLevels, ['low', 'high']);
                const gemini = probe.models?.find((m) => m.id === 'gemini-4-neon');
                assert.deepEqual(gemini?.reasoningLevels, ['low', 'medium', 'high']);
                assert.ok(probe.slashCommands?.some((c) => c.name === 'goal'));
            },
        });
        await signedInDone;
        assert.equal(verifiedProbeModels, 2);
        assert.ok(authEvents.includes('waiting'));
        assert.ok(authEvents.includes('signed_in'));

        // 3. Official `agy -p "/usage"` quota probe works cleanly
        const quota = await probeAntigravityUsageViaCli(mockAgy, tmp, dataDir, { method: 'oauth-personal' });
        assert.ok(quota);
        assert.equal(quota.plan, 'AI Pro');
        assert.equal(quota.windows.length, 2);
        assert.equal(quota.windows[0].usedPercent, 30);

        // 4. Persistent bidirectional ACP turn: approvals, questions, steer, thinking, tool calls
        const session = new AntigravityPersistentSession(mockAgy, tmp, dataDir, { method: 'oauth-personal' });
        try {
            const events: CliParsedEvent[] = [];
            let sawWarning = '';
            const handle = await session.startTurn({
                prompt: 'Run test suite',
                cwd: tmp,
                mode: 'ask',
                model: 'claude-sonnet-4-6',
                reasoningEffort: 'low',
                signal: new AbortController().signal,
            }, {
                onEvent: (ev) => events.push(ev),
                onApprovalRequest: async (req) => {
                    assert.equal(req.toolName, 'run_terminal_command');
                    sawWarning = req.reason ?? '';
                    return { approved: true, sessionApprove: true };
                },
                onQuestionRequest: async (req) => {
                    assert.equal(req.source, 'antigravity');
                    assert.equal(req.questions[0].id, 'interaction_q1');
                    assert.equal(await handle.steer('STEER:Keep it concise'), true);
                    return { answers: { interaction_q1: ['SQLite'] } };
                },
            });

            const done = await handle.done;
            assert.equal(done.exitCode, 0);
            assert.equal(done.nativeSessionId, 'agy_sess_1');
            assert.equal(sawWarning, 'Runs shell commands automatically');
            assert.ok(events.some((e) => e.type === 'thinking' && e.text.includes('Inspecting')));
            assert.ok(events.some((e) => e.type === 'toolCall' && e.tool === 'run_terminal_command'));
            assert.ok(events.some((e) => e.type === 'toolResult' && e.output.includes('All tests passed')));
            const outText = events.filter((e) => e.type === 'text').map((e) => e.text).join('');
            // Scoped sessionApprove keeps grants in Xratu and sends `allow_once` to ACP so revocation works.
            assert.equal(outText, 'Model=claude-sonnet-4-6 Effort=low Perm=once Q=opt_sq Steer=STEER:Keep it concise');

            // 5. Quota refusal with explicit quota signal surfaces quota error; bare refusal does not falsely claim quota exhaustion
            const quotaEvents: CliParsedEvent[] = [];
            const refusalHandle = await session.startTurn({
                prompt: 'TRIGGER_QUOTA',
                cwd: tmp,
                mode: 'full',
                nativeSessionId: 'agy_sess_1',
                signal: new AbortController().signal,
            }, {
                onEvent: (ev) => quotaEvents.push(ev),
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
            });
            const refusalDone = await refusalHandle.done;
            assert.equal(refusalDone.exitCode, 1);
            assert.equal(refusalDone.stderr, 'QUOTA_EXHAUSTED');
            assert.ok(quotaEvents.some((e) => e.type === 'error' && /quota/i.test(e.message)));

            const genericRefusalEvents: CliParsedEvent[] = [];
            const genericRefusalHandle = await session.startTurn({
                prompt: 'TRIGGER_REFUSAL',
                cwd: tmp,
                mode: 'full',
                nativeSessionId: 'agy_sess_1',
                signal: new AbortController().signal,
            }, {
                onEvent: (ev) => genericRefusalEvents.push(ev),
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
            });
            const genericRefusalDone = await genericRefusalHandle.done;
            assert.equal(genericRefusalDone.exitCode, 1);
            assert.notEqual(genericRefusalDone.stderr, 'QUOTA_EXHAUSTED');
            assert.ok(genericRefusalEvents.some((e) => e.type === 'error' && /refused/i.test(e.message)));
        } finally {
            await session.dispose();
        }

        // 6. Official ACP logout clears sign-in
        const loggedOut = await authMgr.logout({ binary: mockAgy, authConfig: { method: 'oauth-personal' } });
        assert.equal(loggedOut.phase, 'idle');
        const postProbe = await probeAntigravityCapabilities(mockAgy, tmp, dataDir, { method: 'oauth-personal' });
        assert.equal(postProbe.authStatus, 'unauthenticated');
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
});

test('ACP transport decodes split multi-byte UTF-8, drains stdout on exit, and enforces JSON-RPC 2.0 envelopes', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-acp-transport-'));
    try {
        const mockServer = await makeMockScript(tmp, 'utf8-peer', `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'split_utf8') {
        const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { text: 'سلام🙂' } }) + '\\n', 'utf8');
        // Split right in the middle of the 2-byte Persian letter and 4-byte emoji
        const idx = payload.indexOf(Buffer.from('سلام🙂', 'utf8'));
        process.stdout.write(payload.subarray(0, idx + 1));
        setTimeout(() => {
            process.stdout.write(payload.subarray(idx + 1, idx + 10));
            setTimeout(() => {
                process.stdout.write(payload.subarray(idx + 10));
            }, 15);
        }, 15);
        return;
    }
    if (msg.method === 'bad_envelope') {
        // String ID should be ignored (not coerced to number), then malformed response without result/error rejects
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: String(msg.id), result: { wrong: true } }) + '\\n');
        process.stdout.write(JSON.stringify({ id: msg.id, result: { missingJsonrpc: true } }) + '\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id }) + '\\n');
        return;
    }
    if (msg.method === 'reply_and_exit') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { drained: true } }) + '\\n');
        process.exit(0);
    }
});
`);
        const conn = new AcpStdioConnection({ binary: mockServer, args: [], cwd: tmp, env: process.env });
        try {
            const utf8 = await conn.request<{ text: string }>('split_utf8', {}, { timeoutMs: 5_000 });
            assert.equal(utf8.text, 'سلام🙂');

            await assert.rejects(
                () => conn.request('bad_envelope', {}, { timeoutMs: 5_000 }),
                /Malformed JSON-RPC 2\.0 response envelope/,
            );

            const drained = await conn.request<{ drained: boolean }>('reply_and_exit', {}, { timeoutMs: 5_000 });
            assert.equal(drained.drained, true);
        } finally {
            await conn.dispose();
        }
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
});

test('Antigravity ACP hardening: steering handoff, busy steer rejection, Plan downgrade, resume->load replay isolation, v2 messageId, and sparse tool diffs', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-agy-hardening-'));
    const dataDir = path.join(tmp, 'data');
    try {
        const mockAgy = await makeMockScript(tmp, 'agy-hardening', `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let nextSrvId = 900;
const pending = new Map();
const askClient = (method, params) => new Promise((resolve) => {
    const id = nextSrvId++;
    pending.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
});
let mode = 'default';
let pendingOrigPromptId = null;

rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && !msg.method) {
        const cb = pending.get(msg.id);
        if (cb) {
            pending.delete(msg.id);
            cb(msg.result);
        }
        return;
    }
    if (msg.method === 'initialize') {
        send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                protocolVersion: 2,
                agentInfo: { name: 'Antigravity', version: '1.6.0' },
                agentCapabilities: {
                    loadSession: true,
                    promptCapabilities: { image: false },
                    sessionCapabilities: { resume: {} },
                },
            },
        });
        return;
    }
    if (msg.method === 'authenticate') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
    }
    if (msg.method === 'session/resume') {
        if (msg.params?.sessionId === 'sess_fallback_load') {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Session not found in resume store' } });
            return;
        }
        if (msg.params?.sessionId === 'sess_transient_fail') {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Temporary upstream timeout' } });
            return;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } });
        return;
    }
    if (msg.method === 'session/load') {
        if (msg.params?.sessionId === 'sess_transient_fail') {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Temporary upstream timeout' } });
            return;
        }
        // Emit replayed historical chunk that MUST NOT enter the new turn
        send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED_OLD_HISTORY' } } },
        });
        send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                sessionId: msg.params.sessionId,
                modes: { currentModeId: mode, availableModes: [{ id: 'default', name: 'Default' }, { id: 'auto', name: 'Auto' }] },
            },
        });
        return;
    }
    if (msg.method === 'session/new') {
        send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                sessionId: 'sess_main',
                modes: { currentModeId: mode, availableModes: [{ id: 'default', name: 'Default' }, { id: 'auto', name: 'Auto' }] },
            },
        });
        return;
    }
    if (msg.method === 'session/set_mode') {
        if (msg.params?.modeId === 'default' && mode === 'auto') {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Cannot exit auto' } });
            return;
        }
        mode = msg.params?.modeId || 'default';
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
    }
    if (msg.method === 'session/prompt') {
        const text = (msg.params?.prompt || []).map((b) => b.text || '').join(' ');
        const sid = msg.params.sessionId;
        if (text === 'STEER_HANDOFF_BASE') {
            pendingOrigPromptId = msg.id;
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part1-' } } } });
            return;
        }
        if (text === 'STEER_REPLACEMENT') {
            // Antigravity 1.5+ ends original prompt first, then continues under replacement prompt
            if (pendingOrigPromptId !== null) {
                send({ jsonrpc: '2.0', id: pendingOrigPromptId, result: { stopReason: 'end_turn' } });
                pendingOrigPromptId = null;
            }
            setTimeout(() => {
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part2-Replacement' } } } });
                send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            }, 60);
            return;
        }
        if (text === 'STEER_BUSY_REJECT') {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Busy' } });
            return;
        }
        if (text === 'PLAN_DOWNGRADE_TEST') {
            const perm = await askClient('session/request_permission', {
                sessionId: sid,
                toolCall: { toolCallId: 'tc_edit_1', title: 'Edit foo.ts', kind: 'edit', locations: [{ path: 'foo.ts' }] },
                options: [
                    { optionId: 'allow_1', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'deny_1', name: 'Deny', kind: 'reject_once' },
                ],
            });
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Outcome=' + JSON.stringify(perm?.outcome) } } } });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            return;
        }
        if (text === 'V2_MESSAGE_ID_TEST') {
            send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'msg_v2_1' } });
            setTimeout(() => {
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'V2StreamedResult' } } } });
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'state_update', state: 'idle' } } });
            }, 40);
            return;
        }
        if (text === 'SPARSE_TOOL_AND_DIFF') {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_sparse', title: 'Edit app.ts', kind: 'edit', status: 'in_progress', content: [{ type: 'diff', path: 'app.ts', oldText: 'old()', newText: 'new()' }] } } });
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_sparse', rawOutput: 'Streamed partial log' } } });
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_sparse', status: 'completed' } } });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            return;
        }
        if (text === 'DUPLICATE_QUESTION_OPTIONS') {
            const options = Array.from({ length: 28 }, (_, i) => ({
                optionId: 'id_' + i,
                name: i < 2 ? 'SameLabel' : 'Opt ' + i,
                kind: 'allow_once',
            }));
            const q = await askClient('session/request_permission', {
                sessionId: sid,
                toolCall: { toolCallId: 'interaction_dup', title: 'Pick duplicate' },
                options,
            });
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Picked=' + q?.outcome?.optionId } } } });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            return;
        }
        if (text === 'CANCELLED_STOP_REASON') {
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
            return;
        }
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LIVE_ONLY' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
});
`);

        // 1. Resume -> Load fallback suppresses replayed old history
        const s1 = new AntigravityPersistentSession(mockAgy, tmp, dataDir, { method: 'oauth-personal' });
        try {
            const evs: CliParsedEvent[] = [];
            const h = await s1.startTurn({
                prompt: 'Continue',
                cwd: tmp,
                mode: 'full',
                nativeSessionId: 'sess_fallback_load',
                signal: new AbortController().signal,
            }, {
                onEvent: (e) => evs.push(e),
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
            });
            const res = await h.done;
            assert.equal(res.exitCode, 0);
            assert.equal(res.nativeSessionId, 'sess_fallback_load');
            const txt = evs.filter((e) => e.type === 'text').map((e) => e.text).join('');
            assert.equal(txt, 'LIVE_ONLY');
            assert.ok(!txt.includes('REPLAYED_OLD_HISTORY'));

            // 2. Steering handoff: waits for replacement prompt even after original resolves early; busy reject returns false
            const steerEvs: CliParsedEvent[] = [];
            const hSteer = await s1.startTurn({
                prompt: 'STEER_HANDOFF_BASE',
                cwd: tmp,
                mode: 'full',
                signal: new AbortController().signal,
            }, {
                onEvent: (e) => steerEvs.push(e),
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
            });
            assert.equal(await hSteer.steer('STEER_BUSY_REJECT'), false);
            assert.equal(await hSteer.steer('STEER_REPLACEMENT'), true);
            const steerRes = await hSteer.done;
            assert.equal(steerRes.exitCode, 0);
            assert.equal(steerEvs.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'Part1-Part2-Replacement');

            // 3. Switching to Plan while an edit approval is pending cancels it instead of returning allow_once
            const planEvs: CliParsedEvent[] = [];
            let resolveApproval!: (d: { approved: boolean }) => void;
            let markApprovalEntered!: () => void;
            const approvalEntered = new Promise<void>((r) => { markApprovalEntered = r; });
            const hPlan = await s1.startTurn({
                prompt: 'PLAN_DOWNGRADE_TEST',
                cwd: tmp,
                mode: 'ask',
                signal: new AbortController().signal,
            }, {
                onEvent: (e) => planEvs.push(e),
                onApprovalRequest: () => {
                    markApprovalEntered();
                    return new Promise((r) => { resolveApproval = r; });
                },
                onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
            });
            // Deterministically wait until onApprovalRequest has been invoked before downgrading to Plan
            await Promise.race([
                approvalEntered,
                new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for approval callback')), 5_000)),
            ]);
            assert.equal(await hPlan.updateLiveOptions?.({ mode: 'plan' }), true);
            resolveApproval?.({ approved: true });
            const planRes = await hPlan.done;
            assert.equal(planRes.exitCode, 0);
            const planOut = planEvs.filter((e) => e.type === 'text').map((e) => e.text).join('');
            assert.match(planOut, /"outcome":"cancelled"/);

            // 4. ACP v2 `{ messageId }` waits for `state_update: idle`
            const v2Evs: CliParsedEvent[] = [];
            const hV2 = await s1.startTurn({
                prompt: 'V2_MESSAGE_ID_TEST',
                cwd: tmp,
                mode: 'full',
                signal: new AbortController().signal,
            }, {
                onEvent: (e) => v2Evs.push(e),
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
            });
            const v2Res = await hV2.done;
            assert.equal(v2Res.exitCode, 0);
            assert.equal(v2Evs.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'V2StreamedResult');

            // 5. Sparse tool update preserves streamed output and forwards structured diff
            const toolEvs: CliParsedEvent[] = [];
            const hTool = await s1.startTurn({
                prompt: 'SPARSE_TOOL_AND_DIFF',
                cwd: tmp,
                mode: 'full',
                signal: new AbortController().signal,
            }, {
                onEvent: (e) => toolEvs.push(e),
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
            });
            await hTool.done;
            const toolRes = toolEvs.find((e) => e.type === 'toolResult');
            assert.ok(toolRes && toolRes.type === 'toolResult');
            assert.equal(toolRes.output, 'Streamed partial log');
            assert.equal(toolRes.diff?.file, 'app.ts');

            // 6. Question caps options at 24 and resolves duplicate labels via stable option ID
            const dupEvs: CliParsedEvent[] = [];
            const hDup = await s1.startTurn({
                prompt: 'DUPLICATE_QUESTION_OPTIONS',
                cwd: tmp,
                mode: 'full',
                signal: new AbortController().signal,
            }, {
                onEvent: (e) => dupEvs.push(e),
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async (req) => {
                    assert.equal(req.questions[0].options.length, 24);
                    assert.equal(req.questions[0].options[1].id, 'id_1');
                    return { answers: { [req.questions[0].id]: ['id_1'] } };
                },
            });
            await hDup.done;
            assert.equal(dupEvs.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'Picked=id_1');

            // 7. `stopReason: 'cancelled'` reports cancelled outcome instead of exitCode 0
            const hCanc = await s1.startTurn({
                prompt: 'CANCELLED_STOP_REASON',
                cwd: tmp,
                mode: 'full',
                signal: new AbortController().signal,
            }, {
                onEvent: () => undefined,
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
            });
            const cancRes = await hCanc.done;
            assert.equal(cancRes.cancelled, true);
            assert.equal(cancRes.exitCode, 1);
        } finally {
            await s1.dispose();
        }

        // 8. Transient resume/load failure throws instead of silently wiping native session via session/new
        const s2 = new AntigravityPersistentSession(mockAgy, tmp, dataDir, { method: 'oauth-personal' });
        try {
            await assert.rejects(
                () => s2.startTurn({
                    prompt: 'Hello',
                    cwd: tmp,
                    mode: 'full',
                    nativeSessionId: 'sess_transient_fail',
                    signal: new AbortController().signal,
                }, {
                    onEvent: () => undefined,
                    onApprovalRequest: async () => ({ approved: true }),
                    onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
                }),
                /Could not reconnect to Antigravity session/,
            );
        } finally {
            await s2.dispose();
        }
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
});

test('Antigravity child policy, image capability guard, unprobed model effort, secret redaction, installer redirects/tar bounds, and catalog clearing', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-agy-units-'));
    try {
        // 1. Child tool allowlist denies delete/move when only edit_file is granted
        const onlyEdit = new Set(['edit_file', 'read_file']);
        assert.equal(
            evaluateAcpPermissionDisposition('auto-edit', tmp, {
                toolCall: { toolCallId: '1', kind: 'edit', locations: [{ path: path.join(tmp, 'a.ts') }] },
                options: [],
            }, onlyEdit),
            'allow',
        );
        assert.equal(
            evaluateAcpPermissionDisposition('auto-edit', tmp, {
                toolCall: { toolCallId: '2', kind: 'delete', locations: [{ path: path.join(tmp, 'a.ts') }] },
                options: [],
            }, onlyEdit),
            'deny',
        );
        assert.equal(
            evaluateAcpPermissionDisposition('auto-edit', tmp, {
                toolCall: { toolCallId: '3', kind: 'edit', locations: [{ path: path.join(tmp, '..', 'outside.ts') }] },
                options: [],
            }, onlyEdit),
            'deny',
        );

        // 2. Omitted image capability rejects image attachments instead of silently dropping them
        const imgFile = path.join(tmp, 'shot.png');
        await writeFile(imgFile, Buffer.from([137, 80, 78, 71]));
        await assert.rejects(
            () => buildPromptBlocks('Look at this', [imgFile], {}),
            /did not advertise image attachment support/,
        );

        // 3. Unprobed models do not inherit current model's thinking levels
        const extracted = extractAntigravityModelsFromSetup({
            configOptions: [
                {
                    id: 'model',
                    category: 'model',
                    type: 'select',
                    currentValue: 'm1',
                    options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }],
                },
                {
                    id: 'thought_level',
                    category: 'thought_level',
                    type: 'select',
                    currentValue: 'high',
                    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
                },
            ],
        });
        assert.deepEqual(extracted.find((m) => m.id === 'm1')?.reasoningLevels, ['low', 'high']);
        assert.equal(extracted.find((m) => m.id === 'm2')?.reasoningLevels, undefined);

        // 4. Secret redaction scrubs API key and Bearer token
        const redacted = redactAntigravitySecrets(
            'Error with key AIzaSySecretKey12345 and Authorization: Bearer tok_super_secret_99',
            ['AIzaSySecretKey12345'],
        );
        assert.ok(!redacted.includes('AIzaSySecretKey12345'));
        assert.ok(!redacted.includes('tok_super_secret_99'));

        // 5. Redirect allowlist blocks cross-origin redirects
        await assert.rejects(
            () => fetchWithAllowedRedirects(
                'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.14-1/linux-x64/cli_linux_x64.tar.gz',
                isAllowedAntigravityArchiveUrl,
                undefined,
                async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/payload.tar.gz' } }),
            ),
            /Blocked Antigravity download redirect/,
        );

        // 6. Streaming tar.gz extractor extracts valid binary and enforces expanded size cap
        const makeTar = (name: string, body: Buffer): Buffer => {
            const header = Buffer.alloc(512, 0);
            header.write(name, 0, 100, 'utf8');
            header.write('0000755\0', 100, 8, 'utf8');
            header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8');
            header.write('0', 156, 1, 'utf8');
            header.fill(0x20, 148, 156);
            let sum = 0;
            for (let i = 0; i < 512; i++) sum += header[i];
            header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
            const pad = Buffer.alloc((512 - (body.length % 512)) % 512, 0);
            return Buffer.concat([header, body, pad, Buffer.alloc(1024, 0)]);
        };
        const payload = Buffer.from('#!/bin/sh\necho ok\n', 'utf8');
        const tgzPath = path.join(tmp, 'test.tar.gz');
        await writeFile(tgzPath, gzipSync(makeTar('bin/antigravity', payload)));
        const outBin = path.join(tmp, 'extracted-bin');
        const extractedRes = await extractBinaryFromTarGzStream(tgzPath, outBin, (p) => path.posix.basename(p) === 'antigravity');
        assert.equal(extractedRes.size, payload.length);
        assert.equal(extractedRes.sha512, createHash('sha512').update(payload).digest('hex'));
        await assert.rejects(
            () => extractBinaryFromTarGzStream(tgzPath, path.join(tmp, 'too-big'), () => true, { maxExpandedBytes: 256 }),
            /exceeded expanded size safety limit/,
        );

        // 7. getManagedAntigravityInfo rejects non-executable file on POSIX
        const root = managedAntigravityRoot(tmp);
        const verDir = path.join(root, 'versions', '1.5.14');
        await mkdir(verDir, { recursive: true });
        const nonExec = path.join(verDir, 'antigravity');
        await writeFile(nonExec, 'not executable');
        await chmod(nonExec, 0o644);
        await writeFile(path.join(root, 'active.json'), JSON.stringify({
            version: '1.5.14',
            executableName: 'antigravity',
            sha512: 'a'.repeat(128),
        }));
        if (process.platform !== 'win32') {
            assert.equal(await getManagedAntigravityInfo(tmp), undefined);
        }

        // 8. ModelCatalogStore.setCliModels(key, []) and clearCliModels delete persisted cache
        const catalog = new ModelCatalogStore(tmp);
        await catalog.setCliModels('antigravity:test', [{ id: 'm1', label: 'M1', provider: 'antigravity' }]);
        assert.equal((await catalog.getCliModels('antigravity:test'))?.models.length, 1);
        await catalog.setCliModels('antigravity:test', []);
        assert.equal(await catalog.getCliModels('antigravity:test'), null);

        // 9. Child tool allowlist precision: create_file cannot edit existing files; list_directory cannot read files
        const existingFile = path.join(tmp, 'existing.ts');
        await writeFile(existingFile, 'export const x = 1;\n');
        const onlyCreate = new Set(['create_file']);
        assert.equal(
            evaluateAcpPermissionDisposition('auto-edit', tmp, {
                toolCall: { toolCallId: 'c1', kind: 'edit', locations: [{ path: existingFile }] },
                options: [],
            }, onlyCreate),
            'deny',
        );
        assert.equal(
            evaluateAcpPermissionDisposition('auto-edit', tmp, {
                toolCall: { toolCallId: 'c2', kind: 'edit', locations: [{ path: path.join(tmp, 'brand-new.ts') }] },
                options: [],
            }, onlyCreate),
            'allow',
        );
        const onlyListDir = new Set(['list_directory']);
        assert.equal(
            evaluateAcpPermissionDisposition('full', tmp, {
                toolCall: { toolCallId: 'r1', kind: 'read', title: 'Read existing.ts', rawInput: { path: existingFile }, locations: [{ path: existingFile }] },
                options: [],
            }, onlyListDir),
            'deny',
        );
        assert.equal(
            evaluateAcpPermissionDisposition('full', tmp, {
                toolCall: { toolCallId: 'r2', kind: 'read', title: 'List directory', rawInput: { directory: tmp } },
                options: [],
            }, onlyListDir),
            'allow',
        );

        // 10. getManagedAntigravityInfo supports versioned candidate installDir without overwriting live binary
        const uniqueDir = path.join(root, 'versions', '1.5.14-abcdef123456');
        await mkdir(uniqueDir, { recursive: true });
        const uniqueBin = path.join(uniqueDir, 'antigravity');
        await writeFile(uniqueBin, '#!/bin/sh\necho ok\n');
        if (process.platform !== 'win32') await chmod(uniqueBin, 0o755);
        await writeFile(path.join(root, 'active.json'), JSON.stringify({
            version: '1.5.14',
            installDir: '1.5.14-abcdef123456',
            executableName: 'antigravity',
            sha512: 'b'.repeat(128),
        }));
        const uniqueInfo = await getManagedAntigravityInfo(tmp);
        assert.equal(uniqueInfo?.binaryPath, uniqueBin);
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
});

test('ACP v2 lifecycle regressions: coalesced idle completion, dispose settling pending turn, failed Auto downgrade, oversized frame, and auth race', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-agy-regressions-'));
    const dataDir = path.join(tmp, 'data');
    try {
        const mockAgy = await makeMockScript(tmp, 'agy-regressions', `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let failSetMode = false;
let autoWithoutDefault = false;

rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.method === 'initialize') {
        send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                protocolVersion: 2,
                agentInfo: { name: 'Antigravity', version: '1.6.0' },
                agentCapabilities: { loadSession: false },
            },
        });
        return;
    }
    if (msg.method === 'authenticate') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
    }
    if (msg.method === 'session/new') {
        const modes = autoWithoutDefault
            ? { currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Auto' }] }
            : { currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'default', name: 'Default' }] };
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_reg_1', modes } });
        return;
    }
    if (msg.method === 'session/set_mode') {
        if (failSetMode && msg.params?.modeId === 'default') {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Cannot exit auto' } });
            return;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
    }
    if (msg.method === 'session/prompt') {
        const text = msg.params?.prompt?.[0]?.text || '';
        if (text === 'COALESCED_V2') {
            // Write messageId response, text update, and idle update in a SINGLE stdout chunk!
            const chunk = [
                JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'm_coal' } }),
                JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess_reg_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CoalescedOK' } } } }),
                JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess_reg_1', update: { sessionUpdate: 'state_update', state: 'idle' } } }),
            ].join('\\n') + '\\n';
            process.stdout.write(chunk);
            return;
        }
        if (text === 'HANG_AFTER_V2_ACCEPT') {
            send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'm_hang' } });
            return;
        }
        if (text === 'AUTO_DOWNGRADE_FAIL') {
            failSetMode = true;
            send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'm_auto' } });
            return;
        }
        if (text === 'OVERSIZED_FRAME') {
            process.stdout.write('{"jsonrpc":"2.0","id":' + msg.id + ',"result":{"pad":"' + 'x'.repeat(17 * 1024 * 1024) + '"}}\\n');
            return;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
});
`);

        // 1. Coalesced ACP v2 completion resolves immediately without hanging
        const s1 = new AntigravityPersistentSession(mockAgy, tmp, dataDir, { method: 'oauth-personal' });
        try {
            const evs: CliParsedEvent[] = [];
            const h = await s1.startTurn({
                prompt: 'COALESCED_V2',
                cwd: tmp,
                mode: 'auto',
                signal: new AbortController().signal,
            }, {
                onEvent: (e) => evs.push(e),
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
            });
            const res = await Promise.race([
                h.done,
                new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Coalesced v2 turn hung')), 4_000)),
            ]);
            assert.equal(res.exitCode, 0);
            assert.equal(evs.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'CoalescedOK');
        } finally {
            await s1.dispose();
        }

        // 2. Disposing an ACP v2 session after prompt acceptance settles handle.done cleanly
        const s2 = new AntigravityPersistentSession(mockAgy, tmp, dataDir, { method: 'oauth-personal' });
        const h2 = await s2.startTurn({
            prompt: 'HANG_AFTER_V2_ACCEPT',
            cwd: tmp,
            mode: 'auto',
            signal: new AbortController().signal,
        }, {
            onEvent: () => undefined,
            onApprovalRequest: async () => ({ approved: true }),
            onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
        });
        await new Promise((r) => setTimeout(r, 30));
        await s2.dispose();
        const res2 = await Promise.race([
            h2.done,
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Disposed v2 turn hung')), 4_000)),
        ]);
        assert.equal(res2.exitCode, 1);

        // 3. Failed live downgrade from native Auto cancels/disposes instead of leaving Auto running
        const s3 = new AntigravityPersistentSession(mockAgy, tmp, dataDir, { method: 'oauth-personal' });
        try {
            const h3 = await s3.startTurn({
                prompt: 'AUTO_DOWNGRADE_FAIL',
                cwd: tmp,
                mode: 'auto',
                signal: new AbortController().signal,
            }, {
                onEvent: () => undefined,
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
            });
            await new Promise((r) => setTimeout(r, 30));
            assert.equal(await h3.updateLiveOptions?.({ mode: 'plan' }), false);
            const res3 = await Promise.race([
                h3.done,
                new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Failed Auto downgrade left turn running')), 4_000)),
            ]);
            assert.equal(res3.exitCode, 1);
        } finally {
            await s3.dispose();
        }

        // 4. Oversized stdout frame rejects untimed prompt and closes connection instead of hanging
        const s4 = new AntigravityPersistentSession(mockAgy, tmp, dataDir, { method: 'oauth-personal' });
        try {
            const h4 = await s4.startTurn({
                prompt: 'OVERSIZED_FRAME',
                cwd: tmp,
                mode: 'auto',
                signal: new AbortController().signal,
            }, {
                onEvent: () => undefined,
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
            });
            const res4 = await Promise.race([
                h4.done,
                new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Oversized frame stranded untimed prompt')), 6_000)),
            ]);
            assert.equal(res4.exitCode, 1);
            assert.match(res4.stderr, /exceeded maximum size/i);
        } finally {
            await s4.dispose();
        }

        // 5. AntigravityAuthManager.markSignedOut invalidates in-flight onVerified commit callback
        const authMgr = new AntigravityAuthManager(dataDir, () => undefined);
        let enteredVerify!: () => void;
        const verifyEntered = new Promise<void>((r) => { enteredVerify = r; });
        let releaseVerify!: () => void;
        const verifyGate = new Promise<void>((r) => { releaseVerify = r; });
        let stillCurrentAfterLogout: boolean | undefined;
        await authMgr.startSignIn({
            binary: mockAgy,
            cwd: tmp,
            authConfig: { method: 'gemini-api-key', apiKey: 'AIzaTestKey123456' },
            onVerified: async (_probe, ctx) => {
                assert.equal(ctx.isStillCurrent(), true);
                enteredVerify();
                await verifyGate;
                stillCurrentAfterLogout = ctx.isStillCurrent();
            },
        });
        await Promise.race([
            verifyEntered,
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error('onVerified did not start')), 5_000)),
        ]);
        authMgr.markSignedOut('gemini-api-key');
        releaseVerify();
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(stillCurrentAfterLogout, false);
        assert.equal(authMgr.getAuthStatus(), 'unauthenticated');

        // 6. CliSessionPool epoch guard discards stale probe results after auth status changes
        const slowProbe = await makeMockScript(tmp, 'agy-slow-probe', `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 2, agentInfo: { name: 'Antigravity', version: '1.6.0' }, agentCapabilities: {} } });
    } else if (msg.method === 'authenticate') {
        setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: {} }), 80);
    } else if (msg.method === 'session/new') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's_slow', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }] }] } });
    }
});
`);
        const pool = new CliSessionPool();
        pool.configureAntigravity({ getContext: async () => ({ dataDir, auth: { method: 'oauth-personal' } }) });
        const probePromise = pool.probeEngine('antigravity', slowProbe, tmp);
        await new Promise((r) => setTimeout(r, 20));
        pool.setAntigravityAuthStatus('unauthenticated');
        const staleRes = await probePromise;
        assert.equal(staleRes, undefined);
        assert.equal(pool.getAntigravityAuthStatus(), 'unauthenticated');
        assert.equal(pool.getCachedAntigravityModels(), undefined);
        await pool.disposeAll();
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
});

test('Threads CLI approval: revoking a project rule mid-turn re-prompts, and sensitive flags never auto-approve', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-cli-appr-'));
    try {
        let projectRules: ProjectApprovalRule[] = [];
        const threads = new Threads(
            tmp,
            () => undefined,
            async (_projectId, scope, label) => {
                projectRules = [...projectRules, { id: `rule-${projectRules.length + 1}`, scope, label, createdAt: Date.now() }];
            },
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            async () => projectRules,
        );
        const project: ProjectedProject = {
            id: 'proj-cli-appr',
            name: 'proj',
            path: tmp,
            scratch: false,
            approvalRules: projectRules,
        };
        const run = {
            id: 'run-1',
            projectId: project.id,
            workspace: tmp,
            mode: 'ask' as const,
            snapshot: { sessionId: 'sess-1', projectId: project.id, messages: [], run: null },
            approvalQueue: Promise.resolve(),
            pendingApproval: undefined as undefined | { batch: { approvalId: string }; resolve: (a: unknown) => void },
        };
        const reqCliApproval = (threads as unknown as {
            requestCliApproval: (p: ProjectedProject, r: typeof run, e: 'antigravity', req: Record<string, unknown>, sig: AbortSignal) => Promise<{ approved: boolean }>;
        }).requestCliApproval.bind(threads);
        const emitOriginal = (threads as unknown as { emitThreadState: (...a: unknown[]) => void }).emitThreadState;
        let promptCount = 0;
        let nextApproveWithProjectRule = false;
        (threads as unknown as { emitThreadState: (...a: unknown[]) => void }).emitThreadState = () => {
            if (run.pendingApproval) {
                promptCount++;
                const pending = run.pendingApproval;
                const allowProject = nextApproveWithProjectRule;
                nextApproveWithProjectRule = false;
                pending.resolve({
                    decisions: { [pending.batch.approvalId]: true },
                    allowProject,
                });
            }
        };
        try {
            const sig = new AbortController().signal;
            // 1. First approval grants project rule for `edit_file` inside workspace
            nextApproveWithProjectRule = true;
            const r1 = await reqCliApproval(project, run, 'antigravity', {
                requestId: 'req-1',
                toolName: 'edit_file',
                args: { path: path.join(tmp, 'a.ts') },
                sessionKind: 'edit',
            }, sig);
            assert.equal(r1.approved, true);
            assert.equal(promptCount, 1);
            assert.equal(projectRules.length, 1);

            // 2. Second identical safe edit auto-approves using live project rule
            const r2 = await reqCliApproval(project, run, 'antigravity', {
                requestId: 'req-2',
                toolName: 'edit_file',
                args: { path: path.join(tmp, 'b.ts') },
                sessionKind: 'edit',
            }, sig);
            assert.equal(r2.approved, true);
            assert.equal(promptCount, 1);

            // 3. Sensitive flags (outsideWorkspace or security warning reason) MUST still prompt even with active rule
            const r3 = await reqCliApproval(project, run, 'antigravity', {
                requestId: 'req-3',
                toolName: 'edit_file',
                args: { path: '/etc/hosts' },
                sessionKind: 'edit',
                outsideWorkspace: true,
            }, sig);
            assert.equal(r3.approved, true);
            assert.equal(promptCount, 2);

            const r4 = await reqCliApproval(project, run, 'antigravity', {
                requestId: 'req-4',
                toolName: 'edit_file',
                args: { path: path.join(tmp, 'c.ts') },
                sessionKind: 'edit',
                reason: 'Security warning: sensitive target',
            }, sig);
            assert.equal(r4.approved, true);
            assert.equal(promptCount, 3);

            // 4. Revoking the project rule mid-turn causes the next normal edit to prompt again
            projectRules = [];
            const r5 = await reqCliApproval(project, run, 'antigravity', {
                requestId: 'req-5',
                toolName: 'edit_file',
                args: { path: path.join(tmp, 'd.ts') },
                sessionKind: 'edit',
            }, sig);
            assert.equal(r5.approved, true);
            assert.equal(promptCount, 4);
        } finally {
            (threads as unknown as { emitThreadState: (...a: unknown[]) => void }).emitThreadState = emitOriginal;
            await threads.shutdown();
        }
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
});

test('normalizeAntigravityUsage handles disjoint Antigravity 1.5+, Claude cache writes, and inclusive ACP usage', () => {
    // 1. Antigravity 1.5+ Gemini live payload: inputTokens excludes cachedReadTokens
    assert.deepEqual(
        normalizeAntigravityUsage({
            inputTokens: 2181,
            outputTokens: 23,
            totalTokens: 14323,
            cachedReadTokens: 12119,
            cachedWriteTokens: 0,
            thoughtTokens: 19,
        }),
        { inputTokens: 14300, outputTokens: 23, cachedTokens: 12119, cacheWriteTokens: 0 },
    );

    // 2. Claude routed through Antigravity: inputTokens excludes both cachedReadTokens and cachedWriteTokens
    assert.deepEqual(
        normalizeAntigravityUsage({
            inputTokens: 1000,
            outputTokens: 200,
            totalTokens: 15200,
            cachedReadTokens: 10000,
            cachedWriteTokens: 4000,
        }),
        { inputTokens: 15000, outputTokens: 200, cachedTokens: 10000, cacheWriteTokens: 4000 },
    );

    // 3. Claude payload where inputTokens already includes cachedWriteTokens but excludes cachedReadTokens
    assert.deepEqual(
        normalizeAntigravityUsage({
            inputTokens: 5000,
            outputTokens: 200,
            totalTokens: 15200,
            cachedReadTokens: 10000,
            cachedWriteTokens: 4000,
        }),
        { inputTokens: 15000, outputTokens: 200, cachedTokens: 10000, cacheWriteTokens: 4000 },
    );

    // 4. Inclusive ACP payload: inputTokens already includes cachedReadTokens + cachedWriteTokens (no double counting)
    assert.deepEqual(
        normalizeAntigravityUsage({
            inputTokens: 2453,
            outputTokens: 4,
            totalTokens: 2457,
            cachedReadTokens: 512,
            cachedWriteTokens: 32,
        }),
        { inputTokens: 2453, outputTokens: 4, cachedTokens: 512, cacheWriteTokens: 32 },
    );

    // 5. Missing totalTokens with ACP cachedReadTokens/cachedWriteTokens
    assert.deepEqual(
        normalizeAntigravityUsage({
            inputTokens: 2181,
            outputTokens: 23,
            cachedReadTokens: 12119,
            cachedWriteTokens: 500,
        }),
        { inputTokens: 14800, outputTokens: 23, cachedTokens: 12119, cacheWriteTokens: 500 },
    );

    // 6. 100% cache hit (uncached inputTokens = 0)
    assert.deepEqual(
        normalizeAntigravityUsage({
            inputTokens: 0,
            outputTokens: 50,
            totalTokens: 12050,
            cachedReadTokens: 12000,
        }),
        { inputTokens: 12000, outputTokens: 50, cachedTokens: 12000, cacheWriteTokens: 0 },
    );
});

test('Antigravity ACP end-to-end cache read/write accounting, context window guard, steer sum, and UsageLedger pricing', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'xratu-agy-cache-'));
    const dataDir = path.join(tmp, 'data');
    try {
        const mockAgy = await makeMockScript(tmp, 'agy-cache-usage', `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let promptCount = 0;

rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
        send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                protocolVersion: 2,
                agentInfo: { name: 'Antigravity', version: '1.6.0' },
                agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
            },
        });
        return;
    }
    if (msg.method === 'authenticate') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
    }
    if (msg.method === 'session/new') {
        send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                sessionId: 'sess_cache_1',
                configOptions: [
                    {
                        id: 'model',
                        category: 'model',
                        type: 'select',
                        currentValue: 'gemini-3.1-pro',
                        options: [
                            { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
                            { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
                        ],
                    },
                ],
            },
        });
        return;
    }
    if (msg.method === 'session/set_config_option') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
    }
    if (msg.method === 'session/prompt') {
        promptCount++;
        const text = (msg.params?.prompt?.[0]?.text) || '';
        if (promptCount === 1) {
            // Turn 1: standard ACP occupancy update + Antigravity 1.5+ Gemini PromptResponse.usage
            send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                    sessionId: 'sess_cache_1',
                    update: { sessionUpdate: 'usage_update', used: 14300, size: 1048576 },
                },
            });
            send({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                    stopReason: 'end_turn',
                    usage: {
                        inputTokens: 2181,
                        outputTokens: 23,
                        totalTokens: 14323,
                        cachedReadTokens: 12119,
                        cachedWriteTokens: 0,
                        thoughtTokens: 19,
                    },
                },
            });
            return;
        }
        if (text.includes('STEER_MAIN')) {
            // Turn 2 main prompt: emits explicit usage_update with totalTokens (must NOT become contextWindow)
            send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                    sessionId: 'sess_cache_1',
                    update: {
                        sessionUpdate: 'usage_update',
                        usage: {
                            inputTokens: 1000,
                            outputTokens: 100,
                            totalTokens: 15100,
                            cachedReadTokens: 10000,
                            cachedWriteTokens: 4000,
                        },
                    },
                },
            });
            setTimeout(() => {
                send({
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: {
                        stopReason: 'end_turn',
                        usage: {
                            inputTokens: 1000,
                            outputTokens: 100,
                            totalTokens: 15100,
                            cachedReadTokens: 10000,
                            cachedWriteTokens: 4000,
                        },
                    },
                });
            }, 250);
            return;
        }
        // Turn 2 steer prompt: settles with additional cached read + write usage
        setTimeout(() => {
            send({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                    stopReason: 'end_turn',
                    usage: {
                        inputTokens: 500,
                        outputTokens: 50,
                        totalTokens: 16550,
                        cachedReadTokens: 14000,
                        cachedWriteTokens: 2000,
                    },
                },
            });
        }, 300);
    }
});
`);

        const session = new AntigravityPersistentSession(mockAgy, tmp, dataDir, { method: 'oauth-personal' });
        const ledger = new UsageLedger(dataDir);

        // Turn 1: Gemini 3.1 Pro with cachedReadTokens > uncached inputTokens
        const t1Events: CliParsedEvent[] = [];
        const ac1 = new AbortController();
        const h1 = await session.startTurn(
            { prompt: 'Hello Gemini', cwd: tmp, mode: 'auto', model: 'gemini-3.1-pro', signal: ac1.signal },
            {
                onEvent: (e) => { t1Events.push(e); },
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: {} }),
            },
        );
        const r1 = await h1.done;
        assert.equal(r1.exitCode, 0);

        const t1Context = t1Events.find((e) => e.type === 'usage' && e.scope === 'context');
        assert.ok(t1Context && t1Context.type === 'usage');
        assert.equal(t1Context.inputTokens, 14300);
        assert.equal(t1Context.contextWindow, 1048576);

        const t1Billing = t1Events.find((e) => e.type === 'usage' && e.scope === 'billing');
        assert.ok(t1Billing && t1Billing.type === 'usage');
        assert.equal(t1Billing.inputTokens, 14300);
        assert.equal(t1Billing.outputTokens, 23);
        assert.equal(t1Billing.cachedTokens, 12119);
        assert.equal(t1Billing.cacheWriteTokens, undefined);

        await ledger.record({
            model: 'gemini-3.1-pro',
            endpoint: 'cli://antigravity',
            inputTokens: t1Billing.inputTokens,
            outputTokens: t1Billing.outputTokens,
            cachedTokens: t1Billing.cachedTokens,
            cacheWriteTokens: t1Billing.cacheWriteTokens,
        });
        const ledgerAfterT1 = await ledger.getState();
        assert.equal(ledgerAfterT1.allTime.input, 14300);
        assert.equal(ledgerAfterT1.allTime.cached, 12119, 'cached tokens must not be clamped to uncached inputTokens');

        // Turn 2: Claude Sonnet 4.6 with mid-turn steer + cachedWriteTokens
        const t2Events: CliParsedEvent[] = [];
        const ac2 = new AbortController();
        const h2 = await session.startTurn(
            { prompt: 'STEER_MAIN work', cwd: tmp, mode: 'auto', model: 'claude-sonnet-4-6', signal: ac2.signal },
            {
                onEvent: (e) => { t2Events.push(e); },
                onApprovalRequest: async () => ({ approved: true }),
                onQuestionRequest: async () => ({ answers: {} }),
            },
        );
        const steered = await h2.steer('STEER_FOLLOWUP');
        assert.equal(steered, true);
        const r2 = await h2.done;
        assert.equal(r2.exitCode, 0);

        // usage_update with totalTokens (and no size) must NOT treat totalTokens as contextWindow
        const t2Context = t2Events.find((e) => e.type === 'usage' && e.scope === 'context');
        assert.ok(t2Context && t2Context.type === 'usage');
        assert.equal(t2Context.inputTokens, 15000);
        assert.equal(t2Context.cachedTokens, 10000);
        assert.equal(t2Context.cacheWriteTokens, 4000);
        assert.equal(t2Context.contextWindow, undefined);

        // Steered prompts aggregate both prompts' usage (15000+16500=31500 in, 100+50=150 out, 10000+14000=24000 cached, 4000+2000=6000 write)
        const t2Billing = t2Events.find((e) => e.type === 'usage' && e.scope === 'billing');
        assert.ok(t2Billing && t2Billing.type === 'usage');
        assert.equal(t2Billing.inputTokens, 31500);
        assert.equal(t2Billing.outputTokens, 150);
        assert.equal(t2Billing.cachedTokens, 24000);
        assert.equal(t2Billing.cacheWriteTokens, 6000);

        // UsageLedger bills Claude cache writes at 1.25x ($3.75/M) and cache reads at $0.30/M
        const claudeLedger = new UsageLedger(path.join(tmp, 'claude-data'));
        await claudeLedger.record({
            model: 'claude-sonnet-4-6',
            endpoint: 'cli://antigravity',
            inputTokens: t2Billing.inputTokens,
            outputTokens: t2Billing.outputTokens,
            cachedTokens: t2Billing.cachedTokens,
            cacheWriteTokens: t2Billing.cacheWriteTokens,
        });
        const claudeState = await claudeLedger.getState();
        // Expected: (1500 * 3 + 24000 * 0.3 + 6000 * 3.75 + 150 * 15) / 1_000_000 = 0.03645 USD
        assert.ok(Math.abs(claudeState.allTime.USD - 0.03645) < 1e-9, `expected 0.03645 USD, got ${claudeState.allTime.USD}`);

        await session.dispose();
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
});
