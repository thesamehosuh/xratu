import {
    BookOpen, Check, ChevronDown, ChevronUp, Layers, Pencil, Play, Plus, RefreshCw, Search, Store, Trash2, Webhook, X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Locale, ProjectedProject, Snapshot } from '../../desktop/shared/contracts';
import type {
    DesktopHookEntry,
    DesktopHookEvent,
    DesktopSkillView,
    HookExecutionResultView,
} from '../../desktop/shared/ecosystem-contracts';
import { strings } from '../../desktop/shared/strings';
import { Dropdown } from './components/Dropdown';
import { MotionTransitionPanel, useSlidingIndicator } from './components/motion/primitives';
import { InfoTip, SettingsEmptyState, SettingsRow, SettingsSwitch } from './components/SettingsControls';
import { DesktopSkillMarketplace } from './DesktopSkillMarketplace';
import { describeSkill } from './desktopSkillCopy';

type EcoTab = 'market' | 'skills' | 'rules' | 'hooks';

export function DesktopEcosystemSettings({
    language,
    project,
    projects = [],
    onSnapshotChange,
    onSavedToast,
}: {
    language: Locale;
    project?: ProjectedProject;
    projects?: ProjectedProject[];
    onSnapshotChange: (next: Snapshot) => void;
    onOpenWorkspaceFile?: (relativePath: string) => void;
    onSavedToast?: (message?: string) => void;
}) {
    const labels = strings[language];
    const selectableProjects = useMemo(() => {
        const real = projects.filter((p) => !p.scratch);
        if (real.length > 0) return real;
        return project && !project.scratch ? [project] : [];
    }, [project, projects]);
    const [selectedProjectId, setSelectedProjectId] = useState<string>(
        () => (project && !project.scratch ? project.id : ''),
    );
    const activeProject = useMemo(
        () => selectableProjects.find((p) => p.id === selectedProjectId),
        [selectableProjects, selectedProjectId],
    );
    const [tab, setTab] = useState<EcoTab>('skills');
    const [notice, setNotice] = useState<string | null>(null);
    useEffect(() => {
        if (!notice) return;
        onSavedToast?.(notice);
        setNotice(null);
    }, [notice, onSavedToast]);
    const [error, setError] = useState<string | null>(null);

    // Skills state
    const [skills, setSkills] = useState<DesktopSkillView[]>([]);
    const [skillQuery, setSkillQuery] = useState('');
    const [marketSkill, setMarketSkill] = useState<DesktopSkillView>();
    const [removeSkill, setRemoveSkill] = useState<string>();
    const [expandedSkillId, setExpandedSkillId] = useState<string | null>(null);
    const [showNewSkill, setShowNewSkill] = useState(false);
    const [newSkillName, setNewSkillName] = useState('');
    const [newSkillDesc, setNewSkillDesc] = useState('');
    const [newSkillBody, setNewSkillBody] = useState('');
    const [editingSkill, setEditingSkill] = useState<{ dirPath: string; name: string; content: string; readOnly?: boolean } | null>(null);

    // Global instructions state
    const [globalInstructionsDraft, setGlobalInstructionsDraft] = useState('');
    const [savingGlobalInstructions, setSavingGlobalInstructions] = useState(false);
    const instructionsRevision = useRef(0);

    // Hooks state
    const [globalHooks, setGlobalHooks] = useState<DesktopHookEntry[]>([]);
    const [projectHooks, setProjectHooks] = useState<DesktopHookEntry[]>([]);
    const [trustProjectHooks, setTrustProjectHooks] = useState(Boolean(activeProject?.trustProjectHooks));
    const [showNewHook, setShowNewHook] = useState(false);
    const [hookTarget, setHookTarget] = useState<'global' | 'project'>('global');
    const [hookEvent, setHookEvent] = useState<DesktopHookEvent>('PreToolUse');
    const [hookMatcher, setHookMatcher] = useState('edit_file|write_file');
    const [hookCommand, setHookCommand] = useState('');
    const [hookLabel, setHookLabel] = useState('');
    const [hookTimeout, setHookTimeout] = useState('10000');
    const [testingHookId, setTestingHookId] = useState<string | null>(null);
    const [hookTestResult, setHookTestResult] = useState<HookExecutionResultView | null>(null);

    const selectedScope = useRef(activeProject?.id);
    selectedScope.current = activeProject?.id;
    const skillsRevision = useRef(0);
    const refreshSkills = useCallback(async () => {
        const revision = ++skillsRevision.current;
        const res = await window.workspace.listSkills(activeProject?.id).catch(() => undefined);
        if (revision === skillsRevision.current && res?.status === 'skillsState') setSkills(res.skills);
    }, [activeProject?.id]);

    useEffect(() => {
        const revision = instructionsRevision.current;
        let active = true;
        void window.workspace.getInstructions().then((res) => {
            if (active && revision === instructionsRevision.current && res.status === 'instructionsState') {
                setGlobalInstructionsDraft(res.globalInstructions);
            }
        }).catch(() => undefined);
        return () => { active = false; };
    }, []);

    const refreshHooks = useCallback(async () => {
        const res = await window.workspace.listHooks(activeProject?.id).catch(() => undefined);
        if (res?.status === 'hooksState') {
            setGlobalHooks(res.globalHooks);
            setProjectHooks(res.projectHooks);
            setTrustProjectHooks(res.trustProjectHooks);
        }
    }, [activeProject?.id]);

    useEffect(() => {
        void refreshSkills();
        void refreshHooks();
    }, [refreshSkills, refreshHooks]);

    const filteredSkills = useMemo(() => {
        const needle = skillQuery.trim().toLowerCase();
        return skills.filter((skill) => {
            if (!needle) return true;
            return `${skill.name} ${describeSkill(skill, language)} ${skill.source}`.toLowerCase().includes(needle);
        });
    }, [language, skillQuery, skills]);

    const createSkill = async () => {
        setError(null);
        setNotice(null);
        const reply = await window.workspace.createSkill({
            projectId: activeProject?.id,
            scope: 'global',
            name: newSkillName.trim(),
            description: newSkillDesc.trim(),
            ...(newSkillBody.trim() ? { body: newSkillBody } : {}),
        }).catch(() => undefined);
        if (reply?.status === 'skillCreated') {
            setSkills(reply.skills);
            setShowNewSkill(false);
            setNewSkillName('');
            setNewSkillDesc('');
            setNewSkillBody('');
        } else {
            setError(reply?.status === 'error' ? (reply.detail ?? labels[reply.code]) : labels.invalidRequest);
        }
    };

    const openSkillEditor = async (skill: DesktopSkillView) => {
        const res = await window.workspace.readSkill(skill.dirPath, activeProject?.id).catch(() => undefined);
        if (res?.status === 'skillContent') {
            setEditingSkill({
                dirPath: skill.dirPath,
                name: skill.name,
                content: res.content,
                readOnly: skill.source === 'builtin',
            });
        }
    };

    const saveSkillEditor = async () => {
        if (!editingSkill) return;
        const res = await window.workspace.saveSkill(editingSkill.dirPath, editingSkill.content, activeProject?.id).catch(() => undefined);
        if (res?.status === 'skillsState') {
            setSkills(res.skills);
            setEditingSkill(null);
        }
    };

    const saveGlobalInstructions = async () => {
        setError(null);
        setNotice(null);
        const revision = ++instructionsRevision.current;
        setSavingGlobalInstructions(true);
        const res = await window.workspace.saveGlobalInstructions(globalInstructionsDraft).catch(() => undefined);
        setSavingGlobalInstructions(false);
        if (res?.status === 'instructionsState') {
            if (revision === instructionsRevision.current) setGlobalInstructionsDraft(res.globalInstructions);
            setNotice(labels.instructionsSaved);
        } else {
            setError(res?.status === 'error' ? (res.detail ?? labels[res.code]) : labels.serviceUnavailable);
        }
    };

    const toggleProjectHooksTrust = async (next: boolean) => {
        if (!activeProject) return;
        const res = await window.workspace.setProjectTrust({
            projectId: activeProject.id,
            trustProjectHooks: next,
        }).catch(() => undefined);
        if (res?.status === 'ok') {
            onSnapshotChange(res.snapshot);
            setTrustProjectHooks(next);
        }
    };

    const addHook = async () => {
        setError(null);
        const cmd = hookCommand.trim();
        if (!cmd) return;
        const timeout = Number(hookTimeout);
        const entry: DesktopHookEntry = {
            id: `hook-${Date.now().toString(36)}`,
            event: hookEvent,
            ...(hookMatcher.trim() && (hookEvent === 'PreToolUse' || hookEvent === 'PostToolUse') ? { matcher: hookMatcher.trim() } : {}),
            command: cmd,
            ...(hookLabel.trim() ? { label: hookLabel.trim() } : {}),
            ...(Number.isFinite(timeout) && timeout >= 200 ? { timeoutMs: Math.min(60_000, Math.round(timeout)) } : {}),
            enabled: true,
        };
        const target = activeProject ? hookTarget : 'global';
        const list = target === 'global' ? [...globalHooks, entry] : [...projectHooks, entry];
        const res = await window.workspace.saveHooks(target, list, activeProject?.id).catch(() => undefined);
        if (res?.status === 'hooksState') {
            setGlobalHooks(res.globalHooks);
            setProjectHooks(res.projectHooks);
            setShowNewHook(false);
            setHookCommand('');
            setHookLabel('');
        } else {
            setError(res?.status === 'error' ? (res.detail ?? labels[res.code]) : labels.invalidRequest);
        }
    };

    const toggleHook = async (target: 'global' | 'project', hookId: string) => {
        const list = (target === 'global' ? globalHooks : projectHooks).map((h) =>
            h.id === hookId ? { ...h, enabled: h.enabled === false } : h);
        const res = await window.workspace.saveHooks(target, list, activeProject?.id).catch(() => undefined);
        if (res?.status === 'hooksState') {
            setGlobalHooks(res.globalHooks);
            setProjectHooks(res.projectHooks);
        }
    };

    const removeHook = async (target: 'global' | 'project', hookId: string) => {
        const list = (target === 'global' ? globalHooks : projectHooks).filter((h) => h.id !== hookId);
        const res = await window.workspace.saveHooks(target, list, activeProject?.id).catch(() => undefined);
        if (res?.status === 'hooksState') {
            setGlobalHooks(res.globalHooks);
            setProjectHooks(res.projectHooks);
        }
    };

    const runHookTest = async (hook: DesktopHookEntry) => {
        setTestingHookId(hook.id);
        setHookTestResult(null);
        const res = await window.workspace.testHook({
            projectId: activeProject?.id,
            hook,
            toolName: 'edit_file',
        }).catch(() => undefined);
        if (res?.status === 'hookTestResult') setHookTestResult(res.result);
        setTestingHookId(null);
    };

    const renderProjectScopeBar = () => (
        selectableProjects.length > 0 ? (
            <div className="xratu-eco-project-scope xratu-eco-project-scope-inline">
                <span className="xratu-eco-project-scope-label">{labels.projects}</span>
                <Dropdown
                    label={labels.projects}
                    value={activeProject?.id ?? ''}
                    options={[{ value: '', label: labels.mcpScopeGlobal }, ...selectableProjects.map((p) => ({ value: p.id, label: p.name }))]}
                    onChange={(value) => {
                        if (value === selectedProjectId) return;
                        setSkills([]);
                        skillsRevision.current++;
                        setMarketSkill(undefined);
                        setRemoveSkill(undefined);
                        setSelectedProjectId(value);
                    }}
                />
            </div>
        ) : null
    );

    const { containerRef: ecoTabsRef, indicatorRef: ecoTabsPillRef } = useSlidingIndicator(
        `${tab}:${skills.length}:${globalHooks.length + projectHooks.length}`,
        '[role="tab"][aria-selected="true"]',
    );

    return (
        <section className="settings-page preferences-page desktop-eco-page">
            <div className="settings-scroll">
                <div className="xratu-centered-tabs-wrap">
                    <div ref={ecoTabsRef} className="desktop-eco-tabs" role="tablist" aria-label={labels.settingsEcosystem}>
                        <span ref={ecoTabsPillRef} className="xratu-sliding-pill desktop-eco-tab-pill" aria-hidden="true" />
                        <button
                            type="button"
                            role="tab"
                            aria-selected={tab === 'skills'}
                            className={`desktop-eco-tab${tab === 'skills' ? ' active' : ''}`}
                            onClick={() => setTab('skills')}
                        >
                            <Layers size={13} aria-hidden="true" />
                            <span>{labels.ecoTabSkills}</span>
                            {skills.length > 0 && <span className="desktop-eco-badge" dir="ltr">{skills.length}</span>}
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={tab === 'market'}
                            className={`desktop-eco-tab${tab === 'market' ? ' active' : ''}`}
                            onClick={() => { setMarketSkill(undefined); setTab('market'); }}
                        >
                            <Store size={13} aria-hidden="true" />
                            <span>{labels.mcpTabMarketplace}</span>
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={tab === 'rules'}
                            className={`desktop-eco-tab${tab === 'rules' ? ' active' : ''}`}
                            onClick={() => setTab('rules')}
                        >
                            <BookOpen size={13} aria-hidden="true" />
                            <span>{labels.ecoTabRules}</span>
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={tab === 'hooks'}
                            className={`desktop-eco-tab${tab === 'hooks' ? ' active' : ''}`}
                            onClick={() => setTab('hooks')}
                        >
                            <Webhook size={13} aria-hidden="true" />
                            <span>{labels.ecoTabHooks}</span>
                            {(globalHooks.length + projectHooks.length) > 0 && (
                                <span className="desktop-eco-badge" dir="ltr">{globalHooks.length + projectHooks.length}</span>
                            )}
                        </button>
                    </div>
                </div>

                {error && <p className="settings-status error" role="alert">{error}</p>}

                <MotionTransitionPanel activeKey={tab} className="desktop-settings-tab-content">

                {tab === 'market' && (
                    <DesktopSkillMarketplace key={activeProject?.id} language={language} project={activeProject} skills={skills}
                        initialSkill={marketSkill} scopePicker={renderProjectScopeBar()}
                        onInstalled={(next, name) => {
                            if (selectedScope.current !== activeProject?.id) return;
                            skillsRevision.current++;
                            setSkills(next);
                            setEditingSkill(null);
                            setShowNewSkill(false);
                            setSkillQuery(name);
                            setTab('skills');
                            setNotice(labels.marketSuccess);
                        }} />
                )}
                {tab === 'skills' && (
                    <>
                        {editingSkill ? (
                            <section className="settings-card preference-section">
                                <div className="settings-section-head">
                                    <h3 dir="ltr">{editingSkill.name} - SKILL.md</h3>
                                    <button type="button" className="ghost-btn small" aria-label={labels.close} onClick={() => setEditingSkill(null)}>
                                        <X size={14} />
                                    </button>
                                </div>
                                <div className="xratu-plain-stack">
                                    {editingSkill.readOnly && (
                                        <p className="xratu-settings-row-desc">{labels.skillReadOnlyHint}</p>
                                    )}
                                    <textarea
                                        className="desktop-eco-code-area"
                                        rows={12}
                                        dir="auto"
                                        readOnly={editingSkill.readOnly}
                                        value={editingSkill.content}
                                        onChange={(e) => {
                                            if (!editingSkill.readOnly) {
                                                setEditingSkill({ ...editingSkill, content: e.target.value });
                                            }
                                        }}
                                    />
                                    <div className="desktop-eco-actions">
                                        <button type="button" className="settings-ghost-action" onClick={() => setEditingSkill(null)}>
                                            {editingSkill.readOnly ? labels.close : labels.cancel}
                                        </button>
                                        {!editingSkill.readOnly && (
                                            <button type="button" className="settings-primary-action" onClick={() => void saveSkillEditor()}>
                                                <Check size={14} aria-hidden="true" />
                                                <span>{labels.skillsSave}</span>
                                            </button>
                                        )}
                                    </div>
                                </div>
                            </section>
                        ) : (
                            <section className="settings-card preference-section">
                                <div className="xratu-skills-toolbar">
                                    <div className="preference-search xratu-skills-search">
                                        <Search size={13} aria-hidden="true" />
                                        <input
                                            type="search"
                                            dir="auto"
                                            value={skillQuery}
                                            placeholder={labels.skillsSearchPlaceholder}
                                            aria-label={labels.skillsSearchPlaceholder}
                                            onChange={(e) => setSkillQuery(e.target.value)}
                                        />
                                        {skillQuery && (
                                            <button type="button" className="ghost-btn small" aria-label={labels.clearSearch} onClick={() => setSkillQuery('')}>
                                                <X size={12} />
                                            </button>
                                        )}
                                    </div>
                                    {renderProjectScopeBar()}
                                    <div className="desktop-eco-head-actions">
                                        <button type="button" className="ghost-btn small xratu-refresh-btn" aria-label={labels.refresh} title={labels.refresh} onClick={() => void refreshSkills()}>
                                            <RefreshCw size={13} aria-hidden="true" />
                                        </button>
                                        <button type="button" className="settings-primary-action" hidden={skills.length === 0} onClick={() => setShowNewSkill((v) => !v)}>
                                            <Plus size={13} aria-hidden="true" />
                                            <span>{labels.skillsNew}</span>
                                        </button>
                                    </div>
                                </div>

                                {showNewSkill && (
                                    <div className="xratu-plain-stack">
                                        <label className="desktop-field">
                                            <span>{labels.skillsNameLabel}</span>
                                            <input
                                                type="text"
                                                dir="ltr"
                                                placeholder="code-review"
                                                value={newSkillName}
                                                onChange={(e) => setNewSkillName(e.target.value)}
                                            />
                                        </label>
                                        <label className="desktop-field">
                                            <span>{labels.skillsDescLabel}</span>
                                            <input
                                                type="text"
                                                dir="auto"
                                                value={newSkillDesc}
                                                onChange={(e) => setNewSkillDesc(e.target.value)}
                                            />
                                        </label>
                                        <label className="desktop-field">
                                            <span>{labels.skillsBodyLabel}</span>
                                            <textarea
                                                rows={4}
                                                dir="auto"
                                                value={newSkillBody}
                                                onChange={(e) => setNewSkillBody(e.target.value)}
                                            />
                                        </label>
                                        <div className="desktop-eco-actions">
                                            <button type="button" className="settings-ghost-action" onClick={() => setShowNewSkill(false)}>
                                                {labels.cancel}
                                            </button>
                                            <button type="button" className="settings-primary-action" onClick={() => void createSkill()}>
                                                <Check size={14} aria-hidden="true" />
                                                <span>{labels.skillsCreate}</span>
                                            </button>
                                        </div>
                                    </div>
                                )}

                                <div className="xratu-settings-card" hidden={showNewSkill && skills.length === 0}>
                                    {filteredSkills.length === 0 ? (
                                        <SettingsEmptyState title={skills.length === 0 ? labels.skillsEmpty : labels.paletteNoResults}
                                            action={skills.length === 0 ? labels.skillsNew : labels.clearSearch}
                                            onAction={() => {
                                                if (skills.length === 0) setShowNewSkill(true);
                                                else setSkillQuery('');
                                            }} />
                                    ) : (
                                        <ul className="xratu-card-list">
                                            {filteredSkills.map((skill) => {
                                                const expanded = expandedSkillId === skill.id;
                                                const description = describeSkill(skill, language);
                                                return (
                                                    <li key={skill.id} className="xratu-skill-item">
                                                        <div className="xratu-settings-row">
                                                            <div className="xratu-settings-row-main">
                                                                <div className="desktop-eco-row-head">
                                                                    <strong dir="ltr">${skill.name}</strong>
                                                                    <span className={`desktop-eco-pill${skill.source === 'builtin' ? ' is-accent' : ''}`} dir={skill.source === 'builtin' ? 'auto' : 'ltr'}>
                                                                        {skill.source === 'builtin' ? labels.skillSourceBuiltin : skill.source}
                                                                    </span>
                                                                    {skill.market && <button className="desktop-market-link" dir="ltr"
                                                                        title={labels.marketFind} aria-label={labels.marketFind + ' ' + skill.name}
                                                                        onClick={() => { setMarketSkill(skill); setTab('market'); }}>
                                                                        <Store size={13} />{skill.market.source}
                                                                    </button>}
                                                                    {skill.shadowed && <span className="desktop-eco-pill">{labels.skillShadowed}</span>}
                                                                </div>
                                                                {description && (
                                                                    <p
                                                                        className={expanded ? 'xratu-settings-row-desc' : 'xratu-settings-row-desc is-clamped'}
                                                                        dir="auto"
                                                                    >
                                                                        {description}
                                                                    </p>
                                                                )}
                                                                {skill.error && <p className="desktop-eco-err" dir="ltr">{skill.error}</p>}
                                                            </div>
                                                            <div className="xratu-settings-row-control">
                                                                {description.length > 90 && (
                                                                    <button
                                                                        type="button"
                                                                        className="ghost-btn small"
                                                                        aria-expanded={expanded}
                                                                        aria-label={labels.skillsDetailsBtn}
                                                                        title={labels.skillsDetailsBtn}
                                                                        onClick={() => setExpandedSkillId(expanded ? null : skill.id)}
                                                                    >
                                                                        {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                                                                    </button>
                                                                )}
                                                                <button
                                                                    type="button"
                                                                    className="ghost-btn small"
                                                                    aria-label={`${labels.skillsEdit}: ${skill.name}`}
                                                                    title={labels.skillsEdit}
                                                                    onClick={() => void openSkillEditor(skill)}
                                                                >
                                                                    <Pencil size={13} />
                                                                </button>
                                                                {skill.source !== 'builtin' && (
                                                                    <button
                                                                        type="button"
                                                                        className="ghost-btn small"
                                                                        aria-label={`${labels.deleteConnection}: ${skill.name}`}
                                                                        title={labels.deleteConnection}
                                                                        onClick={() => setRemoveSkill(skill.dirPath)}
                                                                    >
                                                                        <Trash2 size={13} />
                                                                    </button>
                                                                )}
                                                                <SettingsSwitch
                                                                    checked={skill.enabled}
                                                                    disabled={Boolean(skill.error || skill.shadowed)}
                                                                    label={`$${skill.name}`}
                                                                    onChange={async (next) => {
                                                                        const revision = skillsRevision.current;
                                                                        const res = await window.workspace.toggleSkill(skill.id, next, activeProject?.id).catch(() => undefined);
                                                                        if (selectedScope.current !== activeProject?.id) return;
                                                                        if (revision !== skillsRevision.current) return void refreshSkills();
                                                                        if (res?.status === 'skillsState') setSkills(res.skills);
                                                                    }}
                                                                />
                                                            </div>
                                                        </div>
                                                        {removeSkill === skill.dirPath && <div className="xratu-settings-subpanel">
                                                            <strong>{labels.marketRemove}</strong>
                                                            <code dir="ltr" className="desktop-eco-endpoint">{skill.dirPath}</code>
                                                            <div className="desktop-eco-actions">
                                                                <button className="settings-ghost-action" onClick={() => setRemoveSkill(undefined)}>{labels.cancel}</button>
                                                                <button className="settings-ghost-action is-danger" onClick={async () => {
                                                                    const revision = skillsRevision.current;
                                                                    setRemoveSkill(undefined);
                                                                    const res = await window.workspace.deleteSkill(skill.dirPath, activeProject?.id).catch(() => undefined);
                                                                    if (selectedScope.current !== activeProject?.id) return;
                                                                    if (revision !== skillsRevision.current) return void refreshSkills();
                                                                    if (res?.status === 'skillsState') setSkills(res.skills);
                                                                    else setError(labels.invalidRequest);
                                                                }}>{labels.deleteConnection}</button>
                                                            </div>
                                                        </div>}
                                                    </li>
                                                );
                                            })}
                                        </ul>
                                    )}
                                </div>
                            </section>
                        )}
                    </>
                )}

                {tab === 'rules' && (
                    <section className="settings-card preference-section">
                        <div className="settings-section-head">
                            <span className="desktop-section-title-icon">
                                <h3>{labels.globalInstructionsTitle}</h3>
                                <InfoTip text={labels.globalInstructionsHelp} />
                            </span>
                            <button type="button" className="settings-primary-action" disabled={savingGlobalInstructions} onClick={() => void saveGlobalInstructions()}>
                                <Check size={13} aria-hidden="true" />
                                <span>{labels.instructionsSave}</span>
                            </button>
                        </div>
                        <textarea
                            className="desktop-eco-code-area xratu-memory-textarea"
                            rows={10}
                            dir="auto"
                            aria-label={labels.globalInstructionsTitle}
                            placeholder={labels.globalInstructionsPlaceholder}
                            value={globalInstructionsDraft}
                            onChange={(e) => {
                                instructionsRevision.current++;
                                setGlobalInstructionsDraft(e.target.value);
                            }}
                        />
                    </section>
                )}

                {tab === 'hooks' && (
                    <>
                        {renderProjectScopeBar()}
                        {activeProject && (
                            <section className="settings-card preference-section">
                                <div className="xratu-settings-card">
                                    <SettingsRow
                                        title={labels.hooksTrustProjectTitle}
                                        info={labels.hooksTrustProjectHelp}
                                        control={(
                                            <SettingsSwitch
                                                checked={trustProjectHooks}
                                                label={labels.hooksTrustProjectTitle}
                                                onChange={(next) => void toggleProjectHooksTrust(next)}
                                            />
                                        )}
                                    />
                                </div>
                            </section>
                        )}

                        <section className="settings-card preference-section">
                            <div className="settings-section-head">
                                <h3>{labels.hooksTitle}</h3>
                                <button type="button" className="settings-primary-action" hidden={globalHooks.length + projectHooks.length === 0} onClick={() => setShowNewHook((v) => !v)}>
                                    <Plus size={13} aria-hidden="true" />
                                    <span>{labels.hooksAdd}</span>
                                </button>
                            </div>

                            {showNewHook && (
                                <div className="desktop-eco-inline-form xratu-settings-card">
                                    <div className="desktop-eco-grid">
                                        <div className="desktop-field">
                                            <span>{labels.hooksEventLabel}</span>
                                            <Dropdown
                                                label={labels.hooksEventLabel}
                                                value={hookEvent}
                                                options={[
                                                    { value: 'PreToolUse', label: 'PreToolUse' },
                                                    { value: 'PostToolUse', label: 'PostToolUse' },
                                                    { value: 'Stop', label: 'Stop' },
                                                    { value: 'Notification', label: 'Notification' },
                                                ]}
                                                onChange={(val) => setHookEvent(val as DesktopHookEvent)}
                                            />
                                        </div>
                                        {activeProject && (
                                            <div className="desktop-field">
                                                <span>{labels.scopeLabel}</span>
                                                <Dropdown
                                                    label={labels.scopeLabel}
                                                    value={hookTarget}
                                                    options={[
                                                        { value: 'global', label: labels.mcpScopeGlobal },
                                                        { value: 'project', label: '.xratu/hooks.json' },
                                                    ]}
                                                    onChange={(val) => setHookTarget(val as 'global' | 'project')}
                                                />
                                            </div>
                                        )}
                                    </div>
                                    {(hookEvent === 'PreToolUse' || hookEvent === 'PostToolUse') && (
                                        <label className="desktop-field">
                                            <span>{labels.hooksMatcherLabel}</span>
                                            <input
                                                type="text"
                                                dir="ltr"
                                                value={hookMatcher}
                                                placeholder="edit_file|write_file"
                                                onChange={(e) => setHookMatcher(e.target.value)}
                                            />
                                        </label>
                                    )}
                                    <label className="desktop-field">
                                        <span>{labels.hooksCommandLabel}</span>
                                        <input
                                            type="text"
                                            dir="ltr"
                                            value={hookCommand}
                                            placeholder="npx prettier --write ..."
                                            onChange={(e) => setHookCommand(e.target.value)}
                                        />
                                    </label>
                                    <div className="desktop-eco-grid">
                                        <label className="desktop-field">
                                            <span>{labels.hooksLabelField}</span>
                                            <input
                                                type="text"
                                                dir="auto"
                                                value={hookLabel}
                                                onChange={(e) => setHookLabel(e.target.value)}
                                            />
                                        </label>
                                        <label className="desktop-field">
                                            <span>{labels.hooksTimeoutLabel}</span>
                                            <input
                                                type="number"
                                                dir="ltr"
                                                min={200}
                                                max={60000}
                                                value={hookTimeout}
                                                onChange={(e) => setHookTimeout(e.target.value)}
                                            />
                                        </label>
                                    </div>
                                    <div className="desktop-eco-actions">
                                        <button type="button" className="settings-ghost-action" onClick={() => setShowNewHook(false)}>
                                            {labels.cancel}
                                        </button>
                                        <button type="button" className="settings-primary-action" onClick={() => void addHook()}>
                                            <Check size={14} aria-hidden="true" />
                                            <span>{labels.hooksAdd}</span>
                                        </button>
                                    </div>
                                </div>
                            )}

                            {hookTestResult && (
                                <div className={`desktop-eco-test-result${hookTestResult.blocked ? ' is-blocked' : ''}`} role="status">
                                    <strong>
                                        {hookTestResult.blocked ? labels.hooksBlocked : labels.hooksAllowed}
                                        {' · '}exit {hookTestResult.exitCode ?? '-'} · {hookTestResult.durationMs}ms
                                    </strong>
                                    {hookTestResult.reason && <p dir="auto">{hookTestResult.reason}</p>}
                                    {(hookTestResult.stdout || hookTestResult.stderr) && (
                                        <pre dir="ltr">{hookTestResult.stdout || hookTestResult.stderr}</pre>
                                    )}
                                </div>
                            )}

                            <div className="xratu-settings-card" hidden={showNewHook && globalHooks.length + projectHooks.length === 0}>
                                {globalHooks.length === 0 && projectHooks.length === 0 ? (
                                    <SettingsEmptyState title={labels.hooksEmpty} action={labels.hooksAdd} onAction={() => setShowNewHook(true)} />
                                ) : (
                                    <ul className="xratu-card-list">
                                        {[
                                            ...globalHooks.map((h) => ({ ...h, source: 'global' as const })),
                                            ...projectHooks.map((h) => ({ ...h, source: 'project' as const })),
                                        ].map((hook) => (
                                            <li key={`${hook.source}:${hook.id}`} className="xratu-settings-row">
                                                <div className="xratu-settings-row-main">
                                                    <div className="desktop-eco-row-head">
                                                        <span className="desktop-eco-status is-connected" dir="ltr">{hook.event}</span>
                                                        {hook.matcher && <span className="desktop-eco-pill" dir="ltr">{hook.matcher}</span>}
                                                        <span className="desktop-eco-pill">{hook.source === 'global' ? labels.mcpScopeGlobal : '.xratu/hooks.json'}</span>
                                                        {hook.label && <strong dir="auto">{hook.label}</strong>}
                                                    </div>
                                                    <code className="desktop-eco-endpoint" dir="ltr">{hook.command}</code>
                                                </div>
                                                <div className="xratu-settings-row-control">
                                                    <button
                                                        type="button"
                                                        className="settings-ghost-action"
                                                        disabled={testingHookId === hook.id}
                                                        onClick={() => {
                                                            const cleanHook: DesktopHookEntry = {
                                                                id: hook.id,
                                                                event: hook.event,
                                                                command: hook.command,
                                                                ...(hook.matcher ? { matcher: hook.matcher } : {}),
                                                                ...(hook.label ? { label: hook.label } : {}),
                                                                ...(hook.timeoutMs ? { timeoutMs: hook.timeoutMs } : {}),
                                                                enabled: hook.enabled,
                                                            };
                                                            void runHookTest(cleanHook);
                                                        }}
                                                    >
                                                        <Play size={12} aria-hidden="true" />
                                                        <span>{labels.hooksTest}</span>
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="ghost-btn small"
                                                        aria-label={labels.deleteConnection}
                                                        onClick={() => void removeHook(hook.source, hook.id)}
                                                    >
                                                        <Trash2 size={13} />
                                                    </button>
                                                    <SettingsSwitch
                                                        checked={hook.enabled !== false}
                                                        label={hook.label || hook.command}
                                                        onChange={() => void toggleHook(hook.source, hook.id)}
                                                    />
                                                </div>
                                            </li>
                                        ))}
                                    </ul>
                                )}
                            </div>
                        </section>
                    </>
                )}
                </MotionTransitionPanel>
            </div>
        </section>
    );
}
