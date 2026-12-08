import {
    Check, ChevronDown, ChevronRight, Copy, ExternalLink, Eye, EyeOff, Laptop, Link2, Lock, LogOut, Pencil, Plus,
    RefreshCw, Search, Trash2, UserRound, X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { providerIdForUrl, providerLabelForUrl } from '../../packages/engine/src/providerIdentity';
import type { ErrorCode, Locale, ProjectedProject, Snapshot } from '../../desktop/shared/contracts';
import type { DesktopOAuthState } from '../../desktop/shared/oauth-contracts';
import {
    isAllowedModelEndpoint,
    isInsecureRemoteHttpEndpoint,
    isLocalModelEndpoint,
    normalizeEndpointUrl,
    PROVIDER_PRESETS,
    providerKey,
    type DiscoveredRuntime,
    type ModelCatalogItem,
    type ProviderPreset,
    type SavedConnection,
} from '../../desktop/shared/model-connection';
import { strings } from '../../desktop/shared/strings';
import { Dropdown } from './components/Dropdown';
import { PrivateAccount } from './components/PrivateAccount';
import { ProviderIcon } from './components/ProviderIcon';
import { InfoTip, SettingsEmptyState } from './components/SettingsControls';
import { SidePanel } from './components/SidePanel';
import { formatDesktopError, resolveEffectiveConnection, safeConnectionDisplayLabel } from './desktopConnections';
import { setSharedCatalog } from './modelCatalogClient';
import { t, type StringKey } from './i18n';

type ProviderCategory = 'all' | 'popular' | 'iranian' | 'local' | 'other';

function presetForEndpoint(endpoint: string): ProviderPreset | undefined {
    const normalized = normalizeEndpointUrl(endpoint);
    if (!normalized) return undefined;
    const exact = PROVIDER_PRESETS.find((p) => p.baseUrl && normalizeEndpointUrl(p.baseUrl) === normalized);
    if (exact) return exact;
    const id = providerIdForUrl(normalized);
    return PROVIDER_PRESETS.find((p) => p.id === id);
}

function formatWindowBadge(tokens?: number): string {
    if (!tokens) return '';
    if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`;
    return `${Math.round(tokens / 1000)}k`;
}

function resolveOAuthErrorText(valueKey: string): string {
    try {
        return t(valueKey as StringKey);
    } catch {
        return t('oauthFailed');
    }
}

export function DesktopModelsSettings({
    snapshot,
    selectedProject,
    language,
    onSnapshotChange,
    onDoneFromComposer,
    onSavedToast,
}: {
    snapshot?: Snapshot;
    selectedProject?: ProjectedProject;
    language: Locale;
    onSnapshotChange: (next: Snapshot) => void;
    onDoneFromComposer?: () => void;
    onSavedToast?: (message?: string) => void;
}) {
    const labels = strings[language];
    const connections = useMemo(() => snapshot?.connections ?? [], [snapshot?.connections]);
    const activeConnectionId = snapshot?.activeConnectionId ?? connections[0]?.id ?? null;
    const effective = useMemo(() => resolveEffectiveConnection(snapshot, selectedProject), [snapshot, selectedProject]);

    // ── OAuth (Sign in with ChatGPT) state ─────────────────────────────────
    const [oauthState, setOauthState] = useState<DesktopOAuthState | null>(null);
    const [oauthBusyAction, setOauthBusyAction] = useState(false);
    const [oauthCopied, setOauthCopied] = useState(false);
    const [oauthManualCode, setOauthManualCode] = useState('');

    const refreshOAuth = useCallback(async () => {
        try {
            const reply = await window.workspace.oauthGetState();
            if (reply.status === 'oauthState') setOauthState(reply.state);
        } catch {
            // Keep prior state
        }
    }, []);

    useEffect(() => {
        void refreshOAuth();
        return window.workspace.onServiceEvent((ev) => {
            if (ev.type === 'oauthChanged') void refreshOAuth();
        });
    }, [refreshOAuth]);

    const handleOAuthStart = async (providerId: string, credentialId?: string) => {
        setOauthBusyAction(true);
        try {
            const reply = await window.workspace.oauthStartSignIn(providerId, 'browser', credentialId);
            if (reply.status === 'oauthState') setOauthState(reply.state);
        } finally {
            setOauthBusyAction(false);
        }
    };

    const handleOAuthCancel = async () => {
        setOauthBusyAction(true);
        try {
            const reply = await window.workspace.oauthCancelSignIn();
            if (reply.status === 'oauthState') setOauthState(reply.state);
            setOauthManualCode('');
        } finally {
            setOauthBusyAction(false);
        }
    };

    const handleOAuthManualSubmit = async () => {
        const trimmed = oauthManualCode.trim();
        if (!trimmed) return;
        setOauthBusyAction(true);
        try {
            const reply = await window.workspace.oauthSubmitManualCode(trimmed);
            if (reply.status === 'oauthState') setOauthState(reply.state);
            setOauthManualCode('');
        } finally {
            setOauthBusyAction(false);
        }
    };

    const handleOAuthSignOut = async (connectionId: string) => {
        setOauthBusyAction(true);
        try {
            const reply = await window.workspace.oauthSignOut(connectionId);
            if (reply.status === 'oauthState') setOauthState(reply.state);
            const readReply = await window.workspace.read().catch(() => undefined);
            if (readReply?.status === 'ok') onSnapshotChange(readReply.snapshot);
        } finally {
            setOauthBusyAction(false);
        }
    };

    const handleOAuthCopyUrl = async (url: string) => {
        const ok = await window.workspace.copyToClipboard(url).catch(() => false);
        if (ok) {
            setOauthCopied(true);
            window.setTimeout(() => setOauthCopied(false), 1800);
        }
    };

    // ── Add / Edit Connection Popup State (OG Extension Compact Dialog) ────
    const [editingId, setEditingId] = useState<string | null>(() => effective?.connectionId ?? null);
    const editingConn = useMemo(
        () => (editingId ? connections.find((c) => c.id === editingId) : undefined),
        [connections, editingId],
    );

    const [editOpen, setEditOpen] = useState(false);

    const initialPreset = useMemo(() => {
        const url = editingConn?.endpoint ?? effective?.endpoint;
        return (url ? presetForEndpoint(url) : undefined) ?? PROVIDER_PRESETS.find((p) => p.id === 'ollama')!;
    }, [editingConn?.endpoint, effective?.endpoint]);

    const [presetId, setPresetId] = useState<string>(initialPreset.id);
    const [endpoint, setEndpoint] = useState<string>(editingConn?.endpoint ?? effective?.endpoint ?? initialPreset.baseUrl);
    const [label, setLabel] = useState<string>(editingConn?.label ?? '');
    const [key, setKey] = useState('');
    const [showKey, setShowKey] = useState(false);
    const [storage, setStorage] = useState<'session' | 'protected'>(
        editingConn?.auth === 'protected' ? 'protected' : 'session',
    );
    const [advancedStorageOpen, setAdvancedStorageOpen] = useState(false);
    const [model, setModel] = useState<string>(editingConn?.model ?? effective?.model ?? '');
    const [catalog, setCatalog] = useState<ModelCatalogItem[]>();
    const [presetQuery, setPresetQuery] = useState('');
    const [presetCategory, setPresetCategory] = useState<ProviderCategory>('all');
    const [presetPickerOpen, setPresetPickerOpen] = useState(false);
    const [connectionQuery, setConnectionQuery] = useState('');
    const addTrigger = useRef<HTMLButtonElement>(null);
    const providerBoxRef = useRef<HTMLDivElement>(null);
    const connectionSearch = connectionQuery.trim().toLowerCase();

    // OAuth accounts are displayed in the dedicated Sign in with ChatGPT card at top;
    // keep Xratu providers focused on API / local connections (or unmatched entries).
    const oauthAccountIds = useMemo(
        () => new Set((oauthState?.accounts ?? []).map((a) => a.credentialId)),
        [oauthState?.accounts],
    );
    const providerConnections = useMemo(
        () => connections.filter((c) => c.auth !== 'oauth' || !oauthAccountIds.has(c.id)),
        [connections, oauthAccountIds],
    );
    const visibleConnections = providerConnections.filter((connection) =>
        [connection.label, connection.model, connection.endpoint].some((value) => value.toLowerCase().includes(connectionSearch)),
    );

    const [working, setWorking] = useState<'inspect' | 'save'>();
    const [errorState, setErrorState] = useState<{ code?: ErrorCode; detailKey?: string; detail?: string }>();
    const [savedBanner, setSavedBanner] = useState(false);
    useEffect(() => {
        if (!savedBanner) return;
        onSavedToast?.(labels.connectionSaved);
        setSavedBanner(false);
    }, [labels.connectionSaved, onSavedToast, savedBanner]);
    const [deletingId, setDeletingId] = useState<string | null>(null);
    const [runtimes, setRuntimes] = useState<DiscoveredRuntime[] | null>(null);
    const [scanningRuntimes, setScanningRuntimes] = useState(false);
    const [refreshSpinning, setRefreshSpinning] = useState(false);
    const refreshSpinTimerRef = useRef<number | null>(null);
    const [runtimeError, setRuntimeError] = useState<string>();
    const [connectingRuntime, setConnectingRuntime] = useState<string | null>(null);
    const opRef = useRef(0);

    useEffect(() => () => {
        if (refreshSpinTimerRef.current !== null) {
            window.clearTimeout(refreshSpinTimerRef.current);
        }
    }, []);

    // Dismiss provider combobox menu on outside click.
    useEffect(() => {
        if (!presetPickerOpen) return;
        const onDown = (ev: MouseEvent) => {
            if (!providerBoxRef.current?.contains(ev.target as Node)) {
                setPresetPickerOpen(false);
            }
        };
        document.addEventListener('mousedown', onDown);
        return () => document.removeEventListener('mousedown', onDown);
    }, [presetPickerOpen]);

    const scanRuntimes = useCallback(async (userInitiated = false) => {
        const startedAt = Date.now();
        setScanningRuntimes(true);
        if (userInitiated) {
            if (refreshSpinTimerRef.current !== null) {
                window.clearTimeout(refreshSpinTimerRef.current);
                refreshSpinTimerRef.current = null;
            }
            setRefreshSpinning(true);
        }
        setRuntimeError(undefined);
        try {
            const reply = await window.workspace.discoverLocalRuntimes();
            if (reply.status === 'discoveredRuntimes') setRuntimes(reply.runtimes);
            else if (reply.status === 'error') setRuntimeError(reply.detail ?? labels[reply.code]);
        } catch {
            setRuntimeError(labels.serviceUnavailable);
        } finally {
            setScanningRuntimes(false);
            if (userInitiated) {
                const remaining = Math.max(0, 1000 - (Date.now() - startedAt));
                if (remaining > 0) {
                    refreshSpinTimerRef.current = window.setTimeout(() => {
                        refreshSpinTimerRef.current = null;
                        setRefreshSpinning(false);
                    }, remaining);
                } else {
                    setRefreshSpinning(false);
                }
            }
        }
    }, [labels]);

    useEffect(() => {
        void scanRuntimes(false);
    }, [scanRuntimes]);

    const loadConnectionIntoForm = (conn: SavedConnection) => {
        const matched = presetForEndpoint(conn.endpoint);
        setEditingId(conn.id);
        setPresetId(matched?.id ?? conn.providerId ?? 'custom');
        setEndpoint(conn.endpoint);
        setLabel(conn.label);
        setModel(conn.model);
        setStorage(conn.auth === 'protected' ? 'protected' : 'session');
        setKey('');
        setShowKey(false);
        setPresetQuery('');
        setPresetPickerOpen(false);
        setCatalog(undefined);
        setErrorState(undefined);
        setSavedBanner(false);
        setWorking(undefined);
        opRef.current++;
    };

    const closeEditor = () => {
        opRef.current++;
        setWorking(undefined);
        setKey('');
        setShowKey(false);
        setPresetQuery('');
        setPresetPickerOpen(false);
        setErrorState(undefined);
        setEditOpen(false);
    };

    const startNewConnection = (preset?: ProviderPreset) => {
        const chosen = preset ?? PROVIDER_PRESETS.find((p) => p.id === 'openrouter')!;
        setEditingId(null);
        setPresetId(chosen.id);
        setEndpoint(chosen.baseUrl);
        setLabel(chosen.id === 'custom' ? '' : chosen.label);
        setModel('');
        setKey('');
        setShowKey(false);
        setStorage('session');
        setPresetQuery('');
        setPresetCategory('all');
        setPresetPickerOpen(false);
        setCatalog(undefined);
        setErrorState(undefined);
        setSavedBanner(false);
        setWorking(undefined);
        opRef.current++;
        setEditOpen(true);
    };

    const pickPreset = (preset: ProviderPreset) => {
        setPresetPickerOpen(false);
        setPresetQuery('');
        if (preset.id === presetId && !editingId) return;
        setEditingId(null);
        setPresetId(preset.id);
        setEndpoint(preset.baseUrl);
        setLabel(preset.id === 'custom' ? '' : preset.label);
        setKey('');
        setShowKey(false);
        setModel('');
        setStorage('session');
        setWorking(undefined);
        setCatalog(undefined);
        setErrorState(undefined);
        setSavedBanner(false);
        opRef.current++;
    };

    const selectedPreset = useMemo(
        () => PROVIDER_PRESETS.find((p) => p.id === presetId) ?? PROVIDER_PRESETS.find((p) => p.id === 'custom')!,
        [presetId],
    );
    const localEndpoint = selectedPreset.group === 'local' || isLocalModelEndpoint(endpoint);
    const isEditingOAuth = editingConn?.auth === 'oauth';
    const useSavedKey = Boolean(
        editingConn?.auth &&
        normalizeEndpointUrl(endpoint) === normalizeEndpointUrl(editingConn.endpoint) &&
        !key.trim(),
    );
    const keySatisfied = localEndpoint || useSavedKey || Boolean(key.trim());

    const filteredPresets = useMemo(() => {
        const q = presetQuery.trim().toLowerCase();
        return PROVIDER_PRESETS.filter((p) => {
            if (presetCategory !== 'all' && p.group !== presetCategory) return false;
            if (!q) return true;
            return (
                p.label.toLowerCase().includes(q)
                || p.id.toLowerCase().includes(q)
                || p.baseUrl.toLowerCase().includes(q)
                || (p.group === 'iranian' && ('iran iranian rial ایران ایرانی ریالی'.includes(q) || q.includes('iran') || q.includes('ایران')))
                || (p.group === 'local' && ('local ollama محلی'.includes(q) || q.includes('local') || q.includes('محلی')))
            );
        });
    }, [presetCategory, presetQuery]);

    const inspectModels = async () => {
        const trimmedUrl = endpoint.trim();
        if (!trimmedUrl) return;
        if (isInsecureRemoteHttpEndpoint(trimmedUrl)) {
            setErrorState({ code: 'insecureEndpointHttp' });
            return;
        }
        if (!isAllowedModelEndpoint(trimmedUrl, !localEndpoint || Boolean(key.trim()) || useSavedKey)) {
            setErrorState({ code: 'invalidEndpoint' });
            return;
        }
        if (key.trim() && !providerKey.safeParse(key.trim()).success) {
            setErrorState({ code: 'invalidRequest' });
            return;
        }
        const request = ++opRef.current;
        setWorking('inspect');
        setCatalog(undefined);
        setErrorState(undefined);
        setSavedBanner(false);
        try {
            const reply = await window.workspace.inspectConnectionModels({
                ...(editingConn ? { connectionId: editingConn.id } : {}),
                endpoint: trimmedUrl,
                ...(key.trim() ? { key: key.trim() } : {}),
                ...(useSavedKey ? { useSavedKey: true } : {}),
                refresh: true,
            });
            if (request !== opRef.current) return;
            if (reply.status === 'models') {
                const items: ModelCatalogItem[] = reply.catalog ?? reply.models.map((id) => ({ id }));
                setCatalog(items);
                if (editingConn) setSharedCatalog(editingConn.id, items);
                if (items.length > 0 && !items.some((item) => item.id === model)) {
                    setModel(items[0].id);
                }
            } else if (reply.status === 'error') {
                if (reply.code === 'keyStorageUnavailable') setAdvancedStorageOpen(true);
                setErrorState({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
            }
        } catch {
            if (request === opRef.current) setErrorState({ code: 'serviceUnavailable' });
        } finally {
            if (request === opRef.current) setWorking(undefined);
        }
    };

    const save = async () => {
        const trimmedUrl = endpoint.trim();
        const trimmedModel = model.trim();
        if (working === 'save' || !trimmedUrl || !trimmedModel || !keySatisfied) return;
        if (isInsecureRemoteHttpEndpoint(trimmedUrl)) {
            setErrorState({ code: 'insecureEndpointHttp' });
            return;
        }
        if (!isAllowedModelEndpoint(trimmedUrl, !localEndpoint || Boolean(key.trim()) || useSavedKey)) {
            setErrorState({ code: 'invalidEndpoint' });
            return;
        }
        if (key.trim() && !providerKey.safeParse(key.trim()).success) {
            setErrorState({ code: 'invalidRequest' });
            return;
        }

        setWorking('save');
        setErrorState(undefined);
        setSavedBanner(false);
        try {
            const derivedProviderId = selectedPreset.id !== 'custom' ? selectedPreset.id : providerIdForUrl(trimmedUrl);
            const derivedLabel = label.trim() || (selectedPreset.id !== 'custom' ? selectedPreset.label : providerLabelForUrl(trimmedUrl));
            const reply = await window.workspace.saveConnection({
                ...(editingConn ? { id: editingConn.id } : {}),
                providerId: derivedProviderId,
                label: derivedLabel,
                endpoint: trimmedUrl,
                model: trimmedModel,
                ...(key.trim() ? { key: key.trim(), storage } : {}),
                ...(useSavedKey ? { useSavedKey: true } : {}),
                setActive: true,
            });
            if (reply.status === 'ok') {
                onSnapshotChange(reply.snapshot);
                setKey('');
                setSavedBanner(true);
                const newestId = editingConn?.id ?? reply.snapshot.activeConnectionId ?? null;
                setEditingId(newestId);
                setEditOpen(false);
                onDoneFromComposer?.();
            } else if (reply.status === 'error') {
                if (reply.code === 'keyStorageUnavailable') setAdvancedStorageOpen(true);
                setErrorState({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
            }
        } catch {
            setErrorState({ code: 'serviceUnavailable' });
        } finally {
            setWorking(undefined);
        }
    };

    const connectDiscoveredRuntime = async (rt: DiscoveredRuntime) => {
        setConnectingRuntime(rt.id);
        setErrorState(undefined);
        try {
            const existing = connections.find((c) => normalizeEndpointUrl(c.endpoint) === normalizeEndpointUrl(rt.baseUrl));
            const chosenModel = rt.models[0]?.id ?? existing?.model ?? 'default';
            const reply = await window.workspace.saveConnection({
                ...(existing ? { id: existing.id } : {}),
                providerId: rt.runtime === 'lm-studio' ? 'lmstudio' : rt.runtime === 'llama.cpp' ? 'llamacpp' : rt.runtime,
                label: rt.name,
                endpoint: rt.baseUrl,
                model: chosenModel,
                setActive: true,
            });
            if (reply.status === 'ok') {
                onSnapshotChange(reply.snapshot);
                const savedConnection = reply.snapshot.connections?.find((connection) => connection.id === reply.snapshot.activeConnectionId);
                if (savedConnection) {
                    loadConnectionIntoForm(savedConnection);
                    setEditOpen(false);
                }
                setCatalog(rt.models);
                setSavedBanner(true);
                onDoneFromComposer?.();
            } else if (reply.status === 'error') {
                if (reply.code === 'keyStorageUnavailable') setAdvancedStorageOpen(true);
                setErrorState({ code: reply.code, detailKey: reply.detailKey, detail: reply.detail });
            }
        } catch {
            setErrorState({ code: 'serviceUnavailable' });
        } finally {
            setConnectingRuntime(null);
        }
    };

    const setDefaultConnection = async (id: string) => {
        setErrorState(undefined);
        const reply = await window.workspace.setActiveConnection(id).catch(() => undefined);
        if (reply?.status === 'ok') onSnapshotChange(reply.snapshot);
        else setErrorState(reply?.status === 'error' ? { code: reply.code, detail: reply.detail, detailKey: reply.detailKey } : { code: 'serviceUnavailable' });
    };

    const confirmDeleteConnection = async (id: string) => {
        if (deletingId !== id) {
            setDeletingId(id);
            return;
        }
        setDeletingId(null);
        const reply = await window.workspace.deleteConnection(id).catch(() => undefined);
        if (reply?.status === 'ok') {
            onSnapshotChange(reply.snapshot);
            if (editingId === id) closeEditor();
        } else setErrorState(reply?.status === 'error' ? { code: reply.code, detail: reply.detail, detailKey: reply.detailKey } : { code: 'serviceUnavailable' });
    };

    const formattedError = errorState ? formatDesktopError(language, errorState) : undefined;
    const oauthProviders = oauthState?.providers ?? [{ providerId: 'chatgpt-codex', label: 'ChatGPT', methods: ['browser'] as const }];
    const oauthInProgress = oauthState?.inProgress ?? null;

    return (
        <section className="settings-page preferences-page desktop-models-page xratu-models-studio">
            <div className="settings-scroll">
                {!editOpen && formattedError && <p className="settings-status error" role="alert">{formattedError.headline}</p>}

                {/* 1. Sign in with ChatGPT (TOP of Connections page) */}
                <section className="settings-card preference-section xratu-oauth-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <h3>{t('credOAuthTitle')}</h3>
                            <InfoTip text={t('credOAuthDesc')} />
                        </span>
                    </div>
                    <div className="xratu-settings-card">
                        {oauthProviders.map((provider) => {
                            const accounts = oauthState?.accounts.filter((a) => a.providerId === provider.providerId) ?? [];
                            const activeLabels = new Set(
                                accounts.map((a) => (a.accountLabel || '').trim().toLowerCase()).filter(Boolean),
                            );
                            const seenRegLabels = new Set<string>();
                            const registrations = (oauthState?.registrations ?? []).filter((r) => {
                                if (r.providerId !== provider.providerId) return false;
                                if (accounts.some((a) => a.credentialId === r.credentialId)) return false;
                                const key = (r.label || '').trim().toLowerCase();
                                if (key && (activeLabels.has(key) || seenRegLabels.has(key))) return false;
                                if (key) seenRegLabels.add(key);
                                return true;
                            });
                            const busy = oauthInProgress?.providerId === provider.providerId;
                            return (
                                <div key={provider.providerId} className="xratu-oauth-card">
                                    <div className="xratu-oauth-head">
                                        <span className="xratu-conn-logo" aria-hidden="true">
                                            <ProviderIcon id={provider.providerId} label={provider.label} />
                                        </span>
                                        <div className="xratu-oauth-title-copy">
                                            <strong dir="ltr">{provider.label}</strong>
                                            {busy && <span className="desktop-eco-pill">{t('working')}</span>}
                                            {!busy && accounts.length > 0 && (
                                                <span className="desktop-eco-status is-connected">
                                                    <Check size={11} aria-hidden="true" /> {t('credOAuthConnected')}
                                                </span>
                                            )}
                                        </div>
                                        <div className="xratu-oauth-head-actions">
                                            {!busy && accounts.length === 0 && (
                                                <button
                                                    type="button"
                                                    className="settings-primary-action"
                                                    disabled={oauthBusyAction || !!oauthInProgress}
                                                    onClick={() => void handleOAuthStart(provider.providerId)}
                                                >
                                                    <Link2 size={13} aria-hidden="true" />
                                                    <span>{t('credOAuthSignIn')}</span>
                                                </button>
                                            )}
                                            {!busy && accounts.length > 0 && (
                                                <button
                                                    type="button"
                                                    className="settings-ghost-action"
                                                    disabled={oauthBusyAction || !!oauthInProgress}
                                                    onClick={() => void handleOAuthStart(provider.providerId)}
                                                >
                                                    <Plus size={13} aria-hidden="true" />
                                                    <span>{t('credOAuthAddAccount')}</span>
                                                </button>
                                            )}
                                            {busy && (
                                                <button
                                                    type="button"
                                                    className="settings-ghost-action"
                                                    disabled={oauthBusyAction}
                                                    onClick={() => void handleOAuthCancel()}
                                                >
                                                    {t('credOAuthCancel')}
                                                </button>
                                            )}
                                        </div>
                                    </div>

                                    {accounts.length > 0 && (
                                        <ul className="xratu-card-list xratu-oauth-accounts">
                                            {accounts.map((account) => {
                                                const conn = connections.find((c) => c.id === account.credentialId);
                                                const isActive = activeConnectionId === account.credentialId || (connections.length === 0 && Boolean(account.active));
                                                return (
                                                    <li key={account.credentialId} className={`xratu-oauth-account-row${isActive ? ' active' : ''}`}>
                                                        <span className="xratu-oauth-avatar" aria-hidden="true">
                                                            <UserRound size={14} />
                                                        </span>
                                                        <span className="xratu-oauth-account-label" dir="auto">
                                                            <PrivateAccount value={account.accountLabel || t('credOAuthAccount')} />
                                                        </span>
                                                        <div className="xratu-conn-actions">
                                                            {isActive ? (
                                                                <span className="desktop-eco-status is-connected">
                                                                    <Check size={11} aria-hidden="true" /> {t('credActive')}
                                                                </span>
                                                            ) : (
                                                                <button
                                                                    type="button"
                                                                    className="settings-ghost-action"
                                                                    disabled={oauthBusyAction || !!oauthInProgress}
                                                                    onClick={() => void setDefaultConnection(account.credentialId)}
                                                                >
                                                                    {t('credOAuthUseAccount')}
                                                                </button>
                                                            )}
                                                            {conn && (
                                                                <button
                                                                    type="button"
                                                                    className="ghost-btn small"
                                                                    aria-label={`${labels.editConnection} ${safeConnectionDisplayLabel(conn)}`}
                                                                    title={labels.editConnection}
                                                                    disabled={oauthBusyAction}
                                                                    onClick={() => { loadConnectionIntoForm(conn); setEditOpen(true); }}
                                                                >
                                                                    <Pencil size={13} />
                                                                </button>
                                                            )}
                                                            <button
                                                                type="button"
                                                                className="ghost-btn small"
                                                                aria-label={t('credOAuthSignOut')}
                                                                title={t('credOAuthSignOut')}
                                                                disabled={oauthBusyAction || !!oauthInProgress}
                                                                onClick={() => void handleOAuthSignOut(account.credentialId)}
                                                            >
                                                                <LogOut size={13} />
                                                            </button>
                                                        </div>
                                                        {account.planEnabled === false && (
                                                            <p className="xratu-oauth-hint" role="status">{t('oauthPlanPermissionMissing')}</p>
                                                        )}
                                                    </li>
                                                );
                                            })}
                                        </ul>
                                    )}

                                    {busy && (
                                        <div className="xratu-oauth-wait">
                                            <div className="xratu-oauth-wait-top">
                                                <span className="xratu-oauth-status">
                                                    <RefreshCw size={13} className="spinning" aria-hidden="true" />
                                                    <span>{t('credOAuthWaiting')}</span>
                                                </span>
                                                {oauthState?.authorizeUrl && (
                                                    <div className="xratu-oauth-wait-btns">
                                                        <button
                                                            type="button"
                                                            className="settings-primary-action"
                                                            onClick={() => void window.workspace.openExternalUrl(oauthState.authorizeUrl!)}
                                                        >
                                                            <ExternalLink size={12} aria-hidden="true" />
                                                            <span>{t('credOAuthOpenBrowser')}</span>
                                                        </button>
                                                        <button
                                                            type="button"
                                                            className="settings-ghost-action"
                                                            onClick={() => void handleOAuthCopyUrl(oauthState.authorizeUrl!)}
                                                        >
                                                            {oauthCopied ? <Check size={12} /> : <Copy size={12} />}
                                                            <span>{oauthCopied ? t('credOAuthCopied') : t('credOAuthCopyLink')}</span>
                                                        </button>
                                                    </div>
                                                )}
                                            </div>
                                            {oauthState?.authorizeUrl && (
                                                <input
                                                    className="xratu-oauth-url"
                                                    type="text"
                                                    dir="ltr"
                                                    readOnly
                                                    value={oauthState.authorizeUrl}
                                                    aria-label={t('credOAuthSignInLink')}
                                                    onFocus={(e) => e.currentTarget.select()}
                                                />
                                            )}
                                            <details className="xratu-oauth-manual" open={oauthState?.error?.valueKey === 'oauthPortsBusy' ? true : undefined}>
                                                <summary>{t('credOAuthManualTitle')}</summary>
                                                <div className="xratu-oauth-manual-body">
                                                    <span className="xratu-oauth-hint">{t('credOAuthManualDesc')}</span>
                                                    <div className="xratu-oauth-manual-row">
                                                        <input
                                                            type="text"
                                                            dir="ltr"
                                                            value={oauthManualCode}
                                                            onChange={(e) => setOauthManualCode(e.target.value)}
                                                            onKeyDown={(e) => {
                                                                if (e.key === 'Enter' && oauthManualCode.trim()) {
                                                                    e.preventDefault();
                                                                    void handleOAuthManualSubmit();
                                                                }
                                                            }}
                                                            placeholder={t('credOAuthManualPlaceholder')}
                                                            aria-label={t('credOAuthManualPlaceholder')}
                                                            autoComplete="off"
                                                            spellCheck={false}
                                                        />
                                                        <button
                                                            type="button"
                                                            className="settings-primary-action"
                                                            disabled={!oauthManualCode.trim() || oauthBusyAction}
                                                            onClick={() => void handleOAuthManualSubmit()}
                                                        >
                                                            {t('credOAuthManualSubmit')}
                                                        </button>
                                                    </div>
                                                </div>
                                            </details>
                                        </div>
                                    )}

                                    {!busy && registrations.length > 0 && (
                                        <details className="xratu-oauth-manual">
                                            <summary>{t('credOAuthPreviousAccounts')}</summary>
                                            <div className="xratu-oauth-manual-body">
                                                {registrations.map((reg) => (
                                                    <div key={reg.credentialId} className="xratu-oauth-reg-row">
                                                        <span dir="auto"><PrivateAccount value={reg.label || t('credOAuthAccount')} /></span>
                                                        <button
                                                            type="button"
                                                            className="settings-ghost-action"
                                                            disabled={oauthBusyAction || !!oauthInProgress}
                                                            onClick={() => void handleOAuthStart(provider.providerId, reg.credentialId)}
                                                        >
                                                            {t('credOAuthReconnect')}
                                                        </button>
                                                    </div>
                                                ))}
                                            </div>
                                        </details>
                                    )}

                                    {oauthState?.error?.valueKey && (
                                        <div className="xratu-oauth-error" role="alert">
                                            <span>{resolveOAuthErrorText(oauthState.error.valueKey)}</span>
                                            {oauthState.error.detail && (
                                                <code className="xratu-oauth-error-detail" dir="ltr">{oauthState.error.detail}</code>
                                            )}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </section>

                {/* 2. Saved Xratu Providers (Single inside Add connection row + inline saved connections underneath) */}
                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <h3>{labels.xratuProvidersTitle}</h3>
                    </div>

                    {providerConnections.length > 3 && (
                        <div className="preference-search xratu-models-search">
                            <Search size={13} aria-hidden="true" />
                            <input
                                type="search"
                                value={connectionQuery}
                                dir="auto"
                                aria-label={t('surfaceSearchInventory')}
                                placeholder={t('surfaceSearchInventory')}
                                onChange={(event) => setConnectionQuery(event.target.value)}
                            />
                            {connectionQuery && (
                                <button type="button" className="ghost-btn small" aria-label={labels.clearSearch} onClick={() => setConnectionQuery('')}>
                                    <X size={12} />
                                </button>
                            )}
                        </div>
                    )}

                    <div className="xratu-settings-card">
                        <div className="xratu-card-action-head">
                            <span className="xratu-card-action-title">
                                {providerConnections.length === 0 ? labels.noSavedConnections : labels.xratuProvidersTitle}
                            </span>
                            <button
                                type="button"
                                className="settings-primary-action"
                                ref={addTrigger}
                                disabled={working === 'save'}
                                onClick={() => startNewConnection()}
                            >
                                <Plus size={13} aria-hidden="true" />
                                <span>{labels.addConnection}</span>
                            </button>
                        </div>

                        {providerConnections.length > 0 && visibleConnections.length === 0 ? (
                            <SettingsEmptyState
                                title={t('surfaceNoMatches')}
                                action={labels.clearSearch}
                                onAction={() => setConnectionQuery('')}
                            />
                        ) : visibleConnections.length > 0 && (
                            <ul className="xratu-card-list desktop-connection-list xratu-card-list-under-head">
                                {visibleConnections.map((conn) => {
                                    const isActive = conn.id === activeConnectionId;
                                    return (
                                        <li key={conn.id} className={`xratu-conn-row desktop-connection-row${isActive ? ' active' : ''}`}>
                                            <button
                                                type="button"
                                                className="xratu-conn-main desktop-connection-main"
                                                disabled={working === 'save'}
                                                onClick={() => {
                                                    loadConnectionIntoForm(conn);
                                                    setEditOpen(true);
                                                }}
                                            >
                                                <span className="xratu-conn-logo" aria-hidden="true">
                                                    <ProviderIcon id={conn.providerId} label={safeConnectionDisplayLabel(conn)} />
                                                </span>
                                                <div className="xratu-conn-inline">
                                                    <strong className="xratu-conn-name"><bdi dir="auto">{safeConnectionDisplayLabel(conn)}</bdi></strong>
                                                    <span className="xratu-conn-endpoint" dir="ltr" title={conn.endpoint}>
                                                        {conn.endpoint}
                                                        {conn.maskedKey ? ` · ${conn.maskedKey}` : ''}
                                                    </span>
                                                </div>
                                            </button>
                                            <div className="xratu-conn-actions">
                                                <button
                                                    type="button"
                                                    className="ghost-btn small"
                                                    aria-label={`${labels.editConnection} ${safeConnectionDisplayLabel(conn)}`}
                                                    title={labels.editConnection}
                                                    disabled={working === 'save'}
                                                    onClick={() => { loadConnectionIntoForm(conn); setEditOpen(true); }}
                                                >
                                                    <Pencil size={13} />
                                                </button>
                                                <button
                                                    type="button"
                                                    disabled={working === 'save'}
                                                    className={`ghost-btn small${deletingId === conn.id ? ' is-danger-confirm' : ''}`}
                                                    aria-label={deletingId === conn.id ? labels.confirmDeleteConnection : `${labels.deleteConnection} ${safeConnectionDisplayLabel(conn)}`}
                                                    title={deletingId === conn.id ? labels.confirmDeleteConnection : labels.deleteConnection}
                                                    onClick={() => void confirmDeleteConnection(conn.id)}
                                                    onBlur={() => setDeletingId((curr) => (curr === conn.id ? null : curr))}
                                                >
                                                    {deletingId === conn.id ? <Check size={13} /> : <Trash2 size={13} />}
                                                </button>
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                    </div>
                </section>

                {/* 3. Quick-connect Iranian Gateways (clean slim pills) */}
                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <h3>{t('surfaceRegionalProviders')}</h3>
                    </div>
                    <div className="xratu-regional-pills desktop-regional-presets">
                        {PROVIDER_PRESETS.filter((preset) => preset.group === 'iranian').map((preset) => (
                            <button
                                key={preset.id}
                                type="button"
                                className="xratu-regional-pill"
                                disabled={working === 'save'}
                                onClick={() => startNewConnection(preset)}
                            >
                                <bdi>{preset.label}</bdi>
                            </button>
                        ))}
                    </div>
                </section>

                {/* 4. Local Runtimes */}
                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <Laptop size={14} aria-hidden="true" />
                            <h3>{t('credLocalDiscovered')}</h3>
                            <InfoTip text={labels.localRuntimesStartHint} />
                        </span>
                        <button
                            type="button"
                            className="ghost-btn small xratu-refresh-btn"
                            aria-label={labels.scanLocalRuntimes}
                            title={labels.scanLocalRuntimes}
                            onClick={() => void scanRuntimes(true)}
                        >
                            <RefreshCw size={13} className={refreshSpinning || scanningRuntimes ? 'spinning' : undefined} />
                        </button>
                    </div>
                    <div className="xratu-settings-card">
                        {!runtimes?.length ? (
                            <SettingsEmptyState
                                title={runtimeError ?? labels.noLocalRuntimes}
                                action={labels.scanLocalRuntimes}
                                onAction={() => void scanRuntimes(true)}
                            />
                        ) : (
                            <ul className="xratu-card-list">
                                {runtimes.map((rt) => {
                                    const isConnected = connections.some(
                                        (c) => normalizeEndpointUrl(c.endpoint) === normalizeEndpointUrl(rt.baseUrl),
                                    );
                                    const isBusy = connectingRuntime === rt.id;
                                    return (
                                        <li key={rt.id} className="xratu-settings-row">
                                            <div className="xratu-settings-row-main">
                                                <div className="desktop-eco-row-head">
                                                    <ProviderIcon id={rt.runtime} label={rt.name} />
                                                    <strong>{rt.name}</strong>
                                                    <span className="desktop-eco-pill" dir="ltr">
                                                        {rt.modelCount} {t('credLocalModelsCount')}
                                                    </span>
                                                </div>
                                                <code className="desktop-eco-endpoint" dir="ltr">{rt.baseUrl}</code>
                                            </div>
                                            <div className="xratu-settings-row-control">
                                                {isConnected ? (
                                                    <span className="desktop-eco-status is-connected">
                                                        <Check size={11} /> {t('credOAuthConnected')}
                                                    </span>
                                                ) : (
                                                    <button
                                                        type="button"
                                                        className="settings-ghost-action"
                                                        disabled={isBusy}
                                                        onClick={() => void connectDiscoveredRuntime(rt)}
                                                    >
                                                        {isBusy ? <RefreshCw size={12} className="spinning" /> : <Check size={12} />}
                                                        <span>{labels.connectLocalRuntime}</span>
                                                    </button>
                                                )}
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                    </div>
                </section>
            </div>

            {/* OG Extension Neat Add / Edit Connection Popup */}
            {editOpen && (
                <SidePanel
                    className="connection-drawer compact-dialog desktop-provider-modal"
                    label={editingConn ? labels.editConnection : labels.addConnection}
                    returnFocus={() => addTrigger.current}
                    onClose={closeEditor}
                >
                    <header className="drawer-head">
                        <h3 id="provider-editor-heading">{editingConn ? labels.editConnection : labels.addConnection}</h3>
                        <button
                            type="button"
                            className="icon-btn"
                            aria-label={labels.close}
                            disabled={working === 'save'}
                            onClick={closeEditor}
                        >
                            <X size={14} />
                        </button>
                    </header>

                    <form
                        className="drawer-scroll desktop-provider-editor"
                        aria-labelledby="provider-editor-heading"
                        onSubmit={(event) => { event.preventDefault(); void save(); }}
                    >
                        {!isEditingOAuth && (
                            <>
                                <label className="cred-field provider-picker-label" htmlFor="cred-provider-input">
                                    <span>{t('credSelectProvider')}</span>
                                </label>
                                <div className="cred-provider-box" ref={providerBoxRef}>
                                    <div className="cred-search-wrap combobox">
                                        <Search size={13} aria-hidden="true" />
                                        <input
                                            type="text"
                                            role="combobox"
                                            id="cred-provider-input"
                                            dir="ltr"
                                            aria-expanded={presetPickerOpen}
                                            aria-controls="cred-provider-listbox"
                                            aria-autocomplete="list"
                                            value={presetQuery}
                                            placeholder={t('credSearchProviders')}
                                            aria-label={t('credSearchProviders')}
                                            spellCheck={false}
                                            disabled={working === 'save'}
                                            onFocus={() => setPresetPickerOpen(true)}
                                            onChange={(e) => {
                                                const value = e.target.value;
                                                setPresetQuery(value);
                                                if (/^https?:\/\//i.test(value.trim())) {
                                                    setPresetId('custom');
                                                    setEndpoint(value.trim());
                                                    setPresetPickerOpen(false);
                                                } else {
                                                    setPresetPickerOpen(true);
                                                }
                                            }}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Escape' && presetPickerOpen) {
                                                    e.preventDefault();
                                                    e.stopPropagation();
                                                    setPresetPickerOpen(false);
                                                } else if (e.key === 'Enter' && presetPickerOpen) {
                                                    e.preventDefault();
                                                    const first = filteredPresets[0];
                                                    if (first) pickPreset(first);
                                                }
                                            }}
                                        />
                                        {presetQuery && (
                                            <button type="button" className="ghost-btn small" aria-label={labels.clearSearch} onClick={() => setPresetQuery('')}>
                                                <X size={12} />
                                            </button>
                                        )}
                                    </div>

                                    {presetPickerOpen && (
                                        <div className="cred-provider-menu" role="listbox" id="cred-provider-listbox" aria-label={t('credSelectProvider')} data-panel-escape>
                                            <div className="xratu-combobox-chips">
                                                {([
                                                    ['all', labels.xratuProvidersAll],
                                                    ['popular', t('credPopular')],
                                                    ['iranian', t('credIranian')],
                                                    ['local', t('credLocal')],
                                                    ['other', t('credOpenAICompatible')],
                                                ] as const).map(([cat, lbl]) => (
                                                    <button
                                                        key={cat}
                                                        type="button"
                                                        className={`desktop-eco-chip${presetCategory === cat ? ' active' : ''}`}
                                                        onClick={() => setPresetCategory(cat)}
                                                    >
                                                        {lbl}
                                                    </button>
                                                ))}
                                            </div>
                                            {filteredPresets.length === 0 ? (
                                                <button
                                                    type="button"
                                                    role="option"
                                                    aria-selected={presetId === 'custom'}
                                                    className={`cred-provider-option${presetId === 'custom' ? ' selected' : ''}`}
                                                    onClick={() => pickPreset(PROVIDER_PRESETS.find((p) => p.id === 'custom')!)}
                                                >
                                                    <ProviderIcon id="custom" label={t('customPreset')} />
                                                    <span className="cred-provider-option-label">{t('customPreset')}</span>
                                                    <span className="cred-provider-option-hint">{t('credOpenAICompatible')}</span>
                                                </button>
                                            ) : (
                                                filteredPresets.map((p) => (
                                                    <button
                                                        key={p.id}
                                                        type="button"
                                                        role="option"
                                                        aria-selected={presetId === p.id}
                                                        className={`cred-provider-option${presetId === p.id ? ' selected' : ''}`}
                                                        onClick={() => pickPreset(p)}
                                                    >
                                                        {p.group !== 'iranian' && <ProviderIcon id={p.id} label={p.label} />}
                                                        <span className="cred-provider-option-label"><bdi>{p.label}</bdi></span>
                                                        {p.baseUrl && <span className="cred-provider-option-hint" dir="ltr">{p.baseUrl}</span>}
                                                    </button>
                                                ))
                                            )}
                                        </div>
                                    )}
                                </div>

                                <div className="cred-form-provider">
                                    {selectedPreset.group !== 'iranian' && <ProviderIcon id={selectedPreset.id} label={selectedPreset.label} />}
                                    <strong><bdi>{selectedPreset.label}</bdi></strong>
                                    <InfoTip
                                        label={selectedPreset.label}
                                        text={
                                            selectedPreset.requiresCustomUrl
                                                ? t('credIranianUrlHint')
                                                : selectedPreset.group === 'local'
                                                    ? t('credLocal')
                                                    : t('credOpenAICompatible')
                                        }
                                    />
                                </div>

                                <div className="xratu-popup-field-pair">
                                    <label className="cred-field" htmlFor="settings-model-endpoint">
                                        <span>{localEndpoint ? labels.localEndpoint : labels.providerEndpoint}</span>
                                        <input
                                            id="settings-model-endpoint"
                                            dir="ltr"
                                            type="url"
                                            placeholder={selectedPreset.baseUrl || 'https://api.example.com/v1'}
                                            value={endpoint}
                                            maxLength={2048}
                                            required
                                            disabled={working === 'save'}
                                            onChange={(e) => {
                                                setEndpoint(e.target.value);
                                                setCatalog(undefined);
                                                setErrorState(undefined);
                                                setSavedBanner(false);
                                            }}
                                        />
                                    </label>
                                    <label className="cred-field" htmlFor="settings-connection-label">
                                        <span>{labels.connectionLabel}</span>
                                        <input
                                            id="settings-connection-label"
                                            dir="auto"
                                            type="text"
                                            placeholder={selectedPreset.label}
                                            value={label}
                                            maxLength={128}
                                            disabled={working === 'save'}
                                            onChange={(e) => setLabel(e.target.value)}
                                        />
                                    </label>
                                </div>

                                <div className="xratu-popup-key-pair">
                                    <label className="cred-field" htmlFor="settings-model-key">
                                        <span className="xratu-field-label-row">
                                            <span>
                                                {labels.providerKeyLabel}
                                                {localEndpoint && <em className="cred-key-optional"> ({t('credKeyOptional')})</em>}
                                            </span>
                                            {useSavedKey && <InfoTip text={labels.replaceKeyHint} />}
                                        </span>
                                        <div className="cred-secret">
                                            <input
                                                id="settings-model-key"
                                                dir="ltr"
                                                type={showKey ? 'text' : 'password'}
                                                autoComplete="off"
                                                spellCheck={false}
                                                placeholder={useSavedKey
                                                    ? (editingConn?.maskedKey ?? '••••••••')
                                                    : localEndpoint ? t('credKeyOptionalPlaceholder') : 'sk-...'}
                                                value={key}
                                                maxLength={4096}
                                                disabled={working === 'save'}
                                                onChange={(e) => {
                                                    setKey(e.target.value);
                                                    setErrorState(undefined);
                                                    setSavedBanner(false);
                                                }}
                                            />
                                            <button
                                                type="button"
                                                className="cred-secret-toggle"
                                                aria-label={showKey ? t('hidePassword') : t('showPassword')}
                                                title={showKey ? t('hidePassword') : t('showPassword')}
                                                onClick={() => setShowKey((v) => !v)}
                                            >
                                                {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                                            </button>
                                        </div>
                                    </label>
                                </div>

                                {(!localEndpoint || Boolean(key.trim()) || Boolean(editingConn?.auth)) && (
                                    <div className="xratu-advanced-disclosure">
                                        <button
                                            type="button"
                                            className="xratu-advanced-toggle"
                                            aria-expanded={advancedStorageOpen}
                                            onClick={() => setAdvancedStorageOpen((open) => !open)}
                                        >
                                            {advancedStorageOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                                            <span>{labels.advancedOptions}</span>
                                        </button>
                                        {advancedStorageOpen && (
                                            <div className="cred-field xratu-advanced-body">
                                                <label htmlFor="settings-key-storage">{labels.providerKeyStorage}</label>
                                                <Dropdown
                                                    id="settings-key-storage"
                                                    label={labels.providerKeyStorage}
                                                    value={useSavedKey && editingConn?.auth !== 'oauth' ? (editingConn?.auth ?? 'session') : storage}
                                                    disabled={working === 'save' || useSavedKey}
                                                    options={[
                                                        { value: 'session', label: labels.sessionKeyStorage },
                                                        { value: 'protected', label: labels.protectedKeyStorage },
                                                    ]}
                                                    onChange={(value) => setStorage(value === 'protected' ? 'protected' : 'session')}
                                                />
                                            </div>
                                        )}
                                    </div>
                                )}
                            </>
                        )}

                        <div className="xratu-model-lookup-row">
                            <label className="cred-field" htmlFor="settings-model-name">
                                <span>{labels.modelName}</span>
                                <input
                                    id="settings-model-name"
                                    dir="ltr"
                                    value={model}
                                    placeholder="gpt-5.4 / claude-sonnet-4 / deepseek-chat"
                                    maxLength={256}
                                    required
                                    disabled={working === 'save'}
                                    onChange={(e) => setModel(e.target.value)}
                                />
                            </label>
                            <button
                                type="button"
                                className="settings-ghost-action xratu-find-models-btn"
                                disabled={working === 'inspect' || working === 'save' || !endpoint.trim() || !keySatisfied}
                                onClick={() => void inspectModels()}
                            >
                                <RefreshCw size={13} className={working === 'inspect' ? 'spinning' : undefined} />
                                <span>{working === 'inspect' ? labels.findingModels : labels.findModels}</span>
                            </button>
                        </div>

                        {catalog && (
                            <div className="xratu-catalog-status-row">
                                <span className="desktop-settings-status" role="status">
                                    {catalog.length ? `${labels.modelsFound} (${catalog.length})` : labels.noModelsFound}
                                </span>
                                {catalog.length > 0 && (
                                    <Dropdown
                                        id="settings-available-models"
                                        label={labels.availableModels}
                                        value={catalog.some((item) => item.id === model) ? model : catalog[0].id}
                                        disabled={working === 'save'}
                                        options={catalog.map((item) => {
                                            const win = formatWindowBadge(item.contextWindow);
                                            const name = item.displayName && item.displayName !== item.id
                                                ? `${item.displayName} (${item.id})`
                                                : item.id;
                                            return { value: item.id, label: win ? `${name} · ${win}` : name };
                                        })}
                                        onChange={(value) => setModel(value)}
                                    />
                                )}
                            </div>
                        )}

                        {formattedError && (
                            <div className="cred-form-error" role="alert" dir="auto">
                                <p>{formattedError.headline}</p>
                                {formattedError.detail && (
                                    <details className="desktop-error-details">
                                        <summary>{labels.errorDiagnosticsTitle}</summary>
                                        <pre dir="ltr">{formattedError.detail}</pre>
                                    </details>
                                )}
                            </div>
                        )}

                        <div className="cred-form-footer">
                            <p className="cred-security-hint">
                                <Lock size={11} aria-hidden="true" />
                                <span>{labels.credSecurityHintDesktop}</span>
                            </p>
                            <div className="cred-form-actions">
                                <button type="button" className="settings-ghost-action" disabled={working === 'save'} onClick={closeEditor}>
                                    {labels.cancel}
                                </button>
                                <button
                                    type="submit"
                                    className="settings-primary-action cred-save"
                                    disabled={working === 'save' || !model.trim() || !endpoint.trim() || !keySatisfied}
                                >
                                    <Check size={13} aria-hidden="true" />
                                    <span>{labels.useModel}</span>
                                </button>
                            </div>
                        </div>
                    </form>
                </SidePanel>
            )}
        </section>
    );
}
