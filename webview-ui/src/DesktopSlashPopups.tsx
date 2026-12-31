/**
 * Rich interactive popups launched by frontier slash commands:
 * - `/context` (`/کانتکست`) - Visual context window breakdown & focused compaction
 * - `/status` (`/وضعیت`) - Live session & execution state overview
 * - `/doctor` (`/تشخیص`) - Environment, model, proxy, Git, CLI, and MCP health check
 * - `/help` (`/راهنما`) - Searchable bilingual English + Persian command directory
 */

import {
    Activity,
    AlertTriangle,
    CheckCircle2,
    Cpu,
    Gauge,
    HelpCircle,
    Minimize2,
    RefreshCw,
    Search,
    Shield,
    Stethoscope,
    Terminal,
    XCircle,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Locale, ProjectedProject, Snapshot } from '../../desktop/shared/contracts';
import { applyProxyModeRouteFallback, type BuiltInProxyStatus } from '../../desktop/shared/network';
import type { DesktopEngineId } from '../../desktop/shared/orchestration-contracts';
import type { ThreadSnapshot, TurnMode } from '../../desktop/shared/thread-contracts';
import { strings } from '../../desktop/shared/strings';
import { DesktopDetailPopup } from './DesktopDetailPopup';
import type { DesktopGitState } from './DesktopWorkspaceCard';
import type { DesktopSettingsSection } from './DesktopSettingsModal';
import {
    filterSlashCommands,
    type SlashCommandCategory,
    type SlashCommandItem,
} from './slashCommands';

export type SlashPopupKind = 'context' | 'status' | 'doctor' | 'help';

function fmtTok(n: number): string {
    if (n < 1000) return String(Math.max(0, Math.round(n)));
    if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
    return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
}

// ---------------------------------------------------------------------------
// 1. /context (/کانتکست)
// ---------------------------------------------------------------------------

export function SlashContextPopup({
    open,
    language,
    project,
    thread,
    modelLabel,
    engineId,
    contextWindow,
    canCompact,
    onCompact,
    onClose,
}: {
    open: boolean;
    language: Locale;
    project: ProjectedProject;
    thread?: ThreadSnapshot;
    modelLabel: string;
    engineId: DesktopEngineId;
    contextWindow: number;
    canCompact: boolean;
    onCompact: (focus?: string) => void;
    onClose: () => void;
}) {
    const labels = strings[language];
    const [focus, setFocus] = useState('');
    const [meta, setMeta] = useState<{
        rulesCount: number;
        rulesChars: number;
        skillsCount: number;
        mcpConnected: number;
        mcpTools: number;
    }>({ rulesCount: 0, rulesChars: 0, skillsCount: 0, mcpConnected: 0, mcpTools: 0 });

    useEffect(() => {
        if (!open) return;
        let alive = true;
        void Promise.all([
            window.workspace.getInstructions(project.id).catch(() => undefined),
            window.workspace.listSkills(project.id).catch(() => undefined),
            window.workspace.listMcpState(project.id).catch(() => undefined),
        ]).then(([rm, sk, mcp]) => {
            if (!alive) return;
            const rules = rm?.status === 'instructionsState' ? rm.rules : [];
            const globalInstr = rm?.status === 'instructionsState' ? rm.globalInstructions.trim() : '';
            const enabledSkills = sk?.status === 'skillsState'
                ? sk.skills.filter((s) => s.enabled && !s.error && !s.shadowed)
                : [];
            const servers = mcp?.status === 'mcpState' ? mcp.servers : [];
            const connected = servers.filter((s) => s.state === 'connected');
            setMeta({
                rulesCount: rules.length + (globalInstr ? 1 : 0),
                rulesChars: rules.reduce((sum, r) => sum + r.chars, 0) + globalInstr.length,
                skillsCount: enabledSkills.length,
                mcpConnected: connected.length,
                mcpTools: connected.reduce((sum, s) => sum + (s.toolCount ?? 0), 0),
            });
        });
        return () => { alive = false; };
    }, [open, project.id]);

    const windowLimit = Math.max(4096, contextWindow || 131_072);
    const usage = thread?.run?.usage ?? thread?.usage;
    const systemTokens = Math.round(1_800 + meta.rulesChars / 3.5);
    const toolTokens = Math.round(2_400 + meta.skillsCount * 55 + meta.mcpTools * 140);
    const observedTotal = usage ? (usage.inputTokens + usage.outputTokens) : 0;
    const estimatedMsgs = useMemo(() => {
        if (!thread) return 0;
        const chars = thread.messages.reduce((sum, m) => sum + m.content.length + (m.steps?.reduce((s, st) => s + st.text.length + (st.result?.length ?? 0), 0) ?? 0), 0);
        return Math.round(chars / 3.5);
    }, [thread]);
    const historyTokens = Math.max(
        estimatedMsgs,
        observedTotal > 0 ? observedTotal - systemTokens - toolTokens : 0,
    );
    const totalUsed = Math.min(windowLimit, systemTokens + toolTokens + historyTokens);
    const freeTokens = Math.max(0, windowLimit - totalUsed);
    const cachedTokens = usage?.cachedTokens ?? 0;
    const pct = Math.min(100, Math.round((totalUsed / windowLimit) * 100));

    const segments = [
        { key: 'sys', label: labels.slashContextSystem, tokens: systemTokens, cls: 'seg-system' },
        { key: 'tools', label: labels.slashContextTools, tokens: toolTokens, cls: 'seg-tools' },
        { key: 'hist', label: labels.slashContextHistory, tokens: historyTokens, cls: 'seg-history' },
        { key: 'free', label: labels.slashContextFree, tokens: freeTokens, cls: 'seg-free' },
    ];

    return (
        <DesktopDetailPopup
            open={open}
            className="is-auto-height"
            title={labels.slashContextTitle}
            subtitle={`${modelLabel} · ${engineId} · ${fmtTok(totalUsed)} / ${fmtTok(windowLimit)} (${pct}%)`}
            icon={<Gauge size={15} />}
            language={language}
            onClose={onClose}
        >
            <div className="desktop-slash-card">
                <div className="desktop-context-bar" role="img" aria-label={`${pct}%`}>
                    {segments.map((seg) => {
                        const width = (seg.tokens / windowLimit) * 100;
                        if (width <= 0.2) return null;
                        return (
                            <span
                                key={seg.key}
                                className={`desktop-context-seg ${seg.cls}`}
                                style={{ width: `${width}%` }}
                                title={`${seg.label}: ${fmtTok(seg.tokens)}`}
                            />
                        );
                    })}
                </div>
                <div className="desktop-context-legend">
                    {segments.map((seg) => (
                        <div key={seg.key} className="desktop-context-row">
                            <span className={`desktop-context-dot ${seg.cls}`} aria-hidden="true" />
                            <span className="desktop-context-label">{seg.label}</span>
                            <span className="desktop-context-val" dir="ltr">
                                {fmtTok(seg.tokens)} ({Math.round((seg.tokens / windowLimit) * 100)}%)
                            </span>
                        </div>
                    ))}
                    {cachedTokens > 0 && (
                        <div className="desktop-context-row">
                            <span className="desktop-context-dot seg-cached" aria-hidden="true" />
                            <span className="desktop-context-label">{labels.slashContextCached}</span>
                            <span className="desktop-context-val" dir="ltr">{fmtTok(cachedTokens)}</span>
                        </div>
                    )}
                </div>

                <div className="desktop-slash-stat-grid">
                    <div className="desktop-slash-stat">
                        <span>{labels.slashContextRulesLoaded}</span>
                        <strong dir="ltr">{meta.rulesCount}</strong>
                    </div>
                    <div className="desktop-slash-stat">
                        <span>{labels.slashContextSkillsEnabled}</span>
                        <strong dir="ltr">{meta.skillsCount}</strong>
                    </div>
                    <div className="desktop-slash-stat">
                        <span>{labels.slashContextMcpConnected}</span>
                        <strong dir="ltr">{meta.mcpConnected} ({meta.mcpTools})</strong>
                    </div>
                </div>

                {canCompact && (
                    <div className="desktop-slash-compact-row">
                        <input
                            type="text"
                            dir="auto"
                            value={focus}
                            onChange={(e) => setFocus(e.target.value)}
                            placeholder={labels.slashContextCompactFocusPlaceholder}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                    onCompact(focus.trim() || undefined);
                                    onClose();
                                }
                            }}
                        />
                        <button
                            type="button"
                            className="settings-primary-action"
                            onClick={() => {
                                onCompact(focus.trim() || undefined);
                                onClose();
                            }}
                        >
                            <Minimize2 size={13} />
                            <span>{labels.slashContextCompactNow}</span>
                        </button>
                    </div>
                )}
            </div>
        </DesktopDetailPopup>
    );
}

// ---------------------------------------------------------------------------
// 2. /status (/وضعیت)
// ---------------------------------------------------------------------------

export function SlashStatusPopup({
    open,
    language,
    project,
    thread,
    engineId,
    modelLabel,
    providerLabel,
    mode,
    thinkingLevel,
    gitState,
    proxyStatus,
    offline,
    onRevokeGrant,
    onClose,
}: {
    open: boolean;
    language: Locale;
    project: ProjectedProject;
    thread?: ThreadSnapshot;
    engineId: DesktopEngineId;
    modelLabel: string;
    providerLabel: string;
    mode: TurnMode;
    thinkingLevel: string | null;
    gitState?: DesktopGitState;
    proxyStatus?: BuiltInProxyStatus | null;
    offline: boolean;
    onRevokeGrant: (kind?: string) => void;
    onClose: () => void;
}) {
    const labels = strings[language];
    const modeLabel = mode === 'plan'
        ? labels.modePlan
        : mode === 'ask'
            ? labels.modeAsk
            : mode === 'auto-edit'
                ? labels.modeAutoEdit
                : labels.modeFull;
    const usage = thread?.run?.usage ?? thread?.usage;
    const totalTokens = usage ? usage.inputTokens + usage.outputTokens : 0;
    const grants = thread?.sessionGrants ?? [];
    const effectiveThreadRoute = applyProxyModeRouteFallback(thread?.proxyRoute ?? 'inherit', proxyStatus?.mode);
    const routeLabel = offline
        ? labels.networkOfflineTitle
        : effectiveThreadRoute !== 'inherit'
            ? effectiveThreadRoute
            : proxyStatus?.mode === 'builtin'
                ? `${labels.proxyRouteBuiltInLabel} (${proxyStatus.coreState})`
                : proxyStatus?.mode === 'off'
                    ? labels.proxyRouteDirect
                    : (proxyStatus?.mode ?? 'auto');

    const rows = [
        { label: labels.slashStatusEngine, value: engineId, ltr: true },
        { label: labels.slashStatusModel, value: modelLabel || '-', ltr: true },
        { label: labels.slashStatusProvider, value: providerLabel || '-', ltr: false },
        { label: labels.slashStatusMode, value: modeLabel, ltr: false },
        { label: labels.slashStatusEffort, value: thinkingLevel || (language === 'fa' ? 'پیشفرض' : 'Default'), ltr: !thinkingLevel ? false : true },
        {
            label: labels.slashStatusBranch,
            value: gitState?.summary.isRepo
                ? `${gitState.worktreeBranch || gitState.summary.branch}${gitState.isWorktree ? ' (worktree)' : ''}`
                : project.path,
            ltr: true,
        },
        { label: labels.slashStatusProxy, value: routeLabel, ltr: false },
        { label: labels.slashStatusMessages, value: String(thread?.messages.length ?? 0), ltr: true },
        { label: labels.slashStatusTokens, value: totalTokens > 0 ? fmtTok(totalTokens) : '0', ltr: true },
    ];

    return (
        <DesktopDetailPopup
            open={open}
            className="is-auto-height"
            title={labels.slashStatusTitle}
            subtitle={thread?.title || project.name}
            icon={<Activity size={15} />}
            language={language}
            onClose={onClose}
        >
            <div className="desktop-slash-card">
                <dl className="desktop-slash-kv">
                    {rows.map((row) => (
                        <div key={row.label} className="desktop-slash-kv-row">
                            <dt>{row.label}</dt>
                            <dd dir={row.ltr ? 'ltr' : 'auto'}>{row.value}</dd>
                        </div>
                    ))}
                </dl>
                {grants.length > 0 && (
                    <div className="desktop-slash-grants">
                        <div className="desktop-slash-grants-head">
                            <Shield size={13} aria-hidden="true" />
                            <span>{labels.slashStatusGrants} ({grants.length})</span>
                            <button
                                type="button"
                                className="settings-ghost-action"
                                onClick={() => onRevokeGrant()}
                            >
                                {labels.clearSessionGrants}
                            </button>
                        </div>
                        <div className="desktop-slash-grant-chips">
                            {grants.map((g) => (
                                <button
                                    key={g}
                                    type="button"
                                    className="desktop-pill"
                                    dir="ltr"
                                    title={labels.revokeGrant}
                                    onClick={() => onRevokeGrant(g)}
                                >
                                    {g} ×
                                </button>
                            ))}
                        </div>
                    </div>
                )}
            </div>
        </DesktopDetailPopup>
    );
}

// ---------------------------------------------------------------------------
// 3. /doctor (/تشخیص)
// ---------------------------------------------------------------------------

interface DoctorCheckRow {
    id: string;
    title: string;
    status: 'ok' | 'warn' | 'error';
    detail: string;
    actionLabel?: string;
    onAction?: () => void;
}

export function SlashDoctorPopup({
    open,
    language,
    project,
    snapshot,
    gitState,
    proxyStatus,
    onOpenSettings,
    onClose,
}: {
    open: boolean;
    language: Locale;
    project: ProjectedProject;
    snapshot?: Snapshot;
    gitState?: DesktopGitState;
    proxyStatus?: BuiltInProxyStatus | null;
    onOpenSettings: (section: DesktopSettingsSection) => void;
    onClose: () => void;
}) {
    const labels = strings[language];
    const [loading, setLoading] = useState(false);
    const [checks, setChecks] = useState<DoctorCheckRow[]>([]);
    const [nonce, setNonce] = useState(0);

    useEffect(() => {
        if (!open) return;
        let alive = true;
        setLoading(true);
        void Promise.all([
            window.workspace.detectCliEngines().catch(() => undefined),
            window.workspace.listMcpState(project.id).catch(() => undefined),
            window.workspace.listSkills(project.id).catch(() => undefined),
            window.workspace.listHooks(project.id).catch(() => undefined),
            window.workspace.getNetworkState().catch(() => undefined),
        ]).then(([cliRes, mcpRes, skillsRes, hooksRes, netRes]) => {
            if (!alive) return;
            const rows: DoctorCheckRow[] = [];

            // 1. Model connections
            const conns = snapshot?.connections ?? [];
            const activeConn = conns.find((c) => c.id === snapshot?.activeConnectionId) ?? conns[0];
            rows.push({
                id: 'models',
                title: labels.slashDoctorModelCheck,
                status: activeConn ? 'ok' : 'warn',
                detail: activeConn
                    ? `${activeConn.label} · ${activeConn.model} (${conns.length})`
                    : (language === 'fa' ? 'هنوز هیچ اتصالی برای مدل ها تنظیم نکردی.' : 'No saved model connection configured yet.'),
                actionLabel: labels.settingsModels,
                onAction: () => { onClose(); onOpenSettings('models'); },
            });

            // 2. Network & proxy
            const offline = Boolean(snapshot?.network?.offline);
            const netMode = netRes?.status === 'networkState' ? netRes.state.config.proxyMode : (proxyStatus?.mode ?? 'auto');
            rows.push({
                id: 'network',
                title: labels.slashDoctorNetworkCheck,
                status: offline ? 'warn' : 'ok',
                detail: offline
                    ? labels.networkOfflineBanner
                    : (proxyStatus?.mode === 'builtin'
                        ? `${labels.proxyRouteBuiltInLabel} · ${proxyStatus.coreState} · ${proxyStatus.nodes.length} ${proxyStatus.nodes.length === 1 ? labels.proxySubNodeSingular : labels.proxySubNodesCount}`
                        : `Mode: ${netMode}`),
                actionLabel: labels.networkSettingsAction,
                onAction: () => { onClose(); onOpenSettings('network'); },
            });

            // 3. Git repository
            rows.push({
                id: 'git',
                title: labels.slashDoctorGitCheck,
                status: gitState?.summary.isRepo ? 'ok' : 'warn',
                detail: gitState?.summary.isRepo
                    ? `${gitState.worktreeBranch || gitState.summary.branch} · ${gitState.files.length} changed`
                    : (language === 'fa' ? 'این پوشه مخزن گیت نیست (عملکردهای بدون گیت فعالند).' : 'Not a Git repository (non-Git workspace tools still work).'),
            });

            // 4. Official CLI engines
            const engines = cliRes?.status === 'cliEngines' ? cliRes.engines : [];
            const foundCli = engines.filter((e) => e.available);
            rows.push({
                id: 'cli',
                title: labels.slashDoctorCliCheck,
                status: foundCli.length > 0 ? 'ok' : 'warn',
                detail: foundCli.length > 0
                    ? foundCli.map((e) => `${e.label}${e.version ? ` (${e.version.split(' ')[0]})` : ''}`).join(' · ')
                    : (language === 'fa' ? 'موتور CLI جدا پیدا نشد. موتور داخلی خراتو آماده کاره.' : 'No external CLI detected - Xratu Native Engine is ready.'),
                actionLabel: labels.settingsEngines,
                onAction: () => { onClose(); onOpenSettings('engines'); },
            });

            // 5. MCP servers
            const servers = mcpRes?.status === 'mcpState' ? mcpRes.servers : [];
            const errored = servers.filter((s) => s.state === 'error');
            const connected = servers.filter((s) => s.state === 'connected');
            rows.push({
                id: 'mcp',
                title: labels.slashDoctorMcpCheck,
                status: errored.length > 0 ? 'error' : 'ok',
                detail: servers.length === 0
                    ? (language === 'fa' ? 'هنوز سرور MCP اضافه نکردی.' : 'No MCP servers configured.')
                    : `${connected.length}/${servers.length} connected${errored.length > 0 ? ` · ${errored.length} error` : ''}`,
                actionLabel: labels.settingsMcp,
                onAction: () => { onClose(); onOpenSettings('mcp'); },
            });

            // 6. Skills & Hooks
            const skills = skillsRes?.status === 'skillsState'
                ? skillsRes.skills.filter((s) => s.enabled && !s.error && !s.shadowed)
                : [];
            const hooks = hooksRes?.status === 'hooksState'
                ? hooksRes.globalHooks.length + hooksRes.projectHooks.length
                : 0;
            rows.push({
                id: 'ecosystem',
                title: labels.slashDoctorEcosystemCheck,
                status: 'ok',
                detail: language === 'fa'
                    ? `${skills.length} مهارت فعال · ${hooks} هوک ثبت شده`
                    : `${skills.length} enabled skills · ${hooks} lifecycle hooks`,
                actionLabel: labels.settingsEcosystem,
                onAction: () => { onClose(); onOpenSettings('ecosystem'); },
            });

            setChecks(rows);
            setLoading(false);
        });
        return () => { alive = false; };
    }, [open, nonce, project.id, snapshot, gitState, proxyStatus, labels, language, onClose, onOpenSettings]);

    return (
        <DesktopDetailPopup
            open={open}
            className="is-auto-height"
            title={labels.slashDoctorTitle}
            subtitle={labels.slashDoctorSubtitle}
            icon={<Stethoscope size={15} />}
            headerActions={(
                <button
                    type="button"
                    className="settings-ghost-action"
                    disabled={loading}
                    onClick={() => setNonce((n) => n + 1)}
                >
                    <RefreshCw size={12} className={loading ? 'spin' : undefined} />
                    <span>{loading ? labels.slashDoctorChecking : labels.refresh}</span>
                </button>
            )}
            language={language}
            onClose={onClose}
        >
            <div className="desktop-slash-card">
                <div className="desktop-doctor-list">
                    {checks.map((row) => (
                        <div key={row.id} className={`desktop-doctor-row is-${row.status}`}>
                            <span className="desktop-doctor-icon" aria-hidden="true">
                                {row.status === 'ok'
                                    ? <CheckCircle2 size={15} />
                                    : row.status === 'warn'
                                        ? <AlertTriangle size={15} />
                                        : <XCircle size={15} />}
                            </span>
                            <div className="desktop-doctor-copy">
                                <strong>{row.title}</strong>
                                <span dir="auto">{row.detail}</span>
                            </div>
                            {row.actionLabel && row.onAction && (
                                <button type="button" className="settings-ghost-action" onClick={row.onAction}>
                                    {row.actionLabel}
                                </button>
                            )}
                        </div>
                    ))}
                </div>
            </div>
        </DesktopDetailPopup>
    );
}

// ---------------------------------------------------------------------------
// 4. /help (/راهنما)
// ---------------------------------------------------------------------------

const CATEGORY_ORDER: readonly SlashCommandCategory[] = [
    'session', 'mode', 'workflow', 'workbench', 'engine', 'custom', 'skill',
];

export function SlashHelpPopup({
    open,
    language,
    catalog,
    onPickCommand,
    onClose,
}: {
    open: boolean;
    language: Locale;
    catalog: readonly SlashCommandItem[];
    onPickCommand: (item: SlashCommandItem) => void;
    onClose: () => void;
}) {
    const labels = strings[language];
    const [query, setQuery] = useState('');
    const searchInputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        if (!open) return;
        setQuery('');
        const raf = window.requestAnimationFrame(() => searchInputRef.current?.focus());
        return () => window.cancelAnimationFrame(raf);
    }, [open]);

    const filtered = useMemo(
        () => filterSlashCommands(catalog, query, { limit: 120 }),
        [catalog, query],
    );

    const catTitle = (cat: SlashCommandCategory): string => {
        if (cat === 'session') return labels.slashHelpCatSession;
        if (cat === 'mode') return labels.slashHelpCatMode;
        if (cat === 'workflow') return labels.slashHelpCatWorkflow;
        if (cat === 'workbench') return labels.slashHelpCatWorkbench;
        if (cat === 'engine') return labels.slashHelpCatEngine;
        if (cat === 'custom') return labels.slashHelpCatCustom;
        return labels.slashHelpCatSkill;
    };

    const grouped = useMemo(() => {
        const map = new Map<SlashCommandCategory, SlashCommandItem[]>();
        for (const item of filtered) {
            const list = map.get(item.category) ?? [];
            list.push(item);
            map.set(item.category, list);
        }
        return CATEGORY_ORDER
            .map((cat) => ({ cat, items: map.get(cat) ?? [] }))
            .filter((g) => g.items.length > 0);
    }, [filtered]);

    return (
        <DesktopDetailPopup
            open={open}
            title={labels.slashHelpTitle}
            subtitle={labels.slashHelpSubtitle}
            icon={<HelpCircle size={15} />}
            language={language}
            onClose={onClose}
        >
            <div className="desktop-slash-card desktop-slash-help">
                <div className="desktop-slash-help-search">
                    <Search size={14} aria-hidden="true" />
                    <input
                        ref={searchInputRef}
                        type="search"
                        dir={query ? 'auto' : (language === 'fa' ? 'rtl' : 'ltr')}
                        value={query}
                        placeholder={labels.slashHelpSearchPlaceholder}
                        aria-label={labels.slashHelpSearchPlaceholder}
                        onChange={(e) => setQuery(e.target.value)}
                    />
                </div>
                {grouped.length === 0 ? (
                    <p className="inspector-muted">{labels.slashNoMatches}</p>
                ) : (
                    <div className="desktop-slash-help-groups">
                        {grouped.map(({ cat, items }) => (
                            <section key={cat} className="desktop-slash-help-group">
                                <h3>
                                    {cat === 'engine' ? <Cpu size={12} aria-hidden="true" /> : <Terminal size={12} aria-hidden="true" />}
                                    <span>{catTitle(cat)}</span>
                                </h3>
                                <div className="desktop-slash-help-list">
                                    {items.map((cmd) => {
                                        const isFa = language === 'fa';
                                        const primary = isFa && cmd.faName ? cmd.faName : cmd.name;
                                        const secondary = isFa && cmd.faName ? cmd.name : cmd.faName;
                                        const hint = isFa ? (cmd.argHintFa ?? cmd.argHintEn) : cmd.argHintEn;
                                        const desc = isFa ? cmd.descriptionFa : cmd.descriptionEn;
                                        return (
                                            <button
                                                key={cmd.id}
                                                type="button"
                                                className="desktop-slash-help-row"
                                                onClick={() => {
                                                    onClose();
                                                    onPickCommand(cmd);
                                                }}
                                            >
                                                <span className="desktop-slash-help-names">
                                                    <code className="slash-item-name">
                                                        <bdi dir={isFa && cmd.faName ? 'rtl' : 'ltr'}>/{primary}</bdi>
                                                    </code>
                                                    {hint && <span className="slash-item-args" dir="auto">{hint}</span>}
                                                    {secondary && (
                                                        <span className="slash-item-alt">
                                                            <bdi dir={isFa && cmd.faName ? 'ltr' : 'rtl'}>/{secondary}</bdi>
                                                        </span>
                                                    )}
                                                    {cmd.badge && (
                                                        <span className={`slash-item-badge is-${cmd.category}`}>{cmd.badge}</span>
                                                    )}
                                                </span>
                                                <span className="desktop-slash-help-desc" dir={isFa ? 'rtl' : 'ltr'}>{desc}</span>
                                            </button>
                                        );
                                    })}
                                </div>
                            </section>
                        ))}
                    </div>
                )}
            </div>
        </DesktopDetailPopup>
    );
}
