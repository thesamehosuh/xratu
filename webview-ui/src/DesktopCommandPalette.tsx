import { AnimatePresence, m } from 'motion/react';
import {
    BarChart3, Bot, CalendarClock, CodeXml, Cpu, Download, FileText, FolderOpen, FolderPlus,
    GitBranch, GitFork, GitPullRequest, Globe, Layers, MessageSquarePlus, Moon, PanelRight,
    Play, Search, Settings2, Shrink, SquareTerminal, Sun, X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { XRATU_EASE, useSlidingIndicator } from './components/motion/primitives';
import type { Locale, ProjectedProject } from '../../desktop/shared/contracts';
import { strings } from '../../desktop/shared/strings';
import type { ThreadSummary } from '../../desktop/shared/thread-contracts';
import type { ProjectScript, SearchMatch } from '../../desktop/shared/workbench-contracts';
import type { SurfaceKind } from './DesktopSurfacePanel';
import { formatKeybindingString, resolveKeybindings } from './keybindings';
import { filterFiles } from './mention';

export type CommandPaletteMode = 'commands' | 'files' | 'search';

interface PaletteActionItem {
    id: string;
    group: string;
    label: string;
    detail?: string;
    shortcut?: string;
    icon: ReactNode;
    onRun: () => void;
}

export function DesktopCommandPalette({
    open,
    mode,
    language,
    projects,
    selectedProject,
    activeSessionId,
    threadsByProject,
    keybindings,
    onModeChange,
    onClose,
    onNewThread,
    onForkThread,
    onOpenFolder,
    onOpenAddProject,
    onSelectProject,
    onSelectThread,
    onOpenFile,
    onAttachFile,
    onToggleTerminal,
    onOpenSurfaceTab,
    onOpenBackground,
    onCreateWorktree,
    onRunScript,
    onCompact,
    onOpenSettings,
    onOpenEnginesSettings,
    onOpenUsageSettings,
    onOpenRoutinesSettings,
    onSwitchScheme,
    onSwitchLocale,
}: {
    open: boolean;
    mode: CommandPaletteMode;
    language: Locale;
    projects: ProjectedProject[];
    selectedProject?: ProjectedProject;
    activeSessionId?: string;
    threadsByProject: Record<string, ThreadSummary[]>;
    keybindings?: Record<string, string>;
    onModeChange: (next: CommandPaletteMode) => void;
    onClose: () => void;
    onNewThread: () => void;
    onForkThread?: () => void;
    onOpenFolder: () => void;
    onOpenAddProject?: () => void;
    onSelectProject: (id: string) => void;
    onSelectThread: (projectId: string, sessionId: string) => void;
    onOpenFile: (filePath: string) => void;
    onAttachFile: (filePath: string) => void;
    onToggleTerminal: () => void;
    onOpenSurfaceTab: (tab: SurfaceKind) => void;
    onOpenBackground: () => void;
    onCreateWorktree: () => void;
    onRunScript: (script: ProjectScript) => void;
    onCompact: () => void;
    onOpenSettings: () => void;
    onOpenEnginesSettings?: () => void;
    onOpenUsageSettings?: () => void;
    onOpenRoutinesSettings?: () => void;
    onSwitchScheme: (scheme: 'dark' | 'light' | 'system') => void;
    onSwitchLocale: (locale: Locale) => void;
}) {
    const labels = strings[language];
    const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
    const resolvedKb = useMemo(() => resolveKeybindings(keybindings), [keybindings]);
    const kbLabel = useCallback((id: keyof typeof resolvedKb) => formatKeybindingString(resolvedKb[id], isMac), [isMac, resolvedKb]);
    const [query, setQuery] = useState('');
    const [selectedIndex, setSelectedIndex] = useState(0);
    const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
    const [loadingFiles, setLoadingFiles] = useState(false);
    const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([]);
    const [searching, setSearching] = useState(false);
    const inputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        if (!open) return;
        setQuery('');
        setSelectedIndex(0);
        window.setTimeout(() => inputRef.current?.focus(), 20);
    }, [open, mode]);

    // Load project files when switching to Go to file mode.
    useEffect(() => {
        if (!open || mode !== 'files' || !selectedProject) return;
        let active = true;
        setLoadingFiles(true);
        void window.workspace.listWorkspaceFiles(selectedProject.id, activeSessionId).then((reply) => {
            if (!active) return;
            if (reply.status === 'workspaceFiles') setWorkspaceFiles(reply.names);
            else setWorkspaceFiles([]);
        }).catch(() => {
            if (active) setWorkspaceFiles([]);
        }).finally(() => {
            if (active) setLoadingFiles(false);
        });
        return () => { active = false; };
    }, [open, mode, selectedProject, activeSessionId]);

    // Debounced workspace content search for Ctrl+Shift+F mode.
    useEffect(() => {
        if (!open || mode !== 'search' || !selectedProject) return;
        const trimmed = query.trim();
        if (trimmed.length < 2) {
            setSearchMatches([]);
            setSearching(false);
            return;
        }
        let active = true;
        setSearching(true);
        const timer = window.setTimeout(() => {
            void window.workspace.searchProjectContent(selectedProject.id, trimmed, activeSessionId).then((reply) => {
                if (!active) return;
                if (reply.status === 'searchMatches') setSearchMatches(reply.matches);
                else setSearchMatches([]);
            }).catch(() => {
                if (active) setSearchMatches([]);
            }).finally(() => {
                if (active) setSearching(false);
            });
        }, 160);
        return () => { active = false; window.clearTimeout(timer); };
    }, [open, mode, query, selectedProject, activeSessionId]);

    const commandItems = useMemo<PaletteActionItem[]>(() => {
        const items: PaletteActionItem[] = [];
        if (selectedProject) {
            items.push({
                id: 'act-new-thread',
                group: labels.paletteActions,
                label: `${labels.newThread} - ${selectedProject.name}`,
                shortcut: kbLabel('new-thread'),
                icon: <MessageSquarePlus size={14} />,
                onRun: () => { onClose(); onNewThread(); },
            });
            items.push({
                id: 'act-go-file',
                group: labels.paletteActions,
                label: labels.paletteModeFiles,
                shortcut: kbLabel('go-file'),
                icon: <FileText size={14} />,
                onRun: () => onModeChange('files'),
            });
            items.push({
                id: 'act-search-content',
                group: labels.paletteActions,
                label: labels.paletteModeSearch,
                shortcut: kbLabel('search-code'),
                icon: <Search size={14} />,
                onRun: () => onModeChange('search'),
            });
            items.push({
                id: 'act-toggle-terminal',
                group: labels.paletteActions,
                label: labels.toggleTerminal,
                shortcut: kbLabel('terminal'),
                icon: <SquareTerminal size={14} />,
                onRun: () => { onClose(); onToggleTerminal(); },
            });
            items.push({
                id: 'act-changes',
                group: labels.paletteActions,
                label: labels.surfaceDiff,
                shortcut: kbLabel('diff'),
                icon: <CodeXml size={14} />,
                onRun: () => { onClose(); onOpenSurfaceTab('diff'); },
            });
            items.push({
                id: 'act-files',
                group: labels.paletteActions,
                label: labels.files,
                icon: <FolderOpen size={14} />,
                onRun: () => { onClose(); onOpenSurfaceTab('files'); },
            });
            items.push({
                id: 'act-surface-term',
                group: labels.paletteActions,
                label: `${labels.terminal} (${labels.inspector})`,
                icon: <SquareTerminal size={14} />,
                onRun: () => { onClose(); onOpenSurfaceTab('terminal'); },
            });
            items.push({
                id: 'act-surface-agents',
                group: labels.paletteActions,
                label: labels.surfaceAgents,
                icon: <Bot size={14} />,
                onRun: () => { onClose(); onOpenSurfaceTab('agents'); },
            });
            items.push({
                id: 'act-surface-browser',
                group: labels.paletteActions,
                label: labels.surfaceBrowser,
                icon: <Globe size={14} />,
                onRun: () => { onClose(); onOpenSurfaceTab('browser'); },
            });
            items.push({
                id: 'act-surface-prs',
                group: labels.paletteActions,
                label: labels.surfacePullRequests,
                icon: <GitPullRequest size={14} />,
                onRun: () => { onClose(); onOpenSurfaceTab('prs'); },
            });
            items.push({
                id: 'act-surface-downloads',
                group: labels.paletteActions,
                label: labels.surfaceDownloads,
                icon: <Download size={14} />,
                onRun: () => { onClose(); onOpenSurfaceTab('downloads'); },
            });
            if (onForkThread && activeSessionId) {
                items.push({
                    id: 'act-fork-thread',
                    group: labels.paletteActions,
                    label: labels.threadFork,
                    icon: <GitFork size={14} />,
                    onRun: () => { onClose(); onForkThread(); },
                });
            }
            items.push({
                id: 'act-background',
                group: labels.paletteActions,
                label: labels.background,
                icon: <PanelRight size={14} />,
                onRun: () => { onClose(); onOpenBackground(); },
            });
            items.push({
                id: 'act-worktree',
                group: labels.paletteActions,
                label: labels.createWorktree,
                icon: <GitBranch size={14} />,
                onRun: () => { onClose(); onCreateWorktree(); },
            });
            items.push({
                id: 'act-compact',
                group: labels.paletteActions,
                label: labels.compactContext,
                icon: <Shrink size={14} />,
                onRun: () => { onClose(); onCompact(); },
            });
        }
        items.push({
            id: 'act-open-folder',
            group: labels.paletteActions,
            label: labels.openFolder,
            icon: <FolderPlus size={14} />,
            onRun: () => { onClose(); onOpenFolder(); },
        });
        if (onOpenAddProject) {
            items.push({
                id: 'act-add-project',
                group: labels.paletteActions,
                label: `${labels.addProjectTitle} (${labels.addProjectNewRepo} / ${labels.addProjectCloneUrl})`,
                icon: <GitBranch size={14} />,
                onRun: () => { onClose(); onOpenAddProject(); },
            });
        }
        items.push({
            id: 'act-settings',
            group: labels.paletteActions,
            label: labels.settings,
            shortcut: kbLabel('settings'),
            icon: <Settings2 size={14} />,
            onRun: () => { onClose(); onOpenSettings(); },
        });
        if (onOpenEnginesSettings) {
            items.push({
                id: 'act-engines',
                group: labels.paletteActions,
                label: labels.settingsEngines,
                icon: <Cpu size={14} />,
                onRun: () => { onClose(); onOpenEnginesSettings(); },
            });
        }
        if (onOpenUsageSettings) {
            items.push({
                id: 'act-usage-settings',
                group: labels.paletteActions,
                label: labels.settingsUsage,
                icon: <BarChart3 size={14} />,
                onRun: () => { onClose(); onOpenUsageSettings(); },
            });
        }
        if (onOpenRoutinesSettings) {
            items.push({
                id: 'act-routines-settings',
                group: labels.paletteActions,
                label: labels.settingsRoutines,
                icon: <CalendarClock size={14} />,
                onRun: () => { onClose(); onOpenRoutinesSettings(); },
            });
        }
        items.push({
            id: 'act-theme-dark',
            group: labels.paletteActions,
            label: 'Theme: Dark',
            icon: <Moon size={14} />,
            onRun: () => { onClose(); onSwitchScheme('dark'); },
        });
        items.push({
            id: 'act-theme-light',
            group: labels.paletteActions,
            label: 'Theme: Light',
            icon: <Sun size={14} />,
            onRun: () => { onClose(); onSwitchScheme('light'); },
        });
        items.push({
            id: 'act-lang-toggle',
            group: labels.paletteActions,
            label: language === 'fa' ? 'Switch to English' : 'تغییر زبان به فارسی',
            icon: <Globe size={14} />,
            onRun: () => { onClose(); onSwitchLocale(language === 'fa' ? 'en' : 'fa'); },
        });

        for (const script of selectedProject?.scripts ?? []) {
            items.push({
                id: `script-${script.id}`,
                group: labels.paletteScripts,
                label: script.name,
                detail: script.command,
                icon: <Play size={14} />,
                onRun: () => { onClose(); onRunScript(script); },
            });
        }

        for (const proj of projects) {
            items.push({
                id: `proj-${proj.id}`,
                group: labels.paletteProjects,
                label: proj.name,
                detail: proj.path,
                icon: <Layers size={14} />,
                onRun: () => { onClose(); onSelectProject(proj.id); },
            });
            for (const thread of (threadsByProject[proj.id] ?? []).slice(0, 8)) {
                items.push({
                    id: `thread-${proj.id}-${thread.id}`,
                    group: labels.paletteThreads,
                    label: thread.title || labels.newThread,
                    detail: proj.name,
                    icon: <MessageSquarePlus size={13} />,
                    onRun: () => { onClose(); onSelectThread(proj.id, thread.id); },
                });
            }
        }
        return items;
    }, [
        activeSessionId, kbLabel, labels, language, onClose, onCompact, onCreateWorktree, onForkThread, onModeChange, onNewThread,
        onOpenAddProject, onOpenBackground, onOpenEnginesSettings, onOpenFolder, onOpenRoutinesSettings,
        onOpenSurfaceTab, onOpenSettings, onOpenUsageSettings, onRunScript, onSelectProject,
        onSelectThread, onSwitchLocale, onSwitchScheme, onToggleTerminal, projects,
        selectedProject, threadsByProject,
    ]);

    const filteredCommands = useMemo(() => {
        const needle = query.trim().toLowerCase();
        if (!needle) return commandItems;
        return commandItems.filter((item) =>
            item.label.toLowerCase().includes(needle)
            || (item.detail ?? '').toLowerCase().includes(needle)
            || item.group.toLowerCase().includes(needle),
        );
    }, [commandItems, query]);

    const filteredFiles = useMemo(
        () => filterFiles(workspaceFiles, query, 60),
        [workspaceFiles, query],
    );

    const totalResults = mode === 'commands'
        ? filteredCommands.length
        : mode === 'files'
            ? filteredFiles.length
            : searchMatches.length;

    useEffect(() => {
        setSelectedIndex((prev) => (totalResults === 0 ? 0 : Math.min(prev, totalResults - 1)));
    }, [totalResults]);

    const executeSelected = (shiftKey = false) => {
        if (totalResults === 0) return;
        const idx = Math.min(selectedIndex, totalResults - 1);
        if (mode === 'commands') {
            filteredCommands[idx]?.onRun();
        } else if (mode === 'files') {
            const file = filteredFiles[idx];
            if (!file) return;
            onClose();
            if (shiftKey) onAttachFile(file);
            else onOpenFile(file);
        } else {
            const match = searchMatches[idx];
            if (!match) return;
            onClose();
            onOpenFile(match.file);
        }
    };

    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
            return;
        }
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            if (totalResults > 0) setSelectedIndex((prev) => (prev + 1) % totalResults);
            return;
        }
        if (event.key === 'ArrowUp') {
            event.preventDefault();
            if (totalResults > 0) setSelectedIndex((prev) => (prev - 1 + totalResults) % totalResults);
            return;
        }
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            executeSelected(event.shiftKey);
        }
    };

    const { containerRef: modesRef, indicatorRef: modesPillRef } = useSlidingIndicator(
        `${open}:${mode}:${filteredCommands.length}:${filteredFiles.length}:${searchMatches.length}`,
        '[role="tab"][aria-selected="true"]',
    );

    const placeholder = mode === 'files'
        ? labels.goToFilePlaceholder
        : mode === 'search'
            ? labels.searchContentPlaceholder
            : labels.commandPalettePlaceholder;

    return (
        <AnimatePresence>
        {open && (
        <m.div
            key="desktop-palette"
            className="desktop-palette-backdrop"
            role="presentation"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, pointerEvents: 'none' }}
            transition={{ duration: 0.15, ease: XRATU_EASE }}
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) onClose();
            }}
        >
            <m.div
                className="desktop-palette-dialog"
                role="dialog"
                aria-modal="true"
                aria-label={labels.commandPalette}
                initial={{ opacity: 0, y: -10, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -6, scale: 0.98 }}
                transition={{ duration: 0.18, ease: XRATU_EASE }}
            >
                <div className="desktop-palette-head">
                    <Search size={15} className="desktop-palette-search-icon" aria-hidden="true" />
                    <input
                        ref={inputRef}
                        type="search"
                        dir="auto"
                        className="desktop-palette-input"
                        value={query}
                        placeholder={placeholder}
                        aria-label={placeholder}
                        onChange={(event) => {
                            setQuery(event.target.value);
                            setSelectedIndex(0);
                        }}
                        onKeyDown={onKeyDown}
                    />
                    <div ref={modesRef} className="desktop-palette-modes" role="tablist">
                        <span ref={modesPillRef} className="xratu-sliding-pill desktop-palette-mode-pill" aria-hidden="true" />
                        {(['commands', 'files', 'search'] as const).map((tab) => {
                            const count = tab === 'commands'
                                ? filteredCommands.length
                                : tab === 'files'
                                    ? filteredFiles.length
                                    : searchMatches.length;
                            return (
                                <button
                                    key={tab}
                                    type="button"
                                    role="tab"
                                    aria-selected={mode === tab}
                                    className={`desktop-palette-mode${mode === tab ? ' active' : ''}`}
                                    onClick={() => onModeChange(tab)}
                                >
                                    <span>
                                        {tab === 'commands' ? labels.paletteModeCommands
                                            : tab === 'files' ? labels.paletteModeFiles
                                                : labels.paletteModeSearch}
                                    </span>
                                    {count > 0 && <span className="desktop-palette-mode-count" dir="ltr">{count}</span>}
                                </button>
                            );
                        })}
                    </div>
                    <button type="button" className="icon-btn" aria-label={labels.close} onClick={onClose}>
                        <X size={14} />
                    </button>
                </div>

                <div className="desktop-palette-list" role="listbox">
                    {mode === 'commands' && (
                        filteredCommands.length === 0 ? (
                            <p className="desktop-palette-empty">{labels.paletteNoResults}</p>
                        ) : (
                            filteredCommands.map((item, idx) => {
                                const showGroup = idx === 0 || filteredCommands[idx - 1].group !== item.group;
                                return (
                                    <div key={item.id}>
                                        {showGroup && <div className="desktop-palette-group">{item.group}</div>}
                                        <button
                                            type="button"
                                            role="option"
                                            aria-selected={idx === selectedIndex}
                                            className={`desktop-palette-row${idx === selectedIndex ? ' selected' : ''}`}
                                            onMouseEnter={() => setSelectedIndex(idx)}
                                            onClick={() => item.onRun()}
                                        >
                                            <span className="desktop-palette-row-icon" aria-hidden="true">{item.icon}</span>
                                            <span className="desktop-palette-row-main">
                                                <span className="desktop-palette-row-label">{item.label}</span>
                                                {item.detail && <span className="desktop-palette-row-detail" dir="ltr">{item.detail}</span>}
                                            </span>
                                            {item.shortcut && <kbd className="desktop-palette-kbd" dir="ltr">{item.shortcut}</kbd>}
                                        </button>
                                    </div>
                                );
                            })
                        )
                    )}

                    {mode === 'files' && (
                        loadingFiles ? (
                            <p className="desktop-palette-empty">{labels.loading}</p>
                        ) : filteredFiles.length === 0 ? (
                            <p className="desktop-palette-empty">{labels.paletteNoResults}</p>
                        ) : (
                            filteredFiles.map((file, idx) => (
                                <button
                                    key={file}
                                    type="button"
                                    role="option"
                                    aria-selected={idx === selectedIndex}
                                    className={`desktop-palette-row${idx === selectedIndex ? ' selected' : ''}`}
                                    onMouseEnter={() => setSelectedIndex(idx)}
                                    onClick={(event) => {
                                        onClose();
                                        if (event.shiftKey) onAttachFile(file);
                                        else onOpenFile(file);
                                    }}
                                >
                                    <span className="desktop-palette-row-icon" aria-hidden="true"><FileText size={14} /></span>
                                    <span className="desktop-palette-row-main">
                                        <code className="desktop-palette-file" dir="ltr">{file}</code>
                                    </span>
                                </button>
                            ))
                        )
                    )}

                    {mode === 'search' && (
                        searching ? (
                            <p className="desktop-palette-empty">{labels.loading}</p>
                        ) : searchMatches.length === 0 ? (
                            <p className="desktop-palette-empty">{labels.paletteNoResults}</p>
                        ) : (
                            searchMatches.map((hit, idx) => (
                                <button
                                    key={`${hit.file}:${hit.line}:${idx}`}
                                    type="button"
                                    role="option"
                                    aria-selected={idx === selectedIndex}
                                    className={`desktop-palette-row${idx === selectedIndex ? ' selected' : ''}`}
                                    onMouseEnter={() => setSelectedIndex(idx)}
                                    onClick={() => { onClose(); onOpenFile(hit.file); }}
                                >
                                    <span className="desktop-palette-row-icon" aria-hidden="true"><Search size={13} /></span>
                                    <span className="desktop-palette-row-main">
                                        <span className="desktop-palette-row-label" dir="ltr">{hit.file}:{hit.line}</span>
                                        <code className="desktop-palette-row-detail" dir="ltr">{hit.text}</code>
                                    </span>
                                </button>
                            ))
                        )
                    )}
                </div>

                <footer className="desktop-palette-foot">
                    <span><kbd dir="ltr">↑ ↓</kbd> {labels.paletteNavigate}</span>
                    <span><kbd dir="ltr">Enter</kbd> {labels.paletteSelect}</span>
                    {mode === 'files' && <span><kbd dir="ltr">Shift+Enter</kbd> {labels.paletteAttach}</span>}
                    <span><kbd dir="ltr">Esc</kbd> {labels.close}</span>
                </footer>
            </m.div>
        </m.div>
        )}
        </AnimatePresence>
    );
}
