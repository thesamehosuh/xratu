import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { resolveConnectionTarget } from './discovery.js';
import { openXratuEventStream } from './sse.js';
import type {
    XratuNetworkConfig, XratuNetworkState, XratuProxyStatus, XratuProxyRoute,
    XratuProxySubsystem, XratuProxyTestOptions, XratuProxyFindOptions,
} from './proxy-types.js';
import {
    XratuApiError,
    type XratuCommand,
    type XratuConnectOptions,
    type XratuEngineId,
    type XratuHealth,
    type XratuMcpCallResult,
    type XratuMcpTool,
    type XratuMode,
    type XratuPendingApproval,
    type XratuProject,
    type XratuReply,
    type XratuRunOptions,
    type XratuRunWaitResult,
    type XratuScope,
    type XratuServiceEvent,
    type XratuSnapshot,
    type XratuThreadSnapshot,
} from './types.js';

function assertStatus<T extends XratuReply>(reply: XratuReply, expected: string): T {
    if (reply.status === expected) return reply as T;
    if (reply.status === 'error') {
        const code = typeof reply.code === 'string' ? reply.code : 'rpc_error';
        const detail = typeof reply.detail === 'string' ? reply.detail : code;
        throw new XratuApiError(detail, code, 200, reply);
    }
    throw new XratuApiError(`Unexpected Xratu reply status "${reply.status}" (expected "${expected}").`, 'unexpected_reply', 200, reply);
}

export class XratuRunHandle {
    constructor(
        private readonly client: XratuClient,
        public readonly projectId: string,
        public readonly sessionId: string,
        public readonly runId: string,
        private readonly startSeq: number,
        private readonly onApproval?: XratuRunOptions['onApproval'],
    ) {}

    /** Streams live ServiceEvents scoped to this thread. */
    events(opts?: { afterSeq?: number; signal?: AbortSignal }): AsyncGenerator<XratuServiceEvent, void, void> {
        return this.client.events({
            projectId: this.projectId,
            sessionId: this.sessionId,
            afterSeq: opts?.afterSeq,
            signal: opts?.signal,
        });
    }

    /** Reads the latest snapshot of this thread. */
    read(): Promise<XratuThreadSnapshot> {
        return this.client.threads.read(this.projectId, this.sessionId);
    }

    /** Stops this active run. */
    stop(): Promise<XratuThreadSnapshot> {
        return this.client.threads.stop(this.projectId, this.sessionId, this.runId);
    }

    /** Steers or queues a follow-up prompt on this active run. */
    steer(text: string, mode: 'steer' | 'queue' = 'steer'): Promise<XratuThreadSnapshot> {
        return this.client.threads.steer(this.projectId, this.sessionId, this.runId, text, mode);
    }

    /** Approves or denies a pending approval batch on this run. */
    async approve(
        approvalId: string,
        opts?: {
            decision?: 'once' | 'session' | 'project' | 'deny';
            decisions?: Record<string, boolean>;
            feedback?: string;
        },
    ): Promise<XratuThreadSnapshot> {
        const decision = opts?.decision ?? 'once';
        let decisions = opts?.decisions;
        if (!decisions) {
            const current = await this.read();
            decisions = {};
            const approve = decision !== 'deny';
            for (const item of current.run?.pendingApproval?.approvals ?? []) {
                decisions[item.toolCallId] = approve;
            }
        }
        return this.client.threads.approve({
            projectId: this.projectId,
            sessionId: this.sessionId,
            runId: this.runId,
            approvalId,
            decisions,
            sessionApprove: decision === 'session' ? true : undefined,
            allowProject: decision === 'project' ? true : undefined,
            feedback: opts?.feedback,
        });
    }

    /** Denies a pending approval batch with optional model-visible feedback. */
    deny(approvalId: string, feedback?: string): Promise<XratuThreadSnapshot> {
        return this.approve(approvalId, { decision: 'deny', feedback });
    }

    /** Answers a pending structured question raised by this run. */
    answerQuestion(
        questionId: string,
        answers: Record<string, string | string[]>,
        cancelled?: boolean,
    ): Promise<XratuThreadSnapshot> {
        return this.client.threads.answerQuestion({
            projectId: this.projectId,
            sessionId: this.sessionId,
            runId: this.runId,
            questionId,
            answers,
            cancelled,
        });
    }

    /**
     * Waits until the run finishes, pauses for approval/question/secret, or hits timeoutMs.
     * If `onApproval` was supplied in `run()`, pending approvals are handled automatically.
     * A lost event-history gap throws `event_gap` with the latest thread and recovery cursor
     * when the run is still active; a terminal snapshot is returned normally.
     */
    async wait(opts?: {
        timeoutMs?: number;
        signal?: AbortSignal;
        onDelta?: (delta: string) => void;
        onEvent?: (event: XratuServiceEvent) => void;
    }): Promise<XratuRunWaitResult> {
        const timeoutMs = opts?.timeoutMs ?? 120_000;
        const handledApprovals = new Set<string>();

        const classify = async (thread: XratuThreadSnapshot): Promise<XratuRunWaitResult | undefined> => {
            if (thread.projectId !== this.projectId || thread.sessionId !== this.sessionId) return undefined;
            // Match active run strictly by this.runId so stale runs on the same thread never collide.
            if (thread.run?.id === this.runId) {
                if (thread.run.pendingApproval) {
                    const batch: XratuPendingApproval = thread.run.pendingApproval;
                    if (this.onApproval && !handledApprovals.has(batch.approvalId)) {
                        handledApprovals.add(batch.approvalId);
                        const verdict = await this.onApproval(batch);
                        if (typeof verdict === 'string') {
                            await this.approve(batch.approvalId, { decision: verdict });
                        } else {
                            await this.approve(batch.approvalId, {
                                decision: verdict.decision,
                                feedback: verdict.feedback,
                            });
                        }
                        return undefined;
                    }
                    return {
                        outcome: 'needs_approval',
                        projectId: this.projectId,
                        sessionId: this.sessionId,
                        runId: this.runId,
                        text: thread.run.text,
                        thread,
                        pendingApproval: batch,
                    };
                }
                if (thread.run.pendingQuestion) {
                    return {
                        outcome: 'needs_answer',
                        projectId: this.projectId,
                        sessionId: this.sessionId,
                        runId: this.runId,
                        text: thread.run.text,
                        thread,
                        pendingQuestion: thread.run.pendingQuestion,
                    };
                }
                if (thread.run.pendingSecretRequest) {
                    return {
                        outcome: 'needs_secret',
                        projectId: this.projectId,
                        sessionId: this.sessionId,
                        runId: this.runId,
                        text: thread.run.text,
                        thread,
                        pendingSecretRequest: thread.run.pendingSecretRequest,
                    };
                }
                return undefined;
            }

            // Match terminal assistant row strictly by id === this.runId (never return a prior turn's reply!).
            const ourAssistant = [...thread.messages].reverse().find((m) => m.role === 'assistant' && m.id === this.runId);
            if (ourAssistant) {
                const status = ourAssistant.status ?? 'complete';
                const outcome = status === 'complete'
                    ? 'completed'
                    : status === 'stopped'
                        ? 'stopped'
                        : status === 'interrupted'
                            ? 'interrupted'
                            : 'failed';
                return {
                    outcome,
                    projectId: this.projectId,
                    sessionId: this.sessionId,
                    runId: this.runId,
                    text: ourAssistant.content ?? '',
                    thread,
                };
            }

            return undefined;
        };

        const initial = await this.read();
        if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error('Xratu wait aborted.');
        const immediate = await classify(initial);
        if (immediate) {
            if (opts?.onDelta && immediate.text) {
                opts.onDelta(immediate.text);
            }
            return immediate;
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const onOuterAbort = () => controller.abort();
        opts?.signal?.addEventListener('abort', onOuterAbort, { once: true });

        try {
            for await (const event of this.events({ afterSeq: this.startSeq, signal: controller.signal })) {
                opts?.onEvent?.(event);
                if (event.type === 'gap') {
                    // Do not continue delivering deltas after silently losing part of
                    // the response. A settled run is recoverable from its snapshot.
                    const latest = await this.read();
                    const settled = await classify(latest);
                    if (settled) return settled;
                    throw new XratuApiError('Xratu event history has a gap; read the thread and resume waiting from currentSeq.',
                        'event_gap', undefined, { ...event, thread: latest });
                }
                if (
                    event.type === 'runDelta'
                    && event.runId === this.runId
                    && typeof event.delta === 'string'
                    && (!event.channel || event.channel === 'text')
                ) {
                    opts?.onDelta?.(event.delta);
                }
                if (event.type === 'threadUpdated' && event.thread && typeof event.thread === 'object') {
                    const hit = await classify(event.thread as XratuThreadSnapshot);
                    if (hit) return hit;
                }
            }
        } catch (err) {
            if (!controller.signal.aborted) throw err;
        } finally {
            clearTimeout(timer);
            opts?.signal?.removeEventListener('abort', onOuterAbort);
        }

        const finalThread = await this.read();
        const settled = await classify(finalThread);
        if (settled) return settled;
        return {
            outcome: 'timeout',
            projectId: this.projectId,
            sessionId: this.sessionId,
            runId: this.runId,
            text: finalThread.run?.text ?? '',
            thread: finalThread,
        };
    }
}

export class XratuMcpClient {
    private sessionId?: string;
    private nextId = 1;

    constructor(
        private readonly origin: string,
        private readonly buildHeaders: () => Record<string, string>,
        private readonly fetchImpl: typeof fetch,
    ) {}

    private async request(method: string, params?: unknown, retried = false): Promise<Record<string, unknown>> {
        const id = this.nextId++;
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...this.buildHeaders(),
            ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
        };
        const res = await this.fetchImpl(`${this.origin}/mcp`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }),
        });
        if (res.status === 404 && !retried && method !== 'initialize') {
            this.sessionId = undefined;
            await this.initialize();
            return this.request(method, params, true);
        }
        const newSession = res.headers.get('mcp-session-id');
        if (newSession) this.sessionId = newSession;
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new XratuApiError(`MCP ${method} failed with HTTP ${res.status}: ${text}`, 'mcp_http_error', res.status);
        }
        const envelope = (await res.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
        if (envelope.error) {
            throw new XratuApiError(envelope.error.message, `mcp_rpc_${envelope.error.code}`, 200, envelope.error);
        }
        return envelope.result ?? {};
    }

    async initialize(clientName = 'xratu-sdk', clientVersion = '0.1.4'): Promise<Record<string, unknown>> {
        const result = await this.request('initialize', {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: clientName, version: clientVersion },
        });
        await this.fetchImpl(`${this.origin}/mcp`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...this.buildHeaders(),
                ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
            },
            body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        }).catch(() => undefined);
        return result;
    }

    async listTools(): Promise<readonly XratuMcpTool[]> {
        if (!this.sessionId) await this.initialize();
        const res = await this.request('tools/list', {});
        return Array.isArray(res.tools) ? (res.tools as XratuMcpTool[]) : [];
    }

    async callTool(name: string, args: Record<string, unknown> = {}): Promise<XratuMcpCallResult> {
        if (!this.sessionId) await this.initialize();
        const res = await this.request('tools/call', { name, arguments: args });
        return res as unknown as XratuMcpCallResult;
    }

    async searchTools(query: string): Promise<XratuMcpCallResult> {
        return this.callTool('xratu_tool_search', { query });
    }

    async close(): Promise<void> {
        if (!this.sessionId) return;
        const sid = this.sessionId;
        this.sessionId = undefined;
        await this.fetchImpl(`${this.origin}/mcp`, {
            method: 'DELETE',
            headers: {
                ...this.buildHeaders(),
                'Mcp-Session-Id': sid,
            },
        }).catch(() => undefined);
    }
}

export class XratuClient {
    readonly mcp: XratuMcpClient;
    private readonly fetchImpl: typeof fetch;
    private readonly timeoutMs: number;
    private readonly modeLimit?: XratuMode;
    private readonly callerDepth?: number;
    private builtinProxyEnabled: boolean;
    private readonly threadProxyRoutes = new Map<string, XratuProxyRoute>();

    constructor(
        public readonly origin: string,
        private readonly token: string,
        options: Pick<XratuConnectOptions, 'fetchImpl' | 'timeoutMs' | 'modeLimit' | 'callerDepth' | 'builtinProxyEnabled'> = {},
    ) {
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.timeoutMs = options.timeoutMs ?? 60_000;
        this.modeLimit = options.modeLimit;
        this.callerDepth = options.callerDepth;
        this.builtinProxyEnabled = options.builtinProxyEnabled ?? false;
        this.mcp = new XratuMcpClient(origin, () => this.authHeaders(), this.fetchImpl);
    }

    /** Connects to a running Xratu Desktop (or headless `xratu serve`) instance. */
    static async connect(options: XratuConnectOptions = {}): Promise<XratuClient> {
        const resolved = await resolveConnectionTarget(options);
        return new XratuClient(resolved.origin, resolved.token, {
            fetchImpl: options.fetchImpl,
            timeoutMs: options.timeoutMs,
            modeLimit: options.modeLimit,
            callerDepth: options.callerDepth,
            builtinProxyEnabled: options.builtinProxyEnabled,
        });
    }

    private authHeaders(): Record<string, string> {
        return {
            Authorization: `Bearer ${this.token}`,
            ...(this.modeLimit ? { 'Xratu-Mode-Limit': this.modeLimit } : {}),
            ...(this.callerDepth !== undefined ? { 'Xratu-Caller-Depth': String(this.callerDepth) } : {}),
        };
    }

    private async applyThreadProxyRoute(projectId: string, sessionId: string, route: XratuProxyRoute): Promise<XratuThreadSnapshot> {
        return assertStatus<XratuReply & { thread: XratuThreadSnapshot }>(
            await this.rpc({ type: 'proxySetThreadRoute', projectId, sessionId, route }), 'thread').thread;
    }

    /** Public server health & capability probe. */
    async health(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<XratuHealth> {
        const res = await this.fetchImpl(`${this.origin}/v1/health`, { method: 'GET', signal: options.signal
            ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs)])
            : AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs) });
        if (!res.ok) {
            throw new XratuApiError(`Health check failed with HTTP ${res.status}`, 'health_failed', res.status);
        }
        return (await res.json()) as XratuHealth;
    }

    private async rpcWithMeta<R extends XratuReply = XratuReply>(
        command: XratuCommand,
    ): Promise<{ reply: R; seqBefore: number; seqAfter?: number }> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
            const res = await this.fetchImpl(`${this.origin}/v1/rpc`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...this.authHeaders(),
                },
                body: JSON.stringify(command),
                signal: controller.signal,
            });
            const parseSeqHeader = (header: string | null): number | undefined => {
                if (!header) return undefined;
                const parsedSeq = Number.parseInt(header, 10);
                return Number.isFinite(parsedSeq) && parsedSeq >= 0 ? parsedSeq : undefined;
            };
            const seqBefore = parseSeqHeader(res.headers.get('x-xratu-event-seq-before')) ?? 0;
            const seqAfter = parseSeqHeader(res.headers.get('x-xratu-event-seq'));
            const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
            if (!res.ok) {
                const code = typeof body.error === 'string' ? body.error : `http_${res.status}`;
                const message = typeof body.message === 'string' ? body.message : `RPC ${command.type} failed (${res.status})`;
                throw new XratuApiError(message, code, res.status, body);
            }
            return { reply: body as R, seqBefore, seqAfter };
        } finally {
            clearTimeout(timer);
        }
    }

    /** Executes any typed Xratu host Command over POST /v1/rpc. */
    async rpc<R extends XratuReply = XratuReply>(command: XratuCommand): Promise<R> {
        return (await this.rpcWithMeta<R>(command)).reply;
    }

    /** One-line convenience helper: runs a prompt in Xratu and waits for the result. */
    async ask(
        prompt: string,
        opts?: Omit<XratuRunOptions, 'prompt'> & { timeoutMs?: number; onDelta?: (delta: string) => void },
    ): Promise<XratuRunWaitResult> {
        const handle = await this.threads.run({ prompt, ...(opts ?? {}) });
        return handle.wait({ timeoutMs: opts?.timeoutMs, onDelta: opts?.onDelta });
    }

    /** Subscribes to Xratu's live SSE ServiceEvent stream with optional afterSeq resume & filters. */
    events(opts?: {
        afterSeq?: number;
        projectId?: string;
        sessionId?: string;
        signal?: AbortSignal;
    }): AsyncGenerator<XratuServiceEvent, void, void> {
        return openXratuEventStream({
            origin: this.origin,
            headers: this.authHeaders(),
            afterSeq: opts?.afterSeq,
            projectId: opts?.projectId,
            sessionId: opts?.sessionId,
            signal: opts?.signal,
            fetchImpl: this.fetchImpl,
        });
    }

    /** Reads Xratu's full app snapshot (projects, connections, engine config, locale). */
    async snapshot(): Promise<XratuSnapshot> {
        const reply = await this.rpc({ type: 'read' });
        return assertStatus<{ status: 'ok'; snapshot: XratuSnapshot }>(reply, 'ok').snapshot;
    }

    readonly projects = {
        list: async (): Promise<readonly XratuProject[]> => (await this.snapshot()).projects,
        open: async (folderPath: string): Promise<XratuProject> => {
            const resolved = path.resolve(folderPath);
            const reply = await this.rpc({ type: 'open', path: resolved });
            const snap = assertStatus<{ status: 'ok'; snapshot: XratuSnapshot }>(reply, 'ok').snapshot;
            const proj = snap.projects.find((p) => p.path === resolved) ?? snap.projects[0];
            if (!proj) throw new XratuApiError('Project was not opened.', 'project_open_failed');
            return proj;
        },
        openScratch: async (): Promise<XratuProject> => {
            const reply = await this.rpc({ type: 'openScratch' });
            const snap = assertStatus<{ status: 'ok'; snapshot: XratuSnapshot }>(reply, 'ok').snapshot;
            const proj = snap.projects.find((p) => p.scratch) ?? snap.projects[0];
            if (!proj) throw new XratuApiError('Scratch project unavailable.', 'scratch_unavailable');
            return proj;
        },
        select: async (id: string): Promise<XratuSnapshot> => {
            const reply = await this.rpc({ type: 'select', id });
            return assertStatus<{ status: 'ok'; snapshot: XratuSnapshot }>(reply, 'ok').snapshot;
        },
        remove: async (id: string): Promise<XratuSnapshot> => {
            const reply = await this.rpc({ type: 'removeProject', id });
            return assertStatus<{ status: 'ok'; snapshot: XratuSnapshot }>(reply, 'ok').snapshot;
        },
        listFiles: async (projectId: string, sessionId?: string) => {
            const reply = await this.rpc({
                type: 'listWorkspaceFiles',
                projectId,
                ...(sessionId ? { sessionId } : {}),
            });
            return assertStatus<{ status: 'workspaceFiles'; names: string[]; truncated: boolean }>(reply, 'workspaceFiles');
        },
        readFile: async (projectId: string, filePath: string, sessionId?: string) => {
            const reply = await this.rpc({
                type: 'readFileContent',
                projectId,
                filePath,
                ...(sessionId ? { sessionId } : {}),
            });
            return assertStatus<{ status: 'fileContent'; path: string; content: string; size: number; truncated: boolean; binary: boolean }>(reply, 'fileContent');
        },
        search: async (projectId: string, query: string, sessionId?: string) => {
            const reply = await this.rpc({
                type: 'searchProjectContent',
                projectId,
                query,
                ...(sessionId ? { sessionId } : {}),
            });
            return assertStatus<{ status: 'searchMatches'; query: string; matches: { file: string; line: number; text: string }[]; truncated: boolean }>(reply, 'searchMatches');
        },
    };

    readonly threads = {
        list: async (projectId: string, offset = 0) => {
            const reply = await this.rpc({ type: 'listThreads', projectId, offset });
            return assertStatus(reply, 'threads');
        },
        search: async (query: string, projectId?: string) => {
            const reply = await this.rpc({ type: 'searchThreads', query, ...(projectId ? { projectId } : {}) });
            return assertStatus(reply, 'threadSearch');
        },
        create: async (projectId: string): Promise<{ sessionId: string; snapshot: XratuSnapshot }> => {
            const reply = await this.rpc({ type: 'newThread', projectId });
            const snap = assertStatus<{ status: 'ok'; snapshot: XratuSnapshot }>(reply, 'ok').snapshot;
            const proj = snap.projects.find((p) => p.id === projectId);
            if (!proj?.sessionId) throw new XratuApiError('Failed to create new thread.', 'thread_create_failed');
            return { sessionId: proj.sessionId, snapshot: snap };
        },
        /** Creates a fresh, explicitly identified thread without changing the Desktop selection. */
        createDetached: async (projectId: string): Promise<XratuThreadSnapshot> => {
            const reply = await this.rpc({ type: 'newThread', projectId, select: false });
            const result = assertStatus<{ status: 'thread'; thread: XratuThreadSnapshot }>(reply, 'thread').thread;
            if (!result.sessionId) throw new XratuApiError('Xratu did not return the new thread id.', 'missing_session_id');
            return result;
        },
        read: async (projectId: string, sessionId?: string): Promise<XratuThreadSnapshot> => {
            const reply = await this.rpc({
                type: 'readThread',
                projectId,
                ...(sessionId ? { sessionId } : {}),
            });
            return assertStatus<{ status: 'thread'; thread: XratuThreadSnapshot }>(reply, 'thread').thread;
        },
        rename: async (projectId: string, sessionId: string, title: string) => {
            const reply = await this.rpc({ type: 'renameThread', projectId, sessionId, title });
            return assertStatus(reply, 'threads');
        },
        delete: async (projectId: string, sessionId: string) => {
            const reply = await this.rpc({ type: 'deleteThread', projectId, sessionId });
            return assertStatus(reply, 'ok');
        },
        stop: async (projectId: string, sessionId: string, runId: string): Promise<XratuThreadSnapshot> => {
            const reply = await this.rpc({ type: 'stopTurn', projectId, sessionId, runId });
            return assertStatus<{ status: 'thread'; thread: XratuThreadSnapshot }>(reply, 'thread').thread;
        },
        steer: async (
            projectId: string,
            sessionId: string,
            runId: string,
            text: string,
            mode: 'steer' | 'queue' = 'steer',
        ): Promise<XratuThreadSnapshot> => {
            const reply = await this.rpc({
                type: 'steerTurn',
                projectId,
                sessionId,
                runId,
                itemId: randomUUID(),
                text,
                mode,
            });
            return assertStatus<{ status: 'thread'; thread: XratuThreadSnapshot }>(reply, 'thread').thread;
        },
        approve: async (input: {
            projectId: string;
            sessionId: string;
            runId: string;
            approvalId: string;
            decisions: Record<string, boolean>;
            sessionApprove?: boolean;
            allowProject?: boolean;
            feedback?: string;
        }): Promise<XratuThreadSnapshot> => {
            const reply = await this.rpc({
                type: 'decideApproval',
                projectId: input.projectId,
                sessionId: input.sessionId,
                runId: input.runId,
                approvalId: input.approvalId,
                decisions: input.decisions,
                ...(input.sessionApprove ? { sessionApprove: true } : {}),
                ...(input.allowProject ? { allowProject: true } : {}),
                ...(input.feedback ? { feedback: input.feedback } : {}),
            });
            return assertStatus<{ status: 'thread'; thread: XratuThreadSnapshot }>(reply, 'thread').thread;
        },
        answerQuestion: async (input: {
            projectId: string;
            sessionId: string;
            runId: string;
            questionId: string;
            answers: Record<string, string | string[]>;
            cancelled?: boolean;
        }): Promise<XratuThreadSnapshot> => {
            const normalized: Record<string, string[]> = {};
            for (const [k, v] of Object.entries(input.answers)) {
                normalized[k] = Array.isArray(v) ? v : [v];
            }
            const reply = await this.rpc({
                type: 'answerQuestion',
                projectId: input.projectId,
                sessionId: input.sessionId,
                runId: input.runId,
                questionId: input.questionId,
                answers: normalized,
                ...(input.cancelled ? { cancelled: true } : {}),
            });
            return assertStatus<{ status: 'thread'; thread: XratuThreadSnapshot }>(reply, 'thread').thread;
        },
        run: async (options: XratuRunOptions): Promise<XratuRunHandle> => {
            let projectId = options.projectId;
            if (!projectId && options.projectPath) {
                const opened = await this.projects.open(options.projectPath);
                projectId = opened.id;
            }
            let snap = await this.snapshot();
            if (!projectId) {
                projectId = snap.projects[0]?.id;
                if (!projectId) {
                    const scratch = await this.projects.openScratch();
                    projectId = scratch.id;
                    snap = await this.snapshot();
                }
            }
            const project = snap.projects.find((p) => p.id === projectId);
            if (!project) {
                throw new XratuApiError(`Project ${projectId} not found.`, 'project_not_found');
            }

            let sessionId: string | null = options.sessionId ?? null;
            let existingThread: XratuThreadSnapshot | undefined;
            if (sessionId && (!options.engineId || !options.model || (!options.connectionId && !options.endpoint))) {
                try {
                    existingThread = await this.threads.read(projectId, sessionId);
                } catch {
                    // Proceed with defaults if thread metadata cannot be read.
                }
            }
            if (!sessionId && options.newThread !== false) {
                const created = await this.threads.create(projectId);
                sessionId = created.sessionId;
            }
            if (!sessionId && options.newThread === false) {
                existingThread = await this.threads.read(projectId);
                sessionId = existingThread.sessionId;
                if (!sessionId) sessionId = (await this.threads.create(projectId)).sessionId;
            }

            const existingMeta = existingThread as (XratuThreadSnapshot & {
                engineId?: XratuEngineId;
                composerModel?: { engineId?: XratuEngineId; model?: string; connectionId?: string };
            }) | undefined;
            const savedEngineId = existingMeta?.composerModel?.engineId ?? existingMeta?.engineId;
            const engineId: XratuEngineId = options.engineId
                ?? savedEngineId
                ?? snap.engineConfig?.activeEngine
                ?? 'xratu';
            const cliModels = snap.engineConfig?.cliModels as Record<string, string> | undefined;
            let endpoint = options.endpoint ?? 'http://127.0.0.1:11434';
            const savedModel = existingMeta?.composerModel?.engineId === engineId
                ? existingMeta.composerModel.model
                : undefined;
            const savedConnectionId = engineId === 'xratu' && existingMeta?.composerModel?.engineId === 'xratu'
                ? existingMeta.composerModel.connectionId
                : undefined;
            let model = options.model
                ?? savedModel
                ?? (engineId !== 'xratu' ? cliModels?.[engineId] : undefined)
                ?? engineId;
            let connectionId = options.connectionId ?? savedConnectionId;

            if (engineId === 'xratu' && !options.endpoint) {
                const connections = snap.connections ?? [];
                let conn;
                if (connectionId) {
                    conn = connections.find((c) => c.id === connectionId);
                    if (!conn) {
                        throw new XratuApiError(
                            `Saved connection "${connectionId}" was not found.`,
                            'connection_not_found',
                        );
                    }
                } else {
                    conn = (project.modelOverride ? connections.find((c) => c.id === project.modelOverride?.connectionId) : undefined)
                        ?? (snap.activeConnectionId ? connections.find((c) => c.id === snap.activeConnectionId) : undefined)
                        ?? connections[0];
                }
                if (conn) {
                    endpoint = conn.endpoint;
                    const overrideModel = project.modelOverride?.connectionId === conn.id
                        ? project.modelOverride.model
                        : undefined;
                    const matchingSavedModel = savedModel && (!savedConnectionId || savedConnectionId === conn.id)
                        ? savedModel
                        : undefined;
                    model = options.model ?? matchingSavedModel ?? overrideModel ?? conn.model;
                    connectionId = conn.id;
                } else if (project.connection) {
                    endpoint = project.connection.endpoint;
                    model = options.model ?? savedModel ?? project.connection.model;
                } else {
                    throw new XratuApiError(
                        'No active model connection configured in Xratu. Configure a provider in Settings -> Models or pass a CLI engineId (claude, codex, opencode, antigravity).',
                        'no_model_connection',
                    );
                }
            }

            const runId = options.runId ?? randomUUID();
            if (!sessionId) throw new XratuApiError('An explicit thread is required for SDK proxy routing.', 'missing_session_id');
            const route = options.proxyRoute
                ?? (options.builtinProxyEnabled !== undefined ? (options.builtinProxyEnabled ? 'inherit' : 'direct') : undefined)
                ?? this.threadProxyRoutes.get(`${projectId}:${sessionId}`)
                ?? (this.builtinProxyEnabled ? 'inherit' : 'direct');
            await this.applyThreadProxyRoute(projectId, sessionId, route);
            const { reply, seqBefore: startSeq } = await this.rpcWithMeta({
                type: 'startTurn',
                projectId,
                sessionId,
                runId,
                endpoint,
                model,
                ...(connectionId ? { connectionId } : {}),
                engineId,
                ...(options.mode ? { mode: options.mode } : {}),
                ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
                prompt: options.prompt,
            });
            const thread = assertStatus<{ status: 'thread'; thread: XratuThreadSnapshot }>(reply, 'thread').thread;
            if (!thread.sessionId) {
                throw new XratuApiError('Xratu did not return a sessionId for the started turn.', 'missing_session_id');
            }
            return new XratuRunHandle(this, projectId, thread.sessionId, runId, startSeq, options.onApproval);
        },
    };

    readonly subagents = {
        profiles: (projectId?: string) => this.rpc({ type: 'listAgentProfiles', ...(projectId ? { projectId } : {}) }),
        list: (projectId: string, sessionId: string) => this.rpc({ type: 'listChildSessions', projectId, sessionId }),
        spawn: (input: {
            projectId: string;
            sessionId: string;
            profile: string;
            prompt: string;
            isolation?: 'shared' | 'worktree';
            engineId?: XratuEngineId;
            connectionId?: string;
            model?: string;
        }) => this.rpc({ type: 'createChildSession', ...input }),
        send: (projectId: string, sessionId: string, childId: string, text: string) =>
            this.rpc({ type: 'sendChildSession', projectId, sessionId, childId, text }),
        stop: (projectId: string, sessionId: string, childId: string) =>
            this.rpc({ type: 'stopChildSession', projectId, sessionId, childId }),
        report: (projectId: string, sessionId: string, childId: string) =>
            this.rpc({ type: 'reportChildSession', projectId, sessionId, childId }),
    };

    readonly git = {
        status: (projectId: string, sessionId?: string) =>
            this.rpc({ type: 'gitStatus', projectId, ...(sessionId ? { sessionId } : {}) }),
        branches: (projectId: string, sessionId?: string) =>
            this.rpc({ type: 'gitBranches', projectId, ...(sessionId ? { sessionId } : {}) }),
        checkout: (projectId: string, branch: string, sessionId?: string) =>
            this.rpc({ type: 'gitCheckout', projectId, branch, ...(sessionId ? { sessionId } : {}) }),
        diff: (projectId: string, filePath: string, staged?: boolean, sessionId?: string) =>
            this.rpc({
                type: 'gitDiff',
                projectId,
                filePath,
                ...(staged !== undefined ? { staged } : {}),
                ...(sessionId ? { sessionId } : {}),
            }),
        stage: (projectId: string, filePath?: string, unstage?: boolean, sessionId?: string) =>
            this.rpc({
                type: 'gitStage',
                projectId,
                ...(filePath ? { filePath } : {}),
                ...(unstage !== undefined ? { unstage } : {}),
                ...(sessionId ? { sessionId } : {}),
            }),
        commit: (projectId: string, message: string, opts?: { stageAll?: boolean; sessionId?: string }) =>
            this.rpc({ type: 'gitCommit', projectId, message, ...(opts ?? {}) }),
    };

    readonly worktrees = {
        list: (projectId: string) => this.rpc({ type: 'listWorktrees', projectId }),
        create: (input: { projectId: string; sessionId: string; branch?: string; baseRef?: string }) =>
            this.rpc({ type: 'createWorktree', ...input }),
        remove: (projectId: string, worktreePath: string, force?: boolean) =>
            this.rpc({ type: 'removeWorktree', projectId, worktreePath, ...(force ? { force } : {}) }),
    };

    readonly browser = {
        command: (input: Record<string, unknown>) => this.rpc({ type: 'browserCommand', ...input }),
        status: () => this.rpc({ type: 'browserCommand', action: 'status' }),
        open: (url: string) => this.rpc({ type: 'browserCommand', action: 'open', url }),
        navigate: (url: string) => this.rpc({ type: 'browserCommand', action: 'navigate', url }),
        snapshot: () => this.rpc({ type: 'browserCommand', action: 'snapshot' }),
        screenshot: () => this.rpc({ type: 'browserCommand', action: 'screenshot' }),
        click: (locator: string) => this.rpc({ type: 'browserCommand', action: 'click', locator }),
        type: (locator: string, text: string) => this.rpc({ type: 'browserCommand', action: 'type', locator, text }),
        fill: (locator: string, text: string) => this.rpc({ type: 'browserCommand', action: 'fill', locator, text }),
        evaluate: (expression: string) => this.rpc({ type: 'browserCommand', action: 'evaluate', expression }),
        close: () => this.rpc({ type: 'browserCommand', action: 'close' }),
    };

    readonly proxy = {
        /** Set the SDK client's default for subsequent turns. Defaults to false; no app-wide config write. */
        setEnabled: (enabled: boolean): void => { this.builtinProxyEnabled = enabled; this.threadProxyRoutes.clear(); },
        isEnabled: (): boolean => this.builtinProxyEnabled,
        /** Persist a conversation override in Xratu without changing Desktop's defaults. */
        setThreadEnabled: (projectId: string, sessionId: string, enabled: boolean): Promise<XratuThreadSnapshot> =>
            this.proxy.setThreadRoute(projectId, sessionId, enabled ? 'inherit' : 'direct'),
        // Keep the existing reply envelopes for these two compatibility methods.
        status: async () => assertStatus<XratuReply & { status: 'proxyStatus'; proxy: XratuProxyStatus }>(
            await this.rpc({ type: 'proxyGetStatus' }), 'proxyStatus'),
        networkState: async () => assertStatus<XratuReply & { status: 'networkState'; state: XratuNetworkState }>(
            await this.rpc({ type: 'getNetworkState' }), 'networkState'),
        getSettings: async (): Promise<XratuNetworkConfig> => (await this.proxy.networkState()).state.config,
        listNodes: async () => {
            const proxy = (await this.proxy.status()).proxy;
            if (proxy.vaultState === 'locked' || proxy.vaultState === 'error') {
                throw new XratuApiError('Saved proxy subscriptions are locked. Connect to the Xratu Desktop API with keyring access.', 'proxy_vault_locked', 0);
            }
            return proxy.nodes;
        },
        /** Conversation-only route; never rewrites app-wide provider defaults. */
        setThreadRoute: async (projectId: string, sessionId: string, route: XratuProxyRoute): Promise<XratuThreadSnapshot> => {
            const thread = await this.applyThreadProxyRoute(projectId, sessionId, route);
            this.threadProxyRoutes.set(`${projectId}:${sessionId}`, route);
            return thread;
        },
        selectThreadNode: async (projectId: string, sessionId: string, nodeId: string): Promise<XratuThreadSnapshot> => {
            const node = (await this.proxy.listNodes()).find(item => item.id === nodeId);
            if (!node?.enabled) throw new XratuApiError('Proxy node is missing or disabled.', 'proxy_node_unavailable', 0);
            return this.proxy.setThreadRoute(projectId, sessionId, `node:${nodeId}`);
        },
        /** Requires an admin-scoped API token. */
        saveSettings: async (config: XratuNetworkConfig): Promise<XratuSnapshot> =>
            assertStatus<XratuReply & { snapshot: XratuSnapshot }>(
                await this.rpc({ type: 'saveNetworkConfig', config }), 'ok').snapshot,
        /** Requires an admin-scoped API token. */
        selectDefaultNode: async (nodeId: string | null): Promise<XratuProxyStatus> =>
            assertStatus<XratuReply & { proxy: XratuProxyStatus }>(
                await this.rpc({ type: 'proxySelectDefaultNode', nodeId }), 'proxyStatus').proxy,
        /** Requires an admin-scoped API token. */
        setSubsystemRoute: async (subsystem: XratuProxySubsystem, route: XratuProxyRoute): Promise<XratuProxyStatus> =>
            assertStatus<XratuReply & { proxy: XratuProxyStatus }>(
                await this.rpc({ type: 'proxySetSubsystemRoute', subsystem, route }), 'proxyStatus').proxy,
        /** Requires an admin-scoped API token. */
        testNodes: async (options: XratuProxyTestOptions = {}): Promise<XratuProxyStatus> =>
            assertStatus<XratuReply & { proxy: XratuProxyStatus }>(
                await this.rpc({ type: 'proxyTestNodes', ...options }), 'proxyStatus').proxy,
        testRoute: (providerEndpoint?: string) =>
            this.rpc({ type: 'testNetworkRoute', ...(providerEndpoint ? { providerEndpoint } : {}) }),
        findWorkingNode: (input: XratuProxyFindOptions) => this.rpc({ type: 'proxyFindWorkingNode', ...input }),
    };

    readonly skills = {
        list: (projectId?: string) => this.rpc({ type: 'listSkills', ...(projectId ? { projectId } : {}) }),
        read: (dirPath: string, projectId?: string) =>
            this.rpc({ type: 'readSkill', dirPath, ...(projectId ? { projectId } : {}) }),
    };

    readonly instructions = {
        get: (projectId?: string) => this.rpc({ type: 'getInstructions', ...(projectId ? { projectId } : {}) }),
        saveGlobal: (content: string, projectId?: string) =>
            this.rpc({ type: 'saveGlobalInstructions', content, ...(projectId ? { projectId } : {}) }),
    };

    /** Legacy compatibility aliases for callers using the previous `memory` namespace. */
    readonly memory = {
        get: (projectId?: string) => this.rpc({ type: 'getRulesAndMemory', ...(projectId ? { projectId } : {}) }),
        save: (scope: 'global' | 'project', content: string, projectId?: string) =>
            this.rpc({ type: 'saveMemory', scope, content, ...(projectId ? { projectId } : {}) }),
    };

    readonly prs = {
        list: (projectId: string, sessionId: string) => this.rpc({ type: 'listPullRequests', projectId, sessionId }),
        link: (projectId: string, sessionId: string, url: string, watch?: boolean) =>
            this.rpc({ type: 'linkPullRequest', projectId, sessionId, url, ...(watch !== undefined ? { watch } : {}) }),
        refresh: (projectId: string, sessionId: string, url?: string) =>
            this.rpc({ type: 'refreshPullRequest', projectId, sessionId, ...(url ? { url } : {}) }),
    };

    readonly downloads = {
        list: () => this.rpc({ type: 'listDownloads' }),
        start: (input: Record<string, unknown>) => this.rpc({ type: 'startDownload', ...input }),
        action: (id: string, action: 'resume' | 'restart' | 'cancel' | 'remove') =>
            this.rpc({ type: 'downloadAction', id, action }),
    };

    readonly routines = {
        list: () => this.rpc({ type: 'listRoutines' }),
        save: (input: Record<string, unknown>) => this.rpc({ type: 'saveRoutine', ...input }),
        delete: (id: string) => this.rpc({ type: 'deleteRoutine', id }),
        toggle: (id: string, enabled: boolean) => this.rpc({ type: 'toggleRoutine', id, enabled }),
        runNow: (id: string) => this.rpc({ type: 'runRoutineNow', id }),
    };

    readonly usage = {
        get: () => this.rpc({ type: 'getUsageState' }),
    };

    readonly engines = {
        detect: () => this.rpc({ type: 'detectCliEngines' }),
        refreshQuota: (engineId?: Exclude<XratuEngineId, 'xratu'>) =>
            this.rpc({ type: 'refreshCliQuota', ...(engineId ? { engineId } : {}) }),
    };

    readonly tokens = {
        status: () => this.rpc({ type: 'getExternalApiState' }),
        create: (input: { label: string; scopes: XratuScope[]; modeLimit?: XratuMode; ttlDays?: number }) =>
            this.rpc({ type: 'createApiToken', modeLimit: 'ask', ...input }),
        revoke: (tokenId: string) => this.rpc({ type: 'revokeApiToken', tokenId }),
    };
}
