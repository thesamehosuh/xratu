import { AnimatePresence, m } from 'motion/react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';
import { popoverMotion } from './motion/primitives';

/**
 * Room for a popup anchored to `el`, bounded by the clipping ancestors (a
 * card hides its overflow) and the viewport. A popup must fit, flip, or
 * shrink - never be cut in half.
 */
export function popupSpace(el: HTMLElement): { above: number; below: number } {
    const rect = el.getBoundingClientRect();
    const clip = el.closest('.settings-card')?.getBoundingClientRect();
    const scroll = el.closest('.settings-scroll')?.getBoundingClientRect();
    const top = Math.max(clip?.top ?? 0, scroll?.top ?? 0, 0);
    const bottom = Math.min(
        clip?.bottom ?? window.innerHeight,
        scroll?.bottom ?? window.innerHeight,
        window.innerHeight,
    );
    return {
        above: Math.max(0, rect.top - 4 - top),
        below: Math.max(0, bottom - (rect.bottom + 4)),
    };
}

/** Below/above the anchor, whichever has more room, plus the height cap that
 *  keeps the popup inside the card. A pathologically tight card falls back to
 *  the full height rather than a one-row sliver. */
export function popupPlacement(el: HTMLElement, maxHeight: number): { up: boolean; cap: number | undefined } {
    const { above, below } = popupSpace(el);
    const up = above > below;
    const space = up ? above : below;
    return { up, cap: space < 64 ? undefined : Math.min(maxHeight, space) };
}

/**
 * The app's shared dropdown (used by the Usage and Proxy pages). A native
 * <select> cannot match the UI: its popup list is drawn by the OS (light on
 * dark hosts, unstyleable) and it paints the focus ring on plain mouse
 * clicks. This is the app's own trigger + listbox with the usual tokens,
 * RTL-safe placement and keyboard handling.
 */
export function Dropdown({
    label,
    id,
    describedBy,
    disabled = false,
    value,
    options,
    onChange,
    side = 'auto',
    onOpenChange,
    showCaret = true,
    leadingIcon,
}: {
    label: string;
    id?: string;
    describedBy?: string;
    disabled?: boolean;
    value: string;
    options: Array<{ value: string; label: string; icon?: ReactNode }>;
    onChange: (value: string) => void;
    side?: 'auto' | 'top';
    showCaret?: boolean;
    leadingIcon?: ReactNode;
    onOpenChange?: (open: boolean) => void;
}) {
    const [open, setOpen] = useState(false);
    /** Cards clip their overflow: flip and shrink the list to fit inside. */
    const [placement, setPlacement] = useState({ top: 0, inline: 0, width: 180, cap: 190, up: false });
    const [portalHost, setPortalHost] = useState<Element | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const Caret = side === 'top' ? ChevronUp : ChevronDown;
    const current = options.find((o) => o.value === value) ?? options[0];

    useEffect(() => {
        if (rootRef.current) {
            setPortalHost(rootRef.current.closest('.app') ?? document.body);
        }
    }, []);

    useLayoutEffect(() => { onOpenChange?.(open); }, [open, onOpenChange]);

    useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

    useLayoutEffect(() => {
        if (!open || !triggerRef.current) return;
        const position = () => {
            const trigger = triggerRef.current;
            if (!trigger) return;
            const rect = trigger.getBoundingClientRect();
            const height = Math.min(190, options.length * 36 + 10);
            const up = side === 'top' || window.innerHeight - rect.bottom - 12 < height && rect.top > window.innerHeight - rect.bottom;
            const cap = Math.min(height, Math.max(64, up ? rect.top - 12 : window.innerHeight - rect.bottom - 12));
            const rtl = getComputedStyle(listRef.current?.parentElement ?? document.body).direction === 'rtl';
            const minWidth = Math.min(window.innerWidth - 24, Math.max(rect.width, 136));
            const measuredWidth = listRef.current?.offsetWidth ?? 0;
            const effectiveWidth = Math.min(window.innerWidth - 24, Math.max(minWidth, measuredWidth));
            const rawInline = rtl ? window.innerWidth - rect.right : rect.left;
            const inline = Math.max(12, Math.min(rawInline, window.innerWidth - effectiveWidth - 12));
            const top = up ? rect.top - cap - 4 : rect.bottom + 4;
            setPlacement((prev) => (
                prev.top === top && prev.inline === inline && prev.width === minWidth && prev.cap === cap && prev.up === up
                    ? prev
                    : { top, inline, width: minWidth, cap, up }
            ));
        };
        position();
        const raf = requestAnimationFrame(position);
        const observer = new ResizeObserver(position);
        observer.observe(triggerRef.current.closest('.input-bar') ?? triggerRef.current);
        if (listRef.current) observer.observe(listRef.current);
        const onScroll = (event: Event) => { if (!listRef.current?.contains(event.target as Node)) position(); };
        window.addEventListener('resize', position);
        document.addEventListener('scroll', onScroll, true);
        return () => {
            cancelAnimationFrame(raf);
            observer.disconnect();
            window.removeEventListener('resize', position);
            document.removeEventListener('scroll', onScroll, true);
        };
    }, [open, options.length, side]);

    useEffect(() => {
        if (!open) return;
        const onPointerDown = (e: MouseEvent) => {
            if (!rootRef.current?.contains(e.target as Node) && !listRef.current?.contains(e.target as Node)) setOpen(false);
        };
        document.addEventListener('mousedown', onPointerDown);
        return () => document.removeEventListener('mousedown', onPointerDown);
    }, [open]);

    // Opening lands focus on the current option, so arrows and Enter work.
    useEffect(() => {
        if (!open) return;
        const items = listRef.current?.querySelectorAll<HTMLElement>('.dropdown-option');
        if (!items?.length) return;
        const selected = [...items].find((el) => el.getAttribute('aria-selected') === 'true');
        (selected ?? items[0]).focus();
    }, [open]);

    const focusOption = (index: number) => {
        const items = listRef.current?.querySelectorAll<HTMLElement>('.dropdown-option');
        if (!items?.length) return;
        items[Math.min(items.length - 1, Math.max(0, index))]?.focus();
    };

    const step = (delta: 1 | -1) => {
        const items = [...(listRef.current?.querySelectorAll<HTMLElement>('.dropdown-option') ?? [])];
        focusOption(items.indexOf(document.activeElement as HTMLElement) + delta);
    };

    const pick = (next: string) => {
        onChange(next);
        setOpen(false);
        triggerRef.current?.focus();
    };

    return (
        <div className="dropdown" ref={rootRef}>
            <button
                ref={triggerRef}
                id={id}
                disabled={disabled}
                type="button"
                className="dropdown-trigger"
                aria-haspopup="listbox"
                aria-expanded={open}
                aria-label={label}
                aria-describedby={describedBy}
                onClick={() => setOpen((wasOpen) => !wasOpen)}
                onKeyDown={(e) => {
                    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                        e.preventDefault();
                        setOpen(true);
                    }
                }}
            >
                {leadingIcon ?? current?.icon}
                <span className="dropdown-value" dir="auto">{current?.label ?? ''}</span>
                {showCaret && <Caret size={12} className={`dropdown-caret${open ? ' is-open' : ''}`} aria-hidden="true" />}
            </button>
            {portalHost && createPortal(
                <AnimatePresence>
                    {open && (
                        <m.div
                            key="dropdown-listbox"
                            ref={listRef}
                            className="dropdown-list dropdown-portal"
                            role="listbox"
                            aria-label={label}
                            style={{ position: 'fixed', insetBlockStart: placement.top, insetInlineStart: placement.inline, minInlineSize: placement.width, maxInlineSize: 'min(320px, calc(100vw - 24px))', maxHeight: placement.cap, zIndex: 1500 }}
                            {...popoverMotion(placement.up ? 'up' : 'down')}
                            onKeyDown={(e) => {
                                if (e.key === 'Escape') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setOpen(false);
                                    triggerRef.current?.focus();
                                } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                                    e.preventDefault();
                                    step(e.key === 'ArrowDown' ? 1 : -1);
                                } else if (e.key === 'Home' || e.key === 'End') {
                                    e.preventDefault();
                                    focusOption(e.key === 'Home' ? 0 : Number.MAX_SAFE_INTEGER);
                                } else if (e.key === 'Tab') {
                                    setOpen(false);
                                }
                            }}
                        >
                            {options.map((option) => {
                                const selected = option.value === value;
                                return (
                                    <button
                                        key={option.value}
                                        type="button"
                                        role="option"
                                        className="dropdown-option"
                                        aria-selected={selected}
                                        onClick={() => pick(option.value)}
                                    >
                                        <span className="dropdown-option-main">
                                            {option.icon ? <span className="provider-brand-label">{option.icon}<span className="provider-brand-text" dir="auto">{option.label}</span></span> : <span dir="auto">{option.label}</span>}
                                        </span>
                                        {selected && <Check size={12} className="dropdown-option-check" aria-hidden="true" />}
                                    </button>
                                );
                            })}
                        </m.div>
                    )}
                </AnimatePresence>,
                portalHost,
            )}
        </div>
    );
}
