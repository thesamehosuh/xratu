/**
 * Persistent Codex CLI (`codex app-server`) JSON-RPC 2.0 client.
 *
 * Adapted from ~/repos/t3code's CodexAdapterV2, CodexProvider, CodexThreadRevert,
 * CodexMcpElicitation, and codexUsageLimits (MIT; see THIRD_PARTY_NOTICES.txt).
 *
 * Uses strict argv spawning (zero shell interpolation), killTree cleanup, and
 * exclusively relies on the user's native `codex` CLI login and sandbox.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { CliServiceTier } from '../../../packages/engine/src/engines/cliEngines';
import { killTree } from '../../../packages/engine/src/tooling/processTree';
import { pathIdentity } from '../../../packages/engine/src/tooling/paths';
import type { ExecutionMode } from '../../../packages/engine/src/tooling/toolPolicy';
import { thinkingLevelSchema, type ThinkingLevelValue } from '../../shared/model-connection';
import type {
    CliEngineModelView,
    CliQuotaSnapshot,
    CliQuotaWindow,
    CliSlashCommandInfo,
} from '../../shared/orchestration-contracts';
import type { DiffPreview, PendingQuestionItem } from '../../shared/thread-contracts';
import { XRATU_APP_VERSION } from '../../shared/version';
import { resolveWindowsCliSpawn } from '../cli-engines';
import {
    CLI_ENGINE_CAPABILITIES,
    formatIsoResetTime,
    normalizePromptSuggestionText,
    PROMPT_SUGGESTION_INSTRUCTION,
    type CliEngineProbeResult,
    type CliLiveOptionsUpdate,
    type CliSessionCallbacks,
    type CliTurnHandle,
    type CliTurnRequest,
} from './types';

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

function asString(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function asNum(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function imageMimeFromPath(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
    if (ext === '.webp') return 'image/webp';
    if (ext === '.gif') return 'image/gif';
    return 'image/png';
}

function normalizeEffortLevels(raw: unknown): ThinkingLevelValue[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out: ThinkingLevelValue[] = [];
    const seen = new Set<ThinkingLevelValue>();
    for (const entry of raw) {
        const candidate = typeof entry === 'string'
            ? entry
            : asString(asRecord(entry)?.effort) || asString(asRecord(entry)?.reasoningEffort);
        const parsed = thinkingLevelSchema.safeParse(candidate.trim().toLowerCase());
        if (parsed.success && !seen.has(parsed.data)) {
            seen.add(parsed.data);
            out.push(parsed.data);
        }
    }
    return out.length > 0 ? out : undefined;
}

function normalizeServiceTiers(raw: unknown): CliServiceTier[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out: CliServiceTier[] = [];
    const seen = new Set<CliServiceTier>();
    for (const entry of raw) {
        const rawName = (typeof entry === 'string'
            ? entry
            : asString(asRecord(entry)?.tier) || asString(asRecord(entry)?.id) || asString(asRecord(entry)?.name))
            .trim()
            .toLowerCase();
        const mapped: CliServiceTier | undefined = rawName === 'fast' || rawName === 'priority'
            ? 'fast'
            : rawName === 'ultrafast' || rawName === 'ultra'
                ? 'ultrafast'
                : rawName === 'standard' || rawName === 'default'
                    ? 'standard'
                    : undefined;
        if (mapped && !seen.has(mapped)) {
            seen.add(mapped);
            out.push(mapped);
        }
    }
    if (out.length > 0 && !seen.has('standard')) out.unshift('standard');
    return out.length > 1 ? out : undefined;
}

function parseDiffPreview(file: string, rawDiff: string): DiffPreview | undefined {
    if (!file) return undefined;
    const lines = rawDiff ? rawDiff.split(/\r?\n/).slice(0, 600) : [];
    let added = 0;
    let removed = 0;
    for (const line of lines) {
        if (line.startsWith('+') && !line.startsWith('+++')) added++;
        else if (line.startsWith('-') && !line.startsWith('---')) removed++;
    }
    return { file, added, removed, lines };
}

function mapCodexWindow(id: string, raw: Record<string, unknown>, fallbackLabel?: string): CliQuotaWindow | null {
    const rawPct = typeof raw.usedPercent === 'number'
        ? raw.usedPercent
        : typeof raw.used_percent === 'number'
            ? raw.used_percent
            : typeof raw.utilization === 'number'
                ? (raw.utilization <= 1 ? raw.utilization * 100 : raw.utilization)
                : undefined;
    if (rawPct === undefined || !Number.isFinite(rawPct)) return null;
    const usedPercent = Math.max(0, Math.min(100, Math.round(rawPct)));
    const mins = asNum(raw.windowDurationMins ?? raw.window_duration_mins);
    const kind: CliQuotaWindow['kind'] = mins > 0 && mins <= 480
        ? 'session'
        : mins >= 6_000 && mins <= 12_000
            ? 'weekly'
            : mins >= 35_000
                ? 'monthly'
                : /5h|session|primary/i.test(id)
                    ? 'session'
                    : /7d|week|secondary/i.test(id)
                        ? 'weekly'
                        : /month/i.test(id)
                            ? 'monthly'
                            : 'other';
    const label = asString(raw.label) || fallbackLabel || (
        kind === 'session'
            ? '5h session'
            : kind === 'weekly'
                ? 'Weekly'
                : kind === 'monthly'
                    ? 'Monthly'
                    : id
    );
    const resetsAt = formatIsoResetTime(raw.resetsAt ?? raw.resets_at);
    const defaultMins = kind === 'session' ? 300 : kind === 'weekly' ? 10_080 : kind === 'monthly' ? 43_200 : 0;
    const durationMins = mins > 0 ? mins : defaultMins;
    return {
        id,
        kind,
        label,
        usedPercent,
        ...(resetsAt ? { resetsAt } : {}),
        ...(durationMins > 0 ? { windowDurationMins: durationMins } : {}),
    };
}

function parseCodexResetCredits(raw: unknown): CliQuotaSnapshot['resetCredits'] | undefined {
    const rec = asRecord(raw);
    if (!rec) return undefined;
    const availableCount = typeof rec.availableCount === 'number'
        ? Math.max(0, Math.floor(rec.availableCount))
        : typeof rec.available_count === 'number'
            ? Math.max(0, Math.floor(rec.available_count))
            : undefined;
    if (availableCount === undefined) return undefined;
    const list = Array.isArray(rec.credits) ? rec.credits : [];
    const expiries: number[] = [];
    for (const item of list) {
        const entry = asRecord(item);
        if (!entry || asString(entry.status).toLowerCase() !== 'available') continue;
        const iso = formatIsoResetTime(entry.expiresAt ?? entry.expires_at);
        if (iso) {
            const ms = Date.parse(iso);
            if (Number.isFinite(ms)) expiries.push(ms);
        }
    }
    const nextExpiresAt = expiries.length > 0
        ? new Date(Math.min(...expiries)).toISOString()
        : formatIsoResetTime(rec.nextExpiresAt ?? rec.next_expires_at);
    return {
        availableCount,
        ...(nextExpiresAt ? { nextExpiresAt } : {}),
    };
}

export function parseCodexRateLimits(payload: unknown): CliQuotaSnapshot | undefined {
    const obj = asRecord(payload);
    if (!obj) return undefined;
    const root = asRecord(obj.rateLimits) ?? asRecord(obj.rate_limits) ?? obj;
    const windows: CliQuotaWindow[] = [];
    const seen = new Set<string>();
    const addWindow = (win: CliQuotaWindow | null) => {
        if (!win || seen.has(win.id)) return;
        seen.add(win.id);
        windows.push(win);
    };

    const primary = asRecord(root.primary);
    if (primary) addWindow(mapCodexWindow('codex:primary', primary, '5h session'));
    const secondary = asRecord(root.secondary);
    if (secondary) addWindow(mapCodexWindow('codex:secondary', secondary, 'Weekly'));

    const byLimit = asRecord(obj.rateLimitsByLimitId) ?? asRecord(obj.rate_limits_by_limit_id);
    if (byLimit) {
        for (const [limitId, rawEntry] of Object.entries(byLimit)) {
            const entry = asRecord(rawEntry);
            if (!entry) continue;
            const limitName = asString(entry.limitName ?? entry.limit_name);
            const p = asRecord(entry.primary);
            if (p) addWindow(mapCodexWindow(`${limitId}:primary`, p, limitName ? `${limitName} (5h)` : '5h session'));
            const s = asRecord(entry.secondary);
            if (s) addWindow(mapCodexWindow(`${limitId}:secondary`, s, limitName ? `${limitName} (7d)` : 'Weekly'));
        }
    }

    const plan = asString(root.planType ?? root.plan_type) || undefined;
    const resetCredits = parseCodexResetCredits(
        obj.rateLimitResetCredits ?? obj.rate_limit_reset_credits ?? root.rateLimitResetCredits ?? root.resetCredits,
    );
    if (windows.length === 0 && !plan && !resetCredits) return undefined;
    return {
        checkedAt: Date.now(),
        windows,
        ...(plan ? { plan } : {}),
        ...(resetCredits ? { resetCredits } : {}),
    };
}

export function parseCodexModelList(payload: unknown): CliEngineModelView[] {
    const obj = asRecord(payload);
    const rawList = Array.isArray(obj?.data)
        ? obj.data
        : Array.isArray(obj?.models)
            ? obj.models
            : Array.isArray(payload)
                ? payload
                : [];
    const out: CliEngineModelView[] = [{ id: 'default', label: 'CLI Default', reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }];
    const seen = new Set<string>(['default']);
    for (const rawItem of rawList) {
        const item = asRecord(rawItem);
        if (!item) continue;
        if (item.hidden === true || item.visibility === 'hide') continue;
        const id = asString(item.id) || asString(item.model) || asString(item.slug);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const label = asString(item.displayName ?? item.display_name) || id;
        const contextWindow = asNum(item.contextWindow ?? item.context_window ?? item.modelContextWindow);
        const reasoningLevels = normalizeEffortLevels(
            item.supportedReasoningEfforts ?? item.supported_reasoning_levels ?? item.reasoningEfforts,
        );
        const serviceTiers = normalizeServiceTiers(
            item.serviceTiers ?? item.service_tiers ?? item.additionalSpeedTiers ?? item.additional_speed_tiers,
        );
        out.push({
            id,
            label,
            ...(contextWindow >= 1024 ? { contextWindow } : {}),
            ...(reasoningLevels ? { reasoningLevels } : {}),
            ...(serviceTiers ? { serviceTiers, supportsFastMode: serviceTiers.includes('fast') } : {}),
        });
    }
    return out;
}

export const CODEX_BUILTIN_SLASH_COMMANDS: readonly CliSlashCommandInfo[] = [
    { name: 'compact', description: 'Compact the Codex thread context window' },
    { name: 'review', description: 'Run Codex native code review on uncommitted changes or a branch', argumentHint: '[branch|commit|instructions]' },
    { name: 'goal', description: 'Set, pause, resume, or clear an autonomous Codex goal', argumentHint: '<objective | clear | pause | resume>' },
];

interface PendingRpc {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

interface ActiveThreadCallbacks {
    callbacks: CliSessionCallbacks;
    mode: ExecutionMode;
    turnId?: string;
    promptSuggestions: boolean;
    sawAgentDelta: Set<string>;
    sawReasoningDelta: Set<string>;
    lastReasoningPartKey?: string;
    sawPlanDelta: Set<string>;
    fileDiffsByItem: Map<string, DiffPreview>;
    settled: boolean;
    abortRequested?: boolean;
    started?: boolean;
    previousUsage?: CodexTokenTotals;
    billingUsage: CodexTokenTotals;
    resolveDone?: (res: { exitCode: number | null; stderr: string; nativeSessionId?: string }) => void;
    rejectDone?: (err: Error) => void;
}

interface CodexTokenTotals {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
}

function codexTokenTotals(raw: Record<string, unknown>): CodexTokenTotals {
    return { inputTokens: asNum(raw.inputTokens), outputTokens: asNum(raw.outputTokens), cachedTokens: asNum(raw.cachedInputTokens) };
}

interface LoadedThreadMeta {
    cwdIdentity: string;
    bridgeKey: string;
    model?: string;
}

export class CodexAppServerClient {
    private child?: ChildProcess;
    private readyPromise?: Promise<void>;
    private nextId = 1;
    private readonly pending = new Map<number, PendingRpc>();
    private readonly threads = new Map<string, ActiveThreadCallbacks>();
    private readonly loadedThreads = new Map<string, LoadedThreadMeta>();
    private readonly threadUsage = new Map<string, CodexTokenTotals>();
    private stderr = '';
    private buffer = '';
    private userAgent = '';
    private disposed = false;
    private lastUsedAt = Date.now();
    private onGlobalQuota?: (quota: CliQuotaSnapshot) => void;

    constructor(
        readonly binary: string,
        private readonly env: NodeJS.ProcessEnv = process.env,
        onGlobalQuota?: (quota: CliQuotaSnapshot) => void,
    ) {
        this.onGlobalQuota = onGlobalQuota;
    }

    get idleMs(): number {
        return this.threads.size > 0 ? 0 : Date.now() - this.lastUsedAt;
    }

    get isAlive(): boolean {
        return !this.disposed && Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null);
    }

    private touch(): void {
        this.lastUsedAt = Date.now();
    }

    async ensureReady(timeoutMs = 5_000): Promise<void> {
        if (this.disposed) throw new Error('Codex app-server client has been disposed.');
        if (this.readyPromise && this.isAlive) return this.readyPromise;
        this.readyPromise = this.boot(timeoutMs).catch((err) => {
            this.readyPromise = undefined;
            throw err;
        });
        return this.readyPromise;
    }

    private async boot(timeoutMs: number): Promise<void> {
        const args = ['app-server', '-c', 'thread_unload_delay_secs=0'];
        const spec = resolveWindowsCliSpawn(this.binary, args);
        const env: NodeJS.ProcessEnv = {
            ...this.env,
            CODEX_INTERNAL_ORIGINATOR_OVERRIDE: this.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE || 'Xratu',
        };
        delete env.ELECTRON_RUN_AS_NODE;

        const child = spawn(spec.file, spec.args, {
            env,
            detached: process.platform !== 'win32',
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            windowsVerbatimArguments: spec.windowsVerbatimArguments,
        });
        this.child = child;
        this.stderr = '';
        this.buffer = '';
        this.loadedThreads.clear();

        child.stdin?.on('error', () => undefined);
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
            this.buffer += chunk;
            const lines = this.buffer.split(/\r?\n/);
            this.buffer = lines.pop() ?? '';
            for (const line of lines) {
                this.handleRawLine(line);
            }
        });
        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk: string) => {
            if (this.stderr.length < 16_000) this.stderr += chunk;
        });

        const exitError = (detail: string) => {
            const err = new Error(detail);
            for (const [id, rpc] of this.pending) {
                clearTimeout(rpc.timer);
                rpc.reject(err);
                this.pending.delete(id);
            }
            for (const [tid, active] of this.threads) {
                if (!active.settled) {
                    active.settled = true;
                    active.rejectDone?.(err);
                }
                this.threads.delete(tid);
            }
            this.loadedThreads.clear();
            this.threadUsage.clear();
            if (this.child === child) {
                this.child = undefined;
                this.readyPromise = undefined;
            }
        };

        child.on('error', (err) => {
            exitError(err.message);
        });
        child.on('close', (code) => {
            exitError(`Codex app-server exited (${code ?? 'null'}): ${this.stderr.trim().slice(0, 300)}`);
        });

        let initRes: unknown;
        try {
            initRes = await this.request('initialize', {
                clientInfo: {
                    name: 'xratu-desktop',
                    title: 'Xratu',
                    version: XRATU_APP_VERSION,
                },
                capabilities: {
                    experimentalApi: true,
                    optOutNotificationMethods: ['turn/diff/updated'],
                },
            }, timeoutMs);
        } catch (err) {
            if (this.child === child) this.child = undefined;
            void killTree(child.pid);
            throw err;
        }
        const initRec = asRecord(initRes);
        this.userAgent = asString(initRec?.userAgent);
        this.notify('initialized', {});
        this.touch();
    }

    request(method: string, params?: unknown, timeoutMs = 30_000): Promise<unknown> {
        const child = this.child;
        if (!child || !child.stdin?.writable) {
            return Promise.reject(new Error('Codex app-server stdin is not writable.'));
        }
        const id = this.nextId++;
        this.touch();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`Codex app-server request "${method}" timed out.`));
            }, timeoutMs);
            timer.unref();
            this.pending.set(id, { resolve, reject, timer });
            const frame = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
            child.stdin?.write(`${frame}\n`);
        });
    }

    notify(method: string, params?: unknown): void {
        const child = this.child;
        if (!child?.stdin?.writable) return;
        this.touch();
        const frame = JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
        child.stdin.write(`${frame}\n`);
    }

    private sendResponse(id: unknown, result: unknown): void {
        const child = this.child;
        if (!child?.stdin?.writable) return;
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
    }

    private sendError(id: unknown, code: number, message: string): void {
        const child = this.child;
        if (!child?.stdin?.writable) return;
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
    }

    private handleRawLine(rawLine: string): void {
        const trimmed = rawLine.trim();
        if (!trimmed) return;
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            return;
        }
        const msg = asRecord(parsed);
        if (!msg) return;

        // 1. Response to a client->server request
        if (typeof msg.id === 'number' && !('method' in msg)) {
            const pending = this.pending.get(msg.id);
            if (!pending) return;
            this.pending.delete(msg.id);
            clearTimeout(pending.timer);
            const errObj = asRecord(msg.error);
            if (errObj) {
                const err = new Error(asString(errObj.message) || `Codex RPC error (${String(errObj.code ?? '')})`);
                (err as Error & { code?: unknown }).code = errObj.code;
                pending.reject(err);
            } else {
                pending.resolve(msg.result);
            }
            return;
        }

        // 2. Server->client interactive request
        if ('id' in msg && typeof msg.method === 'string') {
            void this.handleServerRequest(msg.id, msg.method, asRecord(msg.params) ?? {});
            return;
        }

        // 3. Server->client notification
        if (typeof msg.method === 'string') {
            this.handleNotification(msg.method, asRecord(msg.params) ?? {});
        }
    }

    private findThreadCallbacks(params: Record<string, unknown>): ActiveThreadCallbacks | undefined {
        const tid = asString(params.threadId) || asString(asRecord(params.thread)?.id);
        // Never fall back to an unrelated active thread when the message explicitly names an unknown threadId.
        if (tid) return this.threads.get(tid);
        if (this.threads.size === 1) return [...this.threads.values()][0];
        return undefined;
    }

    private async handleServerRequest(id: unknown, method: string, params: Record<string, unknown>): Promise<void> {
        const active = this.findThreadCallbacks(params);
        if (!active) {
            if (method === 'item/tool/requestUserInput') {
                this.sendResponse(id, { answers: {} });
            } else if (method === 'mcpServer/elicitation/request') {
                this.sendResponse(id, { action: 'cancel' });
            } else if (method === 'item/permissions/requestApproval') {
                this.sendResponse(id, { permissions: {} });
            } else {
                this.sendResponse(id, { decision: 'cancel' });
            }
            return;
        }

        try {
            // Plan mode must never authorize mutating commands, patches, or write-permission escalations.
            if (active.mode === 'plan') {
                if (method === 'item/permissions/requestApproval') {
                    this.sendResponse(id, { permissions: {} });
                    return;
                }
                if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
                    this.sendResponse(id, { decision: 'decline' });
                    return;
                }
                if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
                    this.sendResponse(id, { decision: { denied: { reason: 'Mutating actions are blocked in Plan mode.' } } });
                    return;
                }
            }

            if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
                const rawCmd = asString(params.command) || (Array.isArray(params.command) ? (params.command as string[]).join(' ') : '');
                const cwd = asString(params.cwd);
                const reason = asString(params.reason) || undefined;
                const execAmendment = params.proposedExecpolicyAmendment;
                const netAmendments = Array.isArray(params.proposedNetworkPolicyAmendments)
                    ? params.proposedNetworkPolicyAmendments
                    : undefined;
                const suggestedRule = Array.isArray(execAmendment)
                    ? execAmendment.join(' ')
                    : asString(asRecord(execAmendment)?.prefix)
                        || (netAmendments?.[0] ? JSON.stringify(netAmendments[0]) : undefined);
                const decision = await active.callbacks.onApprovalRequest({
                    requestId: asString(params.approvalId) || asString(params.itemId) || `codex-req-${String(id)}`,
                    toolName: 'run_terminal_command',
                    args: { command: rawCmd, ...(cwd ? { cwd } : {}) },
                    sessionKind: 'run_terminal_command',
                    reason,
                    suggestedRule,
                });

                if (method === 'execCommandApproval') {
                    this.sendResponse(id, {
                        decision: decision.approved
                            ? (decision.sessionApprove ? 'approved_for_session' : 'approved')
                            : (decision.cancelled ? 'abort' : { denied: { reason: decision.feedback || 'Declined by user' } }),
                    });
                    return;
                }

                if (decision.approved) {
                    if (decision.sessionApprove && execAmendment) {
                        this.sendResponse(id, {
                            decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: execAmendment } },
                        });
                    } else if (decision.sessionApprove && netAmendments?.[0]) {
                        this.sendResponse(id, {
                            decision: { applyNetworkPolicyAmendment: { network_policy_amendment: netAmendments[0] } },
                        });
                    } else {
                        this.sendResponse(id, {
                            decision: decision.sessionApprove ? 'acceptForSession' : 'accept',
                        });
                    }
                } else {
                    this.sendResponse(id, { decision: decision.cancelled ? 'cancel' : 'decline' });
                }
                return;
            }

            if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
                const itemId = asString(params.itemId);
                const cachedDiff = itemId ? active.fileDiffsByItem.get(itemId) : undefined;
                const grantRoot = asString(params.grantRoot);
                const reason = asString(params.reason) || undefined;
                const decision = await active.callbacks.onApprovalRequest({
                    requestId: itemId || `codex-patch-${String(id)}`,
                    toolName: 'apply_patch',
                    args: { ...(grantRoot ? { path: grantRoot } : {}) },
                    diff: cachedDiff,
                    sessionKind: 'edit_file',
                    reason,
                });
                if (method === 'applyPatchApproval') {
                    this.sendResponse(id, {
                        decision: decision.approved
                            ? (decision.sessionApprove ? 'approved_for_session' : 'approved')
                            : (decision.cancelled ? 'abort' : { denied: { reason: decision.feedback || 'Declined by user' } }),
                    });
                } else {
                    this.sendResponse(id, {
                        decision: decision.approved
                            ? (decision.sessionApprove ? 'acceptForSession' : 'accept')
                            : (decision.cancelled ? 'cancel' : 'decline'),
                    });
                }
                return;
            }

            if (method === 'item/permissions/requestApproval') {
                const permissions = asRecord(params.permissions) ?? {};
                const reason = asString(params.reason) || undefined;
                const decision = await active.callbacks.onApprovalRequest({
                    requestId: asString(params.itemId) || `codex-perm-${String(id)}`,
                    toolName: 'codex_permissions',
                    args: permissions,
                    sessionKind: 'codex_permissions',
                    reason,
                });
                this.sendResponse(id, decision.approved
                    ? { permissions, scope: decision.sessionApprove ? 'session' : 'turn' }
                    : { permissions: {} });
                return;
            }

            if (method === 'item/tool/requestUserInput') {
                const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
                const questions: PendingQuestionItem[] = rawQuestions
                    .map((raw, idx) => {
                        const q = asRecord(raw);
                        if (!q) return null;
                        const text = asString(q.question) || asString(q.prompt);
                        if (!text) return null;
                        const qId = asString(q.id) || `q-${idx + 1}`;
                        const rawOptions = Array.isArray(q.options) ? q.options : [];
                        const options = rawOptions
                            .map((optRaw) => {
                                const opt = asRecord(optRaw);
                                const label = typeof optRaw === 'string' ? optRaw : asString(opt?.label);
                                if (!label) return null;
                                const description = asString(opt?.description) || undefined;
                                return {
                                    label,
                                    ...(description ? { description } : {}),
                                    ...(opt?.recommended === true ? { recommended: true } : {}),
                                };
                            })
                            .filter((o): o is NonNullable<typeof o> => o !== null);
                        return {
                            id: qId,
                            ...(asString(q.header) ? { header: asString(q.header) } : {}),
                            question: text,
                            ...(q.multiSelect === true || q.multi_select === true ? { multiSelect: true } : {}),
                            options,
                        };
                    })
                    .filter((item): item is PendingQuestionItem => item !== null);

                if (questions.length === 0) {
                    this.sendResponse(id, { answers: {} });
                    return;
                }
                const response = await active.callbacks.onQuestionRequest({
                    questionId: asString(params.itemId) || `codex-q-${String(id)}`,
                    source: 'codex',
                    questions,
                });
                const formatted: Record<string, { answers: string[] }> = {};
                if (!response.cancelled) {
                    for (const [k, vals] of Object.entries(response.answers)) {
                        formatted[k] = { answers: vals };
                    }
                }
                this.sendResponse(id, { answers: formatted });
                return;
            }

            if (method === 'mcpServer/elicitation/request') {
                const meta = asRecord(params._meta);
                const serverName = asString(params.serverName)
                    || asString(meta?.app_name)
                    || asString(meta?.connector_name)
                    || 'MCP';
                const rawMode = asString(params.mode);
                const mode: 'form' | 'url' = rawMode === 'url' ? 'url' : 'form';
                const message = asString(params.message) || asString(params.title) || undefined;
                const url = asString(params.url) || undefined;
                const decision = await active.callbacks.onApprovalRequest({
                    requestId: `codex-elicit-${String(id)}`,
                    toolName: `mcp:${serverName}`,
                    args: { serverName, mode, ...(message ? { message } : {}), ...(url ? { url } : {}) },
                    reason: message,
                    elicitation: { serverName, mode, message, url },
                });
                if (decision.approved) {
                    this.sendResponse(id, {
                        action: 'accept',
                        ...(decision.sessionApprove ? { _meta: { persist: true } } : {}),
                    });
                } else {
                    // Never decline URL mode so browser plugin won't persist a site denial.
                    this.sendResponse(id, { action: mode === 'url' || decision.cancelled ? 'cancel' : 'decline' });
                }
                return;
            }

            this.sendError(id, -32601, `Unsupported server request: ${method}`);
        } catch (err) {
            this.sendError(id, -32000, err instanceof Error ? err.message : String(err));
        }
    }

    private handleNotification(method: string, params: Record<string, unknown>): void {
        if (method === 'account/rateLimits/updated') {
            const quota = parseCodexRateLimits(params);
            if (quota) {
                this.onGlobalQuota?.(quota);
                for (const active of this.threads.values()) {
                    active.callbacks.onQuota?.(quota);
                }
            }
            return;
        }

        const active = this.findThreadCallbacks(params);
        // Resume replays persisted totals before a new turn starts. Retain the
        // baseline even when no callbacks are attached; never bill that replay.
        if (method === 'thread/tokenUsage/updated') {
            const total = asRecord(asRecord(params.tokenUsage)?.total);
            const threadId = asString(params.threadId);
            const turnId = asString(params.turnId);
            if (!active || !active.started) {
                if (total && threadId) {
                    const baseline = codexTokenTotals(total);
                    this.threadUsage.set(threadId, baseline);
                    if (active) active.previousUsage = baseline;
                }
                return;
            }
            if (turnId && active.turnId && turnId !== active.turnId) return;
        }
        if (!active) return;
        const emit = active.callbacks.onEvent;

        if (method === 'turn/started') {
            const turn = asRecord(params.turn);
            const turnId = asString(turn?.id) || asString(params.turnId);
            if (turnId) active.turnId = turnId;
            active.started = true;
            emit({ type: 'turnStarted' });
            return;
        }

        if (method === 'item/agentMessage/delta') {
            const delta = asString(params.delta);
            const itemId = asString(params.itemId);
            if (delta) {
                if (itemId) active.sawAgentDelta.add(itemId);
                emit({ type: 'text', text: delta, fromDelta: true });
            }
            return;
        }

        if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
            const delta = asString(params.delta);
            const itemId = asString(params.itemId);
            if (delta) {
                const stream = method === 'item/reasoning/summaryTextDelta' ? 'summary' : 'content';
                const index = typeof params.summaryIndex === 'number'
                    ? params.summaryIndex
                    : typeof params.contentIndex === 'number'
                        ? params.contentIndex
                        : 0;
                const partKey = `${itemId}:${stream}:${index}`;
                const newBlock = active.lastReasoningPartKey !== undefined && active.lastReasoningPartKey !== partKey;
                active.lastReasoningPartKey = partKey;
                if (itemId) active.sawReasoningDelta.add(itemId);
                emit({ type: 'thinking', text: delta, fromDelta: true, ...(newBlock ? { newBlock: true } : {}) });
            }
            return;
        }

        if (method === 'item/plan/delta') {
            const delta = asString(params.delta);
            const itemId = asString(params.itemId);
            if (delta && itemId) active.sawPlanDelta.add(itemId);
            return;
        }

        if (method === 'item/commandExecution/outputDelta') {
            const itemId = asString(params.itemId);
            const delta = asString(params.delta);
            if (itemId && delta) emit({ type: 'toolOutput', id: itemId, output: delta });
            return;
        }

        if (method === 'item/fileChange/patchUpdated') {
            const itemId = asString(params.itemId);
            const changes = Array.isArray(params.changes) ? params.changes : [];
            const first = asRecord(changes[0]);
            const file = asString(first?.path);
            const diff = asString(first?.diff) || asString(first?.patch);
            if (itemId && file) {
                const preview = parseDiffPreview(file, diff);
                if (preview) active.fileDiffsByItem.set(itemId, preview);
            }
            return;
        }

        if (method === 'turn/plan/updated') {
            const rawPlan = Array.isArray(params.plan) ? params.plan : [];
            const tasks = rawPlan
                .map((entry) => {
                    const r = asRecord(entry);
                    const label = asString(r?.step) || asString(r?.text) || asString(r?.label);
                    if (!label) return null;
                    const st = asString(r?.status).toLowerCase();
                    return {
                        label,
                        status: st === 'completed' || st === 'done'
                            ? 'completed'
                            : st === 'inprogress' || st === 'in_progress'
                                ? 'in_progress'
                                : 'pending',
                    };
                })
                .filter((item): item is { label: string; status: string } => item !== null);
            if (tasks.length > 0) {
                const id = `codex-plan-${active.turnId ?? 'live'}`;
                emit({ type: 'toolCall', id, tool: 'update_task_list', args: { tasks } });
                emit({ type: 'toolResult', id, output: `Updated ${tasks.length} tasks` });
            }
            return;
        }

        if (method === 'item/started' || method === 'item/completed') {
            const item = asRecord(params.item);
            if (!item) return;
            const iType = asString(item.type);
            const itemId = asString(item.id) || `codex-item-${Date.now()}`;
            const isCompleted = method === 'item/completed';

            if (iType === 'agentMessage') {
                if (isCompleted && !active.sawAgentDelta.has(itemId)) {
                    const text = asString(item.text);
                    if (text) emit({ type: 'text', text, segment: true });
                }
            } else if (iType === 'reasoning') {
                if (isCompleted && !active.sawReasoningDelta.has(itemId)) {
                    const summaryParts = Array.isArray(item.summary)
                        ? item.summary.map((s) => asString(s)).filter(Boolean)
                        : [];
                    const contentParts = Array.isArray(item.content)
                        ? item.content.map((s) => asString(s)).filter(Boolean)
                        : [];
                    const summary = summaryParts.join('\n\n') || contentParts.join('\n\n') || asString(item.text);
                    if (summary) emit({ type: 'thinking', text: summary });
                }
                if (isCompleted) active.lastReasoningPartKey = undefined;
            } else if (iType === 'plan' && isCompleted) {
                const markdown = asString(item.text) || asString(item.plan);
                if (markdown) {
                    active.callbacks.onProposedPlan?.(markdown);
                    emit({ type: 'proposedPlan', markdown });
                }
            } else if (iType === 'commandExecution') {
                const rawCmd = asString(item.command);
                const cleanCmd = rawCmd.replace(/^\/(?:usr\/)?bin\/(?:bash|zsh|sh)\s+-(?:lc|c)\s+(['"])([\s\S]*)\1$/, '$2') || rawCmd;
                if (!isCompleted) {
                    emit({ type: 'toolCall', id: itemId, tool: 'run_terminal_command', args: { command: cleanCmd } });
                } else {
                    const exitCode = typeof item.exitCode === 'number' ? item.exitCode : 0;
                    emit({
                        type: 'toolResult',
                        id: itemId,
                        output: asString(item.aggregatedOutput) || `exit ${exitCode}`,
                        isError: exitCode !== 0 || asString(item.status) === 'failed' || asString(item.status) === 'declined',
                    });
                }
            } else if (iType === 'fileChange') {
                const changes = Array.isArray(item.changes) ? item.changes : [];
                const parsedChanges = changes
                    .map((c) => asRecord(c))
                    .filter((r): r is Record<string, unknown> => r !== null)
                    .map((r) => ({
                        kind: asString(r.kind) || 'update',
                        path: asString(r.path),
                        diff: asString(r.diff) || asString(r.patch) || '',
                    }))
                    .filter((c) => c.path);
                if (parsedChanges[0]) {
                    const preview = parseDiffPreview(parsedChanges[0].path, parsedChanges[0].diff);
                    if (preview) active.fileDiffsByItem.set(itemId, preview);
                }
                if (!isCompleted) {
                    emit({
                        type: 'toolCall',
                        id: itemId,
                        tool: 'apply_patch',
                        args: {
                            ...(parsedChanges[0]?.path ? { path: parsedChanges[0].path } : {}),
                        },
                    });
                } else {
                    const summary = parsedChanges.map((c) => `${c.kind} ${c.path}`).join('\n');
                    const combinedDiff = parsedChanges.map((c) => c.diff).filter(Boolean).join('\n');
                    emit({
                        type: 'toolCall',
                        id: itemId,
                        tool: 'apply_patch',
                        args: {
                            ...(parsedChanges[0]?.path ? { path: parsedChanges[0].path } : {}),
                            ...(combinedDiff ? { patch: combinedDiff } : {}),
                            changes: summary,
                        },
                    });
                    emit({
                        type: 'toolResult',
                        id: itemId,
                        output: summary || 'File change applied',
                        isError: asString(item.status) === 'failed' || asString(item.status) === 'declined',
                    });
                }
            } else if (iType === 'mcpToolCall') {
                const toolName = `${asString(item.server)}:${asString(item.tool)}`;
                if (!isCompleted) {
                    emit({ type: 'toolCall', id: itemId, tool: toolName, args: asRecord(item.arguments) ?? {} });
                } else {
                    const rawRes = item.result;
                    let outputText = '';
                    if (typeof rawRes === 'string') {
                        outputText = rawRes;
                    } else if (rawRes && typeof rawRes === 'object') {
                        const content = (rawRes as Record<string, unknown>).content;
                        if (Array.isArray(content)) {
                            outputText = content.map((p) => asString(asRecord(p)?.text)).filter(Boolean).join('\n');
                        }
                        if (!outputText) outputText = JSON.stringify(rawRes);
                    }
                    if (!outputText && item.error) {
                        outputText = asString(asRecord(item.error)?.message) || JSON.stringify(item.error);
                    }
                    emit({
                        type: 'toolResult',
                        id: itemId,
                        output: outputText,
                        isError: asString(item.status) === 'failed' || Boolean(item.error),
                    });
                }
            } else if (iType === 'webSearch') {
                const query = asString(item.query) || asString(asRecord(item.action)?.query);
                if (!isCompleted) {
                    emit({ type: 'toolCall', id: itemId, tool: 'web_search', args: { query } });
                } else {
                    emit({
                        type: 'toolResult',
                        id: itemId,
                        output: asString(item.result) || (query ? `Searched: ${query}` : 'Search completed'),
                        isError: asString(item.status) === 'failed',
                    });
                }
            } else if (iType === 'imageView') {
                const imgPath = asString(item.path);
                if (!isCompleted) {
                    emit({ type: 'toolCall', id: itemId, tool: 'view_image', args: { path: imgPath } });
                } else {
                    emit({ type: 'toolResult', id: itemId, output: imgPath ? `Viewed ${imgPath}` : 'Viewed image' });
                }
            } else if (iType === 'collabAgentToolCall') {
                const toolName = asString(item.tool) || 'spawn_agent';
                if (!isCompleted) {
                    emit({ type: 'toolCall', id: itemId, tool: toolName, args: { prompt: asString(item.prompt) } });
                } else {
                    emit({
                        type: 'toolResult',
                        id: itemId,
                        output: asString(item.status) || 'completed',
                        isError: asString(item.status) === 'failed',
                    });
                }
            } else if (iType === 'contextCompaction' && isCompleted) {
                emit({ type: 'toolCall', id: itemId, tool: 'compact_context', args: {} });
                emit({ type: 'toolResult', id: itemId, output: 'Compacted Codex thread context' });
            }
            return;
        }

        if (method === 'thread/tokenUsage/updated') {
            const tokenUsage = asRecord(params.tokenUsage);
            const last = asRecord(tokenUsage?.last);
            const total = asRecord(tokenUsage?.total);
            const contextWindow = asNum(tokenUsage?.modelContextWindow);
            if (last) {
                const inputTokens = asNum(last.inputTokens);
                const outputTokens = asNum(last.outputTokens);
                const cachedTokens = asNum(last.cachedInputTokens);
                if (inputTokens > 0 || outputTokens > 0) {
                    emit({
                        type: 'usage',
                        scope: 'context',
                        inputTokens,
                        outputTokens,
                        ...(cachedTokens > 0 ? { cachedTokens } : {}),
                        ...(contextWindow >= 1024 ? { contextWindow } : {}),
                    });
                }
            }
            if (total) {
                const current = codexTokenTotals(total);
                const previous = active.previousUsage;
                // Older servers may omit the resume replay. The first request's
                // `last` excludes earlier turns; later snapshots use total deltas.
                const latest = last ? codexTokenTotals(last) : undefined;
                for (const key of ['inputTokens', 'outputTokens', 'cachedTokens'] as const) {
                    const delta = previous && current[key] >= previous[key]
                        ? current[key] - previous[key]
                        : (latest?.[key] ?? 0);
                    active.billingUsage[key] += delta;
                }
                active.previousUsage = current;
                const threadId = asString(params.threadId);
                if (threadId) this.threadUsage.set(threadId, current);
                const { inputTokens, outputTokens, cachedTokens } = active.billingUsage;
                if (inputTokens > 0 || outputTokens > 0) {
                    emit({
                        type: 'usage',
                        scope: 'billing',
                        inputTokens,
                        outputTokens,
                        ...(cachedTokens > 0 ? { cachedTokens } : {}),
                        ...(contextWindow >= 1024 ? { contextWindow } : {}),
                    });
                }
            }
            return;
        }

        if (method === 'thread/goal/updated') {
            const goal = asRecord(params.goal);
            const objective = asString(goal?.objective);
            if (objective) {
                const status = asString(goal?.status) === 'paused' ? 'paused' : 'active';
                active.callbacks.onGoalUpdate?.({ objective, status });
                emit({ type: 'goal', objective, status });
            }
            return;
        }

        if (method === 'thread/goal/cleared') {
            active.callbacks.onGoalUpdate?.(null);
            emit({ type: 'goal', status: 'cleared' });
            return;
        }

        if (method === 'error') {
            const errObj = asRecord(params.error);
            const message = asString(errObj?.message) || asString(params.message) || 'Codex app-server error.';
            if (params.willRetry === true) {
                emit({ type: 'retry', message });
            } else {
                emit({ type: 'error', message });
            }
            return;
        }

        if (method === 'turn/completed') {
            const turn = asRecord(params.turn);
            const incomingTurnId = asString(turn?.id);
            if (incomingTurnId && active.turnId && incomingTurnId !== active.turnId) {
                return;
            }
            const turnId = incomingTurnId || active.turnId || '';
            const status = asString(turn?.status);
            const trackedEntry = [...this.threads.entries()].find(([, v]) => v === active);
            const nativeThreadId = trackedEntry?.[0] || asString(params.threadId) || '';
            if (status === 'failed') {
                const errObj = asRecord(turn?.error);
                emit({ type: 'error', message: asString(errObj?.message) || 'Codex turn failed.' });
            }
            emit({ type: 'turnFinished' });
            if (!active.settled) {
                active.settled = true;
                if (nativeThreadId) this.threads.delete(nativeThreadId);
                if (active.abortRequested) {
                    active.rejectDone?.(new DOMException('Aborted', 'AbortError'));
                } else {
                    active.resolveDone?.({
                        exitCode: status === 'failed' ? 1 : 0,
                        stderr: this.stderr.trim(),
                        nativeSessionId: nativeThreadId || undefined,
                    });
                }
            }
            if (!active.abortRequested && status !== 'failed' && status !== 'interrupted' && active.promptSuggestions && nativeThreadId && turnId) {
                void this.samplePromptSuggestion(nativeThreadId, turnId, active.callbacks);
            }
        }
    }

    private async samplePromptSuggestion(
        nativeThreadId: string,
        nativeTurnId: string,
        callbacks: CliSessionCallbacks,
    ): Promise<void> {
        try {
            const res = await this.request('thread/sample', {
                threadId: nativeThreadId,
                expectedTurnId: nativeTurnId,
                prompt: PROMPT_SUGGESTION_INSTRUCTION,
                effort: 'low',
            }, 12_000);
            const suggestion = normalizePromptSuggestionText(asString(asRecord(res)?.text));
            if (suggestion) {
                callbacks.onPromptSuggestion?.(suggestion);
                callbacks.onEvent({ type: 'promptSuggestion', text: suggestion });
            }
        } catch {
            // Best effort: older Codex lacks thread/sample, or user already sent another turn.
        }
    }

    private async ensureThreadLoaded(req: {
        nativeSessionId?: string;
        cwd: string;
        model?: string;
        reasoningSummary?: 'detailed' | 'concise' | 'none';
        mcpBridge?: CliTurnRequest['mcpBridge'];
        codexConfigOverrides?: string[];
    }): Promise<{ threadId: string; model?: string }> {
        const cwdIdentity = pathIdentity(req.cwd);
        const bridgeKey = req.mcpBridge ? `${req.mcpBridge.url}|${req.mcpBridge.token}` : '';
        const config: Record<string, unknown> = {
            'tools.update_plan.enabled': true,
            'features.default_mode_request_user_input': true,
            model_reasoning_summary: req.reasoningSummary ?? 'detailed',
            mcp_optional_startup_grace_ms: 10_000,
        };
        if (req.mcpBridge) {
            config.mcp_servers = {
                xratu: {
                    url: req.mcpBridge.url,
                    tool_timeout_sec: Math.max(10, Math.round(req.mcpBridge.timeoutMs / 1000)),
                    http_headers: { Authorization: `Bearer ${req.mcpBridge.token}` },
                },
            };
        }

        const extractModel = (res: unknown): string | undefined => {
            const rec = asRecord(res);
            const thread = asRecord(rec?.thread);
            return asString(rec?.model) || asString(thread?.model) || undefined;
        };

        const existingId = req.nativeSessionId?.trim();
        if (existingId) {
            const cached = this.loadedThreads.get(existingId);
            if (cached && cached.cwdIdentity === cwdIdentity && cached.bridgeKey === bridgeKey) {
                return { threadId: existingId, model: cached.model };
            }
            try {
                const res = await this.request('thread/resume', {
                    threadId: existingId,
                    excludeTurns: true,
                    ...(req.cwd ? { cwd: req.cwd } : {}),
                    ...(req.model ? { model: req.model } : {}),
                    config,
                }, 20_000);
                const id = asString(asRecord(asRecord(res)?.thread)?.id) || existingId;
                const model = extractModel(res) ?? cached?.model;
                this.loadedThreads.set(id, { cwdIdentity, bridgeKey, model });
                return { threadId: id, model };
            } catch (err) {
                const msg = err instanceof Error ? err.message : '';
                if (/archived/i.test(msg)) {
                    await this.request('thread/unarchive', { threadId: existingId }, 10_000).catch(() => undefined);
                    const res = await this.request('thread/resume', {
                        threadId: existingId,
                        excludeTurns: true,
                        ...(req.cwd ? { cwd: req.cwd } : {}),
                        ...(req.model ? { model: req.model } : {}),
                        config,
                    }, 20_000);
                    const id = asString(asRecord(asRecord(res)?.thread)?.id) || existingId;
                    const model = extractModel(res) ?? cached?.model;
                    this.loadedThreads.set(id, { cwdIdentity, bridgeKey, model });
                    return { threadId: id, model };
                }
                // Fall back to starting a fresh thread if resume fails on stale ID.
            }
        }

        const res = await this.request('thread/start', {
            cwd: req.cwd,
            ...(req.model ? { model: req.model } : {}),
            config,
        }, 20_000);
        const threadId = asString(asRecord(asRecord(res)?.thread)?.id);
        if (!threadId) throw new Error('Codex app-server thread/start returned no thread id.');
        const model = extractModel(res);
        this.loadedThreads.set(threadId, { cwdIdentity, bridgeKey, model });
        this.threadUsage.set(threadId, { inputTokens: 0, outputTokens: 0, cachedTokens: 0 });
        return { threadId, model };
    }

    private mapTurnPolicy(mode: ExecutionMode): {
        approvalPolicy: unknown;
        approvalsReviewer: 'user' | 'auto_review';
        sandboxPolicy: Record<string, unknown>;
        collaborationMode: 'default' | 'plan';
    } {
        if (mode === 'plan') {
            return {
                // Disable native permission escalation in Plan mode while preserving read-only sandboxing.
                approvalPolicy: {
                    granular: {
                        mcp_elicitations: true,
                        request_permissions: false,
                        rules: false,
                        sandbox_approval: false,
                        skill_approval: false,
                    },
                },
                approvalsReviewer: 'user',
                sandboxPolicy: { type: 'readOnly' },
                collaborationMode: 'plan',
            };
        }
        if (mode === 'full') {
            return {
                approvalPolicy: {
                    granular: {
                        mcp_elicitations: true,
                        request_permissions: false,
                        rules: false,
                        sandbox_approval: false,
                        skill_approval: false,
                    },
                },
                approvalsReviewer: 'user',
                sandboxPolicy: { type: 'dangerFullAccess' },
                collaborationMode: 'default',
            };
        }
        if (mode === 'auto') {
            return {
                approvalPolicy: 'on-request',
                approvalsReviewer: 'auto_review',
                sandboxPolicy: { type: 'workspaceWrite', networkAccess: true },
                collaborationMode: 'default',
            };
        }
        if (mode === 'auto-edit') {
            return {
                approvalPolicy: 'on-request',
                approvalsReviewer: 'user',
                sandboxPolicy: { type: 'workspaceWrite', networkAccess: true },
                collaborationMode: 'default',
            };
        }
        // 'ask'
        return {
            approvalPolicy: 'untrusted',
            approvalsReviewer: 'user',
            sandboxPolicy: { type: 'workspaceWrite', networkAccess: true },
            collaborationMode: 'default',
        };
    }

    async startTurn(req: CliTurnRequest, callbacks: CliSessionCallbacks): Promise<CliTurnHandle> {
        if (req.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        await this.ensureReady();
        if (req.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        const cleanModel = req.model?.trim() && req.model.trim().toLowerCase() !== 'default'
            ? req.model.trim()
            : undefined;
        const effort = req.reasoningEffort?.trim().toLowerCase();
        const validEffort = effort && effort !== 'default' && effort !== 'auto' && effort !== 'none'
            ? effort
            : undefined;
        const reasoningSummary: 'detailed' | 'none' = effort === 'none' ? 'none' : 'detailed';
        const loaded = await this.ensureThreadLoaded({
            nativeSessionId: req.nativeSessionId,
            cwd: req.cwd,
            model: cleanModel,
            reasoningSummary,
            mcpBridge: req.mcpBridge,
            codexConfigOverrides: req.codexConfigOverrides,
        });
        const nativeThreadId = loaded.threadId;
        if (req.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }

        callbacks.onEvent({ type: 'session', nativeSessionId: nativeThreadId });
        if (req.threadTitle?.trim()) {
            void this.setThreadName(nativeThreadId, req.threadTitle.trim()).catch(() => undefined);
        }

        const active: ActiveThreadCallbacks = {
            callbacks,
            mode: req.mode,
            promptSuggestions: req.promptSuggestions !== false,
            sawAgentDelta: new Set(),
            sawReasoningDelta: new Set(),
            sawPlanDelta: new Set(),
            fileDiffsByItem: new Map(),
            settled: false,
            abortRequested: false,
            previousUsage: this.threadUsage.get(nativeThreadId),
            billingUsage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
        };
        const done = new Promise<{ exitCode: number | null; stderr: string; nativeSessionId?: string }>((resolve, reject) => {
            active.resolveDone = resolve;
            active.rejectDone = reject;
        });
        // Prevent unhandled rejection if app-server exits before turn/start returns a handle.
        void done.catch(() => undefined);
        this.threads.set(nativeThreadId, active);

        const inputItems: Array<Record<string, unknown>> = [{ type: 'text', text: req.prompt }];
        for (const imgPath of req.imagePaths ?? []) {
            if (!imgPath.trim()) continue;
            try {
                const buf = await readFile(imgPath);
                const mime = imageMimeFromPath(imgPath);
                inputItems.push({ type: 'image', url: `data:${mime};base64,${buf.toString('base64')}` });
            } catch {
                // Ignore unreadable attachment
            }
        }
        if (req.signal.aborted) {
            this.threads.delete(nativeThreadId);
            active.settled = true;
            throw new DOMException('Aborted', 'AbortError');
        }

        const policy = this.mapTurnPolicy(req.mode);
        const effectiveCollabModel = cleanModel || loaded.model;
        const turnParams: Record<string, unknown> = {
            threadId: nativeThreadId,
            cwd: req.cwd,
            input: inputItems,
            approvalPolicy: policy.approvalPolicy,
            approvalsReviewer: policy.approvalsReviewer,
            sandboxPolicy: policy.sandboxPolicy,
            summary: reasoningSummary,
            ...(cleanModel ? { model: cleanModel } : {}),
            ...(validEffort ? { effort: validEffort } : {}),
            ...(req.serviceTier !== undefined ? { serviceTier: req.serviceTier === 'standard' ? null : req.serviceTier } : {}),
            ...(effectiveCollabModel
                ? {
                    collaborationMode: {
                        mode: policy.collaborationMode,
                        settings: {
                            model: effectiveCollabModel,
                            ...(validEffort ? { reasoning_effort: validEffort } : {}),
                        },
                    },
                }
                : {}),
            ...(req.additionalContext?.trim()
                ? {
                    additionalContext: {
                        xratu_context: { kind: 'application', value: req.additionalContext.trim().slice(0, 4000) },
                    },
                }
                : {}),
        };

        let abortGraceTimer: NodeJS.Timeout | undefined;
        const interrupt = async () => {
            if (active.settled) return;
            if (!active.turnId) {
                active.abortRequested = true;
                return;
            }
            try {
                await this.request('turn/interrupt', {
                    threadId: nativeThreadId,
                    turnId: active.turnId,
                }, 8_000);
            } catch {
                // Ignore if already ended
            }
            void this.request('thread/backgroundTerminals/terminate', { threadId: nativeThreadId }, 4_000).catch(() => undefined);
        };

        const onAbort = () => {
            active.abortRequested = true;
            if (active.turnId) {
                void interrupt();
            }
            if (!abortGraceTimer) {
                abortGraceTimer = setTimeout(() => {
                    if (!active.settled) {
                        active.settled = true;
                        this.threads.delete(nativeThreadId);
                        active.rejectDone?.(new DOMException('Aborted', 'AbortError'));
                    }
                }, 5_000);
                abortGraceTimer.unref();
            }
        };
        req.signal.addEventListener('abort', onAbort, { once: true });

        try {
            const startRes = await this.request('turn/start', turnParams, 20_000);
            const turnId = asString(asRecord(asRecord(startRes)?.turn)?.id) || asString(asRecord(startRes)?.turnId);
            if (turnId) active.turnId = turnId;
            if (active.abortRequested && !active.settled) {
                void interrupt();
            }
        } catch (err) {
            clearTimeout(abortGraceTimer);
            req.signal.removeEventListener('abort', onAbort);
            this.threads.delete(nativeThreadId);
            active.settled = true;
            throw err;
        }

        const cleanDone = done.finally(() => {
            clearTimeout(abortGraceTimer);
            req.signal.removeEventListener('abort', onAbort);
        });

        return {
            steer: async (text: string) => {
                if (active.settled || !active.turnId) return false;
                try {
                    await this.request('turn/steer', {
                        threadId: nativeThreadId,
                        expectedTurnId: active.turnId,
                        input: [{ type: 'text', text }],
                    }, 10_000);
                    return true;
                } catch {
                    return false;
                }
            },
            interrupt,
            updateLiveOptions: async (opts: CliLiveOptionsUpdate) => {
                // Codex app-server cannot enforce a live permission/mode transition on an active turn.
                if (opts.mode) return false;
                if (!opts.serviceTier) return false;
                try {
                    await this.request('thread/settings/update', {
                        threadId: nativeThreadId,
                        serviceTier: opts.serviceTier === 'standard' ? null : opts.serviceTier,
                    }, 8_000);
                    return true;
                } catch {
                    return false;
                }
            },
            done: cleanDone,
        };
    }

    async probe(cwd?: string): Promise<CliEngineProbeResult> {
        await this.ensureReady(12_000);
        const [accountRes, modelsRes, rateLimitsRes] = await Promise.all([
            this.request('account/read', {}, 6_000).catch(() => undefined),
            this.request('model/list', { limit: 100 }, 8_000).catch(() => undefined),
            this.request('account/rateLimits/read', {}, 6_000).catch(() => undefined),
        ]);
        const account = asRecord(asRecord(accountRes)?.account) ?? asRecord(accountRes);
        const accountEmail = asString(account?.email) || undefined;
        const accountPlan = asString(account?.planType ?? account?.plan_type ?? account?.type) || undefined;
        const models = modelsRes ? parseCodexModelList(modelsRes) : undefined;
        const quota = rateLimitsRes ? parseCodexRateLimits(rateLimitsRes) : undefined;
        if (quota) {
            if (accountEmail && !quota.accountEmail) quota.accountEmail = accountEmail;
            if (accountPlan && !quota.plan) quota.plan = accountPlan;
        }
        const slashCommands: CliSlashCommandInfo[] = [...CODEX_BUILTIN_SLASH_COMMANDS];
        if (cwd) {
            const skillsRes = await this.request('skills/list', { cwds: [cwd], forceReload: false }, 5_000).catch(() => undefined);
            const rawSkills = Array.isArray(asRecord(skillsRes)?.skills) ? (asRecord(skillsRes)?.skills as unknown[]) : [];
            for (const s of rawSkills) {
                const rec = asRecord(s);
                const name = asString(rec?.name);
                if (name && !slashCommands.some((c) => c.name === name)) {
                    slashCommands.push({ name, description: asString(rec?.description) || undefined });
                }
            }
        }
        const verMatch = this.userAgent.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
        return {
            ...(verMatch ? { version: `codex-cli ${verMatch[1]}` } : {}),
            ...(models && models.length > 1 ? { models } : {}),
            slashCommands,
            ...(accountEmail ? { accountEmail } : {}),
            ...(accountPlan ? { accountPlan } : {}),
            ...(quota ? { quota } : {}),
            capabilities: CLI_ENGINE_CAPABILITIES.codex,
        };
    }

    async refreshQuota(): Promise<CliQuotaSnapshot | undefined> {
        await this.ensureReady(10_000);
        const [accountRes, rateLimitsRes] = await Promise.all([
            this.request('account/read', {}, 6_000).catch(() => undefined),
            this.request('account/rateLimits/read', {}, 8_000).catch(() => undefined),
        ]);
        const quota = rateLimitsRes ? parseCodexRateLimits(rateLimitsRes) : undefined;
        if (!quota) return undefined;
        const account = asRecord(asRecord(accountRes)?.account) ?? asRecord(accountRes);
        const email = asString(account?.email) || undefined;
        const plan = asString(account?.planType ?? account?.plan_type ?? account?.type) || undefined;
        if (email && !quota.accountEmail) quota.accountEmail = email;
        if (plan && !quota.plan) quota.plan = plan;
        this.onGlobalQuota?.(quota);
        return quota;
    }

    async setThreadName(nativeThreadId: string, title: string): Promise<void> {
        await this.ensureReady();
        await this.request('thread/name/set', { threadId: nativeThreadId, name: title.slice(0, 120) }, 6_000);
    }

    async compactThread(nativeThreadId: string, cwd: string): Promise<boolean> {
        await this.ensureReady();
        await this.ensureThreadLoaded({ nativeSessionId: nativeThreadId, cwd });
        await this.request('thread/compact/start', { threadId: nativeThreadId }, 30_000);
        return true;
    }

    async forkThread(nativeThreadId: string, cwd: string, lastTurnId?: string): Promise<string | undefined> {
        await this.ensureReady();
        await this.ensureThreadLoaded({ nativeSessionId: nativeThreadId, cwd });
        const res = await this.request('thread/fork', {
            threadId: nativeThreadId,
            excludeTurns: true,
            ...(lastTurnId ? { lastTurnId } : {}),
        }, 15_000);
        const forkedId = asString(asRecord(asRecord(res)?.thread)?.id);
        if (forkedId) {
            this.loadedThreads.set(forkedId, { cwdIdentity: pathIdentity(cwd), bridgeKey: '' });
        }
        return forkedId || undefined;
    }

    async revertThread(nativeThreadId: string, cwd: string, turns = 1): Promise<boolean> {
        await this.ensureReady();
        await this.ensureThreadLoaded({ nativeSessionId: nativeThreadId, cwd });
        const listRes = await this.request('thread/turns/list', {
            threadId: nativeThreadId,
            sortDirection: 'desc',
            itemsView: 'summary',
            limit: Math.min(100, Math.max(1, turns + 2)),
        }, 10_000);
        const turnEntries = Array.isArray(asRecord(listRes)?.turns) ? (asRecord(listRes)?.turns as unknown[]) : [];
        const target = asRecord(turnEntries[Math.min(turns - 1, turnEntries.length - 1)]);
        const beforeTurnId = asString(target?.id);
        if (!beforeTurnId) return false;
        await this.request('thread/revert', { threadId: nativeThreadId, beforeTurnId }, 15_000);
        return true;
    }

    async injectHistory(nativeThreadId: string, cwd: string, summaryText: string): Promise<boolean> {
        await this.ensureReady();
        await this.ensureThreadLoaded({ nativeSessionId: nativeThreadId, cwd });
        try {
            await this.request('thread/inject_items', {
                threadId: nativeThreadId,
                items: [{ type: 'developerMessage', text: summaryText }],
            }, 10_000);
            return true;
        } catch {
            return false;
        }
    }

    async manageGoal(
        nativeThreadId: string,
        cwd: string,
        action: 'set' | 'pause' | 'resume' | 'clear',
        objective?: string,
    ): Promise<{ objective: string; status: 'active' | 'paused' } | null> {
        await this.ensureReady();
        await this.ensureThreadLoaded({ nativeSessionId: nativeThreadId, cwd });
        if (action === 'clear') {
            await this.request('thread/goal/clear', { threadId: nativeThreadId }, 10_000);
            return null;
        }
        if (action === 'set') {
            const text = (objective ?? '').trim().slice(0, 4000);
            if (!text) return null;
            await this.request('thread/goal/set', { threadId: nativeThreadId, objective: text, status: 'active' }, 10_000);
            return { objective: text, status: 'active' };
        }
        const cur = await this.request('thread/goal/get', { threadId: nativeThreadId }, 8_000).catch(() => undefined);
        const curGoal = asRecord(asRecord(cur)?.goal);
        const currentObj = asString(curGoal?.objective) || (objective ?? '').trim();
        if (!currentObj) return null;
        const nextStatus = action === 'pause' ? 'paused' : 'active';
        await this.request('thread/goal/set', { threadId: nativeThreadId, objective: currentObj, status: nextStatus }, 10_000);
        return { objective: currentObj, status: nextStatus };
    }

    async startReview(
        req: {
            nativeSessionId?: string;
            cwd: string;
            model?: string;
            mcpBridge?: CliTurnRequest['mcpBridge'];
            target?: 'uncommitted' | 'baseBranch' | 'commit' | 'custom';
            ref?: string;
            instructions?: string;
            signal: AbortSignal;
        },
        callbacks: CliSessionCallbacks,
    ): Promise<CliTurnHandle> {
        if (req.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        await this.ensureReady();
        if (req.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        const loaded = await this.ensureThreadLoaded({
            nativeSessionId: req.nativeSessionId,
            cwd: req.cwd,
            model: req.model,
            mcpBridge: req.mcpBridge,
        });
        const nativeThreadId = loaded.threadId;
        if (req.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        callbacks.onEvent({ type: 'session', nativeSessionId: nativeThreadId });
        const active: ActiveThreadCallbacks = {
            callbacks,
            mode: 'plan',
            previousUsage: this.threadUsage.get(loaded.threadId),
            billingUsage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
            promptSuggestions: true,
            sawAgentDelta: new Set(),
            sawReasoningDelta: new Set(),
            sawPlanDelta: new Set(),
            fileDiffsByItem: new Map(),
            settled: false,
            abortRequested: false,
        };
        const done = new Promise<{ exitCode: number | null; stderr: string; nativeSessionId?: string }>((resolve, reject) => {
            active.resolveDone = resolve;
            active.rejectDone = reject;
        });
        void done.catch(() => undefined);
        this.threads.set(nativeThreadId, active);

        const targetSpec = req.target === 'baseBranch' && req.ref
            ? { type: 'baseBranch', branch: req.ref }
            : req.target === 'commit' && req.ref
                ? { type: 'commit', sha: req.ref }
                : req.target === 'custom' && req.instructions
                    ? { type: 'custom', instructions: req.instructions }
                    : { type: 'uncommittedChanges' };

        let abortGraceTimer: NodeJS.Timeout | undefined;
        const interrupt = async () => {
            if (active.settled) return;
            if (!active.turnId) {
                active.abortRequested = true;
                return;
            }
            await this.request('turn/interrupt', {
                threadId: nativeThreadId,
                turnId: active.turnId,
            }, 8_000).catch(() => undefined);
        };
        const onAbort = () => {
            active.abortRequested = true;
            if (active.turnId) {
                void interrupt();
            }
            if (!abortGraceTimer) {
                abortGraceTimer = setTimeout(() => {
                    if (!active.settled) {
                        active.settled = true;
                        this.threads.delete(nativeThreadId);
                        active.rejectDone?.(new DOMException('Aborted', 'AbortError'));
                    }
                }, 5_000);
                abortGraceTimer.unref();
            }
        };
        req.signal.addEventListener('abort', onAbort, { once: true });

        try {
            const res = await this.request('review/start', {
                threadId: nativeThreadId,
                delivery: 'inline',
                target: targetSpec,
            }, 20_000);
            const turnId = asString(asRecord(asRecord(res)?.turn)?.id) || asString(asRecord(res)?.turnId);
            if (turnId) active.turnId = turnId;
            if (active.abortRequested && !active.settled) {
                void interrupt();
            }
        } catch (err) {
            clearTimeout(abortGraceTimer);
            req.signal.removeEventListener('abort', onAbort);
            this.threads.delete(nativeThreadId);
            active.settled = true;
            throw err;
        }

        return {
            steer: async (text: string) => {
                if (active.settled || !active.turnId) return false;
                try {
                    await this.request('turn/steer', {
                        threadId: nativeThreadId,
                        expectedTurnId: active.turnId,
                        input: [{ type: 'text', text }],
                    }, 10_000);
                    return true;
                } catch {
                    return false;
                }
            },
            interrupt,
            done: done.finally(() => {
                clearTimeout(abortGraceTimer);
                req.signal.removeEventListener('abort', onAbort);
            }),
        };
    }

    async consumeResetCredit(): Promise<'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed'> {
        await this.ensureReady();
        const res = await this.request('account/rateLimitResetCredit/consume', {
            idempotencyKey: randomUUID(),
        }, 20_000);
        const rec = asRecord(res);
        const raw = asString(rec?.outcome);
        const outcome: 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed' =
            raw === 'reset' || raw === 'nothingToReset' || raw === 'noCredit' || raw === 'alreadyRedeemed'
                ? raw
                : 'reset';
        await this.refreshQuota().catch(() => undefined);
        return outcome;
    }

    async dispose(): Promise<void> {
        this.disposed = true;
        const child = this.child;
        this.child = undefined;
        this.readyPromise = undefined;
        this.loadedThreads.clear();
        for (const [id, rpc] of this.pending) {
            clearTimeout(rpc.timer);
            rpc.reject(new Error('Codex app-server disposed'));
            this.pending.delete(id);
        }
        await killTree(child?.pid);
    }
}
