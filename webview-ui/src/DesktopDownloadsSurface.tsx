import { Check, ChevronDown, ChevronUp, Download, FileDown, Globe, Play, Plus, RefreshCw, ShieldCheck, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Locale } from '../../desktop/shared/contracts';
import { applyProxyModeRouteFallback, type BuiltInProxyStatus, type ProxyRouteSpec } from '../../desktop/shared/network';
import type { DesktopDownloadView } from '../../desktop/shared/workflow-contracts';
import { strings } from '../../desktop/shared/strings';
import { formatProxyRouteLabel, ProxyRoutePicker } from './components/ProxyRoutePicker';
import { t } from './i18n';

export const downloadStatus = {
    queued: 'downloadQueued',
    downloading: 'downloadDownloading',
    retrying: 'downloadRetrying',
    verifying: 'downloadVerifying',
    paused: 'downloadPaused',
    interrupted: 'downloadInterrupted',
    completed: 'downloadCompleted',
    failed: 'downloadFailed',
    cancelled: 'downloadCancelled',
} as const satisfies Record<DesktopDownloadView['status'], Parameters<typeof t>[0]>;

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function DesktopDownloadsSurface({
    projectId,
    downloads,
    focusedDownload,
    embedded = false,
    proxyStatus,
    language,
    onDownloadsChange,
}: {
    projectId?: string;
    downloads: DesktopDownloadView[];
    focusedDownload?: string;
    embedded?: boolean;
    proxyStatus?: BuiltInProxyStatus | null;
    language: Locale;
    onDownloadsChange: (next: DesktopDownloadView[]) => void;
}) {
    const labels = strings[language];
    const [adding, setAdding] = useState(false);
    const [advancedAdd, setAdvancedAdd] = useState(false);
    const [url, setUrl] = useState('');
    const [filename, setFilename] = useState('');
    const [route, setRoute] = useState<ProxyRouteSpec>('inherit');
    const [sha256, setSha256] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const onDownloadsChangeRef = useRef(onDownloadsChange);
    onDownloadsChangeRef.current = onDownloadsChange;

    const refresh = useCallback(async () => {
        const res = await window.workspace.listDownloads().catch(() => undefined);
        if (res?.status === 'downloads') onDownloadsChangeRef.current(res.downloads);
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const handleStart = async () => {
        if (!url.trim()) return;
        setBusy(true);
        setError(null);
        try {
            const res = await window.workspace.startDownload({
                url: url.trim(),
                ...(filename.trim() ? { filename: filename.trim() } : {}),
                route,
                ...(sha256.trim() ? { sha256: sha256.trim() } : {}),
                ...(projectId ? { projectId } : {}),
            });
            if (res.status === 'downloads') {
                onDownloadsChange(res.downloads);
                setUrl('');
                setFilename('');
                setSha256('');
                setAdding(false);
                setAdvancedAdd(false);
            } else if (res.status === 'error') {
                setError(res.detail ?? labels[res.code]);
            }
        } finally {
            setBusy(false);
        }
    };

    const handleAction = async (id: string, action: 'resume' | 'restart' | 'cancel' | 'remove') => {
        setBusy(true);
        try {
            const res = await window.workspace.downloadAction(id, action);
            if (res.status === 'downloads') onDownloadsChange(res.downloads);
        } finally {
            setBusy(false);
        }
    };

    const handleChangeRoute = async (id: string, nextRoute: ProxyRouteSpec) => {
        const res = await window.workspace.proxySetDownloadRoute(id, nextRoute).catch(() => undefined);
        if (res?.status === 'downloads') onDownloadsChange(res.downloads);
    };
    const focused = downloads.find(item => item.id === focusedDownload);
    const listedDownloads = focused ? [focused, ...downloads.filter(item => item !== focused)] : downloads;

    return (
        <div className={`desktop-subsessions-surface desktop-downloads-surface${embedded ? ' is-embedded' : ''}`}>
            <header className="desktop-subsessions-bar">
                {!embedded && <div className="desktop-subsessions-bar-left">
                    <Download size={14} aria-hidden="true" />
                    <strong>{labels.surfaceDownloads}</strong>
                    <span className="desktop-eco-badge" dir="ltr">{downloads.length}</span>
                </div>}
                <div className="desktop-subsessions-bar-actions">
                    <button type="button" className="ghost-btn small" aria-label={labels.refresh} onClick={() => void refresh()}>
                        <RefreshCw size={13} />
                    </button>
                    <button type="button" className="ghost-btn small" onClick={() => setAdding((v) => !v)}>
                        <Plus size={12} /><span>{labels.downloadsNewBtn}</span>
                    </button>
                </div>
            </header>

            {error && <p className="desktop-eco-err desktop-subsessions-err" role="alert">{error}</p>}

            {adding && (
                <form
                    className="desktop-eco-inline-form desktop-subsessions-launcher xratu-download-form"
                    onSubmit={(e) => {
                        e.preventDefault();
                        void handleStart();
                    }}
                >
                    <div className="desktop-field">
                        <label htmlFor="download-url">{labels.downloadsUrlLabel}</label>
                        <input
                            id="download-url"
                            type="url"
                            dir="ltr"
                            value={url}
                            placeholder="https://example.com/file.tar.gz"
                            onChange={(e) => setUrl(e.target.value)}
                        />
                    </div>
                    <div className="xratu-download-route-row">
                        <div className="desktop-field">
                            <span>{labels.downloadsRouteLabel}</span>
                            <ProxyRoutePicker
                                id="download-route"
                                label={labels.downloadsRouteLabel}
                                language={language}
                                value={route}
                                proxyStatus={proxyStatus}
                                includeInherit
                                includeProxy
                                onChange={(val) => setRoute(val)}
                            />
                        </div>
                        <div className="desktop-field">
                            <label htmlFor="download-filename">{labels.downloadsFilenameLabel}</label>
                            <input
                                id="download-filename"
                                type="text"
                                dir="ltr"
                                value={filename}
                                placeholder="archive.tar.gz"
                                onChange={(e) => setFilename(e.target.value)}
                            />
                        </div>
                    </div>
                    {advancedAdd && (
                        <div className="desktop-field">
                            <label htmlFor="download-sha256">{labels.downloadsSha256Label}</label>
                            <input
                                id="download-sha256"
                                type="text"
                                dir="ltr"
                                value={sha256}
                                placeholder={labels.downloadsSha256Placeholder}
                                onChange={(e) => setSha256(e.target.value)}
                            />
                        </div>
                    )}
                    <div className="xratu-download-form-foot">
                        <button
                            type="button"
                            className="ghost-btn small"
                            aria-expanded={advancedAdd}
                            onClick={() => setAdvancedAdd((v) => !v)}
                        >
                            <ShieldCheck size={12} aria-hidden="true" />
                            <span>SHA-256</span>
                            {advancedAdd ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                        </button>
                        <div className="desktop-eco-actions">
                            <button type="button" className="settings-ghost-action" onClick={() => setAdding(false)}>
                                {labels.cancel}
                            </button>
                            <button type="submit" className="settings-primary-action" disabled={busy || !url.trim()}>
                                {labels.downloadsStartBtn}
                            </button>
                        </div>
                    </div>
                </form>
            )}

            <div className="desktop-pr-list">
                {downloads.length === 0 ? (
                    <div className="desktop-subsessions-empty">
                        <Download size={26} aria-hidden="true" />
                        <p>{labels.downloadsEmptyHint}</p>
                        {!adding && (
                            <button type="button" className="settings-primary-action" onClick={() => setAdding(true)}>
                                <Plus size={12} /><span>{labels.downloadsNewBtn}</span>
                            </button>
                        )}
                    </div>
                ) : (
                    listedDownloads.map((item) => {
                        const pct = item.total && item.total > 0
                            ? Math.min(100, Math.floor((item.received / item.total) * 100))
                            : item.status === 'completed'
                                ? 100
                                : 0;
                        const name = item.path.split(/[\\/]/).at(-1) || item.path;
                        const canSwitchRoute = item.status === 'interrupted' || item.status === 'paused' || item.status === 'failed';
                        const resolvedLabel = formatProxyRouteLabel(item.route, language, proxyStatus).label;
                        const fallbackRoute = applyProxyModeRouteFallback(item.route, proxyStatus?.mode);
                        const routeBadge = fallbackRoute === 'direct'
                            ? labels.proxyRouteDirect
                            : item.effectiveNodeName
                                || (item.effectiveRoute === 'direct' ? labels.proxyRouteDirect : resolvedLabel);
                        return (
                            <article key={item.id} className="desktop-pr-card">
                                <div className="desktop-pr-card-top">
                                    <span className="desktop-download-name">
                                        {item.status === 'completed' ? <Check size={13} /> : <FileDown size={13} />}
                                        <strong dir="ltr" title={item.path}>{name}</strong>
                                    </span>
                                    <span className="desktop-eco-row-actions">
                                        <span className="desktop-eco-pill" dir="auto" title={labels.downloadsRouteLabel}>
                                            <Globe size={10} aria-hidden="true" /> {routeBadge}
                                        </span>
                                        <span className={`desktop-eco-status ${item.status === 'completed' ? 'is-connected' : item.status === 'failed' ? 'is-error' : 'is-disabled'}`}>
                                            {t(downloadStatus[item.status])}
                                        </span>
                                    </span>
                                </div>
                                <div className="desktop-download-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                                    <span style={{ inlineSize: `${pct}%` }} />
                                </div>
                                <div className="desktop-pr-card-top">
                                    <span className="desktop-eco-endpoint" dir="ltr">
                                        {formatBytes(item.received)}{item.total !== null ? ` / ${formatBytes(item.total)}` : ''}
                                        {item.status === 'downloading' && item.bytesPerSecond > 0 ? ` · ${formatBytes(item.bytesPerSecond)}/s` : ''}
                                        {item.sha256 && item.status === 'completed' && (
                                            <> · <ShieldCheck size={10} aria-hidden="true" /> SHA-256</>
                                        )}
                                    </span>
                                    <div className="desktop-eco-row-actions">
                                        {canSwitchRoute && (
                                            <ProxyRoutePicker
                                                id={`download-route-${item.id}`}
                                                label={labels.proxyDownloadSwitchNode}
                                                language={language}
                                                value={item.route}
                                                proxyStatus={proxyStatus}
                                                includeInherit
                                                includeProxy
                                                compact
                                                onChange={(val) => void handleChangeRoute(item.id, val)}
                                            />
                                        )}
                                        {(item.status === 'interrupted' || item.status === 'paused') && (
                                            <button type="button" className="ghost-btn small" aria-label={t('downloadContinueAction')} onClick={() => void handleAction(item.id, 'resume')}>
                                                <Play size={12} />
                                            </button>
                                        )}
                                        {item.status === 'failed' && (
                                            <button type="button" className="ghost-btn small" aria-label={t('downloadRetryAction')} onClick={() => void handleAction(item.id, 'restart')}>
                                                <RefreshCw size={12} />
                                            </button>
                                        )}
                                        {(item.status === 'downloading' || item.status === 'queued') && (
                                            <button type="button" className="ghost-btn small" aria-label={labels.cancel} onClick={() => void handleAction(item.id, 'cancel')}>
                                                <X size={12} />
                                            </button>
                                        )}
                                        {(item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled') && (
                                            <button type="button" className="ghost-btn small" aria-label={labels.downloadsRemove} onClick={() => void handleAction(item.id, 'remove')}>
                                                <Trash2 size={12} />
                                            </button>
                                        )}
                                    </div>
                                </div>
                                {item.error && <p className="desktop-eco-err">{t(item.error)}</p>}
                            </article>
                        );
                    })
                )}
            </div>
        </div>
    );
}
