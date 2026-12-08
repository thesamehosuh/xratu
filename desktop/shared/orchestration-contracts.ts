/**
 * Shared Zod contracts for Phase D2:
 * - Durable Child Sub-Sessions + Custom Agent Profiles (.xratu/agents/*.md)
 * - ToS-Safe Official CLI Engines (Claude Code, Codex CLI, OpenCode) + Automatic Fallback Model
 * - Thread Lifecycle (Fork, Pin, Snooze, Settle, Archive)
 * - Add Project (New Git repo, Clone Git URL)
 */

import { z } from 'zod';
import { connectionId, modelName, thinkingLevelSchema } from './model-connection';

const id = z.uuid();
const opaqueId = z.string().min(1).max(128);
const safePath = z.string().min(1).max(4096).refine((v) => !v.includes('\0'));
const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);

// ---------------------------------------------------------------------------
// Engines & Automatic Fallback Model
// ---------------------------------------------------------------------------
export const cliEngineId = z.enum(['claude', 'codex', 'opencode', 'antigravity']);
export type CliEngineId = z.infer<typeof cliEngineId>;

export const desktopEngineId = z.enum(['xratu', 'claude', 'codex', 'opencode', 'antigravity']);
export type DesktopEngineId = z.infer<typeof desktopEngineId>;

export const antigravityAuthMethodSchema = z.enum([
    'oauth-personal',
    'oauth-business',
    'gemini-api-key',
    'agent-platform',
]);
export type AntigravityAuthMethod = z.infer<typeof antigravityAuthMethodSchema>;

export const antigravityAuthStatusSchema = z.enum(['unknown', 'authenticated', 'unauthenticated']);
export type AntigravityAuthStatus = z.infer<typeof antigravityAuthStatusSchema>;

export const fallbackModelConfig = z.strictObject({
    enabled: z.boolean(),
    connectionId,
    model: modelName,
});
export type FallbackModelConfig = z.infer<typeof fallbackModelConfig>;

export const cliServiceTierSchema = z.enum(['standard', 'fast', 'ultrafast']);
export type CliServiceTier = z.infer<typeof cliServiceTierSchema>;

export const cliQuotaWindowSchema = z.strictObject({
    id: z.string().min(1).max(128),
    kind: z.enum(['session', 'weekly', 'monthly', 'other']),
    label: z.string().min(1).max(128),
    usedPercent: z.number().min(0).max(100),
    resetsAt: z.string().max(64).optional(),
    windowDurationMins: z.number().int().min(0).optional(),
    modelIds: z.array(z.string().max(128)).max(32).optional(),
});
export type CliQuotaWindow = z.infer<typeof cliQuotaWindowSchema>;

export const cliResetCreditsSchema = z.strictObject({
    availableCount: z.number().int().min(0),
    nextExpiresAt: z.string().max(64).optional(),
});
export type CliResetCredits = z.infer<typeof cliResetCreditsSchema>;

export const cliResetCreditOutcomeSchema = z.enum(['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed']);
export type CliResetCreditOutcome = z.infer<typeof cliResetCreditOutcomeSchema>;

export const cliQuotaSnapshotSchema = z.strictObject({
    checkedAt: timestamp,
    windows: z.array(cliQuotaWindowSchema).max(24),
    accountEmail: z.string().max(256).optional(),
    plan: z.string().max(128).optional(),
    unavailableReason: z.string().max(256).optional(),
    resetCredits: cliResetCreditsSchema.optional(),
});
export type CliQuotaSnapshot = z.infer<typeof cliQuotaSnapshotSchema>;

export const cliSlashCommandInfoSchema = z.strictObject({
    name: z.string().min(1).max(128),
    description: z.string().max(300).optional(),
    argumentHint: z.string().max(160).optional(),
});
export type CliSlashCommandInfo = z.infer<typeof cliSlashCommandInfoSchema>;

export const cliEngineCapabilitiesSchema = z.strictObject({
    persistentProtocol: z.boolean(),
    interactiveApprovals: z.boolean(),
    structuredQuestions: z.boolean(),
    promptSuggestions: z.boolean(),
    nativeSteering: z.boolean(),
    nativeFork: z.boolean(),
    nativeRevert: z.boolean(),
    nativeCompact: z.boolean(),
    fastMode: z.boolean(),
    autoReview: z.boolean(),
    nativeGoals: z.boolean(),
    nativeReview: z.boolean(),
    quotaLimits: z.boolean(),
});
export type CliEngineCapabilitiesView = z.infer<typeof cliEngineCapabilitiesSchema>;

export const engineConfig = z.strictObject({
    activeEngine: desktopEngineId,
    customPaths: z.strictObject({
        claude: z.string().max(1024).optional(),
        codex: z.string().max(1024).optional(),
        opencode: z.string().max(1024).optional(),
        antigravity: z.string().max(1024).optional(),
    }).optional(),
    cliModels: z.strictObject({
        claude: z.string().max(256).optional(),
        codex: z.string().max(256).optional(),
        opencode: z.string().max(256).optional(),
        antigravity: z.string().max(256).optional(),
    }).optional(),
    antigravityAuth: z.strictObject({
        method: antigravityAuthMethodSchema,
        gcpProject: z.string().max(256).optional(),
        gcpLocation: z.string().max(128).optional(),
        hasApiKey: z.boolean().optional(),
    }).optional(),
    fallback: fallbackModelConfig.optional(),
    enabledEngines: z.array(cliEngineId).max(8).optional(),
    disabledEngines: z.array(cliEngineId).max(8).optional(),
    hiddenEngines: z.array(cliEngineId).max(8).optional(),
    opencodeFreeOnly: z.boolean().optional(),
    maxParallelSubsessions: z.int().min(1).max(12).optional(),
    promptSuggestionsEnabled: z.boolean().optional(),
    autoResumeOnLimit: z.boolean().optional(),
    fastMode: z.strictObject({
        claude: z.boolean().optional(),
        codex: cliServiceTierSchema.optional(),
    }).optional(),
});
export type EngineConfig = z.infer<typeof engineConfig>;

export const defaultEngineConfig: EngineConfig = {
    activeEngine: 'xratu',
    maxParallelSubsessions: 4,
};

/**
 * Determine whether a given engine is enabled for concurrent per-thread use.
 * Xratu Native Engine is always enabled; external CLI engines are opt-in and
 * only appear in the model picker once explicitly enabled in Settings → Providers.
 */
export function isCliEngineEnabled(
    config: EngineConfig | undefined,
    id: CliEngineId,
    available?: boolean,
): boolean {
    void available;
    const hidden = new Set(config?.hiddenEngines ?? []);
    if (hidden.has(id)) return false;
    const disabled = new Set(config?.disabledEngines ?? []);
    if (disabled.has(id)) return false;
    const enabled = new Set(config?.enabledEngines ?? []);
    return enabled.has(id) || config?.activeEngine === id;
}

export const cliEngineModelView = z.strictObject({
    id: z.string().min(1).max(256),
    label: z.string().min(1).max(256),
    provider: z.string().min(1).max(128).optional(),
    free: z.boolean().optional(),
    contextWindow: z.number().int().min(1024).max(10_000_000).optional(),
    supportsVision: z.boolean().optional(),
    supportsTools: z.boolean().optional(),
    supportsReasoning: z.boolean().optional(),
    reasoningLevels: z.array(thinkingLevelSchema).max(10).optional(),
    serviceTiers: z.array(cliServiceTierSchema).max(4).optional(),
    supportsFastMode: z.boolean().optional(),
    maxEffort: thinkingLevelSchema.optional(),
});
export type CliEngineModelView = z.infer<typeof cliEngineModelView>;

export const opencodeInstallStateSchema = z.strictObject({
    phase: z.enum(['idle', 'downloading', 'verifying', 'extracting', 'ready', 'cancelled', 'error']),
    downloadedBytes: z.number().int().min(0),
    totalBytes: z.number().int().min(0).optional(),
    version: z.string().max(64).optional(),
    binaryPath: z.string().max(1024).optional(),
    error: z.string().max(512).optional(),
});
export type OpenCodeInstallState = z.infer<typeof opencodeInstallStateSchema>;

export const antigravityInstallStateSchema = opencodeInstallStateSchema;
export type AntigravityInstallState = z.infer<typeof antigravityInstallStateSchema>;

export const antigravityAuthStateSchema = z.strictObject({
    phase: z.enum(['idle', 'starting', 'waiting', 'verifying', 'signed_in', 'cancelled', 'error']),
    method: antigravityAuthMethodSchema,
    flowId: z.string().max(128).optional(),
    authorizationUrl: z.string().max(16_384).optional(),
    expectsCode: z.boolean().optional(),
    expectsCallbackUrl: z.boolean().optional(),
    message: z.string().max(512).optional(),
    messageKey: z.string().max(128).optional(),
    error: z.string().max(512).optional(),
    expiresAt: z.string().max(64).optional(),
});
export type AntigravityAuthState = z.infer<typeof antigravityAuthStateSchema>;

export const cliEngineStatusView = z.strictObject({
    id: cliEngineId,
    label: z.string().max(128),
    available: z.boolean(),
    binaryPath: z.string().max(1024).optional(),
    customPath: z.string().max(1024).optional(),
    version: z.string().max(160).optional(),
    authBoundary: z.string().max(512),
    installHint: z.string().max(256),
    docsUrl: z.string().max(512),
    error: z.string().max(512).optional(),
    models: z.array(cliEngineModelView).max(2000).optional(),
    quota: cliQuotaSnapshotSchema.optional(),
    slashCommands: z.array(cliSlashCommandInfoSchema).max(200).optional(),
    accountPlan: z.string().max(128).optional(),
    accountEmail: z.string().max(256).optional(),
    authStatus: antigravityAuthStatusSchema.optional(),
    authMethod: antigravityAuthMethodSchema.optional(),
    managedInstalled: z.boolean().optional(),
    updateAvailableVersion: z.string().max(64).optional(),
    capabilities: cliEngineCapabilitiesSchema.optional(),
});
export type CliEngineStatusView = z.infer<typeof cliEngineStatusView>;

// ---------------------------------------------------------------------------
// Agent Profiles (.xratu/agents/*.md, .claude/agents/*.md, built-ins)
// ---------------------------------------------------------------------------
export const subagentIsolation = z.enum(['shared', 'worktree']);
export type SubagentIsolation = z.infer<typeof subagentIsolation>;

export const agentProfileView = z.strictObject({
    name: z.string().min(1).max(64),
    description: z.string().max(600),
    source: z.enum([
        'builtin', 'project-xratu', 'project-agents', 'project-claude',
        'global-xratu', 'global-agents', 'global-claude',
    ]),
    filePath: safePath.optional(),
    tools: z.array(z.string().max(128)).max(100).optional(),
    model: z.string().max(256).optional(),
    reasoningEffort: z.string().max(32).optional(),
    isolation: subagentIsolation.optional(),
    maxRounds: z.int().min(1).max(500).optional(),
    error: z.string().max(1024).optional(),
    warning: z.string().max(1024).optional(),
    editable: z.boolean(),
});
export type AgentProfileView = z.infer<typeof agentProfileView>;

// ---------------------------------------------------------------------------
// Durable Child Sub-Sessions
// ---------------------------------------------------------------------------
export const childSessionStateSchema = z.enum([
    'idle', 'queued', 'running', 'waiting_for_workspace', 'stopping',
    'waiting_for_approval', 'waiting_for_answer', 'completed', 'cancelled', 'failed', 'interrupted',
]);

export const childSessionMessageSchema = z.strictObject({
    id: z.string().max(256),
    role: z.enum(['user', 'assistant', 'tool']),
    content: z.string().max(24_000),
    html: z.string().max(64_000).optional(),
    source: z.enum(['parent', 'user']).optional(),
    toolCalls: z.array(z.strictObject({
        id: z.string().max(300),
        name: z.string().max(300),
        arguments: z.string().max(24_000),
        live: z.string().max(8_000).optional(),
    })).max(100).optional(),
    toolCallId: z.string().max(300).optional(),
    isError: z.boolean().optional(),
});

export const childSessionViewSchema = z.strictObject({
    id: opaqueId,
    title: z.string().max(1000),
    profile: z.string().max(128),
    state: childSessionStateSchema,
    createdAt: timestamp,
    startedAt: timestamp.optional(),
    endedAt: timestamp.optional(),
    readOnly: z.boolean().optional(),
    configurable: z.boolean().optional(),
    limited: z.boolean().optional(),
    parentCallId: z.string().max(256).optional(),
    worktreePath: safePath.optional(),
    worktreeBranch: z.string().max(256).optional(),
    liveText: z.string().max(16_000).optional(),
    model: z.string().max(256).optional(),
    engineId: desktopEngineId.optional(),
    effort: z.string().max(40).optional(),
    rounds: z.int().min(1).max(500).optional(),
    toolCalls: z.int().min(0).optional(),
    reportState: z.enum(['pending', 'delivered']).optional(),
    latestReport: z.string().max(12_000).optional(),
    revision: z.int().min(0),
    generation: z.int().min(0).optional(),
    displayRevision: z.int().min(0).optional(),
    activeTool: z.strictObject({
        name: z.string().max(160),
        arguments: z.string().max(8_000).optional(),
        live: z.string().max(8_000).optional(),
    }).optional(),
    queued: z.int().min(0),
    receipts: z.array(z.strictObject({
        id: z.string().max(256),
        state: z.enum(['queued', 'delivered', 'cancelled']),
    })).max(100),
    error: z.string().max(2_000).optional(),
    errorKey: z.literal('childStorageFailed').optional(),
    messages: z.array(childSessionMessageSchema).max(200),
});
export type DesktopChildSessionView = z.infer<typeof childSessionViewSchema>;

// ---------------------------------------------------------------------------
// Thread Organization & Forking (T3 Code Orchestrator v2)
// ---------------------------------------------------------------------------
export const threadOrganizeAction = z.enum([
    'pin', 'unpin', 'snooze', 'unsnooze', 'settle', 'unsettle', 'archive', 'unarchive', 'promote',
]);
export type ThreadOrganizeAction = z.infer<typeof threadOrganizeAction>;

export const forkThreadCmd = z.strictObject({
    type: z.literal('forkThread'),
    projectId: id,
    sessionId: id.nullable().optional(),
    messageId: id.optional(),
    title: z.string().trim().min(1).max(128).optional(),
    sideChat: z.boolean().optional(),
});
export type ForkThreadInput = Omit<z.input<typeof forkThreadCmd>, 'type'>;

export const organizeThreadCmd = z.strictObject({
    type: z.literal('organizeThread'),
    projectId: id,
    sessionId: id,
    action: threadOrganizeAction,
    snoozedUntil: timestamp.optional(),
});
export type OrganizeThreadInput = Omit<z.input<typeof organizeThreadCmd>, 'type'>;

// ---------------------------------------------------------------------------
// Add Project (Init Git Repo / Clone Git URL)
// ---------------------------------------------------------------------------
export const initGitProjectCmd = z.strictObject({
    type: z.literal('initGitProject'),
    parentDir: safePath.optional(),
    name: z.string().trim().min(1).max(120).refine((v) => v !== '.' && v !== '..' && !/[\\/\0:]/.test(v)),
});
export type InitGitProjectInput = Omit<z.input<typeof initGitProjectCmd>, 'type'>;

export const cloneGitProjectCmd = z.strictObject({
    type: z.literal('cloneGitProject'),
    url: z.string().trim().min(4).max(2048),
    parentDir: safePath.optional(),
    name: z.string().trim().min(1).max(120).refine((v) => v !== '.' && v !== '..' && !/[\\/\0:]/.test(v)).optional(),
});
export type CloneGitProjectInput = Omit<z.input<typeof cloneGitProjectCmd>, 'type'>;

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
export const detectCliEnginesCmd = z.strictObject({
    type: z.literal('detectCliEngines'),
});

export const refreshCliQuotaCmd = z.strictObject({
    type: z.literal('refreshCliQuota'),
    engineId: cliEngineId.optional(),
});

export const consumeCliResetCreditCmd = z.strictObject({
    type: z.literal('consumeCliResetCredit'),
    engineId: cliEngineId,
});

export const installOpenCodeEngineCmd = z.strictObject({
    type: z.literal('installOpenCodeEngine'),
    enableFreeOnly: z.boolean().optional(),
});

export const cancelOpenCodeInstallCmd = z.strictObject({
    type: z.literal('cancelOpenCodeInstall'),
});

export const installAntigravityEngineCmd = z.strictObject({
    type: z.literal('installAntigravityEngine'),
});

export const cancelAntigravityInstallCmd = z.strictObject({
    type: z.literal('cancelAntigravityInstall'),
});

export const removeAntigravityEngineCmd = z.strictObject({
    type: z.literal('removeAntigravityEngine'),
});

export const antigravityAuthStartCmd = z.strictObject({
    type: z.literal('antigravityAuthStart'),
    method: antigravityAuthMethodSchema.optional(),
    apiKey: z.string().max(2048).optional(),
    gcpProject: z.string().max(256).optional(),
    gcpLocation: z.string().max(128).optional(),
});
export type AntigravityAuthStartInput = Omit<z.input<typeof antigravityAuthStartCmd>, 'type'>;

export const antigravityAuthSubmitCmd = z.strictObject({
    type: z.literal('antigravityAuthSubmit'),
    flowId: z.string().min(1).max(128),
    response: z.string().min(1).max(16_384),
});

export const antigravityAuthCancelCmd = z.strictObject({
    type: z.literal('antigravityAuthCancel'),
    flowId: z.string().min(1).max(128).optional(),
});

export const antigravityAuthLogoutCmd = z.strictObject({
    type: z.literal('antigravityAuthLogout'),
});

export const antigravityAuthStatusCmd = z.strictObject({
    type: z.literal('antigravityAuthStatus'),
});

export const saveEngineConfigCmd = z.strictObject({
    type: z.literal('saveEngineConfig'),
    config: engineConfig,
});

export const listAgentProfilesCmd = z.strictObject({
    type: z.literal('listAgentProfiles'),
    projectId: id.optional(),
});

export const createAgentProfileCmd = z.strictObject({
    type: z.literal('createAgentProfile'),
    scope: z.enum(['project', 'global']),
    projectId: id.optional(),
    name: z.string().trim().min(1).max(64),
    description: z.string().trim().min(1).max(600),
    prompt: z.string().trim().min(1).max(20_000),
    tools: z.array(z.string().max(128)).max(64).optional(),
    model: z.string().trim().max(256).optional(),
    reasoningEffort: z.string().trim().max(32).optional(),
    isolation: subagentIsolation.optional(),
    maxRounds: z.int().min(1).max(500).optional(),
});
export type CreateAgentProfileInput = Omit<z.input<typeof createAgentProfileCmd>, 'type'>;

export const readAgentProfileCmd = z.strictObject({
    type: z.literal('readAgentProfile'),
    projectId: id.optional(),
    filePath: safePath,
});

export const saveAgentProfileCmd = z.strictObject({
    type: z.literal('saveAgentProfile'),
    projectId: id.optional(),
    filePath: safePath,
    content: z.string().max(40_000),
});

export const deleteAgentProfileCmd = z.strictObject({
    type: z.literal('deleteAgentProfile'),
    projectId: id.optional(),
    filePath: safePath,
});

export const listChildSessionsCmd = z.strictObject({
    type: z.literal('listChildSessions'),
    projectId: id,
    sessionId: id,
});

export const createChildSessionCmd = z.strictObject({
    type: z.literal('createChildSession'),
    projectId: id,
    sessionId: id,
    profile: z.string().trim().min(1).max(64),
    prompt: z.string().trim().min(1).max(100_000),
    engineId: desktopEngineId.optional(),
    connectionId: id.optional(),
    model: z.string().trim().max(256).optional(),
    reasoningEffort: z.string().trim().max(32).optional(),
    isolation: subagentIsolation.optional(),
}).refine(input => !input.connectionId || !input.engineId || input.engineId === 'xratu', {
    message: 'Provider connections belong to the Xratu engine.',
});
export type CreateChildSessionInput = Omit<z.input<typeof createChildSessionCmd>, 'type'>;

export const sendChildSessionCmd = z.strictObject({
    type: z.literal('sendChildSession'),
    projectId: id,
    sessionId: id,
    childId: opaqueId,
    text: z.string().trim().min(1).max(100_000),
    receipt: z.string().min(1).max(200).optional(),
});

export const stopChildSessionCmd = z.strictObject({
    type: z.literal('stopChildSession'),
    projectId: id,
    sessionId: id,
    childId: opaqueId,
});

export const reportChildSessionCmd = z.strictObject({
    type: z.literal('reportChildSession'),
    projectId: id,
    sessionId: id,
    childId: opaqueId,
});

export const orchestrationCommands = [
    detectCliEnginesCmd,
    refreshCliQuotaCmd,
    consumeCliResetCreditCmd,
    installOpenCodeEngineCmd,
    cancelOpenCodeInstallCmd,
    installAntigravityEngineCmd,
    cancelAntigravityInstallCmd,
    removeAntigravityEngineCmd,
    antigravityAuthStartCmd,
    antigravityAuthSubmitCmd,
    antigravityAuthCancelCmd,
    antigravityAuthLogoutCmd,
    antigravityAuthStatusCmd,
    saveEngineConfigCmd,
    listAgentProfilesCmd,
    createAgentProfileCmd,
    readAgentProfileCmd,
    saveAgentProfileCmd,
    deleteAgentProfileCmd,
    listChildSessionsCmd,
    createChildSessionCmd,
    sendChildSessionCmd,
    stopChildSessionCmd,
    reportChildSessionCmd,
    forkThreadCmd,
    organizeThreadCmd,
    initGitProjectCmd,
    cloneGitProjectCmd,
] as const;

export const orchestrationReplies = [
    z.strictObject({
        status: z.literal('cliEngines'),
        engines: z.array(cliEngineStatusView).max(8),
        config: engineConfig,
        antigravityInstallState: antigravityInstallStateSchema.optional(),
    }),
    z.strictObject({
        status: z.literal('cliResetCredit'),
        outcome: cliResetCreditOutcomeSchema,
        engines: z.array(cliEngineStatusView).max(8),
        config: engineConfig,
    }),
    z.strictObject({
        status: z.literal('opencodeInstall'),
        state: opencodeInstallStateSchema,
        engines: z.array(cliEngineStatusView).max(8).optional(),
        config: engineConfig.optional(),
    }),
    z.strictObject({
        status: z.literal('antigravityInstall'),
        state: antigravityInstallStateSchema,
        engines: z.array(cliEngineStatusView).max(8).optional(),
        config: engineConfig.optional(),
    }),
    z.strictObject({
        status: z.literal('antigravityAuth'),
        state: antigravityAuthStateSchema,
        engines: z.array(cliEngineStatusView).max(8).optional(),
        config: engineConfig.optional(),
    }),
    z.strictObject({
        status: z.literal('agentProfiles'),
        profiles: z.array(agentProfileView).max(64),
    }),
    z.strictObject({
        status: z.literal('agentProfileContent'),
        filePath: safePath,
        content: z.string().max(40_000),
    }),
    z.strictObject({
        status: z.literal('childSessions'),
        projectId: id,
        sessionId: id,
        createdChildId: opaqueId.optional(),
        sessions: z.array(childSessionViewSchema).max(64),
    }),
    z.strictObject({
        status: z.literal('sideChatForked'),
        projectId: id,
        sessionId: id,
        parentSessionId: id.nullable(),
        title: z.string().max(128),
    }),
] as const;
