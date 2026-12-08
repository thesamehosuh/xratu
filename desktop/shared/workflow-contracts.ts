import { z } from 'zod';
import { proxyRouteSpecSchema } from './network';

const id = z.uuid();
const opaqueId = z.string().min(1).max(160);

// ── Desktop Resilience Preferences ──────────────────────────────────────────

export const resilienceConfig = z.strictObject({
    keepAwakeWhileWorking: z.boolean(),
    desktopNotifications: z.boolean(),
});
export type ResilienceConfig = z.infer<typeof resilienceConfig>;

export const defaultResilienceConfig: ResilienceConfig = {
    keepAwakeWhileWorking: true,
    desktopNotifications: true,
};

export const saveResilienceConfigCmd = z.strictObject({
    type: z.literal('saveResilienceConfig'),
    config: resilienceConfig,
});

// ── Desktop Workbench Preferences (Chat, Diffs, Browser, Worktrees) ─────────

export const themePresetIdSchema = z.enum(['xratu', 'sakura', 'nordic', 'violet', 'amber', 'daylight']);
export type ThemePresetId = z.infer<typeof themePresetIdSchema>;

export const wallpaperIdSchema = z.enum([
    'none',
    'obsidian-mist',
    'sakura-haze',
    'nordic-dusk',
    'velvet-dusk',
    'amber-glow',
    'warm-linen',
    'custom',
]);
export type WallpaperId = z.infer<typeof wallpaperIdSchema>;

export const defaultWallpaperPrefs = {
    wallpaper: 'obsidian-mist',
    wallpaperBlur: 0,
    wallpaperOpacity: 20,
} as const;

export const keybindingsMapSchema = z.record(z.string().min(1).max(40), z.string().min(1).max(64));

export const modelContextOverrideSchema = z.strictObject({
    id: z.string().trim().min(1).max(240),
    engineId: z.enum(['xratu', 'opencode', 'claude', 'codex', 'antigravity']).default('xratu'),
    providerId: z.string().trim().max(120).optional(),
    providerLabel: z.string().trim().max(120).optional(),
    modelId: z.string().trim().min(1).max(200),
    label: z.string().trim().max(200).optional(),
    contextWindow: z.number().int().min(4096).max(2_000_000),
});
export type ModelContextOverride = z.infer<typeof modelContextOverrideSchema>;

export const desktopPrefsSchema = z.strictObject({
    replyLanguage: z.enum(['interface', 'auto', 'en', 'fa']),
    sendShortcut: z.enum(['enter', 'mod-enter']),
    followUpBehavior: z.enum(['queue', 'steer']),
    doubleEnterToSteer: z.boolean().default(true),
    toolDisplay: z.enum(['all', 'errors', 'minimal']),
    showContextMeter: z.boolean().default(false),
    contextWindowOverride: z.number().int().min(0).max(2_000_000).default(0),
    modelContextOverrides: z.array(modelContextOverrideSchema).max(128).default([]),
    autoCompactThreshold: z.number().int().min(0).max(95).default(85),
    errorExplanations: z.boolean(),
    inAppToasts: z.boolean(),
    confirmDeleteThread: z.boolean(),
    diffLayout: z.enum(['unified', 'split']),
    diffHideWhitespace: z.boolean(),
    autoWatchPrs: z.boolean(),
    browserAgentAccess: z.boolean(),
    browserDefaultViewport: z.enum(['fill', 'desktop', 'mobile']),
    worktreeBranchPrefix: z.string().trim().min(1).max(40).regex(/^[a-zA-Z0-9._-]+$/),
    worktreeRunSetupScripts: z.boolean(),
    themePreset: themePresetIdSchema.default('xratu'),
    wallpaper: wallpaperIdSchema.default(defaultWallpaperPrefs.wallpaper),
    wallpaperBlur: z.number().int().min(0).max(48).default(defaultWallpaperPrefs.wallpaperBlur),
    wallpaperOpacity: z.number().int().min(0).max(100).default(defaultWallpaperPrefs.wallpaperOpacity),
    keybindings: keybindingsMapSchema.default({}),
});
export type DesktopPrefs = z.infer<typeof desktopPrefsSchema>;

export function modelContextOverrideId(engineId: string, modelId: string, providerId?: string): string {
    return `${engineId.trim().toLowerCase()}:${(providerId ?? '').trim().toLowerCase()}:${modelId.trim().toLowerCase()}`;
}

export function resolveModelContextWindow(
    prefs: Pick<DesktopPrefs, 'contextWindowOverride' | 'modelContextOverrides'>,
    target: { engineId?: string; providerId?: string; modelId?: string },
): number | undefined {
    const model = target.modelId?.trim().toLowerCase();
    const list = prefs.modelContextOverrides ?? [];
    if (model && list.length > 0) {
        const engine = target.engineId?.trim().toLowerCase();
        const provider = target.providerId?.trim().toLowerCase();
        const exact = list.find((entry) =>
            entry.modelId.trim().toLowerCase() === model
            && (!engine || entry.engineId === engine)
            && (!provider || !entry.providerId || entry.providerId.trim().toLowerCase() === provider));
        if (exact && exact.contextWindow > 0) return exact.contextWindow;
        const byModel = list.find((entry) =>
            entry.modelId.trim().toLowerCase() === model
            && (!engine || entry.engineId === engine));
        if (byModel && byModel.contextWindow > 0) return byModel.contextWindow;
    }
    if (prefs.contextWindowOverride > 0) return prefs.contextWindowOverride;
    return undefined;
}

export const defaultDesktopPrefs: DesktopPrefs = {
    replyLanguage: 'interface',
    sendShortcut: 'enter',
    followUpBehavior: 'queue',
    doubleEnterToSteer: true,
    toolDisplay: 'all',
    showContextMeter: false,
    contextWindowOverride: 0,
    modelContextOverrides: [],
    autoCompactThreshold: 85,
    errorExplanations: true,
    inAppToasts: true,
    confirmDeleteThread: true,
    diffLayout: 'unified',
    diffHideWhitespace: false,
    autoWatchPrs: true,
    browserAgentAccess: true,
    browserDefaultViewport: 'desktop',
    worktreeBranchPrefix: 'xratu',
    worktreeRunSetupScripts: true,
    themePreset: 'xratu',
    ...defaultWallpaperPrefs,
    keybindings: {},
};

export const saveDesktopPrefsCmd = z.strictObject({
    type: z.literal('saveDesktopPrefs'),
    prefs: desktopPrefsSchema,
});

// ── Dual USD + Toman Usage & Spend Ledger ───────────────────────────────────

export const usageCurrency = z.enum(['USD', 'IRT']);

export const usageTotalsSchema = z.strictObject({
    input: z.number().min(0),
    output: z.number().min(0),
    cached: z.number().min(0),
    USD: z.number().min(0),
    IRT: z.number().min(0),
});

export const ledgerCellSchema = usageTotalsSchema.extend({
    model: z.string().min(1).max(200),
    host: z.string().min(1).max(255),
});

export const ledgerDaySchema = z.strictObject({
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    cells: z.array(ledgerCellSchema).max(200),
});

export const providerUsageViewSchema = usageTotalsSchema.extend({
    host: z.string().min(1).max(255),
    label: z.string().min(1).max(160),
    iranian: z.boolean(),
});

export const modelRateViewSchema = usageTotalsSchema.extend({
    id: z.string().min(1).max(200),
    host: z.string().max(255),
    source: z.enum(['override', 'provider', 'gateway', 'builtin', 'unknown']),
    currency: usageCurrency,
    inputRate: z.number().min(0),
    outputRate: z.number().min(0),
    cachedRate: z.number().min(0).nullable(),
});

export const gatewayRateEntrySchema = z.strictObject({
    host: z.string().min(1).max(255),
    tomanPerUsd: z.number().positive(),
    markupPercent: z.number().min(0).max(500).optional(),
});
export type GatewayRateEntry = z.infer<typeof gatewayRateEntrySchema>;

export const usageStateViewSchema = z.strictObject({
    providers: z.array(providerUsageViewSchema).max(200),
    rates: z.array(modelRateViewSchema).max(300),
    history: z.array(ledgerDaySchema).max(180),
    allTime: usageTotalsSchema,
    gatewayRates: z.array(gatewayRateEntrySchema).max(64),
    fallbackTomanPerUsd: z.number().min(0).nullable(),
});
export type DesktopUsageState = z.infer<typeof usageStateViewSchema>;

export const getUsageStateCmd = z.strictObject({
    type: z.literal('getUsageState'),
});
export const saveModelPricingCmd = z.strictObject({
    type: z.literal('saveModelPricing'),
    model: z.string().trim().min(1).max(200),
    input: z.number().min(0).max(1_000_000_000),
    output: z.number().min(0).max(1_000_000_000),
    cachedInput: z.number().min(0).max(1_000_000_000).nullable(),
    currency: usageCurrency,
});
export const removeModelPricingCmd = z.strictObject({
    type: z.literal('removeModelPricing'),
    model: z.string().trim().min(1).max(200),
});
export const saveGatewayRateCmd = z.strictObject({
    type: z.literal('saveGatewayRate'),
    host: z.string().trim().max(255).optional(),
    tomanPerUsd: z.number().min(0).max(100_000_000).nullable().optional(),
    markupPercent: z.number().min(0).max(500).optional(),
    removeHost: z.boolean().optional(),
    fallbackTomanPerUsd: z.number().min(0).max(100_000_000).nullable().optional(),
});
export const clearUsageHistoryCmd = z.strictObject({
    type: z.literal('clearUsageHistory'),
});

// ── Shared Live Browser Panel & Broker ──────────────────────────────────────

export const browserStateSchema = z.strictObject({
    browserId: z.string().max(64),
    status: z.enum(['closed', 'starting', 'ready', 'error']),
    url: z.string().max(8192),
    title: z.string().max(512),
    loading: z.boolean(),
    viewport: z.strictObject({
        width: z.number().int().min(240).max(2560),
        height: z.number().int().min(240).max(2560),
    }),
    viewportMode: z.enum(['fill', 'fixed']),
    consoleErrors: z.array(z.string().max(1024)).max(30),
    failedRequests: z.array(z.string().max(1024)).max(30),
    proxyRoute: z.string().max(160).optional(),
    error: z.string().max(1024).optional(),
});
export type DesktopBrowserState = z.infer<typeof browserStateSchema>;

export const browserFrameSchema = z.strictObject({
    browserId: z.string().max(64),
    width: z.number().int().min(1).max(4096),
    height: z.number().int().min(1).max(4096),
    mime: z.enum(['image/jpeg', 'image/png']),
    dataBase64: z.string().max(6_000_000),
    capturedAt: z.number().int().min(0),
});
export type DesktopBrowserFrame = z.infer<typeof browserFrameSchema>;

export const browserScopeSchema = z.strictObject({ projectId: id, sessionId: id });
export type BrowserScope = z.infer<typeof browserScopeSchema>;

export const browserCommandCmd = z.strictObject({
    type: z.literal('browserCommand'),
    scope: browserScopeSchema.optional(),
    action: z.enum([
        'status', 'open', 'navigate', 'back', 'forward', 'reload',
        'resize', 'click', 'fill', 'type', 'press', 'scroll', 'waitFor',
        'snapshot', 'screenshot', 'evaluate', 'close',
    ]),
    url: z.string().max(8192).optional(),
    width: z.number().int().min(240).max(2560).optional(),
    height: z.number().int().min(240).max(2560).optional(),
    mode: z.enum(['fill', 'fixed']).optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    locator: z.string().max(1024).optional(),
    text: z.string().max(32_768).optional(),
    urlIncludes: z.string().max(2048).optional(),
    timeoutMs: z.number().int().min(100).max(30_000).optional(),
    key: z.string().max(128).optional(),
    deltaX: z.number().optional(),
    deltaY: z.number().optional(),
    expression: z.string().max(32_768).optional(),
});
export type BrowserCommandInput = Omit<z.input<typeof browserCommandCmd>, 'type'>;

export const browserResultReply = z.strictObject({
    status: z.literal('browserResult'),
    state: browserStateSchema,
    frame: browserFrameSchema.optional(),
    snapshotText: z.string().max(65_536).optional(),
    evalResult: z.string().max(65_536).optional(),
    error: z.string().max(1024).optional(),
});
export type BrowserResultReply = z.infer<typeof browserResultReply>;

export const browserBrokerRequest = z.strictObject({
    broker: z.literal('browser'),
    id,
    offline: z.boolean(),
    command: browserCommandCmd,
});
export const browserBrokerReply = z.strictObject({
    broker: z.literal('browser'),
    id,
    result: browserResultReply,
});
export type BrowserBrokerRequest = z.infer<typeof browserBrokerRequest>;
export type BrowserBrokerReply = z.infer<typeof browserBrokerReply>;

// ── Pull Requests ───────────────────────────────────────────────────────────

export const prCheckSchema = z.strictObject({
    name: z.string().max(500),
    status: z.enum(['pending', 'success', 'failure', 'cancelled', 'action-required', 'neutral', 'skipped']),
    required: z.boolean(),
    url: z.string().max(2048).nullable(),
});

export const prCommentSchema = z.strictObject({
    id: z.string().max(200),
    body: z.string().max(4000),
    createdAt: z.string().max(64),
    editedAt: z.string().max(64).nullable(),
    author: z.strictObject({ login: z.string().max(100) }).nullable(),
    path: z.string().max(1024).nullable(),
    url: z.string().max(2048).nullable(),
    reviewState: z.string().max(64).nullable(),
});

export const prSnapshotSchema = z.strictObject({
    title: z.string().max(500),
    state: z.enum(['open', 'closed', 'merged']),
    isDraft: z.boolean(),
    headBranch: z.string().max(1024),
    baseBranch: z.string().max(1024),
    headSha: z.string().max(64),
    mergeability: z.enum(['clean', 'conflicting', 'unknown']),
    reviewDecision: z.string().max(64).nullable(),
    checks: z.array(prCheckSchema).max(200),
    comments: z.array(prCommentSchema).max(50),
    commentCount: z.number().int().min(0).optional(),
    author: z.strictObject({ login: z.string().max(100) }).nullable(),
    syncedAt: z.string().max(64),
});

export const prLinkViewSchema = z.strictObject({
    host: z.literal('github.com'),
    repository: z.string().max(255),
    number: z.number().int().min(1),
    url: z.string().max(2048),
    linkedAt: z.string().max(64),
    source: z.enum(['user', 'agent']),
    watch: z.boolean(),
    snapshot: prSnapshotSchema.nullable(),
    error: z.string().max(512).optional(),
});
export type DesktopPrLinkView = z.infer<typeof prLinkViewSchema>;

export const prViewSchema = z.strictObject({
    links: z.array(prLinkViewSchema).max(50),
    offline: z.boolean(),
});
export type DesktopPrView = z.infer<typeof prViewSchema>;

export const listPullRequestsCmd = z.strictObject({
    type: z.literal('listPullRequests'),
    projectId: id,
    sessionId: id,
});
export const linkPullRequestCmd = z.strictObject({
    type: z.literal('linkPullRequest'),
    projectId: id,
    sessionId: id,
    url: z.string().trim().min(1).max(2048),
    watch: z.boolean().optional(),
});
export const unlinkPullRequestCmd = z.strictObject({
    type: z.literal('unlinkPullRequest'),
    projectId: id,
    sessionId: id,
    url: z.string().trim().min(1).max(2048),
});
export const refreshPullRequestCmd = z.strictObject({
    type: z.literal('refreshPullRequest'),
    projectId: id,
    sessionId: id,
    url: z.string().trim().min(1).max(2048).optional(),
});
export const watchPullRequestCmd = z.strictObject({
    type: z.literal('watchPullRequest'),
    projectId: id,
    sessionId: id,
    url: z.string().trim().min(1).max(2048),
    watch: z.boolean(),
});

// ── Downloads ───────────────────────────────────────────────────────────────

export const downloadStatusSchema = z.enum([
    'queued', 'downloading', 'retrying', 'verifying', 'paused', 'interrupted', 'completed', 'failed', 'cancelled',
]);
export const downloadErrorSchema = z.enum([
    'downloadNetworkError', 'downloadHttpError', 'downloadUnsafeUrl', 'downloadFileError',
    'downloadChanged', 'downloadChecksumError', 'downloadTooLarge', 'downloadOffline', 'downloadProxyMissing',
]);

export const downloadViewSchema = z.strictObject({
    id: opaqueId,
    owner: z.strictObject({ projectId: id, sessionId: id }).optional(),
    path: z.string().max(4096),
    source: z.string().max(2048),
    route: proxyRouteSpecSchema,
    effectiveRoute: z.enum(['proxy', 'direct']).optional(),
    effectiveNodeName: z.string().max(160).optional(),
    status: downloadStatusSchema,
    received: z.number().int().min(0),
    total: z.number().int().min(0).nullable(),
    bytesPerSecond: z.number().min(0),
    attempts: z.number().int().min(0),
    retryAt: z.number().int().min(0).optional(),
    error: downloadErrorSchema.optional(),
    httpStatus: z.number().int().min(100).max(599).optional(),
    sha256: z.string().max(128).optional(),
    createdAt: z.number().int().min(0),
    updatedAt: z.number().int().min(0),
});
export type DesktopDownloadView = z.infer<typeof downloadViewSchema>;

export const listDownloadsCmd = z.strictObject({
    type: z.literal('listDownloads'),
});
export const startDownloadCmd = z.strictObject({
    type: z.literal('startDownload'),
    url: z.string().trim().min(1).max(4096),
    filename: z.string().trim().max(255).optional(),
    route: proxyRouteSpecSchema.optional(),
    sha256: z.string().trim().regex(/^[a-fA-F0-9]{64}$/).optional(),
    projectId: id.optional(),
});
export type StartDownloadInput = Omit<z.input<typeof startDownloadCmd>, 'type'>;

export const downloadActionCmd = z.strictObject({
    type: z.literal('downloadAction'),
    id: opaqueId,
    action: z.enum(['resume', 'restart', 'cancel', 'remove']),
});

// ── Scheduled Tasks / Routines ──────────────────────────────────────────────

export const routineScheduleSchema = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('interval'), everyMs: z.number().int().min(60_000).max(30 * 24 * 60 * 60 * 1000) }),
    z.strictObject({
        type: z.literal('fixed_time'),
        timeOfDay: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/),
        weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
    }),
    z.strictObject({ type: z.literal('once'), runAt: z.string().min(8).max(64) }),
]);
export type DesktopRoutineSchedule = z.infer<typeof routineScheduleSchema>;

export const routineViewSchema = z.strictObject({
    id: opaqueId,
    title: z.string().min(1).max(160),
    projectId: id,
    projectName: z.string().max(255),
    prompt: z.string().min(1).max(16_000),
    mode: z.enum(['ask', 'auto-edit', 'plan']),
    schedule: routineScheduleSchema,
    enabled: z.boolean(),
    createdAt: z.number().int().min(0),
    updatedAt: z.number().int().min(0),
    nextRunAt: z.number().int().min(0).nullable(),
    lastRunAt: z.number().int().min(0).nullable(),
    lastStatus: z.enum(['idle', 'running', 'completed', 'failed']).optional(),
    lastError: z.string().max(512).optional(),
    lastSessionId: id.nullable().optional(),
});
export type DesktopRoutineView = z.infer<typeof routineViewSchema>;

export const listRoutinesCmd = z.strictObject({
    type: z.literal('listRoutines'),
});
export const saveRoutineCmd = z.strictObject({
    type: z.literal('saveRoutine'),
    id: opaqueId.optional(),
    title: z.string().trim().min(1).max(160),
    projectId: id,
    prompt: z.string().trim().min(1).max(16_000),
    mode: z.enum(['ask', 'auto-edit', 'plan']).optional(),
    schedule: routineScheduleSchema,
    enabled: z.boolean().optional(),
});
export type SaveRoutineInput = Omit<z.input<typeof saveRoutineCmd>, 'type'>;

export const deleteRoutineCmd = z.strictObject({
    type: z.literal('deleteRoutine'),
    id: opaqueId,
});
export const toggleRoutineCmd = z.strictObject({
    type: z.literal('toggleRoutine'),
    id: opaqueId,
    enabled: z.boolean(),
});
export const runRoutineNowCmd = z.strictObject({
    type: z.literal('runRoutineNow'),
    id: opaqueId,
});

// ── Exports for contracts.ts ────────────────────────────────────────────────

export const workflowCommands = [
    saveResilienceConfigCmd,
    saveDesktopPrefsCmd,
    getUsageStateCmd,
    saveModelPricingCmd,
    removeModelPricingCmd,
    saveGatewayRateCmd,
    clearUsageHistoryCmd,
    browserCommandCmd,
    listPullRequestsCmd,
    linkPullRequestCmd,
    unlinkPullRequestCmd,
    refreshPullRequestCmd,
    watchPullRequestCmd,
    listDownloadsCmd,
    startDownloadCmd,
    downloadActionCmd,
    listRoutinesCmd,
    saveRoutineCmd,
    deleteRoutineCmd,
    toggleRoutineCmd,
    runRoutineNowCmd,
] as const;

export const workflowReplies = [
    z.strictObject({ status: z.literal('usageState'), state: usageStateViewSchema }),
    browserResultReply,
    z.strictObject({ status: z.literal('pullRequests'), projectId: id, sessionId: id, view: prViewSchema }),
    z.strictObject({ status: z.literal('downloads'), downloads: z.array(downloadViewSchema).max(200) }),
    z.strictObject({ status: z.literal('routines'), routines: z.array(routineViewSchema).max(100) }),
    z.strictObject({ status: z.literal('wallpaper'), url: z.string().max(512).nullable() }),
] as const;

export type SaveModelPricingInput = Omit<z.input<typeof saveModelPricingCmd>, 'type'>;
export type SaveGatewayRateInput = Omit<z.input<typeof saveGatewayRateCmd>, 'type'>;
