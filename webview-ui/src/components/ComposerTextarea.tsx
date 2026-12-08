import { forwardRef, type ComponentPropsWithoutRef } from 'react';
import { getLocale, t } from '../i18n';
import { composerDirection } from '../slashCommands';

type Props = Omit<ComponentPropsWithoutRef<'textarea'>, 'className' | 'dir' | 'value'> & { value: string };

export const ComposerTextarea = forwardRef<HTMLTextAreaElement, Props>(function ComposerTextarea(
    { value, ...props }, ref,
) {
    const dir = composerDirection(value, getLocale());
    return <textarea
        ref={ref}
        className="composer-input"
        rows={1}
        dir={dir}
        aria-label={t('inputSrLabel')}
        placeholder={t('inputPlaceholder')}
        {...props}
        value={value}
    />;
});
