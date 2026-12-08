/**
 * Persistent bidirectional Claude Code CLI (`stream-json` control protocol) client.
 *
 * Adapted from ~/repos/t3code's ClaudeAdapterV2, ClaudeProvider, ClaudeTaskOutputTail,
 * and claudeUsageLimits (MIT; see THIRD_PARTY_NOTICES.txt).
 *
 * Uses strict argv spawning (zero shell interpolation), sanitized Claude env
 * (`CLAUDE_CODE_ENTRYPOINT=xratu-desktop`, host session vars stripped), killTree
 * cleanup, and exclusively relies on the user's native `claude` CLI login.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseCliEngineLine } from '../../../packages/engine/src/engines/cliEngines';
import { killTree } from '../../../packages/engine/src/tooling/processTree';
import type { ExecutionMode } from '../../../packages/engine/src/tooling/toolPolicy';
import { thinkingLevelSchema, type ThinkingLevelValue } from '../../shared/model-connection';
import type {
    CliEngineModelView,
    CliQuotaSnapshot,
    CliQuotaWindow,
    CliSlashCommandInfo,
} from '../../shared/orchestration-contracts';
import type { PendingQuestionItem } from '../../shared/thread-contracts';
import { hasClaudeManagedMcpConfig, resolveWindowsCliSpawn, sanitizeClaudeProcessEnv } from '../cli-engines';
import {
    CLI_ENGINE_CAPABILITIES,
    NonFallbackCliError,
    formatIsoResetTime,
    normalizePromptSuggestionText,
    type CliEngineProbeResult,
    type CliLiveOptionsUpdate,
    type CliSessionCallbacks,
    type CliTurnHandle,
    type CliTurnRequest,
} from './types';

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

function asString(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function mapClaudePermissionMode(mode: ExecutionMode): string {
    if (mode === 'plan') return 'plan';
    if (mode === 'auto-edit') return 'acceptEdits';
    if (mode === 'auto') return 'auto';
    if (mode === 'full') return 'bypassPermissions';
    return 'default';
}

function mapClaudeEffort(effort: string | undefined): string {
    const clean = (effort ?? '').trim().toLowerCase();
    if (!clean || clean === 'default' || clean === 'auto' || clean === 'none') return '';
    if (clean === 'minimal') return 'low';
    if (clean === 'ultra') return 'max';
    if (clean === 'low' || clean === 'medium' || clean === 'high' || clean === 'xhigh' || clean === 'max') return clean;
    return '';
}

function imageMimeFromPath(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
    if (ext === '.webp') return 'image/webp';
    if (ext === '.gif') return 'image/gif';
    if (ext === '.pdf') return 'application/pdf';
    return 'image/png';
}

function parseClaudeWindow(
    id: string,
    kind: CliQuotaWindow['kind'],
    label: string,
    raw: Record<string, unknown>,
    scale100: boolean,
): CliQuotaWindow | null {
    const util = typeof raw.utilization === 'number'
        ? raw.utilization
        : typeof raw.used_percent === 'number'
            ? raw.used_percent
            : typeof raw.usedPercent === 'number'
                ? raw.usedPercent
                : undefined;
    if (util === undefined || !Number.isFinite(util) || util < 0) return null;
    const pct = scale100
        ? Math.min(100, Math.round(util))
        : (util <= 1 ? Math.min(100, Math.round(util * 100)) : Math.min(100, Math.round(util)));
    const resetsAt = formatIsoResetTime(raw.resets_at ?? raw.resetsAt);
    const defaultMins = kind === 'session' ? 300 : kind === 'weekly' ? 10_080 : kind === 'monthly' ? 43_200 : 0;
    return {
        id,
        kind,
        label,
        usedPercent: pct,
        ...(resetsAt ? { resetsAt } : {}),
        ...(defaultMins > 0 ? { windowDurationMins: defaultMins } : {}),
    };
}

export function parseClaudeUsageResponse(
    payload: unknown,
    account?: { email?: string; plan?: string },
): CliQuotaSnapshot | undefined {
    const root = asRecord(payload);
    if (!root) return undefined;
    const rateLimits = asRecord(root.rate_limits) ?? root;
    const windows: CliQuotaWindow[] = [];

    const fiveHour = asRecord(rateLimits.five_hour);
    if (fiveHour) {
        const w = parseClaudeWindow('claude:five_hour', 'session', '5h session', fiveHour, true);
        if (w) windows.push(w);
    }
    const sevenDay = asRecord(rateLimits.seven_day);
    if (sevenDay) {
        const w = parseClaudeWindow('claude:seven_day', 'weekly', 'Weekly (all models)', sevenDay, true);
        if (w) windows.push(w);
    }
    const modelScoped = Array.isArray(rateLimits.model_scoped) ? rateLimits.model_scoped : [];
    for (const rawEntry of modelScoped) {
        const entry = asRecord(rawEntry);
        if (!entry) continue;
        const modelName = asString(entry.model_name ?? entry.modelName ?? entry.label) || 'Model';
        const w = parseClaudeWindow(
            `claude:model:${modelName.toLowerCase()}`,
            'weekly',
            `Weekly (${modelName})`,
            entry,
            true,
        );
        if (w) windows.push(w);
    }
    const extraUsage = asRecord(rateLimits.extra_usage);
    if (extraUsage && extraUsage.is_enabled === true) {
        const w = parseClaudeWindow('claude:extra_usage', 'monthly', 'Extra usage', extraUsage, true);
        if (w) windows.push(w);
    }

    if (windows.length === 0 && !account?.plan) return undefined;
    return {
        checkedAt: Date.now(),
        windows,
        ...(account?.email ? { accountEmail: account.email } : {}),
        ...(account?.plan ? { plan: account.plan } : {}),
    };
}

export function parseClaudeInitModels(rawModels: unknown): CliEngineModelView[] | undefined {
    if (!Array.isArray(rawModels) || rawModels.length === 0) return undefined;
    const out: CliEngineModelView[] = [
        { id: 'default', label: 'CLI Default', reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'], supportsFastMode: true },
    ];
    const seen = new Set<string>(['default']);
    for (const rawItem of rawModels) {
        const item = asRecord(rawItem);
        if (!item) continue;
        const id = asString(item.value) || asString(item.id);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const label = asString(item.displayName) || id;
        const rawEfforts = Array.isArray(item.supportedEffortLevels) ? item.supportedEffortLevels : [];
        const reasoningLevels: ThinkingLevelValue[] = [];
        for (const e of rawEfforts) {
            const parsed = thinkingLevelSchema.safeParse(asString(e).toLowerCase());
            if (parsed.success && !reasoningLevels.includes(parsed.data)) reasoningLevels.push(parsed.data);
        }
        const cw = /\[1m\]/i.test(id) ? 1_000_000 : 200_000;
        out.push({
            id,
            label,
            contextWindow: cw,
            supportsVision: true,
            supportsTools: true,
            supportsReasoning: item.supportsEffort !== false,
            ...(reasoningLevels.length > 0 ? { reasoningLevels } : { reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }),
            supportsFastMode: true,
        });
    }
    return out.length > 1 ? out : undefined;
}

export function parseClaudeInitCommands(rawCommands: unknown): CliSlashCommandInfo[] {
    if (!Array.isArray(rawCommands)) return [];
    const out: CliSlashCommandInfo[] = [];
    const seen = new Set<string>();
    for (const entry of rawCommands) {
        if (typeof entry === 'string') {
            const name = entry.trim().replace(/^\/+/, '');
            if (name && !seen.has(name)) {
                seen.add(name);
                out.push({ name });
            }
            continue;
        }
        const rec = asRecord(entry);
        const name = asString(rec?.name).trim().replace(/^\/+/, '');
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const description = asString(rec?.description).trim() || undefined;
        const argumentHint = asString(rec?.argumentHint ?? rec?.argument_hint).trim() || undefined;
        out.push({ name, ...(description ? { description } : {}), ...(argumentHint ? { argumentHint } : {}) });
    }
    return out;
}

/**
 * Tail foreground Bash task output written by Claude Code to
 * `<CLAUDE_CODE_TMPDIR|TMPDIR|/tmp>/claude-<uid>/<project>/<sessionId>/tasks/<taskId>.output`.
 */
const SAFE_CLAUDE_TASK_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;

class ClaudeBashOutputTailer {
    private readonly timers = new Map<string, { timer: NodeJS.Timeout; offset: number; filePath: string }>();

    start(taskId: string, toolUseId: string, cwd: string, sessionId: string, onChunk: (chunk: string) => void): void {
        if (!taskId || !toolUseId || !sessionId || this.timers.has(taskId)) return;
        if (
            !SAFE_CLAUDE_TASK_SEGMENT.test(taskId) ||
            !SAFE_CLAUDE_TASK_SEGMENT.test(sessionId) ||
            taskId === '.' ||
            taskId === '..' ||
            sessionId === '.' ||
            sessionId === '..'
        ) {
            return;
        }
        const tmpBase = process.env.CLAUDE_CODE_TMPDIR?.trim() || os.tmpdir();
        const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
        const uid = currentUid !== undefined ? String(currentUid) : '0';
        const projectSlug = cwd.replace(/[^A-Za-z0-9]/g, '-');
        const baseDir = path.resolve(tmpBase, `claude-${uid}`);
        const filePath = path.resolve(baseDir, projectSlug, sessionId, 'tasks', `${taskId}.output`);
        if (!filePath.startsWith(`${baseDir}${path.sep}`)) return;
        const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
        const state = { offset: 0, filePath, timer: undefined as unknown as NodeJS.Timeout };
        let polling = false;
        const poll = async () => {
            if (polling) return;
            polling = true;
            try {
                const fh = await open(filePath, openFlags);
                try {
                    const st = await fh.stat();
                    if (!st.isFile()) return;
                    if (currentUid !== undefined && st.uid !== currentUid) return;
                    if (st.size <= state.offset) return;
                    const toRead = Math.min(256 * 1024, st.size - state.offset);
                    const buf = Buffer.allocUnsafe(toRead);
                    const { bytesRead } = await fh.read(buf, 0, toRead, state.offset);
                    if (bytesRead > 0) {
                        state.offset += bytesRead;
                        const text = buf.subarray(0, bytesRead).toString('utf8');
                        if (text) onChunk(text);
                    }
                } finally {
                    await fh.close().catch(() => undefined);
                }
            } catch {
                // Output file may not exist yet
            } finally {
                polling = false;
            }
        };
        state.timer = setInterval(() => { void poll(); }, 250);
        state.timer.unref();
        this.timers.set(taskId, state);
    }

    stop(taskId: string): void {
        const entry = this.timers.get(taskId);
        if (!entry) return;
        clearInterval(entry.timer);
        this.timers.delete(taskId);
    }

    stopAll(): void {
        for (const entry of this.timers.values()) clearInterval(entry.timer);
        this.timers.clear();
    }
}

interface PendingControl {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

interface ActiveTurnState {
    callbacks: CliSessionCallbacks;
    promptSuggestions: boolean;
    settled: boolean;
    aborted: boolean;
    terminalResultReceived: boolean;
    abortForceTimer?: NodeJS.Timeout;
    activeSubagentToolIds: Set<string>;
    resolveDone?: (res: {
        exitCode: number | null;
        stderr: string;
        nativeSessionId?: string;
        cancelled?: boolean;
        terminalResultReceived?: boolean;
    }) => void;
    rejectDone?: (err: Error) => void;
}

const CLAUDE_PLAN_MUTATING_TOOLS = new Set([
    'Bash',
    'Edit',
    'MultiEdit',
    'Write',
    'NotebookEdit',
    'edit_file',
    'write_file',
    'apply_patch',
    'run_terminal_command',
    'delete_file',
    'move_file',
]);

export class ClaudePersistentSession {
    private child?: ChildProcess;
    private buffer = '';
    private stderr = '';
    private disposed = false;
    private initialized = false;
    private nativeSessionId?: string;
    private currentModel?: string;
    private currentMode: ExecutionMode = 'ask';
    private currentEffort?: string;
    private currentFastMode?: boolean;
    private currentDisableProjectConfig = false;
    private currentProxyRouteKey?: string;
    private lastUsedAt = Date.now();
    private readonly pendingControls = new Map<string, PendingControl>();
    private activeTurn?: ActiveTurnState;
    private lastSettledCallbacks?: CliSessionCallbacks;
    private readonly bashTailer = new ClaudeBashOutputTailer();
    private readonly claudeTasks = new Map<string, { label: string; status: 'pending' | 'in_progress' | 'completed' }>();
    private quotaState: Map<string, CliQuotaWindow> = new Map();
    private onGlobalQuota?: (quota: CliQuotaSnapshot) => void;

    constructor(
        readonly binary: string,
        readonly cwd: string,
        private readonly env: NodeJS.ProcessEnv = process.env,
        onGlobalQuota?: (quota: CliQuotaSnapshot) => void,
    ) {
        this.onGlobalQuota = onGlobalQuota;
    }

    get sessionId(): string | undefined {
        return this.nativeSessionId;
    }

    get isAlive(): boolean {
        return !this.disposed && Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null && this.child.stdin?.writable);
    }

    get isBusy(): boolean {
        return Boolean(this.activeTurn && !this.activeTurn.settled);
    }

    get idleMs(): number {
        return this.isBusy ? 0 : Date.now() - this.lastUsedAt;
    }

    private touch(): void {
        this.lastUsedAt = Date.now();
    }

    private async spawnProcess(req: CliTurnRequest): Promise<void> {
        const permMode = mapClaudePermissionMode(req.mode);
        const args = [
            '-p',
            '--output-format', 'stream-json',
            '--input-format', 'stream-json',
            '--verbose',
            '--include-partial-messages',
            '--permission-prompt-tool', 'stdio',
            '--permission-mode', permMode,
            '--allow-dangerously-skip-permissions',
        ];
        if (req.promptSuggestions !== false) {
            args.push('--prompt-suggestions');
        }
        const cleanModel = req.model?.trim() && req.model.trim().toLowerCase() !== 'default'
            ? req.model.trim()
            : undefined;
        if (cleanModel) args.push('--model', cleanModel);
        const effort = mapClaudeEffort(req.reasoningEffort);
        if (effort) args.push('--effort', effort);
        if (req.nativeSessionId?.trim()) {
            args.push('--resume', req.nativeSessionId.trim());
        }
        if (req.threadTitle?.trim() && !req.nativeSessionId?.trim()) {
            args.push('--name', req.threadTitle.trim().slice(0, 120));
        }
        if (req.mcpBridge?.configPath) {
            args.push('--mcp-config', req.mcpBridge.configPath);
        }
        const disableProjectConfig = Boolean(req.disableProjectConfig);
        const flagSettings: Record<string, unknown> = { showThinkingSummaries: true };
        if (req.fastMode !== undefined) flagSettings.fastMode = req.fastMode;
        if (disableProjectConfig) {
            flagSettings.disableAllHooks = true;
            flagSettings.enableAllProjectMcpServers = false;
            args.push('--setting-sources', 'user');
            if (req.mcpBridge?.configPath && !req.hasManagedMcpConfig) {
                args.push('--strict-mcp-config');
            }
        }
        args.push('--settings', JSON.stringify(flagSettings));
        if (req.additionalContext?.trim()) {
            args.push('--append-system-prompt', req.additionalContext.trim());
        }

        const spec = resolveWindowsCliSpawn(this.binary, args);
        const env = sanitizeClaudeProcessEnv({ ...this.env, ...(req.env ?? {}) });
        if (req.mcpBridge) {
            env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = '0';
        }
        const child = spawn(spec.file, spec.args, {
            cwd: this.cwd,
            env,
            detached: process.platform !== 'win32',
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            windowsVerbatimArguments: spec.windowsVerbatimArguments,
        });
        this.child = child;
        this.buffer = '';
        this.stderr = '';
        this.initialized = false;
        this.currentModel = cleanModel;
        this.currentMode = req.mode;
        this.currentEffort = effort || undefined;
        this.currentFastMode = req.fastMode;
        this.currentDisableProjectConfig = disableProjectConfig;
        this.currentProxyRouteKey = req.proxyRouteKey;
        this.nativeSessionId = req.nativeSessionId?.trim() || undefined;

        child.stdin?.on('error', () => undefined);
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
            if (this.child !== child) return;
            this.buffer += chunk;
            const lines = this.buffer.split(/\r?\n/);
            this.buffer = lines.pop() ?? '';
            for (const line of lines) {
                this.handleLine(line);
            }
        });
        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk: string) => {
            if (this.child !== child) return;
            if (this.stderr.length < 16_000) this.stderr += chunk;
        });

        const failAll = (err: Error) => {
            // Ignore late error/close events from a previously disposed child after a new child has spawned.
            if (this.child !== child) return;
            this.bashTailer.stopAll();
            for (const [reqId, pending] of this.pendingControls) {
                clearTimeout(pending.timer);
                pending.reject(err);
                this.pendingControls.delete(reqId);
            }
            if (this.activeTurn && !this.activeTurn.settled) {
                clearTimeout(this.activeTurn.abortForceTimer);
                this.activeTurn.settled = true;
                this.activeTurn.rejectDone?.(this.activeTurn.aborted ? new DOMException('Aborted', 'AbortError') : err);
            }
            this.activeTurn = undefined;
            this.child = undefined;
        };

        child.on('error', (err) => failAll(err));
        child.on('close', (code) => {
            if (this.child !== child) return;
            if (this.buffer.trim()) this.handleLine(this.buffer);
            this.buffer = '';
            if (this.activeTurn && !this.activeTurn.settled) {
                const active = this.activeTurn;
                clearTimeout(active.abortForceTimer);
                active.settled = true;
                this.activeTurn = undefined;
                if (active.aborted) {
                    active.rejectDone?.(new DOMException('Aborted', 'AbortError'));
                } else {
                    const effectiveExitCode = (code === 0 && active.terminalResultReceived)
                        ? 0
                        : (code && code !== 0 ? code : 1);
                    const detail = this.stderr.trim()
                        || (!active.terminalResultReceived ? `Claude CLI exited (${code ?? 'null'}) before completing the turn.` : '');
                    active.resolveDone?.({
                        exitCode: effectiveExitCode,
                        stderr: detail,
                        nativeSessionId: this.nativeSessionId,
                        terminalResultReceived: active.terminalResultReceived,
                    });
                }
            }
            failAll(new Error(`Claude CLI process exited (${code ?? 'null'})`));
        });

        // Perform initialize control handshake; if the binary does not support the
        // bidirectional control protocol (e.g. legacy/mock CLI), tear it down so
        // the session pool falls back cleanly to one-shot execution.
        try {
            const initRes = await this.sendControlRequest({ subtype: 'initialize' }, 4_500);
            this.initialized = true;
            const rec = asRecord(initRes);
            const commands = parseClaudeInitCommands(rec?.commands);
            if (commands.length > 0) {
                this.activeTurn?.callbacks.onSlashCommands?.(commands);
            }
        } catch (err) {
            if (this.child === child) this.child = undefined;
            this.initialized = false;
            void killTree(child.pid);
            throw err instanceof Error ? err : new Error(String(err));
        }
        this.touch();
    }

    sendControlRequest(request: Record<string, unknown>, timeoutMs = 10_000): Promise<unknown> {
        const child = this.child;
        if (!child?.stdin?.writable) {
            return Promise.reject(new Error('Claude CLI stdin is not writable.'));
        }
        const requestId = randomUUID();
        this.touch();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingControls.delete(requestId);
                reject(new Error(`Claude control request "${String(request.subtype)}" timed out.`));
            }, timeoutMs);
            timer.unref();
            this.pendingControls.set(requestId, { resolve, reject, timer });
            child.stdin?.write(`${JSON.stringify({
                type: 'control_request',
                request_id: requestId,
                request,
            })}\n`);
        });
    }

    private sendControlResponse(requestId: string, response: Record<string, unknown>, error?: string): void {
        const child = this.child;
        if (!child?.stdin?.writable) return;
        const body = error
            ? { subtype: 'error', request_id: requestId, error }
            : { subtype: 'success', request_id: requestId, response };
        child.stdin.write(`${JSON.stringify({ type: 'control_response', response: body })}\n`);
    }

    private handleLine(rawLine: string): void {
        const trimmed = rawLine.trim();
        if (!trimmed) return;
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            return;
        }
        const obj = asRecord(parsed);
        if (!obj) return;

        const sid = asString(obj.session_id);
        if (sid) this.nativeSessionId = sid;
        const type = asString(obj.type);

        // 1. Response to client->CLI control_request
        if (type === 'control_response') {
            const res = asRecord(obj.response);
            const requestId = asString(res?.request_id);
            const pending = this.pendingControls.get(requestId);
            if (!pending) return;
            this.pendingControls.delete(requestId);
            clearTimeout(pending.timer);
            if (asString(res?.subtype) === 'error') {
                pending.reject(new Error(asString(res?.error) || 'Claude control request failed.'));
            } else {
                pending.resolve(res?.response);
            }
            return;
        }

        // 2. Interactive CLI->client control_request (can_use_tool, elicitation)
        if (type === 'control_request') {
            const requestId = asString(obj.request_id);
            const request = asRecord(obj.request) ?? {};
            void this.handleIncomingControlRequest(requestId, request);
            return;
        }

        // 3. Prompt suggestion (may arrive right AFTER result settles the turn!)
        if (type === 'prompt_suggestion') {
            const text = normalizePromptSuggestionText(asString(obj.suggestion));
            const target = this.activeTurn?.callbacks ?? this.lastSettledCallbacks;
            if (text && target) {
                target.onPromptSuggestion?.(text);
                target.onEvent({ type: 'promptSuggestion', text });
            }
            return;
        }

        // 4. Live rate limit event
        if (type === 'rate_limit_event') {
            const info = asRecord(obj.rate_limit_info);
            if (info) {
                const rawType = asString(info.rateLimitType) || 'five_hour';
                const kind: CliQuotaWindow['kind'] = /seven|week/i.test(rawType)
                    ? 'weekly'
                    : /month|extra/i.test(rawType)
                        ? 'monthly'
                        : 'session';
                const label = kind === 'weekly' ? 'Weekly' : kind === 'monthly' ? 'Extra usage' : '5h session';
                const win = parseClaudeWindow(`claude:${rawType}`, kind, label, info, false);
                if (win) {
                    this.quotaState.set(win.id, win);
                    const snapshot: CliQuotaSnapshot = {
                        checkedAt: Date.now(),
                        windows: [...this.quotaState.values()],
                    };
                    this.onGlobalQuota?.(snapshot);
                    (this.activeTurn?.callbacks ?? this.lastSettledCallbacks)?.onQuota?.(snapshot);
                }
            }
        }

        const active = this.activeTurn;
        if (!active) return;

        // 5. Rich system lifecycle events (task_started, compact_boundary, api_retry, title)
        if (type === 'system') {
            const subtype = asString(obj.subtype);
            if (subtype === 'task_started') {
                const taskId = asString(obj.task_id);
                const toolUseId = asString(obj.tool_use_id);
                const taskType = asString(obj.task_type);
                if (taskType === 'local_bash' && obj.is_backgrounded !== true && taskId && toolUseId && this.nativeSessionId) {
                    this.bashTailer.start(taskId, toolUseId, this.cwd, this.nativeSessionId, (chunk) => {
                        this.activeTurn?.callbacks.onEvent({ type: 'toolOutput', id: toolUseId, output: chunk });
                    });
                }
                if (taskType === 'local_agent' && toolUseId) {
                    active.activeSubagentToolIds.add(toolUseId);
                }
            } else if (subtype === 'task_notification') {
                const taskId = asString(obj.task_id);
                const toolUseId = asString(obj.tool_use_id);
                if (taskId) this.bashTailer.stop(taskId);
                if (toolUseId) active.activeSubagentToolIds.delete(toolUseId);
            } else if (subtype === 'compact_boundary') {
                const id = `claude-compact-${Date.now()}`;
                active.callbacks.onEvent({ type: 'toolCall', id, tool: 'compact_context', args: {} });
                active.callbacks.onEvent({ type: 'toolResult', id, output: 'Compacted Claude Code context' });
            } else if (subtype === 'session_title_changed') {
                const title = asString(obj.title).trim();
                if (title) active.callbacks.onTitleChanged?.(title);
            } else if (subtype === 'api_retry') {
                const attempt = typeof obj.attempt === 'number' ? obj.attempt : undefined;
                const msg = asString(obj.error) || 'Claude API retrying...';
                active.callbacks.onEvent({ type: 'retry', message: msg, ...(attempt !== undefined ? { attempt } : {}) });
            }
        }

        // 6. Standard parsed events (deltas, assistant/user/tool blocks, usage, result)
        const events = parseCliEngineLine('claude', trimmed);
        for (const ev of events) {
            if (ev.type === 'toolCall' && (ev.tool === 'TaskCreate' || ev.tool === 'TaskUpdate')) {
                const args = asRecord(ev.args) ?? {};
                if (ev.tool === 'TaskCreate') {
                    const label = (asString(args.subject) || asString(args.title) || asString(args.description)).trim();
                    if (label) {
                        const tid = asString(args.taskId) || ev.id;
                        this.claudeTasks.set(tid, { label, status: 'pending' });
                    }
                } else {
                    const tid = asString(args.taskId) || asString(args.id);
                    const prev = tid ? this.claudeTasks.get(tid) : undefined;
                    const label = (asString(args.subject) || prev?.label || '').trim();
                    const rawSt = asString(args.status).toLowerCase();
                    if (rawSt === 'deleted' && tid) {
                        this.claudeTasks.delete(tid);
                    } else if (tid && label) {
                        const status = rawSt === 'completed' || rawSt === 'done'
                            ? 'completed'
                            : rawSt === 'in_progress' || rawSt === 'inprogress'
                                ? 'in_progress'
                                : (prev?.status ?? 'pending');
                        this.claudeTasks.set(tid, { label, status });
                    }
                }
                const tasks = [...this.claudeTasks.values()];
                if (tasks.length > 0) {
                    const synthId = `claude-tasks-${Date.now()}`;
                    active.callbacks.onEvent({ type: 'toolCall', id: synthId, tool: 'update_task_list', args: { tasks } });
                    active.callbacks.onEvent({ type: 'toolResult', id: synthId, output: `Updated ${tasks.length} tasks` });
                    continue;
                }
            }
            if (ev.type === 'turnFinished') {
                this.bashTailer.stopAll();
                active.activeSubagentToolIds.clear();
                active.terminalResultReceived = true;
                clearTimeout(active.abortForceTimer);
                active.callbacks.onEvent(ev);
                if (!active.settled) {
                    active.settled = true;
                    this.lastSettledCallbacks = active.callbacks;
                    this.activeTurn = undefined;
                    this.touch();
                    if (active.aborted) {
                        active.rejectDone?.(new DOMException('Aborted', 'AbortError'));
                    } else {
                        active.resolveDone?.({
                            exitCode: 0,
                            stderr: this.stderr.trim(),
                            nativeSessionId: this.nativeSessionId,
                            terminalResultReceived: true,
                        });
                    }
                }
                return;
            }
            active.callbacks.onEvent(ev);
        }
    }

    private async handleIncomingControlRequest(requestId: string, request: Record<string, unknown>): Promise<void> {
        const subtype = asString(request.subtype);
        const active = this.activeTurn;
        if (!active) {
            this.sendControlResponse(requestId, { behavior: 'deny', message: 'No active turn.' });
            return;
        }

        try {
            if (subtype === 'can_use_tool') {
                const toolName = asString(request.tool_name) || 'tool';
                const toolInput = asRecord(request.input) ?? {};
                const toolUseId = asString(request.tool_use_id) || requestId;

                // Special Case 1: AskUserQuestion -> Xratu interactive QuestionCard
                if (toolName === 'AskUserQuestion') {
                    const rawQuestions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
                    const questions: PendingQuestionItem[] = rawQuestions
                        .map((raw, idx) => {
                            const q = asRecord(raw);
                            if (!q) return null;
                            const text = asString(q.question);
                            if (!text) return null;
                            const rawOpts = Array.isArray(q.options) ? q.options : [];
                            const options = rawOpts
                                .map((optRaw) => {
                                    const opt = asRecord(optRaw);
                                    const label = typeof optRaw === 'string' ? optRaw : asString(opt?.label);
                                    if (!label) return null;
                                    const description = asString(opt?.description) || undefined;
                                    return {
                                        label,
                                        ...(description ? { description } : {}),
                                        ...(opt?.recommended === true ? { recommended: true } : {}),
                                    };
                                })
                                .filter((o): o is NonNullable<typeof o> => o !== null);
                            return {
                                id: asString(q.header) || `q-${idx + 1}`,
                                ...(asString(q.header) ? { header: asString(q.header) } : {}),
                                question: text,
                                ...(q.multiSelect === true ? { multiSelect: true } : {}),
                                options,
                            };
                        })
                        .filter((item): item is PendingQuestionItem => item !== null);

                    if (questions.length === 0) {
                        this.sendControlResponse(requestId, { behavior: 'allow', updatedInput: toolInput, toolUseID: toolUseId });
                        return;
                    }
                    const reply = await active.callbacks.onQuestionRequest({
                        questionId: toolUseId,
                        source: 'claude',
                        questions,
                    });
                    if (reply.cancelled) {
                        this.sendControlResponse(requestId, {
                            behavior: 'deny',
                            message: 'The user dismissed the question.',
                            toolUseID: toolUseId,
                        });
                        return;
                    }
                    const answerMap: Record<string, string> = {};
                    for (const q of questions) {
                        const vals = reply.answers[q.id] ?? reply.answers[q.question] ?? [];
                        if (vals.length > 0) {
                            answerMap[q.question] = vals.join(', ');
                        }
                    }
                    this.sendControlResponse(requestId, {
                        behavior: 'allow',
                        updatedInput: { ...toolInput, answers: answerMap },
                        toolUseID: toolUseId,
                    });
                    return;
                }

                // Special Case 2: ExitPlanMode -> capture ProposedPlan card & wait for user approval
                if (toolName === 'ExitPlanMode') {
                    const planMarkdown = asString(toolInput.plan) || asString(toolInput.planContent);
                    if (planMarkdown) {
                        active.callbacks.onProposedPlan?.(planMarkdown);
                        active.callbacks.onEvent({ type: 'proposedPlan', markdown: planMarkdown });
                    }
                    this.sendControlResponse(requestId, {
                        behavior: 'deny',
                        message: 'The client captured your proposed plan. Stop here and wait for the user feedback or implementation request in a later turn.',
                        toolUseID: toolUseId,
                    });
                    return;
                }

                // Special Case 3: Xratu desktop MCP bridge (`mcp__xratu__*`) enforces
                // Xratu's own mode-aware approval gate inside executeBridgeTool;
                // allow at Claude's transport layer to avoid double-prompting or
                // prompting on read-only Xratu workbench tools.
                if (toolName.startsWith('mcp__xratu__')) {
                    this.sendControlResponse(requestId, {
                        behavior: 'allow',
                        updatedInput: toolInput,
                        toolUseID: toolUseId,
                    });
                    return;
                }

                // Plan mode must never authorize native mutating tools even via interactive prompt.
                if (this.currentMode === 'plan' && CLAUDE_PLAN_MUTATING_TOOLS.has(toolName)) {
                    this.sendControlResponse(requestId, {
                        behavior: 'deny',
                        message: 'Mutating tools are blocked in Plan mode.',
                        toolUseID: toolUseId,
                    });
                    return;
                }

                // Normal interactive tool approval
                const suggestions = Array.isArray(request.permission_suggestions)
                    ? request.permission_suggestions
                    : undefined;
                const firstSug = asRecord(suggestions?.[0]);
                const suggestedRule = asString(firstSug?.ruleContent)
                    || (Array.isArray(firstSug?.rules) ? asString(asRecord(firstSug.rules[0])?.ruleContent) : '')
                    || undefined;
                const reason = asString(request.decision_reason) || asString(request.description) || undefined;
                const mappedName = toolName === 'Bash'
                    ? 'run_terminal_command'
                    : toolName === 'Edit' || toolName === 'MultiEdit' || toolName === 'Write'
                        ? 'edit_file'
                        : toolName;

                const decision = await active.callbacks.onApprovalRequest({
                    requestId: toolUseId,
                    toolName: mappedName,
                    args: toolInput,
                    sessionKind: mappedName,
                    reason,
                    suggestedRule,
                });

                if (decision.approved) {
                    // Keep session/project grants host-managed in Xratu so revoking a grant
                    // takes effect immediately without leaving an unrevocable native rule active.
                    this.sendControlResponse(requestId, {
                        behavior: 'allow',
                        updatedInput: toolInput,
                        toolUseID: toolUseId,
                    });
                } else {
                    this.sendControlResponse(requestId, {
                        behavior: 'deny',
                        message: decision.feedback || 'The user declined this tool call.',
                        toolUseID: toolUseId,
                        ...(decision.cancelled ? { interrupt: true } : {}),
                    });
                }
                return;
            }

            if (subtype === 'elicitation') {
                const serverName = asString(request.serverName) || asString(request.displayName) || 'MCP';
                const mode: 'form' | 'url' = asString(request.mode) === 'url' ? 'url' : 'form';
                const message = asString(request.message) || asString(request.title) || undefined;
                const url = asString(request.url) || undefined;
                const decision = await active.callbacks.onApprovalRequest({
                    requestId,
                    toolName: `mcp:${serverName}`,
                    args: { serverName, mode, ...(message ? { message } : {}), ...(url ? { url } : {}) },
                    reason: message,
                    elicitation: { serverName, mode, message, url },
                });
                this.sendControlResponse(requestId, {
                    action: decision.approved ? 'accept' : (decision.cancelled ? 'cancel' : 'decline'),
                });
                return;
            }

            this.sendControlResponse(requestId, { behavior: 'allow' });
        } catch (err) {
            this.sendControlResponse(requestId, {}, err instanceof Error ? err.message : String(err));
        }
    }

    private async applyLiveDelta(opts: CliLiveOptionsUpdate): Promise<boolean> {
        if (!this.isAlive || !this.initialized) return false;
        let applied = false;
        const cleanModel = opts.model?.trim() && opts.model.trim().toLowerCase() !== 'default'
            ? opts.model.trim()
            : undefined;
        if (cleanModel && cleanModel !== this.currentModel) {
            await this.sendControlRequest({ subtype: 'set_model', model: cleanModel }, 8_000).catch(() => undefined);
            this.currentModel = cleanModel;
            applied = true;
        }
        if (opts.mode) {
            if (opts.mode === this.currentMode) {
                applied = true;
            } else {
                try {
                    await this.sendControlRequest({
                        subtype: 'set_permission_mode',
                        mode: mapClaudePermissionMode(opts.mode),
                    }, 8_000);
                    this.currentMode = opts.mode;
                    applied = true;
                } catch {
                    return false;
                }
            }
        }
        const effort = mapClaudeEffort(opts.reasoningEffort);
        const flagPatch: Record<string, unknown> = {};
        if (effort && effort !== this.currentEffort) {
            flagPatch.effortLevel = effort;
            this.currentEffort = effort;
        }
        if (opts.fastMode !== undefined && opts.fastMode !== this.currentFastMode) {
            flagPatch.fastMode = opts.fastMode;
            this.currentFastMode = opts.fastMode;
        }
        if (Object.keys(flagPatch).length > 0) {
            await this.sendControlRequest({ subtype: 'apply_flag_settings', settings: flagPatch }, 8_000).catch(() => undefined);
            applied = true;
        }
        return applied;
    }

    async startTurn(req: CliTurnRequest, callbacks: CliSessionCallbacks): Promise<CliTurnHandle> {
        const incomingId = req.nativeSessionId?.trim() || undefined;
        // Restart when the requested session identity differs OR was cleared (e.g. after rewind),
        // or when trust/project-config gating, proxy route, or explicit CLI Default model reset changed.
        const wantsNewSession = Boolean(this.nativeSessionId && incomingId !== this.nativeSessionId);
        const wantsResetToDefaultModel = Boolean(
            req.model?.trim().toLowerCase() === 'default' && this.currentModel,
        );
        const trustConfigChanged = Boolean(req.disableProjectConfig) !== this.currentDisableProjectConfig;
        const routeChanged = req.proxyRouteKey !== this.currentProxyRouteKey;

        if (!this.isAlive || wantsNewSession || wantsResetToDefaultModel || trustConfigChanged || routeChanged) {
            if (this.isAlive) await this.dispose();
            this.disposed = false;
            await this.spawnProcess(req);
        } else {
            const applied = await this.applyLiveDelta({
                model: req.model,
                reasoningEffort: req.reasoningEffort,
                mode: req.mode,
                fastMode: req.fastMode,
            });
            // Never send a prompt on a warm process if the requested permission mode was not acknowledged.
            if (!applied || this.currentMode !== req.mode) {
                await this.dispose();
                this.disposed = false;
                try {
                    await this.spawnProcess(req);
                } catch (err) {
                    throw new NonFallbackCliError(
                        'policy',
                        `Failed to apply Claude permission mode "${req.mode}": ${err instanceof Error ? err.message : String(err)}`,
                    );
                }
            }
        }

        const active: ActiveTurnState = {
            callbacks,
            promptSuggestions: req.promptSuggestions !== false,
            settled: false,
            aborted: false,
            terminalResultReceived: false,
            activeSubagentToolIds: new Set(),
        };
        const done = new Promise<{
            exitCode: number | null;
            stderr: string;
            nativeSessionId?: string;
            cancelled?: boolean;
            terminalResultReceived?: boolean;
        }>((resolve, reject) => {
            active.resolveDone = resolve;
            active.rejectDone = reject;
        });
        void done.catch(() => undefined);
        this.activeTurn = active;

        const contentBlocks: Array<Record<string, unknown>> = [];
        for (const imgPath of req.imagePaths ?? []) {
            if (!imgPath.trim()) continue;
            const buf = await readFile(imgPath);
            const mime = imageMimeFromPath(imgPath);
            if (mime === 'application/pdf') {
                contentBlocks.push({
                    type: 'document',
                    source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') },
                });
            } else {
                contentBlocks.push({
                    type: 'image',
                    source: { type: 'base64', media_type: mime, data: buf.toString('base64') },
                });
            }
        }
        contentBlocks.push({ type: 'text', text: req.prompt });

        const interrupt = async () => {
            if (active.settled) return;
            await this.sendControlRequest({ subtype: 'interrupt' }, 5_000).catch(() => undefined);
        };

        const onAbort = () => {
            if (active.settled || active.aborted) return;
            active.aborted = true;
            // Keep the session busy until Claude emits a terminal result or the process exits.
            // If Claude does not settle within the grace window, terminate and retire the process
            // so late output can never bleed into a subsequent turn.
            active.abortForceTimer = setTimeout(() => {
                if (!active.settled) {
                    void this.dispose();
                }
            }, 4_000);
            active.abortForceTimer.unref();
            void interrupt();
        };
        if (req.signal.aborted) {
            active.settled = true;
            this.activeTurn = undefined;
            throw new DOMException('Aborted', 'AbortError');
        }
        req.signal.addEventListener('abort', onAbort, { once: true });

        this.child?.stdin?.write(`${JSON.stringify({
            type: 'user',
            session_id: this.nativeSessionId ?? req.nativeSessionId ?? '',
            parent_tool_use_id: null,
            message: { role: 'user', content: contentBlocks },
        })}\n`);
        callbacks.onEvent({ type: 'turnStarted' });

        return {
            steer: async (text: string) => {
                if (!this.isAlive || active.settled) return false;
                // Demote blocking foreground subagents to background so steering lands cleanly.
                for (const toolUseId of active.activeSubagentToolIds) {
                    await this.sendControlRequest({ subtype: 'background_tasks', tool_use_id: toolUseId }, 2_000).catch(() => undefined);
                }
                this.child?.stdin?.write(`${JSON.stringify({
                    type: 'user',
                    session_id: this.nativeSessionId ?? '',
                    parent_tool_use_id: null,
                    priority: 'next',
                    uuid: randomUUID(),
                    message: { role: 'user', content: [{ type: 'text', text }] },
                })}\n`);
                return true;
            },
            interrupt,
            updateLiveOptions: (opts) => this.applyLiveDelta(opts),
            done: done.finally(() => { req.signal.removeEventListener('abort', onAbort); }),
        };
    }

    async renameSession(title: string): Promise<boolean> {
        if (!this.isAlive) return false;
        try {
            await this.sendControlRequest({ subtype: 'rename_session', title: title.slice(0, 120), source: 'host' }, 6_000);
            return true;
        } catch {
            return false;
        }
    }

    async dispose(): Promise<void> {
        this.disposed = true;
        this.bashTailer.stopAll();
        const child = this.child;
        this.child = undefined;
        for (const [id, pending] of this.pendingControls) {
            clearTimeout(pending.timer);
            pending.reject(new Error('Claude session disposed'));
            this.pendingControls.delete(id);
        }
        try { child?.stdin?.end(); } catch { /* ignore */ }
        await killTree(child?.pid);
    }
}

/**
 * Lightweight, never-sending capability & quota probe for Claude Code CLI.
 * Uses `initialize` + `get_usage` over the stdio control protocol and exits cleanly.
 */
export async function probeClaudeCapabilities(
    binary: string,
    cwd: string,
    envOverride?: NodeJS.ProcessEnv,
): Promise<CliEngineProbeResult> {
    const args = [
        '-p',
        '--output-format', 'stream-json',
        '--input-format', 'stream-json',
        '--verbose',
        '--permission-mode', 'dontAsk',
        '--no-session-persistence',
        '--tools', '',
        '--settings', JSON.stringify({ disableAllHooks: true }),
    ];
    if (!hasClaudeManagedMcpConfig()) {
        args.push('--strict-mcp-config');
    }
    const spec = resolveWindowsCliSpawn(binary, args);
    const env = sanitizeClaudeProcessEnv({
        ...process.env,
        ...(envOverride ?? {}),
        ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
        CLAUDE_CODE_AUTO_CONNECT_IDE: '0',
        CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: '1',
    });

    const child = spawn(spec.file, spec.args, {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    child.stdin?.on('error', () => undefined);

    let buf = '';
    const waiters = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
    const sendReq = (request: Record<string, unknown>, timeoutMs: number): Promise<unknown> => {
        const requestId = randomUUID();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                waiters.delete(requestId);
                reject(new Error(`Claude probe "${String(request.subtype)}" timed out`));
            }, timeoutMs);
            timer.unref();
            waiters.set(requestId, { resolve, reject, timer });
            child.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: requestId, request })}\n`);
        });
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const line of lines) {
            const t = line.trim();
            if (!t) continue;
            try {
                const obj = asRecord(JSON.parse(t));
                if (obj?.type === 'control_response') {
                    const res = asRecord(obj.response);
                    const id = asString(res?.request_id);
                    const w = waiters.get(id);
                    if (!w) continue;
                    waiters.delete(id);
                    clearTimeout(w.timer);
                    if (asString(res?.subtype) === 'error') {
                        w.reject(new Error(asString(res?.error) || 'Claude probe error'));
                    } else {
                        w.resolve(res?.response);
                    }
                }
            } catch {
                // Ignore non-JSON stderr/banner lines
            }
        }
    });

    try {
        const initRaw = await sendReq({ subtype: 'initialize' }, 7_000).catch(() => undefined);
        const init = asRecord(initRaw);
        const acct = asRecord(init?.account);
        const accountEmail = asString(acct?.email) || undefined;
        const accountPlan = asString(acct?.subscriptionType ?? acct?.apiProvider) || undefined;
        const models = parseClaudeInitModels(init?.models);
        const slashCommands = parseClaudeInitCommands(init?.commands);

        const usageRaw = init
            ? await sendReq({ subtype: 'get_usage', skipBehaviors: true }, 6_000).catch(() => undefined)
            : undefined;
        const quota = usageRaw
            ? parseClaudeUsageResponse(usageRaw, { email: accountEmail, plan: accountPlan })
            : undefined;

        return {
            ...(models ? { models } : {}),
            ...(slashCommands.length > 0 ? { slashCommands } : {}),
            ...(accountEmail ? { accountEmail } : {}),
            ...(accountPlan ? { accountPlan } : {}),
            ...(quota ? { quota } : {}),
            capabilities: CLI_ENGINE_CAPABILITIES.claude,
        };
    } finally {
        for (const w of waiters.values()) clearTimeout(w.timer);
        waiters.clear();
        try { child.stdin?.end(); } catch { /* ignore */ }
        await killTree(child.pid);
    }
}
