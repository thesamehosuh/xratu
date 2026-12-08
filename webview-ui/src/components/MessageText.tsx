import type { ReactNode } from 'react';

export function MessageText({ children, streaming = false, direction }: {
    children: ReactNode;
    streaming?: boolean;
    direction?: 'auto' | 'ltr' | 'rtl';
}) {
    return <div className={`msg-content msg-text${streaming ? ' streaming' : ''}`}
        dir={direction} aria-live={streaming ? 'polite' : undefined} aria-atomic="false">
        {children}
    </div>;
}
