import {
    ArrowLeft, ArrowRight, Check, ChevronRight, Cpu, Download, FolderGit2, FolderOpen, FolderX,
    KeyRound, Laptop, LoaderCircle, Plus, Radar, RefreshCw, Settings, SquarePen, Trash2, X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Locale, Snapshot } from '../../desktop/shared/contracts';
import type { DiscoveredRuntime } from '../../desktop/shared/model-connection';
import {
    defaultNetworkConfig,
    normalizeBuiltinProxyConfig,
    type BuiltInProxyStatus,
    type ExternalProxyImportItem,
} from '../../desktop/shared/network';
import {
    defaultEngineConfig,
    isCliEngineEnabled,
    type CliEngineModelView,
    type CliEngineStatusView,
    type EngineConfig,
    type OpenCodeInstallState,
} from '../../desktop/shared/orchestration-contracts';
import { strings } from '../../desktop/shared/strings';
import { isOpenCodeFreeModel, OPENCODE_FREE_FALLBACK_MODELS } from '../../packages/engine/src/engines/cliEngines';
import { formatModelDisplayName } from './desktopConnections';
import type { DesktopSettingsSection } from './DesktopSettingsModal';
import { ProviderIcon } from './components/ProviderIcon';
import { XratuLogo } from './components/XratuLogo';
import { t } from './i18n';

interface DesktopWelcomeProps {
    language: Locale;
    snapshot?: Snapshot;
    proxyStatus?: BuiltInProxyStatus | null;
    working: boolean;
    missingProject?: { id?: string; name: string; path: string };
    onOpenFolder: () => void;
    onOpenAddProject: () => void;
    onOpenScratch: () => void;
    onRemoveMissingProject?: () => void;
    onSetLocale: (locale: Locale) => void;
    onOpenSettings: (section: DesktopSettingsSection) => void;
    onSnapshotChange?: (next: Snapshot) => void;
}

export function DesktopWelcome({
    language,
    snapshot,
    proxyStatus: externalProxyStatus,
    working,
    missingProject,
    onOpenFolder,
    onOpenAddProject,
    onOpenScratch,
    onRemoveMissingProject,
    onSetLocale,
    onOpenSettings,
    onSnapshotChange,
}: DesktopWelcomeProps) {
    const labels = strings[language];
    const [cliEngines, setCliEngines] = useState<CliEngineStatusView[]>([]);
    const [engineCfg, setEngineCfg] = useState<EngineConfig>(snapshot?.engineConfig ?? defaultEngineConfig);
    const [localRuntimes, setLocalRuntimes] = useState<DiscoveredRuntime[]>([]);
    const [localProxyStatus, setLocalProxyStatus] = useState<BuiltInProxyStatus | null>(externalProxyStatus ?? null);
    const proxyStatus = localProxyStatus ?? externalProxyStatus ?? null;

    // Guided Free OpenCode Models onboarding wizard state
    const [freePresetOpen, setFreePresetOpen] = useState(false);
    const [freeSubStep, setFreeSubStep] = useState<'engine' | 'proxy' | 'models'>('engine');
    const [freeInitialStep, setFreeInitialStep] = useState<'engine' | 'proxy' | 'models'>('engine');
    const prevOpencodeInstalledRef = useRef(false);
    const freeStepHeadingRef = useRef<HTMLHeadingElement>(null);
    const freePresetTriggerRef = useRef<HTMLButtonElement>(null);
    const workspaceHeadingRef = useRef<HTMLHeadingElement>(null);
    const wasFreePresetOpen = useRef(false);
    const [installState, setInstallState] = useState<OpenCodeInstallState>({ phase: 'idle', downloadedBytes: 0 });
    const [refreshingEngines, setRefreshingEngines] = useState(false);
    const [pasteSource, setPasteSource] = useState('');
    const [importingSub, setImportingSub] = useState(false);
    const [scanningClients, setScanningClients] = useState(false);
    const [externalScan, setExternalScan] = useState<{ token: string; items: ExternalProxyImportItem[] } | null>(null);
    const [selectedExternalIds, setSelectedExternalIds] = useState<Set<string>>(() => new Set());
    const [committingExternal, setCommittingExternal] = useState(false);
    const [proxyNotice, setProxyNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
    const [huntingIp, setHuntingIp] = useState(false);
    const [selectedFreeModel, setSelectedFreeModel] = useState<string>('');
    const [finishingPreset, setFinishingPreset] = useState(false);

    useEffect(() => {
        if (externalProxyStatus) setLocalProxyStatus(externalProxyStatus);
    }, [externalProxyStatus]);

    useEffect(() => {
        if (snapshot?.engineConfig) setEngineCfg(snapshot.engineConfig);
    }, [snapshot?.engineConfig]);

    const refreshCliEngines = useCallback(async () => {
        setRefreshingEngines(true);
        try {
            const reply = await window.workspace.detectCliEngines();
            if (reply.status === 'cliEngines') {
                setCliEngines(reply.engines);
                setEngineCfg(reply.config);
            }
        } catch {
            // Keep prior detection state
        } finally {
            setRefreshingEngines(false);
        }
    }, []);

    useEffect(() => {
        if (missingProject) return;
        let alive = true;
        void window.workspace.detectCliEngines().then((reply) => {
            if (alive && reply.status === 'cliEngines') {
                setCliEngines(reply.engines);
                setEngineCfg(reply.config);
            }
        }).catch(() => undefined);
        void window.workspace.discoverLocalRuntimes().then((reply) => {
            if (alive && reply.status === 'discoveredRuntimes') setLocalRuntimes(reply.runtimes);
        }).catch(() => undefined);
        void window.workspace.proxyGetStatus().then((reply) => {
            if (alive && reply.status === 'proxyStatus') setLocalProxyStatus(reply.proxy);
        }).catch(() => undefined);
        return () => { alive = false; };
    }, [missingProject]);

    useEffect(() => {
        return window.workspace.onServiceEvent((ev) => {
            if (ev.type === 'opencodeInstallProgress') {
                setInstallState(ev.state);
            } else if (ev.type === 'proxyStateChanged') {
                setLocalProxyStatus(ev.status);
            }
        });
    }, []);

    const opencodeEngine = useMemo(
        () => cliEngines.find((e) => e.id === 'opencode'),
        [cliEngines],
    );
    const opencodeInstalled = Boolean(opencodeEngine?.available || installState.phase === 'ready');

    const freeOpenCodeModels = useMemo<CliEngineModelView[]>(() => {
        const discovered = opencodeEngine?.models ?? [];
        const freeDiscovered = discovered.filter((m) => isOpenCodeFreeModel({
            engineId: 'opencode',
            model: m.id,
            provider: m.provider,
            free: m.free,
        }));
        if (freeDiscovered.length > 0) return freeDiscovered;
        return OPENCODE_FREE_FALLBACK_MODELS.map((m) => ({
            id: m.id,
            label: m.label,
            provider: m.provider,
            free: true,
            ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
            ...(m.supportsVision !== undefined ? { supportsVision: m.supportsVision } : {}),
            ...(m.supportsTools !== undefined ? { supportsTools: m.supportsTools } : {}),
            ...(m.supportsReasoning !== undefined ? { supportsReasoning: m.supportsReasoning } : {}),
        }));
    }, [opencodeEngine?.models]);

    useEffect(() => {
        if (!freeOpenCodeModels.length) return;
        setSelectedFreeModel((prev) => (
            prev && freeOpenCodeModels.some((m) => m.id === prev)
                ? prev
                : freeOpenCodeModels[0].id
        ));
    }, [freeOpenCodeModels]);

    const connectionsCount = snapshot?.connections?.length ?? 0;
    const readyCli = cliEngines.filter((engine) => engine.available && (engine.id !== 'antigravity' || engine.authStatus === 'authenticated'));
    const enabledCli = readyCli.filter((engine) => isCliEngineEnabled(engineCfg, engine.id, engine.available));
    const hasEngineReady = connectionsCount > 0 || enabledCli.length > 0 || localRuntimes.some((r) => r.modelCount > 0);
    const [manualStep, setManualStep] = useState<'connect' | 'workspace' | null>(null);
    const activeStep: 'connect' | 'workspace' = manualStep ?? (hasEngineReady ? 'workspace' : 'connect');
    const currentStep = freePresetOpen || activeStep === 'connect' ? 0 : 1;

    const enabledProxyNodes = useMemo(
        () => (proxyStatus?.nodes ?? []).filter((n) => n.enabled),
        [proxyStatus?.nodes],
    );

    const openFreePreset = useCallback(() => {
        const startStep: 'engine' | 'proxy' | 'models' = !opencodeInstalled
            ? 'engine'
            : enabledProxyNodes.length === 0
                ? 'proxy'
                : 'models';
        setFreeInitialStep(startStep);
        setFreeSubStep(startStep);
        setFreePresetOpen(true);
    }, [enabledProxyNodes.length, opencodeInstalled]);

    useEffect(() => {
        if (freePresetOpen && !prevOpencodeInstalledRef.current && opencodeInstalled && freeSubStep === 'engine') {
            setFreeSubStep('proxy');
        }
        prevOpencodeInstalledRef.current = opencodeInstalled;
    }, [freePresetOpen, freeSubStep, opencodeInstalled]);

    useEffect(() => {
        if (freePresetOpen) {
            freeStepHeadingRef.current?.focus();
        } else if (wasFreePresetOpen.current) {
            const trigger = freePresetTriggerRef.current;
            const returnTarget = trigger && !trigger.disabled
                ? trigger
                : workspaceHeadingRef.current;
            returnTarget?.focus();
        }
        wasFreePresetOpen.current = freePresetOpen;
    }, [freePresetOpen, freeSubStep]);

    const activateMihomoForOpenCodeFree = useCallback(async () => {
        const baseNet = snapshot?.network ?? defaultNetworkConfig;
        const baseBuiltin = normalizeBuiltinProxyConfig(proxyStatus?.builtinConfig ?? baseNet.builtin);
        const res = await window.workspace.saveNetworkConfig({
            ...baseNet,
            offline: false,
            proxyMode: 'builtin',
            builtin: {
                ...baseBuiltin,
                opencodeSmartRotation: true,
                opencodeFreeThreadRoute: 'opencode-smart',
            },
        }).catch(() => undefined);
        if (res?.status === 'ok') {
            onSnapshotChange?.(res.snapshot);
        }
        const statusRes = await window.workspace.proxyGetStatus().catch(() => undefined);
        if (statusRes?.status === 'proxyStatus') setLocalProxyStatus(statusRes.proxy);
    }, [onSnapshotChange, proxyStatus?.builtinConfig, snapshot?.network]);

    const handleDownloadOpenCode = async () => {
        setInstallState({ phase: 'downloading', downloadedBytes: 0 });
        try {
            const reply = await window.workspace.installOpenCodeEngine(true);
            if (reply.status === 'opencodeInstall') {
                setInstallState(reply.state);
                if (reply.engines) setCliEngines(reply.engines);
                if (reply.config) setEngineCfg(reply.config);
                if (reply.state.phase === 'ready') {
                    const snapRes = await window.workspace.read().catch(() => undefined);
                    if (snapRes?.status === 'ok') onSnapshotChange?.(snapRes.snapshot);
                }
            } else if (reply.status === 'error') {
                setInstallState({
                    phase: 'error',
                    downloadedBytes: 0,
                    error: reply.detail ?? labels[reply.code],
                });
            }
        } catch {
            setInstallState({
                phase: 'error',
                downloadedBytes: 0,
                error: labels.serviceUnavailable,
            });
        }
    };

    const handleCancelDownload = async () => {
        const reply = await window.workspace.cancelOpenCodeInstall().catch(() => undefined);
        if (reply?.status === 'opencodeInstall') {
            setInstallState(reply.state);
        }
    };

    const handleScanVpnClients = async () => {
        setScanningClients(true);
        setProxyNotice(null);
        try {
            const res = await window.workspace.proxyScanExternalClients();
            if (res.status === 'proxyExternalScan') {
                setExternalScan({ token: res.token, items: res.items });
                setSelectedExternalIds(new Set(res.items.filter((it) => !it.alreadyImported).map((it) => it.id)));
                if (res.items.length === 0) {
                    setProxyNotice({ tone: 'error', text: labels.proxyImportClientsEmpty });
                }
            } else if (res.status === 'error') {
                setProxyNotice({ tone: 'error', text: res.detail ?? labels[res.code] });
            }
        } catch {
            setProxyNotice({ tone: 'error', text: labels.serviceUnavailable });
        } finally {
            setScanningClients(false);
        }
    };

    const handleCommitExternalImport = async () => {
        if (!externalScan || selectedExternalIds.size === 0) return;
        setCommittingExternal(true);
        setProxyNotice(null);
        try {
            const res = await window.workspace.proxyCommitExternalImport({
                token: externalScan.token,
                itemIds: [...selectedExternalIds],
            });
            if (res.status === 'proxyStatus') {
                setLocalProxyStatus(res.proxy);
                setExternalScan(null);
                setSelectedExternalIds(new Set());
                await activateMihomoForOpenCodeFree();
                setProxyNotice({ tone: 'ok', text: `${labels.proxyImportSuccess}: ${res.importedCount ?? 0}` });
            } else if (res.status === 'error') {
                setProxyNotice({ tone: 'error', text: res.detail ?? labels[res.code] });
            }
        } catch {
            setProxyNotice({ tone: 'error', text: labels.serviceUnavailable });
        } finally {
            setCommittingExternal(false);
        }
    };

    const handlePasteImport = async () => {
        const src = pasteSource.trim();
        if (!src) return;
        setImportingSub(true);
        setProxyNotice(null);
        try {
            const res = await window.workspace.proxyAddSubscription({ source: src, fetchRoute: 'auto' });
            if (res.status === 'proxyStatus') {
                setLocalProxyStatus(res.proxy);
                setPasteSource('');
                await activateMihomoForOpenCodeFree();
                setProxyNotice({ tone: 'ok', text: `${labels.proxyImportSuccess}: ${res.importedCount ?? 0}` });
            } else if (res.status === 'error') {
                setProxyNotice({ tone: 'error', text: res.detail ?? labels[res.code] });
            }
        } catch {
            setProxyNotice({ tone: 'error', text: labels.serviceUnavailable });
        } finally {
            setImportingSub(false);
        }
    };

    const handleQuickHuntOpenCode = async () => {
        setHuntingIp(true);
        setProxyNotice(null);
        try {
            await activateMihomoForOpenCodeFree();
            const modelToProbe = selectedFreeModel || freeOpenCodeModels[0]?.id || 'opencode/big-pickle';
            const res = await window.workspace.proxyFindWorkingNode({
                target: 'opencode',
                model: modelToProbe,
                useOpenCodeCli: true,
            });
            if (res.status === 'proxyStatus') {
                setLocalProxyStatus(res.proxy);
                if (res.selectedNodeName) {
                    setProxyNotice({ tone: 'ok', text: `${labels.proxyHuntSwitchedLabel} ${res.selectedNodeName}` });
                } else {
                    setProxyNotice({ tone: 'error', text: labels.proxyHuntNoNodesError });
                }
            }
        } catch {
            setProxyNotice({ tone: 'error', text: labels.serviceUnavailable });
        } finally {
            setHuntingIp(false);
        }
    };

    const handleFinishFreePreset = async () => {
        setFinishingPreset(true);
        try {
            const chosenModel = selectedFreeModel || freeOpenCodeModels[0]?.id || 'opencode/big-pickle';
            const enabledSet = new Set(engineCfg.enabledEngines ?? []);
            enabledSet.add('opencode');
            const disabledNext = (engineCfg.disabledEngines ?? []).filter((id) => id !== 'opencode');
            const hiddenNext = (engineCfg.hiddenEngines ?? []).filter((id) => id !== 'opencode');
            const nextEngineCfg: EngineConfig = {
                ...engineCfg,
                activeEngine: 'opencode',
                enabledEngines: [...enabledSet],
                opencodeFreeOnly: true,
                cliModels: {
                    ...(engineCfg.cliModels ?? {}),
                    opencode: chosenModel,
                },
                ...(disabledNext.length ? { disabledEngines: disabledNext } : {}),
                ...(hiddenNext.length ? { hiddenEngines: hiddenNext } : {}),
            };
            if (!disabledNext.length) delete nextEngineCfg.disabledEngines;
            if (!hiddenNext.length) delete nextEngineCfg.hiddenEngines;

            const savedEngine = await window.workspace.saveEngineConfig(nextEngineCfg);
            if (savedEngine.status === 'ok') {
                setEngineCfg(nextEngineCfg);
                onSnapshotChange?.(savedEngine.snapshot);
            }
            if (enabledProxyNodes.length > 0) {
                await activateMihomoForOpenCodeFree();
            }
            setManualStep('workspace');
            setFreePresetOpen(false);
        } finally {
            setFinishingPreset(false);
        }
    };

    if (missingProject) {
        return (
            <section className="desktop-welcome-empty xratu-onboarding">
                <div className="xratu-onboarding-shell is-recovery">
                    <div className="xratu-recovery-card">
                        <div className="xratu-recovery-head">
                            <span className="xratu-recovery-icon" aria-hidden="true">
                                <FolderX size={20} />
                            </span>
                            <div className="xratu-recovery-copy">
                                <h1 dir="auto">{missingProject.name}</h1>
                                <p>{labels.selectedFolderMissing}</p>
                            </div>
                        </div>
                        <div className="xratu-recovery-path" title={missingProject.path}>
                            <FolderOpen size={13} aria-hidden="true" />
                            <code dir="ltr">{missingProject.path}</code>
                        </div>
                        <div className="xratu-recovery-actions">
                            <button
                                type="button"
                                className="settings-primary-action"
                                aria-disabled={working}
                                onClick={onOpenFolder}
                            >
                                <FolderOpen size={14} />
                                <span>{labels.chooseAnotherFolder}</span>
                            </button>
                            <button
                                type="button"
                                className="settings-ghost-action"
                                disabled={working}
                                onClick={onOpenScratch}
                            >
                                <SquarePen size={14} />
                                <span>{labels.startWithoutProject}</span>
                            </button>
                            {onRemoveMissingProject && (
                                <button
                                    type="button"
                                    className="settings-ghost-action is-danger"
                                    disabled={working}
                                    onClick={onRemoveMissingProject}
                                >
                                    <Trash2 size={14} />
                                    <span>{labels.recoveryRemoveProject}</span>
                                </button>
                            )}
                        </div>
                    </div>
                </div>
            </section>
        );
    }

    const steps = [
        { key: 'connect', label: labels.welcomeStepConnect, done: hasEngineReady },
        { key: 'workspace', label: labels.welcomeStepWorkspace, done: false },
        { key: 'build', label: labels.welcomeStepBuild, done: false },
    ];

    const BackIcon = language === 'fa' ? ArrowRight : ArrowLeft;
    const ForwardIcon = language === 'fa' ? ArrowLeft : ArrowRight;
    const isInstalling = installState.phase === 'downloading'
        || installState.phase === 'verifying'
        || installState.phase === 'extracting';
    const downloadPct = installState.totalBytes && installState.totalBytes > 0
        ? Math.min(100, Math.round((installState.downloadedBytes / installState.totalBytes) * 100))
        : null;
    const installPhaseLabel = installState.phase === 'verifying'
        ? labels.welcomeFreeVerifying
        : installState.phase === 'extracting'
            ? labels.welcomeFreeExtracting
            : labels.welcomeFreeDownloading;

    return (
        <section className="desktop-welcome-empty xratu-onboarding" aria-label={labels.welcomeTitle}>
            <div className="desktop-welcome-aurora" aria-hidden="true" />
            <div className={`xratu-onboarding-shell${freePresetOpen ? ' is-free-preset' : ''}`}>
                {/* Top bar: Xratu Brand Mark + Instant Persian/English switcher */}
                <header className="xratu-onboarding-top">
                    <span className="xratu-onboarding-brand">
                        <span className="xratu-onboarding-logo-halo" aria-hidden="true">
                            <XratuLogo size={28} strokeWidth={72} className="desktop-welcome-logo" />
                        </span>
                        <span dir="ltr">Xratu</span>
                    </span>
                    <div className="xratu-onboarding-top-controls">
                        <div className="xratu-onboarding-lang" role="group" aria-label={t('settingsLanguage')}>
                            <button
                                type="button"
                                className={`xratu-onboarding-lang-chip${language === 'fa' ? ' is-active' : ''}`}
                                aria-pressed={language === 'fa'}
                                disabled={working}
                                onClick={() => onSetLocale('fa')}
                            >
                                فارسی
                            </button>
                            <button
                                type="button"
                                className={`xratu-onboarding-lang-chip${language === 'en' ? ' is-active' : ''}`}
                                aria-pressed={language === 'en'}
                                disabled={working}
                                onClick={() => onSetLocale('en')}
                            >
                                English
                            </button>
                        </div>
                        {/* Space reserved for a future dedicated light/dark mode toggle */}
                    </div>
                </header>

                {/* Crisp 3-step progress ribbon (hidden during focused single-step OpenCode wizard) */}
                {!freePresetOpen && (
                    <ol className="xratu-onboarding-steps" aria-label={labels.welcomeTitle}>
                        {steps.map((step, index) => {
                            const isCurrent = index === currentStep;
                            const isClickable = index === 0 || index === 1;
                            return (
                                <li
                                    key={step.key}
                                    className={step.done && !isCurrent ? 'is-done' : isCurrent ? 'is-current' : ''}
                                    aria-current={isCurrent ? 'step' : undefined}
                                >
                                    {isClickable ? (
                                        <button
                                            type="button"
                                            className="xratu-onboarding-step-btn"
                                            onClick={() => {
                                                setFreePresetOpen(false);
                                                setManualStep(index === 0 ? 'connect' : 'workspace');
                                            }}
                                        >
                                            <span className="xratu-onboarding-step-num" aria-hidden="true" dir="ltr">
                                                {step.done && !isCurrent ? <Check size={10} strokeWidth={2.6} /> : index + 1}
                                            </span>
                                            <span>{step.label}</span>
                                        </button>
                                    ) : (
                                        <span className="xratu-onboarding-step-label">
                                            <span className="xratu-onboarding-step-num" aria-hidden="true" dir="ltr">
                                                {index + 1}
                                            </span>
                                            <span>{step.label}</span>
                                        </span>
                                    )}
                                </li>
                            );
                        })}
                    </ol>
                )}

                {freePresetOpen ? (
                    /* ═══════════════════════════════════════════════════════════════ */
                    /* GUIDED PRESET: ONE STEP AT A TIME · MINIMAL TEXT & BORDERS      */
                    /* Centered action hierarchy matching Linear / Apple / T3 Code     */
                    /* ═══════════════════════════════════════════════════════════════ */
                    <div className="xratu-free-setup">
                        {freeSubStep === 'engine' && (
                            <div className="xratu-free-stage">
                                <div className="xratu-free-stage-head">
                                    <h1 ref={freeStepHeadingRef} tabIndex={-1}>{labels.welcomeFreeStepEngineTitle}</h1>
                                    <p>{opencodeInstalled ? labels.welcomeFreeStepEngineReady : labels.welcomeFreeStepEngineMissing}</p>
                                    {opencodeInstalled && (opencodeEngine?.version || installState.version) && (
                                        <span className="xratu-free-meta-pill" dir="ltr">
                                            <Check size={12} strokeWidth={2.5} aria-hidden="true" />
                                            <span>v{(opencodeEngine?.version || installState.version || '').replace(/^opencode\s+/i, '').replace(/^v/i, '')}</span>
                                        </span>
                                    )}
                                </div>

                                {isInstalling && (
                                    <div className="xratu-free-install-progress" role="status">
                                        <div className="xratu-free-progress-track">
                                            <div
                                                className={`xratu-free-progress-fill${downloadPct === null ? ' is-indeterminate' : ''}`}
                                                style={downloadPct !== null ? { inlineSize: `${downloadPct}%` } : undefined}
                                            />
                                        </div>
                                        <div className="xratu-free-install-meta">
                                            <span>
                                                <LoaderCircle size={12} className="spinning" aria-hidden="true" /> {installPhaseLabel}
                                            </span>
                                            <span dir="ltr">
                                                {(installState.downloadedBytes / (1024 * 1024)).toFixed(1)}
                                                {installState.totalBytes ? ` / ${(installState.totalBytes / (1024 * 1024)).toFixed(1)} MB` : ' MB'}
                                            </span>
                                        </div>
                                    </div>
                                )}

                                {installState.phase === 'error' && installState.error && (
                                    <div className="xratu-free-inline-msg is-error" role="alert" dir="auto">
                                        {installState.error}
                                    </div>
                                )}

                                <div className="xratu-free-actions">
                                    {isInstalling ? (
                                        <button
                                            type="button"
                                            className="xratu-free-btn-link"
                                            onClick={() => void handleCancelDownload()}
                                        >
                                            <X size={13} aria-hidden="true" />
                                            <span>{labels.welcomeFreeCancelDownload}</span>
                                        </button>
                                    ) : opencodeInstalled ? (
                                        <button
                                            type="button"
                                            className="settings-primary-action xratu-free-btn-primary"
                                            onClick={() => setFreeSubStep('proxy')}
                                        >
                                            <span>{labels.welcomeFreeNextBtn}</span>
                                            <ForwardIcon size={14} aria-hidden="true" />
                                        </button>
                                    ) : (
                                        <button
                                            type="button"
                                            className="settings-primary-action xratu-free-btn-primary"
                                            onClick={() => void handleDownloadOpenCode()}
                                        >
                                            <Download size={14} aria-hidden="true" />
                                            <span>{installState.phase === 'error' ? labels.welcomeFreeRetryDownload : labels.welcomeFreeDownloadBtn}</span>
                                        </button>
                                    )}
                                    {!isInstalling && (
                                        <button
                                            type="button"
                                            className="xratu-free-btn-link"
                                            onClick={() => setFreePresetOpen(false)}
                                        >
                                            <BackIcon size={13} aria-hidden="true" />
                                            <span>{labels.welcomeFreeBackBtn}</span>
                                        </button>
                                    )}
                                </div>
                            </div>
                        )}

                        {freeSubStep === 'proxy' && (
                            <div className="xratu-free-stage">
                                <div className="xratu-free-stage-head">
                                    <h1 ref={freeStepHeadingRef} tabIndex={-1}>{labels.welcomeFreeStepProxyTitle}</h1>
                                    <p>{labels.welcomeFreeStepProxyHint}</p>
                                    {enabledProxyNodes.length > 0 && (
                                        <div className="xratu-free-proxy-ready-row">
                                            <span className="xratu-free-meta-pill is-accent" dir="auto">
                                                <Check size={12} strokeWidth={2.5} aria-hidden="true" />
                                                <span>{enabledProxyNodes.length} {labels.welcomeFreeStepProxyReady}</span>
                                            </span>
                                            <button
                                                type="button"
                                                className="xratu-free-btn-link is-compact"
                                                disabled={huntingIp}
                                                onClick={() => void handleQuickHuntOpenCode()}
                                            >
                                                {huntingIp ? <LoaderCircle size={12} className="spinning" /> : <Radar size={12} />}
                                                <span>{labels.proxySmartFindCleanBtn}</span>
                                            </button>
                                        </div>
                                    )}
                                </div>

                                {externalScan && externalScan.items.length > 0 ? (
                                    <div className="xratu-free-ext-list">
                                        {externalScan.items.map((item) => {
                                            const checked = selectedExternalIds.has(item.id);
                                            return (
                                                <label key={item.id} className="xratu-free-ext-item">
                                                    <input
                                                        type="checkbox"
                                                        checked={checked}
                                                        onChange={(e) => {
                                                            setSelectedExternalIds((prev) => {
                                                                const next = new Set(prev);
                                                                if (e.target.checked) next.add(item.id);
                                                                else next.delete(item.id);
                                                                return next;
                                                            });
                                                        }}
                                                    />
                                                    <span className="xratu-free-meta-pill" dir="ltr">{item.client}</span>
                                                    <strong dir="auto">{item.name}</strong>
                                                    {item.nodeCount > 0 && (
                                                        <span className="xratu-free-ext-count" dir="auto">
                                                            {item.nodeCount} {labels.proxySubNodesCount}
                                                        </span>
                                                    )}
                                                </label>
                                            );
                                        })}
                                        <div className="xratu-free-actions is-tight">
                                            <button
                                                type="button"
                                                className="settings-primary-action xratu-free-btn-primary"
                                                disabled={committingExternal || selectedExternalIds.size === 0}
                                                onClick={() => void handleCommitExternalImport()}
                                            >
                                                {committingExternal ? <LoaderCircle size={14} className="spinning" /> : <Download size={14} />}
                                                <span>{labels.proxyImportClientsCommitBtn} ({selectedExternalIds.size})</span>
                                            </button>
                                            <button
                                                type="button"
                                                className="xratu-free-btn-link"
                                                disabled={committingExternal}
                                                onClick={() => setExternalScan(null)}
                                            >
                                                {labels.cancel}
                                            </button>
                                        </div>
                                    </div>
                                ) : (
                                    <>
                                        <div className="xratu-free-paste-row">
                                            <input
                                                type="text"
                                                dir={pasteSource ? 'ltr' : 'auto'}
                                                spellCheck={false}
                                                value={pasteSource}
                                                placeholder={labels.welcomeFreeProxyPastePlaceholder}
                                                aria-label={labels.welcomeFreeProxyPasteLabel}
                                                disabled={importingSub}
                                                onChange={(e) => setPasteSource(e.target.value)}
                                                onKeyDown={(e) => {
                                                    if (e.key === 'Enter' && pasteSource.trim()) {
                                                        e.preventDefault();
                                                        void handlePasteImport();
                                                    }
                                                }}
                                            />
                                            <button
                                                type="button"
                                                className="xratu-free-paste-btn"
                                                disabled={importingSub || !pasteSource.trim()}
                                                onClick={() => void handlePasteImport()}
                                            >
                                                {importingSub ? <LoaderCircle size={13} className="spinning" /> : <Plus size={13} />}
                                                <span>{importingSub ? labels.proxyImportingBtn : labels.proxyImportBtn}</span>
                                            </button>
                                        </div>

                                        {proxyNotice && (
                                            <div className={`xratu-free-inline-msg is-${proxyNotice.tone}`} role="status" dir="auto">
                                                {proxyNotice.text}
                                            </div>
                                        )}

                                        <div className="xratu-free-actions">
                                            {enabledProxyNodes.length > 0 ? (
                                                <>
                                                    <button
                                                        type="button"
                                                        className="settings-primary-action xratu-free-btn-primary"
                                                        onClick={() => setFreeSubStep('models')}
                                                    >
                                                        <span>{labels.welcomeFreeNextBtn}</span>
                                                        <ForwardIcon size={14} aria-hidden="true" />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="xratu-free-btn-secondary"
                                                        disabled={scanningClients || committingExternal}
                                                        onClick={() => void handleScanVpnClients()}
                                                    >
                                                        {scanningClients ? <LoaderCircle size={13} className="spinning" /> : <Download size={13} />}
                                                        <span>{labels.welcomeFreeProxyScanBtn}</span>
                                                    </button>
                                                </>
                                            ) : (
                                                <>
                                                    <button
                                                        type="button"
                                                        className="settings-primary-action xratu-free-btn-primary"
                                                        disabled={scanningClients || committingExternal}
                                                        onClick={() => void handleScanVpnClients()}
                                                    >
                                                        {scanningClients ? <LoaderCircle size={14} className="spinning" /> : <Download size={14} />}
                                                        <span>{labels.welcomeFreeProxyScanBtn}</span>
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="xratu-free-btn-secondary"
                                                        onClick={() => setFreeSubStep('models')}
                                                    >
                                                        <span>{labels.welcomeFreeSkipBtn}</span>
                                                        <ForwardIcon size={13} aria-hidden="true" />
                                                    </button>
                                                </>
                                            )}
                                            <button
                                                type="button"
                                                className="xratu-free-btn-link"
                                                onClick={() => {
                                                    if (freeInitialStep === 'proxy') setFreePresetOpen(false);
                                                    else setFreeSubStep('engine');
                                                }}
                                            >
                                                <BackIcon size={13} aria-hidden="true" />
                                                <span>{labels.welcomeFreeBackBtn}</span>
                                            </button>
                                        </div>
                                    </>
                                )}
                            </div>
                        )}

                        {freeSubStep === 'models' && (
                            <div className="xratu-free-stage is-wide">
                                <div className="xratu-free-stage-head">
                                    <h1 ref={freeStepHeadingRef} tabIndex={-1}>{labels.welcomeFreeStepModelTitle}</h1>
                                    <p className="xratu-free-stage-sub-row">
                                        <span>{labels.welcomeFreeStepModelHint}</span>
                                        <button
                                            type="button"
                                            className="xratu-free-icon-btn xratu-refresh-btn"
                                            disabled={refreshingEngines}
                                            aria-label={labels.engineRefresh}
                                            title={labels.engineRefresh}
                                            onClick={() => void refreshCliEngines()}
                                        >
                                            <RefreshCw size={12} className={refreshingEngines ? 'spinning' : undefined} />
                                        </button>
                                    </p>
                                </div>

                                <div className="xratu-free-model-grid" role="radiogroup" aria-label={labels.welcomeFreeStepModelTitle}>
                                    {freeOpenCodeModels.map((model) => {
                                        const isSelected = selectedFreeModel === model.id;
                                        return (
                                            <button
                                                key={model.id}
                                                type="button"
                                                role="radio"
                                                aria-checked={isSelected}
                                                className={`xratu-free-model-chip${isSelected ? ' is-selected' : ''}`}
                                                onClick={() => setSelectedFreeModel(model.id)}
                                            >
                                                <span className="xratu-free-model-main" dir="ltr">
                                                    <strong>{formatModelDisplayName(model.id, model.label)}</strong>
                                                </span>
                                                {isSelected && <Check size={14} className="xratu-free-model-check" aria-hidden="true" />}
                                            </button>
                                        );
                                    })}
                                </div>

                                <div className="xratu-free-actions">
                                    <button
                                        type="button"
                                        className="settings-primary-action xratu-free-btn-primary"
                                        disabled={!opencodeInstalled || finishingPreset}
                                        onClick={() => void handleFinishFreePreset()}
                                    >
                                        {finishingPreset ? <LoaderCircle size={14} className="spinning" /> : <Check size={14} />}
                                        <span>{labels.welcomeFreeFinishBtn}</span>
                                    </button>
                                    <button
                                        type="button"
                                        className="xratu-free-btn-link"
                                        disabled={finishingPreset}
                                        onClick={() => {
                                            if (freeInitialStep === 'models') setFreePresetOpen(false);
                                            else setFreeSubStep('proxy');
                                        }}
                                    >
                                        <BackIcon size={13} aria-hidden="true" />
                                        <span>{labels.welcomeFreeBackBtn}</span>
                                    </button>
                                </div>
                            </div>
                        )}

                        {/* Quiet minimal step dots - no future step text shown */}
                        <div className="xratu-free-dots" aria-hidden="true">
                            {(['engine', 'proxy', 'models'] as const).map((stepId) => {
                                const order = { engine: 0, proxy: 1, models: 2 };
                                const isCurrent = freeSubStep === stepId;
                                const isDone = order[stepId] < order[freeSubStep];
                                return (
                                    <span
                                        key={stepId}
                                        className={`xratu-free-dot${isCurrent ? ' is-current' : isDone ? ' is-done' : ''}`}
                                    />
                                );
                            })}
                        </div>
                    </div>
                ) : activeStep === 'connect' ? (
                    <>
                        {/* Step 1: Connect - purely connection, provider, CLI & local model choices */}
                        <div className="xratu-onboarding-paths">
                            <button
                                type="button"
                                className="xratu-onboarding-path xratu-onboarding-free-preset"
                                disabled={working}
                                ref={freePresetTriggerRef}
                                onClick={openFreePreset}
                            >
                                <span className="xratu-onboarding-path-icon is-free">
                                    <ProviderIcon id="opencode" label="OpenCode" />
                                </span>
                                <span className="xratu-onboarding-path-copy">
                                    <strong>
                                        <span>{labels.welcomeConnectFreeOpenCode}</span>
                                        <span className="xratu-onboarding-rec">{labels.welcomeConnectFreeOpenCodeBadge}</span>
                                    </strong>
                                    <span>{labels.welcomeConnectFreeOpenCodeHint}</span>
                                </span>
                                <ChevronRight size={15} className={`xratu-onboarding-chevron${language === 'fa' ? ' rtl-flip' : ''}`} aria-hidden="true" />
                            </button>

                            <button
                                type="button"
                                className="xratu-onboarding-path"
                                disabled={working}
                                onClick={() => onOpenSettings('models')}
                            >
                                <span className="xratu-onboarding-path-icon">
                                    <KeyRound size={18} aria-hidden="true" />
                                </span>
                                <span className="xratu-onboarding-path-copy">
                                    <strong>
                                        <span>{labels.welcomeConnectApiCard}</span>
                                        {connectionsCount > 0 && (
                                            <span className="xratu-onboarding-rec">
                                                {`${connectionsCount} ${connectionsCount === 1 ? labels.welcomeConnectionReady : labels.welcomeConnectionsReady}`}
                                            </span>
                                        )}
                                    </strong>
                                    <span>{labels.welcomeConnectApiCardHint}</span>
                                </span>
                                <ChevronRight size={15} className={`xratu-onboarding-chevron${language === 'fa' ? ' rtl-flip' : ''}`} aria-hidden="true" />
                            </button>

                            <button
                                type="button"
                                className="xratu-onboarding-path"
                                disabled={working}
                                onClick={() => onOpenSettings('engines')}
                            >
                                <span className="xratu-onboarding-path-icon">
                                    <Cpu size={18} aria-hidden="true" />
                                </span>
                                <span className="xratu-onboarding-path-copy">
                                    <strong>
                                        <span>{labels.welcomeCliEngines}</span>
                                        {readyCli.length > 0 && (
                                            <span className="xratu-onboarding-tile-logos" dir="ltr">
                                                {readyCli.map((eng) => (
                                                    <span key={eng.id} className="xratu-onboarding-engine-pill">
                                                        <ProviderIcon id={eng.id} label={eng.label} />
                                                        <span>{eng.id === 'claude' ? 'Claude' : eng.id === 'codex' ? 'Codex' : eng.id === 'antigravity' ? 'Antigravity' : 'OpenCode'}</span>
                                                    </span>
                                                ))}
                                            </span>
                                        )}
                                    </strong>
                                    <span>{labels.welcomeCliEnginesNone}</span>
                                </span>
                                <ChevronRight size={15} className={`xratu-onboarding-chevron${language === 'fa' ? ' rtl-flip' : ''}`} aria-hidden="true" />
                            </button>

                            <button
                                type="button"
                                className="xratu-onboarding-path"
                                disabled={working}
                                onClick={() => onOpenSettings('models')}
                            >
                                <span className="xratu-onboarding-path-icon">
                                    <Laptop size={18} aria-hidden="true" />
                                </span>
                                <span className="xratu-onboarding-path-copy">
                                    <strong>
                                        <span>{labels.welcomeConnectLocalCard}</span>
                                        {localRuntimes.length > 0 && (
                                            <span className="xratu-onboarding-rec" dir="ltr">
                                                {localRuntimes.map((r) => r.name).join(' · ')}
                                            </span>
                                        )}
                                    </strong>
                                    <span>{labels.welcomeConnectLocalCardHint}</span>
                                </span>
                                <ChevronRight size={15} className={`xratu-onboarding-chevron${language === 'fa' ? ' rtl-flip' : ''}`} aria-hidden="true" />
                            </button>
                        </div>

                        <footer className="xratu-onboarding-footer is-centered">
                            <button
                                type="button"
                                className="settings-primary-action xratu-onboarding-next-btn xratu-free-btn-primary"
                                disabled={working}
                                onClick={() => setManualStep('workspace')}
                            >
                                <span>{labels.welcomeSkipToWorkspace}</span>
                                <ForwardIcon size={14} aria-hidden="true" />
                            </button>
                            <button
                                type="button"
                                className="xratu-free-btn-link"
                                onClick={() => onOpenSettings('appearance')}
                            >
                                <Settings size={13} />
                                <span>{labels.settings}</span>
                            </button>
                        </footer>
                    </>
                ) : (
                    <>
                        {/* Step 2: Workspace - purely project folder, Git clone/init, or scratch chat */}
                        <div className="xratu-onboarding-heading">
                            <h1 ref={workspaceHeadingRef} tabIndex={-1}>{labels.welcomeSkipToWorkspace}</h1>
                            <p>{labels.choosePrompt}</p>
                        </div>

                        <div className="xratu-onboarding-paths">
                            <button
                                type="button"
                                className="xratu-onboarding-path primary desktop-welcome-cta"
                                aria-disabled={working}
                                onClick={onOpenFolder}
                            >
                                <span className="xratu-onboarding-path-icon">
                                    <FolderOpen size={19} aria-hidden="true" />
                                </span>
                                <span className="xratu-onboarding-path-copy">
                                    <strong>
                                        <span>{labels.openFolder}</span>
                                        <span className="xratu-onboarding-rec">{labels.welcomeRecommended}</span>
                                    </strong>
                                    <span>{labels.welcomeOpenFolderHint}</span>
                                </span>
                                <ChevronRight size={15} className={`xratu-onboarding-chevron${language === 'fa' ? ' rtl-flip' : ''}`} aria-hidden="true" />
                            </button>

                            <button
                                type="button"
                                className="xratu-onboarding-path"
                                disabled={working}
                                onClick={onOpenAddProject}
                            >
                                <span className="xratu-onboarding-path-icon">
                                    <FolderGit2 size={19} aria-hidden="true" />
                                </span>
                                <span className="xratu-onboarding-path-copy">
                                    <strong>{labels.welcomeCloneOrNew}</strong>
                                    <span>{labels.welcomeCloneOrNewHint}</span>
                                </span>
                                <ChevronRight size={15} className={`xratu-onboarding-chevron${language === 'fa' ? ' rtl-flip' : ''}`} aria-hidden="true" />
                            </button>

                            <button
                                type="button"
                                className="xratu-onboarding-path desktop-welcome-scratch"
                                disabled={working}
                                onClick={onOpenScratch}
                            >
                                <span className="xratu-onboarding-path-icon">
                                    <SquarePen size={19} aria-hidden="true" />
                                </span>
                                <span className="xratu-onboarding-path-copy">
                                    <strong>{labels.startWithoutProject}</strong>
                                    <span>{labels.welcomeScratchHint}</span>
                                </span>
                                <ChevronRight size={15} className={`xratu-onboarding-chevron${language === 'fa' ? ' rtl-flip' : ''}`} aria-hidden="true" />
                            </button>
                        </div>

                        <footer className="xratu-onboarding-footer is-centered">
                            <button
                                type="button"
                                className="xratu-free-btn-link"
                                onClick={() => setManualStep('connect')}
                            >
                                <BackIcon size={13} aria-hidden="true" />
                                <span>{labels.welcomeStepConnect}</span>
                            </button>
                        </footer>
                    </>
                )}
            </div>
        </section>
    );
}
