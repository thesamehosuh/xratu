import { Check, ChevronDown, Globe, Search, ShieldCheck } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Locale } from '../../../desktop/shared/contracts';
import type { BuiltInProxyStatus, ProxyRouteSpec } from '../../../desktop/shared/network';
import { strings } from '../../../desktop/shared/strings';

export interface ProxyRoutePickerProps {
    id?: string;
    label: string;
    language: Locale;
    value: ProxyRouteSpec;
    proxyStatus?: BuiltInProxyStatus | null;
    includeInherit?: boolean;
    includeProxy?: boolean;
    includeOpenCodeSmart?: boolean;
    compact?: boolean;
    disabled?: boolean;
    onChange: (next: ProxyRouteSpec) => void;
}

export function formatProxyRouteLabel(
    route: ProxyRouteSpec,
    language: Locale,
    proxyStatus?: BuiltInProxyStatus | null,
): { label: string; latency?: string; region?: string } {
    const labels = strings[language];
    if (route === 'inherit') return { label: labels.proxyRouteInherit };
    if (route === 'auto') return { label: labels.proxyRouteAuto };
    if (route === 'direct') return { label: labels.proxyRouteDirect };
    if (route === 'fastest') return { label: labels.proxyRouteFastest };
    if (route === 'opencode-smart') return { label: labels.proxyRouteOpenCodeSmart };
    if (route === 'proxy') return { label: labels.proxyRouteProxy };
    if (route.startsWith('node:')) {
        const id = route.slice(5);
        const node = proxyStatus?.nodes.find((n) => n.id === id);
        if (node) {
            return {
                label: node.name,
                region: node.region || undefined,
                latency: node.latencyMs !== null ? `${node.latencyMs}ms` : undefined,
            };
        }
        return { label: id };
    }
    return { label: route };
}

export function ProxyRoutePicker({
    id,
    label,
    language,
    value,
    proxyStatus,
    includeInherit = false,
    includeProxy = false,
    includeOpenCodeSmart = false,
    compact = false,
    disabled = false,
    onChange,
}: ProxyRoutePickerProps) {
    const labels = strings[language];
    const [open, setOpen] = useState(false);
    const [search, setSearch] = useState('');
    const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; width: number; maxHeight: number } | null>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const popoverRef = useRef<HTMLDivElement>(null);
    const searchRef = useRef<HTMLInputElement>(null);

    const isBuiltIn = proxyStatus?.mode === 'builtin';
    const enabledNodes = useMemo(
        () => (isBuiltIn ? (proxyStatus?.nodes ?? []).filter((n) => n.enabled) : []),
        [isBuiltIn, proxyStatus?.nodes],
    );

    const filteredNodes = useMemo(() => {
        const q = search.trim().toLowerCase();
        const selectedId = value.startsWith('node:') ? value.slice(5) : null;
        const base = q
            ? enabledNodes.filter((n) => `${n.name} ${n.region} ${n.protocol}`.toLowerCase().includes(q))
            : enabledNodes;
        return [...base].sort((a, b) => {
            if (a.id === selectedId) return -1;
            if (b.id === selectedId) return 1;
            const aMs = a.latencyMs ?? 99_999;
            const bMs = b.latencyMs ?? 99_999;
            return aMs - bMs;
        });
    }, [enabledNodes, search, value]);

    const quickRoutes = useMemo<Array<{ value: ProxyRouteSpec; label: string }>>(() => {
        const list: Array<{ value: ProxyRouteSpec; label: string }> = [];
        if (includeInherit) list.push({ value: 'inherit', label: labels.proxyRouteInherit });
        list.push({ value: 'auto', label: labels.proxyRouteAuto });
        if (isBuiltIn) {
            list.push({ value: 'fastest', label: labels.proxyRouteFastest });
            if (includeOpenCodeSmart) list.push({ value: 'opencode-smart', label: labels.proxyRouteOpenCodeSmart });
        }
        if (includeProxy) list.push({ value: 'proxy', label: labels.proxyRouteProxy });
        list.push({ value: 'direct', label: labels.proxyRouteDirect });
        return list;
    }, [
        includeInherit, includeOpenCodeSmart, includeProxy, isBuiltIn,
        labels.proxyRouteAuto, labels.proxyRouteDirect, labels.proxyRouteFastest,
        labels.proxyRouteInherit, labels.proxyRouteOpenCodeSmart, labels.proxyRouteProxy,
    ]);

    const updatePosition = useCallback(() => {
        const rect = triggerRef.current?.getBoundingClientRect();
        if (!rect) return;
        const popW = Math.max(rect.width, enabledNodes.length > 0 ? 290 : 220);
        const clampedW = Math.min(popW, window.innerWidth - 20);
        const spaceBelow = window.innerHeight - rect.bottom - 12;
        const spaceAbove = rect.top - 12;
        const openUp = spaceBelow < 240 && spaceAbove > spaceBelow;
        const rawLeft = document.documentElement.dir === 'rtl'
            ? rect.right - clampedW
            : rect.left;
        const left = Math.max(10, Math.min(rawLeft, window.innerWidth - clampedW - 10));
        if (openUp) {
            setPos({
                left,
                bottom: window.innerHeight - rect.top + 6,
                width: clampedW,
                maxHeight: Math.max(180, Math.min(340, Math.floor(spaceAbove - 8))),
            });
        } else {
            setPos({
                left,
                top: rect.bottom + 6,
                width: clampedW,
                maxHeight: Math.max(180, Math.min(340, Math.floor(spaceBelow - 8))),
            });
        }
    }, [enabledNodes.length]);

    useEffect(() => {
        if (!open) return;
        updatePosition();
        window.addEventListener('resize', updatePosition);
        window.addEventListener('scroll', updatePosition, true);
        const onDocDown = (ev: MouseEvent) => {
            const target = ev.target as Node;
            if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
            setOpen(false);
        };
        const onKey = (ev: KeyboardEvent) => {
            if (ev.key === 'Escape') {
                ev.stopPropagation();
                setOpen(false);
                triggerRef.current?.focus();
            }
        };
        document.addEventListener('mousedown', onDocDown);
        document.addEventListener('keydown', onKey);
        if (enabledNodes.length > 4) {
            window.setTimeout(() => searchRef.current?.focus(), 20);
        }
        return () => {
            window.removeEventListener('resize', updatePosition);
            window.removeEventListener('scroll', updatePosition, true);
            document.removeEventListener('mousedown', onDocDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [enabledNodes.length, open, updatePosition]);

    const current = formatProxyRouteLabel(value, language, proxyStatus);

    return (
        <div className={`xratu-route-picker${compact ? ' is-compact' : ''}`}>
            <button
                ref={triggerRef}
                id={id}
                type="button"
                disabled={disabled}
                aria-label={label}
                aria-expanded={open}
                aria-haspopup="listbox"
                className={`xratu-route-picker-trigger${open ? ' is-open' : ''}`}
                onClick={() => {
                    setSearch('');
                    setOpen((v) => !v);
                }}
            >
                <Globe size={12} className="xratu-route-picker-icon" aria-hidden="true" />
                {current.region && <span className="xratu-proxy-region" dir="ltr">{current.region}</span>}
                <span className="xratu-route-picker-label" dir="auto">{current.label}</span>
                {current.latency && <span className="xratu-proxy-ms" dir="ltr">{current.latency}</span>}
                <ChevronDown size={12} className="xratu-route-picker-caret" aria-hidden="true" />
            </button>

            {open && pos && typeof document !== 'undefined' && createPortal(
                <div
                    ref={popoverRef}
                    className="xratu-route-picker-pop"
                    role="listbox"
                    aria-label={label}
                    style={{
                        left: `${pos.left}px`,
                        ...(pos.top !== undefined ? { top: `${pos.top}px` } : {}),
                        ...(pos.bottom !== undefined ? { bottom: `${pos.bottom}px` } : {}),
                        width: `${pos.width}px`,
                        maxHeight: `${pos.maxHeight}px`,
                    }}
                >
                    <div className="xratu-route-picker-quick">
                        {quickRoutes.map((opt) => {
                            const selected = value === opt.value;
                            return (
                                <button
                                    key={opt.value}
                                    type="button"
                                    role="option"
                                    aria-selected={selected}
                                    className={`xratu-proxy-pop-option${selected ? ' is-selected' : ''}`}
                                    onClick={() => {
                                        onChange(opt.value);
                                        setOpen(false);
                                    }}
                                >
                                    <span dir="auto">{opt.label}</span>
                                    {selected && <Check size={12} aria-hidden="true" />}
                                </button>
                            );
                        })}
                    </div>

                    {enabledNodes.length > 0 && (
                        <div className="xratu-route-picker-nodes-section">
                            {enabledNodes.length > 4 && (
                                <div className="preference-search xratu-proxy-pop-search">
                                    <Search size={12} aria-hidden="true" />
                                    <input
                                        ref={searchRef}
                                        type="search"
                                        dir="auto"
                                        value={search}
                                        placeholder={labels.proxyNodesSearchPlaceholder}
                                        aria-label={labels.proxyNodesSearchPlaceholder}
                                        onChange={(e) => setSearch(e.target.value)}
                                    />
                                </div>
                            )}
                            <div className="xratu-route-picker-nodes-list">
                                {filteredNodes.length === 0 ? (
                                    <p className="xratu-proxy-pop-note" dir="auto">{labels.proxyNodesNoMatch}</p>
                                ) : filteredNodes.slice(0, 80).map((node) => {
                                    const spec: ProxyRouteSpec = `node:${node.id}`;
                                    const selected = value === spec;
                                    return (
                                        <button
                                            key={node.id}
                                            type="button"
                                            role="option"
                                            aria-selected={selected}
                                            className={`xratu-proxy-pop-node${selected ? ' is-selected' : ''}`}
                                            onClick={() => {
                                                onChange(spec);
                                                setOpen(false);
                                            }}
                                        >
                                            <span className="xratu-proxy-node-left">
                                                {node.region && <span className="xratu-proxy-region" dir="ltr">{node.region}</span>}
                                                <span className="xratu-proxy-node-name" dir="auto">{node.name}</span>
                                            </span>
                                            <span className="xratu-proxy-node-right" dir="ltr">
                                                {includeOpenCodeSmart && node.opencodeStatus === 'clean' && (
                                                    <ShieldCheck size={11} className="xratu-proxy-clean-icon" aria-label={labels.proxyNodeClean} />
                                                )}
                                                {node.latencyMs !== null ? (
                                                    <span className={`xratu-proxy-ms${node.latencyMs > 350 ? ' is-slow' : ''}`}>
                                                        {node.latencyMs}ms
                                                    </span>
                                                ) : node.testedAt !== null ? (
                                                    <span className="xratu-proxy-ms is-timeout">{labels.proxyNodeTimeout}</span>
                                                ) : null}
                                                {selected && <Check size={12} aria-hidden="true" />}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                </div>,
                triggerRef.current?.closest('.desktop-app, .app') ?? document.body,
            )}
        </div>
    );
}
