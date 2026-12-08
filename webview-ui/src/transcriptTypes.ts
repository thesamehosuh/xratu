import type { SubagentTrace, SubagentApprovalSource } from '../../packages/engine/src/subagentObservation';
import type { ResearchEvidence } from '../../src/web/types';
import type { TokenUsage } from './composerTypes';

/** One completed edit call to diff: the raw tool args text (JSON as the
 *  tool sent it), the server-side tool_call id for snapshot lookup, and the
 *  tool's result text (distinguishes a create from an overwrite). */
export interface OpenDiffEdit {
    tool?: string;
    args: string;
    callId?: string;
    result?: string;
}

export type ConnectionStatus = 'connected' | 'error' | 'disconnected';

/** Attachment metadata persisted in history (no base64). */
export interface AttachmentMeta {
    name: string;
    mime_type: string;
    size: number;
    /** Workspace-relative path of a reference attachment (metadata only). */
    path?: string;
    /** UI-only preview for the just-sent message; never persisted/restored from host history. */
    previewDataUrl?: string;
}

/**
 * An image a TOOL returned (an MCP screenshot, rendered output). Carried as a
 * ready `data:` URL so the row renders it with a plain `<img src>`.
 *
 * Live-run only: the host persists image METADATA, never the payload, so a
 * restored session shows the text note without the picture (see
 * `historyRows.toolResultReplayText`).
 */
export interface ToolImageView {
    mimeType: string;
    dataUrl: string;
    caption?: string;
}

export type ApprovalResolution = 'approved' | 'rejected' | 'mixed';

export type StepKind = 'thinking' | 'toolCall' | 'toolResult' | 'text' | 'compacted';

/** One item of the session task list ("the list IS the plan"). Mirrors the
 *  host-side TaskListItem (extension/src/taskList.ts). */
export type TaskListStatus = 'pending' | 'in_progress' | 'completed';

export interface TaskListItem {
    label: string;
    status: TaskListStatus;
}

export interface ApprovalDiff {
    file: string;
    added: number;
    removed: number;
    lines: string[];
}

export interface ApprovalItem {
    tool_call_id: string;
    tool_name: string;
    args?: any;
    diff?: ApprovalDiff | null;
    sessionKind?: string | null;
    reason?: string;
    suggestedRule?: string;
    elicitation?: {
        serverName: string;
        mode: 'form' | 'url';
        message?: string;
        url?: string;
    };
}

export interface ApprovalPayload {
    source?: SubagentApprovalSource;
    approval_id: string;
    approvals: ApprovalItem[];
    preDenied?: Record<string, boolean>;
    resolution?: ApprovalResolution;
    allowSessionApproval?: boolean;
    allowProjectApproval?: boolean;
    projectApprovalLabel?: string;
    allowDenyFeedback?: boolean;
    denyPlaceholder?: string;
}

/** One choice on a decision card (`ask_user_question`). */
export interface DecisionOption {
    label: string;
    description?: string;
    /** The option the model recommends - rendered with a badge. */
    recommended?: boolean;
}

export interface DecisionBatchItem {
    id: string;
    header?: string;
    question: string;
    options: DecisionOption[];
    multiSelect?: boolean;
    allowCustomAnswer?: boolean;
}

export interface DecisionPayload {
    source?: SubagentApprovalSource;
    multiSelect?: boolean;
    minItems?: number;
    maxItems?: number;
    allowCustomAnswer?: boolean;
    decision_id: string;
    /** Short card header from the model; falls back to a generic label. */
    header?: string;
    question: string;
    options: DecisionOption[];
    /** Optional multi-question batch (Codex requestUserInput, Claude AskUserQuestion, OpenCode form). */
    batch?: DecisionBatchItem[];
    /** True once the card settled (pick, free text, or dismiss). */
    answered?: boolean;
    /** Picked label / custom answer text; null = dismissed without a pick. */
    answer?: string | null;
}

export interface SecretRequestFieldPayload {
    name: string;
    label: string;
    placeholder?: string;
    secret?: boolean;
}

export interface SecretRequestPayload {
    requestId: string;
    label: string;
    reason: string;
    url?: string;
    placeholder?: string;
    delivery: 'file';
    fields?: SecretRequestFieldPayload[];
    status?: 'pending' | 'saved' | 'declined' | 'cancelled' | 'timed_out' | 'error';
}

export type SecretRequestAnswerCallback = (
    requestId: string,
    answer:
        | { action: 'save'; secret?: string; values?: Record<string, string> }
        | { action: 'decline' },
) => void | Promise<{ ok: true } | { ok: false; reason?: string }>;

/** How a terminal call ended up running in the background. */
export interface BackgroundStep {
    /** Server-side job id the `process` tool acts on. */
    jobId: string;
    /** True when the USER pressed the button rather than the model passing
     *  background=true - rendered differently so the transcript records who
     *  made the call. */
    byUser: boolean;
}

export interface Step {
    /** Structured, bounded child activity; separate from the parent prompt. */
    subagent?: SubagentTrace;
    id: string;
    kind: StepKind;
    /** Final answer segment; later bookkeeping/reasoning cannot move it into Activity. */
    final?: boolean;
    tool?: string;
    text: string;
    open?: boolean;
    /** Server-side tool_call_id; results pair onto the call with the same id. */
    callId?: string;
    /** Filled when the matching tool_result arrives (Cline-style paired row). */
    result?: string;
    isError?: boolean;
    research?: ResearchEvidence;
    structuredContent?: Record<string, unknown>;
    /** Child run ended before this tool returned an authoritative result. */
    interrupted?: boolean;
    /** Images the tool returned with its result (MCP screenshots). */
    images?: ToolImageView[];
    /** Live output streamed WHILE a long tool (terminal command) runs, shown
     *  under the call row until the final result replaces it. */
    live?: string;
    /** Set once this terminal call was moved to the background - by the model
     *  (background=true) or by the user pressing "Run in background". The row
     *  stays interactive: it can still be stopped, and it no longer offers
     *  the background button. */
    background?: BackgroundStep;
    canBackground?: boolean;
    downloadId?: string;
    backgroundOutcome?: { output: string; status: 'exited' | 'killed' | 'failed'; exitCode: number | null };
    /** Wall-clock span of an activity (webview-side timing). */
    startedAt?: number;
    endedAt?: number;
    /** Final host-rendered markdown for a 'text' segment (applied by
     *  fullResponse when segmentsHtml lines up with the streamed steps). */
    html?: string;
}

export type MessageStatus = 'streaming' | 'done' | 'error';

export interface ChatMessage {
    waitingForWork?: boolean;
    compacting?: boolean;
    requestId?: string;
    id: string;
    role: 'user' | 'assistant' | 'system';
    hidden?: boolean;
    // Raw text used while streaming and as a fallback.
    text: string;
    // Server-rendered, sanitized HTML (markdown / shiki) when available.
    renderedHtml?: string;
    steps: Step[];
    status: MessageStatus;
    tone?: 'info' | 'error' | 'pending' | 'divider';
    createdAt: number;
    approval?: ApprovalPayload;
    awaitingApproval?: boolean;
    /** Pending/answered decision cards from `ask_user_question` calls (one
     *  entry per question, in ask order - a turn may ask several). */
    decisions?: DecisionPayload[];
    /** Pending private input card from `request_secret` (sudo password, token, login). */
    secretRequest?: SecretRequestPayload;
    usage?: TokenUsage | null;
    /** Attachment metadata for user bubbles (no base64 - never persisted). */
    attachments?: AttachmentMeta[];
    /** Shadow-checkpoint sha taken just BEFORE this user turn ran - the
     *  restore point behind the bubble's restore action. */
    cp?: string;
    /** Webview-internal: this user turn was steered into a LIVE run
     *  (queued at the agent loop's next round) - renders with a badge. */
    steered?: boolean;
    /** Retry state for the in-flight request - shown as a countdown. */
    retryStatus?: { attempt: number; maxAttempts: number; nextRetryInMs: number; offline?: boolean } | null;
    /** Why the turn failed, when the bubble already carries streamed
     *  content (the reason must still be visible - red styling alone
     *  reads as a silent death). */
    errorText?: string;
    completedAt?: number;
}

interface ChangedFile {
    /** Workspace-relative path in git form (`/` separators). */
    path: string;
    /** Lines added (0 for untracked files - counting would read them all). */
    added: number;
    removed: number;
    /** Created after the checkpoint - untracked in the shadow index. */
    untracked: boolean;
    /** git reported the file as binary (numstat prints `-` for both counts). */
    binary: boolean;
}

export type ReviewChange = ChangedFile & { modifiedAt?: number };

export interface BackgroundJobView {
    jobId: string;
    command: string;
    running: boolean;
    uptimeSeconds: number;
    status?: 'running' | 'exited' | 'killed' | 'failed';
    exitCode?: number | null;
    startedAt?: number;
    finishedAt?: number;
    cwd?: string;
    pid?: number;
    output?: string;
    detached?: boolean;
}
