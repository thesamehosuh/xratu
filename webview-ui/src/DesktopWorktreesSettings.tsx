import { Check, GitBranch, RefreshCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { Locale, ProjectedProject, Snapshot } from '../../desktop/shared/contracts';
import { strings } from '../../desktop/shared/strings';
import type { WorktreeInfo } from '../../desktop/shared/workbench-contracts';
import { defaultDesktopPrefs, type DesktopPrefs } from '../../desktop/shared/workflow-contracts';
import { SettingsEmptyState, SettingsRow, SettingsSwitch } from './components/SettingsControls';

export function DesktopWorktreesSettings({
    language,
    project,
    snapshot,
    desktopPrefs,
    onSnapshotChange,
    onUpdateDesktopPrefs,
    onSavedToast,
    onOpenProject,
    onOpenWorkspace,
}: {
    language: Locale;
    project?: ProjectedProject;
    snapshot?: Snapshot;
    desktopPrefs?: DesktopPrefs;
    onSnapshotChange: (next: Snapshot) => void;
    onUpdateDesktopPrefs?: (patch: Partial<DesktopPrefs>) => Promise<void>;
    onSavedToast?: (message?: string) => void;
    onOpenProject: () => void;
    onOpenWorkspace?: () => void;
}) {
    const labels = strings[language];
    const prefs: DesktopPrefs = desktopPrefs ?? snapshot?.desktopPrefs ?? defaultDesktopPrefs;
    const [prefixDraft, setPrefixDraft] = useState(prefs.worktreeBranchPrefix);
    const [saving, setSaving] = useState(false);
    const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
    const [loadingWt, setLoadingWt] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        setPrefixDraft(prefs.worktreeBranchPrefix);
    }, [prefs.worktreeBranchPrefix]);

    const refreshWorktrees = useCallback(async () => {
        if (!project) {
            setWorktrees([]);
            return;
        }
        setLoadingWt(true);
        setError(null);
        try {
            const reply = await window.workspace.listWorktrees(project.id);
            if (reply.status === 'worktrees') setWorktrees(reply.worktrees);
            else setWorktrees([]);
        } catch {
            setWorktrees([]);
        } finally {
            setLoadingWt(false);
        }
    }, [project]);

    useEffect(() => {
        void refreshWorktrees();
    }, [refreshWorktrees]);

    const updatePrefs = async (patch: Partial<DesktopPrefs>) => {
        setSaving(true);
        setError(null);
        try {
            if (onUpdateDesktopPrefs) {
                await onUpdateDesktopPrefs(patch);
                return;
            }
            const reply = await window.workspace.saveDesktopPrefs({ ...prefs, ...patch });
            if (reply.status === 'ok') {
                onSnapshotChange(reply.snapshot);
                onSavedToast?.();
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } finally {
            setSaving(false);
        }
    };

    const savePrefix = () => {
        const clean = prefixDraft.trim().replace(/[^a-zA-Z0-9._-]/g, '');
        if (!clean) return;
        setPrefixDraft(clean);
        void updatePrefs({ worktreeBranchPrefix: clean });
    };

    const handleRemove = async (worktreePath: string) => {
        if (!project) return;
        setSaving(true);
        setError(null);
        try {
            const reply = await window.workspace.removeWorktree(project.id, worktreePath, false);
            if (reply.status === 'worktrees') {
                setWorktrees(reply.worktrees);
                onSavedToast?.(labels.worktreesRemovedNotice);
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } finally {
            setSaving(false);
        }
    };

    const dirtyPrefix = prefixDraft.trim() !== prefs.worktreeBranchPrefix;
    const previewPrefix = prefixDraft.trim().replace(/[^a-zA-Z0-9._-]/g, '') || 'xratu';

    return (
        <section className="settings-page preferences-page">
            <div className="settings-scroll xratu-settings-top" aria-busy={saving || loadingWt}>
                {error && <div className="settings-status error" role="alert">{error}</div>}

                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <GitBranch size={14} aria-hidden="true" />
                            <h3>{labels.worktreesDefaultsTitle}</h3>
                        </span>
                    </div>
                    <div className="preference-group xratu-settings-card">
                        <SettingsRow
                            title={labels.worktreesBranchPrefixTitle}
                            info={labels.worktreesBranchPrefixHelp}
                            htmlFor="worktree-branch-prefix"
                            badge={(
                                <span className="xratu-branch-preview" dir="ltr">
                                    <GitBranch size={11} aria-hidden="true" />
                                    <code>{previewPrefix}/fix-auth</code>
                                </span>
                            )}
                            control={(
                                <div className="xratu-inline-input-group">
                                    <input
                                        id="worktree-branch-prefix"
                                        type="text"
                                        dir="ltr"
                                        className="xratu-compact-input"
                                        value={prefixDraft}
                                        maxLength={40}
                                        placeholder="xratu"
                                        onChange={(e) => setPrefixDraft(e.target.value)}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter') {
                                                e.preventDefault();
                                                savePrefix();
                                            }
                                        }}
                                    />
                                    <button
                                        type="button"
                                        className="settings-primary-action"
                                        disabled={saving || !dirtyPrefix || !prefixDraft.trim()}
                                        onClick={savePrefix}
                                    >
                                        <Check size={12} />
                                        <span>{labels.saveChanges}</span>
                                    </button>
                                </div>
                            )}
                        />
                        <SettingsRow
                            title={labels.worktreesRunSetupTitle}
                            info={labels.worktreesRunSetupHelp}
                            control={(
                                <SettingsSwitch
                                    checked={prefs.worktreeRunSetupScripts}
                                    disabled={saving}
                                    label={labels.worktreesRunSetupTitle}
                                    onChange={(next) => void updatePrefs({ worktreeRunSetupScripts: next })}
                                />
                            )}
                        />
                    </div>
                </section>

                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <h3>{labels.worktreesActiveListTitle}</h3>
                        {worktrees.length > 0 && (
                            <button
                                type="button"
                                className="ghost-btn small xratu-refresh-btn"
                                disabled={loadingWt}
                                aria-label={labels.refresh}
                                title={labels.refresh}
                                onClick={() => void refreshWorktrees()}
                            >
                                <RefreshCw size={13} className={loadingWt ? 'spinning' : undefined} />
                            </button>
                        )}
                    </div>
                    <div className="preference-group xratu-settings-card">
                        {!project ? (
                            <SettingsEmptyState title={labels.settingsNoProject} action={labels.addProjectTitle} onAction={onOpenProject} />
                        ) : loadingWt ? (
                            <p className="desktop-settings-status xratu-card-pad" role="status">{labels.loading}</p>
                        ) : worktrees.length === 0 ? (
                            <SettingsEmptyState title={labels.worktreesNoneActive} action={onOpenWorkspace ? labels.workspaceContext : labels.refresh} onAction={onOpenWorkspace ?? refreshWorktrees} />
                        ) : (
                            <ul className="xratu-card-list">
                                {worktrees.map((wt) => (
                                    <li key={wt.path} className="xratu-settings-row">
                                        <div className="xratu-settings-row-main">
                                            <div className="desktop-eco-row-head">
                                                <GitBranch size={13} aria-hidden="true" />
                                                <strong dir="ltr">{wt.branch || (wt.head ? wt.head.slice(0, 8) : 'HEAD')}</strong>
                                                {wt.isPrimary && (
                                                    <span className="desktop-eco-status is-connected">{labels.worktreesPrimaryBadge}</span>
                                                )}
                                            </div>
                                            <code className="desktop-eco-endpoint" dir="ltr">{wt.path}</code>
                                        </div>
                                        {!wt.isPrimary && (
                                            <div className="xratu-settings-row-control">
                                                <button
                                                    type="button"
                                                    className="settings-ghost-action is-danger"
                                                    disabled={saving}
                                                    onClick={() => void handleRemove(wt.path)}
                                                >
                                                    <Trash2 size={12} />
                                                    <span>{labels.worktreesRemoveBtn}</span>
                                                </button>
                                            </div>
                                        )}
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                </section>
            </div>
        </section>
    );
}
