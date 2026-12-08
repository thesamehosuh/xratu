import type {
    EditReceipt,
    PendingApprovalBatch,
    ThreadSnapshot,
    ThreadMessage,
    ThreadStep,
    TurnUsage,
} from '../../desktop/shared/thread-contracts';
import type { TokenUsage } from './composerTypes';
import type { ApprovalPayload, ChatMessage, Step } from './transcriptTypes';

export function threadStepsToChatSteps(steps?: ThreadStep[]): Step[] {
    if (!steps?.length) return [];
    return steps.map((step): Step => ({
        id: step.id,
        kind: step.kind,
        tool: step.tool,
        callId: step.callId,
        text: step.text,
        result: step.result,
        live: step.live,
        isError: step.isError,
        startedAt: step.startedAt,
        endedAt: step.endedAt,
        downloadId: step.downloadId,
        background: step.background,
    }));
}

export function pendingBatchToApprovalPayload(
    batch: PendingApprovalBatch,
    denyPlaceholder: string,
    projectApprovalLabel?: string,
): ApprovalPayload {
    const canSessionApprove = batch.approvals.some((item) => Boolean(item.sessionKind));
    return {
        approval_id: batch.approvalId,
        approvals: batch.approvals.map((item) => ({
            tool_call_id: item.toolCallId,
            tool_name: item.toolName,
            args: item.args,
            diff: item.diff ?? null,
            sessionKind: item.sessionKind ?? null,
            ...(item.reason ? { reason: item.reason } : {}),
            ...(item.suggestedRule ? { suggestedRule: item.suggestedRule } : {}),
            ...(item.elicitation ? { elicitation: item.elicitation } : {}),
        })),
        ...(batch.subagent ? {
            source: {
                parentCallId: batch.subagent.sessionId,
                profile: batch.subagent.profile,
                description: batch.subagent.description,
            },
        } : {}),
        allowSessionApproval: canSessionApprove,
        allowProjectApproval: canSessionApprove,
        projectApprovalLabel,
        allowDenyFeedback: true,
        denyPlaceholder,
    };
}

export function turnUsageToComposerUsage(usage?: TurnUsage | null): TokenUsage | null {
    if (!usage) return null;
    return {
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        ...(usage.cachedTokens !== undefined ? { cached_tokens: usage.cachedTokens } : {}),
    };
}

export interface ThreadEditEntry {
    runId: string;
    edit: EditReceipt;
    isLive: boolean;
    createdAt?: number;
}

export function collectThreadEdits(thread?: ThreadSnapshot): ThreadEditEntry[] {
    if (!thread) return [];
    const entries: ThreadEditEntry[] = [];
    for (const msg of thread.messages) {
        const list = msg.edits?.length ? msg.edits : (msg.edit ? [msg.edit] : []);
        for (const edit of list) {
            entries.push({ runId: msg.id, edit, isLive: false, createdAt: msg.createdAt });
        }
    }
    if (thread.run) {
        const list = thread.run.edits?.length ? thread.run.edits : (thread.run.edit ? [thread.run.edit] : []);
        for (const edit of list) {
            entries.push({ runId: thread.run.id, edit, isLive: true, createdAt: thread.run.createdAt });
        }
    }
    return entries;
}

/** Build ChatMessage[] for read-only consumers like ActivityPanel. */
export function threadSnapshotToActivityMessages(thread?: ThreadSnapshot): ChatMessage[] {
    if (!thread) return [];
    const list: ChatMessage[] = thread.messages.map((message) => ({
        id: `${message.id}:${message.role}`,
        role: message.role,
        text: message.content,
        steps: threadStepsToChatSteps(message.steps),
        createdAt: message.createdAt ?? 0,
        status: message.status === 'complete' ? 'done' : 'error',
        steered: message.steered,
        usage: turnUsageToComposerUsage(message.usage),
    }));
    if (thread.run) {
        list.push({
            id: `${thread.run.id}:assistant`,
            role: 'assistant',
            text: thread.run.text,
            steps: threadStepsToChatSteps(thread.run.steps),
            createdAt: thread.run.createdAt,
            status: 'streaming',
            awaitingApproval: Boolean(thread.run.pendingApproval),
            usage: turnUsageToComposerUsage(thread.run.usage),
        });
    }
    return list;
}

/** Keep one host turn and its edit receipts, while displaying steering where it happened. */
export function placeSteeringMessages(
    messages: ChatMessage[],
    anchors: ReadonlyMap<string, ThreadMessage['steerAfter']>,
): ChatMessage[] {
    const timeline: ChatMessage[] = [];
    let corrections: ChatMessage[] = [];
    for (const message of messages) {
        if ((message.role === 'user' && message.steered) || (message.role === 'system' && corrections.length > 0)) {
            corrections.push(message);
            continue;
        }
        if (message.role !== 'assistant' || corrections.length === 0) {
            timeline.push(...corrections, message);
            corrections = [];
            continue;
        }

        let stepStart = 0;
        let textStart = 0;
        for (const correction of corrections) {
            const anchor = anchors.get(correction.id);
            if (correction.role === 'system' || (anchor && message.id !== `${anchor.runId}:assistant`)) {
                timeline.push(correction);
                continue;
            }
            // Older records did not store anchors. Step timestamps still tell
            // us what the transcript had displayed when the steer was sent.
            const boundary = message.steps.findIndex(step => (step.startedAt ?? 0) > correction.createdAt);
            const anchoredStep = anchor?.stepId ? message.steps.findIndex(step => step.id === anchor.stepId) : -1;
            const stepEnd = Math.max(stepStart, anchoredStep >= 0 ? anchoredStep + 1
                : anchor && !anchor.stepId ? 0 : boundary < 0 ? message.steps.length : boundary);
            const steps = message.steps.slice(stepStart, stepEnd);
            const legacyText = steps.filter(step => step.kind === 'text').map(step => step.text).join('\n\n');
            const lastText = steps.findLast(step => step.kind === 'text' && step.text)?.text;
            const legacyPosition = lastText ? message.text.indexOf(lastText, textStart) : -1;
            const legacyEnd = legacyPosition < 0 ? textStart + legacyText.length : legacyPosition + (lastText?.length ?? 0);
            const textEnd = Math.max(textStart, anchor?.textLength ?? legacyEnd);
            const text = anchor ? message.text.slice(textStart, textEnd).trim() : legacyText;
            if (steps.length || text) {
                timeline.push({ id: `${correction.id}:prior-assistant`, role: 'assistant', text, steps,
                    status: 'done', createdAt: steps[0]?.startedAt ?? message.createdAt });
            }
            stepStart = stepEnd;
            textStart = textEnd;
            timeline.push(correction);
        }
        corrections = [];
        timeline.push({ ...message, steps: message.steps.slice(stepStart), text: message.text.slice(textStart).trimStart() });
    }
    return [...timeline, ...corrections];
}
