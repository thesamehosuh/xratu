import {
    AlertTriangle, ArrowDown, ArrowUpCircle, Check, ExternalLink,
    Pause, Play, RefreshCw, RotateCcw, RotateCw, ShieldCheck, Wifi,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Locale } from '../../../desktop/shared/contracts';
import { strings } from '../../../desktop/shared/strings';
import type { AppUpdateState } from '../../../desktop/shared/updater-contracts';
import { XRATU_APP_VERSION, XRATU_RELEASES_URL } from '../../../desktop/shared/version';
import { renderDesktopMarkdown } from '../desktopMarkdown';
import { TranscriptLinks } from '../transcriptLinks';
import { RenderedMarkdown } from './RenderedMarkdown';

const RING_RADIUS = 14;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const HOVER_POPOVER_DELAY_MS = 500;
const HOVER_POPOVER_CLOSE_MS = 180;

function formatBytes(bytes: number): string {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${bytes} B`;
}

function formatSpeed(bytesPerSecond: number | undefined): string {
    if (!bytesPerSecond || bytesPerSecond <= 0) return '';
    return `${formatBytes(bytesPerSecond)}/s`;
}

function interpolate(template: string, vars: Record<string, string>): string {
    return template.replace(/\{(\w+)\}/g, (_, key: string) => vars[key] ?? '');
}

export function extractChangelogSummary(notes: string | undefined): string {
    if (!notes) return '';
    // Match T3 Code's convention: summary leads, raw commit list folds under <details>.
    const detailsIdx = notes.search(/<details\b/i);
    return (detailsIdx >= 0 ? notes.slice(0, detailsIdx) : notes).trim();
}

export interface UpdateReleaseNoteView {
    version: string;
    tag: string;
    releaseUrl: string;
    summary: string;
}

/**
 * List every release the user skipped (newest first, down to the oldest missed version).
 * Falls back to the single manifest notes for feeds that predate release-history.json.
 */
function stripSummaryVersionHeading(summary: string, version: string): string {
    if (!version) return summary;
    const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`^\\*\\*v?${escaped}\\*\\*\\s*(?:·\\s*)?`);
    return summary.replace(pattern, '').trim();
}

function toReleaseNoteView(entry: {
    version: string;
    tag: string;
    releaseUrl: string;
    notes: string;
}): UpdateReleaseNoteView {
    const summary = extractChangelogSummary(entry.notes);
    return {
        version: entry.version,
        tag: entry.tag,
        releaseUrl: entry.releaseUrl,
        summary: stripSummaryVersionHeading(summary, entry.version),
    };
}

export function collectReleaseNotes(state: AppUpdateState): UpdateReleaseNoteView[] {
    const entries = (state.releaseNotes ?? [])
        .map(toReleaseNoteView)
        .filter((entry) => entry.summary.length > 0);
    if (entries.length > 0) return entries;
    const summary = extractChangelogSummary(state.notes);
    if (!summary) return [];
    const fallback = toReleaseNoteView({
        version: state.latestVersion ?? '',
        tag: state.tag ?? '',
        releaseUrl: state.releaseUrl ?? '',
        notes: state.notes ?? '',
    });
    return fallback.summary ? [fallback] : [];
}

export function formatUpdatePercent(state: AppUpdateState): number | null {
    if (!state.totalBytes || state.totalBytes <= 0) return null;
    return Math.min(100, Math.max(0, Math.round((state.downloadedBytes / state.totalBytes) * 100)));
}

export function shouldShowUpdatePopover(state: AppUpdateState): boolean {
    return state.phase === 'available'
        || state.phase === 'downloading'
        || state.phase === 'paused'
        || state.phase === 'verifying'
        || state.phase === 'ready'
        || state.phase === 'error';
}

export function updateButtonTooltip(state: AppUpdateState, language: Locale): string {
    const labels = strings[language];
    const localeTag = language === 'fa' ? 'fa-IR' : 'en';
    const ver = state.tag || (state.latestVersion ? `v${state.latestVersion}` : '');
    const pct = formatUpdatePercent(state);
    const pctStr = pct !== null ? pct.toLocaleString(localeTag) : '';

    switch (state.phase) {
        case 'checking':
            return labels.updatesStatusChecking;
        case 'available':
            if (state.errorCode === 'noPlatformAsset') return labels.updatesNoAssetError;
            return ver ? interpolate(labels.updatesTooltipUpdateTo, { version: ver }) : labels.updatesDownloadBtn;
        case 'downloading':
            if (state.retryAttempt && state.retryAttempt > 0 && state.maxRetries && ver && pctStr) {
                return interpolate(labels.updatesTooltipRetrying, {
                    version: ver,
                    pct: pctStr,
                    attempt: state.retryAttempt.toLocaleString(localeTag),
                    max: state.maxRetries.toLocaleString(localeTag),
                });
            }
            if (ver && pctStr) {
                return interpolate(labels.updatesTooltipDownloading, { version: ver, pct: pctStr });
            }
            return labels.updatesStatusDownloading;
        case 'paused':
            if (ver && pctStr) {
                return interpolate(labels.updatesTooltipPaused, { version: ver, pct: pctStr });
            }
            return labels.updatesTooltipPausedNoPct;
        case 'verifying':
            return labels.updatesStatusVerifying;
        case 'ready':
            if (state.canAutoInstall) {
                return ver ? interpolate(labels.updatesTooltipRestartTo, { version: ver }) : labels.updatesInstallRestartBtn;
            }
            return ver ? interpolate(labels.updatesTooltipInstallVersion, { version: ver }) : labels.updatesOpenInstallerBtn;
        case 'installing':
            return labels.updatesStatusInstalling;
        case 'error':
            if (state.errorCode === 'offline') return labels.updatesOfflineError;
            if (state.errorCode === 'checksumMismatch') return labels.updatesChecksumError;
            if (state.downloadedBytes > 0 && pctStr) {
                return interpolate(labels.updatesTooltipInterrupted, { pct: pctStr });
            }
            return state.error || labels.updatesCheckBtn;
        case 'up-to-date':
            return labels.updatesStatusUpToDate;
        default:
            return labels.updatesCheckBtn;
    }
}

export function AppUpdateButton({
    language,
    state,
    onAction,
    onDiscard,
    onOpenNetworkSettings,
}: {
    language: Locale;
    state: AppUpdateState;
    onAction: () => void;
    onDiscard?: () => void;
    onOpenNetworkSettings?: () => void;
}) {
    const labels = strings[language];
    const isRtl = language === 'fa';
    const buttonRef = useRef<HTMLButtonElement>(null);
    const popoverRef = useRef<HTMLDivElement>(null);
    const openTimerRef = useRef<number | null>(null);
    const closeTimerRef = useRef<number | null>(null);
    const prevPhaseRef = useRef<AppUpdateState['phase']>(state.phase);

    const [hovered, setHovered] = useState(false);
    const [popoverOpen, setPopoverOpen] = useState(false);
    const [justUpToDate, setJustUpToDate] = useState(false);
    const [popoverPos, setPopoverPos] = useState<{ top: number; left: number; side: 'right' | 'left' } | null>(null);

    // Briefly show a subtle check icon when a check settles to up-to-date.
    useEffect(() => {
        const prev = prevPhaseRef.current;
        prevPhaseRef.current = state.phase;
        if (prev === 'checking' && state.phase === 'up-to-date') {
            setJustUpToDate(true);
            const t = window.setTimeout(() => setJustUpToDate(false), 2400);
            return () => window.clearTimeout(t);
        }
        if (state.phase !== 'up-to-date') {
            setJustUpToDate(false);
        }
        return undefined;
    }, [state.phase]);

    const clearTimers = useCallback(() => {
        if (openTimerRef.current !== null) {
            window.clearTimeout(openTimerRef.current);
            openTimerRef.current = null;
        }
        if (closeTimerRef.current !== null) {
            window.clearTimeout(closeTimerRef.current);
            closeTimerRef.current = null;
        }
    }, []);

    useEffect(() => clearTimers, [clearTimers]);

    const hasChangelogCard = shouldShowUpdatePopover(state);

    useEffect(() => {
        if (!hasChangelogCard) {
            clearTimers();
            setPopoverOpen(false);
        }
    }, [clearTimers, hasChangelogCard]);

    const computePopoverPosition = useCallback(() => {
        const rect = buttonRef.current?.getBoundingClientRect();
        if (!rect) return null;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const cardWidth = Math.min(340, Math.max(240, vw - 24));
        const gap = 10;
        const margin = 12;

        // Place beside the sidebar rail button (to the right in LTR, to the left in RTL).
        const preferLeft = isRtl;
        let left = preferLeft ? rect.left - cardWidth - gap : rect.right + gap;
        let side: 'right' | 'left' = preferLeft ? 'left' : 'right';
        if (left + cardWidth > vw - margin) {
            left = Math.max(margin, rect.left - cardWidth - gap);
            side = 'left';
        }
        if (left < margin) {
            left = Math.min(vw - cardWidth - margin, rect.right + gap);
            side = 'right';
        }
        // Align bottom edge near the bottom of the button (clamped within viewport).
        const approxHeight = popoverRef.current?.offsetHeight || 220;
        const bottomAlignedTop = rect.bottom - approxHeight;
        const top = Math.max(margin, Math.min(vh - approxHeight - margin, bottomAlignedTop));
        return { top: Math.round(top), left: Math.round(Math.max(margin, left)), side };
    }, [isRtl]);

    useLayoutEffect(() => {
        if (!popoverOpen) return;
        setPopoverPos(computePopoverPosition());
    }, [computePopoverPosition, popoverOpen, state.notes, state.releaseNotes, state.phase]);

    useEffect(() => {
        if (!popoverOpen) return;
        const onResize = () => setPopoverPos(computePopoverPosition());
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setPopoverOpen(false);
        };
        window.addEventListener('resize', onResize);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            window.removeEventListener('resize', onResize);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [computePopoverPosition, popoverOpen]);

    const scheduleOpen = useCallback(() => {
        if (!hasChangelogCard) return;
        if (closeTimerRef.current !== null) {
            window.clearTimeout(closeTimerRef.current);
            closeTimerRef.current = null;
        }
        if (popoverOpen) return;
        if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
        openTimerRef.current = window.setTimeout(() => {
            openTimerRef.current = null;
            setPopoverPos(computePopoverPosition());
            setPopoverOpen(true);
        }, HOVER_POPOVER_DELAY_MS);
    }, [computePopoverPosition, hasChangelogCard, popoverOpen]);

    const scheduleClose = useCallback(() => {
        if (openTimerRef.current !== null) {
            window.clearTimeout(openTimerRef.current);
            openTimerRef.current = null;
        }
        if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = window.setTimeout(() => {
            closeTimerRef.current = null;
            setPopoverOpen(false);
        }, HOVER_POPOVER_CLOSE_MS);
    }, []);

    const pct = formatUpdatePercent(state);
    const hasPartialProgress = state.downloadedBytes > 0 && pct !== null;
    const hasDeterminateProgress = (
        state.phase === 'downloading'
        || state.phase === 'paused'
        || (state.phase === 'error' && hasPartialProgress)
    ) && pct !== null;
    const showRing = state.phase === 'checking'
        || state.phase === 'downloading'
        || state.phase === 'paused'
        || state.phase === 'verifying'
        || state.phase === 'ready'
        || state.phase === 'installing'
        || (state.phase === 'error' && hasPartialProgress);
    const isIndeterminateRing = state.phase === 'checking'
        || state.phase === 'verifying'
        || state.phase === 'installing'
        || (state.phase === 'downloading' && pct === null);
    const ringOffset = state.phase === 'ready'
        ? 0
        : hasDeterminateProgress
            ? RING_CIRCUMFERENCE * (1 - pct / 100)
            : RING_CIRCUMFERENCE * 0.72;

    const iconKey = state.phase === 'downloading'
        ? (hovered ? 'pause' : 'downloading')
        : state.phase === 'paused'
            ? 'paused'
            : state.phase === 'error' && hasPartialProgress
                ? 'resume-error'
                : state.phase === 'up-to-date' && justUpToDate
                    ? 'checked'
                    : state.phase;

    const tooltip = updateButtonTooltip(state, language);
    const versionBadge = state.tag || (state.latestVersion ? `v${state.latestVersion}` : '');
    const currentVersion = state.currentVersion || XRATU_APP_VERSION;
    const showNextVersion = Boolean(versionBadge && state.latestVersion && state.latestVersion !== currentVersion);

    const changelogEntries = useMemo(() => (
        collectReleaseNotes(state).map((entry) => ({
            ...entry,
            html: renderDesktopMarkdown(entry.summary, labels.copy, language),
        }))
    ), [labels.copy, language, state]);

    const transcriptLinksValue = useMemo(() => ({
        onOpenExternal: (url: string) => {
            void window.workspace.openExternalUrl(url);
        },
    }), []);

    const statusLine = (() => {
        const localeTag = isRtl ? 'fa-IR' : 'en';
        switch (state.phase) {
            case 'checking':
                return labels.updatesStatusChecking;
            case 'available':
                return state.errorCode === 'noPlatformAsset' ? labels.updatesNoAssetError : labels.updatesStatusAvailable;
            case 'downloading':
                if (state.retryAttempt && state.retryAttempt > 0 && state.maxRetries) {
                    return interpolate(labels.updatesStatusRetrying, {
                        attempt: state.retryAttempt.toLocaleString(localeTag),
                        max: state.maxRetries.toLocaleString(localeTag),
                    });
                }
                return pct !== null
                    ? `${labels.updatesStatusDownloading} ${pct.toLocaleString(localeTag)}%`
                    : labels.updatesStatusDownloading;
            case 'paused':
                return pct !== null
                    ? `${labels.updatesStatusPaused} (${pct.toLocaleString(localeTag)}%)`
                    : labels.updatesStatusPaused;
            case 'verifying':
                return labels.updatesStatusVerifying;
            case 'ready':
                return labels.updatesStatusReady;
            case 'installing':
                return labels.updatesStatusInstalling;
            case 'error':
                if (state.errorCode === 'offline') return labels.updatesOfflineError;
                if (state.errorCode === 'checksumMismatch') return labels.updatesChecksumError;
                return state.error || labels.updatesStatusIdle;
            default:
                return labels.updatesStatusUpToDate;
        }
    })();

    const speedLabel = state.phase === 'downloading' ? formatSpeed(state.bytesPerSecond) : '';
    const canDiscardPartial = Boolean(
        onDiscard
        && (state.phase === 'paused' || (state.phase === 'error' && state.downloadedBytes > 0)),
    );

    const portalHost = typeof document !== 'undefined'
        ? (buttonRef.current?.closest('.desktop-app') ?? document.body)
        : null;

    const buttonPhaseClass = state.phase === 'checking'
        ? ' is-checking'
        : state.phase === 'available'
            ? ' is-available has-badge'
            : state.phase === 'downloading' || state.phase === 'verifying'
                ? ' is-downloading'
                : state.phase === 'paused'
                    ? ' is-paused has-badge'
                    : state.phase === 'ready'
                        ? ' is-ready has-badge'
                        : state.phase === 'installing'
                            ? ' is-installing'
                            : state.phase === 'error'
                                ? ' is-error has-badge'
                                : justUpToDate
                                    ? ' is-up-to-date'
                                    : '';

    return (
        <>
            <button
                ref={buttonRef}
                type="button"
                className={`xratu-sidebar-rail-btn xratu-update-rail-btn${buttonPhaseClass}`}
                aria-label={tooltip}
                aria-busy={state.phase === 'checking' || state.phase === 'downloading' || state.phase === 'verifying' || state.phase === 'installing'}
                aria-haspopup={hasChangelogCard ? 'dialog' : undefined}
                aria-expanded={hasChangelogCard ? popoverOpen : undefined}
                data-tooltip={popoverOpen ? undefined : tooltip}
                data-update-phase={state.phase}
                disabled={state.phase === 'checking' || state.phase === 'verifying' || state.phase === 'installing'}
                onMouseEnter={() => {
                    setHovered(true);
                    scheduleOpen();
                }}
                onMouseLeave={() => {
                    setHovered(false);
                    scheduleClose();
                }}
                onFocus={scheduleOpen}
                onBlur={(event) => {
                    const nextTarget = event.relatedTarget as Node | null;
                    if (nextTarget && popoverRef.current?.contains(nextTarget)) return;
                    scheduleClose();
                }}
                onClick={() => {
                    clearTimers();
                    setPopoverOpen(false);
                    onAction();
                }}
            >
                {showRing && (
                    <svg
                        className={`xratu-update-ring${isIndeterminateRing ? ' is-indeterminate' : ''}${state.phase === 'ready' ? ' is-ready' : ''}${state.phase === 'paused' ? ' is-paused' : ''}${state.phase === 'error' ? ' is-error' : ''}`}
                        viewBox="0 0 32 32"
                        aria-hidden="true"
                    >
                        <circle
                            className="xratu-update-ring-track"
                            cx="16"
                            cy="16"
                            r={RING_RADIUS}
                        />
                        <circle
                            className="xratu-update-ring-arc"
                            cx="16"
                            cy="16"
                            r={RING_RADIUS}
                            strokeDasharray={RING_CIRCUMFERENCE}
                            strokeDashoffset={ringOffset}
                        />
                    </svg>
                )}

                <span className="xratu-update-icon-stage" aria-hidden="true">
                    <AnimatePresence mode="wait" initial={false}>
                        <motion.span
                            key={iconKey}
                            className="xratu-update-icon-motion"
                            initial={{ opacity: 0, scale: 0.72 }}
                            animate={{ opacity: 1, scale: 1 }}
                            exit={{ opacity: 0, scale: 0.72 }}
                            transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                        >
                            {state.phase === 'checking' ? (
                                <RefreshCw size={15} className="xratu-update-spin" />
                            ) : state.phase === 'available' ? (
                                <ArrowUpCircle size={15} className="xratu-update-nudge" />
                            ) : state.phase === 'downloading' ? (
                                hovered ? <Pause size={13} /> : <ArrowDown size={13} className="xratu-update-download-pulse" />
                            ) : state.phase === 'paused' || (state.phase === 'error' && hasPartialProgress) ? (
                                <Play size={12} />
                            ) : state.phase === 'verifying' ? (
                                <ShieldCheck size={14} className="xratu-update-verify-pulse" />
                            ) : state.phase === 'ready' ? (
                                <RotateCw size={14} className="xratu-update-ready-icon" />
                            ) : state.phase === 'installing' ? (
                                <RotateCw size={14} className="xratu-update-spin" />
                            ) : justUpToDate ? (
                                <Check size={15} />
                            ) : (
                                <RefreshCw size={15} />
                            )}
                        </motion.span>
                    </AnimatePresence>
                </span>

                {(state.phase === 'available' || state.phase === 'error') && (
                    <span
                        className={`desktop-footer-dot ${state.phase === 'error' ? 'is-error' : 'is-accent'}`}
                        aria-hidden="true"
                    />
                )}
            </button>

            {portalHost && createPortal(
                <AnimatePresence>
                    {popoverOpen && hasChangelogCard && popoverPos && (
                        <motion.div
                            ref={popoverRef}
                            role="dialog"
                            aria-label={labels.updatesReleaseNotes}
                            className="xratu-update-popover"
                            dir={isRtl ? 'rtl' : 'ltr'}
                            style={{ top: `${popoverPos.top}px`, left: `${popoverPos.left}px` }}
                            initial={{ opacity: 0, scale: 0.96, x: popoverPos.side === 'right' ? -6 : 6 }}
                            animate={{ opacity: 1, scale: 1, x: 0 }}
                            exit={{ opacity: 0, scale: 0.96, x: popoverPos.side === 'right' ? -4 : 4 }}
                            transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                            onMouseEnter={() => {
                                if (closeTimerRef.current !== null) {
                                    window.clearTimeout(closeTimerRef.current);
                                    closeTimerRef.current = null;
                                }
                            }}
                            onMouseLeave={scheduleClose}
                            onFocus={() => {
                                if (closeTimerRef.current !== null) {
                                    window.clearTimeout(closeTimerRef.current);
                                    closeTimerRef.current = null;
                                }
                            }}
                            onBlur={(event) => {
                                const nextTarget = event.relatedTarget as Node | null;
                                if (nextTarget && (popoverRef.current?.contains(nextTarget) || buttonRef.current?.contains(nextTarget))) {
                                    return;
                                }
                                scheduleClose();
                            }}
                        >
                            <div className="xratu-update-popover-head">
                                <div className="xratu-update-popover-versions" dir="ltr">
                                    <span className="xratu-update-popover-current">v{currentVersion}</span>
                                    {showNextVersion && (
                                        <>
                                            <span className="xratu-update-popover-arrow" aria-hidden="true">→</span>
                                            <span className="xratu-update-popover-next">{versionBadge}</span>
                                        </>
                                    )}
                                </div>
                                {state.verified && state.phase === 'ready' && (
                                    <span className="xratu-update-popover-verified">
                                        <ShieldCheck size={11} aria-hidden="true" />
                                        <span>SHA-256</span>
                                    </span>
                                )}
                            </div>

                            <div className={`xratu-update-popover-status${state.phase === 'error' ? ' is-error' : ''}`}>
                                {state.phase === 'error' && <AlertTriangle size={12} aria-hidden="true" />}
                                <span>{statusLine}</span>
                            </div>

                            {(state.phase === 'downloading' || state.phase === 'paused' || state.phase === 'verifying' || (state.phase === 'error' && state.downloadedBytes > 0)) && (
                                <div className="xratu-update-popover-progress" dir="ltr">
                                    <div className="xratu-update-popover-bar">
                                        <div
                                            className={`xratu-update-popover-bar-fill${state.phase === 'paused' ? ' is-paused' : ''}${state.phase === 'error' ? ' is-error' : ''}`}
                                            style={{ inlineSize: `${state.phase === 'verifying' ? 100 : (pct ?? 35)}%` }}
                                        />
                                    </div>
                                    <div className="xratu-update-popover-bytes">
                                        <span>{state.assetFilename ?? ''}</span>
                                        <span>
                                            {formatBytes(state.downloadedBytes)}
                                            {state.totalBytes ? ` / ${formatBytes(state.totalBytes)}` : ''}
                                            {speedLabel ? ` · ${speedLabel}` : ''}
                                        </span>
                                    </div>
                                </div>
                            )}

                            <div className="xratu-update-changelog-scroll" tabIndex={0}>
                                {changelogEntries.length > 0 ? (
                                    <TranscriptLinks.Provider value={transcriptLinksValue}>
                                        {changelogEntries.map((entry, index) => (
                                            <section
                                                key={`${entry.version || entry.tag || 'release'}-${index}`}
                                                className="xratu-update-release"
                                            >
                                                {(entry.tag || entry.version) && (
                                                    <div className="xratu-update-release-head">
                                                        <span className="xratu-update-release-version" dir="ltr">
                                                            {entry.tag || `v${entry.version}`}
                                                        </span>
                                                    </div>
                                                )}
                                                <RenderedMarkdown
                                                    html={entry.html}
                                                    className="xratu-update-changelog-md"
                                                    direction="auto"
                                                />
                                            </section>
                                        ))}
                                    </TranscriptLinks.Provider>
                                ) : (
                                    <p className="xratu-update-changelog-empty">{labels.updatesChangelogEmpty}</p>
                                )}
                            </div>

                            <div className="xratu-update-popover-foot">
                                <button
                                    type="button"
                                    className="ghost-btn small"
                                    onClick={() => {
                                        setPopoverOpen(false);
                                        void window.workspace.openExternalUrl(state.releaseUrl || XRATU_RELEASES_URL);
                                    }}
                                >
                                    <ExternalLink size={12} aria-hidden="true" />
                                    <span>{labels.updatesOpenReleaseBtn}</span>
                                </button>
                                {canDiscardPartial && onDiscard && (
                                    <button
                                        type="button"
                                        className="ghost-btn small"
                                        onClick={() => {
                                            setPopoverOpen(false);
                                            onDiscard();
                                        }}
                                    >
                                        <RotateCcw size={12} aria-hidden="true" />
                                        <span>{labels.updatesDiscardBtn}</span>
                                    </button>
                                )}
                                {(state.phase === 'error' || state.phase === 'paused' || state.errorCode === 'offline') && onOpenNetworkSettings && (
                                    <button
                                        type="button"
                                        className="ghost-btn small"
                                        onClick={() => {
                                            setPopoverOpen(false);
                                            onOpenNetworkSettings();
                                        }}
                                    >
                                        <Wifi size={12} aria-hidden="true" />
                                        <span>{labels.updatesNetworkSettingsBtn}</span>
                                    </button>
                                )}
                            </div>
                        </motion.div>
                    )}
                </AnimatePresence>,
                portalHost,
            )}
        </>
    );
}

export function AppUpdateInlineAction({
    language,
    state,
    onAction,
}: {
    language: Locale;
    state: AppUpdateState;
    onAction: () => void;
}) {
    const labels = strings[language];
    const pct = formatUpdatePercent(state);
    const ver = state.tag || (state.latestVersion ? `v${state.latestVersion}` : '');

    const hasPartialError = state.phase === 'error' && state.downloadedBytes > 0 && state.errorCode !== 'offline';
    const label = (() => {
        switch (state.phase) {
            case 'checking':
                return labels.updatesStatusChecking;
            case 'available':
                return ver ? interpolate(labels.updatesTooltipUpdateTo, { version: ver }) : labels.updatesDownloadBtn;
            case 'downloading':
                if (state.retryAttempt && state.retryAttempt > 0 && state.maxRetries) {
                    return interpolate(labels.updatesStatusRetrying, {
                        attempt: String(state.retryAttempt),
                        max: String(state.maxRetries),
                    });
                }
                return pct !== null ? `${labels.updatesStatusDownloading} (${pct}%)` : labels.updatesStatusDownloading;
            case 'paused':
                return pct !== null ? `${labels.updatesResumeBtn} (${pct}%)` : labels.updatesResumeBtn;
            case 'verifying':
                return labels.updatesStatusVerifying;
            case 'ready':
                return state.canAutoInstall ? labels.updatesInstallRestartBtn : labels.updatesOpenInstallerBtn;
            case 'installing':
                return labels.updatesStatusInstalling;
            case 'error':
                if (hasPartialError) {
                    return pct !== null ? `${labels.updatesResumeBtn} (${pct}%)` : labels.updatesResumeBtn;
                }
                return labels.updatesCheckBtn;
            default:
                return labels.updatesCheckBtn;
        }
    })();

    const isAccent = state.phase === 'available' || state.phase === 'paused' || state.phase === 'ready' || hasPartialError;
    const isSpinning = state.phase === 'checking' || state.phase === 'verifying' || state.phase === 'installing';

    return (
        <button
            type="button"
            className={isAccent ? 'primary-btn small' : 'settings-ghost-action'}
            disabled={isSpinning}
            onClick={onAction}
        >
            {state.phase === 'checking' ? (
                <RefreshCw size={13} className="xratu-update-spin" aria-hidden="true" />
            ) : state.phase === 'available' ? (
                <ArrowUpCircle size={13} aria-hidden="true" />
            ) : state.phase === 'downloading' ? (
                <Pause size={13} aria-hidden="true" />
            ) : state.phase === 'paused' || hasPartialError ? (
                <Play size={13} aria-hidden="true" />
            ) : state.phase === 'verifying' ? (
                <ShieldCheck size={13} aria-hidden="true" />
            ) : state.phase === 'ready' || state.phase === 'installing' ? (
                <RotateCw size={13} className={state.phase === 'installing' ? 'xratu-update-spin' : undefined} aria-hidden="true" />
            ) : (
                <RefreshCw size={13} aria-hidden="true" />
            )}
            <span>{label}</span>
        </button>
    );
}
