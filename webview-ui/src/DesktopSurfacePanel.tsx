import {
    ArrowLeft, ArrowRight, Bot, Check, CodeXml, Columns2, Copy, Download, Eraser, FileDiff, FileText, Folder, FolderOpen,
    GitPullRequest, Globe, Maximize2, MessageSquarePlus, MessagesSquare, Minimize2, PanelBottom, PanelRight, Paperclip, Plus,
    RefreshCw, RotateCcw, Rows2, Search, Square, SquareTerminal, X,
} from 'lucide-react';
import {
    useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
    type CSSProperties, type KeyboardEvent, type ReactNode,
} from 'react';
import type { DirectoryEntry, ErrorCode, Locale } from '../../desktop/shared/contracts';
import type { BuiltInProxyStatus } from '../../desktop/shared/network';
import type { DesktopChildSessionView } from '../../desktop/shared/orchestration-contracts';
import type {
    DiffPreview,
    ThreadSnapshot,
} from '../../desktop/shared/thread-contracts';
import type { TerminalInfo } from '../../desktop/shared/workbench-contracts';
import type {
    BrowserScope, DesktopBrowserFrame, DesktopBrowserState, DesktopDownloadView, DesktopPrView,
} from '../../desktop/shared/workflow-contracts';
import { strings } from '../../desktop/shared/strings';
import { RollingNumber, useSlidingIndicator } from './components/motion/primitives';
import { parseAnsiSegments } from './ansi';
import { DesktopBrowserSurface } from './DesktopBrowserSurface';
import { useContextMenu, type ContextMenuEntry } from './DesktopContextMenu';
import { DesktopDownloadsSurface } from './DesktopDownloadsSurface';
import { DesktopPullRequestsSurface } from './DesktopPullRequestsSurface';
import { DesktopSubsessionsSurface, type AgentSelectionRequest } from './DesktopSubsessionsSurface';
import type { DesktopGitState } from './DesktopWorkspaceCard';
import { collectThreadEdits } from './desktopThreadModel';
import { escapeHtml, extToLang, filterWhitespaceLines, parseDiffLines, type DiffLine } from './diffText';
import { useApplyCodeColors, useHighlightedCode, useShikiTheme } from './highlight';
import { getLocale } from './i18n';

export type SurfaceTab =
    | { id: 'files'; kind: 'files' }
    | { id: 'diff'; kind: 'diff' }
    | { id: 'agents'; kind: 'agents' }
    | { id: 'browser'; kind: 'browser' }
    | { id: 'prs'; kind: 'prs' }
    | { id: 'downloads'; kind: 'downloads' }
    | { id: `file:${string}`; kind: 'file'; filePath: string }
    | { id: `terminal:${string}`; kind: 'terminal'; terminalId: string; title: string }
    | { id: `sidechat:${string}`; kind: 'sidechat'; sessionId: string; title: string; parentTitle: string; initialPrompt?: string };

export type SurfaceKind = 'files' | 'diff' | 'terminal' | 'agents' | 'browser' | 'prs' | 'downloads' | 'sidechat';

export interface SurfaceTerminalSession {
    info: TerminalInfo;
    output: string;
}

type DiffLayout = 'unified' | 'split';
type ChangesSource = 'thread' | 'working';

const MIN_WIDTH = 300;
const DEFAULT_WIDTH = 440;
const WIDTH_STORAGE_KEY = 'xratu-desktop:surface-panel-width';

const copyToClipboard = (text: string) => window.workspace.copyToClipboard(text);

function readSavedWidth(): number | null {
    try {
        const raw = Number(window.localStorage.getItem(WIDTH_STORAGE_KEY));
        if (Number.isFinite(raw) && raw >= MIN_WIDTH && raw <= 1400) return raw;
    } catch {
        // Ignore storage errors.
    }
    return null;
}

function formatBytes(bytes?: number): string {
    if (bytes === undefined) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function basename(filePath: string): string {
    const parts = filePath.split('/');
    return parts[parts.length - 1] || filePath;
}

interface SplitRow {
    left?: { line: DiffLine; html: string };
    right?: { line: DiffLine; html: string };
}

function buildSplitRows(parsed: DiffLine[], oldHighlighted: string[], newHighlighted: string[]): SplitRow[] {
    const rows: SplitRow[] = [];
    let oldIdx = 0;
    let newIdx = 0;
    let i = 0;
    while (i < parsed.length) {
        const item = parsed[i];
        if (item.kind === 'ctx') {
            const leftHtml = oldHighlighted[oldIdx++] || escapeHtml(item.text) || '&nbsp;';
            const rightHtml = newHighlighted[newIdx++] || escapeHtml(item.text) || '&nbsp;';
            rows.push({
                left: { line: item, html: leftHtml },
                right: { line: item, html: rightHtml },
            });
            i += 1;
            continue;
        }
        const dels: Array<{ line: DiffLine; html: string }> = [];
        const adds: Array<{ line: DiffLine; html: string }> = [];
        while (i < parsed.length && parsed[i].kind === 'del') {
            const l = parsed[i++];
            dels.push({ line: l, html: oldHighlighted[oldIdx++] || escapeHtml(l.text) || '&nbsp;' });
        }
        while (i < parsed.length && parsed[i].kind === 'add') {
            const l = parsed[i++];
            adds.push({ line: l, html: newHighlighted[newIdx++] || escapeHtml(l.text) || '&nbsp;' });
        }
        const count = Math.max(dels.length, adds.length);
        for (let k = 0; k < count; k++) {
            rows.push({ left: dels[k], right: adds[k] });
        }
    }
    return rows;
}

function ShikiChangeDiff({
    diff,
    layout,
    hideWhitespace,
    language,
    onSendReviewComment,
}: {
    diff: DiffPreview;
    layout: DiffLayout;
    hideWhitespace: boolean;
    language: Locale;
    onSendReviewComment?: (comment: string) => void;
}) {
    const labels = strings[language];
    const [commentTarget, setCommentTarget] = useState<{ lineNo: number; text: string } | null>(null);
    const [commentBody, setCommentBody] = useState('');

    const parsed = useMemo(() => {
        const raw = parseDiffLines(diff.lines);
        return hideWhitespace ? filterWhitespaceLines(raw) : raw;
    }, [diff.lines, hideWhitespace]);

    const oldCode = useMemo(
        () => parsed.filter((line) => line.kind === 'ctx' || line.kind === 'del').map((line) => line.text).join('\n'),
        [parsed],
    );
    const newCode = useMemo(
        () => parsed.filter((line) => line.kind === 'ctx' || line.kind === 'add').map((line) => line.text).join('\n'),
        [parsed],
    );
    const lang = extToLang(diff.file);
    const oldHighlighted = useHighlightedCode(oldCode, lang);
    const newHighlighted = useHighlightedCode(newCode, lang);
    const diffWrapRef = useRef<HTMLDivElement>(null);
    useApplyCodeColors(diffWrapRef, [oldHighlighted, newHighlighted, layout, hideWhitespace, parsed]);

    const submitComment = () => {
        if (!commentTarget || !commentBody.trim() || !onSendReviewComment) return;
        const snippet = commentTarget.text.trim();
        const formatted = [
            `Review comment on \`${diff.file}:${commentTarget.lineNo}\`:`,
            ...(snippet ? [`> ${snippet}`] : []),
            commentBody.trim(),
        ].join('\n');
        onSendReviewComment(formatted);
        setCommentBody('');
        setCommentTarget(null);
    };

    const splitRows = useMemo(
        () => (layout === 'split' ? buildSplitRows(parsed, oldHighlighted, newHighlighted) : []),
        [layout, parsed, oldHighlighted, newHighlighted],
    );

    const commentBox = commentTarget && onSendReviewComment ? (
        <div className="desktop-diff-comment-box" dir="auto">
            <div className="desktop-diff-comment-head">
                <MessageSquarePlus size={12} aria-hidden="true" />
                <code dir="ltr">{diff.file}:{commentTarget.lineNo}</code>
                <button type="button" className="icon-btn" aria-label={labels.close} onClick={() => setCommentTarget(null)}>
                    <X size={12} />
                </button>
            </div>
            <textarea
                rows={2}
                value={commentBody}
                placeholder={labels.diffCommentPlaceholder}
                aria-label={labels.diffCommentPlaceholder}
                onChange={(e) => setCommentBody(e.target.value)}
            />
            <div className="desktop-diff-comment-actions">
                <button type="button" className="settings-ghost-action" onClick={() => setCommentTarget(null)}>
                    {labels.cancel}
                </button>
                <button
                    type="button"
                    className="settings-primary-action"
                    disabled={!commentBody.trim()}
                    onClick={submitComment}
                >
                    {labels.diffSendComment}
                </button>
            </div>
        </div>
    ) : null;

    if (parsed.length === 0) {
        return <p className="inspector-muted">{labels.noChangesYet}</p>;
    }

    if (layout === 'split') {
        return <div ref={diffWrapRef} className="review-diff pill-diff approval-diff-wrap desktop-diff-split-wrap" dir="ltr">
            <table className="approval-diff desktop-diff-split" role="img" aria-label={`${diff.file}: +${diff.added} -${diff.removed}`}>
                <tbody>
                    {splitRows.map((row, index) => {
                        const targetLine = row.right?.line.newNo ?? row.left?.line.oldNo;
                        const targetText = row.right?.line.text ?? row.left?.line.text ?? '';
                        const isCommentOpen = Boolean(commentTarget && targetLine && commentTarget.lineNo === targetLine);
                        return <tr key={index} className="diff-split-row">
                            <td className={`diff-no diff-${row.left?.line.kind ?? 'empty'}`}>{row.left?.line.oldNo ?? ''}</td>
                            <td
                                className={`diff-code diff-${row.left?.line.kind ?? 'empty'}`}
                                dangerouslySetInnerHTML={{ __html: row.left?.html ?? '&nbsp;' }}
                            />
                            <td className={`diff-no diff-${row.right?.line.kind ?? 'empty'}`}>
                                {row.right?.line.newNo ?? ''}
                                {onSendReviewComment && targetLine && (
                                    <button
                                        type="button"
                                        className="desktop-diff-comment-btn"
                                        aria-label={labels.diffAddComment}
                                        title={labels.diffAddComment}
                                        onClick={() => {
                                            setCommentTarget(isCommentOpen ? null : { lineNo: targetLine, text: targetText });
                                            setCommentBody('');
                                        }}
                                    >
                                        +
                                    </button>
                                )}
                            </td>
                            <td
                                className={`diff-code diff-${row.right?.line.kind ?? 'empty'}`}
                                dangerouslySetInnerHTML={{ __html: row.right?.html ?? '&nbsp;' }}
                            />
                        </tr>;
                    })}
                </tbody>
            </table>
            {commentBox}
        </div>;
    }

    let oldIdx = 0;
    let newIdx = 0;

    return <div ref={diffWrapRef} className="review-diff pill-diff approval-diff-wrap" dir="ltr">
        <table className="approval-diff" role="img" aria-label={`${diff.file}: +${diff.added} -${diff.removed}`}>
            <tbody>
                {parsed.map((line, index) => {
                    const hi = line.kind === 'del'
                        ? oldHighlighted[oldIdx++]
                        : line.kind === 'add'
                            ? newHighlighted[newIdx++]
                            : (oldIdx++, newHighlighted[newIdx++]);
                    const lineNo = line.newNo ?? line.oldNo;
                    return <tr key={index} className={`diff-row diff-${line.kind}`}>
                        <td className="diff-no">{line.oldNo ?? ''}</td>
                        <td className="diff-no">
                            {line.newNo ?? ''}
                            {onSendReviewComment && lineNo && (
                                <button
                                    type="button"
                                    className="desktop-diff-comment-btn"
                                    aria-label={labels.diffAddComment}
                                    title={labels.diffAddComment}
                                    onClick={() => {
                                        setCommentTarget((cur) => cur?.lineNo === lineNo ? null : { lineNo, text: line.text });
                                        setCommentBody('');
                                    }}
                                >
                                    +
                                </button>
                            )}
                        </td>
                        <td className="diff-mark">{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''}</td>
                        <td
                            className="diff-code"
                            dangerouslySetInnerHTML={{ __html: hi || escapeHtml(line.text) || '&nbsp;' }}
                        />
                    </tr>;
                })}
            </tbody>
        </table>
        {commentBox}
    </div>;
}

/** Dedicated Shiki-highlighted file viewer tab (matching T3 Code's file tabs). */
function FileDocumentTab({
    projectId, sessionId, filePath, language, onAttachFile,
}: {
    projectId: string;
    sessionId?: string;
    filePath: string;
    language: Locale;
    onAttachFile?: (filePath: string) => void;
}) {
    const labels = strings[language];
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<ErrorCode>();
    const [file, setFile] = useState<{ content: string; size: number; truncated: boolean; binary: boolean } | null>(null);
    const [copied, setCopied] = useState(false);

    useEffect(() => {
        let active = true;
        setLoading(true);
        setError(undefined);
        void window.workspace.readFileContent(projectId, filePath, sessionId).then((reply) => {
            if (!active) return;
            if (reply.status === 'fileContent') {
                setFile({
                    content: reply.content,
                    size: reply.size,
                    truncated: reply.truncated,
                    binary: reply.binary,
                });
            } else if (reply.status === 'error') {
                setFile(null);
                setError(reply.code);
            }
        }).catch(() => {
            if (active) setError('serviceUnavailable');
        }).finally(() => {
            if (active) setLoading(false);
        });
        return () => { active = false; };
    }, [projectId, filePath, sessionId]);

    const lines = useMemo(
        () => (file && !file.binary ? file.content.split('\n') : []),
        [file],
    );
    const highlighted = useHighlightedCode(file && !file.binary ? file.content : '', extToLang(filePath));
    const codeWrapRef = useRef<HTMLDivElement>(null);
    useApplyCodeColors(codeWrapRef, [highlighted, filePath, file]);

    return (
        <div className="inspector-file-viewer">
            <div className="inspector-file-viewer-head">
                <code className="inspector-file-path" dir="ltr" title={filePath}>{filePath}</code>
                <div className="inspector-file-actions">
                    <button
                        type="button"
                        className="ghost-btn small"
                        aria-label={labels.copyPath}
                        title={copied ? labels.copied : labels.copyPath}
                        onClick={() => {
                            void copyToClipboard(filePath).then((ok) => {
                                if (!ok) return;
                                setCopied(true);
                                window.setTimeout(() => setCopied(false), 1500);
                            });
                        }}
                    >
                        {copied ? <Check size={13} /> : <Copy size={13} />}
                    </button>
                    {onAttachFile && file && !file.binary && (
                        <button
                            type="button"
                            className="ghost-btn small"
                            aria-label={labels.attachFile}
                            title={labels.attachFile}
                            onClick={() => onAttachFile(filePath)}
                        >
                            <Paperclip size={13} />
                        </button>
                    )}
                </div>
            </div>
            {loading && <p className="inspector-muted" role="status">{labels.loading}</p>}
            {error && <p className="inspector-error" role="alert">{labels[error]}</p>}
            {file?.truncated && <p className="inspector-notice" role="status">{labels.fileTruncatedPreview}</p>}
            {file?.binary && (
                <div className="surface-empty-state">
                    <span className="surface-empty-icon"><FileText size={18} /></span>
                    <p>{labels.binaryFilePreview}</p>
                    <span dir="ltr">{formatBytes(file.size)}</span>
                </div>
            )}
            {file && !file.binary && (
                <div ref={codeWrapRef} className="inspector-code-scroll" dir="ltr">
                    <pre className="inspector-code"><code>{lines.map((line, index) => (
                        <span key={index} className="inspector-code-line">
                            <span className="inspector-line-num">{index + 1}</span>
                            <span
                                className="inspector-line-text"
                                dangerouslySetInnerHTML={{ __html: highlighted[index] || escapeHtml(line) || '&nbsp;' }}
                            />
                        </span>
                    ))}</code></pre>
                </div>
            )}
        </div>
    );
}

/** Interactive directory tree surface - clicking a file opens it as its own tab in the right panel! */
function FilesTreeSurface({
    projectId, sessionId, language, onOpenFileTab, onAttachFile,
}: {
    projectId: string;
    sessionId?: string;
    language: Locale;
    onOpenFileTab: (filePath: string) => void;
    onAttachFile?: (filePath: string) => void;
}) {
    const labels = strings[language];
    const { openMenu } = useContextMenu();
    const [directory, setDirectory] = useState<string[]>([]);
    const [filter, setFilter] = useState('');
    const [entries, setEntries] = useState<DirectoryEntry[]>();
    const [truncated, setTruncated] = useState(false);
    const [error, setError] = useState<ErrorCode>();

    useEffect(() => {
        setDirectory([]);
        setFilter('');
    }, [projectId, sessionId]);

    useEffect(() => {
        let active = true;
        setError(undefined);
        void window.workspace.listDirectory(projectId, directory, filter, sessionId).then((reply) => {
            if (!active) return;
            if (reply.status === 'directoryEntries') {
                setEntries(reply.entries);
                setTruncated(reply.truncated);
            } else if (reply.status === 'error') {
                setEntries([]);
                setError(reply.code);
            }
        }).catch(() => {
            if (active) setError('serviceUnavailable');
        });
        return () => { active = false; };
    }, [directory, filter, projectId, sessionId]);

    const navigate = (next: string[]) => {
        setFilter('');
        setDirectory(next);
    };

    return (
        <div className="inspector-files">
            <div className="inspector-search-row">
                <div className="preference-search inspector-search">
                    <Search size={13} aria-hidden="true" />
                    <input
                        type="search"
                        dir="auto"
                        value={filter}
                        maxLength={255}
                        aria-label={labels.filterFiles}
                        placeholder={labels.filterFiles}
                        onChange={(event) => setFilter(event.target.value)}
                    />
                    {filter && (
                        <button type="button" className="ghost-btn small" aria-label={labels.clearSearch} onClick={() => setFilter('')}>
                            <X size={12} />
                        </button>
                    )}
                </div>
            </div>
            {directory.length > 0 && (
                <div className="inspector-files-nav">
                    <button
                        type="button"
                        className="inspector-back-btn"
                        aria-label={labels.welcomeFreeBackBtn}
                        title={labels.welcomeFreeBackBtn}
                        onClick={() => navigate(directory.slice(0, -1))}
                    >
                        {getLocale() === 'fa' ? <ArrowRight size={13} aria-hidden="true" /> : <ArrowLeft size={13} aria-hidden="true" />}
                        <span>{labels.welcomeFreeBackBtn}</span>
                    </button>
                    <nav className="inspector-breadcrumbs" aria-label={labels.projectFolder} dir="ltr">
                        <button type="button" className="inspector-crumb" aria-label={labels.projectFolder} onClick={() => navigate([])}>
                            <FolderOpen size={12} aria-hidden="true" />
                        </button>
                        {directory.map((segment, index) => (
                            <span key={`${segment}-${index}`} className="inspector-crumb-part">
                                <span aria-hidden="true">/</span>
                                <button type="button" className="inspector-crumb" onClick={() => navigate(directory.slice(0, index + 1))}>
                                    {segment}
                                </button>
                            </span>
                        ))}
                    </nav>
                </div>
            )}
            {error && <p className="inspector-error" role="alert">{labels[error]}</p>}
            {entries && entries.length === 0 && !error && (
                <div className="surface-empty-state">
                    <span className="surface-empty-icon"><FolderOpen size={18} /></span>
                    <p>{labels.noFiles}</p>
                </div>
            )}
            {entries && entries.length > 0 && (
                <ul className="inspector-file-list">
                    {entries.map((entry) => (
                        <li key={`${entry.kind}:${entry.name}`}>
                            <button
                                type="button"
                                className="inspector-file-row"
                                disabled={entry.kind === 'dir' && directory.length >= 32}
                                onClick={() => {
                                    if (entry.kind === 'dir') navigate([...directory, entry.name]);
                                    else onOpenFileTab([...directory, entry.name].join('/'));
                                }}
                                onContextMenu={(ev) => {
                                    ev.preventDefault();
                                    const relPath = [...directory, entry.name].join('/');
                                    const menuItems: ContextMenuEntry[] = [
                                        {
                                            id: 'file-open',
                                            label: labels.ctxOpen,
                                            icon: entry.kind === 'dir' ? <FolderOpen size={13} /> : <FileText size={13} />,
                                            onSelect: () => {
                                                if (entry.kind === 'dir') navigate([...directory, entry.name]);
                                                else onOpenFileTab(relPath);
                                            },
                                        },
                                    ];
                                    if (entry.kind === 'file' && onAttachFile) {
                                        menuItems.push({
                                            id: 'file-attach',
                                            label: labels.ctxAttachToChat,
                                            icon: <Paperclip size={13} />,
                                            onSelect: () => onAttachFile(relPath),
                                        });
                                    }
                                    menuItems.push({
                                        id: 'file-copy-path',
                                        label: labels.copyPath,
                                        icon: <Copy size={13} />,
                                        onSelect: () => { void copyToClipboard(relPath); },
                                    });
                                    openMenu(ev.clientX, ev.clientY, menuItems);
                                }}
                            >
                                {entry.kind === 'dir'
                                    ? <Folder size={14} className="inspector-icon-dir" aria-hidden="true" />
                                    : <FileText size={14} className="inspector-icon-file" aria-hidden="true" />}
                                <span className="inspector-entry-name"><bdi dir="auto">{entry.name}</bdi></span>
                                {entry.kind === 'file' && entry.size !== undefined && (
                                    <span className="inspector-entry-size" dir="ltr">{formatBytes(entry.size)}</span>
                                )}
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            {truncated && <p className="inspector-notice">{labels.moreFolders}</p>}
        </div>
    );
}

interface SurfaceTerminalInputState {
    input: string;
    history: string[];
    historyIdx: number;
}

const EMPTY_SURFACE_TERMINAL_INPUT: SurfaceTerminalInputState = { input: '', history: [], historyIdx: -1 };

/** Interactive shell embedded directly inside a Right Surface Panel tab (Image 2: `Terminal 1`). */
function SurfaceTerminalView({
    session,
    language,
    onClear,
}: {
    session?: SurfaceTerminalSession;
    language: Locale;
    onClear: (terminalId: string) => void;
}) {
    const labels = strings[language];
    const [inputByTerminal, setInputByTerminal] = useState<Record<string, SurfaceTerminalInputState>>({});
    const outRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const pinnedByTerminalRef = useRef<Record<string, boolean>>({});
    const terminalKey = session?.info.terminalId ?? null;
    const activeInputState = terminalKey ? (inputByTerminal[terminalKey] ?? EMPTY_SURFACE_TERMINAL_INPUT) : EMPTY_SURFACE_TERMINAL_INPUT;
    const input = activeInputState.input;
    const history = activeInputState.history;
    const historyIdx = activeInputState.historyIdx;

    const updateTerminalInput = useCallback((terminalId: string, updater: (prev: SurfaceTerminalInputState) => SurfaceTerminalInputState) => {
        setInputByTerminal((prev) => {
            const current = prev[terminalId] ?? EMPTY_SURFACE_TERMINAL_INPUT;
            const next = updater(current);
            if (next === current) return prev;
            return { ...prev, [terminalId]: next };
        });
    }, []);

    useLayoutEffect(() => {
        const el = outRef.current;
        const pinned = terminalKey ? (pinnedByTerminalRef.current[terminalKey] ?? true) : true;
        if (el && terminalKey && pinned) el.scrollTop = el.scrollHeight;
    }, [session?.output, terminalKey]);

    const ansiScheme = useShikiTheme() === 'github-light' ? 'light' : 'dark';
    const segments = useMemo(
        () => (session ? parseAnsiSegments(session.output, ansiScheme) : []),
        [session, ansiScheme],
    );

    if (!session) {
        return <div className="surface-empty-state"><p>{labels.terminalExited}</p></div>;
    }

    const sendCommand = async () => {
        if (!session.info.running) return;
        const targetId = session.info.terminalId;
        const cmd = input;
        updateTerminalInput(targetId, (prev) => ({
            input: '',
            historyIdx: -1,
            history: cmd.trim() ? [cmd, ...prev.history.filter((i) => i !== cmd)].slice(0, 60) : prev.history,
        }));
        pinnedByTerminalRef.current[targetId] = true;
        await window.workspace.terminalWrite(targetId, `${cmd}\n`);
    };

    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        const targetId = session.info.terminalId;
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void sendCommand();
            return;
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
            const el = event.currentTarget;
            const hasInputSel = el.selectionStart != null && el.selectionEnd != null && el.selectionStart !== el.selectionEnd;
            if (!hasInputSel && !window.getSelection()?.toString()) {
                event.preventDefault();
                pinnedByTerminalRef.current[targetId] = true;
                void window.workspace.terminalWrite(targetId, '\x03');
                return;
            }
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'l') {
            event.preventDefault();
            onClear(targetId);
            return;
        }
        if (event.key === 'ArrowUp' && history.length > 0) {
            event.preventDefault();
            const next = Math.min(history.length - 1, historyIdx + 1);
            updateTerminalInput(targetId, (prev) => ({ ...prev, historyIdx: next, input: prev.history[next] ?? '' }));
        } else if (event.key === 'ArrowDown' && historyIdx >= 0) {
            event.preventDefault();
            const next = historyIdx - 1;
            updateTerminalInput(targetId, (prev) => ({ ...prev, historyIdx: next, input: next < 0 ? '' : (prev.history[next] ?? '') }));
        }
    };

    return (
        <div className="desktop-surface-terminal">
            <div className="desktop-surface-terminal-head">
                <span className="desktop-terminal-cwd" dir="ltr" title={session.info.cwd}>{session.info.cwd}</span>
                <div className="desktop-terminal-actions">
                    {session.info.running && (
                        <button
                            type="button"
                            className="icon-btn"
                            aria-label={labels.interruptTerminal}
                            title={labels.interruptTerminal}
                            onClick={() => {
                                pinnedByTerminalRef.current[session.info.terminalId] = true;
                                void window.workspace.terminalWrite(session.info.terminalId, '\x03');
                            }}
                        >
                            <Square size={11} />
                        </button>
                    )}
                    <button
                        type="button"
                        className="icon-btn"
                        aria-label={labels.clearTerminal}
                        title={labels.clearTerminal}
                        onClick={() => onClear(session.info.terminalId)}
                    >
                        <Eraser size={13} />
                    </button>
                </div>
            </div>
            <div
                ref={outRef}
                className="desktop-terminal-output"
                dir="ltr"
                onClick={() => { if (!window.getSelection()?.toString()) inputRef.current?.focus(); }}
                onScroll={() => {
                    const el = outRef.current;
                    if (!el) return;
                    pinnedByTerminalRef.current[session.info.terminalId] = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
                }}
            >
                <pre className="desktop-terminal-pre">
                    {segments.map((seg, i) => {
                        const style: CSSProperties = {};
                        if (seg.fg) style.color = seg.fg;
                        if (seg.bg) style.backgroundColor = seg.bg;
                        if (seg.bold) style.fontWeight = 600;
                        if (seg.dim) style.opacity = 0.65;
                        if (seg.italic) style.fontStyle = 'italic';
                        if (seg.underline) style.textDecoration = 'underline';
                        return <span key={i} style={style}>{seg.text}</span>;
                    })}
                </pre>
            </div>
            <div className="desktop-terminal-input-row" dir="ltr">
                <span className="desktop-terminal-prompt" aria-hidden="true">$</span>
                <input
                    ref={inputRef}
                    type="text"
                    dir="auto"
                    className="desktop-terminal-input"
                    value={input}
                    disabled={!session.info.running}
                    placeholder={session.info.running ? labels.terminalInputPlaceholder : labels.terminalExited}
                    aria-label={labels.terminalInputPlaceholder}
                    onChange={(e) => {
                        const nextVal = e.target.value;
                        updateTerminalInput(session.info.terminalId, (prev) => ({ ...prev, input: nextVal }));
                    }}
                    onKeyDown={onKeyDown}
                />
            </div>
        </div>
    );
}

export function workingFileKey(file: { path: string; staged?: boolean; unstaged?: boolean }): string {
    const scope = file.staged && file.unstaged ? 'both' : file.staged ? 'staged' : 'unstaged';
    return `${scope}:${file.path}`;
}

export function resolveWorkingDiffScopes(file: { staged?: boolean; unstaged?: boolean }): Array<'staged' | 'unstaged'> {
    if (file.staged && file.unstaged) return ['staged', 'unstaged'];
    return [file.staged ? 'staged' : 'unstaged'];
}

interface WorkingDiffEntry {
    loading: boolean;
    diff: DiffPreview | null;
    stagedDiff?: DiffPreview | null;
    unstagedDiff?: DiffPreview | null;
}

function DiffSurface({
    projectId, sessionId, thread, gitState, language, busy,
    diffLayout, hideWhitespace, onChangeDiffLayout, onToggleHideWhitespace,
    onRefreshGit, onDecideEdit, onRestoreEdit, onSendReviewComment,
}: {
    projectId: string;
    sessionId?: string;
    thread?: ThreadSnapshot;
    gitState?: DesktopGitState;
    language: Locale;
    busy: boolean;
    diffLayout: DiffLayout;
    hideWhitespace: boolean;
    onChangeDiffLayout: (next: DiffLayout) => void;
    onToggleHideWhitespace: () => void;
    onRefreshGit?: () => void;
    onDecideEdit?: (runId: string, editId: string, approve: boolean) => Promise<boolean>;
    onRestoreEdit?: (runId: string, editId: string) => Promise<boolean>;
    onSendReviewComment?: (comment: string) => void;
}) {
    const labels = strings[language];
    const items = useMemo(() => collectThreadEdits(thread).reverse(), [thread]);
    const workingFiles = useMemo(() => gitState?.files ?? [], [gitState]);

    const [source, setSource] = useState<ChangesSource>(() => (items.length > 0 ? 'thread' : (workingFiles.length > 0 ? 'working' : 'thread')));
    const [openThreadIds, setOpenThreadIds] = useState<Set<string> | null>(null);
    const [openWorkingPaths, setOpenWorkingPaths] = useState<Set<string> | null>(null);
    const [workingDiffs, setWorkingDiffs] = useState<Record<string, WorkingDiffEntry>>({});
    const [threadFallbackDiffs, setThreadFallbackDiffs] = useState<Record<string, { loading: boolean; diff: DiffPreview | null }>>({});

    useEffect(() => {
        if (source === 'thread' && items.length === 0 && workingFiles.length > 0) {
            setSource('working');
        }
    }, [items.length, workingFiles.length, source]);

    useEffect(() => {
        setOpenThreadIds(null);
        setOpenWorkingPaths(null);
        setWorkingDiffs({});
        setThreadFallbackDiffs({});
    }, [projectId, sessionId]);

    const effectiveOpenThreadIds = useMemo(() => {
        if (openThreadIds !== null) return openThreadIds;
        return items[0] ? new Set([items[0].edit.id]) : new Set<string>();
    }, [items, openThreadIds]);

    const effectiveOpenWorkingPaths = useMemo(() => {
        if (openWorkingPaths !== null) return openWorkingPaths;
        return workingFiles[0] ? new Set([workingFileKey(workingFiles[0])]) : new Set<string>();
    }, [workingFiles, openWorkingPaths]);

    const openThreadFallbackPaths = useMemo(
        () => [...new Set(
            items
                .filter((item) => effectiveOpenThreadIds.has(item.edit.id) && item.edit.diff.lines.length === 0)
                .map((item) => item.edit.diff.file),
        )],
        [items, effectiveOpenThreadIds],
    );
    const openThreadFallbackKey = openThreadFallbackPaths.join('\0');

    useEffect(() => {
        if (source !== 'thread' || openThreadFallbackPaths.length === 0) return;
        let active = true;
        setThreadFallbackDiffs((prev) => {
            const next = { ...prev };
            for (const filePath of openThreadFallbackPaths) {
                next[filePath] = { loading: true, diff: prev[filePath]?.diff ?? null };
            }
            return next;
        });
        for (const filePath of openThreadFallbackPaths) {
            void window.workspace.gitDiff(projectId, filePath, false, sessionId).then(async (res) => {
                if (!active) return;
                let resolved = res;
                if (resolved.status === 'gitDiff' && resolved.lines.length === 0) {
                    const staged = await window.workspace.gitDiff(projectId, filePath, true, sessionId).catch(() => undefined);
                    if (staged?.status === 'gitDiff' && staged.lines.length > 0) resolved = staged;
                }
                if (!active) return;
                const diff: DiffPreview | null = resolved.status === 'gitDiff' && resolved.lines.length > 0
                    ? {
                        file: resolved.filePath,
                        added: resolved.added,
                        removed: resolved.removed,
                        lines: resolved.lines.slice(0, 800),
                    }
                    : null;
                setThreadFallbackDiffs((prev) => ({ ...prev, [filePath]: { loading: false, diff } }));
            }).catch(() => {
                if (!active) return;
                setThreadFallbackDiffs((prev) => ({ ...prev, [filePath]: { loading: false, diff: null } }));
            });
        }
        return () => { active = false; };
    }, [source, openThreadFallbackKey, gitState, projectId, sessionId]);

    const openWorkingEntries = useMemo(
        () => workingFiles.filter((f) => effectiveOpenWorkingPaths.has(workingFileKey(f))),
        [workingFiles, effectiveOpenWorkingPaths],
    );

    const openWorkingKey = openWorkingEntries.map(workingFileKey).join('\0');

    useEffect(() => {
        if (source !== 'working' || openWorkingEntries.length === 0) return;
        let active = true;
        setWorkingDiffs((prev) => {
            const next = { ...prev };
            for (const file of openWorkingEntries) {
                const cacheKey = workingFileKey(file);
                next[cacheKey] = {
                    loading: true,
                    diff: prev[cacheKey]?.diff ?? null,
                    stagedDiff: prev[cacheKey]?.stagedDiff ?? null,
                    unstagedDiff: prev[cacheKey]?.unstagedDiff ?? null,
                };
            }
            return next;
        });
        const toPreview = (res: Awaited<ReturnType<typeof window.workspace.gitDiff>> | undefined): DiffPreview | null => (
            res?.status === 'gitDiff'
                ? {
                    file: res.filePath,
                    added: res.added,
                    removed: res.removed,
                    lines: res.lines.slice(0, 800),
                }
                : null
        );
        for (const file of openWorkingEntries) {
            const cacheKey = workingFileKey(file);
            const scopes = resolveWorkingDiffScopes(file);
            if (scopes.length === 2) {
                void Promise.all([
                    window.workspace.gitDiff(projectId, file.path, true, sessionId).catch(() => undefined),
                    window.workspace.gitDiff(projectId, file.path, false, sessionId).catch(() => undefined),
                ]).then(([stagedRes, unstagedRes]) => {
                    if (!active) return;
                    const stagedDiff = toPreview(stagedRes);
                    const unstagedDiff = toPreview(unstagedRes);
                    const primary = (unstagedDiff && unstagedDiff.lines.length > 0 ? unstagedDiff : stagedDiff) ?? unstagedDiff ?? stagedDiff;
                    setWorkingDiffs((prev) => ({
                        ...prev,
                        [cacheKey]: { loading: false, diff: primary, stagedDiff, unstagedDiff },
                    }));
                }).catch(() => {
                    if (!active) return;
                    setWorkingDiffs((prev) => ({
                        ...prev,
                        [cacheKey]: { loading: false, diff: null, stagedDiff: null, unstagedDiff: null },
                    }));
                });
            } else {
                const isStaged = scopes[0] === 'staged';
                void window.workspace.gitDiff(projectId, file.path, isStaged, sessionId).then((res) => {
                    if (!active) return;
                    const diff = toPreview(res);
                    setWorkingDiffs((prev) => ({ ...prev, [cacheKey]: { loading: false, diff } }));
                }).catch(() => {
                    if (!active) return;
                    setWorkingDiffs((prev) => ({ ...prev, [cacheKey]: { loading: false, diff: null } }));
                });
            }
        }
        return () => { active = false; };
    }, [source, openWorkingKey, gitState, projectId, sessionId]);

    const toggleThreadItem = (editId: string) => {
        setOpenThreadIds((prev) => {
            const next = new Set(prev ?? effectiveOpenThreadIds);
            if (next.has(editId)) next.delete(editId);
            else next.add(editId);
            return next;
        });
    };

    const toggleWorkingFile = (filePath: string) => {
        setOpenWorkingPaths((prev) => {
            const next = new Set(prev ?? effectiveOpenWorkingPaths);
            if (next.has(filePath)) next.delete(filePath);
            else next.add(filePath);
            return next;
        });
    };

    const toolbar = (
        <div className="desktop-diff-toolbar">
            <div className="desktop-diff-source-tabs" role="tablist">
                <button
                    type="button"
                    role="tab"
                    aria-selected={source === 'thread'}
                    className={`desktop-diff-pill${source === 'thread' ? ' active' : ''}`}
                    onClick={() => setSource('thread')}
                >
                    <span>{labels.changesThreadTab}</span>
                    {items.length > 0 && <span className="tab-count" dir="ltr">{items.length}</span>}
                </button>
                {gitState?.summary.isRepo && (
                    <button
                        type="button"
                        role="tab"
                        aria-selected={source === 'working'}
                        className={`desktop-diff-pill${source === 'working' ? ' active' : ''}`}
                        onClick={() => setSource('working')}
                    >
                        <span>{labels.changesWorkingTab}</span>
                        {workingFiles.length > 0 && <span className="tab-count" dir="ltr">{workingFiles.length}</span>}
                    </button>
                )}
            </div>
            <div className="desktop-diff-controls">
                <button
                    type="button"
                    className={`desktop-diff-icon-btn${diffLayout === 'unified' ? ' active' : ''}`}
                    aria-pressed={diffLayout === 'unified'}
                    aria-label={labels.diffUnified}
                    title={labels.diffUnified}
                    onClick={() => onChangeDiffLayout('unified')}
                >
                    <Rows2 size={13} />
                </button>
                <button
                    type="button"
                    className={`desktop-diff-icon-btn${diffLayout === 'split' ? ' active' : ''}`}
                    aria-pressed={diffLayout === 'split'}
                    aria-label={labels.diffSplit}
                    title={labels.diffSplit}
                    onClick={() => onChangeDiffLayout('split')}
                >
                    <Columns2 size={13} />
                </button>
                <button
                    type="button"
                    className={`desktop-diff-pill${hideWhitespace ? ' active' : ''}`}
                    aria-pressed={hideWhitespace}
                    onClick={onToggleHideWhitespace}
                    title={labels.diffHideWhitespace}
                >
                    {labels.diffHideWhitespace}
                </button>
                {source === 'working' && onRefreshGit && (
                    <button
                        type="button"
                        className="desktop-diff-icon-btn"
                        aria-label={labels.refresh}
                        title={labels.refresh}
                        onClick={onRefreshGit}
                    >
                        <RefreshCw size={12} />
                    </button>
                )}
            </div>
        </div>
    );

    if (source === 'working') {
        return <div className="changes-pane inspector-changes">
            {toolbar}
            {!workingFiles.length ? (
                <div className="surface-empty-state">
                    <span className="surface-empty-icon"><CodeXml size={18} /></span>
                    <strong>{labels.noChangesYet}</strong>
                    <p>{labels.noChangesHelp}</p>
                </div>
            ) : (
                <div className="changes-review">
                    <div className="review-body">
                        {workingFiles.map((file) => {
                            const fileKey = workingFileKey(file);
                            const selected = effectiveOpenWorkingPaths.has(fileKey);
                            const entry = workingDiffs[fileKey];
                            return <div key={fileKey} className="review-file-group">
                                <div className="review-file-head">
                                    <button
                                        type="button"
                                        aria-expanded={selected}
                                        className={`review-file${selected ? ' selected' : ''}`}
                                        onClick={() => toggleWorkingFile(fileKey)}
                                    >
                                        <CodeXml size={14} aria-hidden="true" />
                                        <code dir="ltr">{file.path}</code>
                                        <span className="review-stat" dir="ltr">
                                            {file.binary ? 'bin' : <>+{file.added} <span className="minus">-{file.removed}</span></>}
                                        </span>
                                    </button>
                                </div>
                                {selected && (
                                    <div className="review-open-file">
                                        {entry?.loading && !entry.diff && !entry.stagedDiff && !entry.unstagedDiff ? (
                                            <p className="inspector-muted">{labels.loading}</p>
                                        ) : entry?.stagedDiff?.lines.length && entry?.unstagedDiff?.lines.length ? (
                                            <>
                                                <div className="review-diff-scope-head">
                                                    <span>{language === 'fa' ? 'آماده کامیت' : 'Staged'}</span>
                                                    <span className="review-stat" dir="ltr">
                                                        +{entry.stagedDiff.added} <span className="minus">-{entry.stagedDiff.removed}</span>
                                                    </span>
                                                </div>
                                                <ShikiChangeDiff
                                                    diff={entry.stagedDiff}
                                                    layout={diffLayout}
                                                    hideWhitespace={hideWhitespace}
                                                    language={language}
                                                    onSendReviewComment={onSendReviewComment}
                                                />
                                                <div className="review-diff-scope-head">
                                                    <span>{language === 'fa' ? 'تغییرات ثبت نشده' : 'Unstaged'}</span>
                                                    <span className="review-stat" dir="ltr">
                                                        +{entry.unstagedDiff.added} <span className="minus">-{entry.unstagedDiff.removed}</span>
                                                    </span>
                                                </div>
                                                <ShikiChangeDiff
                                                    diff={entry.unstagedDiff}
                                                    layout={diffLayout}
                                                    hideWhitespace={hideWhitespace}
                                                    language={language}
                                                    onSendReviewComment={onSendReviewComment}
                                                />
                                            </>
                                        ) : entry?.diff && entry.diff.lines.length > 0 ? (
                                            <ShikiChangeDiff
                                                diff={entry.diff}
                                                layout={diffLayout}
                                                hideWhitespace={hideWhitespace}
                                                language={language}
                                                onSendReviewComment={onSendReviewComment}
                                            />
                                        ) : (
                                            <p className="inspector-muted">{labels.noChangesYet}</p>
                                        )}
                                    </div>
                                )}
                            </div>;
                        })}
                    </div>
                </div>
            )}
        </div>;
    }

    if (!items.length) {
        return <div className="changes-pane inspector-changes">
            {toolbar}
            <div className="surface-empty-state">
                <span className="surface-empty-icon"><CodeXml size={18} /></span>
                <strong>{labels.noChangesYet}</strong>
                <p>{labels.noChangesHelp}</p>
            </div>
        </div>;
    }

    return <div className="changes-pane inspector-changes">
        {toolbar}
        <div className="changes-review">
            <div className="review-body">
                {items.map((item) => {
                    const selected = effectiveOpenThreadIds.has(item.edit.id);
                    const canDecide = item.edit.state === 'pending' && item.isLive && Boolean(onDecideEdit);
                    const canRestore = item.edit.state === 'applied' && !thread?.run && Boolean(onRestoreEdit);
                    return <div key={item.edit.id} className="review-file-group">
                        <div className="review-file-head">
                            <button
                                type="button"
                                aria-expanded={selected}
                                className={`review-file${selected ? ' selected' : ''}`}
                                onClick={() => toggleThreadItem(item.edit.id)}
                            >
                                <CodeXml size={14} aria-hidden="true" />
                                <code dir="ltr">{item.edit.diff.file}</code>
                                <span className="review-stat" dir="ltr">
                                    <RollingNumber value={item.edit.diff.added} prefix="+" />{' '}
                                    <span className="minus"><RollingNumber value={item.edit.diff.removed} prefix="-" /></span>
                                </span>
                            </button>
                            {canDecide && onDecideEdit && (
                                <>
                                    <button
                                        type="button"
                                        className="ghost-btn small xratu-refresh-btn"
                                        disabled={busy}
                                        aria-label={labels.approveEdit}
                                        title={labels.approveEdit}
                                        onClick={() => void onDecideEdit(item.runId, item.edit.id, true)}
                                    >
                                        <Check size={13} />
                                    </button>
                                    <button
                                        type="button"
                                        className="ghost-btn small xratu-refresh-btn"
                                        disabled={busy}
                                        aria-label={labels.denyEdit}
                                        title={labels.denyEdit}
                                        onClick={() => void onDecideEdit(item.runId, item.edit.id, false)}
                                    >
                                        <X size={13} />
                                    </button>
                                </>
                            )}
                            {canRestore && onRestoreEdit && (
                                <button
                                    type="button"
                                    className="ghost-btn small xratu-refresh-btn"
                                    disabled={busy}
                                    aria-label={labels.restoreEdit}
                                    title={labels.restoreEdit}
                                    onClick={() => void onRestoreEdit(item.runId, item.edit.id)}
                                >
                                    <RotateCcw size={13} />
                                </button>
                            )}
                        </div>
                        {selected && (
                            <div className="review-open-file">
                                {(() => {
                                    if (item.edit.diff.lines.length > 0) {
                                        return (
                                            <ShikiChangeDiff
                                                diff={item.edit.diff}
                                                layout={diffLayout}
                                                hideWhitespace={hideWhitespace}
                                                language={language}
                                                onSendReviewComment={onSendReviewComment}
                                            />
                                        );
                                    }
                                    const fallback = threadFallbackDiffs[item.edit.diff.file];
                                    if (fallback?.loading && !fallback.diff) {
                                        return <p className="inspector-muted">{labels.loading}</p>;
                                    }
                                    if (fallback?.diff && fallback.diff.lines.length > 0) {
                                        return (
                                            <ShikiChangeDiff
                                                diff={fallback.diff}
                                                layout={diffLayout}
                                                hideWhitespace={hideWhitespace}
                                                language={language}
                                                onSendReviewComment={onSendReviewComment}
                                            />
                                        );
                                    }
                                    return <p className="inspector-muted">{labels.noChangesYet}</p>;
                                })()}
                            </div>
                        )}
                    </div>;
                })}
            </div>
        </div>
    </div>;
}

/** Xratu-identity "New panel" picker shown when no tab is active or when clicking `+`. */
function OpenSurfacePicker({
    language,
    openTabs,
    onPick,
}: {
    language: Locale;
    openTabs: SurfaceTab[];
    onPick: (kind: SurfaceKind) => void;
}) {
    const labels = strings[language];

    useEffect(() => {
        const onKey = (event: globalThis.KeyboardEvent) => {
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            const target = event.target as HTMLElement | null;
            if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
            const key = event.key.toLowerCase();
            if (key === 'f') { event.preventDefault(); onPick('files'); }
            else if (key === 'd') { event.preventDefault(); onPick('diff'); }
            else if (key === 't') { event.preventDefault(); onPick('terminal'); }
            else if (key === 'a') { event.preventDefault(); onPick('agents'); }
            else if (key === 'b') { event.preventDefault(); onPick('browser'); }
            else if (key === 's') { event.preventDefault(); onPick('sidechat'); }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onPick]);

    const items: Array<{ kind: SurfaceKind; label: string; keycap: string; icon: typeof FolderOpen }> = [
        { kind: 'files', label: labels.files, keycap: 'F', icon: FolderOpen },
        { kind: 'diff', label: labels.surfaceDiff, keycap: 'D', icon: FileDiff },
        { kind: 'sidechat', label: labels.surfaceSideChat, keycap: 'S', icon: MessagesSquare },
        { kind: 'terminal', label: labels.terminal, keycap: 'T', icon: SquareTerminal },
        { kind: 'agents', label: labels.surfaceAgents, keycap: 'A', icon: Bot },
        { kind: 'browser', label: labels.surfaceBrowser, keycap: 'B', icon: Globe },
    ];

    return (
        <div className="new-tab-pane desktop-surface-picker" role="region" aria-label={labels.openSurface}>
            <div className="new-tab-content desktop-surface-picker-inner">
                <h2 className="desktop-surface-picker-title">{labels.openSurface}</h2>
                <div className="new-tab-choices desktop-surface-picker-list">
                    {items.map(({ kind, label, keycap, icon: Icon }) => {
                        const isOpen = openTabs.some((t) => t.kind === kind);
                        return (
                            <button
                                key={kind}
                                type="button"
                                className={`new-tab-choice desktop-surface-picker-item${isOpen ? ' is-open' : ''}`}
                                onClick={() => onPick(kind)}
                            >
                                <span className="xratu-picker-icon" aria-hidden="true">
                                    <Icon size={16} />
                                </span>
                                <span className="xratu-picker-copy">
                                    <strong>{label}</strong>
                                </span>
                                {isOpen && <span className="new-tab-open xratu-picker-open-badge">{labels.surfaceAlreadyOpen}</span>}
                                <kbd className="desktop-palette-kbd" dir="ltr">{keycap}</kbd>
                            </button>
                        );
                    })}
                </div>
            </div>
        </div>
    );
}

/**
 * T3 Code-style Right Surface Panel:
 * All tabs live strictly in this trailing sidebar (never in the main conversation),
 * supporting dynamic closable File tabs (with Shiki syntax highlighting), Diff,
 * Files tree, Terminal tabs, Sub-sessions, `+` Open a surface picker, drag resize, and `⤢` expand toggle.
 */
export function DesktopSurfacePanel({
    open,
    wide,
    expanded,
    tabs,
    activeTabId,
    pickerOpen,
    projectId,
    sessionId,
    thread,
    gitState,
    terminals,
    childSessions,
    agentsSessionId,
    agentRequest,
    selectedAgentByThread,
    agentScrollPositions,
    projectPath,
    agentSendShortcut,
    onReturnFromAgents,
    browserState,
    browserFrame,
    browserScope,
    prView,
    downloads,
    proxyStatus,
    terminalDrawerOpen,
    defaultDiffLayout = 'unified',
    defaultHideWhitespace = false,
    defaultAutoWatchPrs = true,
    defaultBrowserViewport = 'desktop',
    language,
    busy,
    onSelectTab,
    onCloseTab,
    onOpenPicker,
    onPickSurface,
    onOpenFileTab,
    onToggleExpand,
    onToggleBottomTerminal,
    onClose,
    onAttachFile,
    onRefreshGit,
    onDecideEdit,
    onRestoreEdit,
    onClearTerminal,
    onSendReviewComment,
    onChildSessionsChange,
    onBrowserUpdate,
    onPrViewChange,
    onDownloadsChange,
    renderSideChatTab,
}: {
    open: boolean;
    wide: boolean;
    expanded: boolean;
    tabs: SurfaceTab[];
    activeTabId: string | null;
    pickerOpen: boolean;
    projectId: string;
    sessionId?: string;
    thread?: ThreadSnapshot;
    gitState?: DesktopGitState;
    terminals: SurfaceTerminalSession[];
    childSessions: DesktopChildSessionView[];
    agentsSessionId?: string;
    agentRequest?: AgentSelectionRequest;
    selectedAgentByThread: Map<string, string>;
    agentScrollPositions: Map<string, number>;
    projectPath: string;
    agentSendShortcut: 'enter' | 'mod-enter';
    onReturnFromAgents: () => void;
    browserState: DesktopBrowserState | null;
    browserFrame: DesktopBrowserFrame | null;
    browserScope?: BrowserScope;
    prView: DesktopPrView | null;
    downloads: DesktopDownloadView[];
    proxyStatus?: BuiltInProxyStatus | null;
    terminalDrawerOpen: boolean;
    defaultDiffLayout?: DiffLayout;
    defaultHideWhitespace?: boolean;
    defaultAutoWatchPrs?: boolean;
    defaultBrowserViewport?: 'fill' | 'desktop' | 'mobile';
    language: Locale;
    busy: boolean;
    onSelectTab: (id: string) => void;
    onCloseTab: (id: string) => void;
    onOpenPicker: () => void;
    onPickSurface: (kind: SurfaceKind) => void;
    onOpenFileTab: (filePath: string) => void;
    onToggleExpand: () => void;
    onToggleBottomTerminal: () => void;
    onClose: () => void;
    onAttachFile?: (filePath: string) => void;
    onRefreshGit?: () => void;
    onDecideEdit?: (runId: string, editId: string, approve: boolean) => Promise<boolean>;
    onRestoreEdit?: (runId: string, editId: string) => Promise<boolean>;
    onClearTerminal: (terminalId: string) => void;
    onSendReviewComment?: (comment: string) => void;
    onChildSessionsChange: (next: DesktopChildSessionView[]) => void;
    onBrowserUpdate: (state: DesktopBrowserState, frame?: DesktopBrowserFrame) => void;
    onPrViewChange: (next: DesktopPrView, projectId?: string, sessionId?: string) => void;
    onDownloadsChange: (next: DesktopDownloadView[]) => void;
    renderSideChatTab?: (tab: Extract<SurfaceTab, { kind: 'sidechat' }>) => ReactNode;
}) {
    const labels = strings[language];
    const { openMenu } = useContextMenu();
    const paneRef = useRef<HTMLElement>(null);
    const dragRef = useRef<{ x: number; startWidth: number; sign: number; live: number; max: number } | null>(null);
    const resizeFrame = useRef<number | null>(null);
    const [preferredWidth, setPreferredWidth] = useState<number | null>(readSavedWidth);
    const [resizing, setResizing] = useState(false);
    const [diffLayout, setDiffLayout] = useState<DiffLayout>(defaultDiffLayout);
    const [hideWhitespace, setHideWhitespace] = useState(defaultHideWhitespace);

    useEffect(() => { setDiffLayout(defaultDiffLayout); }, [defaultDiffLayout]);
    useEffect(() => { setHideWhitespace(defaultHideWhitespace); }, [defaultHideWhitespace]);

    useLayoutEffect(() => {
        const surface = paneRef.current?.parentElement;
        if (!surface) return;
        const applyWidth = () => {
            if (dragRef.current) return;
            if (!open || !wide) {
                surface.style.removeProperty('--review-width');
                return;
            }
            const max = Math.max(MIN_WIDTH, surface.clientWidth - 340);
            if (expanded) {
                surface.style.setProperty('--review-width', `${Math.round(Math.min(max, Math.max(520, surface.clientWidth * 0.62)))}px`);
            } else {
                const target = preferredWidth ?? Math.round(Math.min(540, Math.max(DEFAULT_WIDTH, surface.clientWidth * 0.42)));
                surface.style.setProperty('--review-width', `${Math.min(max, Math.max(MIN_WIDTH, target))}px`);
            }
        };
        applyWidth();
        const observer = new ResizeObserver(applyWidth);
        observer.observe(surface);
        return () => observer.disconnect();
    }, [open, wide, expanded, preferredWidth]);

    const saveWidth = useCallback((val: number | null) => {
        try {
            if (val === null) window.localStorage.removeItem(WIDTH_STORAGE_KEY);
            else window.localStorage.setItem(WIDTH_STORAGE_KEY, String(val));
        } catch {
            // Ignore storage errors.
        }
    }, []);

    useEffect(() => () => {
        if (resizeFrame.current !== null) window.cancelAnimationFrame(resizeFrame.current);
    }, []);

    const finishResize = (target?: HTMLDivElement, pointerId?: number) => {
        const drag = dragRef.current;
        if (!drag) return;
        dragRef.current = null;
        if (resizeFrame.current !== null) {
            window.cancelAnimationFrame(resizeFrame.current);
            resizeFrame.current = null;
        }
        paneRef.current?.parentElement?.style.setProperty('--review-width', `${drag.live}px`);
        setPreferredWidth(drag.live);
        saveWidth(drag.live);
        setResizing(false);
        if (target && pointerId !== undefined && target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
    };

    const activeTab = pickerOpen ? null : (tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? null);
    const { containerRef: surfaceTabsRef, indicatorRef: surfaceTabsPillRef } = useSlidingIndicator(
        `${open}:${pickerOpen ? 'picker' : (activeTab?.id ?? '')}:${tabs.length}`,
        '.desktop-surface-tab.active',
    );

    if (!open) return null;

    const threadChangeCount = collectThreadEdits(thread).length;
    const diffCount = threadChangeCount || (gitState?.files.length ?? 0);
    const agentsCount = childSessions.length;
    const prsCount = prView?.links.length ?? 0;
    const downloadsCount = downloads.filter((d) => d.status === 'downloading' || d.status === 'queued').length || downloads.length;

    const tabLabel = (tab: SurfaceTab): string => {
        if (tab.kind === 'files') return labels.files;
        if (tab.kind === 'diff') return labels.surfaceDiff;
        if (tab.kind === 'agents') return labels.surfaceAgents;
        if (tab.kind === 'browser') return labels.surfaceBrowser;
        if (tab.kind === 'prs') return labels.surfacePullRequests;
        if (tab.kind === 'downloads') return labels.surfaceDownloads;
        if (tab.kind === 'terminal') return tab.title;
        if (tab.kind === 'sidechat') return tab.title || labels.surfaceSideChat;
        return basename(tab.filePath);
    };

    const tabIcon = (tab: SurfaceTab) => {
        if (tab.kind === 'files') return <FolderOpen size={12} aria-hidden="true" />;
        if (tab.kind === 'diff') return <FileDiff size={12} aria-hidden="true" />;
        if (tab.kind === 'agents') return <Bot size={12} aria-hidden="true" />;
        if (tab.kind === 'browser') return <Globe size={12} aria-hidden="true" />;
        if (tab.kind === 'prs') return <GitPullRequest size={12} aria-hidden="true" />;
        if (tab.kind === 'downloads') return <Download size={12} aria-hidden="true" />;
        if (tab.kind === 'terminal') return <SquareTerminal size={12} aria-hidden="true" />;
        if (tab.kind === 'sidechat') return <MessagesSquare size={12} aria-hidden="true" />;
        return <FileText size={12} aria-hidden="true" />;
    };

    const inner = (
        <div className="desktop-surface-inner">
            <header className="desktop-surface-tabbar" aria-label={labels.inspector}>
                <div ref={surfaceTabsRef} className="desktop-surface-tabs" role="tablist">
                    <span ref={surfaceTabsPillRef} className="xratu-sliding-pill desktop-surface-tab-pill" aria-hidden="true" />
                    {tabs.map((tab) => {
                        const selected = !pickerOpen && activeTab?.id === tab.id;
                        const count = tab.kind === 'diff'
                            ? diffCount
                            : tab.kind === 'agents'
                                ? agentsCount
                                : tab.kind === 'prs'
                                    ? prsCount
                                    : tab.kind === 'downloads'
                                        ? downloadsCount
                                        : 0;
                        return (
                            <div
                                key={tab.id}
                                className={`desktop-surface-tab${selected ? ' active' : ''}`}
                                onContextMenu={(ev) => {
                                    ev.preventDefault();
                                    const menuItems: ContextMenuEntry[] = [
                                        {
                                            id: 'tab-close',
                                            label: labels.ctxCloseTab,
                                            icon: <X size={13} />,
                                            onSelect: () => onCloseTab(tab.id),
                                        },
                                    ];
                                    if (tabs.length > 1) {
                                        menuItems.push({
                                            id: 'tab-close-others',
                                            label: labels.ctxCloseOtherTabs,
                                            onSelect: () => {
                                                for (const other of tabs) {
                                                    if (other.id !== tab.id) onCloseTab(other.id);
                                                }
                                            },
                                        });
                                    }
                                    if (tab.kind === 'file') {
                                        menuItems.push(
                                            { type: 'separator', id: 'sep-tab-file' },
                                            {
                                                id: 'tab-copy-path',
                                                label: labels.copyPath,
                                                icon: <Copy size={13} />,
                                                onSelect: () => { void copyToClipboard(tab.filePath); },
                                            },
                                        );
                                    }
                                    openMenu(ev.clientX, ev.clientY, menuItems);
                                }}
                            >
                                <button
                                    type="button"
                                    role="tab"
                                    aria-selected={selected}
                                    className="desktop-surface-tab-btn"
                                    title={tab.kind === 'file' ? tab.filePath : tabLabel(tab)}
                                    onClick={() => onSelectTab(tab.id)}
                                >
                                    {tabIcon(tab)}
                                    <span dir={tab.kind === 'file' || tab.kind === 'terminal' ? 'ltr' : 'auto'}>
                                        {tabLabel(tab)}
                                    </span>
                                    {count > 0 && <span className="tab-count" dir="ltr">{count}</span>}
                                </button>
                                <button
                                    type="button"
                                    className="desktop-surface-tab-close"
                                    aria-label={`${labels.closeTab}: ${tabLabel(tab)}`}
                                    title={labels.closeTab}
                                    onClick={() => onCloseTab(tab.id)}
                                >
                                    <X size={11} />
                                </button>
                            </div>
                        );
                    })}
                </div>
                <button
                    type="button"
                    className={`desktop-surface-add${pickerOpen ? ' active' : ''}`}
                    aria-label={labels.newSurfaceTab}
                    title={labels.newSurfaceTab}
                    onClick={onOpenPicker}
                >
                    <Plus size={14} />
                </button>

                <div className="desktop-surface-chrome">
                    {wide && (
                        <button
                            type="button"
                            className={`icon-btn${expanded ? ' active' : ''}`}
                            aria-pressed={expanded}
                            aria-label={expanded ? labels.restorePanelSize : labels.expandPanel}
                            title={expanded ? labels.restorePanelSize : labels.expandPanel}
                            onClick={onToggleExpand}
                        >
                            {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                        </button>
                    )}
                    <button
                        type="button"
                        className={`icon-btn${terminalDrawerOpen ? ' active' : ''}`}
                        aria-pressed={terminalDrawerOpen}
                        aria-label={labels.toggleTerminal}
                        title={`${labels.toggleTerminal} (Ctrl+\`)`}
                        onClick={onToggleBottomTerminal}
                    >
                        <PanelBottom size={14} />
                    </button>
                    <button
                        type="button"
                        className="icon-btn active"
                        aria-label={labels.hideInspector}
                        title={labels.hideInspector}
                        onClick={onClose}
                    >
                        <PanelRight size={14} />
                    </button>
                </div>
            </header>

            <div className="desktop-surface-body">
                {!activeTab ? (
                    <OpenSurfacePicker
                        language={language}
                        openTabs={tabs}
                        onPick={onPickSurface}
                    />
                ) : activeTab.kind === 'files' ? (
                    <FilesTreeSurface
                        projectId={projectId}
                        sessionId={sessionId}
                        language={language}
                        onOpenFileTab={onOpenFileTab}
                        onAttachFile={onAttachFile}
                    />
                ) : activeTab.kind === 'file' ? (
                    <FileDocumentTab
                        projectId={projectId}
                        sessionId={sessionId}
                        filePath={activeTab.filePath}
                        language={language}
                        onAttachFile={onAttachFile}
                    />
                ) : activeTab.kind === 'diff' ? (
                    <DiffSurface
                        projectId={projectId}
                        sessionId={sessionId}
                        thread={thread}
                        gitState={gitState}
                        language={language}
                        busy={busy}
                        diffLayout={diffLayout}
                        hideWhitespace={hideWhitespace}
                        onChangeDiffLayout={setDiffLayout}
                        onToggleHideWhitespace={() => setHideWhitespace((v) => !v)}
                        onRefreshGit={onRefreshGit}
                        onDecideEdit={onDecideEdit}
                        onRestoreEdit={onRestoreEdit}
                        onSendReviewComment={onSendReviewComment}
                    />
                ) : activeTab.kind === 'agents' ? (
                    <DesktopSubsessionsSurface
                        key={`${projectId}:${agentsSessionId ?? ''}`}
                        projectId={projectId}
                        sessionId={agentsSessionId}
                        sessions={childSessions}
                        language={language}
                        request={agentRequest}
                        selectedByThread={selectedAgentByThread}
                        scrollPositions={agentScrollPositions}
                        workspacePath={gitState?.cwd ?? projectPath}
                        sendShortcut={agentSendShortcut}
                        onOpenFile={onOpenFileTab}
                        onSessionsChange={onChildSessionsChange}
                        onParent={onReturnFromAgents}
                    />
                ) : activeTab.kind === 'browser' ? (
                    <DesktopBrowserSurface
                        key={browserScope?.sessionId ?? projectId}
                        scope={browserScope}
                        language={language}
                        browserState={browserState}
                        browserFrame={browserFrame}
                        defaultViewport={defaultBrowserViewport}
                        proxyStatus={proxyStatus}
                        onBrowserUpdate={onBrowserUpdate}
                    />
                ) : activeTab.kind === 'prs' ? (
                    <DesktopPullRequestsSurface
                        key={`${projectId}:${sessionId ?? ''}`}
                        projectId={projectId}
                        sessionId={sessionId}
                        view={prView}
                        defaultWatch={defaultAutoWatchPrs}
                        language={language}
                        onViewChange={onPrViewChange}
                    />
                ) : activeTab.kind === 'downloads' ? (
                    <DesktopDownloadsSurface
                        projectId={projectId}
                        downloads={downloads}
                        proxyStatus={proxyStatus}
                        language={language}
                        onDownloadsChange={onDownloadsChange}
                    />
                ) : activeTab.kind === 'sidechat' ? (
                    <div className="desktop-sidechat-pane" data-side-chat-pane="true">
                        {renderSideChatTab?.(activeTab)}
                    </div>
                ) : (
                    <SurfaceTerminalView
                        session={terminals.find((t) => t.info.terminalId === activeTab.terminalId)}
                        language={language}
                        onClear={onClearTerminal}
                    />
                )}
            </div>
        </div>
    );

    if (!wide) {
        return (
            <section className="desktop-inspector-narrow desktop-surface-panel" aria-label={labels.inspector}>
                {inner}
            </section>
        );
    }

    return (
        <aside
            ref={paneRef}
            className={`dock-sidebar active desktop-surface-panel${resizing ? ' resizing' : ''}`}
            aria-label={labels.inspector}
        >
            <div
                className="review-resize"
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                aria-label={labels.inspector}
                onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    event.preventDefault();
                    const curWidth = paneRef.current?.getBoundingClientRect().width ?? DEFAULT_WIDTH;
                    dragRef.current = {
                        x: event.clientX, startWidth: curWidth, live: curWidth,
                        sign: getLocale() === 'fa' ? 1 : -1,
                        max: Math.max(MIN_WIDTH, (paneRef.current?.parentElement?.clientWidth ?? 1280) - 340),
                    };
                    if (expanded) onToggleExpand();
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setResizing(true);
                }}
                onPointerMove={(event) => {
                    const drag = dragRef.current;
                    if (!drag) return;
                    drag.live = Math.round(Math.max(MIN_WIDTH, Math.min(drag.max, drag.startWidth + (event.clientX - drag.x) * drag.sign)));
                    if (resizeFrame.current === null) {
                        resizeFrame.current = window.requestAnimationFrame(() => {
                            resizeFrame.current = null;
                            if (dragRef.current) paneRef.current?.parentElement?.style.setProperty('--review-width', `${dragRef.current.live}px`);
                        });
                    }
                }}
                onPointerUp={(event) => finishResize(event.currentTarget, event.pointerId)}
                onPointerCancel={(event) => finishResize(event.currentTarget, event.pointerId)}
                onLostPointerCapture={() => finishResize()}
                onDoubleClick={() => {
                    setPreferredWidth(null);
                    saveWidth(null);
                }}
            />
            {inner}
        </aside>
    );
}
