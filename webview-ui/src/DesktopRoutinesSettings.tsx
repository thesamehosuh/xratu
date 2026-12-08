import { AlertTriangle, Clock, Play, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { Locale, ProjectedProject } from '../../desktop/shared/contracts';
import type { DesktopEngineId } from '../../desktop/shared/orchestration-contracts';
import type { DesktopRoutineSchedule, DesktopRoutineView } from '../../desktop/shared/workflow-contracts';
import { strings } from '../../desktop/shared/strings';
import { Dropdown } from './components/Dropdown';
import { InfoTip, SettingsEmptyState, SettingsSwitch } from './components/SettingsControls';
import { formatFullTimestamp } from './datetime';

type ScheduleKind = 'interval' | 'fixed_time' | 'once';

export function DesktopRoutinesSettings({
    language,
    projects,
    selectedProject,
    activeEngine,
    onOpenProject,
    onSavedToast,
}: {
    language: Locale;
    projects: ProjectedProject[];
    selectedProject?: ProjectedProject;
    activeEngine?: DesktopEngineId;
    onOpenProject: () => void;
    onSavedToast?: (message?: string) => void;
}) {
    const labels = strings[language];
    const [routines, setRoutines] = useState<DesktopRoutineView[]>([]);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    useEffect(() => {
        if (!notice) return;
        onSavedToast?.(notice);
        setNotice(null);
    }, [notice, onSavedToast]);

    const [creating, setCreating] = useState(false);
    const [title, setTitle] = useState('');
    const [projectId, setProjectId] = useState(selectedProject?.id ?? projects[0]?.id ?? '');
    const [scheduleKind, setScheduleKind] = useState<ScheduleKind>('interval');
    const [everyMinutes, setEveryMinutes] = useState('60');
    const [timeOfDay, setTimeOfDay] = useState('09:00');
    const [runAt, setRunAt] = useState(() => {
        const d = new Date(Date.now() + 60 * 60 * 1000);
        const pad = (n: number) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    });
    const [mode, setMode] = useState<'ask' | 'auto-edit' | 'plan'>('plan');
    const [prompt, setPrompt] = useState('');

    useEffect(() => {
        if (!projectId && (selectedProject?.id || projects[0]?.id)) {
            setProjectId(selectedProject?.id ?? projects[0]?.id ?? '');
        }
    }, [projectId, projects, selectedProject?.id]);

    const refresh = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const reply = await window.workspace.listRoutines();
            if (reply.status === 'routines') setRoutines(reply.routines);
            else if (reply.status === 'error') setError(reply.detail ?? labels[reply.code]);
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setLoading(false);
        }
    }, [labels]);

    useEffect(() => {
        void refresh();
        const off = window.workspace.onServiceEvent((ev) => {
            if (ev.type === 'routinesChanged') setRoutines(ev.routines);
        });
        return () => off();
    }, [refresh]);

    const handleCreate = async () => {
        if (!title.trim() || !projectId || !prompt.trim()) return;
        let schedule: DesktopRoutineSchedule;
        if (scheduleKind === 'interval') {
            const mins = Math.max(1, Math.min(43_200, Math.round(Number(everyMinutes) || 60)));
            schedule = { type: 'interval', everyMs: mins * 60_000 };
        } else if (scheduleKind === 'fixed_time') {
            schedule = { type: 'fixed_time', timeOfDay: /^\d{2}:\d{2}$/.test(timeOfDay.trim()) ? timeOfDay.trim() : '09:00' };
        } else {
            const parsed = Date.parse(runAt);
            schedule = { type: 'once', runAt: Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date(Date.now() + 3_600_000).toISOString() };
        }
        setBusy(true);
        setError(null);
        setNotice(null);
        try {
            const reply = await window.workspace.saveRoutine({
                title: title.trim(),
                projectId,
                prompt: prompt.trim(),
                mode,
                schedule,
                enabled: true,
            });
            if (reply.status === 'routines') {
                setRoutines(reply.routines);
                setCreating(false);
                setTitle('');
                setPrompt('');
                setNotice(labels.routinesSavedNotice);
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } finally {
            setBusy(false);
        }
    };

    const handleToggle = async (id: string, enabled: boolean) => {
        setBusy(true);
        try {
            const reply = await window.workspace.toggleRoutine(id, enabled);
            if (reply.status === 'routines') setRoutines(reply.routines);
        } finally {
            setBusy(false);
        }
    };

    const handleRunNow = async (id: string) => {
        setBusy(true);
        setError(null);
        try {
            const reply = await window.workspace.runRoutineNow(id);
            if (reply.status === 'routines') setRoutines(reply.routines);
            else if (reply.status === 'error') setError(reply.detail ?? labels[reply.code]);
        } finally {
            setBusy(false);
        }
    };

    const handleDelete = async (id: string) => {
        setBusy(true);
        try {
            const reply = await window.workspace.deleteRoutine(id);
            if (reply.status === 'routines') setRoutines(reply.routines);
        } finally {
            setBusy(false);
        }
    };

    const describeSchedule = (schedule: DesktopRoutineSchedule): string => {
        if (schedule.type === 'interval') {
            const mins = Math.round(schedule.everyMs / 60_000);
            return mins >= 60 && mins % 60 === 0 ? `Every ${mins / 60}h` : `Every ${mins}m`;
        }
        if (schedule.type === 'fixed_time') return `Daily ${schedule.timeOfDay}`;
        return `Once ${formatFullTimestamp(Date.parse(schedule.runAt))}`;
    };

    return (
        <section className="settings-page preferences-page desktop-eco-page">
            <div className="settings-scroll" aria-busy={loading || busy}>
                {error && <div className="settings-status error" role="alert">{error}</div>}
                {activeEngine === 'claude' && (
                    <div className="xratu-claude-safety-card" role="alert">
                        <div className="xratu-claude-safety-head">
                            <AlertTriangle size={14} aria-hidden="true" />
                            <strong>{labels.claudeEngineSafetyTitle}</strong>
                        </div>
                        <p className="xratu-claude-safety-body" dir="auto">
                            {labels.claudeRoutinesBlockedNotice}
                        </p>
                    </div>
                )}

                {creating && (
                    <section className="settings-card preference-section">
                        <div className="settings-section-head">
                            <h3>{labels.routinesNewBtn}</h3>
                            <button type="button" className="ghost-btn small" aria-label={labels.close} onClick={() => setCreating(false)}>
                                <X size={14} />
                            </button>
                        </div>
                        <div className="xratu-settings-card xratu-card-pad desktop-form-stack">
                            <div className="desktop-eco-grid">
                                <label className="desktop-field">
                                    <span>{labels.routinesNameLabel}</span>
                                    <input
                                        type="text"
                                        dir="auto"
                                        value={title}
                                        placeholder={labels.routinesNameExample}
                                        onChange={(e) => setTitle(e.target.value)}
                                    />
                                </label>
                                <label className="desktop-field">
                                    <span>{labels.routinesProjectLabel}</span>
                                    <Dropdown
                                        id="routine-project"
                                        label={labels.routinesProjectLabel}
                                        value={projectId}
                                        options={projects.map((p) => ({ value: p.id, label: p.name }))}
                                        onChange={setProjectId}
                                    />
                                </label>
                                <label className="desktop-field">
                                    <span>{labels.routinesScheduleType}</span>
                                    <Dropdown
                                        id="routine-schedule-type"
                                        label={labels.routinesScheduleType}
                                        value={scheduleKind}
                                        options={[
                                            { value: 'interval', label: labels.routinesTypeInterval },
                                            { value: 'fixed_time', label: labels.routinesTypeFixedTime },
                                            { value: 'once', label: labels.routinesTypeOnce },
                                        ]}
                                        onChange={(val) => setScheduleKind(val as ScheduleKind)}
                                    />
                                </label>
                                <label className="desktop-field">
                                    <span>{labels.routinesModeLabel}</span>
                                    <Dropdown
                                        id="routine-mode"
                                        label={labels.routinesModeLabel}
                                        value={mode}
                                        options={[
                                            { value: 'plan', label: labels.modePlan },
                                            { value: 'ask', label: labels.modeAsk },
                                            { value: 'auto-edit', label: labels.modeAutoEdit },
                                        ]}
                                        onChange={(val) => setMode(val as 'ask' | 'auto-edit' | 'plan')}
                                    />
                                </label>
                            </div>

                            {scheduleKind === 'interval' && (
                                <label className="desktop-field">
                                    <span>{labels.routinesEveryMinutesLabel}</span>
                                    <input
                                        type="number"
                                        min={1}
                                        max={43200}
                                        dir="ltr"
                                        value={everyMinutes}
                                        onChange={(e) => setEveryMinutes(e.target.value)}
                                    />
                                </label>
                            )}
                            {scheduleKind === 'fixed_time' && (
                                <label className="desktop-field">
                                    <span>{labels.routinesTimeOfDayLabel}</span>
                                    <input
                                        type="text"
                                        dir="ltr"
                                        value={timeOfDay}
                                        placeholder="09:00"
                                        onChange={(e) => setTimeOfDay(e.target.value)}
                                    />
                                </label>
                            )}
                            {scheduleKind === 'once' && (
                                <label className="desktop-field">
                                    <span>{labels.routinesRunAtLabel}</span>
                                    <input
                                        type="datetime-local"
                                        dir="ltr"
                                        value={runAt}
                                        onChange={(e) => setRunAt(e.target.value)}
                                    />
                                </label>
                            )}

                            <label className="desktop-field">
                                <span>{labels.routinesPromptLabel}</span>
                                <textarea
                                    rows={3}
                                    dir="auto"
                                    className="desktop-eco-code-area"
                                    value={prompt}
                                    placeholder={labels.routinesPromptExample}
                                    onChange={(e) => setPrompt(e.target.value)}
                                />
                            </label>
                            <div className="desktop-eco-actions">
                                <button type="button" className="settings-ghost-action" onClick={() => setCreating(false)}>
                                    {labels.cancel}
                                </button>
                                <button
                                    type="button"
                                    className="settings-primary-action"
                                    disabled={busy || !title.trim() || !projectId || !prompt.trim()}
                                    onClick={() => void handleCreate()}
                                >
                                    {labels.routinesCreateBtn}
                                </button>
                            </div>
                        </div>
                    </section>
                )}

                <section className="settings-card preference-section" hidden={creating && routines.length === 0}>
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <Clock size={14} aria-hidden="true" />
                            <h3>{labels.settingsRoutines}</h3>
                            <InfoTip text={labels.routinesHelp} />
                        </span>
                        <div className="desktop-eco-head-actions">
                            <button
                                type="button"
                                className="ghost-btn small xratu-refresh-btn"
                                disabled={loading || busy}
                                aria-label={labels.refresh}
                                title={labels.refresh}
                                onClick={() => void refresh()}
                            >
                                <RefreshCw size={13} className={loading ? 'spinning' : undefined} />
                            </button>
                            <button
                                type="button"
                                className="settings-primary-action"
                                hidden={routines.length === 0 || creating}
                                disabled={projects.length === 0}
                                onClick={() => setCreating((v) => !v)}
                            >
                                <Plus size={13} />
                                <span>{labels.routinesNewBtn}</span>
                            </button>
                        </div>
                    </div>
                    <div className="xratu-settings-card">
                        {loading ? (
                            <p className="desktop-settings-status xratu-card-pad" role="status">{labels.loading}</p>
                        ) : routines.length === 0 ? (
                            <SettingsEmptyState title={projects.length === 0 ? labels.settingsNoProject : labels.routinesEmpty}
                                action={projects.length === 0 ? labels.addProjectTitle : labels.routinesNewBtn}
                                onAction={projects.length === 0 ? onOpenProject : () => setCreating(true)} />
                        ) : (
                            <ul className="xratu-card-list">
                                {routines.map((item) => (
                                    <li key={item.id} className="xratu-settings-row">
                                        <div className="xratu-settings-row-main">
                                            <div className="desktop-eco-row-head">
                                                <strong dir="auto">{item.title}</strong>
                                                <span className="desktop-eco-pill" dir="auto">{item.projectName}</span>
                                                <span className="desktop-eco-pill" dir="ltr">
                                                    <Clock size={10} aria-hidden="true" /> {describeSchedule(item.schedule)}
                                                </span>
                                                <span className="desktop-eco-pill" dir="ltr">{item.mode}</span>
                                                {item.lastStatus && item.lastStatus !== 'idle' && (
                                                    <span className={`desktop-eco-status ${item.lastStatus === 'failed' ? 'is-error' : 'is-connected'}`}>
                                                        {item.lastStatus}
                                                    </span>
                                                )}
                                            </div>
                                            <p className="xratu-settings-row-desc" dir="auto">{item.prompt}</p>
                                            {(item.nextRunAt || item.lastRunAt) && (
                                                <div className="desktop-eco-row-head">
                                                    {item.nextRunAt && (
                                                        <span className="desktop-eco-endpoint" dir="ltr">
                                                            {labels.routinesNextRun}: {formatFullTimestamp(item.nextRunAt)}
                                                        </span>
                                                    )}
                                                    {item.lastRunAt && (
                                                        <span className="desktop-eco-endpoint" dir="ltr">
                                                            {labels.routinesLastRun}: {formatFullTimestamp(item.lastRunAt)}
                                                        </span>
                                                    )}
                                                </div>
                                            )}
                                            {item.lastError && <p className="desktop-eco-err">{item.lastError}</p>}
                                        </div>
                                        <div className="xratu-settings-row-control">
                                            <button
                                                type="button"
                                                className="settings-ghost-action"
                                                disabled={busy}
                                                onClick={() => void handleRunNow(item.id)}
                                            >
                                                <Play size={11} /><span>{labels.routinesRunNow}</span>
                                            </button>
                                            <button
                                                type="button"
                                                className="ghost-btn small"
                                                aria-label={labels.deleteConnection}
                                                title={labels.deleteConnection}
                                                disabled={busy}
                                                onClick={() => void handleDelete(item.id)}
                                            >
                                                <Trash2 size={13} />
                                            </button>
                                            <SettingsSwitch
                                                checked={item.enabled}
                                                disabled={busy}
                                                label={item.title}
                                                onChange={(next) => void handleToggle(item.id, next)}
                                            />
                                        </div>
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
