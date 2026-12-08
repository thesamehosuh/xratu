import { AnimatePresence, m } from 'motion/react';
import { ClipboardCopy, ClipboardPaste, Scissors, TextSelect } from 'lucide-react';
import {
    createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState,
    type ReactNode,
} from 'react';
import type { Locale } from '../../desktop/shared/contracts';
import { strings } from '../../desktop/shared/strings';
import { popoverMotion } from './components/motion/primitives';

export type ContextMenuEntry =
    | {
        type?: 'item';
        id: string;
        label: string;
        icon?: ReactNode;
        shortcut?: string;
        danger?: boolean;
        disabled?: boolean;
        onSelect: () => void;
    }
    | {
        type: 'separator';
        id: string;
    };

interface OpenMenuState {
    x: number;
    y: number;
    items: ContextMenuEntry[];
}

interface ContextMenuApi {
    openMenu: (x: number, y: number, items: ContextMenuEntry[]) => void;
    closeMenu: () => void;
}

const ContextMenuContext = createContext<ContextMenuApi>({
    openMenu: () => undefined,
    closeMenu: () => undefined,
});

export function useContextMenu() {
    return useContext(ContextMenuContext);
}

function isEditableElement(target: EventTarget | null): target is HTMLInputElement | HTMLTextAreaElement | HTMLElement {
    if (!(target instanceof HTMLElement)) return false;
    if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
    if (target instanceof HTMLInputElement) {
        const textTypes = new Set(['text', 'search', 'url', 'email', 'password', 'tel', 'number']);
        return textTypes.has(target.type) && !target.readOnly && !target.disabled;
    }
    return target.isContentEditable;
}

export function DesktopContextMenuProvider({
    language,
    children,
}: {
    language: Locale;
    children: ReactNode;
}) {
    const labels = strings[language];
    const [menu, setMenu] = useState<OpenMenuState | null>(null);
    const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
    const [focusIdx, setFocusIdx] = useState(-1);
    const menuRef = useRef<HTMLDivElement>(null);

    const closeMenu = useCallback(() => {
        setMenu(null);
        setFocusIdx(-1);
    }, []);

    const openMenu = useCallback((x: number, y: number, items: ContextMenuEntry[]) => {
        const cleaned = items.filter((entry, idx, arr) => {
            if (entry.type !== 'separator') return true;
            if (idx === 0 || idx === arr.length - 1) return false;
            return arr[idx - 1]?.type !== 'separator';
        });
        if (!cleaned.length) return;
        setPos({ left: x, top: y });
        setMenu({ x, y, items: cleaned });
        setFocusIdx(-1);
    }, []);

    // Viewport clamp after mount so the menu never clips off screen edges (LTR & RTL).
    useLayoutEffect(() => {
        if (!menu || !menuRef.current) return;
        const rect = menuRef.current.getBoundingClientRect();
        const pad = 8;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const left = Math.max(pad, Math.min(menu.x, vw - rect.width - pad));
        const top = Math.max(pad, Math.min(menu.y, vh - rect.height - pad));
        setPos({ left, top });
    }, [menu]);

    // Global dismissal on outside click, Escape, scroll, or window blur.
    useEffect(() => {
        if (!menu) return;
        const onPointerDown = (ev: MouseEvent) => {
            if (menuRef.current && ev.target instanceof Node && menuRef.current.contains(ev.target)) return;
            closeMenu();
        };
        const onKeyDown = (ev: KeyboardEvent) => {
            if (ev.key === 'Escape') {
                ev.preventDefault();
                ev.stopPropagation();
                closeMenu();
                return;
            }
            const actionable = menu.items
                .map((item, idx) => (item.type !== 'separator' && !item.disabled ? idx : -1))
                .filter((i) => i >= 0);
            if (!actionable.length) return;
            if (ev.key === 'ArrowDown') {
                ev.preventDefault();
                const cur = actionable.indexOf(focusIdx);
                setFocusIdx(actionable[(cur + 1) % actionable.length]);
            } else if (ev.key === 'ArrowUp') {
                ev.preventDefault();
                const cur = actionable.indexOf(focusIdx);
                setFocusIdx(actionable[(cur - 1 + actionable.length) % actionable.length]);
            } else if (ev.key === 'Enter' && focusIdx >= 0) {
                const chosen = menu.items[focusIdx];
                if (chosen && chosen.type !== 'separator' && !chosen.disabled) {
                    ev.preventDefault();
                    closeMenu();
                    chosen.onSelect();
                }
            }
        };
        const onBlur = () => closeMenu();
        document.addEventListener('mousedown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('blur', onBlur);
        window.addEventListener('resize', onBlur);
        return () => {
            document.removeEventListener('mousedown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('blur', onBlur);
            window.removeEventListener('resize', onBlur);
        };
    }, [closeMenu, focusIdx, menu]);

    // Global fallback right-click handler for text inputs, textareas, and text selections
    // when no more specific surface component handled onContextMenu.
    useEffect(() => {
        const onContextMenu = (ev: MouseEvent) => {
            if (ev.defaultPrevented) return;
            const origin = ev.target;
            const target = origin instanceof HTMLElement && origin.isContentEditable
                ? origin.closest<HTMLElement>('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]') ?? origin
                : origin;
            const editable = isEditableElement(target);
            const selectedText = window.getSelection()?.toString() ?? '';
            const inputSelection = (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
                ? target.value.slice(target.selectionStart ?? 0, target.selectionEnd ?? 0)
                : '';
            const hasSelection = Boolean(selectedText || inputSelection);

            if (!editable && !hasSelection) return;
            ev.preventDefault();

            const items: ContextMenuEntry[] = [];
            if (editable) {
                const el = target as HTMLInputElement | HTMLTextAreaElement | HTMLElement;
                items.push({
                    id: 'edit-cut',
                    label: labels.cut,
                    icon: <Scissors size={13} />,
                    disabled: !hasSelection,
                    onSelect: () => {
                        el.focus();
                        void window.workspace.editAction('cut');
                    },
                });
                items.push({
                    id: 'edit-copy',
                    label: labels.copy,
                    icon: <ClipboardCopy size={13} />,
                    disabled: !hasSelection,
                    onSelect: () => {
                        const text = inputSelection || selectedText;
                        if (text) void window.workspace.copyToClipboard(text);
                        else { el.focus(); void window.workspace.editAction('copy'); }
                    },
                });
                items.push({
                    id: 'edit-paste',
                    label: labels.paste,
                    icon: <ClipboardPaste size={13} />,
                    onSelect: () => {
                        el.focus();
                        void window.workspace.editAction('paste');
                    },
                });
                items.push({ type: 'separator', id: 'sep-select' });
                items.push({
                    id: 'edit-select-all',
                    label: labels.selectAll,
                    icon: <TextSelect size={13} />,
                    onSelect: () => {
                        el.focus();
                        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
                            el.select();
                        } else {
                            void window.workspace.editAction('selectAll');
                        }
                    },
                });
            } else if (hasSelection) {
                items.push({
                    id: 'sel-copy',
                    label: labels.ctxCopySelection,
                    icon: <ClipboardCopy size={13} />,
                    onSelect: () => {
                        void window.workspace.copyToClipboard(selectedText);
                    },
                });
            }
            if (items.length) openMenu(ev.clientX, ev.clientY, items);
        };
        document.addEventListener('contextmenu', onContextMenu);
        return () => document.removeEventListener('contextmenu', onContextMenu);
    }, [labels, openMenu]);

    return (
        <ContextMenuContext.Provider value={{ openMenu, closeMenu }}>
            {children}
            <AnimatePresence>
            {menu && (
                <m.div
                    key="desktop-context-menu"
                    ref={menuRef}
                    className="desktop-context-menu"
                    role="menu"
                    style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
                    {...popoverMotion('point')}
                    onContextMenu={(ev) => ev.preventDefault()}
                >
                    {menu.items.map((entry, idx) => {
                        if (entry.type === 'separator') {
                            return <div key={entry.id} className="desktop-context-menu-sep" role="separator" />;
                        }
                        return (
                            <button
                                key={entry.id}
                                type="button"
                                role="menuitem"
                                disabled={entry.disabled}
                                className={`desktop-context-menu-item${entry.danger ? ' is-danger' : ''}${focusIdx === idx ? ' is-focused' : ''}`}
                                onMouseDown={(event) => event.preventDefault()}
                                onMouseEnter={() => setFocusIdx(idx)}
                                onClick={() => {
                                    closeMenu();
                                    entry.onSelect();
                                }}
                            >
                                {entry.icon && <span className="desktop-context-menu-icon" aria-hidden="true">{entry.icon}</span>}
                                <span className="desktop-context-menu-label">{entry.label}</span>
                                {entry.shortcut && <kbd className="desktop-context-menu-kbd" dir="ltr">{entry.shortcut}</kbd>}
                            </button>
                        );
                    })}
                </m.div>
            )}
            </AnimatePresence>
        </ContextMenuContext.Provider>
    );
}
