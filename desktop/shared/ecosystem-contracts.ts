import { z } from 'zod';
import { proxyRouteSpecSchema } from './network';

const projectId = z.uuid();

export const mcpTransportType = z.enum(['stdio', 'websocket', 'streamableHttp', 'sse']);
export const mcpProxyRoute = proxyRouteSpecSchema;
export const mcpSaveTarget = z.enum(['global', 'workspace']);
export const mcpServerSource = z.enum(['global', 'workspace']);
export const mcpServerState = z.enum(['disabled', 'connected', 'error', 'unconfigured']);

export const mcpServerPayload = z.strictObject({
    name: z.string().min(1).max(80),
    type: mcpTransportType.optional(),
    command: z.string().max(1024).optional(),
    args: z.array(z.string().max(1024)).max(40).optional(),
    env: z.record(z.string().max(128), z.string().max(4096)).optional(),
    cwd: z.string().max(2048).optional(),
    url: z.string().max(2048).optional(),
    headers: z.record(z.string().max(128), z.string().max(4096)).optional(),
    disabled: z.boolean().optional(),
    proxy: mcpProxyRoute.optional(),
    autoApprove: z.array(z.string().max(128)).max(128).optional(),
    timeoutMs: z.number().int().min(0).max(300_000).optional(),
    connectTimeoutMs: z.number().int().min(1000).max(120_000).optional(),
});
export type McpServerPayload = z.infer<typeof mcpServerPayload>;

export const mcpServerView = mcpServerPayload.extend({
    source: mcpServerSource,
    state: mcpServerState,
    toolCount: z.number().int().min(0).nullable(),
    tools: z.array(z.string().max(128)).max(512).optional(),
    lastError: z.string().max(512).nullable(),
});
export type McpServerView = z.infer<typeof mcpServerView>;

export const marketplaceEnvVar = z.strictObject({
    name: z.string().max(64),
    description: z.string().max(240).optional(),
    url: z.string().max(512).optional(),
    secret: z.boolean().optional(),
    required: z.boolean().optional(),
});

export const marketplaceInstall = z.discriminatedUnion('kind', [
    z.strictObject({
        kind: z.literal('stdio'),
        command: z.string().max(256),
        args: z.array(z.string().max(256)).max(32),
        env: z.record(z.string().max(64), z.string().max(256)).optional(),
        envVars: z.array(marketplaceEnvVar).max(16).optional(),
        runtime: z.enum(['node', 'python', 'docker', 'binary']),
        connectTimeoutMs: z.number().int().min(1000).max(120_000).optional(),
    }),
    z.strictObject({
        kind: z.literal('remote'),
        type: z.enum(['streamableHttp', 'sse']),
        url: z.string().max(1024),
        envVars: z.array(marketplaceEnvVar).max(16).optional(),
    }),
]);

export const marketplaceEntry = z.strictObject({
    id: z.string().max(160),
    source: z.enum(['official', 'cline', 'remote', 'curated']),
    serverName: z.string().max(64),
    name: z.string().max(160),
    nameKey: z.string().max(64).optional(),
    descKey: z.string().max(64).optional(),
    tagline: z.string().max(200).optional(),
    description: z.string().max(500),
    author: z.string().max(80).optional(),
    authorUrl: z.string().max(512).optional(),
    version: z.string().max(40).optional(),
    category: z.string().max(60).optional(),
    tags: z.array(z.string().max(32)).max(16),
    homepageUrl: z.string().max(512).optional(),
    repoUrl: z.string().max(512).optional(),
    stars: z.number().int().min(0).optional(),
    downloads: z.number().int().min(0).optional(),
    requiresApiKey: z.boolean().optional(),
    verified: z.boolean().optional(),
    recommended: z.boolean().optional(),
    install: marketplaceInstall.nullable(),
    installConfidence: z.enum(['registry', 'curated', 'detected', 'none']),
});

export const marketplaceState = z.strictObject({
    query: z.string().max(200),
    entries: z.array(marketplaceEntry).max(1600),
    tagLabels: z.record(z.string().max(32), z.string().max(80)),
    sources: z.array(z.string().max(512)).max(16),
    status: z.enum(['live', 'cached', 'offline']),
    fetchedAt: z.number().nullable(),
    error: z.string().max(200).nullable(),
    liveSearch: z.boolean(),
});
export type DesktopMarketplaceState = z.infer<typeof marketplaceState>;

export const skillSource = z.enum([
    'project-xratu', 'project-agents', 'project-claude', 'project-codex',
    'global-xratu', 'global-agents', 'global-claude', 'global-codex',
    'builtin',
]);
export type DesktopSkillSource = z.infer<typeof skillSource>;

export const marketReceipt = z.strictObject({
    // Legacy receipts only hash file contents. Windows has no POSIX execute bit.
    contentRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    source: z.string().max(180).regex(/^[\w-][\w.-]*\/[\w-][\w.-]*$/),
    revision: z.string().regex(/^[a-f0-9]{64}$/),
});

export const skillView = z.strictObject({
    id: z.string().max(128),
    name: z.string().max(80),
    description: z.string().max(1024),
    dirPath: z.string().max(4096),
    source: skillSource,
    market: marketReceipt.optional(),
    bodyChars: z.number().int().min(0),
    enabled: z.boolean(),
    error: z.string().max(300).optional(),
    shadowed: z.boolean().optional(),
});
export type DesktopSkillView = z.infer<typeof skillView>;

export const instructionRuleView = z.strictObject({
    id: z.string().max(256),
    relativePath: z.string().max(512),
    source: z.enum(['agents-md', 'claude-md', 'xratu-rules-file', 'xratu-rules-dir', 'claude-rules-dir']),
    description: z.string().max(300).optional(),
    globs: z.array(z.string().max(256)).max(24),
    chars: z.number().int().min(0),
    preview: z.string().max(600),
    truncated: z.boolean().optional(),
});
export type InstructionRuleView = z.infer<typeof instructionRuleView>;

const utf8Encoder = new TextEncoder();
const MAX_INSTRUCTIONS_UTF8_BYTES = 32_000;
const boundedInstructionsString = z.string().refine(
    (value) => utf8Encoder.encode(value.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')).length <= MAX_INSTRUCTIONS_UTF8_BYTES,
    { message: `Instructions must not exceed ${MAX_INSTRUCTIONS_UTF8_BYTES} UTF-8 bytes.` },
);

export const memoryStateView = z.strictObject({
    projectMemory: boundedInstructionsString,
    repoMemory: boundedInstructionsString,
    globalMemory: boundedInstructionsString,
    projectMemoryPath: z.string().max(4096),
    globalMemoryPath: z.string().max(4096),
    repoMemoryPath: z.string().max(512).optional(),
});
export type MemoryStateView = z.infer<typeof memoryStateView>;

export const hookEvent = z.enum(['PreToolUse', 'PostToolUse', 'Stop', 'Notification']);
export type DesktopHookEvent = z.infer<typeof hookEvent>;

export const hookEntrySchema = z.strictObject({
    id: z.string().min(1).max(64),
    event: hookEvent,
    matcher: z.string().max(256).optional(),
    command: z.string().min(1).max(2048),
    timeoutMs: z.number().int().min(200).max(60_000).optional(),
    enabled: z.boolean().optional(),
    label: z.string().max(120).optional(),
});
export type DesktopHookEntry = z.infer<typeof hookEntrySchema>;

export const hookExecutionResultView = z.strictObject({
    hookId: z.string().max(64),
    event: hookEvent,
    exitCode: z.number().int().nullable(),
    blocked: z.boolean(),
    reason: z.string().max(1024).optional(),
    additionalContext: z.string().max(4096).optional(),
    stdout: z.string().max(32_768),
    stderr: z.string().max(32_768),
    timedOut: z.boolean().optional(),
    durationMs: z.number().int().min(0),
});
export type HookExecutionResultView = z.infer<typeof hookExecutionResultView>;

export const slashCommandSource = z.enum([
    'project-xratu', 'project-claude', 'project-codex', 'project-opencode',
    'global-xratu', 'global-claude', 'global-codex', 'global-opencode',
    'engine-claude', 'engine-codex', 'engine-opencode', 'engine-antigravity',
]);
export type DesktopSlashCommandSource = z.infer<typeof slashCommandSource>;

export const slashCommandView = z.strictObject({
    name: z.string().min(1).max(64),
    aliases: z.array(z.string().min(1).max(64)).max(12).optional(),
    description: z.string().max(300),
    descriptionFa: z.string().max(300).optional(),
    argumentHint: z.string().max(120).optional(),
    source: slashCommandSource,
    engineId: z.enum(['claude', 'codex', 'opencode', 'antigravity']).optional(),
    filePath: z.string().max(4096).optional(),
    mode: z.enum(['ask', 'auto-edit', 'auto', 'plan', 'full']).optional(),
    passthrough: z.boolean().optional(),
    template: z.string().max(24_000).optional(),
});
export type DesktopSlashCommandView = z.infer<typeof slashCommandView>;

// Commands
export const listMcpStateCmd = z.strictObject({
    type: z.literal('listMcpState'),
    projectId: projectId.optional(),
    connect: z.boolean().optional(),
});
export const saveMcpServersCmd = z.strictObject({
    type: z.literal('saveMcpServers'),
    projectId: projectId.optional(),
    target: mcpSaveTarget,
    servers: z.array(mcpServerPayload).max(128),
});
export const restartMcpServerCmd = z.strictObject({
    type: z.literal('restartMcpServer'),
    projectId: projectId.optional(),
    name: z.string().min(1).max(80),
});
export const loadMcpMarketplaceCmd = z.strictObject({
    type: z.literal('loadMcpMarketplace'),
    query: z.string().max(200).optional(),
    force: z.boolean().optional(),
});
export const detectMcpInstallCmd = z.strictObject({
    type: z.literal('detectMcpInstall'),
    id: z.string().min(1).max(160),
});
const marketSource = z.string().max(180).regex(/^[\w-][\w.-]*(?:\/[\w-][\w.-]*)?$/);
const marketId = z.string().max(128).regex(/^[\w-][\w.-]*$/);
export const marketEntry = z.object({
    source: marketSource,
    skillId: marketId,
    name: z.string().trim().min(1).max(128),
    installs: z.int().nonnegative(),
    isOfficial: z.boolean().optional(),
    weeklyInstalls: z.array(z.int().nonnegative()).max(52).optional(),
});
export type MarketEntry = z.infer<typeof marketEntry>;
export const browseSkillsCmd = z.strictObject({
    type: z.literal('browseSkills'),
    feed: z.enum(['all-time', 'trending', 'hot']),
    query: z.string().trim().max(160).refine(q => q.length !== 1),
    page: z.int().min(0).max(10_000),
});
export type BrowseSkills = Omit<z.infer<typeof browseSkillsCmd>, 'type'>;
export const previewSkillCmd = z.strictObject({
    type: z.literal('previewSkill'),
    source: marketSource,
    skillId: marketId,
    projectId: projectId.optional(),
});
export const installSkillCmd = z.strictObject({
    type: z.literal('installSkill'),
    replaceRevision: marketReceipt.shape.revision.optional(),
    token: z.uuid(),
    projectId: projectId.optional(),
    scope: z.enum(['project', 'global']),
});
export const skillPreview = z.strictObject({
    status: z.literal('skillPreview'),
    revision: marketReceipt.shape.revision,
    token: z.uuid(),
    name: z.string().max(64),
    content: z.string().max(1_000_000).refine(value => new TextEncoder().encode(value).length <= 1_000_000),
    files: z.array(z.string().max(1024)).max(2048),
    bytes: z.int().nonnegative(),
});
export type SkillPreview = z.infer<typeof skillPreview>;

export const listSkillsCmd = z.strictObject({
    type: z.literal('listSkills'),
    projectId: projectId.optional(),
});
export const toggleSkillCmd = z.strictObject({
    type: z.literal('toggleSkill'),
    projectId: projectId.optional(),
    id: z.string().min(1).max(128),
    enabled: z.boolean(),
});
export const createSkillCmd = z.strictObject({
    type: z.literal('createSkill'),
    projectId: projectId.optional(),
    scope: z.enum(['project', 'global']),
    name: z.string().min(1).max(64),
    description: z.string().min(1).max(1024),
    body: z.string().max(32_000).optional(),
});
export const readSkillCmd = z.strictObject({
    type: z.literal('readSkill'),
    projectId: projectId.optional(),
    dirPath: z.string().min(1).max(4096),
});
export const saveSkillCmd = z.strictObject({
    type: z.literal('saveSkill'),
    projectId: projectId.optional(),
    dirPath: z.string().min(1).max(4096),
    content: z.string().max(1_000_000).refine(value => new TextEncoder().encode(value).length <= 1_000_000),
});
export const deleteSkillCmd = z.strictObject({
    type: z.literal('deleteSkill'),
    projectId: projectId.optional(),
    dirPath: z.string().min(1).max(4096),
});
export const getInstructionsCmd = z.strictObject({
    type: z.literal('getInstructions'),
    projectId: projectId.optional(),
});
export const saveGlobalInstructionsCmd = z.strictObject({
    type: z.literal('saveGlobalInstructions'),
    projectId: projectId.optional(),
    content: boundedInstructionsString,
});
/** Legacy compatibility aliases for existing SDK, MCP, and `/v1/rpc` clients. */
export const getRulesAndMemoryCmd = z.strictObject({
    type: z.literal('getRulesAndMemory'),
    projectId: projectId.optional(),
});
export const saveMemoryCmd = z.strictObject({
    type: z.literal('saveMemory'),
    projectId: projectId.optional(),
    scope: z.enum(['global', 'project']),
    content: boundedInstructionsString,
});
export const listHooksCmd = z.strictObject({
    type: z.literal('listHooks'),
    projectId: projectId.optional(),
});
export const saveHooksCmd = z.strictObject({
    type: z.literal('saveHooks'),
    projectId: projectId.optional(),
    target: z.enum(['global', 'project']),
    hooks: z.array(hookEntrySchema).max(64),
});
export const testHookCmd = z.strictObject({
    type: z.literal('testHook'),
    projectId: projectId.optional(),
    hook: hookEntrySchema,
    toolName: z.string().max(128).optional(),
});
export const setProjectTrustCmd = z.strictObject({
    type: z.literal('setProjectTrust'),
    projectId,
    trustProjectHooks: z.boolean().optional(),
    trustProjectMcp: z.boolean().optional(),
});
export const listSlashCommandsCmd = z.strictObject({
    type: z.literal('listSlashCommands'),
    projectId: projectId.optional(),
    engineId: z.enum(['xratu', 'claude', 'codex', 'opencode', 'antigravity']).optional(),
});

export const ecosystemCommands = [
    listMcpStateCmd,
    saveMcpServersCmd,
    restartMcpServerCmd,
    loadMcpMarketplaceCmd,
    detectMcpInstallCmd,
    browseSkillsCmd, previewSkillCmd, installSkillCmd,
    listSkillsCmd,
    toggleSkillCmd,
    createSkillCmd,
    readSkillCmd,
    saveSkillCmd,
    deleteSkillCmd,
    getInstructionsCmd,
    saveGlobalInstructionsCmd,
    getRulesAndMemoryCmd,
    saveMemoryCmd,
    listHooksCmd,
    saveHooksCmd,
    testHookCmd,
    setProjectTrustCmd,
    listSlashCommandsCmd,
] as const;

export const ecosystemReplies = [
    skillPreview,
    z.strictObject({
        status: z.literal('skillCatalog'),
        entries: z.array(marketEntry).max(500),
        hasMore: z.boolean(),
    }),
    z.strictObject({
        status: z.literal('skillMarketError'),
        reason: z.enum(['marketNetwork', 'marketMissing', 'marketConflict', 'marketInvalid', 'marketChanged', 'marketStorage', 'marketRateLimit']),
    }),
    z.strictObject({
        status: z.literal('mcpState'),
        servers: z.array(mcpServerView).max(128),
        hasWorkspace: z.boolean(),
        globalPath: z.string().max(4096),
        workspacePath: z.string().max(4096).nullable(),
        trustProjectMcp: z.boolean(),
    }),
    z.strictObject({
        status: z.literal('mcpMarketplace'),
        state: marketplaceState,
    }),
    z.strictObject({
        status: z.literal('mcpMarketplaceDetection'),
        id: z.string().max(160),
        install: marketplaceInstall.nullable(),
        confidence: z.enum(['registry', 'curated', 'detected', 'none']),
    }),
    z.strictObject({
        status: z.literal('skillsState'),
        skills: z.array(skillView),
    }),
    z.strictObject({
        status: z.literal('skillCreated'),
        dirPath: z.string().max(4096),
        filePath: z.string().max(4096),
        skills: z.array(skillView),
    }),
    z.strictObject({
        status: z.literal('skillContent'),
        dirPath: z.string().max(4096),
        content: z.string().max(1_000_000).refine(value => new TextEncoder().encode(value).length <= 1_000_000),
    }),
    z.strictObject({
        status: z.literal('instructionsState'),
        rules: z.array(instructionRuleView).max(32),
        globalInstructions: boundedInstructionsString,
        globalInstructionsPath: z.string().max(4096),
    }),
    z.strictObject({
        status: z.literal('rulesAndMemory'),
        rules: z.array(instructionRuleView).max(32),
        memory: memoryStateView,
    }),
    z.strictObject({
        status: z.literal('hooksState'),
        globalHooks: z.array(hookEntrySchema).max(64),
        projectHooks: z.array(hookEntrySchema).max(64),
        globalPath: z.string().max(4096),
        projectPath: z.string().max(4096).nullable(),
        trustProjectHooks: z.boolean(),
    }),
    z.strictObject({
        status: z.literal('hookTestResult'),
        result: hookExecutionResultView,
    }),
    z.strictObject({
        status: z.literal('slashCommandsState'),
        commands: z.array(slashCommandView).max(120),
    }),
] as const;

export type CreateSkillInput = Omit<z.infer<typeof createSkillCmd>, 'type'>;
export type TestHookInput = Omit<z.infer<typeof testHookCmd>, 'type'>;
export type SetProjectTrustInput = Omit<z.infer<typeof setProjectTrustCmd>, 'type'>;
