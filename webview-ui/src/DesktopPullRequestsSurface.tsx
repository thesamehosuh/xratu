import {
    ArrowLeft, ArrowRight, CheckCircle2, ChevronRight, ExternalLink, Eye, EyeOff,
    GitBranch, GitPullRequest, MessageSquare, Plus, RefreshCw, Unlink,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Locale } from '../../desktop/shared/contracts';
import type { DesktopPrView } from '../../desktop/shared/workflow-contracts';
import { strings } from '../../desktop/shared/strings';
import { t } from './i18n';

const reviewLabels = {
    APPROVED: 'prReviewApproved',
    CHANGES_REQUESTED: 'prReviewChanges',
    REVIEW_REQUIRED: 'prReviewRequired',
} as const;
const prStateLabels = { open: 'prOpen', closed: 'prClosed', merged: 'prMerged' } as const;

function formatReviewState(value: string): string {
    return Object.hasOwn(reviewLabels, value)
        ? t(reviewLabels[value as keyof typeof reviewLabels])
        : value;
}

export function DesktopPullRequestsSurface({
    projectId,
    sessionId,
    view,
    defaultWatch = true,
    initialSelectedUrl = null,
    language,
    onViewChange,
}: {
    projectId: string;
    sessionId?: string;
    view: DesktopPrView | null;
    defaultWatch?: boolean;
    initialSelectedUrl?: string | null;
    language: Locale;
    onViewChange: (next: DesktopPrView, projectId?: string, sessionId?: string) => void;
}) {
    const labels = strings[language];
    const [url, setUrl] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [selectedUrl, setSelectedUrl] = useState<string | null>(initialSelectedUrl);
    const onViewChangeRef = useRef(onViewChange);
    onViewChangeRef.current = onViewChange;
    const currentTargetRef = useRef({ projectId, sessionId });
    currentTargetRef.current = { projectId, sessionId };
    const viewRef = useRef(view);
    viewRef.current = view;
    const listReqSeqRef = useRef(0);
    const isRtl = language === 'fa';
    const BackIcon = isRtl ? ArrowRight : ArrowLeft;

    useEffect(() => {
        if (initialSelectedUrl !== undefined) {
            setSelectedUrl(initialSelectedUrl);
        }
    }, [initialSelectedUrl]);

    const refreshList = useCallback(async () => {
        const reqToken = ++listReqSeqRef.current;
        if (!sessionId) return;
        const targetProjectId = projectId;
        const targetSessionId = sessionId;
        const startView = viewRef.current;
        const res = await window.workspace.listPullRequests(targetProjectId, targetSessionId).catch(() => undefined);
        if (reqToken !== listReqSeqRef.current) return;
        if (currentTargetRef.current.projectId !== targetProjectId || currentTargetRef.current.sessionId !== targetSessionId) return;
        if (viewRef.current !== startView) return;
        if (res?.status === 'pullRequests') onViewChangeRef.current(res.view, targetProjectId, targetSessionId);
    }, [projectId, sessionId]);

    useEffect(() => {
        void refreshList();
        return () => {
            listReqSeqRef.current += 1;
        };
    }, [refreshList]);

    const handleLink = async () => {
        if (!sessionId || !url.trim()) return;
        const targetProjectId = projectId;
        const targetSessionId = sessionId;
        listReqSeqRef.current += 1;
        setBusy(true);
        setError(null);
        try {
            const res = await window.workspace.linkPullRequest(targetProjectId, targetSessionId, url.trim(), defaultWatch);
            const sameTarget = currentTargetRef.current.projectId === targetProjectId && currentTargetRef.current.sessionId === targetSessionId;
            if (res.status === 'pullRequests') {
                onViewChangeRef.current(res.view, targetProjectId, targetSessionId);
                if (sameTarget) setUrl('');
            } else if (res.status === 'error' && sameTarget) {
                setError(res.detail ?? labels[res.code]);
            }
        } finally {
            if (currentTargetRef.current.projectId === targetProjectId && currentTargetRef.current.sessionId === targetSessionId) {
                setBusy(false);
            }
        }
    };

    const handleRefresh = async (targetUrl?: string) => {
        if (!sessionId) return;
        const targetProjectId = projectId;
        const targetSessionId = sessionId;
        listReqSeqRef.current += 1;
        setBusy(true);
        setError(null);
        try {
            const res = await window.workspace.refreshPullRequest(targetProjectId, targetSessionId, targetUrl);
            const sameTarget = currentTargetRef.current.projectId === targetProjectId && currentTargetRef.current.sessionId === targetSessionId;
            if (res.status === 'pullRequests') onViewChangeRef.current(res.view, targetProjectId, targetSessionId);
            else if (res.status === 'error' && sameTarget) setError(res.detail ?? labels[res.code]);
        } finally {
            if (currentTargetRef.current.projectId === targetProjectId && currentTargetRef.current.sessionId === targetSessionId) {
                setBusy(false);
            }
        }
    };

    const handleWatch = async (targetUrl: string, watch: boolean) => {
        if (!sessionId) return;
        const targetProjectId = projectId;
        const targetSessionId = sessionId;
        listReqSeqRef.current += 1;
        setBusy(true);
        try {
            const res = await window.workspace.watchPullRequest(targetProjectId, targetSessionId, targetUrl, watch);
            if (res.status === 'pullRequests') onViewChangeRef.current(res.view, targetProjectId, targetSessionId);
        } finally {
            if (currentTargetRef.current.projectId === targetProjectId && currentTargetRef.current.sessionId === targetSessionId) {
                setBusy(false);
            }
        }
    };

    const handleUnlink = async (targetUrl: string) => {
        if (!sessionId) return;
        const targetProjectId = projectId;
        const targetSessionId = sessionId;
        listReqSeqRef.current += 1;
        setBusy(true);
        try {
            const res = await window.workspace.unlinkPullRequest(targetProjectId, targetSessionId, targetUrl);
            const sameTarget = currentTargetRef.current.projectId === targetProjectId && currentTargetRef.current.sessionId === targetSessionId;
            if (res.status === 'pullRequests') {
                onViewChangeRef.current(res.view, targetProjectId, targetSessionId);
                if (sameTarget && selectedUrl === targetUrl) setSelectedUrl(null);
            }
        } finally {
            if (currentTargetRef.current.projectId === targetProjectId && currentTargetRef.current.sessionId === targetSessionId) {
                setBusy(false);
            }
        }
    };

    if (!sessionId) {
        return (
            <div className="desktop-subsessions-empty">
                <GitPullRequest size={26} aria-hidden="true" />
                <p>{labels.prStartThreadFirst}</p>
            </div>
        );
    }

    const links = view?.links ?? [];
    const selectedLink = selectedUrl ? links.find((item) => item.url === selectedUrl) ?? null : null;

    // ── Detail View (inside the same popup) ──────────────────────────────────
    if (selectedLink) {
        const snap = selectedLink.snapshot;
        const failedChecks = snap?.checks.filter((c) => ['failure', 'cancelled', 'action-required'].includes(c.status)).length ?? 0;
        const passedChecks = snap?.checks.filter((c) => c.status === 'success').length ?? 0;

        return (
            <div className="xratu-pr-modal-view">
                <div className="xratu-pr-detail-nav">
                    <button
                        type="button"
                        className="settings-ghost-action"
                        onClick={() => setSelectedUrl(null)}
                    >
                        <BackIcon size={13} aria-hidden="true" />
                        <span>{labels.prBackToList}</span>
                    </button>
                    <div className="xratu-pr-detail-actions">
                        <button
                            type="button"
                            className={`desktop-toggle-pill${selectedLink.watch ? ' active' : ''}`}
                            disabled={busy || (view?.offline && !selectedLink.watch)}
                            onClick={() => void handleWatch(selectedLink.url, !selectedLink.watch)}
                        >
                            {selectedLink.watch ? <Eye size={12} /> : <EyeOff size={12} />}
                            <span>{selectedLink.watch ? labels.prWatchingBtn : labels.prWatchBtn}</span>
                        </button>
                        <button
                            type="button"
                            className="ghost-btn small"
                            aria-label={labels.refresh}
                            title={labels.refresh}
                            disabled={busy || view?.offline}
                            onClick={() => void handleRefresh(selectedLink.url)}
                        >
                            <RefreshCw size={13} className={busy ? 'spinning' : undefined} />
                        </button>
                        <button
                            type="button"
                            className="ghost-btn small"
                            aria-label={labels.prOpenExternal}
                            title={labels.prOpenExternal}
                            onClick={() => void window.workspace.openExternalUrl(selectedLink.url)}
                        >
                            <ExternalLink size={13} />
                        </button>
                        <button
                            type="button"
                            className="ghost-btn small"
                            aria-label={labels.prUnlinkBtn}
                            title={labels.prUnlinkBtn}
                            disabled={busy}
                            onClick={() => void handleUnlink(selectedLink.url)}
                        >
                            <Unlink size={13} />
                        </button>
                    </div>
                </div>

                {error && <p className="desktop-eco-err" role="alert">{error}</p>}
                {selectedLink.error && <p className="desktop-eco-err" role="alert">{selectedLink.error}</p>}

                <div className="xratu-pr-detail-hero">
                    <div className="xratu-pr-detail-meta-top">
                        <span className="desktop-eco-endpoint" dir="ltr">
                            {selectedLink.repository} #{selectedLink.number}
                        </span>
                        {snap && (
                            <span className={`desktop-eco-status ${snap.state === 'merged' ? 'is-connected' : snap.state === 'closed' ? 'is-error' : 'is-disabled'}`}>
                                {t(snap.isDraft && snap.state === 'open' ? 'prDraft' : prStateLabels[snap.state])}
                            </span>
                        )}
                        {snap?.reviewDecision && (
                            <span className="desktop-eco-pill" dir="auto">{formatReviewState(snap.reviewDecision)}</span>
                        )}
                        {snap?.mergeability === 'conflicting' && (
                            <span className="desktop-eco-status is-error">{t('prConflict')}</span>
                        )}
                    </div>
                    <h3 className="xratu-pr-detail-title" dir="auto">{snap?.title ?? selectedLink.url}</h3>
                    {snap && (
                        <div className="xratu-pr-detail-meta-bottom">
                            <span className="desktop-eco-pill" dir="ltr">
                                <GitBranch size={11} aria-hidden="true" /> {snap.headBranch} → {snap.baseBranch}
                            </span>
                            {snap.author?.login && (
                                <span className="desktop-eco-endpoint" dir="ltr">@{snap.author.login}</span>
                            )}
                        </div>
                    )}
                </div>

                <section className="xratu-pr-detail-section">
                    <header className="xratu-pr-detail-sec-head">
                        <span className="desktop-section-title-icon">
                            <CheckCircle2 size={13} aria-hidden="true" />
                            <h4>{labels.prChecksHeading}</h4>
                        </span>
                        {snap && snap.checks.length > 0 && (
                            <span className="desktop-eco-pill">
                                <bdi dir="ltr">{passedChecks}/{snap.checks.length}</bdi>
                                {failedChecks > 0 && <> · {t('prChecksFailedCount').replace('{count}', new Intl.NumberFormat(language).format(failedChecks))}</>}
                            </span>
                        )}
                    </header>
                    {!snap || snap.checks.length === 0 ? (
                        <p className="xratu-settings-row-desc">{labels.prNoChecks}</p>
                    ) : (
                        <ul className="xratu-pr-checks-list">
                            {snap.checks.map((c, idx) => (
                                <li key={`${c.name}-${idx}`} className="xratu-pr-check-row">
                                    <span className={`desktop-ws-bg-dot ${c.status === 'success' ? 'is-done' : c.status === 'pending' ? 'is-running' : 'is-failed'}`} />
                                    <span className="xratu-pr-check-name" dir="auto">{c.name}</span>
                                    <span className="desktop-eco-endpoint">
                                        {t(c.status === 'action-required' ? 'prCheck_actionRequired' : `prCheck_${c.status}`)}
                                    </span>
                                    {c.url && (
                                        <button
                                            type="button"
                                            className="ghost-btn small"
                                            aria-label={c.name}
                                            onClick={() => void window.workspace.openExternalUrl(c.url!)}
                                        >
                                            <ExternalLink size={11} />
                                        </button>
                                    )}
                                </li>
                            ))}
                        </ul>
                    )}
                </section>

                <section className="xratu-pr-detail-section">
                    <header className="xratu-pr-detail-sec-head">
                        <span className="desktop-section-title-icon">
                            <MessageSquare size={13} aria-hidden="true" />
                            <h4>{labels.prCommentsHeading}</h4>
                        </span>
                        {snap && snap.comments.length > 0 && (
                            <span className="desktop-eco-pill" dir="ltr">{snap.comments.length}</span>
                        )}
                    </header>
                    {!snap || snap.comments.length === 0 ? (
                        <p className="xratu-settings-row-desc">{labels.prNoComments}</p>
                    ) : (
                        <ul className="xratu-pr-comments-list">
                            {snap.comments.slice(-15).map((c) => (
                                <li key={c.id} className="xratu-pr-comment-row">
                                    <div className="xratu-pr-comment-head">
                                        <strong dir="ltr">@{c.author?.login ?? 'github'}</strong>
                                        {c.path && <code className="desktop-eco-pill" dir="ltr">{c.path}</code>}
                                    </div>
                                    <p dir="auto">{c.body}</p>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>
            </div>
        );
    }

    // ── List View (inside the popup) ─────────────────────────────────────────
    return (
        <div className="xratu-pr-modal-view">
            <form
                className="desktop-pr-link-bar"
                onSubmit={(e) => {
                    e.preventDefault();
                    void handleLink();
                }}
            >
                <input
                    type="url"
                    dir="ltr"
                    value={url}
                    placeholder={labels.prLinkPlaceholder}
                    aria-label={labels.prLinkPlaceholder}
                    onChange={(e) => setUrl(e.target.value)}
                />
                <button type="submit" className="settings-primary-action" disabled={busy || !url.trim()}>
                    <Plus size={12} /><span>{labels.prLinkBtn}</span>
                </button>
                <button
                    type="button"
                    className="ghost-btn small"
                    aria-label={labels.refresh}
                    title={labels.refresh}
                    disabled={busy || view?.offline}
                    onClick={() => void handleRefresh()}
                >
                    <RefreshCw size={13} className={busy ? 'spinning' : undefined} />
                </button>
            </form>

            {error && <p className="desktop-eco-err" role="alert">{error}</p>}

            {links.length === 0 ? (
                <div className="desktop-subsessions-empty">
                    <GitPullRequest size={26} aria-hidden="true" />
                    <p>{labels.prEmptyHint}</p>
                </div>
            ) : (
                <ul className="xratu-pr-list-rows">
                    {links.map((link) => {
                        const snap = link.snapshot;
                        const failedChecks = snap?.checks.filter((c) => ['failure', 'cancelled', 'action-required'].includes(c.status)).length ?? 0;
                        const passedChecks = snap?.checks.filter((c) => c.status === 'success').length ?? 0;
                        return (
                            <li key={link.url} className="xratu-pr-list-item">
                                <button
                                    type="button"
                                    className="xratu-pr-list-btn"
                                    onClick={() => setSelectedUrl(link.url)}
                                >
                                    <div className="xratu-pr-list-main">
                                        <div className="xratu-pr-list-top">
                                            <span className="desktop-eco-endpoint" dir="ltr">
                                                {link.repository} #{link.number}
                                            </span>
                                            {snap && (
                                                <span className={`desktop-eco-status ${snap.state === 'merged' ? 'is-connected' : snap.state === 'closed' ? 'is-error' : 'is-disabled'}`}>
                                                    {t(snap.isDraft && snap.state === 'open' ? 'prDraft' : prStateLabels[snap.state])}
                                                </span>
                                            )}
                                            {snap?.reviewDecision && (
                                                <span className="desktop-eco-pill" dir="auto">{formatReviewState(snap.reviewDecision)}</span>
                                            )}
                                            {link.watch && (
                                                <span className="xratu-pr-watch-dot" title={labels.prWatchingBtn} aria-label={labels.prWatchingBtn}>
                                                    <Eye size={11} aria-hidden="true" />
                                                </span>
                                            )}
                                        </div>
                                        <strong className="xratu-pr-list-title" dir="auto">{snap?.title ?? link.url}</strong>
                                        {snap && (
                                            <div className="xratu-pr-list-sub">
                                                <span className="desktop-eco-endpoint" dir="ltr">
                                                    <GitBranch size={10} aria-hidden="true" /> {snap.headBranch} → {snap.baseBranch}
                                                </span>
                                                {snap.checks.length > 0 && (
                                                    <span className={`desktop-eco-pill${failedChecks > 0 ? ' is-error' : ''}`} dir="ltr">
                                                        {passedChecks}/{snap.checks.length}
                                                    </span>
                                                )}
                                                {snap.comments.length > 0 && (
                                                    <span className="desktop-eco-pill" dir="ltr">
                                                        <MessageSquare size={10} aria-hidden="true" /> {snap.comments.length}
                                                    </span>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                    <ChevronRight size={14} className={`xratu-pr-list-chev${isRtl ? ' rtl-flip' : ''}`} aria-hidden="true" />
                                </button>
                            </li>
                        );
                    })}
                </ul>
            )}
        </div>
    );
}
