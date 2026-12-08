import { AnimatePresence, m } from 'motion/react';
import {
    AlertTriangle, Check, ChevronDown, Download, Globe, LoaderCircle, Plus, Radar, RefreshCw, Search, Settings, ShieldCheck, WifiOff, Zap,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { popoverMotion } from './motion/primitives';
import type { Locale, Snapshot } from '../../../desktop/shared/contracts';
import {
    defaultNetworkConfig,
    isAnthropicUnsupportedRegion,
    normalizeBuiltinProxyConfig,
    resolveClaudeSafeProxyRoute,
    type BuiltInProxyStatus,
    type NetworkConfig,
    type ProxyNodeView,
    type ProxyProviderScope,
    type ProxyRouteSpec,
} from '../../../desktop/shared/network';
import { strings } from '../../../desktop/shared/strings';
import { normalizeOpenCodeModelSlug } from '../../../packages/engine/src/network/smartHunter';
import { SettingsSwitch } from './SettingsControls';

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
    onOpenNetworkSettings,
    onThreadRouteUpdated,
    onSnapshotChange,
}: ComposerProxyPillProps) {
    const labels = strings[language];
    const [open, setOpen] = useState(false);
    const [search, setSearch] = useState('');
    const [smartFilter, setSmartFilter] = useState<SmartPoolFilter>('all');
    const [busy, setBusy] = useState(false);
    const [hunting, setHunting] = useState(false);
    const [togglingSmart, setTogglingSmart] = useState(false);
    const [popLayout, setPopLayout] = useState<{
        left: number;
        bottom?: number;
        top?: number;
        width: number;
        maxHeight: number;
        compact: boolean;
        side: 'up' | 'down';
    } | null>(null);
    const wrapRef = useRef<HTMLDivElement>(null);
    const popRef = useRef<HTMLDivElement>(null);

    const enabledNodes = useMemo(
        () => (proxyStatus?.nodes ?? []).filter((n) => n.enabled),
        [proxyStatus?.nodes],
    );
    const mode = proxyStatus?.mode ?? 'auto';
    const isBuiltInMode = mode === 'builtin';
    const isBuiltIn = isBuiltInMode && proxyStatus?.coreState === 'running';
    const showNodes = isBuiltIn && enabledNodes.length > 0;
    const autoRotateOn = Boolean(proxyStatus?.builtinConfig.opencodeSmartRotation);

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
        const compact = showNodes ? availWidth < 560 : true;
        const desiredWidth = showNodes ? (compact ? 340 : 540) : 288;
        const width = Math.min(desiredWidth, availWidth);
        if (rect) {
            const isRtl = document.documentElement.dir === 'rtl'
                || wrapRef.current?.closest('[dir="rtl"]') !== null;
            const preferredLeft = isRtl ? rect.right - width : rect.left;
            const left = Math.max(margin, Math.min(preferredLeft, vw - width - margin));
            const spaceAbove = Math.floor(rect.top - 16);
            const spaceBelow = Math.floor(vh - rect.bottom - 16);
            if (spaceAbove < 340 && spaceBelow > spaceAbove) {
                const top = Math.max(margin, Math.round(rect.bottom + 8));
                const maxHeight = Math.max(180, Math.min(410, Math.floor(vh - top - margin)));
                return { left: Math.round(left), top, width: Math.round(width), maxHeight, compact, side: 'down' as const };
            }
            const bottom = Math.max(margin, Math.min(vh - 180, vh - rect.top + 8));
            const maxHeight = Math.max(180, Math.min(410, Math.floor(rect.top - 16)));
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
        const updateLayout = () => setPopLayout(computePopLayout());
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
    const effectiveRoute: ProxyRouteSpec = isClaudeCli
        ? rawEffectiveRoute
        : (!isOpenCodeFree && rawEffectiveRoute === 'opencode-smart'
            ? (effectiveScope === 'iranian' ? 'auto' : 'fastest')
            : rawEffectiveRoute);

    const claudePinnedNode = useMemo(() => {
        if (!isClaudeCli || !effectiveRoute.startsWith('node:')) return null;
        return enabledNodes.find((n) => n.id === effectiveRoute.slice(5)) ?? null;
    }, [effectiveRoute, enabledNodes, isClaudeCli]);
    const claudePinnedUnsupported = Boolean(claudePinnedNode && isAnthropicUnsupportedRegion(claudePinnedNode.region));

    const probeModelSlug = isOpenCodeFree ? normalizeOpenCodeModelSlug(activeModel) : null;

    const getNodeModelState = useCallback((node: ProxyNodeView): { status: ProxyNodeView['opencodeStatus']; cooldownUntil: number | null } => {
        if (probeModelSlug) {
            return node.opencodeModels?.[probeModelSlug] ?? { status: 'unknown', cooldownUntil: null };
        }
        return { status: node.opencodeStatus, cooldownUntil: node.cooldownUntil };
    }, [probeModelSlug]);

    const poolStats = useMemo(() => {
        let clean = 0;
        let limited = 0;
        for (const n of enabledNodes) {
            const st = getNodeModelState(n).status;
            if (st === 'clean') clean++;
            else if (st === 'rate_limited') limited++;
        }
        return { total: enabledNodes.length, clean, limited };
    }, [enabledNodes, getNodeModelState]);

    const filteredNodes = useMemo(() => {
        const q = search.trim().toLowerCase();
        const base = enabledNodes.filter((n) => {
            const st = getNodeModelState(n).status;
            if (isOpenCodeFree && smartFilter === 'clean' && st !== 'clean') return false;
            if (isOpenCodeFree && smartFilter === 'limited' && st !== 'rate_limited') return false;
            if (!q) return true;
            return `${n.name} ${n.region} ${n.protocol}`.toLowerCase().includes(q);
        });
        const pinnedId = effectiveRoute.startsWith('node:') ? effectiveRoute.slice(5) : null;
        return [...base].sort((a, b) => {
            if (a.id === pinnedId) return -1;
            if (b.id === pinnedId) return 1;
            if (isOpenCodeFree) {
                const rank = (s: ProxyNodeView['opencodeStatus']) => (s === 'clean' ? 0 : s === 'unknown' ? 1 : s === 'rate_limited' ? 2 : 3);
                const ra = rank(getNodeModelState(a).status);
                const rb = rank(getNodeModelState(b).status);
                if (ra !== rb) return ra - rb;
            }
            const aMs = a.latencyMs ?? 99_999;
            const bMs = b.latencyMs ?? 99_999;
            return aMs - bMs;
        });
    }, [effectiveRoute, enabledNodes, getNodeModelState, isOpenCodeFree, search, smartFilter]);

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
        return enabledNodes.find((n) => n.id === proxyStatus?.opencodeNodeId)
            ?? enabledNodes.find((n) => n.id === proxyStatus?.activeNodeId)
            ?? null;
    }, [effectiveRoute, enabledNodes, isBuiltIn, proxyStatus?.activeNodeId, proxyStatus?.opencodeNodeId]);

    const activeOpenCodeModelState = useMemo(
        () => (activeOpenCodeNode ? getNodeModelState(activeOpenCodeNode) : { status: 'unknown' as const, cooldownUntil: null }),
        [activeOpenCodeNode, getNodeModelState],
    );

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
        if (isExhausted) {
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
        if (isOpenCodeFree) {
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
        if (isSwitched && hunt?.toNodeName) {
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

    const applyRoute = async (nextRoute: ProxyRouteSpec, closeAfter = true) => {
        setBusy(true);
        try {
            if (isClaudeCli) {
                const safeRoute = resolveClaudeSafeProxyRoute(nextRoute);
                if (sessionId) {
                    const res = await window.workspace.proxySetThreadRoute(projectId, sessionId, safeRoute);
                    if (res.status === 'thread') {
                        onThreadRouteUpdated?.(safeRoute);
                    }
                } else {
                    onThreadRouteUpdated?.(safeRoute);
                }
                if (closeAfter) setOpen(false);
                return;
            }
            if (sessionId) {
                const res = await window.workspace.proxySetThreadRoute(projectId, sessionId, nextRoute, effectiveScope);
                if (res.status === 'thread') {
                    onThreadRouteUpdated?.('inherit');
                }
            } else {
                await window.workspace.proxySetSubsystemRoute('threads', nextRoute, effectiveScope);
                onThreadRouteUpdated?.('inherit');
            }
            if (closeAfter) setOpen(false);
        } finally {
            setBusy(false);
        }
    };

    const handleQuickTest = async (target: 'general' | 'opencode') => {
        setBusy(true);
        try {
            await window.workspace.proxyTestNodes({
                target,
                ...(target === 'opencode' ? { model: activeModel, useOpenCodeCli } : {}),
            });
        } finally {
            setBusy(false);
        }
    };

    const handleSmartHunt = async () => {
        setHunting(true);
        try {
            const reply = await window.workspace.proxyFindWorkingNode({
                target: 'opencode',
                model: activeModel,
                useOpenCodeCli,
                excludeCurrentNode: activeOpenCodeModelState.status === 'clean',
                ...(projectId ? { projectId } : {}),
                ...(sessionId ? { sessionId } : {}),
                bindToThread: false,
            });
            if (reply.status === 'proxyStatus' && reply.selectedNodeId && effectiveRoute !== 'opencode-smart') {
                await applyRoute('opencode-smart', false);
            }
        } finally {
            setHunting(false);
        }
    };

    const handleToggleSmartRotation = async (nextOn: boolean) => {
        setTogglingSmart(true);
        try {
            const baseNet = networkConfig ?? defaultNetworkConfig;
            const baseBuiltin = normalizeBuiltinProxyConfig(proxyStatus?.builtinConfig ?? baseNet.builtin);
            const res = await window.workspace.saveNetworkConfig({
                ...baseNet,
                builtin: {
                    ...baseBuiltin,
                    opencodeSmartRotation: nextOn,
                },
            });
            if (res.status === 'ok') {
                onSnapshotChange?.(res.snapshot);
            }
        } finally {
            setTogglingSmart(false);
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
                { value: 'opencode-smart', label: labels.proxyRouteOpenCodeSmart },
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
    const showFilterStrip = isOpenCodeFree && (poolStats.clean > 0 || poolStats.limited > 0);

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
                title={`${isOpenCodeFree ? labels.proxyRouteOpenCodeSmart : labels.proxyPillThreadTitle}: ${pillInfo.text}`}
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

            {portalTarget && createPortal(
                <AnimatePresence>
                {open && popLayout && (
                <m.div
                    key="xratu-proxy-popover"
                    ref={popRef}
                    className={`xratu-proxy-popover${showNodes ? ' has-nodes' : ''}${popLayout.compact ? ' is-compact' : ''}`}
                    role="dialog"
                    aria-label={isOpenCodeFree ? labels.proxyRouteOpenCodeSmart : labels.proxyPillThreadTitle}
                    style={{
                        position: 'fixed',
                        left: `${popLayout.left}px`,
                        ...(popLayout.top !== undefined ? { top: `${popLayout.top}px` } : { bottom: `${popLayout.bottom ?? 72}px` }),
                        width: `${popLayout.width}px`,
                        maxHeight: `${popLayout.maxHeight}px`,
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
                                <span>{isOpenCodeFree ? labels.proxyRouteOpenCodeSmart : labels.proxyPillThreadTitle}</span>
                            </span>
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

                        <div className="xratu-proxy-pop-quick">
                            {quickRoutes.map((opt) => {
                                const selected = effectiveRoute === opt.value;
                                return (
                                    <button
                                        key={opt.value}
                                        type="button"
                                        className={`xratu-proxy-pop-option${selected ? ' is-selected' : ''}`}
                                        disabled={busy}
                                        onClick={() => void applyRoute(opt.value)}
                                    >
                                        <span>{opt.label}</span>
                                        {selected && <Check size={12} aria-hidden="true" />}
                                    </button>
                                );
                            })}
                        </div>

                        {isOpenCodeFree && isBuiltIn && (
                            <div className="xratu-smart-controls">
                                <button
                                    type="button"
                                    className="xratu-proxy-pop-option xratu-smart-find-row"
                                    disabled={hunting || isHunting || busy || offline}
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
                                                : activeOpenCodeModelState.status === 'clean'
                                                    ? labels.proxySmartNextCleanBtn
                                                    : labels.proxySmartFindCleanBtn}
                                        </span>
                                    </span>
                                </button>
                                <div
                                    className="xratu-smart-auto-row"
                                    title={labels.proxySmartNoNodesDesc}
                                >
                                    <span>{labels.proxySmartAutoRotateLabel}</span>
                                    <SettingsSwitch
                                        checked={autoRotateOn}
                                        disabled={togglingSmart || offline}
                                        label={labels.proxySmartAutoRotateAria}
                                        onChange={(next) => void handleToggleSmartRotation(next)}
                                    />
                                </div>
                            </div>
                        )}

                        {isBuiltInMode && !isBuiltIn && (
                            <p className="xratu-proxy-pop-note" dir="auto">{labels.proxyPillEngineDownHint}</p>
                        )}
                        {!offline && !proxyStatus?.offline && (
                            (isOpenCodeFree && !isBuiltInMode && enabledNodes.length > 0) ? (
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
                            ) : enabledNodes.length === 0 ? (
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
                            ) : null
                        )}

                        <div className="xratu-proxy-pop-actions">
                            <button
                                type="button"
                                className="settings-ghost-action xratu-proxy-studio-foot-btn"
                                title={labels.proxyPillOpenStudio}
                                onClick={() => {
                                    setOpen(false);
                                    onOpenNetworkSettings();
                                }}
                            >
                                <Settings size={12} />
                                <span>{labels.proxyPillOpenStudio}</span>
                            </button>
                        </div>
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
                                    disabled={busy || hunting || offline}
                                    aria-label={isOpenCodeFree ? labels.proxySmartTestPoolBtn : labels.proxyTestAllBtn}
                                    title={isOpenCodeFree ? labels.proxySmartTestPoolBtn : labels.proxyTestAllBtn}
                                    onClick={() => void handleQuickTest(isOpenCodeFree ? 'opencode' : 'general')}
                                >
                                    <RefreshCw size={12} className={busy ? 'spinning' : undefined} />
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
                                    {poolStats.limited > 0 && (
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
                                    )}
                                </div>
                            )}

                            <div className="xratu-proxy-pop-nodes">
                                {filteredNodes.length === 0 ? (
                                    <p className="xratu-proxy-pop-note" dir="auto">{labels.proxyNodesNoMatch}</p>
                                ) : filteredNodes.slice(0, 60).map((node) => {
                                    const routeVal: ProxyRouteSpec = `node:${node.id}`;
                                    const isPinned = effectiveRoute === routeVal;
                                    const mState = isOpenCodeFree ? getNodeModelState(node) : null;
                                    const cooldown = mState ? formatCooldownShort(mState.cooldownUntil, nowTs) : '';
                                    const unsupportedForClaude = isClaudeCli && isAnthropicUnsupportedRegion(node.region);
                                    return (
                                        <button
                                            key={node.id}
                                            type="button"
                                            className={`xratu-proxy-pop-node${isPinned ? ' is-selected' : ''}${mState?.status === 'rate_limited' || unsupportedForClaude ? ' is-limited' : ''}`}
                                            disabled={busy}
                                            title={unsupportedForClaude ? labels.claudeProxyUnsupportedRegionWarning : undefined}
                                            onClick={() => void applyRoute(routeVal)}
                                        >
                                            <span className="xratu-proxy-node-left">
                                                {node.region && <span className="xratu-proxy-region" dir="ltr">{node.region}</span>}
                                                <span className="xratu-proxy-node-name" dir="auto">{node.name}</span>
                                            </span>
                                            <span className="xratu-proxy-node-right" dir="ltr">
                                                {unsupportedForClaude && (
                                                    <span className="xratu-smart-node-limited">
                                                        {labels.claudeProxyUnsupportedRegionTag}
                                                    </span>
                                                )}
                                                {mState?.status === 'clean' && (
                                                    <ShieldCheck size={11} className="xratu-proxy-clean-icon" aria-label={labels.proxyNodeClean} />
                                                )}
                                                {mState?.status === 'rate_limited' && (
                                                    <span className="xratu-smart-node-limited">
                                                        {cooldown || labels.proxyNodeLimited}
                                                    </span>
                                                )}
                                                {node.latencyMs !== null ? (
                                                    <span className={`xratu-proxy-ms${node.latencyMs > 350 ? ' is-slow' : ''}`}>
                                                        {node.latencyMs}ms
                                                    </span>
                                                ) : node.testedAt !== null ? (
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
                </AnimatePresence>,
                portalTarget,
            )}
        </div>
    );
}
