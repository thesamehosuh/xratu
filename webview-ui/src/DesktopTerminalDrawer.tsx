import { AnimatePresence, m } from 'motion/react';
import { Copy, Eraser, Plus, Square, SquareTerminal, Trash2, X } from 'lucide-react';
import {
    useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
    type CSSProperties, type KeyboardEvent, type RefObject,
} from 'react';
import type { Locale } from '../../desktop/shared/contracts';
import type { BuiltInProxyStatus, ProxyRouteSpec } from '../../desktop/shared/network';
import { strings } from '../../desktop/shared/strings';
import type { TerminalInfo } from '../../desktop/shared/workbench-contracts';
import { parseAnsiSegments } from './ansi';
import { useShikiTheme } from './highlight';
import { XRATU_EASE } from './components/motion/primitives';
import { ProxyRoutePicker } from './components/ProxyRoutePicker';
import { useContextMenu, type ContextMenuEntry } from './DesktopContextMenu';

export interface TerminalDrawerHandle {
    runCommand: (command: string, title?: string) => Promise<void>;
    openNewTab: () => Promise<void>;
    focusInput: () => void;
}

interface TerminalSessionView {
    info: TerminalInfo;
    output: string;
}

interface TerminalInputState {
    input: string;
    history: string[];
    historyIdx: number;
}

const EMPTY_TERMINAL_INPUT: TerminalInputState = { input: '', history: [], historyIdx: -1 };

const MIN_HEIGHT = 150;
const MAX_HEIGHT = 520;
const HEIGHT_STORAGE_KEY = 'xratu-desktop:terminal-height';
const MIN_TERMINAL_COLS = 40;
const MAX_TERMINAL_COLS = 300;
const MIN_TERMINAL_ROWS = 8;
const MAX_TERMINAL_ROWS = 120;
const PTY_RESIZE_DEBOUNCE_MS = 80;

export function estimateTerminalDimensions(
    widthPx: number,
    heightPx: number,
    fontSizePx = 12,
    lineHeightPx = 18,
): { cols: number; rows: number } | null {
    if (!Number.isFinite(widthPx) || !Number.isFinite(heightPx) || widthPx <= 0 || heightPx <= 0) {
        return null;
    }
    const safeFont = Number.isFinite(fontSizePx) && fontSizePx > 0 ? fontSizePx : 12;
    const safeLine = Number.isFinite(lineHeightPx) && lineHeightPx > 0 ? lineHeightPx : safeFont * 1.5;
    const charWidth = Math.max(5, safeFont * 0.6);
    const cols = Math.max(MIN_TERMINAL_COLS, Math.min(MAX_TERMINAL_COLS, Math.floor(widthPx / charWidth)));
    const rows = Math.max(MIN_TERMINAL_ROWS, Math.min(MAX_TERMINAL_ROWS, Math.floor(heightPx / safeLine)));
    return { cols, rows };
}

function readSavedHeight(): number {
    try {
        const raw = Number(window.localStorage.getItem(HEIGHT_STORAGE_KEY));
        if (Number.isFinite(raw) && raw >= MIN_HEIGHT && raw <= MAX_HEIGHT) return raw;
    } catch {
        // Ignore storage errors.
    }
    return 230;
}

export function DesktopTerminalDrawer({
    open,
    projectId,
    language,
    terminals,
    activeTerminalId,
    proxyStatus,
    onSelectTerminal,
    onCreateTerminal,
    onClearTerminal,
    onKillTerminal,
    onClose,
    drawerRef,
}: {
    open: boolean;
    projectId: string;
    language: Locale;
    terminals: TerminalSessionView[];
    activeTerminalId: string | null;
    proxyStatus?: BuiltInProxyStatus | null;
    onSelectTerminal: (id: string) => void;
    onCreateTerminal: (opts?: { title?: string; command?: string; proxyRoute?: ProxyRouteSpec }) => Promise<string | null>;
    onClearTerminal: (id: string) => void;
    onKillTerminal: (id: string) => Promise<void>;
    onClose: () => void;
    drawerRef?: RefObject<TerminalDrawerHandle | null>;
}) {
    const labels = strings[language];
    const { openMenu } = useContextMenu();
    const [height, setHeight] = useState<number>(readSavedHeight);
    const [inputByTerminal, setInputByTerminal] = useState<Record<string, TerminalInputState>>({});
    const [resizing, setResizing] = useState(false);
    const dragRef = useRef<{ y: number; startHeight: number } | null>(null);
    const sectionRef = useRef<HTMLElement>(null);
    const outputRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const previousFocusRef = useRef<HTMLElement | null>(null);
    const pinnedByTerminalRef = useRef<Record<string, boolean>>({});
    const lastPtySizeByTerminalRef = useRef<Record<string, { cols: number; rows: number }>>({});

    const projectTerminals = useMemo(
        () => terminals.filter((t) => t.info.projectId === projectId),
        [projectId, terminals],
    );
    const active = projectTerminals.find((t) => t.info.terminalId === activeTerminalId) ?? projectTerminals[0];
    const activeKey = active?.info.terminalId ?? null;
    const activeRunning = Boolean(active?.info.running);
    const activeInputState = activeKey ? (inputByTerminal[activeKey] ?? EMPTY_TERMINAL_INPUT) : EMPTY_TERMINAL_INPUT;
    const input = activeInputState.input;
    const history = activeInputState.history;
    const historyIdx = activeInputState.historyIdx;

    useEffect(() => {
        const liveIds = new Set(terminals.map((t) => t.info.terminalId));
        for (const id of Object.keys(pinnedByTerminalRef.current)) {
            if (!liveIds.has(id)) delete pinnedByTerminalRef.current[id];
        }
        for (const id of Object.keys(lastPtySizeByTerminalRef.current)) {
            if (!liveIds.has(id)) delete lastPtySizeByTerminalRef.current[id];
        }
        setInputByTerminal((prev) => {
            const keys = Object.keys(prev);
            if (keys.every((id) => liveIds.has(id))) return prev;
            const next: Record<string, TerminalInputState> = {};
            for (const id of keys) {
                if (liveIds.has(id)) next[id] = prev[id];
            }
            return next;
        });
    }, [terminals]);

    const updateActiveInput = useCallback((terminalId: string, updater: (prev: TerminalInputState) => TerminalInputState) => {
        setInputByTerminal((prev) => {
            const current = prev[terminalId] ?? EMPTY_TERMINAL_INPUT;
            const next = updater(current);
            if (next === current) return prev;
            return { ...prev, [terminalId]: next };
        });
    }, []);

    useLayoutEffect(() => {
        const el = sectionRef.current;
        if (el) el.inert = !open;
        if (open) {
            const activeEl = document.activeElement;
            if (activeEl instanceof HTMLElement && (!el || !el.contains(activeEl))) {
                previousFocusRef.current = activeEl;
            }
        } else {
            const activeEl = document.activeElement;
            if (activeEl instanceof HTMLElement && (activeEl === inputRef.current || el?.contains(activeEl))) {
                const restore = previousFocusRef.current;
                if (restore && restore.isConnected) restore.focus();
                else activeEl.blur();
            }
            previousFocusRef.current = null;
        }
    }, [open]);

    useEffect(() => {
        if (open) {
            const id = window.setTimeout(() => inputRef.current?.focus(), 40);
            return () => window.clearTimeout(id);
        }
    }, [open, active?.info.terminalId]);

    useLayoutEffect(() => {
        const el = outputRef.current;
        const pinned = activeKey ? (pinnedByTerminalRef.current[activeKey] ?? true) : true;
        if (open && el && activeKey && pinned) {
            el.scrollTop = el.scrollHeight;
        }
    }, [open, active?.output, activeKey]);

    useEffect(() => {
        if (!open || !activeKey || !activeRunning) return;
        const el = outputRef.current;
        if (!el) return;
        let timerId: number | null = null;
        let cancelled = false;

        const syncPtySize = () => {
            if (cancelled) return;
            const box = outputRef.current;
            if (!box) return;
            const boxStyle = window.getComputedStyle(box);
            const padX = (parseFloat(boxStyle.paddingLeft) || 0) + (parseFloat(boxStyle.paddingRight) || 0);
            const padY = (parseFloat(boxStyle.paddingTop) || 0) + (parseFloat(boxStyle.paddingBottom) || 0);
            const innerW = box.clientWidth - padX;
            const innerH = box.clientHeight - padY;
            const pre = box.querySelector('pre');
            const textStyle = window.getComputedStyle(pre ?? box);
            const fontSize = parseFloat(textStyle.fontSize) || 12;
            const parsedLineHeight = parseFloat(textStyle.lineHeight);
            const lineHeight = Number.isFinite(parsedLineHeight) && parsedLineHeight > 0
                ? parsedLineHeight
                : fontSize * 1.5;
            const dims = estimateTerminalDimensions(innerW, innerH, fontSize, lineHeight);
            if (!dims) return;
            const prev = lastPtySizeByTerminalRef.current[activeKey];
            if (prev && prev.cols === dims.cols && prev.rows === dims.rows) return;
            lastPtySizeByTerminalRef.current[activeKey] = dims;
            void window.workspace.terminalResize?.(activeKey, dims.cols, dims.rows)?.catch(() => undefined);
        };

        const scheduleSync = () => {
            if (timerId !== null) window.clearTimeout(timerId);
            timerId = window.setTimeout(() => {
                timerId = null;
                syncPtySize();
            }, PTY_RESIZE_DEBOUNCE_MS);
        };

        scheduleSync();
        const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null;
        observer?.observe(el);

        return () => {
            cancelled = true;
            if (timerId !== null) window.clearTimeout(timerId);
            observer?.disconnect();
        };
    }, [open, activeKey, activeRunning, height]);

    useImperativeHandle(drawerRef, () => ({
        runCommand: async (command: string, title?: string) => {
            await onCreateTerminal({ command, title });
            window.setTimeout(() => inputRef.current?.focus(), 60);
        },
        openNewTab: async () => {
            await onCreateTerminal();
            window.setTimeout(() => inputRef.current?.focus(), 60);
        },
        focusInput: () => {
            inputRef.current?.focus();
        },
    }), [onCreateTerminal]);

    const sendCommand = useCallback(async () => {
        if (!open || !active || !active.info.running) return;
        const targetId = active.info.terminalId;
        const cmd = input;
        updateActiveInput(targetId, (prev) => ({
            input: '',
            historyIdx: -1,
            history: cmd.trim() ? [cmd, ...prev.history.filter((item) => item !== cmd)].slice(0, 60) : prev.history,
        }));
        pinnedByTerminalRef.current[targetId] = true;
        await window.workspace.terminalWrite(targetId, `${cmd}\n`);
    }, [open, active, input, updateActiveInput]);

    const sendInterrupt = useCallback(async () => {
        if (!open || !active || !active.info.running) return;
        const targetId = active.info.terminalId;
        pinnedByTerminalRef.current[targetId] = true;
        await window.workspace.terminalWrite(targetId, '\x03');
    }, [open, active]);

    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (!open || !activeKey) return;
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void sendCommand();
            return;
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
            const el = event.currentTarget;
            const hasInputSel = el.selectionStart != null && el.selectionEnd != null && el.selectionStart !== el.selectionEnd;
            if (!hasInputSel && !window.getSelection()?.toString()) {
                event.preventDefault();
                void sendInterrupt();
                return;
            }
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'l') {
            event.preventDefault();
            if (active) onClearTerminal(active.info.terminalId);
            return;
        }
        if (event.key === 'ArrowUp' && history.length > 0) {
            event.preventDefault();
            const next = Math.min(history.length - 1, historyIdx + 1);
            updateActiveInput(activeKey, (prev) => ({ ...prev, historyIdx: next, input: prev.history[next] ?? '' }));
            return;
        }
        if (event.key === 'ArrowDown' && historyIdx >= 0) {
            event.preventDefault();
            const next = historyIdx - 1;
            updateActiveInput(activeKey, (prev) => ({ ...prev, historyIdx: next, input: next < 0 ? '' : (prev.history[next] ?? '') }));
        }
    };

    const ansiScheme = useShikiTheme() === 'github-light' ? 'light' : 'dark';
    const segments = useMemo(
        () => (active ? parseAnsiSegments(active.output, ansiScheme) : []),
        [active, ansiScheme],
    );

    const terminalProxyRoute = proxyStatus?.subsystemDefaults.terminal ?? 'auto';

    return (
        <AnimatePresence initial={false}>
        {open && (
        <m.section
            ref={sectionRef}
            key="desktop-terminal-drawer"
            className={`desktop-terminal-drawer${resizing ? ' is-resizing' : ''}`}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height, opacity: 1 }}
            exit={{ height: 0, opacity: 0, pointerEvents: 'none' }}
            transition={resizing ? { duration: 0 } : { duration: 0.22, ease: XRATU_EASE }}
            aria-label={labels.terminal}
        >
            <div
                className="desktop-terminal-resize"
                role="separator"
                aria-orientation="horizontal"
                aria-label={labels.terminal}
                tabIndex={0}
                onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    event.preventDefault();
                    dragRef.current = { y: event.clientY, startHeight: height };
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setResizing(true);
                }}
                onPointerMove={(event) => {
                    if (!dragRef.current) return;
                    const delta = dragRef.current.y - event.clientY;
                    const next = Math.round(Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, dragRef.current.startHeight + delta)));
                    setHeight(next);
                }}
                onPointerUp={(event) => {
                    if (!dragRef.current) return;
                    dragRef.current = null;
                    setResizing(false);
                    try { window.localStorage.setItem(HEIGHT_STORAGE_KEY, String(height)); } catch { /* ignore */ }
                    event.currentTarget.releasePointerCapture(event.pointerId);
                }}
                onLostPointerCapture={() => {
                    dragRef.current = null;
                    setResizing(false);
                }}
            />

            <header className="desktop-terminal-bar">
                <div className="desktop-terminal-tabs" role="tablist" aria-label={labels.terminal}>
                    {projectTerminals.map((item) => {
                        const selected = item.info.terminalId === active?.info.terminalId;
                        return (
                            <div key={item.info.terminalId} className={`desktop-terminal-tab${selected ? ' active' : ''}`}>
                                <button
                                    type="button"
                                    role="tab"
                                    aria-selected={selected}
                                    className="desktop-terminal-tab-btn"
                                    onClick={() => onSelectTerminal(item.info.terminalId)}
                                    title={item.info.cwd}
                                >
                                    <span className={`desktop-terminal-dot${item.info.running ? ' is-running' : ''}`} aria-hidden="true" />
                                    <SquareTerminal size={12} aria-hidden="true" />
                                    <span dir="ltr">{item.info.title}</span>
                                </button>
                                <button
                                    type="button"
                                    className="desktop-terminal-tab-close"
                                    aria-label={labels.killTerminal}
                                    title={labels.killTerminal}
                                    onClick={() => { void onKillTerminal(item.info.terminalId); }}
                                >
                                    <X size={11} />
                                </button>
                            </div>
                        );
                    })}
                </div>

                <div className="desktop-terminal-actions">
                    {proxyStatus?.mode === 'builtin' && (
                        <ProxyRoutePicker
                            id="terminal-proxy-route"
                            label={labels.proxyTerminalRouteLabel}
                            language={language}
                            value={terminalProxyRoute}
                            proxyStatus={proxyStatus}
                            compact
                            onChange={(val) => {
                                void window.workspace.proxySetSubsystemRoute('terminal', val);
                            }}
                        />
                    )}
                    {active && (
                        <span className="desktop-terminal-cwd" dir="ltr" title={active.info.cwd}>
                            {active.info.cwd.split(/[\\/]/).slice(-2).join('/')}
                        </span>
                    )}
                    <button
                        type="button"
                        className="icon-btn"
                        aria-label={labels.newTerminal}
                        title={labels.newTerminal}
                        onClick={() => { void onCreateTerminal(); }}
                    >
                        <Plus size={13} />
                    </button>
                    {active && active.info.running && (
                        <button
                            type="button"
                            className="icon-btn"
                            aria-label={labels.interruptTerminal}
                            title={labels.interruptTerminal}
                            onClick={() => { void sendInterrupt(); }}
                        >
                            <Square size={11} />
                        </button>
                    )}
                    {active && (
                        <button
                            type="button"
                            className="icon-btn"
                            aria-label={labels.clearTerminal}
                            title={labels.clearTerminal}
                            onClick={() => onClearTerminal(active.info.terminalId)}
                        >
                            <Eraser size={13} />
                        </button>
                    )}
                    {active && (
                        <button
                            type="button"
                            className="icon-btn"
                            aria-label={labels.killTerminal}
                            title={labels.killTerminal}
                            onClick={() => { void onKillTerminal(active.info.terminalId); }}
                        >
                            <Trash2 size={13} />
                        </button>
                    )}
                    <button
                        type="button"
                        className="icon-btn"
                        aria-label={labels.close}
                        title={labels.close}
                        onClick={onClose}
                    >
                        <X size={13} />
                    </button>
                </div>
            </header>

            <div
                ref={outputRef}
                className="desktop-terminal-output"
                dir="ltr"
                onClick={() => {
                    if (!window.getSelection()?.toString()) inputRef.current?.focus();
                }}
                onContextMenu={(ev) => {
                    ev.preventDefault();
                    const selectedText = window.getSelection()?.toString() ?? '';
                    const items: ContextMenuEntry[] = [];
                    if (selectedText) {
                        items.push({
                            id: 'term-copy',
                            label: labels.ctxCopySelection,
                            icon: <Copy size={13} />,
                            onSelect: () => { void window.workspace.copyToClipboard(selectedText); },
                        });
                    }
                    if (active) {
                        items.push({
                            id: 'term-clear',
                            label: labels.ctxClearTerminal,
                            icon: <Eraser size={13} />,
                            onSelect: () => onClearTerminal(active.info.terminalId),
                        });
                    }
                    items.push({
                        id: 'term-new',
                        label: labels.ctxNewTerminal,
                        icon: <Plus size={13} />,
                        onSelect: () => { void onCreateTerminal(); },
                    });
                    openMenu(ev.clientX, ev.clientY, items);
                }}
                onScroll={() => {
                    const el = outputRef.current;
                    if (!el || !activeKey) return;
                    pinnedByTerminalRef.current[activeKey] = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
                }}
            >
                <pre className="desktop-terminal-pre">
                    {segments.map((seg, i) => {
                        const style: CSSProperties = {};
                        if (seg.fg) style.color = seg.fg;
                        if (seg.bg) style.backgroundColor = seg.bg;
                        if (seg.bold) style.fontWeight = 600;
                        if (seg.dim) style.opacity = 0.65;
                        if (seg.italic) style.fontStyle = 'italic';
                        if (seg.underline) style.textDecoration = 'underline';
                        return <span key={i} style={style}>{seg.text}</span>;
                    })}
                    {active && !active.info.running && (
                        <span className="desktop-terminal-exited">
                            {`\n[${labels.terminalExited}${active.info.exitCode !== null ? `: ${active.info.exitCode}` : ''}]`}
                        </span>
                    )}
                </pre>
            </div>

            <div className="desktop-terminal-input-row" dir="ltr">
                <span className="desktop-terminal-prompt" aria-hidden="true">$</span>
                <input
                    ref={inputRef}
                    type="text"
                    dir="auto"
                    className="desktop-terminal-input"
                    value={input}
                    disabled={!open || !active || !active.info.running}
                    placeholder={active?.info.running ? labels.terminalInputPlaceholder : labels.terminalExited}
                    aria-label={labels.terminalInputPlaceholder}
                    onChange={(event) => {
                        if (!activeKey) return;
                        const nextVal = event.target.value;
                        updateActiveInput(activeKey, (prev) => ({ ...prev, input: nextVal }));
                    }}
                    onKeyDown={onKeyDown}
                />
            </div>
        </m.section>
        )}
        </AnimatePresence>
    );
}
