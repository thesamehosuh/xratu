import { Pencil, Play, Plus, Radar, ShieldCheck, Terminal, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import type { Locale, ProjectedProject, Snapshot } from '../../desktop/shared/contracts';
import { strings } from '../../desktop/shared/strings';
import type { ProjectApprovalRule, ProjectScript } from '../../desktop/shared/workbench-contracts';
import { InfoTip, SettingsEmptyState, SettingsSwitch } from './components/SettingsControls';

export function DesktopPermissionsSettings({
    language,
    project,
    onSnapshotChange,
    onOpenProject,
}: {
    language: Locale;
    project?: ProjectedProject;
    onSnapshotChange: (next: Snapshot) => void;
    onOpenProject: () => void;
}) {
    const labels = strings[language];
    const [ruleScope, setRuleScope] = useState('');
    if (!project) {
        return (
            <section className="settings-page preferences-page">
                <div className="settings-scroll">
                    <div className="xratu-settings-card">
                        <SettingsEmptyState title={labels.settingsNoProject} action={labels.addProjectTitle} onAction={onOpenProject} />
                    </div>
                </div>
            </section>
        );
    }

    const rules = project.approvalRules ?? [];


    const saveRules = async (next: ProjectApprovalRule[]) => {
        const res = await window.workspace.saveProjectApprovalRules(project.id, next);
        if (res.status === 'ok') onSnapshotChange(res.snapshot);
    };

    const handleAddRule = async () => {
        const scope = ruleScope.trim();
        if (!scope) return;
        if (rules.some((r) => r.scope === scope)) {
            setRuleScope('');
            return;
        }
        const label = scope.startsWith('cmd:') ? `Command: ${scope.slice(4)}` : scope;
        await saveRules([
            ...rules,
            { id: `rule-${Date.now().toString(36)}`, scope, label, createdAt: Date.now() },
        ]);
        setRuleScope('');
    };

    return (
        <section className="settings-page preferences-page">
            <div className="settings-scroll xratu-settings-top">
                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <ShieldCheck size={14} aria-hidden="true" />
                            <h3>{labels.projectApprovalRulesTitle}</h3>
                            <InfoTip text={labels.projectApprovalRulesHint} />
                        </span>
                    </div>
                    <div className="xratu-settings-card">
                        {rules.length > 0 && (
                            <ul className="xratu-card-list">
                                {rules.map((rule) => (
                                    <li key={rule.id} className="xratu-settings-row">
                                        <div className="xratu-settings-row-main">
                                            <div className="desktop-eco-row-head">
                                                <ShieldCheck size={13} aria-hidden="true" />
                                                <strong>{rule.label}</strong>
                                                <code className="desktop-eco-pill" dir="ltr">{rule.scope}</code>
                                            </div>
                                        </div>
                                        <div className="xratu-settings-row-control">
                                            <button
                                                type="button"
                                                className="settings-ghost-action is-danger"
                                                onClick={() => { void saveRules(rules.filter((r) => r.id !== rule.id)); }}
                                            >
                                                <Trash2 size={12} />
                                                <span>{labels.revokeGrant}</span>
                                            </button>
                                        </div>
                                    </li>
                                ))}
                            </ul>
                        )}
                        <form
                            className={`xratu-perm-add-bar${rules.length > 0 ? ' has-top-divider' : ''}`}
                            onSubmit={(e) => { e.preventDefault(); void handleAddRule(); }}
                        >
                            <input
                                type="text"
                                dir="ltr"
                                value={ruleScope}
                                placeholder={labels.approvalRuleScopePlaceholder}
                                aria-label={labels.approvalRuleScopePlaceholder}
                                onChange={(e) => setRuleScope(e.target.value)}
                            />
                            <button
                                type="submit"
                                className="settings-primary-action"
                                disabled={!ruleScope.trim()}
                            >
                                <Plus size={13} />
                                <span>{labels.addApprovalRule}</span>
                            </button>
                        </form>
                    </div>
                </section>

                <ProjectScripts key={project.id} language={language} project={project} onSnapshotChange={onSnapshotChange} />
            </div>
        </section>
    );
}

export function ProjectScripts({ project, language, onSnapshotChange }: {
    project: ProjectedProject;
    language: Locale;
    onSnapshotChange: (snapshot: Snapshot) => void;
}) {
    const l = strings[language];
    const scripts = project.scripts ?? [];
    const [draft, setDraft] = useState<ProjectScript>();
    const [found, setFound] = useState<ProjectScript[]>([]);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState('');
    const save = async (next: ProjectScript[]) => {
        setBusy(true);
        setNotice('');
        try {
            const reply = await window.workspace.saveProjectScripts(project.id, next);
            if (reply.status === 'ok') {
                onSnapshotChange(reply.snapshot);
                setDraft(undefined);
                setFound(list => list.filter(entry => !next.some(item => item.command === entry.command)));
            } else setNotice(reply.status === 'error' ? l[reply.code] : l.invalidRequest);
        } catch { setNotice(l.invalidRequest); }
        finally { setBusy(false); }
    };
    const detect = async (source: 't3' | 'package') => {
        setBusy(true);
        setNotice('');
        setFound([]);
        try {
            const reply = await window.workspace.detectProjectScripts(project.id, undefined, source);
            if (reply.status !== 'detectedScripts') {
                setNotice(source === 't3' ? l.projectImportError : l.invalidRequest);
                return;
            }
            const list = reply.scripts.filter(item => !scripts.some(script => script.command === item.command));
            setFound(list);
            if (!list.length) setNotice(l.projectNoActions);
        } catch { setNotice(l.serviceUnavailable); }
        finally { setBusy(false); }
    };
    return <section className="settings-card preference-section">
        <div className="settings-section-head">
            <span className="desktop-section-title-icon"><Terminal size={14} /><h3>{l.scriptsTitle}</h3></span>
            <div className="desktop-eco-head-actions">
                <button type="button" className="settings-ghost-action" disabled={busy || !!draft} onClick={() => void detect('package')}>
                    <Radar size={13} />{l.detectScripts}
                </button>
                <button type="button" className="settings-ghost-action" disabled={busy || !!draft} onClick={() => void detect('t3')}>{l.projectImport}</button>
            </div>
        </div>
        {notice && <p className="settings-status" role="status">{notice}</p>}
        <div className="xratu-settings-card" aria-busy={busy}>
            {found.length > 0 && <div className="xratu-settings-row">
                <p className="xratu-settings-row-desc">{l.projectReview}</p>
                <button className="ghost-btn small" aria-label={l.close} onClick={() => setFound([])}><X size={14} /></button>
            </div>}
            {[...found, ...scripts].map(item => {
                const candidate = found.includes(item);
                return <div key={String(candidate) + item.id} className="xratu-settings-row">
                    <div className="xratu-settings-row-main">
                        <div className="desktop-eco-row-head">
                            <Play size={12} /><strong dir="auto">{item.name}</strong>
                            {item.runOnWorktreeCreate && <span className="desktop-eco-pill is-accent">{l.gitWorktreeLabel}</span>}
                        </div>
                        <code className="desktop-eco-endpoint" dir="ltr">{item.command}</code>
                    </div>
                    <div className="xratu-settings-row-control">
                        <button className="ghost-btn small" disabled={busy || !!draft}
                            aria-label={`${candidate ? l.addScript : l.edit} ${item.name}`}
                            onClick={() => setDraft(candidate ? { ...item, id: crypto.randomUUID() } : item)}>
                            {candidate ? <Plus size={14} /> : <Pencil size={14} />}
                        </button>
                        {!candidate && <button className="ghost-btn small" aria-label={`${l.projectRemoveScript} ${item.name}`}
                            disabled={busy || !!draft} onClick={() => void save(scripts.filter(script => script.id !== item.id))}>
                            <Trash2 size={13} />
                        </button>}
                    </div>
                </div>;
            })}
            {draft ? <form className="xratu-perm-script-form has-top-divider" onSubmit={event => {
                event.preventDefault();
                void save(scripts.some(s => s.id === draft.id)
                    ? scripts.map(s => s.id === draft.id ? draft : s) : [...scripts, draft]);
            }}>
                <div className="desktop-field-grid">
                    <label className="desktop-field">{l.scriptName}
                        <input disabled={busy} autoFocus dir="auto" maxLength={64} value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} />
                    </label>
                    <label className="desktop-field">{l.scriptCommand}
                        <input disabled={busy} dir="ltr" maxLength={2048} value={draft.command} onChange={event => setDraft({ ...draft, command: event.target.value })} />
                    </label>
                </div>
                <div className="xratu-perm-script-foot">
                    <div className="desktop-ws-check-row">
                        <SettingsSwitch disabled={busy} checked={!!draft.runOnWorktreeCreate} label={l.scriptRunOnWorktree}
                            onChange={value => setDraft({ ...draft, runOnWorktreeCreate: value })} />
                        {l.scriptRunOnWorktree}
                    </div>
                    <button className="settings-ghost-action" type="button" onClick={() => setDraft(undefined)}>{l.cancel}</button>
                    <button className="settings-primary-action" type="submit" disabled={busy || !draft.name.trim() || !draft.command.trim()}>{l.projectSave}</button>
                </div>
            </form> : <div className="xratu-settings-row">
                <button className="settings-ghost-action" disabled={busy}
                    onClick={() => setDraft({ id: crypto.randomUUID(), name: '', command: '', icon: 'play' })}>
                    <Plus size={13} />{l.addScript}
                </button>
            </div>}
        </div>
    </section>;
}
