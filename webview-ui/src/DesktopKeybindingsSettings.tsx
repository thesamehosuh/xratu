import { AlertTriangle, Keyboard, RotateCcw, Search, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Locale, Snapshot } from '../../desktop/shared/contracts';
import { strings } from '../../desktop/shared/strings';
import { defaultDesktopPrefs, type DesktopPrefs } from '../../desktop/shared/workflow-contracts';
import { InfoTip, SettingsEmptyState } from './components/SettingsControls';
import {
    DEFAULT_KEYBINDINGS,
    eventToKeybinding,
    findKeybindingConflict,
    keybindingToCaps,
    resolveKeybindings,
    type KeybindingActionId,
} from './keybindings';

interface ShortcutEntry {
    id: KeybindingActionId | 'send' | 'stop';
    label: string;
    caps: string[];
    customizable: boolean;
    isCustom: boolean;
    note?: string;
}

export function DesktopKeybindingsSettings({
    language,
    snapshot,
    desktopPrefs: prefsProp,
    onUpdateDesktopPrefs,
}: {
    language: Locale;
    snapshot?: Snapshot;
    desktopPrefs?: DesktopPrefs;
    onUpdateDesktopPrefs?: (patch: Partial<DesktopPrefs>) => Promise<void> | void;
}) {
    const labels = strings[language];
    const [query, setQuery] = useState('');
    const [recordingId, setRecordingId] = useState<KeybindingActionId | null>(null);
    const [conflict, setConflict] = useState<{
        targetId: KeybindingActionId;
        conflictId: KeybindingActionId;
        candidate: string;
    } | null>(null);
    const [saving, setSaving] = useState(false);

    const prefs = prefsProp ?? snapshot?.desktopPrefs ?? defaultDesktopPrefs;
    const customMap = useMemo(() => prefs.keybindings ?? {}, [prefs.keybindings]);
    const resolved = useMemo(() => resolveKeybindings(customMap), [customMap]);
    const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
    const mod = isMac ? '⌘' : 'Ctrl';

    const actionLabels = useMemo<Record<KeybindingActionId, string>>(() => ({
        palette: labels.keybindingsActionPalette,
        'go-file': labels.keybindingsActionGoFile,
        'search-code': labels.keybindingsActionSearchCode,
        'new-thread': labels.keybindingsActionNewThread,
        'nav-back': labels.keybindingsActionNavBack,
        'nav-fwd': labels.keybindingsActionNavForward,
        settings: labels.keybindingsActionSettings,
        sidebar: labels.keybindingsActionToggleSidebar,
        terminal: labels.keybindingsActionToggleTerminal,
        diff: labels.keybindingsActionOpenDiff,
    }), [labels]);

    const persistMap = useCallback(async (nextMap: Record<string, string>) => {
        setSaving(true);
        try {
            if (onUpdateDesktopPrefs) {
                await onUpdateDesktopPrefs({ keybindings: nextMap });
            } else {
                await window.workspace.saveDesktopPrefs({ ...prefs, keybindings: nextMap });
            }
        } finally {
            setSaving(false);
        }
    }, [onUpdateDesktopPrefs, prefs]);

    const applyBinding = useCallback(async (targetId: KeybindingActionId, candidate: string, swapWith?: KeybindingActionId) => {
        const nextMap = { ...customMap };
        if (candidate === DEFAULT_KEYBINDINGS[targetId]) {
            delete nextMap[targetId];
        } else {
            nextMap[targetId] = candidate;
        }
        if (swapWith) {
            const oldTargetBinding = resolved[targetId];
            if (oldTargetBinding === DEFAULT_KEYBINDINGS[swapWith]) {
                delete nextMap[swapWith];
            } else {
                nextMap[swapWith] = oldTargetBinding;
            }
        }
        setRecordingId(null);
        setConflict(null);
        await persistMap(nextMap);
    }, [customMap, persistMap, resolved]);

    const resetOne = useCallback(async (targetId: KeybindingActionId) => {
        const nextMap = { ...customMap };
        delete nextMap[targetId];
        setRecordingId(null);
        setConflict(null);
        await persistMap(nextMap);
    }, [customMap, persistMap]);

    const resetAll = useCallback(async () => {
        setRecordingId(null);
        setConflict(null);
        await persistMap({});
    }, [persistMap]);

    useEffect(() => {
        if (!recordingId) return;
        const onKeyDown = (event: KeyboardEvent) => {
            event.preventDefault();
            event.stopPropagation();
            if (event.key === 'Escape') {
                setRecordingId(null);
                setConflict(null);
                return;
            }
            if ((event.key === 'Backspace' || event.key === 'Delete') && !event.ctrlKey && !event.metaKey && !event.altKey) {
                void resetOne(recordingId);
                return;
            }
            const candidate = eventToKeybinding(event);
            if (!candidate) return;
            const conflictId = findKeybindingConflict(resolved, recordingId, candidate);
            if (conflictId) {
                setConflict({ targetId: recordingId, conflictId, candidate });
                setRecordingId(null);
                return;
            }
            void applyBinding(recordingId, candidate);
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [applyBinding, recordingId, resetOne, resolved]);

    const hasCustomBindings = Object.keys(customMap).length > 0;

    const groups = useMemo<Array<{ title: string; items: ShortcutEntry[] }>>(() => {
        const makeEditable = (id: KeybindingActionId): ShortcutEntry => ({
            id,
            label: actionLabels[id],
            caps: keybindingToCaps(resolved[id], isMac),
            customizable: true,
            isCustom: Boolean(customMap[id] && customMap[id] !== DEFAULT_KEYBINDINGS[id]),
        });
        return [
            {
                title: labels.keybindingsGroupNavigation,
                items: [
                    makeEditable('palette'),
                    makeEditable('go-file'),
                    makeEditable('search-code'),
                    makeEditable('new-thread'),
                    makeEditable('nav-back'),
                    makeEditable('nav-fwd'),
                    makeEditable('settings'),
                ],
            },
            {
                title: labels.keybindingsGroupPanels,
                items: [
                    makeEditable('sidebar'),
                    makeEditable('terminal'),
                    makeEditable('diff'),
                ],
            },
            {
                title: labels.keybindingsGroupComposer,
                items: [
                    {
                        id: 'send',
                        label: labels.keybindingsActionSend,
                        caps: prefs.sendShortcut === 'mod-enter' ? [mod, 'Enter'] : ['Enter'],
                        customizable: false,
                        isCustom: false,
                        note: labels.keybindingsManagedInChat,
                    },
                    {
                        id: 'stop',
                        label: labels.keybindingsActionStop,
                        caps: ['Esc'],
                        customizable: false,
                        isCustom: false,
                        note: labels.keybindingsBuiltinReadOnly,
                    },
                ],
            },
        ];
    }, [actionLabels, customMap, isMac, labels, mod, prefs.sendShortcut, resolved]);

    const filtered = useMemo(() => {
        const needle = query.trim().toLowerCase();
        if (!needle) return groups;
        return groups
            .map((group) => ({
                ...group,
                items: group.items.filter((item) =>
                    item.label.toLowerCase().includes(needle)
                    || item.caps.join(' ').toLowerCase().includes(needle),
                ),
            }))
            .filter((group) => group.items.length > 0);
    }, [groups, query]);

    return (
        <section className="settings-page preferences-page">
            <div className="settings-scroll xratu-settings-top" aria-busy={saving}>
                <div className="xratu-kb-toolbar">
                    <div className="preference-search desktop-settings-inline-search">
                        <Search size={14} aria-hidden="true" />
                        <input
                            type="search"
                            dir="auto"
                            value={query}
                            placeholder={labels.keybindingsSearchPlaceholder}
                            aria-label={labels.keybindingsSearchPlaceholder}
                            onChange={(e) => setQuery(e.target.value)}
                        />
                        {query && (
                            <button type="button" className="ghost-btn small" aria-label={labels.clearSearch} onClick={() => setQuery('')}>
                                <X size={13} />
                            </button>
                        )}
                    </div>
                    <InfoTip text={labels.keybindingsRecordHint} label={labels.infoTipAria} />
                    {hasCustomBindings && (
                        <button
                            type="button"
                            className="settings-ghost-action"
                            disabled={saving}
                            onClick={() => void resetAll()}
                        >
                            <RotateCcw size={12} />
                            <span>{labels.keybindingsResetAll}</span>
                        </button>
                    )}
                </div>

                {conflict && (
                    <div className="xratu-kb-conflict" role="alert">
                        <AlertTriangle size={14} aria-hidden="true" />
                        <span>
                            <strong dir="ltr">{keybindingToCaps(conflict.candidate, isMac).join('+')}</strong>
                            {' - '}
                            {labels.keybindingsConflictPrefix}{' '}
                            <strong>{actionLabels[conflict.conflictId]}</strong>
                        </span>
                        <div className="xratu-kb-conflict-actions">
                            <button
                                type="button"
                                className="settings-primary-action"
                                onClick={() => void applyBinding(conflict.targetId, conflict.candidate, conflict.conflictId)}
                            >
                                {labels.keybindingsConflictReplace}
                            </button>
                            <button
                                type="button"
                                className="settings-ghost-action"
                                onClick={() => setConflict(null)}
                            >
                                {labels.cancel}
                            </button>
                        </div>
                    </div>
                )}

                {filtered.length === 0 ? (
                    <SettingsEmptyState title={labels.paletteNoResults} action={labels.clearSearch} onAction={() => setQuery('')} />
                ) : (
                    filtered.map((group) => (
                        <section key={group.title} className="settings-card preference-section">
                            <div className="settings-section-head">
                                <span className="desktop-section-title-icon">
                                    <Keyboard size={14} aria-hidden="true" />
                                    <h3>{group.title}</h3>
                                </span>
                            </div>
                            <div className="preference-group xratu-settings-card">
                                {group.items.map((item) => {
                                    const isRecording = recordingId === item.id;
                                    return (
                                        <div key={item.id} className={`xratu-settings-row xratu-keybinding-row${isRecording ? ' is-recording' : ''}`}>
                                            <span className="xratu-settings-row-main">
                                                <span className="xratu-settings-row-head">
                                                    <span className="xratu-settings-row-title">{item.label}</span>
                                                    {item.note && <span className="desktop-eco-pill">{item.note}</span>}
                                                </span>
                                            </span>
                                            <div className="xratu-kb-controls">
                                                {item.customizable && item.isCustom && (
                                                    <button
                                                        type="button"
                                                        className="ghost-btn small"
                                                        aria-label={`${labels.keybindingsResetOne}: ${item.label}`}
                                                        title={labels.keybindingsResetOne}
                                                        disabled={saving}
                                                        onClick={() => void resetOne(item.id as KeybindingActionId)}
                                                    >
                                                        <RotateCcw size={12} />
                                                    </button>
                                                )}
                                                {item.customizable ? (
                                                    <button
                                                        type="button"
                                                        className={`xratu-kb-trigger${isRecording ? ' is-recording' : ''}${item.isCustom ? ' is-custom' : ''}`}
                                                        aria-label={`${item.label}: ${isRecording ? labels.keybindingsPressKeys : item.caps.join('+')}`}
                                                        title={labels.keybindingsClickToEdit}
                                                        disabled={saving}
                                                        onClick={() => {
                                                            setConflict(null);
                                                            setRecordingId((cur) => (cur === item.id ? null : (item.id as KeybindingActionId)));
                                                        }}
                                                    >
                                                        {isRecording ? (
                                                            <span className="xratu-kb-listening">{labels.keybindingsPressKeys}</span>
                                                        ) : (
                                                            <span className="xratu-keycap-seq" dir="ltr">
                                                                {item.caps.map((cap, idx) => (
                                                                    <kbd key={`${item.id}-${idx}`} className="xratu-keycap">{cap}</kbd>
                                                                ))}
                                                            </span>
                                                        )}
                                                    </button>
                                                ) : (
                                                    <span className="xratu-keycap-seq is-readonly" dir="ltr">
                                                        {item.caps.map((cap, idx) => (
                                                            <kbd key={`${item.id}-${idx}`} className="xratu-keycap">{cap}</kbd>
                                                        ))}
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        </section>
                    ))
                )}
            </div>
        </section>
    );
}
