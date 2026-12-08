/**
 * Terminal process ownership for the tool layer.
 * Ported from ~/Projects/xratu/src/tooling/backgroundJobs.ts (zero editor deps).
 */

import * as cp from 'child_process';
import { randomUUID } from 'crypto';
import { killPids, killTree, snapshotTree } from './processTree';
import {
    captureIdentity,
    captureIdentityAsync,
    processIdentityStatus,
    processIdentityStatusAsync,
    processLivenessStatus,
    type ProcessIdentity,
} from './processIdentity';
import { terminalSpawn, terminalFailureHint, appendHintToResult } from './shellPlatform';

export const MAX_STREAM_CHARS = 200_000;
export const MAX_RESULT_CHARS = 200_000;
export const IDLE_KILL_MS = 600_000;
export const HARD_CAP_MS = 1_800_000;
export const MAX_BACKGROUND_JOBS = 16;
export const FINISHED_RETENTION_MS = 30 * 60_000;
export const MAX_WAIT_MS = 300_000;
export const DEFAULT_WAIT_MS = 5_000;

export type TerminalJobStatus = 'running' | 'exited' | 'killed' | 'failed';

export interface TerminalJob {
    id: string;
    command: string;
    cwd: string;
    pid: number | undefined;
    startedAt: number;
    finishedAt?: number;
    background: boolean;
    readonly backgroundedByUser: boolean;
    readonly detached?: boolean;
    status: TerminalJobStatus;
    exitCode: number | null;
    killReason: string | null;
    error: Error | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly output: string;
    uptimeSeconds(): number;
    readonly callId?: string;
    readonly sessionId?: string;
    readonly identity?: ProcessIdentity;
    writeInput?(text: string, end: boolean): Promise<void>;
    kill(why: string): void | false;
    readonly finished: Promise<void>;
    readonly released: Promise<'exited' | 'backgrounded'>;
    moveToBackground(byUser?: boolean): boolean;
}

export interface BackgroundJobRecord {
    id: string;
    command: string;
    cwd: string;
    identity: ProcessIdentity;
    startedAt: number;
    uptimeSeconds: number;
    backgroundedByUser: boolean;
    status: TerminalJobStatus;
    exitCode: number | null;
}

export interface SpawnTerminalJobOptions {
    stdin?: string;
    interactive?: boolean;
    workspaceRoot: string;
    command: string;
    onOutput?: (chunk: string) => void;
    background?: boolean;
    idleKillMs?: number;
    hardCapMs?: number;
    id?: string;
    callId?: string;
    sessionId?: string;
    env?: NodeJS.ProcessEnv;
}

export function clipTail(text: string, limit = MAX_STREAM_CHARS): string {
    return text.length > limit ? text.slice(-limit) : text;
}

function nextJobId(): string {
    return `job-${randomUUID()}`;
}

const jobs = new Map<string, TerminalJob>();
const callIndex = new Map<string, TerminalJob>();

function pruneFinished(): void {
    const cutoff = Date.now() - FINISHED_RETENTION_MS;
    for (const [id, job] of [...jobs]) {
        if (job.status !== 'running' && (job.finishedAt ?? 0) < cutoff) jobs.delete(id);
    }
}

function reserveBackgroundSlot(jobId: string): void {
    pruneFinished();
    if (jobs.has(jobId)) return;
    const running = [...jobs.values()].filter((j) => j.status === 'running');
    if (running.length < MAX_BACKGROUND_JOBS) return;
    const oldest = running.reduce((a, b) => (a.startedAt <= b.startedAt ? a : b));
    throw new Error(
        `too many background jobs running (${running.length}/${MAX_BACKGROUND_JOBS}) - wait for or kill one first`
        + `; the oldest is ${oldest.id}, running ${oldest.uptimeSeconds()}s`
        + '. Use `process` with action "list" to see them.',
    );
}

const ADOPTED_REVALIDATE_MS = 10_000;

export function adoptDetachedJob(spec: BackgroundJobRecord): TerminalJob {
    const { identity } = spec;
    let killReason: string | null = null;
    let finishedAt: number | undefined;
    let lastChecked = 0;
    let checking = false;
    let resolveFinished: (() => void) | undefined;
    const finished = new Promise<void>((resolve) => { resolveFinished = resolve; });

    const revalidate = (): void => {
        if (finishedAt !== undefined) return;
        const now = Date.now();
        if (now - lastChecked < ADOPTED_REVALIDATE_MS) return;
        const update = (status: ReturnType<typeof processIdentityStatus>) => {
            if (finishedAt !== undefined || status === 'same' || status === 'unknown') return;
            finishedAt = Date.now();
            resolveFinished?.();
            onJobsChanged?.();
        };
        if (process.platform !== 'win32') {
            lastChecked = now;
            update(processIdentityStatus(identity));
            return;
        }
        const known = processLivenessStatus(identity);
        if (known) { lastChecked = now; update(known); return; }
        if (checking) return;
        lastChecked = now;
        checking = true;
        void processIdentityStatusAsync(identity).then(update).finally(() => { checking = false; });
    };

    const entry: TerminalJob = {
        id: spec.id,
        command: spec.command,
        cwd: spec.cwd,
        pid: identity.pid,
        startedAt: spec.startedAt,
        background: true,
        backgroundedByUser: spec.backgroundedByUser,
        detached: true,
        identity,
        get finishedAt() { revalidate(); return finishedAt; },
        get status() { revalidate(); return killReason ? 'killed' : finishedAt === undefined ? 'running' : 'exited'; },
        get exitCode() { return null; },
        get killReason() { return killReason; },
        get error() { return null; },
        get stdout() { return ''; },
        get stderr() { return ''; },
        get output() { return ''; },
        uptimeSeconds: () => Math.round(((finishedAt ?? Date.now()) - spec.startedAt) / 1000),
        kill(why: string) {
            if (killReason || finishedAt !== undefined) return;
            const fastStatus = process.platform === 'win32' ? processLivenessStatus(identity) : null;
            if (fastStatus && fastStatus !== 'same') {
                finishedAt = Date.now();
                onJobsChanged?.();
                resolveFinished?.();
                return;
            }
            const identityStatus = processIdentityStatus(identity);
            if (identityStatus === 'unknown') return false;
            if (identityStatus !== 'same') {
                finishedAt = Date.now();
                onJobsChanged?.();
                resolveFinished?.();
                return;
            }
            killReason = why;
            finishedAt = Date.now();
            onJobsChanged?.();
            const tree = snapshotTree(identity.pid);
            const done = killTree(identity.pid).then(() => killPids(tree));
            const fallback = setTimeout(() => resolveFinished?.(), 5000);
            void done.finally(() => clearTimeout(fallback));
            void done.then(() => resolveFinished?.());
        },
        moveToBackground: () => false,
        finished,
        released: Promise.resolve('exited'),
    };
    jobs.set(spec.id, entry);
    return entry;
}

export function listTerminalJobs(): TerminalJob[] {
    pruneFinished();
    return [...jobs.values()];
}

export function backgroundJobViews(entries = listTerminalJobs()) {
    return [...entries].filter(job => job.background)
        .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running')
            || (b.status === 'running' ? b.startedAt : b.finishedAt ?? b.startedAt)
            - (a.status === 'running' ? a.startedAt : a.finishedAt ?? a.startedAt))
        .slice(0, 32)
        .map(job => ({
            jobId: job.id,
            command: job.command,
            running: job.status === 'running',
            uptimeSeconds: job.uptimeSeconds(),
            detached: !!job.detached,
            status: job.status,
            exitCode: job.exitCode,
            startedAt: job.startedAt,
            finishedAt: job.finishedAt,
            cwd: job.cwd,
            pid: job.pid,
            output: (job.output || job.error?.message || '').slice(-20_000),
        }));
}

export function getTerminalJob(id: string | undefined): TerminalJob | undefined {
    if (!id) return undefined;
    pruneFinished();
    return jobs.get(id);
}

export function getJobByCallId(callId: string | undefined): TerminalJob | undefined {
    if (!callId) return undefined;
    return callIndex.get(callId);
}

export function spawnTerminalJob(options: SpawnTerminalJobOptions): TerminalJob {
    const {
        workspaceRoot,
        command,
        onOutput,
        background: startBackground = false,
        idleKillMs = IDLE_KILL_MS,
        hardCapMs = HARD_CAP_MS,
        id = nextJobId(),
        callId,
    } = options;

    const isWindows = process.platform === 'win32';
    if (startBackground) reserveBackgroundSlot(id);
    const { file, args, windowsVerbatimArguments } = terminalSpawn(process.platform, command);

    let stdout = '';
    let stderr = '';
    let merged = '';
    let killReason: string | null = null;
    let status: TerminalJobStatus = 'running';
    let exitCode: number | null = null;
    let error: Error | null = null;
    const startedAt = Date.now();
    let finishedAt: number | undefined;
    let settled = false;
    let isBackground = startBackground;
    let backgroundedByUser = false;

    let resolveFinished: (() => void) | undefined;
    const finished = new Promise<void>((resolve) => { resolveFinished = resolve; });
    let resolveReleased: ((how: 'exited' | 'backgrounded') => void) | undefined;
    const released = new Promise<'exited' | 'backgrounded'>((resolve) => { resolveReleased = resolve; });

    const child = cp.spawn(file, args, {
        cwd: workspaceRoot,
        env: options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: !isWindows,
        windowsHide: true,
        windowsVerbatimArguments,
    });
    child.stdin.on('error', () => { /* A process can close stdin before consuming input. */ });
    if (options.interactive) { if (options.stdin) child.stdin.write(options.stdin); }
    else child.stdin.end(options.stdin);

    let identity: ProcessIdentity | undefined;
    if (startBackground) {
        if (process.platform === 'win32') {
            captureIdentityAsync(child.pid, (resolved) => {
                identity = resolved;
                onJobsChanged?.();
            });
        } else {
            identity = captureIdentity(child.pid) ?? undefined;
        }
    }

    const job: TerminalJob = {
        id,
        command,
        writeInput(text: string, end: boolean): Promise<void> {
            if (!options.interactive || status !== 'running' || child.stdin.destroyed || !child.stdin.writable || child.stdin.writableEnded) {
                throw new Error('This job has no writable input.');
            }
            if (text.length > 64000) throw new Error('Input is limited to 64000 characters.');
            return new Promise<void>((resolve, reject) => {
                let doneOnce = false;
                const done = (err?: Error | null) => {
                    if (doneOnce) return;
                    doneOnce = true;
                    child.stdin.off('error', onError);
                    if (err) reject(err);
                    else resolve();
                };
                const onError = (err: Error) => done(err);
                child.stdin.once('error', onError);
                try {
                    if (end) child.stdin.end(text, 'utf8', () => done());
                    else child.stdin.write(text, 'utf8', (err) => done(err));
                } catch (err) {
                    done(err instanceof Error ? err : new Error(String(err)));
                }
            });
        },
        cwd: workspaceRoot,
        pid: child.pid,
        startedAt,
        callId,
        sessionId: options.sessionId,
        get identity() { return identity; },
        get background() { return isBackground; },
        get backgroundedByUser() { return backgroundedByUser; },
        get finishedAt() { return finishedAt; },
        get status() { return status; },
        get exitCode() { return exitCode; },
        get killReason() { return killReason; },
        get error() { return error; },
        get stdout() { return stdout; },
        get stderr() { return stderr; },
        get output() { return merged; },
        uptimeSeconds: () => Math.round(((finishedAt ?? Date.now()) - startedAt) / 1000),
        kill,
        moveToBackground,
        finished,
        released,
    };
    jobs.set(id, job);
    if (callId) callIndex.set(callId, job);
    if (startBackground) {
        emit({ kind: 'started', jobId: id, command, callId, byUser: false });
        onJobsChanged?.();
    }

    let outputTimer: NodeJS.Timeout | undefined;
    let killFallback: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let hardTimer: NodeJS.Timeout | undefined;
    if (!startBackground || options.hardCapMs !== undefined) {
        const capReason = options.hardCapMs === undefined
            ? 'the 30-minute hard cap'
            : `the ${Math.max(1, Math.round(hardCapMs / 1000))}s timeout`;
        hardTimer = setTimeout(() => kill(capReason), hardCapMs);
        hardTimer.unref?.();
    }

    function moveToBackground(byUser = false): boolean {
        if (settled || isBackground) return false;
        isBackground = true;
        backgroundedByUser = byUser;
        if (child.pid && !identity) {
            captureIdentityAsync(child.pid, (resolved) => {
                identity = resolved;
                onJobsChanged?.();
            });
        }
        clearTimeout(idleTimer);
        if (options.hardCapMs === undefined) clearTimeout(hardTimer);
        resolveReleased?.('backgrounded');
        emit({ kind: 'started', jobId: id, command, callId, byUser });
        onJobsChanged?.();
        return true;
    }

    function kill(why: string): void {
        if (killReason || settled) return;
        killReason = why;
        try {
            if (isWindows) void killTree(child.pid);
            else if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch { /* gone */ }
        killFallback = setTimeout(() => finish(null), 5000);
        killFallback.unref?.();
    }

    function finish(code: number | null): void {
        if (settled) return;
        settled = true;
        const retained = isBackground;
        status = killReason ? 'killed' : error ? 'failed' : 'exited';
        exitCode = code;
        finishedAt = Date.now();
        clearTimeout(idleTimer);
        clearTimeout(hardTimer);
        clearTimeout(killFallback);
        clearTimeout(outputTimer);
        child.stdout.removeAllListeners();
        child.stderr.removeAllListeners();
        if (!retained && jobs.get(id) === job) jobs.delete(id);
        if (callId && callIndex.get(callId) === job) callIndex.delete(callId);
        resolveFinished?.();
        resolveReleased?.('exited');
        if (retained) {
            onJobsChanged?.();
            emitCompletion({
                jobId: id,
                command,
                status,
                exitCode,
                killReason,
                error,
                output: merged,
            });
        }
    }

    const resetIdle = () => {
        if (isBackground) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(
            () => kill(`no output for ${Math.round(idleKillMs / 60_000)} minutes`),
            idleKillMs,
        );
        idleTimer.unref?.();
    };

    const collect = (target: 'stdout' | 'stderr', chunk: string) => {
        if (target === 'stdout') stdout = clipTail(stdout + chunk);
        else stderr = clipTail(stderr + chunk);
        merged = clipTail(merged + chunk);
        onOutput?.(chunk);
        if (isBackground && !outputTimer) {
            outputTimer = setTimeout(() => {
                outputTimer = undefined;
                if (!settled) emit({ kind: 'output', jobId: id, output: merged.slice(-20_000) });
            }, 80);
            outputTimer.unref?.();
        }
        resetIdle();
    };

    resetIdle();
    child.stdout.on('data', (d: Buffer) => collect('stdout', d.toString()));
    child.stderr.on('data', (d: Buffer) => collect('stderr', d.toString()));
    child.on('error', (e) => { error = e; finish(null); });
    child.on('close', (code) => finish(code));

    return job;
}

export function formatTerminalResult(job: TerminalJob, platform: NodeJS.Platform): string {
    const failed = job.status !== 'exited' || job.exitCode !== 0;
    let result = failed
        ? `STDOUT:\n${job.stdout || '(empty)'}\nSTDERR:\n${job.stderr || '(empty)'}`
        : `OUTPUT:\n${[job.stdout, job.stderr].filter((part) => part.length > 0).join('\n') || '(no output)'}`;
    if (job.killReason) {
        result += `\nError: killed (${job.killReason}). For long-running commands, pass a larger timeout_seconds or run with background=true / yield_ms.`;
    } else if (job.error) {
        result += `\nError: ${job.error.message}`;
    } else if (job.exitCode !== 0) {
        result += `\nExit code: ${job.exitCode}`;
    }
    const hint = failed && !job.killReason && !job.error
        ? terminalFailureHint(platform, job.stderr)
        : null;
    return appendHintToResult(result, hint, MAX_RESULT_CHARS);
}

export async function awaitTerminalJob(
    job: TerminalJob,
    platform: NodeJS.Platform,
): Promise<{ text: string; isError: boolean }> {
    await job.finished;
    return {
        text: formatTerminalResult(job, platform),
        isError: job.status !== 'exited' || job.exitCode !== 0,
    };
}

export function killForegroundJobs(why = 'cancelled by the user'): number {
    let killed = 0;
    for (const job of [...jobs.values()]) {
        if (job.background || job.status !== 'running') continue;
        try {
            job.kill(why);
            killed += 1;
        } catch { /* already gone */ }
    }
    return killed;
}

export const MAX_READBACK_CHARS = 20_000;
export const DEFAULT_LOG_LINES = 200;

export function describeTerminalJob(job: TerminalJob): string {
    const state = job.status === 'running'
        ? `running ${job.uptimeSeconds()}s (pid ${job.pid ?? '?'})`
        : job.status === 'killed'
            ? `killed - ${job.killReason}`
            : job.status === 'failed'
                ? `failed to start - ${job.error?.message ?? 'unknown error'}`
                : `exited with code ${job.exitCode}`;
    const origin = job.detached ? 'background, recovered' : job.background ? 'background' : 'foreground';
    return `${job.id}  ${origin}  ${state}\n  $ ${job.command}`;
}

export function readJobOutput(
    job: TerminalJob,
    options: { offset?: number; limit?: number; maxChars?: number } = {},
): string {
    const { limit = DEFAULT_LOG_LINES, maxChars = MAX_READBACK_CHARS } = options;
    const { offset } = options;
    if (job.detached) {
        return `${job.id}: no output is available - this process survived a service restart and its output stream is gone. Its status and exit are still knowable.`;
    }
    const lines = job.output.replace(/\n$/, '').split('\n');
    const window = Math.max(1, limit);
    const start = offset === undefined
        ? Math.max(0, lines.length - window)
        : Math.max(0, Math.min(offset, lines.length));
    const end = Math.min(lines.length, start + window);
    const slice = lines.slice(start, end);
    let text = slice.join('\n');
    if (text.length > maxChars) text = `${text.slice(-maxChars)}\n… (earlier output dropped; pass offset to page back)`;
    const more = lines.length - end;
    const header = `${job.id}: showing lines ${start + 1}-${end} of ${lines.length}`;
    return `${header}${more > 0 ? `, ${more} more` : ''}\n${text || '(no output)'}`;
}

export async function waitForTerminalJob(
    job: TerminalJob,
    timeoutMs: number | undefined,
    signal?: AbortSignal,
): Promise<boolean> {
    if (job.status !== 'running') return true;
    if (signal?.aborted) return false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const waitRace = new Promise<boolean>((resolve) => {
        if (timeoutMs !== undefined) timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
        if (signal) {
            onAbort = () => resolve(false);
            signal.addEventListener('abort', onAbort, { once: true });
        }
        void job.finished.then(() => resolve(true));
    });
    try {
        return await waitRace;
    } finally {
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
}

export function describeBackgroundHandoff(job: TerminalJob): string {
    const soFar = job.output.trim();
    return [
        `Running in the background as ${job.id}${job.pid ? ` (pid ${job.pid})` : ''}.`,
        `Command: ${job.command}`,
        soFar ? `Output so far:\n${soFar}` : 'No output so far.',
        `It keeps running and nothing will stop it automatically - not a timeout, not a cancel, not the end of this turn. Use \`process\` with action 'poll' or 'log' to read it, and action 'kill' when you are done with it.`,
    ].join('\n');
}

export interface JobCompletionNotice {
    jobId: string;
    command: string;
    status: TerminalJobStatus;
    exitCode: number | null;
    killReason: string | null;
    error: Error | null;
    output: string;
}

export type JobEvent =
    | { kind: 'started'; jobId: string; command: string; callId?: string; byUser: boolean }
    | { kind: 'output'; jobId: string; output: string }
    | { kind: 'finished'; notice: JobCompletionNotice }
    | { kind: 'settled'; notice: JobCompletionNotice };

type JobEventListener = (event: JobEvent) => void;
const jobListeners = new Set<JobEventListener>();

let onJobsChanged: (() => void) | undefined;

export function setJobChangeListener(listener: (() => void) | undefined): void {
    onJobsChanged = listener;
}

export function adoptableJobRecords(): BackgroundJobRecord[] {
    return [...jobs.values()]
        .filter((j) => j.background && j.status === 'running' && j.identity)
        .map((j) => ({
            id: j.id,
            command: j.command,
            cwd: j.cwd,
            identity: j.identity as ProcessIdentity,
            startedAt: j.startedAt,
            uptimeSeconds: j.uptimeSeconds(),
            backgroundedByUser: j.backgroundedByUser,
            status: j.status,
            exitCode: j.exitCode,
        }));
}

export function onJobEvent(listener: JobEventListener): () => void {
    jobListeners.add(listener);
    return () => { jobListeners.delete(listener); };
}

function emit(event: JobEvent): void {
    for (const listener of [...jobListeners]) {
        try { listener(event); } catch { /* ignore listener error */ }
    }
}

const completionConsumed = new Set<string>();

export function markCompletionConsumed(jobId: string): void {
    completionConsumed.add(jobId);
}

export function formatJobCompletion(notice: JobCompletionNotice): string {
    const outcome = notice.status === 'killed'
        ? `was stopped (${notice.killReason})`
        : notice.status === 'failed'
            ? `could not start: ${notice.error?.message ?? 'unknown error'}`
            : notice.status === 'exited' && notice.exitCode === 0
                ? 'completed successfully'
                : `exited with code ${notice.exitCode}`;
    const tail = notice.output.trim().slice(-2000);
    return [
        `[background job ${notice.jobId} ${outcome}]`,
        `Command: ${notice.command}`,
        ...(tail ? [`Output:\n${tail}`] : []),
        `Read the rest with the \`process\` tool (action 'log', jobId '${notice.jobId}'), and 'kill' it if it should not keep running.`,
    ].join('\n');
}

function emitCompletion(notice: JobCompletionNotice): void {
    emit({ kind: 'finished', notice });
    if (completionConsumed.has(notice.jobId)) return;
    emit({ kind: 'settled', notice });
}
