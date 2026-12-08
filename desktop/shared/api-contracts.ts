import { z } from 'zod';

export const apiScopeSchema = z.enum(['read', 'operate', 'mcp', 'admin']);
export type ApiScope = z.infer<typeof apiScopeSchema>;

export const apiModeLimitSchema = z.enum(['plan', 'ask', 'auto-edit', 'auto', 'full']);
export type ApiModeLimit = z.infer<typeof apiModeLimitSchema>;

const MODE_RANK: Record<ApiModeLimit, number> = {
    plan: 0,
    ask: 1,
    'auto-edit': 2,
    auto: 3,
    full: 4,
};

/** Returns true when `requested` stays within the `ceiling` execution boundary. */
export function isModeWithinLimit(requested: ApiModeLimit, ceiling: ApiModeLimit): boolean {
    return MODE_RANK[requested] <= MODE_RANK[ceiling];
}

/** Picks the stricter of two mode ceilings (e.g. token ceiling vs. request header ceiling). */
export function narrowModeLimit(a: ApiModeLimit, b?: ApiModeLimit): ApiModeLimit {
    if (!b) return a;
    return MODE_RANK[b] < MODE_RANK[a] ? b : a;
}

/** Clamps a requested mode down to the allowed ceiling when auto-clamping is desired. */
export function clampModeToLimit(requested: ApiModeLimit, ceiling: ApiModeLimit): ApiModeLimit {
    return isModeWithinLimit(requested, ceiling) ? requested : ceiling;
}

export const externalApiConfigSchema = z.strictObject({
    enabled: z.boolean().default(false),
    /** 0 picks an ephemeral loopback port; 1024-65535 binds a fixed loopback port. */
    port: z.number().int().refine((v) => v === 0 || (v >= 1024 && v <= 65535), {
        message: 'Port must be 0 (auto) or between 1024 and 65535.',
    }).default(0),
    /** Allows same-OS-user local tools (SDK/CLI/MCP) to authenticate using the 0600 local secret file. */
    allowLocalAutoAuth: z.boolean().default(true),
    /** Maximum execution mode granted to local auto-auth callers. */
    defaultModeLimit: apiModeLimitSchema.default('ask'),
});
export type ExternalApiConfig = z.infer<typeof externalApiConfigSchema>;

export const defaultExternalApiConfig: ExternalApiConfig = {
    enabled: false,
    port: 0,
    allowLocalAutoAuth: true,
    defaultModeLimit: 'ask',
};

export const apiTokenInfoSchema = z.strictObject({
    id: z.string().min(1).max(128),
    label: z.string().min(1).max(120),
    prefix: z.string().min(4).max(24),
    scopes: z.array(apiScopeSchema).min(1).max(4),
    modeLimit: apiModeLimitSchema,
    createdAt: z.number().int().min(0),
    lastUsedAt: z.number().int().min(0).optional(),
    expiresAt: z.number().int().min(0).optional(),
});
export type ApiTokenInfo = z.infer<typeof apiTokenInfoSchema>;

export const externalApiCapabilitiesSchema = z.strictObject({
    browser: z.boolean(),
    keyring: z.boolean(),
});
export type ExternalApiCapabilities = z.infer<typeof externalApiCapabilitiesSchema>;

export const externalApiStatusSchema = z.strictObject({
    enabled: z.boolean(),
    running: z.boolean(),
    origin: z.string().max(256).optional(),
    rpcUrl: z.string().max(320).optional(),
    sseUrl: z.string().max(320).optional(),
    mcpUrl: z.string().max(320).optional(),
    pid: z.number().int().positive().optional(),
    capabilities: externalApiCapabilitiesSchema,
    tokens: z.array(apiTokenInfoSchema).max(64),
    error: z.string().max(512).optional(),
});
export type ExternalApiStatus = z.infer<typeof externalApiStatusSchema>;

export const persistedRuntimeStateSchema = z.strictObject({
    version: z.literal(1),
    pid: z.number().int().positive(),
    host: z.string().min(1).max(128),
    port: z.number().int().min(1).max(65535),
    origin: z.string().min(1).max(256),
    rpcUrl: z.string().min(1).max(320),
    sseUrl: z.string().min(1).max(320),
    mcpUrl: z.string().min(1).max(320),
    startedAt: z.string().min(1).max(64),
    appVersion: z.string().min(1).max(64),
    headless: z.boolean().optional(),
    capabilities: externalApiCapabilitiesSchema,
});
export type PersistedRuntimeState = z.infer<typeof persistedRuntimeStateSchema>;

// -- Commands --

export const getExternalApiStateCmd = z.strictObject({
    type: z.literal('getExternalApiState'),
});

export const saveExternalApiConfigCmd = z.strictObject({
    type: z.literal('saveExternalApiConfig'),
    config: externalApiConfigSchema,
});

export const createApiTokenCmd = z.strictObject({
    type: z.literal('createApiToken'),
    label: z.string().trim().min(1).max(120),
    scopes: z.array(apiScopeSchema).min(1).max(4),
    modeLimit: apiModeLimitSchema.default('ask'),
    ttlDays: z.number().int().min(1).max(3650).optional(),
});
export type CreateApiTokenInput = Omit<z.infer<typeof createApiTokenCmd>, 'type'>;

export const revokeApiTokenCmd = z.strictObject({
    type: z.literal('revokeApiToken'),
    tokenId: z.string().min(1).max(128),
});

export const externalApiCommands = [
    getExternalApiStateCmd,
    saveExternalApiConfigCmd,
    createApiTokenCmd,
    revokeApiTokenCmd,
] as const;

export const externalApiReplies = [
    z.strictObject({
        status: z.literal('externalApiState'),
        config: externalApiConfigSchema,
        state: externalApiStatusSchema,
    }),
    z.strictObject({
        status: z.literal('apiTokenCreated'),
        token: z.string().min(16).max(256),
        info: apiTokenInfoSchema,
        state: externalApiStatusSchema,
    }),
] as const;

// -- RPC Authorization Helpers --

/**
 * Commands never permitted over the external HTTP /v1/rpc surface:
 * - Raw interactive PTY shell commands bypass Xratu's tool approval engine.
 * - Host lifecycle commands (`shutdown`, `saveExternalApiConfig`) must run via Desktop IPC or OS signals
 *   so an HTTP caller cannot deadlock its own response or tear down the user's desktop app.
 */
export const BLOCKED_EXTERNAL_RPC_COMMANDS: ReadonlySet<string> = new Set([
    'shutdown',
    'saveExternalApiConfig',
    'answerSecretRequest',
    'prepareAppUpdateInstall',
    'terminalCreate',
    'terminalWrite',
    'terminalResize',
    'terminalKill',
]);

/** Browser actions that are strictly read-only (safe under `plan` mode when browserAgentAccess is enabled). */
export const READ_ONLY_BROWSER_ACTIONS: ReadonlySet<string> = new Set([
    'status',
    'snapshot',
    'screenshot',
    'waitFor',
]);

/** Checks whether a caller's granted scopes satisfy a required RPC scope. */
export function hasRpcScope(granted: readonly ApiScope[], required: ApiScope): boolean {
    if (granted.includes('admin')) return true;
    if (required === 'read') return granted.includes('read') || granted.includes('operate');
    if (required === 'operate') return granted.includes('operate');
    return false;
}

/** Checks whether a caller's granted scopes allow calling the /mcp endpoint. */
export function hasMcpAccess(granted: readonly ApiScope[]): boolean {
    return granted.includes('mcp') || granted.includes('operate') || granted.includes('admin');
}

/** Checks whether a caller may issue a token containing every scope in `requested`. */
export function canGrantScopes(granted: readonly ApiScope[], requested: readonly ApiScope[]): boolean {
    return requested.every((scope) => granted.includes(scope));
}
