import { randomUUID } from 'node:crypto';
import type http from 'node:http';
import path from 'node:path';
import {
    apiModeLimitSchema,
    clampModeToLimit,
    isModeWithinLimit,
    narrowModeLimit,
    READ_ONLY_BROWSER_ACTIONS,
    type ApiModeLimit,
    type ExternalApiCapabilities,
} from '../shared/api-contracts';
import type { Command, Reply } from '../shared/contracts';
import type { ServiceEvent, ThreadSnapshot, TurnMode } from '../shared/thread-contracts';
import { XRATU_APP_VERSION } from '../shared/version';
import { browserCommandCmd } from '../shared/workflow-contracts';
import type { AuthenticatedCaller } from './external-api-auth';
import type { ExternalCallContext } from './service-core';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26'] as const;
const MAX_MCP_SESSIONS = 256;
const MAX_CALLER_DEPTH = 4;
const MAX_WAIT_MS = 120_000;
const DEFAULT_WAIT_MS = 30_000;

const EAGER_TOOL_NAMES = new Set<string>([
    'xratu_capabilities',
    'xratu_run_task',
    'xratu_thread_read',
    'xratu_thread_wait',
    'xratu_tool_search',
    'xratu_tool_call',
]);

export interface ExternalMcpHost {
    handle(command: Command, external?: ExternalCallContext): Promise<Reply>;
    subscribeEvents(listener: (event: ServiceEvent) => void): () => void;
    getCapabilities(): ExternalApiCapabilities;
}

interface McpToolDef {
    readonly name: string;
    readonly title: string;
    readonly description: string;
    readonly readOnly?: boolean;
    readonly mutating?: boolean;
    readonly inputSchema: Record<string, unknown>;
    readonly execute: (
        args: Record<string, unknown>,
        ctx: McpCallContext,
    ) => Promise<McpToolOutput>;
}

interface McpToolOutput {
    readonly text: string;
    readonly structured?: unknown;
    readonly isError?: boolean;
}

interface McpCallContext {
    readonly caller: AuthenticatedCaller;
    readonly external: ExternalCallContext;
    readonly modeLimit: ApiModeLimit;
    readonly sessionId: string;
    readonly depth: number;
    readonly signal: AbortSignal;
}

interface McpSessionState {
    readonly id: string;
    readonly callerId: string;
    readonly createdAt: number;
    readonly loadedTools: Set<string>;
}

function asString(v: unknown): string | undefined {
    return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function asBool(v: unknown): boolean | undefined {
    return typeof v === 'boolean' ? v : undefined;
}

function asInt(v: unknown): number | undefined {
    return typeof v === 'number' && Number.isInteger(v) ? v : undefined;
}

function okResult(data: unknown, summary?: string): McpToolOutput {
    return {
        text: summary ?? JSON.stringify(data, null, 2),
        structured: data,
    };
}

function errResult(message: string, details?: unknown): McpToolOutput {
    return {
        text: details ? `${message}\n${JSON.stringify(details, null, 2)}` : message,
        structured: details ? { error: message, details } : { error: message },
        isError: true,
    };
}

function formatReplyError(reply: Reply): string {
    if (reply.status === 'error') {
        return reply.detail ? `${reply.code}: ${reply.detail}` : reply.code;
    }
    return `Unexpected reply status: ${reply.status}`;
}

function parseMode(raw: unknown): TurnMode | undefined {
    const parsed = apiModeLimitSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
}

function assertWritable(ctx: McpCallContext, toolName: string): McpToolOutput | null {
    if (ctx.modeLimit === 'plan') {
        return errResult(`Tool "${toolName}" is blocked under the caller's "plan" (read-only) mode limit.`);
    }
    return null;
}

function summarizeThread(thread: ThreadSnapshot) {
    const lastAssistant = [...thread.messages].reverse().find((m) => m.role === 'assistant');
    const run = thread.run;
    return {
        projectId: thread.projectId,
        sessionId: thread.sessionId,
        title: thread.title ?? null,
        status: run ? (run.stopping ? 'stopping' : 'running') : 'idle',
        activeRunId: run?.id ?? null,
        mode: run?.mode ?? lastAssistant?.mode ?? null,
        engineId: run?.engineId ?? thread.engineId ?? null,
        model: thread.model,
        worktreePath: thread.worktreePath ?? null,
        worktreeBranch: thread.worktreeBranch ?? null,
        messageCount: thread.messages.length,
        activeText: run?.text ?? null,
        lastAssistant: lastAssistant ? {
            id: lastAssistant.id,
            status: lastAssistant.status,
            content: lastAssistant.content,
            errorKey: lastAssistant.errorKey,
            errorDetail: lastAssistant.errorDetail,
            usage: lastAssistant.usage,
            edits: lastAssistant.edits ?? (lastAssistant.edit ? [lastAssistant.edit] : []),
        } : null,
        pendingApproval: run?.pendingApproval ?? null,
        pendingQuestion: run?.pendingQuestion ?? null,
        pendingSecretRequest: run?.pendingSecretRequest ?? null,
        proposedPlan: run?.proposedPlan ?? lastAssistant?.proposedPlan ?? null,
        queuedTurns: run?.queued ?? [],
    };
}

export class ExternalMcpServer {
    private readonly sessions = new Map<string, McpSessionState>();
    private readonly inFlightCalls = new Map<string, AbortController>();
    private readonly tools: readonly McpToolDef[];
    private readonly toolMap: ReadonlyMap<string, McpToolDef>;

    constructor(private readonly host: ExternalMcpHost) {
        this.tools = this.buildTools();
        this.toolMap = new Map(this.tools.map((tool) => [tool.name, tool]));
    }

    revokeCallerSessions(callerId: string): void {
        for (const [sid, session] of [...this.sessions.entries()]) {
            if (session.callerId !== callerId) continue;
            this.sessions.delete(sid);
            for (const [key, ctrl] of [...this.inFlightCalls.entries()]) {
                if (key.startsWith(`${sid}:`)) {
                    ctrl.abort();
                    this.inFlightCalls.delete(key);
                }
            }
        }
    }

    private createSession(callerId: string): McpSessionState {
        const id = randomUUID();
        const created: McpSessionState = {
            id,
            callerId,
            createdAt: Date.now(),
            loadedTools: new Set<string>(),
        };
        this.sessions.set(id, created);
        while (this.sessions.size > MAX_MCP_SESSIONS) {
            const oldest = this.sessions.keys().next().value;
            if (!oldest) break;
            this.sessions.delete(oldest);
        }
        return created;
    }

    private lookupSession(sessionIdHeader: string | undefined, callerId: string): McpSessionState | undefined {
        if (!sessionIdHeader) return undefined;
        const existing = this.sessions.get(sessionIdHeader);
        if (!existing || existing.callerId !== callerId) return undefined;
        // Refresh LRU order.
        this.sessions.delete(sessionIdHeader);
        this.sessions.set(sessionIdHeader, existing);
        return existing;
    }

    private isToolListed(session: McpSessionState, name: string): boolean {
        return EAGER_TOOL_NAMES.has(name) || session.loadedTools.has(name);
    }

    private async waitForThreadOutcome(
        projectId: string,
        sessionId: string,
        timeoutMs: number,
        signal: AbortSignal,
        external: ExternalCallContext,
        expectedRunId?: string,
    ): Promise<{ outcome: 'idle' | 'needs_approval' | 'needs_answer' | 'timeout'; thread?: ThreadSnapshot }> {
        const readNow = async (): Promise<ThreadSnapshot | undefined> => {
            const reply = await this.host.handle({ type: 'readThread', projectId, sessionId }, external);
            return reply.status === 'thread' ? reply.thread : undefined;
        };

        const classify = (thread: ThreadSnapshot | undefined) => {
            if (!thread) return undefined;
            if (expectedRunId) {
                if (thread.run?.id === expectedRunId) {
                    if (thread.run.pendingApproval) return { outcome: 'needs_approval' as const, thread };
                    if (thread.run.pendingQuestion || thread.run.pendingSecretRequest) return { outcome: 'needs_answer' as const, thread };
                    return undefined;
                }
                const finishedMatch = thread.messages.some((m) => m.role === 'assistant' && m.id === expectedRunId);
                if (finishedMatch) return { outcome: 'idle' as const, thread };
                if (!thread.run) return { outcome: 'idle' as const, thread };
                return undefined;
            }
            if (thread.run?.pendingApproval) return { outcome: 'needs_approval' as const, thread };
            if (thread.run?.pendingQuestion || thread.run?.pendingSecretRequest) return { outcome: 'needs_answer' as const, thread };
            if (!thread.run) return { outcome: 'idle' as const, thread };
            return undefined;
        };

        const boundedTimeout = Math.max(500, Math.min(MAX_WAIT_MS, timeoutMs));
        return new Promise((resolve) => {
            let settled = false;
            const finish = (result: { outcome: 'idle' | 'needs_approval' | 'needs_answer' | 'timeout'; thread?: ThreadSnapshot }) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                unsubscribe();
                signal.removeEventListener('abort', onAbort);
                resolve(result);
            };

            // Subscribe BEFORE reading initial state to avoid missing fast turn completions (TOCTOU).
            const unsubscribe = this.host.subscribeEvents((event) => {
                if (event.type === 'threadUpdated' && event.thread.projectId === projectId && event.thread.sessionId === sessionId) {
                    const hit = classify(event.thread);
                    if (hit) finish(hit);
                    return;
                }
                if (event.type === 'attentionChanged') {
                    void readNow().then((thread) => {
                        const hit = classify(thread);
                        if (hit) finish(hit);
                    }).catch(() => undefined);
                }
            });

            const onAbort = () => {
                void readNow().then((thread) => finish({ outcome: 'timeout', thread })).catch(() => finish({ outcome: 'timeout' }));
            };
            signal.addEventListener('abort', onAbort, { once: true });

            const timer = setTimeout(() => {
                void readNow().then((thread) => finish({ outcome: 'timeout', thread })).catch(() => finish({ outcome: 'timeout' }));
            }, boundedTimeout);

            void readNow().then((thread) => {
                const hit = classify(thread);
                if (hit) finish(hit);
            }).catch(() => undefined);
        });
    }

    private async resolveProjectId(
        args: Record<string, unknown>,
        ctx: McpCallContext,
    ): Promise<{ projectId?: string; error?: string }> {
        const explicitId = asString(args.projectId);
        if (explicitId) return { projectId: explicitId };
        const projectPathRaw = asString(args.projectPath);
        if (projectPathRaw) {
            const resolvedPath = path.resolve(projectPathRaw);
            const snap = await this.host.handle({ type: 'read' }, ctx.external);
            if (snap.status === 'ok') {
                const alreadyOpen = snap.snapshot.projects.find((p) => p.path === resolvedPath);
                if (alreadyOpen) return { projectId: alreadyOpen.id };
            }
            if (ctx.modeLimit === 'plan') {
                return { error: `Project "${resolvedPath}" is not registered yet; opening a new project folder is blocked under "plan" mode.` };
            }
            const opened = await this.host.handle({ type: 'open', path: resolvedPath }, ctx.external);
            if (opened.status === 'ok') {
                const matched = opened.snapshot.projects.find((p) => p.path === resolvedPath) ?? opened.snapshot.projects[0];
                if (matched) return { projectId: matched.id };
            }
            return { error: formatReplyError(opened) };
        }
        const snap = await this.host.handle({ type: 'read' }, ctx.external);
        if (snap.status === 'ok' && snap.snapshot.projects[0]) {
            return { projectId: snap.snapshot.projects[0].id };
        }
        if (ctx.modeLimit === 'plan') {
            return { error: 'No project available. Pass an existing projectId.' };
        }
        const scratch = await this.host.handle({ type: 'openScratch' }, ctx.external);
        if (scratch.status === 'ok') {
            const scratchProj = scratch.snapshot.projects.find((p) => p.scratch) ?? scratch.snapshot.projects[0];
            if (scratchProj) return { projectId: scratchProj.id };
        }
        return { error: 'No project available. Pass projectId or projectPath.' };
    }

    private buildTools(): readonly McpToolDef[] {
        const tools: McpToolDef[] = [
            // -- Eager core tools --
            {
                name: 'xratu_capabilities',
                title: 'Inspect Xratu capabilities',
                description: 'List configured engines (xratu, claude, codex, opencode, antigravity), saved provider connections, projects, proxy status, and desktop capabilities.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        includeEngines: { type: 'boolean', description: 'Detect installed CLI engines (may take 1-2s).' },
                    },
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const [snap, proxy, engines] = await Promise.all([
                        this.host.handle({ type: 'read' }, ctx.external),
                        this.host.handle({ type: 'proxyGetStatus' }, ctx.external),
                        asBool(args.includeEngines) ? this.host.handle({ type: 'detectCliEngines' }, ctx.external) : Promise.resolve(undefined),
                    ]);
                    if (snap.status !== 'ok') return errResult(formatReplyError(snap));
                    return okResult({
                        caller: {
                            id: ctx.caller.id,
                            label: ctx.caller.label,
                            scopes: ctx.caller.scopes,
                            modeLimit: ctx.modeLimit,
                        },
                        capabilities: this.host.getCapabilities(),
                        locale: snap.snapshot.locale,
                        activeConnectionId: snap.snapshot.activeConnectionId ?? null,
                        engineConfig: snap.snapshot.engineConfig ?? null,
                        connections: (snap.snapshot.connections ?? []).map((c) => ({
                            id: c.id,
                            label: c.label,
                            providerId: c.providerId,
                            endpoint: c.endpoint,
                            model: c.model,
                            auth: c.auth ?? null,
                        })),
                        projects: snap.snapshot.projects.map((p) => ({
                            id: p.id,
                            name: p.name,
                            path: p.path,
                            scratch: Boolean(p.scratch),
                            gitBranch: p.gitBranch ?? null,
                            activeSessionId: p.sessionId ?? null,
                        })),
                        proxy: proxy.status === 'proxyStatus' ? {
                            coreState: proxy.proxy.coreState,
                            mode: proxy.proxy.mode,
                            activeNodeName: proxy.proxy.activeNodeName ?? null,
                            offline: proxy.proxy.offline,
                        } : null,
                        ...(engines?.status === 'cliEngines' ? { cliEngines: engines.engines } : {}),
                        deferredToolCategories: [
                            'projects & files (xratu_project_*)',
                            'threads & steering (xratu_thread_*)',
                            'sub-sessions (xratu_subagent_*)',
                            'git & worktrees (xratu_git_*, xratu_worktree_*)',
                            'shared browser (xratu_browser_command)',
                            'proxy & network (xratu_proxy_*, xratu_network_test)',
                            'skills, memory, PRs, downloads, routines, usage',
                        ],
                    });
                },
            },
            {
                name: 'xratu_run_task',
                title: 'Run a task in Xratu',
                description: 'Run a coding or agent task through Xratu with its full engine, tools, skills, memory, proxy, and browser stack. Opens or selects a project, starts a turn, and optionally waits for completion or approval.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        prompt: { type: 'string', description: 'Task prompt to send to Xratu.' },
                        projectId: { type: 'string', description: 'Existing Xratu project UUID.' },
                        projectPath: { type: 'string', description: 'Filesystem path to open as a project.' },
                        sessionId: { type: 'string', description: 'Existing thread UUID to continue. Omit to create a fresh thread.' },
                        newThread: { type: 'boolean', description: 'Force creating a new thread (default true when sessionId is omitted).' },
                        engineId: { type: 'string', enum: ['xratu', 'opencode', 'claude', 'codex', 'antigravity'] },
                        connectionId: { type: 'string', description: 'Saved provider connection ID (for xratu engine).' },
                        model: { type: 'string', description: 'Explicit model ID override.' },
                        mode: { type: 'string', enum: ['plan', 'ask', 'auto-edit', 'auto', 'full'], description: 'Execution mode (bounded by caller modeLimit).' },
                        thinkingLevel: { type: 'string', enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
                        wait: { type: 'boolean', description: 'Wait for turn completion or approval pause (default true).' },
                        timeoutMs: { type: 'integer', minimum: 500, maximum: 120000 },
                    },
                    required: ['prompt'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    if (ctx.depth >= MAX_CALLER_DEPTH) {
                        return errResult(`Caller recursion depth limit (${MAX_CALLER_DEPTH}) exceeded.`);
                    }
                    const prompt = asString(args.prompt);
                    if (!prompt) return errResult('prompt is required.');
                    const requestedMode = parseMode(args.mode) ?? clampModeToLimit('ask', ctx.modeLimit);
                    if (!isModeWithinLimit(requestedMode, ctx.modeLimit)) {
                        return errResult(`Requested mode "${requestedMode}" exceeds caller mode limit "${ctx.modeLimit}".`);
                    }

                    const resolvedProject = await this.resolveProjectId(args, ctx);
                    if (!resolvedProject.projectId) {
                        return errResult(resolvedProject.error ?? 'Could not resolve project.');
                    }
                    const projectId = resolvedProject.projectId;

                    const snap = await this.host.handle({ type: 'read' }, ctx.external);
                    if (snap.status !== 'ok') return errResult(formatReplyError(snap));
                    const project = snap.snapshot.projects.find((p) => p.id === projectId);
                    if (!project) return errResult(`Project ${projectId} not found.`);

                    let sessionId = asString(args.sessionId) ?? null;
                    let savedThreadEngine: 'xratu' | 'opencode' | 'claude' | 'codex' | 'antigravity' | undefined;
                    let savedThreadModel: string | undefined;
                    let savedThreadConnectionId: string | undefined;
                    if (sessionId && (!asString(args.engineId) || !asString(args.model) || !asString(args.connectionId))) {
                        const existingReply = await this.host.handle({ type: 'readThread', projectId, sessionId }, ctx.external);
                        if (existingReply.status === 'thread') {
                            const t = existingReply.thread;
                            savedThreadEngine = t.composerModel?.engineId ?? t.engineId;
                            if (t.composerModel && (!savedThreadEngine || t.composerModel.engineId === savedThreadEngine)) {
                                savedThreadModel = t.composerModel.model;
                                if (t.composerModel.engineId === 'xratu') {
                                    savedThreadConnectionId = t.composerModel.connectionId;
                                }
                            }
                        }
                    }
                    if (!sessionId && asBool(args.newThread) !== false) {
                        const created = await this.host.handle({ type: 'newThread', projectId }, ctx.external);
                        if (created.status === 'ok') {
                            const updatedProj = created.snapshot.projects.find((p) => p.id === projectId);
                            sessionId = updatedProj?.sessionId ?? null;
                        }
                    }

                    const engineId = (asString(args.engineId) as 'xratu' | 'opencode' | 'claude' | 'codex' | 'antigravity' | undefined)
                        ?? savedThreadEngine
                        ?? snap.snapshot.engineConfig?.activeEngine
                        ?? 'xratu';

                    let endpoint = 'http://127.0.0.1:11434';
                    const sameEngineSavedModel = savedThreadEngine === engineId ? savedThreadModel : undefined;
                    let model = asString(args.model)
                        ?? sameEngineSavedModel
                        ?? (engineId !== 'xratu' ? snap.snapshot.engineConfig?.cliModels?.[engineId] : undefined)
                        ?? engineId;
                    let connectionId = asString(args.connectionId)
                        ?? (engineId === 'xratu' ? savedThreadConnectionId : undefined);

                    if (engineId === 'xratu') {
                        const connections = snap.snapshot.connections ?? [];
                        let conn;
                        if (connectionId) {
                            conn = connections.find((c) => c.id === connectionId);
                            if (!conn) {
                                return errResult(`Saved connection "${connectionId}" was not found. Call xratu_capabilities to list valid connection IDs.`);
                            }
                        } else {
                            conn = (project.modelOverride ? connections.find((c) => c.id === project.modelOverride?.connectionId) : undefined)
                                ?? (snap.snapshot.activeConnectionId ? connections.find((c) => c.id === snap.snapshot.activeConnectionId) : undefined)
                                ?? connections[0];
                        }
                        if (conn) {
                            endpoint = conn.endpoint;
                            const overrideModel = project.modelOverride?.connectionId === conn.id
                                ? project.modelOverride.model
                                : undefined;
                            const matchingSavedModel = sameEngineSavedModel
                                && (!savedThreadConnectionId || savedThreadConnectionId === conn.id)
                                ? sameEngineSavedModel
                                : undefined;
                            model = asString(args.model) ?? matchingSavedModel ?? overrideModel ?? conn.model;
                            connectionId = conn.id;
                        } else if (project.connection) {
                            endpoint = project.connection.endpoint;
                            model = asString(args.model) ?? sameEngineSavedModel ?? project.connection.model;
                        } else {
                            return errResult('No active model connection configured in Xratu. Configure a provider in Settings -> Models or specify a CLI engineId.');
                        }
                    }

                    const runId = randomUUID();
                    const thinkingLevel = asString(args.thinkingLevel) as 'none' | 'low' | 'medium' | 'high' | 'max' | undefined;
                    const started = await this.host.handle({
                        type: 'startTurn',
                        projectId,
                        sessionId,
                        runId,
                        endpoint,
                        model,
                        ...(connectionId ? { connectionId } : {}),
                        engineId,
                        mode: requestedMode,
                        ...(thinkingLevel ? { thinkingLevel } : {}),
                        prompt,
                    }, ctx.external);
                    if (started.status !== 'thread') return errResult(formatReplyError(started));
                    const activeSessionId = started.thread.sessionId;
                    if (!activeSessionId) return errResult('Thread session ID was not created.');

                    if (asBool(args.wait) === false) {
                        return okResult({
                            outcome: 'started',
                            projectId,
                            sessionId: activeSessionId,
                            runId,
                            thread: summarizeThread(started.thread),
                        });
                    }

                    const onCancelStop = () => {
                        void this.host.handle({
                            type: 'stopTurn',
                            projectId,
                            sessionId: activeSessionId,
                            runId,
                        }, ctx.external).catch(() => undefined);
                    };
                    ctx.signal.addEventListener('abort', onCancelStop, { once: true });
                    let waited;
                    try {
                        waited = await this.waitForThreadOutcome(
                            projectId,
                            activeSessionId,
                            asInt(args.timeoutMs) ?? DEFAULT_WAIT_MS,
                            ctx.signal,
                            ctx.external,
                            runId,
                        );
                    } finally {
                        ctx.signal.removeEventListener('abort', onCancelStop);
                    }
                    if (ctx.signal.aborted) {
                        await this.host.handle({
                            type: 'stopTurn',
                            projectId,
                            sessionId: activeSessionId,
                            runId,
                        }, ctx.external).catch(() => undefined);
                    }
                    return okResult({
                        outcome: ctx.signal.aborted ? 'cancelled' : waited.outcome,
                        projectId,
                        sessionId: activeSessionId,
                        runId,
                        thread: waited.thread ? summarizeThread(waited.thread) : summarizeThread(started.thread),
                    });
                },
            },
            {
                name: 'xratu_thread_read',
                title: 'Read a Xratu thread',
                description: 'Read a thread transcript, active run status, pending approval or question, edits, and usage.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                        includeMessages: { type: 'boolean', description: 'Include full message list (default false; summary always includes lastAssistant).' },
                    },
                    required: ['projectId'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    if (!projectId) return errResult('projectId is required.');
                    const sessionId = asString(args.sessionId);
                    const reply = await this.host.handle({
                        type: 'readThread',
                        projectId,
                        ...(sessionId ? { sessionId } : {}),
                    }, ctx.external);
                    if (reply.status !== 'thread') return errResult(formatReplyError(reply));
                    return okResult(
                        asBool(args.includeMessages)
                            ? { ...summarizeThread(reply.thread), messages: reply.thread.messages }
                            : summarizeThread(reply.thread),
                    );
                },
            },
            {
                name: 'xratu_thread_wait',
                title: 'Wait for a Xratu thread turn',
                description: 'Wait until a running Xratu thread finishes, pauses for approval, asks a question, or hits timeoutMs.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                        runId: { type: 'string', description: 'Optional expected run UUID to wait on.' },
                        timeoutMs: { type: 'integer', minimum: 500, maximum: 120000 },
                    },
                    required: ['projectId', 'sessionId'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const sessionId = asString(args.sessionId);
                    if (!projectId || !sessionId) return errResult('projectId and sessionId are required.');
                    const waited = await this.waitForThreadOutcome(
                        projectId,
                        sessionId,
                        asInt(args.timeoutMs) ?? DEFAULT_WAIT_MS,
                        ctx.signal,
                        ctx.external,
                        asString(args.runId),
                    );
                    return okResult({
                        outcome: waited.outcome,
                        thread: waited.thread ? summarizeThread(waited.thread) : null,
                    });
                },
            },
            {
                name: 'xratu_tool_search',
                title: 'Search deferred Xratu tools',
                description: 'Search and load additional Xratu tools (projects, files, threads, approvals, subagents, git, worktrees, browser, proxy, skills, PRs, downloads, routines, usage). Call xratu_tool_call with any returned tool name.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        query: { type: 'string', description: 'Keywords or tool name to search for.' },
                    },
                    required: ['query'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const query = (asString(args.query) ?? '').toLowerCase();
                    const terms = query.split(/[^a-z0-9_]+/u).filter(Boolean);
                    const session = this.sessions.get(ctx.sessionId);
                    const matches = this.tools
                        .filter((t) => t.name !== 'xratu_tool_search' && t.name !== 'xratu_tool_call')
                        .filter((t) => !(ctx.modeLimit === 'plan' && t.mutating))
                        .map((tool) => {
                            if (terms.length === 0) return { tool, score: 1 };
                            const name = tool.name.toLowerCase();
                            const desc = `${tool.title} ${tool.description}`.toLowerCase();
                            let score = 0;
                            for (const term of terms) {
                                if (name === term) score += 100;
                                else if (name.includes(term)) score += 5;
                                else if (desc.includes(term)) score += 2;
                            }
                            return { tool, score };
                        })
                        .filter((entry) => entry.score > 0)
                        .sort((a, b) => b.score - a.score)
                        .slice(0, 12);

                    for (const match of matches) {
                        session?.loadedTools.add(match.tool.name);
                    }
                    return okResult({
                        tools: matches.map(({ tool }) => ({
                            name: tool.name,
                            title: tool.title,
                            description: tool.description,
                            readOnly: Boolean(tool.readOnly),
                            inputSchema: tool.inputSchema,
                        })),
                    });
                },
            },
            {
                name: 'xratu_tool_call',
                title: 'Call a deferred Xratu tool',
                description: 'Invoke any Xratu tool discovered via xratu_tool_search by exact name and arguments.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        name: { type: 'string', description: 'Exact Xratu tool name.' },
                        arguments: { type: 'object', description: 'Arguments object for the tool.' },
                    },
                    required: ['name'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const name = asString(args.name);
                    if (!name || name === 'xratu_tool_call') return errResult('Valid target tool name is required.');
                    const target = this.toolMap.get(name);
                    if (!target) return errResult(`Unknown Xratu tool "${name}". Call xratu_tool_search first.`);
                    const targetArgs = args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
                        ? (args.arguments as Record<string, unknown>)
                        : {};
                    return this.invokeTool(target, targetArgs, ctx);
                },
            },

            // -- Deferred: Projects & Files --
            {
                name: 'xratu_project_list',
                title: 'List Xratu projects',
                description: 'List all projects registered in Xratu.',
                readOnly: true,
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                execute: async (_args, ctx) => {
                    const reply = await this.host.handle({ type: 'read' }, ctx.external);
                    return reply.status === 'ok' ? okResult({ projects: reply.snapshot.projects }) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_project_open',
                title: 'Open a folder as a Xratu project',
                description: 'Register and select a filesystem folder as a Xratu project.',
                mutating: true,
                inputSchema: {
                    type: 'object',
                    properties: { path: { type: 'string' } },
                    required: ['path'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const folderRaw = asString(args.path);
                    if (!folderRaw) return errResult('path is required.');
                    const resolved = path.resolve(folderRaw);
                    const reply = await this.host.handle({ type: 'open', path: resolved }, ctx.external);
                    if (reply.status !== 'ok') return errResult(formatReplyError(reply));
                    const project = reply.snapshot.projects.find((p) => p.path === resolved) ?? reply.snapshot.projects[0];
                    return okResult({ project });
                },
            },
            {
                name: 'xratu_project_files',
                title: 'List workspace files',
                description: 'List indexed files inside a Xratu project (or thread worktree).',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                    },
                    required: ['projectId'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    if (!projectId) return errResult('projectId is required.');
                    const sessionId = asString(args.sessionId);
                    const reply = await this.host.handle({
                        type: 'listWorkspaceFiles',
                        projectId,
                        ...(sessionId ? { sessionId } : {}),
                    }, ctx.external);
                    return reply.status === 'workspaceFiles' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_project_read_file',
                title: 'Read a project file',
                description: 'Read a workspace-contained file inside a Xratu project.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        filePath: { type: 'string' },
                        sessionId: { type: 'string' },
                    },
                    required: ['projectId', 'filePath'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const filePath = asString(args.filePath);
                    if (!projectId || !filePath) return errResult('projectId and filePath are required.');
                    const sessionId = asString(args.sessionId);
                    const reply = await this.host.handle({
                        type: 'readFileContent',
                        projectId,
                        filePath,
                        ...(sessionId ? { sessionId } : {}),
                    }, ctx.external);
                    return reply.status === 'fileContent' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_project_search',
                title: 'Search text inside a project',
                description: 'Search project files using Xratu ripgrep/Node search.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        query: { type: 'string' },
                        sessionId: { type: 'string' },
                    },
                    required: ['projectId', 'query'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const query = asString(args.query);
                    if (!projectId || !query) return errResult('projectId and query are required.');
                    const sessionId = asString(args.sessionId);
                    const reply = await this.host.handle({
                        type: 'searchProjectContent',
                        projectId,
                        query,
                        ...(sessionId ? { sessionId } : {}),
                    }, ctx.external);
                    return reply.status === 'searchMatches' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },

            // -- Deferred: Threads, Approvals & Steering --
            {
                name: 'xratu_thread_list',
                title: 'List threads in a project',
                description: 'List threads in a project with pagination or search across threads.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        offset: { type: 'integer', minimum: 0 },
                        query: { type: 'string', description: 'Optional full-text search query.' },
                    },
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const query = asString(args.query);
                    const projectId = asString(args.projectId);
                    if (query) {
                        const reply = await this.host.handle({
                            type: 'searchThreads',
                            query,
                            ...(projectId ? { projectId } : {}),
                        }, ctx.external);
                        return reply.status === 'threadSearch' ? okResult(reply) : errResult(formatReplyError(reply));
                    }
                    if (!projectId) return errResult('projectId is required when query is omitted.');
                    const reply = await this.host.handle({
                        type: 'listThreads',
                        projectId,
                        offset: asInt(args.offset) ?? 0,
                    }, ctx.external);
                    return reply.status === 'threads' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_thread_stop',
                title: 'Stop a running thread turn',
                description: 'Cancel the currently executing turn on a thread.',
                mutating: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                        runId: { type: 'string', description: 'Optional active run UUID (auto-resolved if omitted).' },
                    },
                    required: ['projectId', 'sessionId'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const sessionId = asString(args.sessionId);
                    if (!projectId || !sessionId) return errResult('projectId and sessionId are required.');
                    let runId = asString(args.runId);
                    if (!runId) {
                        const current = await this.host.handle({ type: 'readThread', projectId, sessionId }, ctx.external);
                        if (current.status === 'thread') runId = current.thread.run?.id;
                    }
                    if (!runId) return errResult('Thread has no active run to stop.');
                    const reply = await this.host.handle({ type: 'stopTurn', projectId, sessionId, runId }, ctx.external);
                    return reply.status === 'thread' ? okResult(summarizeThread(reply.thread)) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_thread_steer',
                title: 'Steer or queue a follow-up on a busy thread',
                description: 'Send mid-turn steering or queue a follow-up message on a running thread.',
                mutating: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                        runId: { type: 'string', description: 'Optional active run UUID (auto-resolved if omitted).' },
                        prompt: { type: 'string' },
                        mode: { type: 'string', enum: ['steer', 'queue'] },
                    },
                    required: ['projectId', 'sessionId', 'prompt'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const sessionId = asString(args.sessionId);
                    const prompt = asString(args.prompt);
                    if (!projectId || !sessionId || !prompt) return errResult('projectId, sessionId, and prompt are required.');
                    let runId = asString(args.runId);
                    if (!runId) {
                        const current = await this.host.handle({ type: 'readThread', projectId, sessionId }, ctx.external);
                        if (current.status === 'thread') runId = current.thread.run?.id;
                    }
                    if (!runId) return errResult('Thread has no active run to steer.');
                    const mode = args.mode === 'queue' ? 'queue' : 'steer';
                    const reply = await this.host.handle({
                        type: 'steerTurn',
                        projectId,
                        sessionId,
                        runId,
                        itemId: randomUUID(),
                        text: prompt,
                        mode,
                    }, ctx.external);
                    return reply.status === 'thread' ? okResult(summarizeThread(reply.thread)) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_thread_approve',
                title: 'Approve or deny a pending tool approval',
                description: 'Resolve a pending approval batch on a thread using its single-use approvalId.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                        runId: { type: 'string', description: 'Optional active run UUID (auto-resolved if omitted).' },
                        approvalId: { type: 'string' },
                        decision: { type: 'string', enum: ['once', 'session', 'project', 'deny'] },
                        decisions: { type: 'object', description: 'Optional per-toolCallId boolean map; defaults to applying decision to all pending items.' },
                        feedback: { type: 'string' },
                    },
                    required: ['projectId', 'sessionId', 'approvalId', 'decision'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const decision = asString(args.decision);
                    if (!decision || !['once', 'session', 'project', 'deny'].includes(decision)) {
                        return errResult('decision must be one of: once, session, project, deny.');
                    }
                    if (decision === 'project' && !ctx.caller.scopes.includes('admin')) {
                        return errResult('Persisting project-wide approval rules ("project") requires "admin" scope.');
                    }
                    const projectId = asString(args.projectId);
                    const sessionId = asString(args.sessionId);
                    const approvalId = asString(args.approvalId);
                    if (!projectId || !sessionId || !approvalId) {
                        return errResult('projectId, sessionId, and approvalId are required.');
                    }
                    const current = await this.host.handle({ type: 'readThread', projectId, sessionId }, ctx.external);
                    const run = current.status === 'thread' ? current.thread.run : null;
                    const runId = asString(args.runId) ?? run?.id;
                    if (!runId) return errResult('Thread has no active run with a pending approval.');

                    const approve = decision !== 'deny';
                    const decisions: Record<string, boolean> = {};
                    if (args.decisions && typeof args.decisions === 'object' && !Array.isArray(args.decisions)) {
                        for (const [k, v] of Object.entries(args.decisions as Record<string, unknown>)) {
                            if (typeof v === 'boolean') decisions[k] = v;
                        }
                    } else if (run?.pendingApproval?.approvals) {
                        for (const item of run.pendingApproval.approvals) {
                            decisions[item.toolCallId] = approve;
                        }
                    }

                    // Enforce final per-item approval semantics before dispatch.
                    const approvesAnything = Object.values(decisions).some(Boolean);
                    if (decision === 'deny' && approvesAnything) {
                        return errResult('decision="deny" cannot include true entries in decisions.');
                    }
                    if (approvesAnything || decision === 'session' || decision === 'project') {
                        const blocked = assertWritable(ctx, 'xratu_thread_approve');
                        if (blocked) return blocked;
                    }

                    const feedback = asString(args.feedback);
                    const reply = await this.host.handle({
                        type: 'decideApproval',
                        projectId,
                        sessionId,
                        runId,
                        approvalId,
                        decisions,
                        ...(decision === 'session' ? { sessionApprove: true } : {}),
                        ...(decision === 'project' ? { allowProject: true } : {}),
                        ...(feedback ? { feedback } : {}),
                    }, ctx.external);
                    return reply.status === 'thread' ? okResult(summarizeThread(reply.thread)) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_thread_answer_question',
                title: 'Answer a pending agent question',
                description: 'Answer a pending structured user question raised by a thread.',
                mutating: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                        runId: { type: 'string', description: 'Optional active run UUID (auto-resolved if omitted).' },
                        questionId: { type: 'string' },
                        answers: { type: 'object', description: 'Map of question item ID to string or string[] answer.' },
                        cancelled: { type: 'boolean' },
                    },
                    required: ['projectId', 'sessionId', 'questionId', 'answers'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const sessionId = asString(args.sessionId);
                    const questionId = asString(args.questionId);
                    const rawAnswers = args.answers;
                    if (!projectId || !sessionId || !questionId || !rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) {
                        return errResult('projectId, sessionId, questionId, and answers object are required.');
                    }
                    let runId = asString(args.runId);
                    if (!runId) {
                        const current = await this.host.handle({ type: 'readThread', projectId, sessionId }, ctx.external);
                        if (current.status === 'thread') runId = current.thread.run?.id;
                    }
                    if (!runId) return errResult('Thread has no active run waiting on a question.');
                    const answers: Record<string, string[]> = {};
                    for (const [k, v] of Object.entries(rawAnswers as Record<string, unknown>)) {
                        if (typeof v === 'string') answers[k] = [v];
                        else if (Array.isArray(v)) answers[k] = v.filter((item): item is string => typeof item === 'string');
                    }
                    const reply = await this.host.handle({
                        type: 'answerQuestion',
                        projectId,
                        sessionId,
                        runId,
                        questionId,
                        answers,
                        ...(asBool(args.cancelled) ? { cancelled: true } : {}),
                    }, ctx.external);
                    return reply.status === 'thread' ? okResult(summarizeThread(reply.thread)) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_attention_list',
                title: 'List pending approvals across all projects',
                description: 'List every thread waiting for approval or user input across all projects.',
                readOnly: true,
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                execute: async (_args, ctx) => {
                    const reply = await this.host.handle({ type: 'listAttention' }, ctx.external);
                    return reply.status === 'attention' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },

            // -- Deferred: Sub-sessions --
            {
                name: 'xratu_subagent_spawn',
                title: 'Spawn a durable child sub-session',
                description: 'Launch an isolated child sub-agent (explore, verify, general, or custom profile) with optional Git worktree isolation and engine/model override.',
                mutating: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                        profile: { type: 'string', description: 'Agent profile name (default general).' },
                        prompt: { type: 'string' },
                        isolation: { type: 'string', enum: ['shared', 'worktree'] },
                        engineId: { type: 'string', enum: ['xratu', 'opencode', 'claude', 'codex', 'antigravity'] },
                        connectionId: { type: 'string' },
                        model: { type: 'string' },
                    },
                    required: ['projectId', 'sessionId', 'prompt'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    if (ctx.depth >= MAX_CALLER_DEPTH) {
                        return errResult(`Caller recursion depth limit (${MAX_CALLER_DEPTH}) exceeded.`);
                    }
                    const projectId = asString(args.projectId);
                    const sessionId = asString(args.sessionId);
                    const prompt = asString(args.prompt);
                    if (!projectId || !sessionId || !prompt) return errResult('projectId, sessionId, and prompt are required.');
                    const engineId = asString(args.engineId) as 'xratu' | 'opencode' | 'claude' | 'codex' | 'antigravity' | undefined;
                    const reply = await this.host.handle({
                        type: 'createChildSession',
                        projectId,
                        sessionId,
                        profile: asString(args.profile) ?? 'general',
                        prompt,
                        ...(args.isolation === 'worktree' || args.isolation === 'shared' ? { isolation: args.isolation } : {}),
                        ...(engineId ? { engineId } : {}),
                        ...(asString(args.connectionId) ? { connectionId: asString(args.connectionId) } : {}),
                        ...(asString(args.model) ? { model: asString(args.model) } : {}),
                    }, ctx.external);
                    return reply.status === 'childSessions' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_subagent_list',
                title: 'List child sub-sessions',
                description: 'List durable child sub-sessions attached to a thread.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                    },
                    required: ['projectId', 'sessionId'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const sessionId = asString(args.sessionId);
                    if (!projectId || !sessionId) return errResult('projectId and sessionId are required.');
                    const reply = await this.host.handle({ type: 'listChildSessions', projectId, sessionId }, ctx.external);
                    return reply.status === 'childSessions' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_subagent_send',
                title: 'Send follow-up message to a child sub-session',
                description: 'Send a follow-up prompt to an existing durable child sub-session.',
                mutating: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                        childId: { type: 'string' },
                        text: { type: 'string' },
                    },
                    required: ['projectId', 'sessionId', 'childId', 'text'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const sessionId = asString(args.sessionId);
                    const childId = asString(args.childId);
                    const text = asString(args.text);
                    if (!projectId || !sessionId || !childId || !text) {
                        return errResult('projectId, sessionId, childId, and text are required.');
                    }
                    const reply = await this.host.handle({
                        type: 'sendChildSession',
                        projectId,
                        sessionId,
                        childId,
                        text,
                    }, ctx.external);
                    return reply.status === 'childSessions' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_subagent_stop',
                title: 'Stop a child sub-session',
                description: 'Stop a running durable child sub-session.',
                mutating: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                        childId: { type: 'string' },
                    },
                    required: ['projectId', 'sessionId', 'childId'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const sessionId = asString(args.sessionId);
                    const childId = asString(args.childId);
                    if (!projectId || !sessionId || !childId) return errResult('projectId, sessionId, and childId are required.');
                    const reply = await this.host.handle({
                        type: 'stopChildSession',
                        projectId,
                        sessionId,
                        childId,
                    }, ctx.external);
                    return reply.status === 'childSessions' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_subagent_report',
                title: 'Send a child sub-session report to its parent thread',
                description: 'Collect and deliver a child sub-session final report back to its parent thread.',
                mutating: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                        childId: { type: 'string' },
                    },
                    required: ['projectId', 'sessionId', 'childId'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const sessionId = asString(args.sessionId);
                    const childId = asString(args.childId);
                    if (!projectId || !sessionId || !childId) return errResult('projectId, sessionId, and childId are required.');
                    const reply = await this.host.handle({
                        type: 'reportChildSession',
                        projectId,
                        sessionId,
                        childId,
                    }, ctx.external);
                    return reply.status === 'childSessions' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },

            // -- Deferred: Git & Worktrees --
            {
                name: 'xratu_git_status',
                title: 'Get Git status',
                description: 'Inspect branch, ahead/behind, and staged/unstaged/untracked files without mutating .git/index.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                    },
                    required: ['projectId'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    if (!projectId) return errResult('projectId is required.');
                    const sessionId = asString(args.sessionId);
                    const reply = await this.host.handle({
                        type: 'gitStatus',
                        projectId,
                        ...(sessionId ? { sessionId } : {}),
                    }, ctx.external);
                    return reply.status === 'gitStatus' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_git_diff',
                title: 'Get Git diff for a file',
                description: 'Return the unified diff for a specific file in a project or worktree.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        filePath: { type: 'string' },
                        staged: { type: 'boolean' },
                        sessionId: { type: 'string' },
                    },
                    required: ['projectId', 'filePath'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const filePath = asString(args.filePath);
                    if (!projectId || !filePath) return errResult('projectId and filePath are required.');
                    const sessionId = asString(args.sessionId);
                    const reply = await this.host.handle({
                        type: 'gitDiff',
                        projectId,
                        filePath,
                        ...(asBool(args.staged) !== undefined ? { staged: asBool(args.staged) } : {}),
                        ...(sessionId ? { sessionId } : {}),
                    }, ctx.external);
                    return reply.status === 'gitDiff' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_git_stage',
                title: 'Stage or unstage Git files',
                description: 'Stage or unstage a file (or all files) in a project or worktree.',
                mutating: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        filePath: { type: 'string' },
                        unstage: { type: 'boolean' },
                        sessionId: { type: 'string' },
                    },
                    required: ['projectId'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    if (!projectId) return errResult('projectId is required.');
                    const reply = await this.host.handle({
                        type: 'gitStage',
                        projectId,
                        ...(asString(args.filePath) ? { filePath: asString(args.filePath) } : {}),
                        ...(asBool(args.unstage) !== undefined ? { unstage: asBool(args.unstage) } : {}),
                        ...(asString(args.sessionId) ? { sessionId: asString(args.sessionId) } : {}),
                    }, ctx.external);
                    return reply.status === 'gitAction' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_git_commit',
                title: 'Commit Git changes',
                description: 'Create a Git commit in a project or worktree.',
                mutating: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        message: { type: 'string' },
                        stageAll: { type: 'boolean' },
                        sessionId: { type: 'string' },
                    },
                    required: ['projectId', 'message'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const message = asString(args.message);
                    if (!projectId || !message) return errResult('projectId and message are required.');
                    const reply = await this.host.handle({
                        type: 'gitCommit',
                        projectId,
                        message,
                        ...(asBool(args.stageAll) !== undefined ? { stageAll: asBool(args.stageAll) } : {}),
                        ...(asString(args.sessionId) ? { sessionId: asString(args.sessionId) } : {}),
                    }, ctx.external);
                    return reply.status === 'gitAction' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_worktree_list',
                title: 'List Git worktrees',
                description: 'List Git worktrees associated with a project.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: { projectId: { type: 'string' } },
                    required: ['projectId'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    if (!projectId) return errResult('projectId is required.');
                    const reply = await this.host.handle({ type: 'listWorktrees', projectId }, ctx.external);
                    return reply.status === 'worktrees' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_worktree_create',
                title: 'Create an isolated Git worktree',
                description: 'Create an isolated Git worktree for a project and bind it to a thread.',
                mutating: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string', description: 'Thread UUID to bind the worktree to.' },
                        branch: { type: 'string' },
                        baseRef: { type: 'string' },
                    },
                    required: ['projectId', 'sessionId'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const sessionId = asString(args.sessionId);
                    if (!projectId || !sessionId) return errResult('projectId and sessionId are required.');
                    const reply = await this.host.handle({
                        type: 'createWorktree',
                        projectId,
                        sessionId,
                        ...(asString(args.branch) ? { branch: asString(args.branch) } : {}),
                        ...(asString(args.baseRef) ? { baseRef: asString(args.baseRef) } : {}),
                    }, ctx.external);
                    return reply.status === 'worktreeReady' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_worktree_remove',
                title: 'Remove a Git worktree',
                description: 'Remove a Git worktree (dirty-worktree guarded unless force is true).',
                mutating: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        worktreePath: { type: 'string' },
                        force: { type: 'boolean' },
                    },
                    required: ['projectId', 'worktreePath'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const worktreePath = asString(args.worktreePath);
                    if (!projectId || !worktreePath) return errResult('projectId and worktreePath are required.');
                    const reply = await this.host.handle({
                        type: 'removeWorktree',
                        projectId,
                        worktreePath,
                        ...(asBool(args.force) ? { force: true } : {}),
                    }, ctx.external);
                    return reply.status === 'worktrees' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },

            // -- Deferred: Shared Browser --
            {
                name: 'xratu_browser_command',
                title: 'Control Xratu shared browser',
                description: 'Run an action on Xratu shared sandboxed browser (status, open, navigate, back, forward, reload, resize, click, type, fill, press, scroll, waitFor, snapshot, screenshot, evaluate, close). Requires Agent browser access enabled in Settings -> Browser.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['status', 'open', 'navigate', 'back', 'forward', 'reload', 'resize', 'click', 'type', 'fill', 'press', 'scroll', 'waitFor', 'snapshot', 'screenshot', 'evaluate', 'close'],
                        },
                        url: { type: 'string' },
                        locator: { type: 'string', description: 'Element locator (CSS selector, ref, or text locator).' },
                        selector: { type: 'string', description: 'Alias for locator.' },
                        text: { type: 'string' },
                        key: { type: 'string' },
                        expression: { type: 'string' },
                        urlIncludes: { type: 'string' },
                        x: { type: 'number' },
                        y: { type: 'number' },
                        deltaX: { type: 'number' },
                        deltaY: { type: 'number' },
                        width: { type: 'integer' },
                        height: { type: 'integer' },
                        timeoutMs: { type: 'integer' },
                    },
                    required: ['action'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const action = asString(args.action);
                    if (!action) return errResult('action is required.');
                    if (!READ_ONLY_BROWSER_ACTIONS.has(action)) {
                        const blocked = assertWritable(ctx, `xratu_browser_command:${action}`);
                        if (blocked) return blocked;
                    }
                    // Translate friendly `selector` alias into strict schema field `locator`.
                    const normalized: Record<string, unknown> = { ...args };
                    if (normalized.selector !== undefined && normalized.locator === undefined) {
                        normalized.locator = normalized.selector;
                    }
                    delete normalized.selector;
                    const parsed = browserCommandCmd.safeParse({ ...normalized, type: 'browserCommand' });
                    if (!parsed.success) {
                        return errResult('Invalid browserCommand arguments.', parsed.error.issues.slice(0, 6));
                    }
                    const reply = await this.host.handle(parsed.data, ctx.external);
                    return reply.status === 'browserResult' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },

            // -- Deferred: Proxy, Ecosystem, PRs, Downloads, Routines, Usage --
            {
                name: 'xratu_proxy_status',
                title: 'Inspect Xratu Mihomo smart proxy status',
                description: 'Get live status of Xratu built-in Mihomo proxy, subscriptions, active exit node, and route rules.',
                readOnly: true,
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                execute: async (_args, ctx) => {
                    const reply = await this.host.handle({ type: 'proxyGetStatus' }, ctx.external);
                    return reply.status === 'proxyStatus' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_network_test',
                title: 'Test Xratu network route',
                description: 'Test connectivity and latency to a provider endpoint through Xratu active proxy policy.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: { providerEndpoint: { type: 'string' } },
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const providerEndpoint = asString(args.providerEndpoint);
                    const reply = await this.host.handle({
                        type: 'testNetworkRoute',
                        ...(providerEndpoint ? { providerEndpoint } : {}),
                    }, ctx.external);
                    return reply.status === 'networkTest' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_skill_list',
                title: 'List available Xratu skills',
                description: 'List project, user, and bundled SKILL.md skills available to Xratu.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: { projectId: { type: 'string' } },
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const reply = await this.host.handle({
                        type: 'listSkills',
                        ...(projectId ? { projectId } : {}),
                    }, ctx.external);
                    return reply.status === 'skillsState' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_instructions_get',
                title: 'Read global and workspace instructions',
                description: 'Read global user instructions and AGENTS.md/CLAUDE.md/.xratu rules for a project.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: { projectId: { type: 'string' } },
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const reply = await this.host.handle({
                        type: 'getInstructions',
                        ...(projectId ? { projectId } : {}),
                    }, ctx.external);
                    return reply.status === 'instructionsState' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_memory_get',
                title: 'Read workspace rules and saved memory (legacy alias)',
                description: 'Legacy compatibility alias for xratu_instructions_get returning rules and global/project/repository memory.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: { projectId: { type: 'string' } },
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const reply = await this.host.handle({
                        type: 'getRulesAndMemory',
                        ...(projectId ? { projectId } : {}),
                    }, ctx.external);
                    return reply.status === 'rulesAndMemory' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_pr_list',
                title: 'List linked Pull Requests',
                description: 'List GitHub pull requests linked to a Xratu thread.',
                readOnly: true,
                inputSchema: {
                    type: 'object',
                    properties: {
                        projectId: { type: 'string' },
                        sessionId: { type: 'string' },
                    },
                    required: ['projectId', 'sessionId'],
                    additionalProperties: false,
                },
                execute: async (args, ctx) => {
                    const projectId = asString(args.projectId);
                    const sessionId = asString(args.sessionId);
                    if (!projectId || !sessionId) return errResult('projectId and sessionId are required.');
                    const reply = await this.host.handle({ type: 'listPullRequests', projectId, sessionId }, ctx.external);
                    return reply.status === 'pullRequests' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_download_list',
                title: 'List proxy-routed downloads',
                description: 'List active and recent proxy-routed downloads.',
                readOnly: true,
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                execute: async (_args, ctx) => {
                    const reply = await this.host.handle({ type: 'listDownloads' }, ctx.external);
                    return reply.status === 'downloads' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_routine_list',
                title: 'List scheduled routines',
                description: 'List scheduled automated routines configured in Xratu.',
                readOnly: true,
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                execute: async (_args, ctx) => {
                    const reply = await this.host.handle({ type: 'listRoutines' }, ctx.external);
                    return reply.status === 'routines' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
            {
                name: 'xratu_usage_summary',
                title: 'Read dual USD + Toman usage ledger',
                description: 'Read Xratu token usage and spend ledger (separated USD and Iranian Toman buckets).',
                readOnly: true,
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                execute: async (_args, ctx) => {
                    const reply = await this.host.handle({ type: 'getUsageState' }, ctx.external);
                    return reply.status === 'usageState' ? okResult(reply) : errResult(formatReplyError(reply));
                },
            },
        ];
        return tools;
    }

    private invokeTool(tool: McpToolDef, args: Record<string, unknown>, ctx: McpCallContext): Promise<McpToolOutput> {
        // Centralized Plan-mode guard for every mutating tool so none can be bypassed.
        if (tool.mutating) {
            const blocked = assertWritable(ctx, tool.name);
            if (blocked) return Promise.resolve(blocked);
        }
        return tool.execute(args, ctx);
    }

    async handleHttpRequest(
        req: http.IncomingMessage,
        res: http.ServerResponse,
        bodyText: string,
        caller: AuthenticatedCaller,
    ): Promise<void> {
        const sendJson = (status: number, body: unknown, extraHeaders?: Record<string, string>) => {
            if (res.writableEnded || res.destroyed) return;
            const payload = JSON.stringify(body);
            res.writeHead(status, {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
                'Cache-Control': 'no-store',
                ...(extraHeaders ?? {}),
            });
            res.end(payload);
        };

        const sessionHeader = typeof req.headers['mcp-session-id'] === 'string'
            ? req.headers['mcp-session-id'].trim()
            : undefined;

        if (req.method === 'DELETE') {
            if (sessionHeader) {
                const existing = this.sessions.get(sessionHeader);
                if (!existing || existing.callerId !== caller.id) {
                    sendJson(404, { error: 'session_not_found', message: 'MCP session not found.' });
                    return;
                }
                this.sessions.delete(sessionHeader);
            }
            res.writeHead(204, { 'Cache-Control': 'no-store' });
            res.end();
            return;
        }

        if (req.method !== 'POST') {
            sendJson(405, { error: 'Method Not Allowed' }, { Allow: 'POST, DELETE' });
            return;
        }

        // Optional Xratu-Mode-Limit header can only narrow the caller's mode ceiling.
        const rawModeHeader = typeof req.headers['xratu-mode-limit'] === 'string'
            ? req.headers['xratu-mode-limit'].trim()
            : undefined;
        let modeLimit = caller.modeLimit;
        if (rawModeHeader) {
            const parsedHeader = apiModeLimitSchema.safeParse(rawModeHeader);
            if (!parsedHeader.success) {
                sendJson(400, {
                    error: 'invalid_mode_limit',
                    message: 'Xratu-Mode-Limit must be one of: plan, ask, auto-edit, auto, full.',
                });
                return;
            }
            modeLimit = narrowModeLimit(modeLimit, parsedHeader.data);
        }

        const rawDepth = typeof req.headers['xratu-caller-depth'] === 'string'
            ? Number.parseInt(req.headers['xratu-caller-depth'], 10)
            : 0;
        const depth = Number.isFinite(rawDepth) && rawDepth >= 0 ? rawDepth : 0;

        let parsed: unknown;
        try {
            parsed = JSON.parse(bodyText);
        } catch {
            sendJson(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
            return;
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendJson(400, {
                jsonrpc: '2.0',
                id: null,
                error: { code: -32600, message: 'Invalid Request: expected a JSON-RPC 2.0 object.' },
            });
            return;
        }
        const rpc = parsed as Record<string, unknown>;
        const rawId = rpc.id;
        const validId = rawId === undefined
            || rawId === null
            || typeof rawId === 'string'
            || (typeof rawId === 'number' && Number.isFinite(rawId));
        const validParams = rpc.params === undefined
            || (rpc.params !== null && typeof rpc.params === 'object' && !Array.isArray(rpc.params));
        if (rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string' || !rpc.method.trim() || !validId || !validParams) {
            const safeId = (typeof rawId === 'string' || (typeof rawId === 'number' && Number.isFinite(rawId))) ? rawId : null;
            sendJson(400, {
                jsonrpc: '2.0',
                id: safeId,
                error: { code: -32600, message: 'Invalid Request' },
            });
            return;
        }

        const id = (rawId ?? null) as string | number | null;
        const method = rpc.method;

        // Handle initialize first: creates a fresh caller-bound MCP session.
        if (method === 'initialize') {
            const session = this.createSession(caller.id);
            const params = rpc.params && typeof rpc.params === 'object' ? (rpc.params as Record<string, unknown>) : {};
            const requestedVersion = asString(params.protocolVersion);
            const protocolVersion = requestedVersion && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
                ? requestedVersion
                : SUPPORTED_PROTOCOL_VERSIONS[0];
            sendJson(200, {
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion,
                    capabilities: {
                        tools: {},
                    },
                    serverInfo: {
                        name: 'xratu-desktop',
                        version: XRATU_APP_VERSION,
                    },
                    instructions: 'Xratu exposes eager orchestration tools (xratu_capabilities, xratu_run_task, xratu_thread_read, xratu_thread_wait) plus xratu_tool_search / xratu_tool_call for projects, files, subagents, git, worktrees, shared browser, smart proxy, skills, PRs, downloads, routines, and usage.',
                },
            }, { 'Mcp-Session-Id': session.id });
            return;
        }

        // Per MCP Streamable HTTP spec, an unknown/expired/deleted session ID MUST return 404.
        const session = this.lookupSession(sessionHeader, caller.id);
        if (sessionHeader && !session) {
            sendJson(404, {
                error: 'session_not_found',
                message: 'MCP session expired or unknown. Send initialize to start a new session.',
            });
            return;
        }
        if (!session) {
            sendJson(400, {
                jsonrpc: '2.0',
                id,
                error: { code: -32000, message: 'Missing Mcp-Session-Id. Call initialize first.' },
            });
            return;
        }

        const sessionHeaders = { 'Mcp-Session-Id': session.id };

        if (method === 'notifications/cancelled') {
            const params = rpc.params && typeof rpc.params === 'object' ? (rpc.params as Record<string, unknown>) : {};
            const targetId = params.requestId;
            if (typeof targetId === 'string' || typeof targetId === 'number') {
                const key = `${session.id}:${String(targetId)}`;
                this.inFlightCalls.get(key)?.abort();
                this.inFlightCalls.delete(key);
            }
            res.writeHead(202, { 'Cache-Control': 'no-store', ...sessionHeaders });
            res.end();
            return;
        }

        if (method.startsWith('notifications/')) {
            res.writeHead(202, { 'Cache-Control': 'no-store', ...sessionHeaders });
            res.end();
            return;
        }

        if (method === 'ping') {
            sendJson(200, { jsonrpc: '2.0', id, result: {} }, sessionHeaders);
            return;
        }

        if (method === 'tools/list') {
            const listed = this.tools
                .filter((tool) => this.isToolListed(session, tool.name))
                .filter((tool) => !(modeLimit === 'plan' && tool.mutating))
                .map((tool) => ({
                    name: tool.name,
                    title: tool.title,
                    description: tool.description,
                    inputSchema: tool.inputSchema,
                    annotations: {
                        ...(tool.readOnly ? { readOnlyHint: true } : {}),
                        ...(tool.mutating ? { destructiveHint: true } : {}),
                    },
                }));
            sendJson(200, { jsonrpc: '2.0', id, result: { tools: listed } }, sessionHeaders);
            return;
        }

        if (method === 'tools/call') {
            const params = rpc.params && typeof rpc.params === 'object' ? (rpc.params as Record<string, unknown>) : {};
            const name = asString(params.name) ?? '';
            const tool = this.toolMap.get(name);
            if (!tool) {
                sendJson(200, {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        content: [{ type: 'text', text: `Unknown Xratu MCP tool "${name}". Use xratu_tool_search to discover tools.` }],
                        isError: true,
                    },
                }, sessionHeaders);
                return;
            }
            const toolArgs = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
                ? (params.arguments as Record<string, unknown>)
                : {};
            const abort = new AbortController();
            const callKey = id !== null ? `${session.id}:${String(id)}` : undefined;
            if (callKey) this.inFlightCalls.set(callKey, abort);
            res.once('close', () => abort.abort());
            const external: ExternalCallContext = {
                callerId: caller.id,
                scopes: caller.scopes,
                modeLimit,
            };
            try {
                const output = await this.invokeTool(tool, toolArgs, {
                    caller,
                    external,
                    modeLimit,
                    sessionId: session.id,
                    depth,
                    signal: abort.signal,
                });
                if (abort.signal.aborted) {
                    sendJson(200, {
                        jsonrpc: '2.0',
                        id,
                        error: { code: -32800, message: 'Request cancelled.' },
                    }, sessionHeaders);
                    return;
                }
                if (res.writableEnded) return;
                sendJson(200, {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        content: [{ type: 'text', text: output.text }],
                        ...(output.structured !== undefined ? { structuredContent: output.structured } : {}),
                        ...(output.isError ? { isError: true } : {}),
                    },
                }, sessionHeaders);
            } catch (err) {
                if (abort.signal.aborted) {
                    sendJson(200, {
                        jsonrpc: '2.0',
                        id,
                        error: { code: -32800, message: 'Request cancelled.' },
                    }, sessionHeaders);
                    return;
                }
                if (res.writableEnded) return;
                sendJson(200, {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
                        isError: true,
                    },
                }, sessionHeaders);
            } finally {
                if (callKey) this.inFlightCalls.delete(callKey);
            }
            return;
        }

        sendJson(200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
        }, sessionHeaders);
    }
}
