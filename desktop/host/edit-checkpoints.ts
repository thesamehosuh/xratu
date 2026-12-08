import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from '../../packages/engine/src/local/localSessionStore';

export const blobIdPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const editFileLimit = 1024 * 1024;

const GIT_UNAVAILABLE_COOLDOWN_MS = 60_000;
const STALE_LOCK_AGE_MS = 60_000;

const REPO_CONFIG_ARGS = [
    '-c', 'core.autocrlf=false',
    '-c', 'core.filemode=false',
    '-c', 'core.longpaths=true',
    '-c', 'core.quotePath=false',
    '-c', 'gc.auto=0',
] as const;

const initInFlight = new Map<string, Promise<void>>();
let gitUnavailableUntil = 0;

/** Reset cached git availability (intended for deterministic tests). */
export function resetCheckpointGitCache(): void {
    gitUnavailableUntil = 0;
    initInFlight.clear();
}

function emptyConfigPath(directory: string): string {
    const file = path.join(directory, 'xratu-empty-config');
    try {
        if (!existsSync(file)) writeFileSync(file, '', { mode: 0o600 });
    } catch {
        // Best-effort: git treats a missing config file as empty, and the
        // directory is created before every write path.
    }
    return file;
}

function gitEnv(directory: string): NodeJS.ProcessEnv {
    // Strip all inherited GIT_* variables (GIT_DIR, GIT_WORK_TREE,
    // GIT_COMMON_DIR, GIT_OBJECT_DIRECTORY, GIT_CONFIG_*, etc.) so an outer
    // hook, submodule, or user shell can never redirect shadow-git writes into
    // the user's real repository or inject global filters/signing.
    const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    const emptyCfg = emptyConfigPath(directory);
    return {
        ...clean,
        GIT_DEFAULT_HASH: 'sha1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: emptyCfg,
        GIT_CONFIG_SYSTEM: emptyCfg,
    };
}

function git(directory: string, args: string[], input?: Buffer, signal?: AbortSignal): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const child = execFile('git', args, {
            cwd: directory,
            encoding: 'buffer',
            maxBuffer: editFileLimit + 16_384,
            timeout: 10_000,
            windowsHide: true,
            signal,
            env: gitEnv(directory),
        }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(input);
    });
}

function isBareRepoReady(directory: string): boolean {
    return existsSync(path.join(directory, 'HEAD'))
        && existsSync(path.join(directory, 'objects'))
        && existsSync(path.join(directory, 'refs'));
}

async function clearStaleLocks(directory: string): Promise<void> {
    const candidates = ['HEAD.lock', 'config.lock', 'index.lock'];
    const now = Date.now();
    for (const name of candidates) {
        const lockPath = path.join(directory, name);
        try {
            if (!existsSync(lockPath)) continue;
            if (now - statSync(lockPath).mtimeMs > STALE_LOCK_AGE_MS) {
                await rm(lockPath, { force: true });
            }
        } catch {
            // Best-effort lock hygiene.
        }
    }
}

async function ensureBareRepo(directory: string, signal?: AbortSignal): Promise<void> {
    if (isBareRepoReady(directory)) return;
    const key = await realpath(directory).catch(() => path.resolve(directory));
    const existing = initInFlight.get(key);
    if (existing) {
        await existing;
        signal?.throwIfAborted();
        return;
    }
    const task = (async () => {
        if (isBareRepoReady(directory)) return;
        await clearStaleLocks(directory);
        await git(directory, [...REPO_CONFIG_ARGS, 'init', '--bare', '--quiet', '--template='], undefined, signal);
    })();
    initInFlight.set(key, task);
    try {
        await task;
    } finally {
        if (initInFlight.get(key) === task) initInFlight.delete(key);
    }
}

function blobFallbackPath(directory: string, id: string): string {
    return path.join(directory, 'blobs', id.slice(0, 2), id);
}

function verifyBlobDigest(id: string, bytes: Buffer): void {
    if (bytes.length > editFileLimit) throw new Error('Checkpoint exceeds the file size limit.');
    const verified = createHash(id.length === 40 ? 'sha1' : 'sha256')
        .update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (verified !== id) throw new Error('Checkpoint checksum differs.');
}

async function saveFallbackBlob(directory: string, bytes: Buffer): Promise<string> {
    const id = createHash('sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    const dest = blobFallbackPath(directory, id);
    if (existsSync(dest)) return id;
    const dir = path.dirname(dest);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${dest}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, bytes, { mode: 0o600 });
    try {
        await renameWithRetry(tmp, dest);
    } finally {
        await rm(tmp, { force: true }).catch(() => undefined);
    }
    return id;
}

async function readFallbackBlob(directory: string, id: string): Promise<Buffer | null> {
    const file = blobFallbackPath(directory, id);
    if (!existsSync(file)) return null;
    const bytes = await readFile(file);
    verifyBlobDigest(id, bytes);
    return bytes;
}

export async function saveEditCheckpoint(directory: string, before: Buffer, after: Buffer, signal?: AbortSignal) {
    if (before.length > editFileLimit || after.length > editFileLimit) {
        throw new Error('Checkpoint exceeds the file size limit.');
    }
    signal?.throwIfAborted();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (Date.now() >= gitUnavailableUntil) {
        try {
            await ensureBareRepo(directory, signal);
            const save = async (bytes: Buffer) => {
                const id = (await git(
                    directory,
                    ['--git-dir=.', ...REPO_CONFIG_ARGS, 'hash-object', '-w', '--stdin'],
                    bytes,
                    signal,
                )).toString('ascii').trim();
                if (!blobIdPattern.test(id)) throw new Error('Invalid checkpoint object.');
                return id;
            };
            const beforeId = await save(before);
            const afterId = before.equals(after) ? beforeId : await save(after);
            return { before: beforeId, after: afterId };
        } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (signal?.aborted) throw err;
            if (code === 'ENOENT') gitUnavailableUntil = Date.now() + GIT_UNAVAILABLE_COOLDOWN_MS;
            // Fall through to content-addressed blob fallback when git is missing or fails.
        }
    }
    signal?.throwIfAborted();
    const beforeId = await saveFallbackBlob(directory, before);
    const afterId = before.equals(after) ? beforeId : await saveFallbackBlob(directory, after);
    return { before: beforeId, after: afterId };
}

export async function readEditCheckpoint(directory: string, id: string) {
    if (!blobIdPattern.test(id)) throw new Error('Invalid checkpoint object.');
    const fallback = await readFallbackBlob(directory, id);
    if (fallback !== null) return fallback;
    if (!isBareRepoReady(directory)) {
        throw new Error('Checkpoint storage is unavailable.');
    }
    const bytes = await git(directory, ['--git-dir=.', ...REPO_CONFIG_ARGS, 'cat-file', 'blob', id]);
    verifyBlobDigest(id, bytes);
    return bytes;
}
