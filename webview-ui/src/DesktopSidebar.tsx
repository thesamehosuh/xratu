import {
    ArrowLeft, ArrowRight, BarChart2, Blocks, Bot, CalendarClock, Check,
    CheckCircle2, ChevronDown, ChevronRight, Clock3, Copy, Download, FilterX, Folder, FolderPlus,
    GitFork, GitPullRequest, Globe, Home, MessageSquare, MoreHorizontal,
    Pencil, Pin, Plus, Search, Settings, SquarePen, Trash2, Undo2, X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import type { ErrorCode, Locale, ProjectedProject } from '../../desktop/shared/contracts';
import type { ThreadOrganizeAction } from '../../desktop/shared/orchestration-contracts';
import type { ThreadSummary } from '../../desktop/shared/thread-contracts';
import type { AppUpdateState } from '../../desktop/shared/updater-contracts';
import { strings } from '../../desktop/shared/strings';
import { useContextMenu, type ContextMenuEntry } from './DesktopContextMenu';
import type { DesktopSettingsSection } from './DesktopSettingsModal';
import { ProjectBadge } from './components/ProjectBadge';
import { compareSettledThreads, reorderSidebarThreads, type SidebarDropTarget } from './desktopSidebarOrder';
import { formatDuration, formatFullTimestamp } from './datetime';
import { getLocale, t } from './i18n';
import { AppUpdateButton } from './components/AppUpdateButton';
import { NavigationResize } from './components/NavigationResize';
import { ProviderIcon } from './components/ProviderIcon';
import { SettingsSegmented } from './components/SettingsControls';
import { SubagentAvatarCircles } from './components/SubagentAvatarCircles';
import { XratuLogo } from './components/XratuLogo';

type SidebarLayoutMode = 'unified' | 'projects';

interface DragSession {
    key: string;
    item: EnrichedThread;
    left: number;
    width: number;
    height: number;
    stepHeight: number;
    offsetX: number;
    offsetY: number;
    clientX: number;
    clientY: number;
}

interface EnrichedThread {
    project: ProjectedProject;
    thread: ThreadSummary;
    isActive: boolean;
}

const statusLabel = {
    approval: 'sidebarNeedsApprovalNow',
    input: 'sidebarNeedsInputNow',
    waiting: 'sidebarWaiting',
    complete: 'sidebarCompleted',
    failed: 'sidebarFailed',
    stopped: 'sidebarStopped',
    interrupted: 'sidebarInterrupted',
} as const;

function formatCompactAge(updatedAt: number, language: Locale): string {
    if (!updatedAt) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - updatedAt) / 1000));
    if (diffSec < 60) return language === 'fa' ? 'الان' : 'now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return language === 'fa' ? `${diffMin.toLocaleString('fa-IR')}د` : `${diffMin}m`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return language === 'fa' ? `${diffHr.toLocaleString('fa-IR')}س` : `${diffHr}h`;
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 30) return language === 'fa' ? `${diffDay.toLocaleString('fa-IR')}ر` : `${diffDay}d`;
    const diffMo = Math.floor(diffDay / 30);
    return language === 'fa' ? `${diffMo.toLocaleString('fa-IR')}م` : `${diffMo}mo`;
}

function WorkingStatus({ language, startedAt }: { language: Locale; startedAt?: number }) {
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        if (startedAt === undefined) return;
        const timer = window.setInterval(() => setNow(Date.now()), 1_000);
        return () => window.clearInterval(timer);
    }, [startedAt]);

    return (
        <span className="xratu-thread-working">
            <span className="xratu-working-ring" aria-hidden="true" />
            <span>{strings[language].sidebarWorkingNow}</span>
            {startedAt !== undefined && (
                <bdi className="xratu-thread-elapsed">
                    {formatDuration(Math.floor((now - startedAt) / 1_000), language === 'fa' ? 'short' : 'narrow')}
                </bdi>
            )}
        </span>
    );
}

export type SidebarSavedDraft = {
    key: string;
    projectId: string;
    sessionId?: string;
    resolvedSessionId?: string;
    preview: string;
    left?: boolean;
};

export function resolveSidebarDrafts(params: {
    savedDrafts: readonly SidebarSavedDraft[];
    projects: readonly ProjectedProject[];
    sentThreadIds: ReadonlySet<string>;
    threadsByProject: Record<string, { selected?: string | null }>;
    settledView: boolean;
    projectFilterId: string | null;
}): {
    draftCards: Array<{ key: string; project: ProjectedProject; sessionId?: string; preview: string }>;
    draftByThreadId: Map<string, string>;
} {
    const byProjectId = new Map(params.projects.map((p) => [p.id, p]));
    const byThread = new Map<string, string>();
    const list: Array<{ key: string; project: ProjectedProject; sessionId?: string; preview: string }> = [];
    for (const draft of params.savedDrafts) {
        // Only enter draft styling/cards after the user has left the thread.
        if (draft.left === false) continue;
        // If this draft belongs to an already-open thread, style that thread card as draft
        // instead of spawning a duplicate draft card in the sidebar.
        const candidateSessionId = draft.sessionId
            ?? draft.resolvedSessionId
            ?? params.threadsByProject[draft.projectId]?.selected
            ?? undefined;
        if (candidateSessionId && params.sentThreadIds.has(candidateSessionId)) {
            byThread.set(candidateSessionId, draft.preview);
            continue;
        }
        if (params.settledView) continue;
        if (params.projectFilterId && draft.projectId !== params.projectFilterId) continue;
        const project = byProjectId.get(draft.projectId);
        if (!project) continue;
        list.push({
            key: draft.key,
            project,
            sessionId: draft.sessionId,
            preview: draft.preview,
        });
    }
    return { draftCards: list, draftByThreadId: byThread };
}

interface DesktopSidebarProps {
    open: boolean;
    wide: boolean;
    projects: ProjectedProject[];
    selectedProject?: ProjectedProject;
    selectedFolderAvailable: boolean;
    activeGitBranch?: string;
    gitBranchByProject?: Record<string, string>;
    language: Locale;
    working: boolean;
    error?: ErrorCode;
    threadChangeSeq: Record<string, number>;
    onClose: () => void;
    onOpenFolder: () => void;
    onOpenScratch?: () => void;
    onOpenAddProject?: () => void;
    onSelectProject: (projectId: string) => void;
    onProjectSettings?: (projectId: string) => void;
    onRemoveProject: (projectId: string) => void;
    onSelectThread: (projectId: string, sessionId: string) => void;
    onNewThread: (projectId: string) => void;
    onRenameThread: (projectId: string, sessionId: string, title: string) => Promise<boolean>;
    onDeleteThread: (projectId: string, sessionId: string) => Promise<boolean>;
    onForkThread?: (projectId: string, sessionId: string) => Promise<boolean>;
    onOrganizeThread?: (projectId: string, sessionId: string, action: ThreadOrganizeAction) => Promise<boolean>;
    onOpenSettings: () => void;
    onOpenSettingsSection?: (section: DesktopSettingsSection) => void;
    onOpenUsage?: () => void;
    onOpenPullRequests?: () => void;
    onOpenDownloads?: () => void;
    onNotify?: (message: string, tone: "calm" | "error") => void;
    onCheckUpdates?: () => void;
    onDiscardUpdate?: () => void;
    appUpdateState?: AppUpdateState;
    prCount?: number;
    downloadCount?: number;
    activeDownloads?: boolean;
    onOpenCommandPalette?: () => void;
    canGoBack?: boolean;
    canGoForward?: boolean;
    onGoBack?: () => void;
    onGoForward?: () => void;
    confirmDeleteThread?: boolean;
    savedDrafts?: SidebarSavedDraft[];
    onRememberLegacySession: (projectId: string, sessionId: string | null) => void;
}

export function DesktopSidebar({
    open, wide, projects, selectedProject, selectedFolderAvailable, activeGitBranch, gitBranchByProject = {},
    language, working, error, threadChangeSeq,
    onClose, onOpenFolder, onOpenScratch, onOpenAddProject, onSelectProject, onProjectSettings, onRemoveProject,
    onSelectThread, onNewThread, onRenameThread, onDeleteThread, onForkThread, onOrganizeThread,
    onOpenSettings, onOpenSettingsSection, onOpenUsage, onOpenPullRequests, onOpenDownloads, onNotify, onCheckUpdates, onDiscardUpdate, appUpdateState, prCount = 0, downloadCount = 0,
    activeDownloads = false, canGoBack = false, canGoForward = false,
    onGoBack, onGoForward, confirmDeleteThread = true, savedDrafts = [], onRememberLegacySession,
}: DesktopSidebarProps) {
    const labels = strings[language];
    const { openMenu } = useContextMenu();
    const [layoutMode, setLayoutMode] = useState<SidebarLayoutMode>('unified');
    const [projectFilterId, setProjectFilterId] = useState<string | null>(null);
    const [shelf, setShelf] = useState<'hermes' | 'settled' | null>(null);
    const [pluginAction, setPluginAction] = useState<'install' | 'update'>();
    const [installing, setInstalling] = useState(false);
    useEffect(() => {
        if (installing || !window.workspace.hermesPlugin) return;
        let current = true;
        const check = () => void window.workspace.hermesPlugin('check').then(action => {
            if (current) setPluginAction(action === 'install' || action === 'update' ? action : undefined);
        }).catch(() => undefined);
        check();
        window.addEventListener('focus', check);
        return () => { current = false; window.removeEventListener('focus', check); };
    }, [installing]);
    const pluginLabel = pluginAction === 'install' ? labels.hermesInstall : labels.hermesUpdate;
    const shelfOpen = shelf !== null;
    const shelfLabel = shelf === 'hermes' ? labels.sidebarHermesRow : labels.sidebarSettledRow;
    const [sidebarPicker, setSidebarPicker] = useState<'projects' | 'newThread' | null>(null);
    const [pickerQuery, setPickerQuery] = useState('');
    const [pickerIndex, setPickerIndex] = useState(0);
    const scratchProject = projects.find(project => project.scratch);
    const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
    const [query, setQuery] = useState('');
    const [searchState, setSearchState] = useState<{ query: string; results: Array<ThreadSummary & { projectId: string }> } | null>(null);
    const [threadsByProject, setThreadsByProject] = useState<Record<string, { sessions: ThreadSummary[]; active: string | null; selected: string | null }>>({});
    const [threadLoadFailed, setThreadLoadFailed] = useState(false);
    const [loadingThreads, setLoadingThreads] = useState(false);
    const [editingKey, setEditingKey] = useState<string | null>(null);
    const [editValue, setEditValue] = useState('');
    const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
    const [customOrder, setCustomOrder] = useState<string[]>(() => {
        try {
            const raw = window.localStorage.getItem('xratu.sidebarThreadOrder');
            const parsed = raw ? JSON.parse(raw) : [];
            return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
        } catch {
            return [];
        }
    });
    const [dragSession, setDragSession] = useState<DragSession | null>(null);
    const [dropTarget, setDropTarget] = useState<SidebarDropTarget | null>(null);
    const cancelDragRef = useRef<(() => void) | null>(null);
    useEffect(() => () => { cancelDragRef.current?.(); }, []);
    const scrollContainerRef = useRef<HTMLDivElement>(null);
    const justDraggedRef = useRef(false);
    const persistOrder = useCallback((next: string[]) => {
        setCustomOrder(next);
        try { window.localStorage.setItem('xratu.sidebarThreadOrder', JSON.stringify(next.slice(0, 300))); } catch { /* ignore */ }
    }, []);
    const filterPopoverRef = useRef<HTMLDivElement>(null);
    const pickerTrigger = useRef<HTMLButtonElement | null>(null);
    const searchReqRef = useRef(0);
    const loadSeqRef = useRef(0);

    const projectsRef = useRef(projects);
    projectsRef.current = projects;

    // Hydrate threads across open projects cleanly whenever projects or revisions change.
    // Order-independent key prevents switching threads (which reorders projects[0]) from
    // re-fetching all 24 projects' thread lists and jittering the sidebar.
    const threadRevKey = useMemo(
        () => projects.map((p) => `${p.id}:${threadChangeSeq[p.id] ?? 0}`).sort().join('|'),
        [projects, threadChangeSeq],
    );

    const loadAllThreads = useCallback(async () => {
        const seq = ++loadSeqRef.current;
        let failed = false;
        const currentProjects = projectsRef.current;
        if (!currentProjects.length) {
            setLoadingThreads(false);
            setThreadLoadFailed(false);
            setThreadsByProject({});
            return;
        }
        setLoadingThreads(true);
        try {
            const entries = await Promise.all(
                currentProjects.map(async (proj) => {
                    let partial: (typeof threadsByProject)[string] | null = null;
                    for (let attempt = 0; attempt < 2 && seq === loadSeqRef.current; attempt++) {
                        const reply = await window.workspace.listThreads(proj.id, 0).catch(() => undefined);
                        if (reply?.status !== 'threads' || seq !== loadSeqRef.current) break;
                        onRememberLegacySession(proj.id, reply.selected);
                        const sessions = [...reply.sessions];
                        let offset = reply.nextOffset;
                        while (offset != null && seq === loadSeqRef.current) {
                            const page = await window.workspace.listThreads(proj.id, offset, reply.snapshotId).catch(() => undefined);
                            if (page?.status !== 'threads' || (page.nextOffset != null && page.nextOffset <= offset)) break;
                            sessions.push(...page.sessions);
                            offset = page.nextOffset;
                        }
                        const data = { sessions, active: reply.active, selected: reply.selected };
                        if (offset == null) return [proj.id, data] as const;
                        if (!partial || sessions.length > partial.sessions.length) partial = data;
                    }
                    failed = true;
                    return [proj.id, partial] as const;
                }),
            );
            if (seq !== loadSeqRef.current) return;
            setThreadLoadFailed(failed);
            setThreadsByProject((prev) => {
                const next = { ...prev };
                for (const [id, data] of entries) {
                    if (data) next[id] = data;
                }
                return next;
            });
        } finally {
            if (seq === loadSeqRef.current) setLoadingThreads(false);
        }
    }, [onRememberLegacySession]);

    useEffect(() => {
        void loadAllThreads();
    }, [loadAllThreads, threadRevKey]);

    const newThreadOptions = useMemo(() => {
        const needle = pickerQuery.trim().toLocaleLowerCase();
        const nonScratch = projects.filter(project => !project.scratch);
        const currentNonScratch = selectedProject && !selectedProject.scratch
            ? nonScratch.find(project => project.id === selectedProject.id)
            : undefined;
        const others = currentNonScratch
            ? nonScratch.filter(project => project.id !== currentNonScratch.id)
            : nonScratch;
        const ordered: Array<{ kind: 'project'; project: ProjectedProject; current: boolean } | { kind: 'scratch' }> = [];
        // Keep "No project" pinned at the top of the list.
        if (scratchProject) ordered.push({ kind: 'project', project: scratchProject, current: selectedProject?.id === scratchProject.id });
        else ordered.push({ kind: 'scratch' });
        if (currentNonScratch) ordered.push({ kind: 'project', project: currentNonScratch, current: true });
        for (const project of others) ordered.push({ kind: 'project', project, current: false });
        const rank = (entry: typeof ordered[number]) => entry.kind === 'scratch' || entry.project.scratch
            ? 0 : entry.project.pinned ? 1 : 2;
        ordered.sort((a, b) => rank(a) - rank(b));
        if (!needle) return ordered;
        return ordered.filter(entry => {
            if (entry.kind === 'scratch') return labels.scratchProjectName.toLocaleLowerCase().includes(needle);
            const name = entry.project.scratch ? labels.scratchProjectName : entry.project.name;
            return name.toLocaleLowerCase().includes(needle) || entry.project.path.toLocaleLowerCase().includes(needle);
        });
    }, [labels.scratchProjectName, pickerQuery, projects, scratchProject, selectedProject]);

    const sortedProjects = useMemo(() => {
        const scratch = projects.filter((proj) => proj.scratch);
        const regular = projects.filter((proj) => !proj.scratch);
        return [...scratch, ...regular.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned))];
    }, [projects]);

    const projectGroups = useMemo(() => {
        const groups = new Map<string, ProjectedProject[]>();
        for (const project of sortedProjects) {
            if (projectFilterId && project.id !== projectFilterId) continue;
            const key = project.group ? 'group:' + project.group : project.id;
            const members = groups.get(key) ?? [];
            members.push(project);
            groups.set(key, members);
        }
        return [...groups.entries()];
    }, [projectFilterId, sortedProjects]);

    const filteredPickerProjects = useMemo(() => {
        const needle = pickerQuery.trim().toLocaleLowerCase();
        if (!needle) return sortedProjects;
        return sortedProjects.filter(proj => {
            const name = proj.scratch ? labels.scratchProjectName : proj.name;
            return name.toLocaleLowerCase().includes(needle) || proj.path.toLocaleLowerCase().includes(needle);
        });
    }, [labels.scratchProjectName, pickerQuery, sortedProjects]);

    const pickerIndexRef = useRef(0);
    pickerIndexRef.current = pickerIndex;

    useEffect(() => {
        setPickerIndex(0);
    }, [pickerQuery, sidebarPicker]);

    useEffect(() => {
        if (!sidebarPicker) return;
        setPickerQuery('');
        setPickerIndex(0);
        const focusTimer = window.requestAnimationFrame(() => {
            filterPopoverRef.current?.querySelector<HTMLElement>('input,button')?.focus();
        });
        const close = () => {
            setSidebarPicker(null);
            pickerTrigger.current?.focus({ preventScroll: true });
        };
        const onKey = (ev: KeyboardEvent) => {
            const popover = filterPopoverRef.current;
            if (ev.key === 'Escape') {
                ev.preventDefault();
                ev.stopPropagation();
                close();
            } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
                if (!popover) return;
                const rows = [...popover.querySelectorAll<HTMLButtonElement>('[data-picker-row="true"]:not(:disabled)')];
                if (!rows.length) return;
                ev.preventDefault();
                setPickerIndex(current => {
                    const next = (current + (ev.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
                    rows[next]?.scrollIntoView({ block: 'nearest' });
                    return next;
                });
            } else if (ev.key === 'Enter' && document.activeElement?.tagName === 'INPUT' && popover?.contains(document.activeElement)) {
                const rows = [...popover.querySelectorAll<HTMLButtonElement>('[data-picker-row="true"]:not(:disabled)')];
                const chosen = rows[pickerIndexRef.current] ?? rows[0];
                if (chosen) {
                    ev.preventDefault();
                    chosen.click();
                }
            }
        };
        document.addEventListener('keydown', onKey, true);
        return () => {
            window.cancelAnimationFrame(focusTimer);
            document.removeEventListener('keydown', onKey, true);
        };
    }, [sidebarPicker]);

    // Debounced full-text thread search.
    useEffect(() => {
        const current = ++searchReqRef.current;
        const trimmed = query.trim();
        if (!trimmed) {
            setSearchState(null);
            return;
        }
        setSearchState((prev) => (prev?.query === trimmed ? prev : null));
        const timer = window.setTimeout(() => {
            void window.workspace.searchThreads(trimmed).then((reply) => {
                if (current !== searchReqRef.current) return;
                const results = reply.status === 'threadSearch' ? reply.results : [];
                setSearchState({ query: trimmed, results });
            }).catch(() => {
                if (current === searchReqRef.current) setSearchState({ query: trimmed, results: [] });
            });
        }, 120);
        return () => window.clearTimeout(timer);
    }, [query]);

    // Clear stale project filter if that project was removed.
    useEffect(() => {
        if (projectFilterId && !projects.some((p) => p.id === projectFilterId)) {
            setProjectFilterId(null);
        }
    }, [projectFilterId, projects]);

    const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

    const allThreads = useMemo<EnrichedThread[]>(() => {
        const items: EnrichedThread[] = [];
        for (const project of projects) {
            const bucket = threadsByProject[project.id];
            if (!bucket) continue;
            for (const thread of bucket.sessions) {
                const isActive = Boolean(thread.active || thread.id === bucket.active);
                // Hide untouched empty threads. An explicit model choice makes a draft returnable.
                if (
                    thread.messageCount === 0
                    && !thread.hasComposerModel
                    && !isActive
                    && !thread.needsAttention
                    && !thread.pinnedAt
                    && !thread.settledAt
                    && !thread.forkedFrom
                ) {
                    continue;
                }
                items.push({
                    project,
                    thread,
                    isActive,
                });
            }
        }
        const orderIndex = new Map(customOrder.map((k, idx) => [k, idx]));
        return items.sort((a, b) => {
            const pinDiff = Number(Boolean(b.thread.pinnedAt)) - Number(Boolean(a.thread.pinnedAt));
            if (pinDiff !== 0) return pinDiff;
            const aOrd = orderIndex.get(`${a.project.id}:${a.thread.id}`);
            const bOrd = orderIndex.get(`${b.project.id}:${b.thread.id}`);
            if (aOrd !== undefined && bOrd !== undefined && aOrd !== bOrd) return aOrd - bOrd;
            if (aOrd !== undefined && bOrd === undefined) return -1;
            if (aOrd === undefined && bOrd !== undefined) return 1;
            return (b.thread.createdAt ?? b.thread.updatedAt) - (a.thread.createdAt ?? a.thread.updatedAt)
                || a.thread.id.localeCompare(b.thread.id);
        });
    }, [customOrder, projects, threadsByProject]);

    const settledThreads = useMemo(
        () => allThreads.filter((item) => Boolean(item.thread.settledAt) && !item.thread.archivedAt && (!projectFilterId || item.project.id === projectFilterId))
            .sort((a, b) => compareSettledThreads(a.thread, b.thread)),
        [allThreads, projectFilterId],
    );

    const hermesThreads = useMemo(
        () => allThreads.filter(({ project, thread }) => thread.hermes && !thread.settledAt && !thread.archivedAt
            && (!projectFilterId || project.id === projectFilterId)),
        [allThreads, projectFilterId],
    );

    const settledSelection = useRef<{ sessionId?: string; settled: boolean } | undefined>(undefined);
    const selectedThread = allThreads.find(item => item.project.id === selectedProject?.id && item.thread.id === selectedProject.sessionId)?.thread;
    useEffect(() => {
        const previous = settledSelection.current;
        if (shelf === 'hermes' && !hermesThreads.length) setShelf(null);
        if (shelf === 'settled' && (!settledThreads.length || (selectedThread?.active && !selectedThread.settledAt
            && previous?.sessionId === selectedThread.id && previous.settled))) {
            setShelf(null);
        }
        settledSelection.current = { sessionId: selectedThread?.id, settled: Boolean(selectedThread?.settledAt) };
    }, [selectedThread, settledThreads.length, hermesThreads.length, shelf]);

    const visibleThreads = useMemo(() => {
        if (shelf === 'settled') return settledThreads;
        if (shelf === 'hermes') return hermesThreads;
        return allThreads.filter(({ project, thread }) => {
            if (projectFilterId && project.id !== projectFilterId) return false;
            if (thread.archivedAt) return false;
            return !thread.settledAt && !thread.hermes;
        });
    }, [allThreads, projectFilterId, settledThreads, hermesThreads, shelf]);

    const { draftCards, draftByThreadId } = useMemo(() => resolveSidebarDrafts({
        savedDrafts,
        projects,
        sentThreadIds: new Set(allThreads.map((item) => item.thread.id)),
        threadsByProject,
        settledView: shelfOpen,
        projectFilterId,
    }), [allThreads, projectFilterId, projects, savedDrafts, shelfOpen, threadsByProject]);

    const renderDraftCard = (draft: { key: string; project: ProjectedProject; sessionId?: string; preview: string }) => {
        const { project, sessionId, preview } = draft;
        const selected = selectedProject?.id === project.id && (!sessionId || selectedProject.sessionId === sessionId);
        const projectDisplayName = project.scratch ? labels.scratchProjectName : project.name;
        const branchName = (selected ? activeGitBranch : undefined) || gitBranchByProject[project.id] || project.gitBranch;
        return (
            <div
                key={`draft:${draft.key}`}
                className={`xratu-thread-card is-draft${selected ? ' current' : ''}`}
                onContextMenu={(ev) => openProjectContextMenu(ev, project)}
            >
                <button
                    type="button"
                    className="xratu-thread-card-btn desktop-project-trigger"
                    aria-current={selected ? 'true' : undefined}
                    disabled={working}
                    title={project.path}
                    onClick={() => (sessionId ? onSelectThread(project.id, sessionId) : onSelectProject(project.id))}
                >
                    <div className="xratu-thread-card-top">
                        <span className="xratu-thread-project-meta">
                            <SquarePen size={12} className="xratu-draft-pen-icon" aria-hidden="true" />
                            <ProjectBadge project={project} />
                            <span className="xratu-thread-project-name"><bdi dir="auto">{projectDisplayName}</bdi></span>
                        </span>
                    </div>
                    <div className="xratu-thread-card-title is-draft-copy" dir="auto">
                        {preview || labels.newThread}
                    </div>
                    <div className="xratu-thread-card-foot">
                        <span className="xratu-thread-branch" dir="ltr">{branchName ?? ''}</span>
                    </div>
                </button>
            </div>
        );
    };

    const railOnly = wide && !open;

    const trimmedQuery = query.trim();
    const searching = trimmedQuery.length > 0;
    const activeSearchResults = searchState && searchState.query === trimmedQuery
        ? searchState.results.filter(hit => (!projectFilterId || hit.projectId === projectFilterId)
            && (shelf === 'hermes' ? hermesThreads.some(({ thread }) => thread.id === hit.id)
                : shelf === 'settled' ? settledThreads.some(({ thread }) => thread.id === hit.id) : !hit.hermes))
        : null;
    const isRtl = getLocale() === 'fa';
    const BackNavIcon = isRtl ? ArrowRight : ArrowLeft;
    const FwdNavIcon = isRtl ? ArrowLeft : ArrowRight;
    const filterActive = projectFilterId !== null || layoutMode !== 'unified';

    const openThreadContextMenu = (ev: MouseEvent, project: ProjectedProject, thread: ThreadSummary, isRunning: boolean) => {
        ev.preventDefault();
        ev.stopPropagation();
        const key = `${project.id}:${thread.id}`;
        const items: ContextMenuEntry[] = [
            {
                id: 'open',
                label: labels.ctxOpen,
                icon: <MessageSquare size={13} />,
                onSelect: () => onSelectThread(project.id, thread.id),
            },
            {
                id: 'rename',
                label: t('sessionsRename'),
                icon: <Pencil size={13} />,
                onSelect: () => {
                    setConfirmDeleteKey(null);
                    setEditingKey(key);
                    setEditValue(thread.title);
                },
            },
            { type: 'separator', id: 'sep-1' },
        ];
        if (onOrganizeThread) {
            items.push({
                id: 'pin',
                label: thread.pinnedAt ? labels.threadUnpin : labels.threadPin,
                icon: <Pin size={13} />,
                onSelect: () => void onOrganizeThread(project.id, thread.id, thread.pinnedAt ? 'unpin' : 'pin'),
            });
        }
        if (onForkThread) {
            items.push({
                id: 'fork',
                label: labels.threadFork,
                icon: <GitFork size={13} />,
                disabled: isRunning,
                onSelect: () => void onForkThread(project.id, thread.id),
            });
        }
        if (onOrganizeThread) {
            items.push({
                id: 'settle',
                label: thread.settledAt ? labels.threadUnsettle : labels.threadSettle,
                icon: thread.settledAt ? <Undo2 size={13} /> : <CheckCircle2 size={13} />,
                onSelect: () => void onOrganizeThread(project.id, thread.id, thread.settledAt ? 'unsettle' : 'settle'),
            });
        }
        items.push(
            { type: 'separator', id: 'sep-2' },
            {
                id: 'copy-title',
                label: labels.ctxCopyTitle,
                icon: <Copy size={13} />,
                onSelect: () => void window.workspace.copyToClipboard(thread.title || t('sessionsUntitled')),
            },
            {
                id: 'delete',
                label: t('sessionsDelete'),
                icon: <Trash2 size={13} />,
                danger: true,
                disabled: isRunning,
                onSelect: () => {
                    setEditingKey(null);
                    if (!confirmDeleteThread) void onDeleteThread(project.id, thread.id);
                    else setConfirmDeleteKey(key);
                },
            },
        );
        openMenu(ev.clientX, ev.clientY, items);
    };

    const openProjectContextMenu = (ev: MouseEvent, project: ProjectedProject) => {
        ev.preventDefault();
        ev.stopPropagation();
        const items: ContextMenuEntry[] = [
            {
                id: 'new-thread',
                label: labels.newThread,
                icon: <SquarePen size={13} />,
                onSelect: () => onNewThread(project.id),
            },
            {
                id: 'copy-path',
                label: labels.copyPath,
                icon: <Copy size={13} />,
                onSelect: () => void window.workspace.copyToClipboard(project.path),
            },
            ...(!project.scratch && onProjectSettings ? [{
                id: 'project-settings', label: labels.projectSettings, icon: <Settings size={13} />,
                onSelect: () => { setSidebarPicker(null); onProjectSettings(project.id); },
            }] : []),
            { type: 'separator', id: 'sep-p' },
            {
                id: 'remove',
                label: labels.removeProject,
                icon: <Trash2 size={13} />,
                danger: true,
                onSelect: () => onRemoveProject(project.id),
            },
        ];
        openMenu(ev.clientX, ev.clientY, items);
    };

    const handleThreadDrop = useCallback((sourceKey: string, targetKey: string | 'pin-top', pos: 'before' | 'after' = 'before') => {
        const source = visibleThreads.find((item) => `${item.project.id}:${item.thread.id}` === sourceKey);
        setDragSession(null);
        setDropTarget(null);
        if (!source) return;

        // Preserve hidden projects and shelves when reordering a filtered view.
        const result = reorderSidebarThreads(allThreads.map(({ project, thread }) => ({
            key: `${project.id}:${thread.id}`, pinned: Boolean(thread.pinnedAt),
        })), sourceKey, targetKey === 'pin-top' ? targetKey : { key: targetKey, pos });
        if (!result) return;
        persistOrder(result.order);
        if (result.action) void onOrganizeThread?.(source.project.id, source.thread.id, result.action);
    }, [allThreads, onOrganizeThread, persistOrder, visibleThreads]);

    const computeDropTarget = useCallback((clientX: number, clientY: number, sourceKey: string): { key: string; pos: 'before' | 'after' } | 'pin-top' | null => {
        const container = scrollContainerRef.current;
        if (!container) return null;
        const bounds = container.getBoundingClientRect();
        if (clientX < bounds.left || clientX > bounds.right || clientY < bounds.top - 8 || clientY > bounds.bottom + 8) return null;
        const pinZone = container.querySelector<HTMLElement>('[data-pin-drop-zone="true"]');
        if (pinZone) {
            const zRect = pinZone.getBoundingClientRect();
            if (clientY >= zRect.top - 8 && clientY <= zRect.bottom) return 'pin-top';
        }
        const nodes = Array.from(container.querySelectorAll<HTMLElement>('.xratu-thread-card[data-thread-key]'));
        let best: { key: string; pos: 'before' | 'after'; dist: number } | null = null;
        for (const el of nodes) {
            const key = el.dataset.threadKey;
            if (!key || key === sourceKey || (layoutMode === 'projects' && key.split(':')[0] !== sourceKey.split(':')[0])) continue;
            const rect = el.getBoundingClientRect();
            const transform = getComputedStyle(el).transform;
            const shift = transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m42;
            const mid = rect.top + rect.height / 2 - shift;
            const dist = Math.abs(clientY - mid);
            if (!best || dist < best.dist) {
                best = { key, pos: clientY < mid ? 'before' : 'after', dist };
            }
        }
        return best ? { key: best.key, pos: best.pos } : null;
    }, [layoutMode]);

    const startPointerDrag = useCallback((ev: ReactPointerEvent<HTMLDivElement>, item: EnrichedThread) => {
        if (working || ev.button !== 0 || !ev.isPrimary || shelfOpen || query.trim()) return;
        const targetEl = ev.target instanceof Element ? ev.target : null;
        if (targetEl?.closest('.xratu-thread-hover-actions, input, form')) return;
        cancelDragRef.current?.();
        const cardEl = ev.currentTarget;
        const rect = cardEl.getBoundingClientRect();
        const feedGap = parseFloat(getComputedStyle(cardEl.parentElement ?? cardEl).rowGap || '') || 4;
        const stepHeight = rect.height + feedGap;
        const startX = ev.clientX;
        const startY = ev.clientY;
        const offsetX = startX - rect.left;
        const offsetY = startY - rect.top;
        const key = `${item.project.id}:${item.thread.id}`;
        let active = false;
        let lastTarget: { key: string; pos: 'before' | 'after' } | 'pin-top' | null = null;

        const onMove = (moveEv: PointerEvent) => {
            if (moveEv.pointerId !== ev.pointerId) return;
            const dx = moveEv.clientX - startX;
            const dy = moveEv.clientY - startY;
            if (!active) {
                if (Math.hypot(dx, dy) < 6) return;
                active = true;
                justDraggedRef.current = true;
            }
            moveEv.preventDefault();
            // Auto-scroll sidebar scroll area near edges.
            const scroller = scrollContainerRef.current;
            if (scroller) {
                const sRect = scroller.getBoundingClientRect();
                if (moveEv.clientY < sRect.top + 34) scroller.scrollTop -= 8;
                else if (moveEv.clientY > sRect.bottom - 34) scroller.scrollTop += 8;
            }
            lastTarget = computeDropTarget(moveEv.clientX, moveEv.clientY, key);
            setDropTarget(lastTarget);
            setDragSession({
                key,
                item,
                left: rect.left,
                width: rect.width,
                height: rect.height,
                stepHeight,
                offsetX,
                offsetY,
                clientX: moveEv.clientX,
                clientY: moveEv.clientY,
            });
        };

        const cleanup = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onCancel);
            window.removeEventListener('keydown', onKey);
            window.removeEventListener('blur', onCancel);
            cancelDragRef.current = null;
        };

        const onCancel = () => {
            cleanup();
            setDragSession(null);
            setDropTarget(null);
            window.setTimeout(() => { justDraggedRef.current = false; }, 60);
        };

        const onKey = (keyEv: KeyboardEvent) => {
            if (keyEv.key === 'Escape') {
                keyEv.preventDefault();
                onCancel();
            }
        };

        const onUp = (event: PointerEvent) => {
            if (event.pointerId !== ev.pointerId) return;
            cleanup();
            if (active && lastTarget) {
                if (lastTarget === 'pin-top') handleThreadDrop(key, 'pin-top');
                else handleThreadDrop(key, lastTarget.key, lastTarget.pos);
            } else {
                setDragSession(null);
                setDropTarget(null);
            }
            if (active) {
                window.setTimeout(() => { justDraggedRef.current = false; }, 80);
            }
        };

        cancelDragRef.current = onCancel;
        window.addEventListener('pointermove', onMove, { passive: false });
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
        window.addEventListener('blur', onCancel);
        window.addEventListener('keydown', onKey);
    }, [computeDropTarget, handleThreadDrop, query, shelfOpen, working]);

    // T3 Code Sidebar.drag.ts projects insertion via transforms on the peer rows.
    // Use Xratu's measured card height + row gap to keep hit testing stable.
    const dragShifts = new Map<string, number>();
    if (dragSession && dropTarget) {
        const peers = layoutMode === 'projects' ? visibleThreads.filter(item => item.project.id === dragSession.item.project.id) : visibleThreads;
        const keys = peers.map(({ project, thread }) => `${project.id}:${thread.id}`);
        const source = keys.indexOf(dragSession.key);
        const target = dropTarget === 'pin-top' ? 0 : keys.indexOf(dropTarget.key);
        if (source >= 0 && target >= 0) {
            const insertion = target + Number(dropTarget !== 'pin-top' && dropTarget.pos === 'after');
            const shift = dragSession.stepHeight;
            for (let index = 0; index < keys.length; index++) {
                if (source < index && index < insertion) dragShifts.set(keys[index], -shift);
                else if (insertion <= index && index < source) dragShifts.set(keys[index], shift);
            }
        }
    }

    const dragVerb = useMemo<'pin' | 'unpin' | null>(() => {
        if (!dragSession || !dropTarget) return null;
        return reorderSidebarThreads(visibleThreads.map(({ project, thread }) => ({
            key: `${project.id}:${thread.id}`, pinned: Boolean(thread.pinnedAt),
        })), dragSession.key, dropTarget)?.action ?? null;
    }, [dragSession, dropTarget, visibleThreads]);

    if (!open && !wide) return null;

    const renderThreadCard = (item: EnrichedThread) => {
        const { project, thread, isActive } = item;
        const key = `${project.id}:${thread.id}`;
        const activeSessionId = selectedProject?.id === project.id
            ? (selectedProject.sessionId ?? threadsByProject[project.id]?.selected ?? null)
            : null;
        const selected = selectedProject?.id === project.id && thread.id === activeSessionId;
        const projectDisplayName = project.scratch ? labels.scratchProjectName : project.name;
        const branchName = thread.worktreeBranch
            || (selected ? activeGitBranch : undefined)
            || gitBranchByProject[project.id]
            || project.gitBranch;
        const childCount = thread.activeChildren ?? 0;
        const isSettledCard = Boolean(thread.settledAt);
        const hasDraft = !isSettledCard && draftByThreadId.has(thread.id);

        if (editingKey === key) {
            return (
                <div key={key} className={`xratu-thread-card desktop-thread-row${selected ? ' current' : ''}`}>
                    <form
                        className="session-row-edit"
                        onSubmit={(event) => {
                            event.preventDefault();
                            const trimmed = editValue.trim();
                            if (trimmed) {
                                void onRenameThread(project.id, thread.id, trimmed).then(() => setEditingKey(null));
                            } else {
                                setEditingKey(null);
                            }
                        }}
                    >
                        <input
                            className="session-edit-input"
                            value={editValue}
                            autoFocus
                            dir="auto"
                            maxLength={128}
                            aria-label={t('sessionsRename')}
                            onChange={(event) => setEditValue(event.target.value)}
                            onKeyDown={(event) => {
                                if (event.key === 'Escape') {
                                    event.stopPropagation();
                                    setEditingKey(null);
                                }
                            }}
                        />
                        <button type="submit" className="ghost-btn small" aria-label={t('sessionsRename')} title={t('sessionsRename')}>
                            <Check size={13} />
                        </button>
                        <button type="button" className="ghost-btn small" aria-label={t('editCancel')} title={t('editCancel')}
                            onClick={() => setEditingKey(null)}>
                            <X size={13} />
                        </button>
                    </form>
                </div>
            );
        }

        if (confirmDeleteKey === key) {
            return (
                <div key={key} className={`xratu-thread-card desktop-thread-row${selected ? ' current' : ''}`}>
                    <div className="session-row-confirm">
                        <span className="session-row-confirm-text">{t('sessionsDeleteConfirm')}</span>
                        <button type="button" className="session-danger" onClick={() => {
                            void onDeleteThread(project.id, thread.id).then(() => setConfirmDeleteKey(null));
                        }}>{t('sessionsDelete')}</button>
                        <button type="button" className="ghost-btn small" aria-label={t('editCancel')} title={t('editCancel')}
                            onClick={() => setConfirmDeleteKey(null)}>
                            <X size={13} />
                        </button>
                    </div>
                </div>
            );
        }

        const isDragging = dragSession?.key === key;
        const shift = dragShifts.get(key);
        const unreadStatus = !(thread.hermes && thread.unreadStatus === 'complete') && !selected && !thread.settledAt
            && (thread.unreadStatus === 'complete' || thread.unreadStatus === 'failed')
            ? thread.unreadStatus
            : undefined;
        const status = thread.needsAttention ? 'approval' : thread.awaiting
            ?? (thread.waitingForWork ? 'waiting' : isActive ? undefined : thread.activeChildren ? 'waiting' : unreadStatus);
        const engines = thread.enginesUsed?.length ? thread.enginesUsed : [thread.engineId ?? 'xratu'];
        return (
            <div
                key={key}
                data-thread-key={key}
                style={shift ? { transform: `translateY(${shift}px)` } : undefined}
                onPointerDown={(ev) => startPointerDrag(ev, item)}
                className={`xratu-thread-card desktop-thread-row${selected ? ' current' : ''}${isSettledCard ? ' is-settled' : ''}${hasDraft ? ' is-draft' : ''}${isDragging ? ' is-dragging' : ''}`}
                onContextMenu={(ev) => openThreadContextMenu(ev, project, thread, isActive)}
            >
                <button
                    type="button"
                    className="xratu-thread-card-btn"
                    aria-current={selected ? 'true' : undefined}
                    disabled={working}
                    title={`${thread.title || t('sessionsUntitled')} · ${projectDisplayName} · ${formatFullTimestamp(thread.updatedAt)}`}
                    onClick={() => {
                        if (justDraggedRef.current) return;
                        onSelectThread(project.id, thread.id);
                    }}
                >
                    {thread.hermes && !isSettledCard ? (
                        <div className="desktop-hermes-conversation">
                            <MessageSquare size={14} aria-hidden="true" />
                            <span className="xratu-thread-card-title" dir="auto">{thread.title || t('sessionsUntitled')}</span>
                            <span className="xratu-thread-age">{formatCompactAge(thread.updatedAt, language)}</span>
                            <span className="desktop-hermes-context">
                                {!project.scratch && <bdi dir="auto">{projectDisplayName} · </bdi>}
                                <bdi dir="ltr">{thread.engineId}</bdi>
                                {status ? <span className="desktop-thread-status" data-status={status}>{labels[statusLabel[status]]}</span>
                                    : isActive ? <WorkingStatus language={language} startedAt={thread.runStartedAt} />
                                    : <span>{labels.slashStatusMessages} {thread.messageCount}</span>}
                            </span>
                        </div>
                    ) : isSettledCard ? (
                        <div className="xratu-settled-card-row">
                            <ProjectBadge project={project} />
                            <span className="xratu-thread-card-title" dir="auto">
                                {thread.title || t('sessionsUntitled')}
                            </span>
                            <span className="xratu-thread-status-right">
                                <span className="xratu-thread-age" dir={isRtl ? 'rtl' : 'ltr'}>
                                    {formatCompactAge(thread.updatedAt, language)}
                                </span>
                            </span>
                        </div>
                    ) : (
                        <>
                            <div className="xratu-thread-card-top">
                                <span className="xratu-thread-project-meta">
                                    {hasDraft && <SquarePen size={12} className="xratu-draft-pen-icon" aria-hidden="true" />}
                                    <ProjectBadge project={project} />
                                    {thread.pinnedAt && <Pin size={11} className="xratu-thread-pin-icon" aria-label={labels.threadFilterPinned} />}
                                    <span className="xratu-thread-project-name"><bdi dir="auto">{projectDisplayName}</bdi></span>
                                </span>
                                <span className="xratu-thread-status-right">
                                    {status ? (
                                        <span className="xratu-thread-working desktop-thread-status" data-status={status}>
                                            {status === 'waiting' && <Clock3 size={11} aria-hidden="true" />}
                                            <span>{labels[statusLabel[status]]}</span>
                                        </span>
                                    ) : isActive ? (
                                        <WorkingStatus language={language} startedAt={thread.runStartedAt} />
                                    ) : (
                                        <span className="xratu-thread-age" dir={isRtl ? 'rtl' : 'ltr'}>{formatCompactAge(thread.updatedAt, language)}</span>
                                    )}
                                </span>
                            </div>

                            <div className={`xratu-thread-card-title${hasDraft ? ' is-draft-copy' : ''}`} dir="auto">
                                {thread.title || t('sessionsUntitled')}
                            </div>

                            <div className="xratu-thread-card-foot">
                                <span className="xratu-thread-branch" dir="ltr">
                                    {branchName ?? ''}
                                </span>
                                <span className="xratu-thread-badges" dir="ltr">
                                    {thread.forkedFrom && (
                                        <span className="xratu-thread-mini-badge" title={labels.threadForkedBadge}>
                                            <GitFork size={11} aria-hidden="true" />
                                        </span>
                                    )}
                                    {childCount > 0 && (
                                        <span className="xratu-thread-mini-badge is-agents" title={`${labels.surfaceAgents}: ${childCount}`}>
                                            <SubagentAvatarCircles
                                                items={(thread.activeChildEngines?.length
                                                    ? thread.activeChildEngines
                                                    : Array.from({ length: childCount }, () => thread.engineId ?? 'xratu')
                                                ).map((eng, idx) => ({
                                                    id: `${thread.id}-child-${idx}`,
                                                    engineId: eng,
                                                }))}
                                                totalCount={childCount}
                                                maxVisible={3}
                                                size="xs"
                                                language={language}
                                            />
                                        </span>
                                    )}
                                    {selected && prCount > 0 && (
                                        <span className="xratu-thread-mini-badge is-pr" title={labels.surfacePullRequests}>
                                            <GitPullRequest size={11} aria-hidden="true" />{prCount}
                                        </span>
                                    )}
                                    {engines.map(engine => (
                                        <span key={engine} className="xratu-thread-engine-badge" data-engine={engine}
                                            title={engine === 'claude' ? 'Claude Code' : engine === 'codex' ? 'Codex'
                                                : engine === 'opencode' ? 'OpenCode' : labels.engineXratuTitle}>
                                            {engine === 'xratu' ? <XratuLogo size={16} /> : <ProviderIcon id={engine} label={engine} />}
                                        </span>
                                    ))}
                                </span>
                            </div>
                        </>
                    )}
                </button>

                <div className="xratu-thread-hover-actions">
                    {onOrganizeThread && (
                        <button
                            type="button"
                            className={`xratu-thread-action-btn ghost-btn small${thread.settledAt ? ' is-active' : ''}`}
                            aria-label={`${thread.settledAt ? labels.threadUnsettle : labels.threadSettle}: ${thread.title || t('sessionsUntitled')}`}
                            title={thread.settledAt ? labels.threadUnsettle : labels.threadSettle}
                            onClick={(ev) => {
                                ev.preventDefault();
                                ev.stopPropagation();
                                void onOrganizeThread(project.id, thread.id, thread.settledAt ? 'unsettle' : 'settle');
                            }}
                        >
                            {thread.settledAt ? <Undo2 size={13} /> : <Check size={13} />}
                        </button>
                    )}
                    <button
                        type="button"
                        className="xratu-thread-action-btn xratu-thread-more-btn ghost-btn small"
                        aria-label={`${labels.sidebarMoreActions}: ${thread.title || t('sessionsUntitled')}`}
                        title={labels.sidebarMoreActions}
                        onClick={(ev) => openThreadContextMenu(ev, project, thread, isActive)}
                    >
                        <MoreHorizontal size={13} />
                    </button>
                </div>
            </div>
        );
    };

    const content = (
        <aside
            id="desktop-project-navigation"
            className={`session-pop workspace-sidebar desktop-sidebar xratu-sidebar-v2 xratu-sidebar-split${railOnly ? ' is-rail-only' : ''}`}
            aria-label={labels.projects}
            onKeyDown={(event) => {
                if (!wide && event.key === 'Escape') {
                    event.preventDefault();
                    onClose();
                }
            }}
        >
            {wide && !railOnly && <NavigationResize />}

            {/* 1. Top Header Bar (fixed logo + sidebar toggle live in .desktop-brand-anchor, nav arrows beside it) */}
            <header className="workspace-sidebar-brand desktop-sidebar-brand">
                {!railOnly && (
                    <div className="desktop-brand-actions xratu-sidebar-top-nav">
                        {onGoBack && onGoForward && (
                            <div className="desktop-nav-arrows">
                                <button
                                    type="button"
                                    className="ghost-btn small"
                                    disabled={!canGoBack}
                                    aria-label={labels.navBack}
                                    title={labels.navBack}
                                    onClick={onGoBack}
                                >
                                    <BackNavIcon size={14} />
                                </button>
                                <button
                                    type="button"
                                    className="ghost-btn small"
                                    disabled={!canGoForward}
                                    aria-label={labels.navForward}
                                    title={labels.navForward}
                                    onClick={onGoForward}
                                >
                                    <FwdNavIcon size={14} />
                                </button>
                            </div>
                        )}
                        {!wide && (
                            <button type="button" className="ghost-btn small" aria-label={labels.close} title={labels.close} onClick={onClose}>
                                <X size={15} />
                            </button>
                        )}
                    </div>
                )}
            </header>

            {/* 2. Split Columns: Slim Activity Rail + Threads Column (Codex-inspired) */}
            <div className="xratu-sidebar-split-body">
                <nav className="xratu-sidebar-rail" aria-label={labels.application}>
                    <div className="xratu-sidebar-rail-group">
                        <button
                            type="button"
                            className={`xratu-sidebar-rail-btn${!shelfOpen ? ' is-active' : ''}`}
                            aria-label={labels.projects}
                            data-tooltip={labels.projects}
                            onClick={() => {
                                setShelf(null);
                                setProjectFilterId(null);
                            }}
                        >
                            <Home size={15} />
                        </button>
                        {onOpenSettingsSection && (
                            <>
                                <button
                                    type="button"
                                    className="xratu-sidebar-rail-btn"
                                    aria-label={labels.settingsNetwork}
                                    data-tooltip={labels.settingsNetwork}
                                    onClick={() => onOpenSettingsSection('network')}
                                >
                                    <Globe size={16} />
                                </button>
                                <button
                                    type="button"
                                    className="xratu-sidebar-rail-btn"
                                    aria-label={labels.settingsRoutines}
                                    data-tooltip={labels.settingsRoutines}
                                    onClick={() => onOpenSettingsSection('routines')}
                                >
                                    <CalendarClock size={16} />
                                </button>
                                <button
                                    type="button"
                                    className="xratu-sidebar-rail-btn"
                                    aria-label={labels.settingsMcp}
                                    data-tooltip={labels.settingsMcp}
                                    onClick={() => onOpenSettingsSection('mcp')}
                                >
                                    <Blocks size={16} />
                                </button>
                                <button
                                    type="button"
                                    className="xratu-sidebar-rail-btn"
                                    aria-label={labels.settingsEngines}
                                    data-tooltip={labels.settingsEngines}
                                    onClick={() => onOpenSettingsSection('engines')}
                                >
                                    <Bot size={16} />
                                </button>
                            </>
                        )}
                        {(onOpenPullRequests || onOpenUsage || onOpenDownloads) && (
                            <span className="xratu-rail-sep" role="separator" aria-orientation="horizontal" />
                        )}
                        {onOpenPullRequests && (
                            <button
                                type="button"
                                className="xratu-sidebar-rail-btn"
                                aria-label={labels.surfacePullRequests}
                                data-tooltip={labels.surfacePullRequests}
                                disabled={!selectedProject || !selectedFolderAvailable}
                                onClick={onOpenPullRequests}
                            >
                                <GitPullRequest size={15} />
                                {prCount > 0 && <span className="desktop-footer-dot" aria-hidden="true" />}
                            </button>
                        )}
                        {onOpenUsage && (
                            <button
                                type="button"
                                className="xratu-sidebar-rail-btn"
                                aria-label={labels.settingsUsage}
                                data-tooltip={labels.settingsUsage}
                                onClick={onOpenUsage}
                            >
                                <BarChart2 size={15} />
                            </button>
                        )}
                        {onOpenDownloads && (
                            <button
                                type="button"
                                className={`xratu-sidebar-rail-btn${activeDownloads || downloadCount > 0 ? ' has-badge' : ''}`}
                                aria-label={labels.surfaceDownloads}
                                data-tooltip={labels.surfaceDownloads}
                                onClick={onOpenDownloads}
                            >
                                <Download size={15} />
                                {(activeDownloads || downloadCount > 0) && <span className="desktop-footer-dot is-accent" aria-hidden="true" />}
                            </button>
                        )}
                    </div>

                    <div className="xratu-sidebar-rail-bottom">
                        {pluginAction && (
                            <button type="button" className="xratu-sidebar-rail-btn hermes-install"
                                aria-label={pluginLabel} data-tooltip={pluginLabel} disabled={installing} aria-busy={installing}
                                onClick={async () => {
                                    setInstalling(true);
                                    const result = await window.workspace.hermesPlugin(pluginAction).catch(() => 'failed');
                                    if (result === 'failed') onNotify?.(labels.hermesFailed, 'error');
                                    if (result === 'done') {
                                        setPluginAction(undefined);
                                        onNotify?.(labels.hermesDone, 'calm');
                                    }
                                    setInstalling(false);
                                }}>
                                <Download size={16} aria-hidden="true" />
                            </button>
                        )}
                        {onCheckUpdates && appUpdateState && (
                            <AppUpdateButton
                                language={language}
                                state={appUpdateState}
                                onAction={onCheckUpdates}
                                onDiscard={onDiscardUpdate}
                                onOpenNetworkSettings={onOpenSettingsSection
                                    ? () => onOpenSettingsSection('network')
                                    : undefined}
                            />
                        )}
                        <button
                            type="button"
                            className="xratu-sidebar-rail-btn"
                            data-icon-motion="gear"
                            aria-label={labels.settings}
                            data-tooltip={labels.settings}
                            onClick={onOpenSettings}
                        >
                            <Settings size={15} />
                        </button>
                    </div>
                </nav>

                {!railOnly && <div className="xratu-sidebar-main">
                    {/* Search + Filter / Add Project / New Thread action bar */}
                    <div className="xratu-sidebar-toolbar">
                <div className="xratu-sidebar-search-inline">
                    <Search size={14} aria-hidden="true" />
                    <input
                        type="search"
                        dir="auto"
                        value={query}
                        placeholder={language === 'fa' ? 'جستجو' : 'Search'}
                        aria-label={labels.searchThreadsPlaceholder}
                        onChange={(event) => setQuery(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key === 'Escape' && query) {
                                event.preventDefault();
                                event.stopPropagation();
                                setQuery('');
                            }
                        }}
                    />
                    {query && (
                        <button type="button" className="ghost-btn small" aria-label={labels.clearSearch} onClick={() => setQuery('')}>
                            <X size={12} />
                        </button>
                    )}
                </div>

                <div className="xratu-sidebar-toolbar-icons">
                    {projectFilterId && (
                        <button
                            type="button"
                            className="ghost-btn small xratu-sidebar-clear-filter-btn"
                            aria-label={labels.sidebarAllProjects}
                            title={`${labels.sidebarAllProjects}${projectById.get(projectFilterId)?.name ? ` (${projectById.get(projectFilterId)?.name})` : ''}`}
                            onClick={() => setProjectFilterId(null)}
                        >
                            <FilterX size={14} />
                        </button>
                    )}
                    <button
                        type="button"
                        className={`ghost-btn small xratu-sidebar-filter-btn${sidebarPicker === 'projects' || filterActive ? ' active' : ''}`}
                        aria-label={labels.sidebarFilterLabel}
                        title={`${labels.sidebarFilterLabel} · ${labels.addProjectTitle}`}
                        aria-expanded={sidebarPicker === 'projects'}
                        onClick={(event) => {
                            pickerTrigger.current = event.currentTarget;
                            setSidebarPicker(value => value === 'projects' ? null : 'projects');
                        }}
                    >
                        <Folder size={15} />
                    </button>
                    <button
                        type="button"
                        className={`ghost-btn small xratu-sidebar-newchat-btn${sidebarPicker === 'newThread' ? ' active' : ''}`}
                        aria-label={labels.newThread}
                        aria-expanded={sidebarPicker === 'newThread'}
                        title={labels.newThread}
                        disabled={working}
                        onClick={(event) => {
                            pickerTrigger.current = event.currentTarget;
                            setSidebarPicker(value => value === 'newThread' ? null : 'newThread');
                        }}
                    >
                        <SquarePen size={15} />
                    </button>
                </div>
            </div>

            {/* Active filter pills strip when non-default filter is active */}
            {(shelfOpen || projectFilterId) && (
                <div className="xratu-sidebar-active-banner">
                    {shelfOpen ? (
                        <button type="button" className="xratu-sidebar-back-pill" onClick={() => setShelf(null)}>
                            <BackNavIcon size={12} aria-hidden="true" />
                            <span>{shelfLabel}</span>
                        </button>
                    ) : (
                        <div className="xratu-sidebar-filter-chips">
                            {projectFilterId && (
                                <button type="button" className="desktop-eco-chip active" onClick={() => setProjectFilterId(null)}>
                                    <span dir="auto">{projectById.get(projectFilterId)?.name}</span>
                                    <X size={10} />
                                </button>
                            )}
                        </div>
                    )}
                </div>
            )}

            {/* 3. Needs You Attention Banner (when approvals are waiting) */}
            {/* 4. Scrollable Thread Feed (Unified cards by default, or grouped by project) */}
            <div ref={scrollContainerRef} className={`desktop-sidebar-scroll${dragSession ? ' is-drag-active' : ''}`}>
                {searching ? (
                    <section className="xratu-thread-feed" aria-label={t('sessionsSearch')}>
                        {activeSearchResults === null && <p className="desktop-tree-muted" role="status">{t('sessionsSearching')}</p>}
                        {activeSearchResults !== null && activeSearchResults.length === 0 && <p className="desktop-tree-muted">{labels.noThreadsMatch}</p>}
                        {activeSearchResults?.map((hit) => {
                            const proj = projectById.get(hit.projectId);
                            if (!proj) return null;
                            return renderThreadCard({ project: proj, thread: hit, isActive: Boolean(hit.active) });
                        })}
                    </section>
                ) : projects.length === 0 ? (
                    <div className="xratu-sidebar-empty">
                        <p className="desktop-tree-muted">{labels.noProjects}</p>
                    </div>
                ) : layoutMode === 'projects' && !shelfOpen ? (
                    <ul className="desktop-project-tree">
                        {projectGroups.map(([key, members]) => {
                            const current = members.find(entry => entry.id === selectedProject?.id);
                            const project = current ?? members.at(0)!;
                            const isSelected = !!current;
                            const isOpen = expandedProjects[key] ?? true;
                            const projItems = visibleThreads.filter(item => members.some(member => member.id === item.project.id));
                            return (
                                <li key={key} className={`desktop-project-node${isSelected ? ' is-selected' : ''}`}>
                                    <div
                                        className="desktop-project-row"
                                        onContextMenu={(ev) => openProjectContextMenu(ev, project)}
                                    >
                                        <button
                                            type="button"
                                            className="ghost-btn small desktop-project-chevron"
                                            aria-expanded={isOpen}
                                            aria-label={project.name}
                                            onClick={() => setExpandedProjects((curr) => ({ ...curr, [key]: !isOpen }))}
                                        >
                                            {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} className={isRtl ? 'rtl-flip' : undefined} />}
                                        </button>
                                        <button
                                            type="button"
                                            className="desktop-project-trigger"
                                            aria-current={isSelected ? 'true' : undefined}
                                            title={project.path}
                                            disabled={working}
                                            onClick={() => { if (!isSelected) onSelectProject(project.id); }}
                                        >
                                            <ProjectBadge project={project} />
                                            <span className="desktop-project-name">
                                                <bdi dir="auto">{project.scratch ? labels.scratchProjectName : project.group || project.name}</bdi>
                                                {project.pinned && <Pin size={11} aria-label={labels.projectPin} />}
                                            </span>
                                        </button>
                                        <div className="desktop-project-actions">
                                            <button
                                                type="button"
                                                className="ghost-btn small"
                                                aria-label={`${labels.newThread} (${project.name})`}
                                                title={labels.newThread}
                                                disabled={working}
                                                onClick={() => onNewThread(project.id)}
                                            >
                                                <Plus size={13} />
                                            </button>
                                            <button
                                                type="button"
                                                className="ghost-btn small"
                                                aria-label={`${labels.removeProject} (${project.name})`}
                                                title={labels.removeProject}
                                                disabled={working}
                                                onClick={() => onRemoveProject(project.id)}
                                            >
                                                <X size={12} />
                                            </button>
                                        </div>
                                    </div>
                                    {isOpen && (
                                        <div className="xratu-thread-feed is-nested">
                                            {members.length > 1 && members.map(member => (
                                                <button type="button" className="settings-ghost-action" key={member.id}
                                                    title={member.path} onClick={() => onSelectProject(member.id)}
                                                    onContextMenu={event => openProjectContextMenu(event, member)}>
                                                    <ProjectBadge project={member} /><bdi dir="auto">{member.name}</bdi>
                                                </button>
                                            ))}
                                            {projItems.length === 0
                                                ? <p className="desktop-tree-muted">{t('sessionsEmpty')}</p>
                                                : projItems.map(renderThreadCard)}
                                        </div>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                ) : (
                    <div className="xratu-thread-feed" role="list">
                        {threadLoadFailed && !loadingThreads && (
                            <button className="settings-ghost-action" onClick={() => void loadAllThreads()}>{labels.tryAgain}</button>
                        )}
                        {loadingThreads && allThreads.length === 0 && draftCards.length === 0 ? (
                            <p className="desktop-tree-muted" role="status">{t('sessionsLoading')}</p>
                        ) : visibleThreads.length === 0 && draftCards.length === 0 ? (
                            shelfOpen || projectFilterId || query.trim() ? (
                                <p className="desktop-tree-muted xratu-sidebar-empty-text">
                                    {shelf === 'settled' ? labels.sidebarNoSettled : labels.noThreadsMatch}
                                </p>
                            ) : (
                                <div className="xratu-sidebar-empty">
                                    <p className="desktop-tree-muted">{t('sessionsEmpty')}</p>
                                    <button
                                        type="button"
                                        className="ghost-btn xratu-sidebar-empty-btn"
                                        onClick={() => {
                                            if (onOpenAddProject) onOpenAddProject();
                                            else onOpenFolder();
                                        }}
                                    >
                                        <FolderPlus size={14} aria-hidden="true" />
                                        <span>{labels.addProjectTitle}</span>
                                    </button>
                                </div>
                            )
                        ) : (
                            <>
                                {draftCards.map(renderDraftCard)}
                                {draftCards.length > 0 && visibleThreads.length > 0 && (
                                    <div
                                        className="xratu-feed-sep"
                                        role="separator"
                                    />
                                )}
                                {(() => {
                                    if (shelfOpen) return visibleThreads.map(renderThreadCard);
                                    const pinned = visibleThreads.filter((item) => Boolean(item.thread.pinnedAt));
                                    const unpinned = visibleThreads.filter((item) => !item.thread.pinnedAt);
                                    const showDragBounds = Boolean(dragSession) && !shelfOpen;
                                    return (
                                        <>
                                            {showDragBounds && (
                                                <div
                                                    className="xratu-drag-section-label"
                                                    data-pin-drop-zone="true"
                                                    data-drop-active={dropTarget === 'pin-top' || dragVerb === 'pin' ? 'true' : undefined}
                                                >
                                                    <Pin size={10} aria-hidden="true" />
                                                    <span>{labels.threadFilterPinned}</span>
                                                </div>
                                            )}
                                            {pinned.map(renderThreadCard)}
                                            {showDragBounds ? (
                                                <div
                                                    className="xratu-drag-section-label"
                                                    data-active-drop-zone="true"
                                                    data-drop-active={dragVerb === 'unpin' ? 'true' : undefined}
                                                >
                                                    <span>{labels.threadFilterActive}</span>
                                                </div>
                                            ) : pinned.length > 0 && unpinned.length > 0 && (
                                                <div className="xratu-feed-sep" role="separator" />
                                            )}
                                            {unpinned.map(renderThreadCard)}
                                        </>
                                    );
                                })()}
                            </>
                        )}
                    </div>
                )}
                {error && <p role="alert" className="desktop-tree-error">{labels[error]}</p>}
            </div>

            {([
                ['hermes', labels.sidebarHermesRow, hermesThreads.length],
                ['settled', labels.sidebarSettledRow, settledThreads.length],
            ] as const).map(([key, label, count]) => count > 0 && (
                <button
                    key={key}
                    type="button"
                    className={`xratu-sidebar-${key}-bar${shelf === key ? ' active' : ''}`}
                    aria-pressed={shelf === key}
                    onClick={() => setShelf(current => current === key ? null : key)}
                >
                    <span>{label}</span>
                    <span className="xratu-sidebar-settled-right">
                        <span>{count.toLocaleString(isRtl ? 'fa-IR' : 'en')}</span>
                        <ChevronRight size={13} className={isRtl ? 'rtl-flip' : undefined} aria-hidden="true" />
                    </span>
                </button>
            ))}
                </div>}
            </div>
        </aside>
    );

    const portalHost = typeof document !== 'undefined'
        ? (scrollContainerRef.current?.closest('.desktop-app') ?? document.body)
        : null;

    const sidebarPickerOverlay = sidebarPicker && portalHost
        ? createPortal(
            <div
                className="desktop-palette-backdrop xratu-sidebar-picker-backdrop"
                onMouseDown={(ev) => {
                    if (ev.target === ev.currentTarget) {
                        setSidebarPicker(null);
                        pickerTrigger.current?.focus({ preventScroll: true });
                    }
                }}
            >
                <div
                    ref={filterPopoverRef}
                    className={`desktop-palette-dialog xratu-sidebar-picker-dialog${sidebarPicker === 'newThread' ? ' is-new-thread' : ' is-projects'}`}
                    role="dialog"
                    aria-modal="true"
                    aria-label={sidebarPicker === 'newThread' ? labels.newThread : labels.sidebarFilterLabel}
                >
                    <div className="desktop-palette-head xratu-sidebar-picker-head">
                        <Search size={15} className="desktop-palette-search-icon" aria-hidden="true" />
                        <input
                            type="search"
                            className="desktop-palette-input"
                            value={pickerQuery}
                            dir="auto"
                            autoFocus
                            aria-label={labels.searchProjects}
                            placeholder={sidebarPicker === 'newThread'
                                ? (language === 'fa' ? 'جستجو...' : 'Search...')
                                : labels.searchProjects}
                            onChange={(event) => setPickerQuery(event.target.value)}
                        />
                        {pickerQuery && (
                            <button
                                type="button"
                                className="ghost-btn small"
                                aria-label={labels.clearSearch}
                                onClick={() => setPickerQuery('')}
                            >
                                <X size={13} />
                            </button>
                        )}
                    </div>

                    {sidebarPicker === 'newThread' ? (
                        <div className="desktop-palette-list xratu-sidebar-picker-list" role="listbox">
                            <div className="desktop-palette-group">{labels.paletteProjects}</div>
                            {newThreadOptions.length === 0 ? (
                                <p className="desktop-palette-empty">{labels.paletteNoResults}</p>
                            ) : (
                                newThreadOptions.map((entry, idx) => {
                                    const isSelected = idx === pickerIndex;
                                    if (entry.kind === 'scratch') {
                                        return (
                                            <button
                                                key="scratch-new"
                                                type="button"
                                                role="option"
                                                aria-selected={isSelected}
                                                data-picker-row="true"
                                                className={`desktop-palette-row xratu-picker-project-row${isSelected ? ' selected' : ''}`}
                                                onMouseEnter={() => setPickerIndex(idx)}
                                                onClick={() => {
                                                    setSidebarPicker(null);
                                                    onOpenScratch?.();
                                                }}
                                            >
                                                <span className="xratu-monogram-badge is-scratch" aria-hidden="true">
                                                    <MessageSquare size={11} />
                                                </span>
                                                <span className="desktop-palette-row-main">
                                                    <span className="desktop-palette-row-label">{labels.scratchProjectName}</span>
                                                </span>
                                            </button>
                                        );
                                    }
                                    const { project, current } = entry;
                                    const name = project.scratch ? labels.scratchProjectName : project.name;
                                    return (
                                        <button
                                            key={project.id}
                                            type="button"
                                            role="option"
                                            aria-selected={isSelected}
                                            data-picker-row="true"
                                            className={`desktop-palette-row xratu-picker-project-row${isSelected ? ' selected' : ''}`}
                                            onMouseEnter={() => setPickerIndex(idx)}
                                            onClick={() => {
                                                setSidebarPicker(null);
                                                onNewThread(project.id);
                                            }}
                                        >
                                            <ProjectBadge project={project} iconSize={11} />
                                            <span className="desktop-palette-row-main">
                                                <span className="desktop-palette-row-label"><bdi dir="auto">{name}</bdi></span>
                                                {!project.scratch && (
                                                    <span className="desktop-palette-row-detail">
                                                        {current && <><bdi>{labels.sidebarCurrentTag}</bdi>{' · '}</>}
                                                        <bdi dir="ltr">{project.path}</bdi>
                                                    </span>
                                                )}
                                            </span>
                                        </button>
                                    );
                                })
                            )}
                        </div>
                    ) : (
                        <>
                            <div className="xratu-sidebar-picker-controls">
                                <SettingsSegmented<SidebarLayoutMode>
                                    className="is-compact"
                                    label={labels.sidebarViewLabel}
                                    value={layoutMode}
                                    options={[
                                        { value: 'unified', label: labels.sidebarViewUnified },
                                        { value: 'projects', label: labels.sidebarViewByProject },
                                    ]}
                                    onChange={setLayoutMode}
                                />
                                <button
                                    type="button"
                                    className="settings-primary-action xratu-picker-add-project-btn"
                                    aria-label={labels.addProjectTitle}
                                    title={labels.addProjectTitle}
                                    onClick={() => {
                                        setSidebarPicker(null);
                                        if (onOpenAddProject) onOpenAddProject();
                                        else onOpenFolder();
                                    }}
                                >
                                    <FolderPlus size={14} aria-hidden="true" />
                                    <span>{labels.addProjectTitle}</span>
                                </button>
                            </div>
                            <div className="desktop-palette-list xratu-sidebar-picker-list" role="listbox">
                                <div className="desktop-palette-group">{labels.sidebarProjectsManage}</div>
                                {!pickerQuery.trim() && (
                                    <button
                                        type="button"
                                        role="option"
                                        aria-selected={pickerIndex === 0}
                                        data-picker-row="true"
                                        className={`desktop-palette-row xratu-picker-project-row${pickerIndex === 0 ? ' selected' : ''}${projectFilterId === null ? ' is-current-filter' : ''}`}
                                        onMouseEnter={() => setPickerIndex(0)}
                                        onClick={() => {
                                            setProjectFilterId(null);
                                            setSidebarPicker(null);
                                        }}
                                    >
                                        <span className="desktop-palette-row-main">
                                            <span className="desktop-palette-row-label">{labels.sidebarAllProjects}</span>
                                        </span>
                                        {projectFilterId === null && <Check size={13} className="xratu-picker-check" aria-hidden="true" />}
                                    </button>
                                )}
                                {filteredPickerProjects.length === 0 ? (
                                    <p className="desktop-palette-empty">{labels.paletteNoResults}</p>
                                ) : (
                                    filteredPickerProjects.map((proj, idx) => {
                                        const rowIdx = pickerQuery.trim() ? idx : idx + 1;
                                        const isSelected = rowIdx === pickerIndex;
                                        const name = proj.scratch ? labels.scratchProjectName : proj.name;
                                        return (
                                            <div
                                                key={proj.id}
                                                className={`xratu-picker-manage-row${isSelected ? ' selected' : ''}${projectFilterId === proj.id ? ' active' : ''}`}
                                                onMouseEnter={() => setPickerIndex(rowIdx)}
                                                onContextMenu={(ev) => openProjectContextMenu(ev, proj)}
                                            >
                                                <button
                                                    type="button"
                                                    role="option"
                                                    aria-selected={isSelected}
                                                    data-picker-row="true"
                                                    className="desktop-palette-row xratu-picker-project-row"
                                                    onClick={() => {
                                                        setProjectFilterId((cur) => (cur === proj.id ? null : proj.id));
                                                        onSelectProject(proj.id);
                                                        setSidebarPicker(null);
                                                    }}
                                                >
                                                    <ProjectBadge project={proj} iconSize={11} />
                                                    <span className="desktop-palette-row-main">
                                                        <span className="desktop-palette-row-label"><bdi dir="auto">{name}</bdi></span>
                                                        {!proj.scratch && <span className="desktop-palette-row-detail" dir="ltr">{proj.path}</span>}
                                                    </span>
                                                    {projectFilterId === proj.id && <Check size={13} className="xratu-picker-check" aria-hidden="true" />}
                                                </button>
                                                <div className="xratu-picker-manage-actions">
                                                    <button
                                                        type="button"
                                                        className="ghost-btn small"
                                                        aria-label={`${labels.newThread} (${proj.name})`}
                                                        title={labels.newThread}
                                                        onClick={() => { setSidebarPicker(null); onNewThread(proj.id); }}
                                                    >
                                                        <Plus size={13} />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="ghost-btn small"
                                                        aria-label={`${labels.removeProject} (${proj.name})`}
                                                        title={labels.removeProject}
                                                        onClick={() => onRemoveProject(proj.id)}
                                                    >
                                                        <X size={13} />
                                                    </button>
                                                </div>
                                            </div>
                                        );
                                    })
                                )}
                            </div>
                        </>
                    )}

                    <footer className="desktop-palette-foot">
                        <span><kbd>↑</kbd> <kbd>↓</kbd> {labels.paletteNavigate}</span>
                        <span><kbd>Enter</kbd> {labels.paletteSelect}</span>
                        <span><kbd>Esc</kbd> {labels.close}</span>
                    </footer>
                </div>
            </div>,
            portalHost,
        )
        : null;

    const dragOverlay = dragSession && portalHost
        ? createPortal(
            <div
                className="xratu-drag-overlay"
                style={{
                    inlineSize: `${dragSession.width}px`,
                    transform: `translate3d(${Math.round(dragSession.left)}px, ${Math.round(dragSession.clientY - dragSession.offsetY)}px, 0)`,
                }}
                aria-hidden="true"
            >
                <div className="xratu-thread-card is-overlay">
                    <div className="xratu-thread-card-btn">
                        <div className="xratu-thread-card-top">
                            <span className="xratu-thread-project-meta">
                                <ProjectBadge project={dragSession.item.project} />
                                <span className="xratu-thread-project-name">
                                    <bdi dir="auto">
                                        {dragSession.item.project.scratch ? labels.scratchProjectName : dragSession.item.project.name}
                                    </bdi>
                                </span>
                            </span>
                            {dragVerb && (
                                <span className="xratu-drag-verb-pill">
                                    <Pin size={10} />
                                    <span>{dragVerb === 'pin' ? labels.threadPin : labels.threadUnpin}</span>
                                </span>
                            )}
                        </div>
                        <div className="xratu-thread-card-title" dir="auto">
                            {dragSession.item.thread.title || t('sessionsUntitled')}
                        </div>
                    </div>
                </div>
            </div>,
            portalHost,
        )
        : null;

    if (!wide) {
        return <div className="desktop-sidebar-backdrop" onClick={(event) => {
            if (event.target === event.currentTarget) onClose();
        }}>
            {content}
            {sidebarPickerOverlay}
            {dragOverlay}
        </div>;
    }

    return <>
        {content}
        {sidebarPickerOverlay}
        {dragOverlay}
    </>;
}
