import { m } from 'motion/react';
import { Activity, Check, ChevronDown, ChevronRight, Eye, Gift, History, Laptop, RefreshCw, Search, Star, TriangleAlert, Wrench } from 'lucide-react';
import { useId, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { MotionDisclosure, popoverMotion } from './motion/primitives';
import { modelFavoriteKey } from '../../../src/modelPicker';
import type { ModelCapability, ModelFavorite } from '../../../src/modelPicker';
import type { DiscoveredRuntime } from '../../../desktop/shared/model-connection';
import { CLI_ENGINES, isOpenCodeFreeModel, OPENCODE_FREE_FALLBACK_MODELS, type CliEngineId, type CliEngineModelOption, type DesktopEngineId } from '../../../packages/engine/src/engines/cliEngines';
import { PROVIDER_LABELS } from '../../../packages/engine/src/providerIdentity';
import { strings } from '../../../desktop/shared/strings';
import { formatModelDisplayName, modelFlagshipScore, partitionLegacyModels, scoreModelQueryMatch } from '../desktopConnections';
import { getLocale, t, tf, tOrRaw } from '../i18n';
import type { ModelPingState, ProviderModels, SavedCredential } from '../composerTypes';
import { ProviderIcon } from './ProviderIcon';
import { XratuLogo } from './XratuLogo';

type Scope = 'favorites' | 'free' | 'models' | `provider:${string}`;
type DockTab = 'favorites' | 'local' | DesktopEngineId;

export interface ComposerModelPickerConnections {
    pickerCredentials?: SavedCredential[];
    activePickerCredential?: string | null;
    providerModels?: ProviderModels | null;
    selectingModel?: boolean;
    modelSelectionError?: string;
    modelFavorites?: ModelFavorite[];
    availableEngines?: DesktopEngineId[];
    cliEngineCustomModels?: Partial<Record<CliEngineId, string>>;
    cliEngineModels?: Partial<Record<CliEngineId, readonly CliEngineModelOption[]>>;
    opencodeFreeOnly?: boolean;
    onToggleOpenCodeFreeOnly?: (next: boolean) => void;
    localRuntimes?: DiscoveredRuntime[];
    onBrowseProvider?: (credentialId: string, refresh?: boolean) => void;
    onToggleModelFavorite?: (favorite: ModelFavorite, enabled: boolean) => void;
    onSelectEngineModel?: (engine: DesktopEngineId, model: string, provider?: string) => void;
    onSwitchEngine?: (engine: DesktopEngineId) => void;
    onSelectLocalRuntimeModel?: (runtime: DiscoveredRuntime, model: string) => void;
    onAddConnection?: () => void;
    addConnectionLabel?: string;
}

function nativeProviderLabel(id: string): string {
    return Object.prototype.hasOwnProperty.call(PROVIDER_LABELS, id) ? PROVIDER_LABELS[id] : id;
}

function engineDisplayLabel(id: DesktopEngineId): string {
    if (id === 'xratu') return t('engineXratu');
    const desc = CLI_ENGINES.find((e) => e.id === id);
    return desc?.shortLabel ?? id;
}

/** Context window and vision capability badges are shown for Xratu and OpenCode only. */
function showsMetadataBadges(row: Row): boolean {
    return row.engine === 'xratu' || row.engine === 'opencode';
}

const isMacPlatform = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);

interface Row {
    engine: DesktopEngineId;
    model: string;
    label: string;
    provider?: string;
    providerLabel?: string;
    brandId?: string;
    capability?: ModelCapability;
    window?: number;
    unavailable?: boolean;
    localRuntime?: DiscoveredRuntime;
}

interface Props extends ComposerModelPickerConnections {
    popupRef: Ref<HTMLDivElement>;
    engine: DesktopEngineId;
    models: string[];
    names?: Record<string, string>;
    capabilities?: Record<string, ModelCapability>;
    windows?: Record<string, number>;
    selected?: string | null;
    pings?: Record<string, ModelPingState>;
    refreshing?: boolean;
    selectionDisabled?: boolean;
    onSelect?: (model: string, provider?: string) => void;
    onRefresh?: () => void;
    onPing?: (model: string) => void;
    formatWindow: (value: number) => string;
    headerRight?: ReactNode;
    footer?: ReactNode;
    showFavorites?: boolean;
}

export function ComposerModelPicker({
    popupRef, engine, models, names, capabilities, windows, selected, pings, refreshing,
    selectionDisabled, onSelect, onRefresh, onPing, formatWindow, headerRight, footer, showFavorites = true,
    pickerCredentials = [], activePickerCredential, providerModels, selectingModel,
    modelSelectionError, modelFavorites = [], availableEngines, cliEngineCustomModels, cliEngineModels, opencodeFreeOnly = false, onToggleOpenCodeFreeOnly, localRuntimes = [],
    onBrowseProvider, onToggleModelFavorite, onSelectEngineModel, onSwitchEngine, onSelectLocalRuntimeModel, onAddConnection, addConnectionLabel,
}: Props) {
    const labels = strings[getLocale() === 'fa' ? 'fa' : 'en'];
    const listId = useId();
    const useFloatingEngineDock = Boolean(availableEngines && availableEngines.length > 0);
    const activeLocalRuntimes = localRuntimes.filter((runtime) => runtime.models.length > 0);
    const dockEngines: DesktopEngineId[] = useFloatingEngineDock
        ? availableEngines!
        : [engine];

    const [dockTab, setDockTab] = useState<DockTab>(engine);
    const [scope, setScope] = useState<Scope>(useFloatingEngineDock ? 'models' : (showFavorites ? 'favorites' : 'models'));
    const [query, setQuery] = useState('');
    const [legacyExpanded, setLegacyExpanded] = useState(false);
    const [activeRow, setActiveRow] = useState<string>();

    const effectiveDockTab: DockTab = dockTab === 'local' && activeLocalRuntimes.length === 0 ? engine : dockTab;
    const isFavoritesView = useFloatingEngineDock ? effectiveDockTab === 'favorites' : scope === 'favorites';
    const isLocalTab = useFloatingEngineDock && effectiveDockTab === 'local';
    const effectiveEngine: DesktopEngineId = (effectiveDockTab === 'favorites' || effectiveDockTab === 'local') ? engine : effectiveDockTab;
    const isXratuTab = !isFavoritesView && !isLocalTab && effectiveEngine === 'xratu';
    const isOpenCodeTab = !isFavoritesView && !isLocalTab && effectiveEngine === 'opencode';
    const isSingleProviderCli = !isFavoritesView && !isLocalTab && effectiveEngine !== 'xratu' && effectiveEngine !== 'opencode';

    const codexCredential = pickerCredentials.find((item) => item.providerId === 'chatgpt-codex' && item.id === activePickerCredential)
        ?? pickerCredentials.find((item) => item.providerId === 'chatgpt-codex');

    const xratuProviders = pickerCredentials
        .filter((item) => item.providerId !== 'chatgpt-codex' || item.id === codexCredential?.id)
        .map(({ id, providerId, label }) => ({
            id,
            brandId: providerId,
            label: providerId === 'chatgpt-codex'
                ? 'Codex'
                : /[\w.+%-]+@[\w.-]+\.[a-z]{2,}/i.test(label)
                    ? nativeProviderLabel(providerId)
                    : label,
        }));
    const xratuByProvider = new Map(xratuProviders.map((p) => [p.id, p.label]));
    const xratuBrands = new Map(xratuProviders.map((p) => [p.id, p.brandId]));

    // Build model catalog for CLI engines (preferring real dynamically discovered models when present)
    const resolveCliModels = (cliId: CliEngineId): readonly CliEngineModelOption[] => {
        const discovered = cliEngineModels?.[cliId];
        if (discovered && discovered.length > 0) {
            return discovered;
        }
        return CLI_ENGINES.find((item) => item.id === cliId)?.models ?? [];
    };
    const cliDescriptor = effectiveEngine !== 'xratu'
        ? CLI_ENGINES.find((item) => item.id === effectiveEngine)
        : undefined;
    const cliBaseModels = effectiveEngine !== 'xratu' ? resolveCliModels(effectiveEngine) : [];
    const cliCustomModel = effectiveEngine !== 'xratu' ? cliEngineCustomModels?.[effectiveEngine]?.trim() : undefined;
    const cliModelOptions = cliDescriptor
        ? [
            ...(cliCustomModel && !cliBaseModels.some((m) => m.id === cliCustomModel)
                ? [{ id: cliCustomModel, label: formatModelDisplayName(cliCustomModel), provider: effectiveEngine === 'opencode' ? (cliCustomModel.includes('/') ? cliCustomModel.split('/')[0] : 'opencode') : effectiveEngine }]
                : []),
            ...cliBaseModels,
        ]
        : [];

    const openCodeProviders = isOpenCodeTab && !opencodeFreeOnly
        ? (engine === 'opencode' && models.length > 0 && !useFloatingEngineDock
            ? Array.from(new Set(models.flatMap((model) => capabilities?.[model]?.provider ?? [])))
                .map((id) => ({ id, brandId: id, label: nativeProviderLabel(id) }))
            : Array.from(new Set(cliModelOptions.map((m) => m.provider ?? 'opencode')))
                .map((id) => ({ id, brandId: id, label: nativeProviderLabel(id) })))
        : [];

    const localProviders = isLocalTab
        ? activeLocalRuntimes.map((rt) => ({
            id: rt.id,
            brandId: rt.runtime === 'lm-studio' ? 'lmstudio' : rt.runtime === 'llama.cpp' ? 'llamacpp' : rt.runtime,
            label: rt.name,
        }))
        : [];

    const providers = isLocalTab ? localProviders : isXratuTab ? xratuProviders : isOpenCodeTab ? openCodeProviders : [];
    const byProvider = new Map(providers.map((p) => [p.id, p.label]));
    const brands = new Map(providers.map((p) => [p.id, p.brandId]));

    const activeProvider = isLocalTab
        ? localProviders[0]?.id
        : isXratuTab
            ? activePickerCredential
            : isOpenCodeTab
                ? (engine === 'opencode' && !useFloatingEngineDock
                    ? capabilities?.[selected ?? '']?.provider
                    : cliModelOptions.find((m) => m.id === selected)?.provider ?? openCodeProviders[0]?.id)
                : undefined;

    const visibleScope: Scope = isFavoritesView
        ? 'favorites'
        : scope === 'models' && activeProvider && byProvider.has(activeProvider)
            ? `provider:${activeProvider}`
            : scope.startsWith('provider:') && !byProvider.has(scope.slice(9))
                ? (providers[0] ? `provider:${providers[0].id}` : 'models')
                : scope;

    const provider = visibleScope.startsWith('provider:') ? visibleScope.slice(9) : undefined;
    const inactiveXratuProvider = isXratuTab && provider !== undefined && provider !== activePickerCredential;
    const response = inactiveXratuProvider && providerModels?.credentialId === provider ? providerModels : null;
    const catalog = response?.catalog;
    const loading = inactiveXratuProvider && !catalog && !response?.errorKey;
    const favorites = new Set(modelFavorites.map(modelFavoriteKey));

    const xratuPrimaryRows: Row[] = models.map((model) => {
        const id = activePickerCredential ?? undefined;
        return {
            engine: 'xratu',
            model,
            label: formatModelDisplayName(model, names?.[model]),
            provider: id,
            providerLabel: id ? xratuByProvider.get(id) : undefined,
            brandId: id ? xratuBrands.get(id) : undefined,
            capability: capabilities?.[model],
            window: windows?.[model],
        };
    });

    const cliRows = (cliId: CliEngineId): Row[] => {
        const desc = CLI_ENGINES.find((item) => item.id === cliId);
        if (!desc) return [];
        const baseModels = resolveCliModels(cliId);
        const custom = cliEngineCustomModels?.[cliId]?.trim();
        const list = [
            ...(custom && !baseModels.some((m) => m.id === custom)
                ? [{ id: custom, label: custom, provider: cliId === 'opencode' ? (custom.includes('/') ? custom.split('/')[0] : 'opencode') : cliId }]
                : []),
            ...baseModels,
        ];
        return list.map((item) => {
            const prov = item.provider ?? cliId;
            const cap: ModelCapability = {};
            if (item.supportsVision === true) cap.vision = true;
            if (item.supportsTools === false) cap.noTools = true;
            if (item.supportsReasoning === true) cap.reasoning = true;
            if (item.supportsReasoning === false) cap.noReasoning = true;
            if (item.reasoningLevels?.length) cap.reasoningLevels = item.reasoningLevels as ModelCapability['reasoningLevels'];
            if (
                cliId === 'opencode'
                && isOpenCodeFreeModel({ engineId: 'opencode', model: item.id, provider: prov, free: item.free })
            ) {
                cap.free = true;
            }
            return {
                engine: cliId,
                model: item.id,
                label: formatModelDisplayName(item.id, item.label),
                provider: prov,
                providerLabel: cliId === 'opencode' ? nativeProviderLabel(prov) : desc.shortLabel,
                brandId: cliId === 'opencode' ? prov : cliId,
                window: item.contextWindow,
                ...(Object.keys(cap).length ? { capability: cap } : {}),
            };
        });
    };

    const xratuFavoriteIdentity = (modelId: string, fallbackLabel: string, fallbackBrand?: string) => {
        const lower = modelId.toLowerCase();
        if (fallbackBrand === 'chatgpt-codex' || fallbackBrand === 'openai' || /^(?:openai\/)?(?:gpt|chatgpt|o[134])/.test(lower)) {
            return { providerLabel: 'OpenAI', brandId: 'openai' };
        }
        if (fallbackBrand === 'anthropic' || /^(?:anthropic\/)?claude/.test(lower)) {
            return { providerLabel: 'Anthropic', brandId: 'anthropic' };
        }
        return { providerLabel: fallbackLabel, brandId: fallbackBrand };
    };

    const favoriteRows = (): Row[] => {
        const xratuAvailable = new Map(
            xratuPrimaryRows
                .filter((row) => row.provider !== undefined)
                .map((row) => [modelFavoriteKey({ engine: 'xratu', provider: row.provider!, model: row.model }), row]),
        );
        return modelFavorites.flatMap((favorite) => {
            if (!useFloatingEngineDock && favorite.engine !== engine) return [];
            if (favorite.engine === 'xratu') {
                const live = xratuAvailable.get(modelFavoriteKey(favorite));
                if (live) {
                    const id = xratuFavoriteIdentity(live.model, live.providerLabel ?? '', live.brandId);
                    return [{ ...live, providerLabel: id.providerLabel || live.providerLabel, brandId: id.brandId ?? live.brandId }];
                }
                const label = xratuByProvider.get(favorite.provider);
                if (!label) return [];
                const id = xratuFavoriteIdentity(favorite.model, label, xratuBrands.get(favorite.provider));
                return [{
                    engine: 'xratu',
                    model: favorite.model,
                    label: formatModelDisplayName(favorite.model, favorite.label),
                    provider: favorite.provider,
                    providerLabel: id.providerLabel,
                    brandId: id.brandId,
                }];
            }
            const desc = CLI_ENGINES.find((item) => item.id === favorite.engine);
            if (!desc) return [];
            const discovered = resolveCliModels(favorite.engine).find((m) => m.id === favorite.model);
            const preset = discovered ?? desc.models.find((m) => m.id === favorite.model);
            return [{
                engine: favorite.engine,
                model: favorite.model,
                label: formatModelDisplayName(favorite.model, favorite.label || preset?.label),
                provider: favorite.provider,
                providerLabel: favorite.engine === 'opencode' ? nativeProviderLabel(favorite.provider) : desc.shortLabel,
                brandId: favorite.engine === 'opencode' ? favorite.provider : favorite.engine,
                window: preset?.contextWindow,
            }];
        });
    };

    let rows: Row[];
    if (isFavoritesView) {
        rows = favoriteRows();
    } else if (isLocalTab) {
        const chosenRuntime = activeLocalRuntimes.find((rt) => rt.id === provider) ?? activeLocalRuntimes[0];
        const brandId = chosenRuntime
            ? (chosenRuntime.runtime === 'lm-studio' ? 'lmstudio' : chosenRuntime.runtime === 'llama.cpp' ? 'llamacpp' : chosenRuntime.runtime)
            : 'ollama';
        rows = chosenRuntime
            ? chosenRuntime.models.map((item) => ({
                engine: 'xratu' as const,
                model: item.id,
                label: formatModelDisplayName(item.id, item.displayName),
                provider: chosenRuntime.id,
                providerLabel: chosenRuntime.name,
                brandId,
                window: item.contextWindow,
                capability: {
                    vision: item.supportsVision,
                    noTools: item.supportsTools === false,
                    reasoning: item.supportsReasoning,
                    reasoningLevels: item.reasoningLevels,
                },
                localRuntime: chosenRuntime,
            }))
            : [];
    } else if (isXratuTab) {
        if (visibleScope === 'free') {
            rows = xratuPrimaryRows.filter((row) => row.capability?.free === true);
        } else if (inactiveXratuProvider) {
            rows = (catalog?.models ?? []).map((model) => ({
                engine: 'xratu' as const,
                model,
                provider,
                providerLabel: provider ? xratuByProvider.get(provider) : undefined,
                brandId: provider ? xratuBrands.get(provider) : undefined,
                label: formatModelDisplayName(model, catalog?.displayNames[model]),
                capability: catalog?.capabilities[model],
                window: catalog?.contextWindows[model],
            }));
        } else {
            rows = xratuPrimaryRows;
        }
    } else if (isOpenCodeTab) {
        const ocAll = !useFloatingEngineDock && engine === 'opencode' && models.length > 0
            ? models.map((model) => {
                const prov = capabilities?.[model]?.provider;
                return {
                    engine: 'opencode' as const,
                    model,
                    label: formatModelDisplayName(model, names?.[model]),
                    provider: prov,
                    providerLabel: prov ? nativeProviderLabel(prov) : undefined,
                    brandId: prov,
                    capability: capabilities?.[model],
                    window: windows?.[model],
                };
            })
            : cliRows('opencode');
        if (opencodeFreeOnly || visibleScope === 'free') {
            const freeOnlyRows = ocAll.filter((r) => isOpenCodeFreeModel({
                engineId: 'opencode',
                model: r.model,
                provider: r.provider,
                free: r.capability?.free,
            }));
            rows = freeOnlyRows.length > 0
                ? freeOnlyRows
                : OPENCODE_FREE_FALLBACK_MODELS.map((m) => ({
                    engine: 'opencode' as const,
                    model: m.id,
                    label: formatModelDisplayName(m.id, m.label),
                    provider: m.provider,
                    providerLabel: nativeProviderLabel(m.provider ?? 'opencode'),
                    brandId: m.provider ?? 'opencode',
                    window: m.contextWindow,
                    capability: {
                        free: true,
                        ...(m.supportsVision ? { vision: true } : {}),
                        ...(m.supportsReasoning ? { reasoning: true } : {}),
                    },
                }));
        } else {
            rows = provider
                ? ocAll.filter((r) => r.provider === provider)
                : ocAll;
        }
    } else {
        rows = cliRows(effectiveEngine as CliEngineId);
    }

    const rowKey = (row: Row) => modelFavoriteKey({ engine: row.engine, provider: row.provider ?? '', model: row.model });
    const current = (row: Row) => {
        if (row.engine !== engine) return false;
        if (row.engine === 'xratu') {
            return row.model === selected && row.provider === (activePickerCredential ?? undefined);
        }
        return row.model === (selected || 'default');
    };

    const trimmedQuery = query.trim();
    const scored = rows
        .map((row) => ({
            row,
            score: scoreModelQueryMatch(
                { model: row.model, label: row.label, providerLabel: row.providerLabel, ownedBy: row.capability?.ownedBy },
                trimmedQuery,
            ),
        }))
        .filter((entry) => entry.score > 0);

    if (trimmedQuery) {
        scored.sort((a, b) => (
            (b.score - a.score)
            || (Number(current(b.row)) - Number(current(a.row)))
            || (Number(favorites.has(rowKey(b.row))) - Number(favorites.has(rowKey(a.row))))
            || (modelFlagshipScore(b.row.model) - modelFlagshipScore(a.row.model))
            || a.row.label.localeCompare(b.row.label)
        ));
    } else if (rows.length > 12 && !isFavoritesView) {
        // On large multi-vendor catalogs (OpenRouter, Avalai, OpenCode), surface
        // selected, starred, and frontier models first so Ctrl+1..6 stay useful.
        scored.sort((a, b) => (
            (Number(current(b.row)) - Number(current(a.row)))
            || (Number(favorites.has(rowKey(b.row))) - Number(favorites.has(rowKey(a.row))))
            || (modelFlagshipScore(b.row.model) - modelFlagshipScore(a.row.model))
            || a.row.label.localeCompare(b.row.label)
        ));
    }
    const filtered = scored.map((entry) => entry.row);

    // Allow picking a custom model ID directly when searching inside a CLI engine tab.
    if (!isFavoritesView && !isLocalTab && !isXratuTab && trimmedQuery && !filtered.some((r) => r.model.toLowerCase() === trimmedQuery.toLowerCase())) {
        filtered.push({
            engine: effectiveEngine,
            model: trimmedQuery,
            label: trimmedQuery,
            provider: effectiveEngine,
            providerLabel: engineDisplayLabel(effectiveEngine),
            brandId: effectiveEngine,
        });
    }

    // Partition older/superseded versions into a collapsible "Legacy models" section
    // computed relatively from this provider's full row list (so searching never
    // re-classifies a legacy model as "current" just because the newer one didn't match).
    const legacyIdSet = (() => {
        if (isFavoritesView || rows.length <= 1) return new Set<string>();
        const { legacy } = partitionLegacyModels(rows, {
            getModelId: (row) => row.model,
            isDeprecated: (row) => row.capability?.deprecated === true,
            isPinned: (row) => current(row) || favorites.has(rowKey(row)),
            snapshotsOnly: isLocalTab,
        });
        return new Set(legacy.map(rowKey));
    })();

    const currentRows = legacyIdSet.size > 0
        ? filtered.filter((row) => !legacyIdSet.has(rowKey(row)))
        : filtered;
    const legacyRows = legacyIdSet.size > 0
        ? filtered.filter((row) => legacyIdSet.has(rowKey(row)))
        : [];
    const showLegacyRows = legacyRows.length > 0 && (legacyExpanded || trimmedQuery.length > 0);

    const currentOptions = currentRows.map((row, index) => ({ row, id: `${listId}-${index}`, key: rowKey(row), isLegacy: false }));
    const legacyOptions = legacyRows.map((row, index) => ({ row, id: `${listId}-legacy-${index}`, key: rowKey(row), isLegacy: true }));
    const options = showLegacyRows ? [...currentOptions, ...legacyOptions] : currentOptions;
    const highlighted = options.findIndex((option) => option.key === activeRow);
    const disabled = (row: Row) => row.unavailable || selectingModel || (selectionDisabled && row.engine === 'xratu' && !!row.provider);
    const choose = (row: Row) => {
        if (disabled(row)) return;
        if (row.localRuntime && onSelectLocalRuntimeModel) {
            onSelectLocalRuntimeModel(row.localRuntime, row.model);
            return;
        }
        if (onSelectEngineModel) {
            onSelectEngineModel(row.engine, row.model, row.engine === 'xratu' ? row.provider : undefined);
            return;
        }
        onSelect?.(row.model, row.engine === 'xratu' ? row.provider : undefined);
    };

    function browse(next: Scope) {
        setScope(next);
        setQuery('');
        setLegacyExpanded(false);
        setActiveRow(undefined);
        const id = next.startsWith('provider:') ? next.slice(9) : undefined;
        if (isXratuTab && id && id !== activePickerCredential) onBrowseProvider?.(id);
    }

    function switchDockTab(next: DockTab) {
        setDockTab(next);
        setQuery('');
        setLegacyExpanded(false);
        setActiveRow(undefined);
        if (next === 'favorites') {
            setScope('favorites');
        } else {
            setScope('models');
            if (next !== 'local' && next !== engine) {
                onSwitchEngine?.(next);
            }
        }
    }

    function navigate(event: KeyboardEvent<HTMLInputElement>) {
        if (event.nativeEvent.isComposing || !options.length) return;
        if ((event.ctrlKey || event.metaKey) && /^[1-6]$/.test(event.key)) {
            const idx = Number(event.key) - 1;
            if (options[idx]) {
                event.preventDefault();
                choose(options[idx].row);
            }
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            choose(options[highlighted < 0 ? 0 : highlighted].row);
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const index = highlighted < 0 ? (event.key === 'ArrowDown' ? 0 : options.length - 1)
                : (highlighted + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
            setActiveRow(options[index].key);
            document.getElementById(options[index].id)?.scrollIntoView({ block: 'nearest' });
        }
    }

    // Show providers rail for multi-provider tabs (Local servers, Xratu, OpenCode), never for Claude/Codex or Favorites!
    const showProviderRail = useFloatingEngineDock
        ? ((isLocalTab || isXratuTab || isOpenCodeTab) && providers.length > 0)
        : (showFavorites || isOpenCodeTab || providers.length > 0);
    const isCompactCard = useFloatingEngineDock && !showProviderRail;

    const cardBody = (
        <>
            <div className="model-picker-body">
                {showProviderRail && (
                    <div className="model-picker-rail" role="group" aria-label={t('providersTitle')}>
                        {!useFloatingEngineDock && showFavorites && (
                            <button type="button" className="model-picker-scope" aria-pressed={visibleScope === 'favorites'} onClick={() => browse('favorites')}>
                                <Star size={14} aria-hidden="true" /><span>{t('modelFavorites')}</span>
                            </button>
                        )}
                        {!useFloatingEngineDock && isOpenCodeTab && (
                            <button type="button" className="model-picker-scope" aria-pressed={visibleScope === 'free'} onClick={() => browse('free')}>
                                <Gift size={14} aria-hidden="true" /><span>{t('modelFreeList')}</span>
                            </button>
                        )}
                        {providers.map((item) => (
                            <button
                                key={item.id}
                                type="button"
                                className="model-picker-scope"
                                aria-pressed={provider === item.id}
                                onClick={() => browse(`provider:${item.id}`)}
                                title={item.label}
                            >
                                <ProviderIcon id={item.brandId} label={item.label} /><span dir="auto">{item.label}</span>
                            </button>
                        ))}
                    </div>
                )}
                <div className="model-picker-catalog">
                    {isSingleProviderCli && (
                        <div className={`xratu-picker-engine-head${effectiveEngine === engine && headerRight ? ' xratu-picker-oc-head' : ''}`}>
                            <span className="xratu-picker-oc-brand">
                                <ProviderIcon id={effectiveEngine} label={engineDisplayLabel(effectiveEngine)} />
                                <strong>{engineDisplayLabel(effectiveEngine)}</strong>
                            </span>
                            {effectiveEngine === engine ? headerRight : null}
                        </div>
                    )}
                    {isOpenCodeTab && onToggleOpenCodeFreeOnly && (
                        <div className="xratu-picker-engine-head xratu-picker-oc-head">
                            <span className="xratu-picker-oc-brand">
                                <ProviderIcon id="opencode" label={engineDisplayLabel('opencode')} />
                                <strong>{engineDisplayLabel('opencode')}</strong>
                            </span>
                            <div className="xratu-picker-oc-filter" role="group" aria-label={labels.opencodeFreeOnlyTitle}>
                                <button
                                    type="button"
                                    className={`xratu-picker-oc-chip${opencodeFreeOnly ? ' is-active' : ''}`}
                                    aria-pressed={opencodeFreeOnly}
                                    onClick={() => onToggleOpenCodeFreeOnly(true)}
                                >
                                    <Gift size={11} aria-hidden="true" />
                                    <span>{labels.opencodeFilterFreePill}</span>
                                </button>
                                <button
                                    type="button"
                                    className={`xratu-picker-oc-chip${!opencodeFreeOnly ? ' is-active' : ''}`}
                                    aria-pressed={!opencodeFreeOnly}
                                    onClick={() => onToggleOpenCodeFreeOnly(false)}
                                >
                                    <span>{labels.opencodeFilterAllPill}</span>
                                </button>
                            </div>
                        </div>
                    )}
                    <div className="model-pop-head">
                        <div className="model-search">
                            <Search size={13} aria-hidden="true" />
                            <input
                                type="text"
                                role="combobox"
                                aria-autocomplete="list"
                                aria-controls={listId}
                                aria-expanded="true"
                                aria-activedescendant={options[highlighted]?.id}
                                dir={query ? 'auto' : undefined}
                                placeholder={t('searchModel')}
                                value={query}
                                autoFocus
                                aria-label={t('searchModelAria')}
                                onKeyDown={navigate}
                                onChange={(event) => { setQuery(event.target.value); setActiveRow(undefined); }}
                            />
                        </div>
                        {isXratuTab && (
                            <button
                                type="button"
                                className="ghost-btn small"
                                disabled={inactiveXratuProvider ? loading : refreshing}
                                aria-busy={(inactiveXratuProvider ? loading : refreshing) || undefined}
                                aria-label={t('refreshModels')}
                                title={t('refreshTitle')}
                                onClick={() => inactiveXratuProvider && provider ? onBrowseProvider?.(provider, true) : onRefresh?.()}
                            >
                                <RefreshCw size={13} className={(inactiveXratuProvider ? loading : refreshing) ? 'spinning' : undefined} />
                            </button>
                        )}
                    </div>
                    {(() => {
                        const visibleError = isXratuTab
                            ? (inactiveXratuProvider ? response?.errorKey : modelSelectionError)
                            : undefined;
                        if (!visibleError) return null;
                        return (
                            <div className="xratu-picker-error-banner" role="alert">
                                <TriangleAlert size={13} aria-hidden="true" />
                                <span dir="auto">{tOrRaw(visibleError)}</span>
                                <button
                                    type="button"
                                    className="ghost-btn small xratu-refresh-btn"
                                    disabled={inactiveXratuProvider ? loading : refreshing}
                                    aria-label={t('refreshModels')}
                                    title={t('refreshTitle')}
                                    onClick={() => inactiveXratuProvider && provider ? onBrowseProvider?.(provider, true) : onRefresh?.()}
                                >
                                    <RefreshCw size={12} className={(inactiveXratuProvider ? loading : refreshing) ? 'spinning' : undefined} />
                                </button>
                            </div>
                        );
                    })()}
                    <div className="model-list" id={listId} role="listbox" aria-busy={loading || selectingModel || undefined} aria-label={t('modelListAria')}>
                        {!response?.errorKey && !currentOptions.length && !legacyOptions.length && (
                            <div className="model-empty" role="status">
                                <p>{t(loading ? 'modelPickerLoading' : isFavoritesView && !query ? 'modelNoFavorites' : 'noModels')}</p>
                                {isXratuTab && xratuProviders.length === 0 && onAddConnection && (
                                    <button
                                        type="button"
                                        className="settings-primary-action"
                                        style={{ marginBlockStart: 8 }}
                                        onClick={onAddConnection}
                                    >
                                        {addConnectionLabel ?? t('providersTitle')}
                                    </button>
                                )}
                            </div>
                        )}
                        {(() => {
                            const renderOptionRow = (
                                { row, key, id, isLegacy }: { row: Row; key: string; id: string; isLegacy: boolean },
                                optionIndex: number,
                            ) => {
                                const favorite: ModelFavorite | null = row.provider
                                    ? { engine: row.engine, provider: row.provider, model: row.model, label: row.label }
                                    : null;
                                const starred = favorites.has(key);
                                const isCodexOAuth = row.engine === 'xratu' && !!row.provider && brands.get(row.provider) === 'chatgpt-codex';
                                const showMeta = showsMetadataBadges(row);
                                const shortcutLabel = isMacPlatform ? `⌘${optionIndex + 1}` : `Ctrl+${optionIndex + 1}`;
                                const ping = row.engine === 'xratu' ? pings?.[row.model] : undefined;
                                const pingText = ping && t(`modelPing${ping.status === 'rateLimited' ? 'Limited' : ping.status === 'available' ? 'Available' : ping.status === 'checking' ? 'Checking' : 'Failed'}`);
                                const PingIcon = ping?.status === 'checking' ? RefreshCw : ping?.status === 'available' ? Check : ping ? TriangleAlert : Activity;
                                return (
                                    <div className={`model-row${current(row) ? ' is-selected' : ''}${isLegacy ? ' is-legacy' : ''}`} key={key} dir="ltr" role="presentation" data-highlighted={highlighted === optionIndex || undefined}>
                                        <button
                                            id={id}
                                            type="button"
                                            role="option"
                                            aria-selected={current(row)}
                                            className={`model-item${current(row) ? ' selected' : ''}`}
                                            disabled={disabled(row)}
                                            onClick={() => choose(row)}
                                        >
                                            <span className="model-item-label" title={showMeta && row.window ? `${row.model} · ${t('modelWindowTitle')} ${formatWindow(row.window)}` : row.model}>
                                                <span className="model-item-name">{row.label}</span>
                                                {isFavoritesView && row.providerLabel && (
                                                    <span className="model-provider provider-brand-label" title={row.providerLabel}>
                                                        {row.engine === 'xratu' && !row.brandId
                                                            ? <XratuLogo size={11} />
                                                            : <ProviderIcon id={row.brandId ?? row.engine} label={row.providerLabel} />}
                                                        <span className="provider-brand-text" dir="auto">{row.providerLabel}</span>
                                                    </span>
                                                )}
                                            </span>
                                            <span className="model-badges">
                                                {!isLegacy && optionIndex < 6 && <kbd className="model-hotkey" dir="ltr" title={shortcutLabel}>{shortcutLabel}</kbd>}
                                                {showMeta && row.window ? <span className="model-badge" title={t('modelWindowTitle')} aria-label={t('modelWindowTitle')}>{formatWindow(row.window)}</span> : null}
                                                {showMeta && !isCodexOAuth && row.capability?.vision && <span className="model-badge" title={t('modelVisionBadge')} aria-label={t('modelVisionBadge')}><Eye size={11} /></span>}
                                                {row.capability?.noTools && <span className="model-badge" title={t('modelNoToolsBadge')} aria-label={t('modelNoToolsBadge')}><Wrench size={11} /></span>}
                                            </span>
                                            <Check size={13} className="model-check" visibility={current(row) ? undefined : 'hidden'} aria-hidden="true" />
                                        </button>
                                        {row.capability?.free === true && onPing && (
                                            <button
                                                type="button"
                                                className={`model-ping ${ping?.status ?? ''}`}
                                                disabled={ping?.status === 'checking'}
                                                onClick={() => onPing(row.model)}
                                                aria-label={tf('modelPingAction', { model: row.label })}
                                                aria-description={pingText}
                                                title={[t('modelPing'), pingText, ping?.checkedAt && new Date(ping.checkedAt).toLocaleTimeString(getLocale()), ping?.detail && tOrRaw(ping.detail)].filter(Boolean).join(' · ')}
                                            >
                                                <PingIcon size={12} className={ping?.status === 'checking' ? 'spinning' : undefined} />
                                                {ping && ping.status !== 'checking' && <span dir="auto">{pingText}</span>}
                                            </button>
                                        )}
                                        {favorite && onToggleModelFavorite && (
                                            <button
                                                type="button"
                                                className="model-favorite"
                                                aria-pressed={starred}
                                                aria-label={tf('modelFavoriteAction', { model: row.label })}
                                                title={t(starred ? 'modelUnfavorite' : 'modelFavorite')}
                                                onClick={() => onToggleModelFavorite(favorite, !starred)}
                                            >
                                                <Star size={14} fill={starred ? 'currentColor' : 'none'} aria-hidden="true" />
                                            </button>
                                        )}
                                    </div>
                                );
                            };

                            return (
                                <>
                                    {currentOptions.map((opt, idx) => renderOptionRow(opt, idx))}
                                    {legacyOptions.length > 0 && (
                                        <div className="model-legacy-section" role="presentation">
                                            <button
                                                type="button"
                                                className="model-legacy-toggle"
                                                aria-expanded={showLegacyRows}
                                                onClick={() => setLegacyExpanded((prev) => !prev)}
                                            >
                                                {showLegacyRows
                                                    ? <ChevronDown size={12} aria-hidden="true" />
                                                    : <ChevronRight size={12} aria-hidden="true" />}
                                                <History size={12} aria-hidden="true" />
                                                <span>{t('modelLegacySection')}</span>
                                                <span className="model-legacy-count" dir="ltr">{legacyOptions.length}</span>
                                            </button>
                                            <MotionDisclosure open={showLegacyRows}>
                                                <div className="model-legacy-group" role="presentation">
                                                    {legacyOptions.map((opt, idx) => renderOptionRow(opt, currentOptions.length + idx))}
                                                </div>
                                            </MotionDisclosure>
                                        </div>
                                    )}
                                </>
                            );
                        })()}
                    </div>
                </div>
            </div>
            {effectiveEngine === engine ? footer : null}
        </>
    );

    if (!useFloatingEngineDock) {
        return (
            <m.div
                className={`model-pop composer-model-picker${isCompactCard ? ' is-compact' : ''}`}
                ref={popupRef}
                role="group"
                aria-label={t('pickModel')}
                {...popoverMotion('up')}
            >
                {cardBody}
            </m.div>
        );
    }

    return (
        <m.div
            className={`xratu-picker-shell${isCompactCard ? ' is-compact' : ''}`}
            ref={popupRef}
            role="group"
            aria-label={t('pickModel')}
            {...popoverMotion('up')}
        >
            {/* Separate narrow floating engine-icon column on the leading side */}
            <div className="xratu-picker-engine-dock" role="tablist" aria-label={t('enginesTitle')}>
                {showFavorites && (
                    <>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={effectiveDockTab === 'favorites'}
                            aria-label={t('modelFavorites')}
                            data-tooltip={t('modelFavorites')}
                            className={`xratu-picker-dock-btn${effectiveDockTab === 'favorites' ? ' is-active' : ''}`}
                            onClick={() => switchDockTab('favorites')}
                        >
                            <Star size={15} aria-hidden="true" />
                        </button>
                        <span className="xratu-picker-dock-sep" role="separator" aria-orientation="horizontal" />
                    </>
                )}
                {activeLocalRuntimes.length > 0 && (
                    <>
                        <button
                            type="button"
                            role="tab"
                            data-engine="local"
                            aria-selected={effectiveDockTab === 'local'}
                            aria-label={t('setupRunLocal')}
                            data-tooltip={t('setupRunLocal')}
                            className={`xratu-picker-dock-btn${effectiveDockTab === 'local' ? ' is-active' : ''}`}
                            onClick={() => switchDockTab('local')}
                        >
                            <Laptop size={15} aria-hidden="true" />
                        </button>
                        <span className="xratu-picker-dock-sep" role="separator" aria-orientation="horizontal" />
                    </>
                )}
                {dockEngines.map((engId) => {
                    const label = engineDisplayLabel(engId);
                    const isActive = effectiveDockTab === engId;
                    return (
                        <button
                            key={engId}
                            type="button"
                            role="tab"
                            data-engine={engId}
                            aria-selected={isActive}
                            aria-label={label}
                            data-tooltip={label}
                            className={`xratu-picker-dock-btn${isActive ? ' is-active' : ''}`}
                            onClick={() => switchDockTab(engId)}
                        >
                            {engId === 'xratu'
                                ? <XratuLogo size={16} />
                                : <ProviderIcon id={engId} label={label} />}
                        </button>
                    );
                })}
            </div>
            <div
                className={`model-pop composer-model-picker xratu-picker-main-card${isCompactCard ? ' is-compact' : ''}`}
                role="tabpanel"
                aria-label={isFavoritesView ? t('modelFavorites') : isLocalTab ? t('setupRunLocal') : engineDisplayLabel(effectiveEngine)}
            >
                {cardBody}
            </div>
        </m.div>
    );
}
