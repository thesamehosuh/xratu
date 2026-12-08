import { Check, FileDiff, GitPullRequest } from 'lucide-react';
import { useState } from 'react';
import type { Locale, Snapshot } from '../../desktop/shared/contracts';
import { strings } from '../../desktop/shared/strings';
import { defaultDesktopPrefs, type DesktopPrefs } from '../../desktop/shared/workflow-contracts';
import { InfoTip, SettingsRow, SettingsSwitch } from './components/SettingsControls';

export function DesktopDiffsPrSettings({
    language,
    snapshot,
    onSnapshotChange,
    onSavedToast,
}: {
    language: Locale;
    snapshot?: Snapshot;
    onSnapshotChange: (next: Snapshot) => void;
    onSavedToast?: () => void;
}) {
    const labels = strings[language];
    const prefs: DesktopPrefs = snapshot?.desktopPrefs ?? defaultDesktopPrefs;
    const [saving, setSaving] = useState(false);

    const update = async (patch: Partial<DesktopPrefs>) => {
        setSaving(true);
        try {
            const reply = await window.workspace.saveDesktopPrefs({ ...prefs, ...patch });
            if (reply.status === 'ok') {
                onSnapshotChange(reply.snapshot);
                onSavedToast?.();
            }
        } finally {
            setSaving(false);
        }
    };

    return (
        <section className="settings-page preferences-page">
            <div className="settings-scroll xratu-settings-top" aria-busy={saving}>
                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <FileDiff size={14} aria-hidden="true" />
                            <h3>{labels.diffsSectionTitle}</h3>
                        </span>
                    </div>
                    <div className="preference-group xratu-settings-card">
                        <div className="xratu-visual-row">
                            <div className="xratu-settings-row-main">
                                <span className="xratu-settings-row-head">
                                    <strong className="xratu-settings-row-title">{labels.diffsDefaultLayoutTitle}</strong>
                                    <InfoTip text={labels.diffsDefaultLayoutHelp} />
                                </span>
                            </div>
                            <div id="diffs-default-layout" className="xratu-visual-tiles is-two" role="radiogroup" aria-label={labels.diffsDefaultLayoutTitle}>
                                <button
                                    type="button"
                                    role="radio"
                                    aria-checked={prefs.diffLayout === 'unified'}
                                    disabled={saving}
                                    className={`xratu-visual-tile${prefs.diffLayout === 'unified' ? ' active' : ''}`}
                                    onClick={() => void update({ diffLayout: 'unified' })}
                                >
                                    <span className="xratu-diff-wireframe is-unified" aria-hidden="true">
                                        <span className="wf-line wf-ctx" />
                                        <span className="wf-line wf-del" />
                                        <span className="wf-line wf-add" />
                                        <span className="wf-line wf-ctx short" />
                                    </span>
                                    <span className="xratu-visual-tile-foot">
                                        <span>{labels.diffUnified}</span>
                                        {prefs.diffLayout === 'unified' && <Check size={12} />}
                                    </span>
                                </button>
                                <button
                                    type="button"
                                    role="radio"
                                    aria-checked={prefs.diffLayout === 'split'}
                                    disabled={saving}
                                    className={`xratu-visual-tile${prefs.diffLayout === 'split' ? ' active' : ''}`}
                                    onClick={() => void update({ diffLayout: 'split' })}
                                >
                                    <span className="xratu-diff-wireframe is-split" aria-hidden="true">
                                        <span className="wf-col">
                                            <span className="wf-line wf-ctx" />
                                            <span className="wf-line wf-del" />
                                            <span className="wf-line wf-ctx short" />
                                        </span>
                                        <span className="wf-col">
                                            <span className="wf-line wf-ctx" />
                                            <span className="wf-line wf-add" />
                                            <span className="wf-line wf-ctx short" />
                                        </span>
                                    </span>
                                    <span className="xratu-visual-tile-foot">
                                        <span>{labels.diffSplit}</span>
                                        {prefs.diffLayout === 'split' && <Check size={12} />}
                                    </span>
                                </button>
                            </div>
                        </div>
                        <SettingsRow
                            title={labels.diffsHideWhitespaceTitle}
                            info={labels.diffsHideWhitespaceHelp}
                            control={(
                                <SettingsSwitch
                                    checked={prefs.diffHideWhitespace}
                                    disabled={saving}
                                    label={labels.diffsHideWhitespaceTitle}
                                    onChange={(next) => void update({ diffHideWhitespace: next })}
                                />
                            )}
                        />
                    </div>
                </section>

                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <GitPullRequest size={14} aria-hidden="true" />
                            <h3>{labels.prsSectionTitle}</h3>
                        </span>
                    </div>
                    <div className="preference-group xratu-settings-card">
                        <SettingsRow
                            title={labels.prsAutoWatchTitle}
                            info={labels.prsAutoWatchHelp}
                            control={(
                                <SettingsSwitch
                                    checked={prefs.autoWatchPrs}
                                    disabled={saving}
                                    label={labels.prsAutoWatchTitle}
                                    onChange={(next) => void update({ autoWatchPrs: next })}
                                />
                            )}
                        />
                    </div>
                </section>
            </div>
        </section>
    );
}
