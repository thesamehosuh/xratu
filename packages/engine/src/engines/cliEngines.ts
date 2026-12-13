/**
 * Official, ToS-safe external CLI & ACP engine adapters.
 *
 * Strictly invokes official first-party CLIs using each CLI's own native
 * runtime & user-authenticated login (Claude Code CLI, Codex CLI, OpenCode CLI,
 * Google Antigravity CLI over official ACP stdio).
 * Never extracts, replays, or spoofs provider OAuth tokens or cookies, and
 * intentionally excludes account-ban-prone unofficial bridges.
 *
 * Architecture inspired by ~/repos/t3code Orchestrator v2 provider adapters
 * (ClaudeAdapterV2 / CodexAdapterV2 / AntigravityDriver + AcpSessionRuntime)
 * and ~/Projects/xratu/src/engines/opencode/.
 * Pure Node (zero Electron/VS Code dependencies).
 */

import { isOpenCodeHost } from '../local/apiStyle';
import type { ExecutionMode } from '../tooling/toolPolicy';

export type CliEngineId = 'claude' | 'codex' | 'opencode' | 'antigravity';
export type DesktopEngineId = 'xratu' | CliEngineId;

export type CliServiceTier = 'standard' | 'fast' | 'ultrafast';

export interface CliEngineModelOption {
    id: string;
    label: string;
    provider?: string;
    free?: boolean;
    contextWindow?: number;
    supportsVision?: boolean;
    supportsTools?: boolean;
    supportsReasoning?: boolean;
    reasoningLevels?: readonly string[];
    serviceTiers?: readonly CliServiceTier[];
    supportsFastMode?: boolean;
    maxEffort?: string;
}

const KNOWN_OPENCODE_FREE_BARE_IDS = new Set([
    'big-pickle',
    'gpt-5-nano',
    'grok-code',
]);

/**
 * Curated OpenCode free models surfaced immediately as fallback while the live
 * `opencode models` catalog is refreshing or offline.
 */
export const OPENCODE_FREE_FALLBACK_MODELS: readonly CliEngineModelOption[] = [
    { id: 'opencode/big-pickle', label: 'Big Pickle', provider: 'opencode', free: true, contextWindow: 200_000, supportsTools: true, supportsReasoning: true },
    { id: 'opencode/gpt-5-nano', label: 'GPT-5 Nano', provider: 'opencode', free: true, contextWindow: 400_000, supportsVision: true, supportsTools: true, supportsReasoning: true },
];

function isPublicOpenCodeFreeSlug(bareId: string): boolean {
    const slug = bareId.trim().toLowerCase();
    if (!slug) return false;
    return KNOWN_OPENCODE_FREE_BARE_IDS.has(slug) || slug.endsWith('-free');
}

/**
 * Single source of truth for whether an active engine + model + endpoint is an
 * OpenCode FREE model (the ONLY context where OpenCode Smart Exit-IP rotation
 * and its dedicated UI should appear).
 *
 * Paid OpenCode Go (`opencode.ai/zen/go/v1`), paid OpenCode Zen models,
 * third-party providers configured inside OpenCode (`anthropic/...`, `openai/...`),
 * and all non-OpenCode engines/providers always return `false`.
 */
export function isOpenCodeFreeModel(opts: {
    engineId?: DesktopEngineId;
    model?: string | null;
    provider?: string | null;
    endpoint?: string | null;
    free?: boolean;
    opencodeFreeOnly?: boolean;
}): boolean {
    const engineId = opts.engineId ?? 'xratu';
    const rawModel = (opts.model ?? '').trim();
    const lowerModel = rawModel.split('#', 1)[0].toLowerCase();

    if (engineId === 'opencode') {
        if (!lowerModel || lowerModel === 'default') {
            return opts.opencodeFreeOnly === true;
        }
        const slash = lowerModel.indexOf('/');
        const provider = (slash > 0 ? lowerModel.slice(0, slash) : (opts.provider ?? 'opencode')).trim().toLowerCase();
        const bare = slash > 0 ? lowerModel.slice(slash + 1).trim() : lowerModel;
        if (provider !== 'opencode') return false;
        return opts.free === true || isPublicOpenCodeFreeSlug(bare);
    }

    if (engineId === 'xratu') {
        const endpoint = (opts.endpoint ?? '').trim();
        if (!endpoint || !isOpenCodeHost(endpoint)) return false;
        // Paid OpenCode Go subscription is account-scoped, not free exit-IP tier.
        if (/\/zen\/go(?:\/|$)/i.test(endpoint)) return false;
        if (!lowerModel) return false;
        const slash = lowerModel.indexOf('/');
        const bare = slash > 0 ? lowerModel.slice(slash + 1).trim() : lowerModel;
        return opts.free === true || isPublicOpenCodeFreeSlug(bare);
    }

    return false;
}

export interface CliEngineDescriptor {
    id: CliEngineId;
    label: string;
    shortLabel: string;
    multiProvider: boolean;
    defaultBinary: string;
    docsUrl: string;
    installHint: string;
    authBoundary: string;
    models: readonly CliEngineModelOption[];
}

export const CLI_ENGINES: readonly CliEngineDescriptor[] = [
    {
        id: 'claude',
        label: 'Claude Code CLI',
        shortLabel: 'Claude Code',
        multiProvider: false,
        defaultBinary: 'claude',
        docsUrl: 'https://code.claude.com/docs/en/legal-and-compliance',
        installHint: 'npm install -g @anthropic-ai/claude-code',
        authBoundary: 'Uses your local `claude` CLI login directly. Xratu never reads or stores Anthropic tokens. Keep a single static IP (auto-switch proxies are disabled for Claude Code to prevent account bans).',
        models: [
            { id: 'default', label: 'CLI Default', reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
            { id: 'sonnet', label: 'Claude Sonnet (latest)', contextWindow: 200_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
            { id: 'sonnet[1m]', label: 'Claude Sonnet (1M)', contextWindow: 1_000_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
            { id: 'opus', label: 'Claude Opus (latest)', contextWindow: 200_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
            { id: 'opus[1m]', label: 'Claude Opus (1M)', contextWindow: 1_000_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
            { id: 'haiku', label: 'Claude Haiku (latest)', contextWindow: 200_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] },
        ],
    },
    {
        id: 'codex',
        label: 'Codex CLI',
        shortLabel: 'Codex',
        multiProvider: false,
        defaultBinary: 'codex',
        docsUrl: 'https://github.com/openai/codex',
        installHint: 'npm install -g @openai/codex',
        authBoundary: 'Uses your local `codex` CLI login and sandbox directly. Xratu never reads or stores OpenAI subscription tokens.',
        models: [
            { id: 'default', label: 'CLI Default', reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
        ],
    },
    {
        id: 'opencode',
        label: 'OpenCode CLI',
        shortLabel: 'OpenCode',
        multiProvider: true,
        defaultBinary: 'opencode',
        docsUrl: 'https://opencode.ai',
        installHint: 'curl -fsSL https://opencode.ai/install | bash',
        authBoundary: 'Uses your local `opencode` binary and its own provider config directly.',
        models: [
            { id: 'default', label: 'CLI Default', provider: 'opencode', reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
        ],
    },
    {
        id: 'antigravity',
        label: 'Antigravity (ACP)',
        shortLabel: 'Antigravity',
        multiProvider: false,
        defaultBinary: 'agy',
        docsUrl: 'https://antigravity.google/docs/getting-started',
        installHint: 'Install Google Antigravity CLI directly in Xratu or set binary path to `agy`.',
        authBoundary: 'Runs Google\'s unmodified official `agy acp` runtime over the supported Agent Client Protocol (ACP) permitted by the updated Antigravity Terms of Service. Sign-in stays inside `agy`: Xratu never reads, extracts, or replays Google OAuth tokens.',
        models: [
            { id: 'default', label: 'Account Default' },
        ],
    },
];

export interface CliEngineInvocationOptions {
    prompt: string;
    mode: ExecutionMode;
    model?: string;
    reasoningEffort?: string;
    nativeSessionId?: string;
    cwd: string;
    /** Keep scripted OpenCode probes out of the native session list. */
    archived?: boolean;
    /** Optional JSON MCP config file path for Claude Code (`--mcp-config`). */
    mcpConfigPath?: string;
    /** Optional `-c key=value` overrides for Codex (e.g. MCP bridge registration). */
    codexConfigOverrides?: string[];
    /** Optional image file paths for CLIs that accept image flags (`codex -i`). */
    imagePaths?: string[];
    /** Optional extra system instructions appended for Claude Code (`--append-system-prompt`). */
    appendSystemPrompt?: string;
    /** Child CLI uses scoped tool permissions. */
    restrictedChild?: boolean;
    /** Explicit native Claude Code tool allowlist for delegated child sessions (e.g. Read,Glob,Grep). */
    claudeNativeTools?: readonly string[];
    /** Explicit preapproved `--allowedTools` list for Claude child sessions (defaults to `claudeNativeTools`). */
    claudeAllowedTools?: readonly string[];
    /** Disable repository-local settings, hooks, plugins, and project MCP discovery (e.g. untrusted or Plan). */
    disableProjectConfig?: boolean;
    /** True when enterprise managed-mcp.json is installed (forbids `--strict-mcp-config`). */
    hasManagedMcpConfig?: boolean;
    /** Enable native next-prompt suggestions when supported by the CLI. */
    promptSuggestions?: boolean;
    /** Claude Fast Mode toggle. */
    fastMode?: boolean;
    /** Codex service tier (standard / fast / ultrafast). */
    serviceTier?: CliServiceTier;
}

/** Matches T3 Code's `CLAUDE_READ_ONLY_ALLOWED_TOOLS` for delegated read-only Claude subagents. */
export const CLAUDE_READ_ONLY_NATIVE_TOOLS = ['Read', 'Glob', 'Grep'] as const;
export const CLAUDE_WRITE_NATIVE_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'] as const;

export interface CliEngineInvocation {
    args: string[];
    stdinText?: string;
}

function normalizeCliModel(model: string | undefined): string {
    const trimmed = model?.trim() ?? '';
    if (!trimmed || trimmed.toLowerCase() === 'default') return '';
    return trimmed;
}

function normalizeCliEffort(effort: string | undefined): string {
    const trimmed = effort?.trim().toLowerCase() ?? '';
    if (!trimmed || trimmed === 'default' || trimmed === 'auto') return '';
    return /^[a-z0-9_-]{1,24}$/.test(trimmed) ? trimmed : '';
}

function mapClaudeEffort(effort: string): string {
    if (!effort || effort === 'none') return '';
    if (effort === 'minimal') return 'low';
    if (effort === 'ultra') return 'max';
    if (effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh' || effort === 'max') {
        return effort;
    }
    return '';
}

/**
 * Build safe argument arrays (never shell strings) for each official CLI.
 * Maps Xratu execution modes conservatively to each CLI's native safety flags,
 * and delivers prompts over stdin whenever the CLI supports it (avoiding
 * Windows 8 KB command-line limits and `cmd.exe` metacharacter mangling).
 */
export function buildCliEngineInvocation(
    engineId: CliEngineId,
    opts: CliEngineInvocationOptions,
): CliEngineInvocation {
    const prompt = opts.prompt.trim();
    const model = normalizeCliModel(opts.model);
    const effort = normalizeCliEffort(opts.reasoningEffort);
    if (engineId === 'claude') {
        const permMode = opts.mode === 'plan'
            ? 'plan'
            : opts.mode === 'auto-edit'
                ? 'acceptEdits'
                : opts.mode === 'auto'
                    ? 'auto'
                    : opts.mode === 'full'
                        ? 'bypassPermissions'
                        : 'default';
        const args = [
            '-p',
            '--output-format',
            'stream-json',
            '--verbose',
            '--include-partial-messages',
            '--permission-mode',
            permMode,
            ...(permMode === 'bypassPermissions' ? ['--allow-dangerously-skip-permissions'] : []),
        ];
        if (opts.promptSuggestions && !opts.restrictedChild) {
            args.push('--prompt-suggestions');
        }
        const flagSettings: Record<string, unknown> = { showThinkingSummaries: true };
        if (opts.fastMode === true) {
            flagSettings.fastMode = true;
        }
        if (opts.disableProjectConfig) {
            flagSettings.disableAllHooks = true;
            flagSettings.enableAllProjectMcpServers = false;
            args.push('--setting-sources', 'user');
        }
        args.push('--settings', JSON.stringify(flagSettings));
        if (model) args.push('--model', model);
        const claudeEffort = mapClaudeEffort(effort);
        if (claudeEffort) args.push('--effort', claudeEffort);
        if (opts.nativeSessionId?.trim()) args.push('--resume', opts.nativeSessionId.trim());
        if (opts.mcpConfigPath?.trim()) args.push('--mcp-config', opts.mcpConfigPath.trim());
        if (opts.disableProjectConfig && opts.mcpConfigPath?.trim() && !opts.hasManagedMcpConfig && !opts.restrictedChild) {
            args.push('--strict-mcp-config');
        }
        if (opts.restrictedChild) {
            // Keep Claude Code's own native tools & settings intact (never hollow out `--tools ""`
            // or strip `--setting-sources ""`) so delegated runs remain authentic Claude Code use.
            const nativeTools = opts.claudeNativeTools && opts.claudeNativeTools.length > 0
                ? opts.claudeNativeTools
                : CLAUDE_READ_ONLY_NATIVE_TOOLS;
            args.push('--tools', nativeTools.join(','));
            if (opts.mcpConfigPath?.trim() && !opts.hasManagedMcpConfig) {
                args.push('--strict-mcp-config');
            }
            const preapprovedNative = opts.claudeAllowedTools !== undefined ? opts.claudeAllowedTools : nativeTools;
            const allowed = [...preapprovedNative, ...(opts.mcpConfigPath?.trim() ? ['mcp__xratu__*'] : [])];
            if (allowed.length > 0) {
                args.push('--allowedTools', allowed.join(','));
            }
        }
        if (opts.appendSystemPrompt?.trim()) args.push('--append-system-prompt', opts.appendSystemPrompt.trim());
        return { args, stdinText: prompt };
    }

    if (engineId === 'codex') {
        const sandbox = opts.mode === 'plan'
            ? 'read-only'
            : opts.mode === 'full'
                ? 'danger-full-access'
                : 'workspace-write';
        const extraConfig: string[] = [];
        if (opts.restrictedChild) {
            extraConfig.push('--ignore-user-config', '--ignore-rules', '-c', 'approval_policy="never"',
                '-c', 'web_search="disabled"', '-c', 'features.shell_tool=false',
                '-c', 'features.unified_exec=false', '-c', 'features.multi_agent=false',
                '-c', 'features.apply_patch_freeform=false');
        }
        let hasEffortOverride = false;
        let hasServiceTierOverride = false;
        for (const entry of opts.codexConfigOverrides ?? []) {
            const clean = entry.trim();
            if (clean) {
                if (/^model_reasoning_effort\s*=/.test(clean)) hasEffortOverride = true;
                if (/^service_tier\s*=/.test(clean)) hasServiceTierOverride = true;
                extraConfig.push('-c', clean);
            }
        }
        if (effort && !hasEffortOverride) {
            extraConfig.push('-c', `model_reasoning_effort="${effort}"`);
        }
        if (opts.serviceTier && opts.serviceTier !== 'standard' && !hasServiceTierOverride) {
            extraConfig.push('-c', `service_tier="${opts.serviceTier}"`);
        }
        if (opts.mode === 'auto') {
            extraConfig.push('-c', 'approvals_reviewer="auto_review"');
        }
        const imageArgs: string[] = [];
        for (const imgPath of opts.imagePaths ?? []) {
            if (imgPath.trim()) imageArgs.push('-i', imgPath.trim());
        }
        if (opts.nativeSessionId?.trim()) {
            const args = ['exec', 'resume', opts.nativeSessionId.trim(), '--json', '--skip-git-repo-check'];
            if (opts.mode === 'full') {
                args.push('--dangerously-bypass-approvals-and-sandbox');
            } else if (opts.mode === 'plan') {
                args.push('-c', 'sandbox_mode="read-only"');
            } else {
                args.push('-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.network_access=true');
            }
            args.push(...extraConfig, ...imageArgs);
            if (model) args.push('--model', model);
            args.push('-');
            return { args, stdinText: prompt };
        }
        const args = [
            'exec',
            '--json',
            '--skip-git-repo-check',
            '--sandbox',
            sandbox,
            '-C',
            opts.cwd,
        ];
        if (opts.mode === 'full') {
            args.push('--dangerously-bypass-approvals-and-sandbox');
        } else if (opts.mode !== 'plan') {
            args.push('-c', 'sandbox_workspace_write.network_access=true');
        }
        args.push(...extraConfig, ...imageArgs);
        if (model) args.push('--model', model);
        args.push('-');
        return { args, stdinText: prompt };
    }

    if (engineId === 'antigravity') {
        // Fallback headless CLI invocation (`agy -p`) when persistent ACP is unavailable;
        // primary execution uses persistent bidirectional `agy acp` in AntigravityPersistentSession.
        const args = ['-p', prompt];
        if (model) args.push('--model', model);
        return { args };
    }

    // OpenCode CLI (`opencode --standalone run --format json ...`)
    // `--standalone` ensures OpenCode v2.x starts a private server that honors Xratu's
    // per-turn HTTP_PROXY/HTTPS_PROXY and MCP env instead of attaching to an unrelated
    // background `opencode serve --service` daemon with stale proxy configuration.
    const args = ['--standalone', 'run', '--format', 'json', '--thinking'];
    if (opts.archived) args.push('--archived');
    if (opts.restrictedChild) args.push('--agent', 'xratu-child');
    else if (opts.mode === 'plan') args.push('--agent', 'plan');
    else if (opts.mode === 'full') args.push('--auto');
    if (model) {
        const effectiveModel = effort ? `${model.split('#')[0]}#${effort}` : model;
        args.push('--model', effectiveModel);
    }
    if (opts.nativeSessionId?.trim()) args.push('--session', opts.nativeSessionId.trim());
    for (const imgPath of opts.imagePaths ?? []) {
        if (imgPath.trim()) args.push('--file', imgPath.trim());
    }
    args.push(prompt);
    return { args };
}

export type CliParsedEvent =
    | { type: 'session'; nativeSessionId: string }
    | { type: 'turnStarted' }
    | { type: 'turnFinished' }
    | { type: 'slashCommands'; commands: string[] }
    | { type: 'thinking'; text: string; fromDelta?: boolean; newBlock?: boolean }
    | { type: 'text'; text: string; replace?: boolean; segment?: boolean; fromDelta?: boolean }
    | { type: 'toolCall'; id: string; tool: string; args: Record<string, unknown> }
    | { type: 'toolOutput'; id: string; output: string }
    | { type: 'toolResult'; id: string; output: string; isError?: boolean; diff?: { file: string; added: number; removed: number; lines: string[] } }
    | { type: 'usage'; inputTokens: number; outputTokens: number; cachedTokens?: number; cacheWriteTokens?: number; contextWindow?: number; costUsd?: number; scope?: 'context' | 'billing' }
    | { type: 'promptSuggestion'; text: string }
    | { type: 'proposedPlan'; markdown: string }
    | { type: 'rateLimit'; rateLimitType: string; utilization: number; resetsAt?: string }
    | { type: 'goal'; objective?: string; status: 'active' | 'paused' | 'cleared' }
    | { type: 'retry'; message: string; attempt?: number }
    | { type: 'error'; message: string };

function asRecord(v: unknown): Record<string, unknown> | null {
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asString(v: unknown): string {
    return typeof v === 'string' ? v : '';
}

function asNum(v: unknown): number {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

function normalizeTodoToolCall(
    rawName: string,
    input: Record<string, unknown>,
): { tool: string; args: Record<string, unknown> } {
    const lower = rawName.trim().toLowerCase();
    if (lower === 'todowrite' || lower === 'todo_write' || lower === 'update_task_list') {
        const rawList = Array.isArray(input.todos)
            ? input.todos
            : Array.isArray(input.tasks)
                ? input.tasks
                : Array.isArray(input.items)
                    ? input.items
                    : [];
        const tasks = rawList
            .map((entry) => {
                const rec = asRecord(entry);
                if (!rec) return null;
                const label = (
                    asString(rec.label)
                    || asString(rec.content)
                    || asString(rec.task)
                    || asString(rec.subject)
                    || asString(rec.title)
                    || asString(rec.step)
                ).trim();
                if (!label) return null;
                const st = asString(rec.status).toLowerCase();
                const status = st === 'completed' || st === 'done' || rec.completed === true
                    ? 'completed'
                    : st === 'in_progress' || st === 'inprogress' || st === 'active'
                        ? 'in_progress'
                        : 'pending';
                return { label, status };
            })
            .filter((item): item is { label: string; status: string } => item !== null);
        if (tasks.length > 0) {
            return { tool: 'update_task_list', args: { tasks } };
        }
    }
    return { tool: rawName, args: input };
}

/**
 * Parse one newline-delimited JSON line emitted by Claude Code (`stream-json`),
 * Codex (`exec --json`), or OpenCode (`run --format json`) into normalized events.
 */
export function parseCliEngineLine(engineId: CliEngineId, rawLine: string): CliParsedEvent[] {
    const line = rawLine.trim();
    if (!line) return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(line);
    } catch {
        return [];
    }
    const obj = asRecord(parsed);
    if (!obj) return [];
    const out: CliParsedEvent[] = [];

    if (engineId === 'claude') {
        const sid = asString(obj.session_id);
        if (sid) out.push({ type: 'session', nativeSessionId: sid });
        const type = asString(obj.type);

        if (type === 'system' && asString(obj.subtype) === 'init') {
            const rawSlash = Array.isArray(obj.slash_commands) ? obj.slash_commands : [];
            const commands = rawSlash
                .map((entry) => (typeof entry === 'string' ? entry.trim().replace(/^\/+/, '') : ''))
                .filter(Boolean);
            if (commands.length > 0) {
                out.push({ type: 'slashCommands', commands });
            }
            return out;
        }

        if (type === 'stream_event') {
            const ev = asRecord(obj.event);
            if (asString(ev?.type) === 'content_block_start') {
                const block = asRecord(ev?.content_block);
                const bType = asString(block?.type);
                if (bType === 'thinking' && asString(block?.thinking)) {
                    out.push({ type: 'thinking', text: asString(block?.thinking), fromDelta: true, newBlock: true });
                } else if (bType === 'tool_use') {
                    const id = asString(block?.id);
                    const name = asString(block?.name);
                    if (id && name && name !== 'AskUserQuestion' && name !== 'ExitPlanMode') {
                        const normalized = normalizeTodoToolCall(name, asRecord(block?.input) ?? {});
                        out.push({ type: 'toolCall', id, tool: normalized.tool, args: normalized.args });
                    }
                }
                return out;
            }
            const delta = asRecord(ev?.delta);
            if (asString(delta?.type) === 'text_delta' && asString(delta?.text)) {
                out.push({ type: 'text', text: asString(delta?.text), fromDelta: true });
            } else if (asString(delta?.type) === 'thinking_delta' && asString(delta?.thinking)) {
                out.push({ type: 'thinking', text: asString(delta?.thinking), fromDelta: true });
            }
            return out;
        }

        if (type === 'assistant') {
            const msg = asRecord(obj.message);
            const content = Array.isArray(msg?.content) ? msg!.content : [];
            for (const blockRaw of content) {
                const block = asRecord(blockRaw);
                if (!block) continue;
                const bType = asString(block.type);
                if (bType === 'thinking' && asString(block.thinking)) {
                    out.push({ type: 'thinking', text: asString(block.thinking) });
                } else if (bType === 'text' && asString(block.text)) {
                    out.push({ type: 'text', text: asString(block.text), segment: true });
                } else if (bType === 'tool_use') {
                    const id = asString(block.id) || `cli-tool-${out.length}`;
                    const name = asString(block.name) || 'tool';
                    const input = asRecord(block.input) ?? {};
                    const normalized = normalizeTodoToolCall(name, input);
                    out.push({ type: 'toolCall', id, tool: normalized.tool, args: normalized.args });
                }
            }
            const usage = asRecord(msg?.usage);
            if (usage) {
                const cacheRead = asNum(usage.cache_read_input_tokens);
                const cacheWrite = asNum(usage.cache_creation_input_tokens);
                const inputTokens = asNum(usage.input_tokens) + cacheRead + cacheWrite;
                const outputTokens = asNum(usage.output_tokens);
                if (inputTokens > 0 || outputTokens > 0) {
                    out.push({
                        type: 'usage',
                        scope: 'context',
                        inputTokens,
                        outputTokens,
                        cachedTokens: cacheRead,
                        ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
                    });
                }
            }
            return out;
        }

        if (type === 'user') {
            const msg = asRecord(obj.message);
            const content = Array.isArray(msg?.content) ? msg!.content : [];
            for (const blockRaw of content) {
                const block = asRecord(blockRaw);
                if (!block || asString(block.type) !== 'tool_result') continue;
                const id = asString(block.tool_use_id);
                const rawContent = block.content;
                const text = typeof rawContent === 'string'
                    ? rawContent
                    : Array.isArray(rawContent)
                        ? rawContent.map((p) => asString(asRecord(p)?.text)).filter(Boolean).join('\n')
                        : JSON.stringify(rawContent ?? '');
                if (id) out.push({ type: 'toolResult', id, output: text, isError: block.is_error === true });
            }
            return out;
        }

        if (type === 'prompt_suggestion') {
            const suggestion = asString(obj.suggestion).trim();
            if (suggestion) out.push({ type: 'promptSuggestion', text: suggestion });
            return out;
        }

        if (type === 'rate_limit_event') {
            const info = asRecord(obj.rate_limit_info);
            const rawUtil = typeof info?.utilization === 'number' && Number.isFinite(info.utilization) ? info.utilization : -1;
            if (info && rawUtil >= 0) {
                const pct = rawUtil <= 1 ? Math.round(rawUtil * 100) : Math.min(100, Math.round(rawUtil));
                const resetsAt = typeof info.resetsAt === 'string'
                    ? info.resetsAt
                    : typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt)
                        ? new Date(info.resetsAt > 1e12 ? info.resetsAt : info.resetsAt * 1000).toISOString()
                        : undefined;
                out.push({
                    type: 'rateLimit',
                    rateLimitType: asString(info.rateLimitType) || 'session',
                    utilization: pct,
                    ...(resetsAt ? { resetsAt } : {}),
                });
            }
            return out;
        }

        if (type === 'result') {
            if (obj.is_error === true) {
                out.push({ type: 'error', message: asString(obj.result) || 'Claude Code CLI reported an error.' });
            } else if (asString(obj.result)) {
                out.push({ type: 'text', text: asString(obj.result), replace: true });
            }
            let reportedWindow: number | undefined;
            const modelUsage = asRecord(obj.modelUsage);
            if (modelUsage) {
                // Prefer the primary conversation model (highest total input+cache tokens)
                // so a small Haiku helper/subagent entry doesn't shadow a 1M main model window.
                let bestWeight = -1;
                for (const entry of Object.values(modelUsage)) {
                    const rec = asRecord(entry);
                    const cw = asNum(rec?.contextWindow);
                    if (cw < 1024) continue;
                    const weight = asNum(rec?.inputTokens) + asNum(rec?.cacheReadInputTokens) + asNum(rec?.cacheCreationInputTokens) + asNum(rec?.outputTokens);
                    if (weight > bestWeight || (weight === bestWeight && cw > (reportedWindow ?? 0))) {
                        bestWeight = weight;
                        reportedWindow = cw;
                    }
                }
            }
            const usage = asRecord(obj.usage);
            if (usage) {
                const cacheRead = asNum(usage.cache_read_input_tokens);
                const cacheWrite = asNum(usage.cache_creation_input_tokens);
                const inputTokens = asNum(usage.input_tokens) + cacheRead + cacheWrite;
                const outputTokens = asNum(usage.output_tokens);
                if (inputTokens > 0 || outputTokens > 0) {
                    out.push({
                        type: 'usage',
                        scope: 'billing',
                        inputTokens,
                        outputTokens,
                        cachedTokens: cacheRead,
                        ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
                        ...(reportedWindow ? { contextWindow: reportedWindow } : {}),
                    });
                }
            }
            out.push({ type: 'turnFinished' });
            return out;
        }
        return out;
    }

    if (engineId === 'codex') {
        const type = asString(obj.type);
        const threadId = asString(obj.thread_id);
        if (threadId) out.push({ type: 'session', nativeSessionId: threadId });
        if (type === 'turn.started') out.push({ type: 'turnStarted' });

        if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
            const item = asRecord(obj.item);
            if (!item) return out;
            const iType = asString(item.type);
            const id = asString(item.id) || `codex-item-${out.length}`;
            if (iType === 'agent_message' && type === 'item.completed') {
                const text = asString(item.text);
                if (text) out.push({ type: 'text', text, segment: true });
            } else if (iType === 'reasoning' && type === 'item.completed') {
                const text = asString(item.text);
                if (text) out.push({ type: 'thinking', text });
            } else if (iType === 'command_execution') {
                const rawCmd = asString(item.command);
                const cleanCmd = rawCmd.replace(/^\/(?:usr\/)?bin\/(?:bash|zsh|sh)\s+-(?:lc|c)\s+(['"])([\s\S]*)\1$/, '$2') || rawCmd;
                if (type === 'item.started') {
                    out.push({ type: 'toolCall', id, tool: 'run_terminal_command', args: { command: cleanCmd } });
                } else if (type === 'item.updated') {
                    const liveOut = asString(item.aggregated_output);
                    if (liveOut) out.push({ type: 'toolOutput', id, output: liveOut });
                } else {
                    const exitCode = typeof item.exit_code === 'number' ? item.exit_code : 0;
                    out.push({
                        type: 'toolResult',
                        id,
                        output: asString(item.aggregated_output) || `exit ${exitCode}`,
                        isError: exitCode !== 0 || asString(item.status) === 'failed',
                    });
                }
            } else if (iType === 'file_change' && type === 'item.completed') {
                const changes = Array.isArray(item.changes) ? item.changes : [];
                const parsedChanges = changes
                    .map((c) => asRecord(c))
                    .filter((r): r is Record<string, unknown> => r !== null)
                    .map((r) => ({
                        kind: asString(r.kind) || 'update',
                        path: asString(r.path),
                        diff: asString(r.diff) || asString(r.patch) || '',
                    }))
                    .filter((c) => c.path);
                const summary = parsedChanges.map((c) => `${c.kind} ${c.path}`).join('\n');
                const firstPath = parsedChanges[0]?.path;
                const combinedDiff = parsedChanges.map((c) => c.diff).filter(Boolean).join('\n');
                out.push({
                    type: 'toolCall',
                    id,
                    tool: 'apply_patch',
                    args: {
                        ...(firstPath ? { path: firstPath } : {}),
                        ...(combinedDiff ? { patch: combinedDiff } : {}),
                        changes: summary,
                    },
                });
                out.push({ type: 'toolResult', id, output: summary || 'File change applied', isError: asString(item.status) === 'failed' });
            } else if (iType === 'mcp_tool_call') {
                const toolName = `${asString(item.server)}:${asString(item.tool)}`;
                if (type === 'item.started') {
                    out.push({ type: 'toolCall', id, tool: toolName, args: asRecord(item.arguments) ?? {} });
                } else if (type === 'item.completed') {
                    const rawRes = item.result;
                    let outputText = '';
                    if (typeof rawRes === 'string') {
                        outputText = rawRes;
                    } else if (rawRes && typeof rawRes === 'object') {
                        const content = (rawRes as Record<string, unknown>).content;
                        if (Array.isArray(content)) {
                            outputText = content.map((p) => asString(asRecord(p)?.text)).filter(Boolean).join('\n');
                        }
                        if (!outputText) outputText = JSON.stringify(rawRes);
                    }
                    if (!outputText && item.error) {
                        outputText = asString(asRecord(item.error)?.message) || JSON.stringify(item.error);
                    }
                    out.push({
                        type: 'toolResult',
                        id,
                        output: outputText,
                        isError: asString(item.status) === 'failed' || !!item.error,
                    });
                }
            } else if (iType === 'web_search') {
                const query = asString(item.query);
                if (type === 'item.started') {
                    out.push({ type: 'toolCall', id, tool: 'web_search', args: { query } });
                } else if (type === 'item.completed') {
                    out.push({
                        type: 'toolResult',
                        id,
                        output: asString(item.result) || (query ? `Searched: ${query}` : 'Search completed'),
                        isError: asString(item.status) === 'failed',
                    });
                }
            } else if (iType === 'todo_list' && type === 'item.completed') {
                const items = Array.isArray(item.items) ? item.items : [];
                const tasks = items.map((entry) => {
                    const r = asRecord(entry);
                    return {
                        label: asString(r?.text) || asString(r?.label) || '',
                        status: r?.completed === true ? 'completed' : 'pending',
                    };
                }).filter((t) => t.label);
                if (tasks.length) {
                    out.push({ type: 'toolCall', id, tool: 'update_task_list', args: { tasks } });
                    out.push({ type: 'toolResult', id, output: `Updated ${tasks.length} tasks` });
                }
            }
            return out;
        }

        if (type === 'turn.completed') {
            const usage = asRecord(obj.usage);
            if (usage) {
                const inputTokens = asNum(usage.input_tokens);
                const outputTokens = asNum(usage.output_tokens);
                const cachedTokens = asNum(usage.cached_input_tokens);
                if (inputTokens > 0 || outputTokens > 0) {
                    out.push({ type: 'usage', scope: 'billing', inputTokens, outputTokens, cachedTokens });
                }
            }
            return out;
        }

        if (type === 'turn.failed' || type === 'error') {
            const err = asRecord(obj.error);
            out.push({ type: 'error', message: asString(err?.message) || asString(obj.message) || 'Codex CLI turn failed.' });
            return out;
        }
        return out;
    }

    // OpenCode CLI (`opencode run --format json`)
    const sid = asString(obj.sessionID) || asString(obj.session_id);
    if (sid) out.push({ type: 'session', nativeSessionId: sid });
    const type = asString(obj.type);
    const part = asRecord(obj.part);

    if (type === 'step_start') {
        out.push({ type: 'turnStarted' });
    } else if (type === 'text' && asString(part?.text)) {
        out.push({ type: 'text', text: asString(part?.text), segment: true });
    } else if (type === 'reasoning' && asString(part?.text)) {
        out.push({ type: 'thinking', text: asString(part?.text) });
    } else if (type === 'tool_use' && part) {
        const id = asString(part.callID) || asString(part.id) || `oc-tool-${out.length}`;
        const rawTool = asString(part.tool) || 'tool';
        const state = asRecord(part.state);
        const input = asRecord(state?.input) ?? {};
        const status = asString(state?.status);
        if (rawTool.trim().toLowerCase() === 'question') {
            return out;
        }
        const normalized = normalizeTodoToolCall(rawTool, input);
        out.push({ type: 'toolCall', id, tool: normalized.tool, args: normalized.args });
        if (status === 'completed' || status === 'error') {
            out.push({
                type: 'toolResult',
                id,
                output: asString(state?.output) || asString(state?.error) || '',
                isError: status === 'error',
            });
        }
    } else if (type === 'step_finish' && part) {
        const tokens = asRecord(part.tokens);
        if (tokens) {
            const cache = asRecord(tokens.cache);
            const cacheRead = asNum(cache?.read);
            const cacheWrite = asNum(cache?.write);
            const inputTokens = asNum(tokens.input) + cacheRead + cacheWrite;
            const outputTokens = asNum(tokens.output);
            if (inputTokens > 0 || outputTokens > 0) {
                out.push({
                    type: 'usage',
                    scope: 'context',
                    inputTokens,
                    outputTokens,
                    cachedTokens: cacheRead,
                    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
                });
            }
        }
    } else if (type === 'error' || type === 'retry') {
        const err = asRecord(obj.error);
        const errData = asRecord(err?.data);
        const parts = [
            asString(err?.name),
            asString(err?.type),
            errData?.statusCode !== undefined ? `HTTP ${String(errData.statusCode)}` : '',
            asString(errData?.message) || asString(err?.message) || (typeof obj.error === 'string' ? obj.error : '') || asString(obj.message),
            asString(errData?.responseBody),
        ].filter(Boolean);
        const message = parts.join(' ').trim() || 'OpenCode CLI error.';
        if (type === 'retry') {
            const attempt = typeof obj.attempt === 'number' && Number.isFinite(obj.attempt) ? obj.attempt : undefined;
            out.push({ type: 'retry', message, ...(attempt !== undefined ? { attempt } : {}) });
        } else {
            out.push({ type: 'error', message });
        }
    }

    return out;
}

/** True when a provider failure should trigger the user's configured Automatic Fallback Model. */
export function shouldTriggerFallbackModel(httpStatus?: number, errorKey?: string, rawMessage = ''): boolean {
    if (errorKey === 'errRateLimited' || errorKey === 'errQuota' || errorKey === 'errOverloaded') return true;
    if (httpStatus === 429 || httpStatus === 402 || httpStatus === 529) return true;
    return /\b(rate[_\s-]?limit|too many requests|quota exceeded|insufficient_quota|overloaded|free[_\s-]?usage[_\s-]?limit|free limit reached)\b/i.test(rawMessage);
}
