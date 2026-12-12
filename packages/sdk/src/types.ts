export type XratuScope = 'read' | 'operate' | 'mcp' | 'admin';
export type XratuMode = 'plan' | 'ask' | 'auto-edit' | 'auto' | 'full';
export type XratuEngineId = 'xratu' | 'opencode' | 'claude' | 'codex' | 'antigravity';
export type XratuThinkingLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export interface XratuCapabilities {
    readonly browser: boolean;
    readonly keyring: boolean;
}

export interface XratuRuntimeState {
    readonly version: 1;
    readonly pid: number;
    readonly host: string;
    readonly port: number;
    readonly origin: string;
    readonly rpcUrl: string;
    readonly sseUrl: string;
    readonly mcpUrl: string;
    readonly startedAt: string;
    readonly appVersion: string;
    readonly headless?: boolean;
    readonly capabilities: XratuCapabilities;
}

export interface XratuHealth {
    readonly ok: boolean;
    readonly app: string;
    readonly version: string;
    readonly pid: number;
    readonly headless: boolean;
    readonly nativeHostPid?: number;
    readonly currentSeq?: number;
    readonly capabilities: XratuCapabilities;
    /** Optional API extensions supported by this server build. */
    readonly apiFeatures?: readonly string[];
}

export interface XratuConnectOptions {
    /** Explicit server origin, e.g. http://127.0.0.1:43111 (falls back to XRATU_URL or runtime-state.json). */
    readonly url?: string;
    /** Explicit Bearer token (falls back to XRATU_TOKEN or local-api-secret). */
    readonly token?: string;
    /** Explicit Xratu userData directory for runtime discovery (falls back to XRATU_DATA_DIR or OS default). */
    readonly dataDir?: string;
    /** Optional mode ceiling sent via Xratu-Mode-Limit header (can only narrow the token ceiling). */
    readonly modeLimit?: XratuMode;
    /** Optional caller recursion depth sent via Xratu-Caller-Depth header. */
    readonly callerDepth?: number;
    /** Custom fetch implementation for testing or proxying. */
    readonly fetchImpl?: typeof fetch;
    /** Default request timeout in milliseconds (default 60000). */
    readonly timeoutMs?: number;
    /** Built-in proxy use for high-level SDK turns (default false). Desktop settings are unchanged. */
    readonly builtinProxyEnabled?: boolean;
}

export interface XratuCommand {
    readonly type: string;
    readonly [key: string]: unknown;
}

export interface XratuReply {
    readonly status: string;
    readonly [key: string]: unknown;
}

export interface XratuErrorReply extends XratuReply {
    readonly status: 'error';
    readonly code: string;
    readonly detailKey?: string;
    readonly detail?: string;
}

export interface XratuProject {
    readonly id: string;
    readonly name: string;
    readonly path: string;
    readonly scratch?: boolean;
    readonly sessionId?: string;
    readonly gitBranch?: string;
    readonly connection?: {
        readonly endpoint: string;
        readonly model: string;
        readonly auth?: string;
    };
    readonly modelOverride?: {
        readonly connectionId: string;
        readonly model: string;
    };
}

export interface XratuConnection {
    readonly id: string;
    readonly providerId: string;
    readonly label: string;
    readonly endpoint: string;
    readonly model: string;
    readonly auth?: string;
    readonly maskedKey?: string;
}

export interface XratuSnapshot {
    readonly locale: 'en' | 'fa';
    readonly connections?: readonly XratuConnection[];
    readonly activeConnectionId?: string | null;
    readonly engineConfig?: {
        readonly activeEngine: XratuEngineId;
        readonly [key: string]: unknown;
    };
    readonly projects: readonly XratuProject[];
    readonly selectedFolderAvailable: boolean;
    readonly [key: string]: unknown;
}

export interface XratuPendingApprovalItem {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly args?: Record<string, unknown>;
    readonly reason?: string;
    readonly diff?: {
        readonly file: string;
        readonly added: number;
        readonly removed: number;
        readonly lines: readonly string[];
    };
}

export interface XratuPendingApproval {
    readonly approvalId: string;
    readonly approvals: readonly XratuPendingApprovalItem[];
    readonly createdAt: number;
}

export interface XratuPendingQuestionItem {
    readonly id: string;
    readonly header?: string;
    readonly question: string;
    readonly multiSelect?: boolean;
    readonly options: readonly { readonly label: string; readonly description?: string; readonly recommended?: boolean }[];
}

export interface XratuPendingQuestion {
    readonly questionId: string;
    readonly questions: readonly XratuPendingQuestionItem[];
    readonly createdAt: number;
}

export interface XratuPendingSecretRequest {
    readonly requestId: string;
    readonly label: string;
    readonly reason: string;
    readonly url?: string;
    readonly delivery: 'file';
    readonly fields?: readonly {
        readonly name: string;
        readonly label: string;
        readonly secret?: boolean;
        readonly placeholder?: string;
    }[];
    readonly createdAt: number;
}

export interface XratuThreadMessage {
    readonly id: string;
    readonly role: 'user' | 'assistant';
    readonly content: string;
    readonly status: 'complete' | 'stopped' | 'failed' | 'interrupted';
    readonly errorKey?: string;
    readonly errorDetail?: string;
    readonly usage?: {
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly cachedTokens?: number;
        readonly contextWindow?: number;
    };
    readonly edits?: readonly Record<string, unknown>[];
    readonly steps?: readonly Record<string, unknown>[];
    readonly [key: string]: unknown;
}

export interface XratuActiveRun {
    readonly id: string;
    readonly text: string;
    readonly stopping: boolean;
    readonly mode: XratuMode;
    readonly engineId?: XratuEngineId;
    readonly createdAt: number;
    readonly pendingApproval?: XratuPendingApproval | null;
    readonly pendingQuestion?: XratuPendingQuestion | null;
    readonly pendingSecretRequest?: XratuPendingSecretRequest | null;
    readonly [key: string]: unknown;
}

export interface XratuThreadSnapshot {
    readonly externalOrigin?: boolean;
    readonly projectId: string;
    readonly sessionId: string | null;
    readonly title?: string | null;
    readonly model: string | null;
    readonly engineId?: XratuEngineId;
    readonly proxyRoute?: import('./proxy-types.js').XratuProxyRoute;
    readonly messages: readonly XratuThreadMessage[];
    readonly run: XratuActiveRun | null;
    readonly worktreePath?: string;
    readonly worktreeBranch?: string;
    readonly [key: string]: unknown;
}

export interface XratuServiceEvent {
    readonly type: string;
    readonly seq: number;
    readonly [key: string]: unknown;
}

export interface XratuRunOptions {
    /** Override the client's built-in proxy policy for this turn (default false). */
    readonly builtinProxyEnabled?: boolean;
    /** Explicit Xratu-managed route; takes priority over the client's on/off default. */
    readonly proxyRoute?: import('./proxy-types.js').XratuProxyRoute;
    readonly prompt: string;
    /** Caller-owned UUID, useful for recovering/cancelling a start whose HTTP response was lost. */
    readonly runId?: string;
    /** Existing project ID. If omitted, `projectPath` is opened or the active/scratch project is used. */
    readonly projectId?: string;
    /** Filesystem path to open as a project before running. */
    readonly projectPath?: string;
    /** Existing thread session ID to continue. Omit to start a fresh thread. */
    readonly sessionId?: string;
    /** Create a new thread when `sessionId` is omitted (default true). */
    readonly newThread?: boolean;
    /** Engine to execute with (defaults to Xratu's active engine). */
    readonly engineId?: XratuEngineId;
    /** Saved connection ID (when using the built-in `xratu` engine). */
    readonly connectionId?: string;
    /** Explicit model ID override. */
    readonly model?: string;
    /** Explicit endpoint override (normally inferred from connectionId / active connection). */
    readonly endpoint?: string;
    /** Execution boundary mode (defaults to 'ask', bounded by caller modeLimit). */
    readonly mode?: XratuMode;
    /** Reasoning effort level. */
    readonly thinkingLevel?: XratuThinkingLevel;
    /** Optional automatic approval handler invoked whenever a tool approval pauses the run. */
    readonly onApproval?: (
        approval: XratuPendingApproval,
    ) => Promise<'once' | 'session' | 'project' | 'deny' | { decision: 'once' | 'session' | 'project' | 'deny'; feedback?: string }>;
}

export interface XratuRunWaitResult {
    readonly outcome: 'completed' | 'failed' | 'stopped' | 'interrupted' | 'needs_approval' | 'needs_answer' | 'needs_secret' | 'timeout';
    readonly projectId: string;
    readonly sessionId: string;
    readonly runId: string;
    readonly text: string;
    readonly thread: XratuThreadSnapshot;
    readonly pendingApproval?: XratuPendingApproval | null;
    readonly pendingQuestion?: XratuPendingQuestion | null;
    readonly pendingSecretRequest?: XratuPendingSecretRequest | null;
}

export interface XratuMcpTool {
    readonly name: string;
    readonly title?: string;
    readonly description?: string;
    readonly inputSchema?: Record<string, unknown>;
    readonly annotations?: Record<string, unknown>;
}

export interface XratuMcpCallResult {
    readonly content: readonly { readonly type: string; readonly text?: string; readonly [key: string]: unknown }[];
    readonly structuredContent?: unknown;
    readonly isError?: boolean;
}

export class XratuApiError extends Error {
    constructor(
        message: string,
        public readonly code: string,
        public readonly httpStatus?: number,
        public readonly details?: unknown,
    ) {
        super(message);
        this.name = 'XratuApiError';
    }
}
