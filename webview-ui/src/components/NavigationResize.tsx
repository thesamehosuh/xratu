import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { getLocale, t } from '../i18n';
import { getWebviewState, patchWebviewState } from '../webviewState';

const MIN = 248, MAX = 400, DEFAULT = 296;
const clampWidth = (value: number) => Math.round(Math.max(MIN, Math.min(MAX, value)));

export function NavigationResize() {
    const handle = useRef<HTMLDivElement>(null);
    const drag = useRef<{ x: number; width: number; live: number } | null>(null);
    const rafRef = useRef<number | null>(null);
    const [width, setWidth] = useState(() => {
        const saved = getWebviewState().navigationWidth;
        return typeof saved === 'number' && Number.isFinite(saved) ? clampWidth(saved) : DEFAULT;
    });

    const applyDomWidth = (next: number) => {
        const app = handle.current?.closest<HTMLElement>('.app');
        if (!app) return;
        app.style.setProperty('--navigation-desktop-width', `${next}px`);
        window.dispatchEvent(new CustomEvent('xratu:layout-resize'));
    };

    // Only remove the custom property on unmount, never on every width tick during drag.
    useLayoutEffect(() => {
        const app = handle.current?.closest<HTMLElement>('.app');
        return () => {
            if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
            app?.style.removeProperty('--navigation-desktop-width');
        };
    }, []);

    useLayoutEffect(() => {
        applyDomWidth(width);
    }, [width]);

    useEffect(() => {
        patchWebviewState({ navigationWidth: width });
    }, [width]);

    const sign = getLocale() === 'fa' ? -1 : 1;
    const commit = (value: number) => {
        const clamped = clampWidth(value);
        applyDomWidth(clamped);
        setWidth(clamped);
    };

    const finishDrag = (target?: HTMLDivElement, pointerId?: number) => {
        if (!drag.current) return;
        const finalWidth = drag.current.live;
        drag.current = null;
        if (rafRef.current !== null) {
            window.cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
        if (target && pointerId !== undefined && target.hasPointerCapture(pointerId)) {
            target.releasePointerCapture(pointerId);
        }
        commit(finalWidth);
    };

    return (
        <div
            ref={handle}
            className="navigation-resize"
            role="separator"
            tabIndex={0}
            aria-label={t('surfaceResizeNavigation')}
            aria-orientation="vertical"
            aria-valuemin={MIN}
            aria-valuemax={MAX}
            aria-valuenow={width}
            onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.currentTarget.focus();
                drag.current = { x: event.clientX, width, live: width };
                event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
                const state = drag.current;
                if (!state) return;
                const next = clampWidth(state.width + (event.clientX - state.x) * sign);
                if (next === state.live) return;
                state.live = next;
                if (rafRef.current === null) {
                    rafRef.current = window.requestAnimationFrame(() => {
                        rafRef.current = null;
                        if (drag.current) applyDomWidth(drag.current.live);
                    });
                }
            }}
            onPointerUp={(event) => finishDrag(event.currentTarget, event.pointerId)}
            onLostPointerCapture={() => finishDrag()}
            onDoubleClick={() => commit(DEFAULT)}
            onKeyDown={(event) => {
                const value = event.key === 'Home' ? MIN
                    : event.key === 'End' ? MAX
                        : event.key === 'ArrowRight' ? width + 20 * sign
                            : event.key === 'ArrowLeft' ? width - 20 * sign
                                : null;
                if (value !== null) {
                    event.preventDefault();
                    commit(value);
                }
            }}
        />
    );
}
