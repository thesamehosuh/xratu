/**
 * Host runner & binary detector for official, ToS-safe external CLI engines:
 * Claude Code CLI (`claude`), Codex CLI (`codex`), and OpenCode CLI (`opencode`).
 *
 * Strictly spawns argv arrays (never shell interpolation) with process-tree
 * cleanup (`killTree`) and relies exclusively on each CLI's own native auth.
 */

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { access, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    buildCliEngineInvocation,
    CLI_ENGINES,
    isOpenCodeFreeModel,
    parseCliEngineLine,
    type CliEngineId,
    type CliParsedEvent,
    type CliServiceTier,
} from '../../packages/engine/src/engines/cliEngines';
import { CLI_ENGINE_CAPABILITIES } from './cli-sessions/types';
import type { CliSessionPool } from './cli-sessions/session-pool';
import {
    classifyOpenCodeRotatableError,
    normalizeOpenCodeModelSlug,
    type ProxyProbeResult,
} from '../../packages/engine/src/network/smartHunter';
import { isNonChatModel } from '../../packages/engine/src/local/apiStyle';
import { modelsDevModelInfo, type ModelsDevCatalog } from '../../packages/engine/src/local/modelMetadata';
import { knownContextWindow, knownModelKnowledge } from '../../packages/engine/src/modelKnowledge';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { killTree } from '../../packages/engine/src/tooling/processTree';
import type { ExecutionMode } from '../../packages/engine/src/tooling/toolPolicy';
import { thinkingLevelSchema, type ThinkingLevelValue } from '../shared/model-connection';
import type { CliEngineModelView, CliEngineStatusView, EngineConfig } from '../shared/orchestration-contracts';
import type { ModelCatalogStore } from './model-catalog-store';
import { buildProxyEnvForSubprocess, proxyEnvForUrl } from './network-policy';
import { getManagedAntigravityInfo } from './antigravity-installer';
import { getManagedOpenCodeBinary } from './opencode-installer';

function quoteWindowsCmdArg(arg: string): string {
    if (!arg) return '""';
    if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
    return `"${arg.replace(/"/g, '""')}"`;
}

function findWindowsNodeRuntime(
    shimDir: string,
    env: NodeJS.ProcessEnv = process.env,
    execPath: string = process.execPath,
    isElectron: boolean = Boolean((process.versions as Record<string, string | undefined>).electron),
): string | undefined {
    const siblingNode = path.join(shimDir, 'node.exe');
    if (existsSync(siblingNode)) return siblingNode;

    const rawPath = env.PATH ?? env.Path ?? '';
    // Windows PATH entries contain drive colons (e.g. `C:\Program Files\nodejs`), so
    // only split on `;` when Windows paths are present (never on `:` which strips `C:`).
    const entries = rawPath.includes(';') || /^[a-z]:[\\/]/i.test(rawPath)
        ? rawPath.split(';')
        : rawPath.split(':');
    for (const entry of entries) {
        const trimmed = entry.trim().replace(/^"(.*)"$/, '$1');
        if (!trimmed) continue;
        const candidate = path.join(trimmed, 'node.exe');
        if (existsSync(candidate)) return candidate;
    }

    const baseName = path.basename(execPath).toLowerCase();
    if (!isElectron && (baseName === 'node' || baseName === 'node.exe')) {
        return execPath;
    }
    return undefined;
}

export function isSupportedOpenCodeVersion(versionLine?: string): boolean {
    if (!versionLine) return false;
    const match = /\bv?(\d+)\.(\d+)(?:\.(\d+))?\b/i.exec(versionLine);
    if (!match) return false;
    const major = Number(match[1]);
    return Number.isFinite(major) && major >= 2;
}

/**
 * Resolve a Windows CLI binary without falling back to Node's unsafe
 * `{ shell: true }` interpolation (which corrupts prompts with `&`, `|`, `%`,
 * newlines and risks command injection).
 *
 * For npm `.cmd` shims, unwrap directly to `node.exe <script.js>` so arguments
 * pass through CreateProcess argv cleanly with zero cmd.exe involvement.
 */
export function resolveWindowsCliSpawn(
    binary: string,
    args: string[],
    platform: NodeJS.Platform = process.platform,
    runtimeOptions?: { env?: NodeJS.ProcessEnv; execPath?: string; isElectron?: boolean },
): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
    if (platform !== 'win32') {
        return { file: binary, args, windowsVerbatimArguments: false };
    }
    if (/\.exe$/i.test(binary) || /\.com$/i.test(binary)) {
        return { file: binary, args, windowsVerbatimArguments: false };
    }
    if (/\.(?:js|cjs|mjs)$/i.test(binary) && existsSync(binary)) {
        const runtime = findWindowsNodeRuntime(
            path.dirname(binary),
            runtimeOptions?.env ?? process.env,
            runtimeOptions?.execPath ?? process.execPath,
            runtimeOptions?.isElectron ?? Boolean((process.versions as Record<string, string | undefined>).electron),
        );
        if (runtime) {
            return { file: runtime, args: [binary, ...args], windowsVerbatimArguments: false };
        }
    }
    if (/\.cmd$/i.test(binary) && existsSync(binary)) {
        try {
            const text = readFileSync(binary, 'utf8');
            const directNodeMatch = text.match(/^\s*"([^"\r\n]*node(?:\.exe)?)"\s+"([^"\r\n]+\.(?:js|cjs|mjs))"(?:\s+([^\r\n%]+?))?\s+%\*\s*$/im);
            if (directNodeMatch?.[1] && directNodeMatch?.[2] && existsSync(directNodeMatch[1]) && existsSync(directNodeMatch[2])) {
                const extraArgs = directNodeMatch[3]
                    ? (directNodeMatch[3].match(/"[^"]*"|\S+/g) ?? []).map((tok) => tok.replace(/^"|"$/g, ''))
                    : [];
                return { file: directNodeMatch[1], args: [directNodeMatch[2], ...extraArgs, ...args], windowsVerbatimArguments: false };
            }
            const match = text.match(/"%dp0%\\([^"\r\n]+\.(?:js|cjs|mjs))"/i)
                ?? text.match(/"%~dp0\\([^"\r\n]+\.(?:js|cjs|mjs))"/i);
            if (match?.[1]) {
                const scriptPath = path.resolve(path.dirname(binary), match[1]);
                if (existsSync(scriptPath)) {
                    const runtime = findWindowsNodeRuntime(
                        path.dirname(binary),
                        runtimeOptions?.env ?? process.env,
                        runtimeOptions?.execPath ?? process.execPath,
                        runtimeOptions?.isElectron ?? Boolean((process.versions as Record<string, string | undefined>).electron),
                    );
                    if (runtime) {
                        return { file: runtime, args: [scriptPath, ...args], windowsVerbatimArguments: false };
                    }
                }
            }
        } catch {
            // Fall through to safe cmd.exe /d /s /c quoting below.
        }
    }
    const comspec = process.env.ComSpec?.trim() || 'cmd.exe';
    const cmdLine = [quoteWindowsCmdArg(binary), ...args.map(quoteWindowsCmdArg)].join(' ');
    const wrapped = cmdLine.startsWith('"') && cmdLine.endsWith('"') ? `"${cmdLine}"` : cmdLine;
    return { file: comspec, args: ['/d', '/s', '/c', wrapped], windowsVerbatimArguments: true };
}

function probeCommand(
    binary: string,
    args: string[],
    timeoutMs = 4_000,
    env?: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }> {
    return new Promise((resolve) => {
        const spec = resolveWindowsCliSpawn(binary, args);
        execFile(
            spec.file,
            spec.args,
            {
                timeout: timeoutMs,
                maxBuffer: 512 * 1024,
                encoding: 'utf8',
                windowsHide: true,
                windowsVerbatimArguments: spec.windowsVerbatimArguments,
                ...(env ? { env } : {}),
            },
            (error, stdout, stderr) => {
                if (error) {
                    const code = (error as NodeJS.ErrnoException).code;
                    resolve({
                        ok: false,
                        stdout: stdout ?? '',
                        stderr: stderr ?? '',
                        error: code === 'ENOENT' ? 'Binary not found on PATH' : (stderr || error.message).trim().slice(0, 240),
                    });
                    return;
                }
                resolve({ ok: true, stdout: stdout ?? '', stderr: stderr ?? '' });
            },
        );
    });
}

async function resolveBinaryPath(command: string): Promise<string | undefined> {
    if (command.includes('/') || command.includes('\\')) {
        try {
            const st = await stat(command);
            if (!st.isFile()) return undefined;
            if (process.platform !== 'win32') {
                await access(command, fsConstants.X_OK);
            }
            return command;
        } catch {
            return undefined;
        }
    }
    const finder = process.platform === 'win32' ? 'where' : 'which';
    const res = await probeCommand(finder, [command], 2_500);
    if (!res.ok) return undefined;
    const candidates = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (process.platform === 'win32') {
        // Prefer executable Windows binaries/shims (.exe, .cmd, .bat) over extensionless POSIX shims.
        return candidates.find((c) => /\.exe$/i.test(c))
            ?? candidates.find((c) => /\.(cmd|bat)$/i.test(c))
            ?? candidates[0];
    }
    return candidates[0];
}

async function readCodexDefaultModelSlug(codexHome: string): Promise<string | undefined> {
    try {
        const text = await readFile(path.join(codexHome, 'config.toml'), 'utf8');
        for (const rawLine of text.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || line.startsWith('#')) continue;
            if (line.startsWith('[')) break; // top-level keys only
            const match = /^model\s*=\s*["']([^"']+)["']/.exec(line);
            if (match?.[1]?.trim()) return match[1].trim();
        }
    } catch {
        // Optional config.toml
    }
    return undefined;
}

function normalizeReasoningLevels(raw: unknown): ThinkingLevelValue[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out: ThinkingLevelValue[] = [];
    const seen = new Set<ThinkingLevelValue>();
    for (const item of raw) {
        const candidate = typeof item === 'string'
            ? item
            : item && typeof item === 'object' && typeof (item as { effort?: unknown }).effort === 'string'
                ? (item as { effort: string }).effort
                : '';
        const parsed = thinkingLevelSchema.safeParse(candidate.trim().toLowerCase());
        if (parsed.success && !seen.has(parsed.data)) {
            seen.add(parsed.data);
            out.push(parsed.data);
        }
    }
    return out.length > 0 ? out.slice(0, 10) : undefined;
}

async function discoverCodexModels(): Promise<CliEngineModelView[] | undefined> {
    const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
    const cacheFile = path.join(codexHome, 'models_cache.json');
    try {
        const [rawText, configuredDefaultSlug] = await Promise.all([
            readFile(cacheFile, 'utf8'),
            readCodexDefaultModelSlug(codexHome),
        ]);
        const raw = JSON.parse(rawText) as {
            models?: Array<{
                slug?: unknown;
                display_name?: unknown;
                visibility?: unknown;
                priority?: unknown;
                context_window?: unknown;
                supported_reasoning_levels?: unknown;
            }>;
        };
        if (!Array.isArray(raw?.models) || raw.models.length === 0) return undefined;
        const listed = raw.models
            .filter((m) => typeof m?.slug === 'string' && m.slug.trim().length > 0 && m.visibility !== 'hide')
            .sort((a, b) => {
                const pa = typeof a.priority === 'number' ? a.priority : 9999;
                const pb = typeof b.priority === 'number' ? b.priority : 9999;
                return pa - pb;
            });
        const defaultEntry: CliEngineModelView = { id: 'default', label: 'CLI Default' };
        const out: CliEngineModelView[] = [defaultEntry];
        const seen = new Set<string>(['default']);
        const windowBySlug = new Map<string, number>();
        const levelsBySlug = new Map<string, ThinkingLevelValue[]>();
        for (const m of listed) {
            const slug = String(m.slug).trim();
            if (!slug || seen.has(slug)) continue;
            seen.add(slug);
            const rawLabel = typeof m.display_name === 'string' && m.display_name.trim()
                ? m.display_name.trim()
                : slug;
            const contextWindow = typeof m.context_window === 'number'
                && Number.isFinite(m.context_window)
                && m.context_window >= 1024
                ? Math.round(m.context_window)
                : undefined;
            const reasoningLevels = normalizeReasoningLevels(m.supported_reasoning_levels)
                ?? normalizeReasoningLevels(knownModelKnowledge(slug)?.reasoningLevels);
            if (contextWindow) windowBySlug.set(slug, contextWindow);
            if (reasoningLevels) levelsBySlug.set(slug, reasoningLevels);
            out.push({
                id: slug,
                label: rawLabel,
                ...(contextWindow ? { contextWindow } : {}),
                ...(reasoningLevels ? { reasoningLevels } : {}),
            });
        }
        const defaultWindow = configuredDefaultSlug
            ? (windowBySlug.get(configuredDefaultSlug) ?? knownContextWindow(configuredDefaultSlug))
            : out[1]?.contextWindow;
        if (defaultWindow) {
            defaultEntry.contextWindow = defaultWindow;
        }
        const defaultLevels = configuredDefaultSlug
            ? (levelsBySlug.get(configuredDefaultSlug) ?? normalizeReasoningLevels(knownModelKnowledge(configuredDefaultSlug)?.reasoningLevels))
            : out[1]?.reasoningLevels;
        defaultEntry.reasoningLevels = defaultLevels ?? ['low', 'medium', 'high', 'xhigh', 'max'];
        return out.length > 1 ? out : undefined;
    } catch {
        return undefined;
    }
}

export interface CodexRolloutUsageSnapshot {
    /** Actual context occupancy from the latest model request (`last_token_usage`). */
    lastInputTokens: number;
    lastOutputTokens: number;
    lastCachedTokens?: number;
    /** Thread-cumulative billed totals (`total_token_usage`). */
    totalInputTokens?: number;
    totalOutputTokens?: number;
    totalCachedTokens?: number;
    /** Effective context window reported by Codex (`model_context_window`). */
    contextWindow?: number;
}

const codexRolloutPathCache = new Map<string, string>();

async function findCodexRolloutFile(nativeSessionId: string, codexHome: string): Promise<string | undefined> {
    const cleanId = nativeSessionId.trim();
    if (!cleanId || /[\\/\0]/.test(cleanId)) return undefined;
    const cacheKey = `${codexHome}\0${cleanId}`;
    const cached = codexRolloutPathCache.get(cacheKey);
    if (cached && existsSync(cached)) return cached;

    const sessionsDir = path.join(codexHome, 'sessions');
    const suffix = `${cleanId}.jsonl`;
    // Fast path: check today & yesterday YYYY/MM/DD directories first.
    const now = new Date();
    const candidateDirs: string[] = [];
    for (let delta = 0; delta <= 2; delta++) {
        const d = new Date(now.getTime() - delta * 86_400_000);
        const yyyy = String(d.getFullYear());
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        candidateDirs.push(path.join(sessionsDir, yyyy, mm, dd));
    }
    for (const dir of candidateDirs) {
        try {
            const entries = await readdir(dir);
            const match = entries.find((name) => name.endsWith(suffix));
            if (match) {
                const full = path.join(dir, match);
                codexRolloutPathCache.set(cacheKey, full);
                return full;
            }
        } catch {
            // Directory doesn't exist
        }
    }

    // Bounded fallback scan (most recent years/months/days first, max 60 dirs)
    let dirsVisited = 0;
    const scan = async (dir: string, depth: number): Promise<string | undefined> => {
        if (depth > 3 || dirsVisited >= 60) return undefined;
        dirsVisited++;
        let entries;
        try {
            entries = await readdir(dir, { withFileTypes: true });
        } catch {
            return undefined;
        }
        const sorted = [...entries].sort((a, b) => b.name.localeCompare(a.name));
        for (const entry of sorted) {
            if (entry.isFile() && entry.name.endsWith(suffix)) {
                const full = path.join(dir, entry.name);
                codexRolloutPathCache.set(cacheKey, full);
                return full;
            }
        }
        for (const entry of sorted) {
            if (entry.isDirectory()) {
                const found = await scan(path.join(dir, entry.name), depth + 1);
                if (found) return found;
            }
        }
        return undefined;
    };
    return scan(sessionsDir, 0);
}

/**
 * Read the authoritative single-request context occupancy (`last_token_usage`)
 * and effective `model_context_window` from Codex CLI's local session rollout JSONL.
 * Mirrors T3 Code's `codexUsage.ts`: `codex exec --json`'s `turn.completed.usage`
 * reports cumulative thread totals across every API call, NOT current context size.
 */
export async function readCodexRolloutUsage(
    nativeSessionId: string,
    codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex'),
): Promise<CodexRolloutUsageSnapshot | undefined> {
    const file = await findCodexRolloutFile(nativeSessionId, codexHome);
    if (!file) return undefined;
    try {
        const raw = await readFile(file, 'utf8');
        const lines = raw.split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i].trim();
            if (!line || !line.includes('"token_count"')) continue;
            let parsed: unknown;
            try {
                parsed = JSON.parse(line);
            } catch {
                continue;
            }
            const rec = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
            const payload = rec?.payload && typeof rec.payload === 'object' ? (rec.payload as Record<string, unknown>) : null;
            if (payload?.type !== 'token_count') continue;
            const info = payload.info && typeof payload.info === 'object' ? (payload.info as Record<string, unknown>) : null;
            if (!info) continue;
            const last = info.last_token_usage && typeof info.last_token_usage === 'object'
                ? (info.last_token_usage as Record<string, unknown>)
                : null;
            if (!last) continue;
            const toNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
            const lastInputTokens = toNum(last.input_tokens);
            const lastOutputTokens = toNum(last.output_tokens);
            const lastCachedTokens = toNum(last.cached_input_tokens);
            if (lastInputTokens === 0 && lastOutputTokens === 0) continue;
            const total = info.total_token_usage && typeof info.total_token_usage === 'object'
                ? (info.total_token_usage as Record<string, unknown>)
                : null;
            const ctxWin = toNum(info.model_context_window);
            return {
                lastInputTokens,
                lastOutputTokens,
                ...(lastCachedTokens > 0 ? { lastCachedTokens } : {}),
                ...(total ? {
                    totalInputTokens: toNum(total.input_tokens),
                    totalOutputTokens: toNum(total.output_tokens),
                    totalCachedTokens: toNum(total.cached_input_tokens),
                } : {}),
                ...(ctxWin >= 1024 ? { contextWindow: ctxWin } : {}),
            };
        }
    } catch {
        return undefined;
    }
    return undefined;
}

const CLAUDE_DEFAULT_REASONING_LEVELS: ThinkingLevelValue[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Host Claude Code session env vars that must be stripped before spawning an independent
 * Claude Code CLI child (ported from T3 Code's `ClaudeHome.ts`), plus Electron's
 * `ELECTRON_RUN_AS_NODE` flag so commands Claude spawns never run Electron apps as Node.
 */
export const CLAUDE_HOST_SESSION_VARIABLES = [
    'CLAUDECODE',
    'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_CODE_HOST_SESSION_ID',
    'CLAUDE_CODE_CHILD_SESSION',
    'CLAUDE_CODE_SESSION_ATTENDED',
    'CLAUDE_CODE_MESSAGING_SOCKET',
    'CLAUDE_CODE_MESSAGING_TOKEN',
    'CLAUDE_CODE_EXECPATH',
    'CLAUDE_CODE_DESKTOP_APP_VERSION',
    'CLAUDE_EFFORT',
    'CLAUDE_PID',
    'CLAUDE_AGENT_SDK_VERSION',
] as const;

export function hasClaudeManagedMcpConfig(platform: NodeJS.Platform = process.platform): boolean {
    const managedPath = platform === 'darwin'
        ? '/Library/Application Support/ClaudeCode/managed-mcp.json'
        : platform === 'win32'
            ? 'C:\\Program Files\\ClaudeCode\\managed-mcp.json'
            : '/etc/claude-code/managed-mcp.json';
    try {
        return existsSync(managedPath);
    } catch {
        return false;
    }
}

function readClaudeSettingsEntrypoint(configDir: string): string | undefined {
    try {
        const raw = JSON.parse(readFileSync(path.join(configDir, 'settings.json'), 'utf8')) as {
            env?: { CLAUDE_CODE_ENTRYPOINT?: unknown };
        };
        const value = raw?.env?.CLAUDE_CODE_ENTRYPOINT;
        return typeof value === 'string' && value.trim() ? value.trim() : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Prepare a clean, honestly-identified process environment for Claude Code CLI:
 * - Strips parent Claude session variables and `ELECTRON_RUN_AS_NODE`.
 * - Sets `CLAUDE_CODE_ENTRYPOINT=xratu-desktop` unless the user's Claude settings override it.
 */
export function sanitizeClaudeProcessEnv(
    baseEnv: NodeJS.ProcessEnv = process.env,
    configDirOverride?: string,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...baseEnv };
    for (const key of CLAUDE_HOST_SESSION_VARIABLES) delete env[key];
    delete env.ELECTRON_RUN_AS_NODE;
    const configDir = configDirOverride?.trim()
        || env.CLAUDE_CONFIG_DIR?.trim()
        || path.join(os.homedir(), '.claude');
    const settingsEntrypoint = readClaudeSettingsEntrypoint(configDir);
    env.CLAUDE_CODE_ENTRYPOINT = settingsEntrypoint || 'xratu-desktop';
    return env;
}

/**
 * Unattended cron/interval routines on consumer Claude Pro/Max logins risk automated
 * abuse bans. Block scheduled routines when Claude Code is active without an explicit
 * pay-as-you-go `ANTHROPIC_API_KEY`.
 */
export function isClaudeScheduledRoutineBlocked(
    activeEngine: string,
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    if (activeEngine !== 'claude') return false;
    return !env.ANTHROPIC_API_KEY?.trim();
}

/**
 * Prevent non-Claude parent engines (Xratu, Codex, OpenCode) from programmatically
 * delegating subagents onto a user's consumer Claude Pro/Max subscription (ToS & ban risk).
 * Same-engine Claude sessions and explicit pay-as-you-go `ANTHROPIC_API_KEY` runs remain allowed.
 */
export function isClaudeCrossEngineSubagentBlocked(
    parentEngine: string,
    childEngine: string,
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    if (childEngine !== 'claude') return false;
    if (parentEngine === 'claude') return false;
    return !env.ANTHROPIC_API_KEY?.trim();
}

async function discoverClaudeModels(): Promise<CliEngineModelView[] | undefined> {
    const claudeDir = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude');
    const settingsFile = path.join(claudeDir, 'settings.json');
    const out: CliEngineModelView[] = [
        { id: 'default', label: 'CLI Default', reasoningLevels: CLAUDE_DEFAULT_REASONING_LEVELS },
    ];
    const seen = new Set<string>(['default']);
    try {
        const raw = JSON.parse(await readFile(settingsFile, 'utf8')) as { model?: unknown };
        if (typeof raw?.model === 'string' && raw.model.trim() && !seen.has(raw.model.trim())) {
            const configured = raw.model.trim();
            seen.add(configured);
            const known = knownModelKnowledge(configured);
            const cw = known?.contextWindow;
            const levels = normalizeReasoningLevels(known?.reasoningLevels) ?? CLAUDE_DEFAULT_REASONING_LEVELS;
            out.push({ id: configured, label: configured, ...(cw ? { contextWindow: cw } : {}), reasoningLevels: levels });
        }
    } catch {
        // Optional local settings.json
    }
    const envModel = process.env.ANTHROPIC_MODEL?.trim();
    if (envModel && !seen.has(envModel)) {
        seen.add(envModel);
        const known = knownModelKnowledge(envModel);
        const cw = known?.contextWindow;
        const levels = normalizeReasoningLevels(known?.reasoningLevels) ?? CLAUDE_DEFAULT_REASONING_LEVELS;
        out.push({ id: envModel, label: envModel, ...(cw ? { contextWindow: cw } : {}), reasoningLevels: levels });
    }
    for (const alias of [
        { id: 'sonnet', label: 'Claude Sonnet (latest)', contextWindow: 200_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: CLAUDE_DEFAULT_REASONING_LEVELS },
        { id: 'sonnet[1m]', label: 'Claude Sonnet (1M)', contextWindow: 1_000_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: CLAUDE_DEFAULT_REASONING_LEVELS },
        { id: 'opus', label: 'Claude Opus (latest)', contextWindow: 200_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: CLAUDE_DEFAULT_REASONING_LEVELS },
        { id: 'opus[1m]', label: 'Claude Opus (1M)', contextWindow: 1_000_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: CLAUDE_DEFAULT_REASONING_LEVELS },
        { id: 'haiku', label: 'Claude Haiku (latest)', contextWindow: 200_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] as ThinkingLevelValue[] },
    ]) {
        if (!seen.has(alias.id)) {
            seen.add(alias.id);
            out.push(alias);
        }
    }
    return out;
}

const openCodeModelCache = new Map<string, { at: number; models: CliEngineModelView[] }>();
const OPENCODE_CACHE_TTL_MS = 10 * 60 * 1000;

async function discoverOpenCodeModels(
    binary: string,
    catalogStore?: ModelCatalogStore,
): Promise<CliEngineModelView[] | undefined> {
    const cached = openCodeModelCache.get(binary);
    if (cached && Date.now() - cached.at < OPENCODE_CACHE_TTL_MS) {
        return cached.models;
    }
    const diskKey = `opencode:${binary}`;
    const diskCached = catalogStore ? await catalogStore.getCliModels(diskKey).catch(() => null) : null;
    if (diskCached && !diskCached.stale) {
        openCodeModelCache.set(binary, { at: diskCached.fetchedAt, models: diskCached.models });
        return diskCached.models;
    }

    const modelsDev: ModelsDevCatalog | null = catalogStore
        ? await catalogStore.ensureModelsDevCatalog().catch(() => catalogStore.peekModelsDevCatalog())
        : null;
    const env = buildProxyEnvForSubprocess('auto', process.env, { subsystem: 'threads', isOpenCodeCli: true });
    // `--standalone` prevents OpenCode v2 from spawning a persistent background `opencode serve --service` daemon.
    const res = await probeCommand(binary, ['--standalone', 'models'], 6_000, env);
    if (!res.ok) return cached?.models ?? diskCached?.models;
    const out: CliEngineModelView[] = [];
    const seen = new Set<string>();
    for (const rawLine of res.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || !line.includes('/')) continue;
        // Skip ANSI or diagnostic lines that aren't provider/model slugs.
        if (/\s/.test(line)) continue;
        const slash = line.indexOf('/');
        const provider = line.slice(0, slash).trim();
        const modelPart = line.slice(slash + 1).trim();
        if (!provider || !modelPart || seen.has(line) || isNonChatModel(modelPart)) continue;
        seen.add(line);
        const md = modelsDevModelInfo(modelsDev, provider, modelPart)
            ?? modelsDevModelInfo(modelsDev, 'opencode', line);
        const known = knownModelKnowledge(modelPart);
        const contextWindow = md?.contextWindow ?? known?.contextWindow;
        const supportsVision = md?.supportsVision ?? known?.supportsVision;
        const supportsTools = md?.supportsTools ?? known?.supportsTools;
        const supportsReasoning = md?.supportsReasoning ?? known?.supportsReasoning;
        const reasoningLevels = supportsReasoning === false
            ? undefined
            : (normalizeReasoningLevels(md?.reasoningLevels) ?? normalizeReasoningLevels(known?.reasoningLevels));
        const isFree = isOpenCodeFreeModel({
            engineId: 'opencode',
            model: line,
            provider,
            free: md?.pricing?.free === true,
        });
        out.push({
            id: line,
            label: md?.displayName ?? modelPart,
            provider,
            ...(isFree ? { free: true } : {}),
            ...(contextWindow ? { contextWindow } : {}),
            ...(supportsVision !== undefined ? { supportsVision } : {}),
            ...(supportsTools !== undefined ? { supportsTools } : {}),
            ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
            ...(reasoningLevels ? { reasoningLevels } : {}),
        });
        if (out.length >= 1900) break;
    }
    if (out.length > 0) {
        openCodeModelCache.set(binary, { at: Date.now(), models: out });
        if (catalogStore) {
            void catalogStore.setCliModels(diskKey, out).catch(() => undefined);
        }
    }
    return out.length > 0 ? out : (cached?.models ?? diskCached?.models);
}

export function clearOpenCodeModelCache(): void {
    openCodeModelCache.clear();
}

export async function resolveCliEngineBinary(
    engineId: CliEngineId,
    customPath?: string,
    dataDir?: string,
): Promise<{ binaryPath?: string; managedVersion?: string; managedInstalled: boolean }> {
    const custom = customPath?.trim();
    if (custom) {
        const resolved = await resolveBinaryPath(custom);
        return { binaryPath: resolved, managedInstalled: false };
    }
    if (engineId === 'opencode' && dataDir) {
        const managed = await getManagedOpenCodeBinary(dataDir);
        if (managed) return { binaryPath: managed, managedInstalled: true };
    }
    if (engineId === 'antigravity' && dataDir) {
        const managed = await getManagedAntigravityInfo(dataDir);
        if (managed) {
            return { binaryPath: managed.binaryPath, managedVersion: managed.version, managedInstalled: true };
        }
    }
    const desc = CLI_ENGINES.find((e) => e.id === engineId);
    const resolved = await resolveBinaryPath(desc?.defaultBinary ?? engineId);
    return { binaryPath: resolved, managedInstalled: false };
}

export function antigravityCatalogCacheKey(
    binaryPath: string | undefined,
    config?: EngineConfig,
): string {
    const auth = config?.antigravityAuth;
    return [
        'antigravity',
        binaryPath?.trim() ?? '',
        auth?.method ?? 'oauth-personal',
        auth?.gcpProject?.trim() ?? '',
        auth?.gcpLocation?.trim() ?? '',
    ].join(':');
}

export async function detectCliEngines(
    config?: EngineConfig,
    catalogStore?: ModelCatalogStore,
    dataDir?: string,
    sessionPool?: CliSessionPool,
    opts?: {
        liveProbe?: boolean;
        engineId?: CliEngineId;
        cwd?: string;
        antigravityUpdateVersion?: string;
        signal?: AbortSignal;
    },
): Promise<CliEngineStatusView[]> {
    const customPaths = config?.customPaths;
    return Promise.all(CLI_ENGINES.map(async (desc): Promise<CliEngineStatusView> => {
        const custom = customPaths?.[desc.id]?.trim();
        if (desc.id === 'antigravity') {
            // Never spawn `agy` on passive detection: it is a PyInstaller bundle (~1 GB unpack).
            // Only invoke `agy acp` during explicit liveProbe (Refresh / Sign-in).
            const resolved = await resolveCliEngineBinary('antigravity', custom, dataDir);
            const authMethod = config?.antigravityAuth?.method ?? 'oauth-personal';
            let authStatus = sessionPool?.getAntigravityAuthStatus() ?? 'unknown';
            let versionLine = resolved.managedVersion;
            let probeError: string | undefined;
            if (!resolved.binaryPath) {
                return {
                    id: desc.id,
                    label: desc.label,
                    available: false,
                    ...(custom ? { customPath: custom } : {}),
                    authBoundary: desc.authBoundary,
                    installHint: desc.installHint,
                    docsUrl: desc.docsUrl,
                    authStatus: 'unauthenticated',
                    authMethod,
                    managedInstalled: false,
                    error: 'Antigravity ACP runtime is not installed.',
                    capabilities: CLI_ENGINE_CAPABILITIES[desc.id],
                };
            }
            const catalogKey = antigravityCatalogCacheKey(resolved.binaryPath, config);
            const initialEpoch = sessionPool?.getAntigravityEpoch();
            let models = sessionPool?.getCachedAntigravityModels();
            // Only load disk models when auth isn't known to be unauthenticated, and NEVER forge
            // `authStatus = 'authenticated'` from a cached model list.
            if (!models?.length && catalogStore && authStatus !== 'unauthenticated') {
                const diskCached = await catalogStore.getCliModels(catalogKey).catch(() => null);
                const epochUnchanged = !sessionPool || sessionPool.getAntigravityEpoch() === initialEpoch;
                const stillAllowed = (sessionPool?.getAntigravityAuthStatus() ?? authStatus) !== 'unauthenticated';
                if (epochUnchanged && stillAllowed && diskCached && !diskCached.stale && diskCached.models.length > 0) {
                    models = diskCached.models;
                    sessionPool?.setCachedAntigravityModels(diskCached.models);
                } else if (!epochUnchanged && sessionPool) {
                    authStatus = sessionPool.getAntigravityAuthStatus();
                    models = sessionPool.getCachedAntigravityModels();
                }
            }
            let slashCommands = sessionPool?.getCachedSlashCommands('antigravity');
            let quota = sessionPool?.getCachedQuota('antigravity');
            const shouldLiveProbe = Boolean(
                sessionPool
                && opts?.liveProbe
                && !isOfflineMode()
                && (!opts.engineId || opts.engineId === 'antigravity'),
            );
            if (shouldLiveProbe && sessionPool) {
                const agyEnv = buildProxyEnvForSubprocess('auto', process.env, { subsystem: 'threads' });
                const probeEpoch = sessionPool.getAntigravityEpoch();
                try {
                    const live = await sessionPool.probeEngine('antigravity', resolved.binaryPath, opts?.cwd, agyEnv, opts?.signal);
                    if (sessionPool.getAntigravityEpoch() !== probeEpoch) {
                        authStatus = sessionPool.getAntigravityAuthStatus();
                        models = sessionPool.getCachedAntigravityModels();
                        slashCommands = sessionPool.getCachedSlashCommands('antigravity');
                        quota = sessionPool.getCachedQuota('antigravity');
                    } else if (live) {
                        if (live.version) versionLine = live.version;
                        if (live.authStatus) authStatus = live.authStatus;
                        if (live.authStatus === 'authenticated') {
                            if (live.models?.length) {
                                models = live.models;
                                if (catalogStore) {
                                    void catalogStore.setCliModels(catalogKey, live.models).catch(() => undefined);
                                }
                            }
                            if (live.slashCommands?.length) slashCommands = live.slashCommands;
                        } else {
                            models = undefined;
                            slashCommands = undefined;
                            quota = undefined;
                            if (catalogStore) {
                                void catalogStore.clearCliModels(catalogKey).catch(() => undefined);
                                void catalogStore.clearCliModels('antigravity').catch(() => undefined);
                            }
                        }
                    }
                } catch (err) {
                    if (err instanceof Error && err.name === 'AbortError') throw err;
                    if (sessionPool.getAntigravityEpoch() !== probeEpoch) {
                        authStatus = sessionPool.getAntigravityAuthStatus();
                        models = sessionPool.getCachedAntigravityModels();
                        slashCommands = sessionPool.getCachedSlashCommands('antigravity');
                        quota = sessionPool.getCachedQuota('antigravity');
                    } else {
                        probeError = (err instanceof Error ? err.message : String(err)).slice(0, 512);
                        authStatus = 'unknown';
                        models = undefined;
                        slashCommands = undefined;
                        quota = undefined;
                    }
                }
                if (authStatus === 'authenticated' && sessionPool.getAntigravityEpoch() === probeEpoch) {
                    const liveQuota = await sessionPool.refreshQuota('antigravity', resolved.binaryPath, opts?.cwd, agyEnv, opts?.signal).catch(() => undefined);
                    if (sessionPool.getAntigravityEpoch() === probeEpoch && liveQuota) {
                        quota = liveQuota;
                    } else if (sessionPool.getAntigravityEpoch() !== probeEpoch) {
                        authStatus = sessionPool.getAntigravityAuthStatus();
                        models = sessionPool.getCachedAntigravityModels();
                        slashCommands = sessionPool.getCachedSlashCommands('antigravity');
                        quota = sessionPool.getCachedQuota('antigravity');
                    }
                }
            }
            return {
                id: desc.id,
                label: desc.label,
                available: true,
                binaryPath: resolved.binaryPath,
                ...(custom ? { customPath: custom } : {}),
                ...(versionLine ? { version: versionLine } : {}),
                ...(models?.length ? { models } : {}),
                ...(quota ? { quota } : {}),
                ...(slashCommands && slashCommands.length > 0 ? { slashCommands } : {}),
                ...(quota?.plan ? { accountPlan: quota.plan } : {}),
                ...(probeError ? { error: probeError } : {}),
                authStatus,
                authMethod,
                managedInstalled: resolved.managedInstalled,
                ...(opts?.antigravityUpdateVersion ? { updateAvailableVersion: opts.antigravityUpdateVersion } : {}),
                capabilities: CLI_ENGINE_CAPABILITIES[desc.id],
                authBoundary: desc.authBoundary,
                installHint: desc.installHint,
                docsUrl: desc.docsUrl,
            };
        }

        const managed = !custom && desc.id === 'opencode' && dataDir
            ? await getManagedOpenCodeBinary(dataDir)
            : undefined;
        const candidate = custom || managed || desc.defaultBinary;
        const resolvedFirst = await resolveBinaryPath(candidate);
        const execCandidate = resolvedFirst ?? candidate;
        const probe = await probeCommand(execCandidate, ['--version'], 4_000);
        if (!probe.ok) {
            return {
                id: desc.id,
                label: desc.label,
                available: false,
                ...(custom ? { customPath: custom } : {}),
                authBoundary: desc.authBoundary,
                installHint: desc.installHint,
                docsUrl: desc.docsUrl,
                error: probe.error,
                capabilities: CLI_ENGINE_CAPABILITIES[desc.id],
            };
        }
        const versionLine = (probe.stdout || probe.stderr)
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find(Boolean)
            ?.slice(0, 120);
        if (desc.id === 'opencode' && !isSupportedOpenCodeVersion(versionLine)) {
            return {
                id: desc.id,
                label: desc.label,
                available: false,
                binaryPath: execCandidate,
                ...(custom ? { customPath: custom } : {}),
                ...(versionLine ? { version: versionLine } : {}),
                authBoundary: desc.authBoundary,
                installHint: desc.installHint,
                docsUrl: desc.docsUrl,
                error: `OpenCode v2+ is required (found ${versionLine || 'unknown version'}). Install the managed OpenCode v2 runtime in Settings → Engines.`,
                capabilities: CLI_ENGINE_CAPABILITIES[desc.id],
            };
        }
        let models = desc.id === 'opencode'
            ? await discoverOpenCodeModels(execCandidate, catalogStore)
            : desc.id === 'codex'
                ? await discoverCodexModels()
                : desc.id === 'claude'
                    ? await discoverClaudeModels()
                    : undefined;
        let quota = sessionPool?.getCachedQuota(desc.id);
        let slashCommands = sessionPool?.getCachedSlashCommands(desc.id);
        let accountPlan = quota?.plan;
        let accountEmail = quota?.accountEmail;

        const shouldLiveProbe = Boolean(
            sessionPool
            && opts?.liveProbe
            && !isOfflineMode()
            && (!opts.engineId || opts.engineId === desc.id),
        );
        if (shouldLiveProbe && sessionPool) {
            const live = await sessionPool.probeEngine(desc.id, execCandidate, opts?.cwd).catch(() => undefined);
            if (live) {
                if (live.models && live.models.length > 1) models = live.models;
                if (live.quota) quota = live.quota;
                if (live.slashCommands && live.slashCommands.length > 0) slashCommands = live.slashCommands;
                if (live.accountPlan) accountPlan = live.accountPlan;
                if (live.accountEmail) accountEmail = live.accountEmail;
            }
        }
        if (desc.id === 'claude' && models) {
            models = models.map((m) => ({ ...m, supportsFastMode: m.supportsFastMode ?? true }));
        }
        return {
            id: desc.id,
            label: desc.label,
            available: true,
            binaryPath: execCandidate,
            ...(custom ? { customPath: custom } : {}),
            ...(versionLine ? { version: versionLine } : {}),
            ...(models ? { models } : {}),
            ...(quota ? { quota } : {}),
            ...(slashCommands && slashCommands.length > 0 ? { slashCommands } : {}),
            ...(accountPlan ? { accountPlan } : {}),
            ...(accountEmail ? { accountEmail } : {}),
            capabilities: CLI_ENGINE_CAPABILITIES[desc.id],
            authBoundary: desc.authBoundary,
            installHint: desc.installHint,
            docsUrl: desc.docsUrl,
        };
    }));
}

export interface RunCliEngineOptions {
    engineId: CliEngineId;
    binary?: string;
    dataDir?: string;
    cwd: string;
    prompt: string;
    mode: ExecutionMode;
    model?: string;
    reasoningEffort?: string;
    nativeSessionId?: string;
    archived?: boolean;
    mcpConfigPath?: string;
    codexConfigOverrides?: string[];
    imagePaths?: string[];
    appendSystemPrompt?: string;
    restrictedChild?: boolean;
    claudeNativeTools?: readonly string[];
    claudeAllowedTools?: readonly string[];
    disableProjectConfig?: boolean;
    hasManagedMcpConfig?: boolean;
    promptSuggestions?: boolean;
    fastMode?: boolean;
    serviceTier?: CliServiceTier;
    env?: NodeJS.ProcessEnv;
    signal: AbortSignal;
    onEvent: (event: CliParsedEvent) => void;
}

export async function runCliEngineTurn(opts: RunCliEngineOptions): Promise<{
    exitCode: number | null;
    stderr: string;
}> {
    if (isOfflineMode()) {
        throw new Error('Xratu offline mode blocks external CLI engines that require cloud endpoints.');
    }
    const descriptor = CLI_ENGINES.find((e) => e.id === opts.engineId);
    const managed = !opts.binary?.trim() && opts.engineId === 'opencode' && opts.dataDir
        ? await getManagedOpenCodeBinary(opts.dataDir)
        : undefined;
    const rawBinary = opts.binary?.trim() || managed || descriptor?.defaultBinary || opts.engineId;
    const binary = (await resolveBinaryPath(rawBinary)) ?? rawBinary;
    const invocation = buildCliEngineInvocation(opts.engineId, {
        prompt: opts.prompt,
        mode: opts.mode,
        model: opts.model,
        reasoningEffort: opts.reasoningEffort,
        nativeSessionId: opts.nativeSessionId,
        archived: opts.archived,
        cwd: opts.cwd,
        mcpConfigPath: opts.mcpConfigPath,
        codexConfigOverrides: opts.codexConfigOverrides,
        imagePaths: opts.imagePaths,
        appendSystemPrompt: opts.appendSystemPrompt,
        restrictedChild: opts.restrictedChild,
        claudeNativeTools: opts.claudeNativeTools,
        claudeAllowedTools: opts.claudeAllowedTools,
        disableProjectConfig: opts.disableProjectConfig,
        hasManagedMcpConfig: opts.hasManagedMcpConfig ?? (opts.engineId === 'claude' ? hasClaudeManagedMcpConfig() : undefined),
        promptSuggestions: opts.promptSuggestions,
        fastMode: opts.fastMode,
        serviceTier: opts.serviceTier,
    });
    const claudeStreamInput = opts.engineId === 'claude';
    if (claudeStreamInput) invocation.args.push('--input-format', 'stream-json');
    const claudeContentBlocks: Array<Record<string, unknown>> = [];
    if (claudeStreamInput && opts.imagePaths?.length) {
        const mimeByExt: Record<string, string> = {
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.gif': 'image/gif',
            '.webp': 'image/webp',
        };
        for (const imgPath of opts.imagePaths) {
            const trimmed = imgPath.trim();
            if (!trimmed) continue;
            const buf = await readFile(trimmed);
            const ext = path.extname(trimmed).toLowerCase();
            const mediaType = mimeByExt[ext] ?? 'image/png';
            claudeContentBlocks.push({
                type: 'image',
                source: { type: 'base64', media_type: mediaType, data: buf.toString('base64') },
            });
        }
    }
    if (claudeStreamInput) {
        claudeContentBlocks.push({ type: 'text', text: invocation.stdinText ?? '' });
    }
    const spawnSpec = resolveWindowsCliSpawn(binary, invocation.args);

    return new Promise((resolve, reject) => {
        if (opts.signal.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
        }
        const env = opts.engineId === 'claude'
            ? sanitizeClaudeProcessEnv(opts.env ?? process.env)
            : { ...(opts.env ?? process.env) };
        if (opts.engineId === 'opencode') {
            // OpenCode v2 chooses PWD ahead of process.cwd() when opening a session.
            // Windows treats environment variable names case-insensitively.
            for (const key of Object.keys(env)) {
                if (key.toUpperCase() === 'PWD') delete env[key];
            }
            env.PWD = opts.cwd;
            if (opts.disableProjectConfig) {
                env.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
            }
        }
        const child = spawn(spawnSpec.file, spawnSpec.args, {
            cwd: opts.cwd,
            env,
            detached: process.platform !== 'win32',
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
        });
        child.stdin?.on('error', () => undefined);

        let buffer = '';
        let stderr = '';
        let settled = false;
        let termination: Promise<void> | undefined;
        let forceTimer: NodeJS.Timeout | undefined;
        let abortDeadline: NodeJS.Timeout | undefined;

        const forceTermination = () => {
            termination = child.exitCode === null && child.signalCode === null ? killTree(child.pid) : Promise.resolve();
        };
        const onAbort = () => {
            if (claudeStreamInput && child.stdin?.writable) {
                child.stdin.end(`${JSON.stringify({
                    type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' },
                })}\n`);
                forceTimer = setTimeout(forceTermination, 1500);
                forceTimer.unref();
            } else {
                forceTermination();
            }
            // A resumed turn must wait for the previous process and its stdio to close.
            abortDeadline = setTimeout(() => {
                if (settled) return;
                settled = true;
                reject(new Error(`${descriptor?.label ?? opts.engineId} did not stop in time.`));
            }, 12_000);
            abortDeadline.unref();
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });

        if (claudeStreamInput) {
            child.stdin?.write(`${JSON.stringify({
                type: 'user', session_id: opts.nativeSessionId ?? '', parent_tool_use_id: null,
                message: { role: 'user', content: claudeContentBlocks },
            })}\n`);
        } else {
            child.stdin?.end(invocation.stdinText);
        }

        const flushLine = (rawLine: string) => {
            if (opts.signal.aborted) return;
            const events = parseCliEngineLine(opts.engineId, rawLine);
            for (const ev of events) {
                if (ev.type === 'turnFinished' && claudeStreamInput && !opts.signal.aborted) child.stdin?.end();
                opts.onEvent(ev);
            }
        };

        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
            buffer += chunk;
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';
            for (const line of lines) {
                flushLine(line);
            }
        });

        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk: string) => {
            if (stderr.length < 16_000) stderr += chunk;
        });

        child.on('error', (err) => {
            opts.signal.removeEventListener('abort', onAbort);
            clearTimeout(forceTimer);
            clearTimeout(abortDeadline);
            if (!settled) {
                settled = true;
                const code = (err as NodeJS.ErrnoException).code;
                reject(new Error(code === 'ENOENT'
                    ? `${descriptor?.label ?? opts.engineId} CLI binary "${binary}" was not found. Configure its path in Settings → Providers.`
                    : err.message));
            }
        });

        child.on('close', async (code) => {
            opts.signal.removeEventListener('abort', onAbort);
            clearTimeout(forceTimer);
            if (opts.signal.aborted) {
                await termination;
                clearTimeout(abortDeadline);
                if (!settled) {
                    settled = true;
                    reject(new DOMException('Aborted', 'AbortError'));
                }
                return;
            }
            if (buffer.trim()) flushLine(buffer);
            if (!settled) {
                settled = true;
                resolve({ exitCode: code, stderr: stderr.trim() });
            }
        });
    });
}

/**
 * Check an exit using the same standalone runtime and native auth as a real turn.
 * A session ID or a clean process exit alone does not prove quota is available.
 */
export async function probeOpenCodeCliModel(opts: {
    dataDir?: string;
    customBinaryPath?: string;
    model: string;
    proxyUrl: string;
    signal: AbortSignal;
}): Promise<ProxyProbeResult> {
    if (isOfflineMode() || opts.signal.aborted) return { ok: false };
    const slug = normalizeOpenCodeModelSlug(opts.model);
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(slug) || !isOpenCodeFreeModel({ engineId: 'opencode', model: slug })) {
        return { ok: false };
    }
    const managed = !opts.customBinaryPath?.trim() && opts.dataDir
        ? await getManagedOpenCodeBinary(opts.dataDir)
        : undefined;
    const binary = await resolveBinaryPath(opts.customBinaryPath?.trim() || managed || 'opencode');
    if (!binary || opts.signal.aborted) return { ok: false };

    const cwd = await mkdtemp(path.join(os.tmpdir(), 'xratu-opencode-probe-'));
    const resultAbort = new AbortController();
    const timeoutSignal = AbortSignal.timeout(25_000);
    const signal = AbortSignal.any([opts.signal, resultAbort.signal, timeoutSignal]);
    const start = Date.now();
    let verdict: ProxyProbeResult | undefined;
    let output = '';
    const MAX_PROBE_OUTPUT_CHARS = 4096;

    const classify = (body: string): ProxyProbeResult => {
        const { kind, cooldownUntil } = classifyOpenCodeRotatableError({ endpoint: 'https://opencode.ai', isOpenCodeCli: true, body });
        return { ok: false, kind, cooldownUntil, latencyMs: Date.now() - start };
    };
    const timedOutLocally = () => timeoutSignal.aborted && !opts.signal.aborted && !resultAbort.signal.aborted;

    try {
        const result = await runCliEngineTurn({
            engineId: 'opencode',
            binary: path.resolve(binary),
            cwd,
            archived: true,
            prompt: 'Reply with OK only.',
            mode: 'plan',
            model: `opencode/${slug}`,
            env: {
                ...proxyEnvForUrl(process.env, opts.proxyUrl),
                OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
                OPENCODE_DISABLE_AUTOUPDATE: 'true',
            },
            signal,
            onEvent: (event) => {
                if (verdict || signal.aborted) return;
                if (event.type === 'text') {
                    if (output.length < MAX_PROBE_OUTPUT_CHARS) {
                        output += event.text.slice(0, MAX_PROBE_OUTPUT_CHARS - output.length);
                    }
                } else if (event.type === 'error' || event.type === 'retry') {
                    const failure = classify(event.message);
                    if (event.type === 'error' || failure.kind) verdict = failure;
                }
                if (verdict) resultAbort.abort();
            },
        });
        if (verdict) return verdict;
        if (timedOutLocally()) return { ok: false, kind: 'dead', latencyMs: Date.now() - start };
        const failure = classify([result.stderr, output].filter(Boolean).join('\n'));
        return !signal.aborted && result.exitCode === 0 && !failure.kind && /^[*_`"'\s]*ok(?:ay)?[.!]*[*_`"'\s]*$/i.test(output.trim())
            ? { ok: true, latencyMs: Date.now() - start } : failure;
    } catch {
        if (verdict) return verdict;
        return timedOutLocally() ? { ok: false, kind: 'dead', latencyMs: Date.now() - start } : { ok: false };
    } finally {
        await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    }
}
