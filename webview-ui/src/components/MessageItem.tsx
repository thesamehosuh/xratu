import { MessageText } from './MessageText';
import { useTranscriptCopy } from '../transcriptClipboard';
import { TranscriptLinks } from '../transcriptLinks';
import { ToolDetails, toolArgs } from './ToolDetails';
import { AgentNavigation } from './AgentNavigation';
import { ToolImages } from './ToolImages';
import { CompletedOutcome } from './CompletedOutcome';
import { CompactSteps, ReasoningTraceBody } from './CompactSteps';
import { memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { InfoTip } from './SettingsControls';

/** useLayoutEffect, but SSR-safe (the render test server-renders components;
 *  the real webview is client-only). */
const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
import {
    Brain,
    Bot,
    Check,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    CircleDot,
    Clock3,
    Copy,
    CornerDownRight,
    ExternalLink,
    GitFork,
    GripVertical,
    HelpCircle,
    ListChecks,
    Minimize2,
    Paperclip,
    PencilLine,
    Plus,
    RotateCcw,
    Trash2,
    TriangleAlert,
    X,
} from 'lucide-react';
import type { ChatMessage, ReviewChange, ConnectionStatus, DecisionPayload, OpenDiffEdit, SecretRequestAnswerCallback, Step, TaskListItem, TaskListStatus } from '../transcriptTypes';
import { ApprovalCard } from './ApprovalCard';
import { SecretRequestCard, SecretRequestRecords } from './SecretRequestCard';
import { isSecretRequestToolName } from '../../../packages/engine/src/tooling/secretRequest';
import { RenderedMarkdown, type MarkdownRevealState } from './RenderedMarkdown';
import { splitCompletedMarkdown } from '../desktopMarkdown';
import { compactThoughtPreview, hasThoughtContent, liveThoughtLine } from '../thoughtSummary';
import { liveToolActivityLabel } from '../liveToolLabel';
import { escapeHtml, extToLang } from '../diffText';
import { useApplyCodeColors, useHighlightedCode } from '../highlight';
import { summarizeToolActions, toolActivityTarget, toolIcon, toolLabel } from '../toolMeta';
import { getLocale, t, tf } from '../i18n';
import { prefersReducedMotion } from '../motion';
import { formatDuration, formatFullTimestamp, formatMessageTimestamp, formatRelativeTime } from '../datetime';
import { conversationPrefs, prefOn, toolFamily, transcriptOptions, type TranscriptPrefs, type TranscriptOptions } from '../transcriptPrefs';

/** Open the native diff editor for completed edit call(s). */
type OpenDiffHandler = (edits: OpenDiffEdit[]) => void;

function CompactionDivider({ active = false, text }: { active?: boolean; text?: string }) {
    return (
        <div className={`compaction-divider${active ? ' is-active' : ''}`} role="status">
            <span className="compaction-divider-line" aria-hidden="true" />
            <span className="compaction-divider-label">
                {active ? <span className="step-status spinner" aria-hidden="true" /> : <Minimize2 size={12} aria-hidden="true" />}
                <span>{text || t('compactedContext')}</span>
            </span>
            <span className="compaction-divider-line" aria-hidden="true" />
        </div>
    );
}

function StateTransitionDivider({ text, action }: { text: string; action?: React.ReactNode }) {
    return (
        <div className="compaction-divider is-state-divider" role={action ? undefined : 'status'}>
            <span className="compaction-divider-line" aria-hidden="true" />
            <span className="compaction-divider-label" dir="auto">
                {action ?? <span>{text}</span>}
            </span>
            <span className="compaction-divider-line" aria-hidden="true" />
        </div>
    );
}

function RetryCountdown({ retryStatus }: { retryStatus: NonNullable<ChatMessage['retryStatus']> }) {
    const [seconds, setSeconds] = useState(Math.ceil(retryStatus.nextRetryInMs / 1000));
    useEffect(() => {
        if (seconds <= 0) return;
        const timer = setInterval(() => {
            setSeconds((s) => (s > 0 ? s - 1 : 0));
        }, 1000);
        return () => clearInterval(timer);
    }, [seconds]);
    return (
        <div className="msg-content retry-status" aria-live="polite">
            <span className="retry-dot" aria-hidden="true" />
            <span>{t(retryStatus.offline ? 'retryingOffline' : 'retrying')}: {retryStatus.attempt}{retryStatus.maxAttempts > 0 ? `/${retryStatus.maxAttempts}` : ''}</span>
            <span className="retry-countdown">{formatDuration(seconds)}</span>
        </div>
    );
}

type ActivityTime = { timestamp: number; now: number };

type ToolRow = { key: string; call: Step; result?: Step };
type Row =
    | { key: string; kind: 'thinking'; step: Step }
    // Consecutive text steps merge into ONE row: reasoning deltas interleaved
    // mid-prose fragment the stream into many text steps, and rendering each
    // with its own paragraph margins double-spaces the answer (reload renders
    // it as ONE markdown block - the two views must look the same).
    | { key: string; kind: 'text'; steps: Step[] }
    | ({ key: string; kind: 'tool' } & ToolRow)
    | { key: string; kind: 'toolGroup'; calls: ToolRow[] }
    | { key: string; kind: 'taskList'; step: Step }
    // A settled `ask_user_question`: the compact "Answered" pills, INLINE in
    // one row (a turn may settle several). Present only on reload - while the
    // live cards exist they render their own pill row.
    | { key: string; kind: 'decision'; steps: Step[] }
    // Settled `request_secret` rows: compact private status lines (never a raw tool pill).
    | { key: string; kind: 'secretRequest'; steps: Step[] }
    | { key: string; kind: 'compacted'; step: Step };

type WorkGroup = { key: string; kind: 'workGroup'; rows: Row[] };
type DelegationRow = { key: string; kind: 'delegation'; content: ReactNode };
type ConversationRow = Row | WorkGroup | DelegationRow;

export interface MessageDelegation {
    callIds: ReadonlySet<string>;
    content: ReactNode;
}

function separateDelegation(rows: Row[], callIds: ReadonlySet<string>) {
    const before: Row[] = [];
    const after: Row[] = [];
    let section = before;
    for (const row of rows) {
        const matches = ({ call }: ToolRow) => callIds.has(call.callId ?? call.id);
        if (row.kind === 'tool' && matches(row)) {
            section = after;
        } else if (row.kind === 'toolGroup' && row.calls.some(matches)) {
            for (const call of row.calls) {
                if (matches(call)) section = after;
                else section.push({ ...call, kind: 'tool' });
            }
        } else {
            section.push(row);
        }
    }
    return { before, after };
}

function rowCalls(row: Row): ToolRow[] {
    return row.kind === 'tool' ? [row] : row.kind === 'toolGroup' ? row.calls : [];
}

function rowStep(row: Row): Step | undefined {
    if (row.kind === 'thinking' || row.kind === 'taskList' || row.kind === 'compacted') return row.step;
    if (row.kind === 'tool') return row.call;
    if (row.kind === 'toolGroup') return row.calls[0]?.call;
    return row.steps[0];
}

/** Keep work together across prose while a child is active. Actionable rows end the group. */
function conversationRows(rows: Row[], options: TranscriptOptions, activeChildCalls?: ReadonlySet<string>, managedWork?: ReadonlyMap<string, ReactNode>): ConversationRow[] {
    const result: ConversationRow[] = [];
    const latestText = [...rows].reverse().find(row => row.kind === 'text');
    let group: WorkGroup | undefined;
    let activeChildGroup: WorkGroup | undefined;
    for (const original of rows) {
        const items: Row[] = original.kind === 'toolGroup'
            ? original.calls.map(call => ({ ...call, kind: 'tool' })) : [original];
        for (const row of items) {
            if (row.kind === 'tool' && managedWork?.get(row.call.callId ?? row.call.id) === null) continue;
            if (row.kind === 'thinking') {
                if (options.reasoning === 'activity') continue;
                if (options.detail !== 'detailed') {
                    if (!group) {
                        group = { kind: 'workGroup', key: row.key, rows: [row] };
                        result.push(group);
                    } else {
                        group.rows.push(row);
                    }
                    continue;
                }
                if (group) { group.rows.push(row); continue; }
            }
            const calls = rowCalls(row);
            const hasWorkRow = calls.some(({ call }) =>
                managedWork?.has(call.callId ?? call.id)
                || Boolean(call.background && !call.backgroundOutcome && (call.background.byUser || call.result === undefined)),
            );
            const collapsedWork = options.detail !== 'detailed' && calls.length > 0 && !hasWorkRow;
            if (collapsedWork && activeChildGroup) group = activeChildGroup;
            if (collapsedWork) {
                if (!group) {
                    const thinking: Row[] = [];
                    while (result.at(-1)?.kind === 'thinking') thinking.unshift(result.pop() as Row);
                    group = { kind: 'workGroup', key: thinking[0]?.key ?? row.key, rows: thinking };
                    result.push(group);
                }
                group.rows.push(row);
                if (calls.some(({ call }) => call.callId && activeChildCalls?.has(call.callId))) activeChildGroup = group;
                continue;
            }
            group = undefined;
            if (row.kind !== 'text' && row.kind !== 'thinking') activeChildGroup = undefined;
            if (row.kind !== 'text' || options.progress === 'all' || row === latestText) result.push(row);
        }
    }
    return result;
}

function ConversationWorkGroup({ group, renderRow, onOpenDiff, onBackgroundTerminal, prefs, activeChildCalls, streaming, isLatestGroup = false, renderAssistantMarkdown }: {
    group: WorkGroup; renderRow: (row: Row) => ReactNode; onOpenDiff?: OpenDiffHandler; prefs?: TranscriptPrefs;
    onBackgroundTerminal?: (callId: string) => void;
    activeChildCalls?: ReadonlySet<string>;
    streaming?: boolean;
    isLatestGroup?: boolean;
    renderAssistantMarkdown?: (text: string) => string;
}) {
    const calls = group.rows.flatMap(rowCalls);
    const childRunning = calls.some(({ call }) => call.callId && activeChildCalls?.has(call.callId));
    const activeCall = [...calls].reverse().find(call => !toolRowDone(call));
    const thoughtSteps = useMemo(
        () => group.rows
            .filter((row): row is Extract<Row, { kind: 'thinking' }> => row.kind === 'thinking' && hasThoughtContent(row.step.text))
            .map(row => row.step),
        [group.rows],
    );
    const allThinking = calls.length === 0 && group.rows.some(row => row.kind === 'thinking');
    const latestThought = thoughtSteps.at(-1);
    const thoughtRunning = Boolean(streaming && isLatestGroup && latestThought && group.rows.at(-1)?.kind === 'thinking');
    const running = childRunning || Boolean(activeCall) || thoughtRunning;
    const isLiveGroup = Boolean(running || (streaming && isLatestGroup));
    const visible = calls.filter(call => !toolRowFailed(call.call, call.result));
    const hasThinking = group.rows.some(row => row.kind === 'thinking');
    const [open, setOpen] = useAutoOpen(calls.some(call => prefOn(prefs, toolFamily(call.call.tool))) || (hasThinking && prefOn(prefs, 'thinking')));
    const thoughtLine = useMemo(
        () => (!open && latestThought && isLiveGroup
            ? (liveThoughtLine(latestThought.text, { preferLatestHeading: Boolean(running || streaming) }) || compactThoughtPreview(latestThought.text, ''))
            : ''),
        [isLiveGroup, latestThought, open, running, streaming],
    );
    const settledThoughtPreview = useMemo(
        () => (!open && allThinking && !thoughtRunning && latestThought
            ? compactThoughtPreview(latestThought.text, t('thoughtLabel'))
            : ''),
        [allThinking, latestThought, open, thoughtRunning],
    );
    if (allThinking) {
        if (!thoughtSteps.length) return null;
        const singleDur = thoughtSteps.length === 1 && !thoughtRunning
            ? fmtDur((thoughtSteps[0].endedAt ?? 0) - (thoughtSteps[0].startedAt ?? 0))
            : '';
        const openLabel = thoughtSteps.length > 1
            ? tf('thoughtCount', { count: String(thoughtSteps.length) })
            : t('thoughtLabel');
        const showLivePreview = !open && thoughtRunning && thoughtLine.length > 0;
        const collapsedSettledLabel = thoughtSteps.length > 1
            ? (settledThoughtPreview && settledThoughtPreview !== t('thoughtLabel') ? `${openLabel} · ${settledThoughtPreview}` : openLabel)
            : (settledThoughtPreview || openLabel);
        const summaryLabel = open
            ? openLabel
            : showLivePreview
                ? thoughtLine
                : collapsedSettledLabel;
        return <div className="conversation-work">
            <details className={`step step-think conversation-work-group is-thought-only${showLivePreview ? ' is-live-thought' : ''}${running ? ' running' : ''}`} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
                <summary>
                    <span className={`sum-row${showLivePreview ? ' sum-row-thought-live' : ''}`}>
                        <span className="thought-icon-slot" aria-hidden="true">
                            <Brain size={13} className="step-icon" />
                        </span>
                        <span
                            className={showLivePreview ? 'thought-live-text' : !open ? 'step-think-preview' : 'conversation-work-summary'}
                            dir="auto"
                            title={summaryLabel}
                        >
                            {summaryLabel}
                        </span>
                        {!open && singleDur && <span className="step-dur">{singleDur}</span>}
                        <span className="thought-icon-slot" aria-hidden="true">
                            <ChevronDown size={13} className="step-chev" />
                        </span>
                    </span>
                </summary>
                {open && (
                    <ReasoningTraceBody steps={thoughtSteps} renderMarkdown={renderAssistantMarkdown} streaming={thoughtRunning} />
                )}
            </details>
        </div>;
    }
    const edits = (open ? calls : visible).filter(call => toolFamily(call.call.tool) === 'edit');
    const currentCall = activeCall ?? visible.at(-1);
    const foreground = activeCall && toolFamily(activeCall.call.tool) === 'terminal'
        ? activeCall.call : undefined;
    const handoffId = !open && foreground?.canBackground !== false ? foreground?.callId : undefined;
    const Icon = thoughtRunning ? Brain : childRunning ? Bot : currentCall ? toolIcon(currentCall.call.tool) : CircleDot;
    const summaryText = thoughtRunning ? (thoughtLine || t('thinkingActive'))
        : childRunning ? t('txAgentRunning')
        : activeCall ? liveToolActivityLabel(activeCall.call)
            : streaming && isLatestGroup ? t('thinkingActive')
            : summarizeToolActions(visible.map(row => row.call)).join(' · ') || t('toolGeneric');
    return <div className="conversation-work">
        <details className={`step conversation-work-group${running ? ' running' : ''}${thoughtRunning ? ' is-current-thinking' : ''}`} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
            <summary>
                <span className="sum-row">
                    <span className="thought-icon-slot" aria-hidden="true">
                        <Icon size={13} className="step-icon" />
                    </span>
                    <span className={`${thoughtRunning && !open ? 'thought-live-text' : 'conversation-work-summary'}${running ? ' live-shine' : ''}`} dir="auto" title={summaryText}>{summaryText}</span>
                    {running && <span className="step-status spinner" aria-hidden="true" />}
                    {handoffId && onBackgroundTerminal && <button
                        type="button" className="icon-btn-mini" title={t('bgRunInBackgroundTitle')} aria-label={t('bgRunInBackground')}
                        onClick={event => {
                            event.preventDefault();
                            event.stopPropagation();
                            onBackgroundTerminal(handoffId);
                        }}
                    ><Minimize2 size={12} /></button>}
                    {edits.length > 0 && onOpenDiff && <button
                        type="button" className="icon-btn-mini" title={t('openDiff')} aria-label={t('openDiff')}
                        onClick={event => {
                            event.preventDefault(); event.stopPropagation();
                            onOpenDiff(edits.map(call => ({ tool: call.call.tool, args: call.call.text, callId: call.call.callId, result: call.call.result })));
                        }}
                    ><ExternalLink size={12} /></button>}
                    <span className="thought-icon-slot" aria-hidden="true">
                        <ChevronDown size={13} className="step-chev" />
                    </span>
                </span>
            </summary>
            {/* Lazy body: nested pills mount their context (diffs, outputs,
                highlights) only once the group is expanded - mounting them
                under a closed group froze long transcripts. */}
            {open && <div className="step-group-body">{group.rows.map(row => thoughtRunning && row.kind === 'thinking' && row.step === latestThought
                ? <ReasoningTraceBody key={row.key} steps={[row.step]} renderMarkdown={renderAssistantMarkdown} streaming />
                : renderRow(row))}</div>}
        </details>
    </div>;
}

export const TASK_LIST_TOOL = 'update_task_list';
export const USER_QUESTION_TOOL = 'ask_user_question';

/** Field aliases weak models emit for the schema's `label` (observed live:
 *  Terminal Game sent `task`). Mirrors extension/src/taskList.ts. */
const TASK_LIST_LABEL_KEYS = ['label', 'task', 'content', 'step'] as const;

function taskListLabelOf(entry: object): unknown {
    for (const key of TASK_LIST_LABEL_KEYS) {
        const v = (entry as Record<string, unknown>)[key];
        if (typeof v === 'string') return v;
    }
    return undefined;
}

/** Parse a task-list toolCall step's args. Accepts the parsed dict OR the
 *  raw JSON string; `label`/`task`/`content`/`step` aliases are tolerated
 *  (weak models). Malformed/legacy payloads return null so the row falls
 *  back to the plain tool pill. */
/** Parsed step cache keyed by the step's args text. The memo that feeds the
 *  interactive checklist re-runs on every streamed chunk (chat.messages
 *  identity changes with each thinking/tool tick), and every re-parse minted
 *  FRESH item objects - the editor keys rows by object identity, so all rows
 *  remounted on every tick and the checkmarks flickered off/on the whole run
 *  (seen live, even with the thinking pill closed). Same text -> same array
 *  identity -> stable keys. Results are treated as read-only everywhere, so
 *  sharing is safe. */
const TASK_LIST_PARSE_CACHE = new Map<string, TaskListItem[] | null>();
const TASK_LIST_PARSE_CACHE_MAX = 100;

export function parseTaskListStep(text: string): TaskListItem[] | null {
    const cached = TASK_LIST_PARSE_CACHE.get(text);
    if (cached !== undefined) return cached;
    const parsed = parseTaskListStepUncached(text);
    if (TASK_LIST_PARSE_CACHE.size >= TASK_LIST_PARSE_CACHE_MAX) {
        const first = TASK_LIST_PARSE_CACHE.keys().next().value;
        if (first !== undefined) TASK_LIST_PARSE_CACHE.delete(first);
    }
    TASK_LIST_PARSE_CACHE.set(text, parsed);
    return parsed;
}

function parseTaskListStepUncached(text: string): TaskListItem[] | null {
    try {
        const v: unknown = JSON.parse(text);
        const obj = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
        const raw = obj && Array.isArray(obj.tasks) ? obj.tasks : undefined;
        if (!raw || raw.length === 0) return null;
        const items: TaskListItem[] = [];
        for (const entry of raw) {
            if (!entry || typeof entry !== 'object') return null;
            const label = taskListLabelOf(entry as object);
            const status = (entry as { status?: unknown }).status;
            if (typeof label !== 'string' || (status !== 'pending' && status !== 'in_progress' && status !== 'completed')) return null;
            const clean = label.trim();
            if (!clean) return null;
            items.push({ label: clean, status });
        }
        return items;
    } catch {
        return null;
    }
}

/** Display shape of one `ask_user_question` option (mirrors DecisionOption). */
export interface QuestionOptionView {
    label: string;
    description?: string;
    recommended?: boolean;
}

/** Parse a `ask_user_question` toolCall step's args into what the record row
 *  shows on expand. Tolerant (weak models omit fields), null when there is
 *  no usable question. */
export function parseQuestionStep(text: string): { question: string; options: QuestionOptionView[] } | null {
    try {
        const v: unknown = JSON.parse(text);
        const obj = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
        if (!obj || typeof obj.question !== 'string') return null;
        const options: QuestionOptionView[] = [];
        const raw = Array.isArray(obj.options) ? obj.options : [];
        for (const entry of raw) {
            if (!entry || typeof entry !== 'object') continue;
            const label = (entry as { label?: unknown }).label;
            if (typeof label !== 'string' || !label.trim()) continue;
            const description = (entry as { description?: unknown }).description;
            const recommended = (entry as { recommended?: unknown }).recommended;
            options.push({
                label: label.trim(),
                ...(typeof description === 'string' && description.trim() ? { description: description.trim() } : {}),
                ...(recommended === true ? { recommended: true } : {}),
            });
        }
        return { question: obj.question, options };
    } catch {
        return null;
    }
}

/** Read the user's answer back out of the tool result text (the shape
 *  `formatUserQuestionResult` writes). null = unrecognised (show it raw). */
export function parseQuestionAnswer(
    result: string,
): { kind: 'selected'; label: string } | { kind: 'custom'; text: string } | { kind: 'dismissed' } | null {
    const selected = /The user selected the option: "([^"]+)"/.exec(result);
    if (selected) return { kind: 'selected', label: selected[1] };
    if (/dismissed the question/i.test(result)) return { kind: 'dismissed' };
    const custom = /The user provided a custom answer:\n?([\s\S]*)/.exec(result);
    if (custom) return { kind: 'custom', text: custom[1].trim() };
    return null;
}

/** Rebuild a settled decision card from its steps (reload path - the live
 *  card is built from the host's decisionRequest/Resolved messages). */
export function decisionPayloadFromStep(step: Step): import('../transcriptTypes').DecisionPayload {
    const parsed = parseQuestionStep(step.text);
    const answer = parseQuestionAnswer(step.result ?? '');
    return {
        decision_id: step.id,
        question: parsed?.question ?? '',
        options: parsed?.options ?? [],
        answered: true,
        answer: answer == null
            ? (step.result ?? null)
            : answer.kind === 'dismissed' ? null : answer.kind === 'selected' ? answer.label : answer.text,
    };
}

/** Is this tool row finished (has a paired result)? */
function toolRowDone(r: ToolRow): boolean {
    return r.call.backgroundOutcome !== undefined || r.call.result !== undefined || !!r.call.interrupted || !!r.result;
}

/** A run of identical calls collapses into ONE pill ("Read file ×8") - EXCEPT
 *  terminal commands: each command and its output is its own unit, and
 *  collapsing them nested a second rail under the group. */
function isGroupableTool(tool: string | undefined): boolean {
    // Terminal and subagent runs never group: each run is its own top-level
    // pill - a group would nest full run pills (trace, report, live output)
    // inside one summary, which is noise for long-running runs.
    const family = toolFamily(tool);
    return family !== 'terminal' && family !== 'subagent';
}

/** Two consecutive calls belong in one pill when they are the SAME tool - or
 *  any two EDIT-family tools, so a run that mixes apply_patch / edit_file /
 *  replace_in_file still reads as one "N files edited" pill. */
function sameToolGroup(a?: string, b?: string): boolean {
    if (a === b) return true;
    return toolFamily(a) === 'edit' && toolFamily(b) === 'edit';
}

/** Consecutive same-tool calls collapse into ONE pill ("Read file ×8") -
 *  a run that reads ten files in a row should read as one action, not ten
 *  identical rows. Thinking steps and other tools break the run. */
function pushToolRow(rows: Row[], row: ToolRow): void {
    const last = rows[rows.length - 1];
    const groupable = isGroupableTool(row.call.tool);
    if (groupable && last?.kind === 'toolGroup' && sameToolGroup(last.calls[0].call.tool, row.call.tool)) {
        last.calls.push(row);
        return;
    }
    if (groupable && last?.kind === 'tool' && sameToolGroup(last.call.tool, row.call.tool)) {
        rows[rows.length - 1] = { key: last.key, kind: 'toolGroup', calls: [last, row] };
        return;
    }
    rows.push({ ...row, kind: 'tool' });
}


/** Compact wall-clock span for a finished thinking pill. */
function fmtDur(ms?: number): string {
    if (!ms || ms < 0) return '';
    return formatDuration(ms / 1000);
}

function buildRows(steps: Step[], hasDecisionCard: boolean, mergeTaskLists = false): Row[] {
    // Results arrive PAIRED onto their call step (Step.result). A standalone
    // toolResult step only exists as an orphan fallback - it renders as an
    // already-completed row (its text is the RESULT, never args).
    const rows: Row[] = [];
    let taskList: Extract<Row, { kind: 'taskList' }> | undefined;
    for (const s of steps) {
        if (s.kind === 'thinking') {
            rows.push({ key: s.id, kind: 'thinking', step: s });
        } else if (s.kind === 'text') {
            const last = rows[rows.length - 1];
            if (last?.kind === 'text') {
                last.steps.push(s);
            } else {
                rows.push({ key: s.id, kind: 'text', steps: [s] });
            }
        } else if (s.kind === 'toolCall') {
            if (s.tool === TASK_LIST_TOOL) {
                // A FAILED update is invisible. The checklist is derived from
                // the args, so a rejected list never became UI in the first
                // place, and the model already has the error text to retry
                // from - a red pill here would put a failure marker in the
                // transcript for internal bookkeeping. An unparseable list
                // that did NOT fail still falls back to a pill (see
                // TaskListRow): that is real information about the run.
                if (toolCallFailed(s)) continue;
                // Rendered as the interactive checklist, not a pill. The call
                // row carries the list; a paired result row is redundant.
                if (mergeTaskLists && parseTaskListStep(s.text)) {
                    if (!taskList) {
                        taskList = { key: s.id, kind: 'taskList', step: s };
                        rows.push(taskList);
                    } else if (s.result !== undefined) {
                        taskList.step = s;
                    }
                } else {
                    rows.push({ key: s.id, kind: 'taskList', step: s });
                }
                continue;
            }
            if (s.tool === USER_QUESTION_TOOL) {
                // The decision card IS the UI - never a pill. Once settled the
                // card collapses into an "Answered" pill; on reload (no live
                // cards) the pills are rebuilt from the steps, inline in ONE
                // row (consecutive questions merge).
                if (!hasDecisionCard && s.result) {
                    const last = rows[rows.length - 1];
                    if (last?.kind === 'decision') {
                        last.steps.push(s);
                    } else {
                        rows.push({ key: s.id, kind: 'decision', steps: [s] });
                    }
                }
                continue;
            }
            if (isSecretRequestToolName(s.tool)) {
                // The secret card IS the UI while pending; once settled it
                // collapses into a compact private status row (live and on reload).
                if (s.result) {
                    const last = rows[rows.length - 1];
                    if (last?.kind === 'secretRequest') {
                        last.steps.push(s);
                    } else {
                        rows.push({ key: s.id, kind: 'secretRequest', steps: [s] });
                    }
                }
                continue;
            }
            pushToolRow(rows, { key: s.id, call: s });
        } else if (s.kind === 'compacted') {
            rows.push({ key: s.id, kind: 'compacted', step: s });
        } else if (s.kind === 'toolResult') {
            if (s.tool === TASK_LIST_TOOL || s.tool === USER_QUESTION_TOOL || isSecretRequestToolName(s.tool)) continue;
            pushToolRow(rows, {
                key: s.id,
                call: { ...s, kind: 'toolCall', text: '', result: s.text },
            });
        }
    }
    return rows;
}

export function hasActivity(messages: ChatMessage[]): boolean {
    return messages.some(message => message.role === 'assistant' && activityRows(message.steps, !!message.decisions?.length, 'all', '').length > 0);
}

/** Filter the observation view after identifying the original final answer. */
function activityRows(steps: Step[], hasDecisionCard: boolean, filter: ActivityFilter, search: string): Row[] {
    const timeline = buildRows(steps, hasDecisionCard);
    const trailing = timeline.find(row => row.kind === 'text' && row.steps.some(step => step.final)) ?? timeline.at(-1);
    const query = search.trim().toLocaleLowerCase();
    const matches = (row: Row): boolean => {
        const step = rowStep(row);
        const tool = row.kind === 'tool' || row.kind === 'taskList' || row.kind === 'decision';
        if (filter === 'tools' && !tool) return false;
        if (filter === 'commands' && (row.kind !== 'tool' || toolFamily(row.call.tool) !== 'terminal')) return false;
        if (filter === 'thinking' && row.kind !== 'thinking') return false;
        if (filter === 'failures' && (row.kind !== 'tool' || !toolRowFailed(row.call, row.result))) return false;
        const body = row.kind === 'text' ? row.steps.map(item => item.text).join('\n')
            : row.kind === 'compacted' ? t('compactedContext')
            : step?.text;
        const output = row.kind === 'tool' ? resultTextOf(row.call, row.result) : step?.result;
        return !query || [step?.tool, body, output].some(value => value?.toLocaleLowerCase().includes(query));
    };
    return timeline.flatMap<Row>(row => {
        if (row === trailing && row.kind === 'text') return [];
        if (row.kind !== 'toolGroup') return matches(row) ? [row] : [];
        const calls = row.calls.filter(call => matches({ ...call, kind: 'tool' }));
        if (!calls.length) return [];
        return calls.length === 1 ? [{ ...calls[0], kind: 'tool' as const }] : [{ ...row, key: calls[0].key, calls }];
    });
}

// ---------------------------------------------------------------------------
// Tool dropdown bodies - one dedicated design per tool family. All content
// sits directly on the pill background (no inner boxes/borders).
// ---------------------------------------------------------------------------

/** History-replay clip markers the host prepends to sanitized model-context
 *  copies. Rows persisted by older resume paths can carry them inside pill
 *  args - strip on display; the live file is the truth. */
const REPLAY_MARKER_RE = /… \[[^\]]*trimmed in history replay[^\]]*\]\s?/g;

function stripReplayMarkers(s: string): string {
    return s.replace(REPLAY_MARKER_RE, '');
}

function parseArgs(text: string): Record<string, unknown> | null {
    try {
        let v: unknown = JSON.parse(text);
        // Cloud events stringify dict args, so replayed args can arrive as a
        // JSON string CONTAINING JSON - unwrap one level.
        if (typeof v === 'string') v = JSON.parse(v);
        if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
            out[k] = typeof val === 'string' ? stripReplayMarkers(val) : val;
        }
        return out;
    } catch {
        return null;
    }
}

const LONG_ARG = 20000;

function truncateArg(v: string): string {
    return v.length > LONG_ARG ? v.slice(0, LONG_ARG) + '\n' + t('argTruncated') : v;
}

/** Result text for a tool row: paired call steps carry it as `call.result`
 *  (string, state.ts); orphan toolResult rows arrive as a separate
 *  pseudo-call step whose text is blanked by buildRows - the payload sits
 *  on its `result` field there. */
function resultTextOf(call: Step, result?: Step): string {
    const raw = call.backgroundOutcome?.output ?? (result ? result.text || result.result || '' : call.result ?? '');
    return stripReplayMarkers(raw);
}

/** Preserve real error flags and recognize older text-only results. */
const ERROR_RESULT_RE = /^error\b/i;

function toolRowFailed(call: Step, result?: Step): boolean {
    const output = resultTextOf(call, result);
    const exit = toolFamily(call.tool) === 'terminal' ? output.match(/(?:^|\n)Exit code: (-?\d+)(?:\r?\n|$)/)?.[1] : undefined;
    return call.backgroundOutcome?.status === 'failed' || (call.backgroundOutcome?.exitCode != null && call.backgroundOutcome.exitCode !== 0) || !!(call.isError || result?.isError) || ERROR_RESULT_RE.test(output.trim()) || (exit !== undefined && exit !== '0');
}

/** Did THIS call step come back as an error? The result text is attached to
 *  the call step itself (the reducer pairs them by callId), so a lone step is
 *  enough. Exported because the task-list CHECKLIST and the transcript rows
 *  must agree on which updates failed - see `taskListView` in App.tsx. */
export function toolCallFailed(step: Step): boolean {
    return toolRowFailed(step);
}

function argString(args: Record<string, unknown> | null, key: string): string | undefined {
    const v = args?.[key];
    return typeof v === 'string' && v ? v : undefined;
}

interface PatchBlock {
    search: string;
    replace: string;
}

/** Parse apply_patch SEARCH/REPLACE blocks (<<<<<<< SEARCH / ======= /
 *  >>>>>>> REPLACE) for DISPLAY. Tolerant on purpose - this mirrors what the
 *  host's executor accepts (BOM/CRLF, leading junk lines) plus the payload
 *  trims it must survive: a `… [+N chars truncated]` tail appended by the
 *  300-char event clipping (history replay), markers with trailing
 *  whitespace, and a final block whose REPLACE terminator was cut off by
 *  that clipping. Returns null only when no block structure exists at all
 *  so callers fall back to plain text. Marker content lines are refused
 *  upstream (mcp.ts), so the split is unambiguous in practice.
 *
 *  The host ALSO ignores leading junk before the first opener (its block regex
 *  is not anchored), so a stray closer there - `>>>>>>> PLACEHOLDER`, which
 *  models emit when they copy the template's placeholder token - must be
 *  skipped as junk rather than failing the parse. Refusing it dumped the raw
 *  markers over the diff the file actually got, on a patch the host applied
 *  cleanly. Only a marker-shaped line INSIDE a block stays fatal: that is the
 *  ambiguous case the return-null guards below exist for. */
export function parsePatchBlocks(patch: string): PatchBlock[] | null {
    const lines = stripReplayMarkers(patch)
        .replace(/^\uFEFF/, '')
        .replace(/\r\n/g, '\n')
        .replace(/… \[\+\d+ chars truncated\][\s\S]*$/, '')
        .split('\n');
    const blocks: PatchBlock[] = [];
    let search: string[] = [];
    let replace: string[] = [];
    let phase: 'none' | 'search' | 'replace' = 'none';
    const flush = () => {
        if (phase === 'search' || phase === 'replace') {
            blocks.push({ search: search.join('\n'), replace: replace.join('\n') });
        }
        search = [];
        replace = [];
        phase = 'none';
    };
    for (const raw of lines) {
        const line = raw.replace(/\r$/, '').trimEnd();
        // A real SEARCH marker is ALONE on its line (junk may ride in front of
        // it from an old clipping bug - the host executor ignores that prefix
        // too). A marker that continues into code is content, not a marker: a
        // patch carrying the literal `"<<<<<<< SEARCH"` inside a string used to
        // open a bogus block and render a nonsense diff instead of falling back
        // to the raw view.
        const searchIdx = line.search(/<{7}\s*SEARCH/);
        if (searchIdx >= 0) {
            const tail = line.slice(searchIdx).replace(/^<{7}\s*SEARCH[^\S\n]*/, '');
            if (!tail) {
                const prefix = line.slice(0, searchIdx);
                if (phase !== 'none') flush();
                phase = 'search';
                if (prefix) search.push(prefix);
                continue;
            }
        }
        if (/^={7}$/.test(line)) {
            // A separator before any opener is leading junk (the host's
            // unanchored block regex ignores it); inside a block it is
            // ambiguous, so refuse the parse and let the caller show raw text.
            if (phase === 'none') continue;
            if (phase !== 'search') return null;
            phase = 'replace';
        } else if (/^>{7}/.test(line)) {
            if (phase === 'none') continue;
            if (phase !== 'replace') return null;
            flush();
        } else if (phase === 'search') {
            search.push(line);
        } else if (phase === 'replace') {
            replace.push(line);
        }
        // phase 'none': skip pre-marker lines - the host's block regex
        // ignores leading junk around the blocks too.
    }
    // A clipped patch ends mid-block: flush whatever survived so the pill
    // still shows the tinted (partial) diff instead of raw text.
    flush();
    return blocks.length > 0 ? blocks : null;
}

/** Line-level LCS diff between a block's SEARCH and REPLACE sections:
 *  unchanged lines stay neutral, only real changes get the del/add tint -
 *  whole-block tinting reads as a red/green wall, not a diff. Returns null
 *  for oversized blocks (fallback: whole-section tint). */
const BLOCK_DIFF_MAX_LINES = 400;

type BlockDiffLine = { kind: 'same' | 'del' | 'add'; text: string };

function diffBlockLines(search: string, replace: string): BlockDiffLine[] | null {
    const a = search ? search.split('\n') : [];
    const b = replace ? replace.split('\n') : [];
    if (a.length + b.length > BLOCK_DIFF_MAX_LINES) return null;
    const m = a.length;
    const n = b.length;
    const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const out: BlockDiffLine[] = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
        if (a[i] === b[j]) {
            out.push({ kind: 'same', text: a[i] });
            i++; j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            out.push({ kind: 'del', text: a[i] });
            i++;
        } else {
            out.push({ kind: 'add', text: b[j] });
            j++;
        }
    }
    while (i < m) { out.push({ kind: 'del', text: a[i] }); i++; }
    while (j < n) { out.push({ kind: 'add', text: b[j] }); j++; }
    return out;
}

/** Rows rendered per diff block before the "+N more" expander. A run that
 *  ends in several 6KB patch pills used to mount every row of every block at
 *  once - the DOM churn froze the scroller and the squash measurements went
 *  stale (clipping) as late highlight landings shifted heights. */
const BLOCK_DIFF_RENDER_ROWS = 160;

/** "+N more lines" expander, shared by every line view that caps its render. */
function DiffMoreLines({ hidden, onExpand }: { hidden: number; onExpand: () => void }) {
    if (hidden <= 0) return null;
    return (
        <button type="button" className="pill-diff-more" dir="ltr" onClick={onExpand}>
            {tf('diffMoreLines', { count: String(hidden) })}
        </button>
    );
}

/** One apply_patch block: LCS-diffed against the target file's language and
 *  SHIKI-highlighted per line. `del` lines consume the SEARCH text's
 *  highlighted lines in order, `add`/`same` lines the REPLACE text's - the
 *  cursors stay aligned because both walks are strictly in line order.
 *  Highlight absent (unmapped language, async not landed, failure) → the
 *  raw line, ESCAPED (model-controlled + dangerouslySetInnerHTML). */
function PillDiffBlock({ block, lang }: { block: PatchBlock; lang: string }) {
    const delLines = useHighlightedCode(block.search, lang);
    const addLines = useHighlightedCode(block.replace, lang);
    const lines = useMemo(() => diffBlockLines(block.search, block.replace), [block.search, block.replace]);
    const [expanded, setExpanded] = useState(false);
    const blockRef = useRef<HTMLDivElement>(null);
    useApplyCodeColors(blockRef, [delLines, addLines, lines, expanded]);
    if (!lines) {
        // Oversized or non-diffable block: bound the raw fallback too - a
        // whole clipped file as one <pre> is exactly the freeze case.
        const cap = (text: string) =>
            text.length > 8000 ? `${text.slice(0, 8000)}\n… [${text.length - 8000} more chars]` : text;
        return (
            <div className="pill-diff-block">
                {block.search ? <pre className="pill-diff-del">{cap(block.search)}</pre> : null}
                {block.replace ? <pre className="pill-diff-add">{cap(block.replace)}</pre> : null}
            </div>
        );
    }
    const shown = expanded ? lines : lines.slice(0, BLOCK_DIFF_RENDER_ROWS);
    const hidden = lines.length - shown.length;
    let di = 0;
    let ai = 0;
    return (
        <div ref={blockRef} className="pill-diff-block">
            {shown.map((l, j) => {
                const hi = l.kind === 'del' ? delLines[di++] ?? '' : addLines[ai++] ?? '';
                return (
                    <div key={j} className={`pill-diff-line${l.kind === 'same' ? '' : ` ${l.kind}`}`} dir="ltr">
                        <span className="pill-diff-mark" aria-hidden="true">
                            {l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ''}
                        </span>
                        <span
                            className="pill-diff-code"
                            dangerouslySetInnerHTML={{ __html: hi || escapeHtml(l.text) || '&nbsp;' }}
                        />
                    </div>
                );
            })}
            <DiffMoreLines hidden={hidden} onExpand={() => setExpanded(true)} />
        </div>
    );
}

/** Edit-family diff view: per-line del/add tint with +/− gutter marks and
 *  IDE-style syntax highlighting, full-bleed on the message surface.
 *  Tries SEARCH/REPLACE first, then a unified diff (models sometimes emit
 *  `---`/`+++`/`@@` instead), and only then the raw no-wrap scroll box. */
function PatchBlocksView({ patch, lang }: { patch: string; lang: string }) {
    const parsed = useMemo(() => {
        const blocks = parsePatchBlocks(patch);
        if (blocks) return { kind: 'blocks' as const, blocks };
        const unified = parseUnifiedDiff(patch);
        if (unified) return { kind: 'unified' as const, unified };
        return { kind: 'raw' as const };
    }, [patch]);

    if (parsed.kind === 'raw') {
        return <pre className="pill-patch-pre" dir="ltr">{truncateArg(patch)}</pre>;
    }
    if (parsed.kind === 'unified') {
        return <UnifiedDiffView lines={parsed.unified} />;
    }
    return (
        <div className="pill-diff" dir="ltr">
            {parsed.blocks.map((b, i) => (
                <PillDiffBlock key={i} block={b} lang={lang} />
            ))}
        </div>
    );
}

type UnifiedLine = { kind: 'same' | 'del' | 'add'; text: string };

/** Unified-diff fallback (`---` / `+++` / `@@` hunks with `-`/`+`/` ` lines).
 *  Returns null unless there is at least one real +/- change, so plain prose
 *  still reaches the raw view. */
export function parseUnifiedDiff(text: string): UnifiedLine[] | null {
    const lines = stripReplayMarkers(text)
        .replace(/^\uFEFF/, '')
        .replace(/\r\n/g, '\n')
        .replace(/… \[\+\d+ chars truncated\][\s\S]*$/, '')
        .split('\n');
    const out: UnifiedLine[] = [];
    let inHunk = false;
    const lastIdx = lines.length - 1;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/\r$/, '');
        if (/^@@/.test(line)) {
            inHunk = true;
            continue;
        }
        // File headers only appear BEFORE the first hunk. Inside a hunk a `-- `
        // or `++ ` payload is a real removed/added line, not a header.
        if (!inHunk && /^(---|\+\+\+)\s/.test(line)) continue;
        if (!inHunk) continue;
        if (line.startsWith('\\')) continue; // "\ No newline at end of file"
        // `split('\n')` leaves a trailing '' for a normally-terminated diff;
        // a genuine blank context line is a single space, handled below.
        if (line === '' && i === lastIdx) continue;
        if (line.startsWith('+')) out.push({ kind: 'add', text: line.slice(1) });
        else if (line.startsWith('-')) out.push({ kind: 'del', text: line.slice(1) });
        else if (line.startsWith(' ') || line === '') out.push({ kind: 'same', text: line.slice(1) });
        else out.push({ kind: 'same', text: line });
    }
    return out.some((l) => l.kind === 'add' || l.kind === 'del') ? out : null;
}

function UnifiedDiffView({ lines }: { lines: UnifiedLine[] }) {
    return (
        <div className="pill-diff" dir="ltr">
            {/* .pill-diff spaces its children (separate SEARCH/REPLACE blocks);
                the lines must sit inside ONE block or every line gains that gap. */}
            <div className="pill-diff-block">
                {lines.map((l, i) => (
                    <div key={i} className={`pill-diff-line${l.kind === 'same' ? '' : ` ${l.kind}`}`}>
                        <span className="pill-diff-mark">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '}</span>
                        <span className="pill-diff-code">{l.text}</span>
                    </div>
                ))}
            </div>
        </div>
    );
}

/** Whole-file body for a write (create / overwrite / append): the edit diff
 *  surface with EVERY line rendered as context. There is no before-state to
 *  diff against, so the green/red tint and the gutter mark are omitted - but
 *  the block, gutter width, spacing and syntax highlighting are the diff's,
 *  so a create pill reads as an edit pill instead of terminal output.
 *  Highlight absent (unmapped language, async not landed, failure) → the raw
 *  line, ESCAPED (model-controlled + dangerouslySetInnerHTML). */
function CodeLinesView({ code, lang }: { code: string; lang: string }) {
    const highlighted = useHighlightedCode(code, lang);
    const [expanded, setExpanded] = useState(false);
    const wrapRef = useRef<HTMLDivElement>(null);
    const lines = highlighted.length > 0 ? highlighted : code.split('\n').map(escapeHtml);
    const shown = expanded ? lines : lines.slice(0, BLOCK_DIFF_RENDER_ROWS);
    const hidden = lines.length - shown.length;
    useApplyCodeColors(wrapRef, [highlighted, expanded, code]);
    return (
        <div ref={wrapRef} className="pill-diff" dir="ltr">
            {/* .pill-diff spaces its children (separate SEARCH/REPLACE blocks);
                the lines must sit inside ONE block or every line gains that gap. */}
            <div className="pill-diff-block">
                {shown.map((h, i) => (
                    <div key={i} className="pill-diff-line" dir="ltr">
                        <span className="pill-diff-mark" aria-hidden="true" />
                        <span className="pill-diff-code" dangerouslySetInnerHTML={{ __html: h || '&nbsp;' }} />
                    </div>
                ))}
                <DiffMoreLines hidden={hidden} onExpand={() => setExpanded(true)} />
            </div>
        </div>
    );
}

interface EditStats {
    add: number;
    del: number;
}

/** +added / −removed counts for one patch, from the same diff the pill
 *  renders (SEARCH/REPLACE blocks, else a unified diff). `null` when neither
 *  parses, so the caller omits the stats rather than printing "+0 −0".
 *  Oversized blocks return null from diffBlockLines and are skipped. */
function editStatsOf(patch: string): EditStats | null {
    const blocks = parsePatchBlocks(patch);
    if (blocks) {
        const stats: EditStats = { add: 0, del: 0 };
        for (const b of blocks) {
            const lines = diffBlockLines(b.search, b.replace);
            if (!lines) {
                // Oversized block: the pill renders the whole SEARCH section as
                // removed and the whole REPLACE as added, so count the same way
                // rather than silently reporting nothing for real changes.
                stats.del += b.search ? b.search.split('\n').length : 0;
                stats.add += b.replace ? b.replace.split('\n').length : 0;
                continue;
            }
            for (const l of lines) {
                if (l.kind === 'add') stats.add++;
                else if (l.kind === 'del') stats.del++;
            }
        }
        return stats;
    }
    const unified = parseUnifiedDiff(patch);
    if (unified) {
        return {
            add: unified.filter((l) => l.kind === 'add').length,
            del: unified.filter((l) => l.kind === 'del').length,
        };
    }
    return null;
}

/** Sum of every patch a run of edit calls wrote. `null` when NOTHING in the
 *  run parsed, so a group renders no stats instead of a misleading "+0 −0". */
function sumEditStats(calls: ToolRow[]): EditStats | null {
    const total: EditStats = { add: 0, del: 0 };
    let hasStats = false;
    for (const c of calls) {
        const args = parseArgs(c.call.text);
        const patch = argString(args, 'patch') ?? (c.call.text.includes('<<<<<<<') ? c.call.text : undefined);
        if (!patch) continue;
        const s = editStatsOf(patch);
        if (!s) continue;
        hasStats = true;
        total.add += s.add;
        total.del += s.del;
    }
    return hasStats ? total : null;
}

/** Plain-text "+N −M" readout (no chip). */
function EditStatsText({ stats }: { stats: EditStats }) {
    return (
        <span className="step-stat" dir="ltr">
            <span className="a">+{stats.add}</span> <span className="d">−{stats.del}</span>
        </span>
    );
}

/** Per-file header inside an open edit body: path + change counts. The
 *  open-in-editor affordance lives once on the pill summary, not per file.
 *  Stats are omitted when the patch could not be parsed (no misleading +0 −0). */
function EditFileHead({ path, stats }: { path?: string; stats: EditStats | null }) {
    return (
        <div className="edit-file-head" dir="ltr">
            <span className="edit-file-path">{path || 'patch'}</span>
            {stats && (
                <span className="edit-file-stat">
                    <span className="a">+{stats.add}</span> <span className="d">−{stats.del}</span>
                </span>
            )}
        </div>
    );
}

/** One file's worth of an edit run (grouped multi-edit): header + diff. */
function EditFileSection({ call, result }: { call: Step; result?: Step }) {
    const args = useMemo(() => parseArgs(call.text), [call.text]);
    const path = argString(args, 'path');
    const patch = argString(args, 'patch');
    const content = argString(args, 'new_content');
    const rawPatch = !patch && !content && call.text.includes('<<<<<<<') ? call.text : undefined;
    const effective = patch ?? rawPatch;
    const stats = useMemo(() => (effective ? editStatsOf(effective) : null), [effective]);
    const done = call.result !== undefined || !!result;
    const failed = toolRowFailed(call, result);
    return (
        <div className="edit-file">
            <EditFileHead path={path} stats={stats} />
            {done ? (
                effective !== undefined ? (
                    <PatchBlocksView patch={effective} lang={extToLang(path ?? '')} />
                ) : content !== undefined ? (
                    <CodeLinesView code={truncateArg(content)} lang={extToLang(path ?? '')} />
                ) : (
                    <ArgView call={call} />
                )
            ) : (
                <div className="tool-loading">
                    {!call.interrupted && <span className="spinner" aria-hidden="true" />}
                    <span>{t(call.interrupted ? 'toolInterrupted' : 'toolRunning')}</span>
                </div>
            )}
            {failed && <ResultLine text={resultTextOf(call, result)} />}
        </div>
    );
}

/** Accent mono line for paths / URLs (edit, read, web families). */
function PathLine({ path }: { path: string }) {
    return <div className="tool-path" dir="ltr">{path}</div>;
}

/** One-line result note; error-prefixed results tint danger. */
function ResultLine({ text }: { text: string }) {
    if (!text) return null;
    const err = /^error\b/i.test(text.trim());
    return <div className={`tool-note${err ? ' err' : ''}`} dir="auto">{text}</div>;
}

/** Remaining scalar args as muted key/value hint lines. */
/** Labeled key/value args - the generic body (fallback, git, ops, mcp). */
function ArgView({ call }: { call: Step }) {
    const args = useMemo(() => parseArgs(call.text), [call.text]);
    // No args: render nothing - the pill already names the tool, and
    // "(no arguments)" is noise under it.
    if (!args) return call.text ? <pre dir="ltr">{call.text}</pre> : null;
    if (Object.keys(args).length === 0) return null;
    return (
        <div className="arg-view" dir="ltr">
            {Object.entries(args).map(([k, v]) => {
                // Non-scalar args render as pretty JSON - String(v) would
                // show "[object Object]".
                const isStr = typeof v === 'string';
                const shown = isStr ? truncateArg(v) : truncateArg(JSON.stringify(v, null, 2) ?? '');
                return (
                    <div key={k} className="arg-item">
                        <span className="step-io-tag">{k}</span>
                        <pre dir="ltr">{shown}</pre>
                    </div>
                );
            })}
        </div>
    );
}

function EditBody({ call, result }: { call: Step; result?: Step }) {
    const args = useMemo(() => parseArgs(call.text), [call.text]);
    const path = argString(args, 'path');
    const mode = argString(args, 'mode');
    const patch = argString(args, 'patch');
    const content = argString(args, 'new_content');
    // Unparseable args (old rows persisted with a prepended replay marker
    // break JSON.parse) can still carry patch blocks in the raw text -
    // parsePatchBlocks strips the markers and ignores leading junk.
    const rawPatch = !patch && !content && call.text.includes('<<<<<<<') ? call.text : undefined;
    const effectivePatch = patch ?? rawPatch;
    const stats = useMemo(() => (effectivePatch ? editStatsOf(effectivePatch) : null), [effectivePatch]);
    // Edit bodies NEVER stream: the patch/content grows per chunk while the
    // tool runs, so the dropdown shows a loading row and renders the full
    // (shiki-highlighted) diff only when the write has finished.
    const done = call.result !== undefined || !!result;
    const failed = toolRowFailed(call, result);
    return (
        <>
            {mode && <span className="tool-mode" dir="ltr">{mode}</span>}
            {done ? (
                <>
                    {effectivePatch !== undefined ? (
                        <>
                            <EditFileHead path={path} stats={stats} />
                            <PatchBlocksView patch={effectivePatch} lang={extToLang(path ?? '')} />
                        </>
                    ) : content !== undefined ? (
                        <>
                            <EditFileHead path={path} stats={null} />
                            <CodeLinesView code={truncateArg(content)} lang={extToLang(path ?? '')} />
                        </>
                    ) : (
                        <>
                            {path && <PathLine path={path} />}
                            <ArgView call={call} />
                        </>
                    )}
                </>
            ) : (
                <>
                    {/* Same header the finished body renders, so the path does
                        not jump style the moment the write completes. */}
                    {content !== undefined
                        ? <EditFileHead path={path} stats={null} />
                        : path && <PathLine path={path} />}
                    <div className="tool-loading">
                        {!call.interrupted && <span className="spinner" aria-hidden="true" />}
                        <span>{t(call.interrupted ? 'toolInterrupted' : 'toolRunning')}</span>
                    </div>
                </>
            )}
            {/* Result text is surfaced only on failure - a successful outcome
                lives in the pill summary (+N −M), not as a line under the pill. */}
            {failed && <ResultLine text={resultTextOf(call, result)} />}
        </>
    );
}

interface TerminalOutput {
    stdout: string;
    stderr: string;
    exitCode: string | null;
    error: string | null;
}

/** Split a terminal tool result into its labeled sections. The host formats
 *  results as `STDOUT:\n…\nSTDERR:\n…` plus a trailing `Exit code: N`
 *  (mcp.ts) or a leading one (xratu_mcp_tools.ts); `Error: …` lines ride
 *  after them. Returns null when the text doesn't match that shape (other
 *  tools' results must not be mislabeled) - caller falls back to raw text. */
function parseTerminalOutput(text: string): TerminalOutput | null {
    if (!text) return null;
    let rest = text;
    const res: TerminalOutput = { stdout: '', stderr: '', exitCode: null, error: null };
    const exitMatch = rest.match(/(?:^|\n)Exit code: (.+?)(?:\n|$)/);
    if (exitMatch) {
        res.exitCode = exitMatch[1].trim();
        rest = rest.replace(/(?:^|\n)Exit code: .+?(?:\n|$)/, '\n');
    }
    const errIdx = rest.search(/(?:^|\n)Error: /);
    if (errIdx >= 0) {
        res.error = rest.slice(errIdx).trim();
        rest = rest.slice(0, errIdx);
    }
    const outIdx = rest.indexOf('STDOUT:\n');
    if (outIdx < 0) return null;
    rest = rest.slice(outIdx + 'STDOUT:\n'.length);
    const errOutIdx = rest.indexOf('STDERR:\n');
    if (errOutIdx < 0) {
        res.stdout = rest.replace(/\n+$/, '');
    } else {
        res.stdout = rest.slice(0, errOutIdx).replace(/\n+$/, '');
        res.stderr = rest.slice(errOutIdx + 'STDERR:\n'.length).replace(/\n+$/, '');
    }
    if (res.stdout === '(empty)') res.stdout = '';
    if (res.stderr === '(empty)') res.stderr = '';
    return res;
}

function SubagentBody({ call, result }: { call: Step; result?: Step }) {
    const openAgent = useContext(AgentNavigation);
    const args = useMemo(() => toolArgs(call.text), [call.text]);
    const trace = call.subagent;
    const text = resultTextOf(call, result);
    const done = call.result !== undefined || !!result;
    const current = trace?.entries.filter(entry => entry.kind === 'tool').at(-1);
    return <div className="subagent-preview">
        <div className="subagent-preview-head"><span className="subagent-profile" dir="auto">{trace?.profile ?? String(args.subagent_type ?? '')}</span>
            {trace?.model && <code dir="ltr">{trace.model}</code>}
            {openAgent && <button type="button" className="subagent-open" onClick={event => openAgent(call.callId ?? call.id, event.currentTarget)}><ExternalLink size={12} /><span>{t('agentObserve')}</span></button>}
        </div>
        {trace?.description && <p dir="auto">{trace.description}</p>}
        {!done && <div className="subagent-preview-live"><span className="spinner" aria-hidden="true" /><code dir="ltr">{current?.tool ?? t('subagentDelegating')}</code><span>{tf('subagentToolCalls', { count: String(trace?.toolCalls ?? 0) })}</span></div>}
        {done && <div className="subagent-preview-report" dir="auto">{trace?.report ?? text}</div>}
        {!trace && !done && call.live && <pre className="subagent-legacy-live" dir="ltr">{call.live.slice(-20_000)}</pre>}
        <details className="detail-arguments"><summary><ChevronDown size={11} /><span>{t('agentTask')}</span></summary><p dir="auto">{trace?.prompt ?? String(args.prompt ?? '')}</p></details>
    </div>;
}

function ToolBody({ call, result }: { call: Step; result?: Step }) {
    return <>
        {toolFamily(call.tool) === 'subagent' ? <SubagentBody call={call} result={result} />
            : <ToolDetails call={call} result={result}>{toolFamily(call.tool) === 'edit' ? <EditBody call={call} result={result} /> : undefined}</ToolDetails>}
        <ToolImages call={call} result={result} />
    </>;
}

/**
 * Open state for a collapsible pill, seeded from the user's auto-expand
 * preference (Settings → transcript switches).
 *
 * A MANUAL toggle is never overwritten: the seed is re-applied only when that
 * preference itself flips, so collapsing a diff by hand sticks, and flipping
 * the switch later is the only thing that re-opens or re-collapses a pill that
 * is already on screen. Without the ref check, every prefs push would reset
 * each pill the user had touched.
 */
function useAutoOpen(auto: boolean): [boolean, (open: boolean) => void] {
    const [open, setOpen] = useState(auto);
    const lastAuto = useRef(auto);
    useEffect(() => {
        if (auto === lastAuto.current) return;
        lastAuto.current = auto;
        setOpen(auto);
    }, [auto]);
    return [open, setOpen];
}

/** A run of identical consecutive tool calls: one summary pill with an
 *  "×N" badge; expanding reveals each call as its own pill. */
function ToolGroupRow({ row, onOpenDiff, prefs, age, activityNow }: { age?: ActivityTime; activityNow?: number; row: Extract<Row, { kind: 'toolGroup' }>; onOpenDiff?: OpenDiffHandler; prefs?: TranscriptPrefs }) {
    const tool = row.calls[0].call.tool;
    const Icon = toolIcon(tool);
    const { fa } = toolLabel(tool);
    const allDone = row.calls.every(toolRowDone);
    const anyFailed = row.calls.some((c) => toolRowFailed(c.call, c.result));
    // A run of edits is ONE "N files edited" pill whose body is a per-file
    // diff list - not N stacked edit pills. Like every other run it starts
    // closed (the transcript switches opt back into auto-expand); the diff
    // list mounts on expand.
    const isEdit = toolFamily(tool) === 'edit';
    const [open, setOpen] = useAutoOpen(prefOn(prefs, toolFamily(tool)));
    const stats = useMemo(() => (isEdit ? sumEditStats(row.calls) : null), [isEdit, row.calls]);
    return (
        <details
            title={age ? `${formatRelativeTime(age.timestamp, age.now)} · ${formatFullTimestamp(age.timestamp)}` : undefined}
            className={`step${allDone ? '' : ' running'}${anyFailed ? ' group-fail' : ''}`}
            open={open}
            onToggle={(e) => setOpen(e.currentTarget.open)}
        >
            <summary>
                <span className="sum-row">
                    <Icon size={13} className="step-icon" />
                    <span className="step-label" dir={isEdit ? undefined : fa === tool ? 'ltr' : undefined}>
                        {isEdit ? tf('editedFiles', { count: String(row.calls.length) }) : fa}
                    </span>
                    {/* No success tick on any tool pill: the row's own state is
                        already visible (body rendered, chevron, stats) and a
                        green check reads as a verdict it cannot back up - it sat
                        beside a non-zero exit code, or beside an edit that
                        changed nothing. Failure is the only thing worth a
                        marker, and it keeps its X. */}
                    {anyFailed ? (
                        <X size={13} className="step-status err" />
                    ) : !allDone ? (
                        <span className="step-status spinner" aria-hidden="true" />
                    ) : null}
                    {stats ? <EditStatsText stats={stats} /> : <span className="step-count" dir="ltr"><span>×{row.calls.length}</span></span>}
                    {isEdit && onOpenDiff && (
                        <button
                            type="button"
                            className="icon-btn-mini"
                            title={t('openDiff')}
                            aria-label={t('openDiff')}
                            onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                onOpenDiff?.(row.calls.map((c) => ({
                                    tool: c.call.tool,
                                    args: c.call.text,
                                    callId: c.call.callId,
                                    result: c.call.result,
                                })));
                            }}
                        >
                            <ExternalLink size={12} />
                        </button>
                    )}
                    <ChevronDown size={13} className="step-chev" />
                </span>
            </summary>
            {/* Lazy bodies: each call's context mounts only once the group is
                expanded - a run of closed pills otherwise mounts every diff
                and output up front. */}
            {open && (isEdit ? (
                <div className="step-body">
                    {row.calls.map((c) => (
                        <ToolDetails key={c.key} call={c.call} result={c.result}><EditFileSection call={c.call} result={c.result} /></ToolDetails>
                    ))}
                </div>
            ) : (
                <div className="step-group-body">
                    {row.calls.map((c) => (
                        <ActivityRow key={c.key} row={{ ...c, kind: 'tool' }} running={false} isLast={false} prefs={prefs} age={activityNow === undefined ? undefined : { timestamp: c.call.startedAt ?? age?.timestamp ?? activityNow, now: activityNow }} />
                    ))}
                </div>
            ))}
            {age && <ActivityAge {...age} />}
        </details>
    );
}

function ActivityRow({ row, running, isLast, onOpenDiff, onBackgroundTerminal, onKillBackground, prefs, age, renderAssistantMarkdown, readOnly = false }: { age?: ActivityTime; row: Exclude<Row, { kind: 'toolGroup' | 'text' | 'taskList' | 'decision' | 'secretRequest' | 'compacted' }>; running: boolean; isLast: boolean; onOpenDiff?: OpenDiffHandler; onBackgroundTerminal?: (callId: string) => void; onKillBackground?: (jobId: string) => void; prefs?: TranscriptPrefs; renderAssistantMarkdown?: (text: string) => string; readOnly?: boolean }) {
    const active = running && isLast;
    // Hooks BEFORE the thinking early-return: this component renders both
    // thinking and tool rows, so hook order must stay unconditional.
    const family = toolFamily(row.kind === 'thinking' ? undefined : row.call.tool);
    // Controlled open: seeded from the family's auto-expand switch; the user's
    // collapse survives streaming re-renders (MessageItem is memoized, but
    // result arrivals still re-render rows).
    const [open, setOpen] = useAutoOpen(prefOn(prefs, family));
    // Thinking pill: while streaming and OPEN, its scrollable body follows
    // the newest thinking lines - but ONLY while the reader is pinned to
    // the bottom; a manual scroll-up inside the pill is never yanked back.
    const thinkRef = useRef<HTMLElement | null>(null);
    const thinkPinned = useRef(true);
    const [thinkOpen, setThinkOpen] = useAutoOpen(prefOn(prefs, 'thinking'));
    const thinkText = row.kind === 'thinking' ? row.step.text : '';
    useEffect(() => {
        const el = thinkRef.current;
        if (active && thinkOpen && el && thinkPinned.current) el.scrollTop = el.scrollHeight;
    }, [active, thinkOpen, thinkText]);
    const onThinkScroll = () => {
        const el = thinkRef.current;
        if (el) thinkPinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    };

    // Summary readouts (edit change counts, terminal exit code). Hooks stay
    // unconditional ahead of the thinking early-return below.
    const summaryCall = row.kind === 'thinking' ? null : row.call;
    const summaryResult = row.kind === 'thinking' ? undefined : row.result;
    const editStat = useMemo(() => {
        if (!summaryCall || family !== 'edit') return null;
        const args = parseArgs(summaryCall.text);
        const patch = argString(args, 'patch') ?? (summaryCall.text.includes('<<<<<<<') ? summaryCall.text : undefined);
        return patch ? editStatsOf(patch) : null;
    }, [summaryCall, family]);
    const termExit = useMemo(() => {
        if (!summaryCall || family !== 'terminal') return null;
        if (!toolRowDone({ key: '', call: summaryCall, result: summaryResult })) return null;
        return parseTerminalOutput(resultTextOf(summaryCall, summaryResult))?.exitCode ?? null;
    }, [summaryCall, summaryResult, family]);
    // Terminal pills show the command in the summary - "Run terminal command"
    // alone says nothing about what ran. Subagent pills show the delegated
    // task the same way (description only - the profile is body detail).
    const summaryCmd = useMemo(
        () => summaryCall ? toolActivityTarget(parseArgs(summaryCall.text), summaryCall.tool) : undefined,
        [summaryCall],
    );
    // Second summary row for subagent pills (visible while CLOSED): a grey
    // elbow under the icon with the LATEST child tool call (one at a time,
    // replaced as the run progresses); once done, the number of tool calls
    // the run made (from the task_id note, so it survives session restore).
    const subBrief = useMemo(() => {
        if (!summaryCall || family !== 'subagent') return null;
        const live = summaryCall.live ?? '';
        const done = toolRowDone({ key: '', call: summaryCall, result: summaryResult });
        if (done) {
            const fromNote = /· (\d+) tool calls/.exec(resultTextOf(summaryCall, summaryResult))?.[1];
            const liveCount = live ? String((live.match(/^↳ /gm) ?? []).length) : null;
            const count = fromNote ?? liveCount;
            return count === null ? null : { kind: 'count' as const, text: tf('subagentToolCalls', { count }) };
        }
        const lines = live.split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = (lines[i] ?? '').trim();
            // `↳ ` is rendered by the elbow ICON on this row - show the call
            // itself; `… ` lines (retry/waiting) are shown as-is.
            if (line.startsWith('↳ ')) return { kind: 'live' as const, text: line.slice(2) };
            if (line.startsWith('… ')) return { kind: 'live' as const, text: line };
        }
        return null;
    }, [summaryCall, summaryResult, family]);

    const thinkHtml = useMemo(() => {
        if (row.kind !== 'thinking' || !thinkOpen) return undefined;
        if (row.step.html) return row.step.html;
        if (renderAssistantMarkdown && row.step.text) return renderAssistantMarkdown(row.step.text);
        return undefined;
    }, [renderAssistantMarkdown, row, thinkOpen]);
    const thinkLivePreview = useMemo(() => {
        if (row.kind !== 'thinking' || readOnly || thinkOpen || !active) return '';
        return liveThoughtLine(row.step.text, { preferLatestHeading: true });
    }, [active, readOnly, row, thinkOpen]);
    const thinkCompactPreview = useMemo(() => {
        if (row.kind !== 'thinking' || readOnly || thinkOpen || active) return '';
        return compactThoughtPreview(row.step.text, t('thoughtLabel'));
    }, [active, readOnly, row, thinkOpen]);

    if (row.kind === 'thinking') {
        if (!active && !hasThoughtContent(row.step.text)) return null;
        const dur = fmtDur((row.step.endedAt ?? 0) - (row.step.startedAt ?? 0));
        const showLivePreview = !readOnly && !thinkOpen && active && thinkLivePreview.length > 0;
        const showSettledPreview = !readOnly && !thinkOpen && !active && thinkCompactPreview.length > 0;
        const headerLabel = readOnly
            ? (active ? t('thinkingActive') : t('thinkingDone'))
            : thinkOpen
                ? (active ? t('thinkingActive') : t('thoughtLabel'))
                : showLivePreview
                    ? thinkLivePreview
                    : showSettledPreview
                        ? thinkCompactPreview
                        : (active ? t('thinkingActive') : t('thoughtLabel'));
        return (
            <details
                title={age ? `${formatRelativeTime(age.timestamp, age.now)} · ${formatFullTimestamp(age.timestamp)}` : undefined}
                className={`step step-think${showLivePreview ? ' is-live-thought' : ''}`}
                open={thinkOpen}
                onToggle={(e) => setThinkOpen(e.currentTarget.open)}
            >
                <summary>
                    <span className={`sum-row${showLivePreview ? ' sum-row-thought-live' : ''}`}>
                        <span className="thought-icon-slot" aria-hidden="true">
                            <Brain size={13} className="step-icon" />
                        </span>
                        <span
                            className={
                                showLivePreview
                                    ? 'thought-live-text'
                                    : showSettledPreview
                                        ? 'step-think-preview'
                                        : `step-label${active && !thinkOpen ? ' live-shine' : ''}`
                            }
                            dir={showLivePreview || showSettledPreview ? 'auto' : undefined}
                            title={showSettledPreview ? thinkCompactPreview : undefined}
                        >
                            {headerLabel}
                        </span>
                        {!active && dur && <span className="step-dur">{dur}</span>}
                        {active && readOnly && <span className="step-status spinner" aria-hidden="true" />}
                        <span className="thought-icon-slot" aria-hidden="true">
                            <ChevronDown size={13} className="step-chev" />
                        </span>
                    </span>
                </summary>
                {/* Lazy body: the reasoning text mounts only once expanded -
                    a thinking stream is the longest content in the transcript. */}
                {thinkOpen && (thinkHtml ? (
                    <div
                        ref={(el) => { thinkRef.current = el; }}
                        onScroll={onThinkScroll}
                        className="step-think-body"
                    >
                        <div className="step-think-content" dir="auto">
                            <RenderedMarkdown className="msg-content-thinking" html={thinkHtml} streaming={active} />
                        </div>
                    </div>
                ) : (
                    <div
                        ref={(el) => { thinkRef.current = el; }}
                        onScroll={onThinkScroll}
                        className="step-think-body"
                    >
                        <pre className="compact-think-pre" dir="auto">{row.step.text}</pre>
                    </div>
                ))}
                {age && <ActivityAge {...age} />}
            </details>
        );
    }

    // Failed calls render as a RED pill but stay expandable: the error text
    // (and the offending args/patch) is exactly what the user needs to see.
    const failed = toolRowFailed(row.call, row.result);
    const Icon = toolIcon(row.call.tool);
    const fa = row.call.background ? t('bgTaskBackground') : toolLabel(row.call.tool).fa;
    const done = toolRowDone(row);
    return (
        <details
            title={age ? `${formatRelativeTime(age.timestamp, age.now)} · ${formatFullTimestamp(age.timestamp)}` : undefined}
            className={`step${done ? '' : ' running'}${failed ? ' fail' : ''}`}
            open={open}
            onToggle={(e) => setOpen(e.currentTarget.open)}
        >
            <summary>
                <span className="sum-row">
                    <Icon size={13} className="step-icon" />
                    <span className={`step-label${summaryCmd ? ' step-label-fixed' : ''}`} dir={fa === row.call.tool ? 'ltr' : undefined}>
                        {fa}
                    </span>
                    {summaryCmd && <span className="step-cmd" dir="ltr">{summaryCmd}</span>}
                    {/* No success tick on any tool pill: the row's own state is
                        already visible (body rendered, chevron, stats) and a
                        green check reads as a verdict it cannot back up - it
                        sat beside a non-zero exit code, or beside an edit that
                        changed nothing. Failure is the only thing worth a
                        marker, and it keeps its X. */}
                    {done ? (
                        failed ? <X size={13} className="step-status err" /> : null
                    ) : (
                        <span className="step-status spinner" aria-hidden="true" />
                    )}
                    {editStat && <EditStatsText stats={editStat} />}
                    {/* A running terminal command holds the whole turn, so the
                        * only escape is releasing it while the process lives on.
                        * Offered exactly while it is running and NOT already
                        * backgrounded - after that the stop control replaces it,
                        * so the same call can never be handed off twice. */}
                    {row.call.background && onKillBackground ? (
                        <button
                            type="button"
                            className="icon-btn-mini"
                            title={t('bgStopTitle')}
                            aria-label={t('bgStop')}
                            onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                onKillBackground?.(row.call.background!.jobId);
                            }}
                        >
                            <X size={12} />
                        </button>
                    ) : family === 'terminal' && !done && !row.call.background && row.call.canBackground !== false && onBackgroundTerminal ? (
                        <button
                            type="button"
                            className="icon-btn-mini"
                            title={t('bgRunInBackgroundTitle')}
                            aria-label={t('bgRunInBackground')}
                            onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                const callId = row.call.callId;
                                if (callId) onBackgroundTerminal?.(callId);
                            }}
                        >
                            {/* Minimize2, not CornerDownRight: the latter is
                                *  already the "steer the running agent" glyph,
                                *  and reusing it made this read as a second
                                *  steer control rather than "send it away". */}
                            <Minimize2 size={12} />
                        </button>
                    ) : null}
                    {termExit !== null && (
                        <span className={`step-stat ${termExit === '0' ? 'ok' : 'd'}`} dir="ltr">
                            {t('termExitCode')} {termExit}
                        </span>
                    )}
                    {family === 'edit' && onOpenDiff && (
                        <button
                            type="button"
                            className="icon-btn-mini"
                            title={t('openDiff')}
                            aria-label={t('openDiff')}
                            onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                onOpenDiff?.([{
                                    tool: row.call.tool,
                                    args: row.call.text,
                                    callId: row.call.callId,
                                    result: row.call.result,
                                }]);
                            }}
                        >
                            <ExternalLink size={12} />
                        </button>
                    )}
                    <ChevronDown size={13} className="step-chev" />
                </span>
                {subBrief && (
                    <span className="sum-sub">
                        <CornerDownRight size={12} className="sum-elbow" aria-hidden="true" />
                        <span className="sum-live" dir={subBrief.kind === 'count' ? 'auto' : 'ltr'}>{subBrief.text}</span>
                    </span>
                )}
            </summary>
            {/* Lazy body: the pill context (diffs, outputs, highlights) mounts
                only once expanded - a closed pill renders its summary row
                alone, which is what keeps long transcripts fast. */}
            {open && (
                <div className="step-body">
                    <ToolBody call={row.call} result={row.result} />
                </div>
            )}
            {age && <ActivityAge {...age} />}
        </details>
    );
}

/** Interactive surface for the CURRENT update_task_list step: host-echoed
 *  (user-edited) list, status toggles, inline label edit, add/remove/reorder.
 *  Older list steps render read-only from their own args; malformed args
 *  fall back to the plain tool pill. */
export interface TaskListView {
    stepId: string;
    tasks: TaskListItem[];
    editable: boolean;
    onChange?: (tasks: TaskListItem[]) => void;
}

const TASK_LIST_MAX_ITEMS = 100;
const TASK_LIST_MAX_LABEL = 500;
/** Min ms between live-preview swaps - stops boundary flicker from firing
 *  back-to-back reorders when the cursor sits between two rows. */
const TASK_SWAP_COOLDOWN_MS = 120;

/** Shared interactive checklist body: status toggles, inline label edit,
 *  add/remove/reorder. Rendered inside the message-body TaskListRow AND the
 *  header progress chip's dropdown; read-only when editable is false. */
export function TaskListEditor({ tasks, editable, onChange }: { tasks: TaskListItem[]; editable: boolean; onChange?: (tasks: TaskListItem[]) => void }) {
    const [editingIdx, setEditingIdx] = useState<number | null>(null);
    const [draft, setDraft] = useState('');
    const [adding, setAdding] = useState(false);
    const [addDraft, setAddDraft] = useState('');
    // Drag-to-reorder with LIVE preview: while dragging, rows reorder in
    // real time (preview holds the shuffled order, dragIdx tracks the dragged
    // row's CURRENT index); the order commits only on drop. dragend without
    // a drop discards the preview. Only set states when the target index
    // changes so continuous dragover events don't re-render.
    const [dragIdx, setDragIdx] = useState<number | null>(null);
    const [preview, setPreview] = useState<TaskListItem[] | null>(null);
    const shown = preview ?? tasks;
    const lastSwapAt = useRef(0);

    // Stable row keys (by object identity): the DOM rows physically MOVE on
    // reorder, so status highlights travel with their row and FLIP can
    // animate the shuffle. Identity survives the drag (preview splices keep
    // item references); host echoes replace objects, but never mid-drag.
    const keySeq = useRef(0);
    const keyMap = useRef(new WeakMap<object, number>());
    const keyOf = (item: TaskListItem) => {
        let k = keyMap.current.get(item);
        if (k === undefined) {
            k = ++keySeq.current;
            keyMap.current.set(item, k);
        }
        return k;
    };

    // FLIP animation, active ONLY while a drag is in progress (any other
    // re-render just re-measures): each row whose layout position changed
    // since the previous render is transformed back to its old spot and
    // transitions to rest. Stale rAFs are cancelled per row so rapid
    // consecutive swaps can't fight each other mid-transition; offsetTop is
    // used for measuring because it ignores the transform itself.
    const listRef = useRef<HTMLOListElement | null>(null);
    const prevTops = useRef(new Map<number, number>());
    const animRafs = useRef(new Map<number, number>());
    useIsoLayoutEffect(() => {
        const list = listRef.current;
        if (!list) return;
        const animating = dragIdx != null;
        for (const row of Array.from(list.children) as HTMLElement[]) {
            const key = Number(row.dataset.key);
            const top = row.offsetTop;
            const prevTop = prevTops.current.get(key);
            if (animating && !prefersReducedMotion() && prevTop !== undefined && Math.abs(prevTop - top) > 1) {
                const staleRaf = animRafs.current.get(key);
                if (staleRaf !== undefined) cancelAnimationFrame(staleRaf);
                const dy = prevTop - top;
                row.style.transition = 'none';
                row.style.transform = `translateY(${dy}px)`;
                const raf = requestAnimationFrame(() => {
                    animRafs.current.delete(key);
                    row.style.transition = 'transform 180ms cubic-bezier(0.22, 1, 0.36, 1)';
                    row.style.transform = '';
                });
                animRafs.current.set(key, raf);
            }
            prevTops.current.set(key, top);
        }
    });

    const commit = editable ? onChange : undefined;

    const setStatus = (i: number, status: TaskListStatus) => {
        if (!commit) return;
        const next = shown.map((t, j) => (j === i ? { ...t, status } : t));
        commit(next);
    };
    const saveLabel = (i: number) => {
        const clean = draft.trim().slice(0, TASK_LIST_MAX_LABEL);
        setEditingIdx(null);
        if (commit && clean && clean !== shown[i].label) {
            commit(shown.map((t, j) => (j === i ? { ...t, label: clean } : t)));
        }
    };
    const endDrag = () => {
        setDragIdx(null);
        setPreview(null);
        lastSwapAt.current = 0;
    };
    // Live-preview move to a SLOT (0..n): slot s = "above row s" - the top
    // half of row i maps to slot i, its bottom half to slot i+1, so holding
    // the cursor on a boundary between two rows resolves to ONE slot from
    // both sides and can't oscillate. The dragged item ends up at index
    // target = (dragIdx < s ? s - 1 : s); when that equals its current index
    // the swap is a no-op.
    const previewMoveToSlot = (slot: number) => {
        if (dragIdx == null || slot < 0 || slot > shown.length) return;
        const target = dragIdx < slot ? slot - 1 : slot;
        if (target === dragIdx) return;
        const now = performance.now();
        if (now - lastSwapAt.current < TASK_SWAP_COOLDOWN_MS) return;
        lastSwapAt.current = now;
        const next = [...shown];
        const [moved] = next.splice(dragIdx, 1);
        next.splice(target, 0, moved);
        setPreview(next);
        setDragIdx(target);
    };
    const remove = (i: number) => {
        if (!commit || shown.length <= 1) return;
        commit(shown.filter((_, j) => j !== i));
    };
    const addItem = () => {
        const clean = addDraft.trim().slice(0, TASK_LIST_MAX_LABEL);
        if (!commit || !clean || shown.length >= TASK_LIST_MAX_ITEMS) return;
        setAddDraft('');
        setAdding(false);
        commit([...shown, { label: clean, status: 'pending' }]);
    };

    return (
        <>
            <ol
                ref={listRef}
                className="task-list-items"
                aria-label={t('taskListItemsAria')}
                onDragOver={(e) => {
                    if (dragIdx == null) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    previewMoveToSlot(shown.length);
                }}
                onDrop={(e) => {
                    if (dragIdx == null || !commit) return;
                    e.preventDefault();
                    commit(shown);
                    endDrag();
                }}
            >
                {shown.map((item, i) => (
                    <li
                        key={keyOf(item)}
                        data-key={keyOf(item)}
                        className={`task-list-item ${item.status}`}
                        onDragOver={(e) => {
                            if (dragIdx == null) return;
                            e.preventDefault();
                            e.stopPropagation();
                            e.dataTransfer.dropEffect = 'move';
                            const rect = e.currentTarget.getBoundingClientRect();
                            previewMoveToSlot(e.clientY < rect.top + rect.height / 2 ? i : i + 1);
                        }}
                        onDrop={(e) => {
                            if (dragIdx == null || !commit) return;
                            e.preventDefault();
                            e.stopPropagation();
                            commit(shown);
                            endDrag();
                        }}
                    >
                        <button
                            type="button"
                            className="task-list-check"
                            disabled={!editable}
                            aria-label={item.status === 'completed' ? t('taskListMarkPending') : t('taskListMarkDone')}
                            onClick={() => setStatus(i, item.status === 'completed' ? 'pending' : 'completed')}
                        >
                            {item.status === 'completed' && <Check size={11} strokeWidth={3} aria-hidden="true" />}
                        </button>
                        {editingIdx === i ? (
                            <input
                                className="task-list-edit-input"
                                value={draft}
                                autoFocus
                                dir="auto"
                                maxLength={TASK_LIST_MAX_LABEL}
                                aria-label={t('taskListEditAria')}
                                onChange={(e) => setDraft(e.target.value)}
                                onBlur={() => saveLabel(i)}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                        e.preventDefault();
                                        saveLabel(i);
                                    } else if (e.key === 'Escape') {
                                        e.preventDefault();
                                        setEditingIdx(null);
                                    }
                                }}
                            />
                        ) : (
                            <span
                                className="task-list-label"
                                onDoubleClick={editable ? () => { setDraft(item.label); setEditingIdx(i); } : undefined}
                            >
                                <bdi>{item.label}</bdi>
                            </span>
                        )}
                        {editable && editingIdx !== i && (
                            <span className="task-list-controls">
                                {item.status !== 'completed' && (
                                    <button
                                        type="button"
                                        className={`task-list-mini${item.status === 'in_progress' ? ' active' : ''}`}
                                        aria-label={t('taskListMarkCurrent')}
                                        title={t('taskListMarkCurrent')}
                                        onClick={() => setStatus(i, item.status === 'in_progress' ? 'pending' : 'in_progress')}
                                    >
                                        <CircleDot size={12} />
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="task-list-mini task-list-drag-handle"
                                    aria-label={t('taskListReorderAria')}
                                    title={t('taskListReorderAria')}
                                    draggable={editable}
                                    onDragStart={(e) => {
                                        if (!editable) return;
                                        setDragIdx(i);
                                        e.dataTransfer.effectAllowed = 'move';
                                        e.dataTransfer.setData('text/plain', String(i));
                                    }}
                                    onDragEnd={endDrag}
                                >
                                    <GripVertical size={12} />
                                </button>
                                <button type="button" className="task-list-mini" aria-label={t('taskListEditAria')} title={t('taskListEditAria')}
                                    onClick={() => { setDraft(item.label); setEditingIdx(i); }}>
                                    <PencilLine size={12} />
                                </button>
                                <button type="button" className="task-list-mini danger" aria-label={t('taskListRemoveAria')} title={t('taskListRemoveAria')} disabled={shown.length <= 1}
                                    onClick={() => remove(i)}>
                                    <Trash2 size={12} />
                                </button>
                            </span>
                        )}
                    </li>
                ))}
            </ol>
            {editable && (adding ? (
                <div className="task-list-add">
                    <input
                        className="task-list-edit-input"
                        value={addDraft}
                        autoFocus
                        dir="auto"
                        maxLength={TASK_LIST_MAX_LABEL}
                        placeholder={t('taskListPlaceholder')}
                        aria-label={t('taskListAddItemAria')}
                        onChange={(e) => setAddDraft(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                                e.preventDefault();
                                addItem();
                            } else if (e.key === 'Escape') {
                                e.preventDefault();
                                setAdding(false);
                                setAddDraft('');
                            }
                        }}
                    />
                    <button type="button" className="task-list-mini" aria-label={t('taskListAddItemAria')} disabled={!addDraft.trim()} onClick={addItem}>
                        <Plus size={12} />
                    </button>
                    <button type="button" className="task-list-mini" aria-label={t('editCancel')} onClick={() => { setAdding(false); setAddDraft(''); }}>
                        <X size={12} />
                    </button>
                </div>
            ) : (
                <button type="button" className="task-list-add-btn" onClick={() => setAdding(true)} disabled={tasks.length >= TASK_LIST_MAX_ITEMS}>
                    <Plus size={12} />
                    <span>{t('taskListAddItem')}</span>
                </button>
            ))}
        </>
    );
}

function TaskListRow({ row, view, streaming, prefs, age }: { age?: ActivityTime; row: Extract<Row, { kind: 'taskList' }>; view?: TaskListView; streaming: boolean; prefs?: TranscriptPrefs }) {
    const instanceId = useId();
    const isCurrent = !!view && view.stepId === row.step.id;
    const tasks = isCurrent ? view!.tasks : parseTaskListStep(row.step.text);

    if (!tasks) {
        return <ActivityRow row={{ key: row.key, kind: 'tool', call: row.step }} running={false} isLast={false} prefs={prefs} age={age} />;
    }

    // Null-safe: rows that are NOT the bound step render read-only from
    // their own args (view may be undefined here - any well-formed older
    // task-list step in a message without the interactive prop).
    const editable = isCurrent && !!view && view.editable && !!view.onChange && !streaming;

    // Bare inline checklist - NO pill chrome (hidden update_task_list pill):
    // icon + progress + spinner head, then the editor, directly on the
    // bubble background. No expand/collapse at all.
    return (
        <div className="task-list-inline" id={isCurrent ? `xratu-task-list-${instanceId}` : undefined}>
            <div className="task-list-inline-head">
                <ListChecks size={13} className="step-icon" />
                {/* No success tick here either, for the same reason as the
                    tool pills: the completed count beside it is the state. */}
                {!row.step.result && <span className="step-status spinner" aria-hidden="true" />}
                <span className="task-list-progress" dir="ltr" title={t('taskListTitle')}>
                    {tasks.filter((task) => task.status === 'completed').length}/{tasks.length}
                </span>
            </div>
            <TaskListEditor tasks={tasks} editable={editable} onChange={view?.onChange} />
            {age && <ActivityAge {...age} />}
        </div>
    );
}

/** Streamed text split into words that fade in as they land. A chunk arriving
 *  as one blob reads as a glitch; words settling in a short wave reads as
 *  writing. Whitespace (newlines included) stays raw so `pre-wrap` layout is
 *  untouched. Keys are character offsets and a word's entrance delay is
 *  assigned ONCE (kept in a map): re-renders must not touch a span's props
 *  mid-animation, or React strips the class and the word pops to rest. */
function StreamingText({ text }: { text: string }) {
    const delays = useRef(new Map<number, number>());
    const seenLen = useRef(0);
    const reducedMotion = prefersReducedMotion()
        || (typeof document !== 'undefined' && document.querySelector('[data-motion="reduced"]') !== null);
    const prevLen = Math.min(seenLen.current, text.length);
    seenLen.current = text.length;
    if (reducedMotion) return <>{text}</>;
    let wave = 0;
    let offset = 0;
    const out: ReactNode[] = [];
    for (const part of text.split(/(\s+)/)) {
        const start = offset;
        offset += part.length;
        if (!part) continue;
        const isWord = !/^\s+$/.test(part);
        let delay = delays.current.get(start);
        if (isWord && delay === undefined && start >= prevLen) {
            delay = Math.min(wave++ * 22, 360);
            delays.current.set(start, delay);
        }
        out.push(
            isWord && delay !== undefined ? (
                <span key={start} className="stream-tok" style={{ animationDelay: `${delay}ms` }}>
                    {part}
                </span>
            ) : (
                <span key={start}>{part}</span>
            )
        );
    }
    return <>{out}</>;
}

/** A revealed segment may move out of the timeline when work is compacted. */
function AssistantProse({ children, segmentId, revealed }: { children: ReactNode; segmentId: string; revealed?: Set<string> }) {
    const [fadeIn] = useState(() => Boolean(revealed && !revealed.has(segmentId)));
    useIsoLayoutEffect(() => {
        revealed?.add(segmentId);
    }, [revealed, segmentId]);
    return <div className={fadeIn ? 'assistant-prose fade-in' : 'assistant-prose'}>{children}</div>;
}

/** Render only complete Markdown blocks while the assistant is streaming. */
function TextSegmentRow({
    row,
    streaming,
    renderAssistantMarkdown,
    direction,
    revealed,
    reveal,
}: {
    row: Extract<Row, { kind: 'text' }>;
    streaming: boolean;
    renderAssistantMarkdown?: (text: string) => string;
    direction?: 'ltr' | 'rtl' | 'auto';
    revealed?: Set<string>;
    reveal?: MarkdownRevealState;
}) {
    const { steps } = row;
    const allHtml = steps.every((s) => s.html);
    const hasOpenStep = steps.some((s) => s.endedAt === undefined);
    const isActivelyStreaming = streaming && hasOpenStep;
    const combinedText = useMemo(() => steps.map((s) => s.text).join('\n\n'), [steps]);
    const completed = useMemo(
        () => isActivelyStreaming ? splitCompletedMarkdown(combinedText).completed : combinedText,
        [combinedText, isActivelyStreaming],
    );
    const renderedHtml = useMemo(() => {
        if (allHtml || !renderAssistantMarkdown || !completed) return undefined;
        return renderAssistantMarkdown(completed);
    }, [allHtml, renderAssistantMarkdown, completed]);

    if (allHtml || renderAssistantMarkdown) {
        const html = allHtml ? steps.map(step => step.html).join('') : renderedHtml;
        return html ? <RenderedMarkdown html={html} direction={direction} live={isActivelyStreaming} reveal={reveal} /> : null;
    }
    return (
        <AssistantProse segmentId={row.key} revealed={revealed}>
            <div
                className={`step-text-seg${streaming ? ' streaming' : ''}`}
                dir={direction ?? 'auto'}
                aria-live={streaming ? 'polite' : undefined}
                aria-atomic={streaming ? 'false' : undefined}
            >
                {steps.map((step) =>
                    step.html ? (
                        <RenderedMarkdown key={step.id} html={step.html} streaming={streaming} />
                    ) : (
                        <span key={step.id}>{streaming ? <StreamingText text={step.text} /> : step.text}</span>
                    )
                )}
            </div>
        </AssistantProse>
    );
}







/** The settled decision in full: question, every option (the pick is
 *  highlighted), and the answer/dismissal row. Pure display - shared by the
 *  live card's expandable line and the reload record row. */
export function DecisionResolvedBody({ payload }: { payload: DecisionPayload }) {
    const answer = payload.answer ?? null;
    let answers = answer === null ? [] : [answer];
    if (payload.multiSelect && answer !== null) {
        try {
            const parsed: unknown = JSON.parse(answer);
            if (Array.isArray(parsed) && parsed.every((label) => typeof label === 'string')) answers = parsed;
        } catch { /* preserve legacy plain-text answers */ }
    }
    const customAnswers = answers.filter((label) => !payload.options.some((option) => option.label === label));
    return (
        <section className="decision-card resolved" aria-label={t('decisionAnswered')}>
            <p className="decision-question" dir="auto">{payload.question}</p>

            <div className="decision-options" role="group" aria-label={t('decisionOptionsAria')}>
                {payload.options.map((option) => {
                    const selected = answers.includes(option.label);
                    return (
                        <button
                            key={option.label}
                            type="button"
                            className={`decision-option${selected ? ' selected' : ''}`}
                            disabled
                            aria-pressed={selected}
                        >
                            <span className="decision-option-top">
                                <span className="decision-option-label" dir="auto">{option.label}</span>
                                {option.recommended && (
                                    <span className="decision-option-badge">{t('decisionRecommended')}</span>
                                )}
                                {selected && <Check size={13} className="decision-option-check" />}
                            </span>
                            {option.description && (
                                <span className="decision-option-desc" dir="auto">{option.description}</span>
                            )}
                        </button>
                    );
                })}
            </div>

            {customAnswers.length > 0 && (
                <div className="decision-resolution custom" dir="auto">{customAnswers.join(', ')}</div>
            )}
            {answer === null && (
                <div className="decision-resolution dismissed" dir="auto">{t('decisionDismissed')}</div>
            )}
        </section>
    );
}

/** Compact "Answered" line - what a settled decision collapses into. Click
 *  expands the full card again (the line stays as the toggle). */
function DecisionAnsweredLine({ payload }: { payload: DecisionPayload }) {
    const [open, setOpen] = useState(false);
    return (
        <div className={open ? 'decision-record open' : 'decision-record'}>
            <button
                type="button"
                className={open ? 'decision-collapsed open' : 'decision-collapsed'}
                onClick={() => setOpen((v) => !v)}
                aria-expanded={open}
            >
                <span className="decision-collapsed-icon" aria-hidden="true">
                    {open
                        ? <ChevronDown size={13} />
                        : (getLocale() === 'fa' ? <ChevronLeft size={13} /> : <ChevronRight size={13} />)}
                </span>
                <strong>{payload.answer === null ? t('decisionDismissed') : t('decisionAnswered')}</strong>
            </button>
            {open && <DecisionResolvedBody payload={payload} />}
        </div>
    );
}

/** All of a message's decisions in ask order: the settled ones collapse into
 *  ONE inline pill row (a turn may settle several - side by side, never one
 *  per line), the still-open question renders as its card below. The switch
 *  from card to pill (and to the next question's card) animates in so it
 *  never reads as a clipped jump. */
function DecisionStack({
    decisions,
    onDecide,
}: {
    decisions: DecisionPayload[];
    onDecide?: (decisionId: string, answer?: string, dismissed?: boolean) => void;
}) {
    if (!decisions.length) return null;
    const answered = decisions.filter((d) => d.answered);
    const pending = decisions.filter((d) => !d.answered);
    return (
        <div className="decision-stack">
            {answered.length > 0 && (
                <div className="decision-records">
                    {answered.map((d) => (
                        <DecisionAnsweredLine key={d.decision_id} payload={d} />
                    ))}
                </div>
            )}
            {pending.map((d) => (
                <DecisionCard key={d.decision_id} payload={d} onDecide={onDecide} />
            ))}
        </div>
    );
}

/** Reload path: settled pills rebuilt from the tool steps, inline in one row. */
function DecisionRecords({ steps }: { steps: Step[] }) {
    return (
        <div className="decision-records">
            {steps.map((st) => (
                <DecisionAnsweredLine key={st.id} payload={decisionPayloadFromStep(st)} />
            ))}
        </div>
    );
}

/** Interactive decision card for the `ask_user_question` tool: the model asks
 *  one question, the user picks an option (the model's pick carries a
 *  "recommended" badge) or answers free-text via the always-available Other
 *  row. Once answered it collapses into the "Answered" line - the card is
 *  never a tool pill (see buildRows). */
function DecisionCard({
    payload,
    onDecide,
}: {
    payload: DecisionPayload;
    onDecide?: (decisionId: string, answer?: string, dismissed?: boolean) => void;
}) {
    const openAgent = useContext(AgentNavigation);
    const answered = !!payload.answered;
    const batch = payload.batch && payload.batch.length > 1 ? payload.batch : null;
    const [stepIdx, setStepIdx] = useState(0);
    const [batchSelected, setBatchSelected] = useState<Record<string, string[]>>({});
    const [batchCustom, setBatchCustom] = useState<Record<string, string>>({});
    const [otherOpen, setOtherOpen] = useState(false);
    const [otherText, setOtherText] = useState('');
    const [selectedLabels, setSelectedLabels] = useState<string[]>([]);
    const [submitting, setSubmitting] = useState(false);

    useEffect(() => {
        if (answered) {
            setSubmitting(false);
            setOtherOpen(false);
        }
    }, [answered]);

    useEffect(() => {
        setStepIdx(0);
        setBatchSelected({});
        setBatchCustom({});
        setOtherOpen(false);
        setOtherText('');
        setSelectedLabels([]);
        setSubmitting(false);
    }, [payload.decision_id]);

    if (answered) return <DecisionAnsweredLine payload={payload} />;

    const settle = (answer?: string, dismissed?: boolean) => {
        if (answered || submitting) return;
        setSubmitting(true);
        onDecide?.(payload.decision_id, answer, dismissed);
    };

    if (batch) {
        const current = batch[Math.min(stepIdx, batch.length - 1)];
        const currentSelected = batchSelected[current.id] ?? [];
        const currentCustom = batchCustom[current.id] ?? '';
        const title = current.header || payload.header || t('decisionHead');
        const hasAnyAnswer = batch.some((q) => (batchSelected[q.id]?.length ?? 0) > 0 || Boolean((batchCustom[q.id] ?? '').trim()));

        const stripRec = (raw: string, explicit?: boolean) => {
            const match = /\s*\(Recommended\)\s*$/i.test(raw);
            return {
                label: match ? raw.replace(/\s*\(Recommended\)\s*$/i, '').trim() : raw,
                recommended: Boolean(explicit || match),
            };
        };

        const toggleBatchOption = (qId: string, label: string, multi: boolean) => {
            setBatchSelected((prev) => {
                const existing = prev[qId] ?? [];
                if (multi) {
                    const next = existing.includes(label)
                        ? existing.filter((v) => v !== label)
                        : [...existing, label];
                    return { ...prev, [qId]: next };
                }
                return { ...prev, [qId]: [label] };
            });
            if (!multi) {
                setOtherOpen(false);
                if (stepIdx < batch.length - 1) {
                    setStepIdx((i) => Math.min(batch.length - 1, i + 1));
                }
            }
        };

        const submitBatch = () => {
            if (!hasAnyAnswer || submitting) return;
            const out: Record<string, string[]> = {};
            for (const q of batch) {
                const picks = [...(batchSelected[q.id] ?? [])];
                const extra = (batchCustom[q.id] ?? '').trim();
                if (extra) {
                    if (q.multiSelect) picks.push(extra);
                    else out[q.id] = [extra];
                }
                if (!out[q.id]) out[q.id] = picks;
            }
            settle(JSON.stringify({ __batchAnswers: out }));
        };

        return (
            <section className="decision-card pending" aria-label={title}>
                {payload.source && <div className="approval-source"><Bot size={12} /><strong dir="auto">{payload.source.profile}</strong><span dir="auto" title={payload.source.description}>{payload.source.description}</span>{openAgent && <button type="button" onClick={event => openAgent(payload.source!.parentCallId, event.currentTarget)}>{t('agentObserve')}</button>}</div>}
                <div className="decision-head">
                    <span className="decision-state-icon">
                        <HelpCircle size={14} />
                    </span>
                    <strong>{title}</strong>
                    <span className="decision-batch-progress" dir="ltr">{stepIdx + 1} / {batch.length}</span>
                    <button
                        type="button"
                        className="icon-btn decision-dismiss"
                        onClick={() => settle(undefined, true)}
                        disabled={submitting}
                        aria-label={t('decisionDismiss')}
                        title={t('decisionDismiss')}
                    >
                        <X size={12} />
                    </button>
                </div>

                <div className="decision-batch-tabs" role="tablist">
                    {batch.map((q, idx) => {
                        const done = (batchSelected[q.id]?.length ?? 0) > 0 || Boolean((batchCustom[q.id] ?? '').trim());
                        return (
                            <button
                                key={q.id}
                                type="button"
                                role="tab"
                                aria-selected={idx === stepIdx}
                                className={`decision-batch-tab${idx === stepIdx ? ' is-active' : ''}${done ? ' is-answered' : ''}`}
                                onClick={() => {
                                    setStepIdx(idx);
                                    setOtherOpen(Boolean((batchCustom[q.id] ?? '').trim()));
                                }}
                            >
                                <span>{q.header || `${idx + 1}`}</span>
                                {done && <Check size={11} aria-hidden="true" />}
                            </button>
                        );
                    })}
                </div>

                <p className="decision-question" dir="auto">{current.question}</p>

                {current.options.length > 0 && (
                    <div className="decision-options" role="group" aria-label={t('decisionOptionsAria')}>
                        {current.options.map((option) => {
                            const selected = currentSelected.includes(option.label);
                            const { label: cleanLabel, recommended } = stripRec(option.label, option.recommended);
                            return (
                                <button
                                    key={option.label}
                                    type="button"
                                    className={`decision-option${selected ? ' selected' : ''}`}
                                    aria-pressed={selected}
                                    onClick={() => toggleBatchOption(current.id, option.label, Boolean(current.multiSelect))}
                                    disabled={submitting}
                                >
                                    <span className="decision-option-top">
                                        <span className="decision-option-label" dir="auto">{cleanLabel}</span>
                                        {recommended && (
                                            <span className="decision-option-badge">{t('decisionRecommended')}</span>
                                        )}
                                        {selected && <Check size={13} className="decision-option-check" aria-hidden="true" />}
                                    </span>
                                    {option.description && (
                                        <span className="decision-option-desc" dir="auto">{option.description}</span>
                                    )}
                                </button>
                            );
                        })}
                    </div>
                )}

                {otherOpen ? (
                    <div className="decision-other-box">
                        <textarea
                            dir="auto"
                            rows={2}
                            autoFocus
                            placeholder={t('decisionOtherPlaceholder')}
                            value={currentCustom}
                            onChange={(e) => setBatchCustom((prev) => ({ ...prev, [current.id]: e.target.value }))}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.shiftKey) {
                                    e.preventDefault();
                                    if (stepIdx < batch.length - 1) {
                                        setStepIdx((i) => i + 1);
                                        setOtherOpen(false);
                                    } else {
                                        submitBatch();
                                    }
                                }
                            }}
                        />
                        <div className="decision-other-actions">
                            <button
                                type="button"
                                className="icon-btn"
                                onClick={() => setOtherOpen(false)}
                                aria-label={t('decisionDismiss')}
                            >
                                <X size={12} />
                            </button>
                            <button
                                type="button"
                                className="apply-btn"
                                disabled={!hasAnyAnswer || submitting}
                                onClick={submitBatch}
                            >
                                {submitting ? <span className="step-status spinner" /> : <Check size={13} />}
                                <span>{t('decisionSend')}</span>
                            </button>
                        </div>
                    </div>
                ) : (
                    <div className="decision-batch-foot">
                        {current.allowCustomAnswer !== false && (
                            <button
                                type="button"
                                className="decision-other-btn"
                                onClick={() => setOtherOpen(true)}
                                disabled={submitting}
                            >
                                <PencilLine size={12} />
                                <span>{t('decisionOther')}</span>
                            </button>
                        )}
                        <button
                            type="button"
                            className="apply-btn decision-batch-send"
                            disabled={!hasAnyAnswer || submitting}
                            onClick={submitBatch}
                        >
                            {submitting ? <span className="step-status spinner" /> : <Check size={13} />}
                            <span>{t('decisionSend')}</span>
                        </button>
                    </div>
                )}
            </section>
        );
    }

    const title = payload.header || t('decisionHead');
    const validSelection = (count: number) => count >= (payload.minItems ?? 1) && count <= (payload.maxItems ?? 100);
    const submitCustom = () => {
        if (!otherText.trim() || (payload.multiSelect && !validSelection(selectedLabels.length + 1))) return;
        settle(payload.multiSelect ? JSON.stringify([...selectedLabels, otherText.trim()]) : otherText.trim());
    };

    return (
        <section className="decision-card pending" aria-label={title}>
            {payload.source && <div className="approval-source"><Bot size={12} /><strong dir="auto">{payload.source.profile}</strong><span dir="auto" title={payload.source.description}>{payload.source.description}</span>{openAgent && <button type="button" onClick={event => openAgent(payload.source!.parentCallId, event.currentTarget)}>{t('agentObserve')}</button>}</div>}
            <div className="decision-head">
                <span className="decision-state-icon">
                    <HelpCircle size={14} />
                </span>
                <strong>{title}</strong>
                <button
                    type="button"
                    className="icon-btn decision-dismiss"
                    onClick={() => settle(undefined, true)}
                    disabled={submitting}
                    aria-label={t('decisionDismiss')}
                    title={t('decisionDismiss')}
                >
                    <X size={12} />
                </button>
            </div>

            <p className="decision-question" dir="auto">{payload.question}</p>

            <div className="decision-options" role="group" aria-label={t('decisionOptionsAria')}>
                {payload.options.map((option) => (
                    <button
                        key={option.label}
                        type="button"
                        className={`decision-option${selectedLabels.includes(option.label) ? ' selected' : ''}`}
                        aria-pressed={payload.multiSelect ? selectedLabels.includes(option.label) : undefined}
                        onClick={() => payload.multiSelect ? setSelectedLabels((labels) => labels.includes(option.label) ? labels.filter((label) => label !== option.label) : [...labels, option.label]) : settle(option.label)}
                        disabled={submitting}
                    >
                        <span className="decision-option-top">
                            <span className="decision-option-label" dir="auto">{option.label}</span>
                            {payload.multiSelect && selectedLabels.includes(option.label) && <Check size={13} />}
                            {option.recommended && (
                                <span className="decision-option-badge">{t('decisionRecommended')}</span>
                            )}
                        </span>
                        {option.description && (
                            <span className="decision-option-desc" dir="auto">{option.description}</span>
                        )}
                    </button>
                ))}
            </div>

            {payload.multiSelect && <button type="button" className="apply-btn" disabled={!validSelection(selectedLabels.length) || submitting} onClick={() => { if (validSelection(selectedLabels.length)) settle(JSON.stringify(selectedLabels)); }}><Check size={13} /><span>{t('decisionSend')}</span></button>}
            {otherOpen ? (
                <div className="decision-other-box">
                    <textarea
                        dir="auto"
                        rows={2}
                        placeholder={t('decisionOtherPlaceholder')}
                        value={otherText}
                        onChange={(e) => setOtherText(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey) {
                                e.preventDefault();
                                submitCustom();
                            }
                        }}
                    />
                    <div className="decision-other-actions">
                        <button type="button" className="icon-btn" onClick={() => setOtherOpen(false)} aria-label={t('decisionDismiss')}>
                            <X size={12} />
                        </button>
                        <button
                            type="button"
                            className="apply-btn"
                            onClick={submitCustom}
                            disabled={!otherText.trim() || submitting || (payload.multiSelect && !validSelection(selectedLabels.length + 1))}
                        >
                            {submitting ? <span className="step-status spinner" /> : <Check size={13} />}
                            <span>{t('decisionSend')}</span>
                        </button>
                    </div>
                </div>
            ) : payload.allowCustomAnswer !== false ? (
                <button type="button" className="decision-other-btn" onClick={() => setOtherOpen(true)} disabled={submitting}>
                    <PencilLine size={12} />
                    <span>{t('decisionOther')}</span>
                </button>
            ) : null}
        </section>
    );
}

function MessageItemImpl({ activityOnly = false, activityFilter = 'all', activitySearch = '', observation = false, reviewSha, reviewTurnNumber, reviewFiles, message, onApprovalDecision, onDecisionResponse, onSecretRequestAnswer, onEditMessage, onForkMessage, forkLabel, onRestoreCheckpoint, editDisabledTitle, restoreDisabledTitle, onReviewChanges, onOpenDiff, onBackgroundTerminal, onKillBackground, userIndex, busy, conn, taskList, activeChildCalls, dir = 'ltr', transcriptPrefs, animateReveal = false, leading, trailing, delegation, managedWork, renderAssistantMarkdown, textDirection }: MessageItemProps) {
    const { role, status, text, steps, tone, attachments } = message;
    const revealedProse = useRef(new Set<string>());
    const markdownReveals = useRef(new Map<string, MarkdownRevealState>());
    const wasStreaming = useRef(false);
    useIsoLayoutEffect(() => {
        if (status === 'streaming') wasStreaming.current = true;
    }, [status]);
    const transcriptLinks = useContext(TranscriptLinks);
    const streamingSplit = useMemo(
        () => (role === 'assistant' && status === 'streaming' && text && renderAssistantMarkdown
            ? splitCompletedMarkdown(text)
            : null),
        [role, status, text, renderAssistantMarkdown],
    );
    const renderedHtml = useMemo(() => {
        if (message.renderedHtml) return message.renderedHtml;
        if (role !== 'assistant' || !text || !renderAssistantMarkdown) return undefined;
        if (status === 'done') return renderAssistantMarkdown(text);
        if (status === 'streaming' && streamingSplit?.completed) {
            return renderAssistantMarkdown(streamingSplit.completed);
        }
        return undefined;
    }, [message.renderedHtml, role, status, text, renderAssistantMarkdown, streamingSplit]);
    const approvalPending = message.awaitingApproval || (!!message.approval && !message.approval.resolution);
    const approvalResolved = !!message.approval?.resolution;
    const { copy, status: copyStatus } = useTranscriptCopy();
    const copied = copyStatus === 'copied';
    const metadata = copyStatus === 'failed' ? t('oauthCopyFailed')
        : copied ? t('copiedMsg') : message.createdAt > 0 ? formatMessageTimestamp(message.createdAt) : '';
    const timestamp = message.createdAt > 0 ? formatFullTimestamp(message.createdAt) : undefined;

    const bubbleClass = ['msg', role, tone ?? '', status === 'error' ? 'error' : '', conn ? `conn-${conn}` : '', message.steered ? 'steered' : '']
        .filter(Boolean)
        .join(' ');

    const isSystem = role === 'system';
    const readOnly = activityOnly || observation;
    const revealed = !readOnly && role === 'assistant' ? revealedProse.current : undefined;
    const revealMarkdown = (key: string): MarkdownRevealState | undefined => {
        if (readOnly || role !== 'assistant' || (!animateReveal && status !== 'streaming' && !wasStreaming.current)) return;
        // Completing a streamed turn moves prose out of its activity group.
        // Render the final Markdown immediately instead of replaying its reveal.
        if (status === 'done' && wasStreaming.current) return;
        let state = markdownReveals.current.get(key);
        if (!state) {
            state = { starts: [], elements: new WeakSet() };
            markdownReveals.current.set(key, state);
        }
        return state;
    };
    const options = transcriptOptions(transcriptPrefs);
    const displayPrefs = readOnly ? transcriptPrefs : conversationPrefs(transcriptPrefs);

    const rows = useMemo(() => {
        if (activityOnly) return activityRows(steps, !!message.decisions?.length, activityFilter, activitySearch);
        const timeline = buildRows(steps, !!message.decisions?.length, !observation);
        const trailing = timeline.find(row => row.kind === 'text' && row.steps.some(step => step.final)) ?? timeline.at(-1);
        // Keep progress visible throughout the turn; fold it into Activity
        // only once the completed answer is available.
        if (observation || status !== 'done' || !options.compactCompleted) return timeline;
        return timeline.filter(row => row.kind !== 'text' || row === trailing);
    }, [steps, message.decisions, activityOnly, activityFilter, activitySearch, observation, status, options.compactCompleted]);
    const [activityNow, setActivityNow] = useState(Date.now);
    useEffect(() => {
        if (!readOnly) return;
        const timer = window.setInterval(() => setActivityNow(Date.now()), 30_000);
        return () => window.clearInterval(timer);
    }, [readOnly]);

    // Text segments vs. action pills: with pills present, text interleaves
    // INSIDE the timeline (chronological); without, text segments ARE the
    // message body and render in the normal content slot.
    const hasPills = activityOnly ? rows.length > 0 : rows.some((r) => r.kind !== 'text');
    const textRows = rows.filter((r): r is Extract<Row, { kind: 'text' }> => r.kind === 'text');

    const lastRow = rows[rows.length - 1];
    const awaitingSecret = Boolean(message.secretRequest && (!message.secretRequest.status || message.secretRequest.status === 'pending'));
    const awaitingAnswer = !!message.decisions?.some((decision) => !decision.answered) || awaitingSecret;
    // Keep the live status mounted across reasoning, tool calls, and prose.
    const turnActive = status === 'streaming' && !approvalPending && !awaitingAnswer;

    const showFooter = !readOnly && role === 'assistant' && status === 'done' && !!(renderedHtml || text);
    // User bubbles carry their own footer from the moment they appear.
    const showUserFooter = role === 'user' && status === 'done';
    const hasEditAction = showUserFooter && userIndex !== undefined && !!onEditMessage;
    const editDisabled = Boolean(busy);
    const hasStandaloneRestoreAction = showUserFooter && userIndex !== undefined && !onEditMessage && !!onRestoreCheckpoint;
    const restoreDisabled = Boolean(busy || !message.cp);

    const [rewindMenuOpen, setRewindMenuOpen] = useState(false);
    const [rewindMenuStyle, setRewindMenuStyle] = useState<{ left: number; top: number; maxWidth: number } | null>(null);
    const rewindBtnRef = useRef<HTMLButtonElement>(null);
    const rewindMenuRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!rewindMenuOpen) return;
        if (editDisabled) {
            setRewindMenuOpen(false);
            return;
        }
        const updatePos = () => {
            const btn = rewindBtnRef.current;
            if (!btn) return;
            const rect = btn.getBoundingClientRect();
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const pad = 8;
            const maxWidth = Math.min(360, Math.max(220, vw - pad * 2));
            const measuredWidth = Math.min(maxWidth, rewindMenuRef.current?.offsetWidth || 308);
            const estimatedHeight = rewindMenuRef.current?.offsetHeight || 86;
            const isRtl = document.documentElement.dir === 'rtl' || dir === 'rtl';
            const preferredLeft = isRtl ? rect.left : rect.right - measuredWidth;
            const left = Math.max(pad, Math.min(vw - measuredWidth - pad, preferredLeft));
            const fitsAbove = rect.top - estimatedHeight - 6 >= pad;
            const top = fitsAbove
                ? Math.max(pad, rect.top - estimatedHeight - 6)
                : Math.min(vh - estimatedHeight - pad, rect.bottom + 6);
            setRewindMenuStyle({ left, top, maxWidth });
        };
        updatePos();
        const raf = window.requestAnimationFrame(updatePos);
        const onDocMouseDown = (ev: MouseEvent) => {
            const target = ev.target as Node;
            if (rewindBtnRef.current?.contains(target) || rewindMenuRef.current?.contains(target)) return;
            setRewindMenuOpen(false);
        };
        const onDocKeyDown = (ev: KeyboardEvent) => {
            if (ev.key === 'Escape') {
                ev.preventDefault();
                setRewindMenuOpen(false);
                rewindBtnRef.current?.focus();
            }
        };
        const onScrollOrResize = () => updatePos();
        document.addEventListener('mousedown', onDocMouseDown);
        document.addEventListener('keydown', onDocKeyDown);
        window.addEventListener('resize', onScrollOrResize);
        window.addEventListener('scroll', onScrollOrResize, true);
        return () => {
            window.cancelAnimationFrame(raf);
            document.removeEventListener('mousedown', onDocMouseDown);
            document.removeEventListener('keydown', onDocKeyDown);
            window.removeEventListener('resize', onScrollOrResize);
            window.removeEventListener('scroll', onScrollOrResize, true);
        };
    }, [rewindMenuOpen, editDisabled, dir]);

    if (readOnly && isSystem) return null;

    if (isSystem && tone === 'divider') {
        return status === 'streaming'
            ? <CompactionDivider active text={text} />
            : <StateTransitionDivider text={text} action={leading} />;
    }

    if (isSystem && (message.approval || message.decisions?.length)) {
        // The card IS the surface. A decision-only row drops the system-bubble
        // box - dashed border + padding around the card reads as a big empty
        // frame.
        const bare = !!message.decisions?.length && !message.approval;
        return (
            <article className={bare ? 'decision-holder' : bubbleClass} dir="auto">
                {message.approval && <ApprovalCard payload={message.approval} onDecide={onApprovalDecision} />}
                {!readOnly && <DecisionStack decisions={message.decisions ?? []} onDecide={onDecisionResponse} />}

            {!readOnly && message.secretRequest && (
                <SecretRequestCard payload={message.secretRequest} onAnswer={onSecretRequestAnswer} />
            )}
            </article>
        );
    }

    const collapseSteps = options.compactCompleted && !readOnly && role === 'assistant' && status === 'done' && !approvalPending && !awaitingAnswer;
    const delegationRows = !readOnly && delegation ? separateDelegation(rows, delegation.callIds) : undefined;
    const workRows = delegationRows ? [...delegationRows.before, ...delegationRows.after] : rows;
    const getManagedWork = (call: Step) => managedWork?.get(call.callId ?? call.id);
    const completedWorkRows = collapseSteps ? workRows.flatMap((row): Row[] => {
        if (row.kind === 'tool' || row.kind === 'toolGroup') {
            return rowCalls(row).filter(({ call }) => getManagedWork(call) === undefined).map(call => ({ ...call, kind: 'tool' }));
        }
        return row.kind === 'thinking' || (row.kind === 'taskList' && !parseTaskListStep(row.step.text)) ? [row] : [];
    }) : [];
    const finalTextRows = collapseSteps ? textRows : [];
    const streamingContent = status === 'streaming' && role === 'assistant' && !approvalPending && !approvalResolved;

    const renderRow = (row: Row): ReactNode => {
        const timestamp = rowStep(row)?.startedAt ?? message.createdAt;
        const age = readOnly && options.timestamps ? { timestamp, now: activityNow } : undefined;
        const managed = !readOnly && row.kind === 'tool' ? getManagedWork(row.call) : undefined;
        const content = managed ?? (row.kind === 'toolGroup' ? (
            <ToolGroupRow key={row.key} row={row} onOpenDiff={onOpenDiff} prefs={displayPrefs} age={age} activityNow={readOnly && options.timestamps ? activityNow : undefined} />
        ) : row.kind === 'text' ? (
            <TextSegmentRow
                key={row.key}
                row={row}
                streaming={streamingContent && !observation}
                renderAssistantMarkdown={renderAssistantMarkdown}
                direction={textDirection}
                revealed={revealed}
                reveal={revealMarkdown(row.key)}
            />
        ) : row.kind === 'taskList' ? (
            <TaskListRow key={row.key} row={row} view={readOnly && taskList ? { ...taskList, editable: false } : taskList} streaming={streamingContent} prefs={displayPrefs} age={age} />
        ) : row.kind === 'decision' ? (
            <DecisionRecords key={row.key} steps={row.steps} />
        ) : row.kind === 'secretRequest' ? (
            <SecretRequestRecords key={row.key} steps={row.steps} />
        ) : row.kind === 'compacted' ? (
            <CompactionDivider key={row.key} />
        ) : (
            <ActivityRow key={row.key} row={row} running={status === 'streaming' && !approvalPending} isLast={row === lastRow} onOpenDiff={onOpenDiff} onBackgroundTerminal={readOnly ? undefined : onBackgroundTerminal} onKillBackground={readOnly ? undefined : onKillBackground} prefs={displayPrefs} age={age} renderAssistantMarkdown={renderAssistantMarkdown} readOnly={readOnly} />
        ));
        if (!readOnly) return <div className="conversation-entry" key={row.key}>{content}</div>;
        return <div className="activity-entry" key={row.key}>{content}{(row.kind === 'decision' || row.kind === 'secretRequest' || row.kind === 'compacted') && age && <ActivityAge {...age} />}</div>;
    };
    const displayRows: ConversationRow[] = readOnly ? rows : delegationRows && delegation
        ? [
            ...conversationRows(delegationRows.before, options, activeChildCalls, managedWork),
            { kind: 'delegation', key: 'delegation', content: delegation.content },
            ...conversationRows(delegationRows.after, options, activeChildCalls, managedWork),
        ]
        : conversationRows(rows, options, activeChildCalls, managedWork);

    const userFooterNode = showUserFooter && (
        <div className="msg-footer is-outside">
            <button
                type="button"
                className="icon-btn"
                onClick={() => void copy(text)}
                aria-label={t('copyMsg')}
                title={t('copyMsg')}
            >
                {copied ? <Check size={13} /> : <Copy size={13} />}
            </button>
            {hasStandaloneRestoreAction && (
                <button
                    type="button"
                    className={`icon-btn${restoreDisabled ? ' is-disabled' : ''}`}
                    disabled={restoreDisabled}
                    onClick={() => { if (!restoreDisabled && message.cp) onRestoreCheckpoint?.(userIndex!, message.cp); }}
                    aria-label={t('restoreCheckpoint')}
                    title={restoreDisabled ? (restoreDisabledTitle ?? t('restoreCheckpointHint')) : t('restoreCheckpointHint')}
                >
                    <RotateCcw size={13} />
                </button>
            )}
            {hasEditAction && (
                <>
                    <button
                        ref={rewindBtnRef}
                        type="button"
                        className={`icon-btn${editDisabled ? ' is-disabled' : ''}${rewindMenuOpen ? ' is-open' : ''}`}
                        disabled={editDisabled}
                        aria-haspopup="menu"
                        aria-expanded={rewindMenuOpen}
                        onClick={() => { if (!editDisabled) setRewindMenuOpen((open) => !open); }}
                        aria-label={t('editMsg')}
                        title={editDisabled ? (editDisabledTitle ?? t('editRewindHint')) : t('editRewindHint')}
                    >
                        <PencilLine size={13} />
                    </button>
                    {rewindMenuOpen && rewindMenuStyle && typeof document !== 'undefined' && createPortal(
                        <div
                            ref={rewindMenuRef}
                            className="msg-rewind-menu"
                            role="menu"
                            aria-label={t('editRewindMenuAria')}
                            style={{
                                left: `${rewindMenuStyle.left}px`,
                                top: `${rewindMenuStyle.top}px`,
                                maxWidth: `${rewindMenuStyle.maxWidth}px`,
                            }}
                        >
                            <div className={`msg-rewind-option-row${restoreDisabled ? ' is-disabled' : ''}`}>
                                <button
                                    type="button"
                                    role="menuitem"
                                    className={`msg-rewind-option${restoreDisabled ? ' is-disabled' : ''}`}
                                    disabled={restoreDisabled}
                                    onClick={() => {
                                        if (restoreDisabled) return;
                                        setRewindMenuOpen(false);
                                        onEditMessage?.(userIndex ?? -1, text, true);
                                    }}
                                >
                                    <RotateCcw size={14} aria-hidden="true" />
                                    <span className="msg-rewind-option-label">{t('editRewindRestoreFiles')}</span>
                                </button>
                                <InfoTip
                                    label={t('editRewindRestoreFiles')}
                                    text={restoreDisabled && restoreDisabledTitle ? restoreDisabledTitle : t('editRewindRestoreFilesDesc')}
                                />
                            </div>
                            <div className="msg-rewind-option-row">
                                <button
                                    type="button"
                                    role="menuitem"
                                    className="msg-rewind-option"
                                    onClick={() => {
                                        setRewindMenuOpen(false);
                                        onEditMessage?.(userIndex ?? -1, text, false);
                                    }}
                                >
                                    <PencilLine size={14} aria-hidden="true" />
                                    <span className="msg-rewind-option-label">{t('editRewindKeepFiles')}</span>
                                </button>
                                <InfoTip
                                    label={t('editRewindKeepFiles')}
                                    text={t('editRewindKeepFilesDesc')}
                                />
                            </div>
                        </div>,
                        rewindBtnRef.current?.closest('.desktop-app, .app') ?? document.body,
                    )}
                </>
            )}
            <span className="msg-meta" aria-live="polite" title={timestamp}>{metadata}</span>
        </div>
    );

    const innerBody = (
        <>
            {leading}
            {collapseSteps && rows.some((row) => row.kind === 'compacted') && <CompactionDivider />}
            {collapseSteps && rows.filter((row) => row.kind === 'decision').map((row) => row.kind === 'decision' && <DecisionRecords key={row.key} steps={row.steps} />)}
            {collapseSteps && rows.filter((row) => row.kind === 'secretRequest').map((row) => row.kind === 'secretRequest' && <SecretRequestRecords key={row.key} steps={row.steps} />)}
            {collapseSteps && rows.filter(row => row.kind === 'taskList' && parseTaskListStep(row.step.text)).map(renderRow)}
            {completedWorkRows.length > 0 && <CompactSteps
                steps={completedWorkRows.flatMap(row => row.kind === 'thinking' || row.kind === 'taskList' ? [row.step] : rowCalls(row).map(call => call.call))}
                failed={toolCallFailed} createdAt={message.createdAt} completedAt={message.completedAt} activeChildCalls={activeChildCalls} renderMarkdown={renderAssistantMarkdown}
                renderToolStep={(step) => renderRow({ key: step.id, kind: 'tool', call: step })}
            >{completedWorkRows.flatMap(row => rowCalls(row).filter(({ call }) => call.background)
                .map(call => renderRow({ ...call, kind: 'tool' })))}</CompactSteps>}
            {collapseSteps && delegation?.content}
            {collapseSteps && managedWork && workRows.flatMap(row => rowCalls(row)
                .filter(({ call }) => getManagedWork(call)).map(call => renderRow({ ...call, kind: 'tool' })))}
            {!isSystem && hasPills && !collapseSteps && displayRows.length > 0 && (
                <div className="steps" aria-label={t('stepsAria')}>
                    {displayRows.map((row, index) => row.kind === 'workGroup'
                        ? <ConversationWorkGroup key={row.key} group={row} renderRow={renderRow} prefs={displayPrefs} onOpenDiff={onOpenDiff} onBackgroundTerminal={onBackgroundTerminal} activeChildCalls={activeChildCalls} streaming={status === 'streaming' && !approvalPending} isLatestGroup={index === displayRows.length - 1} renderAssistantMarkdown={renderAssistantMarkdown} />
                        : row.kind === 'delegation' ? <div key={row.key}>{row.content}</div> : renderRow(row))}
                </div>
            )}

            {role === 'user' && message.steered && (
                <div className="msg-steered-badge" title={t('steeredBadge')}>
                    <CornerDownRight size={11} aria-hidden="true" className="rtl-flip" />
                    <span>{t('steeredBadge')}</span>
                </div>
            )}

            {role === 'user' && attachments && attachments.length > 0 && (
                <div className="message-attachments xratu-chat-attachments" aria-label={t('attachmentsLabel')}>
                    {attachments.map((attachment, index) => {
                        const safePreview = typeof attachment.previewDataUrl === 'string'
                            && /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|bmp);base64,/i.test(attachment.previewDataUrl)
                            ? attachment.previewDataUrl
                            : undefined;
                        if (safePreview) {
                            return (
                                <a
                                    key={`${attachment.name}-${index}`}
                                    href={safePreview}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="message-attachment-image xratu-chat-photo"
                                    title={attachment.name}
                                    onClick={(ev) => {
                                        ev.preventDefault();
                                        const dialog = document.createElement('dialog');
                                        dialog.className = 'xratu-native-lightbox';
                                        const img = document.createElement('img');
                                        img.src = safePreview;
                                        img.alt = attachment.name;
                                        dialog.append(img);
                                        dialog.addEventListener('click', () => dialog.close());
                                        dialog.addEventListener('close', () => dialog.remove());
                                        document.body.append(dialog);
                                        dialog.showModal();
                                    }}
                                >
                                    <img src={safePreview} alt={attachment.name} loading="lazy" />
                                </a>
                            );
                        }
                        const fileTarget = (attachment as { path?: string }).path ?? attachment.name;
                        const canOpen = Boolean(transcriptLinks.onOpenFile && fileTarget);
                        return canOpen ? (
                            <button
                                type="button"
                                className="message-attachment-file xratu-chat-file-link"
                                key={`${attachment.name}-${index}`}
                                title={fileTarget}
                                onClick={() => transcriptLinks.onOpenFile?.(fileTarget)}
                            >
                                <Paperclip size={12} aria-hidden="true" />
                                <span dir="ltr">{fileTarget}</span>
                            </button>
                        ) : (
                            <span className="message-attachment-file xratu-chat-file-link is-static" key={`${attachment.name}-${index}`} title={fileTarget}>
                                <Paperclip size={12} aria-hidden="true" />
                                <span dir="ltr">{fileTarget}</span>
                            </span>
                        );
                    })}
                </div>
            )}

            {activityOnly ? null : finalTextRows.length > 0 ? (
                <>
                    {finalTextRows.map((row) => (
                        <TextSegmentRow
                            key={row.key}
                            row={row}
                            streaming={false}
                            renderAssistantMarkdown={renderAssistantMarkdown}
                            direction={textDirection}
                            revealed={revealed}
                            reveal={revealMarkdown(row.key)}
                        />
                    ))}
                </>
            ) : textRows.length > 0 ? (
                hasPills ? null : (
                    <>
                        {textRows.map((r) => (
                            <TextSegmentRow
                                key={r.key}
                                row={r}
                                streaming={streamingContent}
                                renderAssistantMarkdown={renderAssistantMarkdown}
                                direction={textDirection}
                                revealed={revealed}
                                reveal={revealMarkdown(r.key)}
                            />
                        ))}
                    </>
                )
            ) : steps.some(step => step.kind === 'text') ? null : renderedHtml || (streamingContent && streamingSplit?.pending) ? (
                renderedHtml && <RenderedMarkdown html={renderedHtml} direction={textDirection} live={streamingContent} reveal={revealMarkdown('')} />
            ) : text ? (
                role === 'assistant' ? (
                    <AssistantProse segmentId="" revealed={revealed}>
                        <MessageText direction={textDirection} streaming={streamingContent}>
                            {streamingContent ? <StreamingText text={text} /> : text}
                        </MessageText>
                    </AssistantProse>
                ) : <MessageText direction={textDirection}>{text}</MessageText>
            ) : null}

            {message.errorText && (
                <div className="msg-error-text" role="alert">
                    <TriangleAlert size={12} />
                    <span dir="auto">{message.errorText}</span>
                </div>
            )}

            {!readOnly && message.approval && (
                <ApprovalCard
                    payload={message.approval}
                    onDecide={onApprovalDecision}
                    allowSessionApproval={message.approval.allowSessionApproval ?? true}
                    allowProjectApproval={message.approval.allowProjectApproval ?? false}
                    projectApprovalLabel={message.approval.projectApprovalLabel}
                    allowDenyFeedback={message.approval.allowDenyFeedback ?? false}
                    denyPlaceholder={message.approval.denyPlaceholder}
                />
            )}

            {!readOnly && <DecisionStack decisions={message.decisions ?? []} onDecide={onDecisionResponse} />}

            {!readOnly && message.secretRequest && (
                <SecretRequestCard payload={message.secretRequest} onAnswer={onSecretRequestAnswer} />
            )}

            {!readOnly && trailing}

            {approvalPending && (
                <div className="approval-waiting-row" aria-live="polite">
                    <span className="approval-waiting-dot" aria-hidden="true" />
                    <span>{t('approvalWaitingAi')}</span>
                </div>
            )}

            {!activityOnly && role === 'assistant' && turnActive && !message.compacting && (
                message.retryStatus ? (
                    <RetryCountdown key={`${message.retryStatus.attempt}:${message.retryStatus.nextRetryInMs}`} retryStatus={message.retryStatus} />
                ) : (() => {
                    const activeThinking = lastRow?.kind === 'thinking' && lastRow.step.endedAt === undefined;
                    return (
                        <div className="working-row" dir={dir}>
                            <span className="thought-icon-slot" aria-hidden="true">
                                {message.waitingForWork ? (
                                    <Clock3 size={13} />
                                ) : activeThinking ? (
                                    <Brain size={13} className="working-brain-icon" />
                                ) : (
                                    <span className="step-status spinner" />
                                )}
                            </span>
                            <span className={message.waitingForWork ? undefined : 'live-shine'}>
                                {t(message.waitingForWork ? 'txWaitingForWork' : activeThinking ? 'thinkingActive' : 'working')}
                            </span>
                        </div>
                    );
                })()
            )}

            {!readOnly && role === 'assistant' && status === 'done' && !busy && reviewSha && <CompletedOutcome sha={reviewSha} files={reviewFiles} onReview={onReviewChanges ? (sha, path) => onReviewChanges(sha, path, reviewTurnNumber) : undefined} />}
        </>
    );

    return (
        <article
            className={`${bubbleClass}${approvalPending ? ' approval-paused' : ''}`}
            dir="auto"
            aria-busy={turnActive}
        >
            {role === 'user' ? (
                <>
                    <div className="msg-user-bubble">{innerBody}</div>
                    {userFooterNode}
                </>
            ) : (
                <>
                    {innerBody}
                    {showFooter && (
                        <div className="msg-footer is-outside">
                            <button
                                type="button"
                                className="icon-btn"
                                onClick={() => void copy(text)}
                                aria-label={t('copyMsg')}
                                title={t('copyMsg')}
                            >
                                {copied ? <Check size={13} /> : <Copy size={13} />}
                            </button>
                            {!busy && onForkMessage && (
                                <button
                                    type="button"
                                    className="icon-btn"
                                    onClick={() => onForkMessage(message.id)}
                                    aria-label={forkLabel ?? 'Fork thread'}
                                    title={forkLabel ?? 'Fork thread'}
                                >
                                    <GitFork size={13} />
                                </button>
                            )}
                            <span className="msg-meta" aria-live="polite" title={timestamp}>{metadata}</span>
                        </div>
                    )}
                </>
            )}
        </article>
    );
}

interface MessageItemProps {
    leading?: ReactNode;
    trailing?: ReactNode;
    delegation?: MessageDelegation;
    managedWork?: ReadonlyMap<string, ReactNode>;
    renderAssistantMarkdown?: (text: string) => string;
    textDirection?: 'ltr' | 'rtl' | 'auto';
    activityFilter?: ActivityFilter;
    activitySearch?: string;
    activityOnly?: boolean;
    observation?: boolean;
    reviewSha?: string;
    reviewTurnNumber?: number;
    reviewFiles?: ReviewChange[];
    message: ChatMessage;
    onApprovalDecision?: (
        approvalId: string,
        decisions: Record<string, boolean>,
        sessionApprove?: boolean,
        feedback?: string,
        allowProject?: boolean,
    ) => void | Promise<boolean>;
    /** Answer a decision card (pick / free text / dismiss). */
    onDecisionResponse?: (decisionId: string, answer?: string, dismissed?: boolean) => void;
    /** Answer or decline a private secret request card (`request_secret`). */
    onSecretRequestAnswer?: SecretRequestAnswerCallback;
    /** Regenerate the last exchange (replaces the old checkpoint button). */
    onRegenerate?: () => void;
    /** Rewind to a user message (optionally restoring files) and load it into the composer card for editing. */
    onEditMessage?: (userIndex: number, value: string, restoreFiles?: boolean) => void;
    onForkMessage?: (messageId: string) => void;
    forkLabel?: string;
    /** Restore workspace files to this turn's shadow checkpoint (the host
     *  confirms the scope: files only, or files + rewind the conversation). */
    onRestoreCheckpoint?: (userIndex: number, sha: string) => void;
    editDisabledTitle?: string;
    restoreDisabledTitle?: string;
    /** Hunk-level review of everything changed since this turn's checkpoint
     *  (the host picks the file and the hunk, then opens the native diff). */
    onReviewChanges?: (sha: string, path?: string, turnNumber?: number) => void;
    /** Open the native diff editor for a completed edit step (or group). */
    onOpenDiff?: OpenDiffHandler;
    /** Release the turn while a running terminal command keeps going. */
    onBackgroundTerminal?: (callId: string) => void;
    /** Stop a background job the user is watching. */
    onKillBackground?: (jobId: string) => void;
    /** 0-based index among USER messages; undefined for non-user bubbles. */
    userIndex?: number;
    isLastAssistant?: boolean;
    /** A run is in flight - footer actions are hidden while true. */
    busy?: boolean;
    /** Connection status - drives corner-bracket color on bubbles. */
    conn?: ConnectionStatus;
    /** Interactive task-list view for the CURRENT update_task_list step
     *  (host-echoed list + edit handler); undefined = all checklists
     *  render read-only from their own args. */
    taskList?: TaskListView;
    activeChildCalls?: ReadonlySet<string>;
    /** Locale-derived bubble direction from the app root. */
    dir?: 'rtl' | 'ltr';
    /** Transcript display prefs (Settings switches): which pills start
     *  expanded, which rows are rendered at all. */
    transcriptPrefs?: TranscriptPrefs;
    /** Newly arrived live assistant message: cascade lines smoothly on arrival. */
    animateReveal?: boolean;
}

/**
 * Memoized: streaming updates append chunks to ONE message dozens of times
 * per second; without this every bubble (and its <details> pills) re-renders
 * each time, which is exactly when expansion feels like tearing.
 */
export const MessageItem = memo(MessageItemImpl, (a, b) =>
    a.activityFilter === b.activityFilter &&
    a.activitySearch === b.activitySearch &&
    a.activityOnly === b.activityOnly &&
    a.observation === b.observation &&
    a.reviewSha === b.reviewSha &&
    a.reviewTurnNumber === b.reviewTurnNumber &&
    a.reviewFiles === b.reviewFiles &&
    a.message === b.message &&
    a.leading === b.leading &&
    a.trailing === b.trailing &&
    a.delegation === b.delegation &&
    a.managedWork === b.managedWork &&
    a.onForkMessage === b.onForkMessage &&
    a.forkLabel === b.forkLabel &&
    a.textDirection === b.textDirection &&
    a.renderAssistantMarkdown === b.renderAssistantMarkdown &&
    a.onApprovalDecision === b.onApprovalDecision &&
    a.onDecisionResponse === b.onDecisionResponse &&
    a.onSecretRequestAnswer === b.onSecretRequestAnswer &&
    a.onRegenerate === b.onRegenerate &&
    a.onEditMessage === b.onEditMessage &&
    a.onRestoreCheckpoint === b.onRestoreCheckpoint &&
    a.editDisabledTitle === b.editDisabledTitle &&
    a.restoreDisabledTitle === b.restoreDisabledTitle &&
    a.onReviewChanges === b.onReviewChanges &&
    a.onOpenDiff === b.onOpenDiff &&
    a.onBackgroundTerminal === b.onBackgroundTerminal &&
    a.onKillBackground === b.onKillBackground &&
    a.userIndex === b.userIndex &&
    a.isLastAssistant === b.isLastAssistant &&
    a.busy === b.busy &&
    a.conn === b.conn &&
    a.taskList === b.taskList &&
    a.activeChildCalls === b.activeChildCalls &&
    a.dir === b.dir &&
    a.transcriptPrefs === b.transcriptPrefs &&
    a.animateReveal === b.animateReveal
);

function ActivityAge({ timestamp, now }: { timestamp: number; now: number }) {
    return <time className="activity-age" dateTime={new Date(timestamp).toISOString()} title={formatFullTimestamp(timestamp)} dir="auto">{formatRelativeTime(timestamp, now)}</time>;
}

/** Activity is an observation surface; approvals and execution stay in chat. */
export type ActivityFilter = 'all' | 'tools' | 'commands' | 'thinking' | 'failures';

export function ActivityTimeline({ messages, firstVisible = 0, onShowEarlier, filter = 'all', search = '', onResetFilter, ...props }: Omit<MessageItemProps, 'message'> & { messages: ChatMessage[]; firstVisible?: number; onShowEarlier?: () => void; filter?: ActivityFilter; search?: string; onResetFilter?: () => void }) {
    const start = Math.max(0, Math.min(firstVisible, messages.length - 1));
    const activity = messages.slice(start).filter(message => message.role === 'assistant' && activityRows(message.steps, !!message.decisions?.length, filter, search).length > 0);
    const isFiltered = filter !== 'all' || Boolean(search.trim());
    if (!activity.length) {
        return (
            <div className="activity-empty surface-empty-state" role="status">
                <div className="activity-empty-icon surface-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M2 10h3.5l2.3-5.2 4.1 10.4 2.6-5.2H18" />
                    </svg>
                </div>
                <strong className="activity-empty-title">{t(isFiltered ? 'txNoMatchingActivity' : 'surfaceNoActivity')}</strong>
                {isFiltered && onResetFilter && (
                    <button type="button" className="secondary-btn activity-reset-btn" onClick={onResetFilter}>
                        {t('activityClearFilter')}
                    </button>
                )}
            </div>
        );
    }
    return <div className="activity-timeline">{start > 0 && <button type="button" className="show-earlier" onClick={onShowEarlier}>{t('historyShowEarlier')}</button>}{activity.map(message => <MessageItem key={message.id} message={message} {...props} activityOnly activityFilter={filter} activitySearch={search} />)}</div>;
}

