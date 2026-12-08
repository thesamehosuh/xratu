import { Play, Plus, Radar, ShieldCheck, Terminal, Trash2 } from 'lucide-react';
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
    const [scriptName, setScriptName] = useState('');
    const [scriptCmd, setScriptCmd] = useState('');
    const [scriptOnWt, setScriptOnWt] = useState(false);
    const [detecting, setDetecting] = useState(false);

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
    const scripts = project.scripts ?? [];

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

    const saveScripts = async (next: ProjectScript[]) => {
        const res = await window.workspace.saveProjectScripts(project.id, next);
        if (res.status === 'ok') onSnapshotChange(res.snapshot);
    };

    const handleAddScript = async () => {
        const name = scriptName.trim();
        const command = scriptCmd.trim();
        if (!name || !command) return;
        await saveScripts([
            ...scripts,
            {
                id: `script-${Date.now().toString(36)}`,
                name,
                command,
                icon: 'play',
                ...(scriptOnWt ? { runOnWorktreeCreate: true } : {}),
            },
        ]);
        setScriptName('');
        setScriptCmd('');
        setScriptOnWt(false);
    };

    const handleDetect = async () => {
        setDetecting(true);
        try {
            const res = await window.workspace.detectProjectScripts(project.id, project.sessionId);
            if (res.status === 'detectedScripts' && res.scripts.length > 0) {
                const existing = new Set(scripts.map((s) => s.command));
                const merged = [...scripts, ...res.scripts.filter((s) => !existing.has(s.command))].slice(0, 32);
                await saveScripts(merged);
            }
        } finally {
            setDetecting(false);
        }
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

                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <Terminal size={14} aria-hidden="true" />
                            <h3>{labels.scriptsTitle}</h3>
                        </span>
                        <button
                            type="button"
                            className="settings-ghost-action"
                            disabled={detecting}
                            onClick={() => { void handleDetect(); }}
                        >
                            <Radar size={13} />
                            <span>{labels.detectScripts}</span>
                        </button>
                    </div>
                    <div className="xratu-settings-card">
                        {scripts.length > 0 && (
                            <ul className="xratu-card-list">
                                {scripts.map((script) => (
                                    <li key={script.id} className="xratu-settings-row">
                                        <div className="xratu-settings-row-main">
                                            <div className="desktop-eco-row-head">
                                                <Play size={12} aria-hidden="true" />
                                                <strong>{script.name}</strong>
                                                {script.runOnWorktreeCreate && (
                                                    <span className="desktop-eco-pill is-accent">{labels.gitWorktreeLabel}</span>
                                                )}
                                            </div>
                                            <code className="desktop-eco-endpoint" dir="ltr">{script.command}</code>
                                        </div>
                                        <div className="xratu-settings-row-control">
                                            <button
                                                type="button"
                                                className="ghost-btn small"
                                                aria-label={`${labels.deleteConnection}: ${script.name}`}
                                                title={labels.deleteConnection}
                                                onClick={() => { void saveScripts(scripts.filter((s) => s.id !== script.id)); }}
                                            >
                                                <Trash2 size={13} />
                                            </button>
                                        </div>
                                    </li>
                                ))}
                            </ul>
                        )}
                        <form
                            className={`xratu-perm-script-form${scripts.length > 0 ? ' has-top-divider' : ''}`}
                            onSubmit={(e) => { e.preventDefault(); void handleAddScript(); }}
                        >
                            <div className="desktop-field-grid">
                                <div className="desktop-field">
                                    <label htmlFor="desktop-script-name">{labels.scriptName}</label>
                                    <input
                                        id="desktop-script-name"
                                        type="text"
                                        value={scriptName}
                                        placeholder="dev"
                                        onChange={(e) => setScriptName(e.target.value)}
                                    />
                                </div>
                                <div className="desktop-field">
                                    <label htmlFor="desktop-script-cmd">{labels.scriptCommand}</label>
                                    <input
                                        id="desktop-script-cmd"
                                        type="text"
                                        dir="ltr"
                                        value={scriptCmd}
                                        placeholder="npm run dev"
                                        onChange={(e) => setScriptCmd(e.target.value)}
                                    />
                                </div>
                            </div>
                            <div className="xratu-perm-script-foot">
                                <div className="desktop-ws-check-row">
                                    <SettingsSwitch
                                        checked={scriptOnWt}
                                        label={labels.scriptRunOnWorktree}
                                        onChange={setScriptOnWt}
                                    />
                                    <span>{labels.scriptRunOnWorktree}</span>
                                </div>
                                <button
                                    type="submit"
                                    className="settings-primary-action"
                                    disabled={!scriptName.trim() || !scriptCmd.trim()}
                                >
                                    <Plus size={13} />
                                    <span>{labels.addScript}</span>
                                </button>
                            </div>
                        </form>
                    </div>
                </section>
            </div>
        </section>
    );
}
