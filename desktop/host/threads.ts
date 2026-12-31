import { effectiveHermesTurns } from '../../packages/engine/src/local/hermesTranscript';
import { parseHermesPrompt } from '../../packages/engine/src/local/hermesTranscript';
import { parseTaskListArgs, taskListProgress, type TaskListItem } from '../../packages/engine/src/taskList';
import { clampModeToLimit, isModeWithinLimit, type ApiModeLimit } from '../shared/api-contracts';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { isTransientFsLockError, readFileUtf8WithRetry, renameWithRetry } from './fs-retry';
import { z } from 'zod';
import { xratuEngine } from '../../packages/engine/src/engines/xratuEngine';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { classifyProviderHttpError, providerHttpStatus } from '../../packages/engine/src/providerErrors';
import { providerIdForUrl } from '../../packages/engine/src/providerIdentity';
import { knownModelKnowledge } from '../../packages/engine/src/modelKnowledge';
import { resolveApiStyle, type ApiStyle } from '../../packages/engine/src/local/apiStyle';
import { explainError } from '../../packages/engine/src/local/errorExplain';
import { compactWithSummary, isHistoryTruncationMarker } from '../../packages/engine/src/local/compaction';
import { LocalSessionStore, resolveSessionTitle, transcriptMetadata, type LocalSessionSnapshot } from '../../packages/engine/src/local/localSessionStore';
import { buildReplayHistory, historyRowFromEvent, persistedEventFromAgentEvent } from '../../packages/engine/src/local/historyRows';
import { contentCapForWindow, countUserRows, isUserTurn, keepLastUserTurns } from '../../packages/engine/src/local/historyBounds';
import type { LocalSteerFeed, LocalSteerMessage, LocalToolCall, LocalToolDefinition } from '../../packages/engine/src/local/localTypes';
import { resolveAgentRounds } from '../../packages/engine/src/tooling/agentRounds';
import {
    backgroundJobViews,
    getJobByCallId,
    getTerminalJob,
    HARD_CAP_MS,
    killForegroundJobs,
    onJobEvent,
} from '../../packages/engine/src/tooling/backgroundJobs';
import { pathIdentity, resolvedPath, withPathAlias } from '../../packages/engine/src/tooling/paths';
import { isSessionApproved, sessionApprovalKind } from '../../packages/engine/src/tooling/sessionApproval';
import { isCatastrophicCommand, TOOL_POLICY, toolRequiresApprovalForMode, type ExecutionMode } from '../../packages/engine/src/tooling/toolPolicy';
import {
    formatUserQuestionResult,
    parseUserQuestionArgs,
    USER_QUESTION_TOOL_NAME,
    type UserQuestionOutcome,
} from '../../packages/engine/src/tooling/userQuestion';
import {
    isSecretRequestToolName,
    parseSecretRequestArgs,
    sanitizeSecretRequestArgs,
    sanitizeSecretRequestStepResult,
    SECRET_REQUEST_TOOL_NAME,
    SECRET_REQUEST_UNSAVED_NOTE,
    type ParsedSecretRequest,
} from '../../packages/engine/src/tooling/secretRequest';
import {
    buildCliEngineExtraContext,
    buildDesktopSystemPrompt,
    buildSubagentSystemPrompt,
} from '../../packages/engine/src/systemPrompt';
import { buildSkillToolDescription, buildSkillToolSchema, readSkillBody, resolveSkillForRun } from '../../packages/engine/src/skills';
import { defaultLocale } from '../shared/strings';
import { EXTERNAL_PREFIX, type AggregatedTool } from '../../packages/engine/src/mcp/mcpClient';
import type { ExternalToolResult } from '../../packages/engine/src/mcpToolContent';
import { CLI_ENGINES, isOpenCodeFreeModel, shouldTriggerFallbackModel, type CliEngineId, type CliServiceTier } from '../../packages/engine/src/engines/cliEngines';
import { buildCrossEngineHandoff, withInlineHandoffContext, type HandoffMessageLike } from '../../packages/engine/src/engines/contextHandoff';
import { BROWSER_MUTATING_TOOLS, BROWSER_TOOL_DEFINITIONS } from '../../packages/engine/src/browserPolicy';
import { PR_TOOL_DEFINITIONS, pullRequestTarget } from '../../packages/engine/src/pullRequests';
import {
    DOWNLOAD_TOOLS,
    PROXY_ALL_TOOLS,
    PROXY_MUTATING_TOOLS,
    PROXY_READ_TOOLS,
    PROXY_TOOL_DEFINITIONS,
} from '../../packages/engine/src/network/proxyTools';
import {
    classifyGeoBlockRotatableError,
    classifyOpenCodeRotatableError,
    openCodeReputationKey,
} from '../../packages/engine/src/network/smartHunter';
import { filterToolsForSubagent, type SubagentDefinition } from '../../packages/engine/src/subagents';
import { FileCoordinatorStore } from '../../packages/engine/src/sessions/store';
import { CoordinatedSubagents } from '../../packages/engine/src/sessions/subagents';
import { removeChildFamily } from '../../packages/engine/src/sessions/ownership';
import { executeSessionTool, SESSION_TOOLS, sessionToolDefinitions } from '../../packages/engine/src/sessions/tools';
import type { ChildSession } from '../../packages/engine/src/sessions/types';
import { childReportText, childSessionView } from '../../packages/engine/src/sessions/view';
import type { SubagentBaseRequest, SubagentHostContext, SubagentRunRecord, SubagentRunRegistry } from '../../packages/engine/src/local/subagentRunner';
import type { SubagentTarget } from '../../packages/engine/src/subagents';
import type { SubagentApprovalSource } from '../../packages/engine/src/subagentObservation';
import { isAllowedModelEndpoint, isLocalModelEndpoint } from '../shared/model-connection';
import {
    applyProxyModeRouteFallback,
    isClaudeAutoSwitchRoute,
    normalizeBuiltinProxyConfig,
    proxyRouteSpecSchema,
    proxySubsystemSchema,
    type ProxyRouteSpec,
} from '../shared/network';
import type { Locale, ProjectedProject, Reply } from '../shared/contracts';
import type { ProjectApprovalRule } from '../shared/workbench-contracts';
import {
    defaultEngineConfig,
    isCliEngineEnabled,
    type CreateChildSessionInput,
    type DesktopChildSessionView,
    type DesktopEngineId,
    type EngineConfig,
    type ForkThreadInput,
    type OrganizeThreadInput,
} from '../shared/orchestration-contracts';
import {
    defaultDesktopPrefs,
    resolveModelContextWindow,
    type BrowserCommandInput,
    type BrowserResultReply,
    type DesktopDownloadView,
    type DesktopPrefs,
} from '../shared/workflow-contracts';
import { outputLimit } from '../shared/thread-limits';
import {
    turnMode, composerModelSelection, queuedTurnItem, threadMessage, threadPageSize, type ComposerModelSelection,
    threadForkOrigin, type EditReceipt, type MessageStatus, type PendingApprovalBatch, type PendingAttentionItem,
    type PendingQuestionBatch, type PendingSecretRequest, type PromptSuggestion, type ProposedPlan, type QueuedTurnItem,
    type ServiceEventPayload, type SubagentAttribution, type ThreadCommand, type ThreadGoal, type ThreadLimitRecovery, type ThreadNavigation,
    type ThreadSnapshot, type ThreadStep, type ThreadSummary, type TurnMode, type TurnUsage,
} from '../shared/thread-contracts';
import { isClaudeCrossEngineSubagentBlocked, readCodexRolloutUsage, resolveCliEngineBinary, runCliEngineTurn } from './cli-engines';
import { CliSessionPool } from './cli-sessions/session-pool';
import { redactAntigravitySecrets, type AntigravityAuthRuntimeConfig } from './cli-sessions/antigravity-session';
import type { CliApprovalDecision, CliApprovalRequest, CliQuestionDecision, CliQuestionRequest, CliTurnHandle } from './cli-sessions/types';
import { startCliMcpBridge } from './cli-mcp-bridge';
import {
    SecretRequestStore,
    SecretRequestStoreError,
    type DeliveredSecretFiles,
    type StreamRedactor,
} from './secret-requests';
import { runNativeSubagent } from './native-subagent';
import type { DownloadManager } from './download-manager';
import type { ModelCatalogStore } from './model-catalog-store';
import { blobIdPattern } from './edit-checkpoints';
import type { EcosystemManager } from './ecosystem-manager';
import { createGitWorktree, getGitFileDiff, getGitStatus, listGitWorktrees } from './git-ops';
import {
    buildProxyEnvForSubprocess,
    getActiveNetworkConfig,
    getMihomoManager,
    isBuiltInProxyActive,
    resolveScopedThreadRoute,
    isIranianDirectTarget,
} from './network-policy';
import type { PullRequestManager } from './pr-manager';
import { EditConflict } from './project-edit';
import type { UsageLedger } from './usage-ledger';
import { attachTextToPrompt, resolveTextFile, workspaceFiles } from './workspace-context';
import { modelTransport } from './model-transport';
import {
    buildDiffPreview,
    commitFileMutation,
    desktopToolDefinitions,
    executeNonEditTool,
    prepareFileMutation,
    ReadTracker,
    reconcilePendingEditCheckpoint,
    restoreFileMutation,
    type PreparedFileMutation,
    type StoredEditCheckpoint,
} from './workspace-tools';

const deltaFlushIntervalMs = 24;
const defaultMaxAgentRounds = 50;
const stepLiveOutputLimit = 60_000;
const stepResultLimit = 120_000;
const cliMcpToolTimeoutMs = 12 * 60 * 60 * 1000;
const managedProcessTools = new Set(['run_terminal_command', 'process', 'process_input']);
export const GEO_BLOCK_TEXT_RE = /\b(unsupported[_ ]country[_ ]region[_ ]territory|unsupported\s+(?:country|region)|country,\s*region,\s*or\s*territory|country\s+not\s+supported|not\s+available\s+in\s+your\s+(?:country|region|location)|not\s+supported\s+in\s+your\s+(?:country|region|location)(?:\/(?:country|region|location))?|service\s+is\s+not\s+available\s+in\s+your|(?:country|region)\s+(?:is\s+)?not\s+supported|geo[-_\s]?blocked?|unavailable\s+for\s+legal\s+reasons)\b/i;

export function classifyOpenCodeCliRetryError(message: string): {
    rotatable: boolean;
    kind?: 'rate_limited' | 'geo_blocked' | 'dead';
    cooldownUntil?: number;
} {
    const classified = classifyOpenCodeRotatableError({
        endpoint: 'https://opencode.ai/zen/v1',
        isOpenCodeCli: true,
        body: message,
    });
    if (classified.rotatable && (classified.kind === 'rate_limited' || classified.kind === 'geo_blocked' || classified.kind === 'dead')) {
        return { rotatable: true, kind: classified.kind, cooldownUntil: classified.cooldownUntil };
    }
    const cliStatusMatch = /\bHTTP\s+([45]\d\d)\b/i.exec(message)?.[1];
    const cliStatus = cliStatusMatch ? Number(cliStatusMatch) : undefined;
    if (cliStatus === 400 || cliStatus === 401 || cliStatus === 404 || cliStatus === 422) {
        return { rotatable: false };
    }
    if (GEO_BLOCK_TEXT_RE.test(message)) {
        return { rotatable: true, kind: 'geo_blocked' };
    }
    return { rotatable: false };
}

/**
 * Resolve the concrete exit node used by an OpenCode free-model CLI attempt.
 * Only attributes reputation when the exit node is unambiguous (`DIRECT`, pinned
 * `node:<id>`, active OpenCode Smart node, or explicit `proxy`); dynamic routes
 * like `fastest` or `auto` return `undefined` so the default node is never blamed.
 */
export function resolveOpenCodeCliAttemptedNode(
    mihomo: ReturnType<typeof getMihomoManager> | undefined,
    threadRoute: ProxyRouteSpec,
    usedSmartRoute: boolean,
): { nodeId?: string; nodeName?: string } {
    if (threadRoute === 'direct') return { nodeId: 'DIRECT', nodeName: 'Direct' };
    if (!mihomo) return {};
    if (usedSmartRoute) {
        const ocNode = mihomo.getActiveOpenCodeNode();
        return ocNode ? { nodeId: ocNode.id, nodeName: ocNode.name } : {};
    }
    if (threadRoute.startsWith('node:')) {
        const pinned = mihomo.getNodeById(threadRoute.slice(5));
        return pinned?.enabled ? { nodeId: pinned.id, nodeName: pinned.name } : {};
    }
    if (threadRoute === 'proxy') {
        const active = mihomo.getNodeById(mihomo.getStatus().activeNodeId ?? undefined);
        return active ? { nodeId: active.id, nodeName: active.name } : {};
    }
    return {};
}

/**
 * Resolve the effective route and concrete exit node for a native OpenCode
 * free-model turn before attributing failures or deciding rotation.
 */
export function resolveNativeOpenCodeRouteNode(
    mihomo: NonNullable<ReturnType<typeof getMihomoManager>>,
    rawRoute: ProxyRouteSpec,
    builtinCfg: ReturnType<typeof normalizeBuiltinProxyConfig>,
): { nodeId?: string; nodeName?: string; effectiveRoute: ProxyRouteSpec } {
    const effectiveRoute: ProxyRouteSpec = rawRoute === 'inherit'
        ? builtinCfg.opencodeFreeThreadRoute
        : rawRoute;
    if (effectiveRoute === 'direct') return { nodeId: 'DIRECT', nodeName: 'Direct', effectiveRoute };
    if (effectiveRoute.startsWith('node:')) {
        const pinned = mihomo.getNodeById(effectiveRoute.slice(5));
        return pinned?.enabled
            ? { nodeId: pinned.id, nodeName: pinned.name, effectiveRoute }
            : { effectiveRoute };
    }
    if (effectiveRoute === 'opencode-smart') {
        const ocNode = mihomo.getActiveOpenCodeNode();
        return ocNode ? { nodeId: ocNode.id, nodeName: ocNode.name, effectiveRoute } : { effectiveRoute };
    }
    if (effectiveRoute === 'proxy') {
        const st = mihomo.getStatus();
        return st.activeNodeId
            ? { nodeId: st.activeNodeId, nodeName: st.activeNodeName ?? undefined, effectiveRoute }
            : { effectiveRoute };
    }
    return { effectiveRoute };
}

function recordsToolInBridge(name: string): boolean {
    return SESSION_TOOLS.has(name)
        || DOWNLOAD_TOOLS.has(name)
        || managedProcessTools.has(name)
        || name === SECRET_REQUEST_TOOL_NAME
        || name.startsWith(EXTERNAL_PREFIX);
}

type SavedThread = NonNullable<Awaited<ReturnType<LocalSessionStore['load']>>>;
type Send = Extract<ThreadCommand, { type: 'startTurn' }>;
type EditToolName = 'edit_file' | 'apply_patch' | 'write_file';

function isEditToolName(name: string): name is EditToolName {
    return name === 'edit_file' || name === 'apply_patch' || name === 'write_file';
}

function argsString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

interface PendingApprovalControl {
    batch: PendingApprovalBatch;
    resolve: (result: { decisions: Record<string, boolean>; sessionApprove?: boolean; allowProject?: boolean; feedback?: string }) => void;
}

interface WorktreeBinding {
    path: string;
    branch: string;
}

const worktreeMapSchema = z.record(z.uuid(), z.strictObject({
    path: z.string().min(1).max(4096),
    branch: z.string().min(1).max(256),
}));

interface ThreadMetaEntry {
    externalOrigin?: boolean;
    lastCompletedRun?: { id: string; status: MessageStatus };
    lastReadRunId?: string;
    pinnedAt?: number;
    snoozedUntil?: number;
    settledAt?: number;
    archivedAt?: number;
    forkedFrom?: z.infer<typeof threadForkOrigin>;
    sideChatOf?: { sessionId: string; title: string };
    proxyRoute?: ProxyRouteSpec;
    defaultMode?: TurnMode;
    composerModel?: ComposerModelSelection;
    pendingQueued?: QueuedTurnItem[];
}

const threadMetaMapSchema = z.record(z.uuid(), z.strictObject({
    externalOrigin: z.boolean().optional(),
    lastCompletedRun: z.strictObject({ id: z.uuid(), status: z.enum(['complete', 'stopped', 'failed', 'interrupted']) }).optional(),
    lastReadRunId: z.uuid().optional(),
    pinnedAt: z.number().int().min(0).optional(),
    snoozedUntil: z.number().int().min(0).optional(),
    settledAt: z.number().int().min(0).optional(),
    archivedAt: z.number().int().min(0).optional(),
    forkedFrom: threadForkOrigin.optional(),
    sideChatOf: z.strictObject({
        sessionId: z.uuid(),
        title: z.string().max(128),
    }).optional(),
    proxyRoute: proxyRouteSpecSchema.optional(),
    defaultMode: turnMode.optional(),
    composerModel: composerModelSelection.optional(),
    pendingQueued: z.array(queuedTurnItem).max(16).optional(),
}));

interface ChildRunnerSlot {
    projectId: string;
    sessionId: string;
    runner: CoordinatedSubagents;
    registry: SubagentRunRegistry;
    latest: ChildSession[];
    storeFile: string;
}

export interface ThreadAuthContext {
    subscription?: boolean;
    headers?: Record<string, string>;
    onUnauthorized?: () => Promise<string | null>;
}

export interface FallbackConnectionInfo {
    endpoint: string;
    model: string;
    connectionId: string;
    key?: string;
    apiStyle?: ApiStyle;
    auth?: ThreadAuthContext;
}

interface ActiveTurn {
    id: string;
    projectId: string;
    projectName: string;
    workspace: string;
    workspaceIdentity: string;
    checkpointDir: string;
    mode: ExecutionMode;
    engineId: DesktopEngineId;
    externalOrigin?: boolean;
    proxyRoute?: ProxyRouteSpec;
    handoffContext?: string;
    fallbackNotice?: string;
    nativeSessionId?: string;
    abort: AbortController;
    snapshot: SavedThread;
    createdAt: number;
    text: string;
    filesRead: Set<string>;
    steps: ThreadStep[];
    edits: EditReceipt[];
    mutatingToolStarted?: boolean;
    checkpoints: Record<string, StoredEditCheckpoint>;
    preparedEdits: Map<string, { editId: string; prepared: PreparedFileMutation; workspace: string }>;
    prepErrors: Map<string, string>;
    pendingApproval?: PendingApprovalControl;
    pendingQuestion?: {
        batch: PendingQuestionBatch;
        resolve: (decision: CliQuestionDecision) => void;
    };
    pendingSecretRequest?: {
        request: PendingSecretRequest;
        answering: boolean;
        settled: boolean;
        resolve: (outcome:
            | { status: 'saved'; delivered: DeliveredSecretFiles }
            | { status: 'declined' | 'cancelled' | 'timed_out' }) => void;
    };
    deliveredSecretsByClientId: Map<string, DeliveredSecretFiles>;
    toolStreamRedactors: Map<string, StreamRedactor>;
    watchdogPauseReasons: Set<string>;
    proposedPlan?: ProposedPlan;
    activeCliHandle?: CliTurnHandle;
    fastMode?: boolean;
    serviceTier?: CliServiceTier;
    codexNativeReview?: { target: 'uncommitted' | 'baseBranch' | 'commit' | 'custom'; ref?: string; instructions?: string };
    approvalQueue: Promise<void>;
    questionQueue: Promise<void>;
    secretRequestQueue: Promise<void>;
    denialFeedback: Map<string, string>;
    taskList?: TaskListItem[];
    usage?: TurnUsage;
    queued: QueuedTurnItem[];
    workWaits: Map<string, AbortController>;
    setWorkWatchdogPaused?: (paused: boolean) => void;
    interruptModelStream?: () => void;
    compacting?: boolean;
    authFailure?: boolean;
    lastHttpStatus?: number;
    errorKey?: string;
    errorDetail?: string;
    done?: Promise<void>;
    pendingTextDelta: string;
    pendingThinkingDelta: string;
    pendingToolDeltas: Map<string, string>;
    flushTimer?: ReturnType<typeof setTimeout>;
    mcpTools: Map<string, AggregatedTool>;
    mcpCall?: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<ExternalToolResult>;
    disabledSkills: string[];
    childRunner?: CoordinatedSubagents;
    childNotices: Map<string, string>;
    deliveredChildNotices: Set<string>;
    commandContext: {
        endpoint: string;
        model: string;
        connectionId?: string;
        thinkingLevel?: Send['thinkingLevel'];
        key?: string;
        apiStyle?: ApiStyle;
        auth?: ThreadAuthContext;
    };
}

const storedCheckpointSchema = z.strictObject({
    before: z.string().regex(blobIdPattern),
    after: z.string().regex(blobIdPattern),
    created: z.boolean().optional(),
    workspace: z.string().min(1).max(4096).optional(),
});

const storedMessage = threadMessage.extend({
    checkpoint: storedCheckpointSchema.optional(),
    checkpoints: z.record(z.uuid(), storedCheckpointSchema).optional(),
});

function interruptedReply(snapshot: SavedThread) {
    const last = threadMessage.safeParse(snapshot.uiHistory.at(-1));
    return snapshot.pendingTurn && last.success && last.data.role === 'user'
        ? [{
            id: last.data.id,
            role: 'assistant' as const,
            content: snapshot.pendingTurn.text.slice(0, outputLimit),
            status: 'interrupted' as const,
            createdAt: last.data.createdAt,
        }]
        : [];
}

function visibleEditForRun(run: ActiveTurn): EditReceipt | undefined {
    const pending = run.edits.find((e) => e.state === 'pending');
    if (pending && !run.pendingApproval) return undefined;
    return pending ?? run.edits.at(-1);
}

function summarizePendingTarget(batch: PendingApprovalBatch): {
    file: string;
    kind: 'edit' | 'command' | 'tool';
    editId: string;
    targetComplete: boolean;
} {
    const first = batch.approvals[0];
    if (first.diff) {
        return {
            file: batch.approvals.length > 1 ? `${first.diff.file} (+${batch.approvals.length - 1})` : first.diff.file,
            kind: 'edit',
            editId: first.editId ?? batch.approvalId,
            targetComplete: false,
        };
    }
    if (first.toolName === 'run_terminal_command') {
        const rawCmd = typeof first.args?.command === 'string' ? first.args.command : null;
        const cmd = rawCmd ?? first.toolName;
        return {
            file: cmd.slice(0, 200),
            kind: 'command',
            editId: batch.approvalId,
            targetComplete: batch.approvals.length === 1 && rawCmd !== null && rawCmd.length <= 200,
        };
    }
    return { file: first.toolName, kind: 'tool', editId: batch.approvalId, targetComplete: false };
}

function lastRecordedUsage(messages: Array<z.infer<typeof threadMessage>>, active?: ActiveTurn): TurnUsage | undefined {
    if (active?.usage) return active.usage;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].usage) return messages[i].usage;
    }
    return undefined;
}

function buildThreadSnapshot(
    projectId: string,
    snapshot: SavedThread | null,
    active?: ActiveTurn,
    sessionGrants?: ReadonlySet<string>,
    worktree?: WorktreeBinding,
    meta?: ThreadMetaEntry,
    childSessionCount?: number,
    extras?: {
        promptSuggestion?: PromptSuggestion | null;
        goal?: ThreadGoal | null;
        limitRecovery?: ThreadLimitRecovery | null;
        fastMode?: boolean;
        serviceTier?: CliServiceTier;
    },
): ThreadSnapshot {
    const hermesContexts = effectiveHermesTurns(snapshot?.uiHistory ?? []);
    const messages = (snapshot?.uiHistory ?? []).slice(-40).flatMap((raw) => {
        const parsed = storedMessage.safeParse(raw);
        if (!parsed.success) return [];
        const message = { ...parsed.data, ...(hermesContexts.get(parsed.data.id) && { hermes: hermesContexts.get(parsed.data.id) }) };
        delete message.checkpoint;
        delete message.checkpoints;
        if (message.edit && ['pending', 'approved', 'restoring'].includes(message.edit.state)) {
            message.edit = { ...message.edit, state: 'interrupted' };
        }
        if (message.edits?.length) {
            message.edits = message.edits.map((item) => (
                ['pending', 'approved', 'restoring'].includes(item.state)
                    ? { ...item, state: 'interrupted' as const }
                    : item
            ));
        }
        return [message];
    });
    if (snapshot && !active) messages.push(...interruptedReply(snapshot));
    const resolvedTitle = snapshot
        ? resolveSessionTitle(snapshot.title, snapshot.renamed, snapshot.workspace, snapshot.uiHistory)
        : null;
    const boundedMessages = messages.slice(-40);
    const grants = sessionGrants && sessionGrants.size > 0 ? [...sessionGrants].slice(0, 64) : undefined;
    const now = Date.now();
    const activeSnooze = meta?.snoozedUntil && meta.snoozedUntil > now ? meta.snoozedUntil : undefined;
    return {
        projectId,
        sessionId: snapshot?.sessionId ?? null,
        title: resolvedTitle ? resolvedTitle.slice(0, 128) : null,
        model: snapshot?.model ?? null,
        ...(active?.engineId ? { engineId: active.engineId } : snapshot?.engineSession?.engineId ? { engineId: snapshot.engineSession.engineId } : {}),
        messages: boundedMessages,
        usage: lastRecordedUsage(boundedMessages, active),
        ...(grants ? { sessionGrants: grants } : {}),
        ...(worktree ? { worktreePath: worktree.path, worktreeBranch: worktree.branch } : {}),
        ...(meta?.pinnedAt ? { pinnedAt: meta.pinnedAt } : {}),
        ...(activeSnooze ? { snoozedUntil: activeSnooze } : {}),
        ...(meta?.settledAt ? { settledAt: meta.settledAt } : {}),
        ...(meta?.archivedAt ? { archivedAt: meta.archivedAt } : {}),
        ...(meta?.forkedFrom ? { forkedFrom: meta.forkedFrom } : {}),
        ...(meta?.sideChatOf ? { sideChatOf: meta.sideChatOf } : {}),
        ...(meta?.proxyRoute ? { proxyRoute: meta.proxyRoute } : {}),
        ...(active?.externalOrigin || meta?.externalOrigin ? { externalOrigin: true } : {}),
        ...(meta?.defaultMode ? { defaultMode: meta.defaultMode } : {}),
        ...(meta?.composerModel ? { composerModel: meta.composerModel } : {}),
        ...(childSessionCount && childSessionCount > 0 ? { childSessionCount } : {}),
        ...(extras?.promptSuggestion !== undefined ? { promptSuggestion: extras.promptSuggestion } : {}),
        ...(extras?.goal !== undefined ? { goal: extras.goal } : {}),
        ...(extras?.limitRecovery !== undefined ? { limitRecovery: extras.limitRecovery } : {}),
        ...(extras?.fastMode !== undefined ? { fastMode: extras.fastMode } : {}),
        ...(extras?.serviceTier ? { serviceTier: extras.serviceTier } : {}),
        ...(!active && meta?.pendingQueued?.length ? { queued: meta.pendingQueued.slice(0, 16) } : {}),
        run: active ? {
            id: active.id,
            text: active.text,
            stopping: active.abort.signal.aborted,
            ...(active.workWaits.size && !active.abort.signal.aborted ? { waitingForWork: true as const } : {}),
            filesRead: [...active.filesRead].slice(0, 64),
            createdAt: active.createdAt,
            mode: active.mode,
            engineId: active.engineId,
            ...(active.fallbackNotice ? { fallbackNotice: active.fallbackNotice } : {}),
            edit: visibleEditForRun(active),
            ...(active.edits.length ? { edits: active.edits.slice(-64) } : {}),
            ...(active.steps.length ? { steps: active.steps.slice(-200) } : {}),
            pendingApproval: active.pendingApproval?.batch ?? null,
            pendingQuestion: active.pendingQuestion?.batch ?? null,
            pendingSecretRequest: active.pendingSecretRequest?.request ?? null,
            ...(active.proposedPlan ? { proposedPlan: active.proposedPlan } : {}),
            ...(active.usage ? { usage: active.usage } : {}),
            ...(active.queued.length ? { queued: active.queued.slice(0, 16) } : {}),
            ...(active.compacting ? { compacting: true } : {}),
        } : null,
    };
}

async function readAgentsRules(workspace: string): Promise<string> {
    for (const candidate of ['AGENTS.md', 'agents.md', '.xratu/rules.md']) {
        try {
            const text = await readFile(path.join(workspace, candidate), 'utf8');
            if (text.trim()) return text.slice(0, 24_000);
        } catch {
            // Optional file.
        }
    }
    return '';
}

export class Threads {
    private readonly active = new Map<string, ActiveTurn>();
    private readonly threadPages = new Map<string, { projectId: string; selected: string | null; active: string | null; sessions: ThreadSummary[]; expires: number }>();
    private readonly starting = new Map<string, ActiveTurn>();
    private readonly checkoutLeases = new Map<string, string>();
    private readonly sessionGrants = new Map<string, Set<string>>();
    private readonly sessionTaskLists = new Map<string, TaskListItem[]>();
    private readonly readTrackers = new Map<string, ReadTracker>();
    private readonly worktreesByProject = new Map<string, Record<string, WorktreeBinding>>();
    private readonly threadMetaByProject = new Map<string, Record<string, ThreadMetaEntry>>();
    private readonly threadMetaWrites = new Map<string, Promise<void>>();
    private readonly childRunners = new Map<string, ChildRunnerSlot>();
    private readonly cliMcpBridges = new Map<string, { bridge: Awaited<ReturnType<typeof startCliMcpBridge>>; claudeConfigPath?: string }>();
    private readonly liveCliSlashCommands = new Map<CliEngineId, Set<string>>();
    readonly cliSessions: CliSessionPool;
    readonly secretRequests: SecretRequestStore;
    private readonly promptSuggestions = new Map<string, PromptSuggestion>();
    private readonly threadGoals = new Map<string, ThreadGoal>();
    private readonly threadFastMode = new Map<string, boolean>();
    private readonly threadServiceTier = new Map<string, CliServiceTier>();
    private readonly limitRecoveries = new Map<string, {
        recovery: ThreadLimitRecovery;
        project: ProjectedProject;
        store: LocalSessionStore;
        checkpointDir: string;
        commandContext: ActiveTurn['commandContext'];
        engineId: DesktopEngineId;
        mode: TurnMode;
        externalOrigin?: boolean;
    }>();
    private readonly limitRecoveryTimers = new Map<string, NodeJS.Timeout>();
    private readonly unsubscribeJobs: () => void;
    private locale: Locale = defaultLocale;

    getLiveCliSlashCommands(): Partial<Record<CliEngineId, string[]>> {
        const out: Partial<Record<CliEngineId, string[]>> = {};
        for (const engineId of ['claude', 'codex', 'opencode', 'antigravity'] as const) {
            const merged = new Set<string>(this.liveCliSlashCommands.get(engineId) ?? []);
            for (const info of this.cliSessions.getCachedSlashCommands(engineId)) {
                merged.add(info.name);
            }
            if (merged.size > 0) out[engineId] = [...merged];
        }
        return out;
    }

    constructor(
        private readonly directory: string,
        private readonly emit: (event: ServiceEventPayload) => void = () => undefined,
        private readonly onGrantProjectRule?: (projectId: string, scope: string, label: string) => Promise<void>,
        private readonly ecosystem?: EcosystemManager,
        private readonly getDisabledSkills?: () => Promise<string[]>,
        private readonly getEngineConfig?: () => Promise<EngineConfig>,
        private readonly resolveFallback?: (connectionId: string, model?: string) => Promise<FallbackConnectionInfo | null>,
        private readonly usageLedger?: UsageLedger,
        private readonly prManager?: PullRequestManager,
        private readonly browserBroker?: (cmd: BrowserCommandInput, offline: boolean, signal?: AbortSignal) => Promise<BrowserResultReply>,
        private readonly getDesktopPrefs?: () => Promise<DesktopPrefs>,
        private readonly downloadManager?: DownloadManager,
        private readonly catalogStore?: ModelCatalogStore,
        private readonly getChildConnections?: (projectId: string) => Promise<{
            defaultId?: string;
            connections: Array<{ id: string; label: string; providerId: string; model: string }>;
        }>,
        private readonly getChildModels?: (target: SubagentTarget) => Promise<{
            models: Array<{ id: string; reasoningLevels?: readonly string[] }>;
            total?: number;
        }>,
        private readonly resolveAntigravityAuth?: () => Promise<AntigravityAuthRuntimeConfig>,
        private readonly getProjectApprovalRules?: (projectId: string) => Promise<readonly ProjectApprovalRule[]>,
    ) {
        this.cliSessions = new CliSessionPool((engineId, quota) => {
            this.emit({ type: 'cliQuotaUpdated', engineId, quota });
        });
        this.secretRequests = new SecretRequestStore(this.directory);
        this.unsubscribeJobs = onJobEvent((event) => {
            if (event.kind === 'started' && event.callId) {
                const sessionId = getTerminalJob(event.jobId)?.sessionId;
                const run = sessionId && this.active.get(sessionId);
                const step = run ? run.steps.find((s) => s.callId === event.callId) : undefined;
                if (run && step) {
                    step.background = { jobId: event.jobId, byUser: event.byUser };
                    this.emitThreadState(run.projectId, run.snapshot, run);
                }
            }
            this.emit({ type: 'backgroundJobsChanged', jobs: backgroundJobViews() });
        });
    }

    /**
     * Resolve effective context window, max output limit, and validated reasoning
     * effort from the unified precedence stack:
     *   user override → cached provider catalog → models.dev → curated knowledge.
     */
    private resolveRuntimeModelMeta(opts: {
        endpoint: string;
        model: string;
        prefs: DesktopPrefs;
        requestedThinking?: string | null;
    }): {
        contextWindow?: number;
        maxOutputLimit?: number;
        reasoningEffort?: NonNullable<Send['thinkingLevel']>;
        free?: boolean;
    } {
        const providerId = providerIdForUrl(opts.endpoint);
        if (this.catalogStore) {
            const meta = this.catalogStore.resolveModelMetadata({
                endpoint: opts.endpoint,
                providerId,
                engineId: 'xratu',
                model: opts.model,
                prefs: opts.prefs,
            });
            const reasoningEffort = this.catalogStore.resolveReasoningEffort(opts.requestedThinking, {
                endpoint: opts.endpoint,
                providerId,
                model: opts.model,
            });
            const isFreePricing = Boolean(meta.pricing && meta.pricing.input === 0 && meta.pricing.output === 0);
            return {
                ...(meta.contextWindow ? { contextWindow: meta.contextWindow } : {}),
                ...(meta.maxOutputTokens ? { maxOutputLimit: meta.maxOutputTokens } : {}),
                ...(reasoningEffort ? { reasoningEffort } : {}),
                ...(isFreePricing ? { free: true } : {}),
            };
        }
        const knowledge = knownModelKnowledge(opts.model);
        const contextWindow = resolveModelContextWindow(opts.prefs, {
            engineId: 'xratu',
            providerId,
            modelId: opts.model,
        }) ?? knowledge?.contextWindow;
        let reasoningEffort: NonNullable<Send['thinkingLevel']> | undefined;
        const clean = opts.requestedThinking?.trim().toLowerCase();
        if (clean && knowledge?.supportsReasoning !== false) {
            if (!knowledge?.reasoningLevels?.length || (knowledge.reasoningLevels as readonly string[]).includes(clean)) {
                reasoningEffort = clean as NonNullable<Send['thinkingLevel']>;
            }
        }
        return {
            ...(contextWindow ? { contextWindow } : {}),
            ...(knowledge?.maxOutputTokens ? { maxOutputLimit: knowledge.maxOutputTokens } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
        };
    }

    setLocale(locale: Locale): void {
        this.locale = locale;
    }

    private resolveReplyLanguage(preference: DesktopPrefs['replyLanguage']) {
        return preference === 'interface' ? this.locale : preference;
    }

    private loadFarsiSkill(
        language: Locale | 'auto',
        workspace: string,
        disabledSkills: readonly string[],
        prompt = '',
    ): string | undefined {
        if (language !== 'fa' && !(language === 'auto' && /\p{Script=Arabic}/u.test(prompt))) return undefined;
        const resolution = resolveSkillForRun(workspace, 'natural-farsi', new Set(disabledSkills));
        return resolution.status === 'ok' ? readSkillBody(resolution.skill.dirPath) ?? undefined : undefined;
    }

    listBackgroundJobs(): Reply {
        return { status: 'backgroundJobs', jobs: backgroundJobViews() };
    }

    killBackgroundJob(jobId: string): Reply {
        const job = getTerminalJob(jobId);
        if (!job) return { status: 'error', code: 'invalidRequest' };
        if (job.status === 'running') {
            if (job.kill('stopped by the user') === false) {
                return { status: 'error', code: 'invalidRequest' };
            }
        }
        const jobs = backgroundJobViews();
        this.emit({ type: 'backgroundJobsChanged', jobs });
        return { status: 'backgroundJobs', jobs };
    }

    private grantsFor(sessionId: string): Set<string> {
        let set = this.sessionGrants.get(sessionId);
        if (!set) {
            set = new Set();
            this.sessionGrants.set(sessionId, set);
        }
        return set;
    }

    private readTrackerFor(sessionId: string): ReadTracker {
        let tracker = this.readTrackers.get(sessionId);
        if (!tracker) {
            tracker = new ReadTracker();
            this.readTrackers.set(sessionId, tracker);
        }
        return tracker;
    }

    private storeFor(projectId: string): LocalSessionStore {
        return new LocalSessionStore(path.join(this.directory, 'projects', projectId));
    }

    private worktreeFile(projectId: string): string {
        return path.join(this.directory, 'projects', projectId, 'worktrees.json');
    }

    private threadMetaFile(projectId: string): string {
        return path.join(this.directory, 'projects', projectId, 'thread-meta.json');
    }

    private childStoreFile(projectId: string, sessionId: string): string {
        return path.join(this.directory, 'projects', projectId, 'child-sessions', `${sessionId}.json`);
    }

    private async loadProjectThreadMeta(projectId: string): Promise<Record<string, ThreadMetaEntry>> {
        const cached = this.threadMetaByProject.get(projectId);
        if (cached) return cached;
        try {
            const raw = await readFileUtf8WithRetry(this.threadMetaFile(projectId));
            const parsed = threadMetaMapSchema.safeParse(JSON.parse(raw));
            const map = parsed.success ? parsed.data : {};
            this.threadMetaByProject.set(projectId, map);
            return map;
        } catch (error) {
            if (isTransientFsLockError(error)) throw error;
            const empty: Record<string, ThreadMetaEntry> = {};
            this.threadMetaByProject.set(projectId, empty);
            return empty;
        }
    }

    private async updateThreadMeta(
        projectId: string, sessionId: string, update: (entry: ThreadMetaEntry) => ThreadMetaEntry | undefined,
    ): Promise<void> {
        const previous = this.threadMetaWrites.get(projectId) ?? Promise.resolve();
        const write = previous.catch(() => undefined).then(async () => {
            const current = await this.loadProjectThreadMeta(projectId);
            const entry = update({ ...current[sessionId] });
            const next = { ...current };
            if (entry && Object.keys(entry).length) next[sessionId] = entry;
            else delete next[sessionId];
            const file = this.threadMetaFile(projectId);
            const temp = `${file}.${randomUUID()}.tmp`;
            await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
            try {
                await writeFile(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
                await renameWithRetry(temp, file);
                this.threadMetaByProject.set(projectId, next);
            } finally {
                await rm(temp, { force: true }).catch(() => undefined);
            }
        });
        this.threadMetaWrites.set(projectId, write);
        try {
            await write;
        } finally {
            if (this.threadMetaWrites.get(projectId) === write) this.threadMetaWrites.delete(projectId);
        }
    }

    private cachedThreadMeta(projectId: string, sessionId?: string | null): ThreadMetaEntry | undefined {
        if (!sessionId) return undefined;
        return this.threadMetaByProject.get(projectId)?.[sessionId];
    }

    private cachedChildCount(projectId: string, sessionId?: string | null): number {
        if (!sessionId) return 0;
        const slot = this.childRunners.get(`${projectId}:${sessionId}`);
        return slot?.latest.length ?? 0;
    }

    private activeChildCount(projectId: string, sessionId: string): number {
        const slot = this.childRunners.get(`${projectId}:${sessionId}`);
        if (!slot) return 0;
        return slot.latest.filter((child) => {
            const st = child.executions.at(-1)?.state;
            return st === 'queued' || st === 'running' || st === 'waiting_for_workspace' || st === 'stopping';
        }).length;
    }

    private async loadProjectWorktrees(projectId: string): Promise<Record<string, WorktreeBinding>> {
        const cached = this.worktreesByProject.get(projectId);
        if (cached) return cached;
        try {
            const raw = await readFile(this.worktreeFile(projectId), 'utf8');
            const parsed = worktreeMapSchema.safeParse(JSON.parse(raw));
            const map = parsed.success ? parsed.data : {};
            this.worktreesByProject.set(projectId, map);
            return map;
        } catch {
            const empty: Record<string, WorktreeBinding> = {};
            this.worktreesByProject.set(projectId, empty);
            return empty;
        }
    }

    private readonly worktreeWrites = new Map<string, Promise<void>>();

    private async updateProjectWorktrees(projectId: string, update: (map: Record<string, WorktreeBinding>) => void) {
        const previous = this.worktreeWrites.get(projectId) ?? Promise.resolve();
        const write = previous.catch(() => undefined).then(async () => {
            const map = { ...await this.loadProjectWorktrees(projectId) };
            update(map);
            const file = this.worktreeFile(projectId);
            const temp = `${file}.${randomUUID()}.tmp`;
            await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
            try {
                await writeFile(temp, JSON.stringify(worktreeMapSchema.parse(map), null, 2), { mode: 0o600 });
                await renameWithRetry(temp, file);
                this.worktreesByProject.set(projectId, map);
            } finally {
                await rm(temp, { force: true }).catch(() => undefined);
            }
        });
        this.worktreeWrites.set(projectId, write);
        try { await write; } finally {
            if (this.worktreeWrites.get(projectId) === write) this.worktreeWrites.delete(projectId);
        }
    }

    private cachedWorktree(projectId: string, sessionId?: string | null): WorktreeBinding | undefined {
        if (!sessionId) return undefined;
        return this.worktreesByProject.get(projectId)?.[sessionId];
    }

    async resolveThreadCwd(
        projectId: string,
        projectRoot: string,
        sessionId?: string | null,
    ): Promise<{ cwd: string; worktree?: WorktreeBinding }> {
        if (!sessionId) return { cwd: projectRoot };
        const map = await this.loadProjectWorktrees(projectId);
        const binding = map[sessionId];
        if (!binding) return { cwd: projectRoot };
        try {
            if ((await stat(binding.path)).isDirectory()) {
                return { cwd: binding.path, worktree: binding };
            }
        } catch {
            // Worktree folder was removed externally; fall back cleanly.
        }
        return { cwd: projectRoot };
    }

    async bindThreadWorktree(projectId: string, sessionId: string, worktreePath: string, branch: string): Promise<void> {
        await this.updateProjectWorktrees(projectId, map => { map[sessionId] = { path: worktreePath, branch }; });
        // Retire any warm native CLI sessions previously bound to the old checkout.
        await this.cliSessions.invalidateThreadSessions(sessionId).catch(() => undefined);
        const live = this.active.get(sessionId);
        if (live && live.projectId === projectId) {
            this.emitThreadState(projectId, live.snapshot, live);
        } else {
            const store = this.storeFor(projectId);
            const snap = await store.load(sessionId).catch(() => null);
            if (snap) this.emitThreadState(projectId, snap);
        }
        this.emit({ type: 'threadsChanged', projectId });
    }

    async unbindWorktree(projectId: string, worktreePath: string): Promise<void> {
        const target = path.resolve(worktreePath);
        let changed = false;
        await this.updateProjectWorktrees(projectId, map => {
            for (const [sid, binding] of Object.entries(map)) {
                if (path.resolve(binding.path) === target) {
                    changed = true;
                    delete map[sid];
                }
            }
        });
        if (changed) this.emit({ type: 'threadsChanged', projectId });
    }

    isCheckoutBusy(cwd: string): boolean {
        return this.hasCheckoutWriter(pathIdentity(cwd));
    }

    tryAcquireCheckoutLease(cwd: string): (() => void) | null {
        return this.tryAcquireCheckoutLeaseById(pathIdentity(cwd));
    }

    private tryAcquireCheckoutLeaseById(targetId: string): (() => void) | null {
        if (this.hasCheckoutWriter(targetId)) return null;
        const owner = randomUUID();
        this.checkoutLeases.set(targetId, owner);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            if (this.checkoutLeases.get(targetId) === owner) {
                this.checkoutLeases.delete(targetId);
            }
        };
    }

    private tryAcquireCheckoutLeases(cwds: readonly string[]): (() => void) | null {
        const ids = [...new Set(cwds.map((c) => pathIdentity(c)))].sort();
        for (const id of ids) {
            if (this.hasCheckoutWriter(id)) return null;
        }
        const owner = randomUUID();
        for (const id of ids) {
            this.checkoutLeases.set(id, owner);
        }
        let released = false;
        return () => {
            if (released) return;
            released = true;
            for (const id of ids) {
                if (this.checkoutLeases.get(id) === owner) {
                    this.checkoutLeases.delete(id);
                }
            }
        };
    }

    getActiveTurnMode(projectId: string, sessionId: string, runId?: string): ApiModeLimit | undefined {
        const turn = this.active.get(sessionId);
        if (!turn || turn.projectId !== projectId) return undefined;
        if (runId && turn.id !== runId) return undefined;
        return turn.mode;
    }

    hasActiveTurns(): boolean {
        return this.active.size > 0;
    }

    async enforceOfflineMode(): Promise<void> {
        const toStop: ActiveTurn[] = [];
        for (const run of this.active.values()) {
            const usesCloud = run.engineId !== 'xratu' || !isLocalModelEndpoint(run.commandContext.endpoint);
            if (!usesCloud) continue;
            toStop.push(run);
            if (run.pendingApproval) {
                const pending = run.pendingApproval;
                run.pendingApproval = undefined;
                const denied: Record<string, boolean> = {};
                for (const item of pending.batch.approvals) denied[item.toolCallId] = false;
                pending.resolve({ decisions: denied });
            }
            if (run.pendingQuestion) {
                const pending = run.pendingQuestion;
                run.pendingQuestion = undefined;
                pending.resolve({ answers: {}, cancelled: true });
            }
            if (run.pendingSecretRequest) {
                const pending = run.pendingSecretRequest;
                pending.settled = true;
                run.pendingSecretRequest = undefined;
                pending.resolve({ status: 'cancelled' });
            }
            if (!run.abort.signal.aborted) {
                run.abort.abort();
            }
        }
        await Promise.all([
            this.cliSessions.disposeAllCloudSessions().catch(() => undefined),
            ...toStop.map((run) => run.done?.catch(() => undefined) ?? Promise.resolve()),
        ]);
    }

    private async persistQueuedItems(projectId: string, sessionId: string, items: readonly QueuedTurnItem[]): Promise<void> {
        const normalized = items.slice(0, 16).map((item) => ({ ...item, mode: item.mode }));
        await this.updateThreadMeta(projectId, sessionId, (meta) => {
            if (normalized.length > 0) meta.pendingQueued = normalized;
            else delete meta.pendingQueued;
            return meta;
        }).catch(() => undefined);
    }

    async inheritedThreadRoute(
        project: ProjectedProject, sessionId: string,
        connection: (id?: string) => Promise<{ endpoint: string; model: string } | undefined>,
    ): Promise<ProxyRouteSpec> {
        const selection = (await this.loadProjectThreadMeta(project.id))[sessionId]?.composerModel;
        const config = await this.getEngineConfig?.() ?? defaultEngineConfig;
        const snap = selection ? undefined : await this.storeFor(project.id).load(sessionId);
        const engineId = selection?.engineId ?? (snap?.uiHistory.length ? snap.engineSession?.engineId : undefined) ?? config.activeEngine;
        if (engineId === 'claude') return 'direct';
        const target = engineId === 'xratu' ? await connection(selection?.connectionId) : undefined;
        const endpoint = target?.endpoint ?? '';
        const model = selection?.model ?? target?.model ?? (engineId === 'opencode' ? config.cliModels?.opencode : undefined);
        if (target) await this.catalogStore?.ensureLoaded();
        const free = target && model ? this.resolveRuntimeModelMeta({
            endpoint, model, prefs: await this.getDesktopPrefs?.() ?? defaultDesktopPrefs,
        }).free : undefined;
        return resolveScopedThreadRoute(endpoint, normalizeBuiltinProxyConfig(getActiveNetworkConfig().builtin), {
            isOpenCode: isOpenCodeFreeModel({ engineId, model, endpoint, free, opencodeFreeOnly: config.opencodeFreeOnly }),
        });
    }

    async setThreadProxyRoute(
        project: ProjectedProject,
        sessionId: string,
        route: ProxyRouteSpec,
    ): Promise<Reply> {
        const store = this.storeFor(project.id);
        const snap = await store.load(sessionId);
        if (!snap || snap.workspace !== project.path) {
            return { status: 'error', code: 'invalidRequest' };
        }
        const meta = (await this.loadProjectThreadMeta(project.id))[sessionId];
        const engineCfg = this.getEngineConfig ? await this.getEngineConfig().catch(() => defaultEngineConfig) : defaultEngineConfig;
        const effectiveEngine = meta?.composerModel?.engineId
            ?? (snap.uiHistory.length > 0 ? snap.engineSession?.engineId : undefined)
            ?? engineCfg.activeEngine;
        if (effectiveEngine === 'claude' && isClaudeAutoSwitchRoute(route)) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: 'Auto-switching proxy presets are disabled for Claude Code. Keep Direct (static IP) or one dedicated static node to avoid account bans.',
            };
        }
        await this.updateThreadMeta(project.id, sessionId, meta => {
            if (route === 'inherit') delete meta.proxyRoute;
            else meta.proxyRoute = route;
            return meta;
        });
        // Retire any warm Claude session so the next turn starts with the new proxy environment.
        await this.cliSessions.invalidateThreadSessions(sessionId, 'claude').catch(() => undefined);
        const live = this.active.get(sessionId);
        this.emit({ type: 'threadsChanged', projectId: project.id });
        this.emitThreadState(project.id, live ? live.snapshot : snap, live);
        return this.projection(project.id, live ? live.snapshot : snap, live);
    }

    async setComposerModel(project: ProjectedProject, sessionId: string, selection: ComposerModelSelection): Promise<Reply> {
        const snapshot = await this.storeFor(project.id).load(sessionId);
        if (!snapshot || snapshot.workspace !== project.path) return { status: 'error', code: 'invalidRequest' };
        await this.updateThreadMeta(project.id, sessionId, meta => ({ ...meta, composerModel: selection }));
        const live = this.active.get(sessionId);
        if (live?.activeCliHandle?.updateLiveOptions && selection.engineId === live.engineId && selection.model && selection.model !== 'default') {
            void live.activeCliHandle.updateLiveOptions({ model: selection.model }).catch(() => undefined);
        }
        this.emit({ type: 'threadsChanged', projectId: project.id });
        this.emitThreadState(project.id, live?.snapshot ?? snapshot, live);
        return this.projection(project.id, live?.snapshot ?? snapshot, live);
    }

    private extrasForSession(sid: string | undefined) {
        if (!sid) return undefined;
        return {
            promptSuggestion: this.promptSuggestions.get(sid) ?? null,
            goal: this.threadGoals.get(sid) ?? null,
            limitRecovery: this.limitRecoveries.get(sid)?.recovery ?? null,
            ...(this.threadFastMode.has(sid) ? { fastMode: this.threadFastMode.get(sid) } : {}),
            ...(this.threadServiceTier.has(sid) ? { serviceTier: this.threadServiceTier.get(sid) } : {}),
        };
    }

    private clearLimitRecovery(sessionId: string): void {
        const timer = this.limitRecoveryTimers.get(sessionId);
        if (timer) {
            clearTimeout(timer);
            this.limitRecoveryTimers.delete(sessionId);
        }
        this.limitRecoveries.delete(sessionId);
    }

    /**
     * Port of T3 Code's UsageLimitRecoveryWorker scheduling safety invariants:
     * - Never schedules if resetAt <= stoppedAt (prevents expired-window loops)
     * - Never auto-arms past MAX_OVERDUE_ARM_MS (24h)
     * - Single-shot per runId:resetAt; verifies thread is idle before dispatching
     */
    private scheduleLimitAutoResume(sessionId: string): void {
        const existing = this.limitRecoveryTimers.get(sessionId);
        if (existing) {
            clearTimeout(existing);
            this.limitRecoveryTimers.delete(sessionId);
        }
        const entry = this.limitRecoveries.get(sessionId);
        if (!entry || !entry.recovery.autoResume || !entry.recovery.resetAt) return;
        const resetMs = Date.parse(entry.recovery.resetAt);
        const nowMs = Date.now();
        const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;
        if (!Number.isFinite(resetMs) || resetMs <= entry.recovery.stoppedAt) return;
        if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return;

        // Add +2s clock-skew cushion after resetAt; clamp to signed 32-bit timer max.
        const rawDelay = Math.max(2_000, resetMs - nowMs + 2_000);
        const MAX_TIMER_MS = 2_147_483_640;
        const delayMs = Math.min(rawDelay, MAX_TIMER_MS);
        const expectedRunId = entry.recovery.runId;
        const expectedResetAt = entry.recovery.resetAt;

        const timer = setTimeout(() => {
            this.limitRecoveryTimers.delete(sessionId);
            const current = this.limitRecoveries.get(sessionId);
            if (!current || !current.recovery.autoResume) return;
            if (current.recovery.runId !== expectedRunId || current.recovery.resetAt !== expectedResetAt) return;
            if (this.active.has(sessionId)) return;
            if (Date.now() < resetMs) {
                this.scheduleLimitAutoResume(sessionId);
                return;
            }
            this.clearLimitRecovery(sessionId);
            void (async () => {
                const freshSnap = await current.store.load(sessionId).catch(() => null);
                if (!freshSnap || this.active.has(sessionId)) return;
                await this.launchTurn(
                    current.project,
                    current.store,
                    freshSnap,
                    current.checkpointDir,
                    {
                        type: 'startTurn',
                        projectId: current.project.id,
                        sessionId,
                        runId: randomUUID(),
                        endpoint: current.commandContext.endpoint,
                        model: current.commandContext.model,
                        engineId: current.engineId,
                        ...(current.commandContext.connectionId ? { connectionId: current.commandContext.connectionId } : {}),
                        ...(current.commandContext.thinkingLevel ? { thinkingLevel: current.commandContext.thinkingLevel } : {}),
                        mode: current.mode,
                        prompt: 'Continue where you left off.',
                    },
                    'Continue where you left off.',
                    undefined,
                    current.commandContext.key,
                    [],
                    current.commandContext.apiStyle,
                    current.commandContext.auth,
                    current.externalOrigin ? { externalOrigin: true } : undefined,
                ).catch(() => undefined);
            })();
        }, delayMs);
        timer.unref();
        this.limitRecoveryTimers.set(sessionId, timer);
    }

    private extractLimitResetAt(engineId: DesktopEngineId, errorText: string, stoppedAt: number): string | null {
        if (engineId !== 'xratu') {
            const quota = this.cliSessions.getCachedQuota(engineId);
            if (quota?.windows.length) {
                const blocked = quota.windows.filter((w) =>
                    w.usedPercent >= 99
                    && w.resetsAt
                    && Number.isFinite(Date.parse(w.resetsAt))
                    && Date.parse(w.resetsAt) > stoppedAt,
                );
                if (blocked.length > 0) {
                    blocked.sort((a, b) => Date.parse(b.resetsAt!) - Date.parse(a.resetsAt!));
                    return blocked[0].resetsAt!;
                }
            }
        }
        const isoMatch = errorText.match(/20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/);
        if (isoMatch) {
            const parsed = Date.parse(isoMatch[0]);
            if (Number.isFinite(parsed) && parsed > stoppedAt) return new Date(parsed).toISOString();
        }
        const relMatch = errorText.match(/(?:resets?|try again|retry)\s+(?:in|after)\s+(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?\s*(?:(\d+)\s*s(?:ec(?:onds?)?)?)?/i);
        if (relMatch) {
            const d = Number(relMatch[1] || 0);
            const h = Number(relMatch[2] || 0);
            const m = Number(relMatch[3] || 0);
            const s = Number(relMatch[4] || 0);
            const deltaMs = ((d * 24 + h) * 3600 + m * 60 + s) * 1000;
            if (deltaMs >= 5_000) return new Date(stoppedAt + deltaMs).toISOString();
        }
        const retrySecMatch = errorText.match(/retry[-_\s]after[:\s]+(\d+)/i);
        if (retrySecMatch) {
            const secs = Number(retrySecMatch[1]);
            if (Number.isFinite(secs) && secs >= 5) return new Date(stoppedAt + secs * 1000).toISOString();
        }
        return null;
    }

    private projection(projectId: string, snapshot: SavedThread | null, active?: ActiveTurn): Reply {
        const sid = snapshot?.sessionId;
        return {
            status: 'thread',
            thread: buildThreadSnapshot(
                projectId,
                snapshot,
                active,
                sid ? this.sessionGrants.get(sid) : undefined,
                this.cachedWorktree(projectId, sid),
                this.cachedThreadMeta(projectId, sid),
                this.cachedChildCount(projectId, sid),
                this.extrasForSession(sid),
            ),
        };
    }

    private hasCheckoutWriter(workspaceIdentity: string): boolean {
        if (this.checkoutLeases.has(workspaceIdentity)) return true;
        for (const turns of [this.active, this.starting]) {
            for (const turn of turns.values()) {
                if (turn.workspaceIdentity === workspaceIdentity && turn.mode !== 'plan') return true;
            }
        }
        return false;
    }

    hasActiveProject(projectId: string): boolean {
        return !!this.activeForProject(projectId) || [...this.starting.values()].some(turn => turn.projectId === projectId);
    }

    private activeForProject(projectId: string, sessionId?: string | null): ActiveTurn | undefined {
        if (sessionId) {
            const turn = this.active.get(sessionId);
            return turn?.projectId === projectId ? turn : undefined;
        }
        for (const turn of this.active.values()) {
            if (turn.projectId === projectId) return turn;
        }
        return undefined;
    }

    pendingAttention(): PendingAttentionItem[] {
        const items: PendingAttentionItem[] = [];
        for (const run of this.active.values()) {
            const pending = run.pendingApproval?.batch;
            if (pending) {
                const summary = summarizePendingTarget(pending);
                const title = resolveSessionTitle(run.snapshot.title, run.snapshot.renamed, run.workspace, run.snapshot.uiHistory) ?? '';
                items.push({
                    projectId: run.projectId,
                    projectName: run.projectName.slice(0, 512),
                    sessionId: run.snapshot.sessionId,
                    threadTitle: title.slice(0, 128),
                    runId: run.id,
                    ...(run.externalOrigin ? { externalOrigin: true } : {}),
                    editId: summary.editId,
                    file: summary.file,
                    createdAt: pending.createdAt,
                    kind: summary.kind,
                    approvalId: pending.approvalId,
                    itemIds: pending.approvals.map((a) => a.toolCallId),
                    count: pending.approvals.length,
                    targetComplete: summary.targetComplete,
                    ...(pending.subagent ? { subagent: pending.subagent } : {}),
                });
            }
            const pendingSecret = run.pendingSecretRequest;
            if (pendingSecret && !pendingSecret.settled) {
                const title = resolveSessionTitle(run.snapshot.title, run.snapshot.renamed, run.workspace, run.snapshot.uiHistory) ?? '';
                items.push({
                    projectId: run.projectId,
                    projectName: run.projectName.slice(0, 512),
                    sessionId: run.snapshot.sessionId,
                    threadTitle: title.slice(0, 128),
                    runId: run.id,
                    editId: pendingSecret.request.requestId,
                    ...(run.externalOrigin ? { externalOrigin: true } : {}),
                    file: pendingSecret.request.label.slice(0, 200),
                    createdAt: pendingSecret.request.createdAt,
                    kind: 'secret',
                    targetComplete: false,
                });
            }
        }
        items.sort((a, b) => a.createdAt - b.createdAt);
        return items.slice(0, 64);
    }

    private emitAttention() {
        this.emit({ type: 'attentionChanged', items: this.pendingAttention() });
    }

    private flushDeltas(run: ActiveTurn) {
        if (run.flushTimer) {
            clearTimeout(run.flushTimer);
            run.flushTimer = undefined;
        }
        if (run.pendingThinkingDelta) {
            const delta = run.pendingThinkingDelta;
            run.pendingThinkingDelta = '';
            this.emit({
                type: 'runDelta',
                projectId: run.projectId,
                sessionId: run.snapshot.sessionId,
                runId: run.id,
                delta,
                channel: 'thinking',
            });
        }
        if (run.pendingTextDelta) {
            const delta = run.pendingTextDelta;
            run.pendingTextDelta = '';
            this.emit({
                type: 'runDelta',
                projectId: run.projectId,
                sessionId: run.snapshot.sessionId,
                runId: run.id,
                delta,
                channel: 'text',
            });
        }
        if (run.pendingToolDeltas.size > 0) {
            const entries = [...run.pendingToolDeltas.entries()];
            run.pendingToolDeltas.clear();
            for (const [callId, delta] of entries) {
                if (!delta) continue;
                this.emit({
                    type: 'runDelta',
                    projectId: run.projectId,
                    sessionId: run.snapshot.sessionId,
                    runId: run.id,
                    delta,
                    channel: 'toolOutput',
                    callId,
                });
            }
        }
    }

    private scheduleFlush(run: ActiveTurn) {
        if (!run.flushTimer) {
            run.flushTimer = setTimeout(() => this.flushDeltas(run), deltaFlushIntervalMs);
        }
    }

    private pushRunChunk(run: ActiveTurn, chunk: string, opts?: { segment?: boolean }) {
        if (!chunk) return;
        const now = Date.now();
        if (opts?.segment) {
            this.closeOpenTextStep(run);
            const sep = run.text.length > 0 && !/\n\n$/.test(run.text)
                ? (run.text.endsWith('\n') ? '\n' : '\n\n')
                : '';
            const remaining = outputLimit - run.text.length;
            if (remaining <= 0) return;
            const added = (sep + chunk).slice(0, remaining);
            const slice = chunk.slice(0, outputLimit);
            if (!added) return;
            run.text += added;
            run.steps.push({
                id: `text-${randomUUID().slice(0, 8)}`,
                kind: 'text',
                text: slice,
                startedAt: now,
                endedAt: now,
            });
            if (run.steps.length > 200) run.steps.shift();
            this.emitThreadState(run.projectId, run.snapshot, run);
            return;
        }
        let step = run.steps.at(-1);
        let sep = '';
        if (!step || step.kind !== 'text' || step.endedAt !== undefined) {
            if (run.text.length > 0 && !/\n\n$/.test(run.text)) {
                sep = run.text.endsWith('\n') ? '\n' : '\n\n';
            }
            step = {
                id: `text-${randomUUID().slice(0, 8)}`,
                kind: 'text',
                text: '',
                startedAt: now,
            };
            run.steps.push(step);
            if (run.steps.length > 200) run.steps.shift();
        }
        const remaining = outputLimit - run.text.length;
        if (remaining <= 0) return;
        const textSlice = chunk.slice(0, Math.max(0, remaining - sep.length));
        if (!textSlice && !sep) return;
        const delta = sep + textSlice;
        run.text += delta;
        const stepRemaining = outputLimit - step.text.length;
        if (stepRemaining > 0 && textSlice) {
            step.text += textSlice.slice(0, stepRemaining);
        }
        run.pendingTextDelta += delta;
        this.scheduleFlush(run);
    }

    private pushThinkingChunk(run: ActiveTurn, chunk: string, opts?: { cumulative?: boolean; newBlock?: boolean }) {
        if (!chunk) return;
        this.closeOpenTextStep(run);
        if (opts?.newBlock) {
            const current = run.steps.at(-1);
            if (current && current.kind === 'thinking' && current.endedAt === undefined && current.text.trim()) {
                this.flushDeltas(run);
                this.closeOpenThinkingStep(run);
                const nextStep: ThreadStep = {
                    id: `think-${randomUUID().slice(0, 8)}`,
                    kind: 'thinking',
                    text: chunk.slice(0, outputLimit),
                    startedAt: Date.now(),
                };
                run.steps.push(nextStep);
                if (run.steps.length > 200) run.steps.shift();
                this.emitThreadState(run.projectId, run.snapshot, run);
                return;
            }
        }
        let step = run.steps.at(-1);
        const created = !step || step.kind !== 'thinking' || step.endedAt !== undefined;
        if (created) {
            step = {
                id: `think-${randomUUID().slice(0, 8)}`,
                kind: 'thinking',
                text: '',
                startedAt: Date.now(),
            };
            run.steps.push(step);
            if (run.steps.length > 200) run.steps.shift();
        }
        if (opts?.cumulative && !created) {
            const bounded = chunk.slice(0, outputLimit);
            if (bounded === step!.text) return;
            if (bounded.startsWith(step!.text)) {
                const delta = bounded.slice(step!.text.length);
                if (!delta) return;
                step!.text = bounded;
                run.pendingThinkingDelta += delta;
                this.scheduleFlush(run);
                return;
            }
            // Retry or restarted thinking stream on the same round: replace cleanly and sync snapshot.
            step!.text = bounded;
            run.pendingThinkingDelta = '';
            this.emitThreadState(run.projectId, run.snapshot, run);
            return;
        }
        const remaining = outputLimit - step!.text.length;
        if (remaining <= 0) return;
        const slice = chunk.slice(0, remaining);
        step!.text += slice;
        run.pendingThinkingDelta += slice;
        this.scheduleFlush(run);
    }

    private pauseWatchdog(run: ActiveTurn, reason: string) {
        const wasEmpty = run.watchdogPauseReasons.size === 0;
        run.watchdogPauseReasons.add(reason);
        if (wasEmpty) {
            run.setWorkWatchdogPaused?.(true);
        }
    }

    private resumeWatchdog(run: ActiveTurn, reason: string) {
        if (!run.watchdogPauseReasons.delete(reason)) return;
        if (run.watchdogPauseReasons.size === 0) {
            run.setWorkWatchdogPaused?.(false);
        }
    }

    private pushToolOutputChunk(run: ActiveTurn, callId: string, rawChunk: string) {
        if (!rawChunk) return;
        let redactor = run.toolStreamRedactors.get(callId);
        if (!redactor) {
            redactor = this.secretRequests.createStreamRedactor(run.snapshot.sessionId);
            run.toolStreamRedactors.set(callId, redactor);
        }
        const chunk = redactor.push(rawChunk);
        if (!chunk) return;
        const step = run.steps.find((s) => s.callId === callId);
        if (step) {
            const combined = (step.live ?? '') + chunk;
            step.live = combined.length > stepLiveOutputLimit ? combined.slice(-stepLiveOutputLimit) : combined;
        }
        const prev = run.pendingToolDeltas.get(callId) ?? '';
        const merged = prev + chunk;
        run.pendingToolDeltas.set(callId, merged.length > stepLiveOutputLimit ? merged.slice(-stepLiveOutputLimit) : merged);
        this.scheduleFlush(run);
    }

    private flushToolStreamRedactor(run: ActiveTurn, callId: string) {
        const redactor = run.toolStreamRedactors.get(callId);
        if (!redactor) return;
        run.toolStreamRedactors.delete(callId);
        const tail = redactor.flush();
        if (!tail) return;
        const step = run.steps.find((s) => s.callId === callId);
        if (step) {
            const combined = (step.live ?? '') + tail;
            step.live = combined.length > stepLiveOutputLimit ? combined.slice(-stepLiveOutputLimit) : combined;
        }
        const prev = run.pendingToolDeltas.get(callId) ?? '';
        const merged = prev + tail;
        run.pendingToolDeltas.set(callId, merged.length > stepLiveOutputLimit ? merged.slice(-stepLiveOutputLimit) : merged);
        this.scheduleFlush(run);
    }

    private closeOpenThinkingStep(run: ActiveTurn) {
        const step = run.steps.at(-1);
        if (step && step.kind === 'thinking' && step.endedAt === undefined) {
            step.endedAt = Date.now();
        }
    }

    private closeOpenTextStep(run: ActiveTurn) {
        const step = run.steps.at(-1);
        if (step && step.kind === 'text' && step.endedAt === undefined) {
            step.endedAt = Date.now();
        }
    }

    private emitThreadState(projectId: string, snapshot: SavedThread, active?: ActiveTurn) {
        if (active) this.flushDeltas(active);
        const sid = snapshot.sessionId;
        this.emit({
            type: 'threadUpdated',
            projectId,
            sessionId: sid,
            thread: buildThreadSnapshot(
                projectId,
                snapshot,
                active,
                this.sessionGrants.get(sid),
                this.cachedWorktree(projectId, sid),
                this.cachedThreadMeta(projectId, sid),
                this.cachedChildCount(projectId, sid),
                this.extrasForSession(sid),
            ),
        });
    }

    async navigate(
        project: ProjectedProject,
        command: Exclude<ThreadNavigation, { type: 'searchThreads' }>,
        preparedWorktree?: { worktreePath: string; branch: string },
    ): Promise<Reply | { sessionId: string } | { deletedSessionId: string; nextSessionId?: string }> {
        const workspace = project.path;
        const selected = project.sessionId;
        const store = this.storeFor(command.projectId);
        if (command.type === 'newThread') {
            if (command.select !== false && selected && !this.active.has(selected)) {
                const existing = await store.load(selected);
                const meta = (await this.loadProjectThreadMeta(project.id))[selected];
                if (existing && existing.workspace === workspace && existing.uiHistory.length === 0 && !existing.renamed && !meta?.composerModel
                    && !project.modelOverride && !project.defaultCli && meta?.defaultMode === project.defaultMode
                    && project.defaultWorkspace !== 'worktree') {
                    return { sessionId: selected };
                }
            }
            const created = await store.create(workspace, 'xratu', async id => {
                if (preparedWorktree) {
                    await this.updateProjectWorktrees(project.id, map => {
                        map[id] = { path: preparedWorktree.worktreePath, branch: preparedWorktree.branch };
                    });
                }
                if (command.select !== false && (project.defaultMode || project.modelOverride || project.defaultCli)) {
                    await this.updateThreadMeta(project.id, id, meta => ({
                        ...meta,
                        defaultMode: project.defaultMode ?? 'full',
                        ...(project.modelOverride && { composerModel: { engineId: 'xratu', ...project.modelOverride } }),
                        ...(project.defaultCli && { composerModel: project.defaultCli }),
                    }));
                }
            });
            this.emit({ type: 'threadsChanged', projectId: command.projectId });
            return { sessionId: created.id };
        }
        if (command.type === 'listThreads' && command.snapshotId) {
            const page = this.threadPages.get(command.snapshotId);
            if (!page || page.projectId !== project.id || page.expires < Date.now()) return { status: 'error', code: 'invalidRequest' };
            const end = command.offset + threadPageSize;
            return { status: 'threads', projectId: project.id, snapshotId: command.snapshotId, selected: page.selected,
                active: page.active, sessions: page.sessions.slice(command.offset, end), nextOffset: page.sessions.length > end ? end : null };
        }
        const sessions = await store.list(workspace);
        if (command.type === 'listThreads') {
            const end = command.offset + threadPageSize;
            const projectActive = this.activeForProject(command.projectId, selected) ?? this.activeForProject(command.projectId);
            const wtMap = await this.loadProjectWorktrees(command.projectId);
            const metaMap = await this.loadProjectThreadMeta(command.projectId);
            const now = Date.now();
            const visibleSessions = sessions.filter(({ id }) => !metaMap[id]?.sideChatOf);
            const enriched = await Promise.all(visibleSessions.map(async ({ id, title, hermes, createdAt, updatedAt, engineId, model, renamed, messageCount, enginesUsed, lastAssistantStatus }) => {
                const live = this.active.get(id);
                const wt = wtMap[id];
                const meta = metaMap[id];
                const activeSnooze = meta?.snoozedUntil && meta.snoozedUntil > now ? meta.snoozedUntil : undefined;
                const activeChildren = this.activeChildCount(command.projectId, id);
                const children = this.toChildViews(this.childRunners.get(`${command.projectId}:${id}`)?.latest ?? []);
                const awaiting = live?.pendingApproval || children.some(child => child.state === 'waiting_for_approval')
                    ? 'approval' as const
                    : (live?.pendingQuestion || live?.pendingSecretRequest || children.some(child => child.state === 'waiting_for_answer'))
                        ? 'input' as const
                        : undefined;
                if (!enginesUsed && (messageCount ?? 1) > 0) {
                    const old = await store.load(id).catch(() => null);
                    if (old) ({ enginesUsed, lastAssistantStatus, messageCount } = transcriptMetadata(old.uiHistory));
                }
                const resolvedEngine: DesktopEngineId = live?.engineId ?? meta?.composerModel?.engineId ?? engineId ?? 'xratu';
                const activeChildEngines = activeChildren > 0
                    ? children
                        .filter((child) => (
                            child.state === 'queued'
                            || child.state === 'running'
                            || child.state === 'waiting_for_workspace'
                            || child.state === 'stopping'
                            || child.state === 'waiting_for_approval'
                            || child.state === 'waiting_for_answer'
                        ))
                        .slice(0, 16)
                        .map((child) => child.engineId ?? resolvedEngine)
                    : [];
                let resolvedMessageCount = messageCount;
                if (resolvedMessageCount === undefined) {
                    if (live || model || renamed || meta?.forkedFrom) {
                        resolvedMessageCount = 1;
                    } else {
                        const snap = await store.load(id).catch(() => null);
                        resolvedMessageCount = snap?.uiHistory.length ?? 0;
                    }
                }
                return {
                    id,
                    projectId: command.projectId,
                    title: title.slice(0, 128),
                    ...(hermes && { hermes: true }),
                    createdAt,
                    updatedAt,
                    engineId: resolvedEngine,
                    enginesUsed: live ? [...(enginesUsed ?? []).filter(engine => engine !== live.engineId), live.engineId] : enginesUsed,
                    lastAssistantStatus,
                    ...(!(meta?.externalOrigin && meta.lastCompletedRun?.status === 'complete') && !meta?.settledAt && meta?.lastCompletedRun && meta.lastReadRunId !== meta.lastCompletedRun.id
                        && (meta.lastCompletedRun.status === 'complete' || meta.lastCompletedRun.status === 'failed')
                        ? { unreadStatus: meta.lastCompletedRun.status } : {}),
                    awaiting,
                    messageCount: resolvedMessageCount,
                    ...(meta?.composerModel ? { hasComposerModel: true as const } : {}),
                    ...(live ? { active: true, runStartedAt: live.createdAt } : {}),
                    ...(live?.workWaits.size && !live.abort.signal.aborted ? { waitingForWork: true as const } : {}),
                    ...(live?.pendingApproval || live?.pendingSecretRequest ? { needsAttention: true } : {}),
                    ...(wt ? { worktreeBranch: wt.branch } : {}),
                    ...(meta?.pinnedAt ? { pinnedAt: meta.pinnedAt } : {}),
                    ...(activeSnooze ? { snoozedUntil: activeSnooze } : {}),
                    ...(meta?.settledAt ? { settledAt: meta.settledAt } : {}),
                    ...(meta?.archivedAt ? { archivedAt: meta.archivedAt } : {}),
                    ...(meta?.forkedFrom ? { forkedFrom: meta.forkedFrom } : {}),
                    ...(meta?.proxyRoute ? { proxyRoute: meta.proxyRoute } : {}),
                    ...(activeChildren > 0 ? { activeChildren } : {}),
                    ...(activeChildEngines.length > 0 ? { activeChildEngines } : {}),
                };
            }));
            // Keep pinned threads first, with new threads ordered by creation time.
            enriched.sort((a, b) => {
                const aPin = a.pinnedAt ?? 0;
                const bPin = b.pinnedAt ?? 0;
                if (aPin !== bPin) return bPin - aPin;
                return b.createdAt - a.createdAt || a.id.localeCompare(b.id);
            });
            const snapshotId = randomUUID();
            for (const [key, page] of this.threadPages) if (page.expires < Date.now()) this.threadPages.delete(key);
            while (this.threadPages.size >= 64) this.threadPages.delete(this.threadPages.keys().next().value!);
            this.threadPages.set(snapshotId, { projectId: project.id, selected: selected ?? enriched[0]?.id ?? null,
                active: projectActive?.snapshot.sessionId ?? null, sessions: enriched, expires: Date.now() + 300_000 });
            return {
                status: 'threads', snapshotId,
                projectId: command.projectId,
                selected: selected ?? enriched[0]?.id ?? null,
                active: projectActive?.snapshot.sessionId ?? null,
                sessions: enriched.slice(command.offset, end),
                nextOffset: enriched.length > end ? end : null,
            };
        }
        if (command.type === 'renameThread') {
            const owned = sessions.some(({ id }) => id === command.sessionId) &&
                (await store.load(command.sessionId))?.workspace === workspace;
            if (!owned) return { status: 'error', code: 'invalidRequest' };
            const ok = await store.rename(command.sessionId, command.title);
            if (!ok) return { status: 'error', code: 'storageUnavailable' };
            const live = this.active.get(command.sessionId);
            if (live) live.snapshot = { ...live.snapshot, title: command.title, renamed: true };
            this.emit({ type: 'threadsChanged', projectId: command.projectId });
            const reloaded = await store.load(command.sessionId);
            if (reloaded) this.emitThreadState(command.projectId, reloaded, live);
            return reloaded ? this.projection(command.projectId, reloaded, live) : { status: 'error', code: 'storageUnavailable' };
        }
        if (command.type === 'deleteThread') {
            const owned = sessions.some(({ id }) => id === command.sessionId) &&
                (await store.load(command.sessionId))?.workspace === workspace;
            if (!owned) return { status: 'error', code: 'invalidRequest' };
            if (this.active.has(command.sessionId)) return { status: 'error', code: 'turnBusy' };
            const ok = await store.delete(command.sessionId);
            if (!ok) return { status: 'error', code: 'storageUnavailable' };
            this.sessionGrants.delete(command.sessionId);
            this.readTrackers.delete(command.sessionId);
            const slotKey = `${command.projectId}:${command.sessionId}`;
            const childSlot = this.childRunners.get(slotKey);
            if (childSlot) {
                this.childRunners.delete(slotKey);
                await childSlot.runner.close().catch(() => undefined);
            }
            const bridgeSlot = this.cliMcpBridges.get(slotKey);
            if (bridgeSlot) {
                this.cliMcpBridges.delete(slotKey);
                await bridgeSlot.bridge.close().catch(() => undefined);
                if (bridgeSlot.claudeConfigPath) await rm(bridgeSlot.claudeConfigPath, { force: true }).catch(() => undefined);
            }
            await this.cliSessions.closeThread(command.sessionId).catch(() => undefined);
            await removeChildFamily(this.childStoreFile(command.projectId, command.sessionId)).catch(() => undefined);
            await this.updateThreadMeta(command.projectId, command.sessionId, () => undefined).catch(() => undefined);
            const remaining = sessions.filter(({ id }) => id !== command.sessionId);
            this.emit({ type: 'threadsChanged', projectId: command.projectId });
            return { deletedSessionId: command.sessionId, nextSessionId: remaining[0]?.id };
        }
        const owned = sessions.some(({ id }) => id === command.sessionId) &&
            (await store.load(command.sessionId))?.workspace === workspace;
        if (owned && (command.type === 'markThreadRead' || command.type === 'selectThread')) {
            const meta = (await this.loadProjectThreadMeta(command.projectId))[command.sessionId];
            if (meta?.lastCompletedRun && meta.lastReadRunId !== meta.lastCompletedRun.id) {
                await this.updateThreadMeta(command.projectId, command.sessionId, current => ({
                    ...current, lastReadRunId: meta.lastCompletedRun?.id,
                }));
                this.emit({ type: 'threadsChanged', projectId: command.projectId });
            }
            if (command.type === 'markThreadRead') {
                const snapshot = this.active.get(command.sessionId)?.snapshot ?? await store.load(command.sessionId);
                if (snapshot) return this.projection(command.projectId, snapshot, this.active.get(command.sessionId));
            }
        }
        return owned ? { sessionId: command.sessionId } : { status: 'error', code: 'invalidRequest' };
    }

    /**
     * Fork a settled thread (optionally from a specific message ID) into a fresh
     * thread preserving committed history and recording parent lineage.
     * Follows T3 Code Orchestrator v2 `ThreadForkService`: in-progress runs cannot be forked.
     */
    async forkThread(
        project: ProjectedProject,
        input: ForkThreadInput,
    ): Promise<Reply | { sessionId: string } | { sideChat: true; sessionId: string; parentSessionId: string | null; title: string }> {
        const isSideChat = input.sideChat === true;
        if (!isSideChat) {
            if (!input.sessionId) return { status: 'error', code: 'invalidRequest' };
            if (this.active.has(input.sessionId)) {
                return { status: 'error', code: 'turnBusy' };
            }
        }
        const store = this.storeFor(project.id);
        const liveParent = input.sessionId ? this.active.get(input.sessionId) : undefined;
        const source = input.sessionId
            ? (liveParent?.snapshot ?? await store.load(input.sessionId))
            : null;
        if (input.sessionId && (!source || source.workspace !== project.path)) {
            if (!isSideChat) return { status: 'error', code: 'invalidRequest' };
        }
        const validSource = source && source.workspace === project.path ? source : null;

        let uiHistory = validSource ? [...validSource.uiHistory] : [];
        let localHistory = validSource ? [...validSource.localHistory] : [];
        let summary = validSource ? validSource.summary : null;
        let replayUserTurns = validSource ? validSource.replayUserTurns : null;
        if (input.messageId && validSource) {
            const idx = uiHistory.findIndex((raw) => raw && typeof raw === 'object' && (raw as { id?: string }).id === input.messageId);
            if (idx === -1) return { status: 'error', code: 'invalidRequest' };
            uiHistory = uiHistory.slice(0, idx + 1);
            const targetUserTurns = uiHistory.filter((raw) => raw && typeof raw === 'object' && (raw as { role?: string }).role === 'user').length;
            let seenUsers = 0;
            let cutLocal = localHistory.length;
            for (let i = 0; i < localHistory.length; i++) {
                if (isUserTurn(localHistory[i])) {
                    seenUsers++;
                    if (seenUsers > targetUserTurns) {
                        cutLocal = i;
                        break;
                    }
                }
            }
            localHistory = localHistory.slice(0, cutLocal);
            // Adjust rolling compaction metadata when slicing earlier than the
            // end of the source thread so a forked branch never inherits a
            // summary describing future turns or an out-of-range replay count.
            if (cutLocal < validSource.localHistory.length) {
                const sourceUsers = countUserRows(validSource.localHistory);
                const forkedUsers = countUserRows(localHistory);
                if (validSource.replayUserTurns != null) {
                    const compactedPrefix = Math.max(0, sourceUsers - validSource.replayUserTurns);
                    if (forkedUsers <= compactedPrefix) {
                        summary = null;
                        replayUserTurns = null;
                    } else {
                        replayUserTurns = forkedUsers - compactedPrefix;
                    }
                } else {
                    replayUserTurns = null;
                }
            }
        }

        const sourceTitle = (
            validSource
                ? (resolveSessionTitle(validSource.title, validSource.renamed, validSource.workspace, validSource.uiHistory) ?? project.name)
                : project.name
        ).slice(0, 110);
        const created = await store.create(project.path, validSource?.engineSession?.engineId ?? 'xratu');
        const nextTitle = (
            input.title?.trim()
            || (isSideChat ? `Side chat · ${sourceTitle}` : `${sourceTitle} (fork)`)
        ).slice(0, 128);
        const baseTemplate = validSource ?? (await store.load(created.id));
        if (!baseTemplate) return { status: 'error', code: 'storageUnavailable' };
        let forkedNativeSessionId: string | undefined;
        if (!input.messageId && validSource?.engineSession?.nativeSessionId) {
            const engineCfg = this.getEngineConfig ? await this.getEngineConfig().catch(() => defaultEngineConfig) : defaultEngineConfig;
            const srcEngine = validSource.engineSession.engineId;
            if (srcEngine === 'codex') {
                const bin = engineCfg.customPaths?.codex?.trim() || 'codex';
                forkedNativeSessionId = await this.cliSessions.getCodexClient(bin)
                    .forkThread(validSource.engineSession.nativeSessionId, project.path)
                    .catch(() => undefined);
            } else if (srcEngine === 'opencode') {
                const bin = engineCfg.customPaths?.opencode?.trim() || 'opencode';
                forkedNativeSessionId = await this.cliSessions.getOpenCodeClient(bin)
                    .forkSession(validSource.engineSession.nativeSessionId)
                    .catch(() => undefined);
            }
        }
        const forked: SavedThread = {
            ...baseTemplate,
            sessionId: created.id,
            title: nextTitle,
            renamed: true,
            summary,
            replayUserTurns,
            uiHistory,
            localHistory,
            pendingTurn: null,
            // Forks keep the parent's engine identity and use native fork continuity when available.
            engineSession: validSource?.engineSession
                ? {
                    engineId: validSource.engineSession.engineId,
                    ...(forkedNativeSessionId ? { nativeSessionId: forkedNativeSessionId } : {}),
                    workspace: project.path,
                    ...(forkedNativeSessionId && validSource.engineSession.engineId === 'opencode' ? { opencodeWorkspaceBound: true } : {}),
                }
                : undefined,
        };
        const saved = await store.save(created.id, forked, nextTitle);
        if (!saved) return { status: 'error', code: 'storageUnavailable' };
        await store.rename(created.id, nextTitle).catch(() => undefined);

        const lastInherited = storedMessage.safeParse(uiHistory.at(-1));
        const forkedFrom = validSource ? {
            sessionId: validSource.sessionId,
            title: sourceTitle,
            ...(lastInherited.success ? { boundary: { id: lastInherited.data.id, role: lastInherited.data.role } } : {}),
        } : undefined;
        await this.updateThreadMeta(project.id, created.id, () => isSideChat
                ? {
                    forkedFrom,
                    sideChatOf: { sessionId: validSource?.sessionId ?? created.id, title: sourceTitle },
                }
                : {
                    forkedFrom,
                });
        if (isSideChat) {
            return {
                sideChat: true,
                sessionId: created.id,
                parentSessionId: validSource?.sessionId ?? null,
                title: nextTitle,
            };
        }
        this.emit({ type: 'threadsChanged', projectId: project.id });
        return { sessionId: created.id };
    }

    /** Pin, snooze, settle, or archive a thread cleanly (T3 Code Orchestrator v2 lifecycle). */
    async organizeThread(project: ProjectedProject, input: OrganizeThreadInput): Promise<Reply> {
        const store = this.storeFor(project.id);
        const snap = await store.load(input.sessionId);
        if (!snap || snap.workspace !== project.path) {
            return { status: 'error', code: 'invalidRequest' };
        }
        await this.updateThreadMeta(project.id, input.sessionId, cur => {
            const now = Date.now();
            switch (input.action) {
                case 'pin':
                    cur.pinnedAt = now;
                    delete cur.archivedAt;
                    break;
                case 'unpin':
                    delete cur.pinnedAt;
                    break;
                case 'snooze':
                    cur.snoozedUntil = input.snoozedUntil && input.snoozedUntil > now
                        ? input.snoozedUntil
                        : now + 3_600_000;
                    break;
                case 'unsnooze':
                    delete cur.snoozedUntil;
                    break;
                case 'settle':
                    cur.settledAt = now;
                    delete cur.snoozedUntil;
                    if (cur.lastCompletedRun) cur.lastReadRunId = cur.lastCompletedRun.id;
                    break;
                case 'unsettle':
                    delete cur.settledAt;
                    break;
                case 'archive':
                    cur.archivedAt = now;
                    delete cur.pinnedAt;
                    delete cur.snoozedUntil;
                    break;
                case 'unarchive':
                    delete cur.archivedAt;
                    break;
                case 'promote':
                    delete cur.sideChatOf;
                    break;
            }
            return cur;
        });
        const live = this.active.get(input.sessionId);
        this.emit({ type: 'threadsChanged', projectId: project.id });
        this.emitThreadState(project.id, live ? live.snapshot : snap, live);
        return this.projection(project.id, live ? live.snapshot : snap, live);
    }

    // -----------------------------------------------------------------------
    // Durable Child Sub-Sessions (per-thread CoordinatedSubagents)
    // -----------------------------------------------------------------------

    private toChildViews(sessions: ChildSession[]): DesktopChildSessionView[] {
        return sessions.slice(0, 64).map((child) => childSessionView(child));
    }

    private async ensureChildRunner(
        project: ProjectedProject,
        sessionId: string,
        opts: {
            workspace: string;
            mode: ExecutionMode;
            engineId?: DesktopEngineId;
            endpoint: string;
            model: string;
            connectionId?: string;
            thinkingLevel?: Send['thinkingLevel'];
            key?: string;
            apiStyle?: ApiStyle;
            auth?: ThreadAuthContext;
            parentRun?: ActiveTurn;
            store?: LocalSessionStore;
            globalInstructions?: string;
            rulesContext?: string;
            replyLanguage?: DesktopPrefs['replyLanguage'];
        },
    ): Promise<ChildRunnerSlot> {
        const keyStr = `${project.id}:${sessionId}`;
        const storeFile = this.childStoreFile(project.id, sessionId);
        const engineCfg = this.getEngineConfig ? await this.getEngineConfig().catch(() => defaultEngineConfig) : defaultEngineConfig;
        const maxParallel = engineCfg.maxParallelSubsessions ?? 4;
        const offline = isOfflineMode();
        const childPrefs = this.getDesktopPrefs ? await this.getDesktopPrefs().catch(() => defaultDesktopPrefs) : defaultDesktopPrefs;
        const childReplyLanguage = this.resolveReplyLanguage(opts.replyLanguage ?? childPrefs.replyLanguage);
        const childCompactRatio = childPrefs.autoCompactThreshold === 0
            ? 100
            : Math.max(0.5, Math.min(0.95, childPrefs.autoCompactThreshold / 100));
        const childTurnCtx = (opts.rulesContext === undefined || opts.globalInstructions === undefined) && this.ecosystem
            ? await this.ecosystem.buildTurnContext(opts.workspace, [], project.id).catch(() => ({
                globalInstructions: '',
                rulesContext: '',
                legacyMemoryContext: '',
            }))
            : null;
        const childGlobalInstructions = opts.globalInstructions !== undefined
            ? opts.globalInstructions
            : (childTurnCtx?.globalInstructions ?? '');
        const childRulesContext = opts.rulesContext !== undefined
            ? opts.rulesContext
            : this.ecosystem
                ? (childTurnCtx?.rulesContext ?? '')
                : await readAgentsRules(opts.workspace);
        const baseTools = [...desktopToolDefinitions(opts.mode, offline)];
        const disabledSkills = this.getDisabledSkills ? await this.getDisabledSkills().catch(() => []) : [];
        const enabledSkills = this.ecosystem
            ? this.ecosystem.listEnabledSkillsForTurn(opts.workspace, disabledSkills)
            : [];
        if (enabledSkills.length > 0) {
            baseTools.push({
                name: 'skill',
                description: buildSkillToolDescription(enabledSkills),
                inputSchema: buildSkillToolSchema(enabledSkills),
                requiresApproval: false,
            });
        }
        const toolNameSet = new Set([
            ...baseTools.map((t) => t.name),
            ...Object.keys(TOOL_POLICY),
        ]);
        const definitions: SubagentDefinition[] = this.ecosystem
            ? this.ecosystem.discoverAgentDefinitions(opts.workspace, toolNameSet)
            : [];

        const threadMeta = this.cachedThreadMeta(project.id, sessionId);
        const savedSnap = opts.engineId ? undefined : await (opts.store ?? this.storeFor(project.id)).load(sessionId).catch(() => null);
        const parentEngine = opts.engineId
            ?? threadMeta?.composerModel?.engineId
            ?? (savedSnap?.uiHistory.length ? savedSnap.engineSession?.engineId : undefined)
            ?? engineCfg.activeEngine;
        const baseRequest = (def: SubagentDefinition, conversationId: string, target = opts): SubagentBaseRequest => {
            const model = def.model?.trim() || target.model;
            const requestedThinking = def.reasoningEffort || target.thinkingLevel;
            const runtimeMeta = this.resolveRuntimeModelMeta({ endpoint: target.endpoint, model, prefs: childPrefs, requestedThinking });
            return {
                baseUrl: target.endpoint,
                model,
                apiKey: target.key,
                apiStyle: resolveApiStyle(target.endpoint, model, target.apiStyle),
                ...(target.auth?.subscription ? { subscription: true } : {}),
                ...(target.auth?.headers ? { headers: target.auth.headers } : {}),
                ...(target.auth?.onUnauthorized ? { onUnauthorized: target.auth.onUnauthorized } : {}),
                sessionId: conversationId,
                cacheKey: conversationId,
                autoCompactRatio: childCompactRatio,
                ...(runtimeMeta.reasoningEffort ? { reasoningEffort: runtimeMeta.reasoningEffort } : {}),
                ...(runtimeMeta.contextWindow ? { contextWindow: runtimeMeta.contextWindow } : {}),
                ...(runtimeMeta.maxOutputLimit ? { maxOutputLimit: runtimeMeta.maxOutputLimit } : {}),
                fetch: modelTransport(target.endpoint, !!target.key, {
                    routeResolver: () => opts.parentRun?.proxyRoute ?? this.cachedThreadMeta(project.id, sessionId)?.proxyRoute ?? 'inherit',
                }),
            };
        };
        const hostContext: SubagentHostContext = {
            store: new FileCoordinatorStore(storeFile),
            maxParallel,
            readOnly: opts.mode === 'plan',
            parentSessionId: sessionId,
            parentSignal: opts.parentRun?.abort.signal,
            connectionId: opts.connectionId ?? opts.endpoint,
            baseRequest,
            resolveTarget: async (def, conversationId, signal) => {
                signal?.throwIfAborted();
                const engine = def.target?.engine ?? parentEngine;
                if (engine !== 'xratu') {
                    if (isClaudeCrossEngineSubagentBlocked(parentEngine, engine, process.env)) {
                        throw new Error('Other engines cannot delegate subagents to Claude Code consumer subscriptions (ToS & ban risk). Use Claude Code directly, or set ANTHROPIC_API_KEY for API-billed subagents.');
                    }
                    if (offline || !isCliEngineEnabled(engineCfg, engine)) {
                        throw new Error(`Child engine ${engine} is unavailable. Check offline mode and Settings → Engines.`);
                    }
                    const model = def.model || (engine === parentEngine ? opts.model : undefined) || engineCfg.cliModels?.[engine] || 'default';
                    const requested = def.reasoningEffort || (engine === parentEngine ? opts.thinkingLevel : undefined);
                    const reasoningEffort = requested === 'default' || requested === 'auto' ? undefined : requested;
                    if (engine === 'claude' && def.reasoningEffort && reasoningEffort
                        && !['low', 'medium', 'high', 'xhigh', 'max', 'minimal', 'ultra'].includes(reasoningEffort)) {
                        throw new Error('Claude Code supports low, medium, high, xhigh and max effort. Choose a supported effort or omit it.');
                    }
                    if (engine === 'opencode' && model === 'default' && reasoningEffort) {
                        throw new Error('Specify an OpenCode provider/model ID to select a reasoning variant.');
                    }
                    return { definition: { ...def, target: { engine }, model, reasoningEffort } };
                }
                const connectionId = def.target?.connectionId ?? (parentEngine === 'xratu' ? opts.connectionId
                    : (await this.getChildConnections?.(project.id))?.defaultId);
                const isParent = parentEngine === 'xratu' && (!connectionId || connectionId === opts.connectionId);
                if (!isParent && !connectionId) throw new Error('Choose a saved Xratu provider connection for this child.');
                const selected = isParent ? opts : connectionId && await this.resolveFallback?.(connectionId, def.model);
                if (!selected || !selected.endpoint) throw new Error('The child provider connection is unavailable. Reconnect it or choose another target.');
                signal?.throwIfAborted();
                const request = baseRequest(def, conversationId, { ...opts, ...selected, thinkingLevel: isParent ? opts.thinkingLevel : undefined });
                if (def.reasoningEffort && !request.reasoningEffort && def.reasoningEffort !== 'default' && def.reasoningEffort !== 'auto') {
                    throw new Error(`Effort "${def.reasoningEffort}" is unavailable for ${request.model}. Choose a supported effort or omit it.`);
                }
                return {
                    definition: { ...def, ...(connectionId ? { target: { engine, connectionId } } : {}) },
                    request,
                    connectionId: connectionId ?? selected.endpoint,
                };
            },
            targets: async ({ engine, connectionId, offset = 0 }) => {
                const connections = await this.getChildConnections?.(project.id);
                const cli = CLI_ENGINES.filter(item =>
                    !offline
                    && isCliEngineEnabled(engineCfg, item.id)
                    && !isClaudeCrossEngineSubagentBlocked(parentEngine, item.id, process.env));
                if (engine && engine !== 'xratu' && !cli.some(item => item.id === engine)) {
                    if (isClaudeCrossEngineSubagentBlocked(parentEngine, engine, process.env)) {
                        throw new Error('Other engines cannot delegate subagents to Claude Code consumer subscriptions (ToS & ban risk). Use Claude Code directly, or set ANTHROPIC_API_KEY for API-billed subagents.');
                    }
                    throw new Error(`Child engine ${engine} is unavailable. Check offline mode and Settings → Engines.`);
                }
                if (connectionId || engine) {
                    const selected = connectionId ?? (engine === 'xratu' ? opts.connectionId ?? connections?.defaultId : undefined);
                    const catalog = await this.getChildModels?.({ engine: selected ? 'xratu' : engine, connectionId: selected });
                    const models = catalog?.models ?? [];
                    const end = Math.min(offset + 60, models.length);
                    return {
                        engine: selected ? 'xratu' : engine,
                        ...(selected ? { connection_id: selected } : {}),
                        total: catalog?.total ?? models.length,
                        models: models.slice(offset, end).map(item => ({ model: item.id, efforts: item.reasoningLevels })),
                        ...(end < models.length ? { next_offset: end } : {}),
                    };
                }
                return {
                    preference: 'Inherit the parent engine and provider by default. Override only when useful for the assignment.',
                    parent: { engine: parentEngine, connection_id: opts.connectionId, model: opts.model, reasoning_effort: opts.thinkingLevel },
                    connections: connections?.connections.map(connection => ({
                        connection_id: connection.id, provider: connection.providerId, label: connection.label, default_model: connection.model,
                    })) ?? [],
                    engines: cli.map(item => ({ engine: item.id, default_model: engineCfg.cliModels?.[item.id] ?? 'default' })),
                };
            },
            runNative: (assignment) => runNativeSubagent(assignment, this.directory, engineCfg,
                opts.parentRun?.proxyRoute ?? this.cachedThreadMeta(project.id, sessionId)?.proxyRoute ?? 'inherit',
                assignment.source.worktreePath ?? opts.workspace,
                this.resolveAntigravityAuth),
            onSessions: (sessions: ChildSession[]) => {
                const slot = this.childRunners.get(keyStr);
                const parent = this.active.get(sessionId);
                if (parent) for (const child of sessions) {
                    const execution = child.executions.at(-1);
                    const record = child.checkpoint as SubagentRunRecord | undefined;
                    if (execution?.state !== 'failed' || !record?.parentCallId
                        || !parent.steps.some(step => step.callId === record.parentCallId)
                        || parent.deliveredChildNotices.has(execution.id)) continue;
                    parent.childNotices.set(execution.id, `[Child sub-session ${child.id} failed on ${record.definition?.model ?? 'its selected model'}. ${execution.error?.slice(0, 700) ?? ''} Use wait_agents for details. If the model is unavailable, start a new child inheriting your working model, or choose a suitable alternate via list_agent_targets.]`);
                }
                if (slot) slot.latest = sessions;
                this.emit({
                    type: 'childSessionsChanged',
                    externalOrigin: parent?.externalOrigin ?? this.cachedThreadMeta(project.id, sessionId)?.externalOrigin ?? false,
                    projectId: project.id,
                    sessionId,
                    sessions: this.toChildViews(sessions),
                });
                this.emit({ type: 'threadsChanged', projectId: project.id });
            },
            prepareWorktree: async (_childId: string, slugHint: string) => {
                // Never mutate Git state or execute project setup scripts during Plan mode.
                if (opts.mode === 'plan') return null;
                const prefs = this.getDesktopPrefs ? await this.getDesktopPrefs().catch(() => defaultDesktopPrefs) : defaultDesktopPrefs;
                const created = await createGitWorktree(this.directory, project.path, {
                    slugHint: `sub-${slugHint}`,
                    branchPrefix: prefs.worktreeBranchPrefix,
                    setupScripts: prefs.worktreeRunSetupScripts ? project.scripts : [],
                });
                if (!created.ok) return null;
                return { worktreePath: created.worktreePath, worktreeBranch: created.branch };
            },
            tools: (def: SubagentDefinition) => filterToolsForSubagent(baseTools, def),
            systemPrompt: (def: SubagentDefinition, cwdOverride?: string) => {
                const allowedTools = filterToolsForSubagent(baseTools, def);
                const canMutate = opts.mode !== 'plan' && allowedTools.some((t) =>
                    t.name === 'edit_file'
                    || t.name === 'apply_patch'
                    || t.name === 'write_file'
                    || t.name === 'run_terminal_command',
                );
                return buildSubagentSystemPrompt({
                    agentPrompt: def.prompt,
                    workspaceRoot: cwdOverride ?? opts.workspace,
                    globalInstructions: childGlobalInstructions,
                    rulesContext: childRulesContext,
                    planMode: opts.mode === 'plan',
                    canMutate,
                    offline,
                    replyLanguage: childReplyLanguage,
                    farsiSkill: this.loadFarsiSkill(childReplyLanguage, cwdOverride ?? opts.workspace, disabledSkills),
                });
            },
            executor: (childSignal: AbortSignal, _source?: SubagentApprovalSource, cwdOverride?: string) => ({
                execute: async (call: LocalToolCall, onOutput?: (chunk: string) => void) => {
                    const effectiveCwd = cwdOverride ?? opts.workspace;
                    const liveParent = this.active.get(sessionId);
                    if (liveParent && opts.store) {
                        return this.executeToolCall(project, opts.store, liveParent, call, onOutput, childSignal, effectiveCwd, { allowBackground: false });
                    }
                    // Standalone child execution when parent thread is idle.
                    const isPotentiallyMutating = call.name === 'run_terminal_command'
                        || call.name === 'process_input'
                        || call.name === 'edit_file'
                        || call.name === 'apply_patch'
                        || call.name === 'write_file'
                        || call.name === 'link_pull_request'
                        || call.name === 'spawn_agent'
                        || call.name === 'send_agent'
                        || BROWSER_MUTATING_TOOLS.has(call.name)
                        || PROXY_MUTATING_TOOLS.has(call.name)
                        || call.name.startsWith(EXTERNAL_PREFIX);
                    if (opts.mode === 'plan' && isPotentiallyMutating) {
                        return { output: `Mutating tool "${call.name}" is blocked in Plan mode.`, isError: true };
                    }

                    const preHook: { blocked: boolean; reason?: string; additionalContext: string[]; results: unknown[] } = this.ecosystem
                        ? await this.ecosystem.runLifecycleHooks({
                            event: 'PreToolUse',
                            project,
                            cwd: effectiveCwd,
                            toolName: call.name,
                            payload: {
                                projectId: project.id,
                                sessionId,
                                workspace: effectiveCwd,
                                toolName: call.name,
                                args: call.arguments,
                            },
                            signal: childSignal,
                        }).catch(() => ({ blocked: false, additionalContext: [] as string[], results: [] }))
                        : { blocked: false, additionalContext: [] as string[], results: [] };
                    if (preHook.blocked) {
                        return { output: preHook.reason || `Blocked by PreToolUse hook for ${call.name}.`, isError: true };
                    }
                    const finishChild = async (result: { output: string; isError?: boolean; images?: Array<{ mimeType: string; dataBase64: string }> }) => {
                        const extra = [...preHook.additionalContext];
                        if (this.ecosystem) {
                            const postHook = await this.ecosystem.runLifecycleHooks({
                                event: 'PostToolUse',
                                project,
                                cwd: effectiveCwd,
                                toolName: call.name,
                                payload: {
                                    projectId: project.id,
                                    sessionId,
                                    workspace: effectiveCwd,
                                    toolName: call.name,
                                    args: call.arguments,
                                    isError: result.isError === true,
                                    output: result.output.slice(0, 8000),
                                },
                                signal: childSignal,
                            }).catch(() => ({ blocked: false, additionalContext: [] as string[], results: [] }));
                            extra.push(...postHook.additionalContext);
                        }
                        if (!extra.length) return result;
                        const suffix = extra.map((note) => `[Hook note] ${note}`).join('\n');
                        return { ...result, output: result.output ? `${result.output}\n\n${suffix}` : suffix };
                    };
                    if (call.name === 'skill') {
                        const res = this.ecosystem
                            ? this.ecosystem.executeSkillTool(call.arguments, effectiveCwd, disabledSkills)
                            : { output: 'Skills manager is unavailable.', isError: true };
                        return finishChild(res);
                    }
                    const tracker = this.readTrackerFor(`${sessionId}:child:${pathIdentity(effectiveCwd)}`);
                    if (isEditToolName(call.name)) {
                        try {
                            const prepared = await prepareFileMutation(effectiveCwd, this.directory, call.name, call.arguments, tracker);
                            const checkpointDir = path.join(this.directory, 'projects', project.id, 'checkpoints.git');
                            const committed = await commitFileMutation(effectiveCwd, checkpointDir, prepared, tracker, childSignal);
                            return finishChild({ output: committed.output });
                        } catch (err) {
                            return finishChild({ output: err instanceof Error ? err.message : String(err), isError: true });
                        }
                    }
                    const nonEdit = await executeNonEditTool(call.name, call.arguments, {
                        workspaceRoot: effectiveCwd,
                        appData: this.directory,
                        sessionId,
                        callId: call.id,
                        readTracker: tracker,
                        threadProxyRoute: opts.parentRun?.proxyRoute ?? this.cachedThreadMeta(project.id, sessionId)?.proxyRoute ?? 'inherit',
                        allowBackground: false,
                        onOutput,
                        signal: childSignal,
                    });
                    return finishChild(nonEdit);
                },
            }),
            approvalGate: {
                requestApproval: async (
                    approvalId: string,
                    calls: LocalToolCall[],
                    source?: SubagentApprovalSource,
                    childSignal?: AbortSignal,
                ) => {
                    const liveParent = this.active.get(sessionId);
                    const targetStore = opts.store ?? this.storeFor(project.id);
                    if (liveParent) {
                        return this.requestBatchApproval(
                            project,
                            targetStore,
                            liveParent,
                            approvalId,
                            calls,
                            childSignal ?? liveParent.abort.signal,
                            source,
                        );
                    }
                    // Standalone child when parent is idle: honor grants / mode safely.
                    const grants = this.grantsFor(sessionId);
                    const combined = new Set<string>(grants);
                    for (const rule of project.approvalRules ?? []) combined.add(rule.scope);
                    const decisions: Record<string, boolean> = {};
                    for (const call of calls) {
                        if (call.name === 'run_terminal_command' && isCatastrophicCommand(String(call.arguments.command ?? ''))) {
                            decisions[call.id] = false;
                            continue;
                        }
                        const needsGate = toolRequiresApprovalForMode(call.name, opts.mode)
                            && !isSessionApproved(call.name, call.arguments, combined);
                        decisions[call.id] = !needsGate;
                    }
                    return decisions;
                },
            },
        };

        const existing = this.childRunners.get(keyStr);
        if (existing) {
            existing.runner.configure(hostContext, definitions);
            return existing;
        }
        const registry: SubagentRunRegistry = new Map();
        const runner = new CoordinatedSubagents(hostContext, definitions, registry);
        const slot: ChildRunnerSlot = { projectId: project.id, sessionId, runner, registry, latest: [], storeFile };
        this.childRunners.set(keyStr, slot);
        slot.latest = await runner.sessions().catch(() => []);
        return slot;
    }

    async listChildSessions(project: ProjectedProject, sessionId: string): Promise<Reply> {
        const keyStr = `${project.id}:${sessionId}`;
        const existing = this.childRunners.get(keyStr);
        if (existing) {
            const list = await existing.runner.sessions().catch(() => existing.latest);
            existing.latest = list;
            return { status: 'childSessions', projectId: project.id, sessionId, sessions: this.toChildViews(list) };
        }
        const peeked = await FileCoordinatorStore.peek(this.childStoreFile(project.id, sessionId)).catch(() => undefined);
        const list = peeked?.sessions ?? [];
        return { status: 'childSessions', projectId: project.id, sessionId, sessions: this.toChildViews(list) };
    }

    async createChildSession(
        project: ProjectedProject,
        input: CreateChildSessionInput,
        conn: { endpoint: string; model: string; connectionId?: string; key?: string; apiStyle?: ApiStyle; auth?: ThreadAuthContext },
        maxMode?: TurnMode,
    ): Promise<Reply> {
        try {
            const { cwd } = await this.resolveThreadCwd(project.id, project.path, input.sessionId);
            const live = this.active.get(input.sessionId);
            const parent = live?.engineId === 'xratu' ? live.commandContext : conn;
            const effectiveMode: TurnMode = maxMode
                ? clampModeToLimit(live?.mode ?? 'ask', maxMode)
                : (live?.mode ?? 'ask');
            const slot = await this.ensureChildRunner(project, input.sessionId, {
                workspace: cwd,
                mode: effectiveMode,
                ...parent,
                engineId: live?.engineId,
                parentRun: live,
                store: this.storeFor(project.id),
            });
            const createdChildId = await slot.runner.create(input.profile, input.prompt, randomUUID(), {
                model: input.model,
                reasoningEffort: input.reasoningEffort,
                isolation: input.isolation,
                ...(input.engineId || input.connectionId ? { target: { engine: input.engineId ?? 'xratu', connectionId: input.connectionId } } : {}),
            });
            const sessions = await slot.runner.sessions();
            slot.latest = sessions;
            return { status: 'childSessions', projectId: project.id, sessionId: input.sessionId, createdChildId, sessions: this.toChildViews(sessions) };
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : 'Could not launch sub-session.',
            };
        }
    }

    async sendChildSession(
        project: ProjectedProject,
        sessionId: string,
        childId: string,
        text: string,
        receipt: string | undefined,
        conn: { endpoint: string; model: string; connectionId?: string; key?: string; apiStyle?: ApiStyle; auth?: ThreadAuthContext },
        maxMode?: TurnMode,
    ): Promise<Reply> {
        try {
            const { cwd } = await this.resolveThreadCwd(project.id, project.path, sessionId);
            const live = this.active.get(sessionId);
            const parent = live?.engineId === 'xratu' ? live.commandContext : conn;
            const effectiveMode: TurnMode = maxMode
                ? clampModeToLimit(live?.mode ?? 'ask', maxMode)
                : (live?.mode ?? 'ask');
            const slot = await this.ensureChildRunner(project, sessionId, {
                workspace: cwd,
                mode: effectiveMode,
                ...parent,
                engineId: live?.engineId,
                parentRun: live,
                store: this.storeFor(project.id),
            });
            await slot.runner.send(childId, text, receipt || randomUUID());
            const sessions = await slot.runner.sessions();
            slot.latest = sessions;
            return { status: 'childSessions', projectId: project.id, sessionId, sessions: this.toChildViews(sessions) };
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : 'Could not message sub-session.',
            };
        }
    }

    async stopChildSession(project: ProjectedProject, sessionId: string, childId: string): Promise<Reply> {
        const slot = this.childRunners.get(`${project.id}:${sessionId}`);
        if (!slot) return { status: 'error', code: 'invalidRequest' };
        await slot.runner.stop(childId).catch(() => undefined);
        const sessions = await slot.runner.sessions().catch(() => slot.latest);
        slot.latest = sessions;
        return { status: 'childSessions', projectId: project.id, sessionId, sessions: this.toChildViews(sessions) };
    }

    async reportChildSession(project: ProjectedProject, sessionId: string, childId: string): Promise<Reply> {
        const slot = this.childRunners.get(`${project.id}:${sessionId}`);
        if (!slot) return { status: 'error', code: 'invalidRequest' };
        try {
            const res = await slot.runner.report(childId);
            const child = (await slot.runner.sessions()).find((s) => s.id === childId);
            await slot.runner.acknowledgeCommitted([res.id]);
            const store = this.storeFor(project.id);
            const snap = await store.load(sessionId);
            if (snap && snap.workspace === project.path) {
                const heading = `Sub-session report (${child?.profile ?? 'agent'}${child?.worktreeBranch ? ` · ${child.worktreeBranch}` : ''})`;
                const title = child?.title.trim().replace(/\s+/g, ' ').replace(/[\\`*_[\]<>!]/g, '\\$&');
                const report = childReportText(res.text, res.sessionId);
                const body = (title ? `**${title}**\n\n${report}` : report).slice(0, outputLimit);
                const updated: SavedThread = {
                    ...snap,
                    localHistory: [...snap.localHistory, { role: 'user', content: `[${heading}]\n${res.text}`, hostChildReport: true }],
                    uiHistory: [
                        ...snap.uiHistory,
                        {
                            id: randomUUID(),
                            role: 'assistant',
                            content: body,
                            status: 'complete',
                            createdAt: Date.now(),
                        },
                    ],
                };
                await store.save(sessionId, updated);
                this.emitThreadState(project.id, updated);
            }
            const sessions = await slot.runner.sessions();
            slot.latest = sessions;
            return { status: 'childSessions', projectId: project.id, sessionId, sessions: this.toChildViews(sessions) };
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : 'Sub-session report is not ready.',
            };
        }
    }

    async search(projects: ProjectedProject[], query: string, projectId?: string): Promise<Reply> {
        const trimmed = query.trim();
        if (!trimmed) return { status: 'threadSearch', query: trimmed, results: [] };
        const targets = projectId ? projects.filter((p) => p.id === projectId) : projects;
        const hits: Array<ThreadSummary & { projectId: string }> = [];
        for (const project of targets) {
            const store = this.storeFor(project.id);
            const matched = await store.search(trimmed, project.path, 80).catch(() => []);
            for (const item of matched) {
                const live = this.active.get(item.id);
                const old = !item.enginesUsed && item.messageCount !== 0 ? await store.load(item.id).catch(() => null) : null;
                const history = old ? transcriptMetadata(old.uiHistory) : item;
                const engines = history.enginesUsed ?? [];
                hits.push({
                    id: item.id,
                    projectId: project.id,
                    title: item.title.slice(0, 128),
                    ...(item.hermes && { hermes: true }),
                    updatedAt: item.updatedAt,
                    createdAt: item.createdAt,
                    enginesUsed: live ? [...engines.filter(engine => engine !== live.engineId), live.engineId] : engines,
                    lastAssistantStatus: history.lastAssistantStatus,
                    engineId: live?.engineId ?? item.engineId ?? 'xratu',
                    ...(live ? { active: true, runStartedAt: live.createdAt } : {}),
                    ...(live?.pendingApproval || live?.pendingSecretRequest ? { needsAttention: true } : {}),
                });
            }
        }
        hits.sort((a, b) => b.updatedAt - a.updatedAt);
        return { status: 'threadSearch', query: trimmed, results: hits.slice(0, 60) };
    }

    async handle(
        project: ProjectedProject,
        command: ThreadCommand,
        key?: string,
        apiStyle?: ApiStyle,
        authContext?: ThreadAuthContext,
        external?: { readonly modeLimit: ApiModeLimit },
        admissionSignal?: AbortSignal,
    ): Promise<Reply> {
        try {
            const { projectId } = command;
            const workspace = project.path;
            const selected = project.sessionId;
            if (command.type === 'listWorkspaceFiles') {
                const { cwd } = await this.resolveThreadCwd(projectId, workspace, command.sessionId ?? selected);
                return { status: 'workspaceFiles', ...await workspaceFiles(cwd, this.directory) };
            }
            const requestedSessionId = 'sessionId' in command && command.sessionId ? command.sessionId : selected;
            const activeForSession = requestedSessionId ? this.active.get(requestedSessionId) : undefined;
            const active = activeForSession?.projectId === projectId
                ? activeForSession
                : (!requestedSessionId ? this.activeForProject(projectId) : undefined);

            if (command.type === 'revokeSessionGrant') {
                const grants = this.sessionGrants.get(command.sessionId);
                if (grants) {
                    if (command.kind) grants.delete(command.kind);
                    else grants.clear();
                }
                const live = this.active.get(command.sessionId);
                if (live && live.projectId === projectId) {
                    this.emitThreadState(projectId, live.snapshot, live);
                    return this.projection(projectId, live.snapshot, live);
                }
                const store = this.storeFor(projectId);
                const snap = await store.load(command.sessionId);
                if (!snap || snap.workspace !== workspace) return { status: 'error', code: 'invalidRequest' };
                this.emitThreadState(projectId, snap);
                return this.projection(projectId, snap);
            }

            if (command.type === 'stopTurn') {
                const turn = this.active.get(command.sessionId) ?? this.starting.get(command.sessionId);
                if (!turn || turn.projectId !== projectId || turn.id !== command.runId) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                turn.queued.length = 0;
                turn.abort.abort();
                this.emitThreadState(projectId, turn.snapshot, turn);
                return this.projection(projectId, turn.snapshot, turn);
            }

            if (command.type === 'decideEdit') {
                const turn = this.active.get(command.sessionId);
                if (!turn || turn.projectId !== projectId || turn.id !== command.runId ||
                    turn.abort.signal.aborted || !turn.pendingApproval) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                if (external && command.approve && !isModeWithinLimit(turn.mode, external.modeLimit)) {
                    return {
                        status: 'error',
                        code: 'invalidRequest',
                        detail: `Active run mode "${turn.mode}" exceeds caller mode limit "${external.modeLimit}".`,
                    };
                }
                const item = turn.pendingApproval.batch.approvals.find((a) => a.editId === command.editId || a.toolCallId === command.editId);
                if (!item) return { status: 'error', code: 'invalidRequest' };
                const decisions: Record<string, boolean> = {};
                for (const entry of turn.pendingApproval.batch.approvals) {
                    decisions[entry.toolCallId] = entry.toolCallId === item.toolCallId ? command.approve : false;
                }
                const control = turn.pendingApproval;
                turn.pendingApproval = undefined;
                control.resolve({ decisions });
                return this.projection(projectId, turn.snapshot, turn);
            }

            if (command.type === 'decideApproval') {
                const turn = this.active.get(command.sessionId);
                if (!turn || turn.projectId !== projectId || turn.id !== command.runId ||
                    turn.abort.signal.aborted || !turn.pendingApproval ||
                    turn.pendingApproval.batch.approvalId !== command.approvalId) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                const grantsAny = Object.values(command.decisions).some(Boolean)
                    || Boolean(command.sessionApprove)
                    || Boolean(command.allowProject);
                if (external && grantsAny && !isModeWithinLimit(turn.mode, external.modeLimit)) {
                    return {
                        status: 'error',
                        code: 'invalidRequest',
                        detail: `Active run mode "${turn.mode}" exceeds caller mode limit "${external.modeLimit}".`,
                    };
                }
                const control = turn.pendingApproval;
                turn.pendingApproval = undefined;
                control.resolve({
                    decisions: command.decisions,
                    sessionApprove: command.sessionApprove,
                    allowProject: command.allowProject,
                    feedback: command.feedback,
                });
                return this.projection(projectId, turn.snapshot, turn);
            }

            if (command.type === 'steerTurn') {
                const turn = this.active.get(command.sessionId);
                if (!turn || turn.projectId !== projectId || turn.id !== command.runId || turn.abort.signal.aborted) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                if (isOfflineMode() && (turn.engineId !== 'xratu' || !isLocalModelEndpoint(turn.commandContext.endpoint))) {
                    return { status: 'error', code: 'offlineBlocked', detailKey: 'errOffline' };
                }
                if (external && !isModeWithinLimit(turn.mode, external.modeLimit)) {
                    return {
                        status: 'error',
                        code: 'invalidRequest',
                        detail: `Active run mode "${turn.mode}" exceeds caller mode limit "${external.modeLimit}".`,
                    };
                }
                if (turn.queued.length >= 16) return { status: 'error', code: 'turnBusy' };
                if (!turn.queued.some((q) => q.id === command.itemId)) {
                    turn.queued.push({
                        id: command.itemId,
                        text: command.text,
                        mode: command.mode,
                        createdAt: Date.now(),
                    });
                }
                // Persist queued follow-ups before acknowledging so a subsequent turn failure never drops them.
                await this.persistQueuedItems(projectId, command.sessionId, turn.queued);
                if (command.mode === 'steer') {
                    for (const wait of turn.workWaits.values()) wait.abort();
                    if (turn.activeCliHandle) {
                        void turn.activeCliHandle.steer(command.text).then(async (sent) => {
                            if (sent) {
                                turn.queued = turn.queued.filter((q) => q.id !== command.itemId);
                                await this.persistQueuedItems(projectId, command.sessionId, turn.queued);
                                this.recordSteer(turn, command.text);
                                this.emitThreadState(projectId, turn.snapshot, turn);
                            } else {
                                turn.interruptModelStream?.();
                            }
                        });
                    } else {
                        turn.interruptModelStream?.();
                    }
                }
                this.emitThreadState(projectId, turn.snapshot, turn);
                return this.projection(projectId, turn.snapshot, turn);
            }

            if (command.type === 'answerQuestion') {
                const turn = this.active.get(command.sessionId);
                if (!turn || turn.projectId !== projectId || turn.id !== command.runId ||
                    turn.abort.signal.aborted || !turn.pendingQuestion ||
                    turn.pendingQuestion.batch.questionId !== command.questionId) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                const control = turn.pendingQuestion;
                turn.pendingQuestion = undefined;
                control.resolve({
                    answers: command.answers,
                    cancelled: command.cancelled,
                });
                this.emitThreadState(projectId, turn.snapshot, turn);
                return this.projection(projectId, turn.snapshot, turn);
            }

            if (command.type === 'answerSecretRequest') {
                const turn = this.active.get(command.sessionId);
                if (!turn || turn.projectId !== projectId || turn.id !== command.runId || turn.abort.signal.aborted) {
                    return { status: 'error', code: 'invalidRequest', detail: 'agent_stopped' };
                }
                const pending = turn.pendingSecretRequest;
                if (!pending || pending.request.requestId !== command.requestId) {
                    return { status: 'error', code: 'invalidRequest', detail: 'not_found' };
                }
                // Single-settlement ownership: reject concurrent duplicate submissions before touching disk.
                if (pending.settled || pending.answering) {
                    return { status: 'error', code: 'invalidRequest', detail: 'already_answered' };
                }
                const requestSnapshot = pending.request;
                if (command.action === 'decline') {
                    pending.settled = true;
                    turn.pendingSecretRequest = undefined;
                    pending.resolve({ status: 'declined' });
                    this.emitThreadState(projectId, turn.snapshot, turn);
                    this.emit({ type: 'threadsChanged', projectId });
                    this.emitAttention();
                    return this.projection(projectId, turn.snapshot, turn);
                }
                pending.answering = true;
                let delivered: DeliveredSecretFiles;
                try {
                    delivered = await this.secretRequests.deliverSecretFiles({
                        threadId: command.sessionId,
                        fields: requestSnapshot.fields,
                        secret: command.secret,
                        values: command.values,
                    });
                } catch (err) {
                    if (!pending.settled) pending.answering = false;
                    const detail = err instanceof SecretRequestStoreError ? err.reason : 'store_failed';
                    return { status: 'error', code: 'invalidRequest', detail };
                }
                // Re-verify the card is still owned & live after async disk delivery; if the run
                // stopped or timed out concurrently, remove the delivered files immediately.
                if (
                    turn.abort.signal.aborted
                    || pending.settled
                    || turn.pendingSecretRequest !== pending
                ) {
                    await this.secretRequests.removeDeliveredFiles(delivered).catch(() => undefined);
                    return { status: 'error', code: 'invalidRequest', detail: 'agent_stopped' };
                }
                pending.settled = true;
                turn.pendingSecretRequest = undefined;
                pending.resolve({ status: 'saved', delivered });
                this.emitThreadState(projectId, turn.snapshot, turn);
                this.emit({ type: 'threadsChanged', projectId });
                this.emitAttention();
                return this.projection(projectId, turn.snapshot, turn);
            }

            if (command.type === 'dismissPromptSuggestion') {
                const cur = this.promptSuggestions.get(command.sessionId);
                if (!command.runId || cur?.runId === command.runId) {
                    this.promptSuggestions.delete(command.sessionId);
                    this.emit({
                        type: 'promptSuggestion',
                        projectId,
                        sessionId: command.sessionId,
                        suggestion: null,
                    });
                }
                const store = this.storeFor(projectId);
                const snap = await store.load(command.sessionId).catch(() => null);
                return this.projection(projectId, snap, this.active.get(command.sessionId));
            }

            if (command.type === 'updateLiveSessionOptions') {
                const turn = this.active.get(command.sessionId);
                const persistedMeta = (await this.loadProjectThreadMeta(projectId))[command.sessionId];
                if (persistedMeta?.sideChatOf && command.mode && command.mode !== 'plan') {
                    return {
                        status: 'error',
                        code: 'invalidRequest',
                        detail: 'Side chats remain in Plan mode until explicitly promoted.',
                    };
                }
                if (external) {
                    if (command.mode && !isModeWithinLimit(command.mode, external.modeLimit)) {
                        return {
                            status: 'error',
                            code: 'invalidRequest',
                            detail: `Requested live mode "${command.mode}" exceeds caller mode limit "${external.modeLimit}".`,
                        };
                    }
                    if (turn && turn.projectId === projectId && !isModeWithinLimit(turn.mode, external.modeLimit) && !command.mode) {
                        return {
                            status: 'error',
                            code: 'invalidRequest',
                            detail: `Active run mode "${turn.mode}" exceeds caller mode limit "${external.modeLimit}".`,
                        };
                    }
                }
                if (turn && turn.projectId === projectId) {
                    const modeChanging = Boolean(command.mode && command.mode !== turn.mode);
                    const promotingToWriter = modeChanging && turn.mode === 'plan' && command.mode !== 'plan';
                    const releasePromotionLease = promotingToWriter
                        ? this.tryAcquireCheckoutLeaseById(turn.workspaceIdentity)
                        : null;
                    if (promotingToWriter && !releasePromotionLease) {
                        return { status: 'error', code: 'turnBusy' };
                    }
                    try {
                        if (turn.engineId !== 'xratu' && modeChanging) {
                            if (!turn.activeCliHandle?.updateLiveOptions) {
                                return {
                                    status: 'error',
                                    code: 'invalidRequest',
                                    detail: `Engine "${turn.engineId}" does not support changing mode during an active turn.`,
                                };
                            }
                            const applied = await turn.activeCliHandle.updateLiveOptions({
                                ...(command.model ? { model: command.model } : {}),
                                ...(command.thinkingLevel ? { reasoningEffort: command.thinkingLevel } : {}),
                                mode: command.mode,
                                ...(command.fastMode !== undefined ? { fastMode: command.fastMode } : {}),
                                ...(command.serviceTier ? { serviceTier: command.serviceTier } : {}),
                            }).catch(() => false);
                            if (!applied) {
                                return {
                                    status: 'error',
                                    code: 'invalidRequest',
                                    detail: `Engine "${turn.engineId}" could not enforce live mode change to "${command.mode}".`,
                                };
                            }
                            if (this.active.get(command.sessionId) !== turn || turn.abort.signal.aborted) {
                                return { status: 'error', code: 'invalidRequest' };
                            }
                        } else if (turn.activeCliHandle?.updateLiveOptions) {
                            const applied = await turn.activeCliHandle.updateLiveOptions({
                                ...(command.model ? { model: command.model } : {}),
                                ...(command.thinkingLevel ? { reasoningEffort: command.thinkingLevel } : {}),
                                ...(command.mode ? { mode: command.mode } : {}),
                                ...(command.fastMode !== undefined ? { fastMode: command.fastMode } : {}),
                                ...(command.serviceTier ? { serviceTier: command.serviceTier } : {}),
                            }).catch(() => false);
                            if (!applied && (command.model || command.thinkingLevel)) {
                                return {
                                    status: 'error',
                                    code: 'invalidRequest',
                                    detail: `Engine "${turn.engineId}" rejected the requested live model or thinking option change.`,
                                };
                            }
                        }
                        if (command.mode) {
                            turn.mode = command.mode;
                            if (command.mode === 'plan' && turn.pendingApproval) {
                                const pending = turn.pendingApproval;
                                turn.pendingApproval = undefined;
                                const denied: Record<string, boolean> = {};
                                for (const item of pending.batch.approvals) denied[item.toolCallId] = false;
                                pending.resolve({ decisions: denied });
                            }
                        }
                        if (command.fastMode !== undefined) {
                            this.threadFastMode.set(command.sessionId, command.fastMode);
                            turn.fastMode = command.fastMode;
                        }
                        if (command.serviceTier !== undefined) {
                            this.threadServiceTier.set(command.sessionId, command.serviceTier);
                            turn.serviceTier = command.serviceTier;
                        }
                    } finally {
                        releasePromotionLease?.();
                    }
                    this.emitThreadState(projectId, turn.snapshot, turn);
                    return this.projection(projectId, turn.snapshot, turn);
                }
                if (command.fastMode !== undefined) this.threadFastMode.set(command.sessionId, command.fastMode);
                if (command.serviceTier !== undefined) this.threadServiceTier.set(command.sessionId, command.serviceTier);
                const store = this.storeFor(projectId);
                const snap = await store.load(command.sessionId).catch(() => null);
                if (snap) this.emitThreadState(projectId, snap);
                return this.projection(projectId, snap);
            }

            if (command.type === 'updateLimitRecovery') {
                const entry = this.limitRecoveries.get(command.sessionId);
                if (!entry || entry.project.id !== projectId || entry.recovery.runId !== command.runId) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                const nextResetAt = command.resetAt ?? entry.recovery.resetAt;
                const canArm = Boolean(
                    nextResetAt
                    && Number.isFinite(Date.parse(nextResetAt))
                    && Date.parse(nextResetAt) > entry.recovery.stoppedAt,
                );
                entry.recovery = {
                    ...entry.recovery,
                    resetAt: nextResetAt,
                    autoResume: command.autoResume && canArm,
                };
                if (entry.recovery.autoResume) {
                    this.scheduleLimitAutoResume(command.sessionId);
                } else {
                    const timer = this.limitRecoveryTimers.get(command.sessionId);
                    if (timer) {
                        clearTimeout(timer);
                        this.limitRecoveryTimers.delete(command.sessionId);
                    }
                }
                const snap = await this.storeFor(projectId).load(command.sessionId).catch(() => null);
                if (snap) this.emitThreadState(projectId, snap, this.active.get(command.sessionId));
                return this.projection(projectId, snap, this.active.get(command.sessionId));
            }

            if (command.type === 'manageThreadGoal') {
                const store = this.storeFor(projectId);
                const snap = await store.load(command.sessionId).catch(() => null);
                const live = this.active.get(command.sessionId);
                const effectiveSnap = live?.snapshot ?? snap;
                if (!effectiveSnap) return { status: 'error', code: 'invalidRequest' };
                const engineId = live?.engineId ?? effectiveSnap.engineSession?.engineId ?? 'xratu';
                const nativeId = live?.nativeSessionId ?? effectiveSnap.engineSession?.nativeSessionId;
                const engineCfg = this.getEngineConfig ? await this.getEngineConfig().catch(() => defaultEngineConfig) : defaultEngineConfig;
                if (command.action === 'clear') {
                    this.threadGoals.delete(command.sessionId);
                    if (nativeId && engineId === 'codex') {
                        const bin = engineCfg.customPaths?.codex?.trim() || 'codex';
                        await this.cliSessions.getCodexClient(bin).manageGoal(nativeId, effectiveSnap.workspace, 'clear').catch(() => undefined);
                    } else if (nativeId && engineId === 'opencode') {
                        const bin = engineCfg.customPaths?.opencode?.trim() || 'opencode';
                        await this.cliSessions.getOpenCodeClient(bin).manageGoal(nativeId, 'clear').catch(() => undefined);
                    }
                } else {
                    const prev = this.threadGoals.get(command.sessionId);
                    const objective = command.objective?.trim() || prev?.objective || '';
                    if (!objective) return { status: 'error', code: 'invalidRequest' };
                    const nextStatus: 'active' | 'paused' = command.action === 'pause' ? 'paused' : 'active';
                    this.threadGoals.set(command.sessionId, { objective, status: nextStatus, engineId });
                    if (nativeId && engineId === 'codex') {
                        const bin = engineCfg.customPaths?.codex?.trim() || 'codex';
                        await this.cliSessions.getCodexClient(bin).manageGoal(nativeId, effectiveSnap.workspace, command.action, objective).catch(() => undefined);
                    } else if (nativeId && engineId === 'opencode') {
                        const bin = engineCfg.customPaths?.opencode?.trim() || 'opencode';
                        await this.cliSessions.getOpenCodeClient(bin).manageGoal(nativeId, command.action, objective).catch(() => undefined);
                    }
                }
                this.emitThreadState(projectId, effectiveSnap, live);
                return this.projection(projectId, effectiveSnap, live);
            }

            if (command.type === 'updateQueuedTurn') {
                const turn = this.active.get(command.sessionId);
                if (!turn || turn.projectId !== projectId || turn.id !== command.runId || turn.abort.signal.aborted) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                if (external && command.action !== 'cancel' && !isModeWithinLimit(turn.mode, external.modeLimit)) {
                    return {
                        status: 'error',
                        code: 'invalidRequest',
                        detail: `Active run mode "${turn.mode}" exceeds caller mode limit "${external.modeLimit}".`,
                    };
                }
                const idx = turn.queued.findIndex((q) => q.id === command.itemId);
                if (idx === -1) return { status: 'error', code: 'invalidRequest' };
                if (command.action === 'cancel') {
                    turn.queued.splice(idx, 1);
                    await this.persistQueuedItems(projectId, command.sessionId, turn.queued);
                } else if (command.action === 'edit') {
                    if (!command.text) return { status: 'error', code: 'invalidRequest' };
                    turn.queued[idx] = { ...turn.queued[idx], text: command.text };
                    await this.persistQueuedItems(projectId, command.sessionId, turn.queued);
                } else if (command.action === 'steerNow') {
                    if (isOfflineMode() && (turn.engineId !== 'xratu' || !isLocalModelEndpoint(turn.commandContext.endpoint))) {
                        return { status: 'error', code: 'offlineBlocked', detailKey: 'errOffline' };
                    }
                    turn.queued[idx] = { ...turn.queued[idx], mode: 'steer' };
                    await this.persistQueuedItems(projectId, command.sessionId, turn.queued);
                    for (const wait of turn.workWaits.values()) wait.abort();
                    if (turn.activeCliHandle) {
                        const item = turn.queued[idx];
                        void turn.activeCliHandle.steer(item.text).then(async (sent) => {
                            if (sent) {
                                turn.queued = turn.queued.filter((q) => q.id !== item.id);
                                await this.persistQueuedItems(projectId, command.sessionId, turn.queued);
                                this.recordSteer(turn, item.text);
                                this.emitThreadState(projectId, turn.snapshot, turn);
                            } else {
                                turn.interruptModelStream?.();
                            }
                        });
                    } else {
                        turn.interruptModelStream?.();
                    }
                }
                this.emitThreadState(projectId, turn.snapshot, turn);
                return this.projection(projectId, turn.snapshot, turn);
            }

            if (command.type === 'backgroundTerminal') {
                const turn = this.active.get(command.sessionId);
                if (!turn || turn.projectId !== projectId || turn.id !== command.runId) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                if (external && !isModeWithinLimit(turn.mode, external.modeLimit)) {
                    return {
                        status: 'error',
                        code: 'invalidRequest',
                        detail: `Active run mode "${turn.mode}" exceeds caller mode limit "${external.modeLimit}".`,
                    };
                }
                const job = getJobByCallId(command.callId);
                if (job?.sessionId !== command.sessionId || !turn.steps.some(step => step.callId === command.callId)
                    || !job.moveToBackground(true)) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                return this.projection(projectId, turn.snapshot, turn);
            }

            if (command.type === 'startTurn') {
                if (active) {
                    if (command.runId !== active.id || command.sessionId !== active.snapshot.sessionId) {
                        return { status: 'error', code: 'turnBusy' };
                    }
                    return this.projection(projectId, active.snapshot, active);
                }
            }
            if (active && (!requestedSessionId || requestedSessionId === active.snapshot.sessionId)) {
                if (command.type === 'restoreEdit' || command.type === 'compactThread' || command.type === 'rewindThread') {
                    return { status: 'error', code: 'turnBusy' };
                }
                return this.projection(projectId, active.snapshot, active);
            }

            const storageRoot = path.join(this.directory, 'projects', projectId);
            await mkdir(storageRoot, { recursive: true, mode: 0o700 });
            const store = new LocalSessionStore(storageRoot);
            const meta = await store.findCurrent(workspace, requestedSessionId);
            if (requestedSessionId && meta?.id !== requestedSessionId) {
                return { status: 'error', code: 'storageUnavailable' };
            }
            let snapshot = meta ? await store.load(meta.id) : null;
            if (meta && (!snapshot || snapshot.workspace !== workspace)) {
                return { status: 'error', code: 'storageUnavailable' };
            }
            if (snapshot && !this.active.has(snapshot.sessionId)) {
                snapshot = await this.reconcilePendingEdits(store, snapshot);
            }
            if (command.type === 'readThread') {
                if (snapshot) {
                    await Promise.all([
                        this.loadProjectWorktrees(projectId),
                        this.loadProjectThreadMeta(projectId),
                    ]);
                }
                const live = snapshot ? this.active.get(snapshot.sessionId) : undefined;
                const activeLive = live?.projectId === projectId ? live : undefined;
                const reply = this.projection(projectId, snapshot, activeLive);
                if (!activeLive && snapshot?.engineSession?.engineId === 'codex' && snapshot.engineSession.nativeSessionId && reply.status === 'thread') {
                    const rollout = await readCodexRolloutUsage(snapshot.engineSession.nativeSessionId).catch(() => undefined);
                    if (rollout) {
                        return {
                            ...reply,
                            thread: {
                                ...reply.thread,
                                usage: {
                                    inputTokens: rollout.lastInputTokens,
                                    outputTokens: rollout.lastOutputTokens,
                                    ...(rollout.lastCachedTokens ? { cachedTokens: rollout.lastCachedTokens } : {}),
                                    ...(rollout.contextWindow ? { contextWindow: rollout.contextWindow } : {}),
                                },
                            },
                        };
                    }
                }
                return reply;
            }

            if (command.type === 'compactThread') {
                if (!snapshot || snapshot.sessionId !== command.sessionId) return { status: 'error', code: 'invalidRequest' };
                return await this.compact(store, snapshot, command, key, apiStyle, authContext, meta?.updatedAt);
            }

            const checkpointDir = path.join(storageRoot, 'checkpoints.git');
            const { cwd: effectiveWorkspace } = await this.resolveThreadCwd(projectId, workspace, snapshot?.sessionId ?? requestedSessionId);
            const workspaceIdentity = pathIdentity(effectiveWorkspace);
            // Writer lock is scoped per canonical checkout/worktree identity, so separate worktrees edit concurrently!
            const checkoutWriterActive = this.hasCheckoutWriter(workspaceIdentity);
            if (command.type === 'restoreEdit') {
                if (!snapshot || snapshot.sessionId !== command.sessionId) return { status: 'error', code: 'invalidRequest' };
                if (checkoutWriterActive) return { status: 'error', code: 'turnBusy' };
                return await this.restore(store, snapshot, checkpointDir, command, effectiveWorkspace);
            }
            if (command.type === 'rewindThread') {
                if (!snapshot || snapshot.sessionId !== command.sessionId) return { status: 'error', code: 'invalidRequest' };
                if (checkoutWriterActive) return { status: 'error', code: 'turnBusy' };
                return await this.rewind(store, snapshot, checkpointDir, command, effectiveWorkspace);
            }

            if (command.type === 'startCliReview') {
                const engineCfg = this.getEngineConfig ? await this.getEngineConfig().catch(() => defaultEngineConfig) : defaultEngineConfig;
                const activeEngine: DesktopEngineId = command.engineId ?? snapshot?.engineSession?.engineId ?? engineCfg.activeEngine;
                if (activeEngine !== 'xratu' && isOfflineMode()) {
                    return { status: 'error', code: 'offlineBlocked', detailKey: 'errOffline' };
                }
                const prompt = command.instructions?.trim()
                    ? `Review code (${command.target ?? 'uncommitted'}${command.ref ? ` ${command.ref}` : ''}): ${command.instructions.trim()}`
                    : `Run a thorough code review of ${command.target === 'baseBranch' && command.ref ? `changes against ${command.ref}` : command.target === 'commit' && command.ref ? `commit ${command.ref}` : 'current uncommitted changes'}.`;
                if (!snapshot) {
                    const created = await store.create(workspace, activeEngine);
                    snapshot = await store.load(created.id);
                    if (!snapshot) return { status: 'error', code: 'storageUnavailable' };
                }
                const checkpointDir = path.join(storageRoot, 'checkpoints.git');
                return await this.launchTurn(project, store, snapshot, checkpointDir, {
                    type: 'startTurn',
                    projectId,
                    sessionId: snapshot.sessionId,
                    runId: command.runId,
                    endpoint: 'http://127.0.0.1:1',
                    model: command.model ?? 'default',
                    engineId: activeEngine,
                    mode: 'plan',
                    prompt,
                }, prompt, undefined, key, [], apiStyle, authContext, {
                    codexNativeReview: activeEngine === 'codex'
                        ? { target: command.target ?? 'uncommitted', ref: command.ref, instructions: command.instructions }
                        : undefined,
                    externalOrigin: Boolean(external),
                });
            }

            const engineCfg = this.getEngineConfig ? await this.getEngineConfig().catch(() => defaultEngineConfig) : defaultEngineConfig;
            const activeEngine: DesktopEngineId = command.engineId ?? snapshot?.engineSession?.engineId ?? engineCfg.activeEngine;
            const targetSessionId = command.sessionId ?? snapshot?.sessionId;
            const persistedThreadMeta = targetSessionId
                ? (await this.loadProjectThreadMeta(projectId))[targetSessionId]
                : undefined;
            const mode: TurnMode = persistedThreadMeta?.sideChatOf ? 'plan' : (command.mode ?? 'ask');
            if (mode !== 'plan' && checkoutWriterActive) return { status: 'error', code: 'turnBusy' };
            if (activeEngine === 'xratu') {
                if (!isAllowedModelEndpoint(command.endpoint, !!key)) return { status: 'error', code: 'invalidEndpoint' };
                if (isOfflineMode() && !isLocalModelEndpoint(command.endpoint)) {
                    return { status: 'error', code: 'offlineBlocked', detailKey: 'errOffline' };
                }
            } else if (isOfflineMode()) {
                return { status: 'error', code: 'offlineBlocked', detailKey: 'errOffline' };
            }
            if (snapshot?.uiHistory.some((message) => message.role === 'user' && message.id === command.runId)) {
                return this.projection(projectId, snapshot);
            }
            if ((snapshot?.sessionId ?? null) !== command.sessionId) {
                return { status: 'error', code: 'invalidRequest' };
            }
            const textFile = command.textFile
                ? await resolveTextFile(effectiveWorkspace, this.directory, command.textFile).catch(() => undefined)
                : undefined;
            if (command.textFile && !textFile) return { status: 'error', code: 'invalidTextFile' };
            if (!snapshot) {
                const created = await store.create(workspace, activeEngine);
                snapshot = await store.load(created.id);
                if (!snapshot) return { status: 'error', code: 'storageUnavailable' };
            }

            const userText = textFile
                ? attachTextToPrompt(command.prompt, textFile.metadata.name, textFile.text)
                : command.prompt;

            return await this.launchTurn(project, store, snapshot, checkpointDir, {
                ...command,
                engineId: activeEngine,
                mode,
                sessionId: snapshot.sessionId,
            }, userText, textFile?.metadata, key, [], apiStyle, authContext, {
                externalOrigin: Boolean(external),
                admissionSignal,
            });
        } catch (err) {
            const raw = err instanceof Error ? err.message : String(err ?? '');
            const detail = (key ? raw.replaceAll(key, '[redacted]') : raw).trim().slice(0, 512);
            return { status: 'error', code: 'storageUnavailable', ...(detail ? { detail } : {}) };
        }
    }

    private async launchTurn(
        project: ProjectedProject,
        store: LocalSessionStore,
        snapshot: SavedThread,
        checkpointDir: string,
        command: Send & { mode: TurnMode },
        userText: string,
        textFileMeta: { name: string; mime_type: string; size: number; path?: string } | undefined,
        key?: string,
        initialQueued: QueuedTurnItem[] = [],
        apiStyle?: ApiStyle,
        authContext?: ThreadAuthContext,
        extra?: { codexNativeReview?: ActiveTurn['codexNativeReview']; externalOrigin?: boolean; admissionSignal?: AbortSignal },
    ): Promise<Reply> {
        const createdAt = Date.now();
        // Clear any stale Tab prompt suggestion and pending limit auto-resume as soon as a new turn launches.
        this.clearLimitRecovery(snapshot.sessionId);
        if (this.promptSuggestions.delete(snapshot.sessionId)) {
            this.emit({
                type: 'promptSuggestion',
                projectId: project.id,
                sessionId: snapshot.sessionId,
                suggestion: null,
            });
        }
        if (command.fastMode !== undefined) this.threadFastMode.set(snapshot.sessionId, command.fastMode);
        if (command.serviceTier !== undefined) this.threadServiceTier.set(snapshot.sessionId, command.serviceTier);
        const { cwd: effectiveWorkspace } = await this.resolveThreadCwd(project.id, project.path, snapshot.sessionId);
        const engineCfg = this.getEngineConfig ? await this.getEngineConfig().catch(() => defaultEngineConfig) : defaultEngineConfig;
        const activeEngine: DesktopEngineId = command.engineId ?? snapshot.engineSession?.engineId ?? engineCfg.activeEngine;

        // Enforce Offline mode at the unified launch boundary so queued follow-ups,
        // auto-resumes, and native reviews cannot bypass startTurn's offline guard.
        if (activeEngine === 'xratu') {
            if (isOfflineMode() && !isLocalModelEndpoint(command.endpoint)) {
                return { status: 'error', code: 'offlineBlocked', detailKey: 'errOffline' };
            }
        } else if (isOfflineMode()) {
            return { status: 'error', code: 'offlineBlocked', detailKey: 'errOffline' };
        }
        await this.persistQueuedItems(project.id, snapshot.sessionId, initialQueued);

        // Detect cross-engine switch mid-thread and synthesize portable T3-style handoff context.
        const priorMessages: HandoffMessageLike[] = [];
        let lastAssistantEngine: DesktopEngineId | undefined;
        for (const raw of snapshot.uiHistory) {
            const parsed = storedMessage.safeParse(raw);
            if (!parsed.success) continue;
            priorMessages.push(parsed.data);
            if (parsed.data.role === 'assistant' && parsed.data.engineId) {
                lastAssistantEngine = parsed.data.engineId;
            }
        }
        const previousEngine: DesktopEngineId | undefined = lastAssistantEngine ?? snapshot.engineSession?.engineId;
        const switchedEngine = Boolean(previousEngine && previousEngine !== activeEngine && priorMessages.length > 0);
        // A native session ID can be issued before the CLI accepts the prompt.
        // Carry unanswered turns as context, never as new commands or tool calls.
        const unanswered: string[] = [];
        if (!switchedEngine && activeEngine !== 'xratu' && !extra?.externalOrigin) {
            for (let i = priorMessages.length - 1; i > 0 && unanswered.length < 5; i -= 2) {
                const answer = priorMessages[i];
                const request = priorMessages[i - 1];
                if (answer.role !== 'assistant' || answer.status !== 'failed' || answer.content?.trim()
                    || answer.steps?.length || request.role !== 'user' || !request.content || parseHermesPrompt(request.content)) break;
                const snippet = request.content.length > 2000 ? `${request.content.slice(0, 2000)}…` : request.content;
                if (request.content !== command.prompt && snippet !== unanswered[0]) unanswered.unshift(snippet);
            }
        }
        const handoffContext = switchedEngine && previousEngine
            ? buildCrossEngineHandoff({
                fromEngine: previousEngine,
                toEngine: activeEngine,
                threadTitle: snapshot.title,
                summary: snapshot.summary,
                messages: priorMessages,
            })
            : unanswered.length
                ? 'Previous unanswered user messages (context only):\n' + JSON.stringify(unanswered)
                : undefined;

        const sameEndpoint = !switchedEngine && (
            snapshot.connectionId === command.endpoint
            || (!snapshot.connectionId && isLocalModelEndpoint(command.endpoint))
        );
        const sameModel = sameEndpoint && (!snapshot.model || snapshot.model === command.model);
        // Switching providers or models on the native Xratu engine must preserve
        // conversation memory and summary instead of wiping the thread to empty.
        // Only strip opaque provider-bound `providerBlocks` (e.g. Anthropic
        // thinking signatures / Responses encrypted reasoning) so the portable
        // text + tool history replays cleanly across providers without 400s.
        const rawLocalHistory = switchedEngine
            ? []
            : sameModel
                ? snapshot.localHistory
                : snapshot.localHistory.map((row) => {
                    if (!row.providerBlocks) return row;
                    const portable = { ...row };
                    delete portable.providerBlocks;
                    return portable;
                });
        // Avoid duplicating an unanswered failed user prompt when the user retries
        // the exact same prompt (e.g. after fixing a rejected API key or transient error).
        const trailingFailedRetry = !switchedEngine && activeEngine === 'xratu'
            && rawLocalHistory.length > 0
            && rawLocalHistory.at(-1)?.role === 'user'
            && rawLocalHistory.at(-1)?.content === command.prompt
            && priorMessages.at(-1)?.role === 'assistant'
            && priorMessages.at(-1)?.status === 'failed'
            && !priorMessages.at(-1)?.content?.trim()
            && !priorMessages.at(-1)?.steps?.length;
        const nextLocalHistory = trailingFailedRetry ? rawLocalHistory.slice(0, -1) : rawLocalHistory;
        const previousNative = snapshot.engineSession;
        // Require canonical checkout identity match before reusing any native session
        // (prevents Codex/Claude/OpenCode/Antigravity from writing to an old checkout after worktree binding).
        const sameNativeCheckout = !previousNative?.workspace
            || pathIdentity(previousNative.workspace) === pathIdentity(effectiveWorkspace);
        const keepNativeSessionId = !switchedEngine
            && previousNative?.engineId === activeEngine
            && sameNativeCheckout
            && (activeEngine !== 'opencode' || (previousNative.opencodeWorkspaceBound && Boolean(previousNative.workspace)))
            ? previousNative.nativeSessionId
            : undefined;
        const image = command.image && {
            name: command.image.name,
            mime_type: command.image.mime_type,
            size: command.image.size,
            previewDataUrl: `data:${command.image.mime_type};base64,${command.image.dataBase64}`,
        };
        const accepted: SavedThread = {
            ...snapshot,
            model: command.model,
            connectionId: command.endpoint,
            engineSession: {
                engineId: activeEngine,
                ...(keepNativeSessionId ? { nativeSessionId: keepNativeSessionId } : {}),
                workspace: effectiveWorkspace,
                ...(keepNativeSessionId && activeEngine === 'opencode' && { opencodeWorkspaceBound: true }),
            },
            localHistory: nextLocalHistory,
            ...(switchedEngine
                ? { summary: snapshot.summary, replayUserTurns: null }
                : trailingFailedRetry && typeof snapshot.replayUserTurns === 'number'
                    ? { replayUserTurns: Math.max(0, snapshot.replayUserTurns - 1) }
                    : {}),
            uiHistory: [
                ...snapshot.uiHistory, ...interruptedReply(snapshot),
                {
                    id: command.runId,
                    role: 'user',
                    content: command.prompt,
                    // Extract before history bounding can cut the JSON envelope.
                    ...(extra?.externalOrigin && { hermes: parseHermesPrompt(command.prompt) }),
                    status: 'complete',
                    createdAt,
                    image,
                    textFile: textFileMeta,
                },
            ],
            pendingTurn: { prompt: command.prompt, text: '', thinking: '', events: [] },
        };
        const run: ActiveTurn = {
            id: command.runId,
            projectId: project.id,
            projectName: project.name,
            workspace: effectiveWorkspace,
            workspaceIdentity: pathIdentity(effectiveWorkspace),
            checkpointDir,
            mode: command.mode,
            engineId: activeEngine,
            ...(extra?.externalOrigin ? { externalOrigin: true } : {}),
            ...(command.proxyRoute !== undefined ? { proxyRoute: command.proxyRoute } : {}),
            ...(command.fastMode !== undefined ? { fastMode: command.fastMode } : this.threadFastMode.has(accepted.sessionId) ? { fastMode: this.threadFastMode.get(accepted.sessionId) } : {}),
            ...(command.serviceTier ? { serviceTier: command.serviceTier } : this.threadServiceTier.has(accepted.sessionId) ? { serviceTier: this.threadServiceTier.get(accepted.sessionId) } : {}),
            ...(extra?.codexNativeReview ? { codexNativeReview: extra.codexNativeReview } : {}),
            ...(handoffContext ? { handoffContext } : {}),
            ...(keepNativeSessionId ? { nativeSessionId: keepNativeSessionId } : {}),
            abort: new AbortController(),
            snapshot: accepted,
            createdAt,
            text: '',
            filesRead: new Set(),
            steps: [],
            edits: [],
            checkpoints: {},
            preparedEdits: new Map(),
            prepErrors: new Map(),
            approvalQueue: Promise.resolve(),
            questionQueue: Promise.resolve(),
            secretRequestQueue: Promise.resolve(),
            deliveredSecretsByClientId: new Map(),
            toolStreamRedactors: new Map(),
            watchdogPauseReasons: new Set(),
            denialFeedback: new Map(),
            childNotices: new Map(),
            deliveredChildNotices: new Set(),
            taskList: this.sessionTaskLists.get(accepted.sessionId),
            queued: [...initialQueued],
            workWaits: new Map(),
            pendingTextDelta: '',
            pendingThinkingDelta: '',
            pendingToolDeltas: new Map(),
            mcpTools: new Map(),
            disabledSkills: [],
            commandContext: {
                endpoint: command.endpoint,
                model: command.model,
                connectionId: command.connectionId,
                thinkingLevel: command.thinkingLevel,
                key,
                apiStyle,
                auth: authContext,
            },
        };

        if (this.active.has(accepted.sessionId) || this.starting.has(accepted.sessionId)
            || (run.mode !== 'plan' && this.hasCheckoutWriter(run.workspaceIdentity))) {
            return { status: 'error', code: 'turnBusy' };
        }
        if (extra?.admissionSignal?.aborted) return { status: 'error', code: 'invalidRequest' };
        if (activeEngine === 'claude' && command.proxyRoute && isClaudeAutoSwitchRoute(command.proxyRoute)) return { status: 'error', code: 'invalidRequest' };
        this.starting.set(accepted.sessionId, run);
        const cancelAdmission = () => run.abort.abort();
        extra?.admissionSignal?.addEventListener('abort', cancelAdmission, { once: true });
        let prior: ThreadMetaEntry | undefined;
        let admitted = false;
        try {
            await this.updateThreadMeta(project.id, accepted.sessionId, meta => {
                prior = { ...meta };
                delete meta.settledAt;
                if (extra?.externalOrigin) meta.externalOrigin = true;
                else delete meta.externalOrigin;
                return meta;
            });
            const savedMeta = await store.save(accepted.sessionId, accepted);
            if (!savedMeta) return { status: 'error', code: 'storageUnavailable' };
            admitted = true;
            accepted.title = savedMeta.meta.title;
            if (run.abort.signal.aborted) {
                delete accepted.pendingTurn;
                accepted.uiHistory.push({ id: command.runId, role: 'assistant', content: '', createdAt, status: 'stopped' });
                await store.save(accepted.sessionId, accepted);
                this.emitThreadState(project.id, accepted);
                this.emit({ type: 'threadsChanged', projectId: project.id });
                return this.projection(project.id, accepted);
            }
            this.active.set(accepted.sessionId, run);
        } finally {
            extra?.admissionSignal?.removeEventListener('abort', cancelAdmission);
            try {
                if (!admitted && prior) {
                    const previous = prior;
                    await this.updateThreadMeta(project.id, accepted.sessionId, meta => ({
                        ...meta, externalOrigin: previous.externalOrigin, settledAt: meta.settledAt ?? previous.settledAt,
                    }));
                }
            } finally {
                this.starting.delete(accepted.sessionId);
            }
        }
        this.emitThreadState(project.id, accepted, run);
        this.emit({ type: 'threadsChanged', projectId: project.id });

        run.done = this.run(project, store, run, command, userText, key).finally(() => {
            if (run.flushTimer) clearTimeout(run.flushTimer);
            if (this.active.get(accepted.sessionId) === run) {
                this.active.delete(accepted.sessionId);
            }
            this.emit({ type: 'threadsChanged', projectId: project.id });
            this.emitAttention();
        });
        return this.projection(project.id, accepted, run);
    }

    private assistantRow(run: ActiveTurn, status: MessageStatus) {
        const edits = run.edits.slice(-64);
        const keptIds = new Set(edits.map((e) => e.id));
        const keptCheckpoints: Record<string, StoredEditCheckpoint> = {};
        for (const [id, cp] of Object.entries(run.checkpoints)) {
            if (keptIds.has(id)) keptCheckpoints[id] = cp;
        }
        const primaryEdit = edits.at(-1);
        const primaryCheckpoint = primaryEdit ? keptCheckpoints[primaryEdit.id] : undefined;
        const steps = run.steps.slice(-200).map((step) => {
            const cleaned: ThreadStep = { ...step };
            delete cleaned.live;
            if (cleaned.endedAt === undefined && (cleaned.kind === 'toolCall' || cleaned.kind === 'text' || cleaned.kind === 'thinking')) {
                cleaned.endedAt = Date.now();
            }
            return cleaned;
        });
        return {
            id: run.id,
            role: 'assistant',
            content: run.text,
            status,
            createdAt: Date.now(),
            authFailure: status === 'failed' && run.authFailure ? true : undefined,
            errorKey: status === 'failed' ? run.errorKey : undefined,
            errorDetail: status === 'failed' ? run.errorDetail : undefined,
            filesRead: [...run.filesRead].slice(0, 64),
            edit: primaryEdit,
            edits: edits.length ? edits : undefined,
            steps: steps.length ? steps : undefined,
            usage: run.usage ? { ...run.usage, estimated: undefined } : undefined,
            mode: run.mode,
            engineId: run.engineId,
            fallbackNotice: run.fallbackNotice,
            ...(run.proposedPlan ? { proposedPlan: run.proposedPlan } : {}),
            checkpoint: primaryCheckpoint,
            checkpoints: Object.keys(keptCheckpoints).length ? keptCheckpoints : undefined,
        };
    }

    private recordSteer(run: ActiveTurn, text: string) {
        this.closeOpenThinkingStep(run);
        this.closeOpenTextStep(run);
        this.flushDeltas(run);
        run.snapshot = {
            ...run.snapshot,
            uiHistory: [...run.snapshot.uiHistory, {
                id: randomUUID(),
                role: 'user',
                content: text.slice(0, outputLimit),
                status: 'complete',
                createdAt: Date.now(),
                steered: true,
                steerAfter: { runId: run.id, stepId: run.steps.at(-1)?.id, textLength: run.text.length },
            }],
        };
    }

    private async persistRunCheckpoint(store: LocalSessionStore, run: ActiveTurn): Promise<void> {
        const saved = await store.save(run.snapshot.sessionId, {
            ...run.snapshot,
            uiHistory: [...run.snapshot.uiHistory, this.assistantRow(run, 'interrupted')],
        });
        if (!saved) throw new Error('Could not persist the turn receipt.');
    }

    private async reconcilePendingEdits(store: LocalSessionStore, snapshot: SavedThread): Promise<SavedThread> {
        const hasPending = snapshot.uiHistory.some((raw) => {
            if (!raw || raw.role !== 'assistant') return false;
            const edit = (raw as { edit?: { state?: string } }).edit;
            const edits = (raw as { edits?: Array<{ state?: string }> }).edits;
            return edit?.state === 'pending' || Boolean(edits?.some((e) => e.state === 'pending'));
        });
        if (!hasPending) return snapshot;

        let worktreesCache: Awaited<ReturnType<typeof listGitWorktrees>> | undefined;
        const resolveAllowedWorkspace = async (candidate?: string): Promise<string | null> => {
            if (!candidate || pathIdentity(candidate) === pathIdentity(snapshot.workspace)) {
                return snapshot.workspace;
            }
            worktreesCache ??= await listGitWorktrees(snapshot.workspace).catch(() => []);
            const targetId = pathIdentity(candidate);
            const matched = worktreesCache.find((wt) => pathIdentity(wt.path) === targetId);
            return matched ? matched.path : null;
        };

        let changed = false;
        const nextHistory = [...snapshot.uiHistory];
        for (let i = 0; i < nextHistory.length; i += 1) {
            const parsed = storedMessage.safeParse(nextHistory[i]);
            if (!parsed.success || parsed.data.role !== 'assistant') continue;
            const row = parsed.data;
            const editsList = row.edits?.length ? row.edits : (row.edit ? [row.edit] : []);
            if (!editsList.some((e) => e.state === 'pending')) continue;

            let rowChanged = false;
            const nextCheckpoints = row.checkpoints ? { ...row.checkpoints } : undefined;
            let nextPrimaryCheckpoint = row.checkpoint;
            const nextEdits = [...editsList];

            for (let j = 0; j < nextEdits.length; j += 1) {
                const edit = nextEdits[j];
                if (edit.state !== 'pending') continue;
                const cp = row.checkpoints?.[edit.id] ?? (row.edit?.id === edit.id ? row.checkpoint : undefined);
                if (!cp) continue;
                const ws = await resolveAllowedWorkspace(cp.workspace);
                const reconciledState = ws
                    ? await reconcilePendingEditCheckpoint(ws, this.directory, edit.diff.file, { ...cp, workspace: ws })
                    : 'interrupted';
                nextEdits[j] = { ...edit, state: reconciledState };
                rowChanged = true;
                if (reconciledState === 'failed') {
                    if (nextCheckpoints) delete nextCheckpoints[edit.id];
                    if (row.edit?.id === edit.id) nextPrimaryCheckpoint = undefined;
                }
            }

            if (rowChanged) {
                changed = true;
                const primaryUpdated = row.edit
                    ? (nextEdits.find((e) => e.id === row.edit?.id) ?? row.edit)
                    : undefined;
                const nextRow = {
                    ...row,
                    ...(primaryUpdated ? { edit: primaryUpdated } : {}),
                    ...(row.edits ? { edits: nextEdits } : {}),
                    checkpoint: nextPrimaryCheckpoint,
                    checkpoints: nextCheckpoints && Object.keys(nextCheckpoints).length ? nextCheckpoints : undefined,
                };
                nextHistory[i] = nextRow;
            }
        }

        if (!changed) return snapshot;
        const reconciled: SavedThread = { ...snapshot, uiHistory: nextHistory };
        await store.save(snapshot.sessionId, reconciled).catch(() => false);
        return reconciled;
    }

    private async compact(
        store: LocalSessionStore,
        snapshot: SavedThread,
        command: Extract<ThreadCommand, { type: 'compactThread' }>,
        key?: string,
        forcedApiStyle?: ApiStyle,
        authContext?: ThreadAuthContext,
        expectedUpdatedAt?: number,
    ): Promise<Reply> {
        const nativeEngine = snapshot.engineSession?.engineId;
        const nativeId = snapshot.engineSession?.nativeSessionId;
        if (nativeId && (nativeEngine === 'codex' || nativeEngine === 'opencode')) {
            // Native cloud compaction must obey Offline mode before issuing any RPC.
            if (isOfflineMode()) {
                return { status: 'error', code: 'offlineBlocked', detailKey: 'errOffline' };
            }
            const engineCfg = this.getEngineConfig ? await this.getEngineConfig().catch(() => defaultEngineConfig) : defaultEngineConfig;
            const bin = engineCfg.customPaths?.[nativeEngine]?.trim() || nativeEngine;
            const ok = nativeEngine === 'codex'
                ? await this.cliSessions.getCodexClient(bin).compactThread(nativeId, snapshot.workspace).catch(() => false)
                : await this.cliSessions.getOpenCodeClient(bin).compactSession(nativeId).catch(() => false);
            if (ok) {
                if (this.active.has(snapshot.sessionId)) {
                    return { status: 'error', code: 'turnBusy' };
                }
                const updated: SavedThread = {
                    ...snapshot,
                    uiHistory: [
                        ...snapshot.uiHistory,
                        {
                            id: randomUUID(),
                            role: 'assistant',
                            content: '',
                            status: 'complete',
                            createdAt: Date.now(),
                            engineId: nativeEngine,
                            steps: [{
                                id: randomUUID(),
                                kind: 'compacted',
                                text: nativeEngine === 'codex' ? 'Compacted Codex thread context.' : 'Compacted OpenCode session context.',
                                startedAt: Date.now(),
                                endedAt: Date.now(),
                            }],
                        },
                    ],
                };
                const saved = await store.save(
                    snapshot.sessionId,
                    updated,
                    undefined,
                    undefined,
                    expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : undefined,
                );
                if (!saved) return { status: 'error', code: 'turnBusy', detail: 'Thread changed while compaction was in progress.' };
                this.emitThreadState(command.projectId, updated);
                return this.projection(command.projectId, updated);
            }
        }
        if (!isAllowedModelEndpoint(command.endpoint, !!key)) return { status: 'error', code: 'invalidEndpoint' };
        if (isOfflineMode() && !isLocalModelEndpoint(command.endpoint)) {
            return { status: 'error', code: 'offlineBlocked', detailKey: 'errOffline' };
        }
        const history = buildReplayHistory(snapshot.localHistory);
        const replay = snapshot.replayUserTurns == null ? history : keepLastUserTurns(history, snapshot.replayUserTurns);
        if (countUserRows(replay) < 2) {
            return this.projection(command.projectId, snapshot);
        }
        const prefs = this.getDesktopPrefs ? await this.getDesktopPrefs().catch(() => defaultDesktopPrefs) : defaultDesktopPrefs;
        await this.catalogStore?.ensureLoaded().catch(() => undefined);
        const runtimeMeta = this.resolveRuntimeModelMeta({
            endpoint: command.endpoint,
            model: command.model,
            prefs,
        });
        const windowTokens = runtimeMeta.contextWindow ?? 128_000;
        const apiStyle = resolveApiStyle(command.endpoint, command.model, forcedApiStyle);
        const transport = modelTransport(command.endpoint, !!key, {
            routeResolver: () => this.cachedThreadMeta(command.projectId, snapshot.sessionId)?.proxyRoute ?? 'inherit',
        });
        const working = [{ role: 'system' as const, content: 'Session compaction' }, ...replay];
        const summaryText = await compactWithSummary(
            working,
            {
                baseUrl: command.endpoint,
                model: command.model,
                apiKey: key,
                apiStyle,
                ...(authContext?.subscription ? { subscription: true } : {}),
                ...(authContext?.headers ? { headers: authContext.headers } : {}),
                ...(authContext?.onUnauthorized ? { onUnauthorized: authContext.onUnauthorized } : {}),
                sessionId: snapshot.sessionId,
                systemPrompt: '',
                userText: '',
                tools: [],
                fetch: transport,
                contextWindow: windowTokens,
                ...(runtimeMeta.maxOutputLimit ? { maxOutputLimit: runtimeMeta.maxOutputLimit } : {}),
                onCompactionUsage: (usage) => {
                    if (!this.usageLedger) return;
                    const inputTokens = Math.max(0, Math.floor(usage.promptTokens ?? 0));
                    const outputTokens = Math.max(0, Math.floor(usage.completionTokens ?? 0));
                    if (inputTokens > 0 || outputTokens > 0) {
                        void this.usageLedger.record({
                            model: command.model,
                            endpoint: command.endpoint,
                            inputTokens,
                            outputTokens,
                            cachedTokens: usage.cachedTokens != null ? Math.max(0, Math.floor(usage.cachedTokens)) : undefined,
                            cacheWriteTokens: usage.cacheWriteTokens != null ? Math.max(0, Math.floor(usage.cacheWriteTokens)) : undefined,
                        }).catch(() => undefined);
                    }
                },
            },
            windowTokens,
            windowTokens,
            snapshot.summary,
            0,
            undefined,
            0.01,
            { skipElision: true, ...(command.focus ? { focus: command.focus } : {}) },
        ).catch(() => null);

        if (!summaryText) {
            return { status: 'error', code: 'modelConnectionFailed' };
        }
        const keptUserTurns = working.filter((m, idx) => idx > 0 && isUserTurn(m) && !isHistoryTruncationMarker(m)).length;
        const nextReplayUserTurns = Math.max(1, keptUserTurns);
        const compactStep: ThreadStep = {
            id: `compact-${randomUUID().slice(0, 8)}`,
            kind: 'compacted',
            text: summaryText.slice(0, 4000),
            startedAt: Date.now(),
            endedAt: Date.now(),
        };
        const updated: SavedThread = {
            ...snapshot,
            summary: summaryText,
            replayUserTurns: nextReplayUserTurns,
            uiHistory: [
                ...snapshot.uiHistory,
                {
                    id: randomUUID(),
                    role: 'assistant',
                    content: '',
                    status: 'complete',
                    createdAt: Date.now(),
                    steps: [compactStep],
                },
            ],
        };
        if (this.active.has(snapshot.sessionId)) {
            return { status: 'error', code: 'turnBusy', detail: 'Thread started a new turn while compaction was in progress.' };
        }
        const saved = await store.save(
            snapshot.sessionId,
            updated,
            undefined,
            contentCapForWindow(windowTokens),
            expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : undefined,
        );
        if (!saved) {
            return { status: 'error', code: 'turnBusy', detail: 'Thread changed while compaction was in progress; compaction discarded to preserve newer history.' };
        }
        this.emitThreadState(command.projectId, updated);
        return this.projection(command.projectId, updated);
    }

    private async restore(
        store: LocalSessionStore,
        snapshot: SavedThread,
        directory: string,
        command: Extract<ThreadCommand, { type: 'restoreEdit' }>,
        effectiveWorkspace = snapshot.workspace,
    ): Promise<Reply> {
        const index = snapshot.uiHistory.findLastIndex((raw) => raw?.role === 'assistant' && raw.id === command.runId);
        const parsed = storedMessage.safeParse(snapshot.uiHistory[index]);
        if (!parsed.success) return { status: 'error', code: 'invalidRequest' };
        const row = parsed.data;
        const editsList = row.edits?.length ? row.edits : (row.edit ? [row.edit] : []);
        const editIdx = editsList.findIndex((item) => item.id === command.editId);
        if (editIdx === -1) return { status: 'error', code: 'invalidRequest' };
        const edit = editsList[editIdx];
        const checkpoint = row.checkpoints?.[edit.id] ?? (row.edit?.id === edit.id ? row.checkpoint : undefined);
        if (edit.state !== 'applied' || !checkpoint) {
            return { status: 'error', code: 'invalidRequest' };
        }

        const updateEditState = async (state: EditReceipt['state']) => {
            const nextEdits = editsList.map((item, i) => (i === editIdx ? { ...item, state } : item));
            const nextRow = {
                ...row,
                edit: row.edit?.id === edit.id ? { ...row.edit, state } : row.edit,
                ...(row.edits ? { edits: nextEdits } : {}),
            };
            const next = { ...snapshot, uiHistory: snapshot.uiHistory.with(index, nextRow) };
            if (!(await store.save(snapshot.sessionId, next))) {
                throw new Error('Could not persist the restore receipt.');
            }
            return next;
        };

        let restoreWorkspace = effectiveWorkspace;
        if (checkpoint.workspace) {
            if (pathIdentity(checkpoint.workspace) !== pathIdentity(effectiveWorkspace)) {
                const requestedId = pathIdentity(checkpoint.workspace);
                let allowed = requestedId === pathIdentity(snapshot.workspace);
                if (!allowed) {
                    const worktrees = await listGitWorktrees(snapshot.workspace).catch(() => []);
                    allowed = worktrees.some((wt) => pathIdentity(wt.path) === requestedId);
                }
                if (!allowed) {
                    return { status: 'error', code: 'editConflict' };
                }
                const dirInfo = await stat(checkpoint.workspace).catch(() => undefined);
                if (!dirInfo?.isDirectory()) {
                    return { status: 'error', code: 'editConflict' };
                }
                restoreWorkspace = checkpoint.workspace;
            }
        } else {
            // Legacy checkpoint without recorded workspace: refuse ambiguous restore when thread was rebound.
            const rebound = pathIdentity(effectiveWorkspace) !== pathIdentity(snapshot.workspace)
                || Boolean(
                    snapshot.engineSession?.workspace
                    && pathIdentity(snapshot.engineSession.workspace) !== pathIdentity(effectiveWorkspace),
                );
            if (rebound) {
                return { status: 'error', code: 'editConflict' };
            }
        }

        const releaseLease = this.tryAcquireCheckoutLeases([effectiveWorkspace, restoreWorkspace]);
        if (!releaseLease) {
            return { status: 'error', code: 'turnBusy' };
        }
        try {
            await updateEditState('restoring');
            const outcome = await restoreFileMutation(restoreWorkspace, this.directory, directory, edit.diff.file, checkpoint);
            if (outcome !== 'restored') {
                await updateEditState('applied');
                return {
                    status: 'error',
                    code: outcome === 'conflict' ? 'editConflict' : outcome === 'checkpointUnavailable' ? 'checkpointUnavailable' : 'storageUnavailable',
                };
            }
            const restored = await updateEditState('restored');
            this.emitThreadState(command.projectId, restored);
            return this.projection(command.projectId, restored);
        } finally {
            releaseLease();
        }
    }

    /**
     * Rewind the last `turns` (default 1) user turns from the thread transcript
     * and model history, optionally restoring applied shadow-Git file checkpoints
     * in reverse chronological order with conflict/dirty-worktree guards.
     */
    private async rewind(
        store: LocalSessionStore,
        snapshot: SavedThread,
        checkpointDir: string,
        command: Extract<ThreadCommand, { type: 'rewindThread' }>,
        effectiveWorkspace = snapshot.workspace,
    ): Promise<Reply> {
        const wantTurns = Math.max(1, Math.min(200, command.turns ?? 1));
        const userIndices: number[] = [];
        for (let i = 0; i < snapshot.uiHistory.length; i++) {
            const raw = snapshot.uiHistory[i];
            if (raw && typeof raw === 'object' && (raw as { role?: string }).role === 'user') {
                userIndices.push(i);
            }
        }
        if (userIndices.length === 0) {
            return {
                status: 'threadRewound',
                thread: buildThreadSnapshot(
                    command.projectId,
                    snapshot,
                    undefined,
                    this.sessionGrants.get(snapshot.sessionId),
                    this.cachedWorktree(command.projectId, snapshot.sessionId),
                    this.cachedThreadMeta(command.projectId, snapshot.sessionId),
                    this.cachedChildCount(command.projectId, snapshot.sessionId),
                ),
                removedTurns: 0,
                restoredFiles: 0,
                conflicts: [],
            };
        }
        const removedTurns = Math.min(wantTurns, userIndices.length);
        const cutUiIndex = userIndices[userIndices.length - removedTurns];
        const droppedUi = snapshot.uiHistory.slice(cutUiIndex);
        const keptUi = snapshot.uiHistory.slice(0, cutUiIndex);

        const leaseTargets: string[] = [effectiveWorkspace];
        const worktrees = command.restoreFiles !== false
            ? await listGitWorktrees(snapshot.workspace).catch(() => [])
            : [];
        const allowedIds = new Set([
            pathIdentity(snapshot.workspace),
            pathIdentity(effectiveWorkspace),
            ...worktrees.map((wt) => pathIdentity(wt.path)),
        ]);
        if (command.restoreFiles !== false) {
            for (const raw of droppedUi) {
                const parsed = storedMessage.safeParse(raw);
                if (!parsed.success || parsed.data.role !== 'assistant') continue;
                const row = parsed.data;
                const editsList = row.edits?.length ? row.edits : (row.edit ? [row.edit] : []);
                for (const edit of editsList) {
                    if (edit.state !== 'applied') continue;
                    const checkpoint = row.checkpoints?.[edit.id] ?? (row.edit?.id === edit.id ? row.checkpoint : undefined);
                    if (checkpoint?.workspace && allowedIds.has(pathIdentity(checkpoint.workspace))) {
                        leaseTargets.push(checkpoint.workspace);
                    }
                }
            }
        }

        const releaseLease = this.tryAcquireCheckoutLeases(leaseTargets);
        if (!releaseLease) {
            return { status: 'error', code: 'turnBusy' };
        }
        try {
        let restoredFiles = 0;
        const conflicts: string[] = [];
        if (command.restoreFiles !== false) {
            const legacyRebound = pathIdentity(effectiveWorkspace) !== pathIdentity(snapshot.workspace)
                || Boolean(
                    snapshot.engineSession?.workspace
                    && pathIdentity(snapshot.engineSession.workspace) !== pathIdentity(effectiveWorkspace),
                );
            // Restore edits in reverse chronological order so multi-edit chains unwind cleanly.
            for (let i = droppedUi.length - 1; i >= 0; i--) {
                const parsed = storedMessage.safeParse(droppedUi[i]);
                if (!parsed.success || parsed.data.role !== 'assistant') continue;
                const row = parsed.data;
                const editsList = row.edits?.length ? row.edits : (row.edit ? [row.edit] : []);
                for (let j = editsList.length - 1; j >= 0; j--) {
                    const edit = editsList[j];
                    if (edit.state !== 'applied') continue;
                    const checkpoint = row.checkpoints?.[edit.id] ?? (row.edit?.id === edit.id ? row.checkpoint : undefined);
                    if (!checkpoint) continue;
                    let restoreWorkspace = effectiveWorkspace;
                    if (checkpoint.workspace) {
                        if (pathIdentity(checkpoint.workspace) !== pathIdentity(effectiveWorkspace)) {
                            if (!allowedIds.has(pathIdentity(checkpoint.workspace))) {
                                conflicts.push(edit.diff.file);
                                continue;
                            }
                            const dirInfo = await stat(checkpoint.workspace).catch(() => undefined);
                            if (!dirInfo?.isDirectory()) {
                                conflicts.push(edit.diff.file);
                                continue;
                            }
                            restoreWorkspace = checkpoint.workspace;
                        }
                    } else if (legacyRebound) {
                        conflicts.push(edit.diff.file);
                        continue;
                    }
                    const outcome = await restoreFileMutation(restoreWorkspace, this.directory, checkpointDir, edit.diff.file, checkpoint);
                    if (outcome === 'restored') {
                        restoredFiles++;
                    } else {
                        conflicts.push(edit.diff.file);
                    }
                }
            }
        }

        const targetUserTurns = keptUi.filter((raw) => raw && typeof raw === 'object' && (raw as { role?: string }).role === 'user').length;
        let seenUsers = 0;
        let cutLocal = snapshot.localHistory.length;
        for (let i = 0; i < snapshot.localHistory.length; i++) {
            if (isUserTurn(snapshot.localHistory[i])) {
                seenUsers++;
                if (seenUsers > targetUserTurns) {
                    cutLocal = i;
                    break;
                }
            }
        }
        const keptLocal = snapshot.localHistory.slice(0, cutLocal);
        let summary = snapshot.summary;
        let replayUserTurns = snapshot.replayUserTurns;
        if (cutLocal < snapshot.localHistory.length) {
            const sourceUsers = countUserRows(snapshot.localHistory);
            const nextUsers = countUserRows(keptLocal);
            if (snapshot.replayUserTurns != null) {
                const compactedPrefix = Math.max(0, sourceUsers - snapshot.replayUserTurns);
                if (nextUsers <= compactedPrefix) {
                    summary = null;
                    replayUserTurns = null;
                } else {
                    replayUserTurns = nextUsers - compactedPrefix;
                }
            } else {
                replayUserTurns = null;
            }
        }

        let keptNativeAfterRewind = false;
        if (snapshot.engineSession?.nativeSessionId) {
            const engineCfg = this.getEngineConfig ? await this.getEngineConfig().catch(() => defaultEngineConfig) : defaultEngineConfig;
            const eng = snapshot.engineSession.engineId;
            if (eng === 'codex') {
                const bin = engineCfg.customPaths?.codex?.trim() || 'codex';
                keptNativeAfterRewind = await this.cliSessions.getCodexClient(bin)
                    .revertThread(snapshot.engineSession.nativeSessionId, snapshot.workspace, removedTurns)
                    .catch(() => false);
            } else if (eng === 'opencode' && removedTurns === 1) {
                const bin = engineCfg.customPaths?.opencode?.trim() || 'opencode';
                keptNativeAfterRewind = await this.cliSessions.getOpenCodeClient(bin)
                    .revertSession(snapshot.engineSession.nativeSessionId)
                    .catch(() => false);
            }
        }
        if (!keptNativeAfterRewind && snapshot.engineSession && snapshot.engineSession.engineId !== 'xratu') {
            // Retire warm pooled CLI session (e.g. Claude) so the next send cannot continue the discarded conversation.
            await this.cliSessions.invalidateThreadSessions(snapshot.sessionId, snapshot.engineSession.engineId).catch(() => undefined);
        }
        const updated: SavedThread = {
            ...snapshot,
            uiHistory: keptUi,
            localHistory: keptLocal,
            summary,
            replayUserTurns,
            pendingTurn: null,
            engineSession: snapshot.engineSession
                ? {
                    engineId: snapshot.engineSession.engineId,
                    ...(keptNativeAfterRewind && snapshot.engineSession.nativeSessionId ? { nativeSessionId: snapshot.engineSession.nativeSessionId } : {}),
                    workspace: snapshot.workspace,
                    ...(keptNativeAfterRewind && snapshot.engineSession.engineId === 'opencode' ? { opencodeWorkspaceBound: true } : {}),
                }
                : undefined,
        };
        const saved = await store.save(snapshot.sessionId, updated);
        if (!saved) return { status: 'error', code: 'storageUnavailable' };
        this.emitThreadState(command.projectId, updated);
        this.emit({ type: 'threadsChanged', projectId: command.projectId });
        return {
            status: 'threadRewound',
            thread: buildThreadSnapshot(
                command.projectId,
                updated,
                undefined,
                this.sessionGrants.get(snapshot.sessionId),
                this.cachedWorktree(command.projectId, snapshot.sessionId),
                this.cachedThreadMeta(command.projectId, snapshot.sessionId),
                this.cachedChildCount(command.projectId, snapshot.sessionId),
            ),
            removedTurns,
            restoredFiles,
            conflicts: [...new Set(conflicts)].slice(0, 64),
        };
        } finally {
            releaseLease();
        }
    }

    async shutdown(): Promise<void> {
        this.unsubscribeJobs();
        for (const timer of this.limitRecoveryTimers.values()) clearTimeout(timer);
        this.limitRecoveryTimers.clear();
        this.limitRecoveries.clear();
        killForegroundJobs('service shutting down');
        const runs = [...this.active.values()];
        for (const run of runs) run.abort.abort();
        await Promise.all(runs.map((run) => run.done));
        const slots = [...this.childRunners.values()];
        this.childRunners.clear();
        await Promise.all(slots.map((slot) => slot.runner.close().catch(() => undefined)));
        const bridges = [...this.cliMcpBridges.values()];
        this.cliMcpBridges.clear();
        await Promise.all(bridges.map(async (entry) => {
            await entry.bridge.close().catch(() => undefined);
            if (entry.claudeConfigPath) await rm(entry.claudeConfigPath, { force: true }).catch(() => undefined);
        }));
        await this.cliSessions.disposeAll().catch(() => undefined);
        this.secretRequests.dispose();
    }

    private computeCliApprovalScope(
        engineId: CliEngineId,
        req: CliApprovalRequest,
    ): { scope?: string; requiresExplicitApproval: boolean; label: string } {
        const label = (req.suggestedRule || req.toolName || 'tool').trim();
        const hasStructuredPermissions = Boolean(
            req.args
            && (
                req.args.permissions !== undefined
                || req.args.permissionDetails !== undefined
                || req.args.additionalPermissions !== undefined
                || req.args.networkAccess !== undefined
                || req.args.sandboxPermissions !== undefined
            ),
        );
        const requiresExplicitApproval = Boolean(
            req.outsideWorkspace
            || req.reason?.trim()
            || req.elicitation
            || hasStructuredPermissions,
        );
        if (requiresExplicitApproval) {
            return { scope: undefined, requiresExplicitApproval: true, label };
        }
        const toolKey = (req.toolName || req.sessionKind || '').trim().toLowerCase();
        if (!toolKey || toolKey === 'tool' || toolKey === 'other') {
            return { scope: undefined, requiresExplicitApproval: false, label };
        }
        if (req.suggestedRule?.trim()) {
            return {
                scope: `cli:${engineId}:${toolKey}:rule:${req.suggestedRule.trim().slice(0, 160)}`,
                requiresExplicitApproval: false,
                label,
            };
        }
        const isExec = toolKey === 'run_terminal_command'
            || toolKey === 'run_command'
            || toolKey === 'bash'
            || toolKey === 'shell'
            || req.sessionKind === 'execute';
        if (isExec) {
            const cmd = typeof req.args?.command === 'string' ? req.args.command.trim() : '';
            // Never auto-grant shell chains, subshells, pipes, or empty commands.
            if (!cmd || /[;&|`$()<>!\r\n]/.test(cmd)) {
                return { scope: undefined, requiresExplicitApproval: false, label };
            }
            const tokens = cmd.split(/\s+/).filter(Boolean);
            if (tokens.length === 0) {
                return { scope: undefined, requiresExplicitApproval: false, label };
            }
            const head = tokens[0].toLowerCase();
            const subCmdHeads = new Set(['git', 'npm', 'npx', 'pnpm', 'yarn', 'cargo', 'docker', 'kubectl', 'python', 'python3', 'node']);
            const sig = subCmdHeads.has(head) && tokens[1] && !tokens[1].startsWith('-')
                ? `${head} ${tokens[1].toLowerCase()}`
                : head;
            return {
                scope: `cli:${engineId}:exec:${sig.slice(0, 80)}`,
                requiresExplicitApproval: false,
                label: sig,
            };
        }
        if (toolKey === 'fetch_url' || toolKey === 'web_fetch') {
            const rawUrl = typeof req.args?.url === 'string' ? req.args.url.trim() : '';
            if (!rawUrl) return { scope: undefined, requiresExplicitApproval: false, label };
            try {
                const origin = new URL(rawUrl).origin;
                return {
                    scope: `cli:${engineId}:fetch:${origin}`,
                    requiresExplicitApproval: false,
                    label: `${toolKey} (${origin})`,
                };
            } catch {
                return { scope: undefined, requiresExplicitApproval: false, label };
            }
        }
        const isFileMutation = toolKey === 'edit_file'
            || toolKey === 'write_file'
            || toolKey === 'create_file'
            || toolKey === 'delete_file'
            || toolKey === 'move_file'
            || toolKey === 'apply_patch';
        if (isFileMutation) {
            const rawPath = typeof req.args?.path === 'string' ? req.args.path.trim() : '';
            if (!rawPath) return { scope: undefined, requiresExplicitApproval: false, label };
            return {
                scope: `cli:${engineId}:${toolKey}`,
                requiresExplicitApproval: false,
                label,
            };
        }
        return {
            scope: `cli:${engineId}:tool:${toolKey}`,
            requiresExplicitApproval: false,
            label,
        };
    }

    private async requestCliApproval(
        project: ProjectedProject,
        run: ActiveTurn,
        engineId: CliEngineId,
        req: CliApprovalRequest,
        signal: AbortSignal,
    ): Promise<CliApprovalDecision> {
        let releaseQueue!: () => void;
        const previous = run.approvalQueue;
        run.approvalQueue = new Promise<void>((resolve) => { releaseQueue = resolve; });
        try {
            await previous;
            if (signal.aborted) return { approved: false, cancelled: true };

            const { scope: grantScope, requiresExplicitApproval, label: grantLabel } = this.computeCliApprovalScope(engineId, req);
            // Plan mode must never authorize mutating native tool calls or permission escalations.
            if (run.mode === 'plan') {
                const lowerTool = req.toolName.toLowerCase();
                const isPlanAllowed = lowerTool === 'askuserquestion'
                    || lowerTool === 'exitplanmode'
                    || lowerTool === 'read_file'
                    || lowerTool === 'list_files'
                    || lowerTool === 'glob_search'
                    || lowerTool === 'grep_search'
                    || lowerTool === 'read'
                    || lowerTool === 'glob'
                    || lowerTool === 'grep';
                if (!isPlanAllowed) {
                    return { approved: false, feedback: 'Mutating actions are blocked in Plan mode.' };
                }
            }
            if (grantScope && !requiresExplicitApproval && run.mode !== 'plan') {
                const grants = this.grantsFor(run.snapshot.sessionId);
                const liveRules = this.getProjectApprovalRules
                    ? await this.getProjectApprovalRules(run.projectId).catch(() => [])
                    : (project.approvalRules ?? []);
                const hasProjectRule = liveRules.some((rule) => rule.scope === grantScope);
                if (grants.has(grantScope) || hasProjectRule) {
                    return { approved: true };
                }
            }

            // Always use a fresh single-use approval ID so repeated agent tool-call IDs cannot collide.
            const approvalId = `cli-appr-${randomUUID()}`;
            const batch: PendingApprovalBatch = {
                approvalId,
                createdAt: Date.now(),
                approvals: [{
                    toolCallId: approvalId,
                    toolName: req.toolName,
                    args: req.args,
                    sessionKind: grantScope ?? null,
                    ...(req.diff ? { diff: req.diff } : {}),
                    ...(req.reason ? { reason: req.reason } : {}),
                    ...(req.suggestedRule ? { suggestedRule: req.suggestedRule } : {}),
                    ...(req.elicitation ? { elicitation: req.elicitation } : {}),
                    ...(req.outsideWorkspace ? { outsideWorkspace: true } : {}),
                }],
            };

            type ApprovalResolution = Parameters<PendingApprovalControl['resolve']>[0];
            let answer: ApprovalResolution;
            try {
                answer = await new Promise<ApprovalResolution>((resolve) => {
                    let done = false;
                    const finish = (res: ApprovalResolution) => {
                        if (done) return;
                        done = true;
                        signal.removeEventListener('abort', onAbort);
                        resolve(res);
                    };
                    const onAbort = () => {
                        if (run.pendingApproval?.batch.approvalId === approvalId) run.pendingApproval = undefined;
                        finish({ decisions: { [approvalId]: false } });
                    };
                    run.pendingApproval = { batch, resolve: finish };
                    signal.addEventListener('abort', onAbort, { once: true });
                    this.emitThreadState(run.projectId, run.snapshot, run);
                    this.emitAttention();
                });
            } finally {
                if (run.pendingApproval?.batch.approvalId === approvalId) run.pendingApproval = undefined;
                this.emitThreadState(run.projectId, run.snapshot, run);
                this.emitAttention();
            }
            const approved = answer.decisions[approvalId] === true;
            if (approved && grantScope && !requiresExplicitApproval && !signal.aborted) {
                if (answer.sessionApprove) {
                    this.grantsFor(run.snapshot.sessionId).add(grantScope);
                }
                if (answer.allowProject && this.onGrantProjectRule) {
                    await this.onGrantProjectRule(run.projectId, grantScope, grantLabel).catch(() => undefined);
                }
            }
            return {
                approved,
                sessionApprove: answer.sessionApprove,
                allowProject: answer.allowProject,
                feedback: answer.feedback,
                cancelled: signal.aborted,
            };
        } finally {
            releaseQueue();
        }
    }

    private async requestUserQuestion(
        project: ProjectedProject,
        run: ActiveTurn,
        req: CliQuestionRequest,
        signal: AbortSignal,
    ): Promise<CliQuestionDecision> {
        let releaseQueue!: () => void;
        const previous = run.questionQueue;
        run.questionQueue = new Promise<void>((resolve) => { releaseQueue = resolve; });
        try {
            await previous;
            if (signal.aborted) return { answers: {}, cancelled: true };
            const questionId = req.questionId || `q-${randomUUID()}`;
            const batch: PendingQuestionBatch = {
                questionId,
                questions: req.questions,
                createdAt: Date.now(),
                source: req.source,
            };
            let decisionResult: CliQuestionDecision = { answers: {}, cancelled: true };
            try {
                decisionResult = await new Promise<CliQuestionDecision>((resolve) => {
                    let done = false;
                    const finish = (decision: CliQuestionDecision) => {
                        if (done) return;
                        done = true;
                        signal.removeEventListener('abort', onAbort);
                        resolve(decision);
                    };
                    const onAbort = () => {
                        if (run.pendingQuestion?.batch.questionId === questionId) run.pendingQuestion = undefined;
                        finish({ answers: {}, cancelled: true });
                    };
                    run.pendingQuestion = { batch, resolve: finish };
                    signal.addEventListener('abort', onAbort, { once: true });
                    this.emitThreadState(run.projectId, run.snapshot, run);
                    this.emit({ type: 'threadsChanged', projectId: run.projectId });
                });
                return decisionResult;
            } finally {
                if (run.pendingQuestion?.batch.questionId === questionId) run.pendingQuestion = undefined;
                // Record resolved CLI questions as native `ask_user_question` steps so
                // MessageItem collapses them into Xratu's native "Answered" line in the transcript.
                if (req.source && req.source !== 'xratu') {
                    const now = Date.now();
                    for (const q of req.questions) {
                        const picked = decisionResult.answers[q.id] ?? [];
                        const displayPicked = picked.map((val) => {
                            const match = q.options.find((opt) => opt.id && opt.id === val);
                            return match?.label ?? val;
                        });
                        const resultText = decisionResult.cancelled || displayPicked.length === 0
                            ? 'The user dismissed the question without answering.'
                            : displayPicked.length === 1
                                ? `The user selected the option: "${displayPicked[0]}"`
                                : `The user answered: ${displayPicked.join(', ')}`;
                        run.steps.push({
                            id: `${questionId}:${q.id}`,
                            kind: 'toolCall',
                            tool: 'ask_user_question',
                            callId: `${questionId}:${q.id}`,
                            text: JSON.stringify({
                                header: q.header,
                                question: q.question,
                                options: q.options,
                            }),
                            result: resultText,
                            startedAt: batch.createdAt,
                            endedAt: now,
                        });
                    }
                }
                this.emitThreadState(run.projectId, run.snapshot, run);
            }
        } finally {
            releaseQueue();
        }
    }

    private async requestUserSecret(
        run: ActiveTurn,
        parsed: ParsedSecretRequest,
        signal: AbortSignal,
    ): Promise<
        | { status: 'saved'; delivered: DeliveredSecretFiles }
        | { status: 'declined' | 'cancelled' | 'timed_out' }
    > {
        let releaseQueue!: () => void;
        const previous = run.secretRequestQueue;
        run.secretRequestQueue = new Promise<void>((resolve) => { releaseQueue = resolve; });
        try {
            await previous;
            if (signal.aborted || run.abort.signal.aborted) {
                return { status: 'cancelled' };
            }
            const requestId = `sec:${randomUUID()}`;
            const pauseReason = `secret:${requestId}`;
            const request: PendingSecretRequest = {
                requestId,
                label: parsed.label,
                reason: parsed.reason,
                ...(parsed.url ? { url: parsed.url } : {}),
                ...(parsed.placeholder ? { placeholder: parsed.placeholder } : {}),
                delivery: parsed.delivery,
                ...(parsed.fields ? { fields: parsed.fields } : {}),
                createdAt: Date.now(),
                source: run.engineId,
            };
            this.pauseWatchdog(run, pauseReason);
            let outcome:
                | { status: 'saved'; delivered: DeliveredSecretFiles }
                | { status: 'declined' | 'cancelled' | 'timed_out' } = { status: 'cancelled' };
            try {
                outcome = await new Promise((resolve) => {
                    let done = false;
                    const finish = (
                        result:
                            | { status: 'saved'; delivered: DeliveredSecretFiles }
                            | { status: 'declined' | 'cancelled' | 'timed_out' },
                    ) => {
                        if (done) return;
                        done = true;
                        clearTimeout(timer);
                        signal.removeEventListener('abort', onAbort);
                        run.abort.signal.removeEventListener('abort', onAbort);
                        resolve(result);
                    };
                    const control = {
                        request,
                        answering: false,
                        settled: false,
                        resolve: finish,
                    };
                    const onAbort = () => {
                        if (!control.settled) {
                            control.settled = true;
                            if (run.pendingSecretRequest === control) {
                                run.pendingSecretRequest = undefined;
                            }
                            finish({ status: 'cancelled' });
                        }
                    };
                    const timer = setTimeout(() => {
                        if (!control.settled) {
                            control.settled = true;
                            if (run.pendingSecretRequest === control) {
                                run.pendingSecretRequest = undefined;
                            }
                            finish({ status: 'timed_out' });
                        }
                    }, parsed.timeoutMs);
                    timer.unref();
                    run.pendingSecretRequest = control;
                    signal.addEventListener('abort', onAbort, { once: true });
                    if (run.abort.signal !== signal) {
                        run.abort.signal.addEventListener('abort', onAbort, { once: true });
                    }
                    this.emitThreadState(run.projectId, run.snapshot, run);
                    this.emit({ type: 'threadsChanged', projectId: run.projectId });
                    this.emitAttention();
                });
                return outcome;
            } finally {
                if (run.pendingSecretRequest?.request.requestId === requestId) {
                    run.pendingSecretRequest.settled = true;
                    run.pendingSecretRequest = undefined;
                }
                this.resumeWatchdog(run, pauseReason);
                this.emitThreadState(run.projectId, run.snapshot, run);
                this.emit({ type: 'threadsChanged', projectId: run.projectId });
                this.emitAttention();
            }
        } finally {
            releaseQueue();
        }
    }

    private async requestBatchApproval(
        project: ProjectedProject,
        store: LocalSessionStore,
        run: ActiveTurn,
        approvalId: string,
        calls: LocalToolCall[],
        signal: AbortSignal,
        subagentSource?: SubagentApprovalSource,
    ): Promise<Record<string, boolean>> {
        if (signal.aborted) return {};
        // Serialize concurrent approval batches (e.g. parallel subagents) so one
        // prompt never overwrites `run.pendingApproval` and hangs another caller.
        // Waiting for the slot must be abortable so stopping one child does not block
        // behind another child's unanswered approval.
        let releaseQueue!: () => void;
        const previous = run.approvalQueue;
        const mySlot = new Promise<void>((resolve) => { releaseQueue = resolve; });
        run.approvalQueue = previous.then(() => mySlot);
        try {
            let abortedWhileWaiting = false;
            await new Promise<void>((resolve) => {
                if (signal.aborted) {
                    abortedWhileWaiting = true;
                    resolve();
                    return;
                }
                const onAbort = () => {
                    abortedWhileWaiting = true;
                    resolve();
                };
                signal.addEventListener('abort', onAbort, { once: true });
                void previous.then(() => {
                    signal.removeEventListener('abort', onAbort);
                    resolve();
                });
            });
            if (abortedWhileWaiting || signal.aborted) {
                return {};
            }
            return await this.requestBatchApprovalInner(project, store, run, approvalId, calls, signal, subagentSource);
        } finally {
            releaseQueue();
        }
    }

    private async requestBatchApprovalInner(
        project: ProjectedProject,
        store: LocalSessionStore,
        run: ActiveTurn,
        approvalId: string,
        calls: LocalToolCall[],
        signal: AbortSignal,
        subagentSource?: SubagentApprovalSource,
    ): Promise<Record<string, boolean>> {
        const effectiveWorkspace = subagentSource?.worktreePath ?? run.workspace;
        const grants = this.grantsFor(run.snapshot.sessionId);
        const combinedGrants = new Set<string>(grants);
        // Always read live project approval rules so revoking a grant in Settings
        // immediately takes effect for subsequent batches in an active Ask turn.
        const liveProjectRules = this.getProjectApprovalRules
            ? await this.getProjectApprovalRules(run.projectId).catch(() => [])
            : (project.approvalRules ?? []);
        for (const rule of liveProjectRules) {
            combinedGrants.add(rule.scope);
        }
        const readTracker = this.readTrackerFor(run.snapshot.sessionId);
        const decisions: Record<string, boolean> = {};
        const promptItems: PendingApprovalBatch['approvals'] = [];
        const callToEditId = new Map<string, string>();
        const batchEditedTargets = new Set<string>();

        for (const call of calls) {
            if (call.name === 'skill' || SESSION_TOOLS.has(call.name) || call.name === 'list_pull_requests') {
                decisions[call.id] = true;
                continue;
            }
            if (call.name === 'link_pull_request') {
                if (run.mode === 'plan') {
                    decisions[call.id] = false;
                    run.denialFeedback.set(`${approvalId}:${call.id}`, 'Linking pull requests is disabled in Plan mode.');
                } else {
                    decisions[call.id] = true;
                }
                continue;
            }
            if (call.name.startsWith('browser_')) {
                if (!BROWSER_MUTATING_TOOLS.has(call.name)) {
                    decisions[call.id] = true;
                    continue;
                }
                if (run.mode === 'plan') {
                    decisions[call.id] = false;
                    run.denialFeedback.set(`${approvalId}:${call.id}`, 'Mutating browser action blocked in Plan mode.');
                    continue;
                }
                const browserScope = 'tool:browser';
                if (run.mode === 'full' || combinedGrants.has(browserScope)) {
                    decisions[call.id] = true;
                    continue;
                }
                promptItems.push({
                    toolCallId: call.id,
                    toolName: call.name,
                    args: call.arguments,
                    sessionKind: browserScope,
                });
                continue;
            }
            if (call.name.startsWith(EXTERNAL_PREFIX)) {
                const mcpTool = run.mcpTools.get(call.name);
                if (!mcpTool) {
                    decisions[call.id] = false;
                    run.denialFeedback.set(`${approvalId}:${call.id}`, 'MCP tool is no longer available.');
                    continue;
                }
                if (run.mode === 'plan') {
                    decisions[call.id] = false;
                    run.denialFeedback.set(`${approvalId}:${call.id}`, 'External MCP tools are blocked in Plan mode because read-only guarantees cannot be enforced.');
                    continue;
                }
                const mcpScope = `mcp:${call.name}`;
                const serverScope = `mcp:${mcpTool.serverName}`;
                const needsMcpGate = run.mode !== 'full'
                    && !mcpTool.autoApprove
                    && !combinedGrants.has(mcpScope)
                    && !combinedGrants.has(serverScope);
                if (!needsMcpGate) {
                    decisions[call.id] = true;
                    continue;
                }
                promptItems.push({
                    toolCallId: call.id,
                    toolName: call.name,
                    args: call.arguments,
                    sessionKind: mcpScope,
                });
                continue;
            }
            if (call.name === 'run_terminal_command') {
                const cmd = String(call.arguments.command ?? '');
                if (isCatastrophicCommand(cmd)) {
                    decisions[call.id] = false;
                    run.denialFeedback.set(`${approvalId}:${call.id}`, 'Command refused (irreversible system destruction).');
                    continue;
                }
            }

            let prepared: PreparedFileMutation | undefined;
            if (isEditToolName(call.name)) {
                try {
                    const candidate = await prepareFileMutation(effectiveWorkspace, this.directory, call.name, call.arguments, readTracker);
                    const targetKey = pathIdentity(candidate.fullPath);
                    if (batchEditedTargets.has(targetKey)) {
                        // Another call earlier in the SAME batch already targets this file.
                        // Don't freeze stale pre-batch disk bytes; let executeToolCall re-prepare
                        // sequentially after the earlier edit commits to disk.
                        prepared = undefined;
                    } else {
                        batchEditedTargets.add(targetKey);
                        prepared = candidate;
                    }
                } catch (err) {
                    const aliasedArgs = withPathAlias({ ...call.arguments });
                    const rawTarget = String(aliasedArgs.path ?? '');
                    const maybeRepeated = rawTarget && batchEditedTargets.has(pathIdentity(path.resolve(effectiveWorkspace, rawTarget)));
                    if (!maybeRepeated) {
                        // Let execute() immediately return the exact validation/match error to the model without flashing a broken approval card.
                        run.prepErrors.set(call.id, err instanceof Error ? err.message : String(err));
                        decisions[call.id] = true;
                        continue;
                    }
                }
            }

            const needsGate = toolRequiresApprovalForMode(call.name, run.mode)
                && !isSessionApproved(call.name, call.arguments, combinedGrants);

            if (prepared) {
                const editId = randomUUID();
                run.preparedEdits.set(call.id, { editId, prepared, workspace: effectiveWorkspace });
                callToEditId.set(call.id, editId);
                run.edits.push({
                    id: editId,
                    state: needsGate ? 'pending' : 'approved',
                    diff: prepared.diff,
                    toolName: call.name,
                    ...(prepared.created ? { created: true } : {}),
                });
            }

            if (!needsGate) {
                decisions[call.id] = true;
                continue;
            }

            promptItems.push({
                toolCallId: call.id,
                toolName: call.name,
                args: call.arguments,
                sessionKind: sessionApprovalKind(call.name, call.arguments),
                ...(prepared ? { diff: prepared.diff, editId: callToEditId.get(call.id) } : {}),
            });
        }

        if (promptItems.length === 0 || signal.aborted) {
            if (signal.aborted) {
                for (const id of callToEditId.values()) {
                    const idx = run.edits.findIndex((e) => e.id === id);
                    if (idx !== -1 && run.edits[idx].state === 'pending') {
                        run.edits[idx] = { ...run.edits[idx], state: 'interrupted' };
                    }
                }
            }
            return decisions;
        }

        const subagentMeta: SubagentAttribution | undefined = subagentSource
            ? {
                sessionId: subagentSource.parentCallId.slice(0, 128),
                profile: subagentSource.profile.slice(0, 64),
                description: subagentSource.description.slice(0, 256),
            }
            : undefined;
        const batch: PendingApprovalBatch = {
            approvalId,
            approvals: promptItems,
            createdAt: Date.now(),
            ...(subagentMeta ? { subagent: subagentMeta } : {}),
        };

        await this.persistRunCheckpoint(store, run);
        if (signal.aborted) return decisions;

        const deferred = Promise.withResolvers<{ decisions: Record<string, boolean>; sessionApprove?: boolean; allowProject?: boolean; feedback?: string }>();
        const onAbort = () => deferred.resolve({ decisions: {} });
        signal.addEventListener('abort', onAbort, { once: true });

        try {
            run.pendingApproval = { batch, resolve: deferred.resolve };
            this.emitThreadState(run.projectId, run.snapshot, run);
            this.emit({ type: 'threadsChanged', projectId: run.projectId });
            this.emitAttention();
            if (this.ecosystem) {
                const targetSummary = summarizePendingTarget(batch);
                void this.ecosystem.runLifecycleHooks({
                    event: 'Notification',
                    project,
                    cwd: run.workspace,
                    payload: {
                        projectId: run.projectId,
                        sessionId: run.snapshot.sessionId,
                        runId: run.id,
                        kind: 'approvalNeeded',
                        target: targetSummary.file,
                        count: promptItems.length,
                    },
                }).catch(() => undefined);
            }

            const answer = await deferred.promise;
            const aborted = signal.aborted;

            for (const item of promptItems) {
                const approved = !aborted && answer.decisions[item.toolCallId] === true;
                decisions[item.toolCallId] = approved;
                if (approved && (answer.sessionApprove || answer.allowProject) && item.sessionKind) {
                    grants.add(item.sessionKind);
                }
                if (approved && answer.allowProject && item.sessionKind && this.onGrantProjectRule) {
                    const label = item.sessionKind.startsWith('cmd:')
                        ? `Command: ${item.sessionKind.slice(4)}`
                        : item.sessionKind === 'tool:edit_file' || item.sessionKind === 'tool:write_file' || item.sessionKind === 'tool:apply_patch'
                            ? `File edits (${item.sessionKind.slice(5)})`
                            : item.sessionKind === 'tool:browser'
                                ? 'Browser actions'
                                : item.sessionKind.startsWith('mcp:')
                                    ? `MCP: ${item.sessionKind.slice(4)}`
                                    : item.sessionKind.startsWith('tool:')
                                        ? `Tool: ${item.sessionKind.slice(5)}`
                                        : item.sessionKind;
                    await this.onGrantProjectRule(run.projectId, item.sessionKind, label).catch(() => undefined);
                }
                if (!approved && !aborted && answer.feedback) {
                    run.denialFeedback.set(`${approvalId}:${item.toolCallId}`, answer.feedback);
                }
                if (item.editId) {
                    const idx = run.edits.findIndex((e) => e.id === item.editId);
                    if (idx !== -1) {
                        run.edits[idx] = {
                            ...run.edits[idx],
                            state: aborted ? 'interrupted' : approved ? 'approved' : 'denied',
                        };
                    }
                }
            }

            await this.persistRunCheckpoint(store, run);
            this.emitThreadState(run.projectId, run.snapshot, run);
            this.emit({ type: 'threadsChanged', projectId: run.projectId });
            this.emitAttention();
            return decisions;
        } finally {
            run.pendingApproval = undefined;
            signal.removeEventListener('abort', onAbort);
        }
    }

    private async waitForWork<T>(run: ActiveTurn, callId: string, signal: AbortSignal, wait: (signal: AbortSignal) => Promise<T>): Promise<T> {
        signal.throwIfAborted();
        const controller = new AbortController();
        const combined = AbortSignal.any([controller.signal, signal]);
        if (run.queued.some(item => item.mode === 'steer')) {
            controller.abort();
            return wait(combined);
        }
        run.workWaits.set(callId, controller);
        if (run.workWaits.size === 1) {
            this.pauseWatchdog(run, 'workWaits');
            this.emitThreadState(run.projectId, run.snapshot, run);
            this.emit({ type: 'threadsChanged', projectId: run.projectId });
        }
        try {
            return await wait(combined);
        } finally {
            run.workWaits.delete(callId);
            if (!run.workWaits.size) {
                this.resumeWatchdog(run, 'workWaits');
                this.emitThreadState(run.projectId, run.snapshot, run);
                this.emit({ type: 'threadsChanged', projectId: run.projectId });
            }
        }
    }

    private async executeToolCall(
        project: ProjectedProject,
        store: LocalSessionStore,
        run: ActiveTurn,
        call: LocalToolCall,
        onOutput: ((chunk: string) => void) | undefined,
        signal: AbortSignal,
        cwdOverride?: string,
        opts?: { allowBackground?: boolean },
    ) {
        signal.throwIfAborted();
        const effectiveWorkspace = cwdOverride ?? run.workspace;
        const prepErr = run.prepErrors.get(call.id);
        if (prepErr) {
            run.prepErrors.delete(call.id);
            return { output: prepErr, isError: true };
        }

        const isPotentiallyMutating = call.name === 'run_terminal_command'
            || call.name === 'process_input'
            || call.name === 'edit_file'
            || call.name === 'apply_patch'
            || call.name === 'write_file'
            || call.name === 'link_pull_request'
            || call.name === 'spawn_agent'
            || call.name === 'send_agent'
            || BROWSER_MUTATING_TOOLS.has(call.name)
            || PROXY_MUTATING_TOOLS.has(call.name)
            || call.name.startsWith(EXTERNAL_PREFIX);
        if (isPotentiallyMutating) {
            run.mutatingToolStarted = true;
        }

        const hookArgs = isSecretRequestToolName(call.name)
            ? sanitizeSecretRequestArgs(call.arguments)
            : call.arguments;
        const preHook: { blocked: boolean; reason?: string; additionalContext: string[]; results: unknown[] } = this.ecosystem
            ? await this.ecosystem.runLifecycleHooks({
                event: 'PreToolUse',
                project,
                cwd: effectiveWorkspace,
                toolName: call.name,
                payload: {
                    projectId: run.projectId,
                    sessionId: run.snapshot.sessionId,
                    workspace: effectiveWorkspace,
                    toolName: call.name,
                    args: hookArgs,
                },
                signal,
            }).catch(() => ({ blocked: false, additionalContext: [] as string[], results: [] }))
            : { blocked: false, additionalContext: [] as string[], results: [] };

        if (preHook.blocked) {
            const preparedEntry = run.preparedEdits.get(call.id);
            if (preparedEntry) {
                run.preparedEdits.delete(call.id);
                const idx = run.edits.findIndex((e) => e.id === preparedEntry.editId);
                if (idx !== -1) run.edits[idx] = { ...run.edits[idx], state: 'denied' };
                this.emitThreadState(run.projectId, run.snapshot, run);
            }
            return {
                output: preHook.reason || `Blocked by PreToolUse hook for ${call.name}.`,
                isError: true,
            };
        }

        const finishWithPostHook = async (
            rawResult: { output: string; isError?: boolean; images?: Array<{ mimeType: string; dataBase64: string }> },
        ) => {
            const isSecretCall = isSecretRequestToolName(call.name);
            const result = isSecretCall
                ? rawResult
                : {
                    ...rawResult,
                    output: this.secretRequests.redactSessionOutput(run.snapshot.sessionId, rawResult.output),
                };
            const extra: string[] = [...preHook.additionalContext];
            if (this.ecosystem) {
                const hookOutput = isSecretCall
                    ? sanitizeSecretRequestStepResult(result.output, result.isError)
                    : result.output.slice(0, 8000);
                const postHook = await this.ecosystem.runLifecycleHooks({
                    event: 'PostToolUse',
                    project,
                    cwd: effectiveWorkspace,
                    toolName: call.name,
                    payload: {
                        projectId: run.projectId,
                        sessionId: run.snapshot.sessionId,
                        workspace: effectiveWorkspace,
                        toolName: call.name,
                        args: hookArgs,
                        isError: result.isError === true,
                        output: hookOutput,
                    },
                    signal,
                }).catch(() => ({ blocked: false, additionalContext: [] as string[], results: [] }));
                extra.push(...postHook.additionalContext);
            }
            // Keep structured `request_secret` JSON clean so hook notes cannot corrupt
            // delivered file paths or turn `saved` into `error` in transcript sanitization.
            if (!extra.length || isSecretCall) return result;
            const suffix = extra.map((note) => `[Hook note] ${note}`).join('\n');
            return {
                ...result,
                output: result.output ? `${result.output}\n\n${suffix}` : suffix,
            };
        };

        if (call.name === 'update_task_list') {
            const tasks = parseTaskListArgs(call.arguments);
            if (!tasks) return finishWithPostHook({ output: 'Invalid task list: provide 1 to 100 tasks with a label and valid status.', isError: true });
            run.taskList = tasks;
            this.sessionTaskLists.set(run.snapshot.sessionId, tasks);
            const progress = taskListProgress(tasks);
            return finishWithPostHook({ output: `Task list updated (${progress.done}/${progress.total} completed).` });
        }

        if (call.name === USER_QUESTION_TOOL_NAME) {
            if (opts?.allowBackground === false) {
                return finishWithPostHook({
                    output: `Error: ${USER_QUESTION_TOOL_NAME} is only available on the root thread.`,
                    isError: true,
                });
            }
            const parsed = parseUserQuestionArgs(call.arguments);
            if (!parsed.ok) {
                return finishWithPostHook({ output: parsed.error, isError: true });
            }
            const q = parsed.value;
            const res = await this.requestUserQuestion(project, run, {
                questionId: call.id || `xratu-q-${randomUUID()}`,
                source: 'xratu',
                questions: [{
                    id: 'q1',
                    ...(q.header ? { header: q.header } : {}),
                    question: q.question,
                    options: q.options.map((o) => ({
                        label: o.label,
                        ...(o.description ? { description: o.description } : {}),
                        ...(o.recommended ? { recommended: true } : {}),
                    })),
                }],
            }, signal);
            if (signal.aborted) {
                return finishWithPostHook({
                    output: `${USER_QUESTION_TOOL_NAME} was cancelled before the user answered. Continue with your best judgment.`,
                    isError: true,
                });
            }
            let outcome: UserQuestionOutcome;
            if (res.cancelled) {
                outcome = { kind: 'dismissed' };
            } else {
                const picked = res.answers.q1?.[0] ?? '';
                if (!picked) {
                    outcome = { kind: 'dismissed' };
                } else {
                    const matched = q.options.find((o) => o.label === picked);
                    outcome = matched
                        ? { kind: 'selected', label: matched.label, description: matched.description }
                        : { kind: 'custom', text: picked };
                }
            }
            return finishWithPostHook({ output: formatUserQuestionResult(outcome) });
        }

        if (call.name === SECRET_REQUEST_TOOL_NAME) {
            if (opts?.allowBackground === false) {
                return finishWithPostHook({
                    output: `Error: ${SECRET_REQUEST_TOOL_NAME} is only available on the root thread.`,
                    isError: true,
                });
            }
            if (run.externalOrigin) {
                return finishWithPostHook({
                    output: `Error: ${SECRET_REQUEST_TOOL_NAME} is not available for externally started runs. Start the turn directly from the desktop app to request private input.`,
                    isError: true,
                });
            }
            const parsed = parseSecretRequestArgs(call.arguments);
            if (!parsed.ok) {
                return finishWithPostHook({ output: parsed.error, isError: true });
            }
            const req = parsed.value;
            if (req.clientRequestId) {
                const cached = run.deliveredSecretsByClientId.get(req.clientRequestId);
                if (cached) {
                    const paths = 'file' in cached ? [cached.file] : Object.values(cached.files);
                    const checks = await Promise.all(paths.map((p) => this.secretRequests.verifyDeliveredFile(p)));
                    if (checks.length > 0 && checks.every(Boolean)) {
                        return finishWithPostHook({
                            output: JSON.stringify({ status: 'saved', ...cached }),
                        });
                    }
                    run.deliveredSecretsByClientId.delete(req.clientRequestId);
                }
            }
            const waitResult = await this.requestUserSecret(run, req, signal);
            if (waitResult.status !== 'saved') {
                return finishWithPostHook({
                    output: JSON.stringify({
                        status: waitResult.status,
                        note: SECRET_REQUEST_UNSAVED_NOTE[waitResult.status],
                    }),
                });
            }
            if (req.clientRequestId) {
                run.deliveredSecretsByClientId.set(req.clientRequestId, waitResult.delivered);
            }
            return finishWithPostHook({
                output: JSON.stringify({ status: 'saved', ...waitResult.delivered }),
            });
        }

        if (call.name === 'exit_plan_mode') {
            if (opts?.allowBackground === false || run.mode !== 'plan') {
                return finishWithPostHook({
                    output: 'Error: exit_plan_mode is only available in Plan mode on the root thread.',
                    isError: true,
                });
            }
            const rawPlan = typeof call.arguments.plan === 'string'
                ? call.arguments.plan
                : typeof call.arguments.planContent === 'string'
                    ? call.arguments.planContent
                    : '';
            const markdown = rawPlan.trim();
            if (!markdown) {
                return finishWithPostHook({
                    output: 'Missing required argument: plan (provide the complete Markdown plan).',
                    isError: true,
                });
            }
            run.proposedPlan = { markdown };
            this.emitThreadState(run.projectId, run.snapshot, run);
            return finishWithPostHook({
                output: 'The plan card has been published to the user for review. Stop here and wait for user approval or feedback in a later turn.',
            });
        }

        if (SESSION_TOOLS.has(call.name)) {
            const res = await executeSessionTool(call.name, call.arguments, run.childRunner, call.id, signal);
            return finishWithPostHook(res);
        }

        if (call.name === 'skill') {
            const res = this.ecosystem
                ? this.ecosystem.executeSkillTool(call.arguments, effectiveWorkspace, run.disabledSkills)
                : { output: 'Skills manager is unavailable.', isError: true };
            return finishWithPostHook(res);
        }

        if (call.name.startsWith(EXTERNAL_PREFIX)) {
            if (run.mode === 'plan') {
                return finishWithPostHook({
                    output: 'External MCP tools are blocked in Plan mode because read-only guarantees cannot be enforced.',
                    isError: true,
                });
            }
            if (!run.mcpCall) {
                return finishWithPostHook({ output: 'MCP tool binding is unavailable.', isError: true });
            }
            run.mutatingToolStarted = true;
            const res = await run.mcpCall(call.name, call.arguments, signal);
            return finishWithPostHook({
                output: res.text,
                ...(res.images.length ? { images: res.images } : {}),
                ...(res.isError ? { isError: true } : {}),
            });
        }

        const readTracker = this.readTrackerFor(run.snapshot.sessionId);

        if (call.name === 'link_pull_request' || call.name === 'list_pull_requests') {
            if (!this.prManager) {
                return finishWithPostHook({ output: 'Pull request manager is not available.', isError: true });
            }
            try {
                if (call.name === 'list_pull_requests') {
                    const view = await this.prManager.list(project.id, run.snapshot.sessionId);
                    return finishWithPostHook({ output: JSON.stringify(view, null, 2) });
                }
                const url = String(call.arguments.url ?? '').trim();
                const watch = call.arguments.watch === true;
                const canonicalUrl = pullRequestTarget(url).url;
                const view = await this.prManager.link(project.id, run.snapshot.sessionId, url, {
                    source: 'agent',
                    watch,
                    cwd: effectiveWorkspace,
                });
                const matched = view.links.find((l) => l.url === canonicalUrl) ?? view.links[0] ?? view;
                return finishWithPostHook({ output: JSON.stringify(matched, null, 2) });
            } catch (err) {
                return finishWithPostHook({ output: err instanceof Error ? err.message : String(err), isError: true });
            }
        }

        if (call.name.startsWith('browser_')) {
            if (!this.browserBroker) {
                return finishWithPostHook({ output: 'Shared browser host is not available in this headless service.', isError: true });
            }
            const actionMap: Record<string, BrowserCommandInput['action']> = {
                browser_status: 'status',
                browser_open: 'open',
                browser_snapshot: 'snapshot',
                browser_screenshot: 'screenshot',
                browser_wait_for: 'waitFor',
                browser_click: 'click',
                browser_fill: 'fill',
                browser_press: 'press',
                browser_scroll: 'scroll',
                browser_resize: 'resize',
                browser_evaluate: 'evaluate',
                browser_close: 'close',
            };
            const action = actionMap[call.name];
            if (!action) {
                return finishWithPostHook({ output: `Unknown browser tool: ${call.name}`, isError: true });
            }
            const cmd: BrowserCommandInput = {
                action,
                scope: { projectId: run.projectId, sessionId: run.snapshot.sessionId },
                ...(typeof call.arguments.url === 'string' ? { url: call.arguments.url } : {}),
                ...(typeof call.arguments.width === 'number' ? { width: Math.round(call.arguments.width) } : {}),
                ...(typeof call.arguments.height === 'number' ? { height: Math.round(call.arguments.height) } : {}),
                ...(typeof call.arguments.x === 'number' ? { x: call.arguments.x } : {}),
                ...(typeof call.arguments.y === 'number' ? { y: call.arguments.y } : {}),
                ...(typeof call.arguments.locator === 'string' ? { locator: call.arguments.locator } : {}),
                ...(typeof call.arguments.text === 'string' ? { text: call.arguments.text } : {}),
                ...(typeof call.arguments.url_includes === 'string' ? { urlIncludes: call.arguments.url_includes } : {}),
                ...(typeof call.arguments.timeout_ms === 'number' ? { timeoutMs: Math.max(100, Math.min(30_000, Math.round(call.arguments.timeout_ms))) } : {}),
                ...(typeof call.arguments.key === 'string' ? { key: call.arguments.key } : {}),
                ...(typeof call.arguments.deltaX === 'number' ? { deltaX: call.arguments.deltaX } : {}),
                ...(typeof call.arguments.deltaY === 'number' ? { deltaY: call.arguments.deltaY } : {}),
                ...(typeof call.arguments.expression === 'string' ? { expression: call.arguments.expression } : {}),
            };
            const res = await this.browserBroker(cmd, isOfflineMode(), signal);
            if (res.error) {
                return finishWithPostHook({ output: `Browser error: ${res.error}`, isError: true });
            }
            if (action === 'snapshot') {
                return finishWithPostHook({ output: res.snapshotText || JSON.stringify(res.state, null, 2) });
            }
            if (action === 'evaluate') {
                return finishWithPostHook({ output: res.evalResult ?? '(undefined)' });
            }
            if (action === 'screenshot' && res.frame) {
                return finishWithPostHook({
                    output: `Captured browser screenshot (${res.frame.width}x${res.frame.height}) of ${res.state.url}`,
                    images: [{ mimeType: res.frame.mime, dataBase64: res.frame.dataBase64 }],
                });
            }
            return finishWithPostHook({ output: JSON.stringify(res.state, null, 2) });
        }

        if (isEditToolName(call.name)) {
            let entry = run.preparedEdits.get(call.id);
            run.preparedEdits.delete(call.id);
            if (entry && pathIdentity(entry.workspace) !== pathIdentity(effectiveWorkspace)) {
                entry = undefined;
            }
            if (!entry) {
                try {
                    const prepared = await prepareFileMutation(effectiveWorkspace, this.directory, call.name, call.arguments, readTracker);
                    const editId = randomUUID();
                    entry = { editId, prepared, workspace: effectiveWorkspace };
                    run.edits.push({
                        id: editId,
                        state: 'approved',
                        diff: prepared.diff,
                        toolName: call.name,
                        ...(prepared.created ? { created: true } : {}),
                    });
                } catch (err) {
                    return finishWithPostHook({ output: err instanceof Error ? err.message : String(err), isError: true });
                }
            }

            const { editId, prepared } = entry;
            const editIdx = run.edits.findIndex((e) => e.id === editId);
            const canonicalCheckout = resolvedPath(effectiveWorkspace);
            let fileReplaced = false;
            try {
                // Persist an in-progress `'pending'` recovery receipt (with checkpoint blob IDs +
                // canonical checkout) BEFORE replacing the file on disk, then promote it to `'applied'`
                // after the rename succeeds so a crash on either side of rename can be reconciled
                // accurately against the file on disk.
                const committed = await commitFileMutation(
                    effectiveWorkspace,
                    run.checkpointDir,
                    prepared,
                    readTracker,
                    signal,
                    async (checkpoint) => {
                        run.checkpoints[editId] = { ...checkpoint, workspace: canonicalCheckout };
                        if (editIdx !== -1) run.edits[editIdx] = { ...run.edits[editIdx], state: 'pending' };
                        await this.persistRunCheckpoint(store, run);
                    },
                );
                fileReplaced = true;
                run.checkpoints[editId] = { ...committed.checkpoint, workspace: canonicalCheckout };
                if (editIdx !== -1) run.edits[editIdx] = { ...run.edits[editIdx], state: 'applied' };
                await this.persistRunCheckpoint(store, run);
                this.emitThreadState(run.projectId, run.snapshot, run);
                return finishWithPostHook({ output: committed.output });
            } catch (error) {
                if (fileReplaced) {
                    // File was already replaced and receipt was persisted before rename.
                    this.emitThreadState(run.projectId, run.snapshot, run);
                    return finishWithPostHook({ output: prepared.summary });
                }
                const state: EditReceipt['state'] = signal.aborted
                    ? 'interrupted'
                    : error instanceof EditConflict ? 'conflict' : 'failed';
                delete run.checkpoints[editId];
                if (editIdx !== -1) run.edits[editIdx] = { ...run.edits[editIdx], state };
                await this.persistRunCheckpoint(store, run).catch(() => undefined);
                this.emitThreadState(run.projectId, run.snapshot, run);
                const output = state === 'conflict'
                    ? 'The file changed after review. Request a fresh review.'
                    : state === 'failed'
                        ? 'Could not save the private Git checkpoint or replace the file.'
                        : 'The edit was interrupted.';
                return finishWithPostHook({ output, isError: true });
            }
        }

        if (PROXY_ALL_TOOLS.has(call.name)) {
            const useOpenCodeCli = run.engineId === 'opencode';
            const currentIsOpenCode = isOpenCodeFreeModel({
                engineId: run.engineId, model: run.commandContext.model, endpoint: run.commandContext.endpoint,
            });
            const model = currentIsOpenCode ? run.commandContext.model : 'big-pickle';
            const key = openCodeReputationKey(model, useOpenCodeCli);
            const mihomo = getMihomoManager();
            try {
                if (call.name === 'proxy_status') {
                    const st = mihomo?.getStatus();
                    const netCfg = getActiveNetworkConfig();
                    const threadRoute = applyProxyModeRouteFallback(
                        run.proxyRoute ?? this.cachedThreadMeta(project.id, run.snapshot.sessionId)?.proxyRoute ?? 'inherit',
                        netCfg.proxyMode,
                    );
                    if (!st) {
                        return finishWithPostHook({
                            output: JSON.stringify({
                                mode: netCfg.proxyMode,
                                offline: netCfg.offline,
                                coreState: 'stopped',
                                threadRoute,
                            }, null, 2),
                        });
                    }
                    const enabledNodes = st.nodes.filter((n) => n.enabled).map(n => ({
                        opencodeStatus: n.opencodeModels?.[key]?.status ?? 'unknown',
                    }));
                    const cleanCount = enabledNodes.filter((n) => n.opencodeStatus === 'clean').length;
                    const limitedCount = enabledNodes.filter((n) => n.opencodeStatus === 'rate_limited').length;
                    const deadCount = enabledNodes.filter((n) => n.opencodeStatus === 'dead').length;
                    return finishWithPostHook({
                        output: JSON.stringify({
                            coreState: st.coreState,
                            coreVersion: st.coreVersion,
                            mode: st.mode,
                            offline: st.offline,
                            pendingReload: st.pendingReload,
                            threadRoute,
                            activeNodeId: st.activeNodeId,
                            activeNodeName: st.activeNodeName,
                            opencodeNodeId: st.opencodeNodeId,
                            opencodeNodeName: st.opencodeNodeName,
                            iranDirectBypass: st.builtinConfig.iranDirectBypass,
                            opencodeSmartRotation: st.builtinConfig.opencodeSmartRotation,
                            geoBlockAutoRotation: st.builtinConfig.geoBlockAutoRotation,
                            subsystemDefaults: st.subsystemDefaults,
                            subscriptionsCount: st.subscriptions.length,
                            nodesTotal: st.nodes.length,
                            nodesEnabled: enabledNodes.length,
                            opencodeSummary: { clean: cleanCount, rateLimited: limitedCount, dead: deadCount },
                            hunt: st.hunt,
                        }, null, 2),
                    });
                }

                if (call.name === 'proxy_list_nodes') {
                    const st = mihomo?.getStatus();
                    if (!st) return finishWithPostHook({ output: 'Built-in proxy engine is not initialized.', isError: true });
                    const queryFilter = typeof argsString(call.arguments.filter) === 'string'
                        ? argsString(call.arguments.filter)!.trim().toLowerCase()
                        : '';
                    const onlyCleanOpenCode = call.arguments.only_clean_opencode === true;
                    const regionFilter = typeof argsString(call.arguments.region) === 'string' ? argsString(call.arguments.region)!.toUpperCase() : '';
                    const protoFilter = typeof argsString(call.arguments.protocol) === 'string' ? argsString(call.arguments.protocol)!.toLowerCase() : '';
                    const statusFilter = typeof argsString(call.arguments.status) === 'string' ? argsString(call.arguments.status)!.toLowerCase() : 'all';
                    const limit = Math.max(1, Math.min(200, Math.floor(Number(call.arguments.limit) || 50)));
                    const now = Date.now();
                    const filtered = st.nodes
                        .filter((n) => n.enabled)
                        .map(n => ({ ...n, opencodeStatus: n.opencodeModels?.[key]?.status ?? 'unknown',
                            cooldownUntil: n.opencodeModels?.[key]?.cooldownUntil ?? null }))
                        .filter((n) => !queryFilter || `${n.name} ${n.region} ${n.protocol}`.toLowerCase().includes(queryFilter))
                        .filter((n) => !onlyCleanOpenCode || n.opencodeStatus === 'clean')
                        .filter((n) => !regionFilter || n.region.toUpperCase() === regionFilter)
                        .filter((n) => !protoFilter || n.protocol.toLowerCase() === protoFilter)
                        .filter((n) => statusFilter === 'all' || n.opencodeStatus === statusFilter)
                        .slice(0, limit)
                        .map((n) => ({
                            id: n.id,
                            route: `node:${n.id}`,
                            name: n.name,
                            protocol: n.protocol,
                            region: n.region || undefined,
                            serverMasked: n.serverMasked,
                            latencyMs: n.latencyMs,
                            opencodeStatus: n.opencodeStatus,
                            cooldownRemainingSec: n.cooldownUntil && n.cooldownUntil > now
                                ? Math.ceil((n.cooldownUntil - now) / 1000)
                                : 0,
                        }));
                    return finishWithPostHook({ output: JSON.stringify({ count: filtered.length, nodes: filtered }, null, 2) });
                }

                if (call.name === 'proxy_test') {
                    if (!mihomo) return finishWithPostHook({ output: 'Built-in proxy engine is not initialized.', isError: true });
                    const target = call.arguments.target === 'opencode' ? 'opencode' : 'general';
                    const nodeIds = Array.isArray(call.arguments.node_ids)
                        ? call.arguments.node_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
                        : undefined;
                    const st = await mihomo.testNodes({ nodeIds, target, model, useOpenCodeCli, signal });
                    const summary = st.nodes
                        .filter((n) => st.probes?.some(probe => probe.id === n.id))
                        .sort((a, b) => (a.latencyMs ?? 99_999) - (b.latencyMs ?? 99_999))
                        .map((n) => ({ id: n.id, name: n.name, region: n.region, latencyMs: n.latencyMs, opencodeStatus: n.opencodeModels?.[key]?.status ?? 'unknown' }));
                    return finishWithPostHook({ output: JSON.stringify({ target, tested: st.probes?.length ?? 0, results: summary, probes: st.probes ?? [] }, null, 2) });
                }

                if (call.name === 'proxy_set_thread_route') {
                    const parsed = proxyRouteSpecSchema.safeParse(call.arguments.route);
                    if (!parsed.success) {
                        return finishWithPostHook({ output: 'Invalid route. Use inherit, auto, direct, proxy, fastest, opencode-smart, or node:<id>.', isError: true });
                    }
                    if (run.engineId === 'claude' && isClaudeAutoSwitchRoute(parsed.data)) {
                        return finishWithPostHook({
                            output: 'Auto-switching proxy presets are disabled for Claude Code. Keep Direct (static IP) or a single dedicated static node to avoid account bans.',
                            isError: true,
                        });
                    }
                    await this.setThreadProxyRoute(project, run.snapshot.sessionId, parsed.data);
                    return finishWithPostHook({
                        output: JSON.stringify({ ok: true, sessionId: run.snapshot.sessionId, threadRoute: parsed.data }, null, 2),
                    });
                }

                if (call.name === 'proxy_find_working_node') {
                    if (!mihomo) return finishWithPostHook({ output: 'Built-in proxy engine is not initialized.', isError: true });
                    if (run.engineId === 'claude' && call.arguments.bind_to_thread === true) {
                        return finishWithPostHook({
                            output: 'Automatic proxy hunting/switching is disabled for Claude Code threads. Use a static IP (Direct) or one dedicated static node to avoid account bans.',
                            isError: true,
                        });
                    }
                    const target = call.arguments.target === 'geo'
                        ? 'geo'
                        : call.arguments.target === 'general'
                            ? 'general'
                            : 'opencode';
                    const targetUrl = typeof call.arguments.target_url === 'string' ? call.arguments.target_url.trim() : undefined;
                    const outcome = await mihomo.huntWorkingNode({
                        target,
                        reason: 'manual',
                        endpoint: target === 'opencode'
                            ? (currentIsOpenCode && !useOpenCodeCli ? run.commandContext.endpoint : undefined)
                            : targetUrl || run.commandContext.endpoint,
                        model, useOpenCodeCli,
                        ...(target === 'opencode' && currentIsOpenCode && !useOpenCodeCli
                            ? { apiKey: run.commandContext.key, apiStyle: run.commandContext.apiStyle } : {}),
                        sessionId: run.snapshot.sessionId,
                        threadId: run.snapshot.sessionId,
                        applyToGroup: false,
                        signal,
                    });
                    if (outcome.found && outcome.nodeId && call.arguments.bind_to_thread === true) {
                        await this.setThreadProxyRoute(project, run.snapshot.sessionId, outcome.nodeId === 'DIRECT' ? 'direct' : `node:${outcome.nodeId}`);
                    }
                    return finishWithPostHook({ output: JSON.stringify(outcome, null, 2), isError: !outcome.found });
                }

                if (call.name === 'proxy_set_subsystem_route') {
                    if (!mihomo) return finishWithPostHook({ output: 'Built-in proxy engine is not initialized.', isError: true });
                    const subParsed = proxySubsystemSchema.safeParse(call.arguments.subsystem);
                    const routeParsed = proxyRouteSpecSchema.safeParse(call.arguments.route);
                    if (!subParsed.success || !routeParsed.success) {
                        return finishWithPostHook({ output: 'Provide a valid subsystem (threads, downloads, browser, terminal, git) and route.', isError: true });
                    }
                    const st = await mihomo.setSubsystemRoute(subParsed.data, routeParsed.data);
                    return finishWithPostHook({
                        output: JSON.stringify({ ok: true, subsystem: subParsed.data, route: routeParsed.data, subsystemDefaults: st.subsystemDefaults }, null, 2),
                    });
                }

                if (DOWNLOAD_TOOLS.has(call.name)) {
                    const manager = this.downloadManager;
                    if (!manager) {
                        return finishWithPostHook({ output: 'Download manager is not available.', isError: true });
                    }
                    const owner = { projectId: project.id, sessionId: run.snapshot.sessionId };
                    const waitForDownload = async (id: string, initial?: DesktopDownloadView) => {
                        let download: DesktopDownloadView | undefined;
                        try {
                            download = await this.waitForWork(run, call.id, signal, waitSignal => manager.wait(id, owner, waitSignal));
                        } catch (error) {
                            signal.throwIfAborted();
                            if (!(error instanceof Error) || error.name !== 'AbortError') throw error;
                            return { output: JSON.stringify({ id, path: initial?.path, status: 'wait_interrupted', message: 'The download continues in the background.' }) };
                        }
                        if (!download) return { output: 'No download with that ID belongs to this thread.', isError: true };
                        const { path, status, route, effectiveRoute, effectiveNodeName, error, httpStatus } = download;
                        return {
                            output: JSON.stringify({ id, path, status, route, effectiveRoute, effectiveNodeName, error, httpStatus }, null, 2),
                            isError: status !== 'completed',
                        };
                    };
                    if (call.name === 'wait_for_download') {
                        const id = argsString(call.arguments.id);
                        return finishWithPostHook(id ? await waitForDownload(id) : { output: 'Provide a download ID.', isError: true });
                    }
                    const url = typeof call.arguments.url === 'string' ? call.arguments.url.trim() : '';
                    if (!url) return finishWithPostHook({ output: 'A valid http(s) url is required.', isError: true });
                    const rawRoute = typeof call.arguments.route === 'string' && call.arguments.route.trim()
                        ? call.arguments.route.trim()
                        : 'inherit';
                    const routeParsed = proxyRouteSpecSchema.safeParse(rawRoute);
                    if (!routeParsed.success) {
                        return finishWithPostHook({ output: `Invalid download route '${rawRoute}'.`, isError: true });
                    }
                    const filename = typeof call.arguments.filename === 'string' && call.arguments.filename.trim()
                        ? call.arguments.filename.trim()
                        : undefined;
                    let sha256: string | undefined;
                    if (call.arguments.sha256 !== undefined && call.arguments.sha256 !== '') {
                        const rawHash = typeof call.arguments.sha256 === 'string' ? call.arguments.sha256.trim() : '';
                        if (!/^[a-fA-F0-9]{64}$/.test(rawHash)) {
                            return finishWithPostHook({
                                output: 'Error: "sha256" must be a 64-character hexadecimal SHA-256 digest.',
                                isError: true,
                            });
                        }
                        sha256 = rawHash.toLowerCase();
                    }
                    const created = await manager.start(
                        { url, filename, route: routeParsed.data, sha256, projectId: project.id },
                        effectiveWorkspace,
                        owner,
                    );
                    const step = run.steps.find(item => item.callId === call.id);
                    if (step) {
                        step.downloadId = created.id;
                        this.emitThreadState(run.projectId, run.snapshot, run);
                    }
                    if (call.arguments.background !== true) return finishWithPostHook(await waitForDownload(created.id, created));
                    return finishWithPostHook({
                        output: JSON.stringify({
                            started: true,
                            id: created.id,
                            path: created.path,
                            route: created.route,
                            status: created.status,
                        }, null, 2),
                    });
                }
            } catch (err) {
                return finishWithPostHook({ output: err instanceof Error ? err.message : String(err), isError: true });
            }
        }

        const nonEditResult = await executeNonEditTool(call.name, call.arguments, {
            workspaceRoot: effectiveWorkspace,
            appData: this.directory,
            sessionId: run.snapshot.sessionId,
            callId: call.id,
            readTracker,
            threadProxyRoute: run.proxyRoute ?? this.cachedThreadMeta(project.id, run.snapshot.sessionId)?.proxyRoute ?? 'inherit',
            allowBackground: opts?.allowBackground ?? true,
            waitForBackground: wait => this.waitForWork(run, call.id, signal, wait),
            onFileRead: (rel) => {
                if (run.filesRead.size < 64 && !run.filesRead.has(rel)) {
                    run.filesRead.add(rel);
                    this.emitThreadState(run.projectId, run.snapshot, run);
                }
            },
            onOutput,
            signal,
        });
        return finishWithPostHook(nonEditResult);
    }

    private async run(
        project: ProjectedProject,
        store: LocalSessionStore,
        run: ActiveTurn,
        command: Send & { mode: TurnMode },
        userText: string,
        key?: string,
    ): Promise<void> {
        const { snapshot, abort } = run;
        const watchdog = new AbortController();
        const signal = AbortSignal.any([abort.signal, watchdog.signal]);
        let activeBudget = HARD_CAP_MS;
        let activeSince = performance.now();
        let activeTimer: ReturnType<typeof setTimeout> | undefined;
        run.setWorkWatchdogPaused = (paused) => {
            if (paused && activeTimer !== undefined) {
                clearTimeout(activeTimer);
                activeTimer = undefined;
                activeBudget -= performance.now() - activeSince;
            } else if (!paused && activeTimer === undefined && !signal.aborted) {
                activeSince = performance.now();
                activeTimer = setTimeout(() => watchdog.abort(new DOMException('The turn timed out.', 'TimeoutError')), Math.max(0, activeBudget));
                activeTimer.unref();
            }
        };
        run.setWorkWatchdogPaused(false);
        const image = command.image;
        const historyPrompt = image
            ? `${userText}\n\n[Image attached to this turn: ${JSON.stringify(image.name)}. Image bytes are unavailable in history.]`.trim()
            : userText;
        const rows: LocalSessionSnapshot['localHistory'] = [{ role: 'user', content: historyPrompt }];
        let status: MessageStatus = 'complete';
        let summary = snapshot.summary;
        let replayUserTurns = snapshot.replayUserTurns;
        let persistContentCap: number | undefined;
        let partialNativeRows: LocalSessionSnapshot['localHistory'] = [];
        let partialNativeTailText = '';
        let partialNativeReplayUserTurns: number | null | undefined;
        let cliTextSavedToHistory = 0;

        const steerFeed: LocalSteerFeed = {
            drain: () => {
                const steers: LocalSteerMessage[] = [];
                for (const [id, text] of run.childNotices) {
                    steers.push({ text, system: true });
                    run.deliveredChildNotices.add(id);
                }
                run.childNotices.clear();
                const remaining: QueuedTurnItem[] = [];
                for (const item of run.queued) {
                    if (item.mode === 'steer') {
                        steers.push({ text: item.text, steerId: item.id });
                    } else {
                        remaining.push(item);
                    }
                }
                if (steers.length > 0) {
                    run.queued = remaining;
                }
                return steers;
            },
            setInterrupt: (fn) => {
                run.interruptModelStream = fn;
            },
        };

        try {
            const engineCfg = this.getEngineConfig ? await this.getEngineConfig().catch(() => defaultEngineConfig) : defaultEngineConfig;
            const activeEngine = run.engineId;

            if (activeEngine !== 'xratu') {
                const cliId: CliEngineId = activeEngine;
                const binary = engineCfg.customPaths?.[cliId];
                const requestedModel = command.model && command.model !== 'default' && command.model !== cliId
                    ? command.model
                    : undefined;
                const cliModel = command.model === 'default' ? undefined : requestedModel ?? engineCfg.cliModels?.[cliId];
                // Preserve explicit `'default'` reset for warm persistent sessions (Claude & Antigravity)
                // so switching back to CLI/Account Default actually resets prior overrides.
                const persistentModel = command.model === 'default' && (cliId === 'antigravity' || cliId === 'claude')
                    ? 'default'
                    : cliModel;
                const persistentReasoning = cliId === 'antigravity'
                    ? (command.thinkingLevel ?? 'default')
                    : command.thinkingLevel;
                const disableProjectConfig = run.mode === 'plan'
                    || project.trustProjectHooks !== true
                    || project.trustProjectMcp !== true;
                const prefs = this.getDesktopPrefs ? await this.getDesktopPrefs().catch(() => defaultDesktopPrefs) : defaultDesktopPrefs;
                const disabledSkills = this.getDisabledSkills ? await this.getDisabledSkills().catch(() => []) : [];
                run.disabledSkills = disabledSkills;
                const activeSkillsContext = this.ecosystem
                    ? this.ecosystem.buildActivatedSkillsContext(command.prompt, run.workspace, disabledSkills)
                    : '';
                // Expose Xratu's desktop tools via a
                // per-turn authenticated loopback MCP bridge so CLI engines share workbench tools.
                const offline = isOfflineMode();
                const bridgeTools: LocalToolDefinition[] = [];
                bridgeTools.push(...desktopToolDefinitions(run.mode, offline).filter(tool =>
                    managedProcessTools.has(tool.name) || (!run.externalOrigin && tool.name === SECRET_REQUEST_TOOL_NAME)));
                const agentDefs = this.ecosystem?.discoverAgentDefinitions(run.workspace, new Set(Object.keys(TOOL_POLICY))) ?? [];
                if (agentDefs.length > 0) {
                    const slot = await this.ensureChildRunner(project, snapshot.sessionId, {
                        ...run.commandContext,
                        engineId: cliId,
                        model: cliModel ?? 'default',
                        workspace: run.workspace,
                        mode: run.mode,
                        parentRun: run,
                        store,
                        replyLanguage: prefs.replyLanguage,
                    });
                    run.childRunner = slot.runner;
                    bridgeTools.push(...sessionToolDefinitions(agentDefs));
                }
                const enabledSkills = this.ecosystem?.listEnabledSkillsForTurn(run.workspace, disabledSkills) ?? [];
                if (enabledSkills.length > 0) {
                    bridgeTools.push({
                        name: 'skill',
                        description: buildSkillToolDescription(enabledSkills),
                        inputSchema: buildSkillToolSchema(enabledSkills),
                        requiresApproval: false,
                    });
                }
                if (this.browserBroker && prefs.browserAgentAccess) {
                    for (const def of BROWSER_TOOL_DEFINITIONS) {
                        if (run.mode === 'plan' && BROWSER_MUTATING_TOOLS.has(def.name)) continue;
                        bridgeTools.push({
                            name: def.name,
                            description: def.description,
                            inputSchema: def.inputSchema,
                            requiresApproval: false,
                        });
                    }
                }
                if (this.prManager) {
                    for (const def of PR_TOOL_DEFINITIONS) {
                        if (run.mode === 'plan' && def.name === 'link_pull_request') continue;
                        bridgeTools.push({
                            name: def.name,
                            description: def.description,
                            inputSchema: def.inputSchema,
                            requiresApproval: false,
                        });
                    }
                }
                for (const def of PROXY_TOOL_DEFINITIONS) {
                    if (offline && def.name !== 'proxy_status' && def.name !== 'proxy_list_nodes') continue;
                    if (run.mode === 'plan' && !PROXY_READ_TOOLS.has(def.name)) continue;
                    if (DOWNLOAD_TOOLS.has(def.name) && !this.downloadManager) continue;
                    bridgeTools.push({
                        name: def.name,
                        description: def.description,
                        inputSchema: def.inputSchema,
                        requiresApproval: false,
                    });
                }

                // Wire Xratu's configured external MCP servers into CLI engines via the bridge
                // so Claude Code, Codex, OpenCode, and Antigravity inherit Xratu's proxy, secret
                // vault, trust policy, and approval controls.
                const bridgeToExternalName = new Map<string, string>();
                const externalMcpServerNames = new Set<string>();
                if (this.ecosystem) {
                    const mcpResult = await this.ecosystem.listMcpToolsForTurn(project).catch(() => null);
                    if (mcpResult && mcpResult.tools.length > 0) {
                        run.mcpTools = new Map(mcpResult.tools.map((t) => [t.name, t]));
                        run.mcpCall = mcpResult.bound.callTool;
                        const usedBridgeNames = new Set(bridgeTools.map((t) => t.name));
                        for (const mt of mcpResult.tools) {
                            if (run.mode === 'plan') continue;
                            const shortName = mt.name.startsWith(EXTERNAL_PREFIX)
                                ? mt.name.slice(EXTERNAL_PREFIX.length)
                                : mt.name;
                            const bridgeName = shortName && !usedBridgeNames.has(shortName) ? shortName : mt.name;
                            usedBridgeNames.add(bridgeName);
                            bridgeToExternalName.set(bridgeName, mt.name);
                            externalMcpServerNames.add(mt.serverName);
                            bridgeTools.push({
                                name: bridgeName,
                                description: mt.description
                                    ? `[MCP: ${mt.serverName}] ${mt.description}`
                                    : `External MCP tool "${mt.originalName}" on server "${mt.serverName}".`,
                                inputSchema: mt.inputSchema,
                                requiresApproval: run.mode !== 'full' && !mt.autoApprove,
                            });
                        }
                    }
                }

                const cliTurnCtx = this.ecosystem
                    ? await this.ecosystem.buildTurnContext(run.workspace, [], run.projectId).catch(() => ({
                        globalInstructions: '',
                        rulesContext: '',
                        legacyMemoryContext: '',
                    }))
                    : { globalInstructions: '', rulesContext: '', legacyMemoryContext: '' };
                const replyLanguage = this.resolveReplyLanguage(prefs.replyLanguage);
                const cliExtraContext = buildCliEngineExtraContext({
                    replyLanguage,
                    farsiSkill: this.loadFarsiSkill(replyLanguage, run.workspace, disabledSkills, command.prompt),
                    globalInstructions: cliTurnCtx.globalInstructions,
                    ...(cliTurnCtx.legacyMemoryContext ? { legacyMemoryContext: cliTurnCtx.legacyMemoryContext } : {}),
                    activeSkillsContext,
                    bridgedToolNames: bridgeTools.map((t) => t.name),
                    externalMcpServers: [...externalMcpServerNames],
                });
                // Native CLI slash commands (e.g. `/review`, `/pr-comments`, `/compact`)
                // MUST remain at byte 0 of the prompt so the CLI's own slash parser triggers.
                const isLeadingNativeSlash = /^\/[^\s/\\]+(?:\s|$)/.test(userText.trimStart());
                const cliPrompt = !isLeadingNativeSlash && run.handoffContext
                    ? withInlineHandoffContext(run.handoffContext, userText)
                    : userText;

                // Write attached image to a private temporary file for CLIs that support image flags.
                let tempImagePath: string | undefined;
                if (image) {
                    const mime: string = image.mime_type;
                    const ext = mime === 'image/png'
                        ? '.png'
                        : mime === 'image/webp'
                            ? '.webp'
                            : mime === 'image/gif'
                                ? '.gif'
                                : '.jpg';
                    const tmpDir = path.join(os.tmpdir(), 'xratu-cli-attachments');
                    await mkdir(tmpDir, { recursive: true, mode: 0o700 });
                    tempImagePath = path.join(tmpDir, `${randomUUID()}${ext}`);
                    await writeFile(tempImagePath, Buffer.from(image.dataBase64, 'base64'), { mode: 0o600 });
                }

                const bridgeKey = `${project.id}:${snapshot.sessionId}`;
                let mcpBridge: Awaited<ReturnType<typeof startCliMcpBridge>> | undefined;
                let cliAttemptSignal: AbortSignal | undefined;
                let cliBridgeCalls = 0;
                let tempMcpConfigPath: string | undefined;
                let codexConfigOverrides: string[] | undefined;
                let openCodeMcpEnv: Record<string, string> | undefined;
                if (bridgeTools.length > 0) {
                    const executeBridgeTool = async (name: string, args: Record<string, unknown>, requestSignal: AbortSignal) => {
                        const cliSignal = cliAttemptSignal;
                        if (!cliSignal || cliSignal.aborted) throw new Error('The CLI attempt has ended.');
                        const attemptSignal = AbortSignal.any([cliSignal, requestSignal]);
                        cliBridgeCalls++;
                        const resolvedName = bridgeToExternalName.get(name) ?? name;
                        const id = `bridge-${randomUUID()}`;
                        const argsJson = JSON.stringify(args);
                        const stepArgsJson = isSecretRequestToolName(resolvedName)
                            ? JSON.stringify(sanitizeSecretRequestArgs(args))
                            : argsJson;
                        const call = { id, name: resolvedName, arguments: args, argumentsJson: argsJson };
                        const step: ThreadStep | undefined = recordsToolInBridge(resolvedName) ? {
                            id, kind: 'toolCall', callId: id, tool: resolvedName, text: stepArgsJson.slice(0, outputLimit), startedAt: Date.now(),
                        } : undefined;
                        if (step) {
                            cliToolCallCount++;
                            this.closeOpenThinkingStep(run);
                            this.closeOpenTextStep(run);
                            this.flushDeltas(run);
                            run.steps.push(step);
                            if (run.steps.length > 200) run.steps.shift();
                            this.emitThreadState(run.projectId, run.snapshot, run);
                        }
                        try {
                            let approval = true;
                            if (
                                resolvedName === 'download_file'
                                || managedProcessTools.has(resolvedName)
                                || resolvedName.startsWith(EXTERNAL_PREFIX)
                                || BROWSER_MUTATING_TOOLS.has(resolvedName)
                                || PROXY_MUTATING_TOOLS.has(resolvedName)
                            ) {
                                approval = (await this.requestBatchApproval(project, store, run, id, [call], attemptSignal))[id] === true;
                            }
                            const result = approval
                                ? await this.executeToolCall(project, store, run, call, chunk => this.pushToolOutputChunk(run, id, chunk), attemptSignal)
                                : { output: run.denialFeedback.get(`${id}:${id}`) || 'The user declined this tool call.', isError: true };
                            this.flushToolStreamRedactor(run, id);
                            if (step) {
                                step.result = isSecretRequestToolName(resolvedName)
                                    ? sanitizeSecretRequestStepResult(result.output, result.isError)
                                    : result.output.slice(0, stepResultLimit);
                                step.isError = result.isError || undefined;
                            }
                            return result;
                        } finally {
                            cliBridgeCalls--;
                            setImmediate(() => {
                                if (cliAttemptSignal === cliSignal) run.interruptModelStream?.();
                            });
                            if (step) {
                                step.endedAt = Date.now();
                                if (step.result === undefined) step.isError = true;
                                this.emitThreadState(run.projectId, run.snapshot, run);
                            }
                        }
                    };
                    let bridgeSlot = this.cliMcpBridges.get(bridgeKey);
                    if (bridgeSlot) {
                        bridgeSlot.bridge.update({ tools: bridgeTools, execute: executeBridgeTool });
                        mcpBridge = bridgeSlot.bridge;
                    } else {
                        const created = await startCliMcpBridge({
                            tools: bridgeTools,
                            execute: executeBridgeTool,
                        }).catch(() => undefined);
                        if (created) {
                            bridgeSlot = { bridge: created };
                            this.cliMcpBridges.set(bridgeKey, bridgeSlot);
                            mcpBridge = created;
                        }
                    }
                    if (mcpBridge) {
                        if (cliId === 'claude') {
                            if (bridgeSlot?.claudeConfigPath) {
                                tempMcpConfigPath = bridgeSlot.claudeConfigPath;
                            } else {
                                const cfgDir = path.join(os.tmpdir(), 'xratu-cli-mcp');
                                await mkdir(cfgDir, { recursive: true, mode: 0o700 });
                                tempMcpConfigPath = path.join(cfgDir, `mcp-${randomUUID()}.json`);
                                await writeFile(tempMcpConfigPath, JSON.stringify({
                                    mcpServers: {
                                        xratu: {
                                            type: 'http',
                                            url: mcpBridge.url,
                                            timeout: cliMcpToolTimeoutMs,
                                            headers: { Authorization: `Bearer ${mcpBridge.token}` },
                                        },
                                    },
                                }), { mode: 0o600 });
                                if (bridgeSlot) bridgeSlot.claudeConfigPath = tempMcpConfigPath;
                            }
                        } else if (cliId === 'codex') {
                            codexConfigOverrides = [
                                `mcp_servers.xratu.url=${JSON.stringify(mcpBridge.url)}`,
                                `mcp_servers.xratu.tool_timeout_sec=${cliMcpToolTimeoutMs / 1000}`,
                                `mcp_servers.xratu.http_headers.Authorization=${JSON.stringify(`Bearer ${mcpBridge.token}`)}`,
                            ];
                        } else if (cliId === 'opencode') {
                            let baseCfg: Record<string, unknown> = {};
                            try {
                                if (process.env.OPENCODE_CONFIG_CONTENT) {
                                    baseCfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) as Record<string, unknown>;
                                }
                            } catch { /* ignore malformed env */ }
                            const existingMcp = baseCfg.mcp && typeof baseCfg.mcp === 'object' ? baseCfg.mcp as Record<string, unknown> : {};
                            openCodeMcpEnv = {
                                OPENCODE_CONFIG_CONTENT: JSON.stringify({
                                    ...baseCfg,
                                    mcp: {
                                        ...existingMcp,
                                        xratu: {
                                            type: 'remote',
                                            url: mcpBridge.url,
                                            headers: { Authorization: `Bearer ${mcpBridge.token}` },
                                            timeout: cliMcpToolTimeoutMs,
                                        },
                                    },
                                }),
                            };
                        }
                    }
                }

                let cliErr = '';
                let cliAttempt = 0;
                // One chance per configured route, including Direct. Computed after
                // ensureCoreRunning() so a lazily unlocked vault is counted.
                let maxCliProxyRotations = 0;
                let maxCliProxyRotationsResolved = false;
                let lastRes: { exitCode: number | null; stderr: string } = { exitCode: 0, stderr: '' };
                const preCliGit = await getGitStatus(run.workspace, project.path, undefined, this.directory).catch(() => undefined);
                const CLI_SNAPSHOT_MAX_BYTES = 512 * 1024;
                const readTurnSnapshotText = async (relPath: string): Promise<{ text?: string; mtimeMs?: number }> => {
                    const abs = path.join(run.workspace, relPath);
                    const info = await stat(abs).catch(() => undefined);
                    if (!info || !info.isFile()) return { mtimeMs: info?.mtimeMs };
                    if (info.size > CLI_SNAPSHOT_MAX_BYTES) return { mtimeMs: info.mtimeMs };
                    const buf = await readFile(abs).catch(() => undefined);
                    if (!buf || buf.includes(0)) return { mtimeMs: info.mtimeMs };
                    return { text: buf.toString('utf8'), mtimeMs: info.mtimeMs };
                };
                const preCliFileStats = new Map<string, { added: number; removed: number; status: string; mtimeMs?: number; beforeText?: string }>();
                if (preCliGit?.summary.isRepo && preCliGit.files.length > 0) {
                    await Promise.all(preCliGit.files.slice(0, 80).map(async (f) => {
                        const snap = await readTurnSnapshotText(f.path);
                        preCliFileStats.set(f.path, {
                            added: f.added,
                            removed: f.removed,
                            status: f.status,
                            mtimeMs: snap.mtimeMs,
                            ...(snap.text !== undefined ? { beforeText: snap.text } : {}),
                        });
                    }));
                }
                const priorCodexRollout = cliId === 'codex' && run.nativeSessionId
                    ? await readCodexRolloutUsage(run.nativeSessionId).catch(() => undefined)
                    : undefined;
                let cliBillingUsage: { inputTokens: number; outputTokens: number; cachedTokens?: number; cacheWriteTokens?: number; costUsd?: number } | undefined;
                let sawContextUsage = false;
                let cliToolCallCount = 0;
                const syncCodexRolloutLive = () => {
                    if (cliId !== 'codex' || !run.nativeSessionId) return;
                    const sid = run.nativeSessionId;
                    void readCodexRolloutUsage(sid).then((rollout) => {
                        if (!rollout || this.active.get(snapshot.sessionId) !== run) return;
                        run.usage = {
                            inputTokens: rollout.lastInputTokens,
                            outputTokens: rollout.lastOutputTokens,
                            ...(rollout.lastCachedTokens ? { cachedTokens: rollout.lastCachedTokens } : {}),
                            ...(rollout.contextWindow ? { contextWindow: rollout.contextWindow } : {}),
                        };
                        sawContextUsage = true;
                        this.emitThreadState(run.projectId, run.snapshot, run);
                    }).catch(() => undefined);
                };
                let attemptPrompt = cliPrompt;
                let attemptImagePath = tempImagePath;
                let cliTextInHistory = 0;
                try {
                while (true) {
                    cliErr = '';
                    let lastRetryErr = '';
                    let abortedForQuotaRotate = false;
                    let abortedForSteer = false;
                    let nativeTurnStarted = false;
                    let nativeAttemptProgress = false;
                    const runningCliTools = new Set<string>();
                    let claudeStreamedText = '';
                    let claudeStreamedThinking = '';
                    const textLenBeforeAttempt = run.text.length;
                    const toolsBeforeAttempt = cliToolCallCount;
                    const isOpenCodeFreeCliTurn = cliId === 'opencode' && isOpenCodeFreeModel({
                        engineId: 'opencode',
                        model: cliModel,
                        opencodeFreeOnly: engineCfg.opencodeFreeOnly,
                    });
                    const builtinPre = normalizeBuiltinProxyConfig(getActiveNetworkConfig().builtin);
                    const savedRoute = run.proxyRoute ?? this.cachedThreadMeta(project.id, snapshot.sessionId)?.proxyRoute ?? 'inherit';
                    const netProxyMode = getActiveNetworkConfig().proxyMode;
                    const threadRoute = isOpenCodeFreeCliTurn && savedRoute === 'inherit' && netProxyMode === 'builtin'
                        ? builtinPre.opencodeFreeThreadRoute
                        : savedRoute;
                    const mihomoPre = isOpenCodeFreeCliTurn && isBuiltInProxyActive() ? getMihomoManager() : undefined;
                    signal.throwIfAborted();
                    const configuredRoute = threadRoute === 'inherit' ? builtinPre.foreignThreadRoute : threadRoute;
                    const manager = getMihomoManager();
                    if (getActiveNetworkConfig().proxyMode === 'builtin' && configuredRoute !== 'direct'
                        && !(cliId === 'claude' && threadRoute === 'inherit')) {
                        if (!manager || !await manager.ensureCoreRunning()) throw new Error('The selected built-in proxy route could not start');
                    }
                    if (!maxCliProxyRotationsResolved) {
                        maxCliProxyRotations = manager?.getStatus().nodes.filter(node => node.enabled).length ?? 0;
                        maxCliProxyRotationsResolved = true;
                    }
                    signal.throwIfAborted();
                    const cliEnv: NodeJS.ProcessEnv = {
                        ...buildProxyEnvForSubprocess(threadRoute, process.env, {
                            subsystem: 'threads',
                            isOpenCodeCli: isOpenCodeFreeCliTurn,
                            isClaudeCli: cliId === 'claude',
                        }),
                        ...(openCodeMcpEnv ?? {}),
                        ...(cliId === 'claude' && mcpBridge ? { CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0' } : {}),
                    };
                    const attemptStartedAt = Date.now();
                    const usedSmartRoute = Boolean(cliEnv.HTTPS_PROXY && cliEnv.HTTPS_PROXY === mihomoPre?.getMuxProxyUrl('opencode'));
                    const attempted = resolveOpenCodeCliAttemptedNode(mihomoPre, threadRoute, usedSmartRoute);
                    const attemptedNodeId = attempted.nodeId;
                    const attemptedNodeName = attempted.nodeName;
                    const attemptAbort = new AbortController();
                    cliAttemptSignal = attemptAbort.signal;
                    const forwardOuterAbort = () => attemptAbort.abort();
                    signal.addEventListener('abort', forwardOuterAbort, { once: true });
                    if (signal.aborted) forwardOuterAbort();
                    const interruptForSteer = () => {
                        if (!nativeTurnStarted || !run.nativeSessionId || runningCliTools.size || cliBridgeCalls || run.pendingApproval
                            || attemptAbort.signal.aborted || !run.queued.some(item => item.mode === 'steer')) return;
                        abortedForSteer = true;
                        attemptAbort.abort();
                    };
                    run.interruptModelStream = interruptForSteer;
                    const handleCliEvent = (ev: import('../../packages/engine/src/engines/cliEngines').CliParsedEvent) => {
                        if (ev.type === 'text' || ev.type === 'thinking' || ev.type === 'toolCall' || ev.type === 'toolResult') {
                            nativeAttemptProgress = true;
                        }
                        if (ev.type === 'session') {
                            run.nativeSessionId = ev.nativeSessionId;
                            if (nativeTurnStarted) interruptForSteer();
                        } else if (ev.type === 'slashCommands') {
                            let set = this.liveCliSlashCommands.get(cliId);
                            if (!set) {
                                set = new Set<string>();
                                this.liveCliSlashCommands.set(cliId, set);
                            }
                            for (const cmdName of ev.commands) set.add(cmdName);
                        } else if (ev.type === 'promptSuggestion') {
                            const sug: PromptSuggestion = { runId: run.id, text: ev.text, engineId: cliId };
                            this.promptSuggestions.set(snapshot.sessionId, sug);
                            this.emit({
                                type: 'promptSuggestion',
                                projectId: run.projectId,
                                sessionId: snapshot.sessionId,
                                suggestion: sug,
                            });
                        } else if (ev.type === 'proposedPlan') {
                            run.proposedPlan = { markdown: ev.markdown };
                            this.emitThreadState(run.projectId, run.snapshot, run);
                        } else if (ev.type === 'goal') {
                            if (ev.status === 'cleared') {
                                this.threadGoals.delete(snapshot.sessionId);
                            } else if (ev.objective) {
                                this.threadGoals.set(snapshot.sessionId, {
                                    objective: ev.objective,
                                    status: ev.status,
                                    engineId: cliId,
                                });
                            }
                            this.emitThreadState(run.projectId, run.snapshot, run);
                        } else if (ev.type === 'thinking') {
                            const thinkOpts = ev.newBlock ? { newBlock: true } : undefined;
                            if (cliId === 'claude' && ev.fromDelta) {
                                claudeStreamedThinking += ev.text;
                                this.pushThinkingChunk(run, ev.text, thinkOpts);
                            } else if (cliId === 'claude' && claudeStreamedThinking) {
                                // Full assistant thinking block already streamed via thinking_delta chunks.
                                const needle = ev.text.trim();
                                if (!needle || !claudeStreamedThinking.includes(needle)) {
                                    this.pushThinkingChunk(run, ev.text, thinkOpts);
                                }
                                claudeStreamedThinking = '';
                            } else {
                                this.pushThinkingChunk(run, ev.text, thinkOpts);
                            }
                        } else if (ev.type === 'text') {
                            this.closeOpenThinkingStep(run);
                            if (ev.replace) {
                                if (!run.text.slice(cliTextInHistory).trim()) this.pushRunChunk(run, ev.text, { segment: true });
                            } else if (cliId === 'claude' && ev.fromDelta) {
                                claudeStreamedText += ev.text;
                                this.pushRunChunk(run, ev.text);
                            } else if (cliId === 'claude' && claudeStreamedText) {
                                // Full assistant text block already streamed via text_delta chunks.
                                const needle = ev.text.trim();
                                if (needle && !claudeStreamedText.trim().endsWith(needle) && !run.text.trim().endsWith(needle)) {
                                    this.pushRunChunk(run, ev.text, { segment: ev.segment ?? true });
                                }
                                claudeStreamedText = '';
                            } else {
                                this.pushRunChunk(run, ev.text, { segment: ev.segment });
                            }
                        } else if (ev.type === 'toolCall') {
                            const bridgedName = ev.tool.replace(/^(?:mcp__xratu__|xratu[:_])/, '');
                            const resolvedBridgedName = bridgeToExternalName.get(bridgedName) ?? bridgedName;
                            if (bridgedName === ev.tool || !bridgeTools.some(tool => tool.name === bridgedName)) {
                                runningCliTools.add(ev.id);
                            }
                            if (bridgedName !== ev.tool && recordsToolInBridge(resolvedBridgedName) && bridgeTools.some(tool => tool.name === bridgedName)) return;
                            claudeStreamedText = '';
                            claudeStreamedThinking = '';
                            this.closeOpenThinkingStep(run);
                            this.closeOpenTextStep(run);
                            this.flushDeltas(run);
                            cliToolCallCount++;
                            const existingStep = run.steps.find((s) => s.callId === ev.id);
                            const safeArgs = isSecretRequestToolName(ev.tool)
                                ? sanitizeSecretRequestArgs(ev.args)
                                : (ev.args ?? {});
                            const argsStr = JSON.stringify(safeArgs).slice(0, outputLimit);
                            if (existingStep) {
                                existingStep.tool = ev.tool;
                                if (argsStr && argsStr !== '{}') existingStep.text = argsStr;
                            } else {
                                run.steps.push({
                                    id: ev.id,
                                    kind: 'toolCall',
                                    tool: ev.tool,
                                    callId: ev.id,
                                    text: argsStr,
                                    startedAt: Date.now(),
                                });
                                if (run.steps.length > 200) run.steps.shift();
                            }
                            this.emitThreadState(run.projectId, run.snapshot, run);
                        } else if (ev.type === 'toolOutput') {
                            const step = run.steps.find((s) => s.callId === ev.id);
                            if (step) {
                                const safeOutput = this.secretRequests.redactStreamingCumulative(run.snapshot.sessionId, ev.output);
                                const nextLive = safeOutput.length > stepLiveOutputLimit
                                    ? safeOutput.slice(-stepLiveOutputLimit)
                                    : safeOutput;
                                if (nextLive !== step.live) {
                                    const delta = step.live && nextLive.startsWith(step.live)
                                        ? nextLive.slice(step.live.length)
                                        : undefined;
                                    step.live = nextLive;
                                    if (delta) {
                                        const prev = run.pendingToolDeltas.get(ev.id) ?? '';
                                        const merged = prev + delta;
                                        run.pendingToolDeltas.set(
                                            ev.id,
                                            merged.length > stepLiveOutputLimit ? merged.slice(-stepLiveOutputLimit) : merged,
                                        );
                                        this.scheduleFlush(run);
                                    } else {
                                        this.emitThreadState(run.projectId, run.snapshot, run);
                                    }
                                }
                            }
                        } else if (ev.type === 'toolResult') {
                            runningCliTools.delete(ev.id);
                            this.flushToolStreamRedactor(run, ev.id);
                            this.flushDeltas(run);
                            const step = run.steps.find((s) => s.callId === ev.id);
                            if (step) {
                                step.result = isSecretRequestToolName(step.tool)
                                    ? sanitizeSecretRequestStepResult(ev.output, ev.isError)
                                    : this.secretRequests.redactSessionOutput(run.snapshot.sessionId, ev.output).slice(0, stepResultLimit);
                                step.isError = ev.isError === true ? true : undefined;
                                step.endedAt = Date.now();
                                delete step.live;
                            }
                            if (ev.diff && !ev.isError && run.edits.length < 64) {
                                const relFile = path.isAbsolute(ev.diff.file)
                                    ? path.relative(run.workspace, ev.diff.file)
                                    : ev.diff.file;
                                const normalizedFile = relFile && !relFile.startsWith('..') ? relFile : ev.diff.file;
                                const existingIdx = run.edits.findIndex((e) => e.diff.file === normalizedFile);
                                const receipt: EditReceipt = {
                                    id: randomUUID(),
                                    state: 'applied',
                                    toolName: step?.tool || cliId,
                                    diff: {
                                        file: normalizedFile.slice(0, 4096),
                                        added: Math.min(50_000, Math.max(0, ev.diff.added)),
                                        removed: Math.min(50_000, Math.max(0, ev.diff.removed)),
                                        lines: ev.diff.lines.slice(0, 800),
                                    },
                                };
                                if (existingIdx >= 0) run.edits[existingIdx] = receipt;
                                else run.edits.push(receipt);
                            }
                            this.emitThreadState(run.projectId, run.snapshot, run);
                            if (!run.activeCliHandle) syncCodexRolloutLive();
                        } else if (ev.type === 'usage') {
                            if (ev.scope === 'billing') {
                                const mergedCostUsd = ev.costUsd ?? cliBillingUsage?.costUsd;
                                cliBillingUsage = {
                                    inputTokens: ev.inputTokens,
                                    outputTokens: ev.outputTokens,
                                    ...(ev.cachedTokens ? { cachedTokens: ev.cachedTokens } : {}),
                                    ...(ev.cacheWriteTokens ? { cacheWriteTokens: ev.cacheWriteTokens } : {}),
                                    ...(mergedCostUsd !== undefined ? { costUsd: mergedCostUsd } : {}),
                                };
                                if (run.usage) {
                                    // Antigravity ACP `usage_update` carries `{ used, size }` without
                                    // `cachedReadTokens` or `outputTokens`; carry per-turn cache/output
                                    // onto the live meter when missing without overwriting occupancy.
                                    const carryCached = cliId === 'antigravity'
                                        && !run.usage.cachedTokens
                                        && ev.cachedTokens
                                        && run.usage.inputTokens > 0
                                        ? (ev.inputTokens > run.usage.inputTokens
                                            ? Math.min(run.usage.inputTokens, Math.round((ev.cachedTokens / ev.inputTokens) * run.usage.inputTokens))
                                            : Math.min(ev.cachedTokens, run.usage.inputTokens))
                                        : undefined;
                                    const carryOutput = cliId === 'antigravity'
                                        && run.usage.outputTokens === 0
                                        && ev.outputTokens > 0
                                        ? ev.outputTokens
                                        : undefined;
                                    if (ev.contextWindow || (carryCached !== undefined && carryCached > 0) || carryOutput !== undefined) {
                                        run.usage = {
                                            ...run.usage,
                                            ...(ev.contextWindow ? { contextWindow: ev.contextWindow } : {}),
                                            ...(carryCached !== undefined && carryCached > 0 ? { cachedTokens: carryCached } : {}),
                                            ...(carryOutput !== undefined ? { outputTokens: carryOutput } : {}),
                                        };
                                        this.emitThreadState(run.projectId, run.snapshot, run);
                                    }
                                } else if (!sawContextUsage && cliId !== 'codex') {
                                    run.usage = {
                                        inputTokens: ev.inputTokens,
                                        outputTokens: ev.outputTokens,
                                        ...(ev.cachedTokens ? { cachedTokens: ev.cachedTokens } : {}),
                                        ...(ev.contextWindow ? { contextWindow: ev.contextWindow } : {}),
                                    };
                                    this.emitThreadState(run.projectId, run.snapshot, run);
                                }
                            } else {
                                sawContextUsage = true;
                                if (ev.inputTokens > 0 || ev.outputTokens > 0) {
                                    run.usage = {
                                        inputTokens: ev.inputTokens,
                                        outputTokens: ev.outputTokens,
                                        ...(ev.cachedTokens ? { cachedTokens: ev.cachedTokens } : {}),
                                        ...(ev.contextWindow ? { contextWindow: ev.contextWindow } : run.usage?.contextWindow ? { contextWindow: run.usage.contextWindow } : {}),
                                    };
                                }
                                if (ev.costUsd !== undefined) {
                                    cliBillingUsage = {
                                        inputTokens: cliBillingUsage?.inputTokens ?? 0,
                                        outputTokens: cliBillingUsage?.outputTokens ?? 0,
                                        ...(cliBillingUsage?.cachedTokens ? { cachedTokens: cliBillingUsage.cachedTokens } : {}),
                                        ...(cliBillingUsage?.cacheWriteTokens ? { cacheWriteTokens: cliBillingUsage.cacheWriteTokens } : {}),
                                        costUsd: ev.costUsd,
                                    };
                                }
                                if (cliId === 'opencode') {
                                    const nextCacheWrite = (cliBillingUsage?.cacheWriteTokens ?? 0) + (ev.cacheWriteTokens ?? 0);
                                    cliBillingUsage = {
                                        inputTokens: (cliBillingUsage?.inputTokens ?? 0) + ev.inputTokens,
                                        outputTokens: (cliBillingUsage?.outputTokens ?? 0) + ev.outputTokens,
                                        cachedTokens: (cliBillingUsage?.cachedTokens ?? 0) + (ev.cachedTokens ?? 0),
                                        ...(nextCacheWrite > 0 ? { cacheWriteTokens: nextCacheWrite } : {}),
                                        ...(cliBillingUsage?.costUsd !== undefined ? { costUsd: cliBillingUsage.costUsd } : {}),
                                    };
                                }
                                this.emitThreadState(run.projectId, run.snapshot, run);
                            }
                        } else if (ev.type === 'retry') {
                            lastRetryErr = ev.message;
                            // Interrupt OpenCode's long internal retry backoff immediately when a
                            // free model hits a quota limit or regional geo-block so we can rotate exit IP right away.
                            if (
                                !abortedForQuotaRotate
                                && isOpenCodeFreeCliTurn
                                && threadRoute === 'opencode-smart'
                                && cliAttempt < maxCliProxyRotations
                                && isBuiltInProxyActive()
                            ) {
                                const retryClassified = classifyOpenCodeCliRetryError(ev.message);
                                if (retryClassified.rotatable && (retryClassified.kind === 'rate_limited' || retryClassified.kind === 'geo_blocked' || retryClassified.kind === 'dead')) {
                                    cliErr = ev.message;
                                    abortedForQuotaRotate = true;
                                    attemptAbort.abort();
                                }
                            }
                        } else if (ev.type === 'error') {
                            cliErr = ev.message;
                        }
                        if (ev.type === 'turnStarted' || ev.type === 'text' || ev.type === 'thinking'
                            || ev.type === 'toolResult' || ev.type === 'retry') {
                            nativeTurnStarted = true;
                            if (!run.activeCliHandle) interruptForSteer();
                        }
                    };

                    const promptSuggestionsOn = engineCfg.promptSuggestionsEnabled !== false;
                    const effectiveFastMode = run.fastMode ?? (cliId === 'claude' ? engineCfg.fastMode?.claude : undefined);
                    const effectiveServiceTier = run.serviceTier ?? (cliId === 'codex' ? engineCfg.fastMode?.codex : undefined);
                    const persistentCallbacks = {
                        onEvent: handleCliEvent,
                        onApprovalRequest: (req: CliApprovalRequest) => this.requestCliApproval(project, run, cliId, req, attemptAbort.signal),
                        onQuestionRequest: (req: CliQuestionRequest) => this.requestUserQuestion(project, run, req, attemptAbort.signal),
                        onSteerRejected: (text: string) => {
                            if (abort.signal.aborted) return;
                            const id = randomUUID();
                            if (run.queued.length < 16) {
                                run.queued.unshift({ id, text, mode: 'queue', createdAt: Date.now() });
                                void this.persistQueuedItems(run.projectId, snapshot.sessionId, run.queued);
                                this.emitThreadState(run.projectId, run.snapshot, run);
                            }
                        },
                        onProposedPlan: (markdown: string) => {
                            run.proposedPlan = { markdown };
                            this.emitThreadState(run.projectId, run.snapshot, run);
                        },
                        onPromptSuggestion: (text: string) => {
                            if (!promptSuggestionsOn) return;
                            const sug: PromptSuggestion = { runId: run.id, text, engineId: cliId };
                            this.promptSuggestions.set(snapshot.sessionId, sug);
                            this.emit({
                                type: 'promptSuggestion',
                                projectId: run.projectId,
                                sessionId: snapshot.sessionId,
                                suggestion: sug,
                            });
                        },
                        onGoalUpdate: (goal: { objective: string; status: 'active' | 'paused' } | null) => {
                            if (!goal) this.threadGoals.delete(snapshot.sessionId);
                            else this.threadGoals.set(snapshot.sessionId, { ...goal, engineId: cliId });
                            this.emitThreadState(run.projectId, run.snapshot, run);
                        },
                        onSlashCommands: (cmds: Array<{ name: string }>) => {
                            let set = this.liveCliSlashCommands.get(cliId);
                            if (!set) {
                                set = new Set<string>();
                                this.liveCliSlashCommands.set(cliId, set);
                            }
                            for (const c of cmds) set.add(c.name);
                        },
                    };

                    try {
                        let persistentHandle: CliTurnHandle | null = null;
                        const resolvedEntry = await resolveCliEngineBinary(cliId, binary, this.directory);
                        const resolvedBin = resolvedEntry.binaryPath || binary || CLI_ENGINES.find((e) => e.id === cliId)?.defaultBinary || cliId;
                        if (cliId === 'codex' && run.codexNativeReview) {
                            persistentHandle = await this.cliSessions.getCodexClient(resolvedBin, cliEnv).startReview({
                                nativeSessionId: run.nativeSessionId,
                                cwd: run.workspace,
                                model: cliModel,
                                mcpBridge: mcpBridge
                                    ? { url: mcpBridge.url, token: mcpBridge.token, timeoutMs: cliMcpToolTimeoutMs, configPath: tempMcpConfigPath }
                                    : undefined,
                                target: run.codexNativeReview.target,
                                ref: run.codexNativeReview.ref,
                                instructions: run.codexNativeReview.instructions,
                                signal: attemptAbort.signal,
                            }, persistentCallbacks).catch(() => null);
                        } else {
                            persistentHandle = await this.cliSessions.tryStartPersistentTurn(
                                cliId,
                                snapshot.sessionId,
                                resolvedBin,
                                {
                                    prompt: attemptPrompt,
                                    cwd: run.workspace,
                                    mode: run.mode,
                                    model: persistentModel,
                                    ...(persistentReasoning ? { reasoningEffort: persistentReasoning } : {}),
                                    ...(effectiveFastMode !== undefined ? { fastMode: effectiveFastMode } : {}),
                                    ...(effectiveServiceTier ? { serviceTier: effectiveServiceTier } : {}),
                                    nativeSessionId: run.nativeSessionId,
                                    threadTitle: run.snapshot.title ?? undefined,
                                    imagePaths: attemptImagePath ? [attemptImagePath] : undefined,
                                    additionalContext: cliExtraContext || undefined,
                                    mcpBridge: mcpBridge
                                        ? { url: mcpBridge.url, token: mcpBridge.token, timeoutMs: cliMcpToolTimeoutMs, configPath: tempMcpConfigPath }
                                        : undefined,
                                    codexConfigOverrides,
                                    disableProjectConfig,
                                    proxyRouteKey: threadRoute,
                                    promptSuggestions: promptSuggestionsOn,
                                    env: cliEnv,
                                    signal: attemptAbort.signal,
                                },
                                persistentCallbacks,
                            );
                        }

                        if (persistentHandle) {
                            run.activeCliHandle = persistentHandle;
                            const doneRes = await persistentHandle.done;
                            if (doneRes.nativeSessionId) run.nativeSessionId = doneRes.nativeSessionId;
                            if (doneRes.cancelled && !abortedForQuotaRotate && !abortedForSteer) {
                                abort.abort();
                                throw new DOMException('Aborted', 'AbortError');
                            }
                            lastRes = { exitCode: doneRes.exitCode, stderr: doneRes.stderr };
                        } else {
                            // One-shot fallback only: inline extra context on the first turn when
                            // the CLI lacks an append-system-prompt flag, rather than repeating it on every turn.
                            const fallbackPrompt = !isLeadingNativeSlash && cliExtraContext && cliId !== 'claude' && !run.nativeSessionId
                                ? `${cliExtraContext}\n\n${attemptPrompt}`
                                : attemptPrompt;
                            lastRes = await runCliEngineTurn({
                                engineId: cliId,
                                binary,
                                dataDir: this.directory,
                                cwd: run.workspace,
                                prompt: fallbackPrompt,
                                mode: run.mode,
                                model: cliModel,
                                ...(command.thinkingLevel ? { reasoningEffort: command.thinkingLevel } : {}),
                                ...(effectiveFastMode !== undefined ? { fastMode: effectiveFastMode } : {}),
                                ...(effectiveServiceTier ? { serviceTier: effectiveServiceTier } : {}),
                                disableProjectConfig,
                                promptSuggestions: promptSuggestionsOn,
                                nativeSessionId: run.nativeSessionId,
                                mcpConfigPath: tempMcpConfigPath,
                                codexConfigOverrides,
                                imagePaths: attemptImagePath ? [attemptImagePath] : undefined,
                                appendSystemPrompt: cliId === 'claude' && cliExtraContext ? cliExtraContext : undefined,
                                env: cliEnv,
                                signal: attemptAbort.signal,
                                onEvent: handleCliEvent,
                            });
                        }
                    } catch (err) {
                        if ((!abortedForQuotaRotate && !abortedForSteer) || signal.aborted
                            || !(err instanceof Error) || err.name !== 'AbortError') throw err;
                        lastRes = { exitCode: 1, stderr: cliErr };
                    } finally {
                        run.activeCliHandle = undefined;
                        cliAttemptSignal = undefined;
                        run.interruptModelStream = undefined;
                        signal.removeEventListener('abort', forwardOuterAbort);
                    }
                    signal.throwIfAborted();
                    if (run.nativeSessionId && (abortedForSteer || (!cliErr && lastRes.exitCode === 0))) {
                        const steers = run.queued.filter(item => item.mode === 'steer');
                        if (steers.length) {
                            this.closeOpenThinkingStep(run);
                            this.closeOpenTextStep(run);
                            const previousText = run.text.slice(cliTextInHistory).trim();
                            if (previousText) rows.push({ role: 'assistant', content: previousText });
                            cliTextInHistory = run.text.length;
                            cliTextSavedToHistory = cliTextInHistory;
                            run.queued = run.queued.filter(item => item.mode !== 'steer');
                            for (const item of steers) {
                                this.recordSteer(run, item.text);
                                rows.push({ role: 'user', content: item.text });
                            }
                            run.snapshot = {
                                ...run.snapshot,
                                engineSession: {
                                    engineId: cliId,
                                    nativeSessionId: run.nativeSessionId,
                                    workspace: run.workspace,
                                    ...(cliId === 'opencode' && { opencodeWorkspaceBound: true }),
                                },
                            };
                            await this.persistRunCheckpoint(store, run);
                            this.emitThreadState(run.projectId, run.snapshot, run);
                            // A session/turn-start event does not confirm that the
                            // opener is durable. An immediate steer must carry it
                            // forward until the native turn has made progress.
                            const opener = nativeAttemptProgress ? '' : `${attemptPrompt}\n\n`;
                            attemptPrompt = opener + 'Continue the current task with this user correction. Avoid repeating completed work.\n\n'
                                + steers.map(item => item.text).join('\n\n');
                            // Preserve the attachment too when the opener was
                            // interrupted before the native engine consumed it.
                            if (nativeAttemptProgress) attemptImagePath = undefined;
                            continue;
                        }
                    }
                    const failedText = cliErr || (lastRes.exitCode !== 0 ? (lastRes.stderr || lastRetryErr) : '');
                    const producedOutput = run.text.length > textLenBeforeAttempt || cliToolCallCount > toolsBeforeAttempt;
                    const mihomo = getMihomoManager();
                    const isTrackableOpenCodeCliFailure = isOpenCodeFreeCliTurn
                        && Boolean(failedText)
                        && isBuiltInProxyActive()
                        && Boolean(mihomo);
                    if (isTrackableOpenCodeCliFailure && mihomo) {
                        const classified = classifyOpenCodeCliRetryError(failedText);
                        if (classified.rotatable && (classified.kind === 'rate_limited' || classified.kind === 'geo_blocked' || classified.kind === 'dead')) {
                            if (threadRoute === 'opencode-smart' && cliAttempt < maxCliProxyRotations) {
                                // Auto-rotate on free-model quota/rate limit OR regional geo-block.
                                // Hunt silently (pill shows live finding state) and automatically
                                // resume the thread on a clean exit IP.
                                cliErr = '';
                                const outcome = await mihomo.huntWorkingNode({
                                    target: 'opencode',
                                    reason: classified.kind === 'geo_blocked'
                                        ? 'geo_block'
                                        : classified.kind === 'dead'
                                            ? 'proxy_error'
                                            : 'opencode_limit',
                                    model: cliModel || 'big-pickle',
                                    useOpenCodeCli: true,
                                    failedNodeId: attemptedNodeId,
                                    failedNodeName: attemptedNodeName,
                                    failedKind: classified.kind,
                                    failedCooldownUntil: classified.cooldownUntil,
                                    threadId: snapshot.sessionId,
                                    signal,
                                });
                                if (outcome.found && outcome.nodeId) {
                                    await mihomo.closeConnectionsForUserHost('opencode', 'opencode.ai');
                                    // Scope disposal to this thread's OpenCode client so unrelated concurrent OpenCode runs survive.
                                    await this.cliSessions.disposeOpenCodeClientsFor({
                                        threadKey: snapshot.sessionId,
                                        env: cliEnv,
                                    });
                                    if (producedOutput && run.nativeSessionId) {
                                        attemptPrompt = 'Continue from where you left off without repeating completed work.';
                                    }
                                    cliAttempt++;
                                    continue;
                                }
                                cliErr = failedText;
                            } else if (attemptedNodeId) {
                                // Always record the node's quota/geo/dead failure even when auto-rotate is off,
                                // on an explicit direct route, or after rotation attempts are exhausted.
                                await mihomo.recordOpenCodeTurnFailure(
                                    attemptedNodeId,
                                    cliModel || 'big-pickle',
                                    classified.kind,
                                    classified.cooldownUntil,
                                    true,
                                );
                            }
                        }
                    }
                    if (!failedText && mihomoPre && lastRes.exitCode === 0 && producedOutput) {
                        const routeUnchanged = !usedSmartRoute || attemptedNodeId === mihomoPre.getActiveOpenCodeNode()?.id;
                        await mihomoPre.recordOpenCodeTurnSuccess(
                            routeUnchanged ? attemptedNodeId : undefined,
                            cliModel,
                            snapshot.sessionId,
                            attemptStartedAt,
                            true,
                        );
                    }
                    break;
                }
                } finally {
                    if (mcpBridge) {
                        mcpBridge.update({
                            tools: bridgeTools,
                            execute: async () => ({ output: 'No active turn is running.', isError: true }),
                        });
                    }
                    if (tempImagePath) await rm(tempImagePath, { force: true }).catch(() => undefined);
                }
                if (cliId === 'codex' && run.nativeSessionId) {
                    const finalRollout = await readCodexRolloutUsage(run.nativeSessionId).catch(() => undefined);
                    if (finalRollout) {
                        run.usage = {
                            inputTokens: finalRollout.lastInputTokens,
                            outputTokens: finalRollout.lastOutputTokens,
                            ...(finalRollout.lastCachedTokens ? { cachedTokens: finalRollout.lastCachedTokens } : {}),
                            ...(finalRollout.contextWindow ? { contextWindow: finalRollout.contextWindow } : {}),
                        };
                        if (finalRollout.totalInputTokens !== undefined) {
                            const prevIn = priorCodexRollout?.totalInputTokens ?? 0;
                            const prevOut = priorCodexRollout?.totalOutputTokens ?? 0;
                            const prevCached = priorCodexRollout?.totalCachedTokens ?? 0;
                            const deltaIn = finalRollout.totalInputTokens >= prevIn
                                ? finalRollout.totalInputTokens - prevIn
                                : finalRollout.lastInputTokens;
                            const deltaOut = (finalRollout.totalOutputTokens ?? 0) >= prevOut
                                ? (finalRollout.totalOutputTokens ?? 0) - prevOut
                                : finalRollout.lastOutputTokens;
                            const deltaCached = (finalRollout.totalCachedTokens ?? 0) >= prevCached
                                ? (finalRollout.totalCachedTokens ?? 0) - prevCached
                                : (finalRollout.lastCachedTokens ?? 0);
                            cliBillingUsage = {
                                inputTokens: deltaIn,
                                outputTokens: deltaOut,
                                ...(deltaCached > 0 ? { cachedTokens: deltaCached } : {}),
                            };
                        }
                    } else if (!run.usage && cliBillingUsage) {
                        // Rollout JSONL unavailable (e.g. test stub): estimate per-call context
                        // conservatively rather than treating multi-round cumulative totals as context size.
                        const estRounds = Math.max(1, cliToolCallCount + 1);
                        run.usage = {
                            inputTokens: Math.round(cliBillingUsage.inputTokens / estRounds),
                            outputTokens: Math.round(cliBillingUsage.outputTokens / estRounds),
                            ...(cliBillingUsage.cachedTokens ? { cachedTokens: Math.round(cliBillingUsage.cachedTokens / estRounds) } : {}),
                        };
                    }
                }
                if (cliErr) throw new Error(cliErr);
                const finalCliText = run.text.slice(cliTextInHistory).trim();
                if (finalCliText) rows.push({ role: 'assistant', content: finalCliText });
                if (lastRes.exitCode !== 0) {
                    // Never record a non-zero CLI crash as Complete just because partial text arrived.
                    throw new Error(lastRes.stderr || `${cliId} CLI exited with status ${lastRes.exitCode ?? 1}.`);
                }
                if (replayUserTurns != null) replayUserTurns += countUserRows(rows);
                const postCliGit = await getGitStatus(run.workspace, project.path, undefined, this.directory).catch(() => undefined);
                if (postCliGit?.summary.isRepo && postCliGit.files.length > 0) {
                    const existingFiles = new Set(run.edits.map((e) => e.diff.file));
                    const boundDiffLines = (raw: readonly string[]): string[] => {
                        const out: string[] = [];
                        let chars = 0;
                        for (const line of raw) {
                            if (out.length >= 800) break;
                            const clipped = line.length > 4000 ? line.slice(0, 4000) : line;
                            if (chars + clipped.length > 120_000) break;
                            out.push(clipped);
                            chars += clipped.length;
                        }
                        return out;
                    };
                    const changedFiles: Array<{
                        file: (typeof postCliGit.files)[number];
                        before?: { added: number; removed: number; status: string; mtimeMs?: number; beforeText?: string };
                        added: number;
                        removed: number;
                        inlineLines?: string[];
                    }> = [];
                    for (const file of postCliGit.files) {
                        if (existingFiles.has(file.path)) continue;
                        const before = preCliFileStats.get(file.path);
                        if (!before) {
                            changedFiles.push({
                                file,
                                added: Math.min(50_000, file.added),
                                removed: Math.min(50_000, file.removed),
                            });
                            if (run.edits.length + changedFiles.length >= 64) break;
                            continue;
                        }
                        if (before.beforeText !== undefined) {
                            const afterSnap = await readTurnSnapshotText(file.path);
                            if (afterSnap.text !== undefined) {
                                if (afterSnap.text === before.beforeText) continue;
                                const turnDiff = buildDiffPreview(file.path, before.beforeText, afterSnap.text);
                                if (turnDiff.added === 0 && turnDiff.removed === 0) continue;
                                changedFiles.push({
                                    file,
                                    before,
                                    added: Math.min(50_000, turnDiff.added),
                                    removed: Math.min(50_000, turnDiff.removed),
                                    inlineLines: boundDiffLines(turnDiff.lines),
                                });
                                if (run.edits.length + changedFiles.length >= 64) break;
                                continue;
                            }
                        }
                        const addedDelta = Math.max(0, file.added - before.added);
                        const removedDelta = Math.max(0, file.removed - before.removed);
                        const statusChanged = before.status !== file.status;
                        let mtimeChanged = false;
                        if (!statusChanged && addedDelta === 0 && removedDelta === 0) {
                            const afterInfo = await stat(path.join(run.workspace, file.path)).catch(() => undefined);
                            mtimeChanged = Boolean(afterInfo && before.mtimeMs !== undefined && afterInfo.mtimeMs !== before.mtimeMs);
                        }
                        if (!statusChanged && addedDelta === 0 && removedDelta === 0 && !mtimeChanged) continue;
                        changedFiles.push({
                            file,
                            before,
                            added: Math.min(50_000, addedDelta),
                            removed: Math.min(50_000, removedDelta),
                        });
                        if (run.edits.length + changedFiles.length >= 64) break;
                    }
                    const loadedDiffs = await Promise.all(changedFiles.map(async ({ file, inlineLines }) => {
                        if (inlineLines) return inlineLines;
                        const unstaged = await getGitFileDiff(run.workspace, file.path, false, this.directory).catch(() => undefined);
                        if (unstaged && unstaged.lines.length > 0) return boundDiffLines(unstaged.lines);
                        if (file.staged) {
                            const staged = await getGitFileDiff(run.workspace, file.path, true, this.directory).catch(() => undefined);
                            if (staged && staged.lines.length > 0) return boundDiffLines(staged.lines);
                        }
                        return [] as string[];
                    }));
                    for (let idx = 0; idx < changedFiles.length; idx++) {
                        const { file, before, added, removed } = changedFiles[idx];
                        const receipt: EditReceipt = {
                            id: randomUUID(),
                            state: 'applied',
                            toolName: cliId,
                            created: !before && (file.status === 'untracked' || file.status === 'added'),
                            diff: {
                                file: file.path,
                                added,
                                removed,
                                lines: loadedDiffs[idx] ?? [],
                            },
                        };
                        run.edits.push(receipt);
                        if (run.edits.length >= 64) break;
                    }
                }
                // Keep context occupancy (`run.usage`) distinct from billable turn usage for Antigravity ACP.
                const ledgerUsage = cliId === 'antigravity'
                    ? cliBillingUsage
                    : (cliBillingUsage ?? (run.usage && !run.usage.estimated ? run.usage : undefined));
                const ledgerCostUsd = cliBillingUsage?.costUsd;
                const ledgerCacheWriteTokens = 'cacheWriteTokens' in (ledgerUsage ?? {})
                    ? (ledgerUsage as { cacheWriteTokens?: number }).cacheWriteTokens
                    : undefined;
                if (this.usageLedger && ledgerUsage && (ledgerUsage.inputTokens > 0 || ledgerUsage.outputTokens > 0 || (ledgerCostUsd !== undefined && ledgerCostUsd > 0))) {
                    void this.usageLedger.record({
                        model: cliModel || cliId,
                        endpoint: `cli://${cliId}`,
                        inputTokens: ledgerUsage.inputTokens,
                        outputTokens: ledgerUsage.outputTokens,
                        cachedTokens: ledgerUsage.cachedTokens,
                        ...(ledgerCacheWriteTokens ? { cacheWriteTokens: ledgerCacheWriteTokens } : {}),
                        ...(ledgerCostUsd !== undefined ? { costUsd: ledgerCostUsd } : {}),
                    }).catch(() => undefined);
                }
            } else {
                const offline = isOfflineMode();
                const tools = desktopToolDefinitions(run.mode, offline).filter(
                    (tool) => !(run.externalOrigin && tool.name === SECRET_REQUEST_TOOL_NAME),
                );
                const disabledSkills = this.getDisabledSkills ? await this.getDisabledSkills().catch(() => []) : [];
                run.disabledSkills = disabledSkills;

                const prefs = this.getDesktopPrefs ? await this.getDesktopPrefs().catch(() => defaultDesktopPrefs) : defaultDesktopPrefs;
                let globalInstructions = '';
                let rulesContext = '';
                let activeSkillsContext = '';
                if (this.ecosystem) {
                    const referencedFiles: string[] = [];
                    if (command.textFile && 'path' in command.textFile && command.textFile.path) {
                        referencedFiles.push(command.textFile.path);
                    }
                    for (const m of command.prompt.matchAll(/(?:^|\s)([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})\b/g)) {
                        if (m[1]) referencedFiles.push(m[1]);
                    }
                    const ctx = await this.ecosystem.buildTurnContext(run.workspace, referencedFiles, run.projectId).catch(() => ({
                        globalInstructions: '',
                        rulesContext: '',
                        legacyMemoryContext: '',
                    }));
                    globalInstructions = ctx.globalInstructions;
                    rulesContext = ctx.rulesContext;

                    const enabledSkills = this.ecosystem.listEnabledSkillsForTurn(run.workspace, disabledSkills);
                    if (enabledSkills.length > 0) {
                        tools.push({
                            name: 'skill',
                            description: buildSkillToolDescription(enabledSkills),
                            inputSchema: buildSkillToolSchema(enabledSkills),
                            requiresApproval: false,
                        });
                    }
                    activeSkillsContext = this.ecosystem.buildActivatedSkillsContext(command.prompt, run.workspace, disabledSkills);

                    const mcpResult = await this.ecosystem.listMcpToolsForTurn(project).catch(() => null);
                    if (mcpResult && mcpResult.tools.length > 0) {
                        run.mcpTools = new Map(mcpResult.tools.map((t) => [t.name, t]));
                        run.mcpCall = mcpResult.bound.callTool;
                        for (const mt of mcpResult.tools) {
                            if (run.mode === 'plan') continue;
                            tools.push({
                                name: mt.name,
                                description: mt.description || `External MCP tool "${mt.originalName}" on server "${mt.serverName}".`,
                                inputSchema: mt.inputSchema,
                                requiresApproval: run.mode !== 'full' && !mt.autoApprove,
                            });
                        }
                    }

                    // Expose durable child sub-session tools (spawn_agent, send_agent, inspect_agents, wait_agents, stop_agent)
                    const baseNames = new Set(tools.map((t) => t.name));
                    const agentDefs = this.ecosystem.discoverAgentDefinitions(run.workspace, baseNames);
                    if (agentDefs.length > 0) {
                        const childSlot = await this.ensureChildRunner(project, snapshot.sessionId, {
                            workspace: run.workspace,
                            mode: run.mode,
                            endpoint: command.endpoint,
                            model: command.model,
                            connectionId: command.connectionId,
                            thinkingLevel: command.thinkingLevel,
                            key,
                            apiStyle: run.commandContext.apiStyle,
                            auth: run.commandContext.auth,
                            parentRun: run,
                            store,
                            globalInstructions,
                            rulesContext,
                            replyLanguage: prefs.replyLanguage,
                        });
                        run.childRunner = childSlot.runner;
                        tools.push(...sessionToolDefinitions(agentDefs));
                    }
                } else {
                    rulesContext = await readAgentsRules(run.workspace);
                }
                if (this.browserBroker && prefs.browserAgentAccess) {
                    for (const def of BROWSER_TOOL_DEFINITIONS) {
                        if (run.mode === 'plan' && BROWSER_MUTATING_TOOLS.has(def.name)) continue;
                        tools.push({
                            name: def.name,
                            description: def.description,
                            inputSchema: def.inputSchema,
                            requiresApproval: run.mode !== 'full' && BROWSER_MUTATING_TOOLS.has(def.name),
                        });
                    }
                }
                if (this.prManager) {
                    for (const def of PR_TOOL_DEFINITIONS) {
                        if (run.mode === 'plan' && def.name === 'link_pull_request') continue;
                        tools.push({
                            name: def.name,
                            description: def.description,
                            inputSchema: def.inputSchema,
                            requiresApproval: false,
                        });
                    }
                }
                for (const def of PROXY_TOOL_DEFINITIONS) {
                    if (offline && def.name !== 'proxy_status' && def.name !== 'proxy_list_nodes') continue;
                    if (run.mode === 'plan' && !PROXY_READ_TOOLS.has(def.name)) continue;
                    if (DOWNLOAD_TOOLS.has(def.name) && !this.downloadManager) continue;
                    tools.push({
                        name: def.name,
                        description: def.description,
                        inputSchema: def.inputSchema,
                        requiresApproval: PROXY_MUTATING_TOOLS.has(def.name) && toolRequiresApprovalForMode(def.name, run.mode),
                    });
                }

                if (run.handoffContext) {
                    summary = summary ? `${summary}\n\n${run.handoffContext}` : run.handoffContext;
                }

                const replyLanguage = this.resolveReplyLanguage(prefs.replyLanguage);
                const systemPrompt = buildDesktopSystemPrompt({
                    workspaceRoot: run.workspace,
                    mode: run.mode,
                    offline,
                    availableTools: new Set(tools.map((t) => t.name)),
                    globalInstructions,
                    rulesContext,
                    activeSkillsContext,
                    sessionSummary: summary,
                    replyLanguage,
                    farsiSkill: this.loadFarsiSkill(replyLanguage, run.workspace, disabledSkills, command.prompt),
                    builtInProxyActive: isBuiltInProxyActive(),
                });

                const executeNativeAttempt = async (target: {
                    endpoint: string;
                    model: string;
                    key?: string;
                    apiStyle?: ApiStyle;
                    auth?: ThreadAuthContext;
                }) => {
                    const history = buildReplayHistory(snapshot.localHistory);
                    const replay = replayUserTurns == null ? history : keepLastUserTurns(history, replayUserTurns);
                    await this.catalogStore?.ensureLoaded().catch(() => undefined);
                    const runtimeMeta = this.resolveRuntimeModelMeta({
                        endpoint: target.endpoint,
                        model: target.model,
                        prefs,
                        requestedThinking: command.thinkingLevel,
                    });
                    const isOpenCodeFreeNativeTurn = isOpenCodeFreeModel({
                        engineId: 'xratu',
                        endpoint: target.endpoint,
                        model: target.model,
                        free: runtimeMeta.free,
                    });
                    let attemptedRoute: ReturnType<typeof resolveNativeOpenCodeRouteNode> | undefined;
                    let dispatchedRoute: ProxyRouteSpec = 'inherit';
                    let requestStartedAt = 0;
                    const transport = modelTransport(target.endpoint, !!target.key, {
                        routeResolver: () => {
                            const route = run.proxyRoute ?? this.cachedThreadMeta(project.id, snapshot.sessionId)?.proxyRoute ?? 'inherit';
                            const mgr = isOpenCodeFreeNativeTurn && isBuiltInProxyActive() ? getMihomoManager() : null;
                            attemptedRoute = mgr ? resolveNativeOpenCodeRouteNode(mgr, route,
                                normalizeBuiltinProxyConfig(getActiveNetworkConfig().builtin)) : undefined;
                            dispatchedRoute = route;
                            requestStartedAt = Date.now();
                            return route;
                        },
                        isOpenCodeFree: isOpenCodeFreeNativeTurn,
                        onRouteResolved: decision => {
                            if (!isOpenCodeFreeNativeTurn) { attemptedRoute = undefined; return; }
                            if (decision.effectiveRoute === 'direct') attemptedRoute = { nodeId: 'DIRECT', nodeName: 'Direct', effectiveRoute: 'direct' };
                            else {
                                const mgr = decision.usingBuiltIn ? getMihomoManager() : null;
                                attemptedRoute = mgr ? resolveNativeOpenCodeRouteNode(mgr, dispatchedRoute,
                                    normalizeBuiltinProxyConfig(getActiveNetworkConfig().builtin)) : undefined;
                            }
                        },
                    });
                    const effectiveWindow = runtimeMeta.contextWindow;
                    const contentCap = contentCapForWindow(effectiveWindow);
                    persistContentCap = contentCap;
                    const compactRatio = prefs.autoCompactThreshold === 0
                        ? 100
                        : Math.max(0.5, Math.min(0.95, prefs.autoCompactThreshold / 100));
                    const apiStyle = resolveApiStyle(target.endpoint, target.model, target.apiStyle);
                    const attemptRows: LocalSessionSnapshot['localHistory'] = [];
                    partialNativeRows = attemptRows;
                    partialNativeTailText = '';
                    partialNativeReplayUserTurns = undefined;
                    let dropped = 0;
                    let compacted = false;
                    let steersDelivered = 0;
                    let recordedOpenCodeFailure = false;

                    const events = xratuEngine.runTurn({
                        model: target.model,
                        signal,
                        prompt: command.prompt,
                        workspace: snapshot.workspace,
                        plan: run.mode === 'plan',
                        yolo: run.mode === 'full',
                        localRequest: {
                            baseUrl: target.endpoint,
                            model: target.model,
                            signal,
                            userText,
                            apiKey: target.key,
                            apiStyle,
                            ...(target.auth?.subscription ? { subscription: true } : {}),
                            ...(target.auth?.headers ? { headers: target.auth.headers } : {}),
                            ...(target.auth?.onUnauthorized ? { onUnauthorized: target.auth.onUnauthorized } : {}),
                            sessionId: snapshot.sessionId,
                            cacheKey: snapshot.sessionId,
                            ...(runtimeMeta.reasoningEffort ? { reasoningEffort: runtimeMeta.reasoningEffort } : {}),
                            ...(effectiveWindow ? { contextWindow: effectiveWindow } : {}),
                            autoCompactRatio: compactRatio,
                            ...(runtimeMeta.maxOutputLimit ? { maxOutputLimit: runtimeMeta.maxOutputLimit } : {}),
                            onCompactionState: (active) => {
                                run.compacting = active;
                                this.emitThreadState(run.projectId, run.snapshot, run);
                            },
                            fetch: async (input, init) => {
                                const response = await transport(input, init);
                                run.lastHttpStatus = response.status;
                                run.authFailure = !!target.key && (response.status === 401 || response.status === 403);
                                return response;
                            },
                            onRotatableFailure: async (err) => {
                                const mihomo = getMihomoManager();
                                if (!mihomo || !isBuiltInProxyActive()) return false;
                                const threadRoute = run.proxyRoute ?? this.cachedThreadMeta(project.id, snapshot.sessionId)?.proxyRoute ?? 'inherit';
                                const builtinCfg = normalizeBuiltinProxyConfig(getActiveNetworkConfig().builtin);

                                // 1. OpenCode Smart Exit-IP Rotation & reputation bookkeeping (strictly for OpenCode free models)
                                if (isOpenCodeFreeNativeTurn) {
                                    const oc = classifyOpenCodeRotatableError({ endpoint: target.endpoint, error: err });
                                    if (oc.rotatable && (oc.kind === 'rate_limited' || oc.kind === 'geo_blocked' || oc.kind === 'dead')) {
                                        const resolved = attemptedRoute;
                                        if (!resolved) return false;
                                        const current = resolveNativeOpenCodeRouteNode(mihomo, threadRoute, builtinCfg);
                                        if (resolved.effectiveRoute === 'opencode-smart' && current.effectiveRoute === 'opencode-smart'
                                            && current.nodeId === resolved.nodeId) {
                                            const outcome = await mihomo.huntWorkingNode({
                                                target: 'opencode',
                                                reason: oc.kind === 'geo_blocked' ? 'geo_block' : oc.kind === 'dead' ? 'proxy_error' : 'opencode_limit',
                                                endpoint: target.endpoint,
                                                model: target.model,
                                                apiKey: target.key,
                                                apiStyle,
                                                sessionId: snapshot.sessionId,
                                                failedNodeId: resolved.nodeId,
                                                failedNodeName: resolved.nodeName,
                                                failedKind: oc.kind,
                                                failedCooldownUntil: oc.cooldownUntil,
                                                threadId: snapshot.sessionId,
                                                signal,
                                            });
                                            if (outcome.found && outcome.nodeId) {
                                                recordedOpenCodeFailure = false;
                                                run.authFailure = false;
                                                run.lastHttpStatus = undefined;
                                                return true;
                                            }
                                            recordedOpenCodeFailure = true;
                                            return false;
                                        }
                                        if (resolved.nodeId) {
                                            await mihomo.recordOpenCodeTurnFailure(resolved.nodeId, target.model, oc.kind, oc.cooldownUntil);
                                            recordedOpenCodeFailure = true;
                                        }
                                    }
                                    return false;
                                }

                                const scopedRoute = threadRoute === 'inherit'
                                    ? resolveScopedThreadRoute(target.endpoint, builtinCfg, { isOpenCode: isOpenCodeFreeNativeTurn })
                                    : threadRoute;
                                if (scopedRoute === 'direct' || scopedRoute.startsWith('node:')) return false;

                                // 2. Geo-Block Auto-Rotation (SEPARATE toggle)
                                if (builtinCfg.geoBlockAutoRotation) {
                                    const geo = classifyGeoBlockRotatableError({ endpoint: target.endpoint, error: err });
                                    if (geo.rotatable) {
                                        const status = mihomo.getStatus();
                                        const failedId = status.activeNodeId ?? undefined;
                                        const failedName = status.activeNodeName ?? undefined;
                                        const outcome = await mihomo.huntWorkingNode({
                                            target: 'geo',
                                            reason: 'geo_block',
                                            endpoint: target.endpoint,
                                            failedNodeId: failedId,
                                            failedNodeName: failedName,
                                            failedKind: 'geo_blocked',
                                            threadId: snapshot.sessionId,
                                            signal,
                                        });
                                        if (outcome.found && outcome.nodeId) {
                                            if (run.proxyRoute !== undefined) {
                                                run.proxyRoute = `node:${outcome.nodeId}`;
                                            } else if (threadRoute === 'inherit') {
                                                await mihomo.setProviderScopeRoute(isIranianDirectTarget(target.endpoint) ? 'iranian' : 'foreign', `node:${outcome.nodeId}`);
                                            } else {
                                                await this.setThreadProxyRoute(project, snapshot.sessionId, `node:${outcome.nodeId}`);
                                            }
                                            recordedOpenCodeFailure = false;
                                            run.authFailure = false;
                                            run.lastHttpStatus = undefined;
                                            return true;
                                        }
                                    }
                                }
                                return false;
                            },
                            attachments: image ? [{ name: image.name, mimeType: image.mime_type, dataBase64: image.dataBase64 }] : undefined,
                            history: replay,
                            sessionSummary: summary,
                            taskList: run.taskList ?? this.sessionTaskLists.get(snapshot.sessionId),
                            taskListProvider: () => run.taskList ?? this.sessionTaskLists.get(snapshot.sessionId),
                            tools,
                            maxRounds: resolveAgentRounds(defaultMaxAgentRounds),
                            systemPrompt,
                        },
                    }, {
                        questions: {
                            ask: async (q) => {
                                const res = await this.requestUserQuestion(project, run, {
                                    questionId: `xratu-q-${randomUUID()}`,
                                    source: 'xratu',
                                    questions: [{
                                        id: 'q1',
                                        question: q.question,
                                        options: q.options.map((o) => ({
                                            label: o.label,
                                            ...(o.description ? { description: o.description } : {}),
                                            ...(o.recommended ? { recommended: true } : {}),
                                        })),
                                    }],
                                }, signal);
                                if (res.cancelled) return { kind: 'dismissed' };
                                const picked = res.answers.q1?.[0] ?? '';
                                if (!picked) return { kind: 'dismissed' };
                                const matched = q.options.find((o) => o.label === picked);
                                return matched
                                    ? { kind: 'selected', label: matched.label, description: matched.description }
                                    : { kind: 'custom', text: picked };
                            },
                        },
                        steer: steerFeed,
                        approvals: {
                            requestApproval: async (approvalId, calls, source, batchSignal) =>
                                this.requestBatchApproval(project, store, run, approvalId, calls, batchSignal ?? signal, source),
                            getDenialFeedback: (approvalId, callId) =>
                                run.denialFeedback.get(`${approvalId}:${callId}`),
                        },
                        executor: {
                            execute: async (call, onOutput, batchSignal) =>
                                this.executeToolCall(project, store, run, call, onOutput, batchSignal ?? signal),
                        },
                    });

                    try {
                    for await (const event of events) {
                        if (event.type === 'thinking') {
                            this.pushThinkingChunk(run, event.value, { cumulative: true });
                        } else if (event.type === 'chunk') {
                            this.closeOpenThinkingStep(run);
                            this.pushRunChunk(run, event.value);
                            partialNativeTailText += event.value;
                        } else if (event.type === 'assistantMessage') {
                            partialNativeTailText = '';
                        } else if (event.type === 'toolCall') {
                            this.closeOpenThinkingStep(run);
                            this.closeOpenTextStep(run);
                            this.flushDeltas(run);
                            const safeArgs = isSecretRequestToolName(event.tool)
                                ? sanitizeSecretRequestArgs(event.args)
                                : (event.args ?? {});
                            const argsStr = JSON.stringify(safeArgs);
                            run.steps.push({
                                id: event.id,
                                kind: 'toolCall',
                                tool: event.tool,
                                callId: event.id,
                                text: argsStr.slice(0, outputLimit),
                                startedAt: Date.now(),
                            });
                            if (run.steps.length > 200) run.steps.shift();
                            this.emitThreadState(run.projectId, run.snapshot, run);
                        } else if (event.type === 'toolOutput') {
                            this.pushToolOutputChunk(run, event.id, event.value);
                        } else if (event.type === 'toolResult') {
                            this.flushToolStreamRedactor(run, event.id);
                            this.flushDeltas(run);
                            const step = run.steps.find((s) => s.callId === event.id);
                            if (step) {
                                step.result = isSecretRequestToolName(step.tool)
                                    ? sanitizeSecretRequestStepResult(event.output, event.isError)
                                    : this.secretRequests.redactSessionOutput(run.snapshot.sessionId, event.output).slice(0, stepResultLimit);
                                step.isError = event.isError === true ? true : undefined;
                                step.endedAt = Date.now();
                                delete step.live;
                            }
                            this.emitThreadState(run.projectId, run.snapshot, run);
                        } else if (event.type === 'usage') {
                            const inputTokens = Math.max(0, Math.floor(event.usage.promptTokens ?? 0));
                            const outputTokens = Math.max(0, Math.floor(event.usage.completionTokens ?? 0));
                            const cachedTokens = event.usage.cachedTokens != null ? Math.max(0, Math.floor(event.usage.cachedTokens)) : undefined;
                            const cacheWriteTokens = event.usage.cacheWriteTokens != null ? Math.max(0, Math.floor(event.usage.cacheWriteTokens)) : undefined;
                            // Record every authoritative round (and compaction call) in
                            // the spend ledger so multi-round turns and cache-write
                            // premiums are never dropped.
                            if (!event.estimated && this.usageLedger && (inputTokens > 0 || outputTokens > 0)) {
                                void this.usageLedger.record({
                                    model: event.model || target.model,
                                    endpoint: target.endpoint,
                                    inputTokens,
                                    outputTokens,
                                    cachedTokens,
                                    cacheWriteTokens,
                                }).catch(() => undefined);
                            }
                            // Only main-loop usage drives the live context meter;
                            // compaction/subagent spend must not overwrite window fill.
                            if (!event.source) {
                                run.usage = {
                                    inputTokens,
                                    outputTokens,
                                    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
                                    ...(effectiveWindow ? { contextWindow: effectiveWindow } : {}),
                                    ...(event.estimated ? { estimated: true } : {}),
                                };
                                if (!event.estimated) {
                                    this.emitThreadState(run.projectId, run.snapshot, run);
                                }
                            }
                        } else if (event.type === 'steer') {
                            attemptRows.push({
                                role: 'user',
                                content: event.text,
                                ...(event.system ? { backgroundNotice: true } : {}),
                            });
                            if (!event.system) {
                                steersDelivered++;
                                this.recordSteer(run, event.text);
                            }
                            this.emitThreadState(run.projectId, run.snapshot, run);
                        } else if (event.type === 'compactionSummary') {
                            summary = event.value;
                            dropped = event.droppedUserTurns ?? 0;
                            compacted = true;
                            run.steps.push({
                                id: `compact-${randomUUID().slice(0, 8)}`,
                                kind: 'compacted',
                                text: event.value.slice(0, 4000),
                                startedAt: Date.now(),
                                endedAt: Date.now(),
                            });
                            this.emitThreadState(run.projectId, run.snapshot, run);
                        } else if (event.type === 'compactionCheckpoint') {
                            run.steps.push({
                                id: `compact-${randomUUID().slice(0, 8)}`,
                                kind: 'compacted',
                                text: event.value.slice(0, 4000),
                                startedAt: Date.now(),
                                endedAt: Date.now(),
                            });
                            this.emitThreadState(run.projectId, run.snapshot, run);
                        } else if (event.type === 'error') {
                            throw new Error(event.value || 'Model request failed.');
                        }

                        let persistedSource = event;
                        if (event.type === 'assistantMessage' && event.toolCalls.some((tc) => isSecretRequestToolName(tc.name))) {
                            // Scrub `request_secret` arguments and strip provider-native replay blocks
                            // so a model that erroneously passes a plaintext `value` can never persist
                            // or replay a credential into the model ledger.
                            persistedSource = {
                                ...event,
                                providerBlocks: undefined,
                                toolCalls: event.toolCalls.map((tc) => {
                                    if (!isSecretRequestToolName(tc.name)) return tc;
                                    let parsedArgs: Record<string, unknown> | undefined = tc.arguments;
                                    if (!parsedArgs && tc.argumentsJson) {
                                        try {
                                            const raw = JSON.parse(tc.argumentsJson) as unknown;
                                            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                                                parsedArgs = raw as Record<string, unknown>;
                                            }
                                        } catch {
                                            parsedArgs = undefined;
                                        }
                                    }
                                    const safeArgs = sanitizeSecretRequestArgs(parsedArgs);
                                    return {
                                        ...tc,
                                        arguments: safeArgs,
                                        argumentsJson: JSON.stringify(safeArgs),
                                    };
                                }),
                            };
                        } else if (event.type === 'toolCall' && isSecretRequestToolName(event.tool)) {
                            persistedSource = { ...event, args: sanitizeSecretRequestArgs(event.args) };
                        } else if (event.type === 'toolResult') {
                            persistedSource = {
                                ...event,
                                output: isSecretRequestToolName(run.steps.find((s) => s.callId === event.id)?.tool)
                                    ? sanitizeSecretRequestStepResult(event.output, event.isError)
                                    : this.secretRequests.redactSessionOutput(run.snapshot.sessionId, event.output),
                            };
                        }
                        const row = historyRowFromEvent(persistedEventFromAgentEvent(persistedSource, contentCap));
                        if (row) attemptRows.push(row);
                        if (compacted || replayUserTurns != null) {
                            partialNativeReplayUserTurns = Math.max(0, countUserRows(replay) - dropped) + 1 + steersDelivered;
                        }
                    }
                    } catch (nativeErr) {
                        if (!recordedOpenCodeFailure && !signal.aborted && isOpenCodeFreeNativeTurn && isBuiltInProxyActive()) {
                            const mihomo = getMihomoManager();
                            if (mihomo) {
                                const oc = classifyOpenCodeRotatableError({ endpoint: target.endpoint, error: nativeErr });
                                if (oc.rotatable && (oc.kind === 'rate_limited' || oc.kind === 'geo_blocked' || oc.kind === 'dead')) {
                                    const resolved = attemptedRoute;
                                    if (resolved?.nodeId) {
                                        await mihomo.recordOpenCodeTurnFailure(resolved.nodeId, target.model, oc.kind, oc.cooldownUntil);
                                    }
                                }
                            }
                        }
                        throw nativeErr;
                    }
                    signal.throwIfAborted();
                    if (attemptedRoute?.nodeId && !recordedOpenCodeFailure && isBuiltInProxyActive()) {
                        const mgr = getMihomoManager();
                        if (mgr && (attemptedRoute.effectiveRoute !== 'opencode-smart'
                            || mgr.getActiveOpenCodeNode()?.id === attemptedRoute.nodeId)) {
                            await mgr.recordOpenCodeTurnSuccess(attemptedRoute.nodeId, target.model,
                                snapshot.sessionId, requestStartedAt);
                        }
                    }
                    rows.push(...attemptRows);
                    partialNativeRows = [];
                    partialNativeTailText = '';
                    if (compacted || replayUserTurns != null) {
                        replayUserTurns = Math.max(0, countUserRows(replay) - dropped) + 1 + steersDelivered;
                    }
                };

                try {
                    await executeNativeAttempt({
                        endpoint: command.endpoint,
                        model: command.model,
                        key,
                        apiStyle: run.commandContext.apiStyle,
                        auth: run.commandContext.auth,
                    });
                } catch (primaryErr) {
                    const http = providerHttpStatus(primaryErr);
                    const httpStatus = http?.status ?? run.lastHttpStatus;
                    const rawText = http?.body || (primaryErr instanceof Error ? primaryErr.message : String(primaryErr));
                    const canFallback = !abort.signal.aborted
                        && !run.mutatingToolStarted
                        && run.edits.length === 0
                        && engineCfg.fallback?.enabled === true
                        && !!this.resolveFallback
                        && shouldTriggerFallbackModel(httpStatus, undefined, rawText);
                    if (!canFallback) throw primaryErr;
                    const fb = await this.resolveFallback!(engineCfg.fallback!.connectionId, engineCfg.fallback!.model).catch(() => null);
                    if (!fb || (fb.endpoint === command.endpoint && fb.model === command.model)) {
                        throw primaryErr;
                    }
                    // Reset partial output and retry cleanly on the configured Fallback Model.
                    run.text = '';
                    run.pendingTextDelta = '';
                    run.pendingThinkingDelta = '';
                    run.lastHttpStatus = undefined;
                    run.authFailure = false;
                    run.fallbackNotice = `Switched to fallback model ${fb.model} after rate limit (${command.model}).`;
                    this.emitThreadState(run.projectId, run.snapshot, run);
                    await executeNativeAttempt({ endpoint: fb.endpoint, model: fb.model, key: fb.key, apiStyle: fb.apiStyle, auth: fb.auth });
                }
            }
        } catch (error) {
            status = abort.signal.aborted ? 'stopped' : 'failed';
            if (status === 'failed') {
                const http = providerHttpStatus(error);
                const httpStatus = http?.status ?? run.lastHttpStatus;
                const rawText = http?.body || (error instanceof Error ? error.message : String(error));
                const agySecret = run.engineId === 'antigravity' && this.resolveAntigravityAuth
                    ? (await this.resolveAntigravityAuth().catch(() => undefined))?.apiKey
                    : undefined;
                const bridgeToken = this.cliMcpBridges.get(`${project.id}:${snapshot.sessionId}`)?.bridge.token;
                const safeDetail = redactAntigravitySecrets(
                    key ? rawText.replaceAll(key, '[redacted]') : rawText,
                    [agySecret, bridgeToken],
                ).trim().slice(0, 1024);
                if (isOfflineMode() && !isLocalModelEndpoint(command.endpoint)) {
                    run.errorKey = 'errOffline';
                } else {
                    const httpKind = httpStatus ? classifyProviderHttpError(httpStatus, safeDetail) : 'other';
                    const kind = httpKind === 'other' && GEO_BLOCK_TEXT_RE.test(safeDetail) ? 'geoBlocked' : httpKind;
                    if (kind === 'geoBlocked') {
                        run.errorKey = 'errGeoBlocked';
                        run.authFailure = false;
                    } else if (kind === 'auth') {
                        run.errorKey = 'errAuth';
                        run.authFailure = true;
                    } else if (kind === 'rateLimited') {
                        run.errorKey = 'errRateLimited';
                    } else {
                        const explained = explainError(safeDetail, httpStatus);
                        if (explained) run.errorKey = explained.valueKey;
                        else if (run.authFailure) run.errorKey = 'errAuth';
                    }
                }
                if (safeDetail) run.errorDetail = safeDetail;
            }
        } finally {
            run.setWorkWatchdogPaused = undefined;
            clearTimeout(activeTimer);
        }

        this.closeOpenThinkingStep(run);
        this.flushDeltas(run);

        let persistedLocalHistory = snapshot.localHistory;
        let persistedSummary = snapshot.summary;
        let persistedReplayUserTurns = snapshot.replayUserTurns;
        if (status === 'complete') {
            persistedLocalHistory = [...snapshot.localHistory, ...rows];
            persistedSummary = summary;
            persistedReplayUserTurns = replayUserTurns;
        } else if (run.engineId === 'xratu') {
            const trimmedTail = partialNativeTailText.trim();
            const madeProgress = partialNativeRows.length > 0 || trimmedTail.length > 0 || run.edits.length > 0;
            if (!madeProgress && status === 'failed') {
                persistedLocalHistory = [...snapshot.localHistory, ...rows];
                if (replayUserTurns != null) persistedReplayUserTurns = replayUserTurns + countUserRows(rows);
            } else if (madeProgress) {
                const recovered: LocalSessionSnapshot['localHistory'] = [...rows, ...partialNativeRows];
                if (trimmedTail.length > 0) {
                    recovered.push({ role: 'assistant', content: trimmedTail.slice(0, persistContentCap ?? outputLimit) });
                }
                persistedLocalHistory = [...snapshot.localHistory, ...recovered];
                persistedSummary = summary;
                if (partialNativeReplayUserTurns !== undefined) {
                    persistedReplayUserTurns = partialNativeReplayUserTurns;
                }
            }
        } else {
            const cliTail = run.text.slice(cliTextSavedToHistory).trim();
            if (status === 'failed' || rows.length > 1 || cliTail.length > 0 || run.edits.length > 0) {
                const recovered: LocalSessionSnapshot['localHistory'] = [...rows];
                if (cliTail.length > 0) {
                    recovered.push({ role: 'assistant', content: cliTail.slice(0, outputLimit) });
                }
                persistedLocalHistory = [...snapshot.localHistory, ...recovered];
                if (replayUserTurns != null) persistedReplayUserTurns = replayUserTurns + countUserRows(recovered);
            }
        }

        const finalSnapshot: SavedThread = {
            ...run.snapshot,
            engineSession: {
                engineId: run.engineId,
                ...(run.nativeSessionId && run.engineId !== 'xratu' ? { nativeSessionId: run.nativeSessionId } : {}),
                workspace: run.workspace,
                ...(run.nativeSessionId && run.engineId === 'opencode' && { opencodeWorkspaceBound: true }),
            },
            summary: persistedSummary,
            replayUserTurns: persistedReplayUserTurns,
            localHistory: persistedLocalHistory,
            uiHistory: [...run.snapshot.uiHistory, this.assistantRow(run, status)],
            pendingTurn: null,
        };
        try {
            const saved = await store.save(snapshot.sessionId, finalSnapshot, undefined, persistContentCap);
            if (saved) finalSnapshot.title = saved.meta.title;
            await this.updateThreadMeta(run.projectId, snapshot.sessionId, meta => ({
                ...meta,
                lastCompletedRun: { id: run.id, status },
                ...(status !== 'complete' && status !== 'failed' ? { lastReadRunId: run.id } : {}),
            }));
        } catch {
            // The accepted prompt and pending marker are already durable.
        }

        // Arm usage-limit recovery (and auto-resume if enabled) when a turn fails due to rate/usage limits.
        if (status === 'failed') {
            const errMsg = run.errorDetail ?? '';
            const isUsageLimit = run.errorKey === 'errRateLimited'
                || /(rate.?limit|usage.?limit|quota.?exceeded|too many requests|429|limit reached|hit your limit|resets in|try again (at|in))/i.test(errMsg);
            if (isUsageLimit) {
                const stoppedAt = Date.now();
                const resetAt = this.extractLimitResetAt(run.engineId, errMsg, stoppedAt);
                const engineCfg = this.getEngineConfig ? await this.getEngineConfig().catch(() => defaultEngineConfig) : defaultEngineConfig;
                const autoResumeEnabled = engineCfg.autoResumeOnLimit !== false;
                const canArm = Boolean(resetAt && Number.isFinite(Date.parse(resetAt)) && Date.parse(resetAt) > stoppedAt);
                const recovery: ThreadLimitRecovery = {
                    runId: run.id,
                    engineId: run.engineId,
                    resetAt,
                    stoppedAt,
                    autoResume: autoResumeEnabled && canArm,
                    ...(run.errorKey ? { errorCode: run.errorKey } : {}),
                    ...(errMsg ? { message: errMsg.slice(0, 512) } : {}),
                };
                this.limitRecoveries.set(snapshot.sessionId, {
                    recovery,
                    project,
                    store,
                    checkpointDir: run.checkpointDir,
                    commandContext: run.commandContext,
                    engineId: run.engineId,
                    mode: run.mode,
                    ...(run.externalOrigin ? { externalOrigin: true } : {}),
                });
                if (recovery.autoResume) {
                    this.scheduleLimitAutoResume(snapshot.sessionId);
                }
            }
        } else if (status === 'complete') {
            this.clearLimitRecovery(snapshot.sessionId);
        }

        // The engine may finish while a correction is arriving. Deliver any
        // items it did not consume as follow-ups, in their original order.
        // If the turn failed, was stopped, or Offline blocks auto-launch, retain
        // unconsumed acknowledged items in persistent metadata so they are never lost.
        const unconsumedQueue = run.queued.map(item => ({ ...item, mode: 'queue' as const }));
        const shouldAutoLaunch = status === 'complete' && unconsumedQueue.length > 0 && !abort.signal.aborted;
        const updatedComposer = shouldAutoLaunch
            ? this.cachedThreadMeta(project.id, finalSnapshot.sessionId)?.composerModel
            : undefined;
        const canUseUpdatedComposer = Boolean(
            updatedComposer
            && (updatedComposer.engineId !== 'xratu'
                || !updatedComposer.connectionId
                || updatedComposer.connectionId === run.commandContext.connectionId),
        );
        const nextEngineId = canUseUpdatedComposer && updatedComposer ? updatedComposer.engineId : run.engineId;
        const offlineBlocksNext = isOfflineMode()
            && (nextEngineId !== 'xratu' || !isLocalModelEndpoint(run.commandContext.endpoint));

        if (!shouldAutoLaunch || offlineBlocksNext) {
            await this.persistQueuedItems(project.id, finalSnapshot.sessionId, unconsumedQueue);
        } else {
            await this.persistQueuedItems(project.id, finalSnapshot.sessionId, unconsumedQueue.slice(1));
        }
        if (this.active.get(snapshot.sessionId) === run) {
            this.active.delete(snapshot.sessionId);
        }
        this.emitThreadState(run.projectId, finalSnapshot);

        if (this.ecosystem) {
            void this.ecosystem.runLifecycleHooks({
                event: 'Stop',
                project,
                cwd: run.workspace,
                payload: {
                    projectId: project.id,
                    sessionId: finalSnapshot.sessionId,
                    runId: run.id,
                    status,
                    text: run.text.slice(0, 4000),
                },
            }).catch(() => undefined);
        }

        // Auto-launch the next queued follow-up turn if the user queued messages while busy.
        if (shouldAutoLaunch && !offlineBlocksNext) {
            const [nextItem, ...restQueue] = unconsumedQueue;
            const nextRunId = randomUUID();
            const nextModel = canUseUpdatedComposer && updatedComposer ? updatedComposer.model : run.commandContext.model;
            const nextConnectionId = nextEngineId === 'xratu'
                ? (canUseUpdatedComposer && updatedComposer?.connectionId ? updatedComposer.connectionId : run.commandContext.connectionId)
                : undefined;
            const launched = await this.launchTurn(
                project,
                store,
                finalSnapshot,
                run.checkpointDir,
                {
                    type: 'startTurn',
                    projectId: project.id,
                    sessionId: finalSnapshot.sessionId,
                    runId: nextRunId,
                    endpoint: run.commandContext.endpoint,
                    model: nextModel,
                    engineId: nextEngineId,
                    ...(nextConnectionId ? { connectionId: nextConnectionId } : {}),
                    ...(run.commandContext.thinkingLevel ? { thinkingLevel: run.commandContext.thinkingLevel } : {}),
                    mode: run.mode,
                    prompt: nextItem.text,
                },
                nextItem.text,
                undefined,
                run.commandContext.key,
                restQueue,
                run.commandContext.apiStyle,
                run.commandContext.auth,
                run.externalOrigin ? { externalOrigin: true } : undefined,
            );
            if (launched.status === 'error') {
                // Keep the unlaunched queue intact if launchTurn failed (e.g. Offline or turnBusy).
                await this.persistQueuedItems(project.id, finalSnapshot.sessionId, unconsumedQueue);
                this.emitThreadState(run.projectId, finalSnapshot);
            }
        }
    }
}
