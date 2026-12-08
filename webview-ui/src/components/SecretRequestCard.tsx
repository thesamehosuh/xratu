/**
 * Private inline secret request card (`request_secret`) for sudo passwords,
 * logins, API tokens, PINs, and pairing codes.
 *
 * Adapted from `~/repos/t3code` (commit e668e6141faef533509e1d38d0f984bb38431d3f):
 * - apps/web/src/components/chat/SecretRequestCard.tsx
 * - packages/client-runtime/src/secretRequest.ts
 *
 * Security & UX invariants:
 * - Uses native `<input type="password">` when masked (screen-reader safe).
 * - Suppresses password manager autofill (`autoComplete="off"`, `data-1p-ignore`,
 *   `data-lpignore="true"`, `data-bwignore`).
 * - Clears typed values from DOM state BEFORE awaiting submission so Chromium
 *   never prompts to save a login on card unmount; restores values on failure.
 * - Maps only known safe error reasons to localized copy (never echoes raw
 *   transport failures that might contain submitted values).
 * - Only opens validated `http:`/`https:` links via the host external URL opener.
 * - Never steals focus automatically on arrival.
 * - Uses logical RTL/LTR CSS properties and Xratu's design tokens.
 */

import { useContext, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Check, CircleAlert, ExternalLink, Eye, EyeOff, Lock, Minus } from 'lucide-react';
import {
    secretRequestLink,
    type SecretRequestStatus,
} from '../../../packages/engine/src/tooling/secretRequest';
import type {
    SecretRequestAnswerCallback,
    SecretRequestPayload,
    Step,
} from '../transcriptTypes';
import { TranscriptLinks } from '../transcriptLinks';
import { t, tf } from '../i18n';

interface SecretInputSpec {
    key: string;
    label: string;
    placeholder: string;
    secret: boolean;
}

function secretValue(values: Readonly<Record<string, string>>, key: string): string {
    return Object.prototype.hasOwnProperty.call(values, key) ? (values[key] ?? '') : '';
}

function buildInputSpecs(payload: SecretRequestPayload): SecretInputSpec[] {
    if (!payload.fields || payload.fields.length === 0) {
        return [{
            key: '',
            label: payload.label,
            placeholder: payload.placeholder ?? t('secretPlaceholderDefault'),
            secret: true,
        }];
    }
    return payload.fields.map((field) => ({
        key: field.name,
        label: field.label,
        placeholder: field.placeholder ?? '',
        secret: field.secret !== false,
    }));
}

function privacyTooltipText(payload: Pick<SecretRequestPayload, 'fields'>): string {
    if (payload.fields && payload.fields.length > 0) return t('secretPrivacyFileMulti');
    return t('secretPrivacyFileSingle');
}

function safeErrorText(reason?: string): string {
    switch (reason) {
        case 'agent_stopped':
            return t('secretErrorStopped');
        case 'not_found':
            return t('secretErrorNotFound');
        case 'already_answered':
            return t('secretErrorAlreadyAnswered');
        case 'fields_mismatch':
            return t('secretErrorFieldsMismatch');
        case 'store_failed':
            return t('secretErrorStoreFailed');
        default:
            return t('secretErrorGeneric');
    }
}

export function secretRequestStatusLabel(status: Exclude<SecretRequestStatus, 'pending'>): string {
    if (status === 'saved') return t('secretStatusSaved');
    if (status === 'declined') return t('secretStatusDeclined');
    return t('secretStatusEnded');
}

/** Parse a settled `request_secret` transcript step into display metadata (no secret values ever exist here). */
export function secretRequestRecordFromStep(step: Step): {
    label: string;
    status: Exclude<SecretRequestStatus, 'pending'>;
} {
    let label = t('toolRequestSecret');
    try {
        const args = JSON.parse(step.text) as Record<string, unknown>;
        if (args && typeof args.label === 'string' && args.label.trim()) {
            label = args.label.trim();
        }
    } catch {
        // Ignore unparseable legacy/partial text.
    }
    let status: Exclude<SecretRequestStatus, 'pending'> = 'cancelled';
    if (step.result) {
        try {
            const res = JSON.parse(step.result) as Record<string, unknown>;
            if (
                res?.status === 'saved'
                || res?.status === 'declined'
                || res?.status === 'cancelled'
                || res?.status === 'timed_out'
                || res?.status === 'error'
            ) {
                status = res.status;
            }
        } catch {
            // Fall back to ended/cancelled.
        }
    }
    return { label, status };
}

export function SecretRequestResolvedRow({
    label,
    status,
}: {
    label: string;
    status: Exclude<SecretRequestStatus, 'pending'>;
}) {
    const isSaved = status === 'saved';
    return (
        <div
            className={`secret-request-resolved${isSaved ? ' is-saved' : ' is-ended'}`}
            data-secret-request-status={status}
        >
            <span className="secret-request-resolved-icon" aria-hidden="true">
                {isSaved ? <Check size={13} /> : <Minus size={13} />}
            </span>
            <span className="secret-request-resolved-label" dir="auto">{label}</span>
            <span className="secret-request-resolved-sep" aria-hidden="true">·</span>
            <span className="secret-request-resolved-outcome">{secretRequestStatusLabel(status)}</span>
        </div>
    );
}

export function SecretRequestRecords({ steps }: { steps: Step[] }) {
    return (
        <div className="secret-request-records">
            {steps.map((step) => {
                const record = secretRequestRecordFromStep(step);
                return (
                    <SecretRequestResolvedRow
                        key={step.id}
                        label={record.label}
                        status={record.status}
                    />
                );
            })}
        </div>
    );
}

function SecretRequestFieldRow({
    id,
    spec,
    showLabel,
    value,
    disabled,
    invalid,
    describedBy,
    onChange,
}: {
    id: string;
    spec: SecretInputSpec;
    showLabel: boolean;
    value: string;
    disabled: boolean;
    invalid: boolean;
    describedBy: string;
    onChange: (value: string) => void;
}) {
    const [revealed, setRevealed] = useState(false);
    const masked = spec.secret && !revealed;
    const toggleLabel = revealed
        ? tf('secretHideField', { label: spec.label })
        : tf('secretShowField', { label: spec.label });

    const inputWrap = (
        <div className={`secret-request-input-wrap${invalid ? ' is-invalid' : ''}`}>
            <input
                id={id}
                className="secret-request-input"
                type={masked ? 'password' : 'text'}
                dir={value.length > 0 ? (spec.secret ? 'ltr' : 'auto') : undefined}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                data-1p-ignore="true"
                data-lpignore="true"
                data-bwignore="true"
                placeholder={spec.placeholder}
                value={value}
                disabled={disabled}
                aria-invalid={invalid || undefined}
                aria-describedby={describedBy}
                onChange={(event) => onChange(event.currentTarget.value)}
            />
            {spec.secret && (
                <button
                    type="button"
                    className="secret-request-reveal"
                    aria-label={toggleLabel}
                    title={toggleLabel}
                    aria-pressed={revealed}
                    disabled={disabled}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => setRevealed((prev) => !prev)}
                >
                    {revealed ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                </button>
            )}
        </div>
    );

    if (!showLabel) return inputWrap;
    return (
        <div className="secret-request-field">
            <label htmlFor={id} className="secret-request-field-label" dir="auto">
                {spec.label}
            </label>
            {inputWrap}
        </div>
    );
}

export function SecretRequestCard({
    payload,
    onAnswer,
}: {
    payload: SecretRequestPayload;
    onAnswer?: SecretRequestAnswerCallback;
}) {
    const links = useContext(TranscriptLinks);
    const formId = useId();
    const errorId = useId();
    const privacyId = useId();
    const [values, setValues] = useState<Record<string, string>>({});
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const inFlight = useRef(false);

    useEffect(() => {
        setValues({});
        setSubmitting(false);
        setError(null);
        inFlight.current = false;
    }, [payload.requestId]);

    if (payload.status && payload.status !== 'pending') {
        return <SecretRequestResolvedRow label={payload.label} status={payload.status} />;
    }

    const multiple = Boolean(payload.fields && payload.fields.length > 0);
    const specs = buildInputSpecs(payload);
    const inputId = (index: number) => `${formId}-${index}`;
    const describedBy = error !== null ? `${privacyId} ${errorId}` : privacyId;
    const link = secretRequestLink(payload);

    const canSave = specs.every((spec) => secretValue(values, spec.key).trim().length > 0);

    const submitReply = async (action: 'save' | 'decline') => {
        if (inFlight.current) return;
        if (action === 'save' && !canSave) return;
        inFlight.current = true;
        setSubmitting(true);
        setError(null);

        const typed = values;
        // Clear password values before IPC resolves so Chromium does not prompt to save a login on unmount.
        setValues({});

        const answer = action === 'decline'
            ? ({ action: 'decline' } as const)
            : multiple
                ? ({
                    action: 'save',
                    values: Object.fromEntries(specs.map((spec) => [
                        spec.key,
                        spec.secret ? secretValue(typed, spec.key) : secretValue(typed, spec.key).trim(),
                    ])),
                } as const)
                : ({
                    action: 'save',
                    secret: secretValue(typed, ''),
                } as const);

        try {
            const result = await onAnswer?.(payload.requestId, answer);
            if (result && !result.ok) {
                setValues(typed);
                setError(safeErrorText(result.reason));
            }
        } catch {
            setValues(typed);
            setError(safeErrorText());
        } finally {
            inFlight.current = false;
            setSubmitting(false);
        }
    };

    const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        void submitReply('save');
    };

    const openExternalLink = () => {
        if (!link) return;
        if (links?.onOpenExternal) {
            links.onOpenExternal(link.href);
        } else if (typeof window !== 'undefined') {
            window.open(link.href, '_blank', 'noopener,noreferrer');
        }
    };

    const actionButtons = (
        <div className="secret-request-actions">
            <button
                type="button"
                className="secret-request-decline"
                disabled={submitting}
                onClick={() => void submitReply('decline')}
            >
                {t('secretDecline')}
            </button>
            <button
                type="submit"
                className="secret-request-save"
                disabled={submitting || !canSave}
            >
                <Lock size={12} aria-hidden="true" />
                <span>{t('secretSaveSecurely')}</span>
            </button>
        </div>
    );

    const privacyTip = privacyTooltipText(payload);

    return (
        <form
            className="secret-request-card"
            data-secret-request-id={payload.requestId}
            autoComplete="off"
            onSubmit={handleSubmit}
            onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === 'Escape') {
                    event.preventDefault();
                    void submitReply('decline');
                }
            }}
            onClick={(event) => {
                if (!(event.target instanceof Element)) return;
                if (event.target.closest('input, button, a')) return;
                if (typeof window !== 'undefined' && window.getSelection()?.isCollapsed === false) return;
                const emptyIdx = specs.findIndex((spec) => !secretValue(values, spec.key).trim());
                document.getElementById(inputId(Math.max(emptyIdx, 0)))?.focus();
            }}
        >
            <div className="secret-request-top">
                <div className="secret-request-title-row">
                    <span className="secret-request-icon" aria-hidden="true">
                        <Lock size={12} />
                    </span>
                    {multiple ? (
                        <p className="secret-request-title" dir="auto">{payload.label}</p>
                    ) : (
                        <label htmlFor={inputId(0)} className="secret-request-title" dir="auto">
                            {payload.label}
                        </label>
                    )}
                    <span className="secret-request-tip-wrap">
                        <button
                            type="button"
                            className="secret-request-tip-trigger"
                            aria-label={privacyTip}
                            aria-describedby={privacyId}
                            title={privacyTip}
                        >
                            <CircleAlert size={13} aria-hidden="true" />
                        </button>
                        <span id={privacyId} role="tooltip" className="secret-request-tip-popover" dir="auto">
                            {privacyTip}
                        </span>
                    </span>
                    {link !== null && (
                        <button
                            type="button"
                            className="secret-request-link-btn"
                            title={link.href}
                            aria-label={link.href}
                            disabled={submitting}
                            onClick={openExternalLink}
                        >
                            <span dir="ltr">{tf('secretOpenHost', { host: link.host })}</span>
                            <ExternalLink size={11} aria-hidden="true" />
                        </button>
                    )}
                </div>
                {payload.reason.trim().length > 0 && (
                    <p className="secret-request-reason" dir="auto">{payload.reason}</p>
                )}
            </div>

            <div className="secret-request-body">
                {multiple ? (
                    <div className="secret-request-multi-row">
                        <div className="secret-request-fields">
                            {specs.map((spec, index) => (
                                <SecretRequestFieldRow
                                    key={spec.key}
                                    id={inputId(index)}
                                    spec={spec}
                                    showLabel
                                    value={secretValue(values, spec.key)}
                                    disabled={submitting}
                                    invalid={error !== null}
                                    describedBy={describedBy}
                                    onChange={(val) => {
                                        setValues((prev) => ({ ...prev, [spec.key]: val }));
                                        if (error !== null) setError(null);
                                    }}
                                />
                            ))}
                        </div>
                        {actionButtons}
                    </div>
                ) : (
                    <div className="secret-request-single-row">
                        <SecretRequestFieldRow
                            id={inputId(0)}
                            spec={specs[0]!}
                            showLabel={false}
                            value={secretValue(values, '')}
                            disabled={submitting}
                            invalid={error !== null}
                            describedBy={describedBy}
                            onChange={(val) => {
                                setValues({ '': val });
                                if (error !== null) setError(null);
                            }}
                        />
                        {actionButtons}
                    </div>
                )}

                {error !== null && (
                    <p id={errorId} role="alert" className="secret-request-error" dir="auto">
                        {error}
                    </p>
                )}
            </div>
        </form>
    );
}
