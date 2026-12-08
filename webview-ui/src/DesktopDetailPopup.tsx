import { AnimatePresence } from 'motion/react';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Locale } from '../../desktop/shared/contracts';
import { strings } from '../../desktop/shared/strings';
import { SidePanel } from './components/SidePanel';

/**
 * Reusable centered detail popup launched from contextual triggers (such as
 * Workspace Context Card rows like Background processes, setup logs, etc.).
 */
export function DesktopDetailPopup({
    open,
    title,
    subtitle,
    badge,
    icon,
    headerActions,
    className,
    language,
    onClose,
    children,
}: {
    open: boolean;
    title: string;
    subtitle?: string;
    badge?: string | number;
    icon?: ReactNode;
    headerActions?: ReactNode;
    className?: string;
    language: Locale;
    onClose: () => void;
    children: ReactNode;
}) {
    const labels = strings[language];

    return (
        <AnimatePresence>
        {open && (
        <SidePanel
            key="desktop-detail-popup"
            label={title}
            className={`connection-drawer compact-dialog desktop-detail-popup${className ? ` ${className}` : ''}`}
            onClose={onClose}
        >
            <div className="desktop-detail-popup-shell">
                <header className="desktop-detail-popup-head">
                    <div className="desktop-detail-popup-title-row">
                        {icon && <span className="desktop-detail-popup-icon" aria-hidden="true">{icon}</span>}
                        <div className="desktop-detail-popup-copy">
                            <div className="desktop-detail-popup-heading">
                                <h2>{title}</h2>
                                {badge !== undefined && badge !== '' && (
                                    <span className="tab-count" dir="ltr">{badge}</span>
                                )}
                            </div>
                            {subtitle && <p className="desktop-detail-popup-sub" dir="auto" title={subtitle}>{subtitle}</p>}
                        </div>
                    </div>
                    <div className="desktop-detail-popup-actions">
                        {headerActions}
                        <button
                            type="button"
                            className="ghost-btn small"
                            aria-label={labels.close}
                            title={labels.close}
                            onClick={onClose}
                        >
                            <X size={16} />
                        </button>
                    </div>
                </header>
                <div className="desktop-detail-popup-body">
                    {children}
                </div>
            </div>
        </SidePanel>
        )}
        </AnimatePresence>
    );
}
