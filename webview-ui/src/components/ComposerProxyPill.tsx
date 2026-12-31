import { AnimatePresence, m } from 'motion/react';
import {
    AlertTriangle, Check, ChevronDown, Download, Globe, LoaderCircle, Plus, Radar, RefreshCw, Search, Settings, ShieldCheck, WifiOff, Zap,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { popoverMotion } from './motion/primitives';
import type { Locale, Snapshot } from '../../../desktop/shared/contracts';
import {
    applyProxyModeRouteFallback,
    defaultNetworkConfig,
    isAnthropicUnsupportedRegion,
    normalizeBuiltinProxyConfig,
    resolveClaudeSafeProxyRoute,
    type BuiltInProxyStatus,
    type NetworkConfig,
    type ProxyProviderScope,
    type ProxyRouteSpec,
} from '../../../desktop/shared/network';
import { strings } from '../../../desktop/shared/strings';
import { normalizeOpenCodeModelSlug } from '../../../packages/engine/src/network/smartHunter';
import { useProxyNodes } from '../useProxyNodes';

export interface ComposerProxyPillProps {
    language: Locale;
    proxyStatus: BuiltInProxyStatus | null;
    threadRoute: ProxyRouteSpec;
    providerScope?: ProxyProviderScope;
    isOpenCodeFree?: boolean;
    useOpenCodeCli?: boolean;
    isClaudeCli?: boolean;
    /** Selected model identifier so OpenCode Smart probes and displays per-model Clean/Limited IP status. */
    activeModel?: string;
    networkConfig?: NetworkConfig;
    projectId: string;
    sessionId?: string | null;
    offline: boolean;
    /** Initial popover visibility for server-rendered layout tests. */
    defaultOpen?: boolean;
    onOpenNetworkSettings: (opts?: { autoScanClients?: boolean }) => void;
    onThreadRouteUpdated?: (nextRoute: ProxyRouteSpec) => void;
    onSnapshotChange?: (next: Snapshot) => void;
}

type SmartPoolFilter = 'all' | 'clean' | 'limited';

function formatLatency(ms: number | null): string {
    return ms !== null && ms > 0 ? `${ms}ms` : '';
}

function formatCooldownShort(cooldownUntil: number | null, now: number): string {
    if (!cooldownUntil || cooldownUntil <= now) return '';
    const mins = Math.max(1, Math.ceil((cooldownUntil - now) / 60_000));
    if (mins >= 60) {
        const hrs = Math.floor(mins / 60);
        const rem = mins % 60;
        return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
    }
    return `${mins}m`;
}

export function resolveProxyPopoverSections(opts: {
    offline: boolean;
    proxyOffline?: boolean;
    builtinModeActive: boolean;
    externalProxyModeActive?: boolean;
    isOpenCodeFree: boolean;
    enabledNodeCount: number;
}): { showOpenCodeEnginePromo: boolean; showImportPromo: boolean; engineOnly: boolean } {
    const online = !opts.offline && !opts.proxyOffline;
    const showOpenCodeEnginePromo = online && opts.isOpenCodeFree && !opts.builtinModeActive && opts.enabledNodeCount > 0;
    const showImportPromo = online && opts.enabledNodeCount === 0;
    return {
        showOpenCodeEnginePromo,
        showImportPromo,
        // Only the disabled-engine/off state collapses to the promo card. When an
        // external proxy mode is active, route controls stay usable.
        engineOnly: !opts.builtinModeActive && !opts.externalProxyModeActive && (showOpenCodeEnginePromo || showImportPromo),
    };
}

export function ComposerProxyPill({
    language,
    proxyStatus,
    threadRoute,
    providerScope = 'foreign',
    isOpenCodeFree = false,
    useOpenCodeCli = false,
    isClaudeCli = false,
    activeModel,
    networkConfig,
    projectId,
    sessionId,
    offline,
    defaultOpen = false,
    onOpenNetworkSettings,
    onThreadRouteUpdated,
    onSnapshotChange,
}: ComposerProxyPillProps) {
    const labels = strings[language];
    const [open, setOpen] = useState(defaultOpen);
    const [search, setSearch] = useState('');
    const [smartFilter, setSmartFilter] = useState<SmartPoolFilter>('all');
    const [busy, setBusy] = useState(false);
    const [testing, setTesting] = useState(false);
    const [hunting, setHunting] = useState(false);
    const [error, setError] = useState('');
    const [popLayout, setPopLayout] = useState<{
        left: number;
        bottom?: number;
        top?: number;
        width: number;
        maxHeight: number;
        compact: boolean;
        side: 'up' | 'down';
    } | null>(() => (defaultOpen && typeof window === 'undefined'
        ? { left: 10, bottom: 72, width: 288, maxHeight: 370, compact: true, side: 'up' }
        : null));
    const wrapRef = useRef<HTMLDivElement>(null);
    const popRef = useRef<HTMLDivElement>(null);

    const probeModelSlug = isOpenCodeFree ? normalizeOpenCodeModelSlug(activeModel) : null;
    const nodes = useProxyNodes(proxyStatus?.nodes, probeModelSlug, useOpenCodeCli);
    const enabledNodes = useMemo(() => nodes.filter(n => n.enabled), [nodes]);
    useEffect(() => {
        setSmartFilter('all');
        setSearch('');
        setError('');
    }, [probeModelSlug, useOpenCodeCli, sessionId, projectId, open]);
    const mode = proxyStatus?.mode ?? networkConfig?.proxyMode ?? 'auto';
    const isBuiltInMode = mode === 'builtin';
    const isBuiltIn = isBuiltInMode && proxyStatus?.coreState === 'running';
    const showNodes = isBuiltIn && enabledNodes.length > 0;

    // Probe once per thread opening. Status arrives over service events; a
    // latency measurement must never change this thread's saved route.
    useEffect(() => {
        if (!isBuiltIn || offline || proxyStatus?.offline) return;
        void window.workspace.proxyTestNodes({ target: 'general', passive: true }).catch(() => undefined);
    }, [isBuiltIn, offline, projectId, proxyStatus?.offline, sessionId]);

    const computePopLayout = useCallback(() => {
        const rect = wrapRef.current?.getBoundingClientRect();
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const margin = 10;
        const availWidth = Math.max(240, vw - margin * 2);
        const compact = showNodes ? vw <= 620 : true;
        const desiredWidth = showNodes ? (compact ? 380 : 540) : 288;
        const width = Math.min(desiredWidth, availWidth);
        if (rect) {
            const isRtl = document.documentElement.dir === 'rtl'
                || wrapRef.current?.closest('[dir="rtl"]') !== null;
            const preferredLeft = isRtl ? rect.right - width : rect.left;
            const left = Math.max(margin, Math.min(preferredLeft, vw - width - margin));
            const spaceAbove = Math.floor(rect.top - 16);
            const spaceBelow = Math.floor(vh - rect.bottom - 16);
            if (spaceAbove < 285 && spaceBelow > spaceAbove) {
                const top = Math.max(margin, Math.round(rect.bottom + 8));
                const maxHeight = Math.max(180, Math.min(compact && showNodes ? 480 : 380, Math.floor(vh - top - margin)));
                return { left: Math.round(left), top, width: Math.round(width), maxHeight, compact, side: 'down' as const };
            }
            const bottom = Math.max(margin, Math.min(vh - 180, vh - rect.top + 8));
            const maxHeight = Math.max(180, Math.min(compact && showNodes ? 480 : 380, Math.floor(rect.top - 16)));
            return { left: Math.round(left), bottom: Math.round(bottom), width: Math.round(width), maxHeight, compact, side: 'up' as const };
        }
        return { left: margin, bottom: 72, width: Math.round(width), maxHeight: 370, compact, side: 'up' as const };
    }, [showNodes]);

    useLayoutEffect(() => {
        if (!open) return;
        setPopLayout(computePopLayout());
    }, [computePopLayout, open]);

    useEffect(() => {
        if (!open) return;
        const updateLayout = (event: Event) => {
            if (event.target instanceof Node && popRef.current?.contains(event.target)) return;
            setPopLayout(computePopLayout());
        };
        window.addEventListener('resize', updateLayout);
        window.addEventListener('scroll', updateLayout, true);
        const onDocDown = (ev: MouseEvent) => {
            const target = ev.target as Node;
            if (wrapRef.current?.contains(target) || popRef.current?.contains(target)) return;
            setOpen(false);
        };
        const onKey = (ev: KeyboardEvent) => {
            if (ev.key === 'Escape') setOpen(false);
        };
        document.addEventListener('mousedown', onDocDown);
        document.addEventListener('keydown', onKey);
        return () => {
            window.removeEventListener('resize', updateLayout);
            window.removeEventListener('scroll', updateLayout, true);
            document.removeEventListener('mousedown', onDocDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [computePopLayout, open]);

    const effectiveScope: ProxyProviderScope = isOpenCodeFree ? 'opencode-free' : providerScope;

    const scopeSavedRoute: ProxyRouteSpec = effectiveScope === 'opencode-free'
        ? (proxyStatus?.builtinConfig.opencodeFreeThreadRoute ?? 'opencode-smart')
        : effectiveScope === 'iranian'
            ? (proxyStatus?.builtinConfig.iranianThreadRoute ?? 'auto')
            : (proxyStatus?.builtinConfig.foreignThreadRoute ?? 'fastest');

    const rawEffectiveRoute: ProxyRouteSpec = isClaudeCli
        ? resolveClaudeSafeProxyRoute(threadRoute)
        : (threadRoute === 'inherit' ? scopeSavedRoute : threadRoute);

    // Never expose or keep 'opencode-smart' active when not using an OpenCode free model.
    const scopedEffectiveRoute: ProxyRouteSpec = isClaudeCli
        ? rawEffectiveRoute
        : (!isOpenCodeFree && rawEffectiveRoute === 'opencode-smart'
            ? (effectiveScope === 'iranian' ? 'auto' : 'fastest')
            : rawEffectiveRoute);
    // When built-in Mihomo is off, persisted built-in-only routes fall back to a
    // direct connection. Inherited built-in defaults keep their external-mode meaning.
    const effectiveRoute = (mode === 'auto' || mode === 'custom') && threadRoute === 'inherit'
        ? scopedEffectiveRoute
        : applyProxyModeRouteFallback(scopedEffectiveRoute, mode);

    const claudePinnedNode = useMemo(() => {
        if (!isClaudeCli || !effectiveRoute.startsWith('node:')) return null;
        return enabledNodes.find((n) => n.id === effectiveRoute.slice(5)) ?? null;
    }, [effectiveRoute, enabledNodes, isClaudeCli]);
    const claudePinnedUnsupported = Boolean(claudePinnedNode && isAnthropicUnsupportedRegion(claudePinnedNode.region));

    const poolStats = useMemo(() => {
        let clean = 0;
        let limited = 0;
        for (const n of enabledNodes) {
            const st = n.opencodeStatus;
            if (st === 'clean') clean++;
            else if (st === 'rate_limited') limited++;
        }
        return { total: enabledNodes.length, clean, limited };
    }, [enabledNodes]);

    const filteredNodes = useMemo(() => {
        const q = search.trim().toLowerCase();
        const base = enabledNodes.filter((n) => {
            const st = n.opencodeStatus;
            if (isOpenCodeFree && smartFilter === 'clean' && st !== 'clean') return false;
            if (isOpenCodeFree && smartFilter === 'limited' && st !== 'rate_limited') return false;
            if (!q) return true;
            return `${n.name} ${n.region} ${n.protocol}`.toLowerCase().includes(q);
        });
        // Keep rows under the pointer while latency and model results stream in.
        return base;
    }, [enabledNodes, isOpenCodeFree, search, smartFilter]);

    const rawHunt = proxyStatus?.hunt ?? null;
    const hunt = rawHunt && (!rawHunt.threadId || rawHunt.threadId === sessionId)
        && (rawHunt.target !== 'opencode' || (isOpenCodeFree && rawHunt.model === probeModelSlug))
        ? rawHunt : null;
    const isHunting = Boolean(hunt?.active && hunt.phase === 'hunting');
    const isSwitched = Boolean(hunt && !hunt.active && hunt.phase === 'switched');
    const isExhausted = Boolean(hunt && !hunt.active && (hunt.phase === 'exhausted' || hunt.phase === 'error'));

    const activeOpenCodeNode = useMemo(() => {
        if (!isBuiltIn) return null;
        if (effectiveRoute.startsWith('node:')) {
            return enabledNodes.find((n) => n.id === effectiveRoute.slice(5)) ?? null;
        }
        if (effectiveRoute !== 'opencode-smart') return null;
        return enabledNodes.find((n) => n.id === (proxyStatus?.opencodeNodeId ?? proxyStatus?.activeNodeId))
            ?? null;
    }, [effectiveRoute, enabledNodes, isBuiltIn, proxyStatus?.activeNodeId, proxyStatus?.opencodeNodeId]);

    const activeIsClean = activeOpenCodeNode?.opencodeStatus === 'clean';

    // Resolve concise pill label & visual tone
    const pillInfo = useMemo(() => {
        if (offline || proxyStatus?.offline) {
            return { text: labels.networkOfflineTitle, sub: '', tone: 'offline' as const, icon: 'offline' as const };
        }
        if (isHunting && hunt) {
            const count = hunt.total > 0 ? ` (${hunt.tested}/${hunt.total})` : '…';
            return {
                text: `${labels.proxyHuntStatusLabel}${count}`,
                sub: '',
                tone: 'hunting' as const,
                icon: 'hunt' as const,
            };
        }
        if (isExhausted && effectiveRoute === 'opencode-smart') {
            return {
                text: labels.proxyHuntExhaustedLabel,
                sub: '',
                tone: 'warn' as const,
                icon: 'globe' as const,
            };
        }
        if (effectiveRoute === 'direct') {
            return { text: labels.proxyRouteDirect, sub: '', tone: 'direct' as const, icon: 'globe' as const };
        }
        if (isClaudeCli && effectiveRoute === 'inherit') {
            return { text: labels.proxyRouteExternalLabel, sub: '', tone: 'active' as const, icon: 'globe' as const };
        }
        if (isBuiltInMode && !isBuiltIn) {
            const coreState = proxyStatus?.coreState;
            const errLabel = coreState === 'starting'
                ? labels.proxyEngineStarting
                : coreState === 'missing_binary'
                    ? labels.proxyEngineMissing
                    : coreState === 'error'
                        ? labels.proxyEngineError
                        : labels.proxyEngineStopped;
            return {
                text: errLabel,
                sub: '',
                tone: coreState === 'starting' ? 'hunting' as const : 'warn' as const,
                icon: coreState === 'starting' ? 'hunt' as const : 'globe' as const,
            };
        }
        if (isOpenCodeFree && isBuiltInMode) {
            if (effectiveRoute.startsWith('node:')) {
                const pinned = enabledNodes.find((n) => n.id === effectiveRoute.slice(5));
                return {
                    text: pinned?.name ?? labels.proxyPinnedNodeUnavailable,
                    sub: formatLatency(pinned?.latencyMs ?? null),
                    tone: pinned ? 'pinned' as const : 'warn' as const,
                    icon: 'globe' as const,
                };
            }
            if (effectiveRoute === 'fastest') {
                return { text: labels.proxyRouteFastest, sub: '', tone: 'active' as const, icon: 'fastest' as const };
            }
            if (effectiveRoute === 'auto') {
                return { text: labels.proxyRouteAuto, sub: '', tone: 'active' as const, icon: 'globe' as const };
            }
            // OpenCode Smart mode: always show "OpenCode Smart", never leak raw config/node names.
            return {
                text: labels.proxyRouteOpenCodeSmart,
                sub: '',
                tone: isSwitched ? 'switched' as const : 'smart' as const,
                icon: 'smart' as const,
            };
        }
        if (!effectiveRoute.startsWith('node:') && isSwitched && hunt?.toNodeName) {
            return {
                text: `${labels.proxyHuntSwitchedLabel} ${hunt.toNodeName}`,
                sub: '',
                tone: 'switched' as const,
                icon: 'globe' as const,
            };
        }
        if (isBuiltIn) {
            if (effectiveRoute.startsWith('node:')) {
                const node = enabledNodes.find((n) => n.id === effectiveRoute.slice(5));
                return {
                    text: node?.name ?? labels.proxyPinnedNodeUnavailable,
                    sub: formatLatency(node?.latencyMs ?? null),
                    tone: isClaudeCli || !node ? 'warn' as const : 'pinned' as const,
                    icon: isClaudeCli ? 'warn' as const : 'globe' as const,
                };
            }
            if (effectiveRoute === 'fastest') {
                return { text: labels.proxyRouteFastest, sub: '', tone: 'active' as const, icon: 'fastest' as const };
            }
            if (effectiveRoute === 'auto') {
                if (effectiveScope === 'iranian') {
                    return { text: labels.proxyRouteAuto, sub: '', tone: 'active' as const, icon: 'globe' as const };
                }
                const activeNode = enabledNodes.find((n) => n.id === proxyStatus?.activeNodeId) ?? enabledNodes[0];
                if (!activeNode) {
                    return { text: labels.proxyPillLabelAdd, sub: '', tone: 'direct' as const, icon: 'globe' as const };
                }
                return {
                    text: activeNode.name,
                    sub: formatLatency(activeNode.latencyMs ?? null),
                    tone: 'active' as const,
                    icon: 'globe' as const,
                };
            }
            const activeNode = enabledNodes.find((n) => n.id === proxyStatus?.activeNodeId) ?? enabledNodes[0];
            if (!activeNode) {
                return { text: labels.proxyPillLabelAdd, sub: '', tone: 'direct' as const, icon: 'globe' as const };
            }
            return {
                text: activeNode.name,
                sub: formatLatency(activeNode.latencyMs ?? null),
                tone: 'active' as const,
                icon: 'globe' as const,
            };
        }
        if (mode === 'off') {
            return { text: labels.proxyRouteDirect, sub: '', tone: 'direct' as const, icon: 'globe' as const };
        }
        if (mode === 'custom' || proxyStatus?.systemProxyDetected) {
            return { text: labels.proxyRouteExternalLabel, sub: '', tone: 'active' as const, icon: 'globe' as const };
        }
        return { text: labels.proxyPillLabelDefault, sub: '', tone: 'direct' as const, icon: 'globe' as const };
    }, [
        effectiveRoute, effectiveScope, enabledNodes, hunt, isBuiltIn, isBuiltInMode, isClaudeCli,
        isExhausted, isHunting, isOpenCodeFree, isSwitched, labels.networkOfflineTitle, labels.proxyEngineError,
        labels.proxyEngineMissing, labels.proxyEngineStarting, labels.proxyEngineStopped,
        labels.proxyHuntExhaustedLabel, labels.proxyHuntStatusLabel, labels.proxyHuntSwitchedLabel,
        labels.proxyPillLabelAdd, labels.proxyPillLabelDefault, labels.proxyPinnedNodeUnavailable, labels.proxyRouteAuto,
        labels.proxyRouteDirect, labels.proxyRouteExternalLabel, labels.proxyRouteFastest,
        labels.proxyRouteOpenCodeSmart, mode, offline, proxyStatus,
    ]);

    const applyRoute = async (route: ProxyRouteSpec) => {
        setBusy(true);
        setError('');
        try {
            const nextRoute = isClaudeCli ? resolveClaudeSafeProxyRoute(route) : route;
            if (isClaudeCli && !sessionId) {
                onThreadRouteUpdated?.(nextRoute);
                return;
            }
            const result = sessionId
                ? await window.workspace.proxySetThreadRoute(projectId, sessionId, nextRoute, isClaudeCli ? undefined : effectiveScope)
                : await window.workspace.proxySetSubsystemRoute('threads', nextRoute, effectiveScope);
            if (result.status === 'thread' || result.status === 'proxyStatus') {
                onThreadRouteUpdated?.(isClaudeCli ? nextRoute : 'inherit');
            } else if (result.status === 'error') setError(result.detail ?? labels[result.code]);
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setBusy(false);
        }
    };

    const handleQuickTest = async (target: 'general' | 'opencode') => {
        setTesting(true);
        setError('');
        try {
            const reply = await window.workspace.proxyTestNodes({
                target,
                ...(target === 'opencode' ? { model: activeModel, useOpenCodeCli } : {}),
            });
            if (reply.status === 'error') setError(reply.detail ?? labels[reply.code]);
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setTesting(false);
        }
    };

    const handleSmartHunt = async () => {
        setHunting(true);
        setError('');
        try {
            const reply = await window.workspace.proxyFindWorkingNode({
                target: 'opencode',
                model: activeModel,
                useOpenCodeCli,
                excludeCurrentNode: activeIsClean,
                ...(projectId ? { projectId } : {}),
                ...(sessionId ? { sessionId } : {}),
                bindToThread: false,
            });
            if (reply.status === 'proxyStatus') {
                if (reply.selectedNodeId && effectiveRoute !== 'opencode-smart') {
                    await applyRoute(reply.selectedNodeId === 'DIRECT' ? 'direct' : `node:${reply.selectedNodeId}`);
                } else if (!reply.selectedNodeId && reply.message !== 'aborted') {
                    setError(reply.message === 'core_not_running' ? labels.proxyEngineNotRunningError
                        : reply.message === 'timeout' ? labels.proxyHuntTimeout : labels.proxyHuntNoNodesError);
                }
            } else if (reply.status === 'error') setError(reply.detail ?? labels[reply.code]);
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setHunting(false);
        }
    };

    const handleEnableBuiltinForSmart = async () => {
        setBusy(true);
        try {
            const baseNet = networkConfig ?? defaultNetworkConfig;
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
            });
            if (res.status === 'ok') {
                onSnapshotChange?.(res.snapshot);
            }
        } finally {
            setBusy(false);
        }
    };

    // Quick route options:
    // - Claude Code: defaults to External Proxy (`inherit`), allows `direct`, and disables all auto-switch presets.
    // - OpenCode Free: OpenCode Smart is default & shown ONLY on OpenCode free models.
    const quickRoutes: Array<{ value: ProxyRouteSpec; label: string }> = isClaudeCli
        ? [
            { value: 'inherit', label: labels.proxyRouteExternalLabel },
            { value: 'direct', label: labels.proxyRouteDirect },
        ]
        : isOpenCodeFree
            ? [
                ...(isBuiltIn ? [{ value: 'opencode-smart' as const, label: labels.proxyRouteOpenCodeSmart }] : []),
                ...(isBuiltIn ? [{ value: 'fastest' as const, label: labels.proxyRouteFastest }] : []),
                { value: 'auto', label: labels.proxyRouteAuto },
                { value: 'direct', label: labels.proxyRouteDirect },
            ]
            : [
                ...(isBuiltIn && effectiveScope === 'foreign' ? [{ value: 'fastest' as const, label: labels.proxyRouteFastest }] : []),
                { value: 'auto', label: labels.proxyRouteAuto },
                ...(isBuiltIn && effectiveScope === 'iranian' ? [{ value: 'fastest' as const, label: labels.proxyRouteFastest }] : []),
                { value: 'direct', label: labels.proxyRouteDirect },
            ];

    const portalTarget = wrapRef.current?.closest('.desktop-app, .app') ?? (typeof document !== 'undefined' ? document.body : null);
    const nowTs = Date.now();
    const showFilterStrip = isOpenCodeFree;
    const compactNodes = showNodes && popLayout?.compact;
    const {
        showOpenCodeEnginePromo,
        showImportPromo,
        engineOnly: showEngineOnlyPopover,
    } = resolveProxyPopoverSections({
        offline,
        proxyOffline: proxyStatus?.offline,
        builtinModeActive: isBuiltInMode,
        externalProxyModeActive: mode === 'auto' || mode === 'custom',
        isOpenCodeFree,
        enabledNodeCount: enabledNodes.length,
    });
    const openStudio = () => {
        setOpen(false);
        onOpenNetworkSettings();
    };

    const routeIcon = pillInfo.icon === 'hunt'
        ? <LoaderCircle size={13} className="spinning" aria-hidden="true" />
        : pillInfo.icon === 'offline'
            ? <WifiOff size={13} aria-hidden="true" />
            : pillInfo.icon === 'warn'
                ? <AlertTriangle size={13} aria-hidden="true" />
                : pillInfo.icon === 'smart'
                    ? <Radar size={13} className="xratu-proxy-pill-smart-icon" aria-hidden="true" />
                    : <Globe size={13} className="xratu-proxy-pill-globe" aria-hidden="true" />;
    const routeLabel = <span className="xratu-proxy-pill-label" dir="auto">{pillInfo.text}</span>;

    return (
        <div className={`xratu-proxy-pill-wrap${open ? ' is-proxy-pop-open' : ''}`} ref={wrapRef}>
            <button
                type="button"
                className={`xratu-proxy-pill is-${pillInfo.tone}${open ? ' is-open' : ''}${isOpenCodeFree ? ' is-opencode-free' : ''}`}
                aria-label={labels.proxyPillAria}
                aria-expanded={open}
                aria-haspopup="dialog"
                title={`${labels.proxyPillThreadTitle}: ${pillInfo.text}`}
                onClick={() => {
                    if (!open) setPopLayout(computePopLayout());
                    setOpen((v) => !v);
                }}
            >
                {routeIcon}
                {routeLabel}
                {pillInfo.sub && <span className="xratu-proxy-pill-latency" dir="ltr">{pillInfo.sub}</span>}
                <ChevronDown size={11} className="xratu-proxy-pill-caret" aria-hidden="true" />
            </button>
            <span className="composer-proxy-summary" title={pillInfo.text}>
                <span className="sr-only">{labels.proxyPillAria}</span>
                {routeIcon}
                {routeLabel}
            </span>

            {(() => {
                const popover = (
                <AnimatePresence>
                {open && popLayout && (
                <m.div
                    key="xratu-proxy-popover"
                    ref={popRef}
                    className={`xratu-proxy-popover${showNodes ? ' has-nodes' : ''}${popLayout.compact ? ' is-compact' : ''}${showEngineOnlyPopover ? ' is-engine-only' : ''}`}
                    role="dialog"
                    aria-label={labels.proxyPillThreadTitle}
                    style={{
                        position: 'fixed',
                        left: `${popLayout.left}px`,
                        ...(popLayout.top !== undefined ? { top: `${popLayout.top}px` } : { bottom: `${popLayout.bottom ?? 72}px` }),
                        width: `${popLayout.width}px`,
                        maxHeight: `${popLayout.maxHeight}px`,
                        ...(compactNodes ? { height: popLayout.maxHeight } : {}),
                    }}
                    {...popoverMotion(popLayout.side)}
                >
                    <div className="xratu-proxy-pop-left">
                        <div className="xratu-proxy-pop-head">
                            <span className="xratu-proxy-pop-title">
                                {isOpenCodeFree ? (
                                    <Radar size={13} className="xratu-proxy-clean-icon" aria-hidden="true" />
                                ) : (
                                    <Globe size={13} aria-hidden="true" />
                                )}
                                <span>{labels.proxyPillThreadTitle}</span>
                            </span>
                            {compactNodes && (
                                <button type="button" className="ghost-btn small xratu-refresh-btn"
                                    title={labels.proxyPillOpenStudio} aria-label={labels.proxyPillOpenStudio} onClick={openStudio}>
                                    <Settings size={14} aria-hidden="true" />
                                </button>
                            )}
                        </div>

                        {isClaudeCli && (
                            <div className={`xratu-proxy-pop-warning${claudePinnedUnsupported ? ' is-danger' : ''}`} role="alert">
                                <div className="xratu-proxy-pop-warning-head">
                                    <AlertTriangle size={13} aria-hidden="true" />
                                    <strong>{labels.claudeStaticIpBannerTitle}</strong>
                                </div>
                                <p className="xratu-proxy-pop-warning-desc" dir="auto">
                                    {claudePinnedUnsupported
                                        ? labels.claudeProxyUnsupportedRegionWarning
                                        : claudePinnedNode
                                            ? labels.claudeProxyPinnedWarning
                                            : labels.claudeProxyAutoDisabledNote}
                                </p>
                            </div>
                        )}

                        {!showEngineOnlyPopover && <div className="xratu-proxy-pop-quick">
                            {quickRoutes.map((opt) => {
                                const selected = effectiveRoute === opt.value;
                                return (
                                    <button
                                        key={opt.value}
                                        type="button"
                                        className={`xratu-proxy-pop-option${selected ? ' is-selected' : ''}`}
                                        aria-pressed={selected}
                                        title={opt.value === 'opencode-smart' ? labels.proxyOpenCodeSmartHelp : undefined}
                                        disabled={busy}
                                        onClick={() => void applyRoute(opt.value)}
                                    >
                                        <span>{opt.label}</span>
                                        {selected && <Check size={12} aria-hidden="true" />}
                                    </button>
                                );
                            })}
                        </div>}

                        {isOpenCodeFree && isBuiltIn && (
                            <div className="xratu-smart-controls">
                                <button
                                    type="button"
                                    className="xratu-proxy-pop-option xratu-smart-find-row"
                                    disabled={testing || hunting || isHunting || busy || offline}
                                    onClick={() => void handleSmartHunt()}
                                >
                                    <span className="xratu-smart-find-label">
                                        {hunting || isHunting ? (
                                            <LoaderCircle size={12} className="spinning" aria-hidden="true" />
                                        ) : (
                                            <Radar size={12} aria-hidden="true" />
                                        )}
                                        <span>
                                            {isHunting && hunt
                                                ? `${labels.proxyHuntStatusLabel}${hunt.total > 0 ? ` (${hunt.tested}/${hunt.total})` : '…'}`
                                                : activeIsClean
                                                    ? labels.proxySmartNextCleanBtn
                                                    : labels.proxySmartFindCleanBtn}
                                        </span>
                                    </span>
                                </button>
                            </div>
                        )}

                        {error && <p className="xratu-proxy-pop-note" role="alert" dir="auto">{error}</p>}
                        {isBuiltInMode && !isBuiltIn && (
                            <p className="xratu-proxy-pop-note" dir="auto">{labels.proxyPillEngineDownHint}</p>
                        )}
                        {showOpenCodeEnginePromo ? (
                            <div className="xratu-proxy-pop-promo">
                                <div className="xratu-proxy-pop-promo-head">
                                    <Zap size={13} aria-hidden="true" />
                                    <strong>{labels.proxySmartNoNodesTitle}</strong>
                                </div>
                                <p className="xratu-proxy-pop-promo-desc" dir="auto">{labels.proxySmartNoNodesDesc}</p>
                                <div className="xratu-proxy-pop-promo-actions">
                                    <button
                                        type="button"
                                        className="settings-primary-action"
                                        disabled={busy}
                                        onClick={() => void handleEnableBuiltinForSmart()}
                                    >
                                        <Zap size={12} />
                                        <span>{labels.proxySmartEnableBuiltinBtn}</span>
                                    </button>
                                </div>
                            </div>
                        ) : showImportPromo ? (
                            <div className="xratu-proxy-pop-promo">
                                <div className="xratu-proxy-pop-promo-head">
                                    <Zap size={13} aria-hidden="true" />
                                    <strong>{isOpenCodeFree ? labels.proxySmartNoNodesTitle : labels.proxyPillPromoTitle}</strong>
                                </div>
                                <p className="xratu-proxy-pop-promo-desc" dir="auto">
                                    {isOpenCodeFree ? labels.proxySmartNoNodesDesc : labels.proxyPillPromoDesc}
                                </p>
                                <div className="xratu-proxy-pop-promo-actions">
                                    <button
                                        type="button"
                                        className="settings-primary-action"
                                        onClick={() => {
                                            setOpen(false);
                                            onOpenNetworkSettings({ autoScanClients: true });
                                        }}
                                    >
                                        <Download size={12} />
                                        <span>{labels.proxyImportClientsBtn}</span>
                                    </button>
                                    <button
                                        type="button"
                                        className="settings-ghost-action"
                                        onClick={() => {
                                            setOpen(false);
                                            onOpenNetworkSettings();
                                        }}
                                    >
                                        <Plus size={12} />
                                        <span>{labels.proxyPillAddLinkBtn}</span>
                                    </button>
                                </div>
                            </div>
                        ) : null}

                        {!compactNodes && !showEngineOnlyPopover && <div className="xratu-proxy-pop-actions">
                            <button
                                type="button"
                                className="settings-ghost-action xratu-proxy-studio-foot-btn"
                                title={labels.proxyPillOpenStudio}
                                onClick={openStudio}
                            >
                                <Settings size={12} />
                                <span>{labels.proxyPillOpenStudio}</span>
                            </button>
                        </div>}
                    </div>

                    {showNodes && (
                        <div className="xratu-proxy-pop-right">
                            <div className="xratu-proxy-pop-right-head">
                                <div className="preference-search xratu-proxy-pop-search">
                                    <Search size={12} aria-hidden="true" />
                                    <input
                                        type="search"
                                        dir="auto"
                                        value={search}
                                        placeholder={labels.proxyNodesSearchPlaceholder}
                                        aria-label={labels.proxyNodesSearchPlaceholder}
                                        onChange={(e) => setSearch(e.target.value)}
                                    />
                                </div>
                                <button
                                    type="button"
                                    className="ghost-btn small xratu-refresh-btn"
                                    disabled={testing || busy || hunting || offline}
                                    aria-label={isOpenCodeFree ? labels.proxySmartTestPoolBtn : labels.proxyTestAllBtn}
                                    title={isOpenCodeFree ? labels.proxySmartTestPoolBtn : labels.proxyTestAllBtn}
                                    onClick={() => void handleQuickTest(isOpenCodeFree ? 'opencode' : 'general')}
                                >
                                    <RefreshCw size={12} className={testing ? 'spinning' : undefined} />
                                </button>
                            </div>

                            {showFilterStrip && (
                                <div className="xratu-smart-filter-bar" role="tablist">
                                    <button
                                        type="button"
                                        role="tab"
                                        aria-selected={smartFilter === 'all'}
                                        className={`xratu-smart-filter-tab${smartFilter === 'all' ? ' is-active' : ''}`}
                                        onClick={() => setSmartFilter('all')}
                                    >
                                        <span>{labels.proxyNodeFilterAll}</span>
                                        <span dir="ltr">{poolStats.total}</span>
                                    </button>
                                    <button
                                        type="button"
                                        role="tab"
                                        aria-selected={smartFilter === 'clean'}
                                        className={`xratu-smart-filter-tab${smartFilter === 'clean' ? ' is-active' : ''}`}
                                        onClick={() => setSmartFilter('clean')}
                                    >
                                        <span>{labels.proxyNodeFilterClean}</span>
                                        <span dir="ltr">{poolStats.clean}</span>
                                    </button>

                                        <button
                                            type="button"
                                            role="tab"
                                            aria-selected={smartFilter === 'limited'}
                                            className={`xratu-smart-filter-tab${smartFilter === 'limited' ? ' is-active' : ''}`}
                                            onClick={() => setSmartFilter('limited')}
                                        >
                                            <span>{labels.proxySmartFilterLimited}</span>
                                            <span dir="ltr">{poolStats.limited}</span>
                                        </button>
                                </div>
                            )}

                            <div className="xratu-proxy-pop-nodes">
                                {filteredNodes.length === 0 ? (
                                    <p className="xratu-proxy-pop-note" dir="auto">{labels.proxyNodesNoMatch}</p>
                                ) : filteredNodes.map((node) => {
                                    const routeVal: ProxyRouteSpec = `node:${node.id}`;
                                    const isPinned = effectiveRoute === routeVal;
                                    const mState = isOpenCodeFree ? { status: node.opencodeStatus, cooldownUntil: node.cooldownUntil } : null;
                                    const cooldown = mState ? formatCooldownShort(mState.cooldownUntil, nowTs) : '';
                                    const unsupportedForClaude = isClaudeCli && isAnthropicUnsupportedRegion(node.region);
                                    return (
                                        <button
                                            key={node.id}
                                            type="button"
                                            className={`xratu-proxy-pop-node${isPinned ? ' is-selected' : ''}${mState?.status === 'rate_limited' || unsupportedForClaude ? ' is-limited' : ''}`}
                                            aria-pressed={isPinned}
                                            disabled={busy}
                                            title={unsupportedForClaude ? labels.claudeProxyUnsupportedRegionWarning : undefined}
                                            onClick={() => void applyRoute(routeVal)}
                                        >
                                            <span className="xratu-proxy-node-left">
                                                {node.region && <span className="xratu-proxy-region" dir="ltr">{node.region}</span>}
                                                <span className="xratu-proxy-node-name" dir="auto">{node.name}</span>
                                            </span>
                                            <span className="xratu-proxy-node-right" dir="ltr">
                                                {effectiveRoute === 'opencode-smart' && activeOpenCodeNode?.id === node.id && (
                                                    <span className="xratu-proxy-clean-icon">{labels.proxyNodeActive}</span>
                                                )}
                                                {unsupportedForClaude && (
                                                    <span className="xratu-smart-node-limited">
                                                        {labels.claudeProxyUnsupportedRegionTag}
                                                    </span>
                                                )}
                                                {mState && ['unknown', 'dead', 'geo_blocked'].includes(mState.status) && (
                                                    <span className="xratu-proxy-ms is-timeout">
                                                        {mState.status === 'dead' ? labels.proxyNodeDead : mState.status === 'geo_blocked' ? labels.proxyNodeBlocked : labels.proxySmartUntested}
                                                    </span>
                                                )}
                                                {mState?.status === 'clean' && (
                                                    <ShieldCheck size={11} className="xratu-proxy-clean-icon" aria-label={labels.proxyNodeClean} />
                                                )}
                                                {mState?.status === 'rate_limited' && (
                                                    <span className="xratu-smart-node-limited">
                                                        {labels.proxyNodeLimited}{cooldown ? ` · ${cooldown}` : ''}
                                                    </span>
                                                )}
                                                {node.latencyMs !== null ? (
                                                    <span className={`xratu-proxy-ms${isOpenCodeFree ? ' is-neutral' : ''}${node.latencyMs > 350 ? ' is-slow' : ''}`}>
                                                        {node.latencyMs}ms
                                                    </span>
                                                ) : !isOpenCodeFree && node.testedAt !== null ? (
                                                    <span className="xratu-proxy-ms is-timeout">{labels.proxyNodeTimeout}</span>
                                                ) : null}
                                                {isPinned && <Check size={12} aria-hidden="true" />}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                </m.div>
                )}
                </AnimatePresence>
                );
                if (!portalTarget) return popover;
                return createPortal(popover, portalTarget);
            })()}
        </div>
    );
}
