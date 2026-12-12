import { AnimatePresence } from 'motion/react';
import {
    Check, Copy, Download, Globe, KeyRound, Pencil, Plus, RefreshCw, Search, Server, Store, Trash2, TriangleAlert, X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Locale, ProjectedProject, Snapshot } from '../../desktop/shared/contracts';
import type {
    DesktopMarketplaceState,
    McpServerPayload,
    McpServerView,
} from '../../desktop/shared/ecosystem-contracts';
import { strings } from '../../desktop/shared/strings';
import { Dropdown } from './components/Dropdown';
import { MotionTransitionPanel, useSlidingIndicator } from './components/motion/primitives';
import { SettingsEmptyState, SettingsRow, SettingsSwitch } from './components/SettingsControls';
import { SidePanel } from './components/SidePanel';
import { t, tf, tOrRaw } from './i18n';

type McpTab = 'servers' | 'marketplace';
type MarketplaceEntry = DesktopMarketplaceState['entries'][number];

export function hasMarketplaceServer(entry: MarketplaceEntry, servers: readonly McpServerView[]): boolean {
    const install = entry.install;
    return servers.some(server => {
        if (!install) return server.name.toLowerCase() === entry.serverName.toLowerCase();
        if (install.kind === 'remote') {
            return server.url?.replace(/\/+$/, '') === install.url.replace(/\/+$/, '');
        }
        return server.command === install.command && (server.args?.length ?? 0) === install.args.length
            && install.args.every((arg, index) => server.args?.[index] === arg);
    });
}

interface ServerDraft {
    originalName: string | null;
    originalSource: 'global' | 'workspace' | null;
    target: 'global' | 'workspace';
    name: string;
    type: 'stdio' | 'streamableHttp' | 'sse';
    proxy: string;
    command: string;
    argsText: string;
    envText: string;
    cwd: string;
    url: string;
    headersText: string;
    autoApproveText: string;
    timeoutText: string;
    disabled: boolean;
}

function emptyDraft(): ServerDraft {
    return {
        originalName: null,
        originalSource: null,
        target: 'global',
        name: '',
        type: 'streamableHttp',
        proxy: 'auto',
        command: '',
        argsText: '',
        envText: '',
        cwd: '',
        url: '',
        headersText: '',
        autoApproveText: '',
        timeoutText: '',
        disabled: false,
    };
}

function draftFromView(v: McpServerView): ServerDraft {
    const transport = v.type === 'stdio' || v.type === 'sse' || v.type === 'streamableHttp'
        ? v.type
        : (v.url ? 'streamableHttp' : 'stdio');
    return {
        originalName: v.name,
        originalSource: v.source,
        target: v.source,
        name: v.name,
        type: transport,
        proxy: v.proxy ?? 'auto',
        command: v.command ?? '',
        argsText: (v.args ?? []).join('\n'),
        envText: v.env ? JSON.stringify(v.env, null, 2) : '',
        cwd: v.cwd ?? '',
        url: v.url ?? '',
        headersText: v.headers ? JSON.stringify(v.headers, null, 2) : '',
        autoApproveText: (v.autoApprove ?? []).join('\n'),
        timeoutText: v.timeoutMs != null ? String(v.timeoutMs) : '',
        disabled: Boolean(v.disabled),
    };
}

function stripView(v: McpServerView): McpServerPayload {
    return {
        name: v.name,
        ...(v.type ? { type: v.type } : {}),
        ...(v.command ? { command: v.command } : {}),
        ...(v.args?.length ? { args: v.args } : {}),
        ...(v.env ? { env: v.env } : {}),
        ...(v.cwd ? { cwd: v.cwd } : {}),
        ...(v.url ? { url: v.url } : {}),
        ...(v.headers ? { headers: v.headers } : {}),
        ...(v.disabled ? { disabled: true } : {}),
        ...(v.proxy ? { proxy: v.proxy } : {}),
        ...(v.autoApprove?.length ? { autoApprove: v.autoApprove } : {}),
        ...(v.timeoutMs !== undefined ? { timeoutMs: v.timeoutMs } : {}),
        ...(v.connectTimeoutMs !== undefined ? { connectTimeoutMs: v.connectTimeoutMs } : {}),
    };
}

function isLoopbackHost(hostname: string): boolean {
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '127.0.0.1';
}

function buildInstallSnippet(entry: MarketplaceEntry, name: string, envValues: Record<string, string>): string {
    if (!entry.install) return '{}';
    if (entry.install.kind === 'remote') {
        return JSON.stringify({
            mcpServers: {
                [name]: {
                    type: entry.install.type,
                    url: entry.install.url,
                },
            },
        }, null, 2);
    }
    const mergedEnv: Record<string, string> = { ...(entry.install.env ?? {}) };
    for (const [k, v] of Object.entries(envValues)) {
        if (v.trim()) mergedEnv[k] = v.trim();
        else if (!(k in mergedEnv)) mergedEnv[k] = `<${k}>`;
    }
    return JSON.stringify({
        mcpServers: {
            [name]: {
                command: entry.install.command,
                ...(entry.install.args.length ? { args: entry.install.args } : {}),
                ...(Object.keys(mergedEnv).length ? { env: mergedEnv } : {}),
            },
        },
    }, null, 2);
}

export function DesktopMcpSettings({
    language,
    project,
    onSnapshotChange,
    onSavedToast,
}: {
    language: Locale;
    project?: ProjectedProject;
    onSnapshotChange: (next: Snapshot) => void;
    onSavedToast?: (message?: string) => void;
}) {
    const labels = strings[language];
    const [tab, setTab] = useState<McpTab>('servers');
    const [servers, setServers] = useState<McpServerView[]>([]);
    const [hasWorkspace, setHasWorkspace] = useState(Boolean(project));
    const [trustProjectMcp, setTrustProjectMcp] = useState(Boolean(project?.trustProjectMcp));
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [busyName, setBusyName] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    useEffect(() => {
        if (!notice) return;
        onSavedToast?.(notice);
        setNotice(null);
    }, [notice, onSavedToast]);
    const [error, setError] = useState<string | null>(null);
    const [draft, setDraft] = useState<ServerDraft | null>(null);
    const [draftError, setDraftError] = useState<string | null>(null);

    const [marketplace, setMarketplace] = useState<DesktopMarketplaceState | null>(null);
    const [marketLoading, setMarketLoading] = useState(false);
    const [marketQuery, setMarketQuery] = useState('');
    const [marketTag, setMarketTag] = useState<string>('all');
    const [detectingId, setDetectingId] = useState<string | null>(null);

    // Centered install popup state for Marketplace items
    const [installModal, setInstallModal] = useState<{
        entry: MarketplaceEntry;
        name: string;
        target: 'global' | 'workspace';
        envValues: Record<string, string>;
        copied: boolean;
    } | null>(null);

    const hasLoadedRef = useRef(false);
    const refreshServers = useCallback(async (opts?: { connect?: boolean }) => {
        const initial = !hasLoadedRef.current;
        if (initial) setLoading(true);
        else setRefreshing(true);
        const reply = await window.workspace.listMcpState(project?.id, opts?.connect).catch(() => undefined);
        if (reply?.status === 'mcpState') {
            hasLoadedRef.current = true;
            setServers(reply.servers);
            setHasWorkspace(reply.hasWorkspace);
            setTrustProjectMcp(reply.trustProjectMcp);
            if (!opts?.connect && reply.servers.some((srv) => !srv.disabled && srv.state === 'unconfigured')) {
                setLoading(false);
                setRefreshing(true);
                const connected = await window.workspace.listMcpState(project?.id, true).catch(() => undefined);
                if (connected?.status === 'mcpState') {
                    setServers(connected.servers);
                    setHasWorkspace(connected.hasWorkspace);
                    setTrustProjectMcp(connected.trustProjectMcp);
                }
                setRefreshing(false);
                return;
            }
        } else if (reply?.status === 'error') {
            setError(reply.detail ?? labels[reply.code]);
        }
        setLoading(false);
        setRefreshing(false);
    }, [project?.id, labels]);

    useEffect(() => {
        void refreshServers();
    }, [refreshServers]);

    const loadMarket = useCallback(async (force = false) => {
        setMarketLoading(true);
        const reply = await window.workspace.loadMcpMarketplace('', force).catch(() => undefined);
        if (reply?.status === 'mcpMarketplace') {
            setMarketplace(reply.state);
        }
        setMarketLoading(false);
    }, []);

    useEffect(() => {
        if (tab === 'marketplace' && !marketplace) {
            void loadMarket();
        }
    }, [tab, marketplace, loadMarket]);

    const saveTargetList = async (target: 'global' | 'workspace', nextList: McpServerPayload[]) => {
        setError(null);
        setNotice(null);
        const reply = await window.workspace.saveMcpServers(target, nextList, project?.id).catch(() => undefined);
        if (reply?.status === 'mcpState') {
            hasLoadedRef.current = true;
            setServers(reply.servers);
            setNotice(labels.mcpSavedNotice);
            if (reply.servers.some((srv) => !srv.disabled && srv.state === 'unconfigured')) {
                void refreshServers({ connect: true });
            }
            return true;
        }
        setError(reply?.status === 'error' ? (reply.detail ?? labels[reply.code]) : labels.serviceUnavailable);
        return false;
    };

    const matesFor = (target: 'global' | 'workspace') =>
        servers.filter((s) => s.source === target).map(stripView);

    const uniqueServerName = (base: string, target: 'global' | 'workspace') => {
        const mates = matesFor(target);
        let candidate = base;
        let idx = 2;
        while (mates.some((m) => m.name === candidate)) candidate = `${base}-${idx++}`;
        return candidate;
    };

    const commitDraft = async () => {
        if (!draft) return;
        setDraftError(null);
        const name = draft.name.trim();
        if (!name) { setDraftError(t('mcpNameRequired')); return; }
        if (draft.type === 'stdio' && !draft.command.trim()) { setDraftError(t('mcpCommandRequired')); return; }
        if (draft.type !== 'stdio') {
            if (!draft.url.trim()) { setDraftError(t('mcpUrlRequired')); return; }
            try {
                const parsed = new URL(draft.url.trim());
                if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                    setDraftError(t('mcpUrlInvalid'));
                    return;
                }
            } catch {
                setDraftError(t('mcpUrlInvalid'));
                return;
            }
        }
        const parseMap = (raw: string): Record<string, string> | null => {
            if (!raw.trim()) return {};
            try {
                const parsed = JSON.parse(raw) as unknown;
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
                return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
            } catch {
                return null;
            }
        };
        const env = parseMap(draft.envText);
        const headers = parseMap(draft.headersText);
        if (!env || !headers) { setDraftError(t('mcpJsonInvalid')); return; }
        if (draft.type !== 'stdio' && Object.keys(headers).length > 0) {
            const parsed = new URL(draft.url.trim());
            if (parsed.protocol !== 'https:' && !isLoopbackHost(parsed.hostname)) {
                setDraftError(t('mcpHttpSecretInsecure'));
                return;
            }
        }
        const args = draft.argsText.split('\n').map((l) => l.trim()).filter(Boolean);
        const autoApprove = draft.autoApproveText.split('\n').map((l) => l.trim()).filter(Boolean);
        const timeoutMs = draft.timeoutText.trim() ? Number(draft.timeoutText.trim()) : undefined;

        const payload: McpServerPayload = {
            name,
            type: draft.type,
            ...(draft.type === 'stdio'
                ? {
                    command: draft.command.trim(),
                    ...(args.length ? { args } : {}),
                    ...(Object.keys(env).length ? { env } : {}),
                    ...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {}),
                }
                : {
                    url: draft.url.trim(),
                    proxy: draft.proxy,
                    ...(Object.keys(headers).length ? { headers } : {}),
                }),
            ...(draft.disabled ? { disabled: true } : {}),
            ...(autoApprove.length ? { autoApprove } : {}),
            ...(timeoutMs != null && Number.isFinite(timeoutMs) && timeoutMs >= 0 ? { timeoutMs: Math.round(timeoutMs) } : {}),
        };

        const target = draft.originalSource ?? draft.target;
        const mates = matesFor(target);
        if (mates.some((m) => m.name === name && m.name !== draft.originalName)) {
            setDraftError(t('mcpNameDuplicate'));
            return;
        }
        const nextList = draft.originalName
            ? mates.map((m) => (m.name === draft.originalName ? payload : m))
            : [...mates, payload];
        const ok = await saveTargetList(target, nextList);
        if (ok) setDraft(null);
    };

    const toggleServerEnabled = async (srv: McpServerView) => {
        const mates = matesFor(srv.source);
        const nextList = mates.map((m) => (m.name === srv.name ? { ...m, disabled: !srv.disabled } : m));
        await saveTargetList(srv.source, nextList);
    };

    const deleteServer = async (srv: McpServerView) => {
        const mates = matesFor(srv.source).filter((m) => m.name !== srv.name);
        await saveTargetList(srv.source, mates);
    };

    const restartServer = async (name: string) => {
        setBusyName(name);
        setError(null);
        const reply = await window.workspace.restartMcpServer(name, project?.id).catch(() => undefined);
        if (reply?.status === 'mcpState') setServers(reply.servers);
        setBusyName(null);
    };

    const toggleProjectMcpTrust = async () => {
        if (!project) return;
        const nextTrust = !trustProjectMcp;
        const reply = await window.workspace.setProjectTrust({
            projectId: project.id,
            trustProjectMcp: nextTrust,
        }).catch(() => undefined);
        if (reply?.status === 'ok') {
            onSnapshotChange(reply.snapshot);
            setTrustProjectMcp(nextTrust);
            await refreshServers();
        }
    };

    const tags = useMemo(() => {
        if (!marketplace) return [];
        const counts = new Map<string, number>();
        for (const e of marketplace.entries) {
            for (const tag of e.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
        return [...counts.entries()]
            .sort((a, b) => Number(b[0] === 'iranian') - Number(a[0] === 'iranian') || b[1] - a[1])
            .slice(0, 10)
            .map(([tag]) => tag);
    }, [marketplace]);

    const visibleMarketEntries = useMemo(() => {
        if (!marketplace) return [];
        const q = marketQuery.trim().toLowerCase();
        return marketplace.entries.filter((entry) => {
            if (marketTag !== 'all' && !entry.tags.includes(marketTag)) return false;
            if (!q) return true;
            const hay = [
                entry.name, entry.serverName, entry.description, entry.tagline,
                entry.nameKey && tf(entry.nameKey), entry.descKey && tf(entry.descKey),
                ...entry.tags,
            ].join(' ').toLowerCase();
            return q.split(/\s+/).every((term) => hay.includes(term));
        }).slice(0, 80);
    }, [marketplace, marketQuery, marketTag, language]);

    const openInstallModal = (entry: MarketplaceEntry) => {
        if (!entry.install || hasMarketplaceServer(entry, servers)) return;
        const envValues: Record<string, string> = {};
        if (entry.install.kind === 'stdio') {
            for (const v of entry.install.envVars ?? []) {
                envValues[v.name] = entry.install.env?.[v.name] ?? '';
            }
        }
        setInstallModal({
            entry,
            name: uniqueServerName(entry.serverName, 'global'),
            target: 'global',
            envValues,
            copied: false,
        });
    };

    const confirmInstallModal = async () => {
        if (!installModal || !installModal.entry.install) return;
        const { entry, name, target, envValues } = installModal;
        const install = entry.install;
        if (!install || hasMarketplaceServer(entry, servers)) return;
        const cleanName = uniqueServerName(name.trim() || entry.serverName, target);
        let payload: McpServerPayload;
        if (install.kind === 'remote') {
            payload = { name: cleanName, type: install.type, url: install.url, proxy: 'auto' };
        } else {
            const envObj: Record<string, string> = { ...(install.env ?? {}) };
            for (const [k, v] of Object.entries(envValues)) {
                if (v.trim()) envObj[k] = v.trim();
            }
            payload = {
                name: cleanName,
                type: 'stdio',
                command: install.command,
                args: install.args.length ? install.args : undefined,
                ...(Object.keys(envObj).length ? { env: envObj } : {}),
            };
        }
        const ok = await saveTargetList(target, [...matesFor(target), payload]);
        if (ok) {
            setInstallModal(null);
            setTab('servers');
        }
    };

    const openModalInAdvancedEditor = () => {
        if (!installModal || !installModal.entry.install) return;
        const { entry, name, target, envValues } = installModal;
        const install = entry.install;
        if (!install) return;
        const d = emptyDraft();
        d.name = name;
        d.target = target;
        if (install.kind === 'stdio') {
            d.type = 'stdio';
            d.command = install.command;
            d.argsText = install.args.join('\n');
            const merged = { ...(install.env ?? {}), ...Object.fromEntries(Object.entries(envValues).filter(([, v]) => v.trim())) };
            if (Object.keys(merged).length) d.envText = JSON.stringify(merged, null, 2);
        } else {
            d.type = install.type;
            d.url = install.url;
        }
        setInstallModal(null);
        setDraft(d);
        setTab('servers');
    };

    const detectReadme = async (entry: MarketplaceEntry) => {
        setDetectingId(entry.id);
        const reply = await window.workspace.detectMcpInstall(entry.id).catch(() => undefined);
        setDetectingId(null);
        if (reply?.status === 'mcpMarketplaceDetection' && reply.install) {
            const detected = { ...entry, install: reply.install };
            setMarketplace(current => current && ({
                ...current, entries: current.entries.map(item => item.id === entry.id ? detected : item),
            }));
            openInstallModal(detected);
        }
    };

    const proxyBadgeLabel = (route?: string) => {
        if (route === 'proxy') return labels.mcpProxyForce;
        if (route === 'direct') return labels.mcpProxyDirect;
        if (route === 'fastest') return labels.proxyRouteFastest;
        if (route?.startsWith('node:')) return route.slice(5);
        return labels.mcpProxyAuto;
    };

    const { containerRef: mcpTabsRef, indicatorRef: mcpTabsPillRef } = useSlidingIndicator(
        `${tab}:${servers.length}`,
        '[role="tab"][aria-selected="true"]',
    );

    return (
        <section className="settings-page preferences-page desktop-eco-page">
            <div className="settings-scroll">
                <div className="xratu-centered-tabs-wrap">
                    <div ref={mcpTabsRef} className="desktop-eco-tabs" role="tablist" aria-label={labels.settingsMcp}>
                        <span ref={mcpTabsPillRef} className="xratu-sliding-pill desktop-eco-tab-pill" aria-hidden="true" />
                        <button
                            type="button"
                            role="tab"
                            aria-selected={tab === 'servers'}
                            className={`desktop-eco-tab${tab === 'servers' ? ' active' : ''}`}
                            onClick={() => setTab('servers')}
                        >
                            <Server size={13} aria-hidden="true" />
                            <span>{labels.mcpTabServers}</span>
                            {servers.length > 0 && <span className="desktop-eco-badge" dir="ltr">{servers.length}</span>}
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={tab === 'marketplace'}
                            className={`desktop-eco-tab${tab === 'marketplace' ? ' active' : ''}`}
                            onClick={() => setTab('marketplace')}
                        >
                            <Store size={13} aria-hidden="true" />
                            <span>{labels.mcpTabMarketplace}</span>
                        </button>
                    </div>
                </div>

                {error && <p className="settings-status error" role="alert">{error}</p>}

                <MotionTransitionPanel activeKey={tab} className="desktop-settings-tab-content">
                {tab === 'servers' && (
                    <>
                        {project && (
                            <section className="settings-card preference-section">
                                <div className="xratu-settings-card">
                                    <SettingsRow
                                        title={labels.mcpTrustProjectTitle}
                                        info={labels.mcpTrustProjectHelp}
                                        control={(
                                            <SettingsSwitch
                                                checked={trustProjectMcp}
                                                label={labels.mcpTrustProjectTitle}
                                                onChange={() => void toggleProjectMcpTrust()}
                                            />
                                        )}
                                    />
                                </div>
                            </section>
                        )}

                        {draft ? (
                            <section className="settings-card preference-section desktop-eco-editor">
                                <div className="settings-section-head">
                                    <h3>{draft.originalName ? labels.mcpEditServer : labels.mcpAddServer}</h3>
                                    <button type="button" className="ghost-btn small" aria-label={labels.close} onClick={() => setDraft(null)}>
                                        <X size={14} />
                                    </button>
                                </div>
                                <div className="xratu-settings-card xratu-card-pad desktop-form-stack">
                                    {draftError && <p className="settings-status error" role="alert">{draftError}</p>}
                                    <div className="desktop-eco-grid">
                                        <label className="desktop-field">
                                            <span>{t('mcpServerName')}</span>
                                            <input
                                                type="text"
                                                dir="ltr"
                                                value={draft.name}
                                                placeholder="context7"
                                                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                                            />
                                        </label>
                                        <label className="desktop-field">
                                            <span>{labels.mcpTransportLabel}</span>
                                            <Dropdown
                                                label={labels.mcpTransportLabel}
                                                value={draft.type}
                                                options={[
                                                    { value: 'streamableHttp', label: t('mcpHttp') },
                                                    { value: 'sse', label: t('mcpSse') },
                                                    { value: 'stdio', label: t('mcpStdio') },
                                                ]}
                                                onChange={(val) => setDraft({ ...draft, type: val as ServerDraft['type'] })}
                                            />
                                        </label>
                                    </div>

                                    {!draft.originalName && hasWorkspace && (
                                        <div className="desktop-field">
                                            <span>{labels.scopeLabel}</span>
                                            <Dropdown
                                                label={labels.scopeLabel}
                                                value={draft.target}
                                                options={[
                                                    { value: 'global', label: labels.mcpScopeGlobal },
                                                    { value: 'workspace', label: labels.mcpScopeProject },
                                                ]}
                                                onChange={(val) => setDraft({ ...draft, target: val as 'global' | 'workspace' })}
                                            />
                                        </div>
                                    )}

                                    {draft.type === 'stdio' ? (
                                        <>
                                            <label className="desktop-field">
                                                <span>{labels.mcpCommandLabel}</span>
                                                <input
                                                    type="text"
                                                    dir="ltr"
                                                    value={draft.command}
                                                    placeholder="npx"
                                                    onChange={(e) => setDraft({ ...draft, command: e.target.value })}
                                                />
                                            </label>
                                            <label className="desktop-field">
                                                <span>{labels.mcpArgsLabel}</span>
                                                <textarea
                                                    rows={3}
                                                    dir="ltr"
                                                    value={draft.argsText}
                                                    placeholder={'-y\n@modelcontextprotocol/server-memory'}
                                                    onChange={(e) => setDraft({ ...draft, argsText: e.target.value })}
                                                />
                                            </label>
                                            <label className="desktop-field">
                                                <span>{labels.mcpEnvLabel}</span>
                                                <textarea
                                                    rows={3}
                                                    dir="ltr"
                                                    value={draft.envText}
                                                    placeholder='{"API_KEY": "..."}'
                                                    onChange={(e) => setDraft({ ...draft, envText: e.target.value })}
                                                />
                                            </label>
                                        </>
                                    ) : (
                                        <>
                                            <label className="desktop-field">
                                                <span>{labels.mcpUrlLabel}</span>
                                                <input
                                                    type="url"
                                                    dir="ltr"
                                                    value={draft.url}
                                                    placeholder="https://mcp.example.com/mcp"
                                                    onChange={(e) => setDraft({ ...draft, url: e.target.value })}
                                                />
                                            </label>
                                            <div className="desktop-field">
                                                <span>{labels.mcpProxyRouteLabel}</span>
                                                <Dropdown
                                                    label={labels.mcpProxyRouteLabel}
                                                    value={draft.proxy}
                                                    options={[
                                                        { value: 'auto', label: labels.mcpProxyAuto },
                                                        { value: 'proxy', label: labels.mcpProxyForce },
                                                        { value: 'direct', label: labels.mcpProxyDirect },
                                                    ]}
                                                    onChange={(val) => setDraft({ ...draft, proxy: val as ServerDraft['proxy'] })}
                                                />
                                            </div>
                                            <label className="desktop-field">
                                                <span>{labels.mcpHeadersLabel}</span>
                                                <textarea
                                                    rows={3}
                                                    dir="ltr"
                                                    value={draft.headersText}
                                                    placeholder='{"Authorization": "Bearer ..."}'
                                                    onChange={(e) => setDraft({ ...draft, headersText: e.target.value })}
                                                />
                                            </label>
                                        </>
                                    )}

                                    <div className="desktop-eco-grid">
                                        <label className="desktop-field">
                                            <span>{labels.mcpAutoApproveLabel}</span>
                                            <textarea
                                                rows={2}
                                                dir="ltr"
                                                value={draft.autoApproveText}
                                                placeholder="search_docs"
                                                onChange={(e) => setDraft({ ...draft, autoApproveText: e.target.value })}
                                            />
                                        </label>
                                        <label className="desktop-field">
                                            <span>{labels.mcpTimeoutLabel}</span>
                                            <input
                                                type="number"
                                                dir="ltr"
                                                min={0}
                                                max={300000}
                                                value={draft.timeoutText}
                                                placeholder="30000"
                                                onChange={(e) => setDraft({ ...draft, timeoutText: e.target.value })}
                                            />
                                        </label>
                                    </div>

                                    <div className="desktop-eco-actions">
                                        <button type="button" className="settings-ghost-action" onClick={() => setDraft(null)}>
                                            {labels.cancel}
                                        </button>
                                        <button type="button" className="settings-primary-action" onClick={() => void commitDraft()}>
                                            <Check size={14} aria-hidden="true" />
                                            <span>{labels.mcpSaveServer}</span>
                                        </button>
                                    </div>
                                </div>
                            </section>
                        ) : (
                            <section className="settings-card preference-section">
                                <div className="settings-section-head">
                                    <h3>{labels.mcpTabServers}</h3>
                                    <div className="desktop-eco-head-actions">
                                        <button
                                            type="button"
                                            className="ghost-btn small xratu-refresh-btn"
                                            disabled={refreshing}
                                            aria-label={labels.refresh}
                                            title={labels.refresh}
                                            onClick={() => void refreshServers({ connect: true })}
                                        >
                                            <RefreshCw size={13} className={refreshing ? 'spinning' : undefined} aria-hidden="true" />
                                        </button>
                                        <button type="button" className="settings-primary-action" hidden={servers.length === 0} onClick={() => setDraft(emptyDraft())}>
                                            <Plus size={13} aria-hidden="true" />
                                            <span>{labels.mcpAddServer}</span>
                                        </button>
                                    </div>
                                </div>
                                <div className="xratu-settings-card">
                                    {loading ? (
                                        <p className="desktop-settings-status xratu-card-pad">{labels.loading}</p>
                                    ) : servers.length === 0 ? (
                                        <SettingsEmptyState title={labels.mcpNoServers} action={labels.mcpAddServer}
                                            onAction={() => setDraft(emptyDraft())} />
                                    ) : (
                                        <ul className="xratu-card-list">
                                            {servers.map((srv) => (
                                                <li key={`${srv.source}:${srv.name}`} className="xratu-settings-row">
                                                    <div className="xratu-settings-row-main">
                                                        <div className="desktop-eco-row-head">
                                                            <strong dir="ltr">{srv.name}</strong>
                                                            <span className={`desktop-eco-status is-${srv.state}`}>
                                                                {srv.state === 'connected'
                                                                    ? `${t('mcpStatusConnected')}${srv.toolCount != null ? ` (${srv.toolCount} ${labels.mcpToolsCount})` : ''}`
                                                                    : srv.state === 'error'
                                                                        ? t('mcpStatusError')
                                                                        : srv.state === 'disabled'
                                                                            ? t('mcpStatusDisabled')
                                                                            : t('mcpStatusUnconfigured')}
                                                            </span>
                                                            <span className="desktop-eco-pill">{srv.source === 'workspace' ? labels.mcpScopeProject : labels.mcpScopeGlobal}</span>
                                                            <span className="desktop-eco-pill" dir="ltr">{srv.type ?? (srv.url ? 'streamableHttp' : 'stdio')}</span>
                                                            {srv.type !== 'stdio' && (
                                                                <span className="desktop-eco-pill">
                                                                    <Globe size={11} aria-hidden="true" />
                                                                    {proxyBadgeLabel(srv.proxy)}
                                                                </span>
                                                            )}
                                                        </div>
                                                        <code className="desktop-eco-endpoint" dir="ltr">
                                                            {srv.url || [srv.command, ...(srv.args ?? [])].filter(Boolean).join(' ')}
                                                        </code>
                                                        {srv.lastError && (
                                                            <p className="desktop-eco-err" dir="auto">
                                                                <TriangleAlert size={12} aria-hidden="true" />
                                                                <span>{srv.lastError}</span>
                                                            </p>
                                                        )}
                                                        {!!srv.tools?.length && (
                                                            <div className="desktop-eco-tool-chips" dir="ltr">
                                                                {srv.tools.slice(0, 12).map((toolName) => (
                                                                    <span key={toolName} className="desktop-eco-tool-chip">{toolName}</span>
                                                                ))}
                                                                {srv.tools.length > 12 && <span className="desktop-eco-tool-chip">+{srv.tools.length - 12}</span>}
                                                            </div>
                                                        )}
                                                    </div>
                                                    <div className="xratu-settings-row-control">
                                                        <button
                                                            type="button"
                                                            className="ghost-btn small"
                                                            disabled={busyName === srv.name || srv.disabled}
                                                            onClick={() => void restartServer(srv.name)}
                                                            aria-label={labels.mcpRestart}
                                                            title={labels.mcpRestart}
                                                        >
                                                            <RefreshCw size={13} className={busyName === srv.name ? 'spinning' : undefined} aria-hidden="true" />
                                                        </button>
                                                        <button
                                                            type="button"
                                                            className="ghost-btn small"
                                                            aria-label={labels.mcpEditServer}
                                                            title={labels.mcpEditServer}
                                                            onClick={() => setDraft(draftFromView(srv))}
                                                        >
                                                            <Pencil size={13} />
                                                        </button>
                                                        <button
                                                            type="button"
                                                            className="ghost-btn small"
                                                            aria-label={labels.deleteConnection}
                                                            title={labels.deleteConnection}
                                                            onClick={() => void deleteServer(srv)}
                                                        >
                                                            <Trash2 size={13} />
                                                        </button>
                                                        <SettingsSwitch
                                                            checked={!srv.disabled}
                                                            label={srv.name}
                                                            onChange={() => void toggleServerEnabled(srv)}
                                                        />
                                                    </div>
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                                </div>
                            </section>
                        )}
                    </>
                )}

                {tab === 'marketplace' && (
                    <section className="settings-card preference-section">
                        <div className="settings-section-head">
                            <div className="xratu-market-search-bar">
                                <div className="preference-search">
                                    <Search size={13} aria-hidden="true" />
                                    <input
                                        type="search"
                                        dir="auto"
                                        value={marketQuery}
                                        placeholder={labels.mcpMarketSearch}
                                        aria-label={labels.mcpMarketSearch}
                                        onChange={(e) => setMarketQuery(e.target.value)}
                                    />
                                    {marketQuery && (
                                        <button type="button" className="ghost-btn small" aria-label={labels.clearSearch} onClick={() => setMarketQuery('')}>
                                            <X size={12} />
                                        </button>
                                    )}
                                </div>
                            </div>
                            <div className="desktop-eco-head-actions">
                                {marketplace && (
                                    <span className="desktop-eco-pill">
                                        {marketplace.status === 'live'
                                            ? labels.mcpMarketLive
                                            : marketplace.status === 'cached'
                                                ? labels.mcpMarketCached
                                                : labels.mcpMarketOffline}
                                    </span>
                                )}
                                <button
                                    type="button"
                                    className="ghost-btn small xratu-refresh-btn"
                                    disabled={marketLoading}
                                    aria-label={labels.refresh}
                                    title={labels.refresh}
                                    onClick={() => void loadMarket(true)}
                                >
                                    <RefreshCw size={13} className={marketLoading ? 'spinning' : undefined} aria-hidden="true" />
                                </button>
                            </div>
                        </div>

                        {tags.length > 0 && (
                            <div className="desktop-eco-tag-bar">
                                <button
                                    type="button"
                                    className={`desktop-eco-chip${marketTag === 'all' ? ' active' : ''}`}
                                    onClick={() => setMarketTag('all')}
                                >
                                    {labels.mcpMarketAllTags}
                                </button>
                                {tags.map((tag) => (
                                    <button
                                        key={tag}
                                        type="button"
                                        className={`desktop-eco-chip${marketTag === tag ? ' active' : ''}`}
                                        onClick={() => setMarketTag(marketTag === tag ? 'all' : tag)}
                                    >
                                        {marketplace?.tagLabels[tag] ?? tOrRaw(tag === 'iranian' ? 'mcpTagIranian' : tag)}
                                    </button>
                                ))}
                            </div>
                        )}

                        {marketLoading && !marketplace ? (
                            <p className="desktop-settings-status" role="status">{labels.loading}</p>
                        ) : visibleMarketEntries.length === 0 ? (
                            <div className="xratu-settings-card">
                                <SettingsEmptyState
                                    title={labels.paletteNoResults}
                                    action={marketQuery || marketTag !== 'all' ? labels.clearSearch : labels.refresh}
                                    onAction={() => {
                                        if (marketQuery || marketTag !== 'all') { setMarketQuery(''); setMarketTag('all'); }
                                        else void loadMarket(true);
                                    }}
                                />
                            </div>
                        ) : (
                            <div className="xratu-market-grid">
                                {visibleMarketEntries.map((entry) => {
                                    const displayTitle = entry.nameKey ? tf(entry.nameKey) : entry.name;
                                    const displayDesc = entry.tagline || (entry.descKey ? tf(entry.descKey) : entry.description);
                                    const isCurated = entry.source === 'curated';
                                    return (
                                        <article key={entry.id} className="xratu-market-card">
                                            <div className="xratu-market-card-top">
                                                <strong className="xratu-market-card-title" dir="auto">{displayTitle}</strong>
                                                {hasMarketplaceServer(entry, servers) ? (
                                                    <span className="desktop-eco-pill is-accent">
                                                        <Check size={12} aria-hidden="true" />
                                                        {labels.mcpMarketAdded}
                                                    </span>
                                                ) : entry.install ? (
                                                    <button
                                                        type="button"
                                                        className="settings-ghost-action xratu-market-add-btn"
                                                        onClick={() => openInstallModal(entry)}
                                                    >
                                                        <Plus size={12} aria-hidden="true" />
                                                        <span>{labels.mcpMarketInstall}</span>
                                                    </button>
                                                ) : (
                                                    <button
                                                        type="button"
                                                        className="settings-ghost-action xratu-market-add-btn"
                                                        disabled={detectingId === entry.id}
                                                        onClick={() => void detectReadme(entry)}
                                                    >
                                                        {detectingId === entry.id ? labels.mcpMarketDetecting : labels.mcpMarketDetect}
                                                    </button>
                                                )}
                                            </div>
                                            {displayDesc && (
                                                <p className="xratu-market-card-desc" dir="auto">{displayDesc}</p>
                                            )}
                                            <div className="xratu-market-card-tags">
                                                <span className={`xratu-tag-pill${isCurated ? ' is-curated' : ''}`}>
                                                    {labels[isCurated ? 'mcpCuratedBadge' : entry.source === 'official' ? 'mcpOfficialBadge' : 'mcpRemoteBadge']}
                                                </span>
                                                {entry.requiresApiKey && (
                                                    <span className="xratu-tag-pill is-apikey">
                                                        <KeyRound size={10} aria-hidden="true" />
                                                        <span>{labels.mcpApiKeyBadge}</span>
                                                    </span>
                                                )}
                                            </div>
                                        </article>
                                    );
                                })}
                            </div>
                        )}
                    </section>
                )}
                </MotionTransitionPanel>
            </div>

            {/* Centered Marketplace Detail & Install Code Popup */}
            <AnimatePresence>
            {installModal && (
                <SidePanel
                    key="mcp-install-modal"
                    label={labels.mcpModalDetailsTitle}
                    className="connection-drawer compact-dialog xratu-mcp-install-modal"
                    onClose={() => setInstallModal(null)}
                >
                    <div className="desktop-utility-modal-shell">
                        <header className="desktop-utility-modal-head">
                            <div className="xratu-mcp-modal-title-group">
                                <h2 dir="auto">{installModal.entry.nameKey ? tf(installModal.entry.nameKey) : installModal.entry.name}</h2>
                                <span className={`xratu-tag-pill${installModal.entry.source === 'curated' ? ' is-curated' : ''}`}>
                                    {labels[installModal.entry.source === 'curated' ? 'mcpCuratedBadge' :
                                        installModal.entry.source === 'official' ? 'mcpOfficialBadge' : 'mcpRemoteBadge']}
                                </span>
                                {installModal.entry.requiresApiKey && (
                                    <span className="xratu-tag-pill is-apikey">
                                        <KeyRound size={10} aria-hidden="true" />
                                        <span>{labels.mcpApiKeyBadge}</span>
                                    </span>
                                )}
                            </div>
                            <button type="button" className="ghost-btn small" aria-label={labels.close} onClick={() => setInstallModal(null)}>
                                <X size={16} />
                            </button>
                        </header>
                        <div className="xratu-mcp-modal-body">
                            <p className="xratu-mcp-modal-desc" dir="auto">
                                {installModal.entry.descKey ? tf(installModal.entry.descKey) : installModal.entry.description}
                            </p>

                            <div className="desktop-eco-grid">
                                <label className="desktop-field">
                                    <span>{t('mcpServerName')}</span>
                                    <input
                                        type="text"
                                        dir="ltr"
                                        value={installModal.name}
                                        onChange={(e) => setInstallModal({ ...installModal, name: e.target.value })}
                                    />
                                </label>
                                {hasWorkspace && (
                                    <div className="desktop-field">
                                        <span>{labels.scopeLabel}</span>
                                        <Dropdown
                                            label={labels.scopeLabel}
                                            value={installModal.target}
                                            options={[
                                                { value: 'global', label: labels.mcpScopeGlobal },
                                                { value: 'workspace', label: labels.mcpScopeProject },
                                            ]}
                                            onChange={(val) => setInstallModal({ ...installModal, target: val as 'global' | 'workspace' })}
                                        />
                                    </div>
                                )}
                            </div>

                            {installModal.entry.install?.kind === 'stdio' && (installModal.entry.install.envVars?.length ?? 0) > 0 && (
                                <div className="xratu-mcp-modal-env">
                                    <p className="xratu-settings-row-desc">{labels.mcpModalEnvHint}</p>
                                    {installModal.entry.install.envVars!.map((v) => (
                                        <label key={v.name} className="desktop-field">
                                            <span dir="ltr">{v.name}{v.required ? ' *' : ''}</span>
                                            <input
                                                type={v.secret ? 'password' : 'text'}
                                                dir="ltr"
                                                placeholder={v.description || v.name}
                                                value={installModal.envValues[v.name] ?? ''}
                                                onChange={(e) => setInstallModal({
                                                    ...installModal,
                                                    envValues: { ...installModal.envValues, [v.name]: e.target.value },
                                                })}
                                            />
                                        </label>
                                    ))}
                                </div>
                            )}

                            <div className="xratu-mcp-code-block">
                                <div className="xratu-mcp-code-head">
                                    <span>{labels.mcpModalInstallCode}</span>
                                    <button
                                        type="button"
                                        className="ghost-btn small"
                                        onClick={() => {
                                            const snippet = buildInstallSnippet(installModal.entry, installModal.name, installModal.envValues);
                                            void window.workspace.copyToClipboard(snippet).then((ok) => {
                                                if (!ok) return;
                                                setInstallModal((cur) => (cur ? { ...cur, copied: true } : null));
                                                window.setTimeout(() => {
                                                    setInstallModal((cur) => (cur ? { ...cur, copied: false } : null));
                                                }, 1400);
                                            });
                                        }}
                                    >
                                        {installModal.copied ? <Check size={12} /> : <Copy size={12} />}
                                        <span>{installModal.copied ? labels.copied : labels.mcpModalCopyCode}</span>
                                    </button>
                                </div>
                                <pre dir="ltr">
                                    <code>{buildInstallSnippet(installModal.entry, installModal.name, installModal.envValues)}</code>
                                </pre>
                            </div>

                            <footer className="xratu-mcp-modal-foot">
                                <button type="button" className="settings-ghost-action" onClick={openModalInAdvancedEditor}>
                                    <Pencil size={12} aria-hidden="true" />
                                    <span>{labels.mcpModalAdvancedConfig}</span>
                                </button>
                                <div className="desktop-eco-actions">
                                    <button type="button" className="settings-ghost-action" onClick={() => setInstallModal(null)}>
                                        {labels.cancel}
                                    </button>
                                    <button type="button" className="settings-primary-action" onClick={() => void confirmInstallModal()}>
                                        <Download size={13} aria-hidden="true" />
                                        <span>{labels.mcpMarketConfirmAdd}</span>
                                    </button>
                                </div>
                            </footer>
                        </div>
                    </div>
                </SidePanel>
            )}
            </AnimatePresence>
        </section>
    );
}
