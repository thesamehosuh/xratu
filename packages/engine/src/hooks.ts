/**
 * Deterministic Lifecycle Hooks (`PreToolUse`, `PostToolUse`, `Stop`, `Notification`).
 *
 * Hooks execute user-configured shell/CLI commands with a JSON payload on stdin
 * and bounded timeouts + process-tree cleanup. Project-level hooks in
 * `<workspaceRoot>/.xratu/hooks.json` are treated as untrusted repository config
 * and only execute when the user explicitly trusts project hooks for that project.
 */

import * as cp from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { killTree } from './tooling/processTree';

function isStrictlyWithin(root: string, target: string): boolean {
    const rel = path.relative(root, target);
    return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export type HookEvent = 'PreToolUse' | 'PostToolUse' | 'Stop' | 'Notification';

export interface HookEntry {
    id: string;
    event: HookEvent;
    /** Matcher for PreToolUse / PostToolUse: `*`, exact name, pipe-separated (`edit_file|write_file`), or glob (`mcp__*`). */
    matcher?: string;
    command: string;
    timeoutMs?: number;
    enabled?: boolean;
    /** Optional description shown in Settings. */
    label?: string;
}

export interface HookEntryView extends HookEntry {
    source: 'global' | 'project';
}

export interface LoadedHooks {
    globalHooks: HookEntry[];
    projectHooks: HookEntry[];
    globalPath: string;
    projectPath: string | null;
}

export interface HookExecutionResult {
    hookId: string;
    event: HookEvent;
    exitCode: number | null;
    blocked: boolean;
    reason?: string;
    additionalContext?: string;
    stdout: string;
    stderr: string;
    timedOut?: boolean;
    durationMs: number;
}

export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
export const MAX_HOOK_TIMEOUT_MS = 60_000;
export const MAX_HOOK_OUTPUT_BYTES = 32_768;
export const MAX_HOOKS_PER_FILE = 64;

const VALID_EVENTS = new Set<HookEvent>(['PreToolUse', 'PostToolUse', 'Stop', 'Notification']);

export function normalizeHookEntries(raw: unknown): HookEntry[] {
    const list = Array.isArray(raw)
        ? raw
        : (raw && typeof raw === 'object' && Array.isArray((raw as { hooks?: unknown }).hooks)
            ? (raw as { hooks: unknown[] }).hooks
            : []);
    const out: HookEntry[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < list.length && out.length < MAX_HOOKS_PER_FILE; i++) {
        const item = list[i];
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const event = typeof rec.event === 'string' && VALID_EVENTS.has(rec.event as HookEvent)
            ? (rec.event as HookEvent)
            : null;
        const command = typeof rec.command === 'string' ? rec.command.trim().slice(0, 2048) : '';
        if (!event || !command) continue;
        let id = typeof rec.id === 'string' && rec.id.trim()
            ? rec.id.trim().slice(0, 64)
            : `hook-${i + 1}`;
        while (seenIds.has(id)) id = `${id}-${out.length + 1}`;
        seenIds.add(id);
        const matcher = typeof rec.matcher === 'string' && rec.matcher.trim()
            ? rec.matcher.trim().slice(0, 256)
            : undefined;
        const label = typeof rec.label === 'string' && rec.label.trim()
            ? rec.label.trim().slice(0, 120)
            : undefined;
        const timeoutMs = typeof rec.timeoutMs === 'number' && Number.isFinite(rec.timeoutMs) && rec.timeoutMs >= 200
            ? Math.min(MAX_HOOK_TIMEOUT_MS, Math.round(rec.timeoutMs))
            : undefined;
        out.push({
            id,
            event,
            command,
            ...(matcher ? { matcher } : {}),
            ...(label ? { label } : {}),
            ...(timeoutMs ? { timeoutMs } : {}),
            enabled: rec.enabled !== false,
        });
    }
    return out;
}

export function hookMatchesTarget(matcher: string | undefined, target?: string): boolean {
    const raw = (matcher ?? '').trim();
    if (!raw || raw === '*') return true;
    if (!target) return false;
    const parts = raw.split('|').map((p) => p.trim()).filter(Boolean);
    if (!parts.length) return true;
    for (const part of parts) {
        if (part === '*' || part === target) return true;
        if (part.includes('*')) {
            const pattern: string = part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
            if (new RegExp(`^${pattern}$`).test(target)) return true;
        }
    }
    return false;
}

async function readHooksFile(filePath: string): Promise<HookEntry[]> {
    try {
        const text = (await readFile(filePath, 'utf8')).replace(/^\uFEFF/, '');
        return normalizeHookEntries(JSON.parse(text));
    } catch {
        return [];
    }
}

export async function loadHooks(appDataDir: string, workspaceRoot?: string): Promise<LoadedHooks> {
    const globalPath = path.join(appDataDir, 'hooks.json');
    const globalHooks = await readHooksFile(globalPath);
    let projectPath: string | null = null;
    let projectHooks: HookEntry[] = [];
    if (workspaceRoot) {
        try {
            const wsReal = await realpath(workspaceRoot);
            const candidate = path.join(wsReal, '.xratu', 'hooks.json');
            projectPath = candidate;
            try {
                const realCandidate = await realpath(candidate);
                if (isStrictlyWithin(wsReal, realCandidate)) {
                    projectHooks = await readHooksFile(realCandidate);
                }
            } catch {
                // Missing project hooks file is normal.
            }
        } catch {
            // Unavailable workspace.
        }
    }
    return { globalHooks, projectHooks, globalPath, projectPath };
}

export async function saveHooks(
    target: 'global' | 'project',
    hooks: HookEntry[],
    appDataDir: string,
    workspaceRoot?: string,
): Promise<string> {
    const clean = normalizeHookEntries(hooks);
    let realParent: string;
    if (target === 'global') {
        await mkdir(appDataDir, { recursive: true });
        realParent = await realpath(appDataDir);
    } else {
        if (!workspaceRoot) throw new Error('Workspace root is required to save project hooks.');
        const wsReal = await realpath(workspaceRoot);
        const xratuDir = path.join(wsReal, '.xratu');
        try {
            const st = await lstat(xratuDir);
            if (st.isSymbolicLink() || !st.isDirectory()) {
                throw new Error('Refusing to save project hooks through a symlinked or non-directory .xratu path.');
            }
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
            await mkdir(xratuDir, { recursive: true });
        }
        realParent = await realpath(xratuDir);
        if (!isStrictlyWithin(wsReal, realParent)) {
            throw new Error('Refusing to save project hooks outside the workspace root.');
        }
    }

    const filePath = path.join(realParent, 'hooks.json');
    try {
        const st = await lstat(filePath);
        if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error('Refusing to overwrite a symlinked or non-file hooks.json.');
        }
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    const tempPath = path.join(realParent, `.hooks-${randomUUID()}.tmp`);
    try {
        await writeFile(tempPath, JSON.stringify({ version: 1, hooks: clean }, null, 2) + '\n', {
            encoding: 'utf8',
            flag: 'wx',
        });
        await rename(tempPath, filePath);
    } catch (err) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        throw err;
    }
    return filePath;
}

export async function runSingleHook(
    hook: HookEntry,
    payload: Record<string, unknown>,
    cwd: string,
    signal?: AbortSignal,
): Promise<HookExecutionResult> {
    const startedAt = Date.now();
    const timeoutMs = Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(200, hook.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS));

    return new Promise<HookExecutionResult>((resolve) => {
        const isWin = process.platform === 'win32';
        const shellFile = isWin ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
        const winHookCmd = hook.command.startsWith('"') && hook.command.endsWith('"') ? `"${hook.command}"` : hook.command;
        const shellArgs = isWin ? ['/d', '/s', '/c', winHookCmd] : ['-c', hook.command];

        let settled = false;
        let timedOut = false;
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;

        let child: cp.ChildProcess;
        try {
            child = cp.spawn(shellFile, shellArgs, {
                cwd,
                env: {
                    ...process.env,
                    XRATU_HOOK_EVENT: hook.event,
                },
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true,
                windowsVerbatimArguments: isWin,
                ...(isWin ? {} : { detached: true }),
            });
            child.stdin?.on('error', () => undefined);
        } catch (err) {
            resolve({
                hookId: hook.id,
                event: hook.event,
                exitCode: null,
                blocked: false,
                stdout: '',
                stderr: err instanceof Error ? err.message : String(err),
                durationMs: Date.now() - startedAt,
            });
            return;
        }

        const finish = (exitCode: number | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
            const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();

            let blocked = hook.event === 'PreToolUse' && exitCode === 2;
            let reason: string | undefined = blocked ? (stderr || stdout || `Blocked by hook "${hook.label || hook.id}".`) : undefined;
            let additionalContext: string | undefined;

            if (stdout.startsWith('{') && stdout.endsWith('}')) {
                try {
                    const parsed = JSON.parse(stdout) as Record<string, unknown>;
                    if (hook.event === 'PreToolUse' && (parsed.decision === 'block' || parsed.decision === 'deny')) {
                        blocked = true;
                        if (typeof parsed.reason === 'string' && parsed.reason.trim()) {
                            reason = parsed.reason.trim().slice(0, 1024);
                        }
                    }
                    if (typeof parsed.additionalContext === 'string' && parsed.additionalContext.trim()) {
                        additionalContext = parsed.additionalContext.trim().slice(0, 4096);
                    }
                } catch {
                    // Non-JSON stdout is fine.
                }
            }

            resolve({
                hookId: hook.id,
                event: hook.event,
                exitCode,
                blocked,
                ...(reason ? { reason } : {}),
                ...(additionalContext ? { additionalContext } : {}),
                stdout,
                stderr,
                ...(timedOut ? { timedOut: true } : {}),
                durationMs: Date.now() - startedAt,
            });
        };

        const killChild = () => {
            if (child.pid) void killTree(child.pid);
            else {
                try { child.kill('SIGKILL'); } catch { /* ignore */ }
            }
        };

        const onAbort = () => {
            killChild();
            finish(null);
        };
        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(() => {
            timedOut = true;
            killChild();
            finish(null);
        }, timeoutMs);

        child.stdout?.on('data', (chunk: Buffer) => {
            if (stdoutBytes >= MAX_HOOK_OUTPUT_BYTES) return;
            const take = chunk.subarray(0, MAX_HOOK_OUTPUT_BYTES - stdoutBytes);
            stdoutChunks.push(take);
            stdoutBytes += take.length;
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            if (stderrBytes >= MAX_HOOK_OUTPUT_BYTES) return;
            const take = chunk.subarray(0, MAX_HOOK_OUTPUT_BYTES - stderrBytes);
            stderrChunks.push(take);
            stderrBytes += take.length;
        });

        child.on('error', (err) => {
            stderrChunks.push(Buffer.from(err.message));
            finish(null);
        });
        child.on('close', (code) => finish(code));

        try {
            child.stdin?.end(JSON.stringify(payload));
        } catch {
            // Ignore EPIPE when hook exits before reading stdin.
        }
    });
}

export async function runHooksForEvent(opts: {
    event: HookEvent;
    hooks: readonly HookEntry[];
    cwd: string;
    toolName?: string;
    payload: Record<string, unknown>;
    signal?: AbortSignal;
}): Promise<{
    blocked: boolean;
    reason?: string;
    additionalContext: string[];
    results: HookExecutionResult[];
}> {
    const matching = opts.hooks.filter((h) => h.enabled !== false && h.event === opts.event && hookMatchesTarget(h.matcher, opts.toolName));
    const results: HookExecutionResult[] = [];
    const additionalContext: string[] = [];

    for (const hook of matching) {
        if (opts.signal?.aborted) break;
        const result = await runSingleHook(hook, { ...opts.payload, event: opts.event }, opts.cwd, opts.signal);
        results.push(result);
        if (result.additionalContext) additionalContext.push(result.additionalContext);
        if (result.blocked) {
            return {
                blocked: true,
                reason: result.reason,
                additionalContext,
                results,
            };
        }
    }
    return { blocked: false, additionalContext, results };
}
