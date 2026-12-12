import {
    ArrowLeft, ArrowRight, Blocks, Clock, Folders, GitBranch, GitCompareArrows,
    Globe, HardDrive, KeyRound, Keyboard, MessageSquare, Palette, Plug, Search, Shield,
    SlidersHorizontal, Terminal, Trash2, Webhook, Wifi, X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { DesktopAppearance } from '../../desktop/shared/appearance';
import type { ErrorCode, Locale, ProjectedProject, Snapshot } from '../../desktop/shared/contracts';
import { defaultEngineConfig, type EngineConfig } from '../../desktop/shared/orchestration-contracts';
import type { BuiltInProxyStatus } from '../../desktop/shared/network';
import type { AppUpdateState } from '../../desktop/shared/updater-contracts';
import {
    defaultDesktopPrefs, defaultResilienceConfig,
    type DesktopPrefs, type ResilienceConfig,
} from '../../desktop/shared/workflow-contracts';
import { strings } from '../../desktop/shared/strings';
import { XRATU_APP_VERSION } from '../../desktop/shared/version';
import { DesktopApiSettings } from './DesktopApiSettings';
import { DesktopAppearanceSettings } from './DesktopAppearanceSettings';
import { AppUpdateInlineAction } from './components/AppUpdateButton';
import { Dropdown } from './components/Dropdown';
import { SettingsEmptyState, SettingsRow, SettingsSwitch } from './components/SettingsControls';
import { SidePanel } from './components/SidePanel';
import { DesktopBrowserSettings } from './DesktopBrowserSettings';
import { DesktopChatSettings } from './DesktopChatSettings';
import { DesktopDiffsPrSettings } from './DesktopDiffsPrSettings';
import { DesktopEcosystemSettings } from './DesktopEcosystemSettings';
import { DesktopEnginesSettings } from './DesktopEnginesSettings';
import { DesktopKeybindingsSettings } from './DesktopKeybindingsSettings';
import { DesktopMcpSettings } from './DesktopMcpSettings';
import { DesktopModelsSettings } from './DesktopModelsSettings';
import { DesktopNetworkSettings } from './DesktopNetworkSettings';
import { DesktopPermissionsSettings } from './DesktopPermissionsSettings';
import { DesktopProjectsSettings } from './DesktopProjectsSettings';
import { DesktopRoutinesSettings } from './DesktopRoutinesSettings';
import { DesktopWorktreesSettings } from './DesktopWorktreesSettings';
import { resolveEffectiveConnection } from './desktopConnections';
import type { AppearancePrefs } from './appearance';
import { t } from './i18n';

export type DesktopSettingsSection =
    | 'general'
    | 'appearance'
    | 'chat'
    | 'diffs'
    | 'keybindings'
    | 'models'
    | 'engines'
    | 'browser'
    | 'routines'
    | 'projects'
    | 'worktrees'
    | 'permissions'
    | 'mcp'
    | 'api'
    | 'ecosystem'
    | 'network'
    | 'data';

function normalizeSearch(value: string): string {
    return value.toLocaleLowerCase().replace(/\u064a/g, 'ی').replace(/\u0643/g, 'ک');
}

function EmbeddedDataSection({ language, onToast, onOpenUpdates, appUpdateState }: {
    language: Locale;
    onToast?: (msg: string) => void;
    onOpenUpdates?: () => void;
    appUpdateState?: AppUpdateState;
}) {
    const labels = strings[language];
    const [busy, setBusy] = useState(false);

    const handleClearUsage = async () => {
        setBusy(true);
        try {
            const reply = await window.workspace.clearUsageHistory();
            if (reply.status === 'usageState') onToast?.(labels.maintenanceClearedNotice);
        } finally {
            setBusy(false);
        }
    };

    return <section className="settings-page preferences-page">
        <div className="settings-scroll" aria-busy={busy}>
            <section className="settings-card preference-section">
                <div className="settings-section-head"><h3>{labels.maintenanceActionsTitle}</h3></div>
                <div className="preference-group xratu-settings-card">
                    <SettingsRow
                        title={labels.maintenanceClearUsageTitle}
                        info={labels.maintenanceClearUsageHelp}
                        control={(
                            <button
                                type="button"
                                className="settings-ghost-action"
                                disabled={busy}
                                onClick={() => void handleClearUsage()}
                            >
                                <Trash2 size={13} />
                                <span>{labels.maintenanceClearUsageBtn}</span>
                            </button>
                        )}
                    />
                </div>
            </section>
            <section className="settings-card preference-section">
                <div className="settings-section-head"><h3>{labels.maintenanceAboutTitle}</h3></div>
                <div className="preference-group xratu-settings-card">
                    <SettingsRow
                        title={labels.maintenanceVersionLabel}
                        control={<span className="desktop-eco-pill" dir="ltr">Xratu {XRATU_APP_VERSION}</span>}
                    />
                    {onOpenUpdates && appUpdateState && (
                        <SettingsRow
                            title={labels.checkForUpdates}
                            control={(
                                <AppUpdateInlineAction
                                    language={language}
                                    state={appUpdateState}
                                    onAction={onOpenUpdates}
                                />
                            )}
                        />
                    )}
                </div>
            </section>
        </div>
    </section>;
}

export function DesktopSettingsModal({
    initialSection = 'general',
    initialProjectId,
    autoScanProxyClients,
    language,
    snapshot,
    proxyStatus,
    appearance,
    defaultAppearance,
    desktopPrefs: desktopPrefsProp,
    customWallpaperNonce = 0,
    appearanceError,
    generalError,
    selectedProject,
    onClose,
    onSetLocale,
    onChangeAppearance,
    onUpdateDesktopPrefs,
    onChooseWallpaper,
    onRemoveWallpaper,
    onSnapshotChange,
    onDoneFromComposer,
    onOpenWorkspaceFile,
    onOpenProject,
    onOpenWorkspace,
    onOpenUpdates,
    appUpdateState,
    onNotify,
}: {
    initialSection?: DesktopSettingsSection;
    initialProjectId?: string;
    autoScanProxyClients?: boolean;
    language: Locale;
    snapshot?: Snapshot;
    proxyStatus?: BuiltInProxyStatus | null;
    appearance: DesktopAppearance;
    defaultAppearance: DesktopAppearance;
    desktopPrefs?: DesktopPrefs;
    customWallpaperNonce?: number;
    appearanceError?: ErrorCode;
    generalError?: ErrorCode;
    selectedProject?: ProjectedProject;
    onClose: () => void;
    onSetLocale: (next: Locale) => void;
    onChangeAppearance: (next: AppearancePrefs) => void;
    onUpdateDesktopPrefs?: (patch: Partial<DesktopPrefs>) => Promise<{ ok: true } | { ok: false; error?: string; superseded?: boolean } | boolean>;
    onChooseWallpaper?: () => Promise<void>;
    onRemoveWallpaper?: () => Promise<void>;
    onSnapshotChange: (next: Snapshot) => void;
    onDoneFromComposer?: () => void;
    onOpenWorkspaceFile?: (relativePath: string) => void;
    onOpenProject: () => void;
    onOpenWorkspace?: () => void;
    onOpenUpdates?: () => void;
    appUpdateState?: AppUpdateState;
    onNotify?: (message: string, tone?: 'success' | 'error') => void;
}) {
    const labels = strings[language];
    const [projectId, setProjectId] = useState(initialProjectId);
    const managed = snapshot?.projects.find(p => p.id === projectId && !p.scratch)
        ?? snapshot?.otherProjects?.find(p => p.id === projectId && !p.scratch);
    const scoped = managed ?? selectedProject;
    const [section, setSection] = useState<DesktopSettingsSection>(initialSection);
    const [search, setSearch] = useState('');
    const [mobileDetail, setMobileDetail] = useState(initialSection !== 'general');
    const searchInputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        setSection(initialSection);
    }, [initialSection]);

    // Press `/` inside Settings (when not typing in a field) to focus the search input.
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
            const target = event.target as HTMLElement | null;
            if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
            event.preventDefault();
            searchInputRef.current?.focus();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, []);

    const effective = useMemo(
        () => resolveEffectiveConnection(snapshot, selectedProject),
        [snapshot, selectedProject],
    );

    const categories = useMemo<Array<{
        group: string;
        items: Array<{ id: DesktopSettingsSection; label: string; icon: typeof SlidersHorizontal; keywords: string }>;
    }>>(() => [
        {
            group: labels.settingsGroupApp,
            items: [
                {
                    id: 'general' as const,
                    label: labels.settingsGeneral,
                    icon: SlidersHorizontal,
                    keywords: ['general language english persian farsi locale notifications awake toast prompt suggestions tab auto resume limit opencode free models عمومی زبان فارسی انگلیسی اعلان بیدار', labels.promptSuggestionsLabel, labels.limitAutoResumeLabel, labels.opencodeFreeOnlyTitle].join(' '),
                },
                {
                    id: 'appearance' as const,
                    label: labels.settingsAppearance,
                    icon: Palette,
                    keywords: 'appearance theme color mode system light dark accent wallpaper blur opacity contrast font typography size density width motion ظاهر تم روشن تیره سیستم رنگ فونت تصویر پس زمینه محوشدگی',
                },
                {
                    id: 'chat' as const,
                    label: labels.settingsChat,
                    icon: MessageSquare,
                    keywords: 'chat enter double tap shortcut steer queue follow up reply language context meter گفتگو ارسال پیام صف هدایت زبان پاسخ',
                },
                {
                    id: 'diffs' as const,
                    label: labels.settingsDiffsPr,
                    icon: GitCompareArrows,
                    keywords: 'diff unified split whitespace pull requests pr watch github تغییرات تفاوت فاصله پول ریکوئست گیت هاب',
                },
                {
                    id: 'keybindings' as const,
                    label: labels.settingsKeybindings,
                    icon: Keyboard,
                    keywords: 'keybindings shortcuts hotkeys ctrl cmd keyboard کلید میانبر شورتکات کیبورد',
                },
            ],
        },
        {
            group: labels.settingsGroupCoding,
            items: [
                {
                    id: 'models' as const,
                    label: labels.settingsModels,
                    icon: KeyRound,
                    keywords: 'models connections provider api key endpoint ollama lm studio vllm llamacpp openrouter openai deepseek gemini kaya avalai gapgpt metis liara arvan navaan iranian local custom مدل اتصال کلید ارائه دهنده اولاما ایرانی کایا آوالای گپ متیس لیارا ابر آروان نواان',
                },
                {
                    id: 'engines' as const,
                    label: labels.settingsEngines,
                    icon: Terminal,
                    keywords: 'engines cli claude code codex opencode fallback rate limit 429 quota موتور خط فرمان کلود کدکس اوپن کد جایگزین سهمیه',
                },
                {
                    id: 'browser' as const,
                    label: labels.settingsBrowser,
                    icon: Globe,
                    keywords: 'browser preview viewport mobile desktop ephemeral localhost مرورگر پیش نمایش موبایل دسکتاپ',
                },
                {
                    id: 'routines' as const,
                    label: labels.settingsRoutines,
                    icon: Clock,
                    keywords: 'routines schedule scheduled tasks cron interval daily timer کار زمانبندی خودکار دوره ای روزانه',
                },
            ],
        },
        {
            group: labels.settingsGroupWorkspace,
            items: [
                {
                    id: 'projects' as const,
                    label: labels.projects,
                    icon: Folders,
                    keywords: 'projects folders checkout name pin archive icon scripts actions گروه پروژه پوشه نام آیکن بایگانی',
                },
                {
                    id: 'worktrees' as const,
                    label: labels.settingsWorktrees,
                    icon: GitBranch,
                    keywords: 'worktree branch prefix git checkout setup script remove ورک تری شاخه گیت اسکریپت',
                },
                {
                    id: 'permissions' as const,
                    label: labels.permissionsRules,
                    icon: Shield,
                    keywords: 'permissions rules approval allow scripts commands مجوزها قوانین تایید اسکریپت ها',
                },
                {
                    id: 'mcp' as const,
                    label: labels.settingsMcp,
                    icon: Plug,
                    keywords: 'mcp servers marketplace tools stdio http sse proxy zarinpal divar torob digikala context7 سرور ابزار فروشگاه پروکسی زرین پال دیوار ترب دیجی کالا',
                },
                {
                    id: 'api' as const,
                    label: labels.settingsApi,
                    icon: Webhook,
                    keywords: 'api sdk mcp server external agent cli token rpc sse loopback automation ای پی آی اس دی کی توکن خط فرمان ایجنت',
                },
                {
                    id: 'ecosystem' as const,
                    label: labels.settingsEcosystem,
                    icon: Blocks,
                    keywords: 'skills.sh marketplace فروشگاه skills rules instructions global hooks agents.md claude.md pretooluse posttooluse stop notification مهارت قوانین دستورالعمل سراسری هوک',
                },
                {
                    id: 'network' as const,
                    label: labels.settingsNetwork,
                    icon: Wifi,
                    keywords: 'network proxy offline vpn clash mihomo v2ray vless vmess trojan hysteria tuic subscription nodes opencode fragment hiddify mahsa socks http no_proxy route test شبکه پروکسی آفلاین فیلترشکن کلش مسیر نود اشتراک',
                },
            ],
        },
        {
            group: labels.settingsGroupData,
            items: [
                {
                    id: 'data' as const,
                    label: labels.settingsMaintenance,
                    icon: HardDrive,
                    keywords: 'maintenance about version privacy storage نگهداری درباره نسخه داده حریم خصوصی ذخیره سازی',
                },
            ],
        },
    ], [labels]);

    const terms = normalizeSearch(search.trim()).split(/\s+/).filter(Boolean);
    const filteredGroups = useMemo(() => {
        if (!terms.length) return categories;
        return categories
            .map((group) => ({
                ...group,
                items: group.items.filter((item) => {
                    const haystack = normalizeSearch(`${group.group} ${item.label} ${item.keywords}`);
                    return terms.every((term) => haystack.includes(term));
                }),
            }))
            .filter((group) => group.items.length > 0);
    }, [categories, terms]);

    const matchingIds = filteredGroups.flatMap((group) => group.items.map((item) => item.id));
    const activeSection: DesktopSettingsSection = matchingIds.includes(section) ? section : (matchingIds[0] ?? section);
    const activeItemLabel = useMemo(
        () => categories.flatMap((g) => g.items).find((i) => i.id === activeSection)?.label ?? labels.settingsGeneral,
        [activeSection, categories, labels.settingsGeneral],
    );

    const resilience: ResilienceConfig = snapshot?.resilience ?? defaultResilienceConfig;
    const desktopPrefs: DesktopPrefs = desktopPrefsProp ?? snapshot?.desktopPrefs ?? defaultDesktopPrefs;
    const [resilienceBusy, setResilienceBusy] = useState(false);

    const engineConfig = snapshot?.engineConfig ?? defaultEngineConfig;
    const [enginePrefsBusy, setEnginePrefsBusy] = useState(false);
    const [enginePrefsError, setEnginePrefsError] = useState<string | null>(null);
    const updateEnginePrefs = async (patch: Partial<Pick<EngineConfig, 'promptSuggestionsEnabled' | 'autoResumeOnLimit' | 'opencodeFreeOnly'>>) => {
        setEnginePrefsBusy(true);
        setEnginePrefsError(null);
        try {
            const reply = await window.workspace.saveEngineConfig({ ...engineConfig, ...patch });
            if (reply.status === 'ok') {
                onSnapshotChange(reply.snapshot);
                onNotify?.(labels.toastSaved);
            } else if (reply.status === 'error') {
                setEnginePrefsError(reply.detail ?? labels[reply.code]);
            }
        } catch {
            setEnginePrefsError(labels.serviceUnavailable);
        } finally {
            setEnginePrefsBusy(false);
        }
    };

    const updateResilience = async (patch: Partial<ResilienceConfig>) => {
        setResilienceBusy(true);
        try {
            const reply = await window.workspace.saveResilienceConfig({ ...resilience, ...patch });
            if (reply.status === 'ok') {
                onSnapshotChange(reply.snapshot);
                onNotify?.(labels.toastSaved, 'success');
            } else if (reply.status === 'error') {
                onNotify?.(reply.detail ?? labels[reply.code], 'error');
            } else {
                onNotify?.(labels.serviceUnavailable, 'error');
            }
        } catch {
            onNotify?.(labels.serviceUnavailable, 'error');
        } finally {
            setResilienceBusy(false);
        }
    };

    const updateDesktopPrefs = async (patch: Partial<DesktopPrefs>, silent = false): Promise<void> => {
        if (onUpdateDesktopPrefs) {
            const result = await onUpdateDesktopPrefs(patch).catch(() => ({
                ok: false as const,
                error: labels.serviceUnavailable,
                superseded: false,
            }));
            if (result === true || (typeof result === 'object' && result !== null && result.ok)) {
                if (!silent) onNotify?.(labels.toastSaved, 'success');
            } else if (result === false || (typeof result === 'object' && result !== null && !result.superseded)) {
                const msg = typeof result === 'object' && result !== null && result.error ? result.error : labels.serviceUnavailable;
                onNotify?.(msg, 'error');
            }
            return;
        }
        setResilienceBusy(true);
        try {
            const reply = await window.workspace.saveDesktopPrefs({ ...desktopPrefs, ...patch });
            if (reply.status === 'ok') {
                onSnapshotChange(reply.snapshot);
                if (!silent) onNotify?.(labels.toastSaved, 'success');
            } else if (reply.status === 'error') {
                onNotify?.(reply.detail ?? labels[reply.code], 'error');
            } else {
                onNotify?.(labels.serviceUnavailable, 'error');
            }
        } catch {
            onNotify?.(labels.serviceUnavailable, 'error');
        } finally {
            setResilienceBusy(false);
        }
    };

    const BackIcon = language === 'fa' ? ArrowRight : ArrowLeft;
    const notifySaved = (message?: string) => onNotify?.(message || labels.toastSaved);

    return <SidePanel label={labels.settings} className="connection-drawer compact-dialog desktop-settings-modal" onClose={onClose}>
        <div className={`desktop-settings-shell${mobileDetail ? ' is-detail' : ''}`}>
            <aside className="desktop-settings-rail" aria-label={labels.settingsAllCategories}>
                <div className="desktop-settings-rail-head">
                    <h2>{labels.settings}</h2>
                    <button type="button" className="ghost-btn small desktop-settings-close-mobile" aria-label={labels.close} onClick={onClose}>
                        <X size={16} />
                    </button>
                </div>
                <div className="preference-search desktop-settings-search">
                    <Search size={14} aria-hidden="true" />
                    <input
                        ref={searchInputRef}
                        type="search"
                        value={search}
                        dir="auto"
                        aria-label={t('settingsSearch')}
                        placeholder={t('settingsSearch')}
                        onChange={(event) => setSearch(event.target.value)}
                    />
                    {search ? (
                        <button type="button" className="ghost-btn small" aria-label={labels.clearSearch} onClick={() => setSearch('')}>
                            <X size={13} />
                        </button>
                    ) : (
                        <kbd className="xratu-search-kbd" title={labels.settingsSearchShortcut} aria-hidden="true">/</kbd>
                    )}
                </div>
                <nav className="desktop-settings-nav" aria-label={labels.settings}>
                    {filteredGroups.length === 0 ? (
                        <SettingsEmptyState title={t('settingsNoMatches')} action={labels.clearSearch}
                            onAction={() => { setSearch(''); searchInputRef.current?.focus(); }} />
                    ) : (
                        filteredGroups.map((group) => (
                            <section key={group.group} className="sidebar-group desktop-settings-group">
                                <div className="workspace-nav-label">{group.group}</div>
                                {group.items.map(({ id, label, icon: Icon }) => {
                                    const isActive = activeSection === id;
                                    return (
                                        <button
                                            key={id}
                                            type="button"
                                            className={`sidebar-item desktop-settings-item${isActive ? ' active' : ''}`}
                                            aria-current={isActive ? 'page' : undefined}
                                            onClick={() => {
                                                if (id === 'projects') setProjectId(undefined);
                                                setSection(id);
                                                setMobileDetail(true);
                                            }}
                                        >
                                            <Icon size={15} aria-hidden="true" />
                                            <span>{label}</span>
                                        </button>
                                    );
                                })}
                            </section>
                        ))
                    )}
                </nav>
            </aside>

            <div className="desktop-settings-pane">
                <div className="desktop-settings-pane-bar">
                    <button
                        type="button"
                        className="ghost-btn small desktop-settings-back-mobile"
                        aria-label={labels.settingsAllCategories}
                        onClick={() => setMobileDetail(false)}
                    >
                        <BackIcon size={15} />
                    </button>
                    {activeSection === 'projects' && managed ? (
                        <div className="desktop-project-crumb">
                            <button onClick={() => setProjectId(undefined)}>{labels.projects}</button>
                            <span aria-hidden="true">/</span>
                            <h2 className="desktop-settings-title"><bdi dir="auto">{managed.name}</bdi></h2>
                        </div>
                    ) : <h2 className="desktop-settings-title">{activeItemLabel}</h2>}
                    {managed && ['permissions', 'worktrees', 'mcp'].includes(activeSection) && (
                        <button className="settings-ghost-action desktop-settings-scope" title={managed.path}
                            onClick={() => { setSection('projects'); setSearch(''); }}>
                            <Folders size={13} /><bdi dir="auto">{managed.name}</bdi>
                        </button>
                    )}
                    <button type="button" className="ghost-btn small desktop-settings-close" aria-label={labels.close} title={labels.close} onClick={onClose}>
                        <X size={16} />
                    </button>
                </div>

                <div className="desktop-settings-content">
                    {activeSection === 'general' && (
                        <section className="settings-page preferences-page">
                            <div className="settings-scroll xratu-settings-top" aria-busy={resilienceBusy || enginePrefsBusy}>
                                {enginePrefsError && <div className="settings-status error" role="alert">{enginePrefsError}</div>}
                                {generalError && <div className="settings-status error" role="alert">{labels[generalError]}</div>}
                                <section className="settings-card preference-section">
                                    <div className="preference-group xratu-settings-card">
                                        <SettingsRow
                                            title={t('settingsLanguage')}
                                            htmlFor="settings-language"
                                            control={(
                                                <Dropdown
                                                    id="settings-language"
                                                    label={t('settingsLanguage')}
                                                    value={language}
                                                    options={[
                                                        { value: 'en', label: t('settingsLanguageEnglish') },
                                                        { value: 'fa', label: t('settingsLanguagePersian') },
                                                    ]}
                                                    onChange={(value) => onSetLocale(value as Locale)}
                                                />
                                            )}
                                        />
                                    </div>
                                </section>
                                <section className="settings-card preference-section">
                                    <div className="settings-section-head"><h3>{labels.resilienceSectionTitle}</h3></div>
                                    <div className="preference-group xratu-settings-card">
                                        <SettingsRow
                                            title={labels.resilienceKeepAwakeTitle}
                                            info={labels.resilienceKeepAwakeHelp}
                                            control={(
                                                <SettingsSwitch
                                                    checked={resilience.keepAwakeWhileWorking}
                                                    disabled={resilienceBusy}
                                                    label={labels.resilienceKeepAwakeTitle}
                                                    onChange={(next) => void updateResilience({ keepAwakeWhileWorking: next })}
                                                />
                                            )}
                                        />
                                        <SettingsRow
                                            title={labels.resilienceNotificationsTitle}
                                            info={labels.resilienceNotificationsHelp}
                                            control={(
                                                <SettingsSwitch
                                                    checked={resilience.desktopNotifications}
                                                    disabled={resilienceBusy}
                                                    label={labels.resilienceNotificationsTitle}
                                                    onChange={(next) => void updateResilience({ desktopNotifications: next })}
                                                />
                                            )}
                                        />
                                    </div>
                                </section>
                                <section className="settings-card preference-section">
                                    <div className="settings-section-head"><h3>{labels.generalBehaviorTitle}</h3></div>
                                    <div className="preference-group xratu-settings-card">
                                        <SettingsRow
                                            title={labels.promptSuggestionsLabel}
                                            info={labels.promptSuggestionsHint}
                                            control={(
                                                <SettingsSwitch
                                                    checked={engineConfig.promptSuggestionsEnabled !== false}
                                                    disabled={enginePrefsBusy}
                                                    label={labels.promptSuggestionsLabel}
                                                    onChange={(next) => void updateEnginePrefs({ promptSuggestionsEnabled: next })}
                                                />
                                            )}
                                        />
                                        <SettingsRow
                                            title={labels.limitAutoResumeLabel}
                                            info={labels.limitAutoResumeDesc}
                                            control={(
                                                <SettingsSwitch
                                                    checked={engineConfig.autoResumeOnLimit !== false}
                                                    disabled={enginePrefsBusy}
                                                    label={labels.limitAutoResumeLabel}
                                                    onChange={(next) => void updateEnginePrefs({ autoResumeOnLimit: next })}
                                                />
                                            )}
                                        />
                                        <SettingsRow
                                            title={labels.opencodeFreeOnlyTitle}
                                            info={labels.opencodeFreeOnlyHelp}
                                            control={(
                                                <SettingsSwitch
                                                    checked={Boolean(engineConfig.opencodeFreeOnly)}
                                                    disabled={enginePrefsBusy}
                                                    label={labels.opencodeFreeOnlyTitle}
                                                    onChange={(next) => void updateEnginePrefs({ opencodeFreeOnly: next })}
                                                />
                                            )}
                                        />
                                        <SettingsRow
                                            title={labels.generalToastsTitle}
                                            info={labels.generalToastsHelp}
                                            control={(
                                                <SettingsSwitch
                                                    checked={desktopPrefs.inAppToasts}
                                                    disabled={resilienceBusy}
                                                    label={labels.generalToastsTitle}
                                                    onChange={(next) => void updateDesktopPrefs({ inAppToasts: next })}
                                                />
                                            )}
                                        />
                                        <SettingsRow
                                            title={labels.generalConfirmDeleteTitle}
                                            info={labels.generalConfirmDeleteHelp}
                                            control={(
                                                <SettingsSwitch
                                                    checked={desktopPrefs.confirmDeleteThread}
                                                    disabled={resilienceBusy}
                                                    label={labels.generalConfirmDeleteTitle}
                                                    onChange={(next) => void updateDesktopPrefs({ confirmDeleteThread: next })}
                                                />
                                            )}
                                        />
                                    </div>
                                </section>
                            </div>
                        </section>
                    )}

                    {activeSection === 'appearance' && (
                        <>
                            {appearanceError && (
                                <div className="desktop-settings-alert">
                                    <p role="alert">{labels[appearanceError]}</p>
                                    <button type="button" className="settings-ghost-action" onClick={() => onChangeAppearance(appearance)}>
                                        {labels.tryAgain}
                                    </button>
                                </div>
                            )}
                            <DesktopAppearanceSettings
                                language={language}
                                prefs={appearance}
                                defaults={defaultAppearance}
                                desktopPrefs={desktopPrefs}
                                customWallpaperNonce={customWallpaperNonce}
                                onChangeAppearance={onChangeAppearance}
                                onUpdateDesktopPrefs={(patch) => updateDesktopPrefs(patch, true)}
                                onChooseWallpaper={onChooseWallpaper ?? (async () => undefined)}
                                onRemoveWallpaper={onRemoveWallpaper ?? (async () => undefined)}
                            />
                        </>
                    )}

                    {activeSection === 'chat' && (
                        <DesktopChatSettings
                            language={language}
                            snapshot={snapshot}
                            appearance={appearance}
                            onChangeAppearance={onChangeAppearance}
                            onSnapshotChange={onSnapshotChange}
                            onSavedToast={notifySaved}
                        />
                    )}

                    {activeSection === 'diffs' && (
                        <DesktopDiffsPrSettings
                            language={language}
                            snapshot={snapshot}
                            onSnapshotChange={onSnapshotChange}
                            onSavedToast={notifySaved}
                        />
                    )}

                    {activeSection === 'keybindings' && (
                        <DesktopKeybindingsSettings
                            language={language}
                            snapshot={snapshot}
                            desktopPrefs={desktopPrefs}
                            onUpdateDesktopPrefs={(patch) => updateDesktopPrefs(patch, false)}
                        />
                    )}

                    {activeSection === 'models' && (
                        <DesktopModelsSettings
                            snapshot={snapshot}
                            selectedProject={selectedProject}
                            language={language}
                            onSnapshotChange={onSnapshotChange}
                            onDoneFromComposer={onDoneFromComposer}
                            onSavedToast={notifySaved}
                        />
                    )}

                    {activeSection === 'engines' && (
                        <DesktopEnginesSettings
                            language={language}
                            snapshot={snapshot}
                            onSnapshotChange={onSnapshotChange}
                            onOpenModels={() => { setSection('models'); setSearch(''); setMobileDetail(true); }}
                            onSavedToast={notifySaved}
                        />
                    )}

                    {activeSection === 'browser' && (
                        <DesktopBrowserSettings
                            language={language}
                            snapshot={snapshot}
                            desktopPrefs={desktopPrefs}
                            onSnapshotChange={onSnapshotChange}
                            onUpdateDesktopPrefs={(patch) => updateDesktopPrefs(patch, false)}
                            onSavedToast={notifySaved}
                        />
                    )}

                    {activeSection === 'routines' && (
                        <DesktopRoutinesSettings
                            language={language}
                            projects={snapshot?.projects ?? []}
                            selectedProject={selectedProject}
                            activeEngine={snapshot?.engineConfig?.activeEngine}
                            onOpenProject={onOpenProject}
                            onSavedToast={notifySaved}
                        />
                    )}

                    {activeSection === 'projects' && snapshot && (
                        <DesktopProjectsSettings language={language} snapshot={snapshot} project={managed} currentId={selectedProject?.id}
                            onPick={setProjectId} onSnapshotChange={onSnapshotChange} onSaved={notifySaved}
                            onClose={onClose} onOpenProject={onOpenProject}
                            onWorktrees={() => { setSearch(''); setSection('worktrees'); }} />
                    )}

                    {activeSection === 'worktrees' && (
                        <DesktopWorktreesSettings
                            onOpenProject={onOpenProject}
                            onOpenWorkspace={scoped?.id === selectedProject?.id ? onOpenWorkspace : undefined}
                            language={language}
                            key={scoped?.id} project={scoped}
                            snapshot={snapshot}
                            desktopPrefs={desktopPrefs}
                            onSnapshotChange={onSnapshotChange}
                            onUpdateDesktopPrefs={(patch) => updateDesktopPrefs(patch, false)}
                            onSavedToast={notifySaved}
                        />
                    )}

                    {activeSection === 'network' && (
                        <DesktopNetworkSettings
                            snapshot={snapshot}
                            proxyStatus={proxyStatus}
                            activeEndpoint={effective?.endpoint}
                            autoScanClients={autoScanProxyClients}
                            language={language}
                            onSnapshotChange={onSnapshotChange}
                            onSavedToast={notifySaved}
                        />
                    )}

                    {activeSection === 'permissions' && (
                        <DesktopPermissionsSettings
                            onOpenProject={onOpenProject}
                            language={language}
                            key={scoped?.id} project={scoped}
                            onSnapshotChange={onSnapshotChange}
                        />
                    )}

                    {activeSection === 'mcp' && (
                        <DesktopMcpSettings
                            language={language}
                            key={scoped?.id} project={scoped}
                            onSnapshotChange={onSnapshotChange}
                            onSavedToast={notifySaved}
                        />
                    )}

                    {activeSection === 'api' && (
                        <DesktopApiSettings
                            language={language}
                            onSavedToast={notifySaved}
                        />
                    )}

                    {activeSection === 'ecosystem' && (
                        <DesktopEcosystemSettings
                            language={language}
                            key={scoped?.id} project={scoped}
                            projects={managed && !snapshot?.projects.some(p => p.id === managed.id) ? [managed, ...snapshot?.projects ?? []] : snapshot?.projects ?? []}
                            onSnapshotChange={onSnapshotChange}
                            onOpenWorkspaceFile={onOpenWorkspaceFile}
                            onSavedToast={notifySaved}
                        />
                    )}

                    {activeSection === 'data' && (
                        <EmbeddedDataSection
                            language={language}
                            onToast={onNotify}
                            onOpenUpdates={onOpenUpdates}
                            appUpdateState={appUpdateState}
                        />
                    )}
                </div>
            </div>
        </div>
    </SidePanel>;
}
