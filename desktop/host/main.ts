import { appearancePrefs, type AppearanceScheme, type DesktopAppearance } from '../shared/appearance';
import {
    deleteConnectionCmd, discoverLocalRuntimesCmd, inspectConnectionModelsCmd, inspectModels,
    saveConnectionCmd, saveModel, saveProvider, setActiveConnectionCmd, setModelPreferencesCmd,
    setProjectModelOverrideCmd,
} from '../shared/model-connection';
import {
    detectLocalProxiesCmd, getNetworkState,
    proxyAddSubscriptionCmd, proxyApplyPendingReloadCmd, proxyCommitExternalImportCmd, proxyFindWorkingNodeCmd,
    proxyGetStatusCmd, proxyRefreshSubscriptionCmd, proxyRemoveSubscriptionCmd, proxyRestartCoreCmd,
    proxyScanExternalClientsCmd, proxySelectDefaultNodeCmd, proxySetDownloadRouteCmd, proxySetSubsystemRouteCmd,
    proxySetThreadRouteCmd, proxyTestNodesCmd, proxyToggleNodeCmd, proxyToggleSubscriptionCmd,
    saveNetworkConfig, testNetworkRoute,
    applyProxyModeRouteFallback,
    type BuiltInProxyStatus, type NetworkConfig,
} from '../shared/network';
import { IRANIAN_DIRECT_DOMAINS } from '../../packages/engine/src/network/mihomoConfig';
import {
    readThread, setComposerModel, startTurn, stopTurn, decideEdit, restoreEdit,
    decideApproval, revokeSessionGrant, steerTurn, updateQueuedTurn, backgroundTerminal, compactThread, rewindThread,
    answerQuestion, answerSecretRequest, dismissPromptSuggestion, manageThreadGoal, startCliReview, updateLiveSessionOptions, updateLimitRecovery,
    listBackgroundJobs, killBackgroundJob,
    listThreads, selectThread, newThread, renameThread, deleteThread, searchThreads,
} from '../shared/thread-contracts';
import { listWorkspaceFiles } from '../shared/text-attachment';
import {
    createWorktreeCmd, detectProjectScriptsCmd, gitBranchesCmd, gitCheckoutCmd, gitCommitCmd,
    gitDiffCmd, gitStageCmd, gitStatusCmd, listWorktreesCmd, removeWorktreeCmd,
    saveProjectApprovalRulesCmd, saveProjectScriptsCmd, searchProjectContentCmd,
    terminalCreateCmd, terminalKillCmd, terminalListCmd, terminalResizeCmd, terminalWriteCmd,
} from '../shared/workbench-contracts';
import { createSkillCmd, deleteSkillCmd, detectMcpInstallCmd, getInstructionsCmd, listHooksCmd,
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
    browserCommandCmd, clearUsageHistoryCmd, defaultResilienceConfig, deleteRoutineCmd, downloadActionCmd,
    getUsageStateCmd, linkPullRequestCmd, listDownloadsCmd, listPullRequestsCmd, listRoutinesCmd,
    refreshPullRequestCmd, removeModelPricingCmd, runRoutineNowCmd, saveDesktopPrefsCmd, saveGatewayRateCmd, saveModelPricingCmd,
    saveResilienceConfigCmd, saveRoutineCmd, startDownloadCmd, toggleRoutineCmd, unlinkPullRequestCmd,
    watchPullRequestCmd, type ResilienceConfig,
} from '../shared/workflow-contracts';
import {
    oauthCancelSignInCmd, oauthGetStateCmd, oauthSignOutCmd, oauthStartSignInCmd, oauthSubmitManualCodeCmd,
} from '../shared/oauth-contracts';
import {
    createApiTokenCmd, externalApiConfigSchema, getExternalApiStateCmd, revokeApiTokenCmd, saveExternalApiConfigCmd,
} from '../shared/api-contracts';
import {
    cancelAppUpdateCmd, checkAppUpdatesCmd, downloadAppUpdateCmd, getAppUpdateStateCmd, pauseAppUpdateCmd,
} from '../shared/updater-contracts';
import { buildCleanAppImageRelaunchEnv, isPathInsideDir, swapAppImageAtomic } from './app-updater';
import { XRATU_APP_VERSION } from '../shared/version';
import { execFile, spawn } from 'node:child_process';
import { historyPreview, historyCommit, historyList, historyRead } from '../shared/history-import';
import { existsSync } from 'node:fs';
import { readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
    app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, net, Notification,
    powerSaveBlocker, protocol, session, shell,
    type IpcMainInvokeEvent, type MenuItemConstructorOptions,
} from 'electron';
import { z } from 'zod';
import {
    browseFolders, channels, clipboardText, command, hermesAction, externalUrl, listAttention, listDirectory, locale,
  projectId, readFileContent, removeProject, updateProject, visibleThreads, type BridgeReply, type Reply, type Locale, type WindowState,
} from '../shared/contracts';
import type { ServiceEvent } from '../shared/thread-contracts';
import { defaultLocale, strings } from '../shared/strings';
import { DesktopBrowserSessions } from './browser-host';
import { ProjectService } from './service-client';
import { isLinuxTilingDesktop, needsLinuxKeyringSwitch } from './linux-keyring';
import { NotificationPolicy } from './notification-policy';
import { canInstallHermesPlugin, hermesPluginAction, cliInstallPaths, refreshCliInstallation } from './cli-install';

const entryUrl = 'xratu://app/';
const appId = 'com.xratu.desktop';
const appName = 'Xratu';
const apiOnly = app.commandLine.hasSwitch('api-only');
const notificationPolicy = new NotificationPolicy(apiOnly);
app.setName(appName);
app.setAppUserModelId(appId);
app.enableSandbox();
if (process.platform === 'linux' && !app.commandLine.hasSwitch('password-store') &&
    needsLinuxKeyringSwitch(process.env.XDG_CURRENT_DESKTOP)) {
    app.commandLine.appendSwitch('password-store', 'gnome-libsecret');
}
if (process.platform === 'linux') {
    app.setDesktopName('xratu-desktop.desktop');
  if (!app.commandLine.hasSwitch('class')) {
    app.commandLine.appendSwitch('class', 'xratu-desktop');
  }
    if (
        process.env.WAYLAND_DISPLAY
        && !app.commandLine.hasSwitch('ozone-platform')
        && !app.commandLine.hasSwitch('ozone-platform-hint')
    ) {
        app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
    }
}

protocol.registerSchemesAsPrivileged([
    { scheme: 'xratu', privileges: { standard: true, secure: true, corsEnabled: true } },
]);

const profile = app.commandLine.getSwitchValue('user-data-dir');
if (path.isAbsolute(profile)) {
    app.setPath('userData', profile);
} else {
    const primaryUserData = path.join(app.getPath('appData'), 'Xratu');
    const legacyUserData = path.join(app.getPath('appData'), 'Xratu Desktop');
    if (!existsSync(primaryUserData) && existsSync(legacyUserData)) {
        app.setPath('userData', legacyUserData);
    }
}

let window: BrowserWindow | undefined;
let documentGeneration = 0;
let visibleThreadKeys = new Set<string>();
let language: Locale;
let service: ProjectService;
let browserHost: DesktopBrowserSessions;
let offlineMode = false;
let latestNetworkConfig: NetworkConfig | undefined;
let latestProxyStatus: BuiltInProxyStatus | undefined;
let resilience: ResilienceConfig = { ...defaultResilienceConfig };
let wakeBlockerId: number | null = null;
const activeThreadRuns = new Set<string>();
const activeSubsessionThreads = new Set<string>();
let pendingApprovalIds = new Set<string>();
const childAttentionIds = new Map<string, Set<string>>();
let mainEventSeq = 900_000_000;
let folderDialogOpen = false;
let importApproval: { token: string; projectId: string; generation: number } | undefined;
let quitting = false;
let stopped = false;
let pendingAppImageRelaunch: string | null = null;
let appUpdateInstallInFlight: Promise<void> | null = null;
const noArgs = z.tuple([]);
const invalid: Reply = { status: 'error', code: 'invalidRequest' };

function syncKeepAwake() {
    const busy = activeThreadRuns.size > 0 || activeSubsessionThreads.size > 0;
    const wantAwake = resilience.keepAwakeWhileWorking && busy;
    if (wantAwake && wakeBlockerId === null) {
        try {
            wakeBlockerId = powerSaveBlocker.start('prevent-app-suspension');
        } catch {
            wakeBlockerId = null;
        }
    } else if (!wantAwake && wakeBlockerId !== null) {
        try {
            if (powerSaveBlocker.isStarted(wakeBlockerId)) powerSaveBlocker.stop(wakeBlockerId);
        } catch {
            // Ignore platform stop error.
        }
        wakeBlockerId = null;
    }
}

function notifyThread(notice: Omit<Extract<ServiceEvent, { type: 'threadNotice' }>, 'type' | 'seq' | 'activate'>) {
    if (!notificationPolicy.allows(notice.projectId, notice.sessionId)) return;
    if (!resilience.desktopNotifications || quitting) return;
    if (window?.isFocused() && visibleThreadKeys.has(`${notice.projectId}:${notice.sessionId}`)) return;
    const sendNotice = (activate?: true) => {
        if (window && !window.isDestroyed()) {
            window.webContents.send(channels.serviceEvent, { type: 'threadNotice', seq: ++mainEventSeq, ...notice, activate });
        }
    };
    if (process.env.XRATU_TEST_HEADLESS === '1' || window?.isFocused() || !Notification.isSupported()) {
        sendNotice();
        return;
    }
    const labels = strings[language];
    const body = notice.kind === 'complete' ? labels.sidebarCompleted
        : notice.kind === 'approval' ? labels.sidebarNeedsApprovalNow : labels.sidebarNeedsInputNow;
    try {
        const notification = new Notification({ title: notice.title || labels.conversation, body });
        notification.on('click', () => {
            if (!window || window.isDestroyed()) return;
            if (window.isMinimized()) window.restore();
            window.focus();
            sendNotice(true);
        });
        notification.show();
    } catch {
        sendNotice();
    }
}

function syncBrowserProxy() {
    if (!browserHost) return;
    const netCfg = latestNetworkConfig;
    const st = latestProxyStatus;
    // The saved network config is authoritative for mode and offline state.
    // A proxyStatus event can lag behind a saveNetworkConfig reply and still
    // describe the previous mode.
    const isOffline = Boolean(netCfg?.offline ?? st?.offline ?? offlineMode);
    void browserHost.setOffline(isOffline);
    if (isOffline) {
        void browserHost.setProxyConfig({ mode: 'direct', routeLabel: 'offline' });
        return;
    }
    const mode = netCfg?.proxyMode ?? st?.mode ?? 'auto';
    const browserRoute = applyProxyModeRouteFallback(
        netCfg?.builtin?.subsystemDefaults?.browser ?? st?.subsystemDefaults.browser ?? 'auto',
        mode,
    );
    if (browserRoute === 'direct') {
        void browserHost.setProxyConfig({ mode: 'direct', routeLabel: 'direct' });
        return;
    }
    const baseBypass = ['<local>', 'localhost', '127.0.0.1', '[::1]'];
    const customNoProxy = (netCfg?.noProxy ?? '').split(',').map((s) => s.trim()).filter(Boolean);

    if (mode === 'builtin') {
        const port = st?.coreState === 'running' ? st.ports.browser : null;
        if (!port) {
            void browserHost.setProxyConfig({ mode: 'direct', routeLabel: 'direct' });
            return;
        }
        const bypass = [...baseBypass, ...customNoProxy];
        if ((st?.builtinConfig.iranDirectBypass ?? true) && browserRoute === 'auto' && !st?.uplinkInterface) {
            bypass.push(...IRANIAN_DIRECT_DOMAINS.map((d) => (d.includes('.') ? `*.${d};${d}` : `*.${d}`)));
        }
        void browserHost.setProxyConfig({
            mode: 'fixed_servers',
            proxyRules: `http=127.0.0.1:${port};https=127.0.0.1:${port};socks5=127.0.0.1:${port}`,
            proxyBypassRules: bypass.join(';'),
            routeLabel: browserRoute,
        });
        return;
    }

    if (mode === 'off') {
        void browserHost.setProxyConfig({ mode: 'direct', routeLabel: 'direct' });
        return;
    }

    const extUrl = (mode === 'custom' ? netCfg?.proxyUrl : st?.systemProxyDetected)?.trim();
    if (!extUrl) {
        void browserHost.setProxyConfig({ mode: 'direct', routeLabel: 'direct' });
        return;
    }
    try {
        const parsed = new URL(extUrl);
        const hostPort = `${parsed.hostname}:${parsed.port || (parsed.protocol === 'https:' ? '443' : '80')}`;
        const rules = parsed.protocol.startsWith('socks')
            ? `socks5://${hostPort}`
            : `http=${hostPort};https=${hostPort}`;
        void browserHost.setProxyConfig({
            mode: 'fixed_servers',
            proxyRules: rules,
            proxyBypassRules: [...baseBypass, ...customNoProxy].join(';'),
            routeLabel: 'external',
        });
    } catch {
        void browserHost.setProxyConfig({ mode: 'direct', routeLabel: 'direct' });
    }
}

function handleObservedServiceEvent(event: ServiceEvent) {
    if (event.type === 'proxyStateChanged') {
        latestProxyStatus = event.status;
        offlineMode = event.status.offline;
        syncBrowserProxy();
        return;
    }
    if (event.type === 'threadUpdated') {
        notificationPolicy.observe(event.projectId, event.sessionId, event.thread.externalOrigin);
        const key = `${event.projectId}:${event.sessionId}`;
        const wasRunning = activeThreadRuns.has(key);
        if (event.thread.run) {
            activeThreadRuns.add(key);
        } else {
            activeThreadRuns.delete(key);
            if (visibleThreadKeys.has(key) && window?.isFocused()) {
                void service.request({ type: 'markThreadRead', projectId: event.projectId, sessionId: event.sessionId }).catch(() => undefined);
            }
            if (wasRunning) {
                const last = event.thread.messages.at(-1);
                if (last?.role === 'assistant' && last.status === 'complete') {
                    notifyThread({ projectId: event.projectId, sessionId: event.sessionId, title: event.thread.title ?? '', kind: 'complete' });
                }
            }
        }
        syncKeepAwake();
    } else if (event.type === 'childSessionsChanged') {
        if (event.externalOrigin !== undefined) notificationPolicy.observe(event.projectId, event.sessionId, event.externalOrigin);
        const key = `${event.projectId}:${event.sessionId}`;
        const live = event.sessions.some((s) => ['queued', 'running', 'waiting_for_workspace', 'stopping', 'waiting_for_approval', 'waiting_for_answer'].includes(s.state));
        if (live) activeSubsessionThreads.add(key);
        else activeSubsessionThreads.delete(key);
        syncKeepAwake();
        const previouslyPending = childAttentionIds.get(key) ?? new Set<string>();
        const pending = new Set<string>();
        for (const child of event.sessions) {
            const needsInput = child.state === 'waiting_for_answer';
            // Parent approval cards are announced via attentionChanged.
            const needsApproval = child.state === 'waiting_for_approval' && !activeThreadRuns.has(key);
            if (!needsInput && !needsApproval) continue;
            const requestKey = `${child.id}:${child.state}`;
            pending.add(requestKey);
            if (!previouslyPending.has(requestKey)) {
                notifyThread({ projectId: event.projectId, sessionId: event.sessionId, title: child.title, kind: needsInput ? 'input' : 'approval' });
            }
        }
        if (pending.size) childAttentionIds.set(key, pending);
        else childAttentionIds.delete(key);
    } else if (event.type === 'attentionChanged') {
        const pending = new Set<string>();
        for (const item of event.items) {
            if (item.externalOrigin) notificationPolicy.observe(item.projectId, item.sessionId, true);
            const approvalId = item.approvalId ?? item.editId;
            pending.add(approvalId);
            if (!pendingApprovalIds.has(approvalId)) {
                notifyThread({ projectId: item.projectId, sessionId: item.sessionId, title: item.threadTitle, kind: 'approval' });
            }
        }
        pendingApprovalIds = pending;
    }
}

const titleBarOverlayHeight = 36;

let latestAppearance: DesktopAppearance | undefined;
let latestZoomPercent: number | undefined;

function changeUiZoom(target: BrowserWindow | undefined, change: -10 | 0 | 10) {
    if (!target || target.isDestroyed() || target !== window || quitting) return;
    const current = latestZoomPercent ?? Math.round(target.webContents.getZoomFactor() * 100);
    const percent = change === 0 ? 100 : Math.max(50, Math.min(200, current + change));
    if (latestZoomPercent === percent) return;
    latestZoomPercent = percent;
    target.webContents.setZoomFactor(percent / 100);
    void service?.request({ type: 'setUiZoom', percent });
}

function isHeadlessOzone(): boolean {
    return app.commandLine.getSwitchValue('ozone-platform') === 'headless'
        || process.env.XRATU_TEST_HEADLESS === '1';
}

function usesTitleBarOverlay(): boolean {
    return process.platform !== 'darwin'
        && !isHeadlessOzone()
        && !(process.platform === 'linux' && isLinuxTilingDesktop(process.env));
}

function usesCustomWindowControls(): boolean {
  return process.platform !== 'darwin'
    && !isHeadlessOzone()
    && !usesTitleBarOverlay();
}

function canMinimizeWindow(): boolean {
  return !(process.platform === 'linux' && isLinuxTilingDesktop(process.env));
}

function currentWindowState(target?: BrowserWindow): WindowState {
  const win = target && !target.isDestroyed() ? target : undefined;
  return {
    maximized: Boolean(win?.isMaximized()),
    fullscreen: Boolean(win?.isFullScreen()),
    customControls: usesCustomWindowControls(),
    canMinimize: canMinimizeWindow(),
  };
}

function broadcastWindowState(target?: BrowserWindow) {
  if (!target || target.isDestroyed()) return;
  target.webContents.send(channels.windowStateChanged, currentWindowState(target));
}

function titleBarOverlayOptions(dark: boolean) {
    return {
        color: '#01000000',
        height: titleBarOverlayHeight,
        symbolColor: dark ? '#ffffff' : '#18181b',
    };
}

function syncNativeWindowChrome() {
    if (!window || window.isDestroyed()) return;
    const dark = nativeTheme.shouldUseDarkColors;
    window.setBackgroundColor(dark ? '#131313' : '#f7f8f6');
    if (usesTitleBarOverlay() && typeof window.setTitleBarOverlay === 'function') {
        try {
            window.setTitleBarOverlay(titleBarOverlayOptions(dark));
        } catch {
            // Headless or WM without overlay support.
        }
    }
}

function applyNativeScheme(appearance?: DesktopAppearance) {
    if (appearance) latestAppearance = appearance;
    // Desktop runs in dark mode for now; keep scheme stored so future light mode can re-enable
    // `preferredScheme` cleanly without config migrations.
    const preferredScheme: AppearanceScheme = appearance?.scheme ?? latestAppearance?.scheme ?? 'dark';
    const target: AppearanceScheme = preferredScheme ? 'dark' : 'dark';
    if (nativeTheme.themeSource !== target) {
        nativeTheme.themeSource = target;
    }
    syncNativeWindowChrome();
}

function installMenu(nextLanguage: Locale) {
    language = nextLanguage;
    const labels = strings[language];
    const template: MenuItemConstructorOptions[] = [
        { label: labels.file, submenu: [
            { label: labels.newThread, accelerator: 'CmdOrCtrl+N', click: () => {
                window?.webContents.send(channels.requestNewThread);
            } },
            { label: labels.openFolder, accelerator: 'CmdOrCtrl+O', click: () => {
                window?.webContents.send(channels.requestOpen);
            } },
            { type: 'separator' },
            { label: labels.settings, accelerator: 'CmdOrCtrl+,', click: () => {
                window?.webContents.send(channels.requestSettings);
            } },
            ...process.platform === 'darwin' ? [] : [{ type: 'separator' as const }, { label: labels.quit, role: 'quit' as const }],
        ] },
        { label: labels.edit, submenu: [
            { label: labels.undo, role: 'undo' },
            { label: labels.redo, role: 'redo' },
            { type: 'separator' },
            { label: labels.cut, role: 'cut' },
            { label: labels.copy, role: 'copy' },
            { label: labels.paste, role: 'paste' },
            { label: labels.selectAll, role: 'selectAll' },
        ] },
        { label: labels.view, submenu: [
            { label: labels.reload, role: 'reload' },
            { type: 'separator' },
            { label: labels.actualSize, accelerator: 'CmdOrCtrl+0', click: () => changeUiZoom(window, 0) },
            { label: labels.zoomIn, accelerator: 'CmdOrCtrl+Plus', click: () => changeUiZoom(window, 10) },
            { label: labels.zoomOut, accelerator: 'CmdOrCtrl+-', click: () => changeUiZoom(window, -10) },
      { type: 'separator' },
      { label: labels.toggleFullscreen, role: 'togglefullscreen' },
        ] },
    ];
    if (process.platform === 'darwin') {
        template.unshift({ label: labels.application, submenu: [
            { label: labels.settings, accelerator: 'CmdOrCtrl+,', click: () => {
                window?.webContents.send(channels.requestSettings);
            } },
            { type: 'separator' },
            { label: labels.hide, role: 'hide' },
            { label: labels.quit, role: 'quit' },
        ] });
    }
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function canInvoke(event: IpcMainInvokeEvent): boolean {
    const frame = event.senderFrame;
    return !quitting && !!window && !window.isDestroyed() && !!frame &&
        event.sender === window.webContents && frame === event.sender.mainFrame && frame.url === entryUrl;
}

function sendResult(result: Reply): Reply {
    if (result.status === 'ok') {
        if (result.snapshot.locale !== language) installMenu(result.snapshot.locale);
        applyNativeScheme(result.snapshot.appearance);
        if (latestZoomPercent === undefined) {
            latestZoomPercent = result.snapshot.uiZoomPercent ?? 100;
            window?.webContents.setZoomFactor(latestZoomPercent / 100);
        }
        offlineMode = Boolean(result.snapshot.network?.offline);
        if (result.snapshot.network) {
            latestNetworkConfig = result.snapshot.network;
            syncBrowserProxy();
        } else {
            void browserHost?.setOffline(offlineMode);
        }
        if (result.snapshot.resilience) {
            resilience = result.snapshot.resilience;
            syncKeepAwake();
        }
    }
    return result;
}

function installIpc() {
    ipcMain.handle(channels.copyToClipboard, async (event, ...args: unknown[]) => {
        const input = z.tuple([clipboardText]).safeParse(args);
        if (!canInvoke(event) || !input.success) return false;
        try {
            await clipboard.writeText(input.data[0]);
            return true;
        } catch {
            return false;
        }
    });

    const editActionSchema = z.enum(['cut', 'copy', 'paste', 'selectAll']);
    ipcMain.handle(channels.editAction, (event, ...args: unknown[]) => {
        const input = z.tuple([editActionSchema]).safeParse(args);
        if (!canInvoke(event) || !input.success) return false;
        const action = input.data[0];
        if (action === 'cut') event.sender.cut();
        else if (action === 'copy') event.sender.copy();
        else if (action === 'paste') event.sender.paste();
        else event.sender.selectAll();
        return true;
    });

    ipcMain.handle(channels.setVisibleThreads, async (event, ...args: unknown[]) => {
        const input = z.tuple([visibleThreads]).safeParse(args);
        if (!canInvoke(event) || !input.success) return false;
        visibleThreadKeys = new Set(input.data[0].map(thread => `${thread.projectId}:${thread.sessionId}`));
        await Promise.all(input.data[0].map(thread => service.request({ type: 'markThreadRead', ...thread })));
        return true;
    });

    ipcMain.handle(channels.openExternalUrl, async (event, ...args: unknown[]) => {
        const input = z.tuple([externalUrl]).safeParse(args);
        if (!canInvoke(event) || !input.success) return false;
        try {
            const parsed = new URL(input.data[0]);
            if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
            if (process.env.XRATU_NO_OPEN_EXTERNAL === '1') return true;
            await shell.openExternal(parsed.toString());
            return true;
        } catch {
            return false;
        }
    });

  ipcMain.handle(channels.windowMinimize, (event, ...args: unknown[]) => {
    if (!canInvoke(event) || !noArgs.safeParse(args).success || !window) return false;
    // Wayland tiling WMs (Hyprland, Sway, River, Niri) do not support minimize
    // and calling window.minimize() freezes Chromium surface rendering until a workspace switch.
    if (!canMinimizeWindow()) return false;
    window.minimize();
    return true;
  });

  ipcMain.handle(channels.windowToggleMaximize, (event, ...args: unknown[]) => {
    if (!canInvoke(event) || !noArgs.safeParse(args).success || !window) return false;
    if (process.platform === 'linux' && isLinuxTilingDesktop(process.env)) {
      window.setFullScreen(!window.isFullScreen());
      broadcastWindowState(window);
      return true;
    }
    if (window.isFullScreen()) {
      window.setFullScreen(false);
    } else if (window.isMaximized()) {
      window.unmaximize();
    } else {
      window.maximize();
    }
    broadcastWindowState(window);
    return true;
  });

  ipcMain.handle(channels.windowToggleFullscreen, (event, ...args: unknown[]) => {
    if (!canInvoke(event) || !noArgs.safeParse(args).success || !window) return false;
    window.setFullScreen(!window.isFullScreen());
    broadcastWindowState(window);
    return true;
  });

  ipcMain.handle(channels.windowClose, (event, ...args: unknown[]) => {
    if (!canInvoke(event) || !noArgs.safeParse(args).success || !window) return false;
    window.close();
    return true;
  });

  ipcMain.handle(channels.windowGetState, (event, ...args: unknown[]) => {
    if (!canInvoke(event) || !noArgs.safeParse(args).success) {
      return { maximized: false, fullscreen: false, customControls: false, canMinimize: true };
    }
    return currentWindowState(window);
  });

    ipcMain.handle(channels.chooseWallpaper, async (event, ...args: unknown[]): Promise<BridgeReply> => {
        const owner = window;
        const generation = documentGeneration;
        if (!owner || !canInvoke(event) || !noArgs.safeParse(args).success) return invalid;
        if (folderDialogOpen) return { status: 'cancelled' };
        folderDialogOpen = true;
        try {
            const labels = strings[language];
            const choice = await dialog.showOpenDialog(owner, {
                title: labels.chooseWallpaperTitle,
                buttonLabel: labels.chooseWallpaperBtn,
                properties: ['openFile'],
                filters: [{ name: labels.imageFileType, extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
            });
            const [selectedFile] = choice.filePaths;
            if (generation !== documentGeneration || !canInvoke(event) || choice.canceled || !selectedFile) {
                return { status: 'cancelled' };
            }
            const bytes = await readFile(selectedFile);
            if (bytes.byteLength === 0 || bytes.byteLength > 12 * 1024 * 1024) {
                return { status: 'error', code: 'invalidImage' };
            }
            const ext = sniffWallpaperExt(bytes);
            if (!ext) return { status: 'error', code: 'invalidImage' };
            const userData = app.getPath('userData');
            await removeStoredWallpapers(userData);
            await writeFile(path.join(userData, `user-wallpaper.${ext}`), bytes);
            return { status: 'wallpaper', url: `xratu://app/user-wallpaper?v=${Date.now()}` };
        } catch {
            return { status: 'error', code: 'invalidImage' };
        } finally {
            folderDialogOpen = false;
        }
    });

    ipcMain.handle(channels.removeWallpaper, async (event, ...args: unknown[]): Promise<BridgeReply> => {
        if (!canInvoke(event) || !noArgs.safeParse(args).success) return invalid;
        await removeStoredWallpapers(app.getPath('userData'));
        return { status: 'wallpaper', url: null };
    });

    ipcMain.handle(channels.exportMarkdown, async (event, ...args: unknown[]): Promise<BridgeReply> => {
        const owner = window;
        const generation = documentGeneration;
        const input = z.tuple([
            z.string().trim().min(1).max(160).refine((v) => !/[\\/\0:]/.test(v)),
            z.string().max(4_000_000),
        ]).safeParse(args);
        if (!owner || !canInvoke(event) || !input.success) return invalid;
        if (folderDialogOpen) return { status: 'cancelled' };
        folderDialogOpen = true;
        try {
            const [defaultName, content] = input.data;
            const safeName = defaultName.endsWith('.md') ? defaultName : `${defaultName}.md`;
            const choice = await dialog.showSaveDialog(owner, {
                defaultPath: safeName,
                filters: [{ name: 'Markdown', extensions: ['md'] }, { name: strings[language].textFileType, extensions: ['txt'] }],
            });
            if (generation !== documentGeneration || !canInvoke(event) || choice.canceled || !choice.filePath) {
                return { status: 'cancelled' };
            }
            await writeFile(choice.filePath, content, 'utf8');
            return { status: 'exportedFile', filePath: choice.filePath };
        } catch {
            return { status: 'error', code: 'storageUnavailable' };
        } finally {
            folderDialogOpen = false;
        }
    });

    let installingHermes = false;
    let pendingHermesRetry: { home: string; action: 'install' | 'update' } | undefined;
    ipcMain.handle(channels.hermesPlugin, async (event, ...args: unknown[]) => {
        const input = z.tuple([hermesAction]).safeParse(args);
        if (!canInvoke(event) || !input.success || installingHermes) return 'none';
        const home = process.env.HERMES_HOME || path.join(app.getPath('home'), '.hermes');
        const dirs = [...(process.env.PATH ?? '').split(path.delimiter), path.join(app.getPath('home'), '.local', 'bin'),
            path.join(home, 'hermes-agent', 'venv', process.platform === 'win32' ? 'Scripts' : 'bin')];
        const binNames = process.platform === 'win32' ? ['hermes.exe', 'hermes.cmd'] : ['hermes'];
        const dir = dirs.find(d => path.isAbsolute(d) && binNames.some(name => existsSync(path.join(d, name))));
        if (!dir || !path.isAbsolute(home)) return 'none';
        try {
            const source = path.join(__dirname, 'integrations', 'hermes');
            const detected = hermesPluginAction(source, home);
            const canRetry = pendingHermesRetry?.home === home && canInstallHermesPlugin(source, home);
            const pending = canRetry ? pendingHermesRetry?.action : undefined;
            if (pendingHermesRetry?.home === home && !canRetry) pendingHermesRetry = undefined;
            const action = detected !== 'none' ? detected : pending ?? 'none';
            if (action === 'none' || input.data[0] !== action) return action;
            installingHermes = true;
            const result = await new Promise<'done' | 'failed'>(resolve => {
                execFile(process.execPath, [path.join(__dirname, 'xratu-cli.cjs'), 'integrations', 'hermes', 'install', '--home', home],
                    { cwd: app.getPath('home'), windowsHide: true, timeout: 90_000,
                        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PATH: [dir, process.env.PATH].filter(Boolean).join(path.delimiter) } },
                    error => resolve(error ? 'failed' : 'done'));
            });
            pendingHermesRetry = result === 'done' ? undefined : { home, action };
            return result;
        } catch { return input.data[0] === 'check' ? 'none' : 'failed'; }
        finally { installingHermes = false; }
    });

    ipcMain.handle(channels.read, async (event, ...args: unknown[]) => {
        if (!canInvoke(event) || !noArgs.safeParse(args).success) return invalid;
        return sendResult(await service.request({ type: 'read' }));
    });

    ipcMain.handle(channels.openScratch, async (event, ...args: unknown[]) => {
        if (!canInvoke(event) || !noArgs.safeParse(args).success) return invalid;
        return sendResult(await service.request({ type: 'openScratch' }));
    });

    ipcMain.handle(channels.select, async (event, ...args: unknown[]) => {
        const input = z.tuple([projectId]).safeParse(args);
        if (!canInvoke(event) || !input.success) return invalid;
        return sendResult(await service.request({ type: 'select', id: input.data[0] }));
    });

    ipcMain.handle(channels.removeProject, async (event, ...args: unknown[]) => {
        const input = z.tuple([removeProject]).safeParse(args);
        if (!canInvoke(event) || !input.success) return invalid;
        return sendResult(await service.request(input.data[0]));
    });

    ipcMain.handle(channels.setLocale, async (event, ...args: unknown[]) => {
        const input = z.tuple([locale]).safeParse(args);
        if (!canInvoke(event) || !input.success) return invalid;
        return sendResult(await service.request({ type: 'setLocale', locale: input.data[0] }));
    });

    ipcMain.handle(channels.setAppearance, async (event, ...args: unknown[]) => {
        const input = z.tuple([appearancePrefs]).safeParse(args);
        if (!canInvoke(event) || !input.success) return invalid;
        return sendResult(await service.request({ type: 'setAppearance', appearance: input.data[0] }));
    });

    ipcMain.handle(channels.browseFolders, async (event, ...args: unknown[]) => {
        const input = z.tuple([browseFolders]).safeParse(args);
        if (!canInvoke(event) || !input.success) return invalid;
        return service.request(input.data[0]);
    });

    for (const [channel, schema] of [
        [channels.updateProject, updateProject],
        [channels.listDirectory, listDirectory],
        [channels.readFileContent, readFileContent],
        [channels.listAttention, listAttention],
        [channels.listBackgroundJobs, listBackgroundJobs],
        [channels.killBackgroundJob, killBackgroundJob],
        [channels.inspectModels, inspectModels], [channels.saveModel, saveModel], [channels.saveProvider, saveProvider],
        [channels.saveConnection, saveConnectionCmd],
        [channels.deleteConnection, deleteConnectionCmd],
        [channels.setActiveConnection, setActiveConnectionCmd],
        [channels.setProjectModelOverride, setProjectModelOverrideCmd],
        [channels.discoverLocalRuntimes, discoverLocalRuntimesCmd],
        [channels.inspectConnectionModels, inspectConnectionModelsCmd],
        [channels.setModelPreferences, setModelPreferencesCmd],
        [channels.getNetworkState, getNetworkState],
        [channels.saveNetworkConfig, saveNetworkConfig],
        [channels.detectLocalProxies, detectLocalProxiesCmd],
        [channels.testNetworkRoute, testNetworkRoute],
        [channels.proxyGetStatus, proxyGetStatusCmd],
        [channels.proxyAddSubscription, proxyAddSubscriptionCmd],
        [channels.proxyRefreshSubscription, proxyRefreshSubscriptionCmd],
        [channels.proxyRemoveSubscription, proxyRemoveSubscriptionCmd],
        [channels.proxyToggleSubscription, proxyToggleSubscriptionCmd],
        [channels.proxySelectDefaultNode, proxySelectDefaultNodeCmd],
        [channels.proxyToggleNode, proxyToggleNodeCmd],
        [channels.proxyTestNodes, proxyTestNodesCmd],
        [channels.proxyFindWorkingNode, proxyFindWorkingNodeCmd],
        [channels.proxySetThreadRoute, proxySetThreadRouteCmd],
        [channels.proxySetSubsystemRoute, proxySetSubsystemRouteCmd],
        [channels.proxySetDownloadRoute, proxySetDownloadRouteCmd],
        [channels.proxyApplyPendingReload, proxyApplyPendingReloadCmd],
        [channels.proxyRestartCore, proxyRestartCoreCmd],
        [channels.proxyCommitExternalImport, proxyCommitExternalImportCmd],
        [channels.readThread, readThread], [channels.setComposerModel, setComposerModel],
        [channels.startTurn, startTurn], [channels.stopTurn, stopTurn],
        [channels.listThreads, listThreads], [channels.selectThread, selectThread], [channels.newThread, newThread],
        [channels.renameThread, renameThread], [channels.deleteThread, deleteThread], [channels.searchThreads, searchThreads],
        [channels.decideEdit, decideEdit], [channels.restoreEdit, restoreEdit],
        [channels.decideApproval, decideApproval], [channels.revokeSessionGrant, revokeSessionGrant],
        [channels.steerTurn, steerTurn], [channels.updateQueuedTurn, updateQueuedTurn],
        [channels.backgroundTerminal, backgroundTerminal], [channels.compactThread, compactThread],
        [channels.rewindThread, rewindThread],
        [channels.answerQuestion, answerQuestion],
        [channels.answerSecretRequest, answerSecretRequest],
        [channels.dismissPromptSuggestion, dismissPromptSuggestion],
        [channels.manageThreadGoal, manageThreadGoal],
        [channels.startCliReview, startCliReview],
        [channels.updateLiveSessionOptions, updateLiveSessionOptions],
        [channels.updateLimitRecovery, updateLimitRecovery],
        [channels.saveProjectScripts, saveProjectScriptsCmd],
        [channels.detectProjectScripts, detectProjectScriptsCmd],
        [channels.saveProjectApprovalRules, saveProjectApprovalRulesCmd],
        [channels.gitStatus, gitStatusCmd],
        [channels.gitBranches, gitBranchesCmd],
        [channels.gitCheckout, gitCheckoutCmd],
        [channels.gitDiff, gitDiffCmd],
        [channels.gitStage, gitStageCmd],
        [channels.gitCommit, gitCommitCmd],
        [channels.listWorktrees, listWorktreesCmd],
        [channels.createWorktree, createWorktreeCmd],
        [channels.removeWorktree, removeWorktreeCmd],
        [channels.terminalCreate, terminalCreateCmd],
        [channels.terminalWrite, terminalWriteCmd],
        [channels.terminalResize, terminalResizeCmd],
        [channels.terminalKill, terminalKillCmd],
        [channels.terminalList, terminalListCmd],
        [channels.searchProjectContent, searchProjectContentCmd],
        [channels.listMcpState, listMcpStateCmd],
        [channels.saveMcpServers, saveMcpServersCmd],
        [channels.restartMcpServer, restartMcpServerCmd],
        [channels.loadMcpMarketplace, loadMcpMarketplaceCmd],
        [channels.detectMcpInstall, detectMcpInstallCmd],
        [channels.listSkills, listSkillsCmd],
        [channels.toggleSkill, toggleSkillCmd],
        [channels.createSkill, createSkillCmd],
        [channels.readSkill, readSkillCmd],
        [channels.saveSkill, saveSkillCmd],
        [channels.deleteSkill, deleteSkillCmd],
        [channels.getInstructions, getInstructionsCmd],
        [channels.saveGlobalInstructions, saveGlobalInstructionsCmd],
        [channels.listHooks, listHooksCmd],
        [channels.saveHooks, saveHooksCmd],
        [channels.testHook, testHookCmd],
        [channels.setProjectTrust, setProjectTrustCmd],
        [channels.listSlashCommands, listSlashCommandsCmd],
        [channels.detectCliEngines, detectCliEnginesCmd],
        [channels.refreshCliQuota, refreshCliQuotaCmd],
        [channels.consumeCliResetCredit, consumeCliResetCreditCmd],
        [channels.installOpenCodeEngine, installOpenCodeEngineCmd],
        [channels.cancelOpenCodeInstall, cancelOpenCodeInstallCmd],
        [channels.installAntigravityEngine, installAntigravityEngineCmd],
        [channels.cancelAntigravityInstall, cancelAntigravityInstallCmd],
        [channels.removeAntigravityEngine, removeAntigravityEngineCmd],
        [channels.antigravityAuthStart, antigravityAuthStartCmd],
        [channels.antigravityAuthSubmit, antigravityAuthSubmitCmd],
        [channels.antigravityAuthCancel, antigravityAuthCancelCmd],
        [channels.antigravityAuthLogout, antigravityAuthLogoutCmd],
        [channels.antigravityAuthStatus, antigravityAuthStatusCmd],
        [channels.saveEngineConfig, saveEngineConfigCmd],
        [channels.listAgentProfiles, listAgentProfilesCmd],
        [channels.createAgentProfile, createAgentProfileCmd],
        [channels.readAgentProfile, readAgentProfileCmd],
        [channels.saveAgentProfile, saveAgentProfileCmd],
        [channels.deleteAgentProfile, deleteAgentProfileCmd],
        [channels.listChildSessions, listChildSessionsCmd],
        [channels.createChildSession, createChildSessionCmd],
        [channels.sendChildSession, sendChildSessionCmd],
        [channels.stopChildSession, stopChildSessionCmd],
        [channels.reportChildSession, reportChildSessionCmd],
        [channels.forkThread, forkThreadCmd],
        [channels.organizeThread, organizeThreadCmd],
        [channels.initGitProject, initGitProjectCmd],
        [channels.cloneGitProject, cloneGitProjectCmd],
        [channels.saveResilienceConfig, saveResilienceConfigCmd],
        [channels.saveDesktopPrefs, saveDesktopPrefsCmd],
        [channels.getUsageState, getUsageStateCmd],
        [channels.saveModelPricing, saveModelPricingCmd],
        [channels.removeModelPricing, removeModelPricingCmd],
        [channels.saveGatewayRate, saveGatewayRateCmd],
        [channels.clearUsageHistory, clearUsageHistoryCmd],
        [channels.listPullRequests, listPullRequestsCmd],
        [channels.linkPullRequest, linkPullRequestCmd],
        [channels.unlinkPullRequest, unlinkPullRequestCmd],
        [channels.refreshPullRequest, refreshPullRequestCmd],
        [channels.watchPullRequest, watchPullRequestCmd],
        [channels.listDownloads, listDownloadsCmd],
        [channels.startDownload, startDownloadCmd],
        [channels.downloadAction, downloadActionCmd],
        [channels.listRoutines, listRoutinesCmd],
        [channels.saveRoutine, saveRoutineCmd],
        [channels.deleteRoutine, deleteRoutineCmd],
        [channels.toggleRoutine, toggleRoutineCmd],
        [channels.runRoutineNow, runRoutineNowCmd],
        [channels.oauthGetState, oauthGetStateCmd],
        [channels.oauthSubmitManualCode, oauthSubmitManualCodeCmd],
        [channels.oauthCancelSignIn, oauthCancelSignInCmd],
        [channels.oauthSignOut, oauthSignOutCmd],
        [channels.getExternalApiState, getExternalApiStateCmd],
        [channels.saveExternalApiConfig, saveExternalApiConfigCmd],
        [channels.createApiToken, createApiTokenCmd],
        [channels.revokeApiToken, revokeApiTokenCmd],
        [channels.getAppUpdateState, getAppUpdateStateCmd],
        [channels.checkAppUpdates, checkAppUpdatesCmd],
        [channels.downloadAppUpdate, downloadAppUpdateCmd],
        [channels.pauseAppUpdate, pauseAppUpdateCmd],
        [channels.cancelAppUpdate, cancelAppUpdateCmd],
        [channels.listWorkspaceFiles, listWorkspaceFiles],
        [channels.listHistory, historyList], [channels.readHistory, historyRead],
    ] as const) {
        ipcMain.handle(channel, async (event, ...args: unknown[]) => {
            const input = z.tuple([schema]).safeParse(args);
            if (!canInvoke(event) || !input.success) return invalid;
            return sendResult(await service.request(input.data[0]));
        });
    }

    ipcMain.handle(channels.oauthStartSignIn, async (event, ...args: unknown[]): Promise<BridgeReply> => {
        const input = z.tuple([oauthStartSignInCmd]).safeParse(args);
        if (!canInvoke(event) || !input.success) return invalid;
        const reply = await service.request(input.data[0]);
        if (reply.status === 'oauthState' && reply.state.authorizeUrl && !process.env.XRATU_TEST_HEADLESS && process.env.XRATU_NO_OPEN_EXTERNAL !== '1') {
            try {
                const parsed = new URL(reply.state.authorizeUrl);
                if (parsed.protocol === 'https:') {
                    void shell.openExternal(parsed.toString()).catch(() => undefined);
                }
            } catch {
                // Ignore invalid URL
            }
        }
        return reply;
    });

    ipcMain.handle(channels.browserCommand, async (event, ...args: unknown[]): Promise<BridgeReply> => {
        const input = z.tuple([browserCommandCmd]).safeParse(args);
        if (!canInvoke(event) || !input.success) return invalid;
        return browserHost.execute(input.data[0], offlineMode);
    });

    ipcMain.handle(channels.installAppUpdate, async (event, ...args: unknown[]): Promise<BridgeReply> => {
        if (!canInvoke(event) || !noArgs.safeParse(args).success) return invalid;
        if (appUpdateInstallInFlight) {
            return {
                status: 'appUpdateState',
                state: {
                    currentVersion: XRATU_APP_VERSION,
                    phase: 'installing',
                    downloadedBytes: 0,
                },
            };
        }
        let releaseInstallGuard: (() => void) | undefined;
        appUpdateInstallInFlight = new Promise<void>((resolve) => {
            releaseInstallGuard = resolve;
        });
        try {
            const plan = await service.request({ type: 'prepareAppUpdateInstall' });
            if (plan.status !== 'appUpdateInstallPlan') return plan;

            const stagingDir = path.join(app.getPath('userData'), 'updates', 'staging');
            if (!isPathInsideDir(plan.filePath, stagingDir)) {
                return {
                    status: 'appUpdateState',
                    state: {
                        ...plan.state,
                        phase: 'error',
                        errorCode: 'installFailed',
                        error: 'Refused to execute installer outside update staging directory.',
                    },
                };
            }

            try {
                if (plan.installKind === 'nsis' && process.platform === 'win32' && plan.filePath.toLowerCase().endsWith('.exe')) {
                    const child = spawn(plan.filePath, [], {
                        detached: true,
                        stdio: 'ignore',
                        windowsHide: false,
                    });
                    child.on('error', (err) => {
                        console.error('[updater] Failed to launch Windows installer:', err.message);
                    });
                    child.unref();
                    setTimeout(() => app.quit(), 350);
                    return {
                        status: 'appUpdateInstallResult',
                        action: 'launchedInstaller',
                        state: { ...plan.state, phase: 'installing' },
                    };
                }

                if (plan.installKind === 'appimage' && process.platform === 'linux' && process.env.APPIMAGE) {
                    const targetAppImage = path.resolve(process.env.APPIMAGE.trim());
                    await swapAppImageAtomic(plan.filePath, targetAppImage);
                    pendingAppImageRelaunch = targetAppImage;
                    setTimeout(() => app.quit(), 250);
                    return {
                        status: 'appUpdateInstallResult',
                        action: 'relaunchedAppImage',
                        state: { ...plan.state, phase: 'installing' },
                    };
                }

                const openError = await shell.openPath(plan.filePath);
                if (openError) {
                    shell.showItemInFolder(plan.filePath);
                    return {
                        status: 'appUpdateInstallResult',
                        action: 'revealedFile',
                        state: plan.state,
                    };
                }
                return {
                    status: 'appUpdateInstallResult',
                    action: 'openedFile',
                    state: plan.state,
                };
            } catch (err) {
                return {
                    status: 'appUpdateState',
                    state: {
                        ...plan.state,
                        phase: 'error',
                        errorCode: 'installFailed',
                        error: (err instanceof Error ? err.message : String(err)).slice(0, 512),
                    },
                };
            }
        } finally {
            appUpdateInstallInFlight = null;
            releaseInstallGuard?.();
        }
    });

    ipcMain.handle(channels.proxyScanExternalClients, async (event, ...args: unknown[]): Promise<BridgeReply> => {
        const owner = window;
        const generation = documentGeneration;
        const choice = z.tuple([z.boolean()]).safeParse(args);
        if (!owner || !canInvoke(event) || !choice.success) return invalid;
        if (!choice.data[0]) return service.request({ type: 'proxyScanExternalClients' });
        if (folderDialogOpen) return { status: 'cancelled' };
        folderDialogOpen = true;
        try {
            const chosen = await dialog.showOpenDialog(owner, {
                title: strings[language].proxyImportClientFolder, properties: ['openDirectory'],
            });
            if (chosen.canceled || !chosen.filePaths[0] || generation !== documentGeneration || !canInvoke(event)) {
                return { status: 'cancelled' };
            }
            const request = proxyScanExternalClientsCmd.safeParse({ type: 'proxyScanExternalClients', clientFolder: chosen.filePaths[0] });
            if (!request.success) return invalid;
            const reply = await service.request(request.data);
            return generation === documentGeneration && canInvoke(event) ? reply : { status: 'cancelled' };
        } finally {
            folderDialogOpen = false;
        }
    });

    ipcMain.handle(channels.chooseHistory, async (event, ...args: unknown[]): Promise<BridgeReply> => {
        const owner = window;
        const generation = documentGeneration;
        const id = z.tuple([projectId]).safeParse(args);
        if (!owner || !canInvoke(event) || !id.success) return invalid;
        if (folderDialogOpen) return { status: 'cancelled' };
        folderDialogOpen = true;
        try {
            const labels = strings[language];
            const chosen = await dialog.showOpenDialog(owner, {
                title: labels.chooseHistoryFolder, buttonLabel: labels.previewHistory, properties: ['openDirectory'],
            });
            if (chosen.canceled || generation !== documentGeneration || !canInvoke(event)) return { status: 'cancelled' };
            const parsed = historyPreview.safeParse({ type: 'previewHistory', projectId: id.data[0], folder: chosen.filePaths[0] });
            if (!parsed.success) return invalid;
            importApproval = undefined;
            const reply = await service.request(parsed.data);
            if (generation !== documentGeneration || !canInvoke(event)) return { status: 'cancelled' };
            if (reply.status === 'historyPreview' && reply.counts.ready) {
                importApproval = { token: reply.token, projectId: id.data[0], generation };
            }
            return reply;
        } catch {
            return { status: 'error', code: 'invalidHistoryFolder' };
        } finally {
            folderDialogOpen = false;
        }
    });

    ipcMain.handle(channels.commitHistory, async (event, ...args: unknown[]): Promise<BridgeReply> => {
        const input = z.tuple([historyCommit]).safeParse(args);
        if (!canInvoke(event) || !input.success || !importApproval) return invalid;
        const [request] = input.data;
        if (importApproval.generation !== documentGeneration || importApproval.projectId !== request.projectId ||
            importApproval.token !== request.token) return invalid;
        importApproval = undefined;
        return service.request(request);
    });

    ipcMain.handle(channels.open, async (event, ...args: unknown[]): Promise<BridgeReply> => {
        const owner = window;
        const generation = documentGeneration;
        if (!owner || !canInvoke(event) || !noArgs.safeParse(args).success) return invalid;
        if (folderDialogOpen) return { status: 'cancelled' };

        folderDialogOpen = true;
        try {
            const selection = await service.request({ type: 'read' });
            if (generation !== documentGeneration || !canInvoke(event)) return { status: 'cancelled' };
            if (selection.status !== 'ok') return selection;
            const { projects, selectedFolderAvailable } = selection.snapshot;
            const labels = strings[language];
            const choice = await dialog.showOpenDialog(owner, {
                title: labels.chooseFolder,
                buttonLabel: labels.selectFolder,
                defaultPath: selectedFolderAvailable ? projects[0].path : app.getPath('home'),
                properties: ['openDirectory', 'createDirectory'],
            });
            const [selectedPath] = choice.filePaths;
            if (generation !== documentGeneration || !canInvoke(event) || choice.canceled || !selectedPath) {
                return { status: 'cancelled' };
            }
            const input = command.safeParse({ type: 'open', path: selectedPath });
            if (!input.success) return { status: 'error', code: 'folderUnavailable' };
            return sendResult(await service.request(input.data));
        } catch {
            return { status: 'error', code: 'folderUnavailable' };
        } finally {
            folderDialogOpen = false;
        }
    });
}

const WALLPAPER_MIME: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
};

function sniffWallpaperExt(bytes: Uint8Array): 'png' | 'jpg' | 'webp' | null {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
        return 'png';
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return 'jpg';
    }
    if (
        bytes.length >= 12
        && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
        && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
        return 'webp';
    }
    return null;
}

async function removeStoredWallpapers(userData: string): Promise<void> {
    try {
        const entries = await readdir(userData);
        await Promise.all(
            entries
                .filter((name) => /^user-wallpaper\.(png|jpg|jpeg|webp)$/i.test(name))
                .map((name) => unlink(path.join(userData, name)).catch(() => undefined)),
        );
    } catch {
        // Ignore missing userData directory.
    }
}

async function serveStoredWallpaper(userData: string): Promise<Response> {
    try {
        const entries = await readdir(userData);
        const match = entries.find((name) => /^user-wallpaper\.(png|jpg|jpeg|webp)$/i.test(name));
        if (!match) return new Response(null, { status: 404 });
        const ext = match.slice(match.lastIndexOf('.') + 1).toLowerCase();
        const bytes = await readFile(path.join(userData, match));
        return new Response(new Uint8Array(bytes), {
            status: 200,
            headers: {
                'Content-Type': WALLPAPER_MIME[ext] ?? 'application/octet-stream',
                'Cache-Control': 'no-store',
            },
        });
    } catch {
        return new Response(null, { status: 404 });
    }
}

const SANDBOX_RENDER_URL = 'xratu://sandbox/render.html';
const SANDBOX_RENDER_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";

const SANDBOX_RENDER_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style id="xratu-base">
:root { color-scheme: dark; }
html, body {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--foreground, #e6e8eb);
  font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
  font-size: 13.5px;
  line-height: 1.55;
  overflow-x: hidden;
  -webkit-font-smoothing: antialiased;
}
#xratu-root { padding: 0; }
#xratu-root > :first-child { margin-top: 0; }
#xratu-root > :last-child { margin-bottom: 0; }
*, *::before, *::after { box-sizing: border-box; }
a { color: var(--accent, #82dbc5); }
code, pre { font-family: var(--font-mono, ui-monospace, monospace); }
</style>
<style id="xratu-theme-vars"></style>
</head>
<body>
<div id="xratu-root"></div>
<script>
(function () {
  var root = document.getElementById('xratu-root');
  var lastHeight = 0;

  function applyTheme(theme) {
    if (!theme) return;
    if (theme.appearance === 'light' || theme.appearance === 'dark') {
      document.documentElement.style.colorScheme = theme.appearance;
      document.documentElement.dataset.appearance = theme.appearance;
    }
    var vars = theme.variables || (theme.styles && theme.styles.variables);
    if (vars && typeof vars === 'object') {
      for (var k in vars) {
        if (Object.prototype.hasOwnProperty.call(vars, k) && k.indexOf('--') === 0) {
          document.documentElement.style.setProperty(k, String(vars[k]));
        }
      }
    }
  }

  function postSize() {
    var h = Math.max(
      root ? Math.ceil(root.getBoundingClientRect().height) : 0,
      document.body ? document.body.scrollHeight : 0,
      24
    );
    if (h > 0 && h !== lastHeight) {
      lastHeight = h;
      window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: h } }, '*');
    }
  }

  function renderHtml(rawHtml) {
    var parser = new DOMParser();
    var doc = parser.parseFromString(String(rawHtml || ''), 'text/html');
    var prevStyles = document.head.querySelectorAll('style[data-xratu-user-style]');
    for (var p = 0; p < prevStyles.length; p++) prevStyles[p].remove();
    var styles = doc.querySelectorAll('style');
    for (var i = 0; i < styles.length; i++) {
      var st = document.createElement('style');
      st.setAttribute('data-xratu-user-style', '1');
      st.textContent = styles[i].textContent || '';
      document.head.appendChild(st);
      styles[i].remove();
    }
    root.innerHTML = '';
    var scripts = [];
    var bodyChildren = Array.prototype.slice.call(doc.body.childNodes);
    for (var j = 0; j < bodyChildren.length; j++) {
      var imported = document.importNode(bodyChildren[j], true);
      root.appendChild(imported);
    }
    var inlineScripts = root.querySelectorAll('script');
    for (var k = 0; k < inlineScripts.length; k++) {
      var oldScript = inlineScripts[k];
      if (oldScript.src) { oldScript.remove(); continue; }
      var fresh = document.createElement('script');
      fresh.textContent = oldScript.textContent || '';
      oldScript.replaceWith(fresh);
      scripts.push(fresh);
    }
    lastHeight = 0;
    postSize();
    requestAnimationFrame(postSize);
    setTimeout(postSize, 80);
  }

  document.addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    if (/^https?:\\/\\//i.test(href)) {
      ev.preventDefault();
      window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/open-link', params: { url: href } }, '*');
    }
  }, true);

  if (typeof ResizeObserver !== 'undefined') {
    var ro = new ResizeObserver(postSize);
    ro.observe(root);
    ro.observe(document.documentElement);
  }
  window.addEventListener('load', postSize);

  window.addEventListener('message', function (ev) {
    var data = ev.data;
    if (!data || data.jsonrpc !== '2.0') return;
    if (data.method === 'xratu/render' && data.params) {
      applyTheme(data.params.theme);
      renderHtml(data.params.html);
      return;
    }
    if (data.method === 'ui/notifications/host-context-changed' && data.params) {
      applyTheme({ appearance: data.params.theme, styles: data.params.styles });
      postSize();
    }
  });

  window.parent.postMessage({ jsonrpc: '2.0', method: 'xratu/ready', params: {} }, '*');
})();
</script>
</body>
</html>`;

function installProtocol() {
    const renderer = path.join(__dirname, '..', 'renderer');
    const userData = app.getPath('userData');
    protocol.handle('xratu', (request) => {
        const url = new URL(request.url);
        if (request.method !== 'GET') return new Response(null, { status: 404 });
        if (url.host === 'sandbox' && url.pathname === '/render.html') {
            return new Response(SANDBOX_RENDER_HTML, {
                status: 200,
                headers: {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Content-Security-Policy': SANDBOX_RENDER_CSP,
                    'Cache-Control': 'no-store',
                },
            });
        }
        if (url.host !== 'app') return new Response(null, { status: 404 });
        if (url.pathname === '/user-wallpaper') {
            return serveStoredWallpaper(userData);
        }
        const asset = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        if (asset !== 'index.html' && !/^assets\/[\w.-]+\.(css|js|png|jpg|jpeg|webp|svg|woff2)$/.test(asset)) {
            return new Response(null, { status: 404 });
        }
        return net.fetch(pathToFileURL(path.join(renderer, asset)).href);
    });
}

function createWindow() {
    const dark = nativeTheme.shouldUseDarkColors;
    const titleBarOptions = isHeadlessOzone()
        ? {}
        : process.platform === 'darwin'
            ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 14 } }
            : usesTitleBarOverlay()
                ? { titleBarStyle: 'hidden' as const, titleBarOverlay: titleBarOverlayOptions(dark) }
                : { frame: false };
    const current = new BrowserWindow({
        width: 1280,
        height: 820,
        minWidth: 380,
        minHeight: 460,
        autoHideMenuBar: true,
    resizable: true,
    minimizable: true,
    maximizable: true,
    fullscreenable: true,
        backgroundColor: dark ? '#131313' : '#e3e8f0',
        ...titleBarOptions,
        webPreferences: {
            preload: path.join(__dirname, 'preload.cjs'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webviewTag: false,
        },
    });
    if (process.platform !== 'darwin') {
        current.setMenuBarVisibility(false);
    }
    window = current;
    current.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    current.webContents.on('will-frame-navigate', (event) => {
        if (event.url !== SANDBOX_RENDER_URL) event.preventDefault();
    });
    current.webContents.on('will-attach-webview', (event) => event.preventDefault());
    current.webContents.on('did-start-navigation', (event) => {
        if (event.isMainFrame && !event.isSameDocument) {
            documentGeneration++;
            visibleThreadKeys.clear();
        }
    });
    current.webContents.on('did-finish-load', () => {
        if (latestZoomPercent !== undefined) current.webContents.setZoomFactor(latestZoomPercent / 100);
    });
  current.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && !input.isComposing && !input.alt &&
        ((input.control && !input.meta) || (process.platform === 'darwin' && input.meta && !input.control))) {
      const change = input.key === '+' || input.key === '=' || input.code === 'NumpadAdd' ? 10
        : input.key === '-' || input.code === 'NumpadSubtract' ? -10
        : !input.shift && (input.key === '0' || input.code === 'Digit0') ? 0
        : undefined;
      if (change !== undefined) {
        event.preventDefault();
        changeUiZoom(current, change);
        return;
      }
    }
    if (
      input.type === 'keyDown'
      && input.key === 'F11'
      && !input.control && !input.alt && !input.meta && !input.shift
    ) {
      event.preventDefault();
      current.setFullScreen(!current.isFullScreen());
      broadcastWindowState(current);
    }
  });
  current.on('maximize', () => broadcastWindowState(current));
  current.on('unmaximize', () => broadcastWindowState(current));
  current.on('enter-full-screen', () => broadcastWindowState(current));
  current.on('leave-full-screen', () => broadcastWindowState(current));
    current.on('closed', () => {
        if (window === current) window = undefined;
    });
    void current.loadURL(entryUrl);
}

const headlessApiOnly = apiOnly && app.commandLine.getSwitchValue('ozone-platform') === 'headless';
if (!headlessApiOnly && !app.requestSingleInstanceLock()) {
    app.quit();
} else {
    let openAfterStartup = false;
    if (!headlessApiOnly) {
        app.on('second-instance', (_event, argv) => {
            if (argv.includes('--api-only') || quitting) return;
            if (!app.isReady() || !service) {
                openAfterStartup = true;
                return;
            }
            if (!window) createWindow();
            if (window?.isMinimized()) window.restore();
            window?.focus();
        });
        app.on('activate', () => {
            if (app.isReady() && service && !window && !quitting) createWindow();
        });
    }
    app.on('window-all-closed', () => {
        if (!apiOnly && process.platform !== 'darwin') app.quit();
    });
    if (apiOnly) {
        process.on('SIGINT', () => app.quit());
        process.on('SIGTERM', () => app.quit());
    }
    app.on('before-quit', (event) => {
        if (!service || stopped) return;
        event.preventDefault();
        if (quitting) return;
        quitting = true;
        activeThreadRuns.clear();
        activeSubsessionThreads.clear();
        syncKeepAwake();
        void Promise.all([
            appUpdateInstallInFlight?.catch(() => undefined),
            browserHost?.shutdown().catch(() => undefined),
            service.close(),
        ]).finally(() => {
            stopped = true;
            app.quit();
        });
    });
    app.on('quit', () => {
        if (!pendingAppImageRelaunch) return;
        const execTarget = pendingAppImageRelaunch;
        pendingAppImageRelaunch = null;
        try {
            app.releaseSingleInstanceLock();
            const child = spawn(execTarget, [], {
                cwd: app.getPath('home'),
                env: buildCleanAppImageRelaunchEnv(process.env),
                detached: true,
                stdio: 'ignore',
            });
            child.on('error', (err) => {
                console.error('[updater] Failed to relaunch swapped AppImage:', err.message);
            });
            child.unref();
        } catch (err) {
            console.error('[updater] Failed to schedule AppImage relaunch:', err instanceof Error ? err.message : String(err));
        }
    });
    void app.whenReady().then(() => {
        if (app.isPackaged) {
            try {
                const override = process.env.XRATU_CLI_INSTALL_ROOT;
                const paths = override && path.isAbsolute(override)
                    ? { root: override, bin: path.join(override, 'bin', process.platform === 'win32' ? 'xratu.cmd' : 'xratu') }
                    : cliInstallPaths(app.getPath('home'));
                const result = refreshCliInstallation({
                    ...paths, source: __dirname, version: app.getVersion(),
                    runtime: { command: process.env.APPIMAGE || app.getPath('exe'), args: [], cwd: app.getPath('home') },
                });
                for (const warning of result.warnings) console.warn('[cli-update]', warning);
            } catch (error) {
                console.error('[cli-update] Could not refresh CLI:', error instanceof Error ? error.message : String(error));
            }
        }
        if (process.platform === 'darwin') {
            const home = app.getPath('home');
            const extra = [
                '/opt/homebrew/bin',
                '/opt/homebrew/sbin',
                '/usr/local/bin',
                path.join(home, '.local', 'bin'),
                path.join(home, '.opencode', 'bin'),
                path.join(home, '.cargo', 'bin'),
                path.join(home, '.npm-global', 'bin'),
            ];
            const current = (process.env.PATH ?? '').split(':').filter(Boolean);
            for (const dir of extra) {
                if (!current.includes(dir)) current.push(dir);
            }
            process.env.PATH = current.join(':');
        }
        nativeTheme.themeSource = 'dark';
        nativeTheme.on('updated', () => syncNativeWindowChrome());
        browserHost = new DesktopBrowserSessions((state, frame, scope, agentOpened) => {
            if (window && !window.isDestroyed()) {
                window.webContents.send(channels.serviceEvent, {
                    type: 'browserUpdated',
                    seq: ++mainEventSeq,
                    state,
                    ...(scope ? { scope } : {}),
                    ...(agentOpened ? { agentOpened } : {}),
                    ...(frame ? { frame } : {}),
                });
            }
        });
        const requestedLocale = locale.safeParse(app.commandLine.getSwitchValue('locale'));
        const startupLocale: Locale = requestedLocale.success ? requestedLocale.data : defaultLocale;
        service = new ProjectService(
            path.join(__dirname, 'service.cjs'),
            app.getPath('userData'),
            startupLocale,
            () => {
                if (apiOnly) { app.exit(1); return; }
                window?.webContents.send(channels.serviceLost);
            },
            (event) => {
                handleObservedServiceEvent(event);
                if (window && !window.isDestroyed()) {
                    window.webContents.send(channels.serviceEvent, event);
                }
            },
            (req) => browserHost.execute(req.command, req.offline || offlineMode, true),
            apiOnly,
            apiOnly ? externalApiConfigSchema.partial().parse(JSON.parse(app.commandLine.getSwitchValue('api-config') || '{}')) : undefined,
        );
        session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        session.defaultSession.setPermissionCheckHandler(() => false);
        session.defaultSession.on('will-download', (event) => event.preventDefault());
        installMenu(defaultLocale);
        installProtocol();
        installIpc();
        if (apiOnly) {
            void service.request({ type: 'getExternalApiState' }).then(reply => {
                if (reply.status !== 'externalApiState' || !reply.state.running) app.quit();
                else if (openAfterStartup && !window && !quitting) createWindow();
            });
        } else createWindow();
    });
}
