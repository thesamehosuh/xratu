/**
 * Persistent OpenCode v2 (`opencode serve`) HTTP + SSE client.
 *
 * Adapted from ~/Projects/xratu/src/engines/opencode/ (Apache-2.0) and
 * ~/repos/t3code/packages/provider-opencode/src/server/v2/ (MIT; see THIRD_PARTY_NOTICES.txt).
 *
 * Pure Node fetch + SSE (zero external SDK dependency), strict argv spawning,
 * random per-process Basic Auth password, and killTree cleanup.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { killTree } from '../../../packages/engine/src/tooling/processTree';
import { pathIdentity } from '../../../packages/engine/src/tooling/paths';
import type { ExecutionMode } from '../../../packages/engine/src/tooling/toolPolicy';
import type {
    CliQuotaSnapshot,
    CliQuotaWindow,
    CliSlashCommandInfo,
} from '../../shared/orchestration-contracts';
import type { PendingQuestionItem } from '../../shared/thread-contracts';
import { isSupportedOpenCodeVersion, resolveWindowsCliSpawn } from '../cli-engines';
import {
    CLI_ENGINE_CAPABILITIES,
    NonFallbackCliError,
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

const OPENCODE_TOOL_ALIASES: Record<string, string> = {
    shell: 'run_terminal_command',
    bash: 'run_terminal_command',
    read: 'read_file',
    edit: 'edit_file',
    write: 'write_file',
    glob: 'glob_search',
    grep: 'grep_search',
    todowrite: 'update_task_list',
    question: 'ask_user_question',
};

interface OpenCodePermissionRule {
    action: string;
    resource: string;
    effect: 'allow' | 'ask' | 'deny';
}

export function buildOpenCodePermissions(mode: ExecutionMode): OpenCodePermissionRule[] {
    if (mode === 'full') {
        return [{ action: '*', resource: '*', effect: 'allow' }];
    }
    if (mode === 'plan') {
        return [
            { action: '*', resource: '*', effect: 'deny' },
            ...['read', 'glob', 'grep', 'list', 'lsp', 'skill', 'question', 'websearch', 'webfetch'].map((action) => ({
                action,
                resource: '*',
                effect: 'allow' as const,
            })),
            // Xratu's MCP bridge already filters out mutating tools in Plan mode.
            { action: 'xratu_*', resource: '*', effect: 'allow' },
            { action: 'external_directory', resource: '*', effect: 'deny' },
        ];
    }
    const baseAllow = ['read', 'glob', 'grep', 'list', 'lsp', 'skill', 'question', 'xratu_*'];
    if (mode === 'auto-edit' || mode === 'auto') {
        baseAllow.push('edit');
    }
    return [
        { action: '*', resource: '*', effect: 'ask' },
        ...baseAllow.map((action) => ({ action, resource: '*', effect: 'allow' as const })),
        { action: 'shell', resource: '*', effect: 'ask' },
        ...(mode === 'ask' ? [{ action: 'edit', resource: '*', effect: 'ask' as const }] : []),
        { action: 'external_directory', resource: '*', effect: 'ask' },
    ];
}

function normalizeOpenCodeToolName(raw: string): string {
    const key = raw.trim().toLowerCase();
    return OPENCODE_TOOL_ALIASES[key] ?? (raw.trim() || 'tool');
}

export function parseOpenCodeUsageLimits(payload: unknown): CliQuotaSnapshot | undefined {
    const root = asRecord(payload);
    if (!root) return undefined;
    const rawWindows = Array.isArray(root.windows)
        ? root.windows
        : Array.isArray(asRecord(root.data)?.windows)
            ? (asRecord(root.data)?.windows as unknown[])
            : Array.isArray(root.limits)
                ? root.limits
                : [];
    const windows: CliQuotaWindow[] = [];
    for (let i = 0; i < rawWindows.length; i++) {
        const w = asRecord(rawWindows[i]);
        if (!w) continue;
        const rawPct = typeof w.usedPercent === 'number'
            ? w.usedPercent
            : typeof w.used_percent === 'number'
                ? w.used_percent
                : typeof w.utilization === 'number'
                    ? (w.utilization <= 1 ? w.utilization * 100 : w.utilization)
                    : undefined;
        if (rawPct === undefined || !Number.isFinite(rawPct)) continue;
        const id = asString(w.id) || `opencode:w${i}`;
        const label = asString(w.label) || asString(w.name) || 'Usage window';
        const rawKind = asString(w.kind).toLowerCase();
        const kind: CliQuotaWindow['kind'] = rawKind === 'session' || rawKind === 'weekly' || rawKind === 'monthly'
            ? rawKind
            : /5h|session/i.test(label)
                ? 'session'
                : /week|7d/i.test(label)
                    ? 'weekly'
                    : /month|30d/i.test(label)
                        ? 'monthly'
                        : 'other';
        const resetsAt = formatIsoResetTime(w.resetsAt ?? w.resets_at);
        const rawMins = typeof w.windowDurationMins === 'number'
            ? w.windowDurationMins
            : typeof w.window_duration_mins === 'number'
                ? w.window_duration_mins
                : 0;
        const defaultMins = kind === 'session' ? 300 : kind === 'weekly' ? 10_080 : kind === 'monthly' ? 43_200 : 0;
        const durationMins = rawMins > 0 ? Math.round(rawMins) : defaultMins;
        windows.push({
            id,
            kind,
            label,
            usedPercent: Math.max(0, Math.min(100, Math.round(rawPct))),
            ...(resetsAt ? { resetsAt } : {}),
            ...(durationMins > 0 ? { windowDurationMins: durationMins } : {}),
        });
    }
    const plan = asString(root.plan ?? asRecord(root.data)?.plan) || undefined;
    if (windows.length === 0 && !plan) return undefined;
    return {
        checkedAt: Date.now(),
        windows,
        ...(plan ? { plan } : {}),
    };
}

interface ActiveOpenCodeSession {
    callbacks: CliSessionCallbacks;
    promptSuggestions: boolean;
    sawTextDelta: boolean;
    sawReasoningDelta: boolean;
    needNewReasoningBlock: boolean;
    toolNames: Map<string, string>;
    ignoredToolIds: Set<string>;
    settled: boolean;
    aborted: boolean;
    currentModel?: string;
    childSessionIds: Set<string>;
    seenRequests: Set<string>;
    resolveDone?: (res: { exitCode: number | null; stderr: string; nativeSessionId?: string }) => void;
    rejectDone?: (err: Error) => void;
}

export class OpenCodeServerClient {
    private child?: ChildProcess;
    private readyPromise?: Promise<{ baseUrl: string; headers: Record<string, string> }>;
    private connection?: { baseUrl: string; headers: Record<string, string> };
    private sseAbort?: AbortController;
    private sseRunning = false;
    private sseConnectedPromise?: Promise<void>;
    private resolveSseConnected?: () => void;
    private stderr = '';
    private disposed = false;
    private lastUsedAt = Date.now();
    private readonly sessions = new Map<string, ActiveOpenCodeSession>();
    private readonly childToRootSession = new Map<string, string>();
    private readonly registeredMcp = new Set<string>();
    private onGlobalQuota?: (quota: CliQuotaSnapshot) => void;

    constructor(
        readonly binary: string,
        private readonly env: NodeJS.ProcessEnv = process.env,
        onGlobalQuota?: (quota: CliQuotaSnapshot) => void,
    ) {
        this.onGlobalQuota = onGlobalQuota;
    }

    get isAlive(): boolean {
        return !this.disposed && Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null && this.connection);
    }

    get idleMs(): number {
        return this.sessions.size > 0 ? 0 : Date.now() - this.lastUsedAt;
    }

    private touch(): void {
        this.lastUsedAt = Date.now();
    }

    async ensureReady(timeoutMs = 20_000): Promise<{ baseUrl: string; headers: Record<string, string> }> {
        if (this.disposed) throw new Error('OpenCode server client has been disposed.');
        if (this.connection && this.isAlive) return this.connection;
        if (this.readyPromise) return this.readyPromise;
        this.readyPromise = this.boot(timeoutMs).catch((err) => {
            this.readyPromise = undefined;
            throw err;
        });
        return this.readyPromise;
    }

    private boot(timeoutMs: number): Promise<{ baseUrl: string; headers: Record<string, string> }> {
        return new Promise((resolve, reject) => {
            const password = randomBytes(24).toString('hex');
            const env: NodeJS.ProcessEnv = {
                ...this.env,
                OPENCODE_PASSWORD: password,
                OPENCODE_DISABLE_AUTOUPDATE: 'true',
            };
            delete env.OPENCODE_SERVER_PASSWORD;
            delete env.ELECTRON_RUN_AS_NODE;

            const spec = resolveWindowsCliSpawn(this.binary, ['serve', '--hostname=127.0.0.1', '--port=0']);
            const child = spawn(spec.file, spec.args, {
                env,
                detached: process.platform !== 'win32',
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
                windowsVerbatimArguments: spec.windowsVerbatimArguments,
            });
            this.child = child;
            this.stderr = '';
            this.registeredMcp.clear();

            let combined = '';
            let settled = false;
            const timer = setTimeout(() => {
                fail(new Error('OpenCode server startup timed out.'));
            }, timeoutMs);
            timer.unref();

            const fail = (err: Error, shouldKill = true) => {
                clearTimeout(timer);
                if (!settled) {
                    settled = true;
                    reject(err);
                }
                if (shouldKill) void killTree(child.pid);
            };

            let verifying = false;
            const onOutput = (chunk: Buffer) => {
                const text = chunk.toString('utf8');
                if (this.stderr.length < 16_000) this.stderr += text;
                combined = (combined + text).slice(-8192);
                const match = combined.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/i)
                    ?? combined.match(/(http:\/\/127\.0\.0\.1:\d+)/);
                if (!match?.[1] || settled || verifying) return;
                verifying = true;
                const baseUrl = match[1].replace(/\/+$/, '');
                const headers = {
                    Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
                };
                void (async () => {
                    try {
                        // Verify OpenCode v2 authentication is actually enforced (v1 ignores OPENCODE_PASSWORD
                        // and leaves an unauthenticated loopback server open).
                        const unauthRes = await fetch(`${baseUrl}/api/info`, {
                            signal: AbortSignal.timeout(4_000),
                        }).catch(() => undefined);
                        if (unauthRes && unauthRes.ok) {
                            fail(new NonFallbackCliError(
                                'unsupported_version',
                                'OpenCode server accepted unauthenticated requests (v1 binary detected). OpenCode v2+ is required.',
                            ));
                            return;
                        }
                        const authRes = await fetch(`${baseUrl}/api/info`, {
                            headers,
                            signal: AbortSignal.timeout(4_000),
                        });
                        if (authRes.ok) {
                            const info = await authRes.json().catch(() => ({})) as { version?: string };
                            if (typeof info?.version === 'string' && info.version.trim() && !isSupportedOpenCodeVersion(info.version)) {
                                fail(new NonFallbackCliError(
                                    'unsupported_version',
                                    `OpenCode v2+ is required (found ${info.version}). Install the managed OpenCode v2 runtime in Settings → Engines.`,
                                ));
                                return;
                            }
                        }
                        if (settled || this.disposed) return;
                        settled = true;
                        clearTimeout(timer);
                        this.connection = { baseUrl, headers };
                        this.touch();
                        this.startSseLoop(baseUrl, headers);
                        resolve(this.connection);
                    } catch (err) {
                        fail(err instanceof Error ? err : new Error(String(err)));
                    }
                })();
            };

            child.stdout?.on('data', onOutput);
            child.stderr?.on('data', onOutput);
            child.on('error', (err) => fail(err));
            child.on('close', (code) => {
                this.sseAbort?.abort();
                this.sseRunning = false;
                if (this.child === child) {
                    this.child = undefined;
                    this.connection = undefined;
                    this.readyPromise = undefined;
                }
                const err = new Error(`OpenCode server exited (${code ?? 'null'}): ${this.stderr.trim().slice(0, 300)}`);
                for (const [sid, active] of this.sessions) {
                    if (!active.settled) {
                        active.settled = true;
                        active.rejectDone?.(err);
                    }
                    this.sessions.delete(sid);
                }
                fail(err, false);
            });
        });
    }

    private async api<T = unknown>(
        method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
        route: string,
        opts?: { query?: Record<string, string | undefined>; body?: unknown; signal?: AbortSignal; timeoutMs?: number },
    ): Promise<T> {
        const conn = await this.ensureReady();
        this.touch();
        const url = new URL(`${conn.baseUrl}${route}`);
        for (const [k, v] of Object.entries(opts?.query ?? {})) {
            if (v !== undefined && v !== '') url.searchParams.set(k, v);
        }
        const timeoutSignal = AbortSignal.timeout(opts?.timeoutMs ?? 20_000);
        const signal = opts?.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
        const headers: Record<string, string> = {
            ...conn.headers,
            ...(opts?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        };
        const res = await fetch(url, {
            method,
            headers,
            ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
            signal,
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`OpenCode HTTP ${res.status} on ${method} ${route}: ${text.slice(0, 300)}`);
        }
        if (res.status === 204) return undefined as T;
        const ct = res.headers.get('content-type') ?? '';
        if (!ct.includes('application/json')) return undefined as T;
        return (await res.json()) as T;
    }

    private startSseLoop(baseUrl: string, headers: Record<string, string>): void {
        if (this.sseRunning || this.disposed) return;
        this.sseRunning = true;
        this.sseAbort = new AbortController();
        this.sseConnectedPromise = new Promise<void>((resolve) => {
            this.resolveSseConnected = resolve;
        });
        const signal = this.sseAbort.signal;

        void (async () => {
            let attempt = 0;
            let connectedOnce = false;
            while (!signal.aborted && !this.disposed && this.connection?.baseUrl === baseUrl) {
                try {
                    const res = await fetch(`${baseUrl}/api/event`, {
                        headers: { ...headers, Accept: 'text/event-stream' },
                        signal,
                    });
                    if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
                    const wasReconnect = connectedOnce;
                    connectedOnce = true;
                    attempt = 0;
                    this.resolveSseConnected?.();
                    if (wasReconnect && this.sessions.size > 0) {
                        void this.reconcileActiveSessions();
                    }
                    const reader = res.body.getReader();
                    const decoder = new TextDecoder();
                    let buffer = '';
                    try {
                        while (!signal.aborted) {
                            const chunk = await reader.read();
                            if (chunk.done) break;
                            buffer += decoder.decode(chunk.value, { stream: true });
                            if (buffer.length > 4 * 1024 * 1024) buffer = buffer.slice(-1024 * 1024);
                            let boundary: RegExpExecArray | null;
                            while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
                                const frame = buffer.slice(0, boundary.index);
                                buffer = buffer.slice(boundary.index + boundary[0].length);
                                const dataText = frame
                                    .split(/\r?\n/)
                                    .filter((l) => l.startsWith('data:'))
                                    .map((l) => l.slice(5).trimStart())
                                    .join('\n');
                                if (!dataText) continue;
                                try {
                                    const parsed = asRecord(JSON.parse(dataText));
                                    if (parsed && typeof parsed.type === 'string') {
                                        this.handleSseEvent(parsed.type, asRecord(parsed.data) ?? asRecord(parsed.properties) ?? parsed);
                                    }
                                } catch {
                                    // Ignore malformed frame
                                }
                            }
                        }
                    } finally {
                        await reader.cancel().catch(() => undefined);
                        reader.releaseLock();
                    }
                    // Stream ended cleanly while turns may still be tracked; reconcile before next reconnect.
                    if (!signal.aborted && !this.disposed && this.sessions.size > 0) {
                        void this.reconcileActiveSessions();
                    }
                } catch {
                    if (signal.aborted || this.disposed) break;
                    attempt++;
                    if (attempt > 5) {
                        void this.reconcileActiveSessions();
                        break;
                    }
                    await new Promise((r) => setTimeout(r, Math.min(2500, attempt * 400)));
                }
            }
            this.resolveSseConnected?.();
            this.sseRunning = false;
        })();
    }

    private async reconcileActiveSessions(): Promise<void> {
        for (const [sid, active] of [...this.sessions.entries()]) {
            if (active.settled) continue;
            try {
                const raw = await this.api<unknown>('GET', `/api/session/${encodeURIComponent(sid)}`, { timeoutMs: 5_000 });
                const rec = asRecord(asRecord(raw)?.data) ?? asRecord(raw);
                const status = asString(rec?.status ?? asRecord(rec?.execution)?.status).toLowerCase();
                if (status === 'idle' || status === 'completed' || status === 'succeeded' || status === 'done' || status === 'failed' || status === 'error' || status === 'interrupted') {
                    if (!active.settled) {
                        active.settled = true;
                        this.cleanupSessionTracking(sid, active);
                        if (active.aborted) {
                            active.rejectDone?.(new DOMException('Aborted', 'AbortError'));
                        } else {
                            if (status === 'failed' || status === 'error') {
                                const errMsg = asString(asRecord(rec?.error)?.message) || 'OpenCode execution failed.';
                                active.callbacks.onEvent({ type: 'error', message: errMsg });
                            }
                            active.callbacks.onEvent({ type: 'turnFinished' });
                            active.resolveDone?.({
                                exitCode: status === 'failed' || status === 'error' ? 1 : 0,
                                stderr: this.stderr.trim(),
                                nativeSessionId: sid,
                            });
                        }
                    }
                }
            } catch {
                // Ignore transient status fetch failure during reconnect
            }
        }
    }

    private cleanupSessionTracking(rootSessionId: string, active: ActiveOpenCodeSession): void {
        this.sessions.delete(rootSessionId);
        for (const childId of active.childSessionIds) {
            this.childToRootSession.delete(childId);
        }
        active.childSessionIds.clear();
    }

    private registerChildSession(childId: string, parentId: string): ActiveOpenCodeSession | undefined {
        const rootId = this.sessions.has(parentId) ? parentId : this.childToRootSession.get(parentId);
        if (!rootId) return undefined;
        const active = this.sessions.get(rootId);
        if (!active) return undefined;
        this.childToRootSession.set(childId, rootId);
        active.childSessionIds.add(childId);
        return active;
    }

    private findActiveSession(data: Record<string, unknown>): {
        sessionID: string;
        rootSessionID: string;
        isChild: boolean;
        active: ActiveOpenCodeSession;
    } | undefined {
        const sid = asString(data.sessionID)
            || asString(data.session_id)
            || asString(asRecord(data.form)?.sessionID)
            || asString(asRecord(data.session)?.id)
            || asString(asRecord(data.info)?.sessionID);
        if (!sid) return undefined;
        if (this.sessions.has(sid)) {
            return { sessionID: sid, rootSessionID: sid, isChild: false, active: this.sessions.get(sid)! };
        }
        const parentId = asString(data.parentID)
            || asString(data.parentSessionID)
            || asString(asRecord(data.session)?.parentID)
            || asString(asRecord(data.info)?.parentID);
        if (parentId) {
            const registered = this.registerChildSession(sid, parentId);
            const rootId = this.childToRootSession.get(sid);
            if (registered && rootId) {
                return { sessionID: sid, rootSessionID: rootId, isChild: true, active: registered };
            }
        }
        const mappedRoot = this.childToRootSession.get(sid);
        if (mappedRoot && this.sessions.has(mappedRoot)) {
            return { sessionID: sid, rootSessionID: mappedRoot, isChild: true, active: this.sessions.get(mappedRoot)! };
        }
        return undefined;
    }

    private handleSseEvent(type: string, data: Record<string, unknown>): void {
        const match = this.findActiveSession(data);
        if (!match && (type === 'permission.asked' || type === 'form.created') && this.sessions.size > 0) {
            // Native OpenCode child sessions may emit permission.asked/form.created before we observed
            // a parentID event; lazily look up the child's parentID so child approvals are never dropped.
            const sid = asString(data.sessionID)
                || asString(data.session_id)
                || asString(asRecord(data.form)?.sessionID);
            if (sid) {
                void this.resolveAndReplayChildInteractiveEvent(type, sid, data);
            }
            return;
        }
        if (!match) return;
        const { sessionID, rootSessionID, isChild, active } = match;
        const emit = active.callbacks.onEvent;

        if (isChild) {
            // Only forward interactive permission/form prompts from native children; never let
            // a child's completion settle the parent's root turn.
            if (type === 'permission.asked') {
                const reqId = asString(data.id) || asString(data.requestID);
                if (!reqId || active.seenRequests.has(`perm:${reqId}`)) return;
                active.seenRequests.add(`perm:${reqId}`);
                void this.handlePermissionAsked(sessionID, reqId, data, active);
            } else if (type === 'form.created') {
                const formObj = asRecord(data.form) ?? data;
                const formId = asString(formObj.id) || asString(data.formID);
                if (!formId || active.seenRequests.has(`form:${formId}`)) return;
                active.seenRequests.add(`form:${formId}`);
                void this.handleFormCreated(sessionID, formId, formObj, active);
            }
            return;
        }

        if (type === 'session.execution.started') {
            emit({ type: 'turnStarted' });
            return;
        }

        if (type === 'session.text.started') {
            active.sawTextDelta = false;
            return;
        }

        if (type === 'session.text.delta') {
            const delta = asString(data.delta) || asString(data.text);
            if (delta) {
                active.sawTextDelta = true;
                emit({ type: 'text', text: delta, fromDelta: true });
            }
            return;
        }

        if (type === 'session.text.ended') {
            const full = asString(data.text);
            if (full && !active.sawTextDelta) {
                emit({ type: 'text', text: full, segment: true });
            }
            active.sawTextDelta = false;
            return;
        }

        if (type === 'session.reasoning.started') {
            active.sawReasoningDelta = false;
            active.needNewReasoningBlock = true;
            return;
        }

        if (type === 'session.reasoning.delta') {
            const delta = asString(data.delta) || asString(data.text);
            if (delta) {
                const newBlock = active.needNewReasoningBlock;
                active.needNewReasoningBlock = false;
                active.sawReasoningDelta = true;
                emit({ type: 'thinking', text: delta, fromDelta: true, ...(newBlock ? { newBlock: true } : {}) });
            }
            return;
        }

        if (type === 'session.reasoning.ended') {
            const full = asString(data.text);
            if (full && !active.sawReasoningDelta) {
                const newBlock = active.needNewReasoningBlock;
                active.needNewReasoningBlock = false;
                emit({ type: 'thinking', text: full, ...(newBlock ? { newBlock: true } : {}) });
            }
            active.sawReasoningDelta = false;
            return;
        }

        if (type === 'session.tool.input.started') {
            const id = asString(data.id) || asString(data.callID);
            const rawName = asString(data.name) || asString(data.tool);
            if (!id || !rawName) return;
            if (rawName.trim().toLowerCase() === 'question') {
                active.ignoredToolIds.add(id);
                return;
            }
            const toolName = normalizeOpenCodeToolName(rawName);
            active.toolNames.set(id, toolName);
            emit({ type: 'toolCall', id, tool: toolName, args: {} });
            return;
        }

        if (type === 'session.tool.called') {
            const id = asString(data.callID) || asString(data.id) || `oc-tool-${Date.now()}`;
            if (active.ignoredToolIds.has(id)) return;
            const rawTool = asString(data.tool) || asString(data.name) || active.toolNames.get(id) || 'tool';
            if (rawTool.trim().toLowerCase() === 'question') {
                active.ignoredToolIds.add(id);
                return;
            }
            const toolName = normalizeOpenCodeToolName(rawTool);
            active.toolNames.set(id, toolName);
            let input = asRecord(data.input) ?? asRecord(data.args) ?? {};
            if (toolName === 'update_task_list') {
                const rawList = Array.isArray(input.todos) ? input.todos : Array.isArray(input.tasks) ? input.tasks : [];
                const tasks = rawList
                    .map((entry) => {
                        const r = asRecord(entry);
                        const label = (asString(r?.content) || asString(r?.label) || asString(r?.task) || asString(r?.title)).trim();
                        if (!label) return null;
                        const st = asString(r?.status).toLowerCase();
                        return {
                            label,
                            status: st === 'completed' || st === 'done'
                                ? 'completed'
                                : st === 'in_progress' || st === 'inprogress'
                                    ? 'in_progress'
                                    : 'pending',
                        };
                    })
                    .filter((item): item is { label: string; status: string } => item !== null);
                if (tasks.length > 0) input = { tasks };
            }
            emit({ type: 'toolCall', id, tool: toolName, args: input });
            return;
        }

        if (type === 'todo.updated') {
            const rawList = Array.isArray(data.todos) ? data.todos : [];
            const tasks = rawList
                .map((entry) => {
                    const r = asRecord(entry);
                    const label = (asString(r?.content) || asString(r?.label) || asString(r?.task) || asString(r?.title)).trim();
                    if (!label) return null;
                    const st = asString(r?.status).toLowerCase();
                    return {
                        label,
                        status: st === 'completed' || st === 'done'
                            ? 'completed'
                            : st === 'in_progress' || st === 'inprogress'
                                ? 'in_progress'
                                : 'pending',
                    };
                })
                .filter((item): item is { label: string; status: string } => item !== null);
            if (tasks.length > 0) {
                const id = `oc-todo-${Date.now()}`;
                emit({ type: 'toolCall', id, tool: 'update_task_list', args: { tasks } });
                emit({ type: 'toolResult', id, output: `Updated ${tasks.length} tasks` });
            }
            return;
        }

        if (type === 'session.tool.progress') {
            const id = asString(data.callID) || asString(data.id);
            const chunk = asString(data.output) || asString(data.chunk) || asString(data.delta);
            if (id && chunk) emit({ type: 'toolOutput', id, output: chunk });
            return;
        }

        if (type === 'session.tool.success' || type === 'session.tool.failed') {
            const id = asString(data.callID) || asString(data.id);
            if (id && active.ignoredToolIds.has(id)) {
                active.ignoredToolIds.delete(id);
                return;
            }
            if (id) active.toolNames.delete(id);
            const contentParts = Array.isArray(data.content)
                ? data.content
                    .map((part) => {
                        const p = asRecord(part);
                        return p?.type === 'text' ? asString(p.text) : '';
                    })
                    .filter(Boolean)
                    .join('\n')
                : '';
            const out = contentParts
                || (typeof data.output === 'string'
                    ? data.output
                    : asString(asRecord(data.error)?.message) || asString(data.error) || (data.output !== undefined ? JSON.stringify(data.output) : ''));
            if (id) {
                emit({ type: 'toolResult', id, output: out, isError: type === 'session.tool.failed' });
            }
            return;
        }

        if (type === 'session.step.ended') {
            const tokens = asRecord(data.tokens) ?? asRecord(asRecord(data.usage)?.tokens);
            if (tokens) {
                const cache = asRecord(tokens.cache);
                const cacheRead = asNum(cache?.read);
                const cacheWrite = asNum(cache?.write);
                const inputTokens = asNum(tokens.input) + cacheRead + cacheWrite;
                const outputTokens = asNum(tokens.output);
                if (inputTokens > 0 || outputTokens > 0) {
                    emit({
                        type: 'usage',
                        scope: 'context',
                        inputTokens,
                        outputTokens,
                        cachedTokens: cacheRead,
                        ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
                    });
                }
            }
            return;
        }

        if (type === 'session.retry.scheduled') {
            const err = asRecord(data.error);
            const errData = asRecord(err?.data);
            const statusCode = typeof errData?.statusCode === 'number' ? errData.statusCode : undefined;
            const rawMsg = asString(errData?.message)
                || asString(err?.message)
                || asString(errData?.responseBody)
                || asString(data.message)
                || asString(data.reason)
                || 'OpenCode retrying...';
            const msg = statusCode && !rawMsg.includes(String(statusCode)) ? `HTTP ${statusCode}: ${rawMsg}` : rawMsg;
            const attempt = typeof data.attempt === 'number' ? data.attempt : undefined;
            emit({ type: 'retry', message: msg, ...(attempt !== undefined ? { attempt } : {}) });
            return;
        }

        if (type === 'session.compaction.ended') {
            const id = `oc-compact-${Date.now()}`;
            emit({ type: 'toolCall', id, tool: 'compact_context', args: {} });
            emit({ type: 'toolResult', id, output: 'Compacted OpenCode session context' });
            return;
        }

        if (type === 'rpc.opencode.goal.changed') {
            const goal = asRecord(data.goal) ?? data;
            const objective = asString(goal.objective);
            if (objective) {
                const status = asString(goal.status) === 'paused' ? 'paused' : 'active';
                active.callbacks.onGoalUpdate?.({ objective, status });
                emit({ type: 'goal', objective, status });
            } else {
                active.callbacks.onGoalUpdate?.(null);
                emit({ type: 'goal', status: 'cleared' });
            }
            return;
        }

        if (type === 'permission.asked') {
            const reqId = asString(data.id) || asString(data.requestID);
            if (!reqId || active.seenRequests.has(`perm:${reqId}`)) return;
            active.seenRequests.add(`perm:${reqId}`);
            void this.handlePermissionAsked(sessionID, reqId, data, active);
            return;
        }

        if (type === 'form.created') {
            const formObj = asRecord(data.form) ?? data;
            const formId = asString(formObj.id) || asString(data.formID);
            if (!formId || active.seenRequests.has(`form:${formId}`)) return;
            active.seenRequests.add(`form:${formId}`);
            void this.handleFormCreated(sessionID, formId, formObj, active);
            return;
        }

        if (type === 'session.execution.succeeded' || type === 'session.execution.failed' || type === 'session.execution.interrupted') {
            if (type === 'session.execution.failed') {
                const err = asRecord(data.error);
                const errData = asRecord(err?.data);
                const statusCode = typeof errData?.statusCode === 'number' ? errData.statusCode : undefined;
                const rawMsg = asString(errData?.message)
                    || asString(err?.message)
                    || asString(errData?.responseBody)
                    || asString(data.message)
                    || 'OpenCode execution failed.';
                const msg = statusCode && !rawMsg.includes(String(statusCode)) ? `HTTP ${statusCode}: ${rawMsg}` : rawMsg;
                emit({ type: 'error', message: msg });
            }
            emit({ type: 'turnFinished' });
            if (!active.settled) {
                active.settled = true;
                this.cleanupSessionTracking(rootSessionID, active);
                if (active.aborted || type === 'session.execution.interrupted') {
                    if (active.aborted) {
                        active.rejectDone?.(new DOMException('Aborted', 'AbortError'));
                    } else {
                        active.resolveDone?.({
                            exitCode: 0,
                            stderr: this.stderr.trim(),
                            nativeSessionId: sessionID,
                        });
                    }
                } else {
                    active.resolveDone?.({
                        exitCode: type === 'session.execution.failed' ? 1 : 0,
                        stderr: this.stderr.trim(),
                        nativeSessionId: sessionID,
                    });
                }
            }
            if (!active.aborted && type === 'session.execution.succeeded' && active.promptSuggestions) {
                void this.samplePromptSuggestion(sessionID, active.callbacks);
            }
        }
    }

    private async resolveAndReplayChildInteractiveEvent(
        type: 'permission.asked' | 'form.created',
        childSessionId: string,
        data: Record<string, unknown>,
    ): Promise<void> {
        try {
            const raw = await this.api<unknown>('GET', `/api/session/${encodeURIComponent(childSessionId)}`, { timeoutMs: 4_000 });
            const rec = asRecord(asRecord(raw)?.data) ?? asRecord(raw);
            const parentId = asString(rec?.parentID ?? rec?.parentSessionID ?? rec?.parent_id);
            if (!parentId) return;
            const active = this.registerChildSession(childSessionId, parentId);
            if (!active || active.settled) return;
            if (type === 'permission.asked') {
                const reqId = asString(data.id) || asString(data.requestID);
                if (!reqId || active.seenRequests.has(`perm:${reqId}`)) return;
                active.seenRequests.add(`perm:${reqId}`);
                void this.handlePermissionAsked(childSessionId, reqId, data, active);
            } else {
                const formObj = asRecord(data.form) ?? data;
                const formId = asString(formObj.id) || asString(data.formID);
                if (!formId || active.seenRequests.has(`form:${formId}`)) return;
                active.seenRequests.add(`form:${formId}`);
                void this.handleFormCreated(childSessionId, formId, formObj, active);
            }
        } catch {
            // Ignore unowned/deleted session
        }
    }

    private async handlePermissionAsked(
        sessionID: string,
        requestID: string,
        data: Record<string, unknown>,
        active: ActiveOpenCodeSession,
    ): Promise<void> {
        try {
            const action = asString(data.action) || 'tool';
            const resources = Array.isArray(data.resources)
                ? data.resources.map((r) => asString(r)).filter(Boolean)
                : [];
            const metadata = asRecord(data.metadata) ?? {};
            const toolName = normalizeOpenCodeToolName(action);
            const args: Record<string, unknown> = {
                ...metadata,
                ...(resources.length > 0 ? { resources, ...(toolName === 'run_terminal_command' ? { command: resources.join(' ') } : { path: resources[0] }) } : {}),
            };
            const decision = await active.callbacks.onApprovalRequest({
                requestId: requestID,
                toolName,
                args,
                sessionKind: toolName,
                suggestedRule: resources[0],
            });
            // Always send 'once' for host-managed approvals so OpenCode never creates durable
            // project-wide grants that survive Xratu's revokeSessionGrant or bleed across threads.
            const replyDecision = decision.approved ? 'once' : 'reject';
            await this.api('POST', `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`, {
                body: {
                    decision: replyDecision,
                    ...(decision.feedback ? { message: decision.feedback } : {}),
                },
            });
        } catch {
            // Permission may have been settled or session aborted
        }
    }

    private async handleFormCreated(
        sessionID: string,
        formID: string,
        data: Record<string, unknown>,
        active: ActiveOpenCodeSession,
    ): Promise<void> {
        try {
            const rawQuestions = Array.isArray(data.fields)
                ? data.fields
                : Array.isArray(data.questions)
                    ? data.questions
                    : [];
            const optionValueByLabel = new Map<string, Map<string, string>>();
            const questions: PendingQuestionItem[] = rawQuestions
                .map((raw, idx) => {
                    const q = asRecord(raw);
                    if (!q) return null;
                    const qType = asString(q.type);
                    if (qType === 'external' || q.hidden === true) return null;
                    const id = asString(q.key) || asString(q.id) || asString(q.name) || `q-${idx + 1}`;
                    const header = asString(q.header) || asString(q.title) || undefined;
                    const text = asString(q.question)
                        || asString(q.description)
                        || asString(q.label)
                        || asString(q.prompt)
                        || header
                        || asString(data.title);
                    if (!text) return null;
                    const rawOpts = Array.isArray(q.options) ? q.options : [];
                    const valueMap = new Map<string, string>();
                    const options = rawOpts
                        .map((optRaw) => {
                            const opt = asRecord(optRaw);
                            const label = typeof optRaw === 'string'
                                ? optRaw
                                : asString(opt?.label) || asString(opt?.value);
                            if (!label) return null;
                            const value = typeof optRaw === 'string'
                                ? optRaw
                                : asString(opt?.value) || label;
                            valueMap.set(label, value);
                            const description = asString(opt?.description) || undefined;
                            return { label, ...(description ? { description } : {}) };
                        })
                        .filter((o): o is NonNullable<typeof o> => o !== null);
                    optionValueByLabel.set(id, valueMap);
                    return {
                        id,
                        ...(header ? { header } : {}),
                        question: text,
                        ...(q.multiple === true || q.multiSelect === true || qType === 'multiselect' ? { multiSelect: true } : {}),
                        options,
                    };
                })
                .filter((item): item is PendingQuestionItem => item !== null);

            if (questions.length === 0) return;
            const reply = await active.callbacks.onQuestionRequest({
                questionId: formID,
                source: 'opencode',
                questions,
            });
            if (reply.cancelled) {
                await this.api('DELETE', `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}`, {
                    query: { message: 'The user dismissed this question. Continue without an answer.' },
                }).catch(() => undefined);
                return;
            }
            const answer: Record<string, unknown> = {};
            for (const q of questions) {
                const valueMap = optionValueByLabel.get(q.id);
                const vals = (reply.answers[q.id] ?? []).map((label) => valueMap?.get(label) ?? label);
                answer[q.id] = q.multiSelect ? vals : (vals[0] ?? '');
            }
            await this.api('POST', `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}/reply`, {
                body: { answer },
            });
        } catch {
            // Form may have been settled
        }
    }

    private async samplePromptSuggestion(sessionID: string, callbacks: CliSessionCallbacks): Promise<void> {
        try {
            const res = await this.api<{ data?: { text?: string }; text?: string }>(
                'POST',
                `/api/session/${encodeURIComponent(sessionID)}/generate`,
                {
                    body: { prompt: PROMPT_SUGGESTION_INSTRUCTION },
                    timeoutMs: 12_000,
                },
            );
            const raw = res?.data?.text ?? res?.text;
            const suggestion = normalizePromptSuggestionText(raw);
            if (suggestion) {
                callbacks.onPromptSuggestion?.(suggestion);
                callbacks.onEvent({ type: 'promptSuggestion', text: suggestion });
            }
        } catch {
            // Best effort: server/model may not support /generate
        }
    }

    private async syncMcpBridge(cwd: string, mcpBridge?: CliTurnRequest['mcpBridge']): Promise<void> {
        if (!mcpBridge) return;
        const key = `${cwd}\0${mcpBridge.url}`;
        const locationQuery = { 'location[directory]': cwd };
        try {
            // Re-adding an unchanged config is idempotent and recovers from OpenCode's
            // idle Location eviction (which drops runtime MCP servers without notice).
            await this.api('PUT', '/api/experimental/mcp/xratu', {
                query: locationQuery,
                body: {
                    config: {
                        type: 'remote',
                        url: mcpBridge.url,
                        headers: { Authorization: `Bearer ${mcpBridge.token}` },
                        oauth: false,
                        codemode: false,
                    },
                },
                timeoutMs: 8_000,
            });
            await this.api('POST', '/api/experimental/mcp/xratu/connect', {
                query: locationQuery,
                timeoutMs: 8_000,
            }).catch(() => undefined);
            this.registeredMcp.add(key);
        } catch {
            // Best effort
        }
    }

    async startTurn(req: CliTurnRequest, callbacks: CliSessionCallbacks): Promise<CliTurnHandle> {
        await this.ensureReady();
        if (this.sseConnectedPromise) {
            await Promise.race([
                this.sseConnectedPromise,
                new Promise<void>((resolve) => {
                    const t = setTimeout(resolve, 1_500);
                    t.unref();
                }),
            ]);
        }
        await this.syncMcpBridge(req.cwd, req.mcpBridge);

        const cleanModel = req.model?.trim() && req.model.trim().toLowerCase() !== 'default'
            ? req.model.trim()
            : undefined;
        const buildModelRef = (rawModel: string, rawEffort?: string) => {
            const withoutVariant = rawModel.split('#')[0] ?? rawModel;
            const inlineVariant = rawModel.includes('#') ? rawModel.split('#')[1]?.trim() : undefined;
            const slash = withoutVariant.indexOf('/');
            const providerID = slash > 0 ? withoutVariant.slice(0, slash) : 'opencode';
            const id = slash > 0 ? withoutVariant.slice(slash + 1) : withoutVariant;
            const effort = (rawEffort ?? inlineVariant)?.trim().toLowerCase();
            const variant = effort && effort !== 'default' && effort !== 'auto' && effort !== 'none' ? effort : undefined;
            return { id, providerID, ...(variant ? { variant } : {}) };
        };
        const modelRef = cleanModel ? buildModelRef(cleanModel, req.reasoningEffort) : undefined;

        const permissions = buildOpenCodePermissions(req.mode);
        let sessionID = req.nativeSessionId?.trim();
        let createdFreshSession = false;
        if (sessionID) {
            try {
                const rawExisting = await this.api<unknown>('GET', `/api/session/${encodeURIComponent(sessionID)}`, { timeoutMs: 6_000 });
                const existingRec = asRecord(asRecord(rawExisting)?.data) ?? asRecord(rawExisting);
                const nativeDir = asString(asRecord(existingRec?.location)?.directory)
                    || asString(existingRec?.directory)
                    || asString(existingRec?.cwd);
                if (nativeDir && pathIdentity(nativeDir) !== pathIdentity(req.cwd)) {
                    throw new NonFallbackCliError(
                        'checkout_mismatch',
                        `OpenCode native session '${sessionID}' belongs to '${nativeDir}', which does not match checkout '${req.cwd}'.`,
                    );
                }
            } catch (err) {
                if (err instanceof NonFallbackCliError) throw err;
                sessionID = undefined;
            }
        }
        if (!sessionID) {
            const created = await this.api<{ data?: { id?: string }; id?: string }>('POST', '/api/session', {
                body: {
                    location: { directory: req.cwd },
                    ...(req.threadTitle ? { title: req.threadTitle.slice(0, 120) } : {}),
                    ...(modelRef ? { model: modelRef } : {}),
                    ...(req.mode === 'plan' ? { agent: 'plan' } : {}),
                    permissions,
                },
            });
            sessionID = created?.data?.id ?? created?.id;
            if (!sessionID) throw new Error('OpenCode session.create returned no session ID.');
            createdFreshSession = true;
        }

        callbacks.onEvent({ type: 'session', nativeSessionId: sessionID });

        // Apply model, effort variant, agent mode (plan vs build), and permissions live on resumed sessions.
        if (modelRef && !createdFreshSession) {
            await this.api('POST', `/api/session/${encodeURIComponent(sessionID)}/model`, {
                body: { model: modelRef },
                timeoutMs: 6_000,
            }).catch(() => undefined);
        }
        if (!createdFreshSession) {
            try {
                await this.api('POST', `/api/session/${encodeURIComponent(sessionID)}/agent`, {
                    body: { agent: req.mode === 'plan' ? 'plan' : 'build' },
                    timeoutMs: 6_000,
                });
                await this.api('PATCH', `/api/session/${encodeURIComponent(sessionID)}`, {
                    body: { permissions },
                    timeoutMs: 6_000,
                });
            } catch (err) {
                throw new NonFallbackCliError(
                    'policy',
                    `Failed to apply OpenCode "${req.mode}" policy to resumed session '${sessionID}': ${err instanceof Error ? err.message : String(err)}`,
                );
            }
        }

        let attachedDurableInstructions = false;
        if (req.additionalContext?.trim()) {
            try {
                await this.api('PUT', `/api/experimental/session/${encodeURIComponent(sessionID)}/instructions/entries/xratu`, {
                    body: { value: req.additionalContext.trim() },
                    timeoutMs: 6_000,
                });
                attachedDurableInstructions = true;
            } catch {
                // Fall back to first-turn prompt prefix on older servers without instructions entries.
            }
        }

        const active: ActiveOpenCodeSession = {
            callbacks,
            promptSuggestions: req.promptSuggestions !== false,
            sawTextDelta: false,
            sawReasoningDelta: false,
            needNewReasoningBlock: false,
            toolNames: new Map(),
            ignoredToolIds: new Set(),
            settled: false,
            aborted: false,
            currentModel: cleanModel,
            childSessionIds: new Set(),
            seenRequests: new Set(),
        };
        const done = new Promise<{ exitCode: number | null; stderr: string; nativeSessionId?: string }>((resolve, reject) => {
            active.resolveDone = resolve;
            active.rejectDone = reject;
        });
        void done.catch(() => undefined);
        this.sessions.set(sessionID, active);

        let abortForceTimer: NodeJS.Timeout | undefined;
        const interrupt = async (): Promise<boolean> => {
            if (active.settled) return true;
            let ok = true;
            const targets = [sessionID!, ...active.childSessionIds];
            for (const targetSid of targets) {
                try {
                    await this.api('POST', `/api/session/${encodeURIComponent(targetSid)}/interrupt`, {
                        query: { resume: 'false' },
                        timeoutMs: 5_000,
                    });
                } catch {
                    ok = false;
                }
            }
            return ok;
        };
        const onAbort = () => {
            if (active.settled || active.aborted) return;
            active.aborted = true;
            // Wait for confirmed interruption (SSE interrupted event or server kill) before releasing
            // the handle so writer ownership cannot transfer while OpenCode is still running.
            abortForceTimer = setTimeout(() => {
                if (!active.settled) {
                    void this.dispose();
                }
            }, 4_000);
            abortForceTimer.unref();
            void interrupt().then((ok) => {
                if (!ok && !active.settled) {
                    void this.dispose();
                }
            });
        };
        if (req.signal.aborted) {
            this.cleanupSessionTracking(sessionID, active);
            active.settled = true;
            throw new DOMException('Aborted', 'AbortError');
        }
        req.signal.addEventListener('abort', onAbort, { once: true });

        try {
            const files = (req.imagePaths ?? [])
                .filter(Boolean)
                .map((p) => ({ uri: p.startsWith('file:') || p.startsWith('data:') ? p : pathToFileURL(p).href }));
            const isLeadingSlash = /^\/[^\s/\\]+(?:\s|$)/.test(req.prompt.trimStart());
            const promptText = createdFreshSession && !attachedDurableInstructions && !isLeadingSlash && req.additionalContext?.trim()
                ? `${req.additionalContext.trim()}\n\n${req.prompt}`
                : req.prompt;
            await this.api('POST', `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
                body: {
                    id: `msg_${randomUUID()}`,
                    text: promptText,
                    ...(files.length > 0 ? { files } : {}),
                },
                signal: req.signal,
            });
        } catch (err) {
            clearTimeout(abortForceTimer);
            req.signal.removeEventListener('abort', onAbort);
            this.cleanupSessionTracking(sessionID, active);
            active.settled = true;
            if (err instanceof Error && err.name === 'AbortError') throw err;
            // Once POST /prompt is dispatched, OpenCode may have durably admitted it even if the
            // HTTP response timed out or disconnected. Prevent silent one-shot CLI double execution.
            const msg = err instanceof Error ? err.message : String(err);
            const isDefinitivePreAdmission = /^OpenCode HTTP (400|404|405|501)\b/.test(msg);
            if (!isDefinitivePreAdmission) {
                throw new NonFallbackCliError(
                    'ambiguous_admission',
                    `OpenCode prompt submission outcome was ambiguous (${msg}). Inspect session state before retrying to avoid duplicate effects.`,
                );
            }
            throw err;
        }

        return {
            steer: async (text: string) => {
                if (active.settled) return false;
                try {
                    await this.api('POST', `/api/session/${encodeURIComponent(sessionID!)}/prompt`, {
                        body: {
                            id: `msg_${randomUUID()}`,
                            delivery: 'steer',
                            text,
                        },
                        timeoutMs: 10_000,
                    });
                    return true;
                } catch {
                    return false;
                }
            },
            interrupt: async () => { await interrupt(); },
            updateLiveOptions: async (opts: CliLiveOptionsUpdate) => {
                let updated = false;
                const nextModel = opts.model && opts.model !== 'default'
                    ? opts.model
                    : (opts.reasoningEffort ? active.currentModel : undefined);
                if (nextModel) {
                    try {
                        await this.api('POST', `/api/session/${encodeURIComponent(sessionID!)}/model`, {
                            body: { model: buildModelRef(nextModel, opts.reasoningEffort) },
                            timeoutMs: 6_000,
                        });
                        active.currentModel = nextModel;
                        updated = true;
                    } catch {
                        return false;
                    }
                }
                if (opts.mode) {
                    try {
                        await this.api('POST', `/api/session/${encodeURIComponent(sessionID!)}/agent`, {
                            body: { agent: opts.mode === 'plan' ? 'plan' : 'build' },
                            timeoutMs: 6_000,
                        });
                        await this.api('PATCH', `/api/session/${encodeURIComponent(sessionID!)}`, {
                            body: { permissions: buildOpenCodePermissions(opts.mode) },
                            timeoutMs: 6_000,
                        });
                        updated = true;
                    } catch {
                        return false;
                    }
                }
                return updated;
            },
            done: done.finally(() => {
                clearTimeout(abortForceTimer);
                req.signal.removeEventListener('abort', onAbort);
            }),
        };
    }

    async probe(cwd?: string): Promise<CliEngineProbeResult> {
        await this.ensureReady(12_000);
        const [infoRes, cmdsRes, limitsRes] = await Promise.all([
            this.api<{ version?: string }>('GET', '/api/info', { timeoutMs: 5_000 }).catch(() => undefined),
            this.api<{ data?: Array<{ name?: string; description?: string }> }>('GET', '/api/command', {
                query: cwd ? { 'location[directory]': cwd } : undefined,
                timeoutMs: 6_000,
            }).catch(() => undefined),
            this.api('GET', '/api/experimental/usage/limits', { timeoutMs: 6_000 }).catch(() => undefined),
        ]);
        const slashCommands: CliSlashCommandInfo[] = (cmdsRes?.data ?? [])
            .map((c) => ({
                name: asString(c.name).trim().replace(/^\/+/, ''),
                ...(asString(c.description) ? { description: asString(c.description) } : {}),
            }))
            .filter((c) => Boolean(c.name));
        const quota = limitsRes ? parseOpenCodeUsageLimits(limitsRes) : undefined;
        if (quota) this.onGlobalQuota?.(quota);
        return {
            ...(infoRes?.version ? { version: `opencode v${infoRes.version.replace(/^v/i, '')}` } : {}),
            ...(slashCommands.length > 0 ? { slashCommands } : {}),
            ...(quota ? { quota } : {}),
            capabilities: CLI_ENGINE_CAPABILITIES.opencode,
        };
    }

    async refreshQuota(): Promise<CliQuotaSnapshot | undefined> {
        await this.ensureReady(10_000);
        const res = await this.api('GET', '/api/experimental/usage/limits', { timeoutMs: 8_000 }).catch(() => undefined);
        const quota = res ? parseOpenCodeUsageLimits(res) : undefined;
        if (quota) this.onGlobalQuota?.(quota);
        return quota;
    }

    async compactSession(sessionID: string): Promise<boolean> {
        await this.ensureReady();
        await this.api('POST', `/api/session/${encodeURIComponent(sessionID)}/compact`, {
            body: { id: `cmp_${randomUUID()}` },
            timeoutMs: 30_000,
        });
        return true;
    }

    async forkSession(sessionID: string, beforeMessageId?: string): Promise<string | undefined> {
        await this.ensureReady();
        const res = await this.api<{ data?: { id?: string }; id?: string }>('POST', `/api/session/${encodeURIComponent(sessionID)}/fork`, {
            body: beforeMessageId ? { before: beforeMessageId } : {},
            timeoutMs: 15_000,
        });
        return res?.data?.id ?? res?.id;
    }

    async revertSession(sessionID: string, messageID?: string): Promise<boolean> {
        await this.ensureReady();
        let targetId = messageID;
        if (!targetId) {
            const list = await this.api<{ data?: Array<{ id?: string; role?: string }> }>(
                'GET',
                `/api/session/${encodeURIComponent(sessionID)}/message`,
                { timeoutMs: 8_000 },
            ).catch(() => undefined);
            const msgs = list?.data ?? [];
            const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
            targetId = lastUser?.id;
        }
        if (!targetId) return false;
        await this.api('POST', `/api/session/${encodeURIComponent(sessionID)}/revert/stage`, {
            body: { messageID: targetId, files: false },
            timeoutMs: 10_000,
        });
        await this.api('POST', `/api/session/${encodeURIComponent(sessionID)}/revert/commit`, {
            timeoutMs: 10_000,
        });
        return true;
    }

    async manageGoal(
        sessionID: string,
        action: 'set' | 'pause' | 'resume' | 'clear',
        objective?: string,
    ): Promise<{ objective: string; status: 'active' | 'paused' } | null> {
        await this.ensureReady();
        if (action === 'clear') {
            await this.api('POST', '/api/rpc/opencode.goal/clear', { body: { sessionID }, timeoutMs: 8_000 }).catch(() => undefined);
            return null;
        }
        if (action === 'set' && objective?.trim()) {
            await this.api('POST', '/api/rpc/opencode.goal/set', {
                body: { sessionID, objective: objective.trim(), status: 'active' },
                timeoutMs: 8_000,
            }).catch(() => undefined);
            return { objective: objective.trim(), status: 'active' };
        }
        const status = action === 'pause' ? 'paused' : 'active';
        await this.api('POST', '/api/rpc/opencode.goal/set', {
            body: { sessionID, ...(objective ? { objective } : {}), status },
            timeoutMs: 8_000,
        }).catch(() => undefined);
        return objective ? { objective, status } : null;
    }

    async dispose(): Promise<void> {
        this.disposed = true;
        this.sseAbort?.abort();
        this.sseRunning = false;
        const child = this.child;
        this.child = undefined;
        this.connection = undefined;
        this.readyPromise = undefined;
        await killTree(child?.pid);
    }
}
