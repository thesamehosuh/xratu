/**
 * Interactive cards for native CLI / agent structured questions and proposed plans.
 *
 * Follows Xratu's flat code-review-ledger aesthetic (matching ApprovalCard):
 * hairline rules, logical RTL properties, crisp keyboard affordances (1-9,
 * Enter, Escape), and zero heavy modal/box chrome.
 */

import { useEffect, useRef, useState } from 'react';
import { Check, CheckSquare, Circle, HelpCircle, ListChecks, PencilLine, Play, Square, X } from 'lucide-react';
import type { Locale } from '../../../desktop/shared/contracts';
import type { PendingQuestionBatch, ProposedPlan } from '../../../desktop/shared/thread-contracts';
import { strings } from '../../../desktop/shared/strings';
import { renderDesktopMarkdown } from '../desktopMarkdown';
import { t } from '../i18n';
import { RenderedMarkdown } from './RenderedMarkdown';

function interpolate(template: string, vars: Record<string, string>): string {
    return template.replace(/\{(\w+)\}/g, (match, key: string) =>
        Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : match,
    );
}

const ENGINE_DISPLAY: Record<string, string> = {
    codex: 'Codex',
    claude: 'Claude Code',
    opencode: 'OpenCode',
    xratu: 'Xratu',
};

export function QuestionCard({
    batch,
    language,
    onSubmit,
    onCancel,
}: {
    batch: PendingQuestionBatch;
    language: Locale;
    onSubmit: (answers: Record<string, string[]>) => void | Promise<unknown>;
    onCancel: () => void | Promise<unknown>;
}) {
    const labels = strings[language];
    const [selectedByQ, setSelectedByQ] = useState<Record<string, string[]>>({});
    const [customByQ, setCustomByQ] = useState<Record<string, string>>({});
    const [stepIdx, setStepIdx] = useState(0);
    const [submitting, setSubmitting] = useState(false);
    const submittingRef = useRef(false);
    const rootRef = useRef<HTMLElement>(null);

    useEffect(() => {
        setSelectedByQ({});
        setCustomByQ({});
        setStepIdx(0);
        submittingRef.current = false;
        setSubmitting(false);
    }, [batch.questionId]);

    const questions = batch.questions;
    const current = questions[Math.min(stepIdx, questions.length - 1)];
    if (!current) return null;

    const currentSelected = selectedByQ[current.id] ?? [];
    const currentCustom = customByQ[current.id] ?? '';

    const toggleOption = (qId: string, label: string, multi: boolean) => {
        setSelectedByQ((prev) => {
            const existing = prev[qId] ?? [];
            if (multi) {
                const next = existing.includes(label)
                    ? existing.filter((v) => v !== label)
                    : [...existing, label];
                return { ...prev, [qId]: next };
            }
            return { ...prev, [qId]: [label] };
        });
    };

    const buildAnswers = (): Record<string, string[]> => {
        const out: Record<string, string[]> = {};
        for (const q of questions) {
            const picks = [...(selectedByQ[q.id] ?? [])];
            const extra = (customByQ[q.id] ?? '').trim();
            if (extra) {
                if (q.multiSelect) picks.push(extra);
                else out[q.id] = [extra];
            }
            if (!out[q.id]) out[q.id] = picks;
        }
        return out;
    };

    const hasAnyAnswer = questions.some((q) =>
        (selectedByQ[q.id]?.length ?? 0) > 0 || Boolean((customByQ[q.id] ?? '').trim()),
    );

    const handleSubmit = async () => {
        if (submittingRef.current || submitting || !hasAnyAnswer) return;
        submittingRef.current = true;
        setSubmitting(true);
        try {
            await onSubmit(buildAnswers());
        } finally {
            submittingRef.current = false;
            setSubmitting(false);
        }
    };

    const handleSkip = async () => {
        if (submittingRef.current || submitting) return;
        submittingRef.current = true;
        setSubmitting(true);
        try {
            await onCancel();
        } finally {
            submittingRef.current = false;
            setSubmitting(false);
        }
    };

    const engineLabel = batch.source ? ENGINE_DISPLAY[batch.source] : undefined;
    const title = engineLabel
        ? interpolate(labels.questionTitle, { engine: engineLabel })
        : labels.questionTitleDefault;

    return (
        <section
            ref={rootRef}
            className="xratu-question-card"
            aria-label={title}
            onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Escape') {
                    e.preventDefault();
                    void handleSkip();
                } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && hasAnyAnswer) {
                    e.preventDefault();
                    void handleSubmit();
                }
            }}
        >
            <div className="xratu-question-head">
                <span className="xratu-question-icon" aria-hidden="true">
                    <HelpCircle size={14} />
                </span>
                <span className="xratu-question-title">{title}</span>
                {questions.length > 1 && (
                    <span className="xratu-question-progress">
                        {interpolate(labels.questionStepProgress, {
                            current: String(stepIdx + 1),
                            total: String(questions.length),
                        })}
                    </span>
                )}
            </div>

            {questions.length > 1 && (
                <div className="xratu-question-tabs" role="tablist">
                    {questions.map((q, idx) => {
                        const answered = (selectedByQ[q.id]?.length ?? 0) > 0 || Boolean((customByQ[q.id] ?? '').trim());
                        return (
                            <button
                                key={q.id}
                                type="button"
                                role="tab"
                                aria-selected={idx === stepIdx}
                                className={`xratu-question-tab${idx === stepIdx ? ' is-active' : ''}${answered ? ' is-answered' : ''}`}
                                onClick={() => setStepIdx(idx)}
                            >
                                <span>{q.header || `#${idx + 1}`}</span>
                                {answered && <Check size={11} aria-hidden="true" />}
                            </button>
                        );
                    })}
                </div>
            )}

            <div className="xratu-question-body">
                {current.header && questions.length === 1 && (
                    <div className="xratu-question-header-chip" dir="auto">{current.header}</div>
                )}
                <p className="xratu-question-prompt" dir="auto">{current.question}</p>
                {current.multiSelect && (
                    <p className="xratu-question-hint">{labels.questionMultiHint}</p>
                )}

                {current.options.length > 0 && (
                    <div className="xratu-question-options" role={current.multiSelect ? 'group' : 'radiogroup'}>
                        {current.options.map((opt, idx) => {
                            const optionValue = opt.id || opt.label;
                            const active = currentSelected.includes(optionValue);
                            return (
                                <button
                                    key={`${current.id}-${optionValue}-${idx}`}
                                    type="button"
                                    role={current.multiSelect ? 'checkbox' : 'radio'}
                                    aria-checked={active}
                                    disabled={submitting}
                                    className={`xratu-question-option${active ? ' is-selected' : ''}`}
                                    onClick={() => {
                                        toggleOption(current.id, optionValue, Boolean(current.multiSelect));
                                        if (!current.multiSelect && stepIdx < questions.length - 1) {
                                            setStepIdx((i) => Math.min(questions.length - 1, i + 1));
                                        }
                                    }}
                                >
                                    <span className="xratu-question-option-mark" aria-hidden="true">
                                        {current.multiSelect
                                            ? (active ? <CheckSquare size={14} /> : <Square size={14} />)
                                            : (active ? <Check size={14} /> : <Circle size={13} />)}
                                    </span>
                                    <span className="xratu-question-option-content">
                                        <span className="xratu-question-option-row">
                                            <span className="xratu-question-option-label" dir="auto">{opt.label}</span>
                                            {opt.recommended && (
                                                <span className="xratu-question-rec">{labels.questionRecommended}</span>
                                            )}
                                        </span>
                                        {opt.description && (
                                            <span className="xratu-question-option-desc" dir="auto">{opt.description}</span>
                                        )}
                                    </span>
                                    {idx < 9 && (
                                        <kbd className="xratu-question-kbd" aria-hidden="true">{idx + 1}</kbd>
                                    )}
                                </button>
                            );
                        })}
                    </div>
                )}

                <input
                    type="text"
                    className="xratu-question-custom"
                    dir="auto"
                    maxLength={4000}
                    disabled={submitting}
                    value={currentCustom}
                    placeholder={labels.questionOtherPlaceholder}
                    aria-label={labels.questionOtherPlaceholder}
                    onChange={(e) => {
                        const val = e.target.value;
                        setCustomByQ((prev) => ({ ...prev, [current.id]: val }));
                        if (val.trim() && !current.multiSelect) {
                            setSelectedByQ((prev) => ({ ...prev, [current.id]: [] }));
                        }
                    }}
                    onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && currentCustom.trim()) {
                            e.preventDefault();
                            e.stopPropagation();
                            if (stepIdx < questions.length - 1) {
                                setStepIdx((i) => i + 1);
                            } else {
                                void handleSubmit();
                            }
                        }
                    }}
                />
            </div>

            <div className="xratu-question-foot">
                <button
                    type="button"
                    className="xratu-question-skip"
                    disabled={submitting}
                    onClick={() => void handleSkip()}
                >
                    <X size={12} aria-hidden="true" />
                    <span>{labels.questionSkip}</span>
                </button>
                <button
                    type="button"
                    className="xratu-question-submit"
                    disabled={submitting || !hasAnyAnswer}
                    onClick={() => void handleSubmit()}
                >
                    <Check size={13} aria-hidden="true" />
                    <span>{labels.questionSubmit}</span>
                </button>
            </div>
        </section>
    );
}

export function ProposedPlanCard({
    plan,
    language,
    disabled,
    onApproveBuild,
    onRevise,
}: {
    plan: ProposedPlan;
    language: Locale;
    disabled?: boolean;
    onApproveBuild: () => void;
    onRevise: () => void;
}) {
    const labels = strings[language];
    const [approved, setApproved] = useState(Boolean(plan.approved));
    useEffect(() => {
        setApproved(Boolean(plan.approved));
    }, [plan.approved, plan.markdown]);

    return (
        <section className={`xratu-plan-card${approved ? ' is-approved' : ''}`} aria-label={labels.proposedPlanTitle}>
            <div className="xratu-plan-head">
                <span className="xratu-plan-icon" aria-hidden="true">
                    <ListChecks size={14} />
                </span>
                <span className="xratu-plan-title">{labels.proposedPlanTitle}</span>
                {approved && (
                    <span className="xratu-plan-badge">
                        <Check size={11} aria-hidden="true" />
                        <span>{labels.proposedPlanApproved}</span>
                    </span>
                )}
            </div>
            <div className="xratu-plan-body" dir="auto">
                <RenderedMarkdown html={renderDesktopMarkdown(plan.markdown, t('copyCode'))} />
            </div>
            {!approved && (
                <div className="xratu-plan-actions">
                    <button
                        type="button"
                        className="xratu-plan-revise"
                        disabled={disabled}
                        onClick={onRevise}
                    >
                        <PencilLine size={12} aria-hidden="true" />
                        <span>{labels.proposedPlanRevise}</span>
                    </button>
                    <button
                        type="button"
                        className="xratu-plan-approve"
                        disabled={disabled}
                        onClick={() => {
                            setApproved(true);
                            onApproveBuild();
                        }}
                    >
                        <Play size={12} aria-hidden="true" />
                        <span>{labels.proposedPlanApprove}</span>
                    </button>
                </div>
            )}
        </section>
    );
}
