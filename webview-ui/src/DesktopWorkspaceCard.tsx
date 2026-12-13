import { AnimatePresence, m } from 'motion/react';
import {
    Bug, Check, ChevronDown, Copy, Eye, EyeOff, FileDiff, Folder, FolderOpen, GitBranch,
    GitCommitHorizontal, GitPullRequest, Hammer, Play, Plus, Radar, ShieldCheck, Square, SquareTerminal,
    TestTube2, Trash2, Wrench,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { MotionDisclosure, popoverMotion } from './components/motion/primitives';
import type { Locale, ProjectedProject, Snapshot } from '../../desktop/shared/contracts';
import { strings } from '../../desktop/shared/strings';
import type { DesktopBackgroundJobView } from '../../desktop/shared/thread-contracts';
import type {
    GitChangedFileDto, GitStatusSummaryDto, ProjectScript, ProjectScriptIcon, WorktreeInfo,
} from '../../desktop/shared/workbench-contracts';
import type { DesktopPrView } from '../../desktop/shared/workflow-contracts';
import { formatDuration } from './datetime';
import { t } from './i18n';

export interface DesktopGitState {
    summary: GitStatusSummaryDto;
    cwd: string;
    isWorktree: boolean;
    worktreeBranch?: string;
    files: GitChangedFileDto[];
    totalAdded: number;
    totalRemoved: number;
}

function ScriptIcon({ icon }: { icon: ProjectScriptIcon }) {
    if (icon === 'test') return <TestTube2 size={14} aria-hidden="true" />;
    if (icon === 'lint') return <ShieldCheck size={14} aria-hidden="true" />;
    if (icon === 'build') return <Hammer size={14} aria-hidden="true" />;
    if (icon === 'configure') return <Wrench size={14} aria-hidden="true" />;
    if (icon === 'debug') return <Bug size={14} aria-hidden="true" />;
    return <Play size={14} aria-hidden="true" />;
}

/**
 * T3 Code-inspired floating Workspace Context Card anchored under the top-right
 * header icon: consolidates project folder, scripts, branch/worktree switcher,
 * quick Commit, Changes (+A -D), Pull Request controls, and active background jobs.
 */
export function DesktopWorkspaceCard({
    open,
    project,
    sessionId,
    language,
    gitState,
    backgroundJobs,
    prView,
    defaultAutoWatchPrs = true,
    threadEditCount,
    busy,
    onClose,
    onRefreshGit,
    onRunScript,
    onOpenFiles,
    onOpenDiff,
    onOpenPullRequests,
    onPrViewChange,
    onOpenBackgroundJob,
    onKillBackgroundJob,
    onSnapshotChange,
    onWorktreeCreated,
}: {
    open: boolean;
    project: ProjectedProject;
    sessionId?: string;
    language: Locale;
    gitState?: DesktopGitState;
    backgroundJobs: DesktopBackgroundJobView[];
    prView?: DesktopPrView | null;
    defaultAutoWatchPrs?: boolean;
    threadEditCount: number;
    busy: boolean;
    onClose: () => void;
    onRefreshGit: () => void;
    onRunScript: (script: ProjectScript) => void;
    onOpenFiles: () => void;
    onOpenDiff: () => void;
    onOpenPullRequests?: (selectedUrl?: string | null) => void;
    onPrViewChange?: (next: DesktopPrView) => void;
    onOpenBackgroundJob: (jobId: string) => void;
    onKillBackgroundJob?: (jobId: string) => void;
    onSnapshotChange: (next: Snapshot) => void;
    onWorktreeCreated?: (worktreePath: string, branch: string) => void;
}) {
    const labels = strings[language];
    const cardRef = useRef<HTMLDivElement>(null);
    const [section, setSection] = useState<'none' | 'branch' | 'commit' | 'addScript' | 'linkPr'>('none');
    const [copiedPath, setCopiedPath] = useState(false);

    // Branch / Worktree state
    const [branches, setBranches] = useState<string[]>([]);
    const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
    const [wtBranchInput, setWtBranchInput] = useState('');
    const [wtWorking, setWtWorking] = useState(false);
    const [gitMessage, setGitMessage] = useState<string | null>(null);

    // Commit state
    const [commitMsg, setCommitMsg] = useState('');
    const [stageAll, setStageAll] = useState(true);
    const [committing, setCommitting] = useState(false);

    // Add script state
    const [scriptName, setScriptName] = useState('');
    const [scriptCmd, setScriptCmd] = useState('');
    const [scriptOnWt, setScriptOnWt] = useState(false);
    const [detectingScripts, setDetectingScripts] = useState(false);

    // Quick Link PR state
    const [prUrlInput, setPrUrlInput] = useState('');
    const [prBusy, setPrBusy] = useState(false);

    useEffect(() => {
        if (!open) {
            setSection('none');
            setGitMessage(null);
            return;
        }
        const onDown = (event: MouseEvent) => {
            const target = event.target as Element | null;
            if (!target) return;
            if (cardRef.current?.contains(target)) return;
            if (target.closest('.desktop-ws-card-trigger')) return;
            onClose();
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') onClose();
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [open, onClose]);

    useEffect(() => {
        if (!open || section !== 'branch') return;
        setGitMessage(null);
        void window.workspace.gitBranches(project.id, sessionId).then((res) => {
            if (res.status === 'gitBranches') setBranches(res.branches);
        });
        void window.workspace.listWorktrees(project.id).then((res) => {
            if (res.status === 'worktrees') setWorktrees(res.worktrees);
        });
    }, [open, section, project.id, sessionId]);

    const scripts = project.scripts ?? [];
    const isRepo = Boolean(gitState?.summary.isRepo);
    const branchLabel = gitState?.worktreeBranch || gitState?.summary.branch || 'HEAD';
    const cwd = gitState?.cwd ?? project.path;
    const runningBg = backgroundJobs.filter((j) => j.running).length;
    const hasGitDiff = (gitState?.files.length ?? 0) > 0;
    const prLinks = prView?.links ?? [];

    const handleCheckout = async (branch: string) => {
        setGitMessage(null);
        const res = await window.workspace.gitCheckout(project.id, branch, sessionId);
        if (res.status === 'gitAction' && res.ok) {
            onRefreshGit();
            setSection('none');
        } else if (res.status === 'gitAction' && res.message) {
            setGitMessage(res.message);
        } else if (res.status === 'error') {
            setGitMessage(res.detail || labels[res.code]);
        }
    };

    const handleCreateWorktree = async () => {
        if (!sessionId) return;
        setWtWorking(true);
        setGitMessage(null);
        try {
            const res = await window.workspace.createWorktree({
                projectId: project.id,
                sessionId,
                ...(wtBranchInput.trim() ? { branch: wtBranchInput.trim() } : {}),
            });
            if (res.status === 'worktreeReady') {
                setWtBranchInput('');
                onRefreshGit();
                onWorktreeCreated?.(res.worktreePath, res.branch);
                const wtRes = await window.workspace.listWorktrees(project.id);
                if (wtRes.status === 'worktrees') setWorktrees(wtRes.worktrees);
                setSection('none');
            } else if (res.status === 'error') {
                if (res.detailKey === 'worktreeSetupFailed') {
                    onRefreshGit();
                    const wtRes = await window.workspace.listWorktrees(project.id).catch(() => undefined);
                    if (wtRes?.status === 'worktrees') setWorktrees(wtRes.worktrees);
                    setGitMessage([labels.worktreeSetupFailed, res.detail].join('\n'));
                } else setGitMessage(res.detail || labels[res.code]);
            }
        } finally {
            setWtWorking(false);
        }
    };

    const handleRemoveWorktree = async (worktreePath: string) => {
        setGitMessage(null);
        const res = await window.workspace.removeWorktree(project.id, worktreePath, false);
        if (res.status === 'worktrees') {
            setWorktrees(res.worktrees);
            onRefreshGit();
        } else if (res.status === 'error') {
            setGitMessage(res.detail || labels[res.code]);
        }
    };

    const handleCommit = async () => {
        if (!commitMsg.trim() || committing) return;
        setCommitting(true);
        setGitMessage(null);
        try {
            const res = await window.workspace.gitCommit({
                projectId: project.id,
                sessionId,
                message: commitMsg.trim(),
                stageAll,
            });
            if (res.status === 'gitAction' && res.ok) {
                setCommitMsg('');
                onRefreshGit();
                setGitMessage(res.sha ? `${labels.commitDone} (${res.sha})` : labels.commitDone);
                window.setTimeout(() => setSection((cur) => (cur === 'commit' ? 'none' : cur)), 450);
            } else if (res.status === 'gitAction' && res.message) {
                setGitMessage(res.message);
            } else if (res.status === 'error') {
                setGitMessage(res.detail || labels[res.code]);
            }
        } finally {
            setCommitting(false);
        }
    };

    const handleSaveNewScript = async () => {
        const name = scriptName.trim();
        const command = scriptCmd.trim();
        if (!name || !command) return;
        const next: ProjectScript[] = [
            ...scripts,
            {
                id: `script-${Date.now().toString(36)}`,
                name,
                command,
                icon: 'play',
                ...(scriptOnWt ? { runOnWorktreeCreate: true } : {}),
            },
        ];
        const res = await window.workspace.saveProjectScripts(project.id, next);
        if (res.status === 'ok') {
            onSnapshotChange(res.snapshot);
            setScriptName('');
            setScriptCmd('');
            setScriptOnWt(false);
            setSection('none');
        }
    };

    const handleDetectScripts = async () => {
        setDetectingScripts(true);
        try {
            const res = await window.workspace.detectProjectScripts(project.id, sessionId);
            if (res.status === 'detectedScripts' && res.scripts.length > 0) {
                const existingCmds = new Set(scripts.map((s) => s.command));
                const merged = [...scripts, ...res.scripts.filter((s) => !existingCmds.has(s.command)).map(s => ({ ...s, id: crypto.randomUUID() }))];
                const saved = await window.workspace.saveProjectScripts(project.id, merged);
                if (saved.status === 'ok') onSnapshotChange(saved.snapshot);
            }
        } finally {
            setDetectingScripts(false);
        }
    };

    const handleQuickLinkPr = async () => {
        if (!sessionId || !prUrlInput.trim() || prBusy) return;
        setPrBusy(true);
        setGitMessage(null);
        try {
            const res = await window.workspace.linkPullRequest(project.id, sessionId, prUrlInput.trim(), defaultAutoWatchPrs);
            if (res.status === 'pullRequests') {
                onPrViewChange?.(res.view);
                setPrUrlInput('');
                setSection('none');
            } else if (res.status === 'error') {
                setGitMessage(res.detail || labels[res.code]);
            }
        } finally {
            setPrBusy(false);
        }
    };

    const handleTogglePrWatch = async (url: string, watch: boolean) => {
        if (!sessionId || prBusy) return;
        setPrBusy(true);
        try {
            const res = await window.workspace.watchPullRequest(project.id, sessionId, url, watch);
            if (res.status === 'pullRequests') onPrViewChange?.(res.view);
        } finally {
            setPrBusy(false);
        }
    };

    return (
        <AnimatePresence>
        {open && (
        <m.div
            key="desktop-ws-card"
            ref={cardRef}
            className="desktop-ws-card"
            role="dialog"
            aria-label={labels.workspaceContext}
            initial={popoverMotion('down').initial}
            animate={popoverMotion('down').animate}
            exit={popoverMotion('down').exit}
            transition={popoverMotion('down').transition}
        >
            {/* Top group: Project folder & runnable scripts */}
            <div className="desktop-ws-card-group">
                <div className="desktop-ws-card-folder-row">
                    <Folder size={15} className="desktop-ws-card-icon" aria-hidden="true" />
                    <div className="desktop-ws-card-folder-meta">
                        <strong className="desktop-ws-card-title">
                            <bdi dir="auto">{project.name}</bdi>
                            {gitState?.isWorktree && (
                                <span className="desktop-ws-tag">{labels.gitWorktreeLabel}</span>
                            )}
                        </strong>
                        <span className="desktop-ws-card-path" dir="ltr" title={cwd}>{cwd}</span>
                    </div>
                    <button
                        type="button"
                        className="icon-btn"
                        aria-label={labels.copyPath}
                        title={copiedPath ? labels.copied : labels.copyPath}
                        onClick={() => {
                            void window.workspace.copyToClipboard(cwd).then((ok) => {
                                if (!ok) return;
                                setCopiedPath(true);
                                window.setTimeout(() => setCopiedPath(false), 1400);
                            });
                        }}
                    >
                        {copiedPath ? <Check size={13} /> : <Copy size={13} />}
                    </button>
                    <button
                        type="button"
                        className="icon-btn"
                        aria-label={labels.openInFiles}
                        title={labels.openInFiles}
                        onClick={() => { onClose(); onOpenFiles(); }}
                    >
                        <FolderOpen size={14} />
                    </button>
                </div>

                {scripts.map((script) => (
                    <button
                        key={script.id}
                        type="button"
                        className="desktop-ws-card-row"
                        onClick={() => { onClose(); onRunScript(script); }}
                        title={script.command}
                    >
                        <span className="desktop-ws-card-icon"><ScriptIcon icon={script.icon} /></span>
                        <span className="desktop-ws-card-label">{script.name}</span>
                        <code className="desktop-ws-card-hint" dir="ltr">{script.command}</code>
                    </button>
                ))}

                <button
                    type="button"
                    className={`desktop-ws-card-row${section === 'addScript' ? ' is-open' : ''}`}
                    aria-expanded={section === 'addScript'}
                    onClick={() => setSection((cur) => (cur === 'addScript' ? 'none' : 'addScript'))}
                >
                    <span className="desktop-ws-card-icon"><Plus size={14} /></span>
                    <span className="desktop-ws-card-label">{labels.addScript}</span>
                </button>

                <MotionDisclosure open={section === 'addScript'}>
                    <div className="desktop-ws-card-sub">
                        <button
                            type="button"
                            className="settings-ghost-action desktop-ws-detect-btn"
                            disabled={detectingScripts}
                            onClick={() => { void handleDetectScripts(); }}
                        >
                            <Radar size={12} />
                            <span>{labels.detectScripts}</span>
                        </button>
                        <input
                            type="text"
                            value={scriptName}
                            placeholder={labels.scriptName}
                            aria-label={labels.scriptName}
                            onChange={(e) => setScriptName(e.target.value)}
                        />
                        <input
                            type="text"
                            dir="ltr"
                            value={scriptCmd}
                            placeholder={labels.scriptCommand}
                            aria-label={labels.scriptCommand}
                            onChange={(e) => setScriptCmd(e.target.value)}
                        />
                        <label className="desktop-ws-check-row">
                            <input
                                type="checkbox"
                                checked={scriptOnWt}
                                onChange={(e) => setScriptOnWt(e.target.checked)}
                            />
                            <span>{labels.scriptRunOnWorktree}</span>
                        </label>
                        <div className="desktop-ws-form-actions">
                            <button type="button" className="settings-ghost-action" onClick={() => setSection('none')}>
                                {labels.cancel}
                            </button>
                            <button
                                type="button"
                                className="settings-primary-action"
                                disabled={!scriptName.trim() || !scriptCmd.trim()}
                                onClick={() => { void handleSaveNewScript(); }}
                            >
                                {labels.addScript}
                            </button>
                        </div>
                    </div>
                </MotionDisclosure>
            </div>

            {/* Middle group: Branch/Worktree, Commit, Changes */}
            <div className="desktop-ws-card-group">
                {isRepo && (
                    <>
                        <button
                            type="button"
                            className={`desktop-ws-card-row${section === 'branch' ? ' is-open' : ''}`}
                            aria-expanded={section === 'branch'}
                            onClick={() => setSection((cur) => (cur === 'branch' ? 'none' : 'branch'))}
                        >
                            <span className="desktop-ws-card-icon"><GitBranch size={14} /></span>
                            <span className="desktop-ws-card-label" dir="ltr">{branchLabel}</span>
                            <ChevronDown size={13} className={`desktop-ws-chev${section === 'branch' ? ' is-open' : ''}`} />
                        </button>

                        <MotionDisclosure open={section === 'branch'}>
                            <div className="desktop-ws-card-sub">
                                {branches.length > 0 && (
                                    <div className="desktop-ws-branch-list">
                                        {branches.map((branch) => (
                                            <button
                                                key={branch}
                                                type="button"
                                                className={`desktop-ws-list-btn${branch === gitState?.summary.branch ? ' active' : ''}`}
                                                disabled={busy}
                                                onClick={() => { void handleCheckout(branch); }}
                                            >
                                                <GitBranch size={12} aria-hidden="true" />
                                                <span dir="ltr">{branch}</span>
                                                {branch === gitState?.summary.branch && <Check size={12} className="desktop-ws-check" />}
                                            </button>
                                        ))}
                                    </div>
                                )}
                                {sessionId && (
                                    <div className="desktop-ws-wt-form">
                                        <input
                                            type="text"
                                            dir="ltr"
                                            value={wtBranchInput}
                                            placeholder={labels.worktreeBranchPlaceholder}
                                            aria-label={labels.worktreeBranchPlaceholder}
                                            onChange={(e) => setWtBranchInput(e.target.value)}
                                        />
                                        <button
                                            type="button"
                                            className="settings-primary-action"
                                            disabled={wtWorking}
                                            onClick={() => { void handleCreateWorktree(); }}
                                        >
                                            {wtWorking ? labels.creatingWorktree : labels.createWorktree}
                                        </button>
                                    </div>
                                )}
                                {worktrees.length > 1 && (
                                    <div className="desktop-ws-wt-list">
                                        {worktrees.map((wt) => (
                                            <div key={wt.path} className="desktop-ws-wt-row">
                                                <span className="desktop-ws-wt-name" dir="ltr" title={wt.path}>
                                                    {wt.branch || wt.head?.slice(0, 7) || wt.path}
                                                </span>
                                                {!wt.isPrimary && (
                                                    <button
                                                        type="button"
                                                        className="icon-btn"
                                                        aria-label={labels.removeWorktree}
                                                        title={labels.removeWorktree}
                                                        onClick={() => { void handleRemoveWorktree(wt.path); }}
                                                    >
                                                        <Trash2 size={12} />
                                                    </button>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        </MotionDisclosure>

                        <button
                            type="button"
                            className={`desktop-ws-card-row${section === 'commit' ? ' is-open' : ''}`}
                            aria-expanded={section === 'commit'}
                            onClick={() => {
                                setGitMessage(null);
                                setSection((cur) => (cur === 'commit' ? 'none' : 'commit'));
                            }}
                        >
                            <span className="desktop-ws-card-icon"><GitCommitHorizontal size={14} /></span>
                            <span className="desktop-ws-card-label">{labels.commitChanges}</span>
                            <ChevronDown size={13} className={`desktop-ws-chev${section === 'commit' ? ' is-open' : ''}`} />
                        </button>

                        <MotionDisclosure open={section === 'commit'}>
                            <div className="desktop-ws-card-sub">
                                <textarea
                                    rows={2}
                                    value={commitMsg}
                                    placeholder={labels.commitMessagePlaceholder}
                                    aria-label={labels.commitMessagePlaceholder}
                                    onChange={(e) => setCommitMsg(e.target.value)}
                                />
                                <label className="desktop-ws-check-row">
                                    <input
                                        type="checkbox"
                                        checked={stageAll}
                                        onChange={(e) => setStageAll(e.target.checked)}
                                    />
                                    <span>{labels.commitStageAll}</span>
                                </label>
                                <button
                                    type="button"
                                    className="settings-primary-action"
                                    disabled={!commitMsg.trim() || committing}
                                    onClick={() => { void handleCommit(); }}
                                >
                                    {committing ? labels.commitSubmitting : labels.commitChanges}
                                </button>
                            </div>
                        </MotionDisclosure>
                    </>
                )}

                <button
                    type="button"
                    className="desktop-ws-card-row"
                    onClick={() => { onClose(); onOpenDiff(); }}
                >
                    <span className="desktop-ws-card-icon"><FileDiff size={14} /></span>
                    <span className="desktop-ws-card-label">{labels.changes}</span>
                    {hasGitDiff ? (
                        <span className="desktop-ws-diff-stat" dir="ltr">
                            <span className="add">+{gitState?.totalAdded ?? 0}</span>
                            {' '}
                            <span className="del">-{gitState?.totalRemoved ?? 0}</span>
                        </span>
                    ) : threadEditCount > 0 ? (
                        <span className="desktop-ws-count" dir="ltr">{threadEditCount}</span>
                    ) : null}
                </button>

                {gitMessage && <p className="desktop-ws-msg" role="status">{gitMessage}</p>}
            </div>

            {/* Pull Request controls group */}
            {onOpenPullRequests && sessionId && (
                <div className="desktop-ws-card-group" role="region" aria-label={labels.prWorkspaceSection}>
                    <div className="desktop-ws-group-head">
                        <GitPullRequest size={12} aria-hidden="true" />
                        <span>{labels.prWorkspaceSection}</span>
                        {prLinks.length > 0 && <span className="desktop-ws-count" dir="ltr">{prLinks.length}</span>}
                    </div>

                    {prLinks.slice(0, 3).map((link) => {
                        const snap = link.snapshot;
                        return (
                            <div key={link.url} className="desktop-ws-bg-row">
                                <button
                                    type="button"
                                    className="desktop-ws-card-row desktop-ws-bg-btn"
                                    onClick={() => { onClose(); onOpenPullRequests(link.url); }}
                                    title={snap?.title ?? link.url}
                                >
                                    <span className={`desktop-ws-bg-dot ${snap?.state === 'merged' ? 'is-done' : snap?.state === 'closed' ? 'is-failed' : 'is-running'}`} />
                                    <span className="desktop-ws-pr-title" dir="auto">
                                        <bdi dir="ltr">#{link.number}</bdi> {snap?.title ?? link.repository}
                                    </span>
                                </button>
                                <button
                                    type="button"
                                    className="icon-btn desktop-ws-bg-stop"
                                    aria-label={link.watch ? labels.prWatchingBtn : labels.prWatchBtn}
                                    title={link.watch ? labels.prWatchingBtn : labels.prWatchBtn}
                                    disabled={prBusy || (prView?.offline && !link.watch)}
                                    onClick={() => void handleTogglePrWatch(link.url, !link.watch)}
                                >
                                    {link.watch ? <Eye size={12} /> : <EyeOff size={12} />}
                                </button>
                            </div>
                        );
                    })}

                    <div className="desktop-ws-pr-actions">
                        <button
                            type="button"
                            className={`desktop-ws-card-row${section === 'linkPr' ? ' is-open' : ''}`}
                            aria-expanded={section === 'linkPr'}
                            onClick={() => setSection((cur) => (cur === 'linkPr' ? 'none' : 'linkPr'))}
                        >
                            <span className="desktop-ws-card-icon"><Plus size={13} /></span>
                            <span className="desktop-ws-card-label">{labels.prLinkBtn}</span>
                        </button>
                        <button
                            type="button"
                            className="desktop-ws-card-row"
                            onClick={() => { onClose(); onOpenPullRequests(null); }}
                        >
                            <span className="desktop-ws-card-icon"><GitPullRequest size={13} /></span>
                            <span className="desktop-ws-card-label">{labels.prManageAll}</span>
                        </button>
                    </div>

                    <MotionDisclosure open={section === 'linkPr'}>
                        <form
                            className="desktop-ws-card-sub"
                            onSubmit={(e) => { e.preventDefault(); void handleQuickLinkPr(); }}
                        >
                            <input
                                type="url"
                                dir="ltr"
                                value={prUrlInput}
                                placeholder={labels.prLinkPlaceholder}
                                aria-label={labels.prLinkPlaceholder}
                                onChange={(e) => setPrUrlInput(e.target.value)}
                            />
                            <div className="desktop-ws-form-actions">
                                <button type="button" className="settings-ghost-action" onClick={() => setSection('none')}>
                                    {labels.cancel}
                                </button>
                                <button
                                    type="submit"
                                    className="settings-primary-action"
                                    disabled={prBusy || !prUrlInput.trim()}
                                >
                                    {labels.prLinkBtn}
                                </button>
                            </div>
                        </form>
                    </MotionDisclosure>
                </div>
            )}

            {backgroundJobs.length > 0 && (
                <div className="desktop-ws-card-group" role="region" aria-label={labels.background}>
                    <div className="desktop-ws-group-head">
                        <SquareTerminal size={12} aria-hidden="true" />
                        <span>{labels.background}</span>
                        <span className="desktop-ws-count" dir="ltr">{runningBg || backgroundJobs.length}</span>
                    </div>
                    {backgroundJobs.map((job) => {
                        const status = job.running
                            ? 'running'
                            : job.status === 'killed'
                                ? 'stopped'
                                : job.status === 'failed' || (job.exitCode != null && job.exitCode !== 0)
                                    ? 'failed'
                                    : 'done';
                        return (
                            <div key={job.jobId} className="desktop-ws-bg-row">
                                <button
                                    type="button"
                                    className="desktop-ws-card-row desktop-ws-bg-btn"
                                    title={job.command}
                                    onClick={() => { onClose(); onOpenBackgroundJob(job.jobId); }}
                                >
                                    <span className={`desktop-ws-bg-dot is-${status}`} aria-hidden="true" />
                                    <code className="desktop-ws-bg-cmd" dir="ltr">{job.command}</code>
                                    <span className="desktop-ws-bg-age" dir="ltr">{formatDuration(job.uptimeSeconds)}</span>
                                </button>
                                {job.running && onKillBackgroundJob && (
                                    <button
                                        type="button"
                                        className="icon-btn desktop-ws-bg-stop"
                                        aria-label={t('bgStop')}
                                        title={t('bgStopTitle')}
                                        onClick={() => onKillBackgroundJob(job.jobId)}
                                    >
                                        <Square size={11} />
                                    </button>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
        </m.div>
        )}
        </AnimatePresence>
    );
}
