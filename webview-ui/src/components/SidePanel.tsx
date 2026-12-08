import { m, useIsPresent } from 'motion/react';
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { XRATU_EASE } from './motion/primitives';

// Reference-count `inert` per DOM element so nested SidePanels (e.g. a modal
// opened inside Settings) never clobber each other when unmounting together.
const inertCounts = new WeakMap<HTMLElement, number>();

/** A setup panel owns focus and Escape without interrupting the live run. */
export function SidePanel({ label, className, onClose, returnFocus, children }: {
    label: string;
    className: string;
    onClose: () => void;
    returnFocus?: () => HTMLElement | null;
    children: ReactNode;
}) {
    const ref = useRef<HTMLDivElement>(null);
    const close = useRef(onClose);
    const restore = useRef(returnFocus);
    const isPresent = useIsPresent();
    useLayoutEffect(() => { close.current = onClose; restore.current = returnFocus; });

    useEffect(() => {
        if (!isPresent) return;
        const panel = ref.current;
        if (!panel) return;
        const previous = document.activeElement as HTMLElement | null;
        const acquired: HTMLElement[] = [];
        let branch: HTMLElement = panel;
        while (branch.parentElement) {
            for (const sibling of branch.parentElement.children) {
                if (sibling !== branch && sibling instanceof HTMLElement) {
                    const count = inertCounts.get(sibling) ?? 0;
                    if (count > 0 || !sibling.inert) {
                        inertCounts.set(sibling, count + 1);
                        sibling.inert = true;
                        acquired.push(sibling);
                    }
                }
            }
            if (branch.parentElement.classList.contains('app')) break;
            branch = branch.parentElement;
        }
        const focusables = () => [...panel.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary,a[href]')]
            .filter((node) => node.getClientRects().length > 0);
        (focusables()[0] ?? panel).focus();
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                const active = document.activeElement;
                if (active?.getAttribute('aria-expanded') === 'true'
                    || active?.closest('[role="listbox"],[role="menu"],[data-panel-escape]')) return;
                event.preventDefault();
                event.stopPropagation();
                close.current();
            } else if (event.key === 'Tab') {
                const items = focusables();
                const first = items[0], last = items[items.length - 1];
                if (!first) { event.preventDefault(); panel.focus(); }
                else if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
                    event.preventDefault(); last.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault(); first.focus();
                }
            }
        };
        document.addEventListener('keydown', onKey, true);
        return () => {
            document.removeEventListener('keydown', onKey, true);
            for (const node of acquired) {
                const remaining = (inertCounts.get(node) ?? 1) - 1;
                if (remaining <= 0) {
                    inertCounts.delete(node);
                    node.inert = false;
                } else {
                    inertCounts.set(node, remaining);
                }
            }
            const target = restore.current?.() ?? previous;
            if (target?.isConnected) target.focus({ preventScroll: true });
        };
    }, [isPresent]);

    return (
        <m.div
            className={`page-drawer-backdrop${className.includes('compact-dialog') ? ' compact-dialog-backdrop' : ''}`}
            initial={{ opacity: 0, pointerEvents: 'auto' }}
            animate={{ opacity: 1, pointerEvents: 'auto' }}
            exit={{ opacity: 0, pointerEvents: 'none' }}
            transition={{ duration: 0.16, ease: XRATU_EASE }}
            onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
        >
            <m.div
                ref={ref}
                className={className}
                role="dialog"
                aria-modal="true"
                aria-label={label}
                tabIndex={-1}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 6 }}
                transition={{ duration: 0.18, ease: XRATU_EASE }}
            >
                {children}
            </m.div>
        </m.div>
    );
}
