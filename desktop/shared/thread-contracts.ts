import { z } from 'zod';
import { connectionId, localEndpoint, modelName, thinkingLevelSchema } from './model-connection';
import { outputLimit, promptLimit } from './thread-limits';
import { imageAttachment, savedImage } from './image-attachment';
import { listWorkspaceFiles, savedTextFile, textFile } from './text-attachment';
import {
    antigravityAuthStateSchema,
    antigravityInstallStateSchema,
    childSessionViewSchema,
    cliEngineId,
    cliQuotaSnapshotSchema,
    cliServiceTierSchema,
    desktopEngineId,
    opencodeInstallStateSchema,
} from './orchestration-contracts';
import {
    browserFrameSchema, browserScopeSchema, browserStateSchema, downloadViewSchema, prViewSchema, routineViewSchema,
} from './workflow-contracts';
import { builtInProxyStatusSchema, proxyRouteSpecSchema } from './network';
import { appUpdateStateSchema } from './updater-contracts';

const id = z.uuid();
const opaqueId = z.string().min(1).max(128);
const messageStatus = z.enum(['complete', 'stopped', 'failed', 'interrupted']);
const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);

export const turnMode = z.enum(['ask', 'auto-edit', 'auto', 'plan', 'full']);
export type TurnMode = z.infer<typeof turnMode>;

export const diffPreview = z.strictObject({
    file: z.string().min(1).max(4096),
    added: z.int().min(0).max(50_000),
    removed: z.int().min(0).max(50_000),
    lines: z.array(z.string().max(32_769)).max(800).refine(lines =>
        lines.reduce((total, line) => total + line.length, 0) <= 140_000),
});
export type DiffPreview = z.infer<typeof diffPreview>;

export const editReceipt = z.strictObject({
    id,
    state: z.enum(['pending', 'approved', 'denied', 'applied', 'conflict', 'failed', 'interrupted', 'restoring', 'restored']),
    diff: diffPreview,
    toolName: z.string().max(64).optional(),
    created: z.boolean().optional(),
});
export type EditReceipt = z.infer<typeof editReceipt>;

export const threadStep = z.strictObject({
    id: opaqueId,
    kind: z.enum(['thinking', 'toolCall', 'text', 'compacted']),
    tool: z.string().max(128).optional(),
    callId: opaqueId.optional(),
    text: z.string().max(outputLimit),
    result: z.string().max(outputLimit).optional(),
    live: z.string().max(65_536).optional(),
    isError: z.boolean().optional(),
    startedAt: timestamp.optional(),
    endedAt: timestamp.optional(),
    downloadId: opaqueId.optional(),
    background: z.strictObject({
        jobId: opaqueId,
        byUser: z.boolean(),
    }).optional(),
});
export type ThreadStep = z.infer<typeof threadStep>;

export const pendingApprovalItem = z.strictObject({
    toolCallId: opaqueId,
    toolName: z.string().min(1).max(128),
    args: z.record(z.string(), z.unknown()).optional(),
    sessionKind: z.string().max(128).nullable().optional(),
    diff: diffPreview.optional(),
    editId: id.optional(),
    reason: z.string().max(1000).optional(),
    suggestedRule: z.string().max(512).optional(),
    elicitation: z.strictObject({
        serverName: z.string().max(128),
        mode: z.enum(['form', 'url']),
        message: z.string().max(2000).optional(),
        url: z.string().max(2048).optional(),
    }).optional(),
    outsideWorkspace: z.boolean().optional(),
});
export type PendingApprovalItem = z.infer<typeof pendingApprovalItem>;

export const pendingQuestionOption = z.strictObject({
    id: z.string().min(1).max(128).optional(),
    label: z.string().min(1).max(300),
    description: z.string().max(800).optional(),
    recommended: z.boolean().optional(),
});
export type PendingQuestionOption = z.infer<typeof pendingQuestionOption>;

export const pendingQuestionItem = z.strictObject({
    id: opaqueId,
    header: z.string().max(160).optional(),
    question: z.string().min(1).max(4000),
    multiSelect: z.boolean().optional(),
    options: z.array(pendingQuestionOption).max(24),
});
export type PendingQuestionItem = z.infer<typeof pendingQuestionItem>;

export const pendingQuestionBatch = z.strictObject({
    questionId: opaqueId,
    questions: z.array(pendingQuestionItem).min(1).max(12),
    createdAt: timestamp,
    source: desktopEngineId.optional(),
});
export type PendingQuestionBatch = z.infer<typeof pendingQuestionBatch>;

export const pendingSecretRequestField = z.strictObject({
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/),
    label: z.string().min(1).max(120),
    placeholder: z.string().max(160).optional(),
    secret: z.boolean().optional(),
});
export type PendingSecretRequestField = z.infer<typeof pendingSecretRequestField>;

export const pendingSecretRequest = z.strictObject({
    requestId: opaqueId,
    label: z.string().min(1).max(120),
    reason: z.string().min(1).max(2000),
    url: z.string().max(2048).optional(),
    placeholder: z.string().max(160).optional(),
    delivery: z.literal('file'),
    fields: z.array(pendingSecretRequestField).min(1).max(8).optional(),
    createdAt: timestamp,
    source: desktopEngineId.optional(),
});
export type PendingSecretRequest = z.infer<typeof pendingSecretRequest>;

export const proposedPlan = z.strictObject({
    markdown: z.string().max(outputLimit),
    approved: z.boolean().optional(),
});
export type ProposedPlan = z.infer<typeof proposedPlan>;

export const promptSuggestion = z.strictObject({
    runId: opaqueId,
    text: z.string().min(1).max(600),
    engineId: desktopEngineId,
});
export type PromptSuggestion = z.infer<typeof promptSuggestion>;

export const threadGoal = z.strictObject({
    objective: z.string().min(1).max(4000),
    status: z.enum(['active', 'paused']),
    engineId: desktopEngineId.optional(),
});
export type ThreadGoal = z.infer<typeof threadGoal>;

export const subagentAttribution = z.strictObject({
    sessionId: opaqueId,
    profile: z.string().min(1).max(64),
    description: z.string().max(256),
});
export type SubagentAttribution = z.infer<typeof subagentAttribution>;

export const pendingApprovalBatch = z.strictObject({
    approvalId: opaqueId,
    approvals: z.array(pendingApprovalItem).min(1).max(32),
    createdAt: timestamp,
    subagent: subagentAttribution.optional(),
});
export type PendingApprovalBatch = z.infer<typeof pendingApprovalBatch>;

export const turnUsage = z.strictObject({
    inputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
    cachedTokens: z.number().int().min(0).optional(),
    contextWindow: z.number().int().min(0).optional(),
    estimated: z.boolean().optional(),
});
export type TurnUsage = z.infer<typeof turnUsage>;

export const queuedTurnItem = z.strictObject({
    id: opaqueId,
    text: z.string().min(1).max(promptLimit),
    mode: z.enum(['steer', 'queue']),
    createdAt: timestamp,
});
export type QueuedTurnItem = z.infer<typeof queuedTurnItem>;

export const backgroundJobView = z.strictObject({
    jobId: opaqueId,
    command: z.string().max(4096),
    running: z.boolean(),
    uptimeSeconds: z.number().int().min(0),
    detached: z.boolean().optional(),
    status: z.enum(['running', 'exited', 'killed', 'failed']),
    exitCode: z.number().int().nullable(),
    startedAt: timestamp,
    finishedAt: timestamp.optional(),
    cwd: z.string().max(4096).optional(),
    pid: z.number().int().optional(),
    output: z.string().max(24_000).optional(),
});
export type DesktopBackgroundJobView = z.infer<typeof backgroundJobView>;

const filesRead = z.array(z.string().max(4096)).max(64);
export const threadMessage = z.strictObject({
    hermes: z.strictObject({
        text: z.string().max(promptLimit),
        toolId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
        review: z.boolean().optional(),
    }).optional(),
    id,
    role: z.enum(['user', 'assistant']),
    content: z.string().max(outputLimit),
    status: messageStatus,
    authFailure: z.literal(true).optional(),
    errorKey: z.string().max(64).optional(),
    errorDetail: z.string().max(1024).optional(),
    createdAt: timestamp.optional(),
    filesRead: filesRead.optional(),
    edit: editReceipt.optional(),
    edits: z.array(editReceipt).max(64).optional(),
    steps: z.array(threadStep).max(200).optional(),
    usage: turnUsage.optional(),
    mode: turnMode.optional(),
    engineId: desktopEngineId.optional(),
    fallbackNotice: z.string().max(512).optional(),
    steered: z.boolean().optional(),
    steerAfter: z.strictObject({
        runId: id,
        stepId: z.string().max(256).optional(),
        textLength: z.number().int().min(0).max(outputLimit),
    }).optional(),
    image: savedImage.optional(),
    textFile: savedTextFile.optional(),
    proposedPlan: proposedPlan.optional(),
});
export type ThreadMessage = z.infer<typeof threadMessage>;
export type MessageStatus = z.infer<typeof messageStatus>;

export const activeRunSnapshot = z.strictObject({
    id,
    text: z.string().max(outputLimit),
    stopping: z.boolean(),
    waitingForWork: z.literal(true).optional(),
    filesRead,
    mode: turnMode,
    engineId: desktopEngineId.optional(),
    fallbackNotice: z.string().max(512).optional(),
    createdAt: timestamp,
    edit: editReceipt.optional(),
    edits: z.array(editReceipt).max(64).optional(),
    steps: z.array(threadStep).max(200).optional(),
    pendingApproval: pendingApprovalBatch.nullable().optional(),
    pendingQuestion: pendingQuestionBatch.nullable().optional(),
    pendingSecretRequest: pendingSecretRequest.nullable().optional(),
    proposedPlan: proposedPlan.optional(),
    usage: turnUsage.optional(),
    queued: z.array(queuedTurnItem).max(16).optional(),
    compacting: z.boolean().optional(),
});
export type ActiveRunSnapshot = z.infer<typeof activeRunSnapshot>;

export const threadForkOrigin = z.strictObject({
    sessionId: id,
    title: z.string().max(128),
    boundary: z.strictObject({ id, role: z.enum(['user', 'assistant']) }).optional(),
});

export const composerModelSelection = z.strictObject({
    engineId: desktopEngineId,
    model: modelName,
    connectionId: connectionId.optional(),
}).refine(selection => selection.engineId === 'xratu' || !selection.connectionId);
export type ComposerModelSelection = z.infer<typeof composerModelSelection>;

export const threadLimitRecovery = z.strictObject({
    runId: id,
    engineId: desktopEngineId,
    resetAt: z.string().min(1).max(64).nullable(),
    stoppedAt: timestamp,
    autoResume: z.boolean(),
    errorCode: z.string().max(128).optional(),
    message: z.string().max(512).optional(),
});
export type ThreadLimitRecovery = z.infer<typeof threadLimitRecovery>;

export const threadSnapshot = z.strictObject({
    externalOrigin: z.boolean().optional(),
    projectId: id,
    sessionId: id.nullable(),
    title: z.string().max(128).nullable().optional(),
    model: z.string().max(256).nullable(),
    engineId: desktopEngineId.optional(),
    defaultMode: turnMode.optional(),
    composerModel: composerModelSelection.optional(),
    messages: z.array(threadMessage).max(40),
    run: activeRunSnapshot.nullable(),
    queued: z.array(queuedTurnItem).max(16).optional(),
    usage: turnUsage.optional(),
    sessionGrants: z.array(z.string().max(128)).max(64).optional(),
    worktreePath: z.string().min(1).max(4096).optional(),
    worktreeBranch: z.string().min(1).max(256).optional(),
    pinnedAt: timestamp.optional(),
    snoozedUntil: timestamp.optional(),
    settledAt: timestamp.optional(),
    archivedAt: timestamp.optional(),
    forkedFrom: threadForkOrigin.optional(),
    sideChatOf: threadForkOrigin.optional(),
    childSessionCount: z.int().min(0).optional(),
    proxyRoute: proxyRouteSpecSchema.optional(),
    promptSuggestion: promptSuggestion.nullable().optional(),
    goal: threadGoal.nullable().optional(),
    limitRecovery: threadLimitRecovery.nullable().optional(),
    fastMode: z.boolean().optional(),
    serviceTier: cliServiceTierSchema.optional(),
});
export type ThreadSnapshot = z.infer<typeof threadSnapshot>;

export const threadPageSize = 40;
export const threadSummary = z.strictObject({
    hermes: z.boolean().optional(),
    id,
    projectId: id.optional(),
    title: z.string().max(128),
    updatedAt: timestamp,
    createdAt: timestamp.optional(),
    engineId: desktopEngineId.optional(),
    enginesUsed: z.array(desktopEngineId).max(4).optional(),
    lastAssistantStatus: messageStatus.optional(),
    unreadStatus: messageStatus.optional(),
    awaiting: z.enum(['approval', 'input']).optional(),
    active: z.boolean().optional(),
    waitingForWork: z.literal(true).optional(),
    runStartedAt: timestamp.optional(),
    needsAttention: z.boolean().optional(),
    worktreeBranch: z.string().min(1).max(256).optional(),
    pinnedAt: timestamp.optional(),
    snoozedUntil: timestamp.optional(),
    settledAt: timestamp.optional(),
    archivedAt: timestamp.optional(),
    forkedFrom: threadForkOrigin.optional(),
    sideChatOf: threadForkOrigin.optional(),
    activeChildren: z.int().min(0).optional(),
    activeChildEngines: z.array(desktopEngineId).max(16).optional(),
    messageCount: z.int().min(0).optional(),
    hasComposerModel: z.literal(true).optional(),
    proxyRoute: proxyRouteSpecSchema.optional(),
});
export type ThreadSummary = z.infer<typeof threadSummary>;

export const pendingAttentionItem = z.strictObject({
    externalOrigin: z.boolean().optional(),
    projectId: id,
    projectName: z.string().min(1).max(512),
    sessionId: id,
    threadTitle: z.string().max(128),
    runId: id,
    editId: opaqueId,
    file: z.string().min(1).max(4096),
    createdAt: timestamp,
    kind: z.enum(['edit', 'command', 'tool', 'secret']).optional(),
    approvalId: opaqueId.optional(),
    itemIds: z.array(opaqueId).max(64).optional(),
    count: z.int().min(1).max(64).optional(),
    targetComplete: z.boolean().optional(),
    subagent: subagentAttribution.optional(),
});
export type PendingAttentionItem = z.infer<typeof pendingAttentionItem>;

export const listThreads = z.strictObject({ snapshotId: id.optional(), type: z.literal('listThreads'), projectId: id, offset: z.int().min(0) });
export const selectThread = z.strictObject({ type: z.literal('selectThread'), projectId: id, sessionId: id });
export const markThreadRead = z.strictObject({ type: z.literal('markThreadRead'), projectId: id, sessionId: id });
export const newThread = z.strictObject({ type: z.literal('newThread'), projectId: id, select: z.boolean().optional() });
export const renameThread = z.strictObject({
    type: z.literal('renameThread'),
    projectId: id,
    sessionId: id,
    title: z.string().trim().min(1).max(128),
});
export const deleteThread = z.strictObject({
    type: z.literal('deleteThread'),
    projectId: id,
    sessionId: id,
});
export const searchThreads = z.strictObject({
    type: z.literal('searchThreads'),
    projectId: id.optional(),
    query: z.string().trim().max(256),
});
export const threadNavigation = z.discriminatedUnion('type', [listThreads, selectThread, markThreadRead, newThread, renameThread, deleteThread, searchThreads]);
export type ThreadNavigation = z.infer<typeof threadNavigation>;

export const threadPage = z.strictObject({
    status: z.literal('threads'),
    snapshotId: id.optional(),
    projectId: id.optional(),
    selected: id.nullable(),
    active: id.nullable(),
    sessions: z.array(threadSummary).max(threadPageSize),
    nextOffset: z.int().min(1).nullable(),
});
export type ThreadPage = z.infer<typeof threadPage>;

export const threadSearchReply = z.strictObject({
    status: z.literal('threadSearch'),
    query: z.string().max(256),
    results: z.array(threadSummary.extend({ projectId: id })).max(60),
});
export type ThreadSearchReply = z.infer<typeof threadSearchReply>;

export const readThread = z.strictObject({ type: z.literal('readThread'), projectId: id, sessionId: id.optional() });
export const setComposerModel = z.strictObject({
    type: z.literal('setComposerModel'),
    projectId: id,
    sessionId: id.nullable(),
    selection: composerModelSelection,
});
export const startTurn = z.strictObject({
    proxyRoute: proxyRouteSpecSchema.optional(),
    endpoint: localEndpoint,
    model: modelName,
    connectionId: connectionId.optional(),
    engineId: desktopEngineId.optional(),
    thinkingLevel: thinkingLevelSchema.optional(),
    fastMode: z.boolean().optional(),
    serviceTier: cliServiceTierSchema.optional(),
    type: z.literal('startTurn'),
    projectId: id,
    sessionId: id.nullable(),
    runId: id,
    mode: turnMode.optional(),
    prompt: z.string().trim().max(promptLimit),
    image: imageAttachment.optional(),
    textFile: textFile.optional(),
}).refine(turn => turn.prompt.length > 0 || !!turn.image || !!turn.textFile);
export const stopTurn = z.strictObject({
    type: z.literal('stopTurn'),
    projectId: id,
    sessionId: id,
    runId: id,
});
const editTarget = { projectId: id, sessionId: id, runId: id, editId: id };
export const decideEdit = z.strictObject({ type: z.literal('decideEdit'), ...editTarget, approve: z.boolean() });
export const restoreEdit = z.strictObject({ type: z.literal('restoreEdit'), ...editTarget });

export const decideApproval = z.strictObject({
    type: z.literal('decideApproval'),
    projectId: id,
    sessionId: id,
    runId: id,
    approvalId: opaqueId,
    decisions: z.record(opaqueId, z.boolean()),
    sessionApprove: z.boolean().optional(),
    allowProject: z.boolean().optional(),
    feedback: z.string().trim().max(4000).optional(),
});
export const revokeSessionGrant = z.strictObject({
    type: z.literal('revokeSessionGrant'),
    projectId: id,
    sessionId: id,
    kind: z.string().max(128).optional(),
});
export const steerTurn = z.strictObject({
    type: z.literal('steerTurn'),
    projectId: id,
    sessionId: id,
    runId: id,
    itemId: opaqueId,
    text: z.string().trim().min(1).max(promptLimit),
    mode: z.enum(['steer', 'queue']),
});
export const updateQueuedTurn = z.strictObject({
    type: z.literal('updateQueuedTurn'),
    projectId: id,
    sessionId: id,
    runId: id,
    itemId: opaqueId,
    action: z.enum(['edit', 'cancel', 'steerNow']),
    text: z.string().trim().min(1).max(promptLimit).optional(),
});
export const backgroundTerminal = z.strictObject({
    type: z.literal('backgroundTerminal'),
    projectId: id,
    sessionId: id,
    runId: id,
    callId: opaqueId,
});
export const compactThread = z.strictObject({
    type: z.literal('compactThread'),
    projectId: id,
    sessionId: id,
    endpoint: localEndpoint,
    model: modelName,
    connectionId: connectionId.optional(),
    focus: z.string().trim().max(600).optional(),
});
export const rewindThread = z.strictObject({
    type: z.literal('rewindThread'),
    projectId: id,
    sessionId: id,
    turns: z.number().int().min(1).max(200).optional(),
    restoreFiles: z.boolean().optional(),
});
export const answerQuestion = z.strictObject({
    type: z.literal('answerQuestion'),
    projectId: id,
    sessionId: id,
    runId: id,
    questionId: opaqueId,
    answers: z.record(opaqueId, z.array(z.string().max(4000)).max(32)),
    cancelled: z.boolean().optional(),
});
export const answerSecretRequest = z.strictObject({
    type: z.literal('answerSecretRequest'),
    projectId: id,
    sessionId: id,
    runId: id,
    requestId: opaqueId,
    action: z.enum(['save', 'decline']),
    secret: z.string().min(1).max(65_536).optional(),
    values: z.record(
        z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/),
        z.string().min(1).max(65_536),
    ).optional(),
});
export const dismissPromptSuggestion = z.strictObject({
    type: z.literal('dismissPromptSuggestion'),
    projectId: id,
    sessionId: id,
    runId: opaqueId.optional(),
});
export const manageThreadGoal = z.strictObject({
    type: z.literal('manageThreadGoal'),
    projectId: id,
    sessionId: id,
    action: z.enum(['set', 'pause', 'resume', 'clear']),
    objective: z.string().trim().min(1).max(4000).optional(),
});
export const startCliReview = z.strictObject({
    type: z.literal('startCliReview'),
    projectId: id,
    sessionId: id.nullable(),
    runId: id,
    engineId: desktopEngineId.optional(),
    model: modelName.optional(),
    target: z.enum(['uncommitted', 'baseBranch', 'commit', 'custom']).optional(),
    ref: z.string().trim().max(256).optional(),
    instructions: z.string().trim().max(4000).optional(),
});
export const updateLiveSessionOptions = z.strictObject({
    type: z.literal('updateLiveSessionOptions'),
    projectId: id,
    sessionId: id,
    model: z.string().max(256).optional(),
    thinkingLevel: thinkingLevelSchema.optional(),
    mode: turnMode.optional(),
    fastMode: z.boolean().optional(),
    serviceTier: cliServiceTierSchema.optional(),
});
export const updateLimitRecovery = z.strictObject({
    type: z.literal('updateLimitRecovery'),
    projectId: id,
    sessionId: id,
    runId: id,
    resetAt: z.string().min(1).max(64).nullable(),
    autoResume: z.boolean(),
});
export const killBackgroundJob = z.strictObject({
    type: z.literal('killBackgroundJob'),
    jobId: opaqueId,
});
export const listBackgroundJobs = z.strictObject({
    type: z.literal('listBackgroundJobs'),
});

export const threadCommand = z.discriminatedUnion('type', [
    readThread, startTurn, stopTurn, decideEdit, restoreEdit, listWorkspaceFiles,
    decideApproval, revokeSessionGrant, steerTurn, updateQueuedTurn, backgroundTerminal, compactThread, rewindThread,
    answerQuestion, answerSecretRequest, dismissPromptSuggestion, manageThreadGoal, startCliReview, updateLiveSessionOptions, updateLimitRecovery,
]);
export type ThreadCommand = z.infer<typeof threadCommand>;
export type StartTurnInput = Omit<z.input<typeof startTurn>, 'type'>;
export type StopTurnInput = Omit<z.input<typeof stopTurn>, 'type'>;
export type DecideEditInput = Omit<z.input<typeof decideEdit>, 'type'>;
export type RestoreEditInput = Omit<z.input<typeof restoreEdit>, 'type'>;
export type DecideApprovalInput = Omit<z.input<typeof decideApproval>, 'type'>;
export type RevokeSessionGrantInput = Omit<z.input<typeof revokeSessionGrant>, 'type'>;
export type SteerTurnInput = Omit<z.input<typeof steerTurn>, 'type'>;
export type UpdateQueuedTurnInput = Omit<z.input<typeof updateQueuedTurn>, 'type'>;
export type BackgroundTerminalInput = Omit<z.input<typeof backgroundTerminal>, 'type'>;
export type CompactThreadInput = Omit<z.input<typeof compactThread>, 'type'>;
export type RewindThreadInput = Omit<z.input<typeof rewindThread>, 'type'>;
export type AnswerQuestionInput = Omit<z.input<typeof answerQuestion>, 'type'>;
export type AnswerSecretRequestInput = Omit<z.input<typeof answerSecretRequest>, 'type'>;
export type DismissPromptSuggestionInput = Omit<z.input<typeof dismissPromptSuggestion>, 'type'>;
export type ManageThreadGoalInput = Omit<z.input<typeof manageThreadGoal>, 'type'>;
export type StartCliReviewInput = Omit<z.input<typeof startCliReview>, 'type'>;
export type UpdateLiveSessionOptionsInput = Omit<z.input<typeof updateLiveSessionOptions>, 'type'>;
export type UpdateLimitRecoveryInput = Omit<z.input<typeof updateLimitRecovery>, 'type'>;

const eventSeq = z.int().min(1);
export const serviceEvent = z.discriminatedUnion('type', [
    z.strictObject({
        type: z.literal('runDelta'),
        seq: eventSeq,
        projectId: id,
        sessionId: id,
        runId: id,
        delta: z.string().min(1).max(outputLimit),
        channel: z.enum(['text', 'thinking', 'toolOutput']).optional(),
        callId: opaqueId.optional(),
    }),
    z.strictObject({
        type: z.literal('threadUpdated'),
        seq: eventSeq,
        projectId: id,
        sessionId: id,
        thread: threadSnapshot,
    }),
    z.strictObject({
        type: z.literal('threadsChanged'),
        seq: eventSeq,
        projectId: id,
    }),
    z.strictObject({
        type: z.literal('attentionChanged'),
        seq: eventSeq,
        items: z.array(pendingAttentionItem).max(64),
    }),
    z.strictObject({
        type: z.literal('threadNotice'),
        seq: eventSeq,
        projectId: id,
        sessionId: id,
        title: z.string().max(128),
        kind: z.enum(['complete', 'approval', 'input']),
        activate: z.boolean().optional(),
    }),
    z.strictObject({
        type: z.literal('backgroundJobsChanged'),
        seq: eventSeq,
        jobs: z.array(backgroundJobView).max(32),
    }),
    z.strictObject({
        type: z.literal('terminalData'),
        seq: eventSeq,
        terminalId: opaqueId,
        chunk: z.string().max(65_536),
    }),
    z.strictObject({
        type: z.literal('terminalExit'),
        seq: eventSeq,
        terminalId: opaqueId,
        code: z.number().int().nullable(),
    }),
    z.strictObject({
        type: z.literal('childSessionsChanged'),
        externalOrigin: z.boolean().optional(),
        seq: eventSeq,
        projectId: id,
        sessionId: id,
        sessions: z.array(childSessionViewSchema).max(64),
    }),
    z.strictObject({
        type: z.literal('browserUpdated'),
        seq: eventSeq,
        scope: browserScopeSchema.optional(),
        agentOpened: z.literal(true).optional(),
        state: browserStateSchema,
        frame: browserFrameSchema.optional(),
    }),
    z.strictObject({
        type: z.literal('pullRequestsChanged'),
        seq: eventSeq,
        projectId: id,
        sessionId: id,
        view: prViewSchema,
    }),
    z.strictObject({
        type: z.literal('downloadsChanged'),
        seq: eventSeq,
        downloads: z.array(downloadViewSchema).max(200),
    }),
    z.strictObject({
        type: z.literal('routinesChanged'),
        seq: eventSeq,
        routines: z.array(routineViewSchema).max(100),
    }),
    z.strictObject({
        type: z.literal('oauthChanged'),
        seq: eventSeq,
    }),
    z.strictObject({
        type: z.literal('proxyStateChanged'),
        seq: eventSeq,
        status: builtInProxyStatusSchema,
    }),
    z.strictObject({
        type: z.literal('opencodeInstallProgress'),
        seq: eventSeq,
        state: opencodeInstallStateSchema,
    }),
    z.strictObject({
        type: z.literal('antigravityInstallProgress'),
        seq: eventSeq,
        state: antigravityInstallStateSchema,
    }),
    z.strictObject({
        type: z.literal('antigravityAuthProgress'),
        seq: eventSeq,
        state: antigravityAuthStateSchema,
    }),
    z.strictObject({
        type: z.literal('catalogChanged'),
        seq: eventSeq,
        connectionId: connectionId.optional(),
        endpoint: z.string().max(2048).optional(),
    }),
    z.strictObject({
        type: z.literal('promptSuggestion'),
        seq: eventSeq,
        projectId: id,
        sessionId: id,
        suggestion: promptSuggestion.nullable(),
    }),
    z.strictObject({
        type: z.literal('cliQuotaUpdated'),
        seq: eventSeq,
        engineId: cliEngineId,
        quota: cliQuotaSnapshotSchema,
    }),
    z.strictObject({
        type: z.literal('appUpdateChanged'),
        seq: eventSeq,
        state: appUpdateStateSchema,
    }),
    z.strictObject({
        type: z.literal('snapshotChanged'),
        seq: eventSeq,
    }),
]);
export type ServiceEvent = z.infer<typeof serviceEvent>;
export type ServiceEventPayload =
    | Omit<Extract<ServiceEvent, { type: 'runDelta' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'threadUpdated' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'threadsChanged' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'attentionChanged' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'backgroundJobsChanged' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'terminalData' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'terminalExit' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'childSessionsChanged' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'browserUpdated' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'pullRequestsChanged' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'downloadsChanged' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'routinesChanged' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'oauthChanged' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'proxyStateChanged' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'opencodeInstallProgress' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'antigravityInstallProgress' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'antigravityAuthProgress' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'catalogChanged' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'promptSuggestion' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'cliQuotaUpdated' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'appUpdateChanged' }>, 'seq'>
    | Omit<Extract<ServiceEvent, { type: 'snapshotChanged' }>, 'seq'>;
