import { AlertTriangle, Check, Copy, Download, ExternalLink, LoaderCircle, LogIn, LogOut, Plus, RefreshCw, RotateCcw, Trash2, X, Zap } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { Locale, Snapshot } from '../../desktop/shared/contracts';
import {
    defaultEngineConfig,
    isCliEngineEnabled,
    type AntigravityAuthMethod,
    type AntigravityAuthState,
    type AntigravityInstallState,
    type CliEngineId,
    type CliEngineStatusView,
    type DesktopEngineId,
    type EngineConfig,
    type OpenCodeInstallState,
} from '../../desktop/shared/orchestration-contracts';
import { strings } from '../../desktop/shared/strings';
import { CLI_ENGINES } from '../../packages/engine/src/engines/cliEngines';
import { formatModelDisplayName, safeConnectionDisplayLabel } from './desktopConnections';
import { Dropdown } from './components/Dropdown';
import { ProviderIcon } from './components/ProviderIcon';
import { InfoTip, SettingsEmptyState, SettingsRow, SettingsSwitch } from './components/SettingsControls';
import { XratuLogo } from './components/XratuLogo';
import { t } from './i18n';

let cachedDetectedEngines: CliEngineStatusView[] | null = null;

function initialCliEngines(): CliEngineStatusView[] {
    if (cachedDetectedEngines && cachedDetectedEngines.length > 0) {
        return cachedDetectedEngines;
    }
    return CLI_ENGINES.map((desc) => ({
        id: desc.id,
        label: desc.label,
        available: false,
        authBoundary: desc.authBoundary,
        installHint: desc.installHint,
        docsUrl: desc.docsUrl,
    }));
}

function compactVersion(raw?: string): string | undefined {
    if (!raw) return undefined;
    const semver = raw.match(/v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
    if (semver) return `v${semver[1]}`;
    const trimmed = raw.trim();
    return trimmed.length > 14 ? `${trimmed.slice(0, 13)}…` : trimmed;
}

type InspectedTarget = DesktopEngineId | '__add__';

export function DesktopEnginesSettings({
    language,
    snapshot,
    onSnapshotChange,
    onOpenModels,
    onSavedToast,
}: {
    language: Locale;
    snapshot?: Snapshot;
    onSnapshotChange: (next: Snapshot) => void;
    onOpenModels: () => void;
    onSavedToast?: (message?: string) => void;
}) {
    const labels = strings[language];
    const [engines, setEngines] = useState<CliEngineStatusView[]>(() => initialCliEngines());
    const [config, setConfig] = useState<EngineConfig>(snapshot?.engineConfig ?? defaultEngineConfig);
    const [loading, setLoading] = useState(!cachedDetectedEngines);
    const [saving, setSaving] = useState(false);
    const [notice, setNotice] = useState<string | null>(null);
    useEffect(() => {
        if (!notice) return;
        onSavedToast?.(notice);
        setNotice(null);
    }, [notice, onSavedToast]);
    const [error, setError] = useState<string | null>(null);
    const [ocInstall, setOcInstall] = useState<OpenCodeInstallState>({ phase: 'idle', downloadedBytes: 0 });
    const [agyInstall, setAgyInstall] = useState<AntigravityInstallState>({ phase: 'idle', downloadedBytes: 0 });
    const [agyAuth, setAgyAuth] = useState<AntigravityAuthState>({
        phase: 'idle',
        method: snapshot?.engineConfig?.antigravityAuth?.method ?? 'oauth-personal',
    });
    const [agyAuthMethod, setAgyAuthMethod] = useState<AntigravityAuthMethod>(
        snapshot?.engineConfig?.antigravityAuth?.method ?? 'oauth-personal',
    );
    const [agyApiKeyDraft, setAgyApiKeyDraft] = useState('');
    const [agyGcpProject, setAgyGcpProject] = useState(snapshot?.engineConfig?.antigravityAuth?.gcpProject ?? '');
    const [agyGcpLocation, setAgyGcpLocation] = useState(snapshot?.engineConfig?.antigravityAuth?.gcpLocation ?? '');
    const [agyCodeDraft, setAgyCodeDraft] = useState('');
    const [agyBusy, setAgyBusy] = useState(false);
    const [inspectedId, setInspectedId] = useState<InspectedTarget>();
    const selectedId: InspectedTarget = inspectedId ?? 'xratu';
    const selectedCli = selectedId === '__add__' ? undefined : engines.find((engine) => engine.id === selectedId);
    const hiddenSet = new Set<CliEngineId>(config.hiddenEngines ?? []);
    const visibleCliEngines = engines.filter((engine) => !hiddenSet.has(engine.id));
    const hiddenCliEngines = engines.filter((engine) => hiddenSet.has(engine.id));

    const [customPaths, setCustomPaths] = useState<Record<CliEngineId, string>>({
        claude: snapshot?.engineConfig?.customPaths?.claude ?? '',
        codex: snapshot?.engineConfig?.customPaths?.codex ?? '',
        opencode: snapshot?.engineConfig?.customPaths?.opencode ?? '',
        antigravity: snapshot?.engineConfig?.customPaths?.antigravity ?? '',
    });
    const [cliModels, setCliModels] = useState<Record<CliEngineId, string>>({
        claude: snapshot?.engineConfig?.cliModels?.claude ?? '',
        codex: snapshot?.engineConfig?.cliModels?.codex ?? '',
        opencode: snapshot?.engineConfig?.cliModels?.opencode ?? '',
        antigravity: snapshot?.engineConfig?.cliModels?.antigravity ?? '',
    });

    const connections = snapshot?.connections ?? [];
    const activeConnection = connections.find((c) => c.id === snapshot?.activeConnectionId) ?? connections[0];
    const [fallbackEnabled, setFallbackEnabled] = useState(Boolean(snapshot?.engineConfig?.fallback?.enabled));
    const [fallbackConnId, setFallbackConnId] = useState(
        snapshot?.engineConfig?.fallback?.connectionId ?? connections[0]?.id ?? '',
    );
    const [fallbackModel, setFallbackModel] = useState(
        snapshot?.engineConfig?.fallback?.model ?? connections[0]?.model ?? '',
    );

    const refresh = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const reply = await window.workspace.detectCliEngines();
            if (reply.status === 'cliEngines') {
                cachedDetectedEngines = reply.engines;
                setEngines(reply.engines);
                setConfig(reply.config);
                setCustomPaths({
                    claude: reply.config.customPaths?.claude ?? '',
                    codex: reply.config.customPaths?.codex ?? '',
                    opencode: reply.config.customPaths?.opencode ?? '',
                    antigravity: reply.config.customPaths?.antigravity ?? '',
                });
                setCliModels({
                    claude: reply.config.cliModels?.claude ?? '',
                    codex: reply.config.cliModels?.codex ?? '',
                    opencode: reply.config.cliModels?.opencode ?? '',
                    antigravity: reply.config.cliModels?.antigravity ?? '',
                });
                if (reply.antigravityInstallState) {
                    setAgyInstall(reply.antigravityInstallState);
                }
                if (reply.config.antigravityAuth) {
                    setAgyAuthMethod(reply.config.antigravityAuth.method);
                    setAgyGcpProject(reply.config.antigravityAuth.gcpProject ?? '');
                    setAgyGcpLocation(reply.config.antigravityAuth.gcpLocation ?? '');
                }
                if (reply.config.fallback) {
                    setFallbackEnabled(reply.config.fallback.enabled);
                    setFallbackConnId(reply.config.fallback.connectionId);
                    setFallbackModel(reply.config.fallback.model);
                }
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setLoading(false);
        }
    }, [labels]);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    useEffect(() => {
        void window.workspace.antigravityAuthStatus?.().then((reply) => {
            if (reply?.status === 'antigravityAuth') setAgyAuth(reply.state);
        }).catch(() => undefined);
        return window.workspace.onServiceEvent((ev) => {
            if (ev.type === 'opencodeInstallProgress') {
                setOcInstall(ev.state);
            } else if (ev.type === 'antigravityInstallProgress') {
                setAgyInstall(ev.state);
            } else if (ev.type === 'antigravityAuthProgress') {
                setAgyAuth(ev.state);
                if (ev.state.phase === 'signed_in') {
                    setAgyCodeDraft('');
                    void refresh();
                }
            }
        });
    }, [refresh]);

    const handleInstallOpenCode = async () => {
        setError(null);
        setOcInstall({ phase: 'downloading', downloadedBytes: 0 });
        try {
            const reply = await window.workspace.installOpenCodeEngine();
            if (reply.status === 'opencodeInstall') {
                setOcInstall(reply.state);
                if (reply.engines) {
                    cachedDetectedEngines = reply.engines;
                    setEngines(reply.engines);
                }
                if (reply.config) setConfig(reply.config);
                if (reply.state.phase === 'ready') {
                    const snap = await window.workspace.read().catch(() => undefined);
                    if (snap?.status === 'ok') onSnapshotChange(snap.snapshot);
                    setNotice(labels.engineSavedNotice);
                } else if (reply.state.phase === 'error' && reply.state.error) {
                    setError(reply.state.error);
                }
            } else if (reply.status === 'error') {
                const msg = reply.detail ?? labels[reply.code];
                setOcInstall({ phase: 'error', downloadedBytes: 0, error: msg });
                setError(msg);
            }
        } catch {
            setOcInstall({ phase: 'error', downloadedBytes: 0, error: labels.serviceUnavailable });
            setError(labels.serviceUnavailable);
        }
    };

    const handleCancelOpenCodeInstall = async () => {
        const reply = await window.workspace.cancelOpenCodeInstall().catch(() => undefined);
        if (reply?.status === 'opencodeInstall') setOcInstall(reply.state);
    };

    const handleInstallAntigravity = async () => {
        setError(null);
        setAgyInstall({ phase: 'downloading', downloadedBytes: 0 });
        try {
            const reply = await window.workspace.installAntigravityEngine();
            if (reply.status === 'antigravityInstall') {
                setAgyInstall(reply.state);
                if (reply.engines) {
                    cachedDetectedEngines = reply.engines;
                    setEngines(reply.engines);
                }
                if (reply.config) setConfig(reply.config);
                if (reply.state.phase === 'ready') {
                    const snap = await window.workspace.read().catch(() => undefined);
                    if (snap?.status === 'ok') onSnapshotChange(snap.snapshot);
                    setNotice(labels.engineSavedNotice);
                } else if (reply.state.phase === 'error' && reply.state.error) {
                    setError(reply.state.error);
                }
            } else if (reply.status === 'error') {
                const msg = reply.detail ?? labels[reply.code];
                setAgyInstall({ phase: 'error', downloadedBytes: 0, error: msg });
                setError(msg);
            }
        } catch {
            setAgyInstall({ phase: 'error', downloadedBytes: 0, error: labels.serviceUnavailable });
            setError(labels.serviceUnavailable);
        }
    };

    const handleCancelAntigravityInstall = async () => {
        const reply = await window.workspace.cancelAntigravityInstall().catch(() => undefined);
        if (reply?.status === 'antigravityInstall') setAgyInstall(reply.state);
    };

    const handleRemoveAntigravity = async () => {
        setAgyBusy(true);
        setError(null);
        try {
            const reply = await window.workspace.removeAntigravityEngine();
            if (reply.status === 'antigravityInstall') {
                setAgyInstall(reply.state);
                if (reply.engines) {
                    cachedDetectedEngines = reply.engines;
                    setEngines(reply.engines);
                }
                if (reply.config) setConfig(reply.config);
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setAgyBusy(false);
        }
    };

    const handleAntigravitySignIn = async () => {
        setAgyBusy(true);
        setError(null);
        setAgyCodeDraft('');
        try {
            const reply = await window.workspace.antigravityAuthStart({
                method: agyAuthMethod,
                ...(agyApiKeyDraft.trim() ? { apiKey: agyApiKeyDraft.trim() } : {}),
                ...(agyGcpProject.trim() ? { gcpProject: agyGcpProject.trim() } : {}),
                ...(agyGcpLocation.trim() ? { gcpLocation: agyGcpLocation.trim() } : {}),
            });
            if (reply.status === 'antigravityAuth') {
                setAgyAuth(reply.state);
                setAgyApiKeyDraft('');
                if (reply.config) setConfig(reply.config);
                if (reply.state.phase === 'error' && reply.state.error) {
                    setError(reply.state.error);
                }
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setAgyBusy(false);
        }
    };

    const handleAntigravitySubmitCode = async () => {
        if (!agyAuth.flowId || !agyCodeDraft.trim()) return;
        setAgyBusy(true);
        setError(null);
        try {
            const reply = await window.workspace.antigravityAuthSubmit(agyAuth.flowId, agyCodeDraft.trim());
            if (reply.status === 'antigravityAuth') {
                setAgyAuth(reply.state);
                setAgyCodeDraft('');
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setAgyBusy(false);
        }
    };

    const handleAntigravityCancelAuth = async () => {
        const reply = await window.workspace.antigravityAuthCancel(agyAuth.flowId).catch(() => undefined);
        if (reply?.status === 'antigravityAuth') setAgyAuth(reply.state);
        setAgyCodeDraft('');
    };

    const handleAntigravityLogout = async () => {
        setAgyBusy(true);
        setError(null);
        try {
            const reply = await window.workspace.antigravityAuthLogout();
            if (reply.status === 'antigravityAuth') {
                setAgyAuth(reply.state);
                if (reply.engines) {
                    cachedDetectedEngines = reply.engines;
                    setEngines(reply.engines);
                }
                if (reply.config) setConfig(reply.config);
                const snap = await window.workspace.read().catch(() => undefined);
                if (snap?.status === 'ok') onSnapshotChange(snap.snapshot);
                const msgKey = reply.state.messageKey;
                const localizedLogout = msgKey && msgKey in labels
                    ? labels[msgKey as keyof typeof labels]
                    : reply.state.message;
                setNotice(localizedLogout ?? labels.engineSavedNotice);
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setAgyBusy(false);
        }
    };

    const handleAntigravityRefreshLive = async () => {
        setAgyBusy(true);
        setError(null);
        try {
            const reply = await window.workspace.refreshCliQuota('antigravity');
            if (reply.status === 'cliEngines') {
                cachedDetectedEngines = reply.engines;
                setEngines(reply.engines);
                setConfig(reply.config);
                if (reply.antigravityInstallState) setAgyInstall(reply.antigravityInstallState);
                const agy = reply.engines.find((e) => e.id === 'antigravity');
                if (agy?.error) setError(agy.error);
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setAgyBusy(false);
        }
    };

    const persistConfig = async (next: EngineConfig, okMessage?: string) => {
        setSaving(true);
        setError(null);
        setNotice(null);
        try {
            const reply = await window.workspace.saveEngineConfig(next);
            if (reply.status === 'ok') {
                onSnapshotChange(reply.snapshot);
                setConfig(next);
                setNotice(okMessage ?? labels.engineSavedNotice);
                await refresh();
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setSaving(false);
        }
    };

    const buildCleanPaths = (): EngineConfig['customPaths'] => {
        const out: NonNullable<EngineConfig['customPaths']> = {};
        if (customPaths.claude.trim()) out.claude = customPaths.claude.trim();
        if (customPaths.codex.trim()) out.codex = customPaths.codex.trim();
        if (customPaths.opencode.trim()) out.opencode = customPaths.opencode.trim();
        if (customPaths.antigravity.trim()) out.antigravity = customPaths.antigravity.trim();
        return Object.keys(out).length ? out : undefined;
    };

    const buildCleanModels = (): EngineConfig['cliModels'] => {
        const out: NonNullable<EngineConfig['cliModels']> = {};
        if (cliModels.claude.trim()) out.claude = cliModels.claude.trim();
        if (cliModels.codex.trim()) out.codex = cliModels.codex.trim();
        if (cliModels.opencode.trim()) out.opencode = cliModels.opencode.trim();
        if (cliModels.antigravity.trim()) out.antigravity = cliModels.antigravity.trim();
        return Object.keys(out).length ? out : undefined;
    };

    const toggleEngineEnabled = (id: DesktopEngineId, nextOn: boolean) => {
        if (id === 'xratu') return;
        const enabledSet = new Set<CliEngineId>(config.enabledEngines ?? []);
        const disabledSet = new Set<CliEngineId>(config.disabledEngines ?? []);
        const hiddenNext = (config.hiddenEngines ?? []).filter((entry) => entry !== id);
        if (nextOn) {
            enabledSet.add(id);
            disabledSet.delete(id);
        } else {
            enabledSet.delete(id);
            disabledSet.add(id);
        }
        const next: EngineConfig = {
            ...config,
            activeEngine: !nextOn && config.activeEngine === id ? 'xratu' : config.activeEngine,
            customPaths: buildCleanPaths(),
            cliModels: buildCleanModels(),
            ...(enabledSet.size ? { enabledEngines: [...enabledSet] } : {}),
            ...(disabledSet.size ? { disabledEngines: [...disabledSet] } : {}),
            ...(hiddenNext.length ? { hiddenEngines: hiddenNext } : {}),
        };
        if (!enabledSet.size) delete next.enabledEngines;
        if (!disabledSet.size) delete next.disabledEngines;
        if (!hiddenNext.length) delete next.hiddenEngines;
        void persistConfig(next);
    };

    const removeEngineFromRail = (id: CliEngineId) => {
        const nextHidden = [...new Set([...(config.hiddenEngines ?? []), id])];
        const nextEnabled = (config.enabledEngines ?? []).filter((entry) => entry !== id);
        const nextDisabled = [...new Set([...(config.disabledEngines ?? []), id])];
        const next: EngineConfig = {
            ...config,
            activeEngine: config.activeEngine === id ? 'xratu' : config.activeEngine,
            customPaths: buildCleanPaths(),
            cliModels: buildCleanModels(),
            hiddenEngines: nextHidden,
            disabledEngines: nextDisabled,
            ...(nextEnabled.length ? { enabledEngines: nextEnabled } : {}),
        };
        if (!nextEnabled.length) delete next.enabledEngines;
        setInspectedId('xratu');
        void persistConfig(next);
    };

    const addEngineToRail = (id: CliEngineId) => {
        const nextHidden = (config.hiddenEngines ?? []).filter((entry) => entry !== id);
        const nextDisabled = (config.disabledEngines ?? []).filter((entry) => entry !== id);
        const next: EngineConfig = {
            ...config,
            customPaths: buildCleanPaths(),
            cliModels: buildCleanModels(),
            ...(nextHidden.length ? { hiddenEngines: nextHidden } : {}),
            ...(nextDisabled.length ? { disabledEngines: nextDisabled } : {}),
        };
        if (!nextHidden.length) delete next.hiddenEngines;
        if (!nextDisabled.length) delete next.disabledEngines;
        setInspectedId(id);
        void persistConfig(next);
    };

    const saveCliOverrides = () => {
        const next: EngineConfig = {
            ...config,
            customPaths: buildCleanPaths(),
            cliModels: buildCleanModels(),
        };
        void persistConfig(next);
    };

    const resetSelectedOverrides = () => {
        if (!selectedCli) return;
        setCustomPaths((prev) => ({ ...prev, [selectedCli.id]: '' }));
        setCliModels((prev) => ({ ...prev, [selectedCli.id]: '' }));
    };

    const saveFallback = (enabledOverride?: boolean) => {
        const wantEnabled = enabledOverride ?? fallbackEnabled;
        const chosenConn = connections.find((c) => c.id === fallbackConnId) ?? connections[0];
        if (wantEnabled && (!chosenConn || !(fallbackModel.trim() || chosenConn.model))) {
            setError(labels.fallbackSelectConnectionHint);
            return;
        }
        const next: EngineConfig = {
            ...config,
            customPaths: buildCleanPaths(),
            cliModels: buildCleanModels(),
            ...(wantEnabled && chosenConn
                ? {
                    fallback: {
                        enabled: true,
                        connectionId: chosenConn.id,
                        model: fallbackModel.trim() || chosenConn.model,
                    },
                }
                : {}),
        };
        if (!wantEnabled) delete next.fallback;
        void persistConfig(next, labels.fallbackSaved);
    };

    const inspect = (id: InspectedTarget) => {
        if (selectedId === id) return;
        setInspectedId(id);
    };

    const isInspectedEnabled = selectedId === 'xratu'
        ? true
        : selectedCli
            ? isCliEngineEnabled(config, selectedCli.id, selectedCli.available)
            : false;
    const selectedTitle = selectedCli?.label ?? labels.engineXratuTitle;
    const statusLabel = selectedCli
        ? (selectedCli.available ? labels.engineAvailable : labels.engineNotFound)
        : labels.engineBuiltIn;
    const overridesChanged = Boolean(
        selectedCli && (
            customPaths[selectedCli.id] !== (config.customPaths?.[selectedCli.id] ?? '')
            || cliModels[selectedCli.id] !== (config.cliModels?.[selectedCli.id] ?? '')
        ),
    );
    const hasSelectedDraftValues = Boolean(
        selectedCli && (customPaths[selectedCli.id].trim() || cliModels[selectedCli.id].trim()),
    );

    return (
        <section className="settings-page preferences-page desktop-eco-page desktop-engines-page">
            <div className="settings-scroll" aria-busy={loading || saving}>
                {error && <div className="settings-status error" role="alert">{error}</div>}

                {/* Master-detail Engines studio (matches T3 Providers reference with taller frame & + Add provider row) */}
                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <h3>{labels.settingsEngines}</h3>
                        <button
                            type="button"
                            className="ghost-btn small xratu-refresh-btn"
                            disabled={loading || saving}
                            aria-label={labels.engineRefresh}
                            title={labels.engineRefresh}
                            onClick={() => void refresh()}
                        >
                            <RefreshCw size={13} className={loading ? 'spinning' : undefined} />
                        </button>
                    </div>

                    <div className="xratu-providers-frame">
                        <nav className="xratu-providers-rail" aria-label={labels.settingsEngines}>
                            {/* Built-in Xratu Native engine */}
                            <div
                                className={`desktop-engine-option xratu-provider-row${selectedId === 'xratu' ? ' is-selected' : ''}`}
                                role="button"
                                tabIndex={0}
                                aria-pressed={selectedId === 'xratu'}
                                onClick={() => inspect('xratu')}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inspect('xratu'); }
                                }}
                            >
                                <div className="xratu-provider-row-top">
                                    <span className="xratu-provider-row-title">
                                        <span className="xratu-provider-logo-box"><XratuLogo size={20} /></span>
                                        <strong>{labels.engineXratuTitle}</strong>
                                    </span>
                                    <span onClick={(e) => e.stopPropagation()}>
                                        <SettingsSwitch
                                            checked={true}
                                            disabled={true}
                                            label={`${labels.engineActiveToggleLabel}: ${labels.engineXratuTitle}`}
                                            onChange={() => undefined}
                                        />
                                    </span>
                                </div>
                                <span className="xratu-provider-row-sub">
                                    {`${labels.engineBuiltIn} · ${labels.engineEnabledBadge}`}
                                </span>
                            </div>

                            {/* Visible external CLI engines (all independently toggleable!) */}
                            {visibleCliEngines.map((engine) => {
                                const isEnabled = isCliEngineEnabled(config, engine.id, engine.available);
                                const isSelected = selectedId === engine.id;
                                return (
                                    <div
                                        key={engine.id}
                                        className={`desktop-engine-option xratu-provider-row${isSelected ? ' is-selected' : ''}`}
                                        role="button"
                                        tabIndex={0}
                                        aria-pressed={isSelected}
                                        onClick={() => inspect(engine.id)}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inspect(engine.id); }
                                        }}
                                    >
                                        <div className="xratu-provider-row-top">
                                            <span className="xratu-provider-row-title">
                                                <span className="xratu-provider-logo-box"><ProviderIcon id={engine.id} label={engine.label} /></span>
                                                <strong><bdi>{engine.label}</bdi></strong>
                                                {compactVersion(engine.version) && (
                                                    <span className="xratu-provider-ver" dir="ltr">{compactVersion(engine.version)}</span>
                                                )}
                                            </span>
                                            <span onClick={(e) => e.stopPropagation()}>
                                                <SettingsSwitch
                                                    checked={isEnabled}
                                                    disabled={saving || loading}
                                                    label={`${labels.engineActiveToggleLabel}: ${engine.label}`}
                                                    onChange={(next) => toggleEngineEnabled(engine.id, next)}
                                                />
                                            </span>
                                        </div>
                                        <span className={`xratu-provider-row-sub${engine.available ? '' : ' is-missing'}`}>
                                            {isEnabled
                                                ? `${engine.available ? labels.engineAvailable : labels.engineNotFound} · ${labels.engineEnabledBadge}`
                                                : engine.available
                                                    ? `${labels.engineAvailable} · ${labels.engineDisabledBadge}`
                                                    : labels.engineNotFound}
                                        </span>
                                    </div>
                                );
                            })}

                            {/* + Add provider row at the bottom of the left rail */}
                            <button
                                type="button"
                                className={`xratu-add-provider-row${selectedId === '__add__' ? ' is-selected' : ''}`}
                                aria-pressed={selectedId === '__add__'}
                                onClick={() => inspect('__add__')}
                            >
                                <Plus size={14} aria-hidden="true" />
                                <span>{labels.engineAddProviderBtn}</span>
                            </button>
                        </nav>

                        {/* Right detail panel */}
                        {selectedId === '__add__' ? (
                            <div className="xratu-provider-detail">
                                <header className="xratu-provider-detail-head">
                                    <h3 className="provider-brand-label">
                                        <Plus size={15} aria-hidden="true" />
                                        <span>{labels.engineAddProviderTitle}</span>
                                        <InfoTip text={labels.engineAddProviderDesc} />
                                    </h3>
                                </header>
                                <div className="xratu-provider-block">
                                    {hiddenCliEngines.length > 0 ? (
                                        <ul className="xratu-add-provider-list">
                                            {hiddenCliEngines.map((engine) => (
                                                <li key={engine.id} className="xratu-add-provider-item">
                                                    <div className="xratu-add-provider-info">
                                                        <ProviderIcon id={engine.id} label={engine.label} />
                                                        <div>
                                                            <strong><bdi>{engine.label}</bdi></strong>
                                                            <span className="xratu-settings-row-desc">
                                                                {engine.available
                                                                    ? `${labels.engineAvailable}${compactVersion(engine.version) ? ` · ${compactVersion(engine.version)}` : ''}`
                                                                    : labels.engineNotFound}
                                                            </span>
                                                        </div>
                                                    </div>
                                                    <button
                                                        type="button"
                                                        className="settings-primary-action"
                                                        disabled={saving || loading}
                                                        onClick={() => addEngineToRail(engine.id)}
                                                    >
                                                        <Plus size={13} aria-hidden="true" />
                                                        <span>{labels.engineAddBackBtn}</span>
                                                    </button>
                                                </li>
                                            ))}
                                        </ul>
                                    ) : (
                                        <p className="xratu-settings-row-desc">{labels.engineAllAddedNote}</p>
                                    )}
                                </div>
                                <div className="xratu-provider-block">
                                    <div className="xratu-provider-block-label">{labels.xratuProvidersTitle}</div>
                                    <div className="xratu-provider-kv">
                                        <div>
                                            <strong>{labels.settingsModels}</strong>
                                            <p className="xratu-settings-row-desc">
                                                {activeConnection
                                                    ? `${safeConnectionDisplayLabel(activeConnection)} · ${formatModelDisplayName(activeConnection.model)}`
                                                    : labels.engineNoConnectionLabel}
                                            </p>
                                        </div>
                                        <button type="button" className="settings-ghost-action" onClick={onOpenModels}>
                                            {labels.engineManageConnections}
                                        </button>
                                    </div>
                                </div>
                            </div>
                        ) : (selectedId === 'xratu' || selectedCli) && (
                            <div className="xratu-provider-detail">
                                <header className="xratu-provider-detail-head">
                                    <h3 className="provider-brand-label">
                                        <span className="xratu-provider-logo-box">
                                            {selectedCli
                                                ? <ProviderIcon id={selectedCli.id} label={selectedTitle} />
                                                : <XratuLogo size={20} />}
                                        </span>
                                        <bdi dir="auto">{selectedTitle}</bdi>
                                    </h3>
                                    <div className="xratu-provider-detail-meta">
                                        {compactVersion(selectedCli?.version) && (
                                            <span className="xratu-provider-ver" dir="ltr" title={selectedCli?.version}>{compactVersion(selectedCli?.version)}</span>
                                        )}
                                        {selectedCli && hasSelectedDraftValues && (
                                            <button
                                                type="button"
                                                className="ghost-btn small"
                                                title={t('appearanceReset')}
                                                aria-label={t('appearanceReset')}
                                                disabled={saving || loading}
                                                onClick={resetSelectedOverrides}
                                            >
                                                <RotateCcw size={13} />
                                            </button>
                                        )}
                                        {selectedCli && (
                                            <button
                                                type="button"
                                                className="ghost-btn small"
                                                title={labels.engineRemoveFromList}
                                                aria-label={labels.engineRemoveFromList}
                                                disabled={saving || loading}
                                                onClick={() => removeEngineFromRail(selectedCli.id)}
                                            >
                                                <Trash2 size={13} />
                                            </button>
                                        )}
                                        <span className={`desktop-eco-status${isInspectedEnabled ? ' is-connected' : ''}`}>
                                            {isInspectedEnabled && <Check size={11} aria-hidden="true" />}
                                            <span>{isInspectedEnabled ? labels.engineEnabledBadge : labels.engineDisabledBadge}</span>
                                        </span>
                                    </div>
                                </header>

                                {/* Status block */}
                                <div className="xratu-provider-block">
                                    <div className="xratu-provider-status-head">
                                        <div className="xratu-provider-block-label">{t('surfaceStatus')}</div>
                                        {selectedCli?.id === 'antigravity' && (
                                            <a className="settings-ghost-action" href={selectedCli.docsUrl} target="_blank" rel="noreferrer">
                                                <ExternalLink size={12} /><span>{labels.engineSetupGuide}</span>
                                            </a>
                                        )}
                                    </div>
                                    <div className={selectedCli?.id === 'antigravity' ? 'xratu-provider-status-content xratu-provider-status-actions' : 'xratu-provider-status-content'}>
                                        <div className="xratu-provider-status-line">
                                            <span className={`xratu-status-dot${selectedCli?.available === false ? ' is-missing' : ' is-ready'}`} aria-hidden="true" />
                                            <span>{statusLabel}</span>
                                            {selectedCli?.binaryPath && (
                                                <code className="xratu-provider-bin-path" dir="ltr">{selectedCli.binaryPath}</code>
                                            )}
                                        </div>
                                        {selectedCli && !selectedCli.available && (
                                            <div className="desktop-engine-install">
                                                {selectedCli.id === 'opencode' ? (
                                                    (() => {
                                                        const installing = ocInstall.phase === 'downloading'
                                                            || ocInstall.phase === 'verifying'
                                                            || ocInstall.phase === 'extracting';
                                                        const pct = ocInstall.totalBytes && ocInstall.totalBytes > 0
                                                            ? Math.min(100, Math.round((ocInstall.downloadedBytes / ocInstall.totalBytes) * 100))
                                                            : null;
                                                        return (
                                                            <div className="xratu-oc-managed-install">
                                                                <div className="xratu-oc-managed-row">
                                                                    {!installing ? (
                                                                        <button
                                                                            type="button"
                                                                            className="settings-primary-action"
                                                                            disabled={saving || loading}
                                                                            onClick={() => void handleInstallOpenCode()}
                                                                        >
                                                                            <Download size={12} />
                                                                            <span>{labels.engineInstallOpenCodeBtn}</span>
                                                                        </button>
                                                                    ) : (
                                                                        <button
                                                                            type="button"
                                                                            className="settings-ghost-action"
                                                                            onClick={() => void handleCancelOpenCodeInstall()}
                                                                        >
                                                                            <X size={12} />
                                                                            <span>{labels.welcomeFreeCancelDownload}</span>
                                                                        </button>
                                                                    )}
                                                                    <a className="settings-ghost-action" href={selectedCli.docsUrl} target="_blank" rel="noreferrer">
                                                                        <ExternalLink size={12} /><span>{labels.engineSetupGuide}</span>
                                                                    </a>
                                                                </div>
                                                                {installing && (
                                                                    <div className="xratu-free-install-progress" role="status">
                                                                        <div className="xratu-free-install-meta">
                                                                            <span>
                                                                                <LoaderCircle size={12} className="spinning" aria-hidden="true" />{' '}
                                                                                {ocInstall.phase === 'verifying'
                                                                                    ? labels.welcomeFreeVerifying
                                                                                    : ocInstall.phase === 'extracting'
                                                                                        ? labels.welcomeFreeExtracting
                                                                                        : labels.welcomeFreeDownloading}
                                                                            </span>
                                                                            <span dir="ltr">
                                                                                {(ocInstall.downloadedBytes / (1024 * 1024)).toFixed(1)}
                                                                                {ocInstall.totalBytes ? ` / ${(ocInstall.totalBytes / (1024 * 1024)).toFixed(1)} MB` : ' MB'}
                                                                            </span>
                                                                        </div>
                                                                        <div className="xratu-free-progress-track">
                                                                            <div
                                                                                className={`xratu-free-progress-fill${pct === null ? ' is-indeterminate' : ''}`}
                                                                                style={pct !== null ? { inlineSize: `${pct}%` } : undefined}
                                                                            />
                                                                        </div>
                                                                    </div>
                                                                )}
                                                            </div>
                                                        );
                                                    })()
                                                ) : selectedCli.id === 'antigravity' ? (
                                                    (() => {
                                                        const installing = agyInstall.phase === 'downloading'
                                                            || agyInstall.phase === 'verifying'
                                                            || agyInstall.phase === 'extracting';
                                                        const pct = agyInstall.totalBytes && agyInstall.totalBytes > 0
                                                            ? Math.min(100, Math.round((agyInstall.downloadedBytes / agyInstall.totalBytes) * 100))
                                                            : null;
                                                        return (
                                                            <div className="xratu-oc-managed-install">
                                                                <div className="xratu-oc-managed-row xratu-provider-install-actions">
                                                                    {!installing ? (
                                                                        <button
                                                                            type="button"
                                                                            className="settings-primary-action"
                                                                            disabled={saving || loading || agyBusy}
                                                                            onClick={() => void handleInstallAntigravity()}
                                                                        >
                                                                            <Download size={12} />
                                                                            <span>{labels.engineInstallAntigravityBtn}</span>
                                                                        </button>
                                                                    ) : (
                                                                        <button
                                                                            type="button"
                                                                            className="settings-ghost-action"
                                                                            onClick={() => void handleCancelAntigravityInstall()}
                                                                        >
                                                                            <X size={12} />
                                                                            <span>{labels.welcomeFreeCancelDownload}</span>
                                                                        </button>
                                                                    )}
                                                                </div>
                                                                {installing && (
                                                                    <div className="xratu-free-install-progress" role="status">
                                                                        <div className="xratu-free-install-meta">
                                                                            <span>
                                                                                <LoaderCircle size={12} className="spinning" aria-hidden="true" />{' '}
                                                                                {agyInstall.phase === 'verifying'
                                                                                    ? labels.welcomeFreeVerifying
                                                                                    : agyInstall.phase === 'extracting'
                                                                                        ? labels.welcomeFreeExtracting
                                                                                        : labels.welcomeFreeDownloading}
                                                                            </span>
                                                                            <span dir="ltr">
                                                                                {(agyInstall.downloadedBytes / (1024 * 1024)).toFixed(1)}
                                                                                {agyInstall.totalBytes ? ` / ${(agyInstall.totalBytes / (1024 * 1024)).toFixed(1)} MB` : ' MB'}
                                                                            </span>
                                                                        </div>
                                                                        <div className="xratu-free-progress-track">
                                                                            <div
                                                                                className={`xratu-free-progress-fill${pct === null ? ' is-indeterminate' : ''}`}
                                                                                style={pct !== null ? { inlineSize: `${pct}%` } : undefined}
                                                                            />
                                                                        </div>
                                                                    </div>
                                                                )}
                                                            </div>
                                                        );
                                                    })()
                                                ) : (
                                                    <>
                                                        <code dir="ltr">{selectedCli.installHint}</code>
                                                        <a className="settings-ghost-action" href={selectedCli.docsUrl} target="_blank" rel="noreferrer">
                                                            <ExternalLink size={12} /><span>{labels.engineSetupGuide}</span>
                                                        </a>
                                                    </>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                    {selectedCli?.id === 'antigravity' && selectedCli.available && selectedCli.managedInstalled && (
                                        (() => {
                                            const installing = agyInstall.phase === 'downloading'
                                                || agyInstall.phase === 'verifying'
                                                || agyInstall.phase === 'extracting';
                                            const pct = agyInstall.totalBytes && agyInstall.totalBytes > 0
                                                ? Math.min(100, Math.round((agyInstall.downloadedBytes / agyInstall.totalBytes) * 100))
                                                : null;
                                            return (
                                                <div className="xratu-oc-managed-install" style={{ marginBlockStart: 8 }}>
                                                    <div className="xratu-oc-managed-row">
                                                        {selectedCli.updateAvailableVersion && !installing && (
                                                            <button
                                                                type="button"
                                                                className="settings-primary-action"
                                                                disabled={saving || loading || agyBusy}
                                                                onClick={() => void handleInstallAntigravity()}
                                                            >
                                                                <Download size={12} />
                                                                <span>{`${labels.engineUpdateAntigravityBtn} (v${selectedCli.updateAvailableVersion})`}</span>
                                                            </button>
                                                        )}
                                                        {installing ? (
                                                            <button
                                                                type="button"
                                                                className="settings-ghost-action"
                                                                onClick={() => void handleCancelAntigravityInstall()}
                                                            >
                                                                <X size={12} />
                                                                <span>{labels.welcomeFreeCancelDownload}</span>
                                                            </button>
                                                        ) : (
                                                            <button
                                                                type="button"
                                                                className="settings-ghost-action"
                                                                disabled={saving || loading || agyBusy}
                                                                onClick={() => void handleRemoveAntigravity()}
                                                            >
                                                                <Trash2 size={12} />
                                                                <span>{labels.engineRemoveRuntimeBtn}</span>
                                                            </button>
                                                        )}
                                                    </div>
                                                    {installing && (
                                                        <div className="xratu-free-install-progress" role="status">
                                                            <div className="xratu-free-install-meta">
                                                                <span>
                                                                    <LoaderCircle size={12} className="spinning" aria-hidden="true" />{' '}
                                                                    {agyInstall.phase === 'verifying'
                                                                        ? labels.welcomeFreeVerifying
                                                                        : agyInstall.phase === 'extracting'
                                                                            ? labels.welcomeFreeExtracting
                                                                            : labels.welcomeFreeDownloading}
                                                                </span>
                                                                <span dir="ltr">
                                                                    {(agyInstall.downloadedBytes / (1024 * 1024)).toFixed(1)}
                                                                    {agyInstall.totalBytes ? ` / ${(agyInstall.totalBytes / (1024 * 1024)).toFixed(1)} MB` : ' MB'}
                                                                </span>
                                                            </div>
                                                            <div className="xratu-free-progress-track">
                                                                <div
                                                                    className={`xratu-free-progress-fill${pct === null ? ' is-indeterminate' : ''}`}
                                                                    style={pct !== null ? { inlineSize: `${pct}%` } : undefined}
                                                                />
                                                            </div>
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        })()
                                    )}
                                </div>

                                {selectedCli?.id === 'antigravity' && (
                                    <>
                                        <div className="xratu-provider-block">
                                            <div className="xratu-provider-block-label">
                                                <span>{labels.antigravityAccountTitle}</span>
                                                <span className={`desktop-eco-status${selectedCli.authStatus === 'authenticated' ? ' is-connected' : ''}`}>
                                                    {selectedCli.authStatus === 'authenticated' && <Check size={11} aria-hidden="true" />}
                                                    <span>
                                                        {selectedCli.authStatus === 'authenticated'
                                                            ? labels.antigravitySignedInBadge
                                                            : selectedCli.authStatus === 'unauthenticated'
                                                                ? labels.antigravitySignInRequiredBadge
                                                                : labels.antigravityStatusUnknownBadge}
                                                    </span>
                                                </span>
                                            </div>
                                            <div className="xratu-provider-kv-list">
                                                <div className="xratu-provider-kv">
                                                    <label htmlFor="antigravity-auth-method">
                                                        <strong>{labels.antigravityAuthMethodLabel}</strong>
                                                    </label>
                                                    <Dropdown
                                                        id="antigravity-auth-method"
                                                        label={labels.antigravityAuthMethodLabel}
                                                        value={agyAuthMethod}
                                                        disabled={agyBusy || saving || agyAuth.phase === 'starting' || agyAuth.phase === 'waiting' || agyAuth.phase === 'verifying'}
                                                        options={[
                                                            { value: 'oauth-personal', label: labels.antigravityMethodPersonal },
                                                            { value: 'oauth-business', label: labels.antigravityMethodBusiness },
                                                            { value: 'gemini-api-key', label: labels.antigravityMethodApiKey },
                                                            { value: 'agent-platform', label: labels.antigravityMethodVertex },
                                                        ]}
                                                        onChange={(val) => setAgyAuthMethod(val as AntigravityAuthMethod)}
                                                    />
                                                </div>
                                                {(agyAuthMethod === 'gemini-api-key' || agyAuthMethod === 'agent-platform') && (
                                                    <div className="xratu-provider-kv">
                                                        <label htmlFor="antigravity-api-key">
                                                            <strong>{labels.antigravityApiKeyLabel}</strong>
                                                        </label>
                                                        <input
                                                            id="antigravity-api-key"
                                                            type="password"
                                                            dir="ltr"
                                                            autoComplete="off"
                                                            value={agyApiKeyDraft}
                                                            placeholder={config.antigravityAuth?.hasApiKey ? labels.antigravityApiKeySavedPlaceholder : 'AIza...'}
                                                            disabled={agyBusy || saving}
                                                            onChange={(e) => setAgyApiKeyDraft(e.target.value)}
                                                        />
                                                    </div>
                                                )}
                                                {(agyAuthMethod === 'oauth-business' || agyAuthMethod === 'agent-platform') && (
                                                    <>
                                                        <div className="xratu-provider-kv">
                                                            <label htmlFor="antigravity-gcp-project">
                                                                <strong>{labels.antigravityGcpProjectLabel}</strong>
                                                            </label>
                                                            <input
                                                                id="antigravity-gcp-project"
                                                                type="text"
                                                                dir="ltr"
                                                                value={agyGcpProject}
                                                                placeholder="my-gcp-project"
                                                                disabled={agyBusy || saving}
                                                                onChange={(e) => setAgyGcpProject(e.target.value)}
                                                            />
                                                        </div>
                                                        <div className="xratu-provider-kv">
                                                            <label htmlFor="antigravity-gcp-location">
                                                                <strong>{labels.antigravityGcpLocationLabel}</strong>
                                                            </label>
                                                            <input
                                                                id="antigravity-gcp-location"
                                                                type="text"
                                                                dir="ltr"
                                                                value={agyGcpLocation}
                                                                placeholder="us-central1"
                                                                disabled={agyBusy || saving}
                                                                onChange={(e) => setAgyGcpLocation(e.target.value)}
                                                            />
                                                        </div>
                                                    </>
                                                )}
                                            </div>
                                            {(() => {
                                                const authActive = agyAuth.phase === 'starting'
                                                    || agyAuth.phase === 'waiting'
                                                    || agyAuth.phase === 'verifying';
                                                const usesCredentials = agyAuthMethod === 'gemini-api-key' || agyAuthMethod === 'agent-platform';
                                                return (
                                                    <div style={{ marginBlockStart: 8 }}>
                                                        <div className="xratu-agy-auth-actions">
                                                            {!authActive && (
                                                                <button
                                                                    type="button"
                                                                    className="settings-primary-action"
                                                                    disabled={!selectedCli.available || agyBusy || saving}
                                                                    onClick={() => void handleAntigravitySignIn()}
                                                                >
                                                                    <LogIn size={12} />
                                                                    <span>{usesCredentials ? labels.antigravityConnectBtn : labels.antigravitySignInBtn}</span>
                                                                </button>
                                                            )}
                                                            {authActive && (
                                                                <button
                                                                    type="button"
                                                                    className="settings-ghost-action"
                                                                    onClick={() => void handleAntigravityCancelAuth()}
                                                                >
                                                                    <X size={12} />
                                                                    <span>{labels.welcomeFreeCancelDownload}</span>
                                                                </button>
                                                            )}
                                                            {agyAuth.authorizationUrl && (
                                                                <>
                                                                    <button
                                                                        type="button"
                                                                        className="settings-primary-action"
                                                                        onClick={() => void window.workspace.openExternalUrl(agyAuth.authorizationUrl!)}
                                                                    >
                                                                        <ExternalLink size={12} />
                                                                        <span>{labels.antigravityOpenBrowserBtn}</span>
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        className="settings-ghost-action"
                                                                        onClick={() => void window.workspace.copyToClipboard(agyAuth.authorizationUrl!)}
                                                                    >
                                                                        <Copy size={12} />
                                                                        <span>{labels.antigravityCopyLinkBtn}</span>
                                                                    </button>
                                                                </>
                                                            )}
                                                            {!authActive && selectedCli.available && (
                                                                <button
                                                                    type="button"
                                                                    className="settings-ghost-action"
                                                                    disabled={agyBusy || saving || loading}
                                                                    onClick={() => void handleAntigravityRefreshLive()}
                                                                >
                                                                    <RefreshCw size={12} className={agyBusy ? 'spinning' : undefined} />
                                                                    <span>{labels.antigravityRefreshModelsBtn}</span>
                                                                </button>
                                                            )}
                                                            {!authActive && selectedCli.authStatus === 'authenticated' && (
                                                                <button
                                                                    type="button"
                                                                    className="settings-ghost-action"
                                                                    disabled={agyBusy || saving}
                                                                    onClick={() => void handleAntigravityLogout()}
                                                                >
                                                                    <LogOut size={12} />
                                                                    <span>{labels.antigravitySignOutBtn}</span>
                                                                </button>
                                                            )}
                                                        </div>
                                                        {(agyAuth.message || agyAuth.messageKey || agyAuth.error) && (
                                                            <p
                                                                className="xratu-settings-row-desc"
                                                                role="status"
                                                                style={{ marginBlockStart: 6 }}
                                                            >
                                                                {authActive && <LoaderCircle size={12} className="spinning" aria-hidden="true" />}{' '}
                                                                {agyAuth.error
                                                                    || (agyAuth.messageKey && agyAuth.messageKey in labels
                                                                        ? labels[agyAuth.messageKey as keyof typeof labels]
                                                                        : agyAuth.message)}
                                                            </p>
                                                        )}
                                                        {agyAuth.phase === 'waiting' && agyAuth.flowId && (agyAuth.expectsCode || agyAuth.expectsCallbackUrl) && (
                                                            <div style={{ marginBlockStart: 8 }}>
                                                                <label
                                                                    htmlFor="antigravity-verification-input"
                                                                    className="xratu-settings-row-desc"
                                                                    style={{ display: 'block', marginBlockEnd: 4 }}
                                                                >
                                                                    {agyAuth.expectsCode
                                                                        ? labels.antigravityCodeLabel
                                                                        : labels.antigravityCallbackLabel}
                                                                </label>
                                                                <div className="xratu-agy-code-row">
                                                                    <input
                                                                        id="antigravity-verification-input"
                                                                        type="text"
                                                                        dir="ltr"
                                                                        value={agyCodeDraft}
                                                                        placeholder={agyAuth.expectsCode ? labels.antigravityCodePlaceholder : labels.antigravityCallbackPlaceholder}
                                                                        disabled={agyBusy}
                                                                        onChange={(e) => setAgyCodeDraft(e.target.value)}
                                                                        onKeyDown={(e) => {
                                                                            if (e.key === 'Enter' && agyCodeDraft.trim()) {
                                                                                e.preventDefault();
                                                                                void handleAntigravitySubmitCode();
                                                                            }
                                                                        }}
                                                                    />
                                                                    <button
                                                                        type="button"
                                                                        className="settings-primary-action"
                                                                        disabled={agyBusy || !agyCodeDraft.trim()}
                                                                        onClick={() => void handleAntigravitySubmitCode()}
                                                                    >
                                                                        {labels.antigravitySubmitCodeBtn}
                                                                    </button>
                                                                </div>
                                                            </div>
                                                        )}
                                                    </div>
                                                );
                                            })()}
                                            {selectedCli.models && selectedCli.models.length > 0 && selectedCli.models.some((m) => m.id !== 'default') ? (
                                                <div style={{ marginBlockStart: 10 }}>
                                                    <div className="xratu-provider-block-label">
                                                        {`${labels.antigravityModelsAvailableLabel} (${selectedCli.models.length})`}
                                                    </div>
                                                    <div className="xratu-agy-model-chips" dir="ltr">
                                                        {selectedCli.models.slice(0, 12).map((m) => (
                                                            <span key={m.id} className="xratu-agy-model-chip" title={m.id}>
                                                                {formatModelDisplayName(m.id, m.label)}
                                                            </span>
                                                        ))}
                                                    </div>
                                                </div>
                                            ) : (
                                                <p className="xratu-settings-row-desc" style={{ marginBlockStart: 8 }}>
                                                    {labels.antigravityNoModelsHint}
                                                </p>
                                            )}
                                        </div>
                                    </>
                                )}

                                {selectedCli?.id === 'claude' && (
                                    <div className="xratu-claude-safety-card" role="alert">
                                        <div className="xratu-claude-safety-head">
                                            <AlertTriangle size={14} aria-hidden="true" />
                                            <strong>{labels.claudeEngineSafetyTitle}</strong>
                                        </div>
                                        <p className="xratu-claude-safety-body" dir="auto">
                                            {labels.claudeEngineSafetyBody}
                                        </p>
                                        <div className="xratu-claude-safety-foot">
                                            <a
                                                className="settings-ghost-action"
                                                href={selectedCli.docsUrl}
                                                target="_blank"
                                                rel="noreferrer"
                                            >
                                                <ExternalLink size={12} />
                                                <span>{labels.claudeLegalDocsLink}</span>
                                            </a>
                                        </div>
                                    </div>
                                )}

                                {selectedCli ? (
                                    <form
                                        className="desktop-engine-runtime xratu-provider-block"
                                        onSubmit={(event) => { event.preventDefault(); saveCliOverrides(); }}
                                    >
                                        <div className="xratu-provider-block-label">
                                            <span>{labels.engineRuntimeTitle}</span>
                                            <InfoTip text={labels.engineNativeAuthNote} />
                                        </div>
                                        <div className="xratu-provider-kv-list">
                                            <div className="xratu-provider-kv">
                                                <label htmlFor={`engine-path-${selectedCli.id}`}>
                                                    <strong>{labels.engineBinaryPathLabel}</strong>
                                                </label>
                                                <input
                                                    id={`engine-path-${selectedCli.id}`}
                                                    type="text"
                                                    dir="ltr"
                                                    value={customPaths[selectedCli.id]}
                                                    placeholder={selectedCli.binaryPath ?? selectedCli.id}
                                                    maxLength={1024}
                                                    disabled={saving || loading}
                                                    onChange={(event) => setCustomPaths((prev) => ({ ...prev, [selectedCli.id]: event.target.value }))}
                                                />
                                            </div>
                                            <div className="xratu-provider-kv">
                                                <label htmlFor={`engine-model-${selectedCli.id}`}>
                                                    <strong>{labels.engineModelOverrideLabel}</strong>
                                                </label>
                                                <input
                                                    id={`engine-model-${selectedCli.id}`}
                                                    type="text"
                                                    dir="ltr"
                                                    value={cliModels[selectedCli.id]}
                                                    placeholder="default"
                                                    maxLength={256}
                                                    disabled={saving || loading}
                                                    onChange={(event) => setCliModels((prev) => ({ ...prev, [selectedCli.id]: event.target.value }))}
                                                />
                                            </div>
                                        </div>
                                        <div className="xratu-provider-detail-foot">
                                            <button
                                                type="submit"
                                                className="settings-primary-action"
                                                disabled={saving || loading || !overridesChanged}
                                            >
                                                {labels.saveChanges}
                                            </button>
                                        </div>
                                    </form>
                                ) : (
                                    <div className="xratu-provider-block">
                                        <div className="xratu-provider-block-label">{labels.engineConnectionsLabel}</div>
                                        <div className="xratu-provider-kv-list">
                                            <div className="xratu-provider-kv">
                                                <div>
                                                    <strong>{labels.engineActiveModelLabel}</strong>
                                                    <p className="xratu-settings-row-desc" dir="auto">
                                                        {activeConnection
                                                            ? `${safeConnectionDisplayLabel(activeConnection)} · ${formatModelDisplayName(activeConnection.model)}`
                                                            : labels.engineNoConnectionLabel}
                                                    </p>
                                                </div>
                                                <button type="button" className="settings-ghost-action" onClick={onOpenModels}>
                                                    {labels.engineManageConnections}
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                </section>

                {/* Automatic Fallback Model */}
                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <Zap size={14} aria-hidden="true" />
                            <h3>{labels.fallbackSectionTitle}</h3>
                            <InfoTip text={labels.fallbackSectionHelp} />
                        </span>
                    </div>
                    <div className="preference-group xratu-settings-card">
                        {connections.length === 0 ? (
                            <SettingsEmptyState
                                title={labels.fallbackNoConnections}
                                action={labels.addConnection}
                                onAction={onOpenModels}
                            />
                        ) : (
                            <>
                                <SettingsRow
                                    title={labels.fallbackSectionTitle}
                                    control={(
                                        <SettingsSwitch
                                            checked={fallbackEnabled}
                                            disabled={saving || connections.length === 0}
                                            label={labels.fallbackSectionTitle}
                                            onChange={(next) => {
                                                setFallbackEnabled(next);
                                                if (!next && config.fallback?.enabled) {
                                                    saveFallback(false);
                                                }
                                            }}
                                        />
                                    )}
                                />
                                {fallbackEnabled && (
                                    <div className="xratu-fallback-fields">
                                        <div className="desktop-eco-grid">
                                            <label className="desktop-field">
                                                <span>{labels.fallbackConnectionLabel}</span>
                                                <Dropdown
                                                    id="fallback-connection"
                                                    label={labels.fallbackConnectionLabel}
                                                    value={fallbackConnId || connections[0].id}
                                                    options={connections.map((c) => ({
                                                        value: c.id,
                                                        label: `${safeConnectionDisplayLabel(c)} (${formatModelDisplayName(c.model)})`,
                                                    }))}
                                                    onChange={(val) => {
                                                        setFallbackConnId(val);
                                                        const found = connections.find((c) => c.id === val);
                                                        if (found) setFallbackModel(found.model);
                                                    }}
                                                />
                                            </label>
                                            <label className="desktop-field">
                                                <span>{labels.fallbackModelLabel}</span>
                                                <input
                                                    type="text"
                                                    dir="ltr"
                                                    value={fallbackModel}
                                                    placeholder="gpt-4o-mini"
                                                    onChange={(e) => setFallbackModel(e.target.value)}
                                                />
                                            </label>
                                        </div>
                                        <div className="desktop-eco-actions">
                                            <button
                                                type="button"
                                                className="settings-primary-action"
                                                disabled={saving}
                                                onClick={() => saveFallback(true)}
                                            >
                                                {labels.saveChanges}
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                </section>
            </div>
        </section>
    );
}
