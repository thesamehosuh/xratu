import { AnimatePresence } from 'motion/react';
import {
    FolderGit2, Globe, PanelLeft, PanelRight, Terminal, WifiOff, X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import { createRoot } from 'react-dom/client';
import type { DesktopAppearance } from '../../desktop/shared/appearance';
import type { BridgeReply, ErrorCode, Locale, Snapshot, WorkspaceBridge } from '../../desktop/shared/contracts';
import type { BuiltInProxyStatus, ProxyRouteSpec } from '../../desktop/shared/network';
import type { DesktopChildSessionView, ThreadOrganizeAction } from '../../desktop/shared/orchestration-contracts';
import type { DesktopBackgroundJobView, PendingAttentionItem, ServiceEvent, ThreadSnapshot, ThreadSummary } from '../../desktop/shared/thread-contracts';
import type { ProjectScript, TerminalInfo } from '../../desktop/shared/workbench-contracts';
import type { AppUpdateState } from '../../desktop/shared/updater-contracts';
import { XRATU_APP_VERSION, XRATU_RELEASES_URL } from '../../desktop/shared/version';
import {
    defaultDesktopPrefs,
    type BrowserScope, type DesktopBrowserFrame, type DesktopBrowserState, type DesktopDownloadView, type DesktopPrefs, type DesktopPrView,
} from '../../desktop/shared/workflow-contracts';
import { defaultLocale, strings } from '../../desktop/shared/strings';
import { DesktopActivityIsland } from './DesktopActivityIsland';
import { DesktopAddProjectModal } from './DesktopAddProjectModal';
import { DesktopCommandPalette, type CommandPaletteMode } from './DesktopCommandPalette';
import { DesktopContextMenuProvider } from './DesktopContextMenu';
import { DesktopDetailPopup } from './DesktopDetailPopup';
import { DesktopDownloadsSurface } from './DesktopDownloadsSurface';
import { DesktopPullRequestsSurface } from './DesktopPullRequestsSurface';
import type { AgentSelectionRequest } from './DesktopSubsessionsSurface';
import { DesktopSettingsModal, type DesktopSettingsSection } from './DesktopSettingsModal';
import { DesktopSidebar } from './DesktopSidebar';
import { DesktopSurfacePanel, type SurfaceKind, type SurfaceTab } from './DesktopSurfacePanel';
import { DesktopTerminalDrawer, type TerminalDrawerHandle } from './DesktopTerminalDrawer';
import { DesktopThread, initialDraft, type DesktopSlashHostActions, type ProjectDraft, type RecoverableTurns, type ThreadActions } from './DesktopThread';
import { DesktopToast, type ToastItem } from './DesktopToast';
import { DesktopUsageSettings } from './DesktopUsageSettings';
import { DesktopWelcome } from './DesktopWelcome';
import { DesktopWorkspaceCard, type DesktopGitState } from './DesktopWorkspaceCard';
import { appearanceStyle, DEFAULT_APPEARANCE, type AppearancePrefs } from './appearance';
import { BackgroundTaskDetail } from './components/BackgroundTasksPanel';
import { OverlayScrollbarHost } from './components/OverlayScrollbarHost';
import { SidePanel } from './components/SidePanel';
import { WorkbenchToolbar } from './components/WorkbenchToolbar';
import { XratuMotionRoot } from './components/motion/primitives';
import { XratuLogo } from './components/XratuLogo';
import { getUnifiedTheme, normalizeWallpaperId, resolveWallpaperUrl, unifiedThemeStyle } from './desktopThemes';
import { normalizeSlashToken } from './slashCommands';
import { collectThreadEdits } from './desktopThreadModel';
import { setLocale, t } from './i18n';
import { matchesKeybinding, resolveKeybindings } from './keybindings';
import { collectSavedDrafts, promoteDesktopDraftMap, promoteLeftDraftEntries } from './composerDrafts';
import { setWebviewStateBackend } from './webviewState';
import './styles/theme.css';
import './styles/subpages.css';
import './styles/workSurface.css';
import './styles/conversation.css';
import './styles/backgroundTasks.css';
import './styles/agentObservation.css';
import '../../desktop/renderer/app.css';
import './styles/tailwind.css';

declare global {
    interface Window {
        workspace: WorkspaceBridge;
    }
}

type Action = 'read' | 'open' | 'select' | 'setLocale';
const defaultAppearance: DesktopAppearance = {
    ...DEFAULT_APPEARANCE,
    scheme: 'dark',
    font: 'interface',
    darkContrast: 95,
    lightContrast: 95,
};

const BOOT_THEME_KEY = 'xratu-desktop:boot-theme';
interface BootThemeCache {
    scheme: 'dark' | 'light';
    canvas?: string;
    accent?: string;
    ink?: string;
}

function readBootTheme(): BootThemeCache {
    try {
        const raw = window.localStorage.getItem(BOOT_THEME_KEY);
        if (raw) {
            const parsed = JSON.parse(raw) as Partial<BootThemeCache>;
            if (parsed.scheme === 'dark' || parsed.scheme === 'light') {
                return {
                    scheme: parsed.scheme,
                    canvas: typeof parsed.canvas === 'string' ? parsed.canvas : undefined,
                    accent: typeof parsed.accent === 'string' ? parsed.accent : undefined,
                    ink: typeof parsed.ink === 'string' ? parsed.ink : undefined,
                };
            }
        }
    } catch { /* ignore */ }
    const dark = typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
    return { scheme: dark ? 'dark' : 'light' };
}

function coerceDesktopAppearance(next: AppearancePrefs): DesktopAppearance {
    const scheme = next.scheme === 'light' || next.scheme === 'dark' || next.scheme === 'system' ? next.scheme : 'system';
    return { ...next, scheme };
}

type ThreadNotice = Pick<Extract<ServiceEvent, { type: 'threadNotice' }>, 'title' | 'kind'>;
type WorkbenchToast = ToastItem & { threadNotice?: ThreadNotice };

interface AgentOrigin {
    id: string;
    trigger?: HTMLButtonElement;
    offset?: number;
    returnTab?: string;
}

function positionAgentOrigin(origin: AgentOrigin, focus: boolean): boolean {
    const scope = document.querySelector(origin.returnTab ? '.desktop-conversation.is-sidechat' : '.desktop-center-pane');
    const trigger = origin.trigger?.isConnected ? origin.trigger
        : scope?.querySelector<HTMLButtonElement>(`[data-agent-id="${CSS.escape(origin.id)}"]`);
    const log = trigger?.closest('.messages');
    if (!trigger || !log || !trigger.getClientRects().length) return false;
    if (origin.offset !== undefined) {
        log.scrollTop += trigger.getBoundingClientRect().top - log.getBoundingClientRect().top - origin.offset;
    }
    if (focus) trigger.focus({ preventScroll: true });
    return true;
}

function App() {
    const [wide, setWide] = useState(() => window.matchMedia('(min-width: 860px)').matches);
    const [sidebarOpen, setSidebarOpen] = useState(() => window.matchMedia('(min-width: 860px)').matches);

    // T3 Code-style Right Surface Panel state: all tabs live strictly in this trailing panel.
    const [surfaceOpen, setSurfaceOpen] = useState(false);
    const [surfaceExpanded, setSurfaceExpanded] = useState(false);
    const [surfaceTabs, setSurfaceTabs] = useState<SurfaceTab[]>([]);
    const [activeSurfaceTabId, setActiveSurfaceTabId] = useState<string | null>(null);
    const [surfacePickerOpen, setSurfacePickerOpen] = useState(false);
    const [agentRequest, setAgentRequest] = useState<AgentSelectionRequest & AgentOrigin & {
        rootKey: string; ownerSessionId: string;
    }>();
    const selectedAgentByThread = useRef(new Map<string, string>());
    const childEventEpoch = useRef(new Map<string, number>());

    // Floating Workspace Context Card popover state (top-right icon #1) & reusable single-item detail popups.
    const [workspaceCardOpen, setWorkspaceCardOpen] = useState(false);
    const [detailPopup, setDetailPopup] = useState<{ kind: 'backgroundJob'; jobId: string } | null>(null);

    const [settingsState, setSettingsState] = useState<{ section: DesktopSettingsSection; projectId?: string; returnToComposer?: boolean; autoScanProxyClients?: boolean }>();
    const [usageOpen, setUsageOpen] = useState(false);
    const [downloadsOpen, setDownloadsOpen] = useState(false);
    const [appUpdateState, setAppUpdateState] = useState<AppUpdateState>({
        currentVersion: XRATU_APP_VERSION,
        phase: 'idle',
        downloadedBytes: 0,
    });
    const [focusedDownload, setFocusedDownload] = useState<string>();
    const [prModalState, setPrModalState] = useState<{ open: boolean; selectedUrl?: string | null }>({ open: false });
    const [addProjectOpen, setAddProjectOpen] = useState(false);
    const [toast, setToast] = useState<WorkbenchToast | null>(null);
    const [childSessionsByThread, setChildSessionsByThread] = useState<Record<string, DesktopChildSessionView[]>>({});
    const [browsers, setBrowsers] = useState<Record<string, {
        state: DesktopBrowserState;
        frame?: DesktopBrowserFrame;
        preview: boolean;
    }>>({});
    const updateBrowser = useCallback((key: string, state: DesktopBrowserState, frame?: DesktopBrowserFrame, agentOpened?: true) => {
        setBrowsers(previous => {
            const last = previous[key];
            return { ...previous, [key]: {
                state,
                frame: state.status === 'closed' ? undefined : frame ?? (last?.frame?.browserId === state.browserId ? last.frame : undefined),
                preview: state.status !== 'closed' && Boolean(agentOpened || last?.preview),
            } };
        });
    }, []);
    const [prViewByThread, setPrViewByThread] = useState<Record<string, DesktopPrView>>({});
    const [downloads, setDownloads] = useState<DesktopDownloadView[]>([]);
    const [attentionItems, setAttentionItems] = useState<PendingAttentionItem[]>([]);
    const [proxyStatus, setProxyStatus] = useState<BuiltInProxyStatus | null>(null);
    const [focusSession, setFocusSession] = useState(false);
    const [appearanceDraft, setAppearanceDraft] = useState<DesktopAppearance>();
    const [desktopPrefsDraft, setDesktopPrefsDraft] = useState<DesktopPrefs>();
    const [wallpaperNonce, setWallpaperNonce] = useState(0);
    const [appearanceError, setAppearanceError] = useState<ErrorCode>();
    const [snapshot, setSnapshot] = useState<Snapshot>();
    const [error, setError] = useState<ErrorCode>();
    const [backgroundJobs, setBackgroundJobs] = useState<DesktopBackgroundJobView[]>([]);
    const [threadChangeSeq, setThreadChangeSeq] = useState<Record<string, number>>({});
    const [serviceRecoverySeq, setServiceRecoverySeq] = useState(0);
    const [activeThread, setActiveThread] = useState<ThreadSnapshot>();
    const [threadBusy, setThreadBusy] = useState(false);
    const [gitStateByKey, setGitStateByKey] = useState<Record<string, DesktopGitState | undefined>>({});
    const [gitBranchByProject, setGitBranchByProject] = useState<Record<string, string>>({});
    const [gitRefreshSeq, setGitRefreshSeq] = useState(0);
    const [terminalOpen, setTerminalOpen] = useState(false);
    const [terminals, setTerminals] = useState<Array<{ info: TerminalInfo; output: string }>>([]);
    const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);
    const [paletteState, setPaletteState] = useState<{ open: boolean; mode: CommandPaletteMode }>({ open: false, mode: 'commands' });
    const [paletteThreads, setPaletteThreads] = useState<Record<string, ThreadSummary[]>>({});
    const [navHistory, setNavHistory] = useState<Array<{ projectId: string; sessionId?: string }>>([]);
    const [navIndex, setNavIndex] = useState(-1);
    const navJumpingRef = useRef(false);
    const terminalDrawerRef = useRef<TerminalDrawerHandle | null>(null);
    const pendingTermChunks = useRef(new Map<string, string>());
    const pendingTermExits = useRef(new Map<string, number | null>());
    const prEpochByThread = useRef(new Map<string, number>());
    const busy = useRef(false);
    const threadActionsRef = useRef<ThreadActions | null>(null);
    const threadCache = useRef(new Map<string, ThreadSnapshot>()).current;
    const scrollPositions = useRef(new Map<string, number>()).current;
    const recoverableTurns = useRef<RecoverableTurns>(new Map()).current;
    const legacySessions = useRef(new Map<string, string>()).current;
    const promotedSessions = useRef(new Set<string>()).current;
    const MAX_CACHED_THREADS = 80;
    const cacheThreadSnapshot = useCallback((next?: ThreadSnapshot) => {
        if (!next?.projectId) return;
        if (next.sessionId) {
            const exactKey = `${next.projectId}:${next.sessionId}`;
            threadCache.delete(exactKey);
            threadCache.set(exactKey, next);
        }
        const projectKey = `${next.projectId}:`;
        threadCache.delete(projectKey);
        threadCache.set(projectKey, next);
        while (threadCache.size > MAX_CACHED_THREADS) {
            const oldest = threadCache.keys().next().value;
            if (!oldest) break;
            threadCache.delete(oldest);
        }
    }, [threadCache]);
    const handleActiveThreadSnapshot = useCallback((next?: ThreadSnapshot) => {
        cacheThreadSnapshot(next);
        setActiveThread(next);
    }, [cacheThreadSnapshot]);
    const [drafts, setDrafts] = useState(() => new Map<string, ProjectDraft>());
    const [leftDraftEntries, setLeftDraftEntries] = useState<Array<{ key: string; projectId: string; sessionId?: string }>>([]);
    const promoteDraft = useCallback((fromKey: string, toSessionId: string, nextDraft?: ProjectDraft) => {
        const targetKey = legacySessions.get(fromKey) === toSessionId ? fromKey : toSessionId;
        if (!targetKey || targetKey === fromKey) return;
        promotedSessions.add(toSessionId);
        setDrafts((cur) => {
            if (nextDraft === undefined && !cur.has(fromKey)) return cur;
            return promoteDesktopDraftMap(cur, fromKey, targetKey, nextDraft);
        });
        setLeftDraftEntries((list) => {
            if (!list.some((item) => item.key === fromKey)) return list;
            return promoteLeftDraftEntries(list, fromKey, targetKey, toSessionId);
        });
    }, [legacySessions, promotedSessions]);
    const prevLocationRef = useRef<{ key: string; projectId: string; sessionId?: string } | null>(null);
    const [working, setWorking] = useState(true);

    const language = snapshot?.locale ?? defaultLocale;
    const labels = strings[language];
    const appearance = appearanceDraft ?? snapshot?.appearance ?? defaultAppearance;
    // Desktop runs in dark mode for now; appearance.scheme stays in the schema/config
    // so a dedicated light mode can be enabled here cleanly in the future.
    const resolvedScheme = ('dark' as 'dark' | 'light');
    const selected = snapshot?.projects[0];
    const offlineMode = Boolean(snapshot?.network?.offline);
    const desktopPrefs = desktopPrefsDraft ?? snapshot?.desktopPrefs ?? defaultDesktopPrefs;
    const notify = useCallback((
        message: string,
        tone: ToastItem['tone'] = 'calm',
        extra?: Pick<WorkbenchToast, 'detail' | 'actions' | 'actionLabel' | 'onAction' | 'threadNotice'>,
    ) => {
        if (!desktopPrefs.inAppToasts && tone !== 'error' && tone !== 'warning') return;
        setToast({ id: crypto.randomUUID(), message, tone, ...extra });
    }, [desktopPrefs.inAppToasts]);
    const localizedToast = useMemo(() => {
        const notice = toast?.threadNotice;
        if (!toast || !notice) return toast;
        const label = notice.kind === 'complete' ? labels.sidebarCompleted
            : notice.kind === 'approval' ? labels.sidebarNeedsApprovalNow : labels.sidebarNeedsInputNow;
        return {
            ...toast,
            message: `${label} · \u2068${notice.title || labels.conversation}\u2069`,
            actionLabel: labels.threadOpenConversation,
        };
    }, [labels, toast]);
    const dismissToast = useCallback((id: string) => {
        setToast((cur) => (cur?.id === id ? null : cur));
    }, []);
    const threadKey = selected?.sessionId && legacySessions.get(selected.id) !== selected.sessionId ? selected.sessionId : selected?.id ?? '';
    const missingSelected = !!selected && !snapshot?.selectedFolderAvailable;

    useEffect(() => {
        const currentSessionId = selected?.sessionId && legacySessions.get(selected.id) !== selected.sessionId
            ? selected.sessionId
            : undefined;
        const currentLoc = selected && threadKey
            ? { key: threadKey, projectId: selected.id, sessionId: currentSessionId }
            : null;
        const prev = prevLocationRef.current;
        if (prev && prev.key && prev.key !== currentLoc?.key) {
            const prevDraft = drafts.get(prev.key);
            const hasContent = Boolean(prevDraft && (prevDraft.prompt.trim().length > 0 || prevDraft.attachments.length > 0));
            if (hasContent) {
                setLeftDraftEntries((list) => (list.some((item) => item.key === prev.key) ? list : [prev, ...list]));
            }
        }
        prevLocationRef.current = currentLoc;
    }, [drafts, legacySessions, selected, threadKey]);

    const savedDrafts = useMemo(() => {
        const projectIds = new Set((snapshot?.projects ?? []).map((p) => p.id));
        const activeEntry = selected && threadKey
            ? {
                key: threadKey,
                projectId: selected.id,
                sessionId: selected.sessionId && legacySessions.get(selected.id) !== selected.sessionId
                    ? selected.sessionId
                    : undefined,
            }
            : null;
        return collectSavedDrafts({
            projectIds,
            drafts,
            leftDraftEntries,
            legacySessions,
            activeEntry,
        });
    }, [drafts, leftDraftEntries, legacySessions, selected, snapshot?.projects, threadKey]);

    useEffect(() => {
        const media = window.matchMedia('(min-width: 860px)');
        const onChange = () => {
            setWide(media.matches);
            setSidebarOpen(media.matches);
        };
        media.addEventListener('change', onChange);
        return () => media.removeEventListener('change', onChange);
    }, []);

    useLayoutEffect(() => {
        document.documentElement.lang = language;
        document.documentElement.dir = language === 'fa' ? 'rtl' : 'ltr';
        document.title = selected ? `${selected.name} - ${labels.application}` : labels.application;
    }, [language, labels.application, selected]);

    useLayoutEffect(() => {
        document.documentElement.dataset.colorScheme = resolvedScheme;
        document.body.classList.toggle('vscode-dark', resolvedScheme === 'dark');
        document.body.classList.toggle('vscode-light', resolvedScheme === 'light');
    }, [resolvedScheme]);

    const applySnapshot = useCallback((next: Snapshot) => {
        setLocale(next.locale);
        setSnapshot(next);
    }, []);

    const run = useCallback(async (_operation: Action, request: () => Promise<BridgeReply>) => {
        if (busy.current) return false;
        busy.current = true;
        setWorking(true);
        try {
            const response = await request();
            if (response.status === 'ok') {
                applySnapshot(response.snapshot);
                setError((previous) => {
                    if (previous === 'serviceUnavailable') setServiceRecoverySeq((seq) => seq + 1);
                    return undefined;
                });
                return true;
            }
            if (response.status === 'error') {
                setError(response.code);
                setToast({
                    id: crypto.randomUUID(),
                    message: response.detailKey === 'worktreeSetupFailed' ? [labels.worktreeSetupFailed, response.detail].filter(Boolean).join('\n') : labels[response.code],
                    tone: 'error',
                    ...(response.code === 'storageUnavailable' || response.code === 'serviceUnavailable'
                        ? { actionLabel: labels.tryAgain, onAction: () => void window.workspace.read().then((reply) => {
                            if (reply.status === 'ok') {
                                applySnapshot(reply.snapshot);
                                setError(undefined);
                                setToast(null);
                            }
                        }).catch(() => undefined) }
                        : {}),
                });
            }
        } catch {
            setError('serviceUnavailable');
            setToast({
                id: crypto.randomUUID(), message: labels.serviceUnavailable, tone: 'error',
                actionLabel: labels.tryAgain,
                onAction: () => void window.workspace.read().then((reply) => {
                    if (reply.status === 'ok') { applySnapshot(reply.snapshot); setError(undefined); setToast(null); }
                }).catch(() => undefined),
            });
        } finally {
            busy.current = false;
            setWorking(false);
        }
        return false;
    }, [applySnapshot, labels]);

    const markRecovered = useCallback(() => {
        setError((old) => old === 'serviceUnavailable' ? undefined : old);
    }, []);

    useEffect(() => {
        if (!focusSession || working) return;
        const modalOpen = Boolean(
            settingsState || paletteState.open || addProjectOpen || usageOpen || prModalState.open || downloadsOpen,
        );
        if (modalOpen) {
            setFocusSession(false);
            return;
        }
        const focusNow = () => {
            const el = threadActionsRef.current?.focusPrompt();
            if (el) {
                el.focus({ preventScroll: true });
                return true;
            }
            return false;
        };
        if (!focusNow()) {
            const raf = window.requestAnimationFrame(() => {
                focusNow();
            });
            setFocusSession(false);
            return () => window.cancelAnimationFrame(raf);
        }
        setFocusSession(false);
    }, [focusSession, working, settingsState, paletteState.open, addProjectOpen, usageOpen, prModalState.open, downloadsOpen]);

    const read = useCallback(() => {
        void run('read', () => window.workspace.read()).then((ok) => {
            if (!ok) return;
            void window.workspace.listBackgroundJobs().then((reply) => {
                if (reply.status === 'backgroundJobs') setBackgroundJobs(reply.jobs);
            }).catch(() => undefined);
            void window.workspace.listDownloads().then((reply) => {
                if (reply.status === 'downloads') setDownloads(reply.downloads);
            }).catch(() => undefined);
            void window.workspace.proxyGetStatus().then((reply) => {
                if (reply.status === 'proxyStatus') setProxyStatus(reply.proxy);
            }).catch(() => undefined);
        });
    }, [run]);

    const handleKillBackgroundJob = useCallback((jobId: string) => {
        void window.workspace.killBackgroundJob(jobId).then((reply) => {
            if (reply.status === 'backgroundJobs') setBackgroundJobs(reply.jobs);
        }).catch(() => undefined);
    }, []);
    const openChatDownloads = useCallback((id: string) => {
        setFocusedDownload(id);
        setDownloadsOpen(true);
    }, []);
    const closeDownloads = () => {
        setDownloadsOpen(false);
        setFocusedDownload(undefined);
    };
    const openChatBackgroundJob = useCallback((jobId: string) => setDetailPopup({ kind: 'backgroundJob', jobId }), []);

    const refreshGit = useCallback(() => {
        setGitRefreshSeq((seq) => seq + 1);
    }, []);

    const activeSessionId = selected?.sessionId
        ?? (activeThread?.projectId === selected?.id ? activeThread?.sessionId ?? undefined : undefined);
    const activeProjectId = selected?.id;
    const browserScope = useMemo<BrowserScope | undefined>(() => activeProjectId && activeSessionId
        ? { projectId: activeProjectId, sessionId: activeSessionId } : undefined, [activeProjectId, activeSessionId]);
    const activeChildKey = selected && activeSessionId ? `${selected.id}:${activeSessionId}` : '';
    const browser = browsers[activeChildKey];
    const hideBrowserPreview = useCallback(() => {
        setBrowsers(previous => {
            const current = previous[activeChildKey];
            return current ? { ...previous, [activeChildKey]: { ...current, preview: false } } : previous;
        });
    }, [activeChildKey]);
    const activeChildSessions = useMemo(
        () => (activeChildKey ? (childSessionsByThread[activeChildKey] ?? []) : []),
        [activeChildKey, childSessionsByThread],
    );
    const agentSelection = agentRequest?.rootKey === activeChildKey
        && (!agentRequest.returnTab || surfaceTabs.some(tab => tab.id === agentRequest.returnTab)) ? agentRequest : undefined;
    const agentsSessionId = agentSelection?.ownerSessionId ?? activeSessionId;
    const agentsKey = selected && agentsSessionId ? `${selected.id}:${agentsSessionId}` : '';
    const visibleSideChat = surfaceOpen ? surfaceTabs.find(tab => tab.kind === 'sidechat' && tab.id === activeSurfaceTabId) : undefined;
    const visibleThreadKey = JSON.stringify([
        ...(selected && activeSessionId ? [{ projectId: selected.id, sessionId: activeSessionId }] : []),
        ...(selected && visibleSideChat?.kind === 'sidechat' ? [{ projectId: selected.id, sessionId: visibleSideChat.sessionId }] : []),
    ]);
    const visibleThreadKeys = useRef(new Set<string>());
    useLayoutEffect(() => {
        const contexts: Array<{ projectId: string; sessionId: string }> = JSON.parse(visibleThreadKey);
        visibleThreadKeys.current = new Set(contexts.map(thread => `${thread.projectId}:${thread.sessionId}`));
        const publish = () => { void window.workspace.setVisibleThreads(document.hidden ? [] : contexts); };
        publish();
        window.addEventListener('focus', publish);
        document.addEventListener('visibilitychange', publish);
        return () => {
            window.removeEventListener('focus', publish);
            document.removeEventListener('visibilitychange', publish);
        };
    }, [visibleThreadKey]);
    const auxiliaryChildSessionId = visibleSideChat?.kind === 'sidechat' ? visibleSideChat.sessionId : agentsSessionId;
    const activePrView = activeChildKey ? (prViewByThread[activeChildKey] ?? null) : null;

    const childProjectId = selected?.id;
    useEffect(() => {
        if (!childProjectId || missingSelected) return;
        let current = true;
        for (const sessionId of new Set([activeSessionId, auxiliaryChildSessionId])) {
            if (!sessionId) continue;
            const key = `${childProjectId}:${sessionId}`;
            const epoch = childEventEpoch.current.get(key);
            void window.workspace.listChildSessions(childProjectId, sessionId).then(reply => {
                if (!current || reply.status !== 'childSessions' || epoch !== childEventEpoch.current.get(key)) return;
                setChildSessionsByThread(prev => ({ ...prev, [key]: reply.sessions }));
            }).catch(() => undefined);
        }
        return () => { current = false; };
    }, [activeSessionId, auxiliaryChildSessionId, childProjectId, missingSelected, serviceRecoverySeq]);

    useEffect(() => {
        if (!selected || !activeSessionId || missingSelected) return;
        let active = true;
        const key = `${selected.id}:${activeSessionId}`;
        const startEpoch = prEpochByThread.current.get(key) ?? 0;
        void window.workspace.listPullRequests(selected.id, activeSessionId).then((res) => {
            if (!active || res.status !== 'pullRequests' || (prEpochByThread.current.get(key) ?? 0) !== startEpoch) return;
            setPrViewByThread((prev) => ({ ...prev, [key]: res.view }));
        }).catch(() => undefined);
        return () => { active = false; };
    }, [selected, activeSessionId, missingSelected]);

    // Reset project-bound file tabs when switching to a different project.
    const prevProjectRef = useRef<string | undefined>(undefined);
    useEffect(() => {
        if (prevProjectRef.current && prevProjectRef.current !== selected?.id) {
            setSurfaceTabs((prev) => prev.filter((tab) => (
                tab.kind === 'diff'
                || tab.kind === 'files'
                || tab.kind === 'agents'
                || tab.kind === 'browser'
                || tab.kind === 'prs'
                || tab.kind === 'downloads'
            )));
            setWorkspaceCardOpen(false);
        }
        prevProjectRef.current = selected?.id;
    }, [selected?.id]);

    const activeGitStateKey = selected && !missingSelected ? `${selected.id}:${activeSessionId ?? ''}` : '';
    const gitState = activeGitStateKey ? gitStateByKey[activeGitStateKey] : undefined;

    // Fetch live Git status for the active project / thread worktree, cached by project+session
    // so switching threads never flashes another project's stale branch or drops the git row.
    useEffect(() => {
        if (!selected || missingSelected) return;
        const projId = selected.id;
        const sessId = activeSessionId;
        const stateKey = `${projId}:${sessId ?? ''}`;
        let active = true;
        void window.workspace.gitStatus(projId, sessId).then((res) => {
            if (!active) return;
            if (res.status === 'gitStatus') {
                const nextState: DesktopGitState = {
                    summary: res.summary,
                    cwd: res.cwd,
                    isWorktree: res.isWorktree,
                    worktreeBranch: res.worktreeBranch,
                    files: res.files,
                    totalAdded: res.totalAdded,
                    totalRemoved: res.totalRemoved,
                };
                setGitStateByKey((prev) => ({ ...prev, [stateKey]: nextState }));
                if (!res.isWorktree && res.summary.branch) {
                    setGitBranchByProject((prev) => (prev[projId] === res.summary.branch ? prev : { ...prev, [projId]: res.summary.branch! }));
                }
            } else {
                setGitStateByKey((prev) => (prev[stateKey] === undefined ? prev : { ...prev, [stateKey]: undefined }));
            }
        }).catch(() => {
            if (!active) return;
            setGitStateByKey((prev) => (prev[stateKey] === undefined ? prev : { ...prev, [stateKey]: undefined }));
        });
        return () => { active = false; };
    }, [selected?.id, missingSelected, activeSessionId, gitRefreshSeq, activeThread?.worktreePath]);

    const selectedProjectId = selected?.id;
    const selectedSession = selected?.sessionId;
    const navIndexRef = useRef(-1);
    navIndexRef.current = navIndex;

    // Record visited (projectId, sessionId) pairs for Back/Forward navigation history.
    useEffect(() => {
        if (!selectedProjectId) return;
        const entry = { projectId: selectedProjectId, sessionId: selectedSession };
        if (navJumpingRef.current) {
            navJumpingRef.current = false;
            return;
        }
        setNavHistory((prev) => {
            const idx = navIndexRef.current;
            const cur = prev[idx];
            if (cur && cur.projectId === entry.projectId && cur.sessionId === entry.sessionId) return prev;
            const sliced = idx >= 0 ? prev.slice(0, idx + 1) : [];
            const next = [...sliced, entry].slice(-40);
            setNavIndex(next.length - 1);
            return next;
        });
    }, [selectedProjectId, selectedSession]);

    // Load project threads when Command Palette opens.
    useEffect(() => {
        if (!paletteState.open || !snapshot?.projects.length) return;
        let active = true;
        void Promise.all(
            snapshot.projects.slice(0, 12).map(async (proj) => {
                const res = await window.workspace.listThreads(proj.id, 0).catch(() => undefined);
                return [proj.id, res?.status === 'threads' ? res.sessions : []] as const;
            }),
        ).then((pairs) => {
            if (!active) return;
            setPaletteThreads(Object.fromEntries(pairs));
        });
        return () => { active = false; };
    }, [paletteState.open, snapshot?.projects]);

    const handleCreateTerminal = useCallback(async (opts?: { title?: string; command?: string; proxyRoute?: ProxyRouteSpec }) => {
        if (!selected || missingSelected) return null;
        const res = await window.workspace.terminalCreate({
            projectId: selected.id,
            sessionId: activeSessionId,
            ...(opts?.title ? { title: opts.title } : {}),
            ...(opts?.command ? { command: opts.command } : {}),
            ...(opts?.proxyRoute ? { proxyRoute: opts.proxyRoute } : {}),
        }).catch(() => undefined);
        if (res?.status === 'terminalCreated') {
            const info = res.terminal;
            const early = pendingTermChunks.current.get(info.terminalId) ?? '';
            pendingTermChunks.current.delete(info.terminalId);
            const hasEarlyExit = pendingTermExits.current.has(info.terminalId);
            const earlyExitCode = pendingTermExits.current.get(info.terminalId) ?? null;
            pendingTermExits.current.delete(info.terminalId);
            const reconciledInfo = hasEarlyExit
                ? { ...info, running: false, exitCode: earlyExitCode }
                : info;
            const initialOutput = (info.scrollback ?? '') + early;
            setTerminals((prev) => [...prev, { info: reconciledInfo, output: initialOutput }]);
            setActiveTerminalId(info.terminalId);
            return info.terminalId;
        }
        return null;
    }, [selected, missingSelected, activeSessionId]);

    const handleToggleTerminal = useCallback(() => {
        const willOpen = !terminalOpen;
        setTerminalOpen(willOpen);
        if (willOpen && selected && !missingSelected && !terminals.some((t) => t.info.projectId === selected.id)) {
            void handleCreateTerminal();
        }
    }, [handleCreateTerminal, missingSelected, selected, terminalOpen, terminals]);

    const handleClearTerminal = useCallback((terminalId: string) => {
        setTerminals((prev) => prev.map((t) => (t.info.terminalId === terminalId ? { ...t, output: '' } : t)));
    }, []);

    const handleKillTerminal = useCallback(async (terminalId: string) => {
        const reply = await window.workspace.terminalKill(terminalId).catch(() => undefined);
        if (reply?.status === 'terminalAck' && reply.ok) {
            pendingTermChunks.current.delete(terminalId);
            pendingTermExits.current.delete(terminalId);
            setTerminals((prev) => {
                const remaining = prev.filter((t) => t.info.terminalId !== terminalId);
                setActiveTerminalId((cur) => (cur === terminalId ? (remaining[0]?.info.terminalId ?? null) : cur));
                return remaining;
            });
            return;
        }
        const message = reply?.status === 'error'
            ? (reply.detail ?? labels[reply.code])
            : labels.serviceUnavailable;
        notify(message, 'error');
    }, [labels, notify]);

    const handleRunScript = useCallback((script: ProjectScript) => {
        setTerminalOpen(true);
        void handleCreateTerminal({ title: script.name, command: script.command });
    }, [handleCreateTerminal]);

    const handleOpenSideChat = useCallback(async (parentSessionId: string | null, question?: string) => {
        if (!selected || missingSelected) return;
        const parentTitle = activeThread?.title || selected.name;
        const tabTitle = question
            ? question.replace(/\s+/g, ' ').trim().slice(0, 32)
            : labels.surfaceSideChat;
        const reply = await window.workspace.forkThread({
            projectId: selected.id,
            sessionId: parentSessionId ?? activeSessionId ?? null,
            sideChat: true,
            title: tabTitle,
        }).catch(() => undefined);
        if (reply?.status === 'sideChatForked') {
            const tabId: `sidechat:${string}` = `sidechat:${reply.sessionId}`;
            const nextTab: SurfaceTab = {
                id: tabId,
                kind: 'sidechat',
                sessionId: reply.sessionId,
                title: tabTitle,
                parentTitle,
                ...(question ? { initialPrompt: question } : {}),
            };
            setSurfaceOpen(true);
            setSurfacePickerOpen(false);
            setSurfaceTabs((prev) => [...prev.filter((t) => t.id !== tabId), nextTab]);
            setActiveSurfaceTabId(tabId);
        } else if (reply?.status === 'error') {
            notify(reply.detail ?? labels[reply.code], 'error');
        }
    }, [activeSessionId, activeThread?.title, labels, missingSelected, notify, selected]);

    // Dynamic Right Surface Panel tab helpers
    const openSurfaceTab = useCallback((kind: SurfaceKind) => {
        if (kind === 'sidechat') {
            void handleOpenSideChat(activeSessionId ?? null);
            return;
        }
        setSurfaceOpen(true);
        setSurfacePickerOpen(false);
        if (kind === 'agents') setAgentRequest(undefined);
        if (kind === 'terminal') {
            const nextIndex = surfaceTabs.filter((t) => t.kind === 'terminal').length + 1;
            const title = `${labels.terminal} ${nextIndex}`;
            void handleCreateTerminal({ title }).then((terminalId) => {
                if (!terminalId) return;
                const tab: SurfaceTab = { id: `terminal:${terminalId}`, kind: 'terminal', terminalId, title };
                setSurfaceTabs((prev) => [...prev, tab]);
                setActiveSurfaceTabId(tab.id);
            });
            return;
        }
        setSurfaceTabs((prev) => {
            if (prev.some((tab) => tab.id === kind)) return prev;
            const created: SurfaceTab = kind === 'files'
                ? { id: 'files', kind: 'files' }
                : kind === 'agents'
                    ? { id: 'agents', kind: 'agents' }
                    : kind === 'browser'
                        ? { id: 'browser', kind: 'browser' }
                        : kind === 'prs'
                            ? { id: 'prs', kind: 'prs' }
                            : kind === 'downloads'
                                ? { id: 'downloads', kind: 'downloads' }
                                : { id: 'diff', kind: 'diff' };
            return [...prev, created];
        });
        setActiveSurfaceTabId(kind);
    }, [activeSessionId, handleCreateTerminal, handleOpenSideChat, labels.terminal, surfaceTabs]);

    const observeAgent = useCallback((id: string, trigger?: HTMLButtonElement, sideChat?: { sessionId: string; id: string }) => {
        const ownerSessionId = sideChat?.sessionId ?? activeSessionId;
        if (!ownerSessionId) return;
        const log = trigger?.closest('.messages');
        const offset = trigger && log ? trigger.getBoundingClientRect().top - log.getBoundingClientRect().top : undefined;
        openSurfaceTab('agents');
        setAgentRequest({ rootKey: activeChildKey, ownerSessionId, id, trigger, offset, returnTab: sideChat?.id });
    }, [activeChildKey, activeSessionId, openSurfaceTab]);

    useLayoutEffect(() => {
        if (!wide || !surfaceOpen || activeSurfaceTabId !== 'agents' || !agentSelection || agentSelection.returnTab) return;
        const frame = window.requestAnimationFrame(() => positionAgentOrigin(agentSelection, false));
        return () => window.cancelAnimationFrame(frame);
    }, [activeSurfaceTabId, agentSelection, surfaceOpen, wide]);

    const returnFromAgents = useCallback(() => {
        if (agentSelection?.returnTab) setActiveSurfaceTabId(agentSelection.returnTab);
        else setSurfaceOpen(false);
        setAgentRequest(undefined);
        window.requestAnimationFrame(() => {
            if (!agentSelection || !positionAgentOrigin(agentSelection, true)) {
                threadActionsRef.current?.focusPrompt()?.focus({ preventScroll: true });
            }
        });
    }, [agentSelection]);

    const openFileTab = useCallback((filePath: string) => {
        const id: `file:${string}` = `file:${filePath}`;
        setSurfaceOpen(true);
        setSurfacePickerOpen(false);
        setSurfaceTabs((prev) => (
            prev.some((tab) => tab.id === id)
                ? prev
                : [...prev, { id, kind: 'file', filePath }]
        ));
        setActiveSurfaceTabId(id);
    }, []);

    const closeSurfaceTab = useCallback((id: string) => {
        if (id.startsWith('terminal:')) {
            void handleKillTerminal(id.slice('terminal:'.length));
        }
        setSurfaceTabs((prev) => {
            const idx = prev.findIndex((tab) => tab.id === id);
            if (idx === -1) return prev;
            const remaining = prev.filter((tab) => tab.id !== id);
            setActiveSurfaceTabId((cur) => {
                if (cur !== id) return cur;
                return remaining[Math.min(idx, remaining.length - 1)]?.id ?? null;
            });
            if (remaining.length === 0) setSurfacePickerOpen(true);
            return remaining;
        });
    }, [handleKillTerminal]);

    const handleToggleSurfacePanel = useCallback(() => {
        setSurfaceOpen((wasOpen) => {
            const next = !wasOpen;
            if (next && surfaceTabs.length === 0) {
                setSurfacePickerOpen(true);
            }
            return next;
        });
    }, [surfaceTabs.length]);

    const handleOpenDiffSurface = useCallback(() => {
        openSurfaceTab('diff');
    }, [openSurfaceTab]);

    const handleSendReviewComment = useCallback((comment: string) => {
        threadActionsRef.current?.appendReviewComment(comment);
        if (!wide) setSurfaceOpen(false);
    }, [wide]);

    const chooseLanguage = useCallback((next: Locale) => {
        setToast(null);
        void run('setLocale', () => window.workspace.setLocale(next));
    }, [run]);
    const openFolder = useCallback(() => void run('open', () => window.workspace.openFolder()), [run]);
    const openScratch = useCallback(() => {
        void run('open', () => window.workspace.openScratch()).then((ok) => {
            if (ok) {
                if (!wide) setSidebarOpen(false);
                setFocusSession(true);
            }
        });
    }, [run, wide]);

    const rememberLegacySession = useCallback((projectId: string, sessionId: string | null) => {
        const target = snapshot?.projects.find((entry) => entry.id === projectId);
        if (!target?.sessionId && sessionId && !legacySessions.has(projectId) && !promotedSessions.has(sessionId)) {
            legacySessions.set(projectId, sessionId);
        }
    }, [legacySessions, promotedSessions, snapshot?.projects]);

    const handleNewThread = useCallback(async (projectId: string) => {
        const changed = await run('select', async () => {
            const target = snapshot?.projects.find((entry) => entry.id === projectId);
            if (target && !target.sessionId && !legacySessions.has(projectId)) {
                const list = await window.workspace.listThreads(projectId, 0);
                if (list.status === 'threads') rememberLegacySession(projectId, list.selected);
            }
            const reply = await window.workspace.newThread(projectId);
            if (reply.status === 'ok') {
                const updated = reply.snapshot.projects.find((entry) => entry.id === projectId);
                rememberLegacySession(projectId, updated?.sessionId ?? null);
                if (updated?.sessionId) {
                    const pre = await window.workspace.readThread(projectId, updated.sessionId).catch(() => undefined);
                    if (pre?.status === 'thread') cacheThreadSnapshot(pre.thread);
                }
            }
            return reply;
        });
        if (changed) {
            if (!wide) setSidebarOpen(false);
            setFocusSession(true);
        }
    }, [cacheThreadSnapshot, legacySessions, rememberLegacySession, run, snapshot?.projects, wide]);

    const handleSelectThread = useCallback(async (projectId: string, sessionId: string) => {
        const changed = await run('select', async () => {
            const target = snapshot?.projects.find((entry) => entry.id === projectId);
            if (target && !target.sessionId && !legacySessions.has(projectId)) {
                const list = await window.workspace.listThreads(projectId, 0);
                if (list.status === 'threads') rememberLegacySession(projectId, list.selected);
            }
            const [reply, pre] = await Promise.all([
                window.workspace.selectThread(projectId, sessionId),
                window.workspace.readThread(projectId, sessionId).catch(() => undefined),
            ]);
            if (pre?.status === 'thread') {
                cacheThreadSnapshot(pre.thread);
            }
            if (reply.status === 'ok') {
                const updated = reply.snapshot.projects.find((entry) => entry.id === projectId);
                rememberLegacySession(projectId, updated?.sessionId ?? null);
            }
            return reply;
        });
        if (changed) {
            if (!wide) setSidebarOpen(false);
            setFocusSession(true);
        }
    }, [cacheThreadSnapshot, legacySessions, rememberLegacySession, run, snapshot?.projects, wide]);

    const handleRenameThread = useCallback(async (projectId: string, sessionId: string, title: string) => {
        const reply = await window.workspace.renameThread(projectId, sessionId, title).catch(() => undefined);
        if (reply?.status === 'thread') {
            setThreadChangeSeq((curr) => ({ ...curr, [projectId]: (curr[projectId] ?? 0) + 1 }));
            return true;
        }
        return false;
    }, []);

    const handleDeleteThread = useCallback(async (projectId: string, sessionId: string) => {
        const reply = await window.workspace.deleteThread(projectId, sessionId).catch(() => undefined);
        if (reply?.status === 'ok') {
            applySnapshot(reply.snapshot);
            setThreadChangeSeq((curr) => ({ ...curr, [projectId]: (curr[projectId] ?? 0) + 1 }));
            return true;
        }
        if (reply?.status === 'error') setError(reply.code);
        return false;
    }, [applySnapshot]);

    const handleForkThread = useCallback(async (projectId: string, sessionId: string, title?: string) => {
        const reply = await window.workspace.forkThread({ projectId, sessionId, ...(title ? { title } : {}) }).catch(() => undefined);
        if (reply?.status === 'ok') {
            applySnapshot(reply.snapshot);
            setThreadChangeSeq((curr) => ({ ...curr, [projectId]: (curr[projectId] ?? 0) + 1 }));
            if (!wide) setSidebarOpen(false);
            setFocusSession(true);
            return true;
        }
        if (reply?.status === 'error') setError(reply.code);
        return false;
    }, [applySnapshot, wide]);

    const handleOrganizeThread = useCallback(async (projectId: string, sessionId: string, action: ThreadOrganizeAction) => {
        const snoozedUntil = action === 'snooze' ? Date.now() + 60 * 60 * 1000 : undefined;
        const reply = await window.workspace.organizeThread({
            projectId,
            sessionId,
            action,
            ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
        }).catch(() => undefined);
        if (reply?.status === 'thread') {
            setThreadChangeSeq((curr) => ({ ...curr, [projectId]: (curr[projectId] ?? 0) + 1 }));
            return true;
        }
        if (reply?.status === 'error') setError(reply.code);
        return false;
    }, []);

    const handleSelectProject = useCallback((id: string) => {
        if (!wide) setSidebarOpen(false);
        void run('select', async () => {
            const reply = await window.workspace.selectProject(id);
            if (reply.status === 'ok') {
                const nextProj = reply.snapshot.projects[0];
                if (nextProj) {
                    const pre = await window.workspace.readThread(nextProj.id, nextProj.sessionId).catch(() => undefined);
                    if (pre?.status === 'thread') cacheThreadSnapshot(pre.thread);
                }
            }
            return reply;
        }).then((changed) => {
            if (changed) setFocusSession(true);
        });
    }, [cacheThreadSnapshot, run, wide]);

    const handleRemoveProject = useCallback((id: string) => {
        void run('select', () => window.workspace.removeProject(id));
    }, [run]);

    useEffect(() => {
        const offOpen = window.workspace.onOpenRequested(openFolder);
        const offSettings = window.workspace.onSettingsRequested(() => setSettingsState({ section: 'general' }));
        const offNew = window.workspace.onNewThreadRequested(() => {
            if (selected && !missingSelected) void handleNewThread(selected.id);
        });
        const offLost = window.workspace.onServiceLost(() => {
            setError('serviceUnavailable');
            setToast({
                id: crypto.randomUUID(),
                message: labels.serviceUnavailable,
                tone: 'error',
                actionLabel: labels.tryAgain,
                onAction: () => void window.workspace.read().then((reply) => {
                    if (reply.status === 'ok') {
                        applySnapshot(reply.snapshot);
                        setError(undefined);
                        setServiceRecoverySeq((seq) => seq + 1);
                        setToast(null);
                    }
                }).catch(() => undefined),
            });
        });
        void window.workspace.listAttention().then((res) => {
            if (res.status === 'attention') setAttentionItems(res.items);
        }).catch(() => undefined);
        const offEvent = window.workspace.onServiceEvent((event) => {
            if (event.type === 'threadsChanged') {
                setThreadChangeSeq((curr) => ({ ...curr, [event.projectId]: (curr[event.projectId] ?? 0) + 1 }));
                setGitRefreshSeq((seq) => seq + 1);
            } else if (event.type === 'threadNotice') {
                const openThread = () => { void handleSelectThread(event.projectId, event.sessionId); };
                if (event.activate) openThread();
                else if (visibleThreadKeys.current.has(`${event.projectId}:${event.sessionId}`)) return;
                else notify('', event.kind === 'complete' ? 'success' : 'calm', {
                    threadNotice: { kind: event.kind, title: event.title },
                    onAction: openThread,
                });
            } else if (event.type === 'backgroundJobsChanged') {
                setBackgroundJobs(event.jobs);
            } else if (event.type === 'childSessionsChanged') {
                const key = `${event.projectId}:${event.sessionId}`;
                childEventEpoch.current.set(key, (childEventEpoch.current.get(key) ?? 0) + 1);
                setChildSessionsByThread((prev) => ({ ...prev, [key]: event.sessions }));
            } else if (event.type === 'browserUpdated') {
                const key = event.scope ? `${event.scope.projectId}:${event.scope.sessionId}` : '';
                updateBrowser(key, event.state, event.frame, event.agentOpened);
            } else if (event.type === 'pullRequestsChanged') {
                const key = `${event.projectId}:${event.sessionId}`;
                prEpochByThread.current.set(key, (prEpochByThread.current.get(key) ?? 0) + 1);
                setPrViewByThread((prev) => ({ ...prev, [key]: event.view }));
            } else if (event.type === 'downloadsChanged') {
                setDownloads(event.downloads);
            } else if (event.type === 'attentionChanged') {
                setAttentionItems(event.items);
            } else if (event.type === 'proxyStateChanged') {
                setProxyStatus(event.status);
            } else if (event.type === 'appUpdateChanged') {
                setAppUpdateState(event.state);
            } else if (event.type === 'terminalData') {
                setTerminals((prev) => {
                    if (!prev.some((item) => item.info.terminalId === event.terminalId)) {
                        const existing = pendingTermChunks.current.get(event.terminalId) ?? '';
                        pendingTermChunks.current.set(event.terminalId, (existing + event.chunk).slice(-80_000));
                        return prev;
                    }
                    return prev.map((item) => {
                        if (item.info.terminalId !== event.terminalId) return item;
                        const combined = item.output + event.chunk;
                        return { ...item, output: combined.length > 80_000 ? combined.slice(-80_000) : combined };
                    });
                });
            } else if (event.type === 'terminalExit') {
                setTerminals((prev) => {
                    if (!prev.some((item) => item.info.terminalId === event.terminalId)) {
                        pendingTermExits.current.set(event.terminalId, event.code);
                        return prev;
                    }
                    return prev.map((item) => (
                        item.info.terminalId === event.terminalId
                            ? { ...item, info: { ...item.info, running: false, exitCode: event.code } }
                            : item
                    ));
                });
            } else if (event.type === 'snapshotChanged') {
                void window.workspace.read().then((res) => {
                    if (res.status === 'ok') applySnapshot(res.snapshot);
                }).catch(() => undefined);
            }
        });
        return () => {
            offOpen();
            offSettings();
            offNew();
            offLost();
            offEvent();
        };
    }, [applySnapshot, handleNewThread, handleSelectThread, labels, missingSelected, notify, openFolder, selected, updateBrowser]);

    useEffect(() => {
        read();
    }, [read]);

    // Auto-discover & connect running local runtimes (LM Studio, Ollama, llama.cpp, vLLM) once after boot.
    const localAutoDiscoveredRef = useRef(false);
    useEffect(() => {
        if (!snapshot || localAutoDiscoveredRef.current) return;
        localAutoDiscoveredRef.current = true;
        void window.workspace.discoverLocalRuntimes().catch(() => undefined);
    }, [snapshot]);

    const navigateHistory = useCallback((delta: -1 | 1) => {
        const nextIdx = navIndex + delta;
        const target = navHistory[nextIdx];
        if (!target) return;
        navJumpingRef.current = true;
        setNavIndex(nextIdx);
        if (target.sessionId) {
            void handleSelectThread(target.projectId, target.sessionId);
        } else {
            handleSelectProject(target.projectId);
        }
    }, [handleSelectProject, handleSelectThread, navHistory, navIndex]);

    const resolvedKeybindings = useMemo(
        () => resolveKeybindings(desktopPrefs.keybindings),
        [desktopPrefs.keybindings],
    );

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (matchesKeybinding(event, resolvedKeybindings.palette)) {
                event.preventDefault();
                setPaletteState((prev) => (prev.open && prev.mode === 'commands' ? { open: false, mode: 'commands' } : { open: true, mode: 'commands' }));
                return;
            }
            if (matchesKeybinding(event, resolvedKeybindings['go-file']) && selected && !missingSelected) {
                event.preventDefault();
                setPaletteState({ open: true, mode: 'files' });
                return;
            }
            if (matchesKeybinding(event, resolvedKeybindings['search-code']) && selected && !missingSelected) {
                event.preventDefault();
                setPaletteState({ open: true, mode: 'search' });
                return;
            }
            if (matchesKeybinding(event, resolvedKeybindings.terminal) && selected && !missingSelected) {
                event.preventDefault();
                handleToggleTerminal();
                return;
            }
            if (matchesKeybinding(event, resolvedKeybindings.diff) && selected && !missingSelected) {
                event.preventDefault();
                openSurfaceTab('diff');
                return;
            }
            if (matchesKeybinding(event, resolvedKeybindings['new-thread']) && selected && !missingSelected) {
                event.preventDefault();
                void handleNewThread(selected.id);
                return;
            }
            if (matchesKeybinding(event, resolvedKeybindings.settings)) {
                event.preventDefault();
                setSettingsState({ section: 'general' });
                return;
            }
            if (matchesKeybinding(event, resolvedKeybindings['nav-back'])) {
                event.preventDefault();
                navigateHistory(language === 'fa' ? 1 : -1);
                return;
            }
            if (matchesKeybinding(event, resolvedKeybindings['nav-fwd'])) {
                event.preventDefault();
                navigateHistory(language === 'fa' ? -1 : 1);
                return;
            }
            if (matchesKeybinding(event, resolvedKeybindings.sidebar)) {
                if (settingsState || paletteState.open) return;
                event.preventDefault();
                setSidebarOpen((open) => !open);
                return;
            }
            // Start typing directly into the composer when focus isn't already in an editable control or dialog.
            if (
                !event.defaultPrevented
                && !event.ctrlKey
                && !event.metaKey
                && !event.altKey
                && event.key.length === 1
                && selected
                && !missingSelected
                && !settingsState
                && !paletteState.open
                && !addProjectOpen
                && !usageOpen
                && !prModalState.open
                && !downloadsOpen
            ) {
                const activeEl = document.activeElement as HTMLElement | null;
                const tag = activeEl?.tagName;
                const inEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
                    || Boolean(activeEl?.isContentEditable)
                    || Boolean(activeEl?.closest('[role="dialog"], .xterm, .monaco-editor'));
                if (!inEditable) {
                    const promptEl = threadActionsRef.current?.focusPrompt();
                    if (promptEl && promptEl !== activeEl && !promptEl.disabled) {
                        promptEl.focus({ preventScroll: true });
                    }
                }
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [addProjectOpen, downloadsOpen, handleNewThread, handleToggleTerminal, language, missingSelected, navigateHistory, openSurfaceTab, paletteState.open, prModalState.open, resolvedKeybindings, selected, settingsState, usageOpen]);

    useEffect(() => {
        if (!appearanceDraft) return;
        let current = true;
        const timeout = window.setTimeout(() => {
            void window.workspace.setAppearance(appearanceDraft).then((reply) => {
                if (!current) return;
                if (reply.status === 'ok') {
                    setSnapshot((previous) => previous && { ...previous, appearance: reply.snapshot.appearance });
                    setAppearanceDraft((pending) => pending === appearanceDraft ? undefined : pending);
                } else if (reply.status === 'error') {
                    setAppearanceError(reply.code);
                }
            }).catch(() => { if (current) setAppearanceError('serviceUnavailable'); });
        }, 120);
        return () => {
            current = false;
            window.clearTimeout(timeout);
        };
    }, [appearanceDraft]);

    const changeAppearance = (next: AppearancePrefs) => {
        setAppearanceError(undefined);
        setAppearanceDraft(coerceDesktopAppearance(next));
    };

    const desktopPrefsRef = useRef(desktopPrefs);
    desktopPrefsRef.current = desktopPrefs;
    const desktopPrefsSaveSeq = useRef(0);

    const updateDesktopPrefs = useCallback(async (
        patch: Partial<DesktopPrefs>,
    ): Promise<{ ok: true } | { ok: false; error?: string; superseded?: boolean }> => {
        const baseWallpaper = normalizeWallpaperId(
            !desktopPrefsDraft && !snapshot?.desktopPrefs && patch.wallpaper === undefined
                ? defaultDesktopPrefs.wallpaper
                : desktopPrefsRef.current.wallpaper,
        );
        const next: DesktopPrefs = {
            ...desktopPrefsRef.current,
            wallpaper: baseWallpaper,
            ...patch,
            ...(patch.wallpaper !== undefined ? { wallpaper: normalizeWallpaperId(patch.wallpaper) } : {}),
        };
        desktopPrefsRef.current = next;
        const seq = ++desktopPrefsSaveSeq.current;
        setDesktopPrefsDraft(next);
        const reply = await window.workspace.saveDesktopPrefs(next).catch(() => undefined);
        if (seq !== desktopPrefsSaveSeq.current) return { ok: false, superseded: true };
        if (reply?.status === 'ok') {
            applySnapshot(reply.snapshot);
            setDesktopPrefsDraft(undefined);
            return { ok: true };
        }
        desktopPrefsRef.current = snapshot?.desktopPrefs ?? defaultDesktopPrefs;
        setDesktopPrefsDraft(undefined);
        return {
            ok: false,
            error: reply?.status === 'error' ? (reply.detail ?? labels[reply.code]) : labels.serviceUnavailable,
        };
    }, [applySnapshot, desktopPrefsDraft, labels, resolvedScheme, snapshot?.desktopPrefs]);

    const handleChooseWallpaper = useCallback(async () => {
        const reply = await window.workspace.chooseWallpaper().catch(() => undefined);
        if (reply?.status === 'wallpaper' && reply.url) {
            setWallpaperNonce((n) => n + 1);
            await updateDesktopPrefs({ wallpaper: 'custom' });
        }
    }, [updateDesktopPrefs]);

    const handleRemoveWallpaper = useCallback(async () => {
        await window.workspace.removeWallpaper().catch(() => undefined);
        setWallpaperNonce((n) => n + 1);
        await updateDesktopPrefs({ wallpaper: 'none' });
    }, [updateDesktopPrefs]);

    const changeDraft = useCallback((id: string, change: SetStateAction<ProjectDraft>) => {
        let emptied = false;
        setDrafts((current) => {
            const previous = current.get(id) ?? initialDraft;
            const next = typeof change === 'function' ? change(previous) : change;
            if (next === previous) return current;
            const updated = new Map(current);
            if (next.prompt || next.attachments.length) updated.set(id, next);
            else {
                updated.delete(id);
                emptied = true;
            }
            return updated;
        });
        if (emptied) {
            setLeftDraftEntries((list) => (list.some((item) => item.key === id) ? list.filter((item) => item.key !== id) : list));
        }
    }, []);

    const handleDoneFromComposer = useCallback(() => {
        if (settingsState?.returnToComposer) {
            setSettingsState(undefined);
            setFocusSession(true);
        }
    }, [settingsState?.returnToComposer]);

    const attachFileToDraft = useCallback((filePath: string) => {
        if (!threadKey) return;
        const currentDraft = drafts.get(threadKey) ?? initialDraft;
        if (currentDraft.attachments.some((item) => item.path === filePath)) {
            if (!wide) setSurfaceOpen(false);
            setFocusSession(true);
            return;
        }
        if (currentDraft.attachments.some((item) => !item.mimeType.startsWith('image/'))) {
            notify(
                language === 'fa'
                    ? 'در هر پیام حداکثر ۱ فایل متنی میشه پیوست کرد. اول فایل قبلی رو بردار.'
                    : 'Only 1 text file can be attached per message. Remove the current file first.',
                'warning',
            );
            return;
        }
        const name = filePath.split('/').at(-1) || filePath;
        changeDraft(threadKey, (prev) => {
            if (prev.attachments.some((item) => item.path === filePath)) return prev;
            if (prev.attachments.some((item) => !item.mimeType.startsWith('image/'))) return prev;
            return {
                ...prev,
                attachments: [
                    ...prev.attachments,
                    { id: crypto.randomUUID(), name, path: filePath, mimeType: 'text/plain', size: 0, dataBase64: '' },
                ],
            };
        });
        if (!wide) setSurfaceOpen(false);
        setFocusSession(true);
    }, [changeDraft, drafts, language, notify, threadKey, wide]);

    const handleBrowserUpdate = useCallback((nextState: DesktopBrowserState, nextFrame?: DesktopBrowserFrame) => {
        updateBrowser(activeChildKey, nextState, nextFrame);
    }, [activeChildKey, updateBrowser]);

    const handlePrViewChange = useCallback((nextView: DesktopPrView, targetProjectId?: string, targetSessionId?: string) => {
        const key = targetProjectId && targetSessionId ? `${targetProjectId}:${targetSessionId}` : activeChildKey;
        if (!key) return;
        prEpochByThread.current.set(key, (prEpochByThread.current.get(key) ?? 0) + 1);
        setPrViewByThread((prev) => ({ ...prev, [key]: nextView }));
    }, [activeChildKey]);

    const handleChildSessionsChange = useCallback((next: DesktopChildSessionView[]) => {
        if (!agentsKey) return;
        childEventEpoch.current.set(agentsKey, (childEventEpoch.current.get(agentsKey) ?? 0) + 1);
        setChildSessionsByThread(prev => {
            const merged = new Map((prev[agentsKey] ?? []).map(child => [child.id, child]));
            for (const child of next) {
                const current = merged.get(child.id);
                if (!current || child.revision > current.revision ||
                    (child.revision === current.revision && (child.displayRevision ?? 0) >= (current.displayRevision ?? 0))) {
                    merged.set(child.id, child);
                }
            }
            return { ...prev, [agentsKey]: [...merged.values()] };
        });
    }, [agentsKey]);

    const handlePromoteSideChat = useCallback(async (tabId: string, sideSessionId: string) => {
        if (!selected) return;
        await handleOrganizeThread(selected.id, sideSessionId, 'promote');
        closeSurfaceTab(tabId);
        await handleSelectThread(selected.id, sideSessionId);
        notify(labels.sideChatPromotedToast, 'success');
    }, [closeSurfaceTab, handleOrganizeThread, handleSelectThread, labels.sideChatPromotedToast, notify, selected]);

    const slashHost = useMemo<DesktopSlashHostActions>(() => ({
        onOpenSideChat: handleOpenSideChat,
        onNewThread: async () => {
            if (selected && !missingSelected) await handleNewThread(selected.id);
        },
        onForkThreadWithTitle: async (sessionId, title) => {
            if (!selected) return false;
            return handleForkThread(selected.id, sessionId, title);
        },
        onRenameThread: async (sessionId, title) => {
            if (!selected) return false;
            return handleRenameThread(selected.id, sessionId, title);
        },
        onOrganizeThread: async (sessionId, action) => {
            if (!selected) return false;
            return handleOrganizeThread(selected.id, sessionId, action);
        },
        onOpenSurface: (kind) => {
            if (kind === 'downloads') setDownloadsOpen(true);
            else if (kind === 'prs') setPrModalState({ open: true, selectedUrl: null });
            else openSurfaceTab(kind);
        },
        onToggleTerminal: (cmd) => {
            if (cmd) {
                setTerminalOpen(true);
                void handleCreateTerminal({ title: cmd.slice(0, 28), command: cmd });
            } else {
                handleToggleTerminal();
            }
        },
        onOpenBrowserUrl: (url) => {
            openSurfaceTab('browser');
            if (url) {
                const target = /^https?:\/\//i.test(url) ? url : `http://${url}`;
                void window.workspace.browserCommand({ action: 'navigate', url: target, scope: browserScope }).catch(() => undefined);
            }
        },
        onOpenUsage: () => setUsageOpen(true),
        onOpenPullRequests: (linkUrl) => {
            if (linkUrl && selected && activeSessionId) {
                void window.workspace.linkPullRequest(selected.id, activeSessionId, linkUrl, desktopPrefs.autoWatchPrs).then((res) => {
                    if (res.status === 'pullRequests') handlePrViewChange(res.view);
                    setPrModalState({ open: true, selectedUrl: linkUrl });
                }).catch(() => setPrModalState({ open: true, selectedUrl: null }));
            } else {
                setPrModalState({ open: true, selectedUrl: null });
            }
        },
        onCreateWorktree: async (branch) => {
            if (!selected || !activeSessionId) return;
            const res = await window.workspace.createWorktree({
                projectId: selected.id,
                sessionId: activeSessionId,
                ...(branch ? { branch } : {}),
            }).catch(() => undefined);
            if (res?.status === 'worktreeReady') {
                setThreadChangeSeq((curr) => ({ ...curr, [selected.id]: (curr[selected.id] ?? 0) + 1 }));
                refreshGit();
                notify(res.branch, 'success');
            } else if (res?.status === 'error') {
                notify(res.detailKey === 'worktreeSetupFailed' ? [labels.worktreeSetupFailed, res.detail].filter(Boolean).join('\n') : res.detail ?? labels[res.code], 'error');
            }
        },
        onOpenSettingsSection: (section) => setSettingsState({ section, returnToComposer: true }),
        onSwitchTheme: (rawArg) => {
            const norm = normalizeSlashToken(rawArg);
            if (norm === 'dark' || norm === 'تاریک' || norm === 'شب') {
                setAppearanceError(undefined);
                setAppearanceDraft(coerceDesktopAppearance({ ...appearance, scheme: 'dark' }));
                notify(labels.slashToastThemeUpdated, 'success');
                return true;
            }
            const presetAlias: Record<string, 'xratu' | 'sakura' | 'nordic' | 'violet' | 'amber'> = {
                xratu: 'xratu', obsidian: 'xratu', ابسیدین: 'xratu', خراتو: 'xratu',
                sakura: 'sakura', ساکورا: 'sakura',
                nordic: 'nordic', نوردیک: 'nordic',
                violet: 'violet', velvet: 'violet', بنفش: 'violet',
                amber: 'amber', کهربایی: 'amber',
            };
            const presetId = presetAlias[norm];
            if (!presetId) return false;
            const preset = getUnifiedTheme(presetId);
            setAppearanceError(undefined);
            setAppearanceDraft(coerceDesktopAppearance({
                ...appearance,
                scheme: 'dark',
                accent: preset.accent,
                customAccent: preset.customAccent,
            }));
            void updateDesktopPrefs({
                themePreset: preset.id,
                wallpaper: preset.wallpaper,
                wallpaperBlur: preset.wallpaperBlur,
                wallpaperOpacity: preset.wallpaperOpacity,
            });
            notify(labels.slashToastThemeUpdated, 'success');
            return true;
        },
        onSwitchLocale: (next) => {
            chooseLanguage(next ?? (language === 'fa' ? 'en' : 'fa'));
        },
        onToggleOffline: async (force) => {
            const cur = snapshot?.network ?? { proxyMode: 'auto' as const, proxyUrl: '', noProxy: '', offline: false };
            const nextOffline = force !== undefined ? force : !cur.offline;
            const res = await window.workspace.saveNetworkConfig({ ...cur, offline: nextOffline }).catch(() => undefined);
            if (res?.status === 'ok') {
                applySnapshot(res.snapshot);
                notify(labels.slashToastOfflineToggled, 'calm');
            }
        },
        onProxyCommand: async (rawArg) => {
            const norm = normalizeSlashToken(rawArg);
            if (!norm || norm === 'studio' || norm === 'settings' || norm === 'تنظیمات') {
                setSettingsState({ section: 'network', returnToComposer: true });
                return;
            }
            if ((norm === 'rotate' || norm === 'hunt' || norm === 'تعویض' || norm === 'تغییر') && selected && activeSessionId) {
                const res = await window.workspace.proxyFindWorkingNode({
                    target: 'general',
                    projectId: selected.id,
                    sessionId: activeSessionId,
                    bindToThread: true,
                }).catch(() => undefined);
                if (res?.status === 'proxyStatus') {
                    setProxyStatus(res.proxy);
                    notify(res.message ?? labels.slashToastProxyUpdated, 'success');
                }
                return;
            }
            const routeMap: Record<string, ProxyRouteSpec> = {
                auto: 'auto', خودکار: 'auto',
                direct: 'direct', مستقیم: 'direct',
                inherit: 'inherit', پیشفرض: 'inherit',
                fastest: 'fastest', سریعترین: 'fastest',
            };
            const route = routeMap[norm];
            if (route && selected && activeSessionId) {
                const res = await window.workspace.proxySetThreadRoute(selected.id, activeSessionId, route).catch(() => undefined);
                if (res?.status === 'thread') {
                    setActiveThread(res.thread);
                    notify(labels.slashToastProxyUpdated, 'success');
                }
                return;
            }
            setSettingsState({ section: 'network', returnToComposer: true });
        },
    }), [
        activeSessionId, appearance, applySnapshot, browserScope, chooseLanguage, desktopPrefs.autoWatchPrs,
        handleCreateTerminal, handleForkThread, handleNewThread, handleOpenSideChat, handleOrganizeThread,
        handlePrViewChange, handleRenameThread, handleToggleTerminal, labels, language, missingSelected,
        notify, openSurfaceTab, refreshGit, selected, snapshot?.network, updateDesktopPrefs,
    ]);

    useEffect(() => {
        if (paletteState.open || settingsState || addProjectOpen || usageOpen || downloadsOpen || prModalState.open) {
            setWorkspaceCardOpen(false);
        }
    }, [addProjectOpen, downloadsOpen, paletteState.open, prModalState.open, settingsState, usageOpen]);

    useEffect(() => {
        let cancelled = false;
        void window.workspace.getAppUpdateState().then((res) => {
            if (!cancelled && res.status === 'appUpdateState') setAppUpdateState(res.state);
        }).catch(() => undefined);
        const timer = window.setTimeout(() => {
            if (cancelled) return;
            void window.workspace.checkAppUpdates(false, true).then((res) => {
                if (!cancelled && res.status === 'appUpdateState') setAppUpdateState(res.state);
            }).catch(() => undefined);
        }, 5_000);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, []);

    const handleAppUpdateAction = useCallback(() => {
        const phase = appUpdateState.phase;
        if (phase === 'checking' || phase === 'verifying' || phase === 'installing') return;

        const canResumeFromError = phase === 'error'
            && appUpdateState.errorCode !== 'offline'
            && appUpdateState.errorCode !== 'untrustedUrl'
            && appUpdateState.errorCode !== 'invalidManifest'
            && appUpdateState.errorCode !== 'noPlatformAsset'
            && Boolean(appUpdateState.latestVersion && appUpdateState.assetFilename)
            && (appUpdateState.downloadedBytes > 0 || appUpdateState.errorCode === 'downloadFailed' || appUpdateState.errorCode === 'checksumMismatch');

        if (phase === 'available' || phase === 'paused' || canResumeFromError) {
            if (phase === 'available' && appUpdateState.errorCode === 'noPlatformAsset') {
                void window.workspace.openExternalUrl(appUpdateState.releaseUrl || XRATU_RELEASES_URL);
                return;
            }
            void window.workspace.downloadAppUpdate().then((res) => {
                if (res.status === 'appUpdateState') {
                    setAppUpdateState(res.state);
                    if (res.state.phase === 'error') {
                        const msg = res.state.errorCode === 'checksumMismatch'
                            ? labels.updatesChecksumError
                            : res.state.errorCode === 'offline'
                                ? labels.updatesOfflineError
                                : (res.state.error || labels.updatesStatusIdle);
                        notify(msg, res.state.errorCode === 'offline' ? 'warning' : 'error');
                    }
                }
            }).catch(() => undefined);
            return;
        }

        if (phase === 'downloading') {
            void window.workspace.pauseAppUpdate().then((res) => {
                if (res.status === 'appUpdateState') setAppUpdateState(res.state);
            }).catch(() => undefined);
            return;
        }

        if (phase === 'ready') {
            void window.workspace.installAppUpdate().then((res) => {
                if (res.status === 'appUpdateInstallResult') {
                    setAppUpdateState(res.state);
                    if (res.action === 'openedFile') notify(labels.updatesOpenedToast, 'success');
                    else if (res.action === 'revealedFile') notify(labels.updatesRevealedToast, 'calm');
                } else if (res.status === 'appUpdateState') {
                    setAppUpdateState(res.state);
                    if (res.state.phase === 'error') {
                        notify(res.state.error || labels.updatesStatusIdle, 'error');
                    }
                }
            }).catch(() => undefined);
            return;
        }

        void window.workspace.checkAppUpdates(true, false).then((res) => {
            if (res.status === 'appUpdateState') {
                setAppUpdateState(res.state);
                if (res.state.phase === 'up-to-date') {
                    notify(labels.updatesStatusUpToDate, 'calm');
                } else if (res.state.phase === 'error') {
                    const msg = res.state.errorCode === 'offline'
                        ? labels.updatesOfflineError
                        : (res.state.error || labels.updatesStatusIdle);
                    notify(msg, res.state.errorCode === 'offline' ? 'warning' : 'error');
                }
            }
        }).catch(() => undefined);
    }, [
        appUpdateState.assetFilename, appUpdateState.downloadedBytes, appUpdateState.errorCode,
        appUpdateState.latestVersion, appUpdateState.phase, appUpdateState.releaseUrl,
        labels.updatesChecksumError, labels.updatesOfflineError, labels.updatesOpenedToast,
        labels.updatesRevealedToast, labels.updatesStatusIdle, labels.updatesStatusUpToDate, notify,
    ]);

    const handleDiscardAppUpdate = useCallback(() => {
        void window.workspace.cancelAppUpdate().then((res) => {
            if (res.status === 'appUpdateState') setAppUpdateState(res.state);
        }).catch(() => undefined);
    }, []);

    const activeTitle = activeThread?.projectId === selected?.id ? activeThread?.title : null;
    const runningBackgroundCount = backgroundJobs.filter((job) => job.running).length;
    const threadEditCount = useMemo(() => collectThreadEdits(activeThread).length, [activeThread]);
    const hasWorkspaceSignals = Boolean((gitState?.files.length ?? 0) > 0 || runningBackgroundCount > 0 || gitState?.isWorktree);
    const browserPreview = browser?.preview && !(surfaceOpen && activeSurfaceTabId === 'browser') && (
            <div className="desktop-browser-mini" role="region" aria-label={labels.browserAgentPreview}>
                <div className="desktop-browser-mini-frame" onClick={() => {
                    hideBrowserPreview();
                    openSurfaceTab('browser');
                }}>
                    {browser.frame ? <img alt="" src={`data:${browser.frame.mime};base64,${browser.frame.dataBase64}`} />
                        : <span>{browser.state.error || labels.browserAgentPreview}</span>}
                </div>
                <div className="desktop-browser-mini-actions">
                    <button type="button" className="ghost-btn small" aria-label={labels.browserExpandPreview} title={labels.browserExpandPreview} onClick={() => {
                        hideBrowserPreview();
                        openSurfaceTab('browser');
                    }}>
                        <PanelRight size={13} aria-hidden="true" />
                    </button>
                    <button type="button" className="ghost-btn small" aria-label={labels.close} title={labels.close} onClick={hideBrowserPreview}>
                        <X size={13} aria-hidden="true" />
                    </button>
                </div>
                <span className="desktop-browser-mini-caption">
                    <Globe size={11} aria-hidden="true" />
                    <bdi dir="auto">{browser.state.title || labels.browserAgentPreview}</bdi>
                </span>
            </div>
    );
    const isOnboarding = !!snapshot && !snapshot.onboardingCompleted && !selected && !snapshot?.projects.length && !snapshot?.otherProjects?.length;
    const effectiveSidebarOpen = sidebarOpen && !isOnboarding;
    const showSidebarDock = wide && effectiveSidebarOpen;
    const showSurfaceSide = wide && surfaceOpen && !!selected && !missingSelected;
    const showSurfaceNarrow = !wide && surfaceOpen && !!selected && !missingSelected;
    const effectiveWallpaper = normalizeWallpaperId(
        desktopPrefsDraft?.wallpaper ?? snapshot?.desktopPrefs?.wallpaper ?? defaultDesktopPrefs.wallpaper,
    );
    const wallpaperUrl = resolveWallpaperUrl(effectiveWallpaper, wallpaperNonce);
    const rootStyle = useMemo(
        () => ({
            ...appearanceStyle(appearance),
            ...unifiedThemeStyle(
                desktopPrefs.themePreset,
                resolvedScheme,
                desktopPrefs.wallpaperBlur,
                desktopPrefs.wallpaperOpacity,
            ),
        }),
        [appearance, desktopPrefs.themePreset, desktopPrefs.wallpaperBlur, desktopPrefs.wallpaperOpacity, resolvedScheme],
    );

    // Mirror active theme variables onto :root so elements mounted directly on
    // document.body (custom window controls, portaled tooltips & lightboxes)
    // inherit the exact accent, ink, and canvas colors.
    useLayoutEffect(() => {
        const root = document.documentElement;
        root.dataset.colorScheme = resolvedScheme;
        const styleMap = rootStyle as Record<string, string | undefined>;
        const activeAccent = resolvedScheme === 'light'
            ? (styleMap['--appearance-accent-light'] ?? styleMap['--surface-accent'])
            : (styleMap['--appearance-accent-dark'] ?? styleMap['--surface-accent']);
        const activeAccentStrong = resolvedScheme === 'light'
            ? (styleMap['--appearance-accent-light'] ?? activeAccent)
            : (styleMap['--appearance-accent-strong'] ?? activeAccent);
        const mirroredEntries: Array<[string, string | undefined]> = [
            ['--surface-accent', activeAccent],
            ['--xratu-accent', activeAccent],
            ['--xratu-accent-strong', activeAccentStrong],
            ['--appearance-accent-dark', styleMap['--appearance-accent-dark']],
            ['--appearance-accent-light', styleMap['--appearance-accent-light']],
            ['--appearance-accent-strong', styleMap['--appearance-accent-strong']],
            ['--appearance-accent-ink', styleMap['--appearance-accent-ink']],
            ['--page-ink', styleMap['--page-ink']],
            ['--page-muted', styleMap['--page-muted']],
            ['--page-canvas', styleMap['--xratu-theme-canvas'] ?? styleMap['--page-canvas']],
            ['--page-surface', styleMap['--page-surface']],
            ['--page-line', styleMap['--page-line']],
            ['--desktop-floating', styleMap['--desktop-floating']],
        ];
        for (const [key, val] of mirroredEntries) {
            if (val) root.style.setProperty(key, val);
            else root.style.removeProperty(key);
        }
    }, [resolvedScheme, rootStyle]);

    // Persist boot theme cache off the synchronous paint path so color-wheel & slider drags stay smooth.
    useEffect(() => {
        if (!snapshot) return;
        const styleMap = rootStyle as Record<string, string | undefined>;
        const activeAccent = resolvedScheme === 'light'
            ? (styleMap['--appearance-accent-light'] ?? styleMap['--surface-accent'])
            : (styleMap['--appearance-accent-dark'] ?? styleMap['--surface-accent']);
        const timer = window.setTimeout(() => {
            try {
                window.localStorage.setItem(BOOT_THEME_KEY, JSON.stringify({
                    scheme: resolvedScheme,
                    canvas: styleMap['--xratu-theme-canvas'] ?? styleMap['--page-canvas'],
                    accent: activeAccent,
                    ink: styleMap['--page-ink'],
                } satisfies BootThemeCache));
            } catch { /* ignore */ }
        }, 250);
        return () => window.clearTimeout(timer);
    }, [resolvedScheme, rootStyle, snapshot]);

    // Codex-style centered loading splash while initial config/snapshot loads,
    // preventing any flash of default theme or onboarding screen on launch.
    if (!snapshot && !error) {
        const cached = readBootTheme();
        return (
            <div
                className="desktop-boot-splash"
                data-color-scheme={cached.scheme}
                style={{
                    ...(cached.canvas ? { ['--boot-canvas' as string]: cached.canvas } : {}),
                    ...(cached.accent ? { ['--boot-accent' as string]: cached.accent } : {}),
                    ...(cached.ink ? { ['--boot-ink' as string]: cached.ink } : {}),
                }}
                role="status"
                aria-label={labels.loading}
            >
                <div className="desktop-boot-splash-mark" aria-hidden="true">
                    <XratuLogo size={96} strokeWidth={56} />
                </div>
            </div>
        );
    }

    if (!snapshot && error) {
        return (
            <div className="desktop-welcome-empty" dir={language === 'fa' ? 'rtl' : 'ltr'}>
                <div className="xratu-recovery-card" role="alert">
                    <p>{labels[error]}</p>
                    <button type="button" className="settings-primary-action" disabled={working}
                        onClick={() => void run('read', () => window.workspace.read())}>{labels.tryAgain}</button>
                </div>
            </div>
        );
    }

    return (
        <XratuMotionRoot reduced={appearance.motion === 'reduced'}>
        <div
            className={`app workbench desktop-app${showSidebarDock ? ' navigation-open' : ''}${wide && !effectiveSidebarOpen && !isOnboarding ? ' rail-collapsed' : ''}${isOnboarding ? ' is-onboarding' : ''}${wallpaperUrl ? ' has-wallpaper' : ''}`}
            dir={language === 'fa' ? 'rtl' : 'ltr'}
            style={rootStyle}
            data-color-scheme={resolvedScheme}
            data-theme-preset={desktopPrefs.themePreset}
            data-has-wallpaper={wallpaperUrl ? 'true' : 'false'}
            data-contrast-dark={appearance.darkContrast}
            data-contrast-light={appearance.lightContrast}
            data-accent={appearance.accent}
            data-accent-saturation={appearance.saturation}
            data-density={appearance.density}
            data-motion={appearance.motion}
        >
        <DesktopContextMenuProvider language={language}>
            {wallpaperUrl && (
                <div className="desktop-wallpaper-layer" aria-hidden="true">
                    <img src={wallpaperUrl} alt="" className="desktop-wallpaper-img" draggable={false} />
                </div>
            )}

            {!isOnboarding && (
                <div className="desktop-brand-anchor">
                    <span className="desktop-brand-mark" aria-hidden="true">
                        <XratuLogo size={18} />
                    </span>
                    <button
                        type="button"
                        className="ghost-btn sidebar-toggle"
                        onClick={() => setSidebarOpen((open) => !open)}
                        aria-expanded={effectiveSidebarOpen}
                        aria-controls={effectiveSidebarOpen ? 'desktop-project-navigation' : undefined}
                        aria-label={t('surfaceToggleNavigation')}
                        title={t('surfaceToggleNavigation')}
                    >
                        <PanelLeft size={16} />
                    </button>
                </div>
            )}
            <DesktopSidebar
                open={effectiveSidebarOpen}
                wide={wide}
                projects={snapshot?.projects ?? []}
                selectedProject={selected}
                selectedFolderAvailable={!!snapshot?.selectedFolderAvailable}
                activeGitBranch={(gitState?.worktreeBranch || gitState?.summary.branch) ?? undefined}
                gitBranchByProject={gitBranchByProject}
                language={language}
                working={working}
                error={undefined}
                threadChangeSeq={threadChangeSeq}
                canGoBack={navIndex > 0}
                canGoForward={navIndex >= 0 && navIndex < navHistory.length - 1}
                onGoBack={() => navigateHistory(-1)}
                onGoForward={() => navigateHistory(1)}
                confirmDeleteThread={desktopPrefs.confirmDeleteThread}
                onOpenCommandPalette={() => setPaletteState({ open: true, mode: 'commands' })}
                onClose={() => setSidebarOpen(false)}
                onOpenFolder={openFolder}
                onOpenScratch={openScratch}
                onOpenAddProject={() => setAddProjectOpen(true)}
                onSelectProject={handleSelectProject}
                onProjectSettings={(projectId) => setSettingsState({ section: 'projects', projectId })}
                onRemoveProject={handleRemoveProject}
                onSelectThread={(projectId, sessionId) => void handleSelectThread(projectId, sessionId)}
                onNewThread={(projectId) => void handleNewThread(projectId)}
                onRenameThread={handleRenameThread}
                onDeleteThread={handleDeleteThread}
                onForkThread={handleForkThread}
                onOrganizeThread={handleOrganizeThread}
                onOpenSettings={() => {
                    if (!wide) setSidebarOpen(false);
                    setSettingsState({ section: 'general' });
                }}
                onOpenSettingsSection={(section) => {
                    if (!wide) setSidebarOpen(false);
                    setSettingsState({ section });
                }}
                onOpenUsage={() => {
                    if (!wide) setSidebarOpen(false);
                    setUsageOpen(true);
                }}
                onOpenPullRequests={() => {
                    if (!wide) setSidebarOpen(false);
                    setPrModalState({ open: true, selectedUrl: null });
                }}
                onOpenDownloads={() => {
                    if (!wide) setSidebarOpen(false);
                    setDownloadsOpen(true);
                }}
                onNotify={notify}
                onCheckUpdates={handleAppUpdateAction}
                onDiscardUpdate={handleDiscardAppUpdate}
                appUpdateState={appUpdateState}
                prCount={activePrView?.links.length ?? 0}
                downloadCount={downloads.length}
                activeDownloads={downloads.some((d) => d.status === 'downloading' || d.status === 'queued')}
                savedDrafts={savedDrafts}
                onRememberLegacySession={rememberLegacySession}
            />

            <main className="workbench-body desktop-main">
                <div className={`work-surface desktop-work-surface${showSurfaceSide ? ' has-sidebar' : ''}`}>
                    <div className={`desktop-thread-column${showSurfaceNarrow ? ' is-hidden' : ''}`}>
                        <div
                            className="desktop-header-wrap"
                            data-active-project={selected ? (selected.scratch ? labels.scratchProjectName : selected.name) : ''}
                            data-active-thread={activeTitle ?? ''}
                        >
                            <WorkbenchToolbar
                                product={undefined}
                                open={sidebarOpen}
                                hideToggle={true}
                                navigationLabel={t('surfaceToggleNavigation')}
                                onToggleNavigation={() => setSidebarOpen((open) => !open)}
                                heading={undefined}
                                actions={selected && !missingSelected ? (
                                    <div className="toolbar-group toolbar-tools desktop-header-trio">
                                        <button
                                            type="button"
                                            className={`ghost-btn desktop-ws-card-trigger${workspaceCardOpen ? ' active' : ''}`}
                                            aria-expanded={workspaceCardOpen}
                                            aria-label={labels.workspaceContext}
                                            title={labels.workspaceContext}
                                            onClick={() => setWorkspaceCardOpen((open) => !open)}
                                        >
                                            <FolderGit2 size={15} />
                                            {runningBackgroundCount > 0 ? (
                                                <span className="desktop-toolbar-badge" dir="ltr" aria-label={`${labels.backgroundCountLabel}: ${runningBackgroundCount}`}>
                                                    {runningBackgroundCount}
                                                </span>
                                            ) : hasWorkspaceSignals && !workspaceCardOpen ? (
                                                <span className="desktop-ws-indicator-dot" aria-hidden="true" />
                                            ) : null}
                                        </button>
                                        {!showSurfaceSide && (
                                            <>
                                                <button
                                                    type="button"
                                                    className={`ghost-btn${terminalOpen ? ' active' : ''}`}
                                                    aria-pressed={terminalOpen}
                                                    aria-label={labels.toggleTerminal}
                                                    title={`${labels.toggleTerminal} (Ctrl+\`)`}
                                                    onClick={handleToggleTerminal}
                                                >
                                                    <Terminal size={15} />
                                                </button>
                                                <button
                                                    type="button"
                                                    className={`ghost-btn desktop-inspector-toggle${surfaceOpen ? ' active' : ''}`}
                                                    aria-pressed={surfaceOpen}
                                                    aria-label={surfaceOpen ? labels.hideInspector : labels.showInspector}
                                                    title={surfaceOpen ? labels.hideInspector : labels.showInspector}
                                                    onClick={handleToggleSurfacePanel}
                                                >
                                                    <PanelRight size={15} />
                                                </button>
                                            </>
                                        )}
                                    </div>
                                ) : undefined}
                            />
                            {selected && !missingSelected && (
                                <DesktopWorkspaceCard
                                    open={workspaceCardOpen}
                                    project={selected}
                                    sessionId={activeSessionId}
                                    language={language}
                                    gitState={gitState}
                                    backgroundJobs={backgroundJobs}
                                    prView={activePrView}
                                    defaultAutoWatchPrs={desktopPrefs.autoWatchPrs}
                                    threadEditCount={threadEditCount}
                                    busy={threadBusy}
                                    onClose={() => setWorkspaceCardOpen(false)}
                                    onRefreshGit={refreshGit}
                                    onRunScript={handleRunScript}
                                    onOpenFiles={() => openSurfaceTab('files')}
                                    onOpenDiff={handleOpenDiffSurface}
                                    onOpenPullRequests={(selectedUrl) => setPrModalState({ open: true, selectedUrl: selectedUrl ?? null })}
                                    onPrViewChange={handlePrViewChange}
                                    onOpenBackgroundJob={(jobId) => setDetailPopup({ kind: 'backgroundJob', jobId })}
                                    onKillBackgroundJob={handleKillBackgroundJob}
                                    onSnapshotChange={applySnapshot}
                                    onWorktreeCreated={() => {
                                        setThreadChangeSeq((curr) => ({ ...curr, [selected.id]: (curr[selected.id] ?? 0) + 1 }));
                                        refreshGit();
                                    }}
                                />
                            )}
                        </div>

                        <DesktopActivityIsland
                            language={language}
                            attention={attentionItems}
                            activeProjectId={selected?.id}
                            activeSessionId={activeSessionId}
                            modalOpen={Boolean(settingsState || usageOpen || downloadsOpen || prModalState.open || addProjectOpen || detailPopup)}
                            downloads={downloads}
                            onOpenThread={(projectId, sessionId) => {
                                setSettingsState(undefined);
                                setUsageOpen(false);
                                setDownloadsOpen(false);
                                setPrModalState({ open: false });
                                void handleSelectThread(projectId, sessionId);
                            }}
                            onOpenDownloads={() => setDownloadsOpen(true)}
                            onResolvedNotice={(msg, tone) => notify(msg, tone)}
                        />

                        {offlineMode && (
                            <div className="desktop-status-bar is-offline" role="status">
                                <WifiOff size={14} aria-hidden="true" />
                                <span>{labels.networkOfflineBanner}</span>
                                <button
                                    type="button"
                                    className="settings-ghost-action"
                                    onClick={() => setSettingsState({ section: 'network' })}
                                >
                                    {labels.networkSettingsAction}
                                </button>
                            </div>
                        )}
                        {!selected || missingSelected ? (
                            <DesktopWelcome
                                language={language}
                                snapshot={snapshot}
                                proxyStatus={proxyStatus}
                                working={working}
                                missingProject={missingSelected && selected ? { id: selected.id, name: selected.name, path: selected.path } : undefined}
                                onOpenFolder={openFolder}
                                onOpenAddProject={() => setAddProjectOpen(true)}
                                onOpenScratch={openScratch}
                                onRemoveMissingProject={missingSelected && selected ? () => handleRemoveProject(selected.id) : undefined}
                                onSetLocale={chooseLanguage}
                                onOpenSettings={(section) => setSettingsState({ section })}
                                onSnapshotChange={applySnapshot}
                            />
                        ) : (
                            <div className="desktop-center-pane">
                                <DesktopThread
                                    threadKey={threadKey}
                                    project={selected}
                                    selectedSessionId={selected.sessionId}
                                    language={language}
                                    snapshot={snapshot}
                                    proxyStatus={proxyStatus}
                                    childSessions={activeChildSessions}
                                    browserPreview={browserPreview}
                                    downloads={downloads}
                                    backgroundJobs={backgroundJobs}
                                    onOpenDownloads={openChatDownloads}
                                    onOpenBackgroundJob={openChatBackgroundJob}
                                    gitState={gitState}
                                    terminals={terminals}
                                    typographyKey={JSON.stringify([language, appearance.textSize, appearance.width, appearance.font])}
                                    settingsOpen={!!settingsState}
                                    serviceRecoverySeq={serviceRecoverySeq}
                                    onSnapshotChange={applySnapshot}
                                    onOpenModelSettings={() => setSettingsState({ section: 'models', returnToComposer: true })}
                                    onOpenNetworkSettings={(opts) => setSettingsState({
                                        section: 'network',
                                        returnToComposer: true,
                                        ...(opts?.autoScanClients ? { autoScanProxyClients: true } : {}),
                                    })}
                                    onOpenChanges={handleOpenDiffSurface}
                                    onOpenAgents={observeAgent}
                                    onOpenFile={openFileTab}
                                    onForkThread={handleForkThread}
                                    onOpenForkSource={(projectId, sessionId) => void handleSelectThread(projectId, sessionId)}
                                    onRefreshGit={refreshGit}
                                    onThreadSnapshot={handleActiveThreadSnapshot}
                                    onBusyChange={setThreadBusy}
                                    actionsRef={threadActionsRef}
                                    draft={drafts.get(threadKey) ?? initialDraft}
                                    scrollPositions={scrollPositions}
                                    threadCache={threadCache}
                                    onCacheThreadSnapshot={cacheThreadSnapshot}
                                    onPromoteDraft={promoteDraft}
                                    recoverableTurns={recoverableTurns}
                                    onDraftChange={changeDraft}
                                    onRecovered={markRecovered}
                                    onNotify={notify}
                                    slashHost={slashHost}
                                />
                                <DesktopTerminalDrawer
                                    open={terminalOpen}
                                    projectId={selected.id}
                                    language={language}
                                    terminals={terminals}
                                    activeTerminalId={activeTerminalId}
                                    proxyStatus={proxyStatus}
                                    onSelectTerminal={setActiveTerminalId}
                                    onCreateTerminal={handleCreateTerminal}
                                    onClearTerminal={handleClearTerminal}
                                    onKillTerminal={handleKillTerminal}
                                    onClose={() => setTerminalOpen(false)}
                                    drawerRef={terminalDrawerRef}
                                />
                            </div>
                        )}
                    </div>

                    {selected && !missingSelected && (
                        <DesktopSurfacePanel
                            open={surfaceOpen}
                            wide={wide}
                            expanded={surfaceExpanded}
                            tabs={surfaceTabs}
                            activeTabId={activeSurfaceTabId}
                            pickerOpen={surfacePickerOpen}
                            projectId={selected.id}
                            sessionId={activeSessionId}
                            thread={activeThread?.projectId === selected.id ? activeThread : undefined}
                            gitState={gitState}
                            terminals={terminals}
                            childSessions={childSessionsByThread[agentsKey] ?? []}
                            agentsSessionId={agentsSessionId}
                            agentRequest={agentSelection}
                            selectedAgentByThread={selectedAgentByThread.current}
                            agentScrollPositions={scrollPositions}
                            projectPath={selected.path}
                            agentSendShortcut={desktopPrefs.sendShortcut}
                            onReturnFromAgents={returnFromAgents}
                            browserState={browser?.state ?? null}
                            browserFrame={browser?.frame ?? null}
                            browserScope={browserScope}
                            prView={activePrView}
                            downloads={downloads}
                            proxyStatus={proxyStatus}
                            terminalDrawerOpen={terminalOpen}
                            defaultDiffLayout={desktopPrefs.diffLayout}
                            defaultHideWhitespace={desktopPrefs.diffHideWhitespace}
                            defaultAutoWatchPrs={desktopPrefs.autoWatchPrs}
                            defaultBrowserViewport={desktopPrefs.browserDefaultViewport}
                            language={language}
                            busy={threadBusy}
                            onSelectTab={(id) => {
                                setSurfacePickerOpen(false);
                                setActiveSurfaceTabId(id);
                            }}
                            onCloseTab={closeSurfaceTab}
                            onOpenPicker={() => setSurfacePickerOpen((open) => !open)}
                            onPickSurface={openSurfaceTab}
                            onOpenFileTab={openFileTab}
                            onToggleExpand={() => setSurfaceExpanded((v) => !v)}
                            onToggleBottomTerminal={handleToggleTerminal}
                            onClose={() => setSurfaceOpen(false)}
                            onAttachFile={attachFileToDraft}
                            onRefreshGit={refreshGit}
                            onDecideEdit={(runId, editId, approve) =>
                                threadActionsRef.current?.decideEdit(runId, editId, approve) ?? Promise.resolve(false)}
                            onRestoreEdit={(runId, editId) =>
                                threadActionsRef.current?.restoreEdit(runId, editId) ?? Promise.resolve(false)}
                            onClearTerminal={handleClearTerminal}
                            onSendReviewComment={handleSendReviewComment}
                            onChildSessionsChange={handleChildSessionsChange}
                            onBrowserUpdate={handleBrowserUpdate}
                            onPrViewChange={handlePrViewChange}
                            onDownloadsChange={setDownloads}
                            renderSideChatTab={(tab) => (
                                <DesktopThread
                                    key={`sidechat:${tab.sessionId}`}
                                    threadKey={`sidechat:${tab.sessionId}`}
                                    project={selected}
                                    selectedSessionId={tab.sessionId}
                                    language={language}
                                    snapshot={snapshot}
                                    proxyStatus={proxyStatus}
                                    gitState={gitState}
                                    terminals={terminals}
                                    typographyKey={JSON.stringify([language, appearance.textSize, appearance.width, appearance.font])}
                                    settingsOpen={!!settingsState}
                                    serviceRecoverySeq={serviceRecoverySeq}
                                    onSnapshotChange={applySnapshot}
                                    onOpenModelSettings={() => setSettingsState({ section: 'models', returnToComposer: true })}
                                    onOpenNetworkSettings={(opts) => setSettingsState({
                                        section: 'network',
                                        returnToComposer: true,
                                        ...(opts?.autoScanClients ? { autoScanProxyClients: true } : {}),
                                    })}
                                    onOpenChanges={handleOpenDiffSurface}
                                    childSessions={childSessionsByThread[`${selected.id}:${tab.sessionId}`]}
                                    onOpenAgents={(id, trigger) => observeAgent(id, trigger, tab)}
                                    onOpenFile={openFileTab}
                                    onRefreshGit={refreshGit}
                                    downloads={downloads}
                                    backgroundJobs={backgroundJobs}
                                    onOpenDownloads={openChatDownloads}
                                    onOpenBackgroundJob={openChatBackgroundJob}
                                    draft={drafts.get(`sidechat:${tab.sessionId}`) ?? initialDraft}
                                    scrollPositions={scrollPositions}
                                    threadCache={threadCache}
                                    onCacheThreadSnapshot={cacheThreadSnapshot}
                                    onPromoteDraft={promoteDraft}
                                    recoverableTurns={recoverableTurns}
                                    onDraftChange={changeDraft}
                                    onRecovered={markRecovered}
                                    onNotify={notify}
                                    slashHost={slashHost}
                                    embeddedSideChat={{
                                        parentTitle: tab.parentTitle,
                                        initialPrompt: tab.initialPrompt,
                                        onInitialPromptSent: () => {
                                            setSurfaceTabs((prev) => prev.map((item) => (
                                                item.id === tab.id && item.kind === 'sidechat'
                                                    ? { ...item, initialPrompt: undefined }
                                                    : item
                                            )));
                                        },
                                        onPromote: () => void handlePromoteSideChat(tab.id, tab.sessionId),
                                    }}
                                />
                            )}
                        />
                    )}
                </div>
            </main>

            {(() => {
                const activeBgJob = detailPopup?.kind === 'backgroundJob'
                    ? backgroundJobs.find((job) => job.jobId === detailPopup.jobId)
                    : undefined;
                return (
                    <DesktopDetailPopup
                        open={!!activeBgJob}
                        title={labels.background}
                        subtitle={activeBgJob?.cwd || activeBgJob?.jobId}
                        icon={<Terminal size={15} />}
                        language={language}
                        onClose={() => setDetailPopup(null)}
                    >
                        {activeBgJob && (
                            <BackgroundTaskDetail
                                job={activeBgJob}
                                onStop={handleKillBackgroundJob}
                                onCopy={(text) => { void window.workspace.copyToClipboard(text); }}
                            />
                        )}
                    </DesktopDetailPopup>
                );
            })()}

            <DesktopCommandPalette
                open={paletteState.open}
                mode={paletteState.mode}
                language={language}
                projects={snapshot?.projects ?? []}
                selectedProject={selected && !missingSelected ? selected : undefined}
                activeSessionId={activeSessionId}
                threadsByProject={paletteThreads}
                keybindings={desktopPrefs.keybindings}
                onModeChange={(next) => setPaletteState({ open: true, mode: next })}
                onClose={() => setPaletteState((prev) => ({ ...prev, open: false }))}
                onNewThread={() => { if (selected) void handleNewThread(selected.id); }}
                onForkThread={() => { if (selected && activeSessionId) void handleForkThread(selected.id, activeSessionId); }}
                onOpenFolder={openFolder}
                onOpenAddProject={() => setAddProjectOpen(true)}
                onSelectProject={handleSelectProject}
                onSelectThread={(projectId, sessionId) => void handleSelectThread(projectId, sessionId)}
                onOpenFile={openFileTab}
                onAttachFile={attachFileToDraft}
                onToggleTerminal={handleToggleTerminal}
                onOpenSurfaceTab={(kind) => {
                    if (kind === 'downloads') setDownloadsOpen(true);
                    else if (kind === 'prs') setPrModalState({ open: true, selectedUrl: null });
                    else openSurfaceTab(kind);
                }}
                onOpenBackground={() => {
                    const target = backgroundJobs.find((job) => job.running) ?? backgroundJobs[0];
                    if (target) setDetailPopup({ kind: 'backgroundJob', jobId: target.jobId });
                    else setWorkspaceCardOpen(true);
                }}
                onCreateWorktree={() => {
                    if (!selected || !activeSessionId) return;
                    void window.workspace.createWorktree({ projectId: selected.id, sessionId: activeSessionId }).then((res) => {
                        if (res.status === 'worktreeReady') {
                            setThreadChangeSeq((curr) => ({ ...curr, [selected.id]: (curr[selected.id] ?? 0) + 1 }));
                            refreshGit();
                        } else if (res.status === 'error') {
                            notify(res.detailKey === 'worktreeSetupFailed' ? [labels.worktreeSetupFailed, res.detail].filter(Boolean).join('\n') : res.detail ?? labels[res.code], 'error');
                        }
                    }).catch(() => notify(labels.serviceUnavailable, 'error'));
                }}
                onRunScript={handleRunScript}
                onCompact={() => { void threadActionsRef.current?.compact(); }}
                onOpenSettings={() => setSettingsState({ section: 'general' })}
                onOpenEnginesSettings={() => setSettingsState({ section: 'engines' })}
                onOpenUsageSettings={() => setUsageOpen(true)}
                onOpenRoutinesSettings={() => setSettingsState({ section: 'routines' })}
                onSwitchScheme={(scheme) => changeAppearance({ ...appearance, scheme })}
                onSwitchLocale={chooseLanguage}
            />

            <DesktopAddProjectModal
                open={addProjectOpen}
                language={language}
                onClose={() => setAddProjectOpen(false)}
                onOpenLocalFolder={openFolder}
                onOpenScratch={openScratch}
                onSnapshotChange={applySnapshot}
            />

            <AnimatePresence>
                {usageOpen && (
                    <SidePanel key="usage-modal" label={labels.settingsUsage} className="connection-drawer compact-dialog desktop-utility-modal" onClose={() => setUsageOpen(false)}>
                        <div className="desktop-utility-modal-shell">
                            <header className="desktop-utility-modal-head">
                                <h2>{labels.settingsUsage}</h2>
                                <button type="button" className="ghost-btn small" aria-label={labels.close} onClick={() => setUsageOpen(false)}>
                                    <X size={16} />
                                </button>
                            </header>
                            <div className="desktop-utility-modal-body">
                                <DesktopUsageSettings language={language} onSavedToast={(msg) => notify(msg ?? labels.toastSaved, 'success')} />
                            </div>
                        </div>
                    </SidePanel>
                )}
            </AnimatePresence>

            <AnimatePresence>
                {prModalState.open && selected && !missingSelected && (
                    <SidePanel
                        key="pr-modal"
                        label={labels.surfacePullRequests}
                        className="connection-drawer compact-dialog desktop-utility-modal is-compact xratu-pr-popup"
                        onClose={() => setPrModalState({ open: false })}
                    >
                        <div className="desktop-utility-modal-shell">
                            <header className="desktop-utility-modal-head">
                                <h2>{labels.surfacePullRequests}</h2>
                                <button type="button" className="ghost-btn small" aria-label={labels.close} onClick={() => setPrModalState({ open: false })}>
                                    <X size={16} />
                                </button>
                            </header>
                            <div className="desktop-utility-modal-body">
                                <DesktopPullRequestsSurface
                                    key={`${selected.id}:${activeSessionId ?? ''}`}
                                    projectId={selected.id}
                                    sessionId={activeSessionId}
                                    view={activePrView}
                                    defaultWatch={desktopPrefs.autoWatchPrs}
                                    initialSelectedUrl={prModalState.selectedUrl ?? null}
                                    language={language}
                                    onViewChange={handlePrViewChange}
                                />
                            </div>
                        </div>
                    </SidePanel>
                )}
            </AnimatePresence>

            <AnimatePresence>
                {downloadsOpen && (
                    <SidePanel key="downloads-modal" label={labels.surfaceDownloads} className="connection-drawer compact-dialog desktop-utility-modal is-compact" onClose={closeDownloads}>
                        <div className="desktop-utility-modal-shell">
                            <header className="desktop-utility-modal-head">
                                <h2>{labels.surfaceDownloads}</h2>
                                <button type="button" className="ghost-btn small" aria-label={labels.close} onClick={closeDownloads}>
                                    <X size={16} />
                                </button>
                            </header>
                            <div className="desktop-utility-modal-body">
                                <DesktopDownloadsSurface
                                    language={language}
                                    downloads={downloads}
                                    focusedDownload={focusedDownload}
                                    embedded
                                    proxyStatus={proxyStatus}
                                    onDownloadsChange={setDownloads}
                                />
                            </div>
                        </div>
                    </SidePanel>
                )}
            </AnimatePresence>

            <AnimatePresence>
                {settingsState && (
                    <DesktopSettingsModal
                        key="settings-modal"
                        initialProjectId={settingsState.projectId}
                        initialSection={settingsState.section}
                        autoScanProxyClients={settingsState.autoScanProxyClients}
                        language={language}
                        snapshot={snapshot}
                        proxyStatus={proxyStatus}
                        appearance={appearance}
                        defaultAppearance={defaultAppearance}
                        desktopPrefs={effectiveWallpaper === desktopPrefs.wallpaper
                            ? desktopPrefs
                            : { ...desktopPrefs, wallpaper: effectiveWallpaper }}
                        customWallpaperNonce={wallpaperNonce}
                        appearanceError={appearanceError}
                        generalError={error}
                        selectedProject={selected}
                        onClose={() => {
                            const shouldFocus = settingsState.returnToComposer;
                            setSettingsState(undefined);
                            if (shouldFocus) setFocusSession(true);
                        }}
                        onOpenProject={() => {
                            setSettingsState(undefined);
                            setAddProjectOpen(true);
                        }}
                        onOpenWorkspace={!missingSelected && selected ? () => {
                            setSettingsState(undefined);
                            setSurfaceOpen(false);
                            setWorkspaceCardOpen(true);
                        } : undefined}
                        onOpenUpdates={handleAppUpdateAction}
                        appUpdateState={appUpdateState}
                        onSetLocale={chooseLanguage}
                        onChangeAppearance={changeAppearance}
                        onUpdateDesktopPrefs={updateDesktopPrefs}
                        onChooseWallpaper={handleChooseWallpaper}
                        onRemoveWallpaper={handleRemoveWallpaper}
                        onSnapshotChange={applySnapshot}
                        onDoneFromComposer={settingsState.returnToComposer ? handleDoneFromComposer : undefined}
                        onOpenWorkspaceFile={(relativePath) => {
                            setSettingsState(undefined);
                            openFileTab(relativePath);
                        }}
                        onNotify={(msg, tone = 'success') => notify(msg, tone)}
                    />
                )}
            </AnimatePresence>

            <DesktopToast
                toast={localizedToast}
                closeLabel={labels.close}
                detailsShowLabel={labels.toastDetailsShow}
                detailsHideLabel={labels.toastDetailsHide}
                onDismiss={dismissToast}
            />
            <OverlayScrollbarHost />
        </DesktopContextMenuProvider>
        </div>
        </XratuMotionRoot>
    );
}

try {
    const STORAGE_KEY = 'xratu-desktop:layout';
    setWebviewStateBackend({
        getState() {
            try { return JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}'); }
            catch { return {}; }
        },
        setState(state) {
            try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }
            catch { /* ignore storage quota/sandbox issues */ }
        },
    });
} catch {
    // Fallback to in-memory layout state.
}

setLocale(defaultLocale);
createRoot(document.getElementById('root')!).render(<App />);
