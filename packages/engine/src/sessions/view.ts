/** Child sub-session UI projection. Ported from ~/Projects/xratu/src/sessions/view.ts@3c14c42 + worktree metadata. */
import type { ChildSession, ExecutionState } from './types';
import type { SubagentTrace } from '../subagentObservation';

interface DisplayCheckpoint {
    parentCallId?: string;
    definition?: Pick<import('../subagents').SubagentDefinition, 'model' | 'reasoningEffort' | 'maxRounds' | 'isolation' | 'target'>;
    contextIdentity?: { model: string };
    trace?: SubagentTrace;
    rows?: Array<{
        role: string;
        content?: string;
        tool_calls?: Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } }>;
        tool_call_id?: unknown;
        isError?: boolean;
        compactedToolCalls?: string[];
    }>;
}

export interface ChildSessionView {
    id: string;
    title: string;
    profile: string;
    state: ExecutionState | 'idle' | 'waiting_for_approval' | 'waiting_for_answer';
    createdAt: number;
    startedAt?: number;
    endedAt?: number;
    readOnly?: boolean;
    configurable?: boolean;
    limited?: boolean;
    parentCallId?: string;
    worktreePath?: string;
    worktreeBranch?: string;
    liveText?: string;
    model?: string;
    engineId?: NonNullable<import('../subagents').SubagentTarget['engine']>;
    effort?: string;
    rounds?: number;
    toolCalls?: number;
    reportState?: 'pending' | 'delivered';
    latestReport?: string;
    revision: number;
    generation?: number;
    displayRevision?: number;
    activeTool?: { name: string; arguments?: string; live?: string };
    queued: number;
    receipts: Array<{ id: string; state: 'queued' | 'delivered' | 'cancelled' }>;
    error?: string;
    errorKey?: 'childStorageFailed';
    messages: Array<{
        id: string;
        role: 'user' | 'assistant' | 'tool';
        content: string;
        html?: string;
        source?: 'parent' | 'user';
        toolCalls?: Array<{ id: string; name: string; arguments: string; live?: string }>;
        toolCallId?: string;
        isError?: boolean;
    }>;
}

export function childReportText(text: string, sessionId: string): string {
    const marker = `\n\n[session_id: ${sessionId} · `;
    const start = text.lastIndexOf(marker);
    return start !== -1 && /^\d+ tool calls(?: · worktree: [^\r\n]+)?\]$/.test(text.slice(start + marker.length))
        ? text.slice(0, start).trimEnd()
        : text;
}

export function childSessionView(session: ChildSession, render?: (text: string) => string): ChildSessionView {
    const record = session.checkpoint as DisplayCheckpoint | undefined;
    const execution = session.executions.at(-1);
    const liveTrace = execution?.state === 'running' && record?.trace?.generation === session.generation ? record.trace : undefined;
    const activeTool = liveTrace?.entries.slice().reverse().find((entry) => entry.kind === 'tool' && !entry.endedAt);
    const latestResult = session.results.at(-1);
    return {
        id: session.id,
        title: session.title,
        profile: session.profile,
        createdAt: session.createdAt,
        ...(execution?.startedAt !== undefined ? { startedAt: execution.startedAt } : {}),
        ...(execution?.endedAt !== undefined ? { endedAt: execution.endedAt } : {}),
        state: liveTrace?.status === 'waiting'
            ? (liveTrace.pendingTools?.includes('ask_session_question') ? 'waiting_for_answer' : 'waiting_for_approval')
            : (execution?.state ?? 'idle'),
        ...(record?.parentCallId ? { parentCallId: record.parentCallId } : {}),
        ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
        ...(session.worktreeBranch ? { worktreeBranch: session.worktreeBranch } : {}),
        ...(record?.definition?.model || record?.contextIdentity?.model
            ? { model: (record.definition?.model ?? record.contextIdentity?.model)?.slice(0, 256) } : {}),
        ...(record?.definition?.reasoningEffort ? { effort: record.definition.reasoningEffort } : {}),
        ...(record?.definition?.target?.engine ? { engineId: record.definition.target.engine } : {}),
        rounds: record?.definition?.maxRounds ?? 50,
        ...(record?.trace?.toolCalls ? { toolCalls: record.trace.toolCalls } : {}),
        ...(latestResult ? { reportState: latestResult.state, latestReport: childReportText(latestResult.text, session.id).slice(0, 12_000) } : {}),
        ...(liveTrace?.entries.slice().reverse().find((entry) => entry.kind === 'text' && !entry.endedAt)?.text
            ? { liveText: liveTrace.entries.slice().reverse().find((entry) => entry.kind === 'text' && !entry.endedAt)!.text } : {}),
        ...(activeTool ? { activeTool: {
            name: activeTool.tool ?? '',
            ...(activeTool.text ? { arguments: activeTool.text.slice(0, 8_000) } : {}),
            ...(activeTool.live ? { live: activeTool.live } : {}),
        } } : {}),
        revision: session.revision,
        queued: session.messages.filter((message) => message.state === 'queued').length,
        generation: session.generation,
        ...(record?.trace?.generation === session.generation ? { displayRevision: record.trace.sequence ?? record.trace.updatedAt } : {}),
        ...(execution?.error ? { error: execution.error.slice(0, 2000) } : {}),
        ...(execution?.errorCode === 'storage_failed' ? { errorKey: 'childStorageFailed' as const } : {}),
        receipts: session.messages.slice(-100).map((message) => ({ id: message.id, state: message.state })),
        ...((record?.rows ?? []).some((row) => (row.content?.length ?? 0) > 24_000) || record?.trace?.truncated ? { limited: true } : {}),
        messages: (record?.rows ?? [])
            .filter((row) => ['user', 'assistant', 'tool'].includes(row.role) && !row.compactedToolCalls)
            .flatMap((row, index) =>
                displayInstructions(row.role, row.content ?? '').map((part, partIndex) => ({
                    id: `${session.id}:${index}:${partIndex}`,
                    role: row.role as 'user' | 'assistant' | 'tool',
                    ...part,
                    content: part.content.slice(0, 24_000),
                    ...(row.role === 'assistant' && Array.isArray(row.tool_calls)
                        ? {
                            toolCalls: row.tool_calls.slice(0, 100).flatMap((call) => (
                                typeof call?.id === 'string' && typeof call.function?.name === 'string'
                                    ? [{
                                        id: call.id.slice(0, 300),
                                        name: call.function.name.slice(0, 300),
                                        arguments: typeof call.function.arguments === 'string' ? call.function.arguments.slice(0, 24_000) : '',
                                    }]
                                    : []
                            )),
                        }
                        : {}),
                    ...(row.role === 'tool' && typeof row.tool_call_id === 'string'
                        ? { toolCallId: row.tool_call_id.slice(0, 300), isError: row.isError === true }
                        : {}),
                    ...(row.role === 'assistant' && render ? { html: render(part.content.slice(0, 24_000)) } : {}),
                }))),
    };
}

function displayInstructions(role: string, content: string): Array<{ content: string; source?: 'parent' | 'user' }> {
    if (role === 'user') {
        try {
            const packets = content.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as { sender?: unknown; instruction?: unknown });
            if (packets.length && packets.every((value) => (value.sender === 'parent' || value.sender === 'user') && typeof value.instruction === 'string')) {
                return packets.map((value) => ({ content: value.instruction as string, source: value.sender as 'parent' | 'user' }));
            }
        } catch {
            // Plain text legacy row.
        }
        const legacy = /^\[(parent|user)\]\n([\s\S]*)$/.exec(content);
        if (legacy) return [{ content: legacy[2], source: legacy[1] as 'parent' | 'user' }];
    }
    return [{ content }];
}
