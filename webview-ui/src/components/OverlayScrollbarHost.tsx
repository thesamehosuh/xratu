import { useEffect, useRef } from 'react';

interface ThumbMetrics {
    top: number;
    left: number;
    trackTop: number;
    trackHeight: number;
    thumbHeight: number;
}

const MIN_THUMB = 26;
const EDGE_INSET = 3;
const TRACK_PAD = 4;

const MODAL_OVERLAY_SELECTOR = '.desktop-palette-backdrop, .desktop-settings-backdrop, .desktop-modal-backdrop, .side-panel-backdrop, .xratu-sidebar-picker-backdrop';

function isCoveredByModal(el: HTMLElement): boolean {
    const overlays = document.querySelectorAll(MODAL_OVERLAY_SELECTOR);
    if (overlays.length === 0) return false;
    const topOverlay = overlays[overlays.length - 1];
    return !topOverlay.contains(el);
}

function isScrollableElement(el: Element | null): el is HTMLElement {
    if (!(el instanceof HTMLElement)) return false;
    if (el === document.body || el === document.documentElement) return false;
    if (el.hasAttribute('data-no-overlay-scroll')) return false;
    if (el.closest('[inert]') || isCoveredByModal(el)) return false;
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'SELECT') return false;
    if (el.scrollHeight <= el.clientHeight + 6) return false;
    const style = window.getComputedStyle(el);
    const oy = style.overflowY;
    if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') return false;
    const rect = el.getBoundingClientRect();
    return rect.height >= 48 && rect.width >= 48;
}

function findScrollableAncestor(target: EventTarget | null): HTMLElement | null {
    let node: Element | null = target instanceof Element ? target : null;
    while (node && node !== document.documentElement) {
        if (isScrollableElement(node)) return node;
        node = node.parentElement;
    }
    return null;
}

function measureThumb(el: HTMLElement): ThumbMetrics | null {
    if (el.closest('[inert]') || isCoveredByModal(el)) return null;
    const scrollHeight = el.scrollHeight;
    const clientHeight = el.clientHeight;
    if (scrollHeight <= clientHeight + 2) return null;
    const rect = el.getBoundingClientRect();
    if (rect.height < 48 || rect.width < 48) return null;

    const trackTop = rect.top + TRACK_PAD;
    const trackHeight = Math.max(24, rect.height - TRACK_PAD * 2);
    const rawThumb = (clientHeight / scrollHeight) * trackHeight;
    const thumbHeight = Math.max(MIN_THUMB, Math.min(trackHeight, rawThumb));
    const maxScroll = Math.max(1, scrollHeight - clientHeight);
    const progress = Math.max(0, Math.min(1, el.scrollTop / maxScroll));
    const top = trackTop + progress * Math.max(0, trackHeight - thumbHeight);

    const isRtl = window.getComputedStyle(el).direction === 'rtl';
    const left = isRtl ? rect.left + EDGE_INSET : rect.right - EDGE_INSET - 6;

    return { top, left, trackTop, trackHeight, thumbHeight };
}

/**
 * Global modern ultra-thin overlay scrollbar host (Linear / macOS style).
 * Updates track & thumb geometry directly on the DOM (zero React re-renders
 * during scroll/resize/pointermove) and observes container resizes so sidebar
 * drags never leave the scrollbar lagging behind.
 */
export function OverlayScrollbarHost() {
    const trackRef = useRef<HTMLDivElement>(null);
    const thumbRef = useRef<HTMLDivElement>(null);
    const activeElRef = useRef<HTMLElement | null>(null);
    const metricsRef = useRef<ThumbMetrics | null>(null);
    const visibleRef = useRef(false);
    const draggingRef = useRef(false);
    const prevUserSelectRef = useRef<string | null>(null);
    const hoverThumbRef = useRef(false);
    const dragStartYRef = useRef(0);
    const dragStartScrollTopRef = useRef(0);
    const hideTimerRef = useRef<number | null>(null);
    const pointerRafRef = useRef<number | null>(null);
    const pendingPointerRef = useRef<{ target: EventTarget | null; clientX: number } | null>(null);
    const mutationRafRef = useRef<number | null>(null);

    useEffect(() => {
        const track = trackRef.current;
        const thumb = thumbRef.current;
        if (!track || !thumb) return;

        let resizeObserver: ResizeObserver | null = null;
        let observedEl: HTMLElement | null = null;

        const clearHide = () => {
            if (hideTimerRef.current !== null) {
                window.clearTimeout(hideTimerRef.current);
                hideTimerRef.current = null;
            }
        };

        const setVisible = (visible: boolean) => {
            visibleRef.current = visible;
            track.classList.toggle('is-visible', visible);
        };

        const setDragging = (dragging: boolean) => {
            draggingRef.current = dragging;
            track.classList.toggle('is-dragging', dragging);
        };

        const endDrag = () => {
            if (draggingRef.current) {
                setDragging(false);
            }
            if (prevUserSelectRef.current !== null) {
                document.body.style.userSelect = prevUserSelectRef.current;
                prevUserSelectRef.current = null;
            }
        };

        const hideCompletely = () => {
            clearHide();
            setVisible(false);
            endDrag();
            hoverThumbRef.current = false;
            metricsRef.current = null;
            track.style.display = 'none';
            if (resizeObserver && observedEl) {
                resizeObserver.unobserve(observedEl);
                observedEl = null;
            }
            activeElRef.current = null;
        };

        const scheduleHide = (delayMs = 900) => {
            clearHide();
            if (draggingRef.current || hoverThumbRef.current) return;
            hideTimerRef.current = window.setTimeout(() => {
                setVisible(false);
            }, delayMs);
        };

        const sync = (el: HTMLElement | null, keepVisible: boolean) => {
            if (!el || !el.isConnected) {
                hideCompletely();
                return;
            }
            const next = measureThumb(el);
            if (!next) {
                hideCompletely();
                return;
            }
            if (activeElRef.current !== el) {
                if (resizeObserver && observedEl) resizeObserver.unobserve(observedEl);
                activeElRef.current = el;
                if (resizeObserver) {
                    resizeObserver.observe(el);
                    observedEl = el;
                }
            }
            metricsRef.current = next;
            track.style.display = '';
            track.style.top = `${next.trackTop}px`;
            track.style.left = `${next.left}px`;
            track.style.height = `${next.trackHeight}px`;
            thumb.style.transform = `translate3d(0, ${Math.max(0, next.top - next.trackTop)}px, 0)`;
            thumb.style.height = `${next.thumbHeight}px`;
            if (keepVisible) {
                setVisible(true);
                scheduleHide(draggingRef.current ? 4000 : 950);
            }
        };

        if (typeof ResizeObserver !== 'undefined') {
            resizeObserver = new ResizeObserver(() => {
                if (activeElRef.current && (visibleRef.current || draggingRef.current)) {
                    sync(activeElRef.current, false);
                }
            });
        }

        // Apply scroll position directly without React state lag so wheel scrolling stays locked 1:1.
        const onScroll = (event: Event) => {
            const target = event.target;
            if (!(target instanceof HTMLElement)) return;
            if (target !== activeElRef.current && !isScrollableElement(target)) return;
            sync(target, true);
        };

        const onPointerMove = (event: PointerEvent) => {
            if (draggingRef.current) {
                const el = activeElRef.current;
                if (!el) return;
                const rect = el.getBoundingClientRect();
                const trackHeight = Math.max(24, rect.height - TRACK_PAD * 2);
                const thumbHeight = Math.max(MIN_THUMB, Math.min(trackHeight, (el.clientHeight / el.scrollHeight) * trackHeight));
                const scrollableTrack = Math.max(1, trackHeight - thumbHeight);
                const maxScroll = Math.max(1, el.scrollHeight - el.clientHeight);
                const deltaY = event.clientY - dragStartYRef.current;
                el.scrollTop = dragStartScrollTopRef.current + (deltaY / scrollableTrack) * maxScroll;
                sync(el, true);
                return;
            }
            // Skip hover edge probing while another drag (like sidebar resize or text selection) is active.
            if (hoverThumbRef.current || event.buttons !== 0) return;
            pendingPointerRef.current = { target: event.target, clientX: event.clientX };
            if (pointerRafRef.current === null) {
                pointerRafRef.current = window.requestAnimationFrame(() => {
                    pointerRafRef.current = null;
                    const pending = pendingPointerRef.current;
                    pendingPointerRef.current = null;
                    if (!pending || draggingRef.current || hoverThumbRef.current) return;
                    const scrollable = findScrollableAncestor(pending.target);
                    if (!scrollable) return;
                    const rect = scrollable.getBoundingClientRect();
                    const isRtl = window.getComputedStyle(scrollable).direction === 'rtl';
                    const distFromEdge = isRtl ? pending.clientX - rect.left : rect.right - pending.clientX;
                    if (distFromEdge >= -6 && distFromEdge <= 28) {
                        sync(scrollable, true);
                    }
                });
            }
        };

        const onPointerUp = () => {
            if (!draggingRef.current && prevUserSelectRef.current === null) return;
            endDrag();
            const el = activeElRef.current;
            if (el) sync(el, true);
        };

        const onLayoutResize = () => {
            if (activeElRef.current && (visibleRef.current || draggingRef.current)) {
                sync(activeElRef.current, false);
            }
        };

        const observer = new MutationObserver(() => {
            if (!activeElRef.current || (!visibleRef.current && !draggingRef.current)) return;
            if (mutationRafRef.current !== null) return;
            mutationRafRef.current = window.requestAnimationFrame(() => {
                mutationRafRef.current = null;
                const el = activeElRef.current;
                if (!el) return;
                if (!el.isConnected || el.closest('[inert]') || isCoveredByModal(el)) {
                    hideCompletely();
                    return;
                }
                const rect = el.getBoundingClientRect();
                if (rect.width < 48 || rect.height < 48 || el.scrollHeight <= el.clientHeight + 2) {
                    hideCompletely();
                } else if (visibleRef.current || draggingRef.current) {
                    sync(el, false);
                }
            });
        });
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['inert'] });

        document.addEventListener('scroll', onScroll, { capture: true, passive: true });
        window.addEventListener('pointermove', onPointerMove, { passive: true });
        window.addEventListener('pointerup', onPointerUp);
        window.addEventListener('pointercancel', onPointerUp);
        window.addEventListener('blur', onPointerUp);
        window.addEventListener('resize', onLayoutResize, { passive: true });
        window.addEventListener('xratu:layout-resize', onLayoutResize);

        return () => {
            endDrag();
            clearHide();
            observer.disconnect();
            resizeObserver?.disconnect();
            if (pointerRafRef.current !== null) window.cancelAnimationFrame(pointerRafRef.current);
            if (mutationRafRef.current !== null) window.cancelAnimationFrame(mutationRafRef.current);
            document.removeEventListener('scroll', onScroll, { capture: true });
            window.removeEventListener('pointermove', onPointerMove);
            window.removeEventListener('pointerup', onPointerUp);
            window.removeEventListener('pointercancel', onPointerUp);
            window.removeEventListener('blur', onPointerUp);
            window.removeEventListener('resize', onLayoutResize);
            window.removeEventListener('xratu:layout-resize', onLayoutResize);
        };
    }, []);

    return (
        <div
            ref={trackRef}
            className="xratu-overlay-sb-track"
            style={{ display: 'none' }}
            aria-hidden="true"
            onPointerEnter={() => {
                hoverThumbRef.current = true;
                if (hideTimerRef.current !== null) {
                    window.clearTimeout(hideTimerRef.current);
                    hideTimerRef.current = null;
                }
                trackRef.current?.classList.add('is-visible');
            }}
            onPointerLeave={() => {
                hoverThumbRef.current = false;
                if (!draggingRef.current) {
                    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
                    hideTimerRef.current = window.setTimeout(() => {
                        if (!hoverThumbRef.current && !draggingRef.current) {
                            trackRef.current?.classList.remove('is-visible');
                        }
                    }, 550);
                }
            }}
            onPointerDown={(event) => {
                const el = activeElRef.current;
                const metrics = metricsRef.current;
                if (!el || !metrics) return;
                event.preventDefault();
                event.stopPropagation();
                const target = event.target as HTMLElement;
                if (!target.classList.contains('xratu-overlay-sb-thumb')) {
                    const clickOffset = event.clientY - metrics.trackTop - metrics.thumbHeight / 2;
                    const maxTrack = Math.max(1, metrics.trackHeight - metrics.thumbHeight);
                    const ratio = Math.max(0, Math.min(1, clickOffset / maxTrack));
                    el.scrollTop = ratio * Math.max(0, el.scrollHeight - el.clientHeight);
                }
                draggingRef.current = true;
                dragStartYRef.current = event.clientY;
                dragStartScrollTopRef.current = el.scrollTop;
                if (prevUserSelectRef.current === null) {
                    prevUserSelectRef.current = document.body.style.userSelect;
                }
                document.body.style.userSelect = 'none';
                trackRef.current?.classList.add('is-dragging', 'is-visible');
                const next = measureThumb(el);
                if (next && trackRef.current && thumbRef.current) {
                    metricsRef.current = next;
                    trackRef.current.style.top = `${next.trackTop}px`;
                    trackRef.current.style.left = `${next.left}px`;
                    trackRef.current.style.height = `${next.trackHeight}px`;
                    thumbRef.current.style.transform = `translate3d(0, ${Math.max(0, next.top - next.trackTop)}px, 0)`;
                    thumbRef.current.style.height = `${next.thumbHeight}px`;
                }
            }}
        >
            <div ref={thumbRef} className="xratu-overlay-sb-thumb" />
        </div>
    );
}
