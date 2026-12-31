import { z } from 'zod';

const uuid = z.uuid();
const opaqueId = z.string().min(1).max(160);

export const proxyModeSchema = z.enum(['builtin', 'auto', 'custom', 'off']);
export type ProxyMode = z.infer<typeof proxyModeSchema>;

export const proxySourceSchema = z.enum(['builtin', 'setting', 'vscode', 'env', 'system', 'none']);
export type ProxySource = z.infer<typeof proxySourceSchema>;

export const NODE_ROUTE_RE = /^node:[A-Za-z0-9_-]{4,64}$/;
export const proxyRouteSpecSchema = z.string().trim().min(1).max(160).refine(
    (v) =>
        v === 'inherit'
        || v === 'auto'
        || v === 'direct'
        || v === 'proxy'
        || v === 'fastest'
        || v === 'opencode-smart'
        || NODE_ROUTE_RE.test(v),
    { message: 'Invalid proxy route specification' },
);
export type ProxyRouteSpec = z.infer<typeof proxyRouteSpecSchema>;

/**
 * Built-in-only route specs have no meaning once the bundled Mihomo engine is
 * disabled. Fall them back to a direct connection instead of forcing a stale
 * proxy URL or showing an active proxy route in the composer.
 */
export function applyProxyModeRouteFallback(route: ProxyRouteSpec, mode: ProxyMode | undefined): ProxyRouteSpec {
    if (!mode || mode === 'builtin') return route;
    if (mode === 'off') return 'direct';
    if (route === 'fastest' || route === 'opencode-smart' || NODE_ROUTE_RE.test(route)) return 'direct';
    return route;
}

export const proxySubsystemSchema = z.enum(['threads', 'downloads', 'browser', 'terminal', 'git', 'updates']);
export type ProxySubsystem = z.infer<typeof proxySubsystemSchema>;

export const proxyProviderScopeSchema = z.enum(['foreign', 'iranian', 'opencode-free']);
export type ProxyProviderScope = z.infer<typeof proxyProviderScopeSchema>;

export const tlsFragmentModeSchema = z.enum(['off', 'balanced', 'aggressive']);
export type TlsFragmentMode = z.infer<typeof tlsFragmentModeSchema>;

export const subsystemDefaultsSchema = z.strictObject({
    threads: proxyRouteSpecSchema,
    downloads: proxyRouteSpecSchema,
    browser: proxyRouteSpecSchema,
    terminal: proxyRouteSpecSchema,
    git: proxyRouteSpecSchema,
    updates: proxyRouteSpecSchema.optional(),
});
export const resolvedSubsystemDefaultsSchema = z.strictObject({
    threads: proxyRouteSpecSchema,
    downloads: proxyRouteSpecSchema,
    browser: proxyRouteSpecSchema,
    terminal: proxyRouteSpecSchema,
    git: proxyRouteSpecSchema,
    updates: proxyRouteSpecSchema,
});
export type ProxySubsystemDefaults = z.infer<typeof resolvedSubsystemDefaultsSchema>;

export const defaultSubsystemDefaults: ProxySubsystemDefaults = {
    threads: 'fastest',
    downloads: 'fastest',
    browser: 'auto',
    terminal: 'auto',
    git: 'auto',
    updates: 'direct',
};

export const builtinProxyConfigSchema = z.strictObject({
    activeNodeId: z.string().max(80).nullable().optional(),
    foreignThreadRoute: proxyRouteSpecSchema.optional(),
    iranianThreadRoute: proxyRouteSpecSchema.optional(),
    opencodeFreeThreadRoute: proxyRouteSpecSchema.optional(),
    iranDirectBypass: z.boolean().optional(),
    opencodeSmartRotation: z.boolean().optional(),
    geoBlockAutoRotation: z.boolean().optional(),
    fragmentMode: tlsFragmentModeSchema.optional(),
    customBinaryPath: z.string().trim().max(1024).optional(),
    autoUpdateHours: z.number().int().min(0).max(168).optional(),
    subsystemDefaults: subsystemDefaultsSchema.optional(),
    disabledNodeIds: z.array(z.string().max(80)).optional(),
});
export type BuiltinProxyConfig = z.infer<typeof builtinProxyConfigSchema>;

export interface ResolvedBuiltinProxyConfig {
    activeNodeId: string | null;
    foreignThreadRoute: ProxyRouteSpec;
    iranianThreadRoute: ProxyRouteSpec;
    opencodeFreeThreadRoute: ProxyRouteSpec;
    iranDirectBypass: boolean;
    opencodeSmartRotation: boolean;
    geoBlockAutoRotation: boolean;
    fragmentMode: TlsFragmentMode;
    customBinaryPath: string;
    autoUpdateHours: number;
    subsystemDefaults: ProxySubsystemDefaults;
    disabledNodeIds: string[];
}

export const defaultBuiltinProxyConfig: ResolvedBuiltinProxyConfig = {
    activeNodeId: null,
    foreignThreadRoute: 'fastest',
    iranianThreadRoute: 'auto',
    opencodeFreeThreadRoute: 'opencode-smart',
    iranDirectBypass: true,
    opencodeSmartRotation: true,
    geoBlockAutoRotation: true,
    fragmentMode: 'off',
    customBinaryPath: '',
    autoUpdateHours: 0,
    subsystemDefaults: { ...defaultSubsystemDefaults },
    disabledNodeIds: [],
};

export function normalizeBuiltinProxyConfig(input?: BuiltinProxyConfig | null): ResolvedBuiltinProxyConfig {
    // Older versions saved two independent switches. Respect an explicit opt-out
    // and let a manual route always take precedence over a stale rotation flag.
    const savedRoute = input?.opencodeFreeThreadRoute ?? 'opencode-smart';
    const openCodeRoute = savedRoute === 'opencode-smart' && input?.opencodeSmartRotation === false
        ? 'auto' : savedRoute;
    return {
        activeNodeId: input?.activeNodeId ?? null,
        foreignThreadRoute: input?.foreignThreadRoute ?? 'fastest',
        iranianThreadRoute: input?.iranianThreadRoute ?? 'auto',
        opencodeFreeThreadRoute: openCodeRoute,
        iranDirectBypass: input?.iranDirectBypass ?? true,
        opencodeSmartRotation: openCodeRoute === 'opencode-smart',
        geoBlockAutoRotation: input?.geoBlockAutoRotation ?? true,
        fragmentMode: input?.fragmentMode ?? 'off',
        customBinaryPath: input?.customBinaryPath?.trim() ?? '',
        autoUpdateHours: input?.autoUpdateHours ?? 0,
        subsystemDefaults: {
            ...defaultSubsystemDefaults,
            ...(input?.subsystemDefaults ?? {}),
        },
        disabledNodeIds: Array.isArray(input?.disabledNodeIds) ? [...new Set(input.disabledNodeIds)] : [],
    };
}

export const networkConfig = z.strictObject({
    offline: z.boolean(),
    proxyMode: proxyModeSchema,
    proxyUrl: z.string().trim().max(2048),
    noProxy: z.string().trim().max(4096),
    builtin: builtinProxyConfigSchema.optional(),
});
export type NetworkConfig = z.infer<typeof networkConfig>;

export const defaultNetworkConfig: NetworkConfig = {
    offline: false,
    proxyMode: 'auto',
    proxyUrl: '',
    noProxy: '',
    builtin: { ...defaultBuiltinProxyConfig },
};

export const networkStatus = z.strictObject({
    config: networkConfig,
    resolvedUrl: z.string().max(2048).nullable(),
    resolvedSource: proxySourceSchema,
    systemProxy: z.string().max(2048).nullable(),
});
export type NetworkStatus = z.infer<typeof networkStatus>;

export const detectedProxyPortSchema = z.strictObject({
    port: z.number().int().min(1).max(65535),
    protocol: z.enum(['http', 'socks5', 'mixed']),
    url: z.string().max(256),
    usable: z.boolean(),
});

export const detectedProxyGroupSchema = z.strictObject({
    service: z.string().min(1).max(128),
    url: z.string().max(256).nullable(),
    ports: z.array(detectedProxyPortSchema).max(16),
});
export type DetectedProxyGroup = z.infer<typeof detectedProxyGroupSchema>;

export const proxySubscriptionViewSchema = z.strictObject({
    id: opaqueId,
    name: z.string().min(1).max(160),
    sourceType: z.enum(['url', 'inline']),
    maskedSource: z.string().max(256),
    enabled: z.boolean(),
    fetchRoute: z.enum(['auto', 'direct', 'proxy']),
    nodeCount: z.number().int().min(0),
    lastUpdatedAt: z.number().int().min(0),
    lastError: z.string().max(512).nullable().optional(),
    uploadBytes: z.number().min(0).optional(),
    downloadBytes: z.number().min(0).optional(),
    totalBytes: z.number().min(0).optional(),
    expireAt: z.number().int().min(0).optional(),
});
export type ProxySubscriptionView = z.infer<typeof proxySubscriptionViewSchema>;

export const proxyNodeModelStatusSchema = z.strictObject({
    status: z.enum(['unknown', 'clean', 'rate_limited', 'geo_blocked', 'dead']),
    cooldownUntil: z.number().int().min(0).nullable(),
    validUntil: z.number().int().min(0).optional(),
});
export type ProxyNodeModelStatus = z.infer<typeof proxyNodeModelStatusSchema>;

export const proxyNodeViewSchema = z.strictObject({
    id: z.string().min(1).max(80),
    subscriptionId: opaqueId,
    name: z.string().min(1).max(160),
    protocol: z.enum(['vless', 'vmess', 'trojan', 'ss', 'hysteria2', 'tuic', 'http', 'socks5']),
    region: z.string().max(8),
    serverMasked: z.string().max(160),
    enabled: z.boolean(),
    latencyMs: z.number().int().min(0).nullable(),
    testedAt: z.number().int().min(0).nullable(),
    opencodeStatus: z.enum(['unknown', 'clean', 'rate_limited', 'geo_blocked', 'dead']),
    cooldownUntil: z.number().int().min(0).nullable(),
    opencodeModels: z.record(z.string().min(1).max(264), proxyNodeModelStatusSchema).optional(),
    geoBlockedHosts: z.array(z.string().max(128)).max(16).optional(),
});
export type ProxyNodeView = z.infer<typeof proxyNodeViewSchema>;

export const proxyHuntActivitySchema = z.strictObject({
    active: z.boolean(),
    target: z.enum(['opencode', 'geo', 'general']),
    phase: z.enum(['idle', 'hunting', 'switched', 'exhausted', 'error']),
    fromNodeName: z.string().max(160).nullable(),
    toNodeName: z.string().max(160).nullable(),
    tested: z.number().int().min(0),
    total: z.number().int().min(0),
    message: z.string().max(300).optional(),
    updatedAt: z.number().int().min(0),
    threadId: z.string().max(128).optional(),
    model: z.string().min(1).max(256).optional(),
});
export type ProxyHuntActivity = z.infer<typeof proxyHuntActivitySchema>;

export const builtInProxyStatusSchema = z.strictObject({
    coreState: z.enum(['stopped', 'starting', 'running', 'missing_binary', 'error']),
    coreVersion: z.string().max(128).nullable(),
    corePath: z.string().max(1024).nullable(),
    coreError: z.string().max(512).nullable(),
    pendingReload: z.boolean(),
    ports: z.strictObject({
        mux: z.number().int().nullable(),
        browser: z.number().int().nullable(),
        terminal: z.number().int().nullable(),
    }),
    mode: proxyModeSchema,
    offline: z.boolean(),
    systemProxyDetected: z.string().max(256).nullable(),
    activeNodeId: z.string().max(80).nullable(),
    activeNodeName: z.string().max(160).nullable(),
    opencodeNodeId: z.string().max(80).nullable(),
    opencodeNodeName: z.string().max(160).nullable(),
    subsystemDefaults: resolvedSubsystemDefaultsSchema,
    builtinConfig: z.strictObject({
        activeNodeId: z.string().max(80).nullable(),
        foreignThreadRoute: proxyRouteSpecSchema,
        iranianThreadRoute: proxyRouteSpecSchema,
        opencodeFreeThreadRoute: proxyRouteSpecSchema,
        iranDirectBypass: z.boolean(),
        opencodeSmartRotation: z.boolean(),
        geoBlockAutoRotation: z.boolean(),
        fragmentMode: tlsFragmentModeSchema,
        customBinaryPath: z.string().max(1024),
        autoUpdateHours: z.number().int().min(0).max(168),
        subsystemDefaults: resolvedSubsystemDefaultsSchema,
        disabledNodeIds: z.array(z.string().max(80)),
    }),
    subscriptions: z.array(proxySubscriptionViewSchema).max(64),
    nodes: z.array(proxyNodeViewSchema),
    probes: z.array(z.object({ id: z.string(), latencyMs: z.number().nullable(), ok: z.boolean() })).optional(),
    hunt: proxyHuntActivitySchema.nullable(),
    vaultMode: z.enum(['keyring', 'memory']).optional(),
    vaultState: z.enum(['empty', 'unlocked', 'locked', 'error', 'memory']).optional(),
    uplinkInterface: z.string().max(128).nullable().optional(),
    vpnCoexistence: z.enum(['direct', 'isolated', 'unisolated']).optional(),
});
export type BuiltInProxyStatus = z.infer<typeof builtInProxyStatusSchema>;

export const getNetworkState = z.strictObject({
    type: z.literal('getNetworkState'),
});

export const saveNetworkConfig = z.strictObject({
    type: z.literal('saveNetworkConfig'),
    config: networkConfig,
});

export const detectLocalProxiesCmd = z.strictObject({
    type: z.literal('detectLocalProxies'),
});

export const testNetworkRoute = z.strictObject({
    type: z.literal('testNetworkRoute'),
    providerEndpoint: z.string().trim().max(2048).optional(),
});

// Built-in Mihomo Proxy Engine commands
export const proxyGetStatusCmd = z.strictObject({
    type: z.literal('proxyGetStatus'),
});

export const proxyAddSubscriptionCmd = z.strictObject({
    type: z.literal('proxyAddSubscription'),
    name: z.string().trim().max(160).optional(),
    source: z.string().trim().min(1).max(2_000_000),
    fetchRoute: z.enum(['auto', 'direct', 'proxy']).optional(),
});
export type ProxyAddSubscriptionInput = Omit<z.input<typeof proxyAddSubscriptionCmd>, 'type'>;

export const proxyRefreshSubscriptionCmd = z.strictObject({
    type: z.literal('proxyRefreshSubscription'),
    subscriptionId: opaqueId,
});

export const proxyRemoveSubscriptionCmd = z.strictObject({
    type: z.literal('proxyRemoveSubscription'),
    subscriptionId: opaqueId,
});

export const proxyToggleSubscriptionCmd = z.strictObject({
    type: z.literal('proxyToggleSubscription'),
    subscriptionId: opaqueId,
    enabled: z.boolean(),
});

export const proxySelectDefaultNodeCmd = z.strictObject({
    type: z.literal('proxySelectDefaultNode'),
    nodeId: z.string().max(80).nullable(),
});

export const proxyToggleNodeCmd = z.strictObject({
    type: z.literal('proxyToggleNode'),
    nodeId: z.string().min(1).max(80),
    enabled: z.boolean(),
});

export const proxyTestNodesCmd = z.strictObject({
    type: z.literal('proxyTestNodes'),
    nodeIds: z.array(z.string().min(1).max(80)).max(200).optional(),
    target: z.enum(['general', 'opencode']).optional(),
    model: z.string().trim().max(256).optional(),
    useOpenCodeCli: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    passive: z.boolean().optional(),
});
export type ProxyTestNodesInput = Omit<z.input<typeof proxyTestNodesCmd>, 'type'>;

export const proxyFindWorkingNodeCmd = z.strictObject({
    type: z.literal('proxyFindWorkingNode'),
    target: z.enum(['opencode', 'geo', 'general']),
    targetUrl: z.string().trim().max(2048).optional(),
    model: z.string().trim().max(256).optional(),
    useOpenCodeCli: z.boolean().optional(),
    excludeCurrentNode: z.boolean().optional(),
    projectId: uuid.optional(),
    sessionId: uuid.optional(),
    bindToThread: z.boolean().optional(),
});
export type ProxyFindWorkingNodeInput = Omit<z.input<typeof proxyFindWorkingNodeCmd>, 'type'>;

export const proxySetThreadRouteCmd = z.strictObject({
    type: z.literal('proxySetThreadRoute'),
    projectId: uuid,
    sessionId: uuid,
    route: proxyRouteSpecSchema,
    providerScope: proxyProviderScopeSchema.optional(),
});

export const proxySetSubsystemRouteCmd = z.strictObject({
    type: z.literal('proxySetSubsystemRoute'),
    subsystem: proxySubsystemSchema,
    route: proxyRouteSpecSchema,
    providerScope: proxyProviderScopeSchema.optional(),
});

export const proxySetDownloadRouteCmd = z.strictObject({
    type: z.literal('proxySetDownloadRoute'),
    downloadId: opaqueId,
    route: proxyRouteSpecSchema,
});

export const proxyApplyPendingReloadCmd = z.strictObject({
    type: z.literal('proxyApplyPendingReload'),
});

export const proxyRestartCoreCmd = z.strictObject({
    type: z.literal('proxyRestartCore'),
});

export const proxyScanExternalClientsCmd = z.strictObject({
    type: z.literal('proxyScanExternalClients'),
    clientFolder: z.string().min(1).max(4096).optional(),
});

export const proxyCommitExternalImportCmd = z.strictObject({
    type: z.literal('proxyCommitExternalImport'),
    token: opaqueId,
    itemIds: z.array(opaqueId).min(1).max(60),
});
export type ProxyCommitExternalImportInput = Omit<z.input<typeof proxyCommitExternalImportCmd>, 'type'>;

export const externalProxyImportItemSchema = z.strictObject({
    id: opaqueId,
    client: z.string().min(1).max(80),
    name: z.string().min(1).max(160),
    sourceType: z.enum(['url', 'inline']),
    maskedSource: z.string().max(256),
    nodeCount: z.number().int().min(0),
    needsFetch: z.boolean(),
    alreadyImported: z.boolean(),
    uploadBytes: z.number().min(0).optional(),
    downloadBytes: z.number().min(0).optional(),
    totalBytes: z.number().min(0).optional(),
    expireAt: z.number().int().min(0).optional(),
});
export type ExternalProxyImportItem = z.infer<typeof externalProxyImportItemSchema>;

export const proxyCommands = [
    proxyGetStatusCmd,
    proxyAddSubscriptionCmd,
    proxyRefreshSubscriptionCmd,
    proxyRemoveSubscriptionCmd,
    proxyToggleSubscriptionCmd,
    proxySelectDefaultNodeCmd,
    proxyToggleNodeCmd,
    proxyTestNodesCmd,
    proxyFindWorkingNodeCmd,
    proxySetThreadRouteCmd,
    proxySetSubsystemRouteCmd,
    proxySetDownloadRouteCmd,
    proxyApplyPendingReloadCmd,
    proxyRestartCoreCmd,
    proxyScanExternalClientsCmd,
    proxyCommitExternalImportCmd,
] as const;

export const networkReplies = [
    z.strictObject({ status: z.literal('networkState'), state: networkStatus }),
    z.strictObject({ status: z.literal('detectedProxies'), groups: z.array(detectedProxyGroupSchema).max(32) }),
    z.strictObject({
        status: z.literal('networkTest'),
        ok: z.boolean(),
        detailKey: z.string().max(64).optional(),
        params: z.record(z.string().max(64), z.string().max(512)).optional(),
    }),
    z.strictObject({
        status: z.literal('proxyStatus'),
        proxy: builtInProxyStatusSchema,
        message: z.string().max(512).optional(),
        importedCount: z.number().int().min(0).optional(),
        skippedCount: z.number().int().min(0).optional(),
        selectedNodeId: z.string().max(80).nullable().optional(),
        selectedNodeName: z.string().max(160).nullable().optional(),
    }),
    z.strictObject({
        status: z.literal('proxyExternalScan'),
        token: opaqueId,
        items: z.array(externalProxyImportItemSchema).max(60),
    }),
] as const;

/**
 * ISO 3166-1 alpha-2 country/region codes outside Anthropic's Supported Regions Policy.
 * Used to warn users before pinning a Claude Code thread to a restricted exit node.
 */
export const ANTHROPIC_UNSUPPORTED_REGIONS: ReadonlySet<string> = new Set([
    'IR', 'HK', 'CN', 'MO', 'RU', 'BY', 'KP', 'SY', 'CU',
]);

export function isAnthropicUnsupportedRegion(region?: string | null): boolean {
    const code = (region ?? '').trim().toUpperCase();
    return code.length === 2 && ANTHROPIC_UNSUPPORTED_REGIONS.has(code);
}

/**
 * Auto-switching proxy presets that must never be used with Claude Code
 * (changing exit IPs mid-session or across turns risks permanent account bans).
 */
export function isClaudeAutoSwitchRoute(route: ProxyRouteSpec): boolean {
    return route === 'fastest' || route === 'opencode-smart' || route === 'auto' || route === 'proxy';
}

/**
 * Resolve a thread proxy route safely for Claude Code CLI:
 * - Auto-switching presets (`fastest`, `opencode-smart`, `auto`, `proxy`) are disabled.
 * - Defaults to `'inherit'` (External Proxy: OS/system/env/custom proxy or OS VPN/direct,
 *   never Xratu's built-in Mihomo rotating pool).
 * - Explicit `'direct'` bypasses all proxies; explicit `'node:<id>'` uses only that pinned node.
 */
export function resolveClaudeSafeProxyRoute(
    route: ProxyRouteSpec = 'inherit',
): ProxyRouteSpec {
    if (route.startsWith('node:')) return route;
    if (route === 'direct') return 'direct';
    if (isClaudeAutoSwitchRoute(route)) return 'inherit';
    return 'inherit';
}
