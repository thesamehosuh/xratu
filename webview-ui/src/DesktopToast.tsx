import { AnimatePresence, m } from 'motion/react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { XRATU_EASE } from './components/motion/primitives';

export interface ToastAction {
    label: string;
    primary?: boolean;
    onClick: () => void;
}

export interface ToastItem {
    id: string;
    message: string;
    detail?: string;
    tone?: 'calm' | 'success' | 'warning' | 'error';
    actionLabel?: string;
    onAction?: () => void;
    actions?: ToastAction[];
}

export function DesktopToast({
    toast,
    closeLabel,
    detailsShowLabel = 'Details',
    detailsHideLabel = 'Hide',
    onDismiss,
}: {
    toast: ToastItem | null;
    closeLabel: string;
    detailsShowLabel?: string;
    detailsHideLabel?: string;
    onDismiss: (id: string) => void;
}) {
    const [hovered, setHovered] = useState(false);
    const [expandedId, setExpandedId] = useState<string | null>(null);
    const onDismissRef = useRef(onDismiss);
    onDismissRef.current = onDismiss;

    const toastId = toast?.id ?? null;
    const toastTone = toast?.tone ?? 'calm';
    const detailsOpen = Boolean(toastId && expandedId === toastId);

    // Reset hover state whenever a new toast replaces the previous one so an old
    // hover can never freeze the next notification's auto-dismiss timer.
    useEffect(() => {
        setHovered(false);
    }, [toastId]);

    // Key the timer strictly on toastId + tone (not object identity or callback identity)
    // so parent re-renders while streaming never reset the auto-dismiss timer.
    useEffect(() => {
        if (!toastId || hovered || detailsOpen) return;
        const duration = toastTone === 'error' || toastTone === 'warning' ? 6_500 : 3_800;
        const timer = window.setTimeout(() => onDismissRef.current(toastId), duration);
        return () => window.clearTimeout(timer);
    }, [detailsOpen, hovered, toastId, toastTone]);

    const tone = toast?.tone ?? 'calm';
    const isRich = Boolean(toast && (toast.detail || toast.actions?.length || (toast.actionLabel && toast.onAction) || tone === 'error' || tone === 'warning'));
    const resolvedActions: ToastAction[] = toast?.actions?.length
        ? toast.actions
        : (toast?.actionLabel && toast.onAction ? [{ label: toast.actionLabel, onClick: toast.onAction }] : []);

    return (
        <div className="desktop-toast-stack">
        <AnimatePresence mode="wait">
            {toast && (
                <m.div
                    key={toast.id}
                    className={`desktop-toast is-${tone}${isRich ? ' is-rich' : ''}`}
                    role={tone === 'error' ? 'alert' : 'status'}
                    aria-live={tone === 'error' ? 'assertive' : 'polite'}
                    initial={{ opacity: 0, y: 10, scale: 0.96 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 6, scale: 0.97 }}
                    transition={{ duration: 0.16, ease: XRATU_EASE }}
                    onMouseEnter={() => setHovered(true)}
                    onMouseLeave={() => setHovered(false)}
                >
                    <div className="desktop-toast-row">
                        <span className="desktop-toast-icon" aria-hidden="true">
                            {tone === 'success' ? (
                                <CheckCircle2 size={14} />
                            ) : tone === 'warning' ? (
                                <AlertTriangle size={14} />
                            ) : tone === 'error' ? (
                                <AlertCircle size={14} />
                            ) : (
                                <Info size={14} />
                            )}
                        </span>
                        <div className="desktop-toast-body">
                            <span className="desktop-toast-text" dir="auto">{toast.message}</span>
                            {(resolvedActions.length > 0 || toast.detail) && (
                                <div className="desktop-toast-actions">
                                    {resolvedActions.map((act) => (
                                        <button
                                            key={act.label}
                                            type="button"
                                            className={`desktop-toast-action${act.primary ? ' is-primary' : ''}`}
                                            onClick={() => {
                                                act.onClick();
                                                onDismiss(toast.id);
                                            }}
                                        >
                                            {act.label}
                                        </button>
                                    ))}
                                    {toast.detail && (
                                        <button
                                            type="button"
                                            className="desktop-toast-action is-subtle"
                                            aria-expanded={detailsOpen}
                                            onClick={() => setExpandedId((cur) => (cur === toast.id ? null : toast.id))}
                                        >
                                            {detailsOpen ? detailsHideLabel : detailsShowLabel}
                                        </button>
                                    )}
                                </div>
                            )}
                        </div>
                        <button
                            type="button"
                            className="desktop-toast-close"
                            aria-label={closeLabel}
                            onClick={() => onDismiss(toast.id)}
                        >
                            <X size={12} />
                        </button>
                    </div>
                    <AnimatePresence initial={false}>
                        {detailsOpen && toast.detail && (
                            <m.pre
                                className="desktop-toast-detail"
                                dir="ltr"
                                initial={{ height: 0, opacity: 0 }}
                                animate={{ height: 'auto', opacity: 1 }}
                                exit={{ height: 0, opacity: 0 }}
                                transition={{ duration: 0.2, ease: XRATU_EASE }}
                                style={{ overflow: 'hidden' }}
                            >
                                {toast.detail}
                            </m.pre>
                        )}
                    </AnimatePresence>
                </m.div>
            )}
        </AnimatePresence>
        </div>
    );
}
