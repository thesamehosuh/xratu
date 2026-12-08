/**
 * Shared types for persistent, bidirectional CLI engine sessions
 * (Codex app-server, Claude Code control protocol, OpenCode v2 HTTP+SSE).
 */

import type { CliEngineId, CliParsedEvent, CliServiceTier, DesktopEngineId } from '../../../packages/engine/src/engines/cliEngines';
import type { ExecutionMode } from '../../../packages/engine/src/tooling/toolPolicy';
import type {
    AntigravityAuthStatus,
    CliEngineCapabilitiesView,
    CliEngineModelView,
    CliQuotaSnapshot,
    CliSlashCommandInfo,
} from '../../shared/orchestration-contracts';
import type { DiffPreview, PendingQuestionItem } from '../../shared/thread-contracts';

export const PROMPT_SUGGESTION_INSTRUCTION =
    'Predict the next message the user will send in this conversation. '
    + 'Reply with only that message, written as the user would type it, in under 20 words. '
    + 'Do not use tools. If there is no clear next step, reply with nothing.';

export interface CliApprovalRequest {
    requestId: string;
    toolName: string;
    args: Record<string, unknown>;
    diff?: DiffPreview;
    sessionKind?: string | null;
    reason?: string;
    suggestedRule?: string;
    outsideWorkspace?: boolean;
    elicitation?: {
        serverName: string;
        mode: 'form' | 'url';
        message?: string;
        url?: string;
    };
}

export interface CliApprovalDecision {
    approved: boolean;
    sessionApprove?: boolean;
    allowProject?: boolean;
    feedback?: string;
    cancelled?: boolean;
}

export interface CliQuestionRequest {
    questionId: string;
    source: DesktopEngineId;
    questions: PendingQuestionItem[];
}

export interface CliQuestionDecision {
    answers: Record<string, string[]>;
    cancelled?: boolean;
}

export interface CliMcpBridgeSpec {
    url: string;
    token: string;
    timeoutMs: number;
    configPath?: string;
}

export interface CliSessionCallbacks {
    onEvent: (event: CliParsedEvent) => void;
    onQuota?: (quota: CliQuotaSnapshot) => void;
    onSlashCommands?: (commands: CliSlashCommandInfo[]) => void;
    onApprovalRequest: (req: CliApprovalRequest) => Promise<CliApprovalDecision>;
    onQuestionRequest: (req: CliQuestionRequest) => Promise<CliQuestionDecision>;
    onProposedPlan?: (markdown: string) => void;
    onPromptSuggestion?: (text: string) => void;
    onSteerRejected?: (text: string, reason: string) => void;
    onGoalUpdate?: (goal: { objective: string; status: 'active' | 'paused' } | null) => void;
    onTitleChanged?: (title: string) => void;
}

export type NonFallbackCliReason =
    | 'policy'
    | 'offline'
    | 'ambiguous_admission'
    | 'interactive_required'
    | 'checkout_mismatch'
    | 'unsupported_version';

export class NonFallbackCliError extends Error {
    readonly nonFallback = true;
    constructor(
        readonly reason: NonFallbackCliReason,
        message: string,
    ) {
        super(message);
        this.name = 'NonFallbackCliError';
    }
}

export function isNonFallbackCliError(err: unknown): err is NonFallbackCliError {
    return Boolean(err && typeof err === 'object' && (err as { nonFallback?: unknown }).nonFallback === true);
}

export interface CliTurnRequest {
    prompt: string;
    cwd: string;
    mode: ExecutionMode;
    model?: string;
    reasoningEffort?: string;
    fastMode?: boolean;
    serviceTier?: CliServiceTier;
    nativeSessionId?: string;
    threadTitle?: string;
    imagePaths?: string[];
    additionalContext?: string;
    mcpBridge?: CliMcpBridgeSpec;
    codexConfigOverrides?: string[];
    hasManagedMcpConfig?: boolean;
    disableProjectConfig?: boolean;
    proxyRouteKey?: string;
    promptSuggestions?: boolean;
    /** Optional tool allowlist for restricted child subagents (enforced on native ACP requests). */
    allowedTools?: readonly string[];
    env?: NodeJS.ProcessEnv;
    signal: AbortSignal;
}

export interface CliLiveOptionsUpdate {
    model?: string;
    reasoningEffort?: string;
    mode?: ExecutionMode;
    fastMode?: boolean;
    serviceTier?: CliServiceTier;
}

export interface CliTurnHandle {
    steer: (text: string) => Promise<boolean>;
    interrupt: () => Promise<void>;
    updateLiveOptions?: (opts: CliLiveOptionsUpdate) => Promise<boolean>;
    done: Promise<{
        exitCode: number | null;
        stderr: string;
        nativeSessionId?: string;
        cancelled?: boolean;
        terminalResultReceived?: boolean;
    }>;
}

export interface CliEngineProbeResult {
    version?: string;
    models?: CliEngineModelView[];
    slashCommands?: CliSlashCommandInfo[];
    accountEmail?: string;
    accountPlan?: string;
    authStatus?: AntigravityAuthStatus;
    quota?: CliQuotaSnapshot;
    capabilities: CliEngineCapabilitiesView;
}

export const CLI_ENGINE_CAPABILITIES: Record<CliEngineId, CliEngineCapabilitiesView> = {
    codex: {
        persistentProtocol: true,
        interactiveApprovals: true,
        structuredQuestions: true,
        promptSuggestions: true,
        nativeSteering: true,
        nativeFork: true,
        nativeRevert: true,
        nativeCompact: true,
        fastMode: true,
        autoReview: true,
        nativeGoals: true,
        nativeReview: true,
        quotaLimits: true,
    },
    claude: {
        persistentProtocol: true,
        interactiveApprovals: true,
        structuredQuestions: true,
        promptSuggestions: true,
        nativeSteering: true,
        nativeFork: true,
        nativeRevert: true,
        nativeCompact: true,
        fastMode: true,
        autoReview: true,
        nativeGoals: true,
        nativeReview: false,
        quotaLimits: true,
    },
    opencode: {
        persistentProtocol: true,
        interactiveApprovals: true,
        structuredQuestions: true,
        promptSuggestions: true,
        nativeSteering: true,
        nativeFork: true,
        nativeRevert: true,
        nativeCompact: true,
        fastMode: false,
        autoReview: false,
        nativeGoals: true,
        nativeReview: false,
        quotaLimits: true,
    },
    antigravity: {
        persistentProtocol: true,
        interactiveApprovals: true,
        structuredQuestions: true,
        promptSuggestions: false,
        nativeSteering: true,
        nativeFork: false,
        nativeRevert: false,
        nativeCompact: true,
        fastMode: false,
        autoReview: true,
        nativeGoals: true,
        nativeReview: false,
        quotaLimits: true,
    },
};

export function normalizePromptSuggestionText(raw: string | null | undefined): string | null {
    const cleaned = (raw ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^["'`]+|["'`]+$/g, '')
        .trim();
    if (!cleaned || cleaned.length > 240) return null;
    if (/^(none|nothing|no suggestion|n\/a|delegated task)\b/i.test(cleaned)) return null;
    return cleaned;
}

export function formatIsoResetTime(raw: unknown): string | undefined {
    if (typeof raw === 'string' && raw.trim()) {
        const parsed = Date.parse(raw);
        return Number.isFinite(parsed) ? new Date(parsed).toISOString() : raw.trim();
    }
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        const ms = raw > 1e12 ? raw : raw * 1000;
        return new Date(ms).toISOString();
    }
    return undefined;
}
