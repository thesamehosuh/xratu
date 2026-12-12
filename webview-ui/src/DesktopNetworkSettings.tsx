import {
    Activity, AlertTriangle, Check, ChevronDown, ChevronUp, Download, FolderOpen, Globe, LoaderCircle, PlugZap, Plus, Radar,
    RefreshCw, RotateCw, Search, Server, ShieldCheck, Sliders, Trash2, WifiOff, X, Zap,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ErrorCode, Locale, Snapshot } from '../../desktop/shared/contracts';
import { isCliEngineEnabled } from '../../desktop/shared/orchestration-contracts';
import { isOpenCodeFreeModel } from '../../packages/engine/src/engines/cliEngines';
import { normalizeOpenCodeModelSlug } from '../../packages/engine/src/network/smartHunter';
import { useProxyNodes } from './useProxyNodes';
import {
    defaultNetworkConfig,
    normalizeBuiltinProxyConfig,
    type BuiltInProxyStatus,
    type DetectedProxyGroup,
    type ExternalProxyImportItem,
    type NetworkConfig,
    type NetworkStatus,
    type ProxyMode,
    type ProxyNodeView,
    type ProxyRouteSpec,
    type ProxySource,
    type ProxySubsystem,
    type ResolvedBuiltinProxyConfig,
    type TlsFragmentMode,
} from '../../desktop/shared/network';
import { strings } from '../../desktop/shared/strings';
import { AnimatedBeamWire, MotionTransitionPanel, useSlidingIndicator } from './components/motion/primitives';
import { Dropdown } from './components/Dropdown';
import { ProxyRoutePicker } from './components/ProxyRoutePicker';
import { InfoTip, SettingsEmptyState, SettingsRow, SettingsSegmented, SettingsSwitch } from './components/SettingsControls';
import { t, tf } from './i18n';

type Scheme = 'http' | 'https' | 'socks5';
type ProxyPageTab = 'engine' | 'settings';
type NodeFilter = 'all' | 'online' | 'clean';
type NodeSort = 'default' | 'latency' | 'name';

export interface ServerDraft {
    scheme: Scheme;
    host: string;
    port: string;
    /** Exact original trimmed URL from the baseline, cleared when the user edits scheme/host/port
     *  so untouched redacted URLs (e.g. with trailing `/`) round-trip verbatim and preserve credentials. */
    raw?: string;
}

export function splitProxyUrl(url: string): ServerDraft {
    const trimmed = (url ?? '').trim();
    const match = /^(https?|socks5):\/\/((?:[^/@]*@)?(?:\[[^\]]+\]|[^/:@]+))(?::(\d+))?(?:[/?#]|$)/i.exec(trimmed);
    if (!match) {
        return {
            scheme: 'http',
            host: trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/.*$/, ''),
            port: '',
            ...(trimmed ? { raw: trimmed } : {}),
        };
    }
    const lower = match[1].toLowerCase();
    const scheme: Scheme = lower === 'https' || lower === 'socks5' ? lower : 'http';
    return {
        scheme,
        host: match[2],
        port: match[3] ?? '',
        ...(trimmed ? { raw: trimmed } : {}),
    };
}

export function joinProxyUrl(draft: ServerDraft): string {
    if (draft.raw !== undefined) return draft.raw;
    const host = draft.host.trim();
    if (!host) return '';
    const port = draft.port.trim();
    return `${draft.scheme}://${host}${port ? `:${port}` : ''}`;
}

function formatGb(bytes: number): string {
    const gb = bytes / (1024 * 1024 * 1024);
    return gb >= 10 ? `${gb.toFixed(1)} GB` : `${gb.toFixed(2)} GB`;
}

function formatShortDate(ts: number, locale: Locale): string {
    try {
        return new Intl.DateTimeFormat(locale === 'fa' ? 'fa-IR' : 'en-US', {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
        }).format(new Date(ts));
    } catch {
        return new Date(ts).toISOString().slice(0, 10);
    }
}

function formatCooldownRemaining(cooldownUntil: number | null, now: number): string {
    if (!cooldownUntil || cooldownUntil <= now) return '';
    const mins = Math.max(1, Math.ceil((cooldownUntil - now) / 60_000));
    if (mins >= 60) {
        const hrs = Math.floor(mins / 60);
        const rem = mins % 60;
        return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
    }
    return `${mins}m`;
}

const SOURCE_KEYS: Record<ProxySource, Parameters<typeof t>[0]> = {
    builtin: 'proxySourceBuiltin',
    setting: 'proxySourceSetting',
    vscode: 'proxySourceVscode',
    env: 'proxySourceEnv',
    system: 'proxySourceSystem',
    none: 'proxySourceNone',
};

export function DesktopNetworkSettings({
    snapshot,
    proxyStatus: externalProxyStatus,
    activeEndpoint,
    autoScanClients,
    language,
    onSnapshotChange,
    onSavedToast,
}: {
    snapshot?: Snapshot;
    proxyStatus?: BuiltInProxyStatus | null;
    activeEndpoint?: string;
    autoScanClients?: boolean;
    language: Locale;
    onSnapshotChange: (next: Snapshot) => void;
    onSavedToast?: (message?: string) => void;
}) {
    const labels = strings[language];
    const savedConfig: NetworkConfig = snapshot?.network ?? defaultNetworkConfig;

    const [activeTab, setActiveTab] = useState<ProxyPageTab>(() => (
        autoScanClients ? 'engine' : (savedConfig.offline || savedConfig.proxyMode === 'custom' ? 'settings' : 'engine')
    ));

    const [status, setStatus] = useState<NetworkStatus>();
    const [localProxyStatus, setLocalProxyStatus] = useState<BuiltInProxyStatus | null>(externalProxyStatus ?? null);
    const proxyStatus = localProxyStatus ?? externalProxyStatus ?? null;

    const [mode, setMode] = useState<ProxyMode>(savedConfig.proxyMode);
    const [draft, setDraft] = useState<ServerDraft>(() => splitProxyUrl(savedConfig.proxyUrl));
    const [noProxy, setNoProxy] = useState(savedConfig.noProxy);
    const [offline, setOffline] = useState(savedConfig.offline);
    const [builtinCfg, setBuiltinCfg] = useState<ResolvedBuiltinProxyConfig>(() => normalizeBuiltinProxyConfig(savedConfig.builtin));
    const [saving, setSaving] = useState(false);
    const [justSaved, setJustSaved] = useState(false);
    const [error, setError] = useState<ErrorCode>();
    const [studioMessage, setStudioMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

    const [detecting, setDetecting] = useState(false);
    const [candidates, setCandidates] = useState<DetectedProxyGroup[] | null>(null);
    const [testing, setTesting] = useState(false);
    const [testResult, setTestResult] = useState<{ ok: boolean; detailKey?: string; params?: Record<string, string> } | null>(null);

    // Built-in Proxy Engine & Nodes local state
    const [importOpen, setImportOpen] = useState(() => (externalProxyStatus?.subscriptions.length ?? 0) === 0);
    const [importSource, setImportSource] = useState('');
    const [importName, setImportName] = useState('');
    const [importFetchRoute, setImportFetchRoute] = useState<'auto' | 'direct' | 'proxy'>('auto');
    const [importing, setImporting] = useState(false);
    const [scanningClients, setScanningClients] = useState(false);
    const [externalScan, setExternalScan] = useState<{ token: string; items: ExternalProxyImportItem[] } | null>(null);
    const [selectedExternalIds, setSelectedExternalIds] = useState<Set<string>>(() => new Set());
    const [committingExternal, setCommittingExternal] = useState(false);
    const [refreshingSubIds, setRefreshingSubIds] = useState<Set<string>>(() => new Set());
    const [refreshingAll, setRefreshingAll] = useState(false);

    const [nodeSearch, setNodeSearch] = useState('');
    const [nodeFilter, setNodeFilter] = useState<NodeFilter>('all');
    const [nodeSort, setNodeSort] = useState<NodeSort>('default');
    const [testingNodes, setTestingNodes] = useState(false);
    const [pingingNodeId, setPingingNodeId] = useState<string | null>(null);
    const [huntingNodes, setHuntingNodes] = useState(false);
    const [coreBusy, setCoreBusy] = useState(false);

    const [advancedOpen, setAdvancedOpen] = useState(false);
    const initialCustomBin = normalizeBuiltinProxyConfig(savedConfig.builtin).customBinaryPath;
    const [customBinDraft, setCustomBinDraft] = useState(initialCustomBin);
    const lastSavedCustomBinRef = useRef(initialCustomBin);
    const customBinInputRef = useRef<HTMLInputElement>(null);
    const extPanelRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!externalProxyStatus) return;
        setLocalProxyStatus(externalProxyStatus);
        setBuiltinCfg(externalProxyStatus.builtinConfig);
        const savedBin = externalProxyStatus.builtinConfig.customBinaryPath;
        if (savedBin !== lastSavedCustomBinRef.current) {
            lastSavedCustomBinRef.current = savedBin;
            setCustomBinDraft(savedBin);
        }
    }, [externalProxyStatus]);

    const refreshState = useCallback(async () => {
        const [netReply, proxyReply] = await Promise.all([
            window.workspace.getNetworkState().catch(() => undefined),
            window.workspace.proxyGetStatus().catch(() => undefined),
        ]);
        if (netReply?.status === 'networkState') {
            setStatus(netReply.state);
            setMode(netReply.state.config.proxyMode);
            setDraft(splitProxyUrl(netReply.state.config.proxyUrl));
            setNoProxy(netReply.state.config.noProxy);
            setOffline(netReply.state.config.offline);
            const norm = normalizeBuiltinProxyConfig(netReply.state.config.builtin);
            setBuiltinCfg(norm);
            if (norm.customBinaryPath !== lastSavedCustomBinRef.current) {
                lastSavedCustomBinRef.current = norm.customBinaryPath;
                setCustomBinDraft(norm.customBinaryPath);
            }
        }
        if (proxyReply?.status === 'proxyStatus') {
            setLocalProxyStatus(proxyReply.proxy);
            if (proxyReply.proxy.subscriptions.length === 0) {
                setImportOpen(true);
            }
        }
    }, []);

    const detect = useCallback(async () => {
        setDetecting(true);
        try {
            const reply = await window.workspace.detectLocalProxies();
            if (reply.status === 'detectedProxies') setCandidates(reply.groups);
        } catch {
            setCandidates([]);
        } finally {
            setDetecting(false);
        }
    }, []);

    useEffect(() => {
        void refreshState();
        void detect();
    }, [detect, refreshState]);

    const persistConfig = async (next: NetworkConfig, toastMessage?: string) => {
        setSaving(true);
        setError(undefined);
        setJustSaved(false);
        try {
            const reply = await window.workspace.saveNetworkConfig(next);
            if (reply.status === 'ok') {
                onSnapshotChange(reply.snapshot);
                setJustSaved(true);
                onSavedToast?.(toastMessage);
                await refreshState();
            } else if (reply.status === 'error') {
                setError(reply.code);
            }
        } catch {
            setError('serviceUnavailable');
        } finally {
            setSaving(false);
        }
    };

    const persistBuiltinPatch = async (patch: Partial<ResolvedBuiltinProxyConfig>, toastMessage?: string) => {
        const nextBuiltin: ResolvedBuiltinProxyConfig = { ...builtinCfg, ...patch };
        setBuiltinCfg(nextBuiltin);
        if (patch.customBinaryPath !== undefined) {
            lastSavedCustomBinRef.current = patch.customBinaryPath;
            setCustomBinDraft(patch.customBinaryPath);
        }
        await persistConfig({
            offline,
            proxyMode: mode,
            proxyUrl: joinProxyUrl(draft),
            noProxy: noProxy.trim(),
            builtin: nextBuiltin,
        }, toastMessage);
    };

    const runTest = async () => {
        setTesting(true);
        setTestResult(null);
        setError(undefined);
        try {
            const reply = await window.workspace.testNetworkRoute(activeEndpoint);
            if (reply.status === 'networkTest') {
                setTestResult({ ok: reply.ok, detailKey: reply.detailKey, params: reply.params });
            } else if (reply.status === 'error') {
                setError(reply.code);
            }
        } catch {
            setError('serviceUnavailable');
        } finally {
            setTesting(false);
        }
    };

    const handleRestartCore = async () => {
        setCoreBusy(true);
        setStudioMessage(null);
        try {
            const res = await window.workspace.proxyRestartCore();
            if (res.status === 'proxyStatus') {
                setLocalProxyStatus(res.proxy);
                await refreshState();
            } else if (res.status === 'error') {
                setStudioMessage({ tone: 'error', text: res.detail ?? labels[res.code] });
            }
        } catch {
            setStudioMessage({ tone: 'error', text: labels.serviceUnavailable });
        } finally {
            setCoreBusy(false);
        }
    };

    const handleApplyPendingReload = async () => {
        setCoreBusy(true);
        setStudioMessage(null);
        try {
            const res = await window.workspace.proxyApplyPendingReload();
            if (res.status === 'proxyStatus') {
                setLocalProxyStatus(res.proxy);
                onSavedToast?.();
            } else if (res.status === 'error') {
                setStudioMessage({ tone: 'error', text: res.detail ?? labels[res.code] });
            }
        } catch {
            setStudioMessage({ tone: 'error', text: labels.serviceUnavailable });
        } finally {
            setCoreBusy(false);
        }
    };

    const handleScanExternalClients = useCallback(async (chooseFolder = false) => {
        setScanningClients(true);
        setStudioMessage(null);
        try {
            const res = await window.workspace.proxyScanExternalClients(chooseFolder);
            if (res.status === 'proxyExternalScan') {
                setExternalScan({ token: res.token, items: res.items });
                setSelectedExternalIds(new Set(res.items.filter((it) => !it.alreadyImported).map((it) => it.id)));
                if (res.items.length === 0) {
                    setStudioMessage({ tone: 'error', text: labels.proxyImportClientsEmpty });
                } else {
                    window.setTimeout(() => {
                        extPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                    }, 40);
                }
            } else if (res.status === 'error') {
                setStudioMessage({ tone: 'error', text: res.detail ?? labels[res.code] });
            }
        } catch {
            setStudioMessage({ tone: 'error', text: labels.serviceUnavailable });
        } finally {
            setScanningClients(false);
        }
    }, [labels]);

    const autoScannedRef = useRef(false);
    useEffect(() => {
        if (!autoScanClients || autoScannedRef.current) return;
        autoScannedRef.current = true;
        setActiveTab('engine');
        void handleScanExternalClients();
    }, [autoScanClients, handleScanExternalClients]);

    const activateBuiltinIfDefault = async () => {
        if (mode === 'auto' && !offline) {
            setMode('builtin');
            await persistConfig({
                offline: false,
                proxyMode: 'builtin',
                proxyUrl: joinProxyUrl(draft),
                noProxy: noProxy.trim(),
                builtin: builtinCfg,
            });
        }
    };

    const handleCommitExternalImport = async () => {
        if (!externalScan || selectedExternalIds.size === 0) return;
        setCommittingExternal(true);
        setStudioMessage(null);
        try {
            const res = await window.workspace.proxyCommitExternalImport({
                token: externalScan.token,
                itemIds: [...selectedExternalIds],
            });
            if (res.status === 'proxyStatus') {
                setLocalProxyStatus(res.proxy);
                setExternalScan(null);
                setSelectedExternalIds(new Set());
                setImportOpen(false);
                await activateBuiltinIfDefault();
                const skippedPart = res.skippedCount ? ` (${res.skippedCount} ${labels.proxyImportSkippedSuffix})` : '';
                const msg = `${labels.proxyImportSuccess}: ${res.importedCount ?? 0}${skippedPart}`;
                setStudioMessage({ tone: 'ok', text: msg });
                onSavedToast?.(msg);
            } else if (res.status === 'error') {
                setStudioMessage({ tone: 'error', text: res.detail ?? labels[res.code] });
            }
        } catch {
            setStudioMessage({ tone: 'error', text: labels.serviceUnavailable });
        } finally {
            setCommittingExternal(false);
        }
    };

    const handleImport = async () => {
        if (!importSource.trim()) return;
        setImporting(true);
        setStudioMessage(null);
        try {
            const res = await window.workspace.proxyAddSubscription({
                source: importSource.trim(),
                ...(importName.trim() ? { name: importName.trim() } : {}),
                fetchRoute: importFetchRoute,
            });
            if (res.status === 'proxyStatus') {
                setLocalProxyStatus(res.proxy);
                setImportSource('');
                setImportName('');
                setImportOpen(false);
                await activateBuiltinIfDefault();
                const skippedPart = res.skippedCount ? ` (${res.skippedCount} ${labels.proxyImportSkippedSuffix})` : '';
                const msg = `${labels.proxyImportSuccess}: ${res.importedCount ?? 0}${skippedPart}`;
                setStudioMessage({ tone: 'ok', text: msg });
                onSavedToast?.(msg);
            } else if (res.status === 'error') {
                setStudioMessage({ tone: 'error', text: res.detail ?? labels[res.code] });
            }
        } catch {
            setStudioMessage({ tone: 'error', text: labels.serviceUnavailable });
        } finally {
            setImporting(false);
        }
    };

    const handleRefreshSubscription = async (subId: string) => {
        setRefreshingSubIds((prev) => new Set(prev).add(subId));
        try {
            const res = await window.workspace.proxyRefreshSubscription(subId);
            if (res.status === 'proxyStatus') {
                setLocalProxyStatus(res.proxy);
            } else if (res.status === 'error') {
                setStudioMessage({ tone: 'error', text: res.detail ?? labels[res.code] });
            }
        } catch {
            setStudioMessage({ tone: 'error', text: labels.serviceUnavailable });
        } finally {
            setRefreshingSubIds((prev) => {
                const next = new Set(prev);
                next.delete(subId);
                return next;
            });
        }
    };

    const handleRefreshAllSubscriptions = async () => {
        const urlSubs = (proxyStatus?.subscriptions ?? []).filter((s) => s.sourceType === 'url' && s.enabled);
        if (urlSubs.length === 0) return;
        setRefreshingAll(true);
        try {
            for (const sub of urlSubs) {
                const res = await window.workspace.proxyRefreshSubscription(sub.id).catch(() => null);
                if (res?.status === 'proxyStatus') {
                    setLocalProxyStatus(res.proxy);
                }
            }
        } finally {
            setRefreshingAll(false);
        }
    };

    const handleRemoveSubscription = async (subId: string) => {
        setStudioMessage(null);
        try {
            const res = await window.workspace.proxyRemoveSubscription(subId);
            if (res.status === 'proxyStatus') {
                setLocalProxyStatus(res.proxy);
                if (res.proxy.subscriptions.length === 0) setImportOpen(true);
            } else if (res.status === 'error') {
                setStudioMessage({ tone: 'error', text: res.detail ?? labels[res.code] });
            }
        } catch {
            setStudioMessage({ tone: 'error', text: labels.serviceUnavailable });
        }
    };

    const handleTestNodes = async () => {
        setTestingNodes(true);
        try {
            const res = await window.workspace.proxyTestNodes({ target: 'general' });
            if (res.status === 'proxyStatus') {
                setLocalProxyStatus(res.proxy);
                if (res.proxy.coreState !== 'running') {
                    setStudioMessage({ tone: 'error', text: res.proxy.coreError ?? labels.proxyEngineNotRunningError });
                }
            } else if (res.status === 'error') {
                setStudioMessage({ tone: 'error', text: res.detail ?? labels[res.code] });
            }
        } catch {
            setStudioMessage({ tone: 'error', text: labels.serviceUnavailable });
        } finally {
            setTestingNodes(false);
        }
    };

    const handlePingSingleNode = async (nodeId: string) => {
        setPingingNodeId(nodeId);
        try {
            const res = await window.workspace.proxyTestNodes({ nodeIds: [nodeId], target: 'general', limit: 1 });
            if (res.status === 'proxyStatus') {
                setLocalProxyStatus(res.proxy);
            } else if (res.status === 'error') {
                setStudioMessage({ tone: 'error', text: res.detail ?? labels[res.code] });
            }
        } catch {
            setStudioMessage({ tone: 'error', text: labels.serviceUnavailable });
        } finally {
            setPingingNodeId((cur) => (cur === nodeId ? null : cur));
        }
    };

    const activeConnection = snapshot?.connections?.find(c => c.id === snapshot.activeConnectionId);
    const zenConnection = [activeConnection, ...(snapshot?.connections ?? [])].find(c =>
        c && isOpenCodeFreeModel({ engineId: 'xratu', endpoint: c.endpoint, model: c.model }));
    const cliModel = snapshot?.engineConfig?.cliModels?.opencode;
    const cliEnabled = isCliEngineEnabled(snapshot?.engineConfig, 'opencode');
    const useOpenCodeCli = cliEnabled && (snapshot?.engineConfig?.activeEngine === 'opencode' || !zenConnection);
    const selectedOpenCodeModel = normalizeOpenCodeModelSlug(useOpenCodeCli ? cliModel : zenConnection?.model);
    const hasOpenCodeConfigured = useOpenCodeCli
        ? isOpenCodeFreeModel({ engineId: 'opencode', model: selectedOpenCodeModel })
        : Boolean(zenConnection);

    const handleHuntOpenCode = async () => {
        setHuntingNodes(true);
        setStudioMessage(null);
        try {
            const res = await window.workspace.proxyFindWorkingNode({
                target: 'opencode',
                model: selectedOpenCodeModel, useOpenCodeCli,
            });
            if (res.status === 'proxyStatus') {
                setLocalProxyStatus(res.proxy);
                if (res.selectedNodeName && res.selectedNodeId) {
                    if (!res.proxy.builtinConfig.opencodeSmartRotation) {
                        const pin = await window.workspace.proxySetSubsystemRoute('threads',
                            res.selectedNodeId === 'DIRECT' ? 'direct' : `node:${res.selectedNodeId}`, 'opencode-free');
                        if (pin.status === 'error') {
                            setStudioMessage({ tone: 'error', text: pin.detail ?? labels[pin.code] });
                            return;
                        }
                        if (pin.status === 'proxyStatus') setLocalProxyStatus(pin.proxy);
                    }
                    setStudioMessage({ tone: 'ok', text: `${labels.proxyHuntSwitchedLabel} ${res.selectedNodeName}` });
                } else {
                    if (res.message === 'aborted') return;
                    const reason = res.message === 'core_not_running'
                        ? labels.proxyEngineNotRunningError
                        : res.message === 'timeout' ? labels.proxyHuntTimeout : labels.proxyHuntNoNodesError;
                    setStudioMessage({ tone: 'error', text: reason });
                }
            } else if (res.status === 'error') {
                setStudioMessage({ tone: 'error', text: res.detail ?? labels[res.code] });
            }
        } catch {
            setStudioMessage({ tone: 'error', text: labels.serviceUnavailable });
        } finally {
            setHuntingNodes(false);
        }
    };

    const composedUrl = useMemo(() => joinProxyUrl(draft), [draft]);
    const currentBaseline = status?.config ?? savedConfig;
    const dirty = mode !== currentBaseline.proxyMode
        || composedUrl !== currentBaseline.proxyUrl.trim()
        || noProxy.trim() !== currentBaseline.noProxy.trim();
    const socksWarn = mode === 'custom' && draft.scheme === 'socks5';

    const formatTestDetail = (result: { detailKey?: string; params?: Record<string, string> }) => {
        if (!result.detailKey) return '';
        if (result.detailKey === 'errOffline') return labels.errOffline;
        return tf(result.detailKey, result.params);
    };

    const subscriptions = useMemo(() => proxyStatus?.subscriptions ?? [], [proxyStatus?.subscriptions]);
    const enabledUrlSubsCount = useMemo(
        () => subscriptions.filter((s) => s.sourceType === 'url' && s.enabled).length,
        [subscriptions],
    );
    const allNodes = useProxyNodes(proxyStatus?.nodes, hasOpenCodeConfigured ? selectedOpenCodeModel : null, useOpenCodeCli);
    const enabledNodes = useMemo(() => allNodes.filter((n) => n.enabled), [allNodes]);
    const onlineNodesCount = useMemo(
        () => allNodes.filter((n) => n.enabled && n.latencyMs !== null).length,
        [allNodes],
    );
    const cleanNodesCount = useMemo(
        () => allNodes.filter((n) => n.enabled && n.opencodeStatus === 'clean').length,
        [allNodes],
    );

    const filteredNodes = useMemo(() => {
        const q = nodeSearch.trim().toLowerCase();
        const filtered = allNodes.filter((n: ProxyNodeView) => {
            if (nodeFilter === 'online' && (!n.enabled || n.latencyMs === null)) return false;
            if (nodeFilter === 'clean' && (!n.enabled || n.opencodeStatus !== 'clean')) return false;
            if (!q) return true;
            return `${n.name} ${n.region} ${n.protocol} ${n.serverMasked}`.toLowerCase().includes(q);
        });
        if (nodeSort === 'latency') {
            return [...filtered].sort((a, b) => {
                if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
                const aMs = a.latencyMs ?? 99_999;
                const bMs = b.latencyMs ?? 99_999;
                return aMs - bMs;
            });
        }
        if (nodeSort === 'name') {
            return [...filtered].sort((a, b) => a.name.localeCompare(b.name, language));
        }
        return filtered;
    }, [allNodes, language, nodeFilter, nodeSearch, nodeSort]);

    const coreState = proxyStatus?.coreState ?? 'stopped';
    const coreLabel = coreState === 'running'
        ? `${labels.proxyEngineRunning}${proxyStatus?.coreVersion ? ` · ${proxyStatus.coreVersion}` : ''}`
        : coreState === 'starting'
            ? labels.proxyEngineStarting
            : coreState === 'missing_binary'
                ? labels.proxyEngineMissing
                : coreState === 'error'
                    ? labels.proxyEngineError
                    : labels.proxyEngineStopped;

    const activeRouteDisplay = offline
        ? labels.networkOfflineTitle
        : mode === 'builtin' && coreState === 'running'
            ? (proxyStatus?.activeNodeName ?? t('proxyStatusDirect'))
            : (status?.resolvedUrl ?? t('proxyStatusDirect'));

    const subsystemsList: Array<{ id: ProxySubsystem; title: string }> = [
        { id: 'threads', title: labels.proxySubThreads },
        { id: 'downloads', title: labels.proxySubDownloads },
        { id: 'browser', title: labels.proxySubBrowser },
        { id: 'terminal', title: labels.proxySubTerminal },
        { id: 'git', title: labels.proxySubGit },
        { id: 'updates', title: labels.proxySubUpdates },
    ];

    const hunt = proxyStatus?.hunt ?? null;
    const isHuntingActive = Boolean(hunt?.active && hunt.phase === 'hunting' && (hunt.target !== 'opencode' || hasOpenCodeConfigured));
    const isBuiltinActive = mode === 'builtin' && !offline;
    const canTestNodes = isBuiltinActive && coreState === 'running' && enabledNodes.length > 0;
    const nowTs = Date.now();

    const jumpToBinarySetting = () => {
        setActiveTab('settings');
        setAdvancedOpen(true);
        window.setTimeout(() => {
            customBinInputRef.current?.focus();
            customBinInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 60);
    };

    const renderRouteMap = (showEngineActions: boolean) => {
        const subtitle = offline
            ? t('proxySourceSetting')
            : mode === 'builtin'
                ? coreLabel
                : status
                    ? t(SOURCE_KEYS[status.resolvedSource])
                    : '';
        const beamTone: 'active' | 'warning' | 'offline' | 'error' = offline
            ? 'offline'
            : mode === 'builtin'
                ? (coreState === 'error' || coreState === 'missing_binary'
                    ? 'error'
                    : coreState === 'starting' || proxyStatus?.pendingReload
                        ? 'warning'
                        : coreState === 'running' ? 'active' : 'offline')
                : mode === 'off' ? 'offline' : 'active';
        return (
            <div className={`route-map xratu-og-route-map xratu-telemetry-stage is-${beamTone}`} aria-label={t('miniRoute')}>
                <div className="xratu-telemetry-nodes">
                    <div className="route-node xratu-telemetry-node">
                        <span className="xratu-route-medallion" aria-hidden="true">
                            <PlugZap size={17} />
                        </span>
                        <span className="xratu-route-node-label">{t('miniApp')}</span>
                    </div>
                    <AnimatedBeamWire tone={beamTone} curvature={-11} />
                    <div className="route-node route-current xratu-telemetry-node is-hub">
                        <span className="xratu-route-medallion is-hub">
                            <span className="xratu-route-current-icon">
                                <Globe size={19} aria-hidden="true" />
                            </span>
                        </span>
                        <strong dir={status?.resolvedUrl && mode !== 'builtin' ? 'ltr' : 'auto'}>
                            {activeRouteDisplay}
                        </strong>
                        {subtitle && <span className="xratu-route-sub-pill">{subtitle}</span>}
                    </div>
                    <AnimatedBeamWire tone={beamTone} delay={0.45} curvature={11} />
                    <div className="route-node xratu-telemetry-node">
                        <span className="xratu-route-medallion" aria-hidden="true">
                            <Server size={17} />
                        </span>
                        <span className="xratu-route-node-label">{t('miniProvider')}</span>
                    </div>
                </div>
                <div className="xratu-route-map-actions">
                    {showEngineActions && offline ? (
                        <button
                            type="button"
                            className="settings-primary-action"
                            disabled={saving}
                            onClick={() => {
                                setOffline(false);
                                void persistConfig({
                                    offline: false,
                                    proxyMode: mode,
                                    proxyUrl: composedUrl,
                                    noProxy: noProxy.trim(),
                                    builtin: builtinCfg,
                                });
                            }}
                        >
                            <Globe size={12} />
                            <span>{labels.proxyDisableOfflineBtn}</span>
                        </button>
                    ) : showEngineActions && mode !== 'builtin' ? (
                        <button
                            type="button"
                            className="settings-primary-action"
                            disabled={saving}
                            onClick={() => {
                                setMode('builtin');
                                void persistConfig({
                                    offline: false,
                                    proxyMode: 'builtin',
                                    proxyUrl: composedUrl,
                                    noProxy: noProxy.trim(),
                                    builtin: builtinCfg,
                                });
                            }}
                        >
                            <Zap size={12} />
                            <span>{labels.proxyEnableBuiltinBtn}</span>
                        </button>
                    ) : showEngineActions && proxyStatus?.pendingReload ? (
                        <button
                            type="button"
                            className="settings-primary-action"
                            disabled={coreBusy}
                            onClick={() => void handleApplyPendingReload()}
                        >
                            <span>{labels.proxyApplyReloadNow}</span>
                        </button>
                    ) : null}
                </div>
            </div>
        );
    };

    const { containerRef: netTabsRef, indicatorRef: netTabsPillRef } = useSlidingIndicator(
        `${activeTab}:${enabledNodes.length}`,
        '[role="tab"][aria-selected="true"]',
    );

    return (
        <section className="settings-page preferences-page routing-page xratu-network-page desktop-eco-page">
            <div className="settings-scroll">
                {/* Page Toggle: Engine & Nodes vs Settings (centered) + inline Test/Restart actions */}
                <div className="xratu-centered-tabs-wrap xratu-proxy-top-bar">
                    <span className="xratu-proxy-top-spacer" aria-hidden="true" />
                    <div ref={netTabsRef} className="desktop-eco-tabs" role="tablist" aria-label={labels.settingsNetwork}>
                        <span ref={netTabsPillRef} className="xratu-sliding-pill desktop-eco-tab-pill" aria-hidden="true" />
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'engine'}
                            className={`desktop-eco-tab${activeTab === 'engine' ? ' active' : ''}`}
                            onClick={() => setActiveTab('engine')}
                        >
                            <span
                                className={`xratu-proxy-tab-dot${coreState === 'running' ? ' is-running' : coreState === 'error' || coreState === 'missing_binary' ? ' is-error' : ''}`}
                                aria-hidden="true"
                            />
                            <Zap size={13} aria-hidden="true" />
                            <span>{labels.proxyTabEngine}</span>
                            {enabledNodes.length > 0 && (
                                <span className="desktop-eco-badge" dir="ltr">{enabledNodes.length}</span>
                            )}
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'settings'}
                            className={`desktop-eco-tab${activeTab === 'settings' ? ' active' : ''}`}
                            onClick={() => setActiveTab('settings')}
                        >
                            <Sliders size={13} aria-hidden="true" />
                            <span>{labels.proxyTabSettings}</span>
                        </button>
                    </div>
                    <div className="xratu-proxy-top-actions">
                        <button
                            type="button"
                            className="ghost-btn small xratu-refresh-btn"
                            aria-label={t('proxyTest')}
                            title={t('proxyTest')}
                            onClick={() => void runTest()}
                            disabled={testing || coreBusy}
                        >
                            {testing ? <LoaderCircle size={13} className="spinning" /> : <PlugZap size={13} />}
                        </button>
                        {mode === 'builtin' && (
                            <button
                                type="button"
                                className="ghost-btn small xratu-refresh-btn"
                                aria-label={labels.proxyEngineRestart}
                                title={labels.proxyEngineRestart}
                                disabled={coreBusy}
                                onClick={() => void handleRestartCore()}
                            >
                                <RotateCw size={13} className={coreBusy ? 'spinning' : undefined} />
                            </button>
                        )}
                    </div>
                </div>

                {error && <div className="settings-status error" role="alert">{labels[error]}</div>}

                <MotionTransitionPanel activeKey={activeTab} className="desktop-settings-tab-content">
                {/* ═══════════════════════════════════════════════════════════════ */}
                {/* TAB 1: MIHOMO ENGINE CONTROLS, SUBSCRIPTIONS & NODE BENCH       */}
                {/* ═══════════════════════════════════════════════════════════════ */}
                {activeTab === 'engine' && (
                    <>
                        {renderRouteMap(true)}
                        {isHuntingActive && hunt && (
                            <div className="xratu-proxy-hunt-banner" role="status">
                                <LoaderCircle size={13} className="spinning" aria-hidden="true" />
                                <span dir="auto">
                                    {hunt.fromNodeName ? `${hunt.fromNodeName} · ` : ''}
                                    {labels.proxyHuntStatusLabel}
                                    {hunt.total > 0 ? ` (${hunt.tested}/${hunt.total})` : '…'}
                                </span>
                            </div>
                        )}
                        {proxyStatus?.coreError && (
                            <div className="settings-status error xratu-proxy-error-bar" role="alert" dir="auto">
                                <span>{proxyStatus.coreError}</span>
                                {coreState === 'missing_binary' && (
                                    <button type="button" className="settings-ghost-action" onClick={jumpToBinarySetting}>
                                        <span>{labels.proxyConfigureBinaryBtn}</span>
                                    </button>
                                )}
                            </div>
                        )}
                        {isBuiltinActive && proxyStatus?.vpnCoexistence === 'unisolated' && (
                            <p className="proxy-hint warn">
                                <AlertTriangle size={12} aria-hidden="true" /> {labels.proxyDoubleProxyHint}
                            </p>
                        )}
                        {proxyStatus?.vaultMode === 'memory' && subscriptions.length > 0 && (
                            <p className="proxy-hint warn">
                                <AlertTriangle size={12} aria-hidden="true" /> {labels.proxyMemoryVaultHint}
                            </p>
                        )}
                        {testResult && (
                            <div className={`route-test-result${testResult.ok ? ' ok' : ' fail'}`} dir="auto" role="status">
                                {testResult.ok ? <Check size={13} /> : <X size={13} />}
                                <span>
                                    {testResult.ok ? t('proxyTestOk') : t('proxyTestFail')}
                                    {!testResult.ok && testResult.detailKey ? ` (${formatTestDetail(testResult)})` : ''}
                                </span>
                            </div>
                        )}
                        {studioMessage && (
                            <div className={`route-test-result${studioMessage.tone === 'ok' ? ' ok' : ' fail'}`} dir="auto" role="status">
                                {studioMessage.tone === 'ok' ? <Check size={13} /> : <X size={13} />}
                                <span>{studioMessage.text}</span>
                            </div>
                        )}

                        {/* Subscriptions & Config Links */}
                        <section className="settings-card preference-section">
                            <div className="settings-section-head">
                                <span className="desktop-section-title-icon">
                                    <Plus size={14} aria-hidden="true" />
                                    <h3>{labels.proxyImportTitle}</h3>
                                    {subscriptions.length > 0 && (
                                        <span className="desktop-eco-badge" dir="ltr">{subscriptions.length}</span>
                                    )}
                                </span>
                                <div className="desktop-eco-head-actions">
                                    <button
                                        type="button"
                                        className="ghost-btn small xratu-refresh-btn"
                                        disabled={scanningClients || committingExternal}
                                        aria-label={labels.proxyImportClientsBtn}
                                        title={labels.proxyImportClientsBtn}
                                        onClick={() => void handleScanExternalClients()}
                                    >
                                        {scanningClients ? <LoaderCircle size={13} className="spinning" /> : <Download size={13} />}
                                    </button>
                                    <button
                                        type="button"
                                        className="ghost-btn small xratu-refresh-btn"
                                        disabled={scanningClients || committingExternal}
                                        aria-label={labels.proxyImportClientFolder}
                                        title={labels.proxyImportClientFolder}
                                        onClick={() => void handleScanExternalClients(true)}
                                    >
                                        <FolderOpen size={13} aria-hidden="true" />
                                    </button>
                                    {enabledUrlSubsCount > 1 && (
                                        <button
                                            type="button"
                                            className="ghost-btn small xratu-refresh-btn"
                                            disabled={refreshingAll || offline}
                                            aria-label={labels.proxySubRefreshAll}
                                            title={labels.proxySubRefreshAll}
                                            onClick={() => void handleRefreshAllSubscriptions()}
                                        >
                                            <RefreshCw size={13} className={refreshingAll ? 'spinning' : undefined} />
                                        </button>
                                    )}
                                    {subscriptions.length > 0 && (
                                        <button
                                            type="button"
                                            className="ghost-btn small xratu-refresh-btn"
                                            aria-expanded={importOpen}
                                            aria-label={labels.proxyImportAddBtn}
                                            title={labels.proxyImportAddBtn}
                                            onClick={() => setImportOpen((v) => !v)}
                                        >
                                            {importOpen ? <ChevronUp size={13} /> : <Plus size={13} />}
                                        </button>
                                    )}
                                </div>
                            </div>
                            <div className="xratu-settings-card">
                                {externalScan && externalScan.items.length > 0 && (
                                    <div ref={extPanelRef} className="xratu-proxy-ext-panel">
                                        <div className="xratu-proxy-ext-head">
                                            <span className="xratu-settings-row-head">
                                                <strong className="xratu-settings-row-title">{labels.proxyImportClientsTitle}</strong>
                                                <InfoTip text={labels.proxyImportClientsReadOnlyHint} />
                                            </span>
                                            <div className="desktop-eco-row-actions">
                                                <button
                                                    type="button"
                                                    className="ghost-btn small"
                                                    onClick={() => setSelectedExternalIds(new Set(externalScan.items.map((i) => i.id)))}
                                                >
                                                    <span>{labels.proxyImportClientsSelectAll}</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    className="ghost-btn small"
                                                    onClick={() => setSelectedExternalIds(new Set())}
                                                >
                                                    <span>{labels.proxyImportClientsClearAll}</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    className="ghost-btn small"
                                                    aria-label={labels.close}
                                                    onClick={() => setExternalScan(null)}
                                                >
                                                    <X size={13} />
                                                </button>
                                            </div>
                                        </div>
                                        <ul className="xratu-card-list xratu-proxy-ext-list">
                                            {externalScan.items.map((item) => {
                                                const checked = selectedExternalIds.has(item.id);
                                                return (
                                                    <li key={item.id} className="xratu-settings-row">
                                                        <label className="xratu-proxy-ext-row-label">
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
                                                            <span className="xratu-settings-row-main">
                                                                <span className="desktop-eco-row-head">
                                                                    <span className="desktop-pill is-accent" dir="ltr">{item.client}</span>
                                                                    <strong dir="auto">{item.name}</strong>
                                                                    {item.nodeCount > 0 ? (
                                                                        <span className="desktop-eco-pill" dir="auto">
                                                                            {item.nodeCount} {item.nodeCount === 1 ? labels.proxySubNodeSingular : labels.proxySubNodesCount}
                                                                        </span>
                                                                    ) : item.needsFetch ? (
                                                                        <span className="desktop-eco-pill">{labels.proxyImportClientsNeedsFetchBadge}</span>
                                                                    ) : null}
                                                                    {item.alreadyImported && (
                                                                        <span className="desktop-eco-pill is-muted">{labels.proxyImportClientsAlreadyBadge}</span>
                                                                    )}
                                                                </span>
                                                                <span className="desktop-eco-endpoint" dir="ltr">{item.maskedSource}</span>
                                                            </span>
                                                        </label>
                                                    </li>
                                                );
                                            })}
                                        </ul>
                                        <div className="xratu-proxy-ext-foot">
                                            <button
                                                type="button"
                                                className="settings-ghost-action"
                                                disabled={committingExternal}
                                                onClick={() => setExternalScan(null)}
                                            >
                                                <span>{labels.cancel}</span>
                                            </button>
                                            <button
                                                type="button"
                                                className="settings-primary-action"
                                                disabled={committingExternal || selectedExternalIds.size === 0}
                                                onClick={() => void handleCommitExternalImport()}
                                            >
                                                {committingExternal ? <LoaderCircle size={12} className="spinning" /> : <Download size={12} />}
                                                <span>
                                                    {committingExternal
                                                        ? labels.proxyImportingBtn
                                                        : `${labels.proxyImportClientsCommitBtn} (${selectedExternalIds.size})`}
                                                </span>
                                            </button>
                                        </div>
                                    </div>
                                )}

                                {(importOpen || subscriptions.length === 0) && (
                                    <div className="xratu-proxy-import-box">
                                        <textarea
                                            id="desktop-proxy-import-source"
                                            className="xratu-proxy-import-textarea"
                                            dir="auto"
                                            spellCheck={false}
                                            placeholder={labels.proxyImportPlaceholder}
                                            aria-label={labels.proxyImportTitle}
                                            value={importSource}
                                            onChange={(e) => setImportSource(e.target.value)}
                                        />
                                        <div className="xratu-proxy-import-row">
                                            <div className="desktop-field">
                                                <input
                                                    id="desktop-proxy-import-name"
                                                    type="text"
                                                    dir="auto"
                                                    placeholder={labels.proxyImportNamePlaceholder}
                                                    aria-label={labels.proxyImportNamePlaceholder}
                                                    value={importName}
                                                    onChange={(e) => setImportName(e.target.value)}
                                                />
                                            </div>
                                            <div className="desktop-field">
                                                <Dropdown
                                                    id="desktop-proxy-import-route"
                                                    label={labels.proxyImportFetchRoute}
                                                    value={importFetchRoute}
                                                    options={[
                                                        { value: 'auto', label: `${labels.proxyImportFetchRoute}: ${t('proxyModeAuto')}` },
                                                        { value: 'direct', label: `${labels.proxyImportFetchRoute}: ${labels.proxyRouteDirect}` },
                                                        { value: 'proxy', label: `${labels.proxyImportFetchRoute}: ${labels.proxyRouteProxy}` },
                                                    ]}
                                                    onChange={(val) => setImportFetchRoute(val as 'auto' | 'direct' | 'proxy')}
                                                />
                                            </div>
                                            <button
                                                type="button"
                                                className="settings-primary-action"
                                                disabled={importing || !importSource.trim()}
                                                onClick={() => void handleImport()}
                                            >
                                                {importing ? <LoaderCircle size={13} className="spinning" /> : <Plus size={13} />}
                                                <span>{importing ? labels.proxyImportingBtn : labels.proxyImportBtn}</span>
                                            </button>
                                        </div>
                                    </div>
                                )}

                                {subscriptions.length > 0 && (
                                    <ul className="xratu-card-list">
                                        {subscriptions.map((sub) => {
                                            const used = (sub.uploadBytes ?? 0) + (sub.downloadBytes ?? 0);
                                            const total = sub.totalBytes ?? 0;
                                            const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
                                            const isRefreshing = refreshingSubIds.has(sub.id);
                                            return (
                                                <li key={sub.id} className={`xratu-settings-row xratu-proxy-sub-row${sub.enabled ? '' : ' is-dimmed'}`}>
                                                    <div className="xratu-settings-row-main">
                                                        <div className="desktop-eco-row-head xratu-proxy-sub-line">
                                                            <strong dir="auto">{sub.name}</strong>
                                                            <span className="desktop-eco-pill" dir="auto">
                                                                {sub.nodeCount} {sub.nodeCount === 1 ? labels.proxySubNodeSingular : labels.proxySubNodesCount}
                                                            </span>
                                                            {(sub.expireAt && sub.expireAt > 0) && (
                                                                <span className="desktop-eco-endpoint xratu-proxy-sub-expire" dir="auto">
                                                                    {labels.proxySubExpiresLabel}: {formatShortDate(sub.expireAt, language)}
                                                                </span>
                                                            )}
                                                            {total > 0 && (
                                                                <span className="xratu-proxy-sub-usage" dir="ltr">
                                                                    <span className="xratu-proxy-usage-bar">
                                                                        <span style={{ inlineSize: `${pct}%` }} />
                                                                    </span>
                                                                    <span>{formatGb(used)} / {formatGb(total)}</span>
                                                                </span>
                                                            )}
                                                        </div>
                                                        {sub.lastError && <p className="desktop-eco-err" dir="auto">{sub.lastError}</p>}
                                                    </div>
                                                    <div className="xratu-settings-row-control">
                                                        {sub.sourceType === 'url' && (
                                                            <button
                                                                type="button"
                                                                className="ghost-btn small xratu-refresh-btn"
                                                                disabled={isRefreshing || offline}
                                                                aria-label={labels.proxySubRefresh}
                                                                title={labels.proxySubRefresh}
                                                                onClick={() => void handleRefreshSubscription(sub.id)}
                                                            >
                                                                <RefreshCw size={13} className={isRefreshing ? 'spinning' : undefined} />
                                                            </button>
                                                        )}
                                                        <button
                                                            type="button"
                                                            className="ghost-btn small"
                                                            aria-label={labels.proxySubRemove}
                                                            title={labels.proxySubRemove}
                                                            onClick={() => void handleRemoveSubscription(sub.id)}
                                                        >
                                                            <Trash2 size={13} />
                                                        </button>
                                                        <SettingsSwitch
                                                            checked={sub.enabled}
                                                            label={sub.name}
                                                            onChange={async (next) => {
                                                                const res = await window.workspace.proxyToggleSubscription(sub.id, next);
                                                                if (res.status === 'proxyStatus') setLocalProxyStatus(res.proxy);
                                                            }}
                                                        />
                                                    </div>
                                                </li>
                                            );
                                        })}
                                    </ul>
                                )}
                            </div>
                        </section>

                        {/* Proxy Node Bench */}
                        <section className="settings-card preference-section">
                            <div className="settings-section-head">
                                <span className="desktop-section-title-icon">
                                    <Zap size={14} aria-hidden="true" />
                                    <h3>{labels.proxyNodesTitle}</h3>
                                    {allNodes.length > 0 && (
                                        <span className="desktop-eco-badge" dir="ltr">{enabledNodes.length}/{allNodes.length}</span>
                                    )}
                                </span>
                                <div className="desktop-eco-head-actions">
                                    {hasOpenCodeConfigured && (
                                        <button
                                            type="button"
                                            className="ghost-btn small xratu-refresh-btn"
                                            disabled={huntingNodes || !canTestNodes}
                                            aria-label={labels.proxyHuntOpenCodeBtn}
                                            title={`${labels.proxyHuntOpenCodeBtn} · ${selectedOpenCodeModel}`}
                                            onClick={() => void handleHuntOpenCode()}
                                        >
                                            {huntingNodes ? <LoaderCircle size={13} className="spinning" /> : <Radar size={13} />}
                                        </button>
                                    )}
                                    <button
                                        type="button"
                                        className="ghost-btn small xratu-refresh-btn"
                                        disabled={testingNodes || !canTestNodes}
                                        aria-label={labels.proxyTestAllBtn}
                                        title={labels.proxyTestAllBtn}
                                        onClick={() => void handleTestNodes()}
                                    >
                                        {testingNodes ? <LoaderCircle size={13} className="spinning" /> : <Activity size={13} />}
                                    </button>
                                </div>
                            </div>
                            <div className="xratu-settings-card">
                                {allNodes.length === 0 ? (
                                    <div className="xratu-proxy-empty-state">
                                        <span className="xratu-proxy-empty-icon" aria-hidden="true">
                                            <Download size={18} />
                                        </span>
                                        <strong className="xratu-proxy-empty-title">{labels.proxyNodesEmptyTitle}</strong>
                                        <button
                                            type="button"
                                            className="settings-primary-action"
                                            disabled={scanningClients || committingExternal}
                                            onClick={() => void handleScanExternalClients()}
                                        >
                                            {scanningClients ? <LoaderCircle size={13} className="spinning" /> : <Download size={13} />}
                                            <span>{labels.proxyImportClientsBtn}</span>
                                        </button>
                                    </div>
                                ) : (
                                    <>
                                        <div className="xratu-proxy-toolbar-row">
                                            <div className="preference-search">
                                                <Search size={13} aria-hidden="true" />
                                                <input
                                                    type="search"
                                                    dir="auto"
                                                    value={nodeSearch}
                                                    placeholder={labels.proxyNodesSearchPlaceholder}
                                                    aria-label={labels.proxyNodesSearchPlaceholder}
                                                    onChange={(e) => setNodeSearch(e.target.value)}
                                                />
                                            </div>
                                            <div className="xratu-proxy-filter-pills" role="group" aria-label={labels.proxyNodesTitle}>
                                                <button
                                                    type="button"
                                                    className={`xratu-proxy-filter-pill${nodeFilter === 'all' ? ' active' : ''}`}
                                                    onClick={() => setNodeFilter('all')}
                                                >
                                                    <span>{labels.proxyNodeFilterAll}</span>
                                                    <span className="desktop-eco-badge" dir="ltr">{allNodes.length}</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    className={`xratu-proxy-filter-pill${nodeFilter === 'online' ? ' active' : ''}`}
                                                    onClick={() => setNodeFilter('online')}
                                                >
                                                    <span>{labels.proxyNodeFilterOnline}</span>
                                                    {onlineNodesCount > 0 && <span className="desktop-eco-badge" dir="ltr">{onlineNodesCount}</span>}
                                                </button>
                                                {hasOpenCodeConfigured && (
                                                    <button
                                                        type="button"
                                                        className={`xratu-proxy-filter-pill${nodeFilter === 'clean' ? ' active' : ''}`}
                                                        onClick={() => setNodeFilter('clean')}
                                                    >
                                                        <span>{labels.proxyNodeFilterClean}</span>
                                                        {cleanNodesCount > 0 && <span className="desktop-eco-badge" dir="ltr">{cleanNodesCount}</span>}
                                                    </button>
                                                )}
                                            </div>
                                            <div className="xratu-proxy-sort-select">
                                                <Dropdown
                                                    id="desktop-proxy-node-sort"
                                                    label={labels.proxyNodeSortLabel}
                                                    value={nodeSort}
                                                    options={[
                                                        { value: 'default', label: labels.proxyNodeSortDefault },
                                                        { value: 'latency', label: labels.proxyNodeSortLatency },
                                                        { value: 'name', label: labels.proxyNodeSortName },
                                                    ]}
                                                    onChange={(val) => setNodeSort(val as NodeSort)}
                                                />
                                            </div>
                                        </div>

                                        {filteredNodes.length === 0 ? (
                                            <div className="xratu-card-pad">
                                                <p className="xratu-settings-row-desc">{labels.proxyNodesNoMatch}</p>
                                            </div>
                                        ) : (
                                            <>
                                                <ul className="xratu-card-list xratu-proxy-node-bench">
                                                    {filteredNodes.map((node) => {
                                                        const isActive = proxyStatus?.activeNodeId === node.id;
                                                        const isOcActive = proxyStatus?.opencodeNodeId === node.id;
                                                        const isPinging = pingingNodeId === node.id;
                                                        const cooldownText = formatCooldownRemaining(node.cooldownUntil, nowTs);
                                                        return (
                                                            <li
                                                                key={node.id}
                                                                className={`xratu-settings-row${node.enabled ? '' : ' is-dimmed'}${isActive ? ' is-active-node' : ''}`}
                                                            >
                                                                <div className="xratu-settings-row-main">
                                                                    <div className="desktop-eco-row-head">
                                                                        {node.region && <span className="xratu-proxy-region" dir="ltr">{node.region}</span>}
                                                                        <strong dir="auto">{node.name}</strong>
                                                                        <span className="desktop-eco-pill" dir="ltr">{node.protocol.toUpperCase()}</span>
                                                                        {!node.enabled && (
                                                                            <span className="desktop-eco-pill is-muted">{labels.proxyNodeDisabled}</span>
                                                                        )}
                                                                        {node.latencyMs !== null ? (
                                                                            <span className={`xratu-proxy-ms${node.latencyMs > 350 ? ' is-slow' : ''}`} dir="ltr">
                                                                                {node.latencyMs}ms
                                                                            </span>
                                                                        ) : node.testedAt !== null ? (
                                                                            <span className="desktop-eco-pill is-muted">{labels.proxyNodeTimeout}</span>
                                                                        ) : null}
                                                                        {hasOpenCodeConfigured && node.opencodeStatus === 'clean' && (
                                                                            <span className="desktop-eco-pill">
                                                                                <ShieldCheck size={10} aria-hidden="true" /> {labels.proxyNodeClean}
                                                                            </span>
                                                                        )}
                                                                        {hasOpenCodeConfigured && node.opencodeStatus === 'rate_limited' && (
                                                                            <span className="desktop-eco-pill is-muted">
                                                                                {labels.proxyNodeLimited}{cooldownText ? ` · ${cooldownText}` : ''}
                                                                            </span>
                                                                        )}
                                                                        {hasOpenCodeConfigured && node.opencodeStatus === 'geo_blocked' && (
                                                                            <span className="desktop-eco-pill is-muted">{labels.proxyNodeBlocked}</span>
                                                                        )}
                                                                        {hasOpenCodeConfigured && node.opencodeStatus === 'dead' && (
                                                                            <span className="desktop-eco-pill is-muted">{labels.proxyNodeDead}</span>
                                                                        )}
                                                                        {hasOpenCodeConfigured && isOcActive && builtinCfg.opencodeSmartRotation && (
                                                                            <span className="desktop-pill is-accent" dir="ltr">OpenCode</span>
                                                                        )}
                                                                    </div>
                                                                </div>
                                                                <div className="xratu-settings-row-control">
                                                                    <button
                                                                        type="button"
                                                                        className="ghost-btn small xratu-refresh-btn"
                                                                        disabled={!node.enabled || !isBuiltinActive || coreState !== 'running' || isPinging || testingNodes}
                                                                        aria-label={labels.proxyNodePingBtn}
                                                                        title={labels.proxyNodePingBtn}
                                                                        onClick={() => void handlePingSingleNode(node.id)}
                                                                    >
                                                                        {isPinging ? <LoaderCircle size={12} className="spinning" /> : <Activity size={12} />}
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        className={isActive ? 'settings-primary-action' : 'settings-ghost-action'}
                                                                        disabled={!node.enabled || isActive}
                                                                        onClick={async () => {
                                                                            const res = await window.workspace.proxySelectDefaultNode(node.id);
                                                                            if (res.status === 'proxyStatus') {
                                                                                setLocalProxyStatus(res.proxy);
                                                                                onSavedToast?.(`${labels.proxyHuntSwitchedLabel} ${node.name}`);
                                                                            }
                                                                        }}
                                                                    >
                                                                        {isActive ? <Check size={12} /> : null}
                                                                        <span>{isActive ? labels.proxyNodeActive : labels.proxyNodePinDefault}</span>
                                                                    </button>
                                                                    <SettingsSwitch
                                                                        checked={node.enabled}
                                                                        label={node.name}
                                                                        onChange={async (next) => {
                                                                            const res = await window.workspace.proxyToggleNode(node.id, next);
                                                                            if (res.status === 'proxyStatus') setLocalProxyStatus(res.proxy);
                                                                        }}
                                                                    />
                                                                </div>
                                                            </li>
                                                        );
                                                    })}
                                                </ul>
                                                {filteredNodes.length > 120 && (
                                                    <div className="xratu-proxy-bench-foot">
                                                        <span>{labels.proxyNodesTruncatedHint}</span>
                                                    </div>
                                                )}
                                            </>
                                        )}
                                    </>
                                )}
                            </div>
                        </section>
                    </>
                )}

                {/* ═══════════════════════════════════════════════════════════════ */}
                {/* TAB 2: NETWORK & PROXY SETTINGS                                 */}
                {/* ═══════════════════════════════════════════════════════════════ */}
                {activeTab === 'settings' && (
                    <>
                        {testResult && (
                            <div className={`route-test-result${testResult.ok ? ' ok' : ' fail'}`} dir="auto" role="status">
                                {testResult.ok ? <Check size={13} /> : <X size={13} />}
                                <span>
                                    {testResult.ok ? t('proxyTestOk') : t('proxyTestFail')}
                                    {!testResult.ok && testResult.detailKey ? ` (${formatTestDetail(testResult)})` : ''}
                                </span>
                            </div>
                        )}

                        {/* 1. Local Proxy Client Detection (Clash / v2rayN / Hiddify / MahsaNG / Tor) */}
                        <section className="settings-card preference-section">
                            <div className="settings-section-head">
                                <span className="desktop-section-title-icon">
                                    <Radar size={14} aria-hidden="true" />
                                    <h3>{t('proxyCardDetect')}</h3>
                                </span>
                                <button
                                    type="button"
                                    className="ghost-btn small xratu-refresh-btn"
                                    aria-label={t('proxyScan')}
                                    title={t('proxyScan')}
                                    onClick={() => void detect()}
                                    disabled={detecting}
                                    hidden={!candidates?.length}
                                >
                                    {detecting ? <LoaderCircle size={13} className="spinning" /> : <Radar size={13} />}
                                </button>
                            </div>
                            <div className="xratu-settings-card">
                                {!candidates?.length ? (
                                    <SettingsEmptyState
                                        title={detecting ? labels.loading : candidates ? t('proxyDetectEmpty') : labels.proxyScanReady}
                                        action={t('proxyScan')}
                                        disabled={detecting}
                                        onAction={() => void detect()}
                                    />
                                ) : (
                                    <ul className="xratu-card-list">
                                        {candidates.map((group) => (
                                            <li key={group.service + (group.ports[0]?.port ?? '')} className="xratu-settings-row">
                                                <div className="xratu-settings-row-main">
                                                    <div className="desktop-eco-row-head">
                                                        <strong>{group.service}</strong>
                                                        {group.ports.map((p) => (
                                                            <span
                                                                key={p.port}
                                                                className={`desktop-eco-pill${p.usable ? '' : ' is-muted'}`}
                                                                dir="ltr"
                                                                title={p.url}
                                                            >
                                                                {p.port} · {p.protocol === 'mixed' ? t('proxyProtoMixed') : p.protocol === 'socks5' ? 'SOCKS5' : 'HTTP'}
                                                            </span>
                                                        ))}
                                                    </div>
                                                </div>
                                                <div className="xratu-settings-row-control">
                                                    {group.url ? (
                                                        <button
                                                            type="button"
                                                            className="settings-ghost-action"
                                                            disabled={saving}
                                                            onClick={() => {
                                                                const parsed = splitProxyUrl(group.url!);
                                                                setDraft(parsed);
                                                                setMode('custom');
                                                                void persistConfig({
                                                                    offline,
                                                                    proxyMode: 'custom',
                                                                    proxyUrl: group.url!,
                                                                    noProxy: noProxy.trim(),
                                                                    builtin: builtinCfg,
                                                                });
                                                            }}
                                                        >
                                                            {t('proxyUse')}
                                                        </button>
                                                    ) : (
                                                        <span className="desktop-eco-pill">{t('proxySocksUnsupported')}</span>
                                                    )}
                                                </div>
                                            </li>
                                        ))}
                                    </ul>
                                )}
                            </div>
                        </section>

                        {/* 2. Proxy Mode & Smart Routing */}
                        <section className="settings-card preference-section">
                            <div className="settings-section-head">
                                <span className="desktop-section-title-icon">
                                    <Globe size={14} aria-hidden="true" />
                                    <h3>{t('proxyPageTitle')}</h3>
                                </span>
                            </div>
                            <div className="xratu-settings-card">
                                <SettingsRow
                                    title={t('proxyPageTitle')}
                                    control={(
                                        <SettingsSegmented<ProxyMode>
                                            label={t('proxyPageTitle')}
                                            value={mode}
                                            disabled={saving}
                                            options={[
                                                { value: 'builtin', label: t('proxyModeBuiltin') },
                                                { value: 'auto', label: t('proxyModeAuto') },
                                                { value: 'custom', label: t('proxyModeCustom') },
                                                { value: 'off', label: t('proxyModeOff') },
                                            ]}
                                            onChange={(choice) => {
                                                setMode(choice);
                                                setJustSaved(false);
                                                if (choice !== 'custom') {
                                                    void persistConfig({
                                                        offline,
                                                        proxyMode: choice,
                                                        proxyUrl: composedUrl,
                                                        noProxy: noProxy.trim(),
                                                        builtin: builtinCfg,
                                                    });
                                                }
                                            }}
                                        />
                                    )}
                                />

                                {mode === 'custom' && (
                                    <div className="xratu-network-subrow">
                                        <div className="xratu-proxy-inputs">
                                            <div className="desktop-field xratu-proxy-scheme">
                                                <span>{t('proxySchemeLabel')}</span>
                                                <Dropdown
                                                    label={t('proxySchemeLabel')}
                                                    value={draft.scheme}
                                                    options={[
                                                        { value: 'http', label: 'http' },
                                                        { value: 'https', label: 'https' },
                                                        { value: 'socks5', label: 'socks5' },
                                                    ]}
                                                    onChange={(next) => {
                                                        setDraft((d) => ({ scheme: next as Scheme, host: d.host, port: d.port }));
                                                        setJustSaved(false);
                                                    }}
                                                />
                                            </div>
                                            <div className="desktop-field xratu-proxy-host">
                                                <label htmlFor="desktop-proxy-host">{t('proxyHostLabel')}</label>
                                                <input
                                                    id="desktop-proxy-host"
                                                    dir="ltr"
                                                    type="text"
                                                    spellCheck={false}
                                                    placeholder="127.0.0.1"
                                                    value={draft.host}
                                                    onChange={(e) => {
                                                        setDraft((d) => ({ scheme: d.scheme, host: e.target.value, port: d.port }));
                                                        setJustSaved(false);
                                                    }}
                                                />
                                            </div>
                                            <div className="desktop-field xratu-proxy-port">
                                                <label htmlFor="desktop-proxy-port">{t('proxyPortLabel')}</label>
                                                <input
                                                    id="desktop-proxy-port"
                                                    dir="ltr"
                                                    type="text"
                                                    inputMode="numeric"
                                                    spellCheck={false}
                                                    placeholder="7890"
                                                    value={draft.port}
                                                    onChange={(e) => {
                                                        setDraft((d) => ({ scheme: d.scheme, host: d.host, port: e.target.value.replace(/[^\d]/g, '') }));
                                                        setJustSaved(false);
                                                    }}
                                                />
                                            </div>
                                        </div>
                                        {socksWarn && <p className="proxy-hint warn">{t('proxySocksUnsupported')}</p>}
                                    </div>
                                )}

                                <SettingsRow
                                    title={labels.proxyIranDirectTitle}
                                    info={labels.proxyIranDirectHelp}
                                    control={(
                                        <SettingsSwitch
                                            checked={builtinCfg.iranDirectBypass}
                                            disabled={saving}
                                            label={labels.proxyIranDirectTitle}
                                            onChange={(next) => void persistBuiltinPatch({ iranDirectBypass: next })}
                                        />
                                    )}
                                />
                                {hasOpenCodeConfigured && (
                                    <SettingsRow
                                        title={labels.proxyOpenCodeSmartTitle}
                                        info={labels.proxyOpenCodeSmartHelp}
                                        control={(
                                            <SettingsSwitch
                                                checked={builtinCfg.opencodeSmartRotation}
                                                disabled={saving}
                                                label={labels.proxyOpenCodeSmartTitle}
                                                onChange={(next) => void persistBuiltinPatch({
                                                    opencodeSmartRotation: next,
                                                    opencodeFreeThreadRoute: next ? 'opencode-smart' : 'auto',
                                                })}
                                            />
                                        )}
                                    />
                                )}
                                <SettingsRow
                                    title={labels.proxyGeoRotateTitle}
                                    info={labels.proxyGeoRotateHelp}
                                    control={(
                                        <SettingsSwitch
                                            checked={builtinCfg.geoBlockAutoRotation}
                                            disabled={saving}
                                            label={labels.proxyGeoRotateTitle}
                                            onChange={(next) => void persistBuiltinPatch({ geoBlockAutoRotation: next })}
                                        />
                                    )}
                                />
                            </div>
                        </section>

                        {/* 3. Per-Subsystem Defaults */}
                        <section className="settings-card preference-section">
                            <div className="settings-section-head">
                                <span className="desktop-section-title-icon">
                                    <Sliders size={14} aria-hidden="true" />
                                    <h3>{labels.proxySubsystemsTitle}</h3>
                                </span>
                            </div>
                            <div className="xratu-settings-card">
                                {subsystemsList.map((sub) => (
                                    <SettingsRow
                                        key={sub.id}
                                        title={sub.title}
                                        control={(
                                            <ProxyRoutePicker
                                                id={`desktop-proxy-sub-${sub.id}`}
                                                label={sub.title}
                                                language={language}
                                                value={proxyStatus?.subsystemDefaults[sub.id] ?? builtinCfg.subsystemDefaults[sub.id]}
                                                proxyStatus={proxyStatus}
                                                includeProxy
                                                onChange={(next: ProxyRouteSpec) => {
                                                    void (async () => {
                                                        const res = await window.workspace.proxySetSubsystemRoute(sub.id, next);
                                                        if (res.status === 'proxyStatus') {
                                                            setLocalProxyStatus(res.proxy);
                                                            onSavedToast?.();
                                                        }
                                                    })();
                                                }}
                                            />
                                        )}
                                    />
                                ))}
                            </div>
                        </section>

                        {/* 4. Advanced Mihomo Engine Options */}
                        <section className="settings-card preference-section">
                            <div className="xratu-settings-card">
                                <div className="xratu-settings-row">
                                    <div className="xratu-settings-row-main">
                                        <button
                                            type="button"
                                            className="settings-ghost-action"
                                            aria-expanded={advancedOpen}
                                            onClick={() => setAdvancedOpen((v) => !v)}
                                        >
                                            <Sliders size={12} />
                                            <span>{labels.proxyAdvancedToggle}</span>
                                            {advancedOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                                        </button>
                                    </div>
                                </div>

                                {advancedOpen && (
                                    <div className="xratu-proxy-advanced-body">
                                        <SettingsRow
                                            title={labels.proxyFragmentTitle}
                                            info={labels.proxyFragmentHelp}
                                            control={(
                                                <SettingsSegmented<TlsFragmentMode>
                                                    label={labels.proxyFragmentTitle}
                                                    value={builtinCfg.fragmentMode}
                                                    disabled={saving}
                                                    options={[
                                                        { value: 'off', label: labels.proxyFragmentOff },
                                                        { value: 'balanced', label: labels.proxyFragmentBalanced },
                                                        { value: 'aggressive', label: labels.proxyFragmentAggressive },
                                                    ]}
                                                    onChange={(next) => void persistBuiltinPatch({ fragmentMode: next })}
                                                />
                                            )}
                                        />
                                        <SettingsRow
                                            title={labels.proxyAutoUpdateTitle}
                                            control={(
                                                <Dropdown
                                                    id="desktop-proxy-autoupdate"
                                                    label={labels.proxyAutoUpdateTitle}
                                                    value={String(builtinCfg.autoUpdateHours)}
                                                    options={[
                                                        { value: '0', label: labels.proxyAutoUpdateOff },
                                                        { value: '6', label: labels.proxyAutoUpdateHours6 },
                                                        { value: '12', label: labels.proxyAutoUpdateHours12 },
                                                        { value: '24', label: labels.proxyAutoUpdateHours24 },
                                                    ]}
                                                    onChange={(val) => void persistBuiltinPatch({ autoUpdateHours: Number(val) || 0 })}
                                                />
                                            )}
                                        />
                                        <div className="xratu-network-subrow">
                                            <div className="desktop-field">
                                                <label htmlFor="desktop-proxy-custom-bin">{labels.proxyCustomBinaryLabel}</label>
                                                <div className="xratu-proxy-import-row">
                                                    <input
                                                        ref={customBinInputRef}
                                                        id="desktop-proxy-custom-bin"
                                                        type="text"
                                                        dir="ltr"
                                                        spellCheck={false}
                                                        placeholder="/usr/local/bin/mihomo"
                                                        value={customBinDraft}
                                                        onChange={(e) => setCustomBinDraft(e.target.value)}
                                                    />
                                                    {builtinCfg.customBinaryPath && (
                                                        <button
                                                            type="button"
                                                            className="settings-ghost-action"
                                                            disabled={saving}
                                                            onClick={() => void persistBuiltinPatch({ customBinaryPath: '' })}
                                                        >
                                                            <span>{labels.proxyCustomBinaryClear}</span>
                                                        </button>
                                                    )}
                                                    <button
                                                        type="button"
                                                        className="settings-primary-action"
                                                        disabled={saving || customBinDraft.trim() === builtinCfg.customBinaryPath}
                                                        onClick={() => void persistBuiltinPatch({ customBinaryPath: customBinDraft.trim() })}
                                                    >
                                                        <span>{t('proxySave')}</span>
                                                    </button>
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>
                        </section>

                        {/* 5. Bypass (NO_PROXY) */}
                        <section className="settings-card preference-section">
                            <div className="xratu-settings-card">
                                <div className="xratu-network-subrow">
                                    <div className="desktop-field">
                                        <label htmlFor="desktop-proxy-noproxy" className="xratu-field-label-row">
                                            <span>{t('proxyNoProxyLabel')}</span>
                                            <InfoTip text={t('proxyNoProxyDesc')} />
                                        </label>
                                        <input
                                            id="desktop-proxy-noproxy"
                                            dir="ltr"
                                            type="text"
                                            spellCheck={false}
                                            placeholder="localhost,127.0.0.1,.internal,kayaai.ir,.avalai.ir"
                                            value={noProxy}
                                            onChange={(e) => {
                                                setNoProxy(e.target.value);
                                                setJustSaved(false);
                                            }}
                                        />
                                    </div>

                                    <div className="xratu-network-save-foot">
                                        {status?.systemProxy ? (
                                            <span className="desktop-eco-endpoint" dir="ltr">
                                                {t('proxySystemDetected')} {status.systemProxy}
                                            </span>
                                        ) : <span />}
                                        <div className="desktop-eco-row-actions">
                                            {dirty && (
                                                <button
                                                    type="button"
                                                    className="settings-ghost-action"
                                                    disabled={saving}
                                                    onClick={() => {
                                                        setMode(currentBaseline.proxyMode);
                                                        setDraft(splitProxyUrl(currentBaseline.proxyUrl));
                                                        setNoProxy(currentBaseline.noProxy);
                                                        setJustSaved(false);
                                                    }}
                                                >
                                                    <span>{labels.proxyDiscardChanges}</span>
                                                </button>
                                            )}
                                            <button
                                                type="button"
                                                className="settings-primary-action"
                                                disabled={saving || !dirty || socksWarn}
                                                onClick={() => void persistConfig({
                                                    offline,
                                                    proxyMode: mode,
                                                    proxyUrl: composedUrl,
                                                    noProxy: noProxy.trim(),
                                                    builtin: builtinCfg,
                                                })}
                                            >
                                                {justSaved && !dirty && <Check size={13} />}
                                                <span>{t('proxySaveRouting')}</span>
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </section>

                        {/* 6. Offline Mode */}
                        <section className="settings-card preference-section">
                            <div className="xratu-settings-card">
                                <SettingsRow
                                    title={(
                                        <span className="desktop-section-title-icon">
                                            <WifiOff size={13} aria-hidden="true" />
                                            <span>{t('offlineMode')}</span>
                                        </span>
                                    )}
                                    info={t('offlineModeDesc')}
                                    control={(
                                        <SettingsSwitch
                                            checked={offline}
                                            disabled={saving}
                                            label={t('offlineMode')}
                                            onChange={(nextOffline) => {
                                                setOffline(nextOffline);
                                                void persistConfig({
                                                    offline: nextOffline,
                                                    proxyMode: mode,
                                                    proxyUrl: composedUrl,
                                                    noProxy: noProxy.trim(),
                                                    builtin: builtinCfg,
                                                });
                                            }}
                                        />
                                    )}
                                />
                            </div>
                        </section>
                    </>
                )}
                </MotionTransitionPanel>
            </div>
        </section>
    );
}
