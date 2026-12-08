/** Parent-facing sub-session coordination tools. Ported from ~/Projects/xratu/src/sessions/tools.ts@3c14c42 + worktree isolation. */
import type { LocalToolDefinition } from '../local/localTypes';
import type { ChildModelChoices, SubagentDefinition, SubagentRunner } from '../subagents';
import { buildTaskToolDescription, buildTaskToolSchema, parseTaskToolArgs, SUBAGENT_ENGINES } from '../subagents';
import type { SubagentRunRecord } from '../local/subagentRunner';
import type { ChildSession } from './types';

export const SESSION_TOOLS = new Set(['spawn_agent', 'send_agent', 'inspect_agents', 'wait_agents', 'stop_agent', 'list_agent_targets']);

export function sessionToolDefinitions(
    profiles: readonly SubagentDefinition[],
    models?: ChildModelChoices,
): LocalToolDefinition[] {
    const reference = { type: 'string', description: 'Durable child sub-session ID returned by spawn_agent or inspect_agents.' };
    return [
        {
            name: 'spawn_agent',
            description: `${buildTaskToolDescription(profiles)} Prefer the parent's engine and provider. Choose a different target only when it fits the task better or the current target is unavailable. Returns the durable session_id immediately. Use wait_agents for the outcome, including explicit errors, before retrying a failed child.`,
            inputSchema: buildTaskToolSchema(profiles, models),
            requiresApproval: false,
        },
        {
            name: 'list_agent_targets',
            description: 'List targets for new children. To discover actual models and supported efforts on one target, pass its connection_id or native engine. Prefer inheriting the parent target unless another target is useful.',
            inputSchema: { type: 'object', properties: {
                connection_id: { type: 'string', description: 'Saved Xratu provider connection ID.' },
                engine: { type: 'string', enum: [...SUBAGENT_ENGINES], description: 'Native engine whose model catalog you want.' },
                offset: { type: 'integer', minimum: 0, description: 'Continuation from next_offset in a model catalog.' },
            } },
            requiresApproval: false,
        },
        {
            name: 'send_agent',
            description: 'Send a follow-up assignment to an existing child sub-session. Queues behind active work without discarding its context.',
            inputSchema: {
                type: 'object',
                properties: {
                    session_id: reference,
                    prompt: { type: 'string', description: 'Follow-up instruction for this sub-session.' },
                },
                required: ['session_id', 'prompt'],
            },
            requiresApproval: false,
        },
        {
            name: 'inspect_agents',
            description: 'Inspect this thread’s durable child sub-sessions, execution states, worktree branches, queued instructions and latest results.',
            inputSchema: { type: 'object', properties: {} },
            requiresApproval: false,
        },
        {
            name: 'wait_agents',
            description: 'Event-driven wait for selected child sub-sessions to settle and return their final reports.',
            inputSchema: {
                type: 'object',
                properties: {
                    session_ids: { type: 'array', items: reference, minItems: 1, maxItems: 32 },
                },
                required: ['session_ids'],
            },
            requiresApproval: false,
        },
        {
            name: 'stop_agent',
            description: 'Cancel one child sub-session’s active execution and queued instructions while preserving its history.',
            inputSchema: {
                type: 'object',
                properties: { session_id: reference },
                required: ['session_id'],
            },
            requiresApproval: false,
        },
    ];
}

function childOutcome(session: ChildSession) {
    const record = session.checkpoint as SubagentRunRecord | undefined;
    const execution = session.executions.at(-1);
    const definition = record?.definition;
    return {
        state: execution?.state ?? 'idle',
        engine: definition?.target?.engine ?? 'xratu',
        ...(definition?.target?.connectionId ? { connection_id: definition.target.connectionId } : {}),
        model: definition?.model ?? record?.contextIdentity?.model,
        reasoning_effort: definition?.reasoningEffort,
        ...(execution?.error ? { error: execution.error.slice(0, 2000) } : {}),
        ...(execution?.state === 'failed' && /model_not_found|model.{0,80}(not supported|not found|not available|unavailable)/is.test(execution.error ?? '')
            ? { next_action: 'Start a new child inheriting the parent model, or call list_agent_targets and choose a supported alternate. Retrying this child uses the same model.' } : {}),
    };
}

export async function executeSessionTool(
    name: string,
    args: Record<string, unknown>,
    runner: SubagentRunner | undefined,
    callId?: string,
    signal?: AbortSignal,
): Promise<{ output: string; isError?: boolean }> {
    if (!runner?.sessions) {
        return { output: 'Child sub-session coordination is unavailable in this context.', isError: true };
    }
    if (name === 'list_agent_targets') {
        const requested = typeof args.engine === 'string' ? args.engine : '';
        const engine = SUBAGENT_ENGINES.find(id => id === requested);
        const connectionId = typeof args.connection_id === 'string' ? args.connection_id.trim() : '';
        if ((requested && !engine) || (connectionId && (engine && engine !== 'xratu' || !/^[0-9a-f-]{36}$/i.test(connectionId)))) {
            return { output: 'Provide a valid native engine or a saved Xratu connection ID.', isError: true };
        }
        try {
            return { output: JSON.stringify(await runner.targets?.({
                engine, ...(connectionId ? { connectionId } : {}),
                offset: typeof args.offset === 'number' && Number.isSafeInteger(args.offset) ? Math.max(0, args.offset) : 0,
            }) ?? []) };
        } catch (error) {
            return { output: error instanceof Error ? error.message : 'Child model discovery failed.', isError: true };
        }
    }
    if (name === 'spawn_agent') {
        const parsed = parseTaskToolArgs(args);
        if (!parsed.ok) return { output: parsed.error, isError: true };
        return runner.run({
            subagentType: parsed.value.subagentType,
            description: parsed.value.description || parsed.value.prompt.split('\n')[0].slice(0, 80),
            prompt: parsed.value.prompt,
            ...(parsed.value.taskId ? { taskId: parsed.value.taskId } : {}),
            ...(parsed.value.model ? { model: parsed.value.model } : {}),
            ...(parsed.value.reasoningEffort ? { reasoningEffort: parsed.value.reasoningEffort } : {}),
            ...(parsed.value.target ? { target: parsed.value.target } : {}),
            ...(parsed.value.isolation ? { isolation: parsed.value.isolation } : {}),
            background: true,
            parentCallId: callId,
        });
    }
    if (name === 'inspect_agents') {
        const list = await runner.sessions();
        return {
            output: JSON.stringify(list.map((session) => ({
                session_id: session.id,
                id: session.id,
                title: session.title,
                profile: session.profile,
                ...childOutcome(session),
                ...(session.worktreeBranch ? { worktreeBranch: session.worktreeBranch, worktreePath: session.worktreePath } : {}),
                queued: session.messages.filter((message) => message.state === 'queued').length,
                latestResult: session.results.at(-1),
            }))),
        };
    }
    if (name === 'wait_agents') {
        if (!Array.isArray(args.session_ids) || !args.session_ids.length || args.session_ids.length > 32
            || !args.session_ids.every((id) => typeof id === 'string')) {
            return { output: 'Provide 1-32 child session IDs.', isError: true };
        }
        if (!runner.wait) return { output: 'Waiting is unavailable.', isError: true };
        const sessions = await runner.wait(args.session_ids as string[], signal);
        return {
            output: JSON.stringify(sessions.map((session) => ({
                session_id: session.id,
                profile: session.profile,
                ...childOutcome(session),
                ...(session.worktreeBranch ? { worktreeBranch: session.worktreeBranch } : {}),
                results: session.results.slice(-16),
            }))),
        };
    }
    const sessionId = typeof args.session_id === 'string' ? args.session_id : '';
    if (!sessionId) return { output: 'Missing session_id.', isError: true };
    if (name === 'stop_agent') {
        await runner.stop?.(sessionId);
        return { output: 'Stop requested; inspect or wait for settlement.' };
    }
    if (typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 100_000) {
        return { output: 'Provide a nonempty prompt of at most 100000 characters.', isError: true };
    }
    return runner.run({
        taskId: sessionId,
        subagentType: '',
        description: '',
        prompt: args.prompt,
        parentCallId: callId,
        background: true,
    });
}
