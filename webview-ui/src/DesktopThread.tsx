import { hermesAnswer, effectiveHermesTurns, visibleConversation } from '../../packages/engine/src/local/hermesTranscript';
import type { DesktopChildSessionView } from '../../desktop/shared/orchestration-contracts';
import { agentGroupStatus, agentTone, DesktopAgentGroup, isAgentActive } from './DesktopAgentGroup';
import { SubagentAvatarCircles } from './components/SubagentAvatarCircles';
import { DesktopManagedWork } from './DesktopManagedWork';
import {
    AlertTriangle,
    ArrowDown,
    ChevronDown,
    ChevronRight,
    CodeXml,
    Copy,
    Cpu,
    FileDiff,
    Folder,
    FolderOpen,
    Gauge,
    GitFork,
    ListChecks,
    MessageSquareQuote,
    Pause,
    Play,
    RotateCcw,
    Square,
    Target,
    X,
} from 'lucide-react';
import { formatExactDuration, formatResetClock } from './components/CliQuotaBars';
import { ProposedPlanCard } from './components/QuestionCard';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from 'react';
import type { ToastAction, ToastItem } from './DesktopToast';
import { modelFavoriteKey, type ModelFavorite } from '../../src/modelPicker';
import { CLI_ENGINES, isOpenCodeFreeModel } from '../../packages/engine/src/engines/cliEngines';
import { knownModelKnowledge } from '../../packages/engine/src/modelKnowledge';
import { buildTurnDiffTree, type TurnDiffTreeNode } from './turnDiffTree';
import type { ErrorCode, Locale, ProjectedProject, Snapshot } from '../../desktop/shared/contracts';
import type { DesktopSlashCommandView } from '../../desktop/shared/ecosystem-contracts';
import {
    isCliEngineEnabled,
    type CliEngineId,
    type CliEngineStatusView,
    type CliServiceTier,
    type DesktopEngineId,
    type ThreadOrganizeAction,
} from '../../desktop/shared/orchestration-contracts';
import {
    defaultModelPreferences,
    normalizeEndpointUrl,
    pruneThinkingLevels,
    type DiscoveredRuntime,
    type ModelCatalogItem,
    type ThinkingLevelValue,
} from '../../desktop/shared/model-connection';
import type { ComposerModelSelection, DesktopBackgroundJobView, EditReceipt, SteerTurnInput, ThreadSnapshot, TurnMode } from '../../desktop/shared/thread-contracts';
import {
    isAnthropicUnsupportedRegion,
    resolveClaudeSafeProxyRoute,
    type BuiltInProxyStatus,
    type ProxyProviderScope,
    type ProxyRouteSpec,
} from '../../desktop/shared/network';
import {
    defaultDesktopPrefs,
    resolveModelContextWindow,
    type DesktopDownloadView,
} from '../../desktop/shared/workflow-contracts';
import { tryAppendTextAttachment } from './composerDrafts';
import { imageAttachment, imageAttachmentLimit } from '../../desktop/shared/image-attachment';
import { textAttachmentLimit, textFile } from '../../desktop/shared/text-attachment';
import { outputLimit, promptLimit } from '../../desktop/shared/thread-limits';
import { strings } from '../../desktop/shared/strings';
import { describeSkill } from './desktopSkillCopy';
import type { MessageDelegation } from './components/MessageItem';
import { AgentNavigation } from './components/AgentNavigation';
import { BranchPicker } from './components/BranchPicker';
import { ComposerProxyPill } from './components/ComposerProxyPill';
import { InputBar } from './components/InputBar';
import { MessageList } from './components/MessageList';
import { parseTaskListStep, TaskListEditor } from './components/MessageItem';
import { QueuedMessage } from './components/QueuedMessage';
import { useContextMenu, type ContextMenuEntry } from './DesktopContextMenu';
import type { DesktopSettingsSection } from './DesktopSettingsModal';
import {
    SlashContextPopup,
    SlashDoctorPopup,
    SlashHelpPopup,
    SlashStatusPopup,
    type SlashPopupKind,
} from './DesktopSlashPopups';
import type { SurfaceKind } from './DesktopSurfacePanel';
import type { DesktopGitState } from './DesktopWorkspaceCard';
import {
    buildSlashCommandCatalog,
    buildWorkflowPrompt,
    expandSlashCommandTemplate,
    formatThreadAsMarkdown,
    normalizeSlashToken,
    parseEffortArgument,
    parseLoopArgument,
    parseRewindArgument,
    parseSlashSubmission,
    preferredCommandToken,
    resolveSlashCommand,
    type ParsedSlashSubmission,
    type SlashCommandItem,
} from './slashCommands';
import { TranscriptClipboard } from './transcriptClipboard';
import { TranscriptLinks } from './transcriptLinks';
import { renderDesktopMarkdown } from './desktopMarkdown';
import type { ComposerAttachment, ProviderModels, SavedCredential } from './composerTypes';
import {
    catalogFromItems,
    formatDesktopError,
    formatModelDisplayName,
    resolveEffectiveConnection,
    resolveModelForEngineSwitch,
    thinkingStorageKey,
} from './desktopConnections';
import { setSharedCatalog, useSharedCatalogCache } from './modelCatalogClient';
import { isIranianProvider } from '../../packages/engine/src/providerIdentity';
import {
    pendingBatchToApprovalPayload,
    placeSteeringMessages,
    threadStepsToChatSteps,
    turnUsageToComposerUsage,
} from './desktopThreadModel';
import { t } from './i18n';
import { normalizeToolName, type TranscriptPrefs } from './transcriptPrefs';
import { toolArgs } from './components/ToolDetails';
import type { ChatMessage } from './transcriptTypes';
import { markdownProseDirection } from './textDirection';

export interface ProjectDraft {
    prompt: string;
    attachments: ComposerAttachment[];
    requestId?: string;
}
export type RecoverableTurns = Map<string, { id: string; draft: ProjectDraft }>;

export interface ThreadActions {
    decideEdit: (runId: string, editId: string, approve: boolean) => Promise<boolean>;
    restoreEdit: (runId: string, editId: string) => Promise<boolean>;
    focusPrompt: () => HTMLTextAreaElement | null;
    compact: (focus?: string) => Promise<void>;
    appendReviewComment: (comment: string) => void;
}

export interface DesktopSlashHostActions {
    onOpenSideChat: (parentSessionId: string | null, question?: string) => Promise<void>;
    onNewThread: () => Promise<void>;
    onForkThreadWithTitle: (sessionId: string, title?: string) => Promise<boolean>;
    onRenameThread: (sessionId: string, title: string) => Promise<boolean>;
    onOrganizeThread: (sessionId: string, action: ThreadOrganizeAction) => Promise<boolean>;
    onOpenSurface: (kind: SurfaceKind) => void;
    onToggleTerminal: (command?: string) => void;
    onOpenBrowserUrl: (url?: string) => void;
    onOpenUsage: () => void;
    onOpenPullRequests: (linkUrl?: string) => void;
    onCreateWorktree: (branch?: string) => Promise<void>;
    onOpenSettingsSection: (section: DesktopSettingsSection) => void;
    onSwitchTheme: (arg: string) => boolean;
    onSwitchLocale: (next?: Locale) => void;
    onToggleOffline: (force?: boolean) => Promise<void>;
    onProxyCommand: (arg: string) => Promise<void>;
}

export interface EmbeddedSideChatConfig {
    parentTitle: string;
    initialPrompt?: string;
    onInitialPromptSent?: () => void;
    onPromote: () => void;
}

export const initialDraft: ProjectDraft = { prompt: '', attachments: [] };
const attachmentLimits = { image: imageAttachmentLimit, text: textAttachmentLimit };
const directionOfText = (text: string) => markdownProseDirection(text) ?? 'auto';
const copyToClipboard = (text: string) => window.workspace.copyToClipboard(text);
const liveToolTailLimit = 60_000;

function LegacyFilesRead({ paths, label }: { paths?: string[]; label: string }) {
    if (!paths?.length) return null;
    return <details className="completed-steps">
        <summary><span>{label} ({paths.length})</span></summary>
        <div className="compact-step-list">
            {paths.map((filePath) => (
                <div key={filePath} className="compact-step">
                    <code dir="ltr">{filePath}</code>
                </div>
            ))}
        </div>
    </details>;
}

function formatEngineDisplayName(engineId: DesktopEngineId): string {
    if (engineId === 'claude') return 'Claude Code';
    if (engineId === 'codex') return 'Codex';
    if (engineId === 'opencode') return 'OpenCode';
    if (engineId === 'antigravity') return 'Antigravity';
    return 'Xratu';
}

function formatReasoningDisplayName(level: string | null | undefined, language: Locale): string {
    if (!level) return language === 'fa' ? 'خودکار' : 'Auto';
    const map: Record<string, string> = {
        off: 'Off',
        none: 'Off',
        minimal: 'Minimal',
        low: 'Low',
        medium: 'Medium',
        high: 'High',
        xhigh: 'XHigh',
        max: 'Max',
        ultra: 'Ultra',
    };
    return map[level.toLowerCase()] ?? level;
}

function formatTransitionModelName(modelId: string): string {
    const clean = modelId.trim();
    if (!clean) return '-';
    const tail = clean.includes('/') ? (clean.split('/').pop() ?? clean) : clean;
    return tail
        .replace(/^gpt-(\d+(?:\.\d+)?)-([a-z]+)/i, (_, v: string, name: string) => `GPT ${v} ${name[0].toUpperCase()}${name.slice(1)}`)
        .replace(/^claude-([a-z]+)-(\d+)-(\d+)/i, (_, family: string, maj: string, min: string) => `Claude ${family[0].toUpperCase()}${family.slice(1)} ${maj}.${min}`);
}

function isRestorableReceipt(edit: EditReceipt): boolean {
    return edit.state === 'applied' && edit.toolName !== 'claude' && edit.toolName !== 'codex' && edit.toolName !== 'opencode' && edit.toolName !== 'antigravity';
}

function TurnChangesTree({
    nodes,
    depth,
    expanded,
    onToggleDir,
    canRestore,
    labels,
    onRestore,
    onOpenFile,
}: {
    nodes: TurnDiffTreeNode[];
    depth: number;
    expanded: ReadonlySet<string>;
    onToggleDir: (dirPath: string) => void;
    canRestore: boolean;
    labels: typeof strings.en;
    onRestore: (editId: string) => void;
    onOpenFile?: (relativePath: string) => void;
}) {
    return (
        <>
            {nodes.map((node) => {
                const indentStyle = { paddingInlineStart: `${depth * 14}px` };
                if (node.kind === 'directory') {
                    const isExpanded = expanded.has(node.path);
                    return (
                        <div key={`dir:${node.path}`} className="desktop-turn-changes-dir-group">
                            <button
                                type="button"
                                className="desktop-turn-changes-dir"
                                style={indentStyle}
                                aria-expanded={isExpanded}
                                onClick={() => onToggleDir(node.path)}
                            >
                                {isExpanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                                {isExpanded ? <FolderOpen size={12} aria-hidden="true" /> : <Folder size={12} aria-hidden="true" />}
                                <span className="desktop-turn-changes-dir-name" dir="ltr">{node.name}</span>
                                <span className="desktop-turn-changes-stat" dir="ltr">
                                    <span className="add">+{node.stat.added}</span>{' '}
                                    <span className="del">-{node.stat.removed}</span>
                                </span>
                            </button>
                            {isExpanded && (
                                <TurnChangesTree
                                    nodes={node.children}
                                    depth={depth + 1}
                                    expanded={expanded}
                                    onToggleDir={onToggleDir}
                                    canRestore={canRestore}
                                    labels={labels}
                                    onRestore={onRestore}
                                    onOpenFile={onOpenFile}
                                />
                            )}
                        </div>
                    );
                }
                return (
                    <div key={node.edit.id} className="desktop-turn-changes-file" style={indentStyle}>
                        {onOpenFile ? (
                            <button
                                type="button"
                                className="desktop-turn-changes-file-btn"
                                title={node.path}
                                onClick={() => onOpenFile(node.path)}
                            >
                                <code dir="ltr">{node.name}</code>
                            </button>
                        ) : (
                            <code dir="ltr" title={node.path}>{node.name}</code>
                        )}
                        <span className="desktop-turn-changes-stat" dir="ltr">
                            <span className="add">+{node.stat.added}</span>{' '}
                            <span className="del">-{node.stat.removed}</span>
                        </span>
                        {canRestore && isRestorableReceipt(node.edit) && (
                            <button
                                type="button"
                                className="ghost-btn small"
                                title={labels.restoreEdit}
                                aria-label={`${labels.restoreEdit} ${node.path}`}
                                onClick={() => onRestore(node.edit.id)}
                            >
                                <RotateCcw size={12} />
                            </button>
                        )}
                    </div>
                );
            })}
        </>
    );
}

function TurnChangesSummary({
    edits,
    labels,
    canRestore,
    onRestore,
    onViewChanges,
    onOpenFile,
}: {
    edits: EditReceipt[];
    labels: typeof strings.en;
    canRestore: boolean;
    onRestore: (editId: string) => void;
    onViewChanges?: () => void;
    onOpenFile?: (relativePath: string) => void;
}) {
    const visible = useMemo(
        () => edits.filter((e) => e.state !== 'pending' && e.state !== 'approved'),
        [edits],
    );
    const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
    const tree = useMemo(() => buildTurnDiffTree(visible), [visible]);
    if (!visible.length) return null;

    const applied = visible.filter((e) => e.state === 'applied');
    const appliedFileCount = new Set(applied.map((e) => e.diff.file.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || e.id)).size;
    const restored = visible.filter((e) => e.state === 'restored');
    const restoredFileCount = new Set(restored.map((e) => e.diff.file.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || e.id)).size;
    const problems = visible.filter((e) => e.state === 'conflict' || e.state === 'failed' || e.state === 'interrupted');
    const denied = visible.filter((e) => e.state === 'denied');
    const totalAdded = visible.reduce((sum, e) => sum + e.diff.added, 0);
    const totalRemoved = visible.reduce((sum, e) => sum + e.diff.removed, 0);

    const statusLine = applied.length > 0
        ? (appliedFileCount === 1 ? labels.editApplied : `${labels.editApplied} (${appliedFileCount})`)
        : restored.length > 0
            ? (restoredFileCount === 1 ? labels.editRestored : `${labels.editRestored} (${restoredFileCount})`)
            : problems.length > 0
                ? (problems[0].state === 'conflict' ? labels.editConflict
                    : problems[0].state === 'failed' ? labels.editFailed : labels.editInterrupted)
                : denied.length > 0 ? labels.editDenied : labels.turnEditedSummary;

    const toggleDir = (dirPath: string) => {
        setExpandedDirs((prev) => {
            const next = new Set(prev);
            if (next.has(dirPath)) next.delete(dirPath);
            else next.add(dirPath);
            return next;
        });
    };

    return <div className="desktop-turn-changes">
        <div className="desktop-turn-changes-head">
            <CodeXml size={13} aria-hidden="true" />
            <span className="desktop-turn-changes-label" role="status">{statusLine}</span>
            <span className="desktop-turn-changes-stat" dir="ltr">
                <span className="add">+{totalAdded}</span>{' '}
                <span className="del">-{totalRemoved}</span>
            </span>
            <div className="desktop-turn-changes-actions">
                {canRestore && applied.length === 1 && isRestorableReceipt(applied[0]) && (
                    <button type="button" className="ghost-btn small" title={labels.restoreEdit} aria-label={labels.restoreEdit} onClick={() => onRestore(applied[0].id)}>
                        <RotateCcw size={12} />
                    </button>
                )}
                {onViewChanges && (
                    <button
                        type="button"
                        className="ghost-btn small desktop-turn-changes-view-btn"
                        aria-label={labels.viewChanges}
                        title={labels.viewChanges}
                        onClick={onViewChanges}
                    >
                        <FileDiff size={13} />
                    </button>
                )}
            </div>
        </div>
        {tree.length > 0 && (
            <div className="desktop-turn-changes-files">
                <TurnChangesTree
                    nodes={tree}
                    depth={0}
                    expanded={expandedDirs}
                    onToggleDir={toggleDir}
                    canRestore={canRestore}
                    labels={labels}
                    onRestore={onRestore}
                    onOpenFile={onOpenFile}
                />
            </div>
        )}
    </div>;
}

export function DesktopThread({
    project, threadKey, selectedSessionId, language, snapshot, proxyStatus, gitState, terminals, draft, scrollPositions, threadCache, onCacheThreadSnapshot, onPromoteDraft, recoverableTurns, childSessions,
    onDraftChange, onRecovered, onSnapshotChange, settingsOpen, serviceRecoverySeq = 0, typographyKey,
    onOpenModelSettings, onOpenNetworkSettings, onOpenChanges, onOpenAgents, onOpenFile,
    browserPreview, downloads, backgroundJobs, onOpenDownloads, onOpenBackgroundJob,
    onForkThread, onOpenForkSource, onRefreshGit,
    onThreadSnapshot, onBusyChange, onNotify, actionsRef, slashHost, embeddedSideChat,
}: {
    project: ProjectedProject;
    threadKey: string;
    selectedSessionId?: string;
    language: Locale;
    snapshot?: Snapshot;
    proxyStatus?: BuiltInProxyStatus | null;
    childSessions?: readonly DesktopChildSessionView[];
    gitState?: DesktopGitState;
    terminals?: Array<{ info: { terminalId: string; title: string; projectId: string }; output: string }>;
    draft: ProjectDraft;
    recoverableTurns: RecoverableTurns;
    scrollPositions: Map<string, number>;
    threadCache?: Map<string, ThreadSnapshot>;
    onCacheThreadSnapshot?: (next?: ThreadSnapshot) => void;
    onPromoteDraft?: (fromKey: string, toSessionId: string, draft?: ProjectDraft) => void;
    onDraftChange: (id: string, change: SetStateAction<ProjectDraft>) => void;
    onRecovered: () => void;
    onSnapshotChange: (next: Snapshot) => void;
    typographyKey: string;
    settingsOpen?: boolean;
    serviceRecoverySeq?: number;
    onOpenModelSettings: () => void;
    onOpenNetworkSettings: (opts?: { autoScanClients?: boolean }) => void;
    onOpenChanges?: () => void;
    onOpenAgents?: (id: string, trigger?: HTMLButtonElement) => void;
    onOpenFile?: (relativePath: string) => void;
    browserPreview?: ReactNode;
    downloads?: readonly DesktopDownloadView[];
    backgroundJobs?: readonly DesktopBackgroundJobView[];
    onOpenDownloads?: (id: string) => void;
    onOpenBackgroundJob?: (jobId: string) => void;
    onForkThread?: (projectId: string, sessionId: string) => Promise<boolean>;
    onOpenForkSource?: (projectId: string, sessionId: string) => void;
    onRefreshGit?: () => void;
    onThreadSnapshot?: (thread?: ThreadSnapshot) => void;
    onBusyChange?: (busy: boolean) => void;
    onNotify?: (
        message: string,
        tone?: ToastItem['tone'],
        extra?: Pick<ToastItem, 'detail' | 'actions' | 'actionLabel' | 'onAction'>,
    ) => void;
    actionsRef?: React.MutableRefObject<ThreadActions | null>;
    slashHost?: DesktopSlashHostActions;
    embeddedSideChat?: EmbeddedSideChatConfig;
}) {
    const projectId = project.id;
    const labels = strings[language];
    const { openMenu } = useContextMenu();
    const scroll = useRef<HTMLDivElement>(null);
    const transcriptContent = useRef<HTMLDivElement>(null);
    const initialPosition = useRef(scrollPositions.get(threadKey));
    const following = useRef(initialPosition.current === undefined);
    const restored = useRef(false);
    const [readingHistory, setReadingHistory] = useState(false);
    const previousTranscriptTop = useRef(0);
    const [awayFromEnd, setAwayFromEnd] = useState(!following.current);
    const [expandedErrorDetailId, setExpandedErrorDetailId] = useState<string | null>(null);
    const notifiedFailedIdsRef = useRef<Set<string>>(new Set());
    const seededFailedSessionRef = useRef<string | null>(null);
    const composer = useRef<HTMLDivElement>(null);
    const focusPrompt = useCallback(() => composer.current?.querySelector('textarea') ?? null, []);

    const [detectedCliEngines, setDetectedCliEngines] = useState<CliEngineStatusView[]>([]);
    const [localRuntimes, setLocalRuntimes] = useState<DiscoveredRuntime[]>([]);
    const lastLocalDiscoveryRef = useRef(0);
    const refreshLocalRuntimes = useCallback((force = false) => {
        const now = Date.now();
        if (!force && now - lastLocalDiscoveryRef.current < 30_000) return;
        lastLocalDiscoveryRef.current = now;
        void window.workspace.discoverLocalRuntimes().then((reply) => {
            if (mounted.current && reply.status === 'discoveredRuntimes') {
                setLocalRuntimes(reply.runtimes.filter((r) => r.models.length > 0));
            }
        }).catch(() => undefined);
    }, []);
    const cliDetectKey = useMemo(() => JSON.stringify([
        snapshot?.engineConfig?.customPaths ?? null,
        snapshot?.engineConfig?.enabledEngines ?? null,
        snapshot?.engineConfig?.disabledEngines ?? null,
        snapshot?.engineConfig?.hiddenEngines ?? null,
        snapshot?.engineConfig?.antigravityAuth ?? null,
    ]), [
        snapshot?.engineConfig?.antigravityAuth,
        snapshot?.engineConfig?.customPaths,
        snapshot?.engineConfig?.disabledEngines,
        snapshot?.engineConfig?.enabledEngines,
        snapshot?.engineConfig?.hiddenEngines,
    ]);
    const cliDetectRequest = useRef(0);
    const cliDetectPending = useRef(false);
    const refreshDetectedCliEngines = useCallback(async () => {
        cliDetectRequest.current++;
        if (cliDetectPending.current) return;

        cliDetectPending.current = true;
        try {
            let request: number;
            do {
                request = cliDetectRequest.current;
                const reply = await window.workspace.detectCliEngines().catch(() => undefined);
                if (mounted.current && request === cliDetectRequest.current && reply?.status === 'cliEngines') {
                    setDetectedCliEngines(reply.engines);
                }
                // Changes during a probe share a single follow-up using the latest configuration.
            } while (mounted.current && request !== cliDetectRequest.current);
        } finally {
            cliDetectPending.current = false;
        }
    }, []);
    useEffect(() => {
        void refreshDetectedCliEngines();
    }, [cliDetectKey, refreshDetectedCliEngines]);
    useEffect(() => {
        return window.workspace.onServiceEvent((ev) => {
            if (ev.type === 'snapshotChanged' || (ev.type === 'antigravityAuthProgress' && ev.state.phase === 'signed_in')) {
                void refreshDetectedCliEngines();
            }
        });
    }, [refreshDetectedCliEngines]);
    useEffect(() => {
        refreshLocalRuntimes(true);
    }, [refreshLocalRuntimes]);

    const availableEngines = useMemo<DesktopEngineId[]>(() => {
        const list: DesktopEngineId[] = ['xratu'];
        const cfg = snapshot?.engineConfig;
        const detectedById = new Map(detectedCliEngines.map((e) => [e.id, e]));
        for (const desc of CLI_ENGINES) {
            const status = detectedById.get(desc.id);
            if (isCliEngineEnabled(cfg, desc.id, status?.available)) {
                list.push(desc.id);
            }
        }
        return list;
    }, [detectedCliEngines, snapshot?.engineConfig]);

    const [claudeNoticeDismissedKey, setClaudeNoticeDismissedKey] = useState<string | null>(() => {
        try {
            return window.localStorage.getItem('xratu.claudeStaticIpNoticeDismissed') === '1' ? 'default' : null;
        } catch {
            return null;
        }
    });
    const dismissClaudeNotice = useCallback((noticeKey: string) => {
        setClaudeNoticeDismissedKey(noticeKey);
        if (noticeKey === 'default') {
            try { window.localStorage.setItem('xratu.claudeStaticIpNoticeDismissed', '1'); } catch { /* ignore */ }
        }
    }, []);
    const savedConnections = useMemo(() => snapshot?.connections ?? [], [snapshot?.connections]);
    const modelPrefs = snapshot?.modelPrefs ?? defaultModelPreferences;
    const desktopPrefs = snapshot?.desktopPrefs ?? defaultDesktopPrefs;

    const catalogCache = useSharedCatalogCache();
    const [browsedProvider, setBrowsedProvider] = useState<ProviderModels | null>(null);
    const [refreshingModels, setRefreshingModels] = useState(false);
    const [selectingModel, setSelectingModel] = useState(false);
    const [modelError, setModelError] = useState<string>();
    const [optimisticComposerModel, setOptimisticComposerModel] = useState<{
        projectId: string;
        sessionId: string | null;
        selection: ComposerModelSelection;
    } | null>(null);
    const lastEngineSelectionRef = useRef<Partial<Record<DesktopEngineId, { model: string; connectionId?: string }>>>({});
    const pendingComposerModelRef = useRef<{
        projectId: string;
        sessionId: string | null;
        threadKey: string;
        isNewSession: boolean;
        selection: ComposerModelSelection;
    } | null>(null);
    const flushingComposerModelRef = useRef(false);
    const projectIdRef = useRef(projectId);
    projectIdRef.current = projectId;
    const selectedSessionIdRef = useRef<string | null>(selectedSessionId ?? null);
    selectedSessionIdRef.current = selectedSessionId ?? null;
    const threadCacheKey = `${projectId}:${selectedSessionId ?? ''}`;
    const [threadState, setThreadState] = useState<ThreadSnapshot | undefined>(() => threadCache?.get(threadCacheKey));
    const prevThreadKeyRef = useRef(threadKey);
    if (prevThreadKeyRef.current !== threadKey) {
        prevThreadKeyRef.current = threadKey;
        initialPosition.current = scrollPositions.get(threadKey);
        following.current = initialPosition.current === undefined;
        restored.current = false;
    }
    const threadMatchesKey = Boolean(
        threadState
        && threadState.projectId === projectId
        && (!selectedSessionId || threadState.sessionId === selectedSessionId),
    );
    const rawThread = threadMatchesKey ? threadState : threadCache?.get(threadCacheKey);
    const displayMessages = useMemo(() => rawThread && visibleConversation(rawThread.messages), [rawThread?.messages]);
    const thread = useMemo(() => {
        if (!rawThread || displayMessages === rawThread.messages || !displayMessages) return rawThread;
        const run = rawThread.run;
        const turn = run && effectiveHermesTurns(rawThread.messages).get(run.id);
        return { ...rawThread, messages: displayMessages, run: run && turn
            ? { ...run, text: hermesAnswer(run.text, turn, true), steps: [], filesRead: [] }
            : run };
    }, [rawThread, displayMessages]);
    const optimisticMatchesThread = Boolean(
        optimisticComposerModel
        && optimisticComposerModel.projectId === projectId
        && optimisticComposerModel.sessionId === (selectedSessionId ?? null),
    );
    const composerModel = (optimisticMatchesThread ? optimisticComposerModel?.selection : undefined) ?? thread?.composerModel;
    const effective = useMemo(
        () => resolveEffectiveConnection(snapshot, project, composerModel),
        [snapshot, project, composerModel],
    );
    const writeThreadCache = useCallback((next?: ThreadSnapshot) => {
        if (!next?.projectId) return;
        if (onCacheThreadSnapshot) {
            onCacheThreadSnapshot(next);
            return;
        }
        if (!threadCache) return;
        if (next.sessionId) {
            const exactKey = `${next.projectId}:${next.sessionId}`;
            threadCache.delete(exactKey);
            threadCache.set(exactKey, next);
        }
        const projectKey = `${next.projectId}:`;
        threadCache.delete(projectKey);
        threadCache.set(projectKey, next);
        while (threadCache.size > 80) {
            const oldest = threadCache.keys().next().value;
            if (!oldest) break;
            threadCache.delete(oldest);
        }
    }, [onCacheThreadSnapshot, threadCache]);
    const setThread = useCallback((next: SetStateAction<ThreadSnapshot | undefined>) => {
        setThreadState((prev) => {
            const resolved = typeof next === 'function' ? next(prev) : next;
            if (resolved) writeThreadCache(resolved);
            return resolved;
        });
    }, [writeThreadCache]);

    const activeEngine: DesktopEngineId = composerModel?.engineId
        ?? thread?.run?.engineId
        ?? (thread?.model || thread?.messages.length ? thread.engineId : undefined)
        ?? (project.modelOverride ? 'xratu' : project.defaultCli?.engineId)
        ?? snapshot?.engineConfig?.activeEngine
        ?? 'xratu';
    const isCliEngine = activeEngine !== 'xratu';
    const cliEngineDisplay = activeEngine === 'claude'
        ? 'Claude Code'
        : activeEngine === 'codex'
            ? 'Codex'
            : activeEngine === 'opencode'
                ? 'OpenCode'
                : activeEngine === 'antigravity'
                    ? 'Antigravity'
                    : null;
    const selectedCliModel = isCliEngine
        ? (
            (composerModel?.engineId === activeEngine ? composerModel.model : undefined)
            ?? (thread?.engineId === activeEngine && thread?.model ? thread.model : undefined)
            ?? (project.defaultCli?.engineId === activeEngine ? project.defaultCli.model : undefined)
            ?? snapshot?.engineConfig?.cliModels?.[activeEngine]
            ?? 'default'
        )
        : undefined;
    const cliEngineModels = useMemo(() => {
        const map: Partial<Record<CliEngineId, Array<{
            id: string;
            label: string;
            provider?: string;
            free?: boolean;
            contextWindow?: number;
            supportsVision?: boolean;
            supportsTools?: boolean;
            supportsReasoning?: boolean;
            reasoningLevels?: ThinkingLevelValue[];
        }>>> = {};
        for (const eng of detectedCliEngines) {
            if (eng.models && eng.models.length > 0) {
                map[eng.id] = eng.models;
            }
        }
        return map;
    }, [detectedCliEngines]);

    const selectedCliModelLabel = useMemo(() => {
        if (!isCliEngine || !selectedCliModel) return undefined;
        if (selectedCliModel === 'default') return cliEngineDisplay ?? activeEngine;
        const discovered = cliEngineModels[activeEngine]?.find((m) => m.id === selectedCliModel);
        if (discovered) return formatModelDisplayName(discovered.id, discovered.label);
        const desc = CLI_ENGINES.find((e) => e.id === activeEngine);
        const match = desc?.models.find((m) => m.id === selectedCliModel);
        return formatModelDisplayName(selectedCliModel, match?.label);
    }, [activeEngine, cliEngineDisplay, cliEngineModels, isCliEngine, selectedCliModel]);
    const [error, setError] = useState<{ code: ErrorCode; detailKey?: string; detail?: string }>();
    const [reloadNonce, setReloadNonce] = useState(0);
    const [busy, setBusy] = useState(false);
    const [compacting, setCompacting] = useState(false);
    const [stateDividersByThread, setStateDividersByThread] = useState<
        Record<string, Array<{ id: string; afterCount: number; text: string; createdAt: number }>>
    >({});
    const lastCommittedConfigRef = useRef<
        Record<string, { engine: DesktopEngineId; model: string; thinkingLevel: string | null }>
    >({});
    const configThreadKey = thread?.sessionId || threadKey;
    const recordTransitionDivider = useCallback((text: string, afterCount: number, bucketKey: string) => {
        if (afterCount <= 0 || !text.trim()) return;
        setStateDividersByThread((prev) => {
            const list = prev[bucketKey] ?? [];
            const last = list.at(-1);
            if (last && last.afterCount === afterCount && last.text === text) return prev;
            const entry = {
                id: `divider:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`,
                afterCount,
                text,
                createdAt: Date.now(),
            };
            return { ...prev, [bucketKey]: [...list.slice(-24), entry] };
        });
    }, []);
    const defaultThreadMode: TurnMode = embeddedSideChat ? 'plan' : thread?.defaultMode ?? (!thread?.messages.length ? project.defaultMode : undefined) ?? 'full';
    const modeThreadKey = selectedSessionId ? `${projectId}:${selectedSessionId}` : threadKey;
    const [modeByThread, setModeByThread] = useState<Record<string, TurnMode>>({});
    const [lastBuildModeByThread, setLastBuildModeByThread] = useState<Record<string, Exclude<TurnMode, 'plan'>>>({});
    const mode: TurnMode = modeByThread[modeThreadKey] ?? defaultThreadMode;
    const lastBuildMode: Exclude<TurnMode, 'plan'> = lastBuildModeByThread[modeThreadKey] ?? 'full';
    const setMode = useCallback((next: TurnMode) => {
        setModeByThread((prev) => (prev[modeThreadKey] === next ? prev : { ...prev, [modeThreadKey]: next }));
        if (next !== 'plan') {
            setLastBuildModeByThread((prev) => (prev[modeThreadKey] === next ? prev : { ...prev, [modeThreadKey]: next }));
        }
    }, [modeThreadKey]);
    const setLastBuildMode = useCallback((next: Exclude<TurnMode, 'plan'>) => {
        setLastBuildModeByThread((prev) => (prev[modeThreadKey] === next ? prev : { ...prev, [modeThreadKey]: next }));
    }, [modeThreadKey]);
    const [claudeFastMode, setClaudeFastMode] = useState<boolean>(() => Boolean(snapshot?.engineConfig?.fastMode?.claude));
    const [codexServiceTier, setCodexServiceTier] = useState<CliServiceTier>(() => snapshot?.engineConfig?.fastMode?.codex ?? 'standard');
    const [dismissedSuggestionKey, setDismissedSuggestionKey] = useState<string | null>(null);
    const [projectFiles, setProjectFiles] = useState<{ names: string[]; status?: 'unavailable' | 'truncated' }>();
    const [skills, setAvailableSkills] = useState<Array<{ name: string; description: string; source?: string }>>([]);
    const availableSkills = useMemo(
        () => skills.map((skill) => ({ ...skill, description: describeSkill(skill, language) })),
        [language, skills],
    );
    const [discoveredSlash, setDiscoveredSlash] = useState<DesktopSlashCommandView[]>([]);
    const [activeSlashPopup, setActiveSlashPopup] = useState<SlashPopupKind | null>(null);
    const [openModelPickerNonce, setOpenModelPickerNonce] = useState(0);
    const [editingQueuedItem, setEditingQueuedItem] = useState<{ id: string; text: string } | null>(null);
    const [dismissedInterruptedId, setDismissedInterruptedId] = useState<string | null>(null);
    const [branchPickerOpen, setBranchPickerOpen] = useState(false);
    const [taskChipOpen, setTaskChipOpen] = useState(false);
    const [gitBranches, setGitBranches] = useState<string[] | null>(null);
    const submitting = useRef(false);
    const mounted = useRef(true);
    const latestDraft = useRef(draft);
    latestDraft.current = draft;
    const lastSeq = useRef(0);
    const lastThreadUpdateSeq = useRef(0);
    const activeSessionIdRef = useRef<string | null>(selectedSessionId ?? thread?.sessionId ?? null);
    activeSessionIdRef.current = selectedSessionId ?? thread?.sessionId ?? null;
    const latestRunRef = useRef<{ projectId: string; sessionId: string | null; runId: string | null }>({
        projectId,
        sessionId: thread?.sessionId ?? selectedSessionId ?? null,
        runId: thread?.run?.id ?? null,
    });
    latestRunRef.current = {
        projectId: thread?.projectId ?? projectId,
        sessionId: thread?.sessionId ?? selectedSessionId ?? null,
        runId: thread?.run?.id ?? null,
    };
    const browseSeq = useRef(0);
    const initialSidePromptSentRef = useRef(false);

    const active = thread?.run;
    useEffect(() => {
        if (!thread?.sessionId || !active?.mode) return;
        const activeKey = `${thread.projectId}:${thread.sessionId}`;
        setModeByThread((prev) => (prev[activeKey] === active.mode ? prev : { ...prev, [activeKey]: active.mode }));
        if (active.mode !== 'plan') {
            const buildMode = active.mode;
            setLastBuildModeByThread((prev) => (prev[activeKey] === buildMode ? prev : { ...prev, [activeKey]: buildMode }));
        }
    }, [active?.id, active?.mode, thread?.projectId, thread?.sessionId]);

    const isOriginActive = useCallback((origin: { projectId: string; sessionId: string | null; allowNewSession?: boolean; replySessionId?: string | null }) => {
        if (projectIdRef.current !== origin.projectId) return false;
        const currentSid = selectedSessionIdRef.current ?? activeSessionIdRef.current;
        if (origin.sessionId) return currentSid === origin.sessionId;
        if (!origin.allowNewSession) return currentSid === null;
        return currentSid === null || (Boolean(origin.replySessionId) && currentSid === origin.replySessionId);
    }, []);

    const applyCommandThreadReply = useCallback((
        replyThread: ThreadSnapshot,
        origin: { projectId: string; sessionId: string | null; startSeq: number; allowNewSession?: boolean },
    ): boolean => {
        if (!mounted.current) return false;
        if (!isOriginActive({ ...origin, replySessionId: replyThread.sessionId })) {
            return false;
        }
        let applied = true;
        setThread((prev) => {
            if (
                lastSeq.current > origin.startSeq
                && prev
                && prev.projectId === replyThread.projectId
                && prev.sessionId === replyThread.sessionId
            ) {
                applied = false;
                return prev;
            }
            return replyThread;
        });
        if (applied) {
            latestRunRef.current = {
                projectId: replyThread.projectId,
                sessionId: replyThread.sessionId ?? null,
                runId: replyThread.run?.id ?? null,
            };
        }
        return true;
    }, [isOriginActive, setThread]);
    const lastMessage = thread?.messages.at(-1);
    const activeCacheKey = effective?.connectionId ?? effective?.endpoint ?? '';

    const activeCatalog = useMemo(
        () => catalogFromItems(
            activeCacheKey ? catalogCache[activeCacheKey] : undefined,
            effective ? [effective.model] : [],
        ),
        [activeCacheKey, catalogCache, effective],
    );

    const pickerCredentials: SavedCredential[] = useMemo(() => (
        savedConnections.map((conn) => ({
            id: conn.id,
            providerId: conn.providerId,
            baseUrl: conn.endpoint,
            maskedKey: conn.maskedKey ?? '',
            label: conn.label,
            active: conn.id === effective?.connectionId,
        }))
    ), [effective?.connectionId, savedConnections]);

    const [optimisticThinking, setOptimisticThinking] = useState<Record<string, ThinkingLevelValue | null>>({});
    const thinkingWriteSeqRef = useRef(0);

    const currentThinkingKey = isCliEngine
        ? `engine:${activeEngine}::${selectedCliModel || 'default'}`
        : (effective
            ? thinkingStorageKey(effective.connectionId, effective.endpoint, effective.model)
            : '');
    const currentThinkingLevel: ThinkingLevelValue | null = currentThinkingKey
        ? (Object.prototype.hasOwnProperty.call(optimisticThinking, currentThinkingKey)
            ? optimisticThinking[currentThinkingKey]
            : (modelPrefs.thinkingLevels[currentThinkingKey] ?? null))
        : null;

    const effectiveModelCapabilities = useMemo(() => {
        if (!isCliEngine) return activeCatalog.capabilities;
        const modelKey = selectedCliModel || 'default';
        const discovered = cliEngineModels[activeEngine]?.find((m) => m.id === modelKey);
        const staticEntry = CLI_ENGINES.find((e) => e.id === activeEngine)?.models.find((m) => m.id === modelKey);
        const bareModel = modelKey.includes('/') ? modelKey.slice(modelKey.indexOf('/') + 1) : modelKey;
        const knowledge = modelKey !== 'default' ? knownModelKnowledge(bareModel) : null;
        const explicitlyNoReasoning = discovered?.supportsReasoning === false
            || staticEntry?.supportsReasoning === false
            || (discovered?.supportsReasoning === undefined && staticEntry?.supportsReasoning === undefined && knowledge?.supportsReasoning === false);
        const levels = explicitlyNoReasoning
            ? undefined
            : (
                discovered?.reasoningLevels
                ?? (staticEntry?.reasoningLevels as ThinkingLevelValue[] | undefined)
                ?? (knowledge?.reasoningLevels as ThinkingLevelValue[] | undefined)
                ?? (activeEngine === 'opencode' || activeEngine === 'antigravity' ? undefined : (['low', 'medium', 'high', 'xhigh', 'max'] as ThinkingLevelValue[]))
            );
        return {
            ...activeCatalog.capabilities,
            [modelKey]: {
                ...(activeCatalog.capabilities[modelKey] ?? {}),
                ...(explicitlyNoReasoning
                    ? { noReasoning: true }
                    : {
                        reasoning: true,
                        ...(levels?.length ? { reasoningLevels: [...levels] } : {}),
                    }),
            },
        };
    }, [activeCatalog.capabilities, activeEngine, cliEngineModels, isCliEngine, selectedCliModel]);

    const validatedThinkingLevel: ThinkingLevelValue | undefined = useMemo(() => {
        if (!currentThinkingLevel) return undefined;
        const modelKey = isCliEngine ? (selectedCliModel || 'default') : (effective?.model ?? '');
        const cap = modelKey ? effectiveModelCapabilities[modelKey] : undefined;
        if (cap?.noReasoning === true) return undefined;
        if (cap?.reasoningLevels?.length && !cap.reasoningLevels.includes(currentThinkingLevel)) {
            return undefined;
        }
        return currentThinkingLevel;
    }, [currentThinkingLevel, effective?.model, effectiveModelCapabilities, isCliEngine, selectedCliModel]);

    const captureTransitionBaseline = useCallback(() => {
        if (!thread || thread.messages.length === 0) return;
        if (lastCommittedConfigRef.current[configThreadKey]) return;
        const model = isCliEngine ? (selectedCliModel || 'default') : (effective?.model ?? '');
        if (!model) return;
        lastCommittedConfigRef.current[configThreadKey] = {
            engine: activeEngine,
            model,
            thinkingLevel: validatedThinkingLevel ?? null,
        };
    }, [activeEngine, configThreadKey, effective?.model, isCliEngine, selectedCliModel, thread, validatedThinkingLevel]);

    useEffect(() => {
        captureTransitionBaseline();
    }, [captureTransitionBaseline]);

    useEffect(() => {
        // Cache the original run so later deltas and rewind keep their stored offsets.
        onThreadSnapshot?.(rawThread);
    }, [onThreadSnapshot, rawThread]);

    useEffect(() => {
        onBusyChange?.(busy);
    }, [busy, onBusyChange]);

    useEffect(() => {
        const list = active?.queued ?? thread?.queued ?? [];
        if (editingQueuedItem && !list.some((q) => q.id === editingQueuedItem.id)) {
            setEditingQueuedItem(null);
        }
    }, [active, thread?.queued, editingQueuedItem]);

    useEffect(() => {
        const attempt = recoverableTurns.get(threadKey);
        if (!attempt || active || lastMessage?.role !== 'assistant' || lastMessage.id !== attempt.id) return;
        // Message was already committed to the transcript; never refill the composer draft.
        recoverableTurns.delete(threadKey);
    }, [active, lastMessage, threadKey, recoverableTurns]);

    const requestFiles = useCallback(async () => {
        setProjectFiles(undefined);
        const sid = selectedSessionId ?? thread?.sessionId ?? undefined;
        const reply = await window.workspace.listWorkspaceFiles(projectId, sid).catch(() => undefined);
        if (!mounted.current) return;
        setProjectFiles(reply?.status === 'workspaceFiles'
            ? { names: reply.names, status: reply.truncated ? 'truncated' : undefined }
            : { names: [], status: 'unavailable' });
    }, [projectId, selectedSessionId, thread?.sessionId]);

    const requestSkills = useCallback(async () => {
        const reply = await window.workspace.listSkills(projectId).catch(() => undefined);
        if (!mounted.current) return;
        if (reply?.status === 'skillsState') {
            setAvailableSkills(
                reply.skills
                    .filter((s) => s.enabled && !s.error && !s.shadowed)
                    .map((s) => ({ name: s.name, description: s.description, source: s.source })),
            );
        }
    }, [projectId]);

    const requestSlashCommands = useCallback(async () => {
        const reply = await window.workspace.listSlashCommands(projectId, activeEngine).catch(() => undefined);
        if (!mounted.current) return;
        if (reply?.status === 'slashCommandsState') {
            setDiscoveredSlash(reply.commands);
        }
    }, [activeEngine, projectId]);

    useEffect(() => {
        void requestSkills();
    }, [requestSkills]);

    useEffect(() => {
        void requestSlashCommands();
    }, [requestSlashCommands]);

    const slashCatalog = useMemo(
        () => buildSlashCommandCatalog({
            discovered: discoveredSlash,
            skills: availableSkills,
            activeEngine,
            locale: language,
        }),
        [activeEngine, availableSkills, discoveredSlash, language],
    );

    const changePrompt = useCallback((change: SetStateAction<string>) => {
        onDraftChange(threadKey, (previous) => {
            const prompt = (typeof change === 'function' ? change(previous.prompt) : change).slice(0, promptLimit);
            return previous.prompt === prompt ? previous : { prompt, attachments: previous.attachments };
        });
    }, [onDraftChange, threadKey]);

    const changeAttachments = useCallback((change: SetStateAction<ComposerAttachment[]>) => {
        onDraftChange(threadKey, (previous) => {
            const attachments = typeof change === 'function' ? change(previous.attachments) : change;
            return previous.attachments === attachments ? previous : { prompt: previous.prompt, attachments };
        });
    }, [onDraftChange, threadKey]);

    // Sync cached snapshot & reset per-thread transient UI state without unmounting DesktopThread.
    useLayoutEffect(() => {
        const cached = threadCache?.get(threadCacheKey);
        if (cached) {
            setThreadState((prev) => (prev?.sessionId === cached.sessionId && prev.projectId === cached.projectId ? prev : cached));
        }
        setAwayFromEnd(!following.current);
        setReadingHistory(false);
        setError(undefined);
        setEditingQueuedItem(null);
        setDismissedInterruptedId(null);
        setBranchPickerOpen(false);
        setActiveSlashPopup(null);
    }, [threadCache, threadCacheKey, threadKey]);

    // Initial hydration + real-time push event subscription (zero polling).
    useEffect(() => {
        mounted.current = true;
        let current = true;
        lastSeq.current = 0;
        lastThreadUpdateSeq.current = 0;
        let hydrating = false;
        let pendingRehydrateRunId: string | null = null;

        async function hydrate() {
            if (hydrating) return;
            hydrating = true;
            const startSeq = lastSeq.current;
            const startThreadUpdateSeq = lastThreadUpdateSeq.current;
            let loadedRunId: string | null = null;
            try {
                const reply = await window.workspace.readThread(projectId, selectedSessionId);
                if (!current) return;
                if (reply.status === 'thread') {
                    loadedRunId = reply.thread.run?.id ?? null;
                    let accepted = true;
                    setThread((prev) => {
                        const sameSession = Boolean(prev && prev.projectId === reply.thread.projectId && prev.sessionId === reply.thread.sessionId);
                        if (lastThreadUpdateSeq.current > startThreadUpdateSeq && sameSession) {
                            accepted = false;
                            return prev;
                        }
                        if (
                            lastSeq.current > startSeq
                            && sameSession
                            && (!reply.thread.run || prev?.run?.id === reply.thread.run.id)
                        ) {
                            accepted = false;
                            return prev;
                        }
                        return reply.thread;
                    });
                    if (accepted) {
                        latestRunRef.current = {
                            projectId: reply.thread.projectId,
                            sessionId: reply.thread.sessionId ?? null,
                            runId: reply.thread.run?.id ?? null,
                        };
                    }
                    setError(undefined);
                    onRecovered();
                } else if (reply.status === 'error') {
                    setError({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
                }
            } catch {
                if (current) setError({ code: 'serviceUnavailable' });
            } finally {
                hydrating = false;
                const retryRunId = pendingRehydrateRunId;
                pendingRehydrateRunId = null;
                if (current && retryRunId && loadedRunId !== retryRunId && latestRunRef.current.runId !== retryRunId) {
                    void hydrate();
                }
            }
        }

        const offEvent = window.workspace.onServiceEvent((event) => {
            if (!current) return;
            if (event.type === 'runDelta') {
                if (event.projectId !== projectId) return;
                const targetSession = selectedSessionId ?? activeSessionIdRef.current;
                if (targetSession && event.sessionId !== targetSession) return;
                const curRun = latestRunRef.current;
                if (curRun.projectId !== event.projectId || curRun.sessionId !== event.sessionId || curRun.runId !== event.runId) {
                    // Do not advance lastSeq before local state has this live run; otherwise
                    // an in-flight hydration snapshot carrying the run would be discarded.
                    pendingRehydrateRunId = event.runId;
                    if (!hydrating) void hydrate();
                    return;
                }
                if (event.seq <= lastSeq.current) return;
                lastSeq.current = event.seq;
                setThread((previous) => {
                    if (!previous || !previous.run || previous.sessionId !== event.sessionId || previous.run.id !== event.runId) {
                        return previous;
                    }
                    const channel = event.channel ?? 'text';
                    if (channel === 'thinking') {
                        const steps = [...(previous.run.steps ?? [])];
                        const last = steps.at(-1);
                        if (last && last.kind === 'thinking' && last.endedAt === undefined) {
                            steps[steps.length - 1] = { ...last, text: (last.text + event.delta).slice(0, outputLimit) };
                        } else {
                            const now = Date.now();
                            if (last && last.kind === 'text' && last.endedAt === undefined) {
                                steps[steps.length - 1] = { ...last, endedAt: now };
                            }
                            steps.push({ id: `think-live-${steps.length}`, kind: 'thinking', text: event.delta.slice(0, outputLimit), startedAt: now });
                        }
                        return { ...previous, run: { ...previous.run, steps } };
                    }
                    if (channel === 'toolOutput' && event.callId) {
                        const steps = (previous.run.steps ?? []).map((step) => {
                            if (step.callId !== event.callId) return step;
                            const combined = (step.live ?? '') + event.delta;
                            return { ...step, live: combined.length > liveToolTailLimit ? combined.slice(-liveToolTailLimit) : combined };
                        });
                        return { ...previous, run: { ...previous.run, steps } };
                    }
                    const nextText = (previous.run.text + event.delta).slice(0, outputLimit);
                    if (nextText === previous.run.text) return previous;
                    const steps = [...(previous.run.steps ?? [])];
                    const last = steps.at(-1);
                    if (last && last.kind === 'text' && last.endedAt === undefined) {
                        steps[steps.length - 1] = { ...last, text: (last.text + event.delta).slice(0, outputLimit) };
                    } else {
                        const now = Date.now();
                        if (last && last.kind === 'thinking' && last.endedAt === undefined) {
                            steps[steps.length - 1] = { ...last, endedAt: now };
                        }
                        if (event.delta.trim()) {
                            steps.push({
                                id: `text-live-${steps.length}`,
                                kind: 'text',
                                text: event.delta.replace(/^\n+/, '').slice(0, outputLimit),
                                startedAt: now,
                            });
                        }
                    }
                    return { ...previous, run: { ...previous.run, text: nextText, steps } };
                });
                return;
            }
            if (event.type === 'promptSuggestion') {
                if (event.projectId !== projectId) return;
                const targetSession = selectedSessionId ?? activeSessionIdRef.current;
                if (targetSession && event.sessionId !== targetSession) return;
                setThread((previous) => {
                    if (!previous || previous.sessionId !== event.sessionId) return previous;
                    return { ...previous, promptSuggestion: event.suggestion };
                });
                return;
            }
            if (event.type === 'cliQuotaUpdated') {
                setDetectedCliEngines((prev) => prev.map((eng) => (
                    eng.id === event.engineId ? { ...eng, quota: event.quota } : eng
                )));
                return;
            }
            if (event.type === 'threadUpdated') {
                if (event.projectId !== projectId) return;
                const targetSession = selectedSessionId ?? activeSessionIdRef.current;
                if (targetSession && event.sessionId !== targetSession) return;
                if (event.seq <= lastSeq.current) return;
                lastSeq.current = event.seq;
                lastThreadUpdateSeq.current = event.seq;
                latestRunRef.current = {
                    projectId: event.thread.projectId,
                    sessionId: event.thread.sessionId ?? null,
                    runId: event.thread.run?.id ?? null,
                };
                setThread((previous) => {
                    const currentTarget = selectedSessionId ?? previous?.sessionId;
                    if (currentTarget && event.sessionId !== currentTarget) return previous;
                    return event.thread;
                });
                setError(undefined);
                onRecovered();
            }
        });

        const offLost = window.workspace.onServiceLost(() => {
            if (!current) return;
            setError({ code: 'serviceUnavailable' });
        });

        void hydrate();
        return () => {
            offEvent();
            offLost();
            current = false;
            mounted.current = false;
        };
    }, [onRecovered, projectId, reloadNonce, selectedSessionId, serviceRecoverySeq]);

    const warnExistingTextAttachment = useCallback(() => {
        onNotify?.(
            language === 'fa'
                ? 'هر پیام حداکثر ۱ تصویر و ۱ فایل متنی رو پشتیبانی میکنه. پیوست متنی فعلی رو بردار و دوباره امتحان کن.'
                : 'Each turn supports up to 1 image and 1 text file. Remove the existing text attachment first.',
            'warning',
        );
    }, [language, onNotify]);

    const attachVirtualContext = useCallback((name: string, text: string) => {
        if (latestDraft.current.attachments.some((item) => !item.mimeType.startsWith('image/'))) {
            warnExistingTextAttachment();
            return;
        }
        const bytes = new TextEncoder().encode(text.slice(0, textAttachmentLimit - 1024));
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        const dataBase64 = btoa(binary);
        let blocked = false;
        changeAttachments((prev) => {
            const res = tryAppendTextAttachment(prev, {
                id: crypto.randomUUID(),
                name,
                mimeType: 'text/plain',
                size: bytes.byteLength,
                dataBase64,
            });
            blocked = res.blocked;
            return res.attachments;
        });
        if (blocked) {
            warnExistingTextAttachment();
        }
    }, [changeAttachments, warnExistingTextAttachment]);

    const contextMentions = useMemo(() => {
        const list: Array<{ id: string; label: string; description: string }> = [];
        if (gitState?.summary.isRepo) {
            list.push({ id: 'diff', label: '@diff', description: labels.mentionDiffLabel });
        }
        if ((terminals ?? []).some((item) => item.info.projectId === projectId && item.output.trim().length > 0)) {
            list.push({ id: 'terminal', label: '@terminal', description: labels.mentionTerminalLabel });
        }
        return list;
    }, [gitState?.summary.isRepo, labels.mentionDiffLabel, labels.mentionTerminalLabel, projectId, terminals]);

    const handlePickContextMention = useCallback((id: string) => {
        if (id === 'terminal') {
            const term = (terminals ?? []).filter((item) => item.info.projectId === projectId).at(-1);
            if (!term?.output.trim()) return;
            if (latestDraft.current.attachments.some((item) => !item.mimeType.startsWith('image/'))) {
                warnExistingTextAttachment();
                return;
            }
            const tail = term.output.slice(-24_000);
            attachVirtualContext('terminal-output.txt', `# ${term.info.title}\n\n${tail}`);
            return;
        }
        if (id === 'diff') {
            if (latestDraft.current.attachments.some((item) => !item.mimeType.startsWith('image/'))) {
                warnExistingTextAttachment();
                return;
            }
            const sid = selectedSessionId ?? thread?.sessionId ?? undefined;
            const targetThreadKey = threadKey;
            const changedFiles = (gitState?.files ?? []).slice(0, 6);
            if (!changedFiles.length) {
                attachVirtualContext('git-diff.patch', '(working tree clean)');
                return;
            }
            void Promise.all(
                changedFiles.map(async (f) => {
                    if (f.staged && f.unstaged) {
                        const [stagedRes, unstagedRes] = await Promise.all([
                            window.workspace.gitDiff(projectId, f.path, true, sid).catch(() => undefined),
                            window.workspace.gitDiff(projectId, f.path, false, sid).catch(() => undefined),
                        ]);
                        const parts: string[] = [];
                        if (stagedRes?.status === 'gitDiff' && stagedRes.lines.length) {
                            parts.push(`--- ${f.path} (staged)\n${stagedRes.lines.join('\n')}`);
                        }
                        if (unstagedRes?.status === 'gitDiff' && unstagedRes.lines.length) {
                            parts.push(`--- ${f.path} (unstaged)\n${unstagedRes.lines.join('\n')}`);
                        }
                        return parts.join('\n\n');
                    }
                    const res = await window.workspace.gitDiff(projectId, f.path, Boolean(f.staged), sid).catch(() => undefined);
                    return res?.status === 'gitDiff' ? `--- ${f.path}\n${res.lines.join('\n')}` : '';
                }),
            ).then((chunks) => {
                if (!mounted.current || prevThreadKeyRef.current !== targetThreadKey) return;
                const body = chunks.filter(Boolean).join('\n\n') || '(no text diff)';
                attachVirtualContext('git-diff.patch', body);
            });
        }
    }, [attachVirtualContext, gitState?.files, projectId, selectedSessionId, terminals, thread?.sessionId, threadKey, warnExistingTextAttachment]);

    async function handleSlashSubmission(
        parsed: ParsedSlashSubmission,
        rawPrompt: string,
        attachments: ComposerAttachment[],
    ): Promise<boolean> {
        const clearDraft = () => onDraftChange(threadKey, initialDraft);
        const curSessionId = thread?.sessionId ?? selectedSessionId ?? null;
        const lowerName = parsed.rawName.trim().toLowerCase();

        // Native `/goal` and Codex `/review` dispatch (before passthrough so CLI
        // engines invoke the structured RPCs and render the live goal bar / review run).
        if (lowerName === 'goal' && activeEngine === 'antigravity') {
            const rawArg = parsed.args.trim();
            const lowerArg = rawArg.toLowerCase();
            if (!rawArg) {
                clearDraft();
                onNotify?.(labels.goalUsageToast, 'calm');
                return true;
            }
            if (lowerArg !== 'clear' && lowerArg !== 'off' && lowerArg !== 'stop' && lowerArg !== 'pause' && lowerArg !== 'resume') {
                clearDraft();
                await sendRawTurn(`/goal ${rawArg}`, attachments);
                return true;
            }
        }
        if (lowerName === 'goal' && curSessionId) {
            clearDraft();
            const rawArg = parsed.args.trim();
            const lowerArg = rawArg.toLowerCase();
            if (!rawArg) {
                onNotify?.(labels.goalUsageToast, 'calm');
                return true;
            }
            const action: 'set' | 'pause' | 'resume' | 'clear' = lowerArg === 'clear' || lowerArg === 'off' || lowerArg === 'stop'
                ? 'clear'
                : lowerArg === 'pause'
                    ? 'pause'
                    : lowerArg === 'resume'
                        ? 'resume'
                        : 'set';
            const origin = { projectId, sessionId: curSessionId, startSeq: lastSeq.current };
            const reply = await window.workspace.manageThreadGoal({
                projectId,
                sessionId: curSessionId,
                action,
                ...(action === 'set' ? { objective: rawArg } : {}),
            }).catch(() => undefined);
            if (reply?.status === 'thread') {
                applyCommandThreadReply(reply.thread, origin);
                onNotify?.(action === 'clear' ? labels.goalClearedToast : labels.goalSetToast, 'success');
            }
            return true;
        }
        if (lowerName === 'review' && activeEngine === 'codex') {
            clearDraft();
            const arg = parsed.args.trim();
            const runId = crypto.randomUUID();
            const target = !arg
                ? 'uncommitted'
                : /^[0-9a-f]{7,40}$/i.test(arg)
                    ? 'commit'
                    : /\s/.test(arg)
                        ? 'custom'
                        : 'baseBranch';
            const origin = { projectId, sessionId: curSessionId, startSeq: lastSeq.current, allowNewSession: !curSessionId };
            const reply = await window.workspace.startCliReview({
                projectId,
                sessionId: curSessionId,
                runId,
                engineId: 'codex',
                model: selectedCliModel || 'default',
                target,
                ...(target === 'commit' || target === 'baseBranch' ? { ref: arg } : {}),
                ...(target === 'custom' ? { instructions: arg } : {}),
            }).catch(() => undefined);
            if (reply?.status === 'thread') {
                applyCommandThreadReply(reply.thread, origin);
                onNotify?.(labels.reviewStartedToast, 'calm');
            }
            return true;
        }

        const cmd = resolveSlashCommand(slashCatalog, parsed.rawName);

        // Native CLI engine passthrough for unknown or engine-passthrough slash commands
        if (!cmd) {
            if (isCliEngine) return false;
            onNotify?.(labels.slashToastUnknown.replace('{name}', parsed.rawName), 'calm');
            return true;
        }
        if (cmd.discovered?.passthrough && isCliEngine && cmd.discovered.engineId === activeEngine) {
            return false;
        }

        if (active && !cmd.allowWhileBusy) {
            onNotify?.(labels.slashToastBusyWait, 'calm');
            return true;
        }

        // ── Custom .md / opencode.json command templates ────────────────────
        if (cmd.category === 'custom' && cmd.discovered?.template) {
            clearDraft();
            const expanded = expandSlashCommandTemplate(cmd.discovered.template, parsed.args);
            const targetMode = cmd.discovered.mode;
            if (targetMode) setMode(targetMode);
            await sendRawTurn(expanded, attachments, targetMode);
            return true;
        }

        // ── Engine native commands with fallback prompt template ────────────
        if (cmd.category === 'engine') {
            clearDraft();
            if (isCliEngine && cmd.discovered?.engineId === activeEngine) {
                const nativeText = `/${cmd.name}${parsed.args ? ` ${parsed.args}` : ''}`;
                await sendRawTurn(nativeText, attachments);
            } else if (cmd.discovered?.template) {
                const expanded = expandSlashCommandTemplate(cmd.discovered.template, parsed.args);
                await sendRawTurn(expanded, attachments);
            } else {
                await sendRawTurn(rawPrompt, attachments);
            }
            return true;
        }

        // ── Skills invoked as /skill-name [args] ────────────────────────────
        if (cmd.category === 'skill' && cmd.skill) {
            clearDraft();
            const invoked = `$${cmd.skill.name}${parsed.args ? ` ${parsed.args}` : ''}`;
            await sendRawTurn(invoked, attachments);
            return true;
        }

        // ── Built-in Slash Commands ─────────────────────────────────────────
        switch (cmd.name) {
            case 'btw': {
                clearDraft();
                if (slashHost) {
                    await slashHost.onOpenSideChat(curSessionId, parsed.args || undefined);
                }
                return true;
            }
            case 'compact': {
                clearDraft();
                if (activeEngine === 'claude' || activeEngine === 'antigravity') {
                    await sendRawTurn(`/compact${parsed.args ? ` ${parsed.args}` : ''}`, []);
                } else {
                    void handleCompact(parsed.args || undefined);
                }
                return true;
            }
            case 'rewind': {
                clearDraft();
                if (!curSessionId) {
                    onNotify?.(labels.slashToastNothingToRewind, 'calm');
                    return true;
                }
                const { turns, restoreFiles } = parseRewindArgument(parsed.args);
                const origin = { projectId, sessionId: curSessionId, startSeq: lastSeq.current };
                setBusy(true);
                try {
                    const reply = await window.workspace.rewindThread({
                        projectId,
                        sessionId: curSessionId,
                        turns,
                        restoreFiles,
                    });
                    if (!mounted.current) return true;
                    if (reply.status === 'threadRewound') {
                        applyCommandThreadReply(reply.thread, origin);
                        onRefreshGit?.();
                        if (reply.removedTurns === 0) {
                            onNotify?.(labels.slashToastNothingToRewind, 'calm');
                        } else if (reply.conflicts.length > 0) {
                            onNotify?.(
                                labels.slashToastRewoundConflicts
                                    .replace('{turns}', String(reply.removedTurns))
                                    .replace('{conflicts}', reply.conflicts.join(', ')),
                                'calm',
                            );
                        } else {
                            onNotify?.(
                                labels.slashToastRewound
                                    .replace('{turns}', String(reply.removedTurns))
                                    .replace('{files}', String(reply.restoredFiles)),
                                'success',
                            );
                        }
                    } else if (reply.status === 'error') {
                        setError({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
                    }
                } finally {
                    if (mounted.current) setBusy(false);
                }
                return true;
            }
            case 'context':
                clearDraft();
                setActiveSlashPopup('context');
                return true;
            case 'status':
                clearDraft();
                setActiveSlashPopup('status');
                return true;
            case 'doctor':
                clearDraft();
                setActiveSlashPopup('doctor');
                return true;
            case 'help':
                clearDraft();
                setActiveSlashPopup('help');
                return true;
            case 'new':
                clearDraft();
                await slashHost?.onNewThread();
                return true;
            case 'fork':
                clearDraft();
                if (curSessionId) {
                    if (slashHost) await slashHost.onForkThreadWithTitle(curSessionId, parsed.args || undefined);
                    else await onForkThread?.(projectId, curSessionId);
                }
                return true;
            case 'rename':
                if (!parsed.args) {
                    onNotify?.(language === 'fa' ? 'عنوان جدید رو بعد از /نام بنویس.' : 'Enter a new title after /rename.', 'calm');
                    return true;
                }
                clearDraft();
                if (curSessionId && slashHost) {
                    const ok = await slashHost.onRenameThread(curSessionId, parsed.args.slice(0, 128));
                    if (ok) onNotify?.(labels.slashToastRenamed, 'success');
                }
                return true;
            case 'copy': {
                clearDraft();
                const lastReply = [...(thread?.messages ?? [])].reverse().find((m) => m.role === 'assistant' && m.content.trim().length > 0);
                if (!lastReply) {
                    onNotify?.(labels.slashToastNoReplyToCopy, 'calm');
                } else {
                    await copyToClipboard(lastReply.content);
                    onNotify?.(labels.slashToastCopiedReply, 'success');
                }
                return true;
            }
            case 'export': {
                clearDraft();
                if (!thread) return true;
                const md = formatThreadAsMarkdown(thread, project.name);
                const argNorm = normalizeSlashToken(parsed.args);
                if (argNorm === 'copy' || argNorm === 'کپی') {
                    await copyToClipboard(md);
                    onNotify?.(labels.slashToastExportedCopy, 'success');
                    return true;
                }
                const slug = (thread.title || project.name || 'conversation')
                    .toLowerCase()
                    .replace(/[^a-z0-9\u0600-\u06ff]+/gi, '-')
                    .replace(/^-+|-+$/g, '')
                    .slice(0, 48) || 'conversation';
                const res = await window.workspace.exportMarkdown(`${slug}.md`, md).catch(() => undefined);
                if (res?.status === 'exportedFile') {
                    onNotify?.(labels.slashToastExportedFile, 'success');
                } else if (res?.status !== 'cancelled') {
                    await copyToClipboard(md);
                    onNotify?.(labels.slashToastExportedCopy, 'success');
                }
                return true;
            }
            case 'stop':
                clearDraft();
                if (active) await stop();
                return true;
            case 'pin':
                clearDraft();
                if (curSessionId && slashHost) {
                    await slashHost.onOrganizeThread(curSessionId, thread?.pinnedAt ? 'unpin' : 'pin');
                }
                return true;
            case 'settle':
                clearDraft();
                if (curSessionId && slashHost) {
                    await slashHost.onOrganizeThread(curSessionId, thread?.settledAt ? 'unsettle' : 'settle');
                }
                return true;
            case 'archive':
                clearDraft();
                if (curSessionId && slashHost) {
                    await slashHost.onOrganizeThread(curSessionId, thread?.archivedAt ? 'unarchive' : 'archive');
                }
                return true;
            case 'plan':
            case 'build':
            case 'ask':
            case 'auto':
            case 'full': {
                const nextMode = ({
                    plan: 'plan',
                    build: lastBuildMode,
                    ask: 'ask',
                    auto: 'auto-edit',
                    full: 'full',
                } satisfies Record<typeof cmd.name, TurnMode>)[cmd.name];
                setMode(nextMode);
                clearDraft();
                if (parsed.args) {
                    await sendRawTurn(parsed.args, attachments, nextMode);
                } else {
                    const modeName = nextMode === 'plan'
                        ? labels.modePlan
                        : nextMode === 'ask'
                            ? labels.modeAsk
                            : nextMode === 'full'
                                ? labels.modeFull
                                : labels.modeAutoEdit;
                    onNotify?.(labels.slashToastModeSwitched.replace('{mode}', modeName), 'calm');
                }
                return true;
            }
            case 'model': {
                clearDraft();
                const q = parsed.args.trim().toLowerCase();
                if (q) {
                    const pool = isCliEngine
                        ? (cliEngineModels[activeEngine] ?? []).map((m) => m.id)
                        : activeCatalog.models;
                    const exact = pool.find((m) => m.toLowerCase() === q);
                    const partial = exact ?? pool.find((m) => m.toLowerCase().includes(q));
                    if (partial) {
                        const ok = isCliEngine
                            ? await selectEngineModel(activeEngine, partial)
                            : await selectModel(partial);
                        if (ok) onNotify?.(labels.slashToastModelSwitched.replace('{model}', partial), 'success');
                        return true;
                    }
                }
                setOpenModelPickerNonce((n) => n + 1);
                return true;
            }
            case 'effort': {
                clearDraft();
                if (!parsed.args) {
                    onNotify?.(
                        labels.slashToastEffortSet.replace('{level}', currentThinkingLevel || (language === 'fa' ? 'پیشفرض' : 'default')),
                        'calm',
                    );
                    return true;
                }
                const parsedEffort = parseEffortArgument(parsed.args);
                if (!parsedEffort.valid) {
                    onNotify?.(labels.slashToastEffortUsage, 'calm');
                    return true;
                }
                await setThinkingLevel(parsedEffort.level);
                onNotify?.(
                    labels.slashToastEffortSet.replace('{level}', parsedEffort.level ?? (language === 'fa' ? 'پیشفرض' : 'default')),
                    'success',
                );
                return true;
            }
            case 'engine': {
                clearDraft();
                const arg = normalizeSlashToken(parsed.args);
                const target: DesktopEngineId | null = arg === 'xratu' || arg === 'خراتو'
                    ? 'xratu'
                    : arg === 'claude' || arg === 'کلود'
                        ? 'claude'
                        : arg === 'codex' || arg === 'کدکس'
                            ? 'codex'
                            : arg === 'opencode' || arg === 'اوپنکد'
                                ? 'opencode'
                                : arg === 'antigravity' || arg === 'agy' || arg === 'آنتیگراویتی'
                                    ? 'antigravity'
                                    : null;
                if (!target) {
                    slashHost?.onOpenSettingsSection('engines');
                    return true;
                }
                if (!availableEngines.includes(target)) {
                    onNotify?.(labels.slashToastEngineUnavailable.replace('{engine}', target), 'calm');
                    slashHost?.onOpenSettingsSection('engines');
                    return true;
                }
                const model = target === 'xratu' ? effective?.model
                    : (target === activeEngine ? selectedCliModel : snapshot?.engineConfig?.cliModels?.[target]) ?? 'default';
                if (!model) onOpenModelSettings();
                else if (await selectEngineModel(target, model)) {
                    onNotify?.(labels.slashToastEngineSwitched.replace('{engine}', target), 'success');
                }
                return true;
            }
            case 'review':
            case 'init':
            case 'recap':
            case 'commit':
            case 'fix':
            case 'explain':
            case 'test':
            case 'security': {
                clearDraft();
                const wf = buildWorkflowPrompt(cmd.name, parsed.args, language);
                if (wf) {
                    await sendRawTurn(wf.prompt, attachments, wf.preferredMode);
                }
                return true;
            }
            case 'subagent': {
                if (!parsed.args) {
                    clearDraft();
                    slashHost?.onOpenSurface('agents');
                    return true;
                }
                clearDraft();
                if (!curSessionId) {
                    await sendRawTurn(parsed.args, attachments);
                    return true;
                }
                let profile = 'explore';
                let taskPrompt = parsed.args;
                const profMatch = /^@([a-zA-Z0-9_-]+)\s+([\s\S]+)$/.exec(parsed.args);
                if (profMatch) {
                    profile = profMatch[1];
                    taskPrompt = profMatch[2].trim();
                }
                const res = await window.workspace.createChildSession({
                    projectId,
                    sessionId: curSessionId,
                    profile,
                    prompt: taskPrompt,
                }).catch(() => undefined);
                if (res?.status === 'childSessions') {
                    if (res.createdChildId && onOpenAgents) onOpenAgents(res.createdChildId);
                    else slashHost?.onOpenSurface('agents');
                    onNotify?.(labels.slashToastSubagentSpawned, 'success');
                } else if (res?.status === 'error') {
                    setError({ code: res.code, detailKey: res.detailKey, detail: res.detail });
                }
                return true;
            }
            case 'loop': {
                clearDraft();
                if (!parsed.args) {
                    slashHost?.onOpenSettingsSection('routines');
                    return true;
                }
                const spec = parseLoopArgument(parsed.args);
                if (!spec) {
                    onNotify?.(labels.slashToastRoutineUsage, 'calm');
                    return true;
                }
                const res = await window.workspace.saveRoutine({
                    title: spec.prompt.slice(0, 64),
                    projectId,
                    prompt: spec.prompt,
                    mode: 'ask',
                    schedule: spec.schedule,
                    enabled: true,
                }).catch(() => undefined);
                if (res?.status === 'routines') {
                    onNotify?.(labels.slashToastRoutineCreated.replace('{schedule}', spec.label), 'success');
                } else if (res?.status === 'error') {
                    setError({ code: res.code, detailKey: res.detailKey, detail: res.detail });
                }
                return true;
            }
            case 'diff':
                clearDraft();
                slashHost?.onOpenSurface('diff');
                return true;
            case 'files':
                clearDraft();
                slashHost?.onOpenSurface('files');
                return true;
            case 'agents':
                clearDraft();
                slashHost?.onOpenSurface('agents');
                return true;
            case 'terminal':
                clearDraft();
                slashHost?.onToggleTerminal(parsed.args || undefined);
                return true;
            case 'browser':
                clearDraft();
                slashHost?.onOpenBrowserUrl(parsed.args || undefined);
                return true;
            case 'prs':
                clearDraft();
                slashHost?.onOpenPullRequests(parsed.args || undefined);
                return true;
            case 'worktree':
                clearDraft();
                await slashHost?.onCreateWorktree(parsed.args || undefined);
                return true;
            case 'branch': {
                clearDraft();
                if (!gitState?.summary.isRepo) return true;
                if (parsed.args) {
                    const res = await window.workspace.gitCheckout(projectId, parsed.args, curSessionId ?? undefined).catch(() => undefined);
                    if (res?.status === 'gitAction' && res.ok) {
                        onRefreshGit?.();
                        onNotify?.(parsed.args, 'success');
                    } else if (res?.status === 'error') {
                        setError({ code: res.code, detailKey: res.detailKey, detail: res.detail });
                    }
                    return true;
                }
                setBranchPickerOpen(true);
                setGitBranches(null);
                void window.workspace.gitBranches(projectId, curSessionId ?? undefined).then((res) => {
                    if (mounted.current && res.status === 'gitBranches') setGitBranches(res.branches);
                });
                return true;
            }
            case 'cost':
                clearDraft();
                slashHost?.onOpenUsage();
                return true;
            case 'proxy':
                clearDraft();
                await slashHost?.onProxyCommand(parsed.args);
                return true;
            case 'offline': {
                clearDraft();
                const norm = normalizeSlashToken(parsed.args);
                const force = norm === 'on' || norm === 'روشن' ? true : (norm === 'off' || norm === 'خاموش' ? false : undefined);
                await slashHost?.onToggleOffline(force);
                return true;
            }
            case 'mcp':
                clearDraft();
                slashHost?.onOpenSettingsSection('mcp');
                return true;
            case 'skills':
                clearDraft();
                slashHost?.onOpenSettingsSection('ecosystem');
                return true;
            case 'hooks':
                clearDraft();
                slashHost?.onOpenSettingsSection('ecosystem');
                return true;
            case 'permissions':
                clearDraft();
                slashHost?.onOpenSettingsSection('permissions');
                return true;
            case 'theme':
                clearDraft();
                if (!parsed.args || !slashHost?.onSwitchTheme(parsed.args)) {
                    slashHost?.onOpenSettingsSection('appearance');
                }
                return true;
            case 'lang': {
                clearDraft();
                const norm = normalizeSlashToken(parsed.args);
                const next: Locale | undefined = norm === 'fa' || norm === 'persian' || norm === 'farsi' || norm === 'فارسی'
                    ? 'fa'
                    : (norm === 'en' || norm === 'english' || norm === 'انگلیسی' ? 'en' : undefined);
                slashHost?.onSwitchLocale(next);
                return true;
            }
            case 'settings': {
                clearDraft();
                const sec = normalizeSlashToken(parsed.args);
                const sectionMap: Record<string, DesktopSettingsSection> = {
                    general: 'general', عمومی: 'general',
                    appearance: 'appearance', ظاهر: 'appearance', theme: 'appearance', تم: 'appearance',
                    chat: 'chat', گفتگو: 'chat',
                    models: 'models', مدلها: 'models', model: 'models',
                    engines: 'engines', موتورها: 'engines',
                    agents: 'ecosystem', ایجنتها: 'ecosystem',
                    browser: 'browser', مرورگر: 'browser',
                    routines: 'routines', schedule: 'routines', زمانبندی: 'routines',
                    worktrees: 'worktrees', ورکتری: 'worktrees',
                    permissions: 'permissions', دسترسیها: 'permissions',
                    mcp: 'mcp',
                    skills: 'ecosystem', hooks: 'ecosystem', rules: 'ecosystem', memory: 'ecosystem', مهارتها: 'ecosystem',
                    network: 'network', proxy: 'network', شبکه: 'network', پروکسی: 'network',
                    diffs: 'diffs', prs: 'diffs',
                    keybindings: 'keybindings', shortcuts: 'keybindings', میانبرها: 'keybindings',
                    about: 'data', maintenance: 'data', data: 'data',
                };
                slashHost?.onOpenSettingsSection(sectionMap[sec] ?? 'general');
                return true;
            }
            default:
                return false;
        }
    }

    async function send(prompt: string, attachments: ComposerAttachment[], modeOverride?: TurnMode) {
        if (!thread || (selectedSessionId && thread.sessionId !== selectedSessionId) ||
            submitting.current || selectingModel || (!prompt && !attachments.length)) return;

        // Comprehensive bilingual slash commands (including busy-safe commands like /btw, /راستی, /stop, /context, /diff)
        if (!editingQueuedItem && prompt.trimStart().startsWith('/')) {
            const parsedSlash = parseSlashSubmission(prompt);
            if (parsedSlash) {
                const handled = await handleSlashSubmission(parsedSlash, prompt, attachments);
                if (handled) return;
            }
        }

        await sendRawTurn(prompt, attachments, modeOverride);
    }

    async function sendFollowUp(input: SteerTurnInput): Promise<boolean> {
        const origin = { projectId: input.projectId, sessionId: input.sessionId, startSeq: lastSeq.current };
        const originThreadKey = threadKey;
        const originDraft = draft;
        submitting.current = true;
        setBusy(true);
        try {
            const reply = await window.workspace.steerTurn(input);
            if (reply.status === 'thread') {
                onDraftChange(originThreadKey, (current) => (
                    current === originDraft
                        ? (current.attachments.length ? { prompt: '', attachments: current.attachments } : initialDraft)
                        : current
                ));
                if (mounted.current && isOriginActive(origin)) setError(undefined);
                return true;
            }
            if (mounted.current && reply.status === 'error' && isOriginActive(origin)) {
                setError({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
            }
        } catch {
            if (mounted.current && isOriginActive(origin)) setError({ code: 'serviceUnavailable' });
        } finally {
            submitting.current = false;
            if (mounted.current) setBusy(false);
        }
        return false;
    }

    function queueKeyboardFollowUp(text: string, attachments: ComposerAttachment[]) {
        if (!active || !thread?.sessionId || submitting.current || !text || attachments.length || parseSlashSubmission(text)) return;
        const itemId = crypto.randomUUID();
        const accepted = sendFollowUp({ projectId, sessionId: thread.sessionId, runId: active.id, itemId, text, mode: 'queue' });
        return () => {
            void accepted.then(queued => { if (queued) handleQueuedAction(itemId, 'steerNow'); });
        };
    }

    async function sendRawTurn(prompt: string, attachments: ComposerAttachment[], modeOverride?: TurnMode) {
        if (!thread || (selectedSessionId && thread.sessionId !== selectedSessionId) ||
            submitting.current || selectingModel || (!prompt && !attachments.length)) return;

        // Mid-turn edit of an already-queued message
        if (active && thread.sessionId && editingQueuedItem) {
            if (attachments.length > 0) {
                onNotify?.(
                    language === 'fa'
                        ? 'پیوست ها رو نمیشه با پیام صف شده ارسال کرد. اول پیوست ها رو بردار یا صبر کن نوبت فعلی تموم بشه.'
                        : 'Attachments cannot be sent with a queued message. Remove them first or wait for the current turn to finish.',
                    'warning',
                );
                return;
            }
            const trimmed = prompt.trim();
            if (!trimmed) return;
            const origin = { projectId, sessionId: thread.sessionId, startSeq: lastSeq.current };
            submitting.current = true;
            setBusy(true);
            try {
                const reply = await window.workspace.updateQueuedTurn({
                    projectId,
                    sessionId: thread.sessionId,
                    runId: active.id,
                    itemId: editingQueuedItem.id,
                    action: 'edit',
                    text: trimmed,
                });
                if (mounted.current && reply.status === 'thread') {
                    applyCommandThreadReply(reply.thread, origin);
                    if (isOriginActive(origin)) {
                        setEditingQueuedItem(null);
                        onDraftChange(threadKey, initialDraft);
                    }
                } else if (mounted.current && reply.status === 'error' && isOriginActive(origin)) {
                    setError({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
                }
            } finally {
                submitting.current = false;
                if (mounted.current) setBusy(false);
            }
            return;
        }

        // Mid-turn follow-up queue / steer when a turn is already active
        if (active && thread.sessionId) {
            if (attachments.length > 0) {
                onNotify?.(
                    language === 'fa'
                        ? 'پیوست ها رو نمیشه همراه پیام صف شده فرستاد. صبر کن نوبت فعلی تموم بشه یا پیوست ها رو بردار.'
                        : 'Attachments cannot be sent with a queued follow-up. Wait for the current turn to finish or remove the attachments.',
                    'warning',
                );
                return;
            }
            const trimmed = prompt.trim();
            if (!trimmed) return;
            await sendFollowUp({
                projectId,
                sessionId: thread.sessionId,
                runId: active.id,
                itemId: crypto.randomUUID(),
                text: trimmed,
                mode: desktopPrefs.followUpBehavior,
            });
            return;
        }

        if (!effective && !isCliEngine) { onOpenModelSettings(); return; }
        const imageAttachments = attachments.filter((file) => file.mimeType.startsWith('image/'));
        const textAttachments = attachments.filter((file) => !file.mimeType.startsWith('image/'));
        if (imageAttachments.length > 1 || textAttachments.length > 1) {
            onNotify?.(
                language === 'fa'
                    ? 'هر پیام حداکثر ۱ تصویر و ۱ فایل متنی رو پشتیبانی میکنه. پیوست های اضافه رو بردار و دوباره بفرست.'
                    : 'Each turn supports up to 1 image and 1 text file. Remove extra attachments before sending.',
                'warning',
            );
            return;
        }
        const picture = imageAttachments[0];
        const image = picture && imageAttachment.safeParse({
            name: picture.name, size: picture.size, mime_type: picture.mimeType, dataBase64: picture.dataBase64,
        });
        if (image && !image.success) { setError({ code: 'invalidImage' }); return; }
        const doc = textAttachments[0];
        const attachment = doc && textFile.safeParse(doc.path
            ? { kind: 'reference', path: doc.path }
            : { kind: 'upload', name: doc.name, dataBase64: doc.dataBase64 });
        if (attachment && !attachment.success) { setError({ code: 'invalidTextFile' }); return; }
        const msgCountBefore = thread.messages.length;
        const sentModel = isCliEngine ? (selectedCliModel || 'default') : (effective?.model ?? activeEngine);
        const nextConfig = {
            engine: activeEngine,
            model: sentModel,
            thinkingLevel: validatedThinkingLevel ?? null,
        };
        const prevConfig = lastCommittedConfigRef.current[configThreadKey] ?? lastCommittedConfigRef.current[threadKey];
        const runId = draft.requestId ?? crypto.randomUUID();
        const submitted = { ...draft, requestId: runId };
        const turnMode = modeOverride ?? mode;
        const origin = {
            projectId,
            sessionId: thread.sessionId ?? null,
            startSeq: lastSeq.current,
            allowNewSession: !thread.sessionId,
        };
        submitting.current = true;
        setBusy(true);
        onDraftChange(threadKey, submitted);
        const turnStartSeq = lastSeq.current;
        try {
            const reply = await window.workspace.startTurn({
                projectId,
                sessionId: thread.sessionId,
                runId,
                endpoint: effective?.endpoint ?? 'http://127.0.0.1:11434',
                model: sentModel,
                engineId: activeEngine,
                ...(effective?.connectionId ? { connectionId: effective.connectionId } : {}),
                ...(validatedThinkingLevel ? { thinkingLevel: validatedThinkingLevel } : {}),
                ...(activeEngine === 'claude' ? { fastMode: claudeFastMode } : {}),
                ...(activeEngine === 'codex' ? { serviceTier: codexServiceTier } : {}),
                prompt,
                mode: turnMode,
                image: image?.data,
                textFile: attachment?.data,
            });
            if (reply.status === 'thread') {
                const bucketKey = reply.thread.sessionId || threadKey;
                if (msgCountBefore > 0 && prevConfig) {
                    const changes: string[] = [];
                    if (prevConfig.engine !== nextConfig.engine) {
                        changes.push(`${formatEngineDisplayName(prevConfig.engine)} → ${formatEngineDisplayName(nextConfig.engine)}`);
                    } else if (prevConfig.model && nextConfig.model && prevConfig.model !== nextConfig.model) {
                        changes.push(`${formatTransitionModelName(prevConfig.model)} → ${formatTransitionModelName(nextConfig.model)}`);
                    }
                    const nextSupportsReasoning = effectiveModelCapabilities[sentModel]?.noReasoning !== true;
                    const sameEngineAndModel = prevConfig.engine === nextConfig.engine && prevConfig.model === nextConfig.model;
                    if ((prevConfig.thinkingLevel ?? null) !== (nextConfig.thinkingLevel ?? null) && (nextSupportsReasoning || sameEngineAndModel)) {
                        changes.push(`${formatReasoningDisplayName(prevConfig.thinkingLevel, language)} → ${formatReasoningDisplayName(nextConfig.thinkingLevel, language)}`);
                    }
                    if (changes.length > 0) {
                        recordTransitionDivider(changes.join(' · '), msgCountBefore, bucketKey);
                    }
                }
                lastCommittedConfigRef.current[bucketKey] = nextConfig;
                lastCommittedConfigRef.current[threadKey] = nextConfig;
                if (effective?.auth) recoverableTurns.set(threadKey, { id: runId, draft: { prompt, attachments } });
                onDraftChange(threadKey, (current) => (current.requestId === runId ? initialDraft : current));
                scrollPositions.delete(threadKey);
                if (mounted.current && isOriginActive({ ...origin, replySessionId: reply.thread.sessionId })) {
                    following.current = true;
                    setReadingHistory(false);
                    setAwayFromEnd(false);
                    let applied = true;
                    setThread((prev) => {
                        if (lastSeq.current > turnStartSeq && prev && prev.sessionId === reply.thread.sessionId) {
                            const runAlreadySettled = prev.messages.some((m) => m.role === 'assistant' && m.id === runId);
                            if (prev.run?.id === runId || runAlreadySettled) {
                                applied = false;
                                return prev;
                            }
                        }
                        return reply.thread;
                    });
                    if (applied) {
                        latestRunRef.current = {
                            projectId: reply.thread.projectId,
                            sessionId: reply.thread.sessionId ?? null,
                            runId: reply.thread.run?.id ?? null,
                        };
                    }
                    setError(undefined);
                }
            } else if (reply.status === 'error' && mounted.current && isOriginActive(origin)) {
                setError({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
            }
        } catch {
            if (mounted.current && isOriginActive(origin)) setError({ code: 'serviceUnavailable' });
        } finally {
            submitting.current = false;
            if (mounted.current) setBusy(false);
        }
    }

    async function stop() {
        if (!thread?.sessionId || !active || active.stopping || submitting.current) return;
        const origin = { projectId, sessionId: thread.sessionId, startSeq: lastSeq.current };
        submitting.current = true;
        setBusy(true);
        try {
            const reply = await window.workspace.stopTurn({
                projectId, sessionId: thread.sessionId, runId: active.id,
            });
            if (!mounted.current) return;
            if (reply.status === 'thread') {
                applyCommandThreadReply(reply.thread, origin);
                onNotify?.(labels.toastTurnStopped, 'calm');
            } else if (reply.status === 'error' && reply.code !== 'invalidRequest' && isOriginActive(origin)) {
                setError({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
            }
        } catch {
            if (mounted.current && isOriginActive(origin)) setError({ code: 'serviceUnavailable' });
        } finally {
            submitting.current = false;
            if (mounted.current) setBusy(false);
        }
    }

    const refreshModels = useCallback(async (forceRefresh = false) => {
        if (!effective || refreshingModels) return;
        setRefreshingModels(true);
        setModelError(undefined);
        try {
            const reply = effective.connectionId
                ? await window.workspace.inspectConnectionModels({
                    connectionId: effective.connectionId,
                    useSavedKey: !!effective.auth,
                    ...(forceRefresh ? { refresh: true } : {}),
                })
                : await window.workspace.inspectModels(projectId, effective.endpoint, undefined, !!effective.auth);
            if (!mounted.current) return;
            if (reply.status === 'models') {
                const items: ModelCatalogItem[] = reply.catalog ?? reply.models.map((id) => ({ id }));
                setSharedCatalog(activeCacheKey, items);
            } else if (reply.status === 'error') {
                const formatted = formatDesktopError(language, {
                    code: reply.code,
                    detailKey: reply.detailKey,
                    detail: reply.detail,
                });
                setModelError(formatted.headline);
            }
        } catch {
            if (mounted.current) setModelError(labels.serviceUnavailable);
        } finally {
            if (mounted.current) setRefreshingModels(false);
        }
    }, [activeCacheKey, effective, labels.serviceUnavailable, language, projectId, refreshingModels]);

    // Auto-hydrate the active connection's catalog on mount/switch (hits the host
    // disk cache immediately when warm so context window, vision, and reasoning
    // badges are accurate before the user opens the model picker).
    const autoHydratedKeyRef = useRef<string>('');
    useEffect(() => {
        if (!activeCacheKey || !effective || catalogCache[activeCacheKey]) return;
        if (autoHydratedKeyRef.current === activeCacheKey) return;
        autoHydratedKeyRef.current = activeCacheKey;
        void refreshModels(false);
    }, [activeCacheKey, catalogCache, effective, refreshModels]);

    const browseProvider = useCallback(async (credentialId: string, forceRefresh = false) => {
        const conn = savedConnections.find((c) => c.id === credentialId);
        if (!conn) return;
        const reqId = String(++browseSeq.current);
        if (!forceRefresh && catalogCache[credentialId]) {
            setBrowsedProvider({
                type: 'providerModels',
                credentialId,
                requestId: reqId,
                catalog: catalogFromItems(catalogCache[credentialId], [conn.model]),
            });
            return;
        }
        setBrowsedProvider({ type: 'providerModels', credentialId, requestId: reqId });
        try {
            const reply = await window.workspace.inspectConnectionModels({
                connectionId: conn.id,
                useSavedKey: !!conn.auth,
                ...(forceRefresh ? { refresh: true } : {}),
            });
            if (!mounted.current || browseSeq.current !== Number(reqId)) return;
            if (reply.status === 'models') {
                const items: ModelCatalogItem[] = reply.catalog ?? reply.models.map((id) => ({ id }));
                setSharedCatalog(credentialId, items);
                setBrowsedProvider({
                    type: 'providerModels',
                    credentialId,
                    requestId: reqId,
                    catalog: catalogFromItems(items, [conn.model]),
                });
            } else if (reply.status === 'error') {
                const formatted = formatDesktopError(language, {
                    code: reply.code,
                    detailKey: reply.detailKey,
                    detail: reply.detail,
                });
                setBrowsedProvider({
                    type: 'providerModels',
                    credentialId,
                    requestId: reqId,
                    errorKey: formatted.headline,
                });
            }
        } catch {
            if (mounted.current && browseSeq.current === Number(reqId)) {
                setBrowsedProvider({
                    type: 'providerModels',
                    credentialId,
                    requestId: reqId,
                    errorKey: labels.serviceUnavailable,
                });
            }
        }
    }, [catalogCache, labels.serviceUnavailable, language, savedConnections]);

    async function applyComposerModel(target: {
        projectId: string;
        sessionId: string | null;
        threadKey: string;
        isNewSession: boolean;
        selection: ComposerModelSelection;
    }): Promise<{ ok: boolean; createdSessionId: string | null }> {
        const reply = await window.workspace.setComposerModel(target.projectId, target.sessionId, target.selection);
        if (reply.status === 'error') {
            if (mounted.current && projectIdRef.current === target.projectId) {
                setModelError(labels[reply.code]);
            }
            return { ok: false, createdSessionId: null };
        }
        if (reply.status !== 'composerModelSaved') return { ok: false, createdSessionId: null };
        const savedSid = reply.thread.sessionId ?? null;
        if (target.isNewSession && savedSid) {
            setOptimisticComposerModel((prev) => (
                prev && prev.projectId === target.projectId && prev.sessionId === null
                    ? { ...prev, sessionId: savedSid }
                    : prev
            ));
            setModeByThread((prev) => {
                const inherited = prev[target.threadKey];
                if (!inherited) return prev;
                const nextKey = `${target.projectId}:${savedSid}`;
                return prev[nextKey] === inherited ? prev : { ...prev, [nextKey]: inherited };
            });
            setLastBuildModeByThread((prev) => {
                const inherited = prev[target.threadKey];
                if (!inherited) return prev;
                const nextKey = `${target.projectId}:${savedSid}`;
                return prev[nextKey] === inherited ? prev : { ...prev, [nextKey]: inherited };
            });
            if (target.threadKey && target.threadKey !== savedSid) {
                if (onPromoteDraft) {
                    onPromoteDraft(target.threadKey, savedSid);
                } else if (prevThreadKeyRef.current === target.threadKey) {
                    const pickedDraft = latestDraft.current;
                    onDraftChange(savedSid, pickedDraft);
                    onDraftChange(target.threadKey, { prompt: '', attachments: [] });
                }
            }
        }
        if (savedSid) {
            writeThreadCache(reply.thread);
        }
        const currentSid = selectedSessionIdRef.current ?? activeSessionIdRef.current;
        const stillSameThread = projectIdRef.current === target.projectId
            && (
                (target.sessionId ? currentSid === target.sessionId : false)
                || currentSid === savedSid
                || (target.isNewSession && !currentSid && prevThreadKeyRef.current === target.threadKey)
            );
        if (mounted.current && stillSameThread) {
            if (savedSid) activeSessionIdRef.current = savedSid;
            latestRunRef.current = {
                projectId: reply.thread.projectId,
                sessionId: savedSid,
                runId: reply.thread.run?.id ?? null,
            };
            setThread(reply.thread);
            onSnapshotChange(reply.snapshot);
        }
        return { ok: true, createdSessionId: savedSid };
    }

    async function flushComposerModelQueue(): Promise<boolean> {
        if (flushingComposerModelRef.current) return true;
        flushingComposerModelRef.current = true;
        let lastOk = true;
        let lastCreatedForNew: { projectId: string; threadKey: string; sessionId: string } | null = null;
        try {
            while (pendingComposerModelRef.current) {
                const next = pendingComposerModelRef.current;
                pendingComposerModelRef.current = null;
                if (!mounted.current) {
                    lastOk = false;
                    break;
                }
                const resolvedSessionId = next.isNewSession
                    && lastCreatedForNew
                    && lastCreatedForNew.projectId === next.projectId
                    && lastCreatedForNew.threadKey === next.threadKey
                    ? lastCreatedForNew.sessionId
                    : next.sessionId;
                try {
                    const result = await applyComposerModel({
                        ...next,
                        sessionId: resolvedSessionId,
                        isNewSession: resolvedSessionId === null,
                    });
                    if (result.ok && next.isNewSession && result.createdSessionId) {
                        lastCreatedForNew = {
                            projectId: next.projectId,
                            threadKey: next.threadKey,
                            sessionId: result.createdSessionId,
                        };
                    }
                    lastOk = result.ok;
                } catch {
                    if (mounted.current) setModelError(labels.serviceUnavailable);
                    lastOk = false;
                }
            }
        } finally {
            flushingComposerModelRef.current = false;
            if (mounted.current && !pendingComposerModelRef.current) {
                setOptimisticComposerModel((prev) => (prev?.projectId === projectIdRef.current ? null : prev));
            }
        }
        return lastOk;
    }

    async function selectLocalRuntimeModel(runtime: DiscoveredRuntime, model: string) {
        if (submitting.current || selectingModel) return;
        const normalizedUrl = normalizeEndpointUrl(runtime.baseUrl);
        const existing = savedConnections.find(conn => normalizeEndpointUrl(conn.endpoint) === normalizedUrl);
        if (existing) {
            await selectEngineModel('xratu', model, existing.id);
            return;
        }
        const targetProjectId = projectId;
        const targetSessionId = selectedSessionId ?? thread?.sessionId ?? null;
        const targetThreadKey = threadKey;
        captureTransitionBaseline();
        setSelectingModel(true);
        setModelError(undefined);
        try {
            const providerId = runtime.runtime === 'lm-studio' ? 'lmstudio'
                : runtime.runtime === 'llama.cpp' ? 'llamacpp' : runtime.runtime;
            const reply = await window.workspace.saveConnection({
                providerId, label: runtime.name, endpoint: runtime.baseUrl, model, setActive: false,
            });
            if (reply.status === 'ok') {
                const connection = reply.snapshot.connections?.find(conn => conn.endpoint === normalizedUrl);
                if (!connection) return;
                const saved = await applyComposerModel({
                    projectId: targetProjectId,
                    sessionId: targetSessionId,
                    threadKey: targetThreadKey,
                    isNewSession: targetSessionId === null,
                    selection: { engineId: 'xratu', connectionId: connection.id, model },
                });
                if (saved.ok) {
                    setSharedCatalog(connection.id, runtime.models);
                }
            } else if (mounted.current && reply.status === 'error') {
                setModelError(labels[reply.code]);
            }
        } catch {
            if (mounted.current) setModelError(labels.serviceUnavailable);
        } finally {
            if (mounted.current) setSelectingModel(false);
        }
    }

    async function selectEngineModel(engineId: DesktopEngineId, model: string, providerConnectionId?: string) {
        if (!thread || submitting.current) return false;
        const connectionId = engineId === 'xratu' ? providerConnectionId ?? effective?.connectionId : undefined;
        if (engineId === 'xratu' && !connectionId && !effective) return false;
        const targetSessionId = selectedSessionId ?? thread.sessionId ?? null;
        captureTransitionBaseline();
        setModelError(undefined);
        const selection: ComposerModelSelection = {
            engineId,
            model,
            ...(connectionId ? { connectionId } : {}),
        };
        lastEngineSelectionRef.current[engineId] = {
            model,
            ...(connectionId ? { connectionId } : {}),
        };
        setOptimisticComposerModel({
            projectId,
            sessionId: targetSessionId,
            selection,
        });
        pendingComposerModelRef.current = {
            projectId,
            sessionId: targetSessionId,
            threadKey,
            isNewSession: targetSessionId === null,
            selection,
        };
        return flushComposerModelQueue();
    }

    function switchEngine(targetEngine: DesktopEngineId) {
        if (!thread || submitting.current) return;
        if (activeEngine === 'xratu' && effective?.model) {
            lastEngineSelectionRef.current.xratu = {
                model: effective.model,
                ...(effective.connectionId ? { connectionId: effective.connectionId } : {}),
            };
        } else if (activeEngine !== 'xratu' && selectedCliModel) {
            lastEngineSelectionRef.current[activeEngine] = { model: selectedCliModel };
        }
        const resolved = resolveModelForEngineSwitch({
            targetEngine,
            remembered: lastEngineSelectionRef.current[targetEngine],
            effectiveXratu: effective ? { model: effective.model, connectionId: effective.connectionId } : undefined,
            savedConnectionIds: savedConnections.map((conn) => conn.id),
            threadEngineId: thread.engineId,
            threadModel: thread.model,
            configuredCliModels: snapshot?.engineConfig?.cliModels,
            discoveredCliModels: cliEngineModels,
            opencodeFreeOnly: Boolean(snapshot?.engineConfig?.opencodeFreeOnly),
        });
        if (!resolved) return;
        void selectEngineModel(resolved.engineId, resolved.model, resolved.connectionId);
    }

    function selectModel(model: string, providerConnectionId?: string) {
        return selectEngineModel('xratu', model, providerConnectionId);
    }

    const toggleFavorite = useCallback(async (favorite: ModelFavorite, enabled: boolean) => {
        const targetKey = modelFavoriteKey(favorite);
        const existing = modelPrefs.favorites;
        const nextFavorites = enabled
            ? [favorite, ...existing.filter((item) => modelFavoriteKey(item) !== targetKey)].slice(0, 200)
            : existing.filter((item) => modelFavoriteKey(item) !== targetKey);
        const reply = await window.workspace.setModelPreferences({
            ...modelPrefs,
            favorites: nextFavorites,
        }).catch(() => undefined);
        if (reply?.status === 'ok') onSnapshotChange(reply.snapshot);
    }, [modelPrefs, onSnapshotChange]);

    const setThinkingLevel = useCallback(async (level: string | null) => {
        if (!currentThinkingKey) return;
        const key = currentThinkingKey;
        const prevLevel = currentThinkingLevel;
        const typedLevel = (level || null) as ThinkingLevelValue | null;
        if ((prevLevel ?? null) === typedLevel) return;
        captureTransitionBaseline();
        setOptimisticThinking((prev) => ({ ...prev, [key]: typedLevel }));
        const seq = ++thinkingWriteSeqRef.current;
        const nextLevels = { ...modelPrefs.thinkingLevels };
        if (typedLevel) nextLevels[key] = typedLevel;
        else delete nextLevels[key];
        const reply = await window.workspace.setModelPreferences({
            ...modelPrefs,
            thinkingLevels: pruneThinkingLevels(nextLevels),
        }).catch(() => undefined);
        if (!mounted.current || seq !== thinkingWriteSeqRef.current) return;
        setOptimisticThinking((prev) => {
            if (!Object.prototype.hasOwnProperty.call(prev, key)) return prev;
            const copy = { ...prev };
            delete copy[key];
            return copy;
        });
        if (reply?.status === 'ok') onSnapshotChange(reply.snapshot);
    }, [captureTransitionBaseline, currentThinkingKey, currentThinkingLevel, modelPrefs, onSnapshotChange]);

    const programmaticScrollRef = useRef(false);
    const hydrated = thread !== undefined;

    // Auto-focus the composer whenever the user switches to a different thread
    // so they can start typing immediately without clicking inside the input first.
    useEffect(() => {
        if (embeddedSideChat || settingsOpen) return;
        const raf = window.requestAnimationFrame(() => {
            const activeEl = document.activeElement as HTMLElement | null;
            const inBlockingInput = activeEl && (
                activeEl.tagName === 'INPUT'
                || activeEl.tagName === 'TEXTAREA'
                || activeEl.isContentEditable
                || Boolean(activeEl.closest('[role="dialog"], .xterm'))
            );
            if (inBlockingInput) return;
            const promptEl = focusPrompt();
            if (promptEl && !promptEl.disabled) {
                promptEl.focus({ preventScroll: true });
            }
        });
        return () => window.cancelAnimationFrame(raf);
    }, [embeddedSideChat, focusPrompt, selectedSessionId, settingsOpen, threadKey]);

    useLayoutEffect(() => {
        const area = scroll.current;
        if (!area || !hydrated) return;
        const setScrollTopSafe = (value: number) => {
            if (Math.abs(area.scrollTop - value) <= 1) return;
            programmaticScrollRef.current = true;
            area.scrollTop = value;
            previousTranscriptTop.current = area.scrollTop;
            window.requestAnimationFrame(() => {
                programmaticScrollRef.current = false;
            });
        };
        if (!restored.current) {
            restored.current = true;
            setScrollTopSafe(initialPosition.current ?? area.scrollHeight);
            const isAtEnd = area.scrollHeight - area.scrollTop - area.clientHeight < 80;
            following.current = initialPosition.current === undefined || isAtEnd;
            setAwayFromEnd(!following.current);
        }
        if (following.current) setScrollTopSafe(area.scrollHeight);
    }, [thread, hydrated, threadKey]);

    useLayoutEffect(() => {
        const area = scroll.current;
        const content = transcriptContent.current;
        if (!area || !content || !hydrated) return;
        const observer = new ResizeObserver(() => {
            if (!following.current) return;
            const target = Math.max(0, area.scrollHeight - area.clientHeight);
            if (Math.abs(target - area.scrollTop) <= 1.5) return;
            programmaticScrollRef.current = true;
            area.scrollTop = area.scrollHeight;
            previousTranscriptTop.current = area.scrollTop;
            window.requestAnimationFrame(() => {
                programmaticScrollRef.current = false;
            });
        });
        observer.observe(content);
        observer.observe(area);
        return () => observer.disconnect();
    }, [hydrated]);

    function onTranscriptScroll() {
        const area = scroll.current;
        if (!area || !restored.current) return;
        const delta = area.scrollTop - previousTranscriptTop.current;
        previousTranscriptTop.current = area.scrollTop;
        if (programmaticScrollRef.current) return;
        if (delta !== 0) setReadingHistory(delta < 0 && area.scrollHeight - area.clientHeight - area.scrollTop > 2);
        following.current = area.scrollHeight - area.scrollTop - area.clientHeight < 80;
        setAwayFromEnd(!following.current);
        if (following.current) scrollPositions.delete(threadKey);
        else scrollPositions.set(threadKey, area.scrollTop);
    }

    const sessionId = thread?.sessionId;
    const sendEditAction = useCallback(async (runId: string, editId: string, approve?: boolean) => {
        if (!sessionId || submitting.current) return false;
        const origin = { projectId, sessionId, startSeq: lastSeq.current };
        submitting.current = true;
        setBusy(true);
        setError(undefined);
        try {
            const input = { projectId, sessionId, runId, editId };
            const reply = approve !== undefined
                ? await window.workspace.decideEdit({ ...input, approve })
                : await window.workspace.restoreEdit(input);
            if (!mounted.current) return false;
            if (reply.status === 'thread') {
                applyCommandThreadReply(reply.thread, origin);
                return true;
            }
            if (reply.status === 'error' && isOriginActive(origin)) {
                setError({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
            }
        } catch {
            if (mounted.current && isOriginActive(origin)) setError({ code: 'serviceUnavailable' });
        } finally {
            submitting.current = false;
            if (mounted.current) setBusy(false);
        }
        return false;
    }, [applyCommandThreadReply, isOriginActive, projectId, sessionId]);

    const handleApprovalDecision = useCallback(async (
        approvalId: string,
        decisions: Record<string, boolean>,
        sessionApprove?: boolean,
        feedback?: string,
        allowProject?: boolean,
    ): Promise<boolean> => {
        if (!sessionId || !active || submitting.current) return false;
        const origin = { projectId, sessionId, startSeq: lastSeq.current };
        submitting.current = true;
        setBusy(true);
        setError(undefined);
        try {
            const reply = await window.workspace.decideApproval({
                projectId,
                sessionId,
                runId: active.id,
                approvalId,
                decisions,
                ...(sessionApprove ? { sessionApprove: true } : {}),
                ...(allowProject ? { allowProject: true } : {}),
                ...(feedback ? { feedback } : {}),
            });
            if (!mounted.current) return false;
            if (reply.status === 'thread') {
                applyCommandThreadReply(reply.thread, origin);
                return true;
            }
            if (reply.status === 'error' && isOriginActive(origin)) {
                setError({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
            }
        } catch {
            if (mounted.current && isOriginActive(origin)) setError({ code: 'serviceUnavailable' });
        } finally {
            submitting.current = false;
            if (mounted.current) setBusy(false);
        }
        return false;
    }, [active, applyCommandThreadReply, isOriginActive, projectId, sessionId]);

    const handleBackgroundTerminal = useCallback((callId: string) => {
        if (!sessionId || !active) return;
        const origin = { projectId, sessionId, startSeq: lastSeq.current };
        void window.workspace.backgroundTerminal({
            projectId,
            sessionId,
            runId: active.id,
            callId,
        }).then((reply) => {
            if (reply.status === 'thread') applyCommandThreadReply(reply.thread, origin);
        }).catch(() => undefined);
    }, [active, applyCommandThreadReply, projectId, sessionId]);

    const handleRevokeGrant = useCallback((kind?: string) => {
        if (!sessionId) return;
        const origin = { projectId, sessionId, startSeq: lastSeq.current };
        void window.workspace.revokeSessionGrant({
            projectId,
            sessionId,
            ...(kind ? { kind } : {}),
        }).then((reply) => {
            if (reply.status === 'thread') applyCommandThreadReply(reply.thread, origin);
        }).catch(() => undefined);
    }, [applyCommandThreadReply, projectId, sessionId]);

    const handleQueuedAction = useCallback((itemId: string, action: 'cancel' | 'steerNow') => {
        if (!sessionId || !active) return;
        const origin = { projectId, sessionId, startSeq: lastSeq.current };
        void window.workspace.updateQueuedTurn({
            projectId,
            sessionId,
            runId: active.id,
            itemId,
            action,
        }).then((reply) => {
            if (mounted.current && reply.status === 'error' && reply.code !== 'invalidRequest' && isOriginActive(origin)) {
                setError({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
            }
        }).catch(() => {
            if (mounted.current && isOriginActive(origin)) setError({ code: 'serviceUnavailable' });
        });
    }, [active, isOriginActive, projectId, sessionId]);

    const handleCompact = useCallback(async (focus?: string) => {
        if (!sessionId || !effective || active || compacting || busy) return;
        const origin = { projectId, sessionId, startSeq: lastSeq.current };
        setCompacting(true);
        setError(undefined);
        try {
            const reply = await window.workspace.compactThread({
                projectId,
                sessionId,
                endpoint: effective.endpoint,
                model: effective.model,
                ...(effective.connectionId ? { connectionId: effective.connectionId } : {}),
                ...(focus?.trim() ? { focus: focus.trim().slice(0, 600) } : {}),
            });
            if (!mounted.current) return;
            if (reply.status === 'thread') applyCommandThreadReply(reply.thread, origin);
            else if (reply.status === 'error' && isOriginActive(origin)) {
                setError({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
            }
        } catch {
            if (mounted.current && isOriginActive(origin)) setError({ code: 'serviceUnavailable' });
        } finally {
            if (mounted.current) setCompacting(false);
        }
    }, [active, applyCommandThreadReply, busy, compacting, effective, isOriginActive, projectId, sessionId]);

    // Auto-dispatch initial question when launched via `/btw <question>` or `/راستی <سوال>` in a Side Chat tab.
    const sendRef = useRef(send);
    sendRef.current = send;
    useEffect(() => {
        if (!embeddedSideChat?.initialPrompt || initialSidePromptSentRef.current) return;
        if (!thread || (selectedSessionId && thread.sessionId !== selectedSessionId)) return;
        initialSidePromptSentRef.current = true;
        const question = embeddedSideChat.initialPrompt;
        embeddedSideChat.onInitialPromptSent?.();
        void sendRef.current(question, [], 'plan');
    }, [embeddedSideChat, selectedSessionId, thread]);

    const handleExecuteSlashItem = useCallback((item: SlashCommandItem) => {
        const chosen = preferredCommandToken(item, language, language === 'fa', '');
        void sendRef.current(`/${chosen}`, []);
        return true;
    }, [language]);

    const appendReviewComment = useCallback((comment: string) => {
        changePrompt((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${comment}` : comment));
        window.setTimeout(() => focusPrompt()?.focus(), 30);
    }, [changePrompt, focusPrompt]);

    useEffect(() => {
        if (!actionsRef) return;
        actionsRef.current = {
            decideEdit: (runId, editId, approve) => sendEditAction(runId, editId, approve),
            restoreEdit: (runId, editId) => sendEditAction(runId, editId),
            focusPrompt,
            compact: handleCompact,
            appendReviewComment,
        };
        return () => { actionsRef.current = null; };
    }, [actionsRef, appendReviewComment, focusPrompt, handleCompact, sendEditAction]);

    const handleRewindAndEditUserMessage = useCallback(async (userIndex: number, value: string, restoreFiles = false) => {
        if (!sessionId || active || busy || submitting.current || userIndex < 0 || !thread) return;
        const origin = { projectId, sessionId, startSeq: lastSeq.current };
        // Rewind counts stored turns, including hidden Hermes tool results.
        const target = thread.messages.filter(m => m.role === 'user')[userIndex];
        const storedUsers = rawThread?.messages.filter(m => m.role === 'user') ?? [];
        const storedIndex = storedUsers.findIndex(m => m.id === target?.id);
        if (storedIndex < 0) return;
        const turns = storedUsers.length - storedIndex;
        submitting.current = true;
        setBusy(true);
        setError(undefined);
        try {
            const reply = await window.workspace.rewindThread({
                projectId,
                sessionId,
                turns,
                restoreFiles,
            });
            if (!mounted.current) return;
            if (reply.status === 'threadRewound') {
                const sameOrigin = applyCommandThreadReply(reply.thread, origin);
                if (sameOrigin) {
                    setEditingQueuedItem(null);
                    if (reply.restoredFiles > 0) onRefreshGit?.();
                    changePrompt(value);
                    window.setTimeout(() => {
                        const el = focusPrompt();
                        if (el) {
                            el.focus();
                            el.setSelectionRange(value.length, value.length);
                        }
                    }, 20);
                }
                if (reply.restoredFiles > 0 || reply.conflicts.length > 0) {
                    const summary = language === 'fa'
                        ? `${reply.restoredFiles > 0 ? `${reply.restoredFiles} فایل بازیابی شد` : ''}${reply.restoredFiles > 0 && reply.conflicts.length > 0 ? ' · ' : ''}${reply.conflicts.length > 0 ? `${reply.conflicts.length} تعارض` : ''}`
                        : `${reply.restoredFiles > 0 ? `Restored ${reply.restoredFiles} file${reply.restoredFiles === 1 ? '' : 's'}` : ''}${reply.restoredFiles > 0 && reply.conflicts.length > 0 ? ' · ' : ''}${reply.conflicts.length > 0 ? `${reply.conflicts.length} conflict${reply.conflicts.length === 1 ? '' : 's'}` : ''}`;
                    onNotify?.(summary, reply.conflicts.length > 0 ? 'calm' : 'success');
                }
            } else if (reply.status === 'error' && isOriginActive(origin)) {
                setError({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
            }
        } catch {
            if (mounted.current && isOriginActive(origin)) setError({ code: 'serviceUnavailable' });
        } finally {
            submitting.current = false;
            if (mounted.current) setBusy(false);
        }
    }, [active, applyCommandThreadReply, busy, changePrompt, focusPrompt, isOriginActive, language, onNotify, onRefreshGit, projectId, rawThread, sessionId, thread]);

    const transcriptPrefs = useMemo<TranscriptPrefs>(() => ({
        expand: {},
        options: { detail: 'balanced', commands: 'collapsed', reasoning: 'collapsed', compactCompleted: true },
    }), []);

    const threadMessages = thread?.messages;
    const threadForkedFrom = thread?.forkedFrom;
    const threadSideChatOf = thread?.sideChatOf;
    const hasActiveRun = Boolean(active);

    const completedTranscript = useMemo(() => {
        const details = new Map<string, ReactNode>();
        const footers = new Map<string, ReactNode>();
        const rawMessages = threadMessages ?? [];
        // Precompute whether each message index has any applied ShadowGit file edits at or after it.
        const hasAppliedEditFrom: boolean[] = new Array(rawMessages.length).fill(false);
        let seenAppliedEdit = false;
        for (let i = rawMessages.length - 1; i >= 0; i--) {
            const msg = rawMessages[i];
            const msgEdits = msg.edits?.length ? msg.edits : (msg.edit ? [msg.edit] : []);
            if (msgEdits.some((e) => e.state === 'applied')) seenAppliedEdit = true;
            hasAppliedEditFrom[i] = seenAppliedEdit;
        }
        const mapped = rawMessages.map((message, index, all): ChatMessage => {
            const id = `${message.id}:${message.role}`;
            const status = message.status;
            const steps = threadStepsToChatSteps(message.steps);
            const edits = message.edits?.length ? message.edits : (message.edit ? [message.edit] : []);
            const emptyReply = message.role === 'assistant' && status === 'complete' && !message.content && steps.length === 0;
            const explained = status === 'failed'
                ? formatDesktopError(language, {
                    detailKey: message.errorKey,
                    detail: message.errorDetail,
                    authFailure: message.authFailure,
                    imageTurn: Boolean(all[index - 1]?.image),
                })
                : undefined;

            // Only render LegacyFilesRead for restored pre-Phase-C1 turns without step pills
            if (steps.length === 0 && message.filesRead?.length) {
                details.set(id, <LegacyFilesRead label={labels.filesRead} paths={message.filesRead} />);
            }

            if (edits.length > 0 || emptyReply || status === 'failed' || explained?.detail || message.fallbackNotice) {
                footers.set(id, <>
                    {message.fallbackNotice && (
                        <div className="desktop-fallback-notice" role="status" dir="auto">
                            <Cpu size={12} aria-hidden="true" />
                            <span>{message.fallbackNotice}</span>
                        </div>
                    )}
                    {edits.length > 0 && (
                        <TurnChangesSummary
                            edits={edits}
                            labels={labels}
                            canRestore={!hasActiveRun && !busy}
                            onRestore={(editId) => void sendEditAction(message.id, editId)}
                            onViewChanges={onOpenChanges}
                            onOpenFile={onOpenFile}
                        />
                    )}
                    {emptyReply && <p className="msg-content">{labels.noReply}</p>}
                    {status === 'failed' && explained && (() => {
                        const prevMsg = all[index - 1];
                        const retryPrompt = index === all.length - 1 && !hasActiveRun && !busy && prevMsg?.role === 'user'
                            ? prevMsg.content.trim()
                            : '';
                        return (
                        <div className={`desktop-turn-inline-status is-${explained.tone ?? 'error'}`} role="status">
                            <div className="desktop-turn-inline-status-row">
                                <AlertTriangle size={12} aria-hidden="true" />
                                <span className="desktop-turn-inline-status-text" dir="auto">{explained.headline}</span>
                                <span className="desktop-turn-inline-status-actions">
                                    {retryPrompt && (
                                        <button
                                            type="button"
                                            className="desktop-inline-link-btn"
                                            onClick={() => void sendRef.current(retryPrompt, [], message.mode ?? mode)}
                                        >
                                            {labels.tryAgain}
                                        </button>
                                    )}
                                    <button type="button" className="desktop-inline-link-btn" onClick={onOpenModelSettings}>
                                        {labels.changeModel}
                                    </button>
                                    {explained.suggestNetwork && (
                                        <button type="button" className="desktop-inline-link-btn" onClick={() => onOpenNetworkSettings()}>
                                            {labels.networkSettingsAction}
                                        </button>
                                    )}
                                    {explained.detail && (
                                        <button
                                            type="button"
                                            className="desktop-inline-link-btn is-muted"
                                            aria-expanded={expandedErrorDetailId === id}
                                            onClick={() => setExpandedErrorDetailId((cur) => (cur === id ? null : id))}
                                        >
                                            {expandedErrorDetailId === id ? labels.toastDetailsHide : labels.toastDetailsShow}
                                        </button>
                                    )}
                                </span>
                            </div>
                            {explained.detail && expandedErrorDetailId === id && (
                                <pre className="desktop-turn-inline-detail" dir="ltr">{explained.detail}</pre>
                            )}
                        </div>
                        );
                    })()}
                </>);
            }
            // Never dump harsh red error boxes into the transcript; failed turns pop a
            // floating notification and leave only a whisper-quiet inline status row.
            return {
                id,
                role: message.role,
                text: message.content,
                steps,
                ...(message.role === 'user' && hasAppliedEditFrom[index] ? { cp: message.id } : {}),
                attachments: [message.image, message.textFile].filter((item) => item !== undefined),
                createdAt: message.createdAt ?? 0,
                status: 'done',
                steered: message.steered,
                usage: turnUsageToComposerUsage(message.usage),
            };
        });
        const threadDividers = stateDividersByThread[configThreadKey] ?? stateDividersByThread[threadKey] ?? [];
        const combined: ChatMessage[] = [];
        for (let i = 0; i < mapped.length; i++) {
            combined.push(mapped[i]);
            for (const div of threadDividers) {
                if (div.afterCount === i + 1) {
                    combined.push({
                        id: div.id,
                        role: 'system',
                        tone: 'divider',
                        status: 'done',
                        text: div.text,
                        steps: [],
                        createdAt: div.createdAt,
                    });
                }
            }
        }
        for (const div of threadDividers) {
            if (div.afterCount > mapped.length) {
                combined.push({
                    id: div.id,
                    role: 'system',
                    tone: 'divider',
                    status: 'done',
                    text: div.text,
                    steps: [],
                    createdAt: div.createdAt,
                });
            }
        }
        const anchors = new Map(rawMessages.filter(message => message.steered)
            .map(message => [`${message.id}:user`, message.steerAfter] as const));
        // Hold back any trailing steered user/divider messages so they anchor cleanly
        // onto the live streaming assistant turn without remapping completed history.
        let tailStart = combined.length;
        if (hasActiveRun) {
            let idx = combined.length;
            let sawSteered = false;
            while (idx > 0) {
                const candidate = combined[idx - 1];
                if (candidate.role === 'user' && candidate.steered) {
                    sawSteered = true;
                    idx -= 1;
                } else if (candidate.role === 'system') {
                    idx -= 1;
                } else {
                    break;
                }
            }
            if (sawSteered) tailStart = idx;
        }
        const settledCombined = tailStart < combined.length ? combined.slice(0, tailStart) : combined;
        const trailingSteered = tailStart < combined.length ? combined.slice(tailStart) : [];
        const settledTimeline = placeSteeringMessages(settledCombined, anchors);
        if (threadForkedFrom && !threadSideChatOf && onOpenForkSource) {
            const id = 'thread:fork-origin';
            const boundary = threadForkedFrom.boundary ? `${threadForkedFrom.boundary.id}:${threadForkedFrom.boundary.role}` : undefined;
            const index = boundary ? settledTimeline.findIndex(message => message.id === boundary) : -1;
            settledTimeline.splice(index + 1, 0, { id, role: 'system', tone: 'divider', status: 'done',
                text: labels.threadForkedFrom, steps: [], createdAt: 0 });
            details.set(id, <button type="button" className="desktop-fork-origin"
                onClick={() => onOpenForkSource(projectId, threadForkedFrom.sessionId)}>
                <GitFork size={13} aria-hidden="true" />
                <span>{labels.threadForkedFrom}</span>
                <bdi dir="auto">{threadForkedFrom.title}</bdi>
            </button>);
        }
        return { settledTimeline, trailingSteered, anchors, details, footers };
    }, [threadMessages, threadForkedFrom, threadSideChatOf, hasActiveRun, busy, configThreadKey, expandedErrorDetailId, labels, language, mode, onOpenChanges, onOpenFile, onOpenForkSource, onOpenModelSettings, onOpenNetworkSettings, projectId, sendEditAction, stateDividersByThread, threadKey]);

    const { messages, details, footers } = useMemo(() => {
        if (!active && !compacting && completedTranscript.trailingSteered.length === 0) {
            return {
                messages: completedTranscript.settledTimeline,
                details: completedTranscript.details,
                footers: completedTranscript.footers,
            };
        }
        let details = completedTranscript.details;
        let footers = completedTranscript.footers;
        const liveRows: ChatMessage[] = [];
        if (active) {
            const id = `${active.id}:assistant`;
            const liveSteps = threadStepsToChatSteps(active.steps);
            for (const step of liveSteps) {
                step.canBackground = step.tool === 'run_terminal_command'
                    && (active.engineId === 'xratu' || step.callId?.startsWith('bridge-') === true);
            }
            const approvalPayload = active.pendingApproval
                ? pendingBatchToApprovalPayload(active.pendingApproval, labels.denyFeedbackPlaceholder, labels.allowAlwaysProject)
                : undefined;
            const pendingQ = active.pendingQuestion;
            const decisionPayloads = pendingQ && pendingQ.questions.length > 0 ? [{
                decision_id: pendingQ.questionId,
                header: pendingQ.questions[0].header || (pendingQ.source && pendingQ.source !== 'xratu'
                    ? (pendingQ.source === 'claude' ? 'Claude Code' : pendingQ.source === 'codex' ? 'Codex' : 'OpenCode')
                    : undefined),
                question: pendingQ.questions[0].question,
                options: pendingQ.questions[0].options.map((opt) => ({
                    label: opt.label,
                    ...(opt.description ? { description: opt.description } : {}),
                    ...(opt.recommended ? { recommended: true } : {}),
                })),
                multiSelect: pendingQ.questions[0].multiSelect,
                allowCustomAnswer: true,
                ...(pendingQ.questions.length > 1 ? {
                    batch: pendingQ.questions.map((q) => ({
                        id: q.id,
                        header: q.header,
                        question: q.question,
                        options: q.options.map((opt) => ({
                            label: opt.label,
                            ...(opt.description ? { description: opt.description } : {}),
                            ...(opt.recommended ? { recommended: true } : {}),
                        })),
                        multiSelect: q.multiSelect,
                        allowCustomAnswer: true,
                    })),
                } : {}),
            }] : undefined;
            const pendingSecret = active.pendingSecretRequest;
            const secretRequestPayload = pendingSecret ? {
                requestId: pendingSecret.requestId,
                label: pendingSecret.label,
                reason: pendingSecret.reason,
                ...(pendingSecret.url ? { url: pendingSecret.url } : {}),
                ...(pendingSecret.placeholder ? { placeholder: pendingSecret.placeholder } : {}),
                delivery: pendingSecret.delivery,
                ...(pendingSecret.fields ? { fields: pendingSecret.fields } : {}),
                status: 'pending' as const,
            } : undefined;
            liveRows.push({
                id,
                role: 'assistant',
                status: 'streaming',
                text: active.text,
                steps: liveSteps,
                createdAt: active.createdAt,
                awaitingApproval: Boolean(active.pendingApproval),
                waitingForWork: active.waitingForWork,
                compacting: Boolean(compacting || active.compacting),
                approval: approvalPayload,
                decisions: decisionPayloads,
                secretRequest: secretRequestPayload,
                usage: turnUsageToComposerUsage(active.usage),
            });
            if (liveSteps.length === 0 && active.filesRead.length) {
                details = new Map(completedTranscript.details);
                details.set(id, <LegacyFilesRead label={labels.filesRead} paths={active.filesRead} />);
            }
            if (active.fallbackNotice) {
                footers = new Map(completedTranscript.footers);
                footers.set(id, (
                    <div className="desktop-fallback-notice" role="status" dir="auto">
                        <Cpu size={12} aria-hidden="true" />
                        <span>{active.fallbackNotice}</span>
                    </div>
                ));
            }
        }
        const placedTail = completedTranscript.trailingSteered.length > 0
            ? placeSteeringMessages([...completedTranscript.trailingSteered, ...liveRows], completedTranscript.anchors)
            : liveRows;
        const timeline = [...completedTranscript.settledTimeline, ...placedTail];
        if (compacting || active?.compacting) {
            timeline.push({
                id: 'live:compacting',
                role: 'system',
                tone: 'divider',
                status: 'streaming',
                text: labels.compactingNow,
                steps: [],
                createdAt: Date.now(),
            });
        }
        return { messages: timeline, details, footers };
    }, [active, compacting, completedTranscript, labels.allowAlwaysProject, labels.compactingNow, labels.denyFeedbackPlaceholder, labels.filesRead]);

    const managedWork = useMemo(() => {
        const downloadsById = new Map(downloads?.filter(item => item.owner?.projectId === projectId && item.owner.sessionId === sessionId)
            .map(item => [item.id, item]));
        const jobsById = new Map(backgroundJobs?.map(job => [job.jobId, job]));
        if (!downloadsById.size && !jobsById.size) return undefined;
        const relatedDownloads = new Set<string>();
        const relatedJobs = new Set<string>();
        for (const message of messages) {
            for (const step of message.steps) {
                if (step.downloadId && downloadsById.has(step.downloadId) && onOpenDownloads) relatedDownloads.add(step.downloadId);
                if (step.background && jobsById.has(step.background.jobId) && onOpenBackgroundJob) relatedJobs.add(step.background.jobId);
            }
        }
        if (!relatedDownloads.size && !relatedJobs.size) return undefined;
        const byMessage = new Map<string, ReadonlyMap<string, ReactNode>>();
        for (const message of messages) {
            if (message.role !== 'assistant') continue;
            const rows = new Map<string, ReactNode>();
            for (const step of message.steps) {
                const callId = step.callId ?? step.id;
                const download = step.downloadId && downloadsById.get(step.downloadId);
                if (download && onOpenDownloads) {
                    rows.set(callId, <DesktopManagedWork language={language} download={download} onOpen={() => onOpenDownloads(download.id)} />);
                }
                const job = step.background && jobsById.get(step.background.jobId);
                if (job && onOpenBackgroundJob) {
                    const parsedArgs = toolArgs(step.text);
                    const explicitBackground = Boolean(step.background?.byUser || parsedArgs.background === true || parsedArgs.detach === true);
                    if (job.running || explicitBackground) {
                        rows.set(callId, <DesktopManagedWork language={language} job={job} onOpen={() => onOpenBackgroundJob(job.jobId)} />);
                    }
                }
                const tool = normalizeToolName(step.tool);
                // A null entry keeps the wait call in Activity while its work row carries the status in chat.
                if (tool === 'wait_for_download') {
                    const { id } = toolArgs(step.text);
                    if (typeof id === 'string' && relatedDownloads.has(id)) rows.set(callId, null);
                } else if (tool === 'process') {
                    const { action, jobId } = toolArgs(step.text);
                    if (action === 'wait' && typeof jobId === 'string' && relatedJobs.has(jobId)) rows.set(callId, null);
                }
            }
            if (rows.size > 0) byMessage.set(message.id, rows);
        }
        return byMessage;
    }, [backgroundJobs, downloads, language, messages, onOpenBackgroundJob, onOpenDownloads, projectId, sessionId]);

    const agentExpansion = useMemo(() => new Map<string, boolean>(), [threadKey]);
    const openChild = useCallback((id: string, trigger?: HTMLButtonElement) => {
        onOpenAgents?.(id, trigger);
    }, [onOpenAgents]);
    const { messageDelegations, detachedAgents, activeGroups } = useMemo(() => {
        const byCall = new Map(childSessions?.flatMap(child => child.parentCallId
            ? [[child.parentCallId, child] as const] : []));
        const assigned = new Set<string>();
        const messageDelegations = new Map<string, MessageDelegation>();
        const activeGroups: string[] = [];
        const renderGroup = (id: string, sessions: DesktopChildSessionView[]) => {
            const groupId = `${threadKey}:${id}`;
            if (sessions.some(isAgentActive)) activeGroups.push(groupId);
            return <DesktopAgentGroup key={groupId} groupId={groupId} sessions={sessions}
                language={language} expansion={agentExpansion} onOpen={openChild} />;
        };
        for (const message of messages) {
            if (!byCall.size || message.role !== 'assistant') continue;
            const callIds = new Set<string>();
            const children = new Map<string, DesktopChildSessionView>();
            for (const step of message.steps) {
                const callId = step.callId ?? step.id;
                const child = byCall.get(callId);
                if (!child || assigned.has(child.id)) continue;
                callIds.add(callId);
                children.set(child.id, child);
            }
            if (children.size) {
                for (const id of children.keys()) assigned.add(id);
                messageDelegations.set(message.id, { callIds, content: renderGroup(message.id, [...children.values()]) });
            }
        }
        const detached = childSessions?.filter(child => !assigned.has(child.id)) ?? [];
        return {
            messageDelegations,
            detachedAgents: detached.length ? renderGroup('detached-agents', detached) : null,
            activeGroups,
        };
    }, [agentExpansion, childSessions, language, messages, openChild, threadKey]);
    const activeGroupKey = JSON.stringify(activeGroups);
    const [jumpAgentGroup, setJumpAgentGroup] = useState<string>();
    useLayoutEffect(() => {
        const area = scroll.current;
        const ids: string[] = JSON.parse(activeGroupKey);
        const targets = [...(area?.querySelectorAll<HTMLButtonElement>('[data-agent-group]') ?? [])]
            .filter(target => ids.includes(target.dataset.agentGroup ?? ''));
        if (!area || targets.length === 0) {
            setJumpAgentGroup(undefined);
            return;
        }
        const visible = new Set<Element>();
        const observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                if (entry.isIntersecting) visible.add(entry.target);
                else visible.delete(entry.target);
            }
            setJumpAgentGroup(visible.size ? undefined : targets.at(-1)?.dataset.agentGroup);
        }, { root: area });
        targets.forEach(target => observer.observe(target));
        return () => observer.disconnect();
    }, [activeGroupKey, hydrated, messages.at(-1)?.status]);
    const activeChildList = useMemo(
        () => (childSessions ? childSessions.filter(isAgentActive) : []),
        [childSessions],
    );
    const activeAgentSummary = activeChildList.length ? agentGroupStatus(activeChildList, language) : '';

    // Pop a clean floating notification when a turn fails (without re-toasting historical failures on thread switch).
    useEffect(() => {
        if (!thread) return;
        const sid = thread.sessionId;
        const failed = thread.messages.filter((m) => m.status === 'failed');
        if (seededFailedSessionRef.current !== sid) {
            seededFailedSessionRef.current = sid;
            notifiedFailedIdsRef.current = new Set(failed.map((m) => m.id));
            return;
        }
        const newlyFailed = failed.filter((m) => !notifiedFailedIdsRef.current.has(m.id));
        if (!newlyFailed.length) return;
        for (const m of newlyFailed) notifiedFailedIdsRef.current.add(m.id);
        const latest = newlyFailed[newlyFailed.length - 1];
        const idx = thread.messages.indexOf(latest);
        const explained = formatDesktopError(language, {
            detailKey: latest.errorKey,
            detail: latest.errorDetail,
            authFailure: latest.authFailure,
            imageTurn: Boolean(thread.messages[idx - 1]?.image),
        });
        const actions: ToastAction[] = [
            { label: labels.changeModel, primary: true, onClick: onOpenModelSettings },
            ...(explained.suggestNetwork ? [{ label: labels.networkSettingsAction, onClick: () => onOpenNetworkSettings() }] : []),
        ];
        onNotify?.(explained.headline, explained.tone ?? 'error', {
            detail: explained.detail,
            actions,
        });
    }, [labels.changeModel, labels.networkSettingsAction, language, onNotify, onOpenModelSettings, onOpenNetworkSettings, thread]);

    const bannerError = error
        ? formatDesktopError(language, { code: error.code, detailKey: error.detailKey, detail: error.detail })
        : undefined;

    const lastNotifiedErrorRef = useRef<typeof error>(undefined);
    useEffect(() => {
        if (!error || !bannerError || lastNotifiedErrorRef.current === error) return;
        lastNotifiedErrorRef.current = error;
        const actions: ToastAction[] = [
            ...(error.code === 'serviceUnavailable'
                ? [{ label: labels.tryAgain, primary: true, onClick: () => setReloadNonce((v) => v + 1) }]
                : []),
            ...((error.code === 'providerKeyMissing' || error.code === 'providerAuthFailed')
                ? [{ label: labels.providerConnection, primary: true, onClick: onOpenModelSettings }]
                : []),
            ...((error.code === 'offlineBlocked' || bannerError.suggestNetwork)
                ? [{ label: labels.networkSettingsAction, onClick: () => onOpenNetworkSettings() }]
                : []),
        ];
        onNotify?.(bannerError.headline, bannerError.tone ?? 'error', {
            detail: bannerError.detail,
            ...(actions.length ? { actions } : {}),
        });
    }, [bannerError, error, labels.networkSettingsAction, labels.providerConnection, labels.tryAgain, onNotify, onOpenModelSettings, onOpenNetworkSettings]);

    const copyCode = t('copyCode');
    const renderMarkdown = useCallback((text: string) => renderDesktopMarkdown(text, copyCode, language), [copyCode, language]);
    // Only treat the thread as empty once hydrated - never flash centered empty layout while loading another thread.
    const empty = Boolean(thread) && !messages.length && !detachedAgents;
    const isOpenCodeFreeActive = useMemo(() => {
        if (activeEngine === 'opencode') {
            const matchedCliModel = selectedCliModel
                ? cliEngineModels.opencode?.find((m) => m.id === selectedCliModel)
                : undefined;
            return isOpenCodeFreeModel({
                engineId: 'opencode',
                model: selectedCliModel ?? 'default',
                provider: matchedCliModel?.provider,
                free: matchedCliModel?.free,
                opencodeFreeOnly: snapshot?.engineConfig?.opencodeFreeOnly,
            });
        }
        if (activeEngine === 'xratu' && effective) {
            return isOpenCodeFreeModel({
                engineId: 'xratu',
                endpoint: effective.endpoint,
                model: effective.model,
                free: activeCatalog.capabilities[effective.model]?.free,
            });
        }
        return false;
    }, [
        activeCatalog.capabilities,
        activeEngine,
        cliEngineModels.opencode,
        effective,
        selectedCliModel,
        snapshot?.engineConfig?.opencodeFreeOnly,
    ]);
    const activeProviderScope: ProxyProviderScope = useMemo(() => {
        if (isOpenCodeFreeActive) return 'opencode-free';
        if (isCliEngine || !effective) return 'foreign';
        if (isIranianProvider(effective.providerId)) return 'iranian';
        try {
            const host = new URL(effective.endpoint).hostname.toLowerCase();
            if (host.endsWith('.ir') || host === 'gapgpt.app' || host.endsWith('.gapgpt.app') || host === 'navaan.ai' || host.endsWith('.navaan.ai')) {
                return 'iranian';
            }
        } catch {
            // ignore malformed endpoint
        }
        return 'foreign';
    }, [effective, isCliEngine, isOpenCodeFreeActive]);
    const activeMode: TurnMode = active?.mode ?? mode;

    const permissionSummaryLabel = activeMode === 'full'
        ? labels.modeFull
        : activeMode === 'auto'
            ? labels.modeAutoReview
            : activeMode === 'auto-edit'
                ? labels.modeAutoEdit
                : activeMode === 'plan'
                    ? labels.readOnlyMode
                    : t('surfaceAskFirst');

    const activeCliStatus = useMemo(
        () => (isCliEngine ? detectedCliEngines.find((e) => e.id === activeEngine) : undefined),
        [isCliEngine, detectedCliEngines, activeEngine],
    );
    const activeCliQuota = activeCliStatus?.quota ?? null;
    const codexAvailableTiers = useMemo<readonly CliServiceTier[]>(() => {
        if (activeEngine !== 'codex') return [];
        const modelInfo = (activeCliStatus?.models ?? []).find((m) => m.id === selectedCliModel);
        if (modelInfo?.serviceTiers && modelInfo.serviceTiers.length > 1) return modelInfo.serviceTiers;
        return ['standard', 'fast'];
    }, [activeEngine, activeCliStatus, selectedCliModel]);
    const effectiveFastMode = thread?.fastMode ?? claudeFastMode;
    const effectiveServiceTier: CliServiceTier = thread?.serviceTier ?? codexServiceTier;
    const promptSuggestionsEnabled = snapshot?.engineConfig?.promptSuggestionsEnabled !== false;
    const activePromptSuggestion = useMemo(() => {
        if (!promptSuggestionsEnabled || active || !thread?.promptSuggestion) return null;
        const lastAssistant = [...thread.messages].reverse().find((m) => m.role === 'assistant');
        if (!lastAssistant || lastAssistant.status !== 'complete') return null;
        if (thread.promptSuggestion.runId !== lastAssistant.id) return null;
        const key = `${thread.sessionId ?? ''}:${thread.promptSuggestion.runId}`;
        if (dismissedSuggestionKey === key) return null;
        return thread.promptSuggestion;
    }, [promptSuggestionsEnabled, active, thread, dismissedSuggestionKey]);
    const [limitNowMs, setLimitNowMs] = useState(() => Date.now());
    const activeLimitRecovery = !active && thread?.limitRecovery ? thread.limitRecovery : null;
    useEffect(() => {
        if (!activeLimitRecovery?.resetAt) return;
        setLimitNowMs(Date.now());
        const timer = setInterval(() => setLimitNowMs(Date.now()), 30_000);
        return () => clearInterval(timer);
    }, [activeLimitRecovery?.resetAt]);

    const handleDecisionResponse = useCallback((decisionId: string, answer?: string, dismissed?: boolean) => {
        const sid = thread?.sessionId;
        const run = thread?.run;
        const pendingQ = run?.pendingQuestion;
        if (!sid || !run || !pendingQ || pendingQ.questionId !== decisionId) return;
        let answers: Record<string, string[]> = {};
        if (!dismissed && answer) {
            try {
                const parsed = JSON.parse(answer) as { __batchAnswers?: Record<string, string[]> } | string[];
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.__batchAnswers) {
                    answers = parsed.__batchAnswers;
                } else if (Array.isArray(parsed) && pendingQ.questions[0]) {
                    answers = { [pendingQ.questions[0].id]: parsed.map(String) };
                } else if (pendingQ.questions[0]) {
                    answers = { [pendingQ.questions[0].id]: [answer] };
                }
            } catch {
                if (pendingQ.questions[0]) answers = { [pendingQ.questions[0].id]: [answer] };
            }
        }
        const origin = { projectId, sessionId: sid, startSeq: lastSeq.current };
        void window.workspace.answerQuestion({
            projectId,
            sessionId: sid,
            runId: run.id,
            questionId: decisionId,
            answers,
            ...(dismissed ? { cancelled: true } : {}),
        }).then((reply) => {
            if (reply?.status === 'thread') applyCommandThreadReply(reply.thread, origin);
        }).catch(() => undefined);
    }, [applyCommandThreadReply, projectId, thread?.run, thread?.sessionId]);

    const handleSecretRequestAnswer = useCallback(async (
        requestId: string,
        answer:
            | { action: 'save'; secret?: string; values?: Record<string, string> }
            | { action: 'decline' },
    ): Promise<{ ok: true } | { ok: false; reason?: string }> => {
        const sid = thread?.sessionId;
        const run = thread?.run;
        const pending = run?.pendingSecretRequest;
        if (!sid || !run || !pending || pending.requestId !== requestId) {
            return { ok: false, reason: 'agent_stopped' };
        }
        const origin = { projectId, sessionId: sid, startSeq: lastSeq.current };
        try {
            const reply = await window.workspace.answerSecretRequest({
                projectId,
                sessionId: sid,
                runId: run.id,
                requestId,
                action: answer.action,
                ...(answer.action === 'save' && answer.secret !== undefined ? { secret: answer.secret } : {}),
                ...(answer.action === 'save' && answer.values !== undefined ? { values: answer.values } : {}),
            });
            if (reply?.status === 'thread') {
                applyCommandThreadReply(reply.thread, origin);
                return { ok: true };
            }
            if (reply?.status === 'error') {
                return { ok: false, reason: reply.detail };
            }
            return { ok: false };
        } catch {
            return { ok: false };
        }
    }, [applyCommandThreadReply, projectId, thread?.run, thread?.sessionId]);

    const handleToggleLimitAutoResume = useCallback(async () => {
        if (!thread?.sessionId || !activeLimitRecovery) return;
        const origin = { projectId, sessionId: thread.sessionId, startSeq: lastSeq.current };
        const reply = await window.workspace.updateLimitRecovery({
            projectId,
            sessionId: thread.sessionId,
            runId: activeLimitRecovery.runId,
            resetAt: activeLimitRecovery.resetAt,
            autoResume: !activeLimitRecovery.autoResume,
        }).catch(() => undefined);
        if (reply?.status === 'thread') applyCommandThreadReply(reply.thread, origin);
    }, [activeLimitRecovery, applyCommandThreadReply, projectId, thread?.sessionId]);

    const latestProposedPlan = useMemo(() => {
        if (active?.proposedPlan) return active.proposedPlan;
        const lastMsg = thread?.messages.at(-1);
        if (lastMsg?.role === 'assistant' && lastMsg.proposedPlan && !lastMsg.proposedPlan.approved) {
            return lastMsg.proposedPlan;
        }
        return null;
    }, [active?.proposedPlan, thread?.messages]);

    const currentTasks = useMemo(() => {
        const steps = [...(thread?.messages ?? []).flatMap(message => message.steps ?? []), ...(active?.steps ?? [])];
        for (let index = steps.length - 1; index >= 0; index--) {
            const step = steps[index];
            if (step.kind !== 'toolCall' || step.tool !== 'update_task_list' || step.isError || step.result === undefined) continue;
            return parseTaskListStep(step.text);
        }
        return null;
    }, [thread?.messages, active?.steps]);
    useEffect(() => { setTaskChipOpen(false); }, [threadKey]);
    useEffect(() => {
        if (!taskChipOpen) return;
        const dismiss = (event: MouseEvent) => {
            if (!(event.target instanceof Element) || !event.target.closest('.desktop-task-progress')) setTaskChipOpen(false);
        };
        const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setTaskChipOpen(false); };
        document.addEventListener('pointerdown', dismiss);
        document.addEventListener('keydown', escape);
        return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', escape); };
    }, [taskChipOpen]);

    const composerUsage = turnUsageToComposerUsage(active?.usage ?? thread?.usage);
    const activeModelId = isCliEngine ? (selectedCliModel || activeEngine) : (effective?.model ?? '');
    const activeProviderId = isCliEngine ? activeEngine : (effective?.providerId ?? effective?.connectionId ?? undefined);
    const threadMatchesSelection = Boolean(
        thread
        && (thread.engineId ?? 'xratu') === activeEngine
        && (!thread.model || thread.model === activeModelId),
    );
    const activeMatchesSelection = Boolean(active && (active.engineId ?? 'xratu') === activeEngine);
    const cliModelContextWindow = isCliEngine && selectedCliModel
        ? (cliEngineModels[activeEngine]?.find((m) => m.id === selectedCliModel)?.contextWindow
            ?? knownModelKnowledge(selectedCliModel)?.contextWindow)
        : undefined;
    const modelKnownWindow = isCliEngine
        ? cliModelContextWindow
        : (effective ? (activeCatalog.contextWindows[effective.model] ?? knownModelKnowledge(effective.model)?.contextWindow) : undefined);
    const defaultModelContextWindow = (activeMatchesSelection ? active?.usage?.contextWindow : undefined)
        ?? modelKnownWindow
        ?? (threadMatchesSelection ? thread?.usage?.contextWindow : undefined)
        ?? null;
    const resolvedOverrideWindow = resolveModelContextWindow(desktopPrefs, {
        engineId: activeEngine,
        providerId: activeProviderId,
        modelId: activeModelId,
    });
    const effectiveContextWindow = resolvedOverrideWindow ?? defaultModelContextWindow;
    const canCompact = Boolean(sessionId && effective && !isCliEngine && !active && !busy && (thread?.messages.length ?? 0) >= 4);
    const canFork = Boolean(sessionId && onForkThread && !active && !busy && (thread?.messages.length ?? 0) >= 1);
    const isHermesThread = Boolean(lastMessage?.hermes || thread?.messages.some((m) => Boolean(m.hermes)));
    const planReady = Boolean(
        !embeddedSideChat
        && !active && !busy
        && lastMessage?.role === 'assistant'
        && lastMessage.status === 'complete'
        && !isHermesThread
        && lastMessage.mode === 'plan'
        && lastMessage.content.trim().length > 0,
    );
    const interruptedRecovery = useMemo(() => {
        if (active || busy || !lastMessage || lastMessage.role !== 'assistant' || lastMessage.status !== 'interrupted') {
            return null;
        }
        if (dismissedInterruptedId === lastMessage.id) return null;
        const msgs = thread?.messages ?? [];
        const prevUser = [...msgs].reverse().find((m) => m.role === 'user' && m.content.trim().length > 0);
        return { messageId: lastMessage.id, prompt: prevUser?.content ?? '' };
    }, [active, busy, dismissedInterruptedId, lastMessage, thread?.messages]);
    const sessionGrants = thread?.sessionGrants ?? [];
    const queuedItems = active?.queued ?? thread?.queued ?? [];
    const transcriptLinks = useMemo(() => ({
        projectPath: gitState?.cwd ?? project.path,
        onOpenFile,
        onOpenExternal: (url: string) => { void window.workspace.openExternalUrl(url); },
    }), [gitState?.cwd, onOpenFile, project.path]);

    const handleTranscriptContextMenu = useCallback((ev: React.MouseEvent<HTMLDivElement>) => {
        const target = ev.target instanceof HTMLElement ? ev.target : null;
        if (!target) return;
        const selectedText = window.getSelection()?.toString() ?? '';
        const codeBlock = target.closest('pre');
        const msgEl = target.closest('.msg, article');
        const items: ContextMenuEntry[] = [];
        if (selectedText) {
            items.push({
                id: 'copy-selection',
                label: labels.ctxCopySelection,
                icon: <Copy size={13} />,
                onSelect: () => { void copyToClipboard(selectedText); },
            });
            items.push({
                id: 'quote-selection',
                label: labels.ctxQuoteInComposer,
                icon: <MessageSquareQuote size={13} />,
                onSelect: () => appendReviewComment(`> ${selectedText.split('\n').join('\n> ')}`),
            });
        }
        if (codeBlock) {
            const codeText = (codeBlock.querySelector('code')?.textContent ?? codeBlock.textContent ?? '').trim();
            if (codeText) {
                items.push({
                    id: 'copy-code',
                    label: labels.ctxCopyCode,
                    icon: <CodeXml size={13} />,
                    onSelect: () => { void copyToClipboard(codeText); },
                });
            }
        }
        if (msgEl) {
            const msgText = (msgEl.querySelector('.msg-content, .md-body')?.textContent ?? msgEl.textContent ?? '').trim();
            if (msgText) {
                items.push({
                    id: 'copy-message',
                    label: labels.ctxCopyMessage,
                    icon: <Copy size={13} />,
                    onSelect: () => { void copyToClipboard(msgText); },
                });
            }
        }
        if (items.length > 0) {
            ev.preventDefault();
            openMenu(ev.clientX, ev.clientY, items);
        }
    }, [appendReviewComment, labels, openMenu]);

    return <section aria-label={labels.conversation} className={`conversation-panel desktop-conversation${readingHistory ? ' is-reading-history' : ''}${empty ? ' empty-conversation' : ''}${embeddedSideChat ? ' is-sidechat' : ''}`}>
        <div className="chat-stage desktop-transcript-area" onContextMenu={handleTranscriptContextMenu}>
            <AgentNavigation.Provider value={openChild}>
                <TranscriptLinks.Provider value={transcriptLinks}>
                    <TranscriptClipboard.Provider value={copyToClipboard}>
                        <MessageList
                            ref={scroll}
                            contentRef={transcriptContent}
                            messages={messages}
                            onScroll={onTranscriptScroll}
                            tabIndex={0}
                            busy={!!active || busy}
                            messageDetails={details}
                            messageFooters={footers}
                            transcriptPrefs={transcriptPrefs}
                            messageDelegations={messageDelegations}
                            managedWork={managedWork}
                            endContent={detachedAgents}
                            onApprovalDecision={handleApprovalDecision}
                            onDecisionResponse={handleDecisionResponse}
                            onSecretRequestAnswer={handleSecretRequestAnswer}
                            onBackgroundTerminal={handleBackgroundTerminal}
                            onEditMessage={(idx, val, restoreFiles) => void handleRewindAndEditUserMessage(idx, val, restoreFiles ?? false)}
                            editDisabledTitle={language === 'fa' ? 'در حین اجرای پاسخ امکان ویرایش نیست' : 'Unavailable while a turn is running'}
                            restoreDisabledTitle={language === 'fa'
                                ? 'برای این نوبت هیچ تغییری قابل برگشت نیست.'
                                : 'No ShadowGit file edits available to revert for this turn'}
                            onForkMessage={canFork && sessionId ? () => void onForkThread?.(projectId, sessionId) : undefined}
                            forkLabel={labels.threadFork}
                            renderAssistantMarkdown={renderMarkdown}
                            directionOfText={directionOfText}
                        />
                    </TranscriptClipboard.Provider>
                </TranscriptLinks.Provider>
            </AgentNavigation.Provider>
            {browserPreview}
            {jumpAgentGroup && activeGroups.includes(jumpAgentGroup) && activeAgentSummary ? <button
                type="button"
                className="jump-btn desktop-jump desktop-agent-jump"
                aria-label={`${labels.subsessionsJump} (${activeAgentSummary})`}
                onClick={() => {
                    const target = [...(scroll.current?.querySelectorAll<HTMLButtonElement>('[data-agent-group]') ?? [])]
                        .find(button => button.dataset.agentGroup === jumpAgentGroup);
                    target?.closest('.desktop-agent-group')?.scrollIntoView({ block: 'center' });
                    target?.focus({ preventScroll: true });
                }}
            ><SubagentAvatarCircles
                items={activeChildList.map((child) => ({
                    id: child.id,
                    engineId: child.engineId,
                    title: child.title || child.profile,
                    tone: agentTone(child.state),
                }))}
                maxVisible={3}
                size="xs"
                language={language}
                showSingleStatus
            /><span>{activeAgentSummary}</span><ArrowDown size={12} aria-hidden="true" /></button>
            : awayFromEnd && <button
                type="button"
                className="jump-btn desktop-jump"
                onClick={() => {
                    const area = scroll.current;
                    if (area) {
                        area.scrollTop = area.scrollHeight;
                        following.current = true;
                        setReadingHistory(false);
                        setAwayFromEnd(false);
                        scrollPositions.delete(threadKey);
                    }
                }}
            ><ArrowDown size={13} /><span>{t('jumpToBottom')}</span></button>}
        </div>
        <div className="compose-dock desktop-composer-area"
            onFocusCapture={() => setReadingHistory(false)}
            onPointerDownCapture={() => setReadingHistory(false)}
            onKeyDownCapture={() => setReadingHistory(false)}
        >
            {thread && empty && (
                <h2 className="composer-welcome" dir="auto">
                    {embeddedSideChat
                        ? labels.sideChatReadyHint
                        : (!project.scratch && project.name
                            ? (language === 'fa'
                                ? <>توی <bdi>{project.name}</bdi> چی بسازیم؟</>
                                : <>What are we building in <bdi>{project.name}</bdi>?</>)
                            : t('surfaceEmptyPrompt'))}
                </h2>
            )}
            {activeLimitRecovery && (() => {
                const resetAt = activeLimitRecovery.resetAt;
                const resetMs = resetAt ? Date.parse(resetAt) : NaN;
                const canSchedule = Boolean(resetAt && Number.isFinite(resetMs) && resetMs > activeLimitRecovery.stoppedAt);
                const remainingMs = Number.isFinite(resetMs) ? resetMs - limitNowMs : 0;
                const exactDuration = Number.isFinite(resetMs) && remainingMs > 60_000
                    ? formatExactDuration(remainingMs, language)
                    : null;
                const clock = resetAt ? formatResetClock(resetAt, language, limitNowMs) : null;
                const detail = !resetAt
                    ? labels.limitResetUnavailable
                    : activeLimitRecovery.autoResume
                        ? (exactDuration
                            ? `${labels.limitResumesIn.replace('{time}', exactDuration)}${clock ? ` · ${clock}` : ''}`
                            : labels.limitResumesSoon)
                        : (exactDuration
                            ? `${labels.quotaResetsIn.replace('{time}', exactDuration)}${clock ? ` · ${clock}` : ''}`
                            : labels.quotaResetsSoon);
                return (
                    <div className="xratu-limit-recovery-banner" role="status">
                        <span className="xratu-limit-recovery-icon" aria-hidden="true">
                            <Gauge size={14} />
                        </span>
                        <div className="xratu-limit-recovery-copy">
                            <strong>{labels.limitReachedTitle}</strong>
                            <span dir="auto">{detail}</span>
                        </div>
                        {canSchedule && (
                            <button
                                type="button"
                                className="xratu-limit-recovery-btn"
                                onClick={() => void handleToggleLimitAutoResume()}
                            >
                                {activeLimitRecovery.autoResume ? labels.limitCancelAutoResume : labels.limitResumeAtReset}
                            </button>
                        )}
                    </div>
                );
            })()}
            {latestProposedPlan && (
                <ProposedPlanCard
                    plan={latestProposedPlan}
                    language={language}
                    disabled={!!active || busy}
                    onApproveBuild={() => {
                        const targetMode: TurnMode = lastBuildMode === 'full' || lastBuildMode === 'auto' ? lastBuildMode : 'auto-edit';
                        setMode(targetMode);
                        void send('Approve and implement the proposed plan step by step.', [], targetMode);
                    }}
                    onRevise={() => focusPrompt()?.focus()}
                />
            )}
            {planReady && !latestProposedPlan && (
                <div className="desktop-plan-approval" role="region" aria-label={labels.planReadyBanner}>
                    <div className="desktop-plan-approval-head">
                        <ListChecks size={14} aria-hidden="true" />
                        <strong>{labels.planReadyBanner}</strong>
                    </div>
                    <div className="desktop-plan-approval-actions">
                        <button
                            type="button"
                            className="settings-primary-action"
                            onClick={() => {
                                setMode('auto-edit');
                                void send('Approve and implement the proposed plan step by step.', [], 'auto-edit');
                            }}
                        >
                            {labels.planApproveAndBuild}
                        </button>
                        <button
                            type="button"
                            className="settings-ghost-action"
                            onClick={() => {
                                setMode('ask');
                                void send('Implement the approved plan, asking before edits and commands.', [], 'ask');
                            }}
                        >
                            {labels.planBuildWithAsk}
                        </button>
                        <button
                            type="button"
                            className="settings-ghost-action"
                            onClick={() => focusPrompt()?.focus()}
                        >
                            {labels.planKeepRefining}
                        </button>
                    </div>
                </div>
            )}
            {interruptedRecovery && (
                <div className="desktop-interrupted-banner" role="status">
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span className="desktop-interrupted-copy">{labels.interruptedRecoveryBanner}</span>
                    <div className="desktop-interrupted-actions">
                        {interruptedRecovery.prompt && (
                            <button
                                type="button"
                                className="settings-primary-action"
                                onClick={() => {
                                    setDismissedInterruptedId(interruptedRecovery.messageId);
                                    void send(interruptedRecovery.prompt, []);
                                }}
                            >
                                <RotateCcw size={12} />
                                <span>{labels.interruptedRecoveryRetry}</span>
                            </button>
                        )}
                        <button
                            type="button"
                            className="settings-ghost-action"
                            onClick={() => setDismissedInterruptedId(interruptedRecovery.messageId)}
                        >
                            {labels.interruptedRecoveryDismiss}
                        </button>
                    </div>
                </div>
            )}
            {queuedItems.length > 0 && (
                <div className="desktop-queued-stack">
                    {queuedItems.map((item) => (
                        <QueuedMessage
                            key={item.id}
                            value={item.text}
                            attachments={[]}
                            busy={busy}
                            active={editingQueuedItem?.id === item.id}
                            dispatching={item.mode === 'steer'}
                            native={Boolean(active?.engineId && active.engineId !== 'xratu')}
                            onSendNow={() => handleQueuedAction(item.id, 'steerNow')}
                            onEdit={() => {
                                setEditingQueuedItem({ id: item.id, text: item.text });
                                changePrompt(item.text);
                                focusPrompt()?.focus();
                            }}
                            onCancel={() => {
                                if (editingQueuedItem?.id === item.id) {
                                    setEditingQueuedItem(null);
                                    changePrompt('');
                                }
                                handleQueuedAction(item.id, 'cancel');
                            }}
                        />
                    ))}
                </div>
            )}
            {bannerError && (
                <div className="desktop-recovery" role="alert">
                    <AlertTriangle size={13} aria-hidden="true" />
                    <span className="desktop-recovery-copy" dir="auto">{bannerError.headline}</span>
                    <div className="desktop-recovery-actions">
                        {error?.code === 'serviceUnavailable' && (
                            <button type="button" className="desktop-inline-link-btn" onClick={() => setReloadNonce((value) => value + 1)}>
                                {labels.tryAgain}
                            </button>
                        )}
                        {(error?.code === 'providerKeyMissing' || error?.code === 'providerAuthFailed') && (
                            <button type="button" className="desktop-inline-link-btn" onClick={onOpenModelSettings}>
                                {labels.providerConnection}
                            </button>
                        )}
                        {(error?.code === 'offlineBlocked' || bannerError.suggestNetwork) && (
                            <button type="button" className="desktop-inline-link-btn" onClick={() => onOpenNetworkSettings()}>
                                {labels.networkSettingsAction}
                            </button>
                        )}
                        <button
                            type="button"
                            className="desktop-recovery-dismiss"
                            aria-label={labels.close}
                            onClick={() => setError(undefined)}
                        >
                            <X size={12} />
                        </button>
                    </div>
                </div>
            )}
            {!embeddedSideChat && activeEngine === 'claude' && (() => {
                const claudeRoute = resolveClaudeSafeProxyRoute(
                    (thread?.proxyRoute ?? 'inherit') as ProxyRouteSpec,
                );
                const pinnedNodeId = claudeRoute.startsWith('node:') ? claudeRoute.slice(5) : null;
                const pinnedNode = pinnedNodeId
                    ? (proxyStatus?.nodes ?? []).find((n) => n.id === pinnedNodeId) ?? null
                    : null;
                const unsupportedPinned = Boolean(pinnedNode && isAnthropicUnsupportedRegion(pinnedNode.region));
                const noticeKey = pinnedNodeId ? `node:${pinnedNodeId}` : 'default';
                if (claudeNoticeDismissedKey === noticeKey) return null;
                return (
                    <div
                        className={`desktop-recovery is-claude-warning${unsupportedPinned ? ' is-claude-danger' : ''}`}
                        role="alert"
                    >
                        <AlertTriangle size={14} aria-hidden="true" />
                        <span className="desktop-recovery-copy" dir="auto">
                            <strong>{labels.claudeStaticIpBannerTitle}:</strong>{' '}
                            {unsupportedPinned
                                ? labels.claudeProxyUnsupportedRegionWarning
                                : pinnedNodeId
                                    ? labels.claudeProxyPinnedWarning
                                    : labels.claudeStaticIpBannerBody}
                        </span>
                        <div className="desktop-recovery-actions">
                            {pinnedNodeId && sessionId && (
                                <button
                                    type="button"
                                    className="desktop-inline-link-btn"
                                    onClick={() => {
                                        const origin = { projectId, sessionId: sessionId ?? null, startSeq: lastSeq.current };
                                        void window.workspace.proxySetThreadRoute(projectId, sessionId, 'inherit').then((reply) => {
                                            if (reply.status === 'thread' && mounted.current && isOriginActive(origin)) {
                                                setThread((prev) => (prev && prev.sessionId === sessionId ? { ...prev, proxyRoute: undefined } : prev));
                                            }
                                        });
                                    }}
                                >
                                    {labels.claudeSwitchToExternalBtn}
                                </button>
                            )}
                            <button
                                type="button"
                                className="desktop-recovery-dismiss"
                                aria-label={labels.close}
                                onClick={() => dismissClaudeNotice(noticeKey)}
                            >
                                <X size={12} />
                            </button>
                        </div>
                    </div>
                );
            })()}
            {thread?.goal && thread.sessionId && (
                <div className={`xratu-goal-bar${thread.goal.status === 'paused' ? ' is-paused' : ''}`} role="status">
                    <Target size={13} className="xratu-goal-icon" aria-hidden="true" />
                    <span className="xratu-goal-tag">
                        {thread.goal.status === 'paused' ? labels.goalBannerPaused : labels.goalBannerLabel}
                    </span>
                    <span className="xratu-goal-text" dir="auto" title={thread.goal.objective}>
                        {thread.goal.objective}
                    </span>
                    <div className="xratu-goal-actions">
                        <button
                            type="button"
                            className="xratu-goal-btn"
                            onClick={() => {
                                if (!thread?.sessionId || !thread.goal) return;
                                const origin = { projectId, sessionId: thread.sessionId, startSeq: lastSeq.current };
                                void window.workspace.manageThreadGoal({
                                    projectId,
                                    sessionId: thread.sessionId,
                                    action: thread.goal.status === 'paused' ? 'resume' : 'pause',
                                }).then((reply) => {
                                    if (reply.status === 'thread') applyCommandThreadReply(reply.thread, origin);
                                }).catch(() => undefined);
                            }}
                        >
                            {thread.goal.status === 'paused' ? <Play size={11} /> : <Pause size={11} />}
                            <span>{thread.goal.status === 'paused' ? labels.goalResume : labels.goalPause}</span>
                        </button>
                        <button
                            type="button"
                            className="xratu-goal-btn is-clear"
                            aria-label={labels.goalClear}
                            title={labels.goalClear}
                            onClick={() => {
                                if (!thread?.sessionId) return;
                                const origin = { projectId, sessionId: thread.sessionId, startSeq: lastSeq.current };
                                void window.workspace.manageThreadGoal({
                                    projectId,
                                    sessionId: thread.sessionId,
                                    action: 'clear',
                                }).then((reply) => {
                                    if (reply.status === 'thread') applyCommandThreadReply(reply.thread, origin);
                                }).catch(() => undefined);
                            }}
                        >
                            <X size={11} />
                        </button>
                    </div>
                </div>
            )}
            <div className="desktop-composer" ref={composer}>
                <InputBar
                    draftKey={threadKey}
                    typographyKey={typographyKey}
                    draftText={{ value: draft.prompt, onChange: changePrompt }}
                    textLimit={promptLimit}
                    sendShortcut={desktopPrefs.sendShortcut}
                    draftAttachments={{ value: draft.attachments, onChange: changeAttachments }}
                    busy={!!active}
                    sendDisabled={!thread || (!!selectedSessionId && thread.sessionId !== selectedSessionId) || busy || selectingModel}
                    sendWhileBusy={true}
                    queueWhileBusy={desktopPrefs.doubleEnterToSteer || desktopPrefs.followUpBehavior === 'queue'}
                    keyboardSteer={active && !active.stopping && !editingQueuedItem && desktopPrefs.doubleEnterToSteer
                        ? { runId: active.id, queue: queueKeyboardFollowUp }
                        : undefined}
                    stopDisabled={active?.stopping || busy}
                    onCancel={() => void stop()}
                    onSend={(prompt, attachments) => { void send(prompt, attachments); return false; }}
                    editDraft={editingQueuedItem ? { value: editingQueuedItem.text } : null}
                    editingQueued={Boolean(editingQueuedItem)}
                    onCancelEdit={() => {
                        setEditingQueuedItem(null);
                        changePrompt('');
                    }}
                    attachmentLimits={attachmentLimits}
                    workspaceFiles={projectFiles?.names}
                    workspaceFileStatus={projectFiles?.status}
                    onRequestFiles={requestFiles}
                    contextMentions={contextMentions}
                    onPickContextMention={handlePickContextMention}
                    availableSkills={availableSkills}
                    onRequestSkills={() => void requestSkills()}
                    skillMenuHeading={labels.skillsMenuHeading}
                    skillNoMatches={labels.skillsNoMatches}
                    slashCommands={slashCatalog}
                    onRequestSlashCommands={() => void requestSlashCommands()}
                    onExecuteSlashCommand={handleExecuteSlashItem}
                    slashMenuHeading={labels.slashMenuHeading}
                    slashNoMatches={labels.slashNoMatches}
                    openModelPickerNonce={openModelPickerNonce}
                    showSummary={true}
                    autoFocus={!embeddedSideChat}
                    planMode={activeMode === 'plan'}
                    yolo={(activeMode === 'plan' ? lastBuildMode : activeMode) === 'full'}
                    policyDisabled={!!active || busy}
                    clearSessionApprovals={sessionGrants.length ? { label: labels.clearSessionGrants, onClear: () => handleRevokeGrant() } : undefined}
                    onToggleYolo={() => setMode(mode === 'full' ? 'ask' : 'full')}
                    permissionValue={activeMode === 'plan' ? lastBuildMode : activeMode}
                    permissionOptions={[
                        { value: 'ask', label: t('surfaceAskFirst') },
                        { value: 'auto-edit', label: labels.modeAutoEdit },
                        ...((activeEngine === 'codex' || activeEngine === 'claude')
                            ? [{ value: 'auto', label: labels.modeAutoReview }]
                            : []),
                        { value: 'full', label: labels.modeFull },
                    ]}
                    onSelectPermission={(value) => {
                        if (value !== 'ask' && value !== 'auto-edit' && value !== 'auto' && value !== 'full') return;
                        setLastBuildMode(value);
                        if (mode !== 'plan') setMode(value);
                        if (thread?.sessionId && active) {
                            void window.workspace.updateLiveSessionOptions({
                                projectId,
                                sessionId: thread.sessionId,
                                mode: value,
                            }).catch(() => undefined);
                        }
                    }}
                    summaryPermissionLabel={permissionSummaryLabel}
                    promptSuggestion={activePromptSuggestion?.text ?? null}
                    onAcceptPromptSuggestion={() => {
                        if (activePromptSuggestion && thread?.sessionId) {
                            setDismissedSuggestionKey(`${thread.sessionId}:${activePromptSuggestion.runId}`);
                            void window.workspace.dismissPromptSuggestion({
                                projectId,
                                sessionId: thread.sessionId,
                                runId: activePromptSuggestion.runId,
                            }).catch(() => undefined);
                        }
                    }}
                    onDismissPromptSuggestion={activePromptSuggestion ? () => {
                        if (!thread?.sessionId) return;
                        setDismissedSuggestionKey(`${thread.sessionId}:${activePromptSuggestion.runId}`);
                        void window.workspace.dismissPromptSuggestion({
                            projectId,
                            sessionId: thread.sessionId,
                            runId: activePromptSuggestion.runId,
                        }).catch(() => undefined);
                    } : undefined}
                    fastMode={activeEngine === 'claude' ? effectiveFastMode : undefined}
                    onToggleFastMode={activeEngine === 'claude' ? () => {
                        const next = !effectiveFastMode;
                        setClaudeFastMode(next);
                        if (thread?.sessionId) {
                            void window.workspace.updateLiveSessionOptions({
                                projectId,
                                sessionId: thread.sessionId,
                                fastMode: next,
                            }).catch(() => undefined);
                        }
                    } : undefined}
                    serviceTier={activeEngine === 'codex' ? effectiveServiceTier : undefined}
                    availableServiceTiers={activeEngine === 'codex' ? codexAvailableTiers : undefined}
                    onSelectServiceTier={activeEngine === 'codex' ? (nextTier) => {
                        setCodexServiceTier(nextTier);
                        if (thread?.sessionId) {
                            void window.workspace.updateLiveSessionOptions({
                                projectId,
                                sessionId: thread.sessionId,
                                serviceTier: nextTier,
                            }).catch(() => undefined);
                        }
                    } : undefined}
                    cliQuota={activeCliQuota}
                    showContextMeter={desktopPrefs.showContextMeter && Boolean(composerUsage || effectiveContextWindow)}
                    usage={composerUsage}
                    contextWindow={effectiveContextWindow}
                    onOpenModelSettings={!effective && availableEngines.length <= 1 && localRuntimes.length === 0 ? onOpenModelSettings : undefined}
                    onAddConnection={onOpenModelSettings}
                    addConnectionLabel={labels.addConnection}
                    onOpenModelPicker={() => {
                        if (activeCacheKey && !catalogCache[activeCacheKey]) void refreshModels(false);
                        refreshLocalRuntimes();
                    }}
                    modelPickerDisabled={!!settingsOpen}
                    activeEngine={activeEngine}
                    availableEngines={availableEngines}
                    cliEngineCustomModels={snapshot?.engineConfig?.cliModels}
                    cliEngineModels={cliEngineModels}
                    opencodeFreeOnly={Boolean(snapshot?.engineConfig?.opencodeFreeOnly)}
                    onToggleOpenCodeFreeOnly={(nextFreeOnly) => {
                        const baseCfg = snapshot?.engineConfig ?? { activeEngine };
                        void window.workspace.saveEngineConfig({
                            ...baseCfg,
                            opencodeFreeOnly: nextFreeOnly,
                        }).then((reply) => {
                            if (reply.status === 'ok') onSnapshotChange?.(reply.snapshot);
                        }).catch(() => undefined);
                        if (activeEngine === 'opencode' && nextFreeOnly && !submitting.current) {
                            const resolved = resolveModelForEngineSwitch({
                                targetEngine: 'opencode',
                                remembered: selectedCliModel ? { model: selectedCliModel } : undefined,
                                threadEngineId: thread?.engineId,
                                threadModel: thread?.model,
                                configuredCliModels: snapshot?.engineConfig?.cliModels,
                                discoveredCliModels: cliEngineModels,
                                opencodeFreeOnly: true,
                            });
                            if (resolved && resolved.model !== selectedCliModel) {
                                void selectEngineModel('opencode', resolved.model);
                            }
                        }
                    }}
                    localRuntimes={localRuntimes}
                    models={effective ? activeCatalog.models : []}
                    modelDisplayNames={
                        isCliEngine && selectedCliModel && selectedCliModelLabel
                            ? { ...activeCatalog.displayNames, [selectedCliModel]: selectedCliModelLabel }
                            : activeCatalog.displayNames
                    }
                    modelCapabilities={effectiveModelCapabilities}
                    modelWindows={activeCatalog.contextWindows}
                    modelVisionCapable={effective ? (activeCatalog.capabilities[effective.model]?.vision ?? null) : null}
                    modelProvider={isCliEngine
                        ? { id: activeEngine, label: cliEngineDisplay ?? activeEngine }
                        : undefined}
                    selectedModel={isCliEngine ? (selectedCliModel ?? 'default') : effective?.model}
                    thinkingLevel={currentThinkingLevel}
                    onSetThinkingLevel={(level) => void setThinkingLevel(level)}
                    pickerCredentials={pickerCredentials}
                    activePickerCredential={effective?.connectionId ?? null}
                    providerModels={browsedProvider}
                    modelFavorites={modelPrefs.favorites}
                    showModelFavorites={true}
                    onBrowseProvider={(id, refresh) => void browseProvider(id, refresh)}
                    onToggleModelFavorite={(fav, enabled) => void toggleFavorite(fav, enabled)}
                    refreshing={refreshingModels}
                    onRefreshModels={() => void refreshModels(true)}
                    selectingModel={selectingModel}
                    modelSelectionError={modelError}
                    onSelectModel={(model, providerId) => void selectModel(model, providerId)}
                    onSelectEngineModel={(engId, model, providerId) => void selectEngineModel(engId, model, providerId)}
                    onSwitchEngine={switchEngine}
                    onSelectLocalRuntimeModel={(runtime, model) => void selectLocalRuntimeModel(runtime, model)}
                    branchPicker={branchPickerOpen && gitState?.summary.isRepo ? (
                        <BranchPicker
                            branches={gitBranches}
                            current={gitState.worktreeBranch || gitState.summary.branch}
                            onClose={() => setBranchPickerOpen(false)}
                            onPick={(branch) => {
                                setBranchPickerOpen(false);
                                void window.workspace.gitCheckout(projectId, branch, sessionId ?? undefined).then(() => {
                                    onRefreshGit?.();
                                });
                            }}
                        />
                    ) : undefined}
                    proxySlot={!embeddedSideChat && (
                        <ComposerProxyPill
                            language={language}
                            proxyStatus={proxyStatus ?? null}
                            threadRoute={(thread?.proxyRoute ?? 'inherit') as ProxyRouteSpec}
                            providerScope={activeProviderScope}
                            isOpenCodeFree={isOpenCodeFreeActive}
                            useOpenCodeCli={activeEngine === 'opencode'}
                            isClaudeCli={activeEngine === 'claude'}
                            activeModel={activeModelId ?? undefined}
                            networkConfig={snapshot?.network}
                            projectId={projectId}
                            sessionId={sessionId}
                            offline={Boolean(snapshot?.network?.offline)}
                            onOpenNetworkSettings={onOpenNetworkSettings}
                            onSnapshotChange={onSnapshotChange}
                            onThreadRouteUpdated={(nextRoute) => {
                                setThread((prev) => (prev && prev.sessionId === sessionId ? { ...prev, proxyRoute: nextRoute === 'inherit' ? undefined : nextRoute } : prev));
                                if (activeEngine === 'claude' && nextRoute.startsWith('node:')) {
                                    setClaudeNoticeDismissedKey(null);
                                }
                            }}
                        />
                    )}
                    statusSlot={embeddedSideChat ? (
                        active && draft.prompt.trim().length > 0 && !editingQueuedItem ? (
                            <button
                                type="button"
                                className="ghost-btn small desktop-inline-stop"
                                disabled={active.stopping || busy}
                                aria-label={t('stopAria')}
                                title={t('stopTitle')}
                                onClick={() => void stop()}
                            >
                                <Square size={11} />
                                <span>{t('stopAria')}</span>
                            </button>
                        ) : undefined
                    ) : <>
                        {currentTasks && currentTasks.length > 0 && (
                            <div className="task-list-chip-wrap desktop-task-progress">
                                <button type="button" className={`task-list-chip${taskChipOpen ? ' open' : ''}`}
                                    aria-label={t('taskListChipAria')} aria-expanded={taskChipOpen}
                                    onClick={() => setTaskChipOpen(open => !open)}>
                                    <ListChecks size={13} />
                                    <span className="task-list-chip-bar" aria-hidden="true"><span style={{ width: `${currentTasks.filter(task => task.status === 'completed').length / currentTasks.length * 100}%` }} /></span>
                                    <span dir="ltr">{currentTasks.filter(task => task.status === 'completed').length}/{currentTasks.length}</span>
                                    <ChevronDown size={12} className="task-list-chip-caret" />
                                </button>
                                {taskChipOpen && <div className="task-list-chip-menu"><div className="task-list-chip-menu-list">
                                    <TaskListEditor tasks={currentTasks} editable={false} />
                                </div></div>}
                            </div>
                        )}
                        {active && draft.prompt.trim().length > 0 && !editingQueuedItem && (
                            <button
                                type="button"
                                className="ghost-btn small desktop-inline-stop"
                                disabled={active.stopping || busy}
                                aria-label={t('stopAria')}
                                title={t('stopTitle')}
                                onClick={() => void stop()}
                            >
                                <Square size={11} />
                                <span>{t('stopAria')}</span>
                            </button>
                        )}
                    </>}
                />
            </div>
        </div>
        <SlashContextPopup
            open={activeSlashPopup === 'context'}
            language={language}
            project={project}
            thread={thread}
            modelLabel={isCliEngine ? (selectedCliModelLabel ?? activeEngine) : (effective?.model ?? '-')}
            engineId={activeEngine}
            contextWindow={effectiveContextWindow ?? 131_072}
            canCompact={canCompact}
            onCompact={(focus) => void handleCompact(focus)}
            onClose={() => setActiveSlashPopup(null)}
        />
        <SlashStatusPopup
            open={activeSlashPopup === 'status'}
            language={language}
            project={project}
            thread={thread}
            engineId={activeEngine}
            modelLabel={isCliEngine ? (selectedCliModelLabel ?? activeEngine) : (effective?.model ?? '-')}
            providerLabel={isCliEngine ? (cliEngineDisplay ?? activeEngine) : (effective?.label ?? '-')}
            mode={activeMode}
            thinkingLevel={currentThinkingLevel}
            gitState={gitState}
            proxyStatus={proxyStatus}
            offline={Boolean(snapshot?.network?.offline)}
            onRevokeGrant={handleRevokeGrant}
            onClose={() => setActiveSlashPopup(null)}
        />
        <SlashDoctorPopup
            open={activeSlashPopup === 'doctor'}
            language={language}
            project={project}
            snapshot={snapshot}
            gitState={gitState}
            proxyStatus={proxyStatus}
            onOpenSettings={(section) => slashHost?.onOpenSettingsSection(section)}
            onClose={() => setActiveSlashPopup(null)}
        />
        <SlashHelpPopup
            open={activeSlashPopup === 'help'}
            language={language}
            catalog={slashCatalog}
            onPickCommand={(cmd) => {
                if (cmd.argMode === 'none' || cmd.runOnPick) {
                    handleExecuteSlashItem(cmd);
                } else {
                    const token = preferredCommandToken(cmd, language, language === 'fa', '');
                    changePrompt(`/${token} `);
                    window.setTimeout(() => focusPrompt()?.focus(), 30);
                }
            }}
            onClose={() => setActiveSlashPopup(null)}
        />
    </section>;
}
