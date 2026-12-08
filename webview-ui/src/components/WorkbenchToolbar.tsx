import { PanelLeft } from 'lucide-react';
import type { ReactNode, Ref } from 'react';

export function WorkbenchToolbar({ product, heading, open, navigationLabel, onToggleNavigation, hideToggle = false, actions, children, headerRef }: {
    product?: string;
    heading: ReactNode;
    open: boolean;
    navigationLabel: string;
    onToggleNavigation: () => void;
    hideToggle?: boolean;
    actions?: ReactNode;
    children?: ReactNode;
    headerRef?: Ref<HTMLElement>;
}) {
    return <header className="toolbar" ref={headerRef}>
        {!hideToggle && (
            <button type="button" className="ghost-btn sidebar-toggle" onClick={onToggleNavigation} aria-expanded={open}
                aria-label={navigationLabel} title={navigationLabel}><PanelLeft size={16} /></button>
        )}
        {product && <>
            <span className="workspace-breadcrumb toolbar-product-name">{product}</span>
            <span className="toolbar-divider">/</span>
        </>}
        <div className="toolbar-heading">{heading}</div>
        {actions}
        {children}
    </header>;
}
