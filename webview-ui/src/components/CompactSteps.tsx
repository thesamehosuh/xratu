import { formatDuration } from '../datetime';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Bot, Brain, Circle, CircleDot, ChevronDown, X } from 'lucide-react';
import { RenderedMarkdown } from './RenderedMarkdown';
import { ToolImages } from './ToolImages';
import type { Step } from '../transcriptTypes';
import { t, tf } from '../i18n';
import { compactThoughtPreview, hasThoughtContent } from '../thoughtSummary';
import { summarizeToolActions, toolActivityTarget, toolIcon, toolLabel } from '../toolMeta';
import { toolFamily } from '../transcriptPrefs';
import { ToolDetails, toolArgs } from './ToolDetails';

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
const LIVE_EDGE_PX = 4;

function fmtStepDuration(step: Step): string {
    const ms = (step.endedAt ?? 0) - (step.startedAt ?? 0);
    if (!ms || ms < 1000) return '';
    return formatDuration(ms / 1000);
}

export function ReasoningTraceBody({
    steps,
    renderMarkdown,
    streaming = false,
}: {
    steps: Step[];
    renderMarkdown?: (text: string) => string;
    streaming?: boolean;
}) {
    const scrollerRef = useRef<HTMLDivElement>(null);
    const atLiveEdgeRef = useRef(true);
    const rendered = useMemo(
        () => steps.map((step) => ({
            step,
            dur: fmtStepDuration(step),
            html: step.html ?? (renderMarkdown && step.text ? renderMarkdown(step.text) : undefined),
        })),
        [renderMarkdown, steps],
    );
    // Match T3 Code's WorkLogDetails followLive: pin scrollTop to the bottom
    // while streaming unless the user scrolls up to inspect earlier reasoning.
    useIsoLayoutEffect(() => {
        const scroller = scrollerRef.current;
        if (streaming && atLiveEdgeRef.current && scroller) {
            scroller.scrollTop = scroller.scrollHeight;
        }
    });
    return (
        <div
            ref={scrollerRef}
            className="step-think-body compact-think-trace"
            onScroll={(event) => {
                const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
                atLiveEdgeRef.current = scrollHeight - scrollTop - clientHeight <= LIVE_EDGE_PX;
            }}
        >
            {rendered.map(({ step, dur, html }, idx) => (
                <div className="compact-think-entry" dir="auto" key={step.id}>
                    {steps.length > 1 && dur && (
                        <div className="compact-think-entry-meta">
                            <span className="step-dur">{dur}</span>
                        </div>
                    )}
                    {html ? (
                        <RenderedMarkdown
                            className="msg-content-thinking"
                            html={html}
                            streaming={streaming && idx === rendered.length - 1}
                        />
                    ) : (
                        <pre className="compact-think-pre" dir="auto">{step.text}</pre>
                    )}
                </div>
            ))}
        </div>
    );
}

function CompactThinkingRow({
    step,
    renderMarkdown,
}: {
    step: Step;
    renderMarkdown?: (text: string) => string;
}) {
    const [open, setOpen] = useState(false);
    const preview = useMemo(
        () => compactThoughtPreview(step.text, t('thoughtLabel')),
        [step.text],
    );
    const dur = fmtStepDuration(step);
    const html = useMemo(
        () => (open ? (step.html ?? (renderMarkdown && step.text ? renderMarkdown(step.text) : undefined)) : undefined),
        [open, renderMarkdown, step.html, step.text],
    );
    const label = open ? t('thoughtLabel') : preview;
    return (
        <details
            className="compact-step compact-step-think"
            open={open}
            onToggle={(event) => setOpen(event.currentTarget.open)}
        >
            <summary>
                <span className="thought-icon-slot" aria-hidden="true">
                    <Brain size={13} className="compact-think-icon" />
                </span>
                <span className="compact-think-preview" dir="auto" title={preview}>{label}</span>
                {dur && <span className="step-dur">{dur}</span>}
                <span className="thought-icon-slot" aria-hidden="true">
                    <ChevronDown size={12} className="compact-think-chev" />
                </span>
            </summary>
            {open && (
                <div className="step-think-body compact-think-body">
                    <div className="compact-think-entry" dir="auto">
                        {html ? (
                            <RenderedMarkdown className="msg-content-thinking" html={html} />
                        ) : (
                            <pre className="compact-think-pre" dir="auto">{step.text}</pre>
                        )}
                    </div>
                </div>
            )}
        </details>
    );
}

function CompactToolFallbackRow({
    step,
    failed,
}: {
    step: Step;
    failed: boolean;
}) {
    const [open, setOpen] = useState(false);
    const StepIcon = toolIcon(step.tool);
    const label = toolLabel(step.tool).fa;
    const detail = toolActivityTarget(toolArgs(step.text), step.tool);
    const exit = step.backgroundOutcome?.exitCode != null ? String(step.backgroundOutcome.exitCode)
        : toolFamily(step.tool) === 'terminal' ? step.result?.match(/(?:^|\n)Exit code: (-?\d+)(?:\r?\n|$)/)?.[1] : undefined;
    const error = failed || (exit !== undefined && exit !== '0');
    const output = step.backgroundOutcome?.output ?? step.result;
    const hasDetails = Boolean((step.text && step.text.trim()) || (output && output.trim()));
    if (!hasDetails) {
        return (
            <div className={`compact-step${error ? ' failed' : ''}`}>
                <StepIcon size={12} /><span className="compact-step-label">{label}</span>{detail && <code dir="auto" title={detail}>{detail}</code>}
                {error ? <X size={12} className="err" /> : <Circle size={5} className="step-complete" aria-label={t('surfaceCompleted')} />}
                {exit !== undefined && <span className="compact-step-exit" dir="ltr">{tf('surfaceExitCode', { code: exit })}</span>}
                <ToolImages call={step} />
            </div>
        );
    }
    return (
        <details
            className={`compact-step compact-step-expandable${error ? ' failed' : ''}`}
            open={open}
            onToggle={(event) => setOpen(event.currentTarget.open)}
        >
            <summary>
                <StepIcon size={12} className="compact-tool-icon" />
                <span className="compact-step-label">{label}</span>
                {detail && <code dir="auto" title={detail}>{detail}</code>}
                {error && <X size={12} className="err" />}
                {exit !== undefined && <span className="compact-step-exit" dir="ltr">{tf('surfaceExitCode', { code: exit })}</span>}
                <ChevronDown size={11} className="compact-think-chev" aria-hidden="true" />
            </summary>
            {open && (
                <div className="compact-tool-body">
                    <ToolDetails call={output !== undefined && step.result !== output ? { ...step, result: output } : step} />
                    <ToolImages call={step} />
                </div>
            )}
        </details>
    );
}

export function CompactSteps({ steps, failed, createdAt, completedAt, activeChildCalls, renderMarkdown, renderToolStep, children }: {
    steps: Step[];
    failed: (step: Step) => boolean;
    createdAt: number;
    completedAt?: number;
    activeChildCalls?: ReadonlySet<string>;
    renderMarkdown?: (text: string) => string;
    renderToolStep?: (step: Step) => ReactNode;
    children: ReactNode;
}) {
    const [open, setOpen] = useState(false);
    const calls = steps
        .filter((step) => (
            (step.kind === 'toolCall' || step.kind === 'toolResult' || (step.kind === 'thinking' && hasThoughtContent(step.text)))
            && step.tool !== 'ask_user_question'
        ))
        .map(step => step.kind === 'toolResult' ? { ...step, result: step.text } : step);
    if (!calls.length) return null;
    const allThinking = calls.every(step => step.kind === 'thinking');
    const thoughtSteps = calls.filter(step => step.kind === 'thinking');
    const latestThought = thoughtSteps.at(-1);
    const visible = calls.filter(step => step.kind !== 'thinking' && !failed(step));
    const last = visible.at(-1);
    const childRunning = calls.some(step => step.callId && activeChildCalls?.has(step.callId));
    const Icon = childRunning ? Bot : last ? toolIcon(last.tool) : allThinking ? Brain : CircleDot;
    const singleThoughtPreview = allThinking && calls.length === 1
        ? compactThoughtPreview(calls[0].text, t('thoughtLabel'))
        : '';
    const multiThoughtPreview = allThinking && calls.length > 1 && latestThought
        ? compactThoughtPreview(latestThought.text, '')
        : '';
    const countLabel = allThinking && calls.length > 1
        ? tf('thoughtCount', { count: String(calls.length) })
        : '';
    const summary = childRunning
        ? t('txAgentRunning')
        : allThinking
            ? calls.length === 1
                ? (open ? t('thoughtLabel') : singleThoughtPreview)
                : (!open && multiThoughtPreview ? `${countLabel} · ${multiThoughtPreview}` : countLabel)
            : summarizeToolActions(visible).join(' · ') || t('surfaceActivity');
    const summaryTitle = allThinking && calls.length === 1
        ? singleThoughtPreview
        : allThinking && calls.length > 1 && multiThoughtPreview
            ? `${countLabel} · ${multiThoughtPreview}`
            : summary;
    return <details className={`completed-steps${allThinking ? ' is-thought-only' : ''}`} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
        <summary>
            <span className="thought-icon-slot" aria-hidden="true">
                <Icon size={13} />
            </span>
            <span className="conversation-work-summary" dir="auto" title={summaryTitle}>{summary}</span>
            {childRunning ? <span className="step-status spinner" aria-hidden="true" />
                : <span className="completed-steps-time">{completedAt ? tf('surfaceFinishedIn', { duration: formatDuration(Math.max(1, (completedAt - createdAt) / 1000)) }) : t('surfaceCompleted')}</span>}
            <span className="thought-icon-slot" aria-hidden="true">
                <ChevronDown size={12} className="completed-steps-chev" />
            </span>
        </summary>
        {open && (allThinking ? (
            <ReasoningTraceBody steps={calls} renderMarkdown={renderMarkdown} />
        ) : (
            <div className="compact-step-list">
                {calls.filter(step => !step.background || step.backgroundOutcome !== undefined || (!step.background.byUser && step.result !== undefined)).map((step) => {
                    if (step.kind === 'thinking') {
                        return <CompactThinkingRow key={step.id} step={step} renderMarkdown={renderMarkdown} />;
                    }
                    if (renderToolStep) {
                        return <div className="compact-step-rich" key={step.id}>{renderToolStep(step)}</div>;
                    }
                    return <CompactToolFallbackRow key={step.id} step={step} failed={failed(step)} />;
                })}
                {children}
            </div>
        ))}
    </details>;
}
