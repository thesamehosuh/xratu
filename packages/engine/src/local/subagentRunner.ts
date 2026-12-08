/**
 * Nested-run orchestration for durable sub-sessions (`spawn_agent` / `task`).
 * Ported from ~/Projects/xratu/src/local/subagentRunner.ts@3c14c42 and upgraded
 * with per-child Git worktree cwd support & reasoning effort override.
 */

import * as crypto from 'crypto';
import { SubagentTraceCollector, type SubagentTrace, type SubagentApprovalSource } from '../subagentObservation';
import type { CoordinatorStore, ChildSession } from '../sessions/types';
import { CoordinatedSubagents } from '../sessions/subagents';
import {
    runLocalAgent,
    type LocalAgentRequest,
    type LocalApprovalGate,
    type LocalToolDefinition,
    type LocalToolExecutor,
    type LocalUsage,
} from './localAgent';
import {
    persistedEventFromAgentEvent,
    historyRowFromEvent,
    buildReplayHistory,
} from './historyRows';
import type { LocalSessionHistoryMessage } from './localSessionStore';
import { boundCarriers, contentCapForWindow, countUserRows, skipLeadingUserTurns } from './historyBounds';
import {
    DEFAULT_SUBAGENT_ROUNDS,
    SESSION_CONTROL_TOOLS,
    SUBAGENT_TOOL_NAME,
    resolveSubagent,
    type SubagentDefinition,
    type SubagentRunRequest,
    type SubagentRunner,
    type SubagentTargetQuery,
} from '../subagents';

export interface SubagentHostContext {
    store?: CoordinatorStore;
    maxParallel?: number;
    readOnly?: boolean;
    executionGeneration?: number;
    withWorkspaceWriter?<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T>;
    prepareWorktree?(sessionId: string, slugHint: string): Promise<{ worktreePath: string; worktreeBranch: string } | null>;
    parentSessionId?: string;
    parentSignal?: AbortSignal;
    onSessions?(sessions: ChildSession[]): void;
    onCheckpoint?(taskId: string, record: SubagentRunRecord): Promise<void>;
    steerFeed?: import('./localTypes').LocalSteerFeed;
    baseRequest(def: SubagentDefinition, conversationId: string): SubagentBaseRequest;
    resolveTarget?(def: SubagentDefinition, conversationId: string, signal?: AbortSignal): Promise<{
        definition: SubagentDefinition;
        request?: SubagentBaseRequest;
        connectionId?: string;
    }>;
    targets?(query: SubagentTargetQuery): Promise<unknown>;
    runNative?: (assignment: NativeSubagentAssignment) => Promise<string>;
    connectionId?: string;
    childModelIds?: ReadonlySet<string>;
    tools(def: SubagentDefinition): LocalToolDefinition[];
    systemPrompt(def: SubagentDefinition, cwdOverride?: string): string;
    executor(signal: AbortSignal, source?: SubagentApprovalSource, cwdOverride?: string): LocalToolExecutor;
    approvalGate: LocalApprovalGate;
    onUsage?(usage: LocalUsage, model: string, source?: 'compaction'): void;
    onObservation?(parentCallId: string, trace: SubagentTrace): void;
    onControl?(parentCallId: string | undefined, stop: (() => void) | undefined): void;
}

export type SubagentBaseRequest = Omit<LocalAgentRequest,
    'systemPrompt' | 'userText' | 'history' | 'tools' | 'attachments'
    | 'maxRounds' | 'sessionSummary' | 'taskList' | 'taskListProvider' | 'toolChoice' | 'onCompactionUsage'
>;

export interface NativeSubagentAssignment {
    sessionId: string;
    definition: SubagentDefinition;
    record: SubagentRunRecord;
    signal: AbortSignal;
    prompt: string;
    approvals: LocalApprovalGate;
    executor: LocalToolExecutor;
    tools: LocalToolDefinition[];
    systemPrompt: string;
    source: SubagentApprovalSource;
    generation?: number;
    onObservation?: (trace: SubagentTrace) => void;
    checkpoint(): Promise<void>;
}

export function wrapRestrictedExecutor(
    base: LocalToolExecutor,
    allowed: ReadonlySet<string>,
): LocalToolExecutor {
    return {
        execute: async (call, onOutput) => {
            if (call.name === SUBAGENT_TOOL_NAME || SESSION_CONTROL_TOOLS.has(call.name) || !allowed.has(call.name)) {
                return { output: `Tool not available to this sub-session: ${call.name}`, isError: true };
            }
            return base.execute(call, onOutput);
        },
    };
}

export interface SubagentRunRecord {
    definition?: SubagentDefinition;
    parentCallId?: string;
    worktreePath?: string;
    worktreeBranch?: string;
    trace?: SubagentTrace;
    deliveredMessageIds?: string[];
    defName: string;
    rows: LocalSessionHistoryMessage[];
    startedAt: number;
    conversationId?: string;
    nativeSessionId?: string;
    contextIdentity?: { connectionId?: string; baseUrl: string; model: string; apiStyle?: LocalAgentRequest['apiStyle'] };
    summary?: string | null;
    replayUserTurns?: number | null;
    historyTrimmed?: boolean;
    running?: boolean;
}

export type SubagentRunRegistry = Map<string, SubagentRunRecord>;

export const MAX_SUBAGENT_RUNS = 16;
export const MAX_SUBAGENT_RUN_ROWS = 600;

export function boundSubagentHistory(rows: LocalSessionHistoryMessage[]): LocalSessionHistoryMessage[] {
    if (rows.length <= MAX_SUBAGENT_RUN_ROWS) return boundCarriers(rows);
    const cut = rows.length - MAX_SUBAGENT_RUN_ROWS;
    const nextUser = rows.findIndex((row, index) => index >= cut && row.role === 'user');
    if (nextUser >= 0) return boundCarriers(rows.slice(nextUser));
    const opener = [...rows].reverse().find((row) => row.role === 'user');
    const nextAssistant = rows.findIndex((row, index) => index > cut && row.role === 'assistant');
    return boundCarriers(opener && nextAssistant >= 0 ? [opener, ...rows.slice(nextAssistant)] : []);
}

function newTaskId(): string {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 10);
}

function rememberRun(registry: SubagentRunRegistry, id: string, record: SubagentRunRecord): void {
    registry.delete(id);
    registry.set(id, record);
    while (registry.size > MAX_SUBAGENT_RUNS) {
        const oldest = registry.keys().next();
        if (oldest.done) break;
        registry.delete(oldest.value);
    }
}

function withTaskIdNote(output: string, taskId: string, toolCalls: number, branch?: string): string {
    const wt = branch ? ` · worktree: ${branch}` : '';
    return `${output}\n\n[session_id: ${taskId} · ${toolCalls} tool calls${wt}]`;
}

function traceArgs(args: Record<string, unknown>): string {
    let s: string;
    try {
        s = JSON.stringify(args) ?? '';
    } catch {
        s = '';
    }
    return s.length > 160 ? `${s.slice(0, 157)}…` : s;
}

const TITLE_KEYS = ['path', 'command', 'pattern', 'query', 'url', 'skill', 'name', 'description'];

function callTitle(args: Record<string, unknown>): string | null {
    for (const key of TITLE_KEYS) {
        const value = args[key];
        if (typeof value === 'string' && value.trim()) {
            const firstLine = value.trim().split('\n')[0];
            return firstLine.length > 90 ? `${firstLine.slice(0, 87)}…` : firstLine;
        }
    }
    return null;
}

function traceLine(output: string): string {
    const first = (output.split('\n')[0] ?? '').trim();
    return first.length > 120 ? `${first.slice(0, 117)}…` : first;
}

export async function runSubagentTask(
    ctx: SubagentHostContext,
    defs: readonly SubagentDefinition[],
    req: SubagentRunRequest,
    registry: SubagentRunRegistry,
    cwdOverride?: string,
): Promise<{ output: string; isError?: boolean }> {
    const onOutput = req.onOutput;

    let record: SubagentRunRecord;
    let taskId = '';
    let resumed = false;
    if (req.taskId) {
        if (req.model) return { output: 'Omit model when continuing an existing child.', isError: true };
        const existing = registry.get(req.taskId);
        if (!existing) {
            const known = Array.from(registry.keys()).join(', ') || 'none';
            return {
                output: `Unknown session_id "${req.taskId}". Available IDs: ${known}. Start a new run with subagent_type.`,
                isError: true,
            };
        }
        if (req.subagentType && req.subagentType !== existing.defName) {
            return {
                output: `session_id ${req.taskId} belongs to profile "${existing.defName}", not "${req.subagentType}".`,
                isError: true,
            };
        }
        if (existing.running) {
            return {
                output: `session_id ${req.taskId} is still running; wait for it to finish before continuing it.`,
                isError: true,
            };
        }
        taskId = req.taskId;
        record = existing;
        resumed = true;
    } else {
        const def0 = resolveSubagent(defs, req.subagentType);
        if (!def0) {
            const names = defs.filter((d) => !d.error).map((d) => d.name).join(', ');
            return {
                output: `Unknown subagent_type "${req.subagentType}". Available types: ${names}`,
                isError: true,
            };
        }
        if (req.model && ctx.childModelIds && ctx.childModelIds.size > 0 && !ctx.childModelIds.has(req.model)) {
            return { output: 'The requested model is unavailable for child tools on the active connection.', isError: true };
        }
        taskId = newTaskId();
        record = {
            defName: def0.name,
            rows: [],
            startedAt: Date.now(),
            definition: {
                ...structuredClone(def0),
                ...(req.model ? { model: req.model } : {}),
                ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
                ...(req.isolation ? { isolation: req.isolation } : {}),
            },
        };
    }

    const def = record.definition ?? resolveSubagent(defs, record.defName);
    if (!def) {
        return {
            output: `Sub-session profile "${record.defName}" is no longer available.`,
            isError: true,
        };
    }
    record.definition ??= structuredClone(def);
    record.parentCallId = req.parentCallId;
    const effectiveCwd = cwdOverride ?? record.worktreePath;

    const tools = ctx.tools(def);
    const allowed = new Set(tools.map((t) => t.name));
    allowed.delete(SUBAGENT_TOOL_NAME);
    for (const controlTool of SESSION_CONTROL_TOOLS) allowed.delete(controlTool);
    onOutput?.(`▶ ${def.name}${resumed ? ' (resume)' : ''}${record.worktreeBranch ? ` [${record.worktreeBranch}]` : ''}\n`);

    const base = ctx.baseRequest(def, record.conversationId ??= crypto.randomUUID());
    const identity = { connectionId: ctx.connectionId, baseUrl: base.baseUrl, model: base.model, apiStyle: base.apiStyle };
    if (JSON.stringify(record.contextIdentity) !== JSON.stringify(identity)) {
        record.rows = record.rows.map((row) => {
            const cleaned = { ...row };
            delete cleaned.providerBlocks;
            delete cleaned.reasoningContent;
            return cleaned;
        });
    }
    record.contextIdentity = identity;

    const stop = new AbortController();
    const signal = base.signal ? AbortSignal.any([base.signal, stop.signal]) : stop.signal;
    const observation = new SubagentTraceCollector({
        taskId,
        profile: def.name,
        description: req.description,
        prompt: req.prompt,
        model: base.model,
        generation: ctx.executionGeneration,
        effort: base.reasoningEffort,
        tools: tools.map((tool) => tool.name),
        resumed,
        status: 'running',
        startedAt: Date.now(),
        updatedAt: Date.now(),
        entries: [],
        toolCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
    }, (trace) => { if (req.parentCallId) ctx.onObservation?.(req.parentCallId, trace); });

    const total = countUserRows(record.rows);
    const replayAtEntry = record.replayUserTurns == null ? total : Math.max(0, Math.min(record.replayUserTurns, total));
    const request: LocalAgentRequest = {
        ...base,
        signal,
        systemPrompt: ctx.systemPrompt(def, effectiveCwd)
            + (record.summary ? `\n\n[Summary of earlier work in this child session:]\n${record.summary}` : '')
            + (record.historyTrimmed ? '\n\n[Some earlier child history was omitted to bound memory. Verify current state before repeating actions.]' : ''),
        sessionSummary: record.summary ?? null,
        onCompactionUsage: undefined,
        userText: req.prompt,
        history: buildReplayHistory(skipLeadingUserTurns(record.rows, total - replayAtEntry)),
        tools,
        maxRounds: def.maxRounds ?? DEFAULT_SUBAGENT_ROUNDS,
    };

    let turnRows: LocalSessionHistoryMessage[] = [];
    let finalText = '';
    let lastError = '';
    let toolCallCount = 0;
    let steersDelivered = 0;
    const checkpointRecord = (rows: LocalSessionHistoryMessage[]): SubagentRunRecord => {
        const bounded = boundSubagentHistory(rows);
        const replayUserTurns = record.replayUserTurns == null
            ? undefined
            : Math.min(record.replayUserTurns + 1, countUserRows(bounded));
        return { ...record, rows: bounded, ...(replayUserTurns !== undefined ? { replayUserTurns } : {}) };
    };
    const commitTurn = (): void => {
        if (!finalText.trim()) {
            turnRows.push({
                role: 'assistant',
                content: '[The child run ended without a final report. Tool effects may already have occurred; verify current state before repeating actions.]',
            });
        }
        record.rows.push({ role: 'user', content: req.prompt }, ...turnRows);
        if (record.replayUserTurns != null) record.replayUserTurns++;
        if (record.rows.length > MAX_SUBAGENT_RUN_ROWS) record.historyTrimmed = true;
        record.rows = boundSubagentHistory(record.rows);
        if (record.replayUserTurns != null) record.replayUserTurns = Math.min(record.replayUserTurns, countUserRows(record.rows));
        rememberRun(registry, taskId, record);
    };

    rememberRun(registry, taskId, record);
    ctx.onControl?.(req.parentCallId, () => stop.abort());
    record.running = true;
    try {
        if (ctx.onCheckpoint) await ctx.onCheckpoint(taskId, checkpointRecord([...record.rows, { role: 'user', content: req.prompt }]));
        const approvalSource: SubagentApprovalSource | undefined = req.parentCallId
            ? {
                parentCallId: req.parentCallId,
                profile: def.name,
                description: req.description,
                ...(effectiveCwd ? { worktreePath: effectiveCwd } : {}),
            }
            : undefined;
        const restricted = wrapRestrictedExecutor(ctx.executor(signal, approvalSource, effectiveCwd), allowed);
        const executor: LocalToolExecutor = {
            execute: (call, output) => {
                if (call.name === 'ask_session_question' && allowed.has(call.name)) {
                    observation.trace.status = 'waiting';
                    observation.trace.pendingTools = ['ask_session_question'];
                    observation.flush();
                }
                return restricted.execute(call, output);
            },
        };
        for await (const event of runLocalAgent(
            request,
            executor,
            { requestApproval: (id, calls) => ctx.approvalGate.requestApproval(id, calls, approvalSource, signal) },
            ctx.steerFeed,
        )) {
            observation.receive(event);
            switch (event.type) {
                case 'steer':
                    turnRows.push({
                        role: 'user',
                        content: event.text,
                        ...(event.system ? { backgroundNotice: true } : {}),
                    });
                    if (!event.system) {
                        steersDelivered++;
                        if (record.replayUserTurns != null) record.replayUserTurns++;
                    }
                    if (event.steerId) record.deliveredMessageIds = [...(record.deliveredMessageIds ?? []), event.steerId];
                    break;
                case 'assistantMessage':
                    if (!event.toolCalls.length) finalText = event.text;
                    break;
                case 'toolCall':
                    toolCallCount++;
                    onOutput?.(`↳ ${event.tool} ${callTitle(event.args) ?? traceArgs(event.args)}\n`);
                    break;
                case 'toolResult':
                    onOutput?.(`${event.isError ? '✗' : '✓'} ${traceLine(event.output)}\n`);
                    break;
                case 'needsApproval':
                    onOutput?.(`… waiting for approval: ${event.approvals.map((a) => a.tool_name).join(', ')}\n`);
                    break;
                case 'error':
                    lastError = event.value;
                    onOutput?.(`! ${traceLine(event.value)}\n`);
                    break;
                case 'usage':
                    if (!event.estimated) ctx.onUsage?.(event.usage, event.model ?? request.model, event.source === 'compaction' ? 'compaction' : undefined);
                    break;
                case 'compactionSummary':
                    record.summary = event.value;
                    record.replayUserTurns = Math.max(0, replayAtEntry - Math.max(0, event.droppedUserTurns ?? 0)) + steersDelivered;
                    break;
                default:
                    break;
            }
            const persisted = persistedEventFromAgentEvent(event, contentCapForWindow(request.contextWindow));
            const row = persisted ? historyRowFromEvent(persisted) : null;
            if (row) {
                turnRows.push(row);
                turnRows = boundCarriers(turnRows);
            }
            if ((row || event.type === 'steer') && ctx.onCheckpoint) {
                await ctx.onCheckpoint(taskId, checkpointRecord([...record.rows, { role: 'user', content: req.prompt }, ...turnRows]));
            }
        }
    } catch (err) {
        commitTurn();
        if (signal.aborted || (err instanceof Error && (err.name === 'AbortError' || err.name === 'ResponseAborted'))) {
            observation.finish('cancelled');
            return { output: withTaskIdNote('Sub-session run cancelled.', taskId, toolCallCount, record.worktreeBranch), isError: true };
        }
        const raw = err instanceof Error ? err.message : String(err);
        const msg = (base.apiKey ? raw.replaceAll(base.apiKey, '[redacted]') : raw).slice(0, 1800);
        observation.trace.error = msg;
        observation.finish('error');
        return { output: withTaskIdNote(`Sub-session failed: ${msg}`, taskId, toolCallCount, record.worktreeBranch), isError: true };
    } finally {
        record.running = false;
        ctx.onControl?.(req.parentCallId, undefined);
    }
    commitTurn();
    if (finalText.trim()) {
        observation.finish('done', finalText.trim());
        return { output: withTaskIdNote(finalText.trim(), taskId, toolCallCount, record.worktreeBranch) };
    }
    if (lastError) {
        observation.finish('error');
        return { output: withTaskIdNote(`Sub-session failed: ${lastError}`, taskId, toolCallCount, record.worktreeBranch), isError: true };
    }
    observation.finish('error');
    return { output: withTaskIdNote('(the sub-session finished without a final report)', taskId, toolCallCount, record.worktreeBranch), isError: true };
}

const coordinatedRunners = new WeakMap<SubagentRunRegistry, CoordinatedSubagents>();

export function createSubagentRunner(
    ctx: SubagentHostContext,
    defs: readonly SubagentDefinition[],
    registry: SubagentRunRegistry,
): SubagentRunner {
    if (ctx.store) {
        const existing = coordinatedRunners.get(registry);
        if (existing) {
            existing.configure(ctx, defs);
            return existing;
        }
        const runner = new CoordinatedSubagents(ctx, defs, registry);
        coordinatedRunners.set(registry, runner);
        return runner;
    }
    return {
        run: (req) => runSubagentTask(ctx, defs, req, registry),
    };
}

export async function closeSubagentRunner(registry: SubagentRunRegistry): Promise<void> {
    const runner = coordinatedRunners.get(registry);
    coordinatedRunners.delete(registry);
    await runner?.close();
}
