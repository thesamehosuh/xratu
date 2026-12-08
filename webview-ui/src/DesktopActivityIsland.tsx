import { AnimatePresence, m } from 'motion/react';
import {
    ArrowUpRight, Bot, Check, ChevronDown, ChevronLeft, ChevronRight,
    Download, FileDiff, Lock, ShieldAlert, Terminal, Wrench, X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Locale } from '../../desktop/shared/contracts';
import type { PendingAttentionItem } from '../../desktop/shared/thread-contracts';
import type { DesktopDownloadView } from '../../desktop/shared/workflow-contracts';
import { RollingNumber, XRATU_EASE, XRATU_SPRING } from './components/motion/primitives';

export interface DesktopActivityIslandProps {
    language: Locale;
    attention: PendingAttentionItem[];
    activeProjectId?: string;
    activeSessionId?: string;
    modalOpen: boolean;
    downloads: DesktopDownloadView[];
    onOpenThread: (projectId: string, sessionId: string) => void;
    onOpenDownloads: () => void;
    onResolvedNotice?: (message: string, tone: 'success' | 'calm' | 'error') => void;
}

function kindMeta(kind: PendingAttentionItem['kind'], fa: boolean) {
    if (kind === 'command') {
        return { Icon: Terminal, label: fa ? 'اجرای دستور' : 'Run command' };
    }
    if (kind === 'edit') {
        return { Icon: FileDiff, label: fa ? 'ویرایش فایل' : 'Edit file' };
    }
    if (kind === 'secret') {
        return { Icon: Lock, label: fa ? 'ورودی محرمانه' : 'Private input' };
    }
    return { Icon: Wrench, label: fa ? 'اجرای ابزار' : 'Tool action' };
}

/**
 * Cult UI / SmoothUI-inspired cross-thread Dynamic Island docked at top-center.
 * Surfaces pending approvals from any background thread (or while a modal covers
 * the active thread) so the user can Allow once, Deny, or jump straight to the
 * thread without losing their active draft or context.
 */
export function DesktopActivityIsland({
    language,
    attention,
    activeProjectId,
    activeSessionId,
    modalOpen,
    downloads,
    onOpenThread,
    onOpenDownloads,
    onResolvedNotice,
}: DesktopActivityIslandProps) {
    const fa = language === 'fa';
    const [expanded, setExpanded] = useState(true);
    const [index, setIndex] = useState(0);
    const [submittingKey, setSubmittingKey] = useState<string | null>(null);
    const lastSeenIdRef = useRef<string | null>(null);
    const wasModalOpenRef = useRef(modalOpen);

    const backgroundAttention = useMemo(
        () => attention.filter((item) => (
            modalOpen
            || item.sessionId !== activeSessionId
            || item.projectId !== activeProjectId
        )),
        [activeProjectId, activeSessionId, attention, modalOpen],
    );

    const activeDownload = useMemo(
        () => downloads.find((d) => d.status === 'downloading' || d.status === 'queued') ?? null,
        [downloads],
    );

    const current = backgroundAttention.length > 0
        ? backgroundAttention[Math.min(index, backgroundAttention.length - 1)]
        : null;

    const currentKey = current
        ? `${current.projectId}:${current.sessionId}:${current.approvalId ?? current.editId}`
        : null;

    // Auto-expand cleanly when a brand-new cross-thread approval arrives (never steals focus).
    // While a modal covers the workbench, stay compact until clicked, then restore on close.
    useEffect(() => {
        const wasModalOpen = wasModalOpenRef.current;
        wasModalOpenRef.current = modalOpen;
        if (modalOpen) {
            setExpanded(false);
            return;
        }
        if (currentKey && (currentKey !== lastSeenIdRef.current || wasModalOpen)) {
            lastSeenIdRef.current = currentKey;
            setExpanded(true);
        } else if (!currentKey) {
            lastSeenIdRef.current = null;
        }
    }, [currentKey, modalOpen]);

    useEffect(() => {
        if (index >= backgroundAttention.length && backgroundAttention.length > 0) {
            setIndex(backgroundAttention.length - 1);
        }
    }, [backgroundAttention.length, index]);

    const handleDecide = async (item: PendingAttentionItem, approve: boolean) => {
        const key = `${item.projectId}:${item.sessionId}:${item.approvalId ?? item.editId}`;
        if (submittingKey === key) return;
        setSubmittingKey(key);
        try {
            if (item.approvalId) {
                const ids = item.itemIds?.length ? item.itemIds : [item.editId];
                const decisions: Record<string, boolean> = {};
                for (const itemId of ids) decisions[itemId] = approve;
                const reply = await window.workspace.decideApproval({
                    projectId: item.projectId,
                    sessionId: item.sessionId,
                    runId: item.runId,
                    approvalId: item.approvalId,
                    decisions,
                });
                if (reply.status === 'error') {
                    onResolvedNotice?.(
                        fa ? 'درخواست منقضی شده یا دیگر منتظر نیست.' : 'Approval expired or already resolved.',
                        'error',
                    );
                } else {
                    onResolvedNotice?.(
                        approve
                            ? (fa ? `تایید شد: ${item.projectName}` : `Allowed in ${item.projectName}`)
                            : (fa ? `رد شد: ${item.projectName}` : `Denied in ${item.projectName}`),
                        approve ? 'success' : 'calm',
                    );
                }
            } else {
                const reply = await window.workspace.decideEdit({
                    projectId: item.projectId,
                    sessionId: item.sessionId,
                    runId: item.runId,
                    editId: item.editId,
                    approve,
                });
                if (reply.status === 'error') {
                    onResolvedNotice?.(
                        fa ? 'درخواست دیگر فعال نیست.' : 'Request is no longer pending.',
                        'error',
                    );
                } else {
                    onResolvedNotice?.(
                        approve
                            ? (fa ? `تایید شد: ${item.projectName}` : `Allowed in ${item.projectName}`)
                            : (fa ? `رد شد: ${item.projectName}` : `Denied in ${item.projectName}`),
                        approve ? 'success' : 'calm',
                    );
                }
            }
        } catch {
            onResolvedNotice?.(
                fa ? 'ارسال تصمیم ناموفق بود.' : 'Could not send decision.',
                'error',
            );
        } finally {
            setSubmittingKey(null);
        }
    };

    const mode = modalOpen ? 'hidden' : current ? 'approval' : activeDownload ? 'download' : 'hidden';

    return (
        <div className="desktop-island-anchor">
        <AnimatePresence>
            {mode !== 'hidden' && (
                <m.aside
                    key="desktop-activity-island"
                    className={`desktop-island-root${mode === 'approval' ? ' is-attention' : ''}${expanded && mode === 'approval' ? ' is-expanded' : ''}`}
                    aria-label={fa ? 'فعالیت زنده گفتگوها' : 'Live thread activity'}
                    aria-live="polite"
                    layout
                    initial={{ opacity: 0, y: -12, scale: 0.95 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: -10, scale: 0.95, pointerEvents: 'none' }}
                    transition={XRATU_SPRING}
                >
                    {current ? (() => {
                        const { Icon, label } = kindMeta(current.kind, fa);
                        const busy = submittingKey === currentKey;
                        const batchCount = current.count ?? 1;
                        const canQuickApprove = batchCount === 1
                            && current.kind !== 'secret'
                            && current.targetComplete === true
                            && (!current.approvalId || current.itemIds?.length === 1);
                        const threadLabel = current.threadTitle.trim() || (fa ? 'گفتگو' : 'Thread');
                        return (
                            <div className="desktop-island-shell">
                                <div className="desktop-island-head">
                                    <button
                                        type="button"
                                        className="desktop-island-summary"
                                        aria-expanded={expanded}
                                        onClick={() => setExpanded((prev) => !prev)}
                                    >
                                        <span className="desktop-activity-island-dot" aria-hidden="true" />
                                        <ShieldAlert size={13} className="desktop-island-accent-ico" aria-hidden="true" />
                                        <span className="desktop-island-origin" dir="auto">
                                            <strong>{current.projectName}</strong>
                                            <span className="desktop-island-sep" aria-hidden="true">/</span>
                                            <span>{threadLabel}</span>
                                        </span>
                                        {current.subagent && (
                                            <span className="desktop-island-chip" title={current.subagent.description || current.subagent.profile}>
                                                <Bot size={11} aria-hidden="true" />
                                                <span>{current.subagent.profile}</span>
                                            </span>
                                        )}
                                        <ChevronDown
                                            size={13}
                                            className={`desktop-island-chev${expanded ? ' is-open' : ''}`}
                                            aria-hidden="true"
                                        />
                                    </button>
                                    {backgroundAttention.length > 1 && (
                                        <div className="desktop-island-pager" dir="ltr">
                                            <button
                                                type="button"
                                                className="desktop-island-icon-btn"
                                                aria-label={fa ? 'قبلی' : 'Previous'}
                                                onClick={() => setIndex((i) => (i - 1 + backgroundAttention.length) % backgroundAttention.length)}
                                            >
                                                <ChevronLeft size={12} />
                                            </button>
                                            <span>{index + 1}/{backgroundAttention.length}</span>
                                            <button
                                                type="button"
                                                className="desktop-island-icon-btn"
                                                aria-label={fa ? 'بعدی' : 'Next'}
                                                onClick={() => setIndex((i) => (i + 1) % backgroundAttention.length)}
                                            >
                                                <ChevronRight size={12} />
                                            </button>
                                        </div>
                                    )}
                                </div>

                                <AnimatePresence initial={false}>
                                    {expanded && (
                                        <m.div
                                            key="island-detail"
                                            className="desktop-island-body"
                                            initial={{ height: 0, opacity: 0 }}
                                            animate={{ height: 'auto', opacity: 1 }}
                                            exit={{ height: 0, opacity: 0, pointerEvents: 'none' }}
                                            transition={{ duration: 0.2, ease: XRATU_EASE }}
                                            style={{ overflow: 'hidden' }}
                                        >
                                            <m.div
                                                key={currentKey ?? 'item'}
                                                initial={{ opacity: 0, y: 3 }}
                                                animate={{ opacity: 1, y: 0 }}
                                                transition={{ duration: 0.14, ease: XRATU_EASE }}
                                            >
                                                <div className="desktop-island-target">
                                                    <span className="desktop-island-kind">
                                                        <Icon size={12} aria-hidden="true" />
                                                        <span>{label}</span>
                                                        {batchCount > 1 && (
                                                            <span className="desktop-island-count" dir="ltr">×{batchCount}</span>
                                                        )}
                                                    </span>
                                                    <code className={`desktop-island-code${canQuickApprove ? ' is-full' : ''}`} dir={current.kind === 'secret' ? 'auto' : 'ltr'} title={current.file}>
                                                        {current.kind === 'command' ? `$ ${current.file}` : current.file}
                                                    </code>
                                                </div>
                                                <div className="desktop-island-actions">
                                                    {canQuickApprove && (
                                                        <button
                                                            type="button"
                                                            className="desktop-island-btn is-allow"
                                                            disabled={busy}
                                                            onClick={() => void handleDecide(current, true)}
                                                        >
                                                            <Check size={12} aria-hidden="true" />
                                                            <span>{fa ? 'تایید همین بار' : 'Allow once'}</span>
                                                        </button>
                                                    )}
                                                    {canQuickApprove && (
                                                        <button
                                                            type="button"
                                                            className="desktop-island-btn is-deny"
                                                            disabled={busy}
                                                            onClick={() => void handleDecide(current, false)}
                                                        >
                                                            <X size={12} aria-hidden="true" />
                                                            <span>{fa ? 'رد' : 'Deny'}</span>
                                                        </button>
                                                    )}
                                                    <button
                                                        type="button"
                                                        className="desktop-island-btn is-open"
                                                        onClick={() => onOpenThread(current.projectId, current.sessionId)}
                                                    >
                                                        <span>{fa ? 'باز کردن' : 'Open'}</span>
                                                        <ArrowUpRight size={12} aria-hidden="true" />
                                                    </button>
                                                </div>
                                            </m.div>
                                        </m.div>
                                    )}
                                </AnimatePresence>
                            </div>
                        );
                    })() : activeDownload ? (
                        <button
                            type="button"
                            className="desktop-island-download"
                            onClick={onOpenDownloads}
                        >
                            <span className="desktop-activity-island-dot" aria-hidden="true" />
                            <Download size={13} aria-hidden="true" />
                            <span className="desktop-island-dl-name" dir="ltr">
                                {activeDownload.path.split(/[\\/]/).pop() || activeDownload.path}
                            </span>
                            {typeof activeDownload.total === 'number' && activeDownload.total > 0 && (
                                <span className="desktop-island-dl-pct" dir="ltr">
                                    <RollingNumber
                                        value={Math.min(100, Math.round((activeDownload.received / activeDownload.total) * 100))}
                                        suffix="%"
                                    />
                                </span>
                            )}
                        </button>
                    ) : null}
                </m.aside>
            )}
        </AnimatePresence>
        </div>
    );
}
