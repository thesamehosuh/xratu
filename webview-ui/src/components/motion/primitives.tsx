import {
    AnimatePresence,
    LayoutGroup,
    LazyMotion,
    MotionConfig,
    domMax,
    m,
    type Transition,
} from 'motion/react';
import {
    useCallback,
    useEffect,
    useId,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type CSSProperties,
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactNode,
} from 'react';
import { prefersReducedMotion } from '../../motion';

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export const XRATU_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

export const XRATU_SPRING: Transition = {
    type: 'spring',
    stiffness: 520,
    damping: 36,
    mass: 0.65,
};

export const XRATU_SPRING_SOFT: Transition = {
    type: 'spring',
    stiffness: 360,
    damping: 30,
    mass: 0.8,
};

export const XRATU_SETTLE: Transition = {
    duration: 0.2,
    ease: XRATU_EASE,
};

export const XRATU_POPOVER_TRANSITION: Transition = {
    duration: 0.15,
    ease: XRATU_EASE,
};

/**
 * Shared directional emergence preset for floating popovers, dropdowns, and
 * context menus so every overlay in Xratu Desktop shares one physical feel.
 */
export function popoverMotion(origin: 'up' | 'down' | 'point' = 'down') {
    const dy = origin === 'up' ? 6 : origin === 'down' ? -6 : -3;
    return {
        initial: { opacity: 0, y: dy, scale: 0.975 },
        animate: { opacity: 1, y: 0, scale: 1 },
        exit: { opacity: 0, y: dy * 0.65, scale: 0.985, pointerEvents: 'none' as const },
        transition: XRATU_POPOVER_TRANSITION,
    };
}

/**
 * Pixel-exact, RTL-safe sliding active pill hook used across all segmented
 * controls and tab strips (SettingsSegmented, ThinkingSegControl, Command
 * Palette modes, Add Project tabs, Surface tabs). Measures offset geometry
 * directly inside the positioned track so modal animations, parent scrolling,
 * and RTL layouts can never cause pill drift.
 */
export function useSlidingIndicator(
    activeKey: unknown,
    activeSelector = '[aria-checked="true"], [aria-selected="true"], .active',
) {
    const containerRef = useRef<HTMLDivElement>(null);
    const indicatorRef = useRef<HTMLSpanElement>(null);
    const readyRef = useRef(false);
    const lastRectRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null);

    const sync = useCallback((animate: boolean) => {
        const container = containerRef.current;
        const indicator = indicatorRef.current;
        if (!container || !indicator) return;
        const target = container.querySelector<HTMLElement>(activeSelector);
        if (!target || target.offsetWidth === 0 || target.offsetHeight === 0) {
            lastRectRef.current = null;
            indicator.style.opacity = '0';
            return;
        }
        const left = target.offsetLeft;
        const top = target.offsetTop;
        const width = target.offsetWidth;
        const height = target.offsetHeight;
        const prev = lastRectRef.current;
        if (prev && prev.left === left && prev.top === top && prev.width === width && prev.height === height) {
            return;
        }
        lastRectRef.current = { left, top, width, height };
        if (animate && readyRef.current && !prefersReducedMotion()) {
            indicator.dataset.animated = 'true';
        } else {
            delete indicator.dataset.animated;
        }
        indicator.style.transform = `translate3d(${left}px, ${top}px, 0)`;
        indicator.style.width = `${width}px`;
        indicator.style.height = `${height}px`;
        indicator.style.opacity = '1';
        if (!readyRef.current) {
            requestAnimationFrame(() => {
                readyRef.current = true;
            });
        }
    }, [activeSelector]);

    useIsoLayoutEffect(() => {
        sync(true);
    }, [activeKey, sync]);

    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;
        const raf = requestAnimationFrame(() => sync(false));
        let observer: ResizeObserver | undefined;
        if (typeof ResizeObserver !== 'undefined') {
            observer = new ResizeObserver(() => sync(false));
            observer.observe(container);
            container.querySelectorAll<HTMLElement>('button, [role="tab"], [role="radio"]').forEach((child) => {
                observer?.observe(child);
            });
        }
        let alive = true;
        const fontsReady = typeof document !== 'undefined' ? document.fonts?.ready : undefined;
        if (fontsReady) {
            void fontsReady.then(() => {
                if (alive) sync(false);
            });
        }
        return () => {
            alive = false;
            cancelAnimationFrame(raf);
            observer?.disconnect();
        };
    }, [sync]);

    return { containerRef, indicatorRef };
}

/**
 * Delegated pointer tracker for Motion Primitives Spotlight / MagicCard glow
 * on any element matching `.xratu-spotlight`, `.desktop-surface-picker-card`,
 * `.desktop-theme-card`, or `.desktop-welcome-card` - zero React re-renders.
 */
const SPOTLIGHT_SELECTOR = '.xratu-spotlight, .desktop-surface-picker-item, .desktop-theme-card, .xratu-onboarding-path, .desktop-welcome-card';

function useSpotlightTracking(disabled: boolean): void {
    useEffect(() => {
        if (disabled || typeof document === 'undefined') return;
        const onMove = (event: PointerEvent) => {
            const target = event.target;
            if (!(target instanceof Element)) return;
            const card = target.closest<HTMLElement>(SPOTLIGHT_SELECTOR);
            if (!card) return;
            const rect = card.getBoundingClientRect();
            card.style.setProperty('--xr-mx', `${Math.round(event.clientX - rect.left)}px`);
            card.style.setProperty('--xr-my', `${Math.round(event.clientY - rect.top)}px`);
        };
        document.addEventListener('pointermove', onMove, { passive: true });
        return () => document.removeEventListener('pointermove', onMove);
    }, [disabled]);
}

/**
 * Animate UI Theme Toggler: triggers a circular View Transition ripple
 * centered on the invoking element (or viewport center) when switching themes.
 * Falls back cleanly to an immediate update if unsupported or reduced-motion.
 */
export function runThemeRipple(
    apply: () => void,
    origin?: { x: number; y: number } | HTMLElement | null,
): void {
    if (
        typeof document === 'undefined'
        || prefersReducedMotion()
        || typeof (document as Document & { startViewTransition?: (cb: () => void) => { ready: Promise<void> } }).startViewTransition !== 'function'
    ) {
        apply();
        return;
    }

    let x = window.innerWidth / 2;
    let y = window.innerHeight / 2;
    if (origin instanceof HTMLElement) {
        const rect = origin.getBoundingClientRect();
        x = rect.left + rect.width / 2;
        y = rect.top + rect.height / 2;
    } else if (origin && typeof origin.x === 'number' && typeof origin.y === 'number') {
        x = origin.x;
        y = origin.y;
    }
    const maxRadius = Math.hypot(
        Math.max(x, window.innerWidth - x),
        Math.max(y, window.innerHeight - y),
    );
    const startVT = (document as Document & {
        startViewTransition: (cb: () => void) => { ready: Promise<void> };
    }).startViewTransition.bind(document);
    try {
        const transition = startVT(() => { apply(); });
        void transition.ready.then(() => {
            document.documentElement.animate(
                {
                    clipPath: [
                        `circle(0px at ${x}px ${y}px)`,
                        `circle(${Math.ceil(maxRadius)}px at ${x}px ${y}px)`,
                    ],
                },
                {
                    duration: 420,
                    easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
                    pseudoElement: '::view-transition-new(root)',
                },
            );
        }).catch(() => undefined);
    } catch {
        apply();
    }
}

/**
 * Root motion provider wrapping the desktop workbench.
 * Syncs Motion's reducedMotion policy with Xratu's Appearance > Motion setting
 * and installs zero-rerender delegated card spotlight tracking.
 */
export function XratuMotionRoot({
    reduced,
    children,
}: {
    reduced: boolean;
    children: ReactNode;
}) {
    useSpotlightTracking(reduced);
    return (
        <LazyMotion features={domMax}>
            <MotionConfig reducedMotion={reduced ? 'always' : 'user'} transition={XRATU_SETTLE}>
                <LayoutGroup>{children}</LayoutGroup>
            </MotionConfig>
        </LazyMotion>
    );
}

/**
 * Motion Primitives-style smooth disclosure: animates BOTH opening and closing
 * height + opacity cleanly without snapping native <details> closures.
 */
export function MotionDisclosure({
    open,
    id,
    className,
    children,
}: {
    open: boolean;
    id?: string;
    className?: string;
    children: ReactNode;
}) {
    return (
        <AnimatePresence initial={false}>
            {open && (
                <m.div
                    id={id}
                    className={className}
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.24, ease: XRATU_EASE }}
                    style={{ overflow: 'hidden' }}
                >
                    {children}
                </m.div>
            )}
        </AnimatePresence>
    );
}

/**
 * Motion Primitives TransitionPanel: directional blur + fade crossfade when
 * switching Settings categories, modal tabs, or onboarding views.
 */
export function MotionTransitionPanel({
    activeKey,
    direction = 1,
    className,
    children,
}: {
    activeKey: string;
    direction?: number;
    className?: string;
    children: ReactNode;
}) {
    return (
        <AnimatePresence mode="wait" initial={false}>
            <m.div
                key={activeKey}
                className={className}
                initial={{ opacity: 0, y: direction * 5, filter: 'blur(2px)' }}
                animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                exit={{ opacity: 0, y: direction * -3, filter: 'blur(2px)', pointerEvents: 'none' }}
                transition={{ duration: 0.12, ease: XRATU_EASE }}
            >
                {children}
            </m.div>
        </AnimatePresence>
    );
}

/**
 * Magic UI BlurFade entrance wrapper for welcome headers and hero cards.
 */
export function BlurFade({
    delay = 0,
    yOffset = 8,
    className,
    children,
}: {
    delay?: number;
    yOffset?: number;
    className?: string;
    children: ReactNode;
}) {
    return (
        <m.div
            className={className}
            initial={{ opacity: 0, y: yOffset, filter: 'blur(4px)' }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
            transition={{ duration: 0.34, delay, ease: XRATU_EASE }}
        >
            {children}
        </m.div>
    );
}

/**
 * Magic UI-inspired AnimatedBeam connector wire between two nodes in Xratu's
 * Proxy Route Map (Xratu <-> Mihomo/Proxy <-> Provider).
 */
export function AnimatedBeamWire({
    tone = 'active',
    delay = 0,
    curvature = -10,
}: {
    tone?: 'active' | 'warning' | 'offline' | 'error';
    delay?: number;
    curvature?: number;
}) {
    const uid = useId().replace(/:/g, '');
    const gradId = `xr-beam-${uid}`;
    const d = `M 2 18 Q 70 ${18 + curvature} 138 18`;
    const color = tone === 'warning'
        ? '#f59e0b'
        : 'var(--surface-accent, var(--xratu-accent, #14e3c8))';

    return (
        <svg
            className={`xratu-beam-wire is-${tone}`}
            viewBox="0 0 140 36"
            preserveAspectRatio="none"
            aria-hidden="true"
        >
            <defs>
                <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="0%">
                    <stop offset="0%" stopColor={color} stopOpacity="0" />
                    <stop offset="45%" stopColor={color} stopOpacity="0.95" />
                    <stop offset="100%" stopColor="#ffffff" stopOpacity="1" />
                </linearGradient>
            </defs>
            <path className="xratu-beam-track" d={d} />
            <path
                className="xratu-beam-glow"
                d={d}
                stroke={`url(#${gradId})`}
                style={delay ? { animationDelay: `${delay}s` } : undefined}
            />
            <path
                className="xratu-beam-pulse"
                d={d}
                stroke={`url(#${gradId})`}
                style={delay ? { animationDelay: `${delay}s` } : undefined}
            />
        </svg>
    );
}

/**
 * Motion Primitives BorderTrail: razor-thin glowing accent comet along an
 * active container's border while work is in flight.
 */
export function BorderTrail({ active, tone = 'accent' }: { active: boolean; tone?: 'accent' | 'warning' }) {
    return (
        <span
            className={`xratu-border-trail${active ? ' is-active' : ''}${tone === 'warning' ? ' is-warning' : ''}`}
            aria-hidden="true"
        />
    );
}

/**
 * Kokonut UI Hold Button: press-and-hold confirmation for destructive actions.
 * Fills along inline-start -> inline-end, drains back smoothly if released early,
 * and fires `onConfirm` once held for `holdMs` (also supports Space/Enter hold).
 */
export function HoldConfirmButton({
    holdMs = 850,
    disabled,
    className,
    holdingLabel,
    onConfirm,
    children,
}: {
    holdMs?: number;
    disabled?: boolean;
    className?: string;
    holdingLabel?: string;
    onConfirm: () => void;
    children: ReactNode;
}) {
    const [progress, setProgress] = useState(0);
    const [holding, setHolding] = useState(false);
    const rafRef = useRef(0);
    const startRef = useRef(0);
    const firedRef = useRef(false);

    const stopHold = useCallback(() => {
        cancelAnimationFrame(rafRef.current);
        setHolding(false);
        setProgress(0);
    }, []);

    const beginHold = useCallback(() => {
        if (disabled) return;
        firedRef.current = false;
        setHolding(true);
        startRef.current = performance.now();
        const tick = (now: number) => {
            const p = Math.min(1, (now - startRef.current) / holdMs);
            setProgress(p);
            if (p >= 1) {
                firedRef.current = true;
                setHolding(false);
                setProgress(0);
                onConfirm();
                return;
            }
            rafRef.current = requestAnimationFrame(tick);
        };
        rafRef.current = requestAnimationFrame(tick);
    }, [disabled, holdMs, onConfirm]);

    useEffect(() => () => cancelAnimationFrame(rafRef.current), []);

    const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
        if ((event.key === 'Enter' || event.key === ' ') && !event.repeat) {
            event.preventDefault();
            beginHold();
        }
    };

    const onKeyUp = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            if (!firedRef.current) stopHold();
        }
    };

    return (
        <button
            type="button"
            disabled={disabled}
            className={`xratu-hold-btn${holding ? ' is-holding' : ''}${className ? ` ${className}` : ''}`}
            onPointerDown={beginHold}
            onPointerUp={stopHold}
            onPointerLeave={stopHold}
            onPointerCancel={stopHold}
            onKeyDown={onKeyDown}
            onKeyUp={onKeyUp}
        >
            <span
                className="xratu-hold-fill"
                aria-hidden="true"
                style={{ transform: `scaleX(${progress})` }}
            />
            <span className="xratu-hold-content">
                {holding && holdingLabel ? holdingLabel : children}
            </span>
        </button>
    );
}

const DIGIT_REELS: Record<'en' | 'fa', readonly string[]> = {
    en: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'],
    fa: ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'],
};

function digitIndex(ch: string): { script: 'en' | 'fa'; index: number } | null {
    const code = ch.charCodeAt(0);
    if (code >= 48 && code <= 57) return { script: 'en', index: code - 48 };
    if (code >= 0x06f0 && code <= 0x06f9) return { script: 'fa', index: code - 0x06f0 };
    return null;
}

/**
 * Strict-CSP-safe rolling numeric counter supporting English (0-9) and Persian
 * (۰-۹) digits via Motion spring reels. Works identically in SSR and Electron
 * without Shadow DOM inline <style> injection.
 */
export function RollingNumber({
    value,
    locales = 'en-US',
    format,
    prefix,
    suffix,
    className,
    style,
}: {
    value: number;
    locales?: string;
    format?: Intl.NumberFormatOptions;
    prefix?: string;
    suffix?: string;
    className?: string;
    style?: CSSProperties;
}) {
    const formatted = useMemo(() => {
        try {
            const body = new Intl.NumberFormat(locales, format).format(value);
            return `${prefix ?? ''}${body}${suffix ?? ''}`;
        } catch {
            return `${prefix ?? ''}${value}${suffix ?? ''}`;
        }
    }, [format, locales, prefix, suffix, value]);

    const [clientReady, setClientReady] = useState(false);
    useEffect(() => {
        if (typeof window !== 'undefined') setClientReady(true);
    }, []);

    if (!clientReady || prefersReducedMotion()) {
        return <span className={className} style={style}>{formatted}</span>;
    }

    const chars = Array.from(formatted);
    return (
        <span className={`xratu-roll-num${className ? ` ${className}` : ''}`} style={style} aria-label={formatted}>
            {chars.map((ch, idx) => {
                const parsed = digitIndex(ch);
                if (!parsed) {
                    return <span key={`s-${chars.length - idx}-${ch}`} className="xratu-roll-static" aria-hidden="true">{ch}</span>;
                }
                const reel = DIGIT_REELS[parsed.script];
                return (
                    <span key={`d-${chars.length - idx}-${parsed.script}`} className="xratu-roll-slot" aria-hidden="true">
                        <m.span
                            className="xratu-roll-reel"
                            initial={false}
                            animate={{ y: `${-parsed.index * 10}%` }}
                            transition={{ duration: 0.36, ease: XRATU_EASE }}
                        >
                            {reel.map((d) => (
                                <span key={d} className="xratu-roll-digit">{d}</span>
                            ))}
                        </m.span>
                    </span>
                );
            })}
        </span>
    );
}
