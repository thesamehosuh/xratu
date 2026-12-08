import { AlertTriangle, Gauge, MessageSquare, Plus, RotateCcw, SlidersHorizontal, Trash2, Type } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DesktopAppearance } from '../../desktop/shared/appearance';
import type { Locale, Snapshot } from '../../desktop/shared/contracts';
import type { DiscoveredRuntime, ModelCatalogItem } from '../../desktop/shared/model-connection';
import { isCliEngineEnabled, type CliEngineModelView } from '../../desktop/shared/orchestration-contracts';
import { strings } from '../../desktop/shared/strings';
import {
    defaultDesktopPrefs,
    modelContextOverrideId,
    type DesktopPrefs,
    type ModelContextOverride,
} from '../../desktop/shared/workflow-contracts';
import { CLI_ENGINES, type CliEngineId, type DesktopEngineId } from '../../packages/engine/src/engines/cliEngines';
import { knownModelKnowledge } from '../../packages/engine/src/modelKnowledge';
import type { AppearancePrefs } from './appearance';
import type { ProviderModels, SavedCredential } from './composerTypes';
import { ComposerModelPicker } from './components/ComposerModelPicker';
import { Dropdown } from './components/Dropdown';
import { ProviderIcon } from './components/ProviderIcon';
import { InfoTip, SettingsRow, SettingsSegmented, SettingsSwitch } from './components/SettingsControls';
import { XratuLogo } from './components/XratuLogo';
import { catalogFromItems, formatModelDisplayName, safeConnectionDisplayLabel } from './desktopConnections';
import { t } from './i18n';
import { setSharedCatalog, useSharedCatalogCache } from './modelCatalogClient';

const CONTEXT_WINDOW_OPTIONS = [
    { value: '32768', label: '32k' },
    { value: '65536', label: '64k' },
    { value: '131072', label: '128k' },
    { value: '200000', label: '200k' },
    { value: '262144', label: '256k' },
    { value: '272000', label: '272k' },
    { value: '400000', label: '400k' },
    { value: '500000', label: '500k' },
    { value: '524288', label: '512k' },
    { value: '1048576', label: '1M' },
] as const;

function formatWindowShort(value: number): string {
    if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`;
    return `${Math.round(value / 1000)}k`;
}

export function DesktopChatSettings({
    language,
    snapshot,
    appearance,
    onChangeAppearance,
    onSnapshotChange,
    onSavedToast,
}: {
    language: Locale;
    snapshot?: Snapshot;
    appearance?: DesktopAppearance;
    onChangeAppearance?: (next: AppearancePrefs) => void;
    onSnapshotChange: (next: Snapshot) => void;
    onSavedToast?: () => void;
}) {
    const labels = strings[language];
    const prefs: DesktopPrefs = snapshot?.desktopPrefs ?? defaultDesktopPrefs;
    const overrides = prefs.modelContextOverrides ?? [];
    const [saving, setSaving] = useState(false);
    const [pickerOpen, setPickerOpen] = useState(false);
    const catalogCache = useSharedCatalogCache();
    const [browsedProvider, setBrowsedProvider] = useState<ProviderModels | null>(null);
    const [localRuntimes, setLocalRuntimes] = useState<DiscoveredRuntime[]>([]);
    const [cliEngineModels, setCliEngineModels] = useState<Partial<Record<CliEngineId, CliEngineModelView[]>>>({});
    const pickerWrapRef = useRef<HTMLDivElement>(null);
    const pickerPopRef = useRef<HTMLDivElement>(null);
    const browseSeq = useRef(0);
    const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
    const mod = isMac ? '⌘' : 'Ctrl';

    const savedConnections = useMemo(() => snapshot?.connections ?? [], [snapshot?.connections]);
    const activeConnection = useMemo(
        () => savedConnections.find((c) => c.id === snapshot?.activeConnectionId) ?? savedConnections[0],
        [savedConnections, snapshot?.activeConnectionId],
    );
    const pickerCredentials = useMemo<SavedCredential[]>(
        () => savedConnections.map((conn) => ({
            id: conn.id,
            providerId: conn.providerId,
            baseUrl: conn.endpoint,
            maskedKey: conn.maskedKey ?? '',
            label: safeConnectionDisplayLabel(conn),
            active: conn.id === activeConnection?.id,
        })),
        [activeConnection?.id, savedConnections],
    );
    const availableEngines = useMemo<DesktopEngineId[]>(() => {
        const list: DesktopEngineId[] = ['xratu'];
        for (const desc of CLI_ENGINES) {
            if (isCliEngineEnabled(snapshot?.engineConfig, desc.id)) list.push(desc.id);
        }
        return list;
    }, [snapshot?.engineConfig]);
    const cliEngineCustomModels = snapshot?.engineConfig?.cliModels;

    const update = useCallback(async (patch: Partial<DesktopPrefs>) => {
        setSaving(true);
        try {
            const reply = await window.workspace.saveDesktopPrefs({ ...prefs, ...patch });
            if (reply.status === 'ok') {
                onSnapshotChange(reply.snapshot);
                onSavedToast?.();
            }
        } finally {
            setSaving(false);
        }
    }, [onSavedToast, onSnapshotChange, prefs]);

    const browseProvider = useCallback(async (credentialId: string, forceRefresh = false) => {
        const conn = savedConnections.find((item) => item.id === credentialId);
        if (!conn) return;
        const reqId = String(++browseSeq.current);
        if (!forceRefresh && catalogCache[credentialId]) {
            setBrowsedProvider({
                type: 'providerModels',
                credentialId,
                requestId: reqId,
                catalog: catalogFromItems(catalogCache[credentialId], [conn.model]),
            });
            return;
        }
        setBrowsedProvider({ type: 'providerModels', credentialId, requestId: reqId });
        try {
            const reply = await window.workspace.inspectConnectionModels({
                connectionId: conn.id,
                useSavedKey: !!conn.auth,
                ...(forceRefresh ? { refresh: true } : {}),
            });
            if (browseSeq.current !== Number(reqId)) return;
            if (reply.status === 'models') {
                const items: ModelCatalogItem[] = reply.catalog ?? reply.models.map((id) => ({ id }));
                setSharedCatalog(credentialId, items);
                setBrowsedProvider({
                    type: 'providerModels',
                    credentialId,
                    requestId: reqId,
                    catalog: catalogFromItems(items, [conn.model]),
                });
            } else if (reply.status === 'error') {
                setBrowsedProvider({
                    type: 'providerModels',
                    credentialId,
                    requestId: reqId,
                    errorKey: reply.detail ?? labels[reply.code],
                });
            }
        } catch {
            if (browseSeq.current === Number(reqId)) {
                setBrowsedProvider({
                    type: 'providerModels',
                    credentialId,
                    requestId: reqId,
                    errorKey: labels.serviceUnavailable,
                });
            }
        }
    }, [catalogCache, labels, savedConnections]);

    useEffect(() => {
        let cancelled = false;
        void window.workspace.detectCliEngines().then((reply) => {
            if (!cancelled && reply.status === 'cliEngines') {
                const map: Partial<Record<CliEngineId, CliEngineModelView[]>> = {};
                for (const eng of reply.engines) {
                    if (eng.models?.length) map[eng.id] = eng.models;
                }
                setCliEngineModels(map);
            }
        }).catch(() => undefined);
        return () => { cancelled = true; };
    }, []);

    useEffect(() => {
        if (!pickerOpen) return;
        let cancelled = false;
        void window.workspace.discoverLocalRuntimes().then((reply) => {
            if (!cancelled && reply.status === 'discoveredRuntimes') {
                setLocalRuntimes(reply.runtimes);
            }
        }).catch(() => undefined);
        void window.workspace.detectCliEngines().then((reply) => {
            if (!cancelled && reply.status === 'cliEngines') {
                const map: Partial<Record<CliEngineId, CliEngineModelView[]>> = {};
                for (const eng of reply.engines) {
                    if (eng.models?.length) map[eng.id] = eng.models;
                }
                setCliEngineModels(map);
            }
        }).catch(() => undefined);
        if (activeConnection && !catalogCache[activeConnection.id]) {
            void browseProvider(activeConnection.id, false);
        }
        const onPointerDown = (event: MouseEvent) => {
            if (!(event.target instanceof Node)) return;
            if (!pickerWrapRef.current?.contains(event.target)) {
                setPickerOpen(false);
            }
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.stopPropagation();
                setPickerOpen(false);
            }
        };
        document.addEventListener('pointerdown', onPointerDown);
        document.addEventListener('keydown', onKeyDown, true);
        return () => {
            cancelled = true;
            document.removeEventListener('pointerdown', onPointerDown);
            document.removeEventListener('keydown', onKeyDown, true);
        };
    }, [activeConnection, browseProvider, catalogCache, pickerOpen]);

    const addOrFocusOverride = useCallback((entry: Omit<ModelContextOverride, 'id' | 'contextWindow'> & { suggestedWindow?: number }) => {
        const id = modelContextOverrideId(entry.engineId, entry.modelId, entry.providerId);
        const existing = overrides.find((item) => item.id === id);
        setPickerOpen(false);
        if (existing) return;
        const suggested = entry.suggestedWindow ?? knownModelKnowledge(entry.modelId)?.contextWindow ?? 131072;
        const clamped = Math.max(4096, Math.min(2_000_000, suggested));
        const next: ModelContextOverride = {
            id,
            engineId: entry.engineId,
            ...(entry.providerId ? { providerId: entry.providerId } : {}),
            ...(entry.providerLabel ? { providerLabel: entry.providerLabel } : {}),
            modelId: entry.modelId,
            ...(entry.label && entry.label !== entry.modelId ? { label: entry.label } : {}),
            contextWindow: clamped,
        };
        void update({ modelContextOverrides: [...overrides, next] });
    }, [overrides, update]);

    const updateOverrideWindow = (id: string, contextWindow: number) => {
        if (!Number.isFinite(contextWindow) || contextWindow < 4096) return;
        const next = overrides.map((item) => (item.id === id ? { ...item, contextWindow } : item));
        void update({ modelContextOverrides: next });
    };

    const removeOverride = (id: string) => {
        void update({ modelContextOverrides: overrides.filter((item) => item.id !== id) });
    };

    const activeCatalog = useMemo(() => {
        if (!activeConnection) return catalogFromItems([]);
        const cached = catalogCache[activeConnection.id] ?? [];
        return catalogFromItems(cached, [activeConnection.model]);
    }, [activeConnection, catalogCache]);

    const numberOptions = (values: number[]) => values.map((value) => ({ value: String(value), label: `${value} px` }));
    const setAppearance = <K extends keyof AppearancePrefs>(key: K, value: AppearancePrefs[K]) => {
        if (!appearance || !onChangeAppearance) return;
        onChangeAppearance({ ...appearance, [key]: value });
    };

    const overrideOptionsFor = (currentValue: number, nativeMax?: number): Array<{ value: string; label: string }> => {
        // Always keep all standard presets up to 1M selectable - provider catalogs
        // can report conservative defaults while models/tiers support up to 1M.
        const base: Array<{ value: string; label: string }> = CONTEXT_WINDOW_OPTIONS.map((opt) => ({
            value: opt.value,
            label: nativeMax && Number(opt.value) === nativeMax
                ? `${opt.label} (${labels.chatContextNativeLimit})`
                : opt.label,
        }));
        if (nativeMax && !base.some((opt) => Number(opt.value) === nativeMax)) {
            base.push({ value: String(nativeMax), label: `${formatWindowShort(nativeMax)} (${labels.chatContextNativeLimit})` });
            base.sort((a, b) => Number(a.value) - Number(b.value));
        }
        if (!base.some((opt) => Number(opt.value) === currentValue)) {
            base.push({ value: String(currentValue), label: formatWindowShort(currentValue) });
            base.sort((a, b) => Number(a.value) - Number(b.value));
        }
        return base;
    };

    return (
        <section className="settings-page preferences-page">
            <div className="settings-scroll xratu-settings-top" aria-busy={saving}>
                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <MessageSquare size={14} aria-hidden="true" />
                            <h3>{labels.chatComposerSection}</h3>
                        </span>
                    </div>
                    <div className="preference-group xratu-settings-card">
                        <SettingsRow
                            title={labels.chatSendShortcutTitle}
                            info={labels.chatSendShortcutHelp}
                            control={(
                                <SettingsSegmented
                                    id="chat-send-shortcut"
                                    label={labels.chatSendShortcutTitle}
                                    value={prefs.sendShortcut}
                                    disabled={saving}
                                    options={[
                                        {
                                            value: 'enter',
                                            label: labels.chatSendEnter,
                                            content: <span className="xratu-seg-kbd" dir="ltr"><kbd className="xratu-keycap">↵</kbd><span>Enter</span></span>,
                                        },
                                        {
                                            value: 'mod-enter',
                                            label: labels.chatSendModEnter,
                                            content: <span className="xratu-seg-kbd" dir="ltr"><kbd className="xratu-keycap">{mod}</kbd><kbd className="xratu-keycap">↵</kbd></span>,
                                        },
                                    ]}
                                    onChange={(val) => void update({ sendShortcut: val })}
                                />
                            )}
                        />
                        <SettingsRow
                            title={labels.chatFollowUpTitle}
                            info={labels.chatFollowUpHelp}
                            control={(
                                <SettingsSegmented
                                    id="chat-followup-behavior"
                                    label={labels.chatFollowUpTitle}
                                    value={prefs.followUpBehavior}
                                    disabled={saving}
                                    options={[
                                        { value: 'queue', label: labels.chatFollowUpQueue },
                                        { value: 'steer', label: labels.chatFollowUpSteer },
                                    ]}
                                    onChange={(val) => void update({ followUpBehavior: val })}
                                />
                            )}
                        />
                        <SettingsRow
                            title={labels.chatDoubleEnterTitle}
                            info={labels.chatDoubleEnterHelp}
                            control={(
                                <SettingsSwitch
                                    checked={prefs.doubleEnterToSteer}
                                    disabled={saving}
                                    label={labels.chatDoubleEnterTitle}
                                    onChange={(next) => void update({ doubleEnterToSteer: next })}
                                />
                            )}
                        />
                    </div>
                </section>

                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <SlidersHorizontal size={14} aria-hidden="true" />
                            <h3>{labels.chatTranscriptSection}</h3>
                        </span>
                    </div>
                    <div className="preference-group xratu-settings-card">
                        <SettingsRow
                            title={labels.chatReplyLanguageTitle}
                            info={labels.chatReplyLanguageHelp}
                            control={(
                                <SettingsSegmented
                                    id="chat-reply-language"
                                    label={labels.chatReplyLanguageTitle}
                                    value={prefs.replyLanguage}
                                    disabled={saving}
                                    options={[
                                        { value: 'interface', label: labels.chatReplyInterface },
                                        { value: 'auto', label: labels.chatReplyAuto },
                                        { value: 'en', label: labels.chatReplyEn },
                                        { value: 'fa', label: labels.chatReplyFa },
                                    ]}
                                    onChange={(val) => void update({ replyLanguage: val })}
                                />
                            )}
                        />
                        <SettingsRow
                            title={labels.chatContextMeterTitle}
                            info={labels.chatContextMeterHelp}
                            control={(
                                <SettingsSwitch
                                    checked={prefs.showContextMeter}
                                    disabled={saving}
                                    label={labels.chatContextMeterTitle}
                                    onChange={(next) => void update({ showContextMeter: next })}
                                />
                            )}
                        />
                    </div>
                </section>

                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <Gauge size={14} aria-hidden="true" />
                            <h3>{labels.chatContextSection}</h3>
                        </span>
                    </div>
                    <div className="preference-group xratu-settings-card xratu-context-card">
                        <div className="xratu-per-model-ctx-block">
                            <div className="xratu-per-model-ctx-head">
                                <span className="xratu-settings-row-title-line">
                                    <span className="xratu-settings-row-title">{labels.chatContextWindowTitle}</span>
                                    <InfoTip text={labels.chatContextWindowHelp} label={labels.chatContextWindowTitle} />
                                </span>
                            </div>

                            {overrides.length === 0 ? (
                                <p className="xratu-per-model-ctx-empty">{labels.chatPerModelContextEmpty}</p>
                            ) : (
                                <div className="xratu-per-model-ctx-list" role="list">
                                    {overrides.map((item) => {
                                        const brandId = item.engineId === 'claude'
                                            ? 'claude'
                                            : item.engineId === 'codex'
                                                ? 'codex'
                                                : item.engineId === 'opencode'
                                                    ? 'opencode'
                                                    : item.providerId ?? 'xratu';
                                        const displayModel = formatModelDisplayName(item.modelId, item.label);
                                        const safeProvider = item.providerLabel
                                            ? safeConnectionDisplayLabel({ providerId: item.providerId, label: item.providerLabel })
                                            : (item.engineId !== 'xratu' ? item.engineId : undefined);
                                        const cliNativeMax = item.engineId !== 'xratu'
                                            ? cliEngineModels[item.engineId]?.find((m) => m.id === item.modelId)?.contextWindow
                                            : undefined;
                                        const nativeMax = cliNativeMax ?? knownModelKnowledge(item.modelId)?.contextWindow;
                                        const exceedsNative = Boolean(nativeMax && item.contextWindow > Math.max(nativeMax, 1_048_576));
                                        const tooSmall = item.contextWindow < 32_768;
                                        return (
                                            <div key={item.id} className={`xratu-per-model-ctx-row${exceedsNative || tooSmall ? ' has-warning' : ''}`} role="listitem">
                                                <div className="xratu-per-model-ctx-main">
                                                    <div className="xratu-per-model-ctx-identity">
                                                        <span className="xratu-per-model-ctx-icon" aria-hidden="true">
                                                            {brandId === 'xratu'
                                                                ? <XratuLogo size={15} />
                                                                : <ProviderIcon id={brandId} label={safeProvider ?? item.engineId} />}
                                                        </span>
                                                        <div className="xratu-per-model-ctx-meta">
                                                            <strong dir="ltr">{displayModel}</strong>
                                                            <span className="xratu-per-model-ctx-sub">
                                                                {safeProvider && <bdi dir="auto">{safeProvider}</bdi>}
                                                                {nativeMax && (
                                                                    <span className="xratu-per-model-ctx-native" dir="ltr">
                                                                        {labels.chatContextNativeLimit}: {formatWindowShort(nativeMax)}
                                                                    </span>
                                                                )}
                                                            </span>
                                                        </div>
                                                    </div>
                                                    <div className="xratu-per-model-ctx-controls">
                                                        <Dropdown
                                                            id={`chat-model-ctx-${item.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`}
                                                            label={`${labels.chatContextWindowTitle}: ${displayModel}`}
                                                            value={String(item.contextWindow)}
                                                            disabled={saving}
                                                            options={overrideOptionsFor(item.contextWindow, nativeMax)}
                                                            onChange={(val) => updateOverrideWindow(item.id, Number(val) || item.contextWindow)}
                                                        />
                                                        {exceedsNative && nativeMax && (
                                                            <button
                                                                type="button"
                                                                className="ghost-btn small"
                                                                disabled={saving}
                                                                aria-label={`${labels.chatContextResetSafe}: ${displayModel}`}
                                                                title={labels.chatContextResetSafe}
                                                                onClick={() => updateOverrideWindow(item.id, nativeMax)}
                                                            >
                                                                <RotateCcw size={13} />
                                                            </button>
                                                        )}
                                                        <button
                                                            type="button"
                                                            className="ghost-btn small"
                                                            disabled={saving}
                                                            aria-label={`${labels.chatRemoveModelOverride}: ${displayModel}`}
                                                            title={labels.chatRemoveModelOverride}
                                                            onClick={() => removeOverride(item.id)}
                                                        >
                                                            <Trash2 size={14} />
                                                        </button>
                                                    </div>
                                                </div>
                                                {(exceedsNative || tooSmall) && (
                                                    <div className="xratu-per-model-ctx-warn" role="alert">
                                                        <AlertTriangle size={12} aria-hidden="true" />
                                                        <span>{exceedsNative ? labels.chatContextExceedsLimit : labels.chatContextTooSmallWarn}</span>
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            )}

                            <div className="xratu-per-model-add-wrap input-bar" ref={pickerWrapRef}>
                                <button
                                    type="button"
                                    id="chat-add-model-context"
                                    className="settings-ghost-action xratu-per-model-add-btn"
                                    disabled={saving}
                                    aria-expanded={pickerOpen}
                                    onClick={() => setPickerOpen((open) => !open)}
                                >
                                    <Plus size={14} aria-hidden="true" />
                                    <span>{labels.chatAddModelOverride}</span>
                                </button>

                                {pickerOpen && (
                                    <ComposerModelPicker
                                        popupRef={pickerPopRef}
                                        engine="xratu"
                                        models={activeCatalog.models}
                                        names={activeCatalog.displayNames}
                                        capabilities={activeCatalog.capabilities}
                                        windows={activeCatalog.contextWindows}
                                        selected={null}
                                        formatWindow={formatWindowShort}
                                        pickerCredentials={pickerCredentials}
                                        activePickerCredential={activeConnection?.id ?? null}
                                        providerModels={browsedProvider}
                                        modelFavorites={snapshot?.modelPrefs?.favorites ?? []}
                                        availableEngines={availableEngines}
                                        cliEngineCustomModels={cliEngineCustomModels}
                                        cliEngineModels={cliEngineModels}
                                        localRuntimes={localRuntimes}
                                        onBrowseProvider={(credentialId, refresh) => void browseProvider(credentialId, refresh)}
                                        onSelect={(modelId, providerConnectionId) => {
                                            const conn = savedConnections.find((c) => c.id === providerConnectionId) ?? activeConnection;
                                            const items = conn ? (catalogCache[conn.id] ?? []) : [];
                                            const found = items.find((m) => m.id === modelId);
                                            addOrFocusOverride({
                                                engineId: 'xratu',
                                                providerId: conn?.providerId,
                                                providerLabel: conn ? safeConnectionDisplayLabel(conn) : undefined,
                                                modelId,
                                                label: formatModelDisplayName(modelId, found?.displayName),
                                                suggestedWindow: found?.contextWindow,
                                            });
                                        }}
                                        onSelectEngineModel={(engineId, modelId, providerConnectionId) => {
                                            if (engineId === 'xratu') {
                                                const conn = savedConnections.find((c) => c.id === providerConnectionId) ?? activeConnection;
                                                const items = conn ? (catalogCache[conn.id] ?? []) : [];
                                                const found = items.find((m) => m.id === modelId);
                                                addOrFocusOverride({
                                                    engineId: 'xratu',
                                                    providerId: conn?.providerId,
                                                    providerLabel: conn ? safeConnectionDisplayLabel(conn) : undefined,
                                                    modelId,
                                                    label: formatModelDisplayName(modelId, found?.displayName),
                                                    suggestedWindow: found?.contextWindow,
                                                });
                                                return;
                                            }
                                            const desc = CLI_ENGINES.find((e) => e.id === engineId);
                                            const liveMatched = cliEngineModels[engineId]?.find((m) => m.id === modelId);
                                            const matched = desc?.models.find((m) => m.id === modelId);
                                            addOrFocusOverride({
                                                engineId,
                                                providerId: engineId,
                                                providerLabel: desc?.shortLabel ?? engineId,
                                                modelId,
                                                label: formatModelDisplayName(modelId, liveMatched?.label ?? matched?.label),
                                                suggestedWindow: liveMatched?.contextWindow ?? matched?.contextWindow,
                                            });
                                        }}
                                        onSelectLocalRuntimeModel={(runtime, modelId) => {
                                            const found = runtime.models.find((m) => m.id === modelId);
                                            const providerId = runtime.runtime === 'lm-studio'
                                                ? 'lmstudio'
                                                : runtime.runtime === 'llama.cpp'
                                                    ? 'llamacpp'
                                                    : runtime.runtime;
                                            addOrFocusOverride({
                                                engineId: 'xratu',
                                                providerId,
                                                providerLabel: runtime.name,
                                                modelId,
                                                label: formatModelDisplayName(modelId, found?.displayName),
                                                suggestedWindow: found?.contextWindow,
                                            });
                                        }}
                                    />
                                )}
                            </div>
                        </div>

                        <SettingsRow
                            title={labels.chatAutoCompactTitle}
                            info={labels.chatAutoCompactHelp}
                            control={(
                                <SettingsSegmented
                                    id="chat-auto-compact"
                                    label={labels.chatAutoCompactTitle}
                                    value={String(prefs.autoCompactThreshold ?? 85)}
                                    disabled={saving}
                                    options={[
                                        { value: '0', label: labels.chatAutoCompactOff },
                                        { value: '60', label: '60%' },
                                        { value: '75', label: '75%' },
                                        { value: '85', label: '85%' },
                                        { value: '90', label: '90%' },
                                    ]}
                                    onChange={(val) => void update({ autoCompactThreshold: Number(val) || 0 })}
                                />
                            )}
                        />
                    </div>
                </section>

                {appearance && onChangeAppearance && (
                    <section className="settings-card preference-section">
                        <div className="settings-section-head">
                            <span className="desktop-section-title-icon">
                                <Type size={14} aria-hidden="true" />
                                <h3>{labels.chatTypographySection}</h3>
                            </span>
                        </div>
                        <div className="preference-group xratu-settings-card appearance-controls">
                            <SettingsRow
                                title={t('appearanceWidth')}
                                control={(
                                    <SettingsSegmented
                                        id="chat-conversation-width"
                                        label={t('appearanceWidth')}
                                        value={appearance.width}
                                        options={[
                                            { value: 'compact', label: t('appearanceNarrow') },
                                            { value: 'standard', label: t('appearanceStandard') },
                                            { value: 'wide', label: t('appearanceWide') },
                                        ]}
                                        onChange={(val) => setAppearance('width', val)}
                                    />
                                )}
                            />
                            <SettingsRow
                                title={t('appearanceTextSize')}
                                htmlFor="appearance-text-size"
                                control={(
                                    <Dropdown
                                        id="appearance-text-size"
                                        label={t('appearanceTextSize')}
                                        value={String(appearance.textSize)}
                                        options={numberOptions([12, 14, 16, 18])}
                                        onChange={(value) => {
                                            const n = Number(value);
                                            if (n === 12 || n === 14 || n === 16 || n === 18) setAppearance('textSize', n);
                                        }}
                                    />
                                )}
                            />
                            <SettingsRow
                                title={t('appearanceCodeSize')}
                                htmlFor="appearance-code-size"
                                control={(
                                    <Dropdown
                                        id="appearance-code-size"
                                        label={t('appearanceCodeSize')}
                                        value={String(appearance.codeSize)}
                                        options={numberOptions([12, 13.5, 14, 16])}
                                        onChange={(value) => {
                                            const n = Number(value);
                                            if (n === 12 || n === 13.5 || n === 14 || n === 16) setAppearance('codeSize', n);
                                        }}
                                    />
                                )}
                            />
                        </div>
                    </section>
                )}
            </div>
        </section>
    );
}
