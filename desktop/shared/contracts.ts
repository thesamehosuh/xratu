import { outputLimit } from './thread-limits';
import { appearancePrefs, type DesktopAppearance } from './appearance';
import {
    connectionId, deleteConnectionCmd, discoveredRuntime, discoverLocalRuntimesCmd,
    inspectConnectionModelsCmd, inspectModels, modelCatalogItem, modelConnection, modelName,
    modelPreferences, projectModelOverride, protectedKey, saveConnectionCmd, savedConnection,
    saveModel, saveProvider, setActiveConnectionCmd, setModelPreferencesCmd, setProjectModelOverrideCmd,
    type InspectConnectionModelsInput, type ModelConnection, type ModelPreferences,
    type ProjectModelOverride, type SaveConnectionInput, type SaveProviderInput,
} from './model-connection';
import {
    detectLocalProxiesCmd, getNetworkState, networkConfig, networkReplies, proxyCommands,
    saveNetworkConfig, testNetworkRoute,
    type NetworkConfig, type ProxyAddSubscriptionInput, type ProxyCommitExternalImportInput,
    type ProxyFindWorkingNodeInput, type ProxyProviderScope, type ProxyRouteSpec, type ProxySubsystem,
    type ProxyTestNodesInput,
} from './network';
import { z } from 'zod';
import { historyPreview, historyCommit, historyList, historyRead, historyReplies } from './history-import';
import { listWorkspaceFiles, projectFilePath, workspaceFileLimit } from './text-attachment';
import {
    projectApprovalRule, projectScript, workbenchCommands, workbenchReplies,
    type CreateWorktreeInput, type GitCommitInput, type ProjectApprovalRule, type ProjectScript,
    type TerminalCreateInput,
} from './workbench-contracts';
import {
    ecosystemCommands, ecosystemReplies,
    type BrowseSkills, type CreateSkillInput, type DesktopHookEntry, type McpServerPayload, type SetProjectTrustInput, type TestHookInput,
} from './ecosystem-contracts';
import {
    cliEngineId, engineConfig, orchestrationCommands, orchestrationReplies,
    type AntigravityAuthStartInput, type CliEngineId, type CloneGitProjectInput, type CreateAgentProfileInput,
    type CreateChildSessionInput, type DesktopEngineId, type EngineConfig, type ForkThreadInput,
    type InitGitProjectInput, type OrganizeThreadInput,
} from './orchestration-contracts';
import {
    desktopPrefsSchema, resilienceConfig, workflowCommands, workflowReplies,
    type BrowserCommandInput, type DesktopPrefs, type ResilienceConfig, type SaveGatewayRateInput,
    type SaveModelPricingInput, type SaveRoutineInput, type StartDownloadInput,
} from './workflow-contracts';
import { oauthCommands, oauthReplies } from './oauth-contracts';
import {
    externalApiCommands, externalApiConfigSchema, externalApiReplies,
    type CreateApiTokenInput, type ExternalApiConfig,
} from './api-contracts';
import { updaterCommands, updaterReplies } from './updater-contracts';
import {
    turnMode, readThread, setComposerModel, startTurn, stopTurn, decideEdit, restoreEdit,
    decideApproval, revokeSessionGrant, steerTurn, updateQueuedTurn, backgroundTerminal, compactThread, rewindThread,
    answerQuestion, answerSecretRequest, dismissPromptSuggestion, manageThreadGoal, startCliReview, updateLiveSessionOptions, updateLimitRecovery,
    killBackgroundJob, listBackgroundJobs, backgroundJobView,
    threadNavigation, threadPage, threadSearchReply, threadSnapshot,
    pendingAttentionItem, serviceEvent,
    type StartTurnInput, type StopTurnInput, type DecideEditInput, type RestoreEditInput,
    type DecideApprovalInput, type RevokeSessionGrantInput, type SteerTurnInput,
    type UpdateQueuedTurnInput, type BackgroundTerminalInput, type CompactThreadInput, type RewindThreadInput,
    type AnswerQuestionInput, type AnswerSecretRequestInput, type DismissPromptSuggestionInput, type ManageThreadGoalInput,
    type StartCliReviewInput, type UpdateLiveSessionOptionsInput, type UpdateLimitRecoveryInput,
    type ComposerModelSelection, type ServiceEvent,
} from './thread-contracts';

export const locale = z.enum(['en', 'fa']);
export type Locale = z.infer<typeof locale>;

export const projectId = z.uuid();
const folderPath = z.string().min(1).max(32_768).refine((value) => !value.includes('\0'));
export const folderName = z.string().min(1).max(255).refine((value) =>
    value !== '.' && value !== '..' && !/[\\/\0:]/.test(value));
export const browseFolders = z.strictObject({
    type: z.literal('browseFolders'),
    id: projectId,
    directory: z.array(folderName).max(32),
    prefix: z.string().max(255),
});
export const maxFolders = 100;
export const maxDirectoryEntries = 300;
export const filePreviewLimit = 262_144;

export const listDirectory = z.strictObject({
    type: z.literal('listDirectory'),
    projectId,
    sessionId: z.uuid().optional(),
    directory: z.array(folderName).max(32),
    filter: z.string().max(255).optional(),
});
export const directoryEntry = z.strictObject({
    name: folderName,
    kind: z.enum(['dir', 'file']),
    size: z.int().min(0).optional(),
});
export type DirectoryEntry = z.infer<typeof directoryEntry>;

export const readFileContent = z.strictObject({
    type: z.literal('readFileContent'),
    projectId,
    sessionId: z.uuid().optional(),
    filePath: projectFilePath,
});

export const removeProject = z.strictObject({
    type: z.literal('removeProject'),
    id: projectId,
});

export const listAttention = z.strictObject({
    type: z.literal('listAttention'),
});

const projectTone = z.enum(['violet', 'teal', 'sky', 'rose', 'amber', 'indigo']);
const projectIcon = z.union([
    z.strictObject({
        symbol: z.enum(['code', 'terminal', 'globe', 'database', 'layers', 'bot', 'rocket', 'book']),
        tone: projectTone,
    }),
    z.strictObject({ image: z.string().max(100_000).regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/) }),
    z.strictObject({
        text: z.string().trim().min(1).max(16).regex(/^[^\p{Cc}]+$/u),
        tone: projectTone,
    }),
]);
const projectOptions = z.strictObject({
    icon: projectIcon.optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    group: z.string().trim().max(80).regex(/^[^\p{Cc}]*$/u).optional(),
    defaultCli: z.strictObject({ engineId: cliEngineId, model: modelName }).optional(),
    defaultMode: turnMode.optional(),
    defaultWorkspace: z.enum(['local', 'worktree']).optional(),
});
export const updateProject = z.strictObject({
    type: z.literal('updateProject'),
    projectId,
    patch: projectOptions.extend({
        name: z.string().trim().min(1).max(128).regex(/^[^\p{Cc}]+$/u).optional(),
        icon: projectIcon.nullable().optional(),
    }).refine(value => Object.keys(value).length > 0),
});
export type ProjectPatch = z.infer<typeof updateProject>['patch'];

export const project = projectOptions.extend({
    id: projectId,
    name: z.string().min(1).max(32_768),
    path: folderPath,
    scratch: z.boolean().optional(),
    connection: modelConnection.optional(),
    modelOverride: projectModelOverride.optional(),
    sessionId: z.uuid().optional(),
    scripts: z.array(projectScript).optional(),
    approvalRules: z.array(projectApprovalRule).max(64).optional(),
    trustProjectHooks: z.boolean().optional(),
    trustProjectMcp: z.boolean().optional(),
    logoUrl: z.string().max(720_000).optional(),
    gitBranch: z.string().max(240).optional(),
});
export type ProjectedProject = z.infer<typeof project>;
export const visibleThreads = z.array(z.strictObject({ projectId, sessionId: z.uuid() })).max(2);

export const maxRecentProjects = 24;
export const maxConnections = 64;

const storedConnection = savedConnection.extend({
    protectedKey: protectedKey.optional(),
    oauthStorageKey: z.string().min(1).max(256).optional(),
}).refine((item) => Boolean(item.protectedKey) === (item.auth === 'protected'));

const uiZoomPercent = z.int().min(50).max(200);

export const preferences = z.strictObject({
    version: z.literal(1),
    locale,
    onboardingCompleted: z.boolean().optional(),
    appearance: appearancePrefs.optional(),
    uiZoomPercent: uiZoomPercent.optional(),
    connections: z.array(storedConnection).max(maxConnections).optional(),
    activeConnectionId: connectionId.optional(),
    network: networkConfig.optional(),
    modelPrefs: modelPreferences.optional(),
    disabledSkills: z.array(z.string().max(128)).optional(),
    engineConfig: engineConfig.optional(),
    resilience: resilienceConfig.optional(),
    desktopPrefs: desktopPrefsSchema.optional(),
    externalApi: externalApiConfigSchema.optional(),
    projects: z.array(project.extend({ protectedKey: protectedKey.optional() }).refine(item =>
        Boolean(item.protectedKey) === (item.connection?.auth === 'protected'))),
}).refine(({ projects, connections }) =>
    new Set(projects.map(({ id }) => id)).size === projects.length &&
    new Set(projects.map(({ path }) => path)).size === projects.length &&
    (!connections || new Set(connections.map(({ id }) => id)).size === connections.length));
export type Preferences = z.infer<typeof preferences>;

export const snapshot = z.strictObject({
    locale,
    onboardingCompleted: z.boolean().optional(),
    appearance: appearancePrefs.optional(),
    uiZoomPercent: uiZoomPercent.optional(),
    connections: z.array(savedConnection).max(maxConnections).optional(),
    activeConnectionId: connectionId.nullable().optional(),
    network: networkConfig.optional(),
    modelPrefs: modelPreferences.optional(),
    disabledSkills: z.array(z.string().max(128)).optional(),
    engineConfig: engineConfig.optional(),
    resilience: resilienceConfig.optional(),
    desktopPrefs: desktopPrefsSchema.optional(),
    externalApi: externalApiConfigSchema.optional(),
    projects: z.array(project).max(maxRecentProjects),
    otherProjects: z.array(project).optional(),
    selectedFolderAvailable: z.boolean(),
}).refine(({ projects, selectedFolderAvailable }) => !selectedFolderAvailable || projects.length > 0);
export type Snapshot = z.infer<typeof snapshot>;

const errorCode = z.enum([
    'folderUnavailable', 'backgroundProfileBusy', 'desktopProfileBusy', 'storageUnavailable', 'serviceUnavailable', 'invalidRequest',
    'invalidEndpoint', 'insecureEndpointHttp', 'offlineBlocked', 'turnBusy', 'modelConnectionFailed',
    'editConflict', 'checkpointUnavailable', 'invalidImage', 'invalidTextFile', 'invalidHistoryFolder',
    'providerAuthFailed', 'providerKeyMissing', 'keyStorageUnavailable', 'fileUnavailable',
]);
export type ErrorCode = z.infer<typeof errorCode>;

export const reply = z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ok'), snapshot }),
    z.strictObject({
        status: z.literal('models'),
        models: z.array(modelName).max(2000),
        catalog: z.array(modelCatalogItem).max(2000).optional(),
        cached: z.boolean().optional(),
        stale: z.boolean().optional(),
        fetchedAt: z.number().int().min(0).optional(),
        totalCount: z.number().int().min(0).optional(),
    }),
    z.strictObject({
        status: z.literal('discoveredRuntimes'),
        runtimes: z.array(discoveredRuntime).max(16),
    }),
    z.strictObject({ status: z.literal('thread'), thread: threadSnapshot }),
    z.strictObject({ status: z.literal('composerModelSaved'), snapshot, thread: threadSnapshot }),
    z.strictObject({
        status: z.literal('threadRewound'),
        thread: threadSnapshot,
        removedTurns: z.int().min(0),
        restoredFiles: z.int().min(0),
        conflicts: z.array(z.string().max(4096)).max(64),
    }),
    z.strictObject({
        status: z.literal('exportedFile'),
        filePath: folderPath,
    }),
    threadPage,
    threadSearchReply,
    z.strictObject({ status: z.literal('attention'), items: z.array(pendingAttentionItem).max(64) }),
    z.strictObject({ status: z.literal('backgroundJobs'), jobs: z.array(backgroundJobView).max(32) }),
    z.strictObject({
        status: z.literal('error'),
        code: errorCode,
        detailKey: z.string().max(64).optional(),
        detail: z.string().max(1024).optional(),
    }),
    z.strictObject({ status: z.literal('folders'), names: z.array(folderName).max(maxFolders), truncated: z.boolean() }),
    z.strictObject({
        status: z.literal('directoryEntries'),
        directory: z.array(folderName).max(32),
        entries: z.array(directoryEntry).max(maxDirectoryEntries),
        truncated: z.boolean(),
    }),
    z.strictObject({
        status: z.literal('fileContent'),
        path: projectFilePath,
        content: z.string().max(filePreviewLimit),
        size: z.int().min(0),
        truncated: z.boolean(),
        binary: z.boolean(),
    }),
    z.strictObject({ status: z.literal('workspaceFiles'), names: z.array(projectFilePath).max(workspaceFileLimit), truncated: z.boolean() }),
    ...networkReplies,
    ...historyReplies,
    ...workbenchReplies,
    ...ecosystemReplies,
    ...orchestrationReplies,
    ...workflowReplies,
    ...oauthReplies,
    ...externalApiReplies,
    ...updaterReplies,
]);
export type Reply = z.infer<typeof reply>;

export const bridgeReply = z.union([reply, z.strictObject({ status: z.literal('cancelled') })]);
export type BridgeReply = z.infer<typeof bridgeReply>;

export const command = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('read') }),
    z.strictObject({ type: z.literal('open'), path: folderPath }),
    z.strictObject({ type: z.literal('openScratch') }),
    z.strictObject({ type: z.literal('select'), id: projectId }),
    removeProject, updateProject,
    z.strictObject({ type: z.literal('setLocale'), locale }),
    z.strictObject({ type: z.literal('setAppearance'), appearance: appearancePrefs }),
    z.strictObject({ type: z.literal('setUiZoom'), percent: uiZoomPercent }),
    browseFolders, listDirectory, readFileContent, listAttention,
    listBackgroundJobs, killBackgroundJob,
    readThread, setComposerModel, startTurn, stopTurn, decideEdit, restoreEdit,
    decideApproval, revokeSessionGrant, steerTurn, updateQueuedTurn, backgroundTerminal, compactThread, rewindThread,
    answerQuestion, answerSecretRequest, dismissPromptSuggestion, manageThreadGoal, startCliReview, updateLiveSessionOptions, updateLimitRecovery,
    inspectModels, saveModel, listWorkspaceFiles,
    saveConnectionCmd, deleteConnectionCmd, setActiveConnectionCmd, setProjectModelOverrideCmd,
    discoverLocalRuntimesCmd, inspectConnectionModelsCmd, setModelPreferencesCmd,
    getNetworkState, saveNetworkConfig, detectLocalProxiesCmd, testNetworkRoute,
    ...proxyCommands,
    ...threadNavigation.options,
    historyPreview, historyCommit, historyList, historyRead, saveProvider,
    ...workbenchCommands,
    ...ecosystemCommands,
    ...orchestrationCommands,
    ...workflowCommands,
    ...oauthCommands,
    ...externalApiCommands,
    ...updaterCommands,
    z.strictObject({ type: z.literal('shutdown') }),
]);
export type Command = z.infer<typeof command>;

export const serviceRequest = z.strictObject({ id: z.uuid(), command });
export const serviceResponse = z.strictObject({ id: z.uuid(), reply });
export const serviceEventEnvelope = z.strictObject({ event: serviceEvent });

export const clipboardText = z.string().max(outputLimit);
export const externalUrl = z.string().trim().min(1).max(2048);

export const windowState = z.strictObject({
  maximized: z.boolean(),
  fullscreen: z.boolean(),
  customControls: z.boolean(),
  canMinimize: z.boolean().optional(),
});
export type WindowState = z.infer<typeof windowState>;

export const hermesAction = z.enum(['check', 'install', 'update']);
export const hermesResult = z.enum(['none', 'install', 'update', 'done', 'failed']);

export const channels = {
    setVisibleThreads: 'workspace:set-visible-threads',
    copyToClipboard: 'workspace:copy-to-clipboard',
    editAction: 'workspace:edit-action',
    openExternalUrl: 'workspace:open-external-url',
    chooseWallpaper: 'workspace:choose-wallpaper',
    removeWallpaper: 'workspace:remove-wallpaper',
  windowMinimize: 'workspace:window-minimize',
  windowToggleMaximize: 'workspace:window-toggle-maximize',
  windowToggleFullscreen: 'workspace:window-toggle-fullscreen',
  windowClose: 'workspace:window-close',
  windowGetState: 'workspace:window-get-state',
  windowStateChanged: 'workspace:window-state-changed',
    read: 'workspace:read',
    open: 'workspace:open-folder',
    openScratch: 'workspace:open-scratch',
    select: 'workspace:select-project',
    updateProject: 'workspace:update-project',
    removeProject: 'workspace:remove-project',
    setLocale: 'workspace:set-locale',
    setAppearance: 'workspace:set-appearance',
    browseFolders: 'workspace:browse-folders',
    listDirectory: 'workspace:list-directory',
    readFileContent: 'workspace:read-file-content',
    listWorkspaceFiles: 'workspace:list-files',
    listAttention: 'workspace:list-attention',
    listBackgroundJobs: 'workspace:list-background-jobs',
    killBackgroundJob: 'workspace:kill-background-job',
    chooseHistory: 'workspace:choose-history',
    commitHistory: 'workspace:commit-history',
    listHistory: 'workspace:list-history',
    readHistory: 'workspace:read-history',
    readThread: 'workspace:read-thread',
    setComposerModel: 'workspace:set-composer-model',
    listThreads: 'workspace:list-threads',
    selectThread: 'workspace:select-thread',
    newThread: 'workspace:new-thread',
    renameThread: 'workspace:rename-thread',
    deleteThread: 'workspace:delete-thread',
    searchThreads: 'workspace:search-threads',
    inspectModels: 'workspace:inspect-models',
    saveModel: 'workspace:save-model',
    saveProvider: 'workspace:save-provider',
    saveConnection: 'workspace:save-connection',
    deleteConnection: 'workspace:delete-connection',
    setActiveConnection: 'workspace:set-active-connection',
    setProjectModelOverride: 'workspace:set-project-model-override',
    discoverLocalRuntimes: 'workspace:discover-local-runtimes',
    inspectConnectionModels: 'workspace:inspect-connection-models',
    setModelPreferences: 'workspace:set-model-preferences',
    getNetworkState: 'workspace:get-network-state',
    saveNetworkConfig: 'workspace:save-network-config',
    detectLocalProxies: 'workspace:detect-local-proxies',
    testNetworkRoute: 'workspace:test-network-route',
    proxyGetStatus: 'workspace:proxy-get-status',
    proxyAddSubscription: 'workspace:proxy-add-subscription',
    proxyRefreshSubscription: 'workspace:proxy-refresh-subscription',
    proxyRemoveSubscription: 'workspace:proxy-remove-subscription',
    proxyToggleSubscription: 'workspace:proxy-toggle-subscription',
    proxySelectDefaultNode: 'workspace:proxy-select-default-node',
    proxyToggleNode: 'workspace:proxy-toggle-node',
    proxyTestNodes: 'workspace:proxy-test-nodes',
    proxyFindWorkingNode: 'workspace:proxy-find-working-node',
    proxySetThreadRoute: 'workspace:proxy-set-thread-route',
    proxySetSubsystemRoute: 'workspace:proxy-set-subsystem-route',
    proxySetDownloadRoute: 'workspace:proxy-set-download-route',
    proxyApplyPendingReload: 'workspace:proxy-apply-pending-reload',
    proxyRestartCore: 'workspace:proxy-restart-core',
    proxyScanExternalClients: 'workspace:proxy-scan-external-clients',
    proxyCommitExternalImport: 'workspace:proxy-commit-external-import',
    startTurn: 'workspace:start-turn',
    stopTurn: 'workspace:stop-turn',
    decideEdit: 'workspace:decide-edit',
    restoreEdit: 'workspace:restore-edit',
    decideApproval: 'workspace:decide-approval',
    revokeSessionGrant: 'workspace:revoke-session-grant',
    steerTurn: 'workspace:steer-turn',
    updateQueuedTurn: 'workspace:update-queued-turn',
    backgroundTerminal: 'workspace:background-terminal',
    compactThread: 'workspace:compact-thread',
    rewindThread: 'workspace:rewind-thread',
    answerQuestion: 'workspace:answer-question',
    answerSecretRequest: 'workspace:answer-secret-request',
    dismissPromptSuggestion: 'workspace:dismiss-prompt-suggestion',
    manageThreadGoal: 'workspace:manage-thread-goal',
    startCliReview: 'workspace:start-cli-review',
    updateLiveSessionOptions: 'workspace:update-live-session-options',
    updateLimitRecovery: 'workspace:update-limit-recovery',
    exportMarkdown: 'workspace:export-markdown',
    saveProjectScripts: 'workspace:save-project-scripts',
    detectProjectScripts: 'workspace:detect-project-scripts',
    saveProjectApprovalRules: 'workspace:save-project-approval-rules',
    gitStatus: 'workspace:git-status',
    gitBranches: 'workspace:git-branches',
    gitCheckout: 'workspace:git-checkout',
    gitDiff: 'workspace:git-diff',
    gitStage: 'workspace:git-stage',
    gitCommit: 'workspace:git-commit',
    listWorktrees: 'workspace:list-worktrees',
    createWorktree: 'workspace:create-worktree',
    removeWorktree: 'workspace:remove-worktree',
    terminalCreate: 'workspace:terminal-create',
    terminalWrite: 'workspace:terminal-write',
    terminalResize: 'workspace:terminal-resize',
    terminalKill: 'workspace:terminal-kill',
    terminalList: 'workspace:terminal-list',
    searchProjectContent: 'workspace:search-project-content',
    listMcpState: 'workspace:list-mcp-state',
    saveMcpServers: 'workspace:save-mcp-servers',
    restartMcpServer: 'workspace:restart-mcp-server',
    loadMcpMarketplace: 'workspace:load-mcp-marketplace',
    detectMcpInstall: 'workspace:detect-mcp-install',
    browseSkills: 'workspace:browse-skills',
    previewSkill: 'workspace:preview-skill',
    installSkill: 'workspace:install-skill',
    listSkills: 'workspace:list-skills',
    toggleSkill: 'workspace:toggle-skill',
    createSkill: 'workspace:create-skill',
    readSkill: 'workspace:read-skill',
    saveSkill: 'workspace:save-skill',
    deleteSkill: 'workspace:delete-skill',
    getInstructions: 'workspace:get-instructions',
    saveGlobalInstructions: 'workspace:save-global-instructions',
    listHooks: 'workspace:list-hooks',
    saveHooks: 'workspace:save-hooks',
    testHook: 'workspace:test-hook',
    setProjectTrust: 'workspace:set-project-trust',
    listSlashCommands: 'workspace:list-slash-commands',
    detectCliEngines: 'workspace:detect-cli-engines',
    refreshCliQuota: 'workspace:refresh-cli-quota',
    consumeCliResetCredit: 'workspace:consume-cli-reset-credit',
    installOpenCodeEngine: 'workspace:install-opencode-engine',
    cancelOpenCodeInstall: 'workspace:cancel-opencode-install',
    installAntigravityEngine: 'workspace:install-antigravity-engine',
    cancelAntigravityInstall: 'workspace:cancel-antigravity-install',
    removeAntigravityEngine: 'workspace:remove-antigravity-engine',
    antigravityAuthStart: 'workspace:antigravity-auth-start',
    antigravityAuthSubmit: 'workspace:antigravity-auth-submit',
    antigravityAuthCancel: 'workspace:antigravity-auth-cancel',
    antigravityAuthLogout: 'workspace:antigravity-auth-logout',
    antigravityAuthStatus: 'workspace:antigravity-auth-status',
    saveEngineConfig: 'workspace:save-engine-config',
    listAgentProfiles: 'workspace:list-agent-profiles',
    createAgentProfile: 'workspace:create-agent-profile',
    readAgentProfile: 'workspace:read-agent-profile',
    saveAgentProfile: 'workspace:save-agent-profile',
    deleteAgentProfile: 'workspace:delete-agent-profile',
    listChildSessions: 'workspace:list-child-sessions',
    createChildSession: 'workspace:create-child-session',
    sendChildSession: 'workspace:send-child-session',
    stopChildSession: 'workspace:stop-child-session',
    reportChildSession: 'workspace:report-child-session',
    forkThread: 'workspace:fork-thread',
    organizeThread: 'workspace:organize-thread',
    initGitProject: 'workspace:init-git-project',
    cloneGitProject: 'workspace:clone-git-project',
    saveResilienceConfig: 'workspace:save-resilience-config',
    saveDesktopPrefs: 'workspace:save-desktop-prefs',
    getUsageState: 'workspace:get-usage-state',
    saveModelPricing: 'workspace:save-model-pricing',
    removeModelPricing: 'workspace:remove-model-pricing',
    saveGatewayRate: 'workspace:save-gateway-rate',
    clearUsageHistory: 'workspace:clear-usage-history',
    browserCommand: 'workspace:browser-command',
    listPullRequests: 'workspace:list-pull-requests',
    linkPullRequest: 'workspace:link-pull-request',
    unlinkPullRequest: 'workspace:unlink-pull-request',
    refreshPullRequest: 'workspace:refresh-pull-request',
    watchPullRequest: 'workspace:watch-pull-request',
    listDownloads: 'workspace:list-downloads',
    startDownload: 'workspace:start-download',
    downloadAction: 'workspace:download-action',
    listRoutines: 'workspace:list-routines',
    saveRoutine: 'workspace:save-routine',
    deleteRoutine: 'workspace:delete-routine',
    toggleRoutine: 'workspace:toggle-routine',
    runRoutineNow: 'workspace:run-routine-now',
    oauthGetState: 'workspace:oauth-get-state',
    oauthStartSignIn: 'workspace:oauth-start-sign-in',
    oauthSubmitManualCode: 'workspace:oauth-submit-manual-code',
    oauthCancelSignIn: 'workspace:oauth-cancel-sign-in',
    oauthSignOut: 'workspace:oauth-sign-out',
    getExternalApiState: 'workspace:get-external-api-state',
    saveExternalApiConfig: 'workspace:save-external-api-config',
    createApiToken: 'workspace:create-api-token',
    revokeApiToken: 'workspace:revoke-api-token',
    hermesPlugin: 'workspace:hermes-plugin',
    getAppUpdateState: 'workspace:get-app-update-state',
    checkAppUpdates: 'workspace:check-app-updates',
    downloadAppUpdate: 'workspace:download-app-update',
    pauseAppUpdate: 'workspace:pause-app-update',
    cancelAppUpdate: 'workspace:cancel-app-update',
    installAppUpdate: 'workspace:install-app-update',
    requestOpen: 'workspace:request-open',
    requestNewThread: 'workspace:request-new-thread',
    requestSettings: 'workspace:request-settings',
    serviceEvent: 'workspace:service-event',
    serviceLost: 'workspace:service-lost',
} as const;

export interface WorkspaceBridge {
    setVisibleThreads(threads: Array<{ projectId: string; sessionId: string }>): Promise<boolean>;
    copyToClipboard(text: string): Promise<boolean>;
    editAction(action: 'cut' | 'copy' | 'paste' | 'selectAll'): Promise<boolean>;
    openExternalUrl(url: string): Promise<boolean>;
    chooseWallpaper(): Promise<BridgeReply>;
    removeWallpaper(): Promise<BridgeReply>;
  windowMinimize?(): Promise<boolean>;
  windowToggleMaximize?(): Promise<boolean>;
  windowToggleFullscreen?(): Promise<boolean>;
  windowClose?(): Promise<boolean>;
  windowGetState?(): Promise<WindowState>;
    read(): Promise<BridgeReply>;
    openFolder(): Promise<BridgeReply>;
    openScratch(): Promise<BridgeReply>;
    selectProject(id: string): Promise<BridgeReply>;
    updateProject(projectId: string, patch: ProjectPatch): Promise<BridgeReply>;
    removeProject(id: string): Promise<BridgeReply>;
    setLocale(language: Locale): Promise<BridgeReply>;
    setAppearance(appearance: DesktopAppearance): Promise<BridgeReply>;
    browseFolders(id: string, directory: string[], prefix: string): Promise<BridgeReply>;
    listDirectory(projectId: string, directory: string[], filter?: string, sessionId?: string): Promise<BridgeReply>;
    readFileContent(projectId: string, filePath: string, sessionId?: string): Promise<BridgeReply>;
    listWorkspaceFiles(projectId: string, sessionId?: string): Promise<BridgeReply>;
    listAttention(): Promise<BridgeReply>;
    listBackgroundJobs(): Promise<BridgeReply>;
    killBackgroundJob(jobId: string): Promise<BridgeReply>;
    chooseHistory(projectId: string): Promise<BridgeReply>;
    commitHistory(projectId: string, token: string): Promise<BridgeReply>;
    listHistory(projectId: string): Promise<BridgeReply>;
    readHistory(projectId: string, id: string): Promise<BridgeReply>;
    inspectModels(projectId: string, endpoint: string, key?: string, useSavedKey?: boolean): Promise<BridgeReply>;
    saveModel(projectId: string, connection: ModelConnection): Promise<BridgeReply>;
    saveProvider(input: SaveProviderInput): Promise<BridgeReply>;
    saveConnection(input: SaveConnectionInput): Promise<BridgeReply>;
    deleteConnection(connectionId: string): Promise<BridgeReply>;
    setActiveConnection(connectionId: string, model?: string): Promise<BridgeReply>;
    setProjectModelOverride(projectId: string, override: ProjectModelOverride | null): Promise<BridgeReply>;
    discoverLocalRuntimes(): Promise<BridgeReply>;
    inspectConnectionModels(input: InspectConnectionModelsInput): Promise<BridgeReply>;
    setModelPreferences(preferences: ModelPreferences): Promise<BridgeReply>;
    getNetworkState(): Promise<BridgeReply>;
    saveNetworkConfig(config: NetworkConfig): Promise<BridgeReply>;
    detectLocalProxies(): Promise<BridgeReply>;
    testNetworkRoute(providerEndpoint?: string): Promise<BridgeReply>;
    proxyGetStatus(): Promise<BridgeReply>;
    proxyAddSubscription(input: ProxyAddSubscriptionInput): Promise<BridgeReply>;
    proxyRefreshSubscription(subscriptionId: string): Promise<BridgeReply>;
    proxyRemoveSubscription(subscriptionId: string): Promise<BridgeReply>;
    proxyToggleSubscription(subscriptionId: string, enabled: boolean): Promise<BridgeReply>;
    proxySelectDefaultNode(nodeId: string | null): Promise<BridgeReply>;
    proxyToggleNode(nodeId: string, enabled: boolean): Promise<BridgeReply>;
    proxyTestNodes(input?: ProxyTestNodesInput): Promise<BridgeReply>;
    proxyFindWorkingNode(input: ProxyFindWorkingNodeInput): Promise<BridgeReply>;
    proxySetThreadRoute(projectId: string, sessionId: string, route: ProxyRouteSpec, providerScope?: ProxyProviderScope): Promise<BridgeReply>;
    proxySetSubsystemRoute(subsystem: ProxySubsystem, route: ProxyRouteSpec, providerScope?: ProxyProviderScope): Promise<BridgeReply>;
    proxySetDownloadRoute(downloadId: string, route: ProxyRouteSpec): Promise<BridgeReply>;
    proxyApplyPendingReload(): Promise<BridgeReply>;
    proxyRestartCore(): Promise<BridgeReply>;
    proxyScanExternalClients(chooseFolder?: boolean): Promise<BridgeReply>;
    proxyCommitExternalImport(input: ProxyCommitExternalImportInput): Promise<BridgeReply>;
    readThread(projectId: string, sessionId?: string): Promise<BridgeReply>;
    setComposerModel(projectId: string, sessionId: string | null, selection: ComposerModelSelection): Promise<BridgeReply>;
    listThreads(projectId: string, offset: number, snapshotId?: string): Promise<BridgeReply>;
    selectThread(projectId: string, sessionId: string): Promise<BridgeReply>;
    newThread(projectId: string): Promise<BridgeReply>;
    renameThread(projectId: string, sessionId: string, title: string): Promise<BridgeReply>;
    deleteThread(projectId: string, sessionId: string): Promise<BridgeReply>;
    searchThreads(query: string, projectId?: string): Promise<BridgeReply>;
    startTurn(input: StartTurnInput): Promise<BridgeReply>;
    stopTurn(input: StopTurnInput): Promise<BridgeReply>;
    decideEdit(input: DecideEditInput): Promise<BridgeReply>;
    restoreEdit(input: RestoreEditInput): Promise<BridgeReply>;
    decideApproval(input: DecideApprovalInput): Promise<BridgeReply>;
    revokeSessionGrant(input: RevokeSessionGrantInput): Promise<BridgeReply>;
    steerTurn(input: SteerTurnInput): Promise<BridgeReply>;
    updateQueuedTurn(input: UpdateQueuedTurnInput): Promise<BridgeReply>;
    backgroundTerminal(input: BackgroundTerminalInput): Promise<BridgeReply>;
    compactThread(input: CompactThreadInput): Promise<BridgeReply>;
    rewindThread(input: RewindThreadInput): Promise<BridgeReply>;
    answerQuestion(input: AnswerQuestionInput): Promise<BridgeReply>;
    answerSecretRequest(input: AnswerSecretRequestInput): Promise<BridgeReply>;
    dismissPromptSuggestion(input: DismissPromptSuggestionInput): Promise<BridgeReply>;
    manageThreadGoal(input: ManageThreadGoalInput): Promise<BridgeReply>;
    startCliReview(input: StartCliReviewInput): Promise<BridgeReply>;
    updateLiveSessionOptions(input: UpdateLiveSessionOptionsInput): Promise<BridgeReply>;
    updateLimitRecovery(input: UpdateLimitRecoveryInput): Promise<BridgeReply>;
    exportMarkdown(defaultFilename: string, content: string): Promise<BridgeReply>;
    saveProjectScripts(projectId: string, scripts: ProjectScript[]): Promise<BridgeReply>;
    detectProjectScripts(projectId: string, sessionId?: string, source?: 'package' | 't3'): Promise<BridgeReply>;
    saveProjectApprovalRules(projectId: string, rules: ProjectApprovalRule[]): Promise<BridgeReply>;
    gitStatus(projectId: string, sessionId?: string): Promise<BridgeReply>;
    gitBranches(projectId: string, sessionId?: string): Promise<BridgeReply>;
    gitCheckout(projectId: string, branch: string, sessionId?: string): Promise<BridgeReply>;
    gitDiff(projectId: string, filePath: string, staged?: boolean, sessionId?: string): Promise<BridgeReply>;
    gitStage(projectId: string, filePath?: string, unstage?: boolean, sessionId?: string): Promise<BridgeReply>;
    gitCommit(input: GitCommitInput): Promise<BridgeReply>;
    listWorktrees(projectId: string): Promise<BridgeReply>;
    createWorktree(input: CreateWorktreeInput): Promise<BridgeReply>;
    removeWorktree(projectId: string, worktreePath: string, force?: boolean): Promise<BridgeReply>;
    terminalCreate(input: TerminalCreateInput): Promise<BridgeReply>;
    terminalWrite(terminalId: string, data: string): Promise<BridgeReply>;
    terminalResize(terminalId: string, cols: number, rows: number): Promise<BridgeReply>;
    terminalKill(terminalId: string): Promise<BridgeReply>;
    terminalList(projectId?: string): Promise<BridgeReply>;
    searchProjectContent(projectId: string, query: string, sessionId?: string): Promise<BridgeReply>;
    listMcpState(projectId?: string, connect?: boolean): Promise<BridgeReply>;
    saveMcpServers(target: 'global' | 'workspace', servers: McpServerPayload[], projectId?: string): Promise<BridgeReply>;
    restartMcpServer(name: string, projectId?: string): Promise<BridgeReply>;
    loadMcpMarketplace(query?: string, force?: boolean): Promise<BridgeReply>;
    detectMcpInstall(id: string): Promise<BridgeReply>;
    browseSkills(input: BrowseSkills): Promise<BridgeReply>;
    previewSkill(source: string, skillId: string, projectId?: string): Promise<BridgeReply>;
    installSkill(token: string, scope: 'project' | 'global', projectId?: string, replaceRevision?: string): Promise<BridgeReply>;
    listSkills(projectId?: string): Promise<BridgeReply>;
    toggleSkill(id: string, enabled: boolean, projectId?: string): Promise<BridgeReply>;
    createSkill(input: CreateSkillInput): Promise<BridgeReply>;
    readSkill(dirPath: string, projectId?: string): Promise<BridgeReply>;
    saveSkill(dirPath: string, content: string, projectId?: string): Promise<BridgeReply>;
    deleteSkill(dirPath: string, projectId?: string): Promise<BridgeReply>;
    getInstructions(projectId?: string): Promise<BridgeReply>;
    saveGlobalInstructions(content: string, projectId?: string): Promise<BridgeReply>;
    listHooks(projectId?: string): Promise<BridgeReply>;
    saveHooks(target: 'global' | 'project', hooks: DesktopHookEntry[], projectId?: string): Promise<BridgeReply>;
    testHook(input: TestHookInput): Promise<BridgeReply>;
    setProjectTrust(input: SetProjectTrustInput): Promise<BridgeReply>;
    listSlashCommands(projectId?: string, engineId?: DesktopEngineId): Promise<BridgeReply>;
    detectCliEngines(): Promise<BridgeReply>;
    refreshCliQuota(engineId?: CliEngineId): Promise<BridgeReply>;
    consumeCliResetCredit(engineId: CliEngineId): Promise<BridgeReply>;
    installOpenCodeEngine(enableFreeOnly?: boolean): Promise<BridgeReply>;
    cancelOpenCodeInstall(): Promise<BridgeReply>;
    installAntigravityEngine(): Promise<BridgeReply>;
    cancelAntigravityInstall(): Promise<BridgeReply>;
    removeAntigravityEngine(): Promise<BridgeReply>;
    antigravityAuthStart(input?: AntigravityAuthStartInput): Promise<BridgeReply>;
    antigravityAuthSubmit(flowId: string, response: string): Promise<BridgeReply>;
    antigravityAuthCancel(flowId?: string): Promise<BridgeReply>;
    antigravityAuthLogout(): Promise<BridgeReply>;
    antigravityAuthStatus(): Promise<BridgeReply>;
    saveEngineConfig(config: EngineConfig): Promise<BridgeReply>;
    listAgentProfiles(projectId?: string): Promise<BridgeReply>;
    createAgentProfile(input: CreateAgentProfileInput): Promise<BridgeReply>;
    readAgentProfile(filePath: string, projectId?: string): Promise<BridgeReply>;
    saveAgentProfile(filePath: string, content: string, projectId?: string): Promise<BridgeReply>;
    deleteAgentProfile(filePath: string, projectId?: string): Promise<BridgeReply>;
    listChildSessions(projectId: string, sessionId: string): Promise<BridgeReply>;
    createChildSession(input: CreateChildSessionInput): Promise<BridgeReply>;
    sendChildSession(projectId: string, sessionId: string, childId: string, text: string, receipt?: string): Promise<BridgeReply>;
    stopChildSession(projectId: string, sessionId: string, childId: string): Promise<BridgeReply>;
    reportChildSession(projectId: string, sessionId: string, childId: string): Promise<BridgeReply>;
    forkThread(input: ForkThreadInput): Promise<BridgeReply>;
    organizeThread(input: OrganizeThreadInput): Promise<BridgeReply>;
    initGitProject(input: InitGitProjectInput): Promise<BridgeReply>;
    cloneGitProject(input: CloneGitProjectInput): Promise<BridgeReply>;
    saveResilienceConfig(config: ResilienceConfig): Promise<BridgeReply>;
    saveDesktopPrefs(prefs: DesktopPrefs): Promise<BridgeReply>;
    getUsageState(): Promise<BridgeReply>;
    saveModelPricing(input: SaveModelPricingInput): Promise<BridgeReply>;
    removeModelPricing(model: string): Promise<BridgeReply>;
    saveGatewayRate(input: SaveGatewayRateInput): Promise<BridgeReply>;
    clearUsageHistory(): Promise<BridgeReply>;
    browserCommand(input: BrowserCommandInput): Promise<BridgeReply>;
    listPullRequests(projectId: string, sessionId: string): Promise<BridgeReply>;
    linkPullRequest(projectId: string, sessionId: string, url: string, watch?: boolean): Promise<BridgeReply>;
    unlinkPullRequest(projectId: string, sessionId: string, url: string): Promise<BridgeReply>;
    refreshPullRequest(projectId: string, sessionId: string, url?: string): Promise<BridgeReply>;
    watchPullRequest(projectId: string, sessionId: string, url: string, watch: boolean): Promise<BridgeReply>;
    listDownloads(): Promise<BridgeReply>;
    startDownload(input: StartDownloadInput): Promise<BridgeReply>;
    downloadAction(id: string, action: 'resume' | 'restart' | 'cancel' | 'remove'): Promise<BridgeReply>;
    listRoutines(): Promise<BridgeReply>;
    saveRoutine(input: SaveRoutineInput): Promise<BridgeReply>;
    deleteRoutine(id: string): Promise<BridgeReply>;
    toggleRoutine(id: string, enabled: boolean): Promise<BridgeReply>;
    runRoutineNow(id: string): Promise<BridgeReply>;
    oauthGetState(): Promise<BridgeReply>;
    oauthStartSignIn(providerId: string, method?: 'browser' | 'device', credentialId?: string): Promise<BridgeReply>;
    oauthSubmitManualCode(code: string): Promise<BridgeReply>;
    oauthCancelSignIn(): Promise<BridgeReply>;
    oauthSignOut(connectionId: string): Promise<BridgeReply>;
    getExternalApiState(): Promise<BridgeReply>;
    saveExternalApiConfig(config: ExternalApiConfig): Promise<BridgeReply>;
    createApiToken(input: CreateApiTokenInput): Promise<BridgeReply>;
    revokeApiToken(tokenId: string): Promise<BridgeReply>;
    hermesPlugin(action: z.infer<typeof hermesAction>): Promise<z.infer<typeof hermesResult>>;
    getAppUpdateState(): Promise<BridgeReply>;
    checkAppUpdates(force?: boolean, silent?: boolean): Promise<BridgeReply>;
    downloadAppUpdate(): Promise<BridgeReply>;
    pauseAppUpdate(): Promise<BridgeReply>;
    cancelAppUpdate(): Promise<BridgeReply>;
    installAppUpdate(): Promise<BridgeReply>;
    onOpenRequested(listener: () => void): () => void;
    onNewThreadRequested(listener: () => void): () => void;
    onSettingsRequested(listener: () => void): () => void;
    onServiceEvent(listener: (event: ServiceEvent) => void): () => void;
    onServiceLost(listener: () => void): () => void;
  onWindowStateChanged?(listener: (state: WindowState) => void): () => void;
}
