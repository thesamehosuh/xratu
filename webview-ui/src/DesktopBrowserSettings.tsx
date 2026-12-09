import { Check, Globe, Maximize2, Monitor, Smartphone } from 'lucide-react';
import { useState } from 'react';
import type { Locale, Snapshot } from '../../desktop/shared/contracts';
import { strings } from '../../desktop/shared/strings';
import { defaultDesktopPrefs, type DesktopPrefs } from '../../desktop/shared/workflow-contracts';
import { InfoTip, SettingsRow, SettingsSwitch } from './components/SettingsControls';

export function DesktopBrowserSettings({
    language,
    snapshot,
    desktopPrefs,
    onSnapshotChange,
    onUpdateDesktopPrefs,
    onSavedToast,
}: {
    language: Locale;
    snapshot?: Snapshot;
    desktopPrefs?: DesktopPrefs;
    onSnapshotChange: (next: Snapshot) => void;
    onUpdateDesktopPrefs?: (patch: Partial<DesktopPrefs>) => Promise<void>;
    onSavedToast?: () => void;
}) {
    const labels = strings[language];
    const prefs: DesktopPrefs = desktopPrefs ?? snapshot?.desktopPrefs ?? defaultDesktopPrefs;
    const [saving, setSaving] = useState(false);

    const update = async (patch: Partial<DesktopPrefs>) => {
        if (onUpdateDesktopPrefs) {
            await onUpdateDesktopPrefs(patch);
            return;
        }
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

    const presets: Array<{ value: DesktopPrefs['browserDefaultViewport']; label: string; icon: typeof Monitor; ratio: string }> = [
        { value: 'fill', label: labels.browserFit, icon: Maximize2, ratio: 'Fluid' },
        { value: 'desktop', label: labels.browserDesktop, icon: Monitor, ratio: '1280×800' },
        { value: 'mobile', label: labels.browserMobile, icon: Smartphone, ratio: '390×844' },
    ];

    return (
        <section className="settings-page preferences-page">
            <div className="settings-scroll xratu-settings-top" aria-busy={saving}>
                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <Globe size={14} aria-hidden="true" />
                            <h3>{labels.browserSectionAccess}</h3>
                            <InfoTip text={labels.browserIsolationCardHelp} label={labels.browserIsolationCardTitle} />
                        </span>
                    </div>
                    <div className="preference-group xratu-settings-card">
                        <SettingsRow
                            title={labels.browserAllowAgentTitle}
                            info={labels.browserAllowAgentHelp}
                            control={(
                                <SettingsSwitch
                                    checked={prefs.browserAgentAccess}
                                    disabled={saving}
                                    label={labels.browserAllowAgentTitle}
                                    onChange={(next) => void update({ browserAgentAccess: next })}
                                />
                            )}
                        />
                        <div className="xratu-visual-row">
                            <div className="xratu-settings-row-main">
                                <span className="xratu-settings-row-head">
                                    <strong className="xratu-settings-row-title">{labels.browserDefaultViewportTitle}</strong>
                                    <InfoTip text={labels.browserDefaultViewportHelp} />
                                </span>
                            </div>
                            <div id="browser-default-viewport" className="xratu-visual-tiles is-three" role="radiogroup" aria-label={labels.browserDefaultViewportTitle}>
                                {presets.map(({ value, label, icon: Icon, ratio }) => {
                                    const active = prefs.browserDefaultViewport === value;
                                    return (
                                        <button
                                            key={value}
                                            type="button"
                                            role="radio"
                                            aria-checked={active}
                                            aria-label={label}
                                            disabled={saving}
                                            className={`xratu-visual-tile${active ? ' active' : ''}`}
                                            onClick={() => void update({ browserDefaultViewport: value })}
                                        >
                                            <span className="xratu-viewport-wireframe" aria-hidden="true">
                                                <Icon size={18} />
                                                <span dir="ltr">{ratio}</span>
                                            </span>
                                            <span className="xratu-visual-tile-foot">
                                                <span>{label}</span>
                                                {active && <Check size={12} />}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    </div>
                </section>
            </div>
        </section>
    );
}
