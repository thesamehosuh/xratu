import { AlertCircle } from 'lucide-react';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useSlidingIndicator } from './motion/primitives';

/**
 * Compact inline (!) info badge that reveals explanatory help on hover/focus
 * in a top-layer portal so it never clips under sticky headers or scroll containers.
 */
export function InfoTip({
    text,
    label,
}: {
    text: string;
    label?: string;
}) {
    const btnRef = useRef<HTMLButtonElement>(null);
    const [pos, setPos] = useState<{ left: number; top: number; below: boolean } | null>(null);

    const show = useCallback(() => {
        const btn = btnRef.current;
        if (!btn) return;
        const rect = btn.getBoundingClientRect();
        const popWidth = Math.min(272, window.innerWidth - 24);
        const below = rect.top < 110;
        const rawLeft = rect.left + rect.width / 2 - popWidth / 2;
        const left = Math.max(12, Math.min(rawLeft, window.innerWidth - popWidth - 12));
        const top = below ? rect.bottom + 8 : rect.top - 8;
        setPos({ left, top, below });
    }, []);

    const hide = useCallback(() => setPos(null), []);

    if (!text) return null;
    return (
        <span
            className="xratu-info-tip"
            onMouseEnter={show}
            onMouseLeave={hide}
            onFocus={show}
            onBlur={hide}
        >
            <button
                ref={btnRef}
                type="button"
                className="xratu-info-tip-btn"
                aria-label={label ? `${label}: ${text}` : text}
            >
                <AlertCircle size={13} aria-hidden="true" />
            </button>
            {pos && typeof document !== 'undefined' && createPortal(
                <span
                    className={`xratu-info-tip-pop is-portal${pos.below ? ' is-below' : ''}`}
                    role="tooltip"
                    dir="auto"
                    style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
                >
                    {text}
                </span>,
                document.body && (btnRef.current?.closest('.desktop-app, .app') ?? document.body),
            )}
        </span>
    );
}

/**
 * Tactile Xratu toggle switch (replaces ugly text-only Enabled/Disabled buttons).
 * Accessible `role="switch"`, smooth accent fill, RTL-aware sliding thumb.
 */
export function SettingsSwitch({
    checked,
    disabled,
    label,
    onChange,
}: {
    checked: boolean;
    disabled?: boolean;
    label: string;
    onChange: (next: boolean) => void;
}) {
    return (
        <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={label}
            disabled={disabled}
            className={`xratu-switch${checked ? ' is-on' : ''}`}
            onClick={() => onChange(!checked)}
        >
            <span className="xratu-switch-thumb" aria-hidden="true" />
        </button>
    );
}

/**
 * Tactile segmented control ("show, not tell") for 2-4 clear choices,
 * with a GPU-accelerated sliding accent-tinted indicator pill.
 */
export function SettingsSegmented<T extends string>({
    id,
    className,
    label,
    value,
    disabled,
    options,
    onChange,
}: {
    id?: string;
    className?: string;
    label: string;
    value: T;
    disabled?: boolean;
    options: Array<{ value: T; label: string; content?: ReactNode }>;
    onChange: (next: T) => void;
}) {
    const { containerRef, indicatorRef } = useSlidingIndicator(
        `${String(value)}:${options.length}`,
        '[role="radio"][aria-checked="true"]',
    );

    return (
        <div
            ref={containerRef}
            id={id}
            className={`xratu-segmented${className ? ` ${className}` : ''}`}
            role="radiogroup"
            aria-label={label}
        >
            <span ref={indicatorRef} className="xratu-sliding-pill xratu-segmented-slider" aria-hidden="true" />
            {options.map((opt) => {
                const active = opt.value === value;
                return (
                    <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        aria-label={opt.label}
                        disabled={disabled}
                        className={`xratu-segmented-btn${active ? ' active' : ''}`}
                        onClick={() => { if (!active) onChange(opt.value); }}
                    >
                        <span className="xratu-segmented-btn-label">{opt.content ?? opt.label}</span>
                    </button>
                );
            })}
        </div>
    );
}

/**
 * Clean grouped settings row inspired by T3 Code's Settings cards,
 * styled in Xratu's warm, calm visual language.
 */
export function SettingsRow({
    title,
    description,
    info,
    badge,
    control,
    htmlFor,
    children,
}: {
    title: ReactNode;
    description?: string;
    info?: string;
    badge?: ReactNode;
    control?: ReactNode;
    htmlFor?: string;
    children?: ReactNode;
}) {
    return (
        <div className="xratu-settings-row">
            <div className="xratu-settings-row-main">
                <span className="xratu-settings-row-head">
                    {htmlFor ? (
                        <label className="xratu-settings-row-title" htmlFor={htmlFor}>{title}</label>
                    ) : (
                        <strong className="xratu-settings-row-title">{title}</strong>
                    )}
                    {info && <InfoTip text={info} />}
                    {badge}
                </span>
                {description && <p className="xratu-settings-row-desc">{description}</p>}
                {children}
            </div>
            {control && <div className="xratu-settings-row-control">{control}</div>}
        </div>
    );
}

export function SettingsEmptyState({ title, action, onAction, hint, disabled }: {
    title: string;
    action: string;
    onAction: () => void;
    hint?: string;
    disabled?: boolean;
}) {
    return (
        <div className="settings-empty-state">
            <div>
                <strong className="xratu-settings-row-title" role="status">{title}</strong>
                {hint && <p className="xratu-settings-row-desc">{hint}</p>}
            </div>
            <button type="button" className="settings-primary-action" disabled={disabled} onClick={onAction}>
                {action}
            </button>
        </div>
    );
}
