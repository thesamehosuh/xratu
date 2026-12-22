import { appearancePrefs } from '../shared/appearance';
import {
    deleteConnectionCmd, discoverLocalRuntimesCmd, inspectConnectionModelsCmd, inspectModels,
    pruneThinkingLevels, saveConnectionCmd, saveModel, saveProvider, setActiveConnectionCmd,
    setModelPreferencesCmd, setProjectModelOverrideCmd,
} from '../shared/model-connection';
import {
    detectLocalProxiesCmd, getNetworkState,
    proxyAddSubscriptionCmd, proxyApplyPendingReloadCmd, proxyCommitExternalImportCmd, proxyFindWorkingNodeCmd,
    proxyGetStatusCmd, proxyRefreshSubscriptionCmd, proxyRemoveSubscriptionCmd, proxyRestartCoreCmd,
    proxySelectDefaultNodeCmd, proxySetDownloadRouteCmd, proxySetSubsystemRouteCmd,
    proxySetThreadRouteCmd, proxyTestNodesCmd, proxyToggleNodeCmd, proxyToggleSubscriptionCmd,
    saveNetworkConfig, testNetworkRoute,
} from '../shared/network';
import {
    readThread, setComposerModel, startTurn, stopTurn, decideEdit, restoreEdit,
    decideApproval, revokeSessionGrant, steerTurn, updateQueuedTurn, backgroundTerminal, compactThread, rewindThread,
    answerQuestion, answerSecretRequest, dismissPromptSuggestion, manageThreadGoal, startCliReview, updateLiveSessionOptions, updateLimitRecovery,
    listBackgroundJobs, killBackgroundJob,
    listThreads, selectThread, newThread, renameThread, deleteThread, searchThreads,
    serviceEvent, type ServiceEvent,
} from '../shared/thread-contracts';
import { listWorkspaceFiles } from '../shared/text-attachment';
import {
    createWorktreeCmd, detectProjectScriptsCmd, gitBranchesCmd, gitCheckoutCmd, gitCommitCmd,
    gitDiffCmd, gitStageCmd, gitStatusCmd, listWorktreesCmd, removeWorktreeCmd,
    saveProjectApprovalRulesCmd, saveProjectScriptsCmd, searchProjectContentCmd,
    terminalCreateCmd, terminalKillCmd, terminalListCmd, terminalResizeCmd, terminalWriteCmd,
} from '../shared/workbench-contracts';
import {
    browseSkillsCmd, previewSkillCmd, installSkillCmd,
    createSkillCmd, deleteSkillCmd, detectMcpInstallCmd, getInstructionsCmd, listHooksCmd,
    listMcpStateCmd, listSkillsCmd, listSlashCommandsCmd, loadMcpMarketplaceCmd, readSkillCmd, restartMcpServerCmd,
    saveGlobalInstructionsCmd, saveHooksCmd, saveMcpServersCmd, saveSkillCmd, setProjectTrustCmd, testHookCmd,
    toggleSkillCmd,
} from '../shared/ecosystem-contracts';
import {
    antigravityAuthCancelCmd, antigravityAuthLogoutCmd, antigravityAuthStartCmd, antigravityAuthStatusCmd,
    antigravityAuthSubmitCmd, cancelAntigravityInstallCmd, cancelOpenCodeInstallCmd, cloneGitProjectCmd,
    createAgentProfileCmd, createChildSessionCmd, deleteAgentProfileCmd, detectCliEnginesCmd, forkThreadCmd,
    initGitProjectCmd, installAntigravityEngineCmd, installOpenCodeEngineCmd, listAgentProfilesCmd,
    listChildSessionsCmd, organizeThreadCmd, readAgentProfileCmd, refreshCliQuotaCmd, removeAntigravityEngineCmd,
    consumeCliResetCreditCmd, reportChildSessionCmd, saveAgentProfileCmd, saveEngineConfigCmd, sendChildSessionCmd,
    stopChildSessionCmd,
} from '../shared/orchestration-contracts';
import {
    browserCommandCmd, clearUsageHistoryCmd, deleteRoutineCmd, downloadActionCmd, getUsageStateCmd,
    linkPullRequestCmd, listDownloadsCmd, listPullRequestsCmd, listRoutinesCmd, refreshPullRequestCmd,
    removeModelPricingCmd, runRoutineNowCmd, saveDesktopPrefsCmd, saveGatewayRateCmd, saveModelPricingCmd,
    saveResilienceConfigCmd, saveRoutineCmd, startDownloadCmd, toggleRoutineCmd, unlinkPullRequestCmd,
    watchPullRequestCmd,
} from '../shared/workflow-contracts';
import {
    oauthCancelSignInCmd, oauthGetStateCmd, oauthSignOutCmd, oauthStartSignInCmd, oauthSubmitManualCodeCmd,
} from '../shared/oauth-contracts';
import {
    createApiTokenCmd, getExternalApiStateCmd, revokeApiTokenCmd, saveExternalApiConfigCmd,
} from '../shared/api-contracts';
import {
    cancelAppUpdateCmd, checkAppUpdatesCmd, downloadAppUpdateCmd, getAppUpdateStateCmd, pauseAppUpdateCmd,
} from '../shared/updater-contracts';
import { historyCommit, historyList, historyRead } from '../shared/history-import';
import { contextBridge, ipcRenderer } from 'electron';
import {
    hermesAction, hermesResult, bridgeReply, browseFolders, channels, clipboardText, externalUrl, listAttention, listDirectory, locale, visibleThreads,
  projectId, readFileContent, removeProject, updateProject, windowState, type WorkspaceBridge, type BridgeReply, type WindowState,
} from '../shared/contracts';

async function invoke(channel: string, ...args: unknown[]): Promise<BridgeReply> {
    try {
        return bridgeReply.parse(await ipcRenderer.invoke(channel, ...args));
    } catch {
        return { status: 'error', code: 'serviceUnavailable' };
    }
}

function subscribe(channel: string, listener: () => void): () => void {
    const receive = () => listener();
    ipcRenderer.on(channel, receive);
    return () => ipcRenderer.removeListener(channel, receive);
}

const bridge: WorkspaceBridge = {
    setVisibleThreads: (threads) => ipcRenderer.invoke(channels.setVisibleThreads, visibleThreads.parse(threads))
        .then(value => value === true).catch(() => false),
    async copyToClipboard(text) {
        const input = clipboardText.safeParse(text);
        if (!input.success) return false;
        return (await ipcRenderer.invoke(channels.copyToClipboard, input.data).catch(() => false)) === true;
    },
    async editAction(action) {
        if (!['cut', 'copy', 'paste', 'selectAll'].includes(action)) return false;
        return (await ipcRenderer.invoke(channels.editAction, action).catch(() => false)) === true;
    },
    async openExternalUrl(url) {
        const input = externalUrl.safeParse(url);
        if (!input.success) return false;
        return (await ipcRenderer.invoke(channels.openExternalUrl, input.data).catch(() => false)) === true;
    },
    chooseWallpaper: () => invoke(channels.chooseWallpaper),
    removeWallpaper: () => invoke(channels.removeWallpaper),
  windowMinimize: () => ipcRenderer.invoke(channels.windowMinimize).then((ok) => ok === true).catch(() => false),
  windowToggleMaximize: () => ipcRenderer.invoke(channels.windowToggleMaximize).then((ok) => ok === true).catch(() => false),
  windowToggleFullscreen: () => ipcRenderer.invoke(channels.windowToggleFullscreen).then((ok) => ok === true).catch(() => false),
  windowClose: () => ipcRenderer.invoke(channels.windowClose).then((ok) => ok === true).catch(() => false),
  async windowGetState() {
    const raw = await ipcRenderer.invoke(channels.windowGetState).catch(() => undefined);
    const parsed = windowState.safeParse(raw);
    return parsed.success ? parsed.data : { maximized: false, fullscreen: false, customControls: false };
  },
    read: () => invoke(channels.read),
    openFolder: () => invoke(channels.open),
    openScratch: () => invoke(channels.openScratch),
    selectProject: (id) => invoke(channels.select, projectId.parse(id)),
    updateProject: (projectId, patch) => invoke(channels.updateProject, updateProject.parse({ type: 'updateProject', projectId, patch })),
    removeProject: (id) => invoke(channels.removeProject, removeProject.parse({ type: 'removeProject', id })),
    setLocale: (language) => invoke(channels.setLocale, locale.parse(language)),
    setAppearance: (appearance) => invoke(channels.setAppearance, appearancePrefs.parse(appearance)),
    browseFolders: (id, directory, prefix) => invoke(channels.browseFolders,
        browseFolders.parse({ type: 'browseFolders', id, directory, prefix })),
    listDirectory: (id, directory, filter, sessionId) => invoke(channels.listDirectory,
        listDirectory.parse({ type: 'listDirectory', projectId: id, directory, ...(filter !== undefined && { filter }), ...(sessionId && { sessionId }) })),
    readFileContent: (id, filePath, sessionId) => invoke(channels.readFileContent,
        readFileContent.parse({ type: 'readFileContent', projectId: id, filePath, ...(sessionId && { sessionId }) })),
    listWorkspaceFiles: (id, sessionId) => invoke(channels.listWorkspaceFiles,
        listWorkspaceFiles.parse({ type: 'listWorkspaceFiles', projectId: id, ...(sessionId && { sessionId }) })),
    listAttention: () => invoke(channels.listAttention, listAttention.parse({ type: 'listAttention' })),
    listBackgroundJobs: () => invoke(channels.listBackgroundJobs, listBackgroundJobs.parse({ type: 'listBackgroundJobs' })),
    killBackgroundJob: (jobId) => invoke(channels.killBackgroundJob, killBackgroundJob.parse({ type: 'killBackgroundJob', jobId })),
    chooseHistory: (id) => invoke(channels.chooseHistory, projectId.parse(id)),
    commitHistory: (id, token) => invoke(channels.commitHistory,
        historyCommit.parse({ type: 'commitHistory', projectId: id, token })),
    listHistory: (id) => invoke(channels.listHistory, historyList.parse({ type: 'listHistory', projectId: id })),
    readHistory: (id, itemId) => invoke(channels.readHistory, historyRead.parse({ type: 'readHistory', projectId: id, id: itemId })),
    inspectModels: (id, endpoint, key, useSavedKey) => invoke(channels.inspectModels,
        inspectModels.parse({ type: 'inspectModels', projectId: id, endpoint, key, useSavedKey })),
    saveModel: (id, connection) => invoke(channels.saveModel, saveModel.parse({ type: 'saveModel', projectId: id, connection })),
    saveProvider: (input) => {
        const parsed = saveProvider.safeParse({ ...input, type: 'saveProvider' });
        return parsed.success ? invoke(channels.saveProvider, parsed.data) : Promise.resolve({ status: 'error', code: 'invalidRequest' });
    },
    saveConnection: (input) => {
        const parsed = saveConnectionCmd.safeParse({ ...input, type: 'saveConnection' });
        return parsed.success ? invoke(channels.saveConnection, parsed.data) : Promise.resolve({ status: 'error', code: 'invalidRequest' });
    },
    deleteConnection: (connectionId) => invoke(channels.deleteConnection,
        deleteConnectionCmd.parse({ type: 'deleteConnection', connectionId })),
    setActiveConnection: (connectionId, model) => invoke(channels.setActiveConnection,
        setActiveConnectionCmd.parse({ type: 'setActiveConnection', connectionId, ...(model !== undefined && { model }) })),
    setProjectModelOverride: (id, override) => invoke(channels.setProjectModelOverride,
        setProjectModelOverrideCmd.parse({ type: 'setProjectModelOverride', projectId: id, override })),
    discoverLocalRuntimes: () => invoke(channels.discoverLocalRuntimes,
        discoverLocalRuntimesCmd.parse({ type: 'discoverLocalRuntimes' })),
    inspectConnectionModels: (input) => {
        const parsed = inspectConnectionModelsCmd.safeParse({ ...input, type: 'inspectConnectionModels' });
        return parsed.success ? invoke(channels.inspectConnectionModels, parsed.data) : Promise.resolve({ status: 'error', code: 'invalidRequest' });
    },
    setModelPreferences: (preferences) => invoke(channels.setModelPreferences,
        setModelPreferencesCmd.parse({
            type: 'setModelPreferences',
            preferences: {
                ...preferences,
                thinkingLevels: pruneThinkingLevels(preferences.thinkingLevels),
            },
        })),
    getNetworkState: () => invoke(channels.getNetworkState, getNetworkState.parse({ type: 'getNetworkState' })),
    saveNetworkConfig: (config) => invoke(channels.saveNetworkConfig,
        saveNetworkConfig.parse({ type: 'saveNetworkConfig', config })),
    detectLocalProxies: () => invoke(channels.detectLocalProxies,
        detectLocalProxiesCmd.parse({ type: 'detectLocalProxies' })),
    testNetworkRoute: (providerEndpoint) => invoke(channels.testNetworkRoute,
        testNetworkRoute.parse({ type: 'testNetworkRoute', ...(providerEndpoint ? { providerEndpoint } : {}) })),
    proxyGetStatus: () => invoke(channels.proxyGetStatus, proxyGetStatusCmd.parse({ type: 'proxyGetStatus' })),
    proxyAddSubscription: (input) => {
        const parsed = proxyAddSubscriptionCmd.safeParse({ ...input, type: 'proxyAddSubscription' });
        return parsed.success ? invoke(channels.proxyAddSubscription, parsed.data) : Promise.resolve({ status: 'error', code: 'invalidRequest' });
    },
    proxyRefreshSubscription: (subscriptionId) => invoke(channels.proxyRefreshSubscription,
        proxyRefreshSubscriptionCmd.parse({ type: 'proxyRefreshSubscription', subscriptionId })),
    proxyRemoveSubscription: (subscriptionId) => invoke(channels.proxyRemoveSubscription,
        proxyRemoveSubscriptionCmd.parse({ type: 'proxyRemoveSubscription', subscriptionId })),
    proxyToggleSubscription: (subscriptionId, enabled) => invoke(channels.proxyToggleSubscription,
        proxyToggleSubscriptionCmd.parse({ type: 'proxyToggleSubscription', subscriptionId, enabled })),
    proxySelectDefaultNode: (nodeId) => invoke(channels.proxySelectDefaultNode,
        proxySelectDefaultNodeCmd.parse({ type: 'proxySelectDefaultNode', nodeId })),
    proxyToggleNode: (nodeId, enabled) => invoke(channels.proxyToggleNode,
        proxyToggleNodeCmd.parse({ type: 'proxyToggleNode', nodeId, enabled })),
    proxyTestNodes: (input) => invoke(channels.proxyTestNodes,
        proxyTestNodesCmd.parse({ ...(input ?? {}), type: 'proxyTestNodes' })),
    proxyFindWorkingNode: (input) => invoke(channels.proxyFindWorkingNode,
        proxyFindWorkingNodeCmd.parse({ ...input, type: 'proxyFindWorkingNode' })),
    proxySetThreadRoute: (projectId, sessionId, route, providerScope) => invoke(channels.proxySetThreadRoute,
        proxySetThreadRouteCmd.parse({
            type: 'proxySetThreadRoute',
            projectId,
            sessionId,
            route,
            ...(providerScope ? { providerScope } : {}),
        })),
    proxySetSubsystemRoute: (subsystem, route, providerScope) => invoke(channels.proxySetSubsystemRoute,
        proxySetSubsystemRouteCmd.parse({
            type: 'proxySetSubsystemRoute',
            subsystem,
            route,
            ...(providerScope ? { providerScope } : {}),
        })),
    proxySetDownloadRoute: (downloadId, route) => invoke(channels.proxySetDownloadRoute,
        proxySetDownloadRouteCmd.parse({ type: 'proxySetDownloadRoute', downloadId, route })),
    proxyApplyPendingReload: () => invoke(channels.proxyApplyPendingReload,
        proxyApplyPendingReloadCmd.parse({ type: 'proxyApplyPendingReload' })),
    proxyRestartCore: () => invoke(channels.proxyRestartCore,
        proxyRestartCoreCmd.parse({ type: 'proxyRestartCore' })),
    proxyScanExternalClients: (chooseFolder = false) => invoke(channels.proxyScanExternalClients, chooseFolder === true),
    proxyCommitExternalImport: (input) => {
        const parsed = proxyCommitExternalImportCmd.safeParse({ ...input, type: 'proxyCommitExternalImport' });
        return parsed.success
            ? invoke(channels.proxyCommitExternalImport, parsed.data)
            : Promise.resolve({ status: 'error', code: 'invalidRequest' });
    },
    readThread: (id, sessionId) => invoke(channels.readThread,
        readThread.parse({ type: 'readThread', projectId: id, ...(sessionId ? { sessionId } : {}) })),
    setComposerModel: (projectId, sessionId, selection) => invoke(channels.setComposerModel,
        setComposerModel.parse({ type: 'setComposerModel', projectId, sessionId, selection })),
    listThreads: (id, offset, snapshotId) => invoke(channels.listThreads, listThreads.parse({ type: 'listThreads', projectId: id, offset, ...(snapshotId && { snapshotId }) })),
    selectThread: (id, sessionId) => invoke(channels.selectThread, selectThread.parse({ type: 'selectThread', projectId: id, sessionId })),
    newThread: (id) => invoke(channels.newThread, newThread.parse({ type: 'newThread', projectId: id })),
    renameThread: (id, sessionId, title) => invoke(channels.renameThread,
        renameThread.parse({ type: 'renameThread', projectId: id, sessionId, title })),
    deleteThread: (id, sessionId) => invoke(channels.deleteThread,
        deleteThread.parse({ type: 'deleteThread', projectId: id, sessionId })),
    searchThreads: (query, id) => invoke(channels.searchThreads,
        searchThreads.parse({ type: 'searchThreads', query, ...(id ? { projectId: id } : {}) })),
    startTurn: (input) => invoke(channels.startTurn, startTurn.parse({ ...input, type: 'startTurn' })),
    stopTurn: (input) => invoke(channels.stopTurn, stopTurn.parse({ ...input, type: 'stopTurn' })),
    decideEdit: (input) => invoke(channels.decideEdit, decideEdit.parse({ ...input, type: 'decideEdit' })),
    restoreEdit: (input) => invoke(channels.restoreEdit, restoreEdit.parse({ ...input, type: 'restoreEdit' })),
    decideApproval: (input) => invoke(channels.decideApproval, decideApproval.parse({ ...input, type: 'decideApproval' })),
    revokeSessionGrant: (input) => invoke(channels.revokeSessionGrant, revokeSessionGrant.parse({ ...input, type: 'revokeSessionGrant' })),
    steerTurn: (input) => invoke(channels.steerTurn, steerTurn.parse({ ...input, type: 'steerTurn' })),
    updateQueuedTurn: (input) => invoke(channels.updateQueuedTurn, updateQueuedTurn.parse({ ...input, type: 'updateQueuedTurn' })),
    backgroundTerminal: (input) => invoke(channels.backgroundTerminal, backgroundTerminal.parse({ ...input, type: 'backgroundTerminal' })),
    compactThread: (input) => invoke(channels.compactThread, compactThread.parse({ ...input, type: 'compactThread' })),
    rewindThread: (input) => invoke(channels.rewindThread, rewindThread.parse({ ...input, type: 'rewindThread' })),
    answerQuestion: (input) => invoke(channels.answerQuestion, answerQuestion.parse({ ...input, type: 'answerQuestion' })),
    answerSecretRequest: (input) => invoke(channels.answerSecretRequest, answerSecretRequest.parse({ ...input, type: 'answerSecretRequest' })),
    dismissPromptSuggestion: (input) => invoke(channels.dismissPromptSuggestion, dismissPromptSuggestion.parse({ ...input, type: 'dismissPromptSuggestion' })),
    manageThreadGoal: (input) => invoke(channels.manageThreadGoal, manageThreadGoal.parse({ ...input, type: 'manageThreadGoal' })),
    startCliReview: (input) => invoke(channels.startCliReview, startCliReview.parse({ ...input, type: 'startCliReview' })),
    updateLiveSessionOptions: (input) => invoke(channels.updateLiveSessionOptions, updateLiveSessionOptions.parse({ ...input, type: 'updateLiveSessionOptions' })),
    updateLimitRecovery: (input) => invoke(channels.updateLimitRecovery, updateLimitRecovery.parse({ ...input, type: 'updateLimitRecovery' })),
    exportMarkdown: (defaultFilename, content) => invoke(channels.exportMarkdown, defaultFilename, content),
    saveProjectScripts: (projectId, scripts) => invoke(channels.saveProjectScripts,
        saveProjectScriptsCmd.parse({ type: 'saveProjectScripts', projectId, scripts })),
    detectProjectScripts: (projectId, sessionId, source) => invoke(channels.detectProjectScripts,
        detectProjectScriptsCmd.parse({ type: 'detectProjectScripts', projectId, ...(source && { source }), ...(sessionId && { sessionId }) })),
    saveProjectApprovalRules: (projectId, rules) => invoke(channels.saveProjectApprovalRules,
        saveProjectApprovalRulesCmd.parse({ type: 'saveProjectApprovalRules', projectId, rules })),
    gitStatus: (projectId, sessionId) => invoke(channels.gitStatus,
        gitStatusCmd.parse({ type: 'gitStatus', projectId, ...(sessionId && { sessionId }) })),
    gitBranches: (projectId, sessionId) => invoke(channels.gitBranches,
        gitBranchesCmd.parse({ type: 'gitBranches', projectId, ...(sessionId && { sessionId }) })),
    gitCheckout: (projectId, branch, sessionId) => invoke(channels.gitCheckout,
        gitCheckoutCmd.parse({ type: 'gitCheckout', projectId, branch, ...(sessionId && { sessionId }) })),
    gitDiff: (projectId, filePath, staged, sessionId) => invoke(channels.gitDiff,
        gitDiffCmd.parse({ type: 'gitDiff', projectId, filePath, ...(staged !== undefined && { staged }), ...(sessionId && { sessionId }) })),
    gitStage: (projectId, filePath, unstage, sessionId) => invoke(channels.gitStage,
        gitStageCmd.parse({ type: 'gitStage', projectId, ...(filePath && { filePath }), ...(unstage !== undefined && { unstage }), ...(sessionId && { sessionId }) })),
    gitCommit: (input) => invoke(channels.gitCommit, gitCommitCmd.parse({ ...input, type: 'gitCommit' })),
    listWorktrees: (projectId) => invoke(channels.listWorktrees, listWorktreesCmd.parse({ type: 'listWorktrees', projectId })),
    createWorktree: (input) => invoke(channels.createWorktree, createWorktreeCmd.parse({ ...input, type: 'createWorktree' })),
    removeWorktree: (projectId, worktreePath, force) => invoke(channels.removeWorktree,
        removeWorktreeCmd.parse({ type: 'removeWorktree', projectId, worktreePath, ...(force !== undefined && { force }) })),
    terminalCreate: (input) => invoke(channels.terminalCreate, terminalCreateCmd.parse({ ...input, type: 'terminalCreate' })),
    terminalWrite: (terminalId, data) => invoke(channels.terminalWrite, terminalWriteCmd.parse({ type: 'terminalWrite', terminalId, data })),
    terminalResize: (terminalId, cols, rows) => invoke(channels.terminalResize, terminalResizeCmd.parse({ type: 'terminalResize', terminalId, cols, rows })),
    terminalKill: (terminalId) => invoke(channels.terminalKill, terminalKillCmd.parse({ type: 'terminalKill', terminalId })),
    terminalList: (projectId) => invoke(channels.terminalList, terminalListCmd.parse({ type: 'terminalList', ...(projectId && { projectId }) })),
    searchProjectContent: (projectId, query, sessionId) => invoke(channels.searchProjectContent,
        searchProjectContentCmd.parse({ type: 'searchProjectContent', projectId, query, ...(sessionId && { sessionId }) })),
    listMcpState: (projectId, connect) => invoke(channels.listMcpState,
        listMcpStateCmd.parse({ type: 'listMcpState', ...(projectId && { projectId }), ...(connect !== undefined && { connect }) })),
    saveMcpServers: (target, servers, projectId) => invoke(channels.saveMcpServers,
        saveMcpServersCmd.parse({ type: 'saveMcpServers', target, servers, ...(projectId && { projectId }) })),
    restartMcpServer: (name, projectId) => invoke(channels.restartMcpServer,
        restartMcpServerCmd.parse({ type: 'restartMcpServer', name, ...(projectId && { projectId }) })),
    loadMcpMarketplace: (query, force) => invoke(channels.loadMcpMarketplace,
        loadMcpMarketplaceCmd.parse({ type: 'loadMcpMarketplace', ...(query !== undefined && { query }), ...(force !== undefined && { force }) })),
    detectMcpInstall: (id) => invoke(channels.detectMcpInstall, detectMcpInstallCmd.parse({ type: 'detectMcpInstall', id })),
    browseSkills: input => invoke(channels.browseSkills, browseSkillsCmd.parse({ ...input, type: 'browseSkills' })),
    previewSkill: (source, skillId, projectId) => invoke(channels.previewSkill,
        previewSkillCmd.parse({ type: 'previewSkill', source, skillId, projectId })),
    installSkill: (token, scope, projectId, replaceRevision) => invoke(channels.installSkill,
        installSkillCmd.parse({ type: 'installSkill', token, scope, projectId, replaceRevision })),
    listSkills: (projectId) => invoke(channels.listSkills,
        listSkillsCmd.parse({ type: 'listSkills', ...(projectId && { projectId }) })),
    toggleSkill: (id, enabled, projectId) => invoke(channels.toggleSkill,
        toggleSkillCmd.parse({ type: 'toggleSkill', id, enabled, ...(projectId && { projectId }) })),
    createSkill: (input) => invoke(channels.createSkill, createSkillCmd.parse({ ...input, type: 'createSkill' })),
    readSkill: (dirPath, projectId) => invoke(channels.readSkill,
        readSkillCmd.parse({ type: 'readSkill', dirPath, ...(projectId && { projectId }) })),
    saveSkill: (dirPath, content, projectId) => invoke(channels.saveSkill,
        saveSkillCmd.parse({ type: 'saveSkill', dirPath, content, ...(projectId && { projectId }) })),
    deleteSkill: (dirPath, projectId) => invoke(channels.deleteSkill,
        deleteSkillCmd.parse({ type: 'deleteSkill', dirPath, ...(projectId && { projectId }) })),
    getInstructions: (projectId) => invoke(channels.getInstructions,
        getInstructionsCmd.parse({ type: 'getInstructions', ...(projectId && { projectId }) })),
    saveGlobalInstructions: (content, projectId) => invoke(channels.saveGlobalInstructions,
        saveGlobalInstructionsCmd.parse({ type: 'saveGlobalInstructions', content, ...(projectId && { projectId }) })),
    listHooks: (projectId) => invoke(channels.listHooks,
        listHooksCmd.parse({ type: 'listHooks', ...(projectId && { projectId }) })),
    saveHooks: (target, hooks, projectId) => invoke(channels.saveHooks,
        saveHooksCmd.parse({ type: 'saveHooks', target, hooks, ...(projectId && { projectId }) })),
    testHook: (input) => invoke(channels.testHook, testHookCmd.parse({ ...input, type: 'testHook' })),
    setProjectTrust: (input) => invoke(channels.setProjectTrust, setProjectTrustCmd.parse({ ...input, type: 'setProjectTrust' })),
    listSlashCommands: (projectId, engineId) => invoke(channels.listSlashCommands,
        listSlashCommandsCmd.parse({
            type: 'listSlashCommands',
            ...(projectId ? { projectId } : {}),
            ...(engineId ? { engineId } : {}),
        })),
    detectCliEngines: () => invoke(channels.detectCliEngines, detectCliEnginesCmd.parse({ type: 'detectCliEngines' })),
    refreshCliQuota: (engineId) => invoke(channels.refreshCliQuota, refreshCliQuotaCmd.parse({ type: 'refreshCliQuota', ...(engineId ? { engineId } : {}) })),
    consumeCliResetCredit: (engineId) => invoke(channels.consumeCliResetCredit, consumeCliResetCreditCmd.parse({ type: 'consumeCliResetCredit', engineId })),
    installOpenCodeEngine: (enableFreeOnly) => invoke(channels.installOpenCodeEngine,
        installOpenCodeEngineCmd.parse({ type: 'installOpenCodeEngine', ...(enableFreeOnly !== undefined ? { enableFreeOnly } : {}) })),
    cancelOpenCodeInstall: () => invoke(channels.cancelOpenCodeInstall, cancelOpenCodeInstallCmd.parse({ type: 'cancelOpenCodeInstall' })),
    installAntigravityEngine: () => invoke(channels.installAntigravityEngine, installAntigravityEngineCmd.parse({ type: 'installAntigravityEngine' })),
    cancelAntigravityInstall: () => invoke(channels.cancelAntigravityInstall, cancelAntigravityInstallCmd.parse({ type: 'cancelAntigravityInstall' })),
    removeAntigravityEngine: () => invoke(channels.removeAntigravityEngine, removeAntigravityEngineCmd.parse({ type: 'removeAntigravityEngine' })),
    antigravityAuthStart: (input) => invoke(channels.antigravityAuthStart, antigravityAuthStartCmd.parse({ type: 'antigravityAuthStart', ...(input ?? {}) })),
    antigravityAuthSubmit: (flowId, response) => invoke(channels.antigravityAuthSubmit, antigravityAuthSubmitCmd.parse({ type: 'antigravityAuthSubmit', flowId, response })),
    antigravityAuthCancel: (flowId) => invoke(channels.antigravityAuthCancel, antigravityAuthCancelCmd.parse({ type: 'antigravityAuthCancel', ...(flowId ? { flowId } : {}) })),
    antigravityAuthLogout: () => invoke(channels.antigravityAuthLogout, antigravityAuthLogoutCmd.parse({ type: 'antigravityAuthLogout' })),
    antigravityAuthStatus: () => invoke(channels.antigravityAuthStatus, antigravityAuthStatusCmd.parse({ type: 'antigravityAuthStatus' })),
    saveEngineConfig: (config) => invoke(channels.saveEngineConfig, saveEngineConfigCmd.parse({ type: 'saveEngineConfig', config })),
    listAgentProfiles: (projectId) => invoke(channels.listAgentProfiles,
        listAgentProfilesCmd.parse({ type: 'listAgentProfiles', ...(projectId && { projectId }) })),
    createAgentProfile: (input) => invoke(channels.createAgentProfile, createAgentProfileCmd.parse({ ...input, type: 'createAgentProfile' })),
    readAgentProfile: (filePath, projectId) => invoke(channels.readAgentProfile,
        readAgentProfileCmd.parse({ type: 'readAgentProfile', filePath, ...(projectId && { projectId }) })),
    saveAgentProfile: (filePath, content, projectId) => invoke(channels.saveAgentProfile,
        saveAgentProfileCmd.parse({ type: 'saveAgentProfile', filePath, content, ...(projectId && { projectId }) })),
    deleteAgentProfile: (filePath, projectId) => invoke(channels.deleteAgentProfile,
        deleteAgentProfileCmd.parse({ type: 'deleteAgentProfile', filePath, ...(projectId && { projectId }) })),
    listChildSessions: (projectId, sessionId) => invoke(channels.listChildSessions,
        listChildSessionsCmd.parse({ type: 'listChildSessions', projectId, sessionId })),
    createChildSession: (input) => invoke(channels.createChildSession, createChildSessionCmd.parse({ ...input, type: 'createChildSession' })),
    sendChildSession: (projectId, sessionId, childId, text, receipt) => invoke(channels.sendChildSession,
        sendChildSessionCmd.parse({ type: 'sendChildSession', projectId, sessionId, childId, text, ...(receipt && { receipt }) })),
    stopChildSession: (projectId, sessionId, childId) => invoke(channels.stopChildSession,
        stopChildSessionCmd.parse({ type: 'stopChildSession', projectId, sessionId, childId })),
    reportChildSession: (projectId, sessionId, childId) => invoke(channels.reportChildSession,
        reportChildSessionCmd.parse({ type: 'reportChildSession', projectId, sessionId, childId })),
    forkThread: (input) => invoke(channels.forkThread, forkThreadCmd.parse({ ...input, type: 'forkThread' })),
    organizeThread: (input) => invoke(channels.organizeThread, organizeThreadCmd.parse({ ...input, type: 'organizeThread' })),
    initGitProject: (input) => invoke(channels.initGitProject, initGitProjectCmd.parse({ ...input, type: 'initGitProject' })),
    cloneGitProject: (input) => invoke(channels.cloneGitProject, cloneGitProjectCmd.parse({ ...input, type: 'cloneGitProject' })),
    saveResilienceConfig: (config) => invoke(channels.saveResilienceConfig,
        saveResilienceConfigCmd.parse({ type: 'saveResilienceConfig', config })),
    saveDesktopPrefs: (prefs) => invoke(channels.saveDesktopPrefs,
        saveDesktopPrefsCmd.parse({ type: 'saveDesktopPrefs', prefs })),
    getUsageState: () => invoke(channels.getUsageState, getUsageStateCmd.parse({ type: 'getUsageState' })),
    saveModelPricing: (input) => invoke(channels.saveModelPricing, saveModelPricingCmd.parse({ ...input, type: 'saveModelPricing' })),
    removeModelPricing: (model) => invoke(channels.removeModelPricing, removeModelPricingCmd.parse({ type: 'removeModelPricing', model })),
    saveGatewayRate: (input) => invoke(channels.saveGatewayRate, saveGatewayRateCmd.parse({ ...input, type: 'saveGatewayRate' })),
    clearUsageHistory: () => invoke(channels.clearUsageHistory, clearUsageHistoryCmd.parse({ type: 'clearUsageHistory' })),
    browserCommand: (input) => invoke(channels.browserCommand, browserCommandCmd.parse({ ...input, type: 'browserCommand' })),
    listPullRequests: (projectId, sessionId) => invoke(channels.listPullRequests,
        listPullRequestsCmd.parse({ type: 'listPullRequests', projectId, sessionId })),
    linkPullRequest: (projectId, sessionId, url, watch) => invoke(channels.linkPullRequest,
        linkPullRequestCmd.parse({ type: 'linkPullRequest', projectId, sessionId, url, ...(watch !== undefined && { watch }) })),
    unlinkPullRequest: (projectId, sessionId, url) => invoke(channels.unlinkPullRequest,
        unlinkPullRequestCmd.parse({ type: 'unlinkPullRequest', projectId, sessionId, url })),
    refreshPullRequest: (projectId, sessionId, url) => invoke(channels.refreshPullRequest,
        refreshPullRequestCmd.parse({ type: 'refreshPullRequest', projectId, sessionId, ...(url !== undefined && { url }) })),
    watchPullRequest: (projectId, sessionId, url, watch) => invoke(channels.watchPullRequest,
        watchPullRequestCmd.parse({ type: 'watchPullRequest', projectId, sessionId, url, watch })),
    listDownloads: () => invoke(channels.listDownloads, listDownloadsCmd.parse({ type: 'listDownloads' })),
    startDownload: (input) => invoke(channels.startDownload, startDownloadCmd.parse({ ...input, type: 'startDownload' })),
    downloadAction: (id, action) => invoke(channels.downloadAction, downloadActionCmd.parse({ type: 'downloadAction', id, action })),
    listRoutines: () => invoke(channels.listRoutines, listRoutinesCmd.parse({ type: 'listRoutines' })),
    saveRoutine: (input) => invoke(channels.saveRoutine, saveRoutineCmd.parse({ ...input, type: 'saveRoutine' })),
    deleteRoutine: (id) => invoke(channels.deleteRoutine, deleteRoutineCmd.parse({ type: 'deleteRoutine', id })),
    toggleRoutine: (id, enabled) => invoke(channels.toggleRoutine, toggleRoutineCmd.parse({ type: 'toggleRoutine', id, enabled })),
    runRoutineNow: (id) => invoke(channels.runRoutineNow, runRoutineNowCmd.parse({ type: 'runRoutineNow', id })),
    oauthGetState: () => invoke(channels.oauthGetState, oauthGetStateCmd.parse({ type: 'oauthGetState' })),
    oauthStartSignIn: (providerId, method, credentialId) => invoke(channels.oauthStartSignIn,
        oauthStartSignInCmd.parse({
            type: 'oauthStartSignIn',
            providerId,
            ...(method ? { method } : {}),
            ...(credentialId ? { credentialId } : {}),
        })),
    oauthSubmitManualCode: (code) => invoke(channels.oauthSubmitManualCode,
        oauthSubmitManualCodeCmd.parse({ type: 'oauthSubmitManualCode', code })),
    oauthCancelSignIn: () => invoke(channels.oauthCancelSignIn, oauthCancelSignInCmd.parse({ type: 'oauthCancelSignIn' })),
    oauthSignOut: (connectionId) => invoke(channels.oauthSignOut, oauthSignOutCmd.parse({ type: 'oauthSignOut', connectionId })),
    getExternalApiState: () => invoke(channels.getExternalApiState, getExternalApiStateCmd.parse({ type: 'getExternalApiState' })),
    saveExternalApiConfig: (config) => invoke(channels.saveExternalApiConfig,
        saveExternalApiConfigCmd.parse({ type: 'saveExternalApiConfig', config })),
    createApiToken: (input) => invoke(channels.createApiToken,
        createApiTokenCmd.parse({ ...input, type: 'createApiToken' })),
    revokeApiToken: (tokenId) => invoke(channels.revokeApiToken,
        revokeApiTokenCmd.parse({ type: 'revokeApiToken', tokenId })),
    hermesPlugin: async action => hermesResult.parse(await ipcRenderer.invoke(channels.hermesPlugin, hermesAction.parse(action))),
    getAppUpdateState: () => invoke(channels.getAppUpdateState,
        getAppUpdateStateCmd.parse({ type: 'getAppUpdateState' })),
    checkAppUpdates: (force, silent) => invoke(channels.checkAppUpdates,
        checkAppUpdatesCmd.parse({
            type: 'checkAppUpdates',
            ...(force !== undefined ? { force } : {}),
            ...(silent !== undefined ? { silent } : {}),
        })),
    downloadAppUpdate: () => invoke(channels.downloadAppUpdate,
        downloadAppUpdateCmd.parse({ type: 'downloadAppUpdate' })),
    pauseAppUpdate: () => invoke(channels.pauseAppUpdate,
        pauseAppUpdateCmd.parse({ type: 'pauseAppUpdate' })),
    cancelAppUpdate: () => invoke(channels.cancelAppUpdate,
        cancelAppUpdateCmd.parse({ type: 'cancelAppUpdate' })),
    installAppUpdate: () => invoke(channels.installAppUpdate),
    onOpenRequested: (listener) => subscribe(channels.requestOpen, listener),
    onNewThreadRequested: (listener) => subscribe(channels.requestNewThread, listener),
    onSettingsRequested: (listener) => subscribe(channels.requestSettings, listener),
    onServiceEvent: (listener: (event: ServiceEvent) => void) => {
        const receive = (_ipcEvent: unknown, payload: unknown) => {
            const parsed = serviceEvent.safeParse(payload);
            if (parsed.success) listener(parsed.data);
        };
        ipcRenderer.on(channels.serviceEvent, receive);
        return () => ipcRenderer.removeListener(channels.serviceEvent, receive);
    },
    onServiceLost: (listener) => subscribe(channels.serviceLost, listener),
  onWindowStateChanged: (listener: (state: WindowState) => void) => {
    const receive = (_ipcEvent: unknown, payload: unknown) => {
      const parsed = windowState.safeParse(payload);
      if (parsed.success) listener(parsed.data);
    };
    ipcRenderer.on(channels.windowStateChanged, receive);
    return () => ipcRenderer.removeListener(channels.windowStateChanged, receive);
  },
};

contextBridge.exposeInMainWorld('workspace', bridge);

const SVG_NS = 'http://www.w3.org/2000/svg';

function createWindowIcon(paths: ReadonlyArray<{ tag: 'path' | 'rect'; attrs: Record<string, string> }>): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const item of paths) {
    const el = document.createElementNS(SVG_NS, item.tag);
    for (const [k, v] of Object.entries(item.attrs)) el.setAttribute(k, v);
    svg.appendChild(el);
  }
  return svg;
}

const WIN_ICONS = {
  minimize: () => createWindowIcon([{ tag: 'path', attrs: { d: 'm5 9 7 7 7-7' } }]),
  maximize: () => createWindowIcon([{ tag: 'path', attrs: { d: 'm12 4 8 8-8 8-8-8z' } }]),
  close: () => createWindowIcon([
    { tag: 'path', attrs: { d: 'M18 6 6 18' } },
    { tag: 'path', attrs: { d: 'm6 6 12 12' } },
  ]),
} as const;

function mountCustomWindowControls(initial: WindowState) {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.platform = process.platform;
    document.documentElement.dataset.windowFullscreen = initial.fullscreen ? 'true' : 'false';
  }
  if (!initial.customControls || typeof document === 'undefined' || !document.body) {
    if (typeof document !== 'undefined') {
      bridge.onWindowStateChanged?.((state) => {
        document.documentElement.dataset.windowFullscreen = state.fullscreen ? 'true' : 'false';
      });
    }
    return;
  }
  if (document.querySelector('.desktop-window-controls')) return;
  document.documentElement.dataset.windowControls = 'custom';

  const bar = document.createElement('div');
  bar.className = 'desktop-window-controls';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Window controls');

  const makeBtn = (cls: string, label: string, onClick: () => void) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `desktop-win-btn ${cls}`;
    btn.setAttribute('aria-label', label);
    btn.title = label;
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      onClick();
    });
    return btn;
  };

  const minBtn = makeBtn('is-minimize', 'Minimize', () => { void bridge.windowMinimize?.(); });
  const maxBtn = makeBtn('is-maximize', 'Maximize', () => { void bridge.windowToggleMaximize?.(); });
  const closeBtn = makeBtn('is-close', 'Close', () => { void bridge.windowClose?.(); });

  minBtn.appendChild(WIN_ICONS.minimize());
  closeBtn.appendChild(WIN_ICONS.close());
  bar.append(minBtn, maxBtn, closeBtn);

  const syncState = (state: WindowState) => {
    document.documentElement.dataset.windowFullscreen = state.fullscreen ? 'true' : 'false';
    const allowMin = state.canMinimize !== false;
    minBtn.hidden = !allowMin;
    document.documentElement.dataset.windowCanMinimize = allowMin ? 'true' : 'false';
    const fa = document.documentElement.lang === 'fa';
    maxBtn.replaceChildren(WIN_ICONS.maximize());
    maxBtn.classList.toggle('is-fullscreen', state.fullscreen);
    maxBtn.classList.toggle('is-active', state.fullscreen);
    const maxLabel = state.fullscreen
      ? (fa ? 'خروج از تمام صفحه' : 'Exit fullscreen')
      : state.maximized
        ? (fa ? 'بازگردانی پنجره' : 'Restore window')
        : (fa ? 'تمام صفحه' : 'Fullscreen');
    maxBtn.setAttribute('aria-label', maxLabel);
    maxBtn.title = maxLabel;
    minBtn.setAttribute('aria-label', fa ? 'کوچک کردن پنجره' : 'Minimize');
    minBtn.title = minBtn.getAttribute('aria-label')!;
    closeBtn.setAttribute('aria-label', fa ? 'بستن پنجره' : 'Close');
    closeBtn.title = closeBtn.getAttribute('aria-label')!;
    bar.setAttribute('aria-label', fa ? 'کنترل پنجره' : 'Window controls');
  };

  syncState(initial);
  let currentState = initial;
  bridge.onWindowStateChanged?.((state) => { currentState = state; syncState(state); });
  new MutationObserver(() => syncState(currentState)).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
  document.body.appendChild(bar);

  document.addEventListener('dblclick', (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;
    if (target.closest('button, input, textarea, select, a, [role="tab"], .desktop-brand-anchor, .desktop-window-controls')) return;
    if (target.closest('.toolbar, .desktop-sidebar-brand, .desktop-surface-tabbar')) {
      void bridge.windowToggleMaximize?.();
    }
  });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const initWindowControls = () => {
    void bridge.windowGetState?.().then(mountCustomWindowControls);
  };
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', initWindowControls, { once: true });
  } else {
    initWindowControls();
  }
}
