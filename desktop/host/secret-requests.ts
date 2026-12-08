/**
 * Private host-side delivery and defense-in-depth redaction for `request_secret`.
 *
 * Adapted from `~/repos/t3code` (commit e668e6141faef533509e1d38d0f984bb38431d3f):
 * - apps/server/src/secrets/SecretRequests.ts
 * - apps/server/src/auth/ServerSecretStore.ts
 *
 * Security invariants:
 * - Secret values NEVER enter thread snapshots, transcripts, steps, replay history, or logs.
 * - Storage directories and files reject pre-existing symlinks/junctions (`lstat`) and
 *   fail closed if owner-only permissions cannot be enforced (POSIX 0o700/0o600 verified
 *   by mode bits; Windows NTFS owner-only ACL via `icacls`).
 * - Multi-field delivery stages ALL `.partial` files via `wx` first, enforces private
 *   permissions on every leaf, then publishes atomically; any failure removes every
 *   staged and published file so no partial plaintext remains.
 * - Sweeping expired files (>24h) is serialized with deliveries under the same mutex.
 * - Per-stream prefix-holdback redaction prevents split-chunk secret echoes from
 *   reaching live UI snapshots or event subscribers.
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { SecretRequestField } from '../../packages/engine/src/tooling/secretRequest';

const execFileAsync = promisify(execFile);

const FILE_NAME_PATTERN = /^[0-9a-f]{32}(\.partial)?$/;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const MIN_REDACT_LENGTH = 4;
const MAX_TRACKED_SECRETS_PER_SESSION = 256;

export type SecretRequestErrorReason =
    | 'not_found'
    | 'already_answered'
    | 'fields_mismatch'
    | 'agent_stopped'
    | 'store_failed';

const ERROR_MESSAGES: Record<SecretRequestErrorReason, string> = {
    not_found: 'This secret request no longer exists.',
    already_answered: 'This secret request was already answered.',
    fields_mismatch: 'This request asks for different values.',
    agent_stopped: 'The agent that asked has stopped, so this secret cannot be used.',
    store_failed: 'Could not store the secret securely.',
};

export class SecretRequestStoreError extends Error {
    readonly reason: SecretRequestErrorReason;

    constructor(reason: SecretRequestErrorReason) {
        super(ERROR_MESSAGES[reason]);
        this.name = 'SecretRequestStoreError';
        this.reason = reason;
    }
}

export type DeliveredSecretFiles =
    | { file: string }
    | { files: Record<string, string> };

class AsyncMutex {
    private tail: Promise<void> = Promise.resolve();

    async run<T>(fn: () => Promise<T>): Promise<T> {
        let release!: () => void;
        const next = new Promise<void>((resolve) => { release = resolve; });
        const prev = this.tail;
        this.tail = prev.then(() => next, () => next);
        await prev;
        try {
            return await fn();
        } finally {
            release();
        }
    }
}

function isErrno(err: unknown, code: string): boolean {
    return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === code);
}

async function applyWindowsPrivateAcl(targetPath: string, isDir: boolean): Promise<void> {
    const username = os.userInfo().username;
    if (!username) throw new SecretRequestStoreError('store_failed');
    const grant = isDir ? `${username}:(OI)(CI)F` : `${username}:F`;
    try {
        await execFileAsync('icacls', [targetPath, '/inheritance:r', '/grant:r', grant], {
            windowsHide: true,
            timeout: 10_000,
        });
    } catch {
        throw new SecretRequestStoreError('store_failed');
    }
}

async function ensurePrivateDirectory(dir: string): Promise<void> {
    // Reject symlinks/junctions before mkdir or chmod can follow them.
    let existing = await lstat(dir).catch((err) => {
        if (isErrno(err, 'ENOENT')) return null;
        throw new SecretRequestStoreError('store_failed');
    });
    if (existing) {
        if (existing.isSymbolicLink() || !existing.isDirectory()) {
            throw new SecretRequestStoreError('store_failed');
        }
    } else {
        await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {
            throw new SecretRequestStoreError('store_failed');
        });
        existing = await lstat(dir).catch(() => {
            throw new SecretRequestStoreError('store_failed');
        });
        if (existing.isSymbolicLink() || !existing.isDirectory()) {
            throw new SecretRequestStoreError('store_failed');
        }
    }

    if (process.platform === 'win32') {
        await applyWindowsPrivateAcl(dir, true);
        return;
    }

    try {
        await chmod(dir, 0o700);
        const verified = await lstat(dir);
        if (verified.isSymbolicLink() || !verified.isDirectory() || (verified.mode & 0o077) !== 0) {
            throw new SecretRequestStoreError('store_failed');
        }
    } catch (err) {
        if (err instanceof SecretRequestStoreError) throw err;
        throw new SecretRequestStoreError('store_failed');
    }
}

async function lockPrivateFile(filePath: string): Promise<void> {
    if (process.platform === 'win32') {
        await applyWindowsPrivateAcl(filePath, false);
        return;
    }
    try {
        await chmod(filePath, 0o600);
        const verified = await lstat(filePath);
        if (verified.isSymbolicLink() || !verified.isFile() || (verified.mode & 0o077) !== 0) {
            throw new SecretRequestStoreError('store_failed');
        }
    } catch (err) {
        if (err instanceof SecretRequestStoreError) throw err;
        throw new SecretRequestStoreError('store_failed');
    }
}

export interface StreamRedactor {
    push(chunk: string): string;
    flush(): string;
}

export class SecretRequestStore {
    readonly directory: string;
    readonly filesDirectory: string;
    private readonly ttlMs: number;
    private readonly now: () => number;
    private readonly lock = new AsyncMutex();
    private readonly sessionRedactions = new Map<string, string[]>();
    private sweepTimer?: ReturnType<typeof setInterval>;

    constructor(
        baseDataDir: string,
        opts?: { ttlMs?: number; now?: () => number; autoSweep?: boolean },
    ) {
        this.directory = path.join(baseDataDir, 'secret-requests');
        this.filesDirectory = path.join(this.directory, 'files');
        this.ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS;
        this.now = opts?.now ?? (() => Date.now());
        if (opts?.autoSweep !== false) {
            void this.sweepExpired().catch(() => undefined);
            this.sweepTimer = setInterval(() => {
                void this.sweepExpired().catch(() => undefined);
            }, SWEEP_INTERVAL_MS);
            this.sweepTimer.unref();
        }
    }

    dispose(): void {
        if (this.sweepTimer) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = undefined;
        }
        this.sessionRedactions.clear();
    }

    /** Track a masked secret value in memory for defense-in-depth output redaction on the active session. */
    trackSessionSecret(sessionId: string, value: string): void {
        if (value.length < MIN_REDACT_LENGTH) return;
        const list = this.sessionRedactions.get(sessionId) ?? [];
        if (list.includes(value)) return;
        list.push(value);
        if (list.length > MAX_TRACKED_SECRETS_PER_SESSION) list.shift();
        this.sessionRedactions.set(sessionId, list);
    }

    /** Redact all active session secrets from a complete/cumulative string. */
    redactSessionOutput(sessionId: string, text: string): string {
        if (!text) return text;
        const secrets = this.sessionRedactions.get(sessionId);
        if (!secrets || secrets.length === 0) return text;
        let out = text;
        const sorted = [...secrets].sort((a, b) => b.length - a.length);
        for (const secret of sorted) {
            if (out.includes(secret)) {
                out = out.split(secret).join('[REDACTED]');
            }
        }
        return out;
    }

    /**
     * Redact a live cumulative stream snapshot AND trim any trailing partial prefix
     * of a tracked secret so incremental CLI `toolOutput` snapshots never leak
     * secret characters before the full token arrives.
     */
    redactStreamingCumulative(sessionId: string, text: string): string {
        if (!text) return text;
        const secrets = this.sessionRedactions.get(sessionId);
        if (!secrets || secrets.length === 0) return text;
        const redacted = this.redactSessionOutput(sessionId, text);
        let holdLen = 0;
        for (const secret of secrets) {
            const maxCheck = Math.min(secret.length - 1, redacted.length);
            for (let len = maxCheck; len > holdLen; len -= 1) {
                if (redacted.endsWith(secret.slice(0, len))) {
                    holdLen = len;
                    break;
                }
            }
        }
        return holdLen > 0 ? redacted.slice(0, redacted.length - holdLen) : redacted;
    }

    /**
     * Streaming prefix-holdback redactor so secrets split across arbitrary chunk
     * boundaries never leak partial characters into live UI deltas.
     */
    createStreamRedactor(sessionId: string): StreamRedactor {
        let pending = '';
        return {
            push: (chunk: string): string => {
                if (!chunk) return '';
                const secrets = this.sessionRedactions.get(sessionId);
                if (!secrets || secrets.length === 0) {
                    const out = pending + chunk;
                    pending = '';
                    return out;
                }
                const combined = this.redactSessionOutput(sessionId, pending + chunk);
                let holdLen = 0;
                for (const secret of secrets) {
                    const maxCheck = Math.min(secret.length - 1, combined.length);
                    for (let len = maxCheck; len > holdLen; len -= 1) {
                        if (combined.endsWith(secret.slice(0, len))) {
                            holdLen = len;
                            break;
                        }
                    }
                }
                if (holdLen === 0) {
                    pending = '';
                    return combined;
                }
                pending = combined.slice(combined.length - holdLen);
                return combined.slice(0, combined.length - holdLen);
            },
            flush: (): string => {
                if (!pending) return '';
                const out = this.redactSessionOutput(sessionId, pending);
                pending = '';
                return out;
            },
        };
    }

    clearSessionSecrets(sessionId: string): void {
        this.sessionRedactions.delete(sessionId);
    }

    /** Verify a previously delivered file still exists as a real private regular file (not a symlink). */
    async verifyDeliveredFile(filePath: string): Promise<boolean> {
        const resolved = path.resolve(filePath);
        const filesRoot = path.resolve(this.filesDirectory);
        if (path.dirname(resolved) !== filesRoot) return false;
        if (!FILE_NAME_PATTERN.test(path.basename(resolved)) || resolved.endsWith('.partial')) return false;
        const info = await lstat(resolved).catch(() => null);
        if (!info || info.isSymbolicLink() || !info.isFile()) return false;
        if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) return false;
        return this.now() - info.mtimeMs <= this.ttlMs;
    }

    /**
     * Validate user answers and atomically stage + publish owner-only private file(s).
     * Every file is staged to a fresh random `.partial` leaf with `wx` + private permissions
     * BEFORE any final file is published; any error cleans up all staged & published files.
     */
    async deliverSecretFiles(input: {
        threadId: string;
        fields?: readonly SecretRequestField[];
        secret?: string;
        values?: Readonly<Record<string, string>>;
    }): Promise<DeliveredSecretFiles> {
        const entries: Array<{ fieldName?: string; value: string; masked: boolean }> = [];
        if (!input.fields || input.fields.length === 0) {
            if (typeof input.secret !== 'string' || input.secret.length === 0 || input.secret.trim().length === 0) {
                throw new SecretRequestStoreError('fields_mismatch');
            }
            entries.push({ value: input.secret, masked: true });
        } else {
            const values = input.values;
            if (!values || Object.keys(values).length !== input.fields.length) {
                throw new SecretRequestStoreError('fields_mismatch');
            }
            for (const field of input.fields) {
                const raw = Object.hasOwn(values, field.name) ? values[field.name] : undefined;
                if (typeof raw !== 'string' || raw.length === 0 || raw.trim().length === 0) {
                    throw new SecretRequestStoreError('fields_mismatch');
                }
                const masked = field.secret !== false;
                entries.push({
                    fieldName: field.name,
                    value: masked ? raw : raw.trim(),
                    masked,
                });
            }
        }

        return this.lock.run(async () => {
            await ensurePrivateDirectory(this.directory);
            await ensurePrivateDirectory(this.filesDirectory);

            const staged: Array<{ fieldName?: string; partial: string; finalPath: string; value: string; masked: boolean }> = [];
            const published: string[] = [];

            try {
                // Stage every file first so a failure on field N never leaves fields 1..N-1 published.
                for (const entry of entries) {
                    const id = randomBytes(16).toString('hex');
                    const finalPath = path.join(this.filesDirectory, id);
                    const partial = `${finalPath}.partial`;
                    await writeFile(partial, Buffer.from(entry.value, 'utf8'), { flag: 'wx', mode: 0o600 });
                    staged.push({ ...entry, partial, finalPath });
                    await lockPrivateFile(partial);
                }

                // Publish all staged files.
                for (const item of staged) {
                    await rename(item.partial, item.finalPath);
                    published.push(item.finalPath);
                    await lockPrivateFile(item.finalPath);
                }
            } catch (err) {
                for (const item of staged) {
                    await rm(item.partial, { force: true }).catch(() => undefined);
                }
                for (const filePath of published) {
                    await rm(filePath, { force: true }).catch(() => undefined);
                }
                if (err instanceof SecretRequestStoreError) throw err;
                throw new SecretRequestStoreError('store_failed');
            }

            for (const item of staged) {
                if (item.masked) {
                    this.trackSessionSecret(input.threadId, item.value);
                }
            }

            if (!input.fields || input.fields.length === 0) {
                return { file: staged[0]!.finalPath };
            }
            const files: Record<string, string> = {};
            for (const item of staged) {
                if (item.fieldName) files[item.fieldName] = item.finalPath;
            }
            return { files };
        });
    }

    /** Clean up delivered files (e.g., if a run stopped concurrently while storing). */
    async removeDeliveredFiles(delivered: DeliveredSecretFiles): Promise<void> {
        const paths = 'file' in delivered ? [delivered.file] : Object.values(delivered.files);
        await this.lock.run(async () => {
            for (const filePath of paths) {
                await rm(filePath, { force: true }).catch(() => undefined);
            }
        });
    }

    /** Sweep expired secret files and stray `.partial` artifacts (> 24 hours), coordinated with deliveries. */
    async sweepExpired(): Promise<{ filesRemoved: number }> {
        return this.lock.run(async () => {
            const currentTime = this.now();
            let filesRemoved = 0;

            const dirInfo = await lstat(this.filesDirectory).catch(() => null);
            if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
                return { filesRemoved };
            }

            const entries = await readdir(this.filesDirectory).catch(() => [] as string[]);
            for (const entry of entries) {
                if (!FILE_NAME_PATTERN.test(entry)) continue;
                const filePath = path.join(this.filesDirectory, entry);
                const info = await lstat(filePath).catch(() => null);
                if (!info || info.isSymbolicLink() || !info.isFile()) continue;
                if (currentTime - info.mtimeMs <= this.ttlMs) continue;
                await rm(filePath, { force: true }).catch(() => undefined);
                filesRemoved += 1;
            }
            return { filesRemoved };
        });
    }
}
