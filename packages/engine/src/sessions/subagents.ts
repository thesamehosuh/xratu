/** Durable coordinated sub-sessions with optional per-child Git worktree isolation. Ported & upgraded from ~/Projects/xratu/src/sessions/subagents.ts@3c14c42. */
import { randomUUID } from 'crypto';
import { mutatesWorkspace } from './resources';
import { SessionCoordinator } from './coordinator';
import {
    runSubagentTask,
    type SubagentHostContext,
    type SubagentRunRecord,
    type SubagentRunRegistry,
} from '../local/subagentRunner';
import {
    resolveSubagent,
    type SubagentDefinition,
    type SubagentIsolation,
    type SubagentRunRequest,
    type SubagentRunner,
    type SubagentTargetQuery,
} from '../subagents';
import type { SubagentTrace } from '../subagentObservation';
import type { ChildSession, SessionDriver } from './types';

export function recoverChildHistory(record: SubagentRunRecord): SubagentRunRecord {
    const rows: SubagentRunRecord['rows'] = [];
    let pending = new Set<string>();
    const settle = () => {
        for (const id of pending) {
            rows.push({
                role: 'tool',
                tool_call_id: id,
                isError: true,
                content: 'Execution was interrupted before this result was committed. Effects may already have occurred. Inspect current state before repeating this action.',
            });
        }
        pending = new Set();
    };
    for (const row of record.rows) {
        if (row.role !== 'tool') settle();
        rows.push(row);
        if (row.role === 'assistant') pending = new Set((row.tool_calls ?? []).map((call) => String(call.id)));
        if (row.role === 'tool' && row.tool_call_id) pending.delete(row.tool_call_id);
    }
    settle();
    return { ...record, rows, running: false };
}

export class CoordinatedSubagents implements SubagentRunner {
    private ready: Promise<SessionCoordinator>;
    private readonly liveTraces = new Map<string, SubagentTrace>();

    private observedSessions(sessions: ChildSession[]): ChildSession[] {
        return sessions.map(session => {
            const trace = this.liveTraces.get(session.id);
            if (!trace) return session;
            if (trace.generation !== session.generation || session.executions.at(-1)?.state !== 'running') {
                this.liveTraces.delete(session.id);
                return session;
            }
            const record = session.checkpoint as SubagentRunRecord | undefined;
            if (!record || (record.trace?.generation === trace.generation && (record.trace?.sequence ?? 0) >= (trace.sequence ?? 0))) {
                return session;
            }
            return { ...session, checkpoint: { ...record, trace } };
        });
    }

    private publishSessions(sessions: ChildSession[]): void {
        this.host.onSessions?.(this.observedSessions(sessions));
    }

    constructor(
        private host: SubagentHostContext,
        private definitions: readonly SubagentDefinition[],
        private readonly registry: SubagentRunRegistry,
    ) {
        this.ready = this.connect(host);
        void this.ready.catch(() => undefined);
    }

    private connect(host: SubagentHostContext): Promise<SessionCoordinator> {
        return SessionCoordinator.open(host.store!, host.maxParallel ?? 4).then((coordinator) => {
            for (const session of coordinator.list()) this.bind(coordinator, session);
            coordinator.subscribe(sessions => this.publishSessions(sessions));
            return coordinator;
        });
    }

    configure(host: SubagentHostContext, definitions: readonly SubagentDefinition[]): void {
        this.host = host;
        this.definitions = definitions;
        this.ready = this.ready.catch(() => this.connect(host)).then(async (coordinator) => {
            if (coordinator.unavailable) {
                await coordinator.close();
                return this.connect(host);
            }
            coordinator.setCapacity(host.maxParallel ?? 4);
            for (const session of coordinator.list()) this.bind(coordinator, session);
            this.publishSessions(coordinator.list());
            return coordinator;
        });
        void this.ready.catch(() => undefined);
    }

    private async seed(definition: SubagentDefinition, parentCallId?: string): Promise<SubagentRunRecord> {
        const conversationId = randomUUID();
        const target = await this.host.resolveTarget?.(definition, conversationId);
        const base = target ? target.request : this.host.baseRequest(definition, conversationId);
        const selected = target?.definition ?? definition;
        const model = base?.model ?? selected.model ?? 'default';
        return {
            defName: definition.name,
            rows: [],
            startedAt: Date.now(),
            conversationId,
            ...(parentCallId ? { parentCallId } : {}),
            definition: { ...structuredClone(selected), model, reasoningEffort: base ? base.reasoningEffort : selected.reasoningEffort },
            contextIdentity: { connectionId: target ? target.connectionId : this.host.connectionId, baseUrl: base?.baseUrl ?? '', model, apiStyle: base?.apiStyle },
        };
    }

    async targets(query: SubagentTargetQuery): Promise<unknown> { return this.host.targets?.(query) ?? []; }

    private bind(coordinator: SessionCoordinator, session: ChildSession, parentCallId?: string): void {
        const driver: SessionDriver = {
            execute: async (execution) => {
                const host = this.host;
                const definitions = this.definitions;
                const saved = execution.session.checkpoint as SubagentRunRecord | undefined;
                if (!saved?.definition?.target && saved?.contextIdentity?.connectionId && host.connectionId && saved.contextIdentity.connectionId !== host.connectionId) {
                    throw new Error('Reconnect the original child model connection before continuing.');
                }
                if (saved) this.registry.set(session.id, recoverChildHistory(saved));
                else if (!this.registry.has(session.id)) {
                    const fallbackDef = resolveSubagent(definitions, session.profile);
                    this.registry.set(session.id, {
                        defName: session.profile,
                        rows: [],
                        startedAt: Date.now(),
                        ...(execution.session.worktreePath ? { worktreePath: execution.session.worktreePath, worktreeBranch: execution.session.worktreeBranch } : {}),
                        ...(fallbackDef ? { definition: structuredClone(fallbackDef) } : {}),
                    });
                }
                let latestRecord = this.registry.get(session.id)!;
                const definition = latestRecord.definition ?? resolveSubagent(definitions, session.profile);

                // Lazily provision an isolated Git worktree if requested and not yet attached.
                if (definition?.isolation === 'worktree' && !execution.session.worktreePath) {
                    if (host.readOnly) {
                        throw new Error('Isolated Git worktree provisioning is blocked in Plan mode.');
                    }
                    if (!host.prepareWorktree) {
                        throw new Error('Isolated Git worktree provisioning is unavailable for this child session.');
                    }
                    const wt = await host.prepareWorktree(session.id, `${session.profile}-${session.title}`);
                    if (!wt) {
                        throw new Error('Failed to provision isolated Git worktree for child session. Aborted to protect the parent checkout.');
                    }
                    await execution.setWorktree(wt.worktreePath, wt.worktreeBranch);
                    latestRecord.worktreePath = wt.worktreePath;
                    latestRecord.worktreeBranch = wt.worktreeBranch;
                }
                const effectiveWorktreePath = latestRecord.worktreePath ?? execution.session.worktreePath;

                const committed = new Set(latestRecord.deliveredMessageIds ?? []);
                const prompts = execution.session.messages.filter((message) =>
                    execution.execution.messageIds.includes(message.id)
                    || (message.state === 'delivered' && !committed.has(message.id)));
                latestRecord.deliveredMessageIds = [...new Set([...committed, ...prompts.map((message) => message.id)])];
                let latestTrace = latestRecord.trace;

                const prompt = prompts.map((message) => JSON.stringify({ sender: message.source, instruction: message.text })).join('\n\n');
                const run = async () => {
                    const callId = parentCallId ?? latestRecord.parentCallId ?? session.id;
                    if (definition?.target?.engine && definition.target.engine !== 'xratu') {
                        if (!host.runNative) throw new Error('The selected native engine is unavailable.');
                        const source = { parentCallId: callId, profile: definition.name, description: session.title,
                            ...(effectiveWorktreePath ? { worktreePath: effectiveWorktreePath } : {}) };
                        latestRecord.parentCallId = callId;
                        const output = await host.runNative({
                            sessionId: session.id,
                            definition,
                            record: latestRecord,
                            prompt,
                            signal: execution.signal,
                            approvals: host.approvalGate,
                            executor: host.executor(execution.signal, source, effectiveWorktreePath),
                            tools: host.tools(definition),
                            systemPrompt: host.systemPrompt(definition, effectiveWorktreePath),
                            source,
                            generation: execution.execution.generation,
                            onObservation: (trace) => {
                                latestTrace = trace;
                                latestRecord.trace = trace;
                                host.onObservation?.(callId, trace);
                                this.liveTraces.set(session.id, trace);
                                this.publishSessions(coordinator.list());
                            },
                            checkpoint: () => execution.checkpoint({ ...latestRecord, trace: latestTrace }),
                        });
                        return { output, isError: false };
                    }
                    const target = definition && await host.resolveTarget?.(definition, latestRecord.conversationId ??= randomUUID(), execution.signal);
                    return runSubagentTask(
                        {
                            ...host,
                            store: undefined,
                            executionGeneration: execution.execution.generation,
                            onControl: undefined,
                            steerFeed: {
                                drain: async () => (await execution.drain()).map((message) => ({
                                    text: JSON.stringify({ sender: message.source, instruction: message.text }),
                                    steerId: message.id,
                                })),
                            },
                            onObservation: (callId, trace) => {
                                latestTrace = trace;
                                host.onObservation?.(callId, trace);
                                this.liveTraces.set(session.id, trace);
                                this.publishSessions(coordinator.list());
                            },
                            connectionId: target ? target.connectionId : host.connectionId,
                            baseRequest: (def, conversationId) => ({ ...(target?.request ?? host.baseRequest(def, conversationId)), signal: execution.signal }),
                            onCheckpoint: async (_id, record) => {
                                latestRecord = record;
                                await execution.checkpoint({ ...record, trace: latestTrace });
                            },
                        },
                        definitions,
                        {
                            taskId: session.id,
                            subagentType: session.profile,
                            description: session.title,
                            prompt,
                            parentCallId: callId,
                        },
                        this.registry,
                        effectiveWorktreePath,
                    );
                };

                // An isolated worktree owns its own checkout, so it does not serialize behind the shared workspace writer!
                const writer = !effectiveWorktreePath && definition && host.tools(definition).some((tool) => mutatesWorkspace(tool.name));
                if (writer && host.withWorkspaceWriter) await execution.state('waiting_for_workspace');
                const result = writer && host.withWorkspaceWriter
                    ? await host.withWorkspaceWriter(execution.signal, async () => {
                        await execution.state('running');
                        return run();
                    })
                    : await run();
                const record = this.registry.get(session.id);
                if (record) await execution.checkpoint({ ...record, trace: latestTrace });
                if (result.isError && !execution.signal.aborted) throw new Error(result.output);
                return result.output;
            },
        };
        coordinator.bind(session.id, driver);
    }

    async run(request: SubagentRunRequest): Promise<{ output: string; isError?: boolean }> {
        try {
            const coordinator = await this.ready;
            if (request.taskId && (request.model || request.target || request.reasoningEffort || request.isolation)) {
                return { output: 'Start a new child to change its target, model, effort or isolation.', isError: true };
            }
            let session = request.taskId ? coordinator.list().find((item) => item.id === request.taskId) : undefined;
            if (request.taskId && !session) return { output: 'Unknown child session. Start a new assignment.', isError: true };
            if (!session) {
                const baseDef = resolveSubagent(this.definitions, request.subagentType);
                if (!baseDef) return { output: 'Unknown child profile.', isError: true };
                if (request.model && this.host.childModelIds && this.host.childModelIds.size > 0 && !this.host.childModelIds.has(request.model)) {
                    return { output: 'The requested model is unavailable for child tools on the active connection.', isError: true };
                }
                const defWithOverrides: SubagentDefinition = {
                    ...baseDef,
                    model: request.model || (request.target ? undefined : baseDef.model),
                    reasoningEffort: request.reasoningEffort || (request.target ? undefined : baseDef.reasoningEffort),
                    ...(request.isolation ? { isolation: request.isolation } : {}),
                    ...(request.target ? { target: request.target } : {}),
                };
                const seed = await this.seed(defWithOverrides, request.parentCallId);
                let wt: { worktreePath: string; worktreeBranch: string } | null = null;
                if (defWithOverrides.isolation === 'worktree') {
                    if (this.host.readOnly) {
                        return { output: 'Isolated Git worktree provisioning is blocked in Plan mode.', isError: true };
                    }
                    if (!this.host.prepareWorktree) {
                        return { output: 'Isolated Git worktree provisioning is unavailable for this child session.', isError: true };
                    }
                    wt = await this.host.prepareWorktree(request.parentCallId ?? randomUUID(), `${defWithOverrides.name}-${request.description || 'task'}`);
                    if (!wt) {
                        return { output: 'Failed to provision isolated Git worktree for child session. Aborted to protect the parent checkout.', isError: true };
                    }
                }
                session = await coordinator.create(
                    this.host.parentSessionId!,
                    defWithOverrides.name,
                    request.description || defWithOverrides.name,
                    { execute: async () => '' },
                    request.parentCallId,
                    { ...seed, ...wt },
                    wt ? { path: wt.worktreePath, branch: wt.worktreeBranch } : undefined,
                );
            }
            if (request.subagentType && request.subagentType !== session.profile) return { output: 'Child session profile mismatch.', isError: true };
            this.bind(coordinator, session, request.parentCallId ?? session.id);
            const definition = (session.checkpoint as SubagentRunRecord | undefined)?.definition ?? resolveSubagent(this.definitions, session.profile);
            if (!definition) return { output: 'Child profile is unavailable.', isError: true };
            const parentSignal = this.host.parentSignal ?? this.host.baseRequest(definition, session.id).signal;
            const stop = () => { void coordinator.stop(session!.id).catch(() => undefined); };

            try {
                if (parentSignal?.aborted) return { output: 'Parent execution cancelled.', isError: true };
                const receipt = await coordinator.send(session.id, request.prompt, 'parent', request.parentCallId);
                this.host.onControl?.(request.parentCallId, stop);
                if (request.background) {
                    return {
                        output: JSON.stringify({
                            session_id: session.id,
                            profile: session.profile,
                            state: 'queued',
                            engine: definition.target?.engine ?? 'xratu',
                            model: definition.model,
                            ...(session.worktreeBranch ? { worktreeBranch: session.worktreeBranch, worktreePath: session.worktreePath } : {}),
                            instruction: 'Use send_agent for follow-ups and wait_agents for the report.',
                        }),
                    };
                }
                const settled = await coordinator.waitForInstruction(session.id, receipt.id, parentSignal);
                const message = settled.messages.find((item) => item.id === receipt.id);
                if (message?.state === 'cancelled') return { output: 'Child execution cancelled.', isError: true };
                const execution = (message?.executionId
                    ? settled.executions.find((item) => item.id === message.executionId)
                    : undefined) ?? settled.executions.at(-1);
                const result = execution ? settled.results.find((item) => item.executionId === execution.id) : undefined;
                if (!execution || !result) return { output: execution?.error || 'Child execution cancelled.', isError: true };
                return { output: `${result.text}\n[child_result: ${result.id}]`, isError: execution.state !== 'completed' };
            } finally {
                this.host.onControl?.(request.parentCallId, undefined);
            }
        } catch (error) {
            return { output: error instanceof Error ? error.message : String(error), isError: true };
        }
    }

    async create(
        profile: string,
        prompt: string,
        receipt: string,
        options?: Pick<SubagentRunRequest, 'model' | 'reasoningEffort' | 'isolation' | 'target'>,
    ): Promise<string> {
        const coordinator = await this.ready;
        const baseDef = resolveSubagent(this.definitions, profile);
        if (!baseDef || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 100_000
            || typeof receipt !== 'string' || !receipt || receipt.length > 200) {
            throw new Error('Invalid child assignment');
        }
        const defWithOverrides: SubagentDefinition = {
            ...baseDef,
            model: options?.model || (options?.target ? undefined : baseDef.model),
            reasoningEffort: options?.reasoningEffort || (options?.target ? undefined : baseDef.reasoningEffort),
            ...(options?.isolation ? { isolation: options.isolation } : {}),
            ...(options?.target ? { target: options.target } : {}),
        };
        const seed = await this.seed(defWithOverrides);
        const title = prompt.split('\n')[0].slice(0, 100);
        let wt: { worktreePath: string; worktreeBranch: string } | null = null;
        if (defWithOverrides.isolation === 'worktree' && this.host.prepareWorktree) {
            wt = await this.host.prepareWorktree(receipt, `${defWithOverrides.name}-${title}`);
        }
        const session = await coordinator.create(
            this.host.parentSessionId!,
            profile,
            title,
            { execute: async () => '' },
            receipt,
            { ...seed, ...wt },
            wt ? { path: wt.worktreePath, branch: wt.worktreeBranch } : undefined,
        );
        this.bind(coordinator, session, session.id);
        await coordinator.send(session.id, prompt, 'user', receipt);
        return session.id;
    }

    async configureChild(sessionId: string, patch: { model?: string; effort?: string; rounds: number; revision: number }): Promise<void> {
        if (!Number.isInteger(patch.rounds) || patch.rounds < 1 || patch.rounds > 500
            || typeof patch.model !== 'string' || patch.model.length > 300
            || typeof patch.effort !== 'string' || !['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(patch.effort)) {
            throw new Error('Invalid child model or budget');
        }
        const coordinator = await this.ready;
        await coordinator.updateCheckpoint(sessionId, patch.revision, (value) => {
            const record = value as SubagentRunRecord;
            if (!record?.definition) throw new Error('Child configuration is unavailable');
            return {
                ...record,
                definition: {
                    ...record.definition,
                    model: patch.model?.trim() || undefined,
                    reasoningEffort: patch.effort || undefined,
                    maxRounds: patch.rounds,
                },
            };
        });
    }

    async report(sessionId: string): Promise<import('./types').SessionResult> {
        const coordinator = await this.ready;
        const session = coordinator.list().find((child) => child.id === sessionId);
        if (!session || ['queued', 'running', 'waiting_for_workspace', 'stopping'].includes(session.executions.at(-1)?.state ?? 'queued')) {
            throw new Error('Child result is not settled');
        }
        const result = session.results.at(-1);
        if (!result) throw new Error('No child result is available');
        return result;
    }

    async acknowledgeCommitted(ids: string[]): Promise<void> {
        const coordinator = await this.ready;
        const accepted = new Set(ids);
        for (const result of coordinator.pendingResults(this.host.parentSessionId!)) {
            if (accepted.has(result.id)) await coordinator.acknowledge(result.sessionId, result.id);
        }
    }

    async wait(sessionIds: string[], signal?: AbortSignal): Promise<ChildSession[]> {
        const coordinator = await this.ready;
        return Promise.all([...new Set(sessionIds)].map((id) => coordinator.wait(id, signal)));
    }

    async sessions(): Promise<ChildSession[]> {
        return this.observedSessions((await this.ready).list());
    }

    async stopAll(): Promise<void> {
        const coordinator = await this.ready;
        if (coordinator.unavailable) {
            await coordinator.close();
            return;
        }
        const sessions = coordinator.list();
        await Promise.all(sessions.map((session) => coordinator.stop(session.id)));
        await Promise.all(sessions.map((session) => coordinator.wait(session.id)));
    }

    async close(): Promise<void> {
        await (await this.ready).close();
    }

    async send(sessionId: string, text: string, receipt: string): Promise<void> {
        await (await this.ready).send(sessionId, text, 'user', receipt);
    }

    async stop(sessionId: string): Promise<void> {
        await (await this.ready).stop(sessionId);
    }
}
