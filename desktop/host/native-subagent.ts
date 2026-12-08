import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CLAUDE_READ_ONLY_NATIVE_TOOLS } from '../../packages/engine/src/engines/cliEngines';
import { boundSubagentHistory, wrapRestrictedExecutor, type NativeSubagentAssignment } from '../../packages/engine/src/local/subagentRunner';
import { SubagentTraceCollector } from '../../packages/engine/src/subagentObservation';
import { SESSION_CONTROL_TOOLS, SUBAGENT_TOOL_NAME } from '../../packages/engine/src/subagents';
import type { EngineConfig } from '../shared/orchestration-contracts';
import { isCliEngineEnabled } from '../shared/orchestration-contracts';
import type { ProxyRouteSpec } from '../shared/network';
import { hasClaudeManagedMcpConfig, resolveCliEngineBinary, runCliEngineTurn } from './cli-engines';
import {
    AntigravityPersistentSession,
    redactAntigravitySecrets,
    type AntigravityAuthRuntimeConfig,
} from './cli-sessions/antigravity-session';
import { startCliMcpBridge } from './cli-mcp-bridge';
import { buildProxyEnvForSubprocess } from './network-policy';

const WRITE_TOOL_NAMES = new Set(['write_file', 'edit_file', 'apply_patch', 'run_terminal_command', 'delete_file', 'move_file']);

export async function runNativeSubagent(
    assignment: NativeSubagentAssignment,
    dataDir: string,
    config: EngineConfig,
    route: ProxyRouteSpec,
    workspaceRoot?: string,
    resolveAntigravityAuth?: () => Promise<AntigravityAuthRuntimeConfig>,
): Promise<string> {
    const { definition, record, signal, sessionId, source } = assignment;
    const engine = definition.target?.engine;
    if (!engine || engine === 'xratu' || !isCliEngineEnabled(config, engine)) {
        throw new Error('The selected child engine is disabled. Enable it in Settings or choose another target.');
    }

    // Native configuration and login use the real CLI identity.
    // Runtime temp dir stores ephemeral MCP config; Claude runs in the assigned workspace
    // using its own native tools (Read/Glob/Grep or native write tools) rather than hollowing out Claude Code.
    const runtimeDir = path.join(dataDir, 'child-runtimes', sessionId);
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const cwd = (engine === 'claude' || engine === 'antigravity') && workspaceRoot?.trim()
        ? workspaceRoot.trim()
        : runtimeDir;
    const tools = assignment.tools.filter(tool => tool.name !== SUBAGENT_TOOL_NAME && !SESSION_CONTROL_TOOLS.has(tool.name));
    const byName = new Map(tools.map(tool => [tool.name, tool]));
    const executor = wrapRestrictedExecutor(assignment.executor, new Set(byName.keys()));
    const bridge = await startCliMcpBridge({
        tools,
        execute: async (name, args) => {
            signal.throwIfAborted();
            const tool = byName.get(name);
            if (!tool) return { output: `Tool unavailable to this child: ${name}`, isError: true };
            const id = randomUUID();
            const call = { id, name, arguments: args, argumentsJson: JSON.stringify(args) };
            if (tool.requiresApproval) {
                const decisions = await assignment.approvals.requestApproval(randomUUID(), [call], source, signal);
                if (!decisions[id]) return { output: 'Tool permission was denied.', isError: true };
            }
            return executor.execute(call);
        },
    });
    const headers = { Authorization: `Bearer ${bridge.token}` };
    const env = buildProxyEnvForSubprocess(route, process.env, {
        subsystem: 'threads',
        isClaudeCli: engine === 'claude',
    });
    let mcpConfigPath: string | undefined;
    let codexConfigOverrides: string[] | undefined;
    let output = '';
    let error = '';
    let streamedText = '';
    const seenToolCalls = new Set<string>();
    const pendingToolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = [];
    const resumed = Boolean(record.nativeSessionId);
    const collector = new SubagentTraceCollector({
        taskId: sessionId,
        profile: definition.name,
        description: source.description,
        prompt: assignment.prompt,
        model: definition.model || engine,
        ...(definition.reasoningEffort ? { effort: definition.reasoningEffort } : {}),
        tools: tools.map((tool) => tool.name),
        resumed,
        status: 'running',
        startedAt: Date.now(),
        updatedAt: Date.now(),
        entries: [],
        toolCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        ...(assignment.generation !== undefined ? { generation: assignment.generation } : {}),
    }, (trace) => {
        record.trace = trace;
        assignment.onObservation?.(trace);
    });
    record.rows.push({ role: 'user', content: assignment.prompt });
    try {
        if (engine === 'claude') {
            mcpConfigPath = path.join(runtimeDir, `mcp-${randomUUID()}.json`);
            await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: {
                xratu: { type: 'http', url: bridge.url, headers },
            } }), { mode: 0o600 });
        } else if (engine === 'codex') {
            codexConfigOverrides = [
                `mcp_servers.xratu.url=${JSON.stringify(bridge.url)}`,
                `mcp_servers.xratu.http_headers.Authorization=${JSON.stringify(headers.Authorization)}`,
            ];
        } else if (engine === 'opencode') {
            const permissions = [
                { action: '*', resource: '*', effect: 'deny' },
                ...tools.map(tool => ({ action: `xratu_${tool.name}`, resource: '*', effect: 'allow' })),
            ];
            env.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
            env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
                mcp: { xratu: { type: 'remote', url: bridge.url, headers } },
                agents: { 'xratu-child': { mode: 'primary', description: 'Scoped Xratu child', permissions } },
                policies: [
                    { action: 'mcp.use', resource: '*', effect: 'deny' },
                    { action: 'mcp.use', resource: 'xratu', effect: 'allow' },
                    { action: 'plugin.use', resource: '*', effect: 'deny' },
                    { action: 'skill.use', resource: '*', effect: 'deny' },
                ],
            });
        }
        const writeToolsAssigned = tools.filter(tool => WRITE_TOOL_NAMES.has(tool.name));
        const hasSupervisedWriteTool = writeToolsAssigned.some(tool => tool.requiresApproval);
        const claudeNativeTools = engine === 'claude'
            ? (() => {
                const mapped = new Set<string>();
                for (const tool of tools) {
                    if (tool.name === 'read_file') mapped.add('Read');
                    else if (tool.name === 'list_files' || tool.name === 'glob_search') mapped.add('Glob');
                    else if (tool.name === 'grep_search') mapped.add('Grep');
                    else if (!tool.requiresApproval) {
                        if (tool.name === 'edit_file' || tool.name === 'apply_patch') mapped.add('Edit');
                        else if (tool.name === 'write_file') mapped.add('Write');
                        else if (tool.name === 'run_terminal_command') mapped.add('Bash');
                    }
                }
                return mapped.size > 0 ? [...mapped] : [...CLAUDE_READ_ONLY_NATIVE_TOOLS];
            })()
            : undefined;
        const claudeHasNativeWrite = Boolean(
            claudeNativeTools?.some((name) => name === 'Edit' || name === 'Write' || name === 'Bash'),
        );
        const claudeMode: 'plan' | 'ask' | 'auto-edit' = writeToolsAssigned.length === 0
            ? 'plan'
            : claudeHasNativeWrite && !hasSupervisedWriteTool
                ? 'auto-edit'
                : 'ask';
        const settings = (engine === 'claude' && hasSupervisedWriteTool)
            ? `${assignment.systemPrompt}\n\nUse Xratu MCP tools for file edits and terminal commands so supervised approvals are enforced.`
            : (engine === 'claude' || engine === 'antigravity')
                ? assignment.systemPrompt
                : `${assignment.systemPrompt}\n\nUse Xratu MCP tools for workspace access. Their paths are relative to the assigned workspace.`;
        const flushPendingToolCalls = () => {
            if (!pendingToolCalls.length) return;
            record.rows.push({
                role: 'assistant',
                content: '',
                tool_calls: pendingToolCalls.splice(0, pendingToolCalls.length),
            });
        };
        const handleChildEvent = (event: Parameters<Parameters<typeof runCliEngineTurn>[0]['onEvent']>[0]) => {
            if (event.type === 'session') {
                record.nativeSessionId = event.nativeSessionId;
            } else if (event.type === 'thinking') {
                collector.receive({ type: 'thinking', value: event.text });
            } else if (event.type === 'text') {
                if (event.replace) {
                    output = event.text;
                    if (!streamedText) collector.receive({ type: 'assistantMessage', text: event.text, toolCalls: [] });
                } else if (engine === 'claude' && event.fromDelta) {
                    streamedText += event.text;
                    output += event.text;
                    collector.receive({ type: 'chunk', value: event.text });
                } else if (engine === 'claude' && streamedText) {
                    const needle = event.text.trim();
                    if (needle && !streamedText.trim().endsWith(needle)) {
                        output += event.text;
                        collector.receive({ type: 'chunk', value: event.text });
                    }
                    streamedText = '';
                } else {
                    output += event.text;
                    collector.receive({ type: 'chunk', value: event.text });
                }
            } else if (event.type === 'toolCall') {
                streamedText = '';
                if (!seenToolCalls.has(event.id)) {
                    seenToolCalls.add(event.id);
                    collector.receive({ type: 'toolCall', id: event.id, tool: event.tool, args: event.args });
                    pendingToolCalls.push({
                        id: event.id,
                        type: 'function',
                        function: { name: event.tool, arguments: JSON.stringify(event.args ?? {}) },
                    });
                }
            } else if (event.type === 'toolOutput') {
                collector.receive({ type: 'toolOutput', id: event.id, value: event.output });
            } else if (event.type === 'toolResult') {
                flushPendingToolCalls();
                collector.receive({
                    type: 'toolResult',
                    id: event.id,
                    tool: '',
                    output: event.output,
                    isError: event.isError,
                });
                record.rows.push({
                    role: 'tool',
                    tool_call_id: event.id,
                    content: event.output,
                    ...(event.isError ? { isError: true } : {}),
                });
            } else if (event.type === 'usage' && event.scope === 'billing') {
                collector.receive({
                    type: 'usage',
                    usage: {
                        promptTokens: event.inputTokens,
                        completionTokens: event.outputTokens,
                        totalTokens: event.inputTokens + event.outputTokens,
                    },
                });
            } else if (event.type === 'error') {
                error = event.message;
                collector.receive({ type: 'error', value: event.message });
            }
        };

        let result: { exitCode: number | null; stderr: string };
        let agyAuthConfig: AntigravityAuthRuntimeConfig | undefined;
        if (engine === 'antigravity') {
            const resolved = await resolveCliEngineBinary('antigravity', config.customPaths?.antigravity, dataDir);
            if (!resolved.binaryPath) {
                throw new Error('Antigravity ACP runtime is not installed. Install it in Settings → Engines.');
            }
            agyAuthConfig = resolveAntigravityAuth
                ? await resolveAntigravityAuth()
                : {
                    method: config.antigravityAuth?.method ?? 'oauth-personal',
                    gcpProject: config.antigravityAuth?.gcpProject,
                    gcpLocation: config.antigravityAuth?.gcpLocation,
                };
            const writeTools = tools.filter((tool) => WRITE_TOOL_NAMES.has(tool.name));
            const agyMode: 'plan' | 'ask' | 'auto-edit' = writeTools.length === 0
                ? 'plan'
                : writeTools.every((tool) => !tool.requiresApproval)
                    ? 'auto-edit'
                    : 'ask';
            const agySession = new AntigravityPersistentSession(
                resolved.binaryPath,
                cwd,
                dataDir,
                agyAuthConfig,
                env,
            );
            try {
                const handle = await agySession.startTurn({
                    prompt: assignment.prompt,
                    cwd,
                    mode: agyMode,
                    model: definition.model,
                    reasoningEffort: definition.reasoningEffort,
                    nativeSessionId: record.nativeSessionId,
                    additionalContext: settings,
                    mcpBridge: { url: bridge.url, token: bridge.token, timeoutMs: 120_000 },
                    allowedTools: tools.map((tool) => tool.name),
                    env,
                    signal,
                }, {
                    onEvent: handleChildEvent,
                    onApprovalRequest: async (req) => {
                        const callId = req.requestId || randomUUID();
                        const decisions = await assignment.approvals.requestApproval(
                            randomUUID(),
                            [{ id: callId, name: req.toolName, arguments: req.args, argumentsJson: JSON.stringify(req.args) }],
                            source,
                            signal,
                        );
                        return { approved: Boolean(decisions[callId]) };
                    },
                    onQuestionRequest: async () => ({ answers: {}, cancelled: true }),
                });
                const done = await handle.done;
                result = { exitCode: done.exitCode, stderr: done.stderr };
            } finally {
                await agySession.dispose().catch(() => undefined);
            }
        } else {
            result = await runCliEngineTurn({
                engineId: engine,
                binary: config.customPaths?.[engine],
                dataDir,
                cwd,
                prompt: engine === 'claude' ? assignment.prompt : `${settings}\n\n${assignment.prompt}`,
                appendSystemPrompt: engine === 'claude' ? settings : undefined,
                mode: engine === 'claude' ? claudeMode : (writeToolsAssigned.length > 0 ? 'auto-edit' : 'plan'),
                model: definition.model,
                reasoningEffort: definition.reasoningEffort,
                nativeSessionId: record.nativeSessionId,
                archived: true,
                restrictedChild: true,
                disableProjectConfig: true,
                claudeNativeTools,
                ...(engine === 'claude' ? { claudeAllowedTools: claudeNativeTools } : {}),
                hasManagedMcpConfig: engine === 'claude' ? hasClaudeManagedMcpConfig() : undefined,
                mcpConfigPath,
                codexConfigOverrides,
                env,
                signal,
                onEvent: handleChildEvent,
            });
        }
        flushPendingToolCalls();
        if (error || result.exitCode !== 0 || !output.trim()) {
            const detail = redactAntigravitySecrets(
                (error || result.stderr || 'The native engine returned no report.').replaceAll(bridge.token, '[redacted]'),
                [agyAuthConfig?.apiKey, bridge.token],
            );
            collector.finish(signal.aborted ? 'cancelled' : 'error');
            throw new Error(detail.trim().slice(0, 1600));
        }
        collector.finish('done', output.trim());
        record.rows.push({ role: 'assistant', content: output });
        return output;
    } finally {
        record.rows = boundSubagentHistory(record.rows);
        await Promise.all([
            bridge.close(),
            assignment.checkpoint(),
            ...(mcpConfigPath ? [rm(mcpConfigPath, { force: true })] : []),
        ]);
    }
}
