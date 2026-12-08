import {
    AlertTriangle, ArrowUpCircle, CheckCircle2, Download, ExternalLink,
    LoaderCircle, RefreshCw, ShieldCheck, Wifi, X,
} from 'lucide-react';
import { useState } from 'react';
import type { Locale } from '../../desktop/shared/contracts';
import { strings } from '../../desktop/shared/strings';
import type { AppUpdateState } from '../../desktop/shared/updater-contracts';
import { XRATU_APP_VERSION, XRATU_RELEASES_URL } from '../../desktop/shared/version';
import { SettingsRow } from './components/SettingsControls';

function formatBytes(bytes: number): string {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${bytes} B`;
}

export function DesktopUpdateModal({
    language,
    state,
    onStateChange,
    onOpenNetworkSettings,
    onNotify,
}: {
    language: Locale;
    state: AppUpdateState;
    onStateChange: (next: AppUpdateState) => void;
    onOpenNetworkSettings: () => void;
    onNotify: (message: string, tone?: 'calm' | 'success' | 'warning' | 'error') => void;
}) {
    const labels = strings[language];
    const [installing, setInstalling] = useState(false);

    const currentVersion = state.currentVersion || XRATU_APP_VERSION;
    const isBusy = state.phase === 'checking' || state.phase === 'downloading' || state.phase === 'verifying' || state.phase === 'installing' || installing;
    const progressPct = state.totalBytes && state.totalBytes > 0
        ? Math.min(100, Math.round((state.downloadedBytes / state.totalBytes) * 100))
        : 0;

    const handleCheck = async () => {
        const res = await window.workspace.checkAppUpdates(true, false);
        if (res.status === 'appUpdateState') onStateChange(res.state);
    };

    const handleDownload = async () => {
        const res = await window.workspace.downloadAppUpdate();
        if (res.status === 'appUpdateState') onStateChange(res.state);
    };

    const handleCancel = async () => {
        const res = await window.workspace.cancelAppUpdate();
        if (res.status === 'appUpdateState') onStateChange(res.state);
    };

    const handleInstall = async () => {
        setInstalling(true);
        try {
            const res = await window.workspace.installAppUpdate();
            if (res.status === 'appUpdateInstallResult') {
                onStateChange(res.state);
                if (res.action === 'openedFile') {
                    onNotify(labels.updatesOpenedToast, 'success');
                } else if (res.action === 'revealedFile') {
                    onNotify(labels.updatesRevealedToast, 'calm');
                }
            } else if (res.status === 'appUpdateState') {
                onStateChange(res.state);
            }
        } finally {
            setInstalling(false);
        }
    };

    const openReleaseUrl = () => {
        const target = state.releaseUrl || XRATU_RELEASES_URL;
        void window.workspace.openExternalUrl(target);
    };

    const statusSummary = (() => {
        switch (state.phase) {
            case 'checking':
                return labels.updatesStatusChecking;
            case 'up-to-date':
                return labels.updatesStatusUpToDate;
            case 'available':
                return state.errorCode === 'noPlatformAsset'
                    ? labels.updatesNoAssetError
                    : labels.updatesStatusAvailable;
            case 'downloading':
                return labels.updatesStatusDownloading;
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
                return labels.updatesStatusIdle;
        }
    })();

    const canDownload = state.phase === 'available' && state.errorCode !== 'noPlatformAsset';
    const canInstall = state.phase === 'ready' && state.verified === true;
    const installButtonLabel = state.canAutoInstall
        ? labels.updatesInstallRestartBtn
        : labels.updatesOpenInstallerBtn;

    return (
        <section className="settings-page preferences-page">
            <div className="settings-scroll" aria-busy={isBusy}>
                <section className="settings-card preference-section">
                    <div className="preference-group xratu-settings-card">
                        <SettingsRow
                            title={labels.updatesCurrentVersion}
                            control={<span className="desktop-eco-pill" dir="ltr">Xratu {currentVersion}</span>}
                        />
                        {state.latestVersion && (
                            <SettingsRow
                                title={labels.updatesLatestVersion}
                                control={(
                                    <span className="desktop-eco-pill" dir="ltr">
                                        {state.tag || `v${state.latestVersion}`}
                                    </span>
                                )}
                            />
                        )}
                        <div className="xratu-settings-row">
                            <div className="xratu-settings-row-main" style={{ width: '100%' }}>
                                <div className="desktop-eco-row-head" style={{ gap: '8px', alignItems: 'center' }}>
                                    {state.phase === 'checking' || state.phase === 'downloading' || state.phase === 'verifying' || state.phase === 'installing' ? (
                                        <LoaderCircle size={15} className="spinning" aria-hidden="true" />
                                    ) : state.phase === 'up-to-date' || state.phase === 'ready' ? (
                                        <CheckCircle2 size={15} aria-hidden="true" />
                                    ) : state.phase === 'error' ? (
                                        <AlertTriangle size={15} aria-hidden="true" />
                                    ) : (
                                        <ArrowUpCircle size={15} aria-hidden="true" />
                                    )}
                                    <span role="status">{statusSummary}</span>
                                </div>

                                {(state.phase === 'downloading' || state.phase === 'verifying') && (
                                    <div style={{ marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                        <div
                                            role="progressbar"
                                            aria-valuenow={progressPct}
                                            aria-valuemin={0}
                                            aria-valuemax={100}
                                            style={{
                                                height: '6px',
                                                borderRadius: '999px',
                                                background: 'var(--bg-hover, rgba(255,255,255,0.08))',
                                                overflow: 'hidden',
                                            }}
                                        >
                                            <div
                                                style={{
                                                    height: '100%',
                                                    width: `${state.phase === 'verifying' ? 100 : progressPct}%`,
                                                    background: 'var(--accent)',
                                                    transition: 'width 120ms ease',
                                                }}
                                            />
                                        </div>
                                        <div className="xratu-settings-row-desc" dir="ltr" style={{ display: 'flex', justifyContent: 'space-between' }}>
                                            <span>{state.assetFilename ?? ''}</span>
                                            <span>
                                                {formatBytes(state.downloadedBytes)}
                                                {state.totalBytes ? ` / ${formatBytes(state.totalBytes)} (${progressPct}%)` : ''}
                                            </span>
                                        </div>
                                    </div>
                                )}

                                {canInstall && (
                                    <div className="desktop-eco-row-head" style={{ marginTop: '8px', gap: '6px', alignItems: 'center' }}>
                                        <span className="desktop-eco-pill" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                            <ShieldCheck size={12} aria-hidden="true" />
                                            <span>{labels.updatesVerifiedBadge}</span>
                                        </span>
                                        {state.assetFilename && (
                                            <span className="xratu-settings-row-desc" dir="ltr">{state.assetFilename}</span>
                                        )}
                                    </div>
                                )}

                                <p className="xratu-settings-row-desc" style={{ marginTop: '8px' }}>
                                    {labels.updatesDirectRouteHint}
                                </p>
                            </div>
                        </div>

                        <div className="xratu-settings-row">
                            <div className="desktop-eco-row-actions" style={{ flexWrap: 'wrap', gap: '8px' }}>
                                {canInstall && (
                                    <button
                                        type="button"
                                        className="primary-btn small"
                                        disabled={isBusy}
                                        onClick={() => void handleInstall()}
                                    >
                                        <ArrowUpCircle size={13} aria-hidden="true" />
                                        <span>{installButtonLabel}</span>
                                    </button>
                                )}
                                {canDownload && (
                                    <button
                                        type="button"
                                        className="primary-btn small"
                                        disabled={isBusy}
                                        onClick={() => void handleDownload()}
                                    >
                                        <Download size={13} aria-hidden="true" />
                                        <span>{labels.updatesDownloadBtn}</span>
                                    </button>
                                )}
                                {state.phase === 'downloading' && (
                                    <button
                                        type="button"
                                        className="ghost-btn small"
                                        onClick={() => void handleCancel()}
                                    >
                                        <X size={13} aria-hidden="true" />
                                        <span>{labels.updatesCancelBtn}</span>
                                    </button>
                                )}
                                {state.phase !== 'downloading' && state.phase !== 'verifying' && state.phase !== 'installing' && (
                                    <button
                                        type="button"
                                        className={canDownload || canInstall ? 'ghost-btn small' : 'primary-btn small'}
                                        disabled={state.phase === 'checking'}
                                        onClick={() => void handleCheck()}
                                    >
                                        <RefreshCw size={13} className={state.phase === 'checking' ? 'spinning' : undefined} aria-hidden="true" />
                                        <span>{labels.updatesCheckBtn}</span>
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="ghost-btn small"
                                    onClick={openReleaseUrl}
                                >
                                    <ExternalLink size={13} aria-hidden="true" />
                                    <span>{labels.updatesOpenReleaseBtn}</span>
                                </button>
                                <button
                                    type="button"
                                    className="ghost-btn small"
                                    onClick={onOpenNetworkSettings}
                                >
                                    <Wifi size={13} aria-hidden="true" />
                                    <span>{labels.updatesNetworkSettingsBtn}</span>
                                </button>
                            </div>
                        </div>
                    </div>
                </section>

                {state.notes && (
                    <section className="settings-card preference-section">
                        <div className="settings-section-head"><h3>{labels.updatesReleaseNotes}</h3></div>
                        <div className="preference-group xratu-settings-card">
                            <div className="xratu-settings-row">
                                <pre
                                    dir="auto"
                                    style={{
                                        margin: 0,
                                        whiteSpace: 'pre-wrap',
                                        fontFamily: 'inherit',
                                        fontSize: '12.5px',
                                        lineHeight: 1.55,
                                        width: '100%',
                                    }}
                                >
                                    {state.notes}
                                </pre>
                            </div>
                        </div>
                    </section>
                )}
            </div>
        </section>
    );
}
