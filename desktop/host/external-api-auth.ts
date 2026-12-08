import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, link, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
    apiModeLimitSchema,
    apiScopeSchema,
    persistedRuntimeStateSchema,
    type ApiModeLimit,
    type ApiScope,
    type ApiTokenInfo,
    type PersistedRuntimeState,
} from '../shared/api-contracts';

const RUNTIME_STATE_FILE = 'runtime-state.json';
const LOCAL_AUTH_SECRET_FILE = 'local-api-secret';
const TOKENS_FILE = 'api-tokens.json';
const PROFILE_LOCK_FILE = 'xratu-service.lock';
const MAX_TOKENS = 64;
const TOKEN_PREFIX = 'xratu_';

const storedTokenRecordSchema = z.strictObject({
    id: z.string().min(1).max(128),
    label: z.string().min(1).max(120),
    prefix: z.string().min(4).max(24),
    hash: z.string().length(64),
    scopes: z.array(apiScopeSchema).min(1).max(4),
    modeLimit: apiModeLimitSchema,
    createdAt: z.number().int().min(0),
    lastUsedAt: z.number().int().min(0).optional(),
    expiresAt: z.number().int().min(0).optional(),
});
type StoredTokenRecord = z.infer<typeof storedTokenRecordSchema>;

const storedTokenFileSchema = z.strictObject({
    version: z.literal(1),
    tokens: z.array(storedTokenRecordSchema).max(MAX_TOKENS),
});

const profileLockSchema = z.strictObject({
    version: z.literal(1),
    pid: z.number().int().positive(),
    host: z.enum(['desktop', 'headless']),
    startedAt: z.string().min(1).max(64),
});

export interface AuthenticatedCaller {
    readonly kind: 'local-auto' | 'token';
    readonly id: string;
    readonly label: string;
    readonly scopes: readonly ApiScope[];
    readonly modeLimit: ApiModeLimit;
    readonly expiresAt?: number;
}

export interface ProfileLockHandle {
    readonly lockPath: string;
    readonly pid: number;
    release(): Promise<void>;
}

export class ProfileAlreadyOwnedError extends Error {
    constructor(
        public readonly dataDir: string,
        public readonly ownerPid: number,
        public readonly ownerHost: string,
    ) {
        super(
            `Xratu profile "${dataDir}" is already owned by running ${ownerHost} process (PID ${ownerPid}). `
            + `Connect to the running instance or pass a separate --data-dir.`,
        );
        this.name = 'ProfileAlreadyOwnedError';
    }
}

function sha256Hex(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

function constantTimeEquals(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
}

async function atomicWritePrivateFile(filePath: string, content: string): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    let handle;
    try {
        handle = await open(tmp, 'w', 0o600);
        await handle.writeFile(content, 'utf8');
        await handle.sync();
        await handle.close();
        handle = undefined;
        await rename(tmp, filePath);
        if (process.platform !== 'win32') {
            await chmod(filePath, 0o600).catch(() => undefined);
        }
    } catch (err) {
        if (handle) await handle.close().catch(() => undefined);
        await rm(tmp, { force: true }).catch(() => undefined);
        throw err;
    }
}

/** Probes whether a PID is still alive (EPERM means alive under another privilege context). */
export function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'EPERM';
    }
}

const PROFILE_LOCK_FRESH_GRACE_MS = 5_000;
const RECLAIM_MUTEX_STALE_MS = 15_000;

async function createLockFileAtomically(lockPath: string, payload: string): Promise<void> {
    const tmpPath = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
    let handle;
    try {
        handle = await open(tmpPath, 'wx', 0o600);
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
        await handle.close();
        handle = undefined;
        try {
            await link(tmpPath, lockPath);
            return;
        } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code !== 'EPERM' && code !== 'ENOSYS' && code !== 'EXDEV' && code !== 'ENOTSUP') {
                throw err;
            }
        }
    } finally {
        if (handle) await handle.close().catch(() => undefined);
        await rm(tmpPath, { force: true }).catch(() => undefined);
    }
    const fd = await open(lockPath, 'wx', 0o600);
    try {
        await fd.writeFile(payload, 'utf8');
        await fd.sync();
    } finally {
        await fd.close();
    }
}

async function tryAcquireReclaimMutex(reclaimDir: string): Promise<boolean> {
    try {
        await mkdir(reclaimDir, { mode: 0o700 });
        return true;
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
        const st = await lstat(reclaimDir).catch(() => undefined);
        if (st && Date.now() - st.mtimeMs > RECLAIM_MUTEX_STALE_MS) {
            // Atomically move an abandoned reclaim mutex aside so only one starter clears it.
            const tombstone = `${reclaimDir}.stale.${process.pid}.${randomUUID()}`;
            await rename(reclaimDir, tombstone).catch(() => undefined);
            await rm(tombstone, { recursive: true, force: true }).catch(() => undefined);
            try {
                await mkdir(reclaimDir, { mode: 0o700 });
                return true;
            } catch (retryErr) {
                if ((retryErr as NodeJS.ErrnoException)?.code !== 'EEXIST') throw retryErr;
            }
        }
        return false;
    }
}

function makeLockHandle(lockPath: string, startedAt: string): ProfileLockHandle {
    let released = false;
    return {
        lockPath,
        pid: process.pid,
        release: async () => {
            if (released) return;
            released = true;
            try {
                const raw = await readFile(lockPath, 'utf8');
                const parsed = profileLockSchema.safeParse(JSON.parse(raw));
                if (!parsed.success || parsed.data.pid !== process.pid || parsed.data.startedAt !== startedAt) {
                    return;
                }
            } catch {
                return;
            }
            await rm(lockPath, { force: true }).catch(() => undefined);
        },
    };
}

/** Acquires an exclusive process-lifetime ownership lock for `<dataDir>`. */
export async function acquireProfileLock(
    dataDir: string,
    host: 'desktop' | 'headless',
): Promise<ProfileLockHandle> {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(dataDir, PROFILE_LOCK_FILE);
    const reclaimDir = `${lockPath}.reclaim`;
    const startedAt = new Date().toISOString();
    const payload = `${JSON.stringify({
        version: 1,
        pid: process.pid,
        host,
        startedAt,
    })}\n`;

    let freshWaitCount = 0;
    for (let attempt = 0; attempt < 16; attempt += 1) {
        try {
            await createLockFileAtomically(lockPath, payload);
            return makeLockHandle(lockPath, startedAt);
        } catch (err) {
            if (!(err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'EEXIST')) {
                throw err;
            }
            // Serialize stale/corrupt lock inspection, reclamation, and lock publication
            // so two concurrent starters can never race and unlink a newly published lock.
            const gotMutex = await tryAcquireReclaimMutex(reclaimDir);
            if (!gotMutex) {
                await new Promise((r) => setTimeout(r, 25 + Math.min(attempt * 15, 100)));
                continue;
            }
            let waitForFresh = false;
            try {
                const lockStat = await lstat(lockPath).catch(() => undefined);
                if (!lockStat) {
                    // Lock disappeared before we acquired the mutex; publish while holding mutex.
                    try {
                        await createLockFileAtomically(lockPath, payload);
                        return makeLockHandle(lockPath, startedAt);
                    } catch (pubErr) {
                        if ((pubErr as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
                        throw pubErr;
                    }
                }
                let existingPid: number | undefined;
                let existingHost = 'xratu';
                try {
                    const raw = await readFile(lockPath, 'utf8');
                    const parsed = profileLockSchema.safeParse(JSON.parse(raw));
                    if (parsed.success) {
                        existingPid = parsed.data.pid;
                        existingHost = parsed.data.host;
                    }
                } catch {
                    // Corrupt or mid-write lockfile.
                }
                if (existingPid !== undefined) {
                    if (existingPid === process.pid || isProcessAlive(existingPid)) {
                        throw new ProfileAlreadyOwnedError(dataDir, existingPid, existingHost);
                    }
                } else {
                    // Never unlink a brand-new unreadable/empty lockfile: another instance may be mid-publish.
                    const ageMs = Date.now() - lockStat.mtimeMs;
                    if (ageMs < PROFILE_LOCK_FRESH_GRACE_MS) {
                        freshWaitCount += 1;
                        if (freshWaitCount >= 4) {
                            throw new Error(`Profile lock at ${lockPath} is actively being initialized by another process.`);
                        }
                        waitForFresh = true;
                    }
                }
                if (!waitForFresh) {
                    // Confirmed stale (dead PID) or old corrupt lockfile while holding the exclusive
                    // reclaim mutex. Verify inode/mtime identity hasn't changed, move atomically to a
                    // unique tombstone, delete tombstone, then publish our lock before releasing mutex.
                    const recheckStat = await lstat(lockPath).catch(() => undefined);
                    if (
                        recheckStat
                        && recheckStat.ino === lockStat.ino
                        && recheckStat.mtimeMs === lockStat.mtimeMs
                    ) {
                        const tombstone = `${lockPath}.tombstone.${process.pid}.${randomUUID()}`;
                        try {
                            await rename(lockPath, tombstone);
                            await rm(tombstone, { force: true }).catch(() => undefined);
                        } catch (renameErr) {
                            if ((renameErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                                continue;
                            }
                        }
                        try {
                            await createLockFileAtomically(lockPath, payload);
                            return makeLockHandle(lockPath, startedAt);
                        } catch (pubErr) {
                            if ((pubErr as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
                            throw pubErr;
                        }
                    }
                }
            } finally {
                await rm(reclaimDir, { recursive: true, force: true }).catch(() => undefined);
            }
            if (waitForFresh) {
                await new Promise((r) => setTimeout(r, 40 * freshWaitCount));
            }
        }
    }
    throw new Error(`Could not acquire profile lock at ${lockPath}.`);
}

/** Resolves the default Xratu userData directory across Linux, macOS, and Windows (with legacy fallback). */
export function resolveDefaultXratuDataDir(env: NodeJS.ProcessEnv = process.env): string {
    const explicit = env.XRATU_DATA_DIR?.trim();
    if (explicit) return path.resolve(explicit);
    const home = os.homedir();
    let base: string;
    if (process.platform === 'darwin') {
        base = path.join(home, 'Library', 'Application Support');
    } else if (process.platform === 'win32') {
        base = env.APPDATA?.trim() || path.join(home, 'AppData', 'Roaming');
    } else {
        base = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
    }
    const primary = path.join(base, 'Xratu');
    const legacy = path.join(base, 'Xratu Desktop');
    return !existsSync(primary) && existsSync(legacy) ? legacy : primary;
}

export function runtimeStatePathFor(dataDir: string): string {
    return path.join(dataDir, RUNTIME_STATE_FILE);
}

export function localAuthSecretPathFor(dataDir: string): string {
    return path.join(dataDir, LOCAL_AUTH_SECRET_FILE);
}

export async function writeRuntimeState(dataDir: string, state: PersistedRuntimeState): Promise<void> {
    const validated = persistedRuntimeStateSchema.parse(state);
    await atomicWritePrivateFile(runtimeStatePathFor(dataDir), `${JSON.stringify(validated, null, 2)}\n`);
}

export async function clearRuntimeState(dataDir: string, onlyIfPid?: number): Promise<void> {
    const file = runtimeStatePathFor(dataDir);
    if (onlyIfPid !== undefined) {
        const existing = await readRuntimeState(dataDir, { ignoreLiveness: true });
        if (existing && existing.pid !== onlyIfPid) return;
    }
    await rm(file, { force: true }).catch(() => undefined);
}

export async function readRuntimeState(
    dataDir: string,
    opts?: { ignoreLiveness?: boolean },
): Promise<PersistedRuntimeState | undefined> {
    try {
        const raw = await readFile(runtimeStatePathFor(dataDir), 'utf8');
        const parsed = persistedRuntimeStateSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) return undefined;
        if (!opts?.ignoreLiveness && !isProcessAlive(parsed.data.pid)) {
            return undefined;
        }
        return parsed.data;
    } catch {
        return undefined;
    }
}

export async function readLocalAuthSecret(dataDir: string): Promise<string | undefined> {
    try {
        const raw = (await readFile(localAuthSecretPathFor(dataDir), 'utf8')).trim();
        return raw.length >= 32 ? raw : undefined;
    } catch {
        return undefined;
    }
}

/** Manages local auto-auth secret + named scoped API tokens in <dataDir>. */
export class ExternalApiAuthStore {
    private localSecret?: string;
    private tokensCache?: StoredTokenRecord[];
    private writeQueue: Promise<unknown> = Promise.resolve();
    private readonly revocationListeners = new Set<(callerId: string) => void>();

    constructor(private readonly dataDir: string) {}

    private get tokensPath(): string {
        return path.join(this.dataDir, TOKENS_FILE);
    }

    onRevoked(listener: (callerId: string) => void): () => void {
        this.revocationListeners.add(listener);
        return () => {
            this.revocationListeners.delete(listener);
        };
    }

    private notifyRevoked(callerId: string): void {
        for (const listener of this.revocationListeners) {
            try {
                listener(callerId);
            } catch {
                // ignore listener errors
            }
        }
    }

    async ensureLocalSecret(): Promise<string> {
        if (this.localSecret) return this.localSecret;
        const existing = await readLocalAuthSecret(this.dataDir);
        if (existing) {
            this.localSecret = existing;
            return existing;
        }
        const generated = `xratu_local_${randomBytes(32).toString('base64url')}`;
        await atomicWritePrivateFile(localAuthSecretPathFor(this.dataDir), `${generated}\n`);
        this.localSecret = generated;
        return generated;
    }

    async rotateLocalSecret(): Promise<string> {
        const generated = `xratu_local_${randomBytes(32).toString('base64url')}`;
        await atomicWritePrivateFile(localAuthSecretPathFor(this.dataDir), `${generated}\n`);
        this.localSecret = generated;
        this.notifyRevoked('local-auto');
        return generated;
    }

    private async loadTokens(): Promise<StoredTokenRecord[]> {
        if (this.tokensCache) return this.tokensCache;
        try {
            const raw = await readFile(this.tokensPath, 'utf8');
            const parsed = storedTokenFileSchema.safeParse(JSON.parse(raw));
            this.tokensCache = parsed.success ? [...parsed.data.tokens] : [];
        } catch {
            this.tokensCache = [];
        }
        return this.tokensCache;
    }

    private async saveTokens(records: StoredTokenRecord[]): Promise<void> {
        const next = records.map((r) => ({ ...r, scopes: [...r.scopes] }));
        await atomicWritePrivateFile(
            this.tokensPath,
            `${JSON.stringify({ version: 1, tokens: next }, null, 2)}\n`,
        );
        // Publish cache only after disk persistence succeeds.
        this.tokensCache = next;
    }

    private enqueue<T>(fn: () => Promise<T>): Promise<T> {
        const task = this.writeQueue.then(fn);
        this.writeQueue = task.catch(() => undefined);
        return task;
    }

    private toPublicInfo(rec: StoredTokenRecord): ApiTokenInfo {
        return {
            id: rec.id,
            label: rec.label,
            prefix: rec.prefix,
            scopes: [...rec.scopes],
            modeLimit: rec.modeLimit,
            createdAt: rec.createdAt,
            ...(rec.lastUsedAt !== undefined ? { lastUsedAt: rec.lastUsedAt } : {}),
            ...(rec.expiresAt !== undefined ? { expiresAt: rec.expiresAt } : {}),
        };
    }

    async listTokens(): Promise<ApiTokenInfo[]> {
        const records = await this.loadTokens();
        return records.map((r) => this.toPublicInfo(r));
    }

    async createToken(input: {
        label: string;
        scopes: readonly ApiScope[];
        modeLimit: ApiModeLimit;
        ttlDays?: number;
    }): Promise<{ token: string; info: ApiTokenInfo }> {
        return this.enqueue(async () => {
            const records = await this.loadTokens();
            if (records.length >= MAX_TOKENS) {
                throw new Error(`Maximum number of API tokens (${MAX_TOKENS}) reached.`);
            }
            const secret = `${TOKEN_PREFIX}${randomBytes(28).toString('base64url')}`;
            const now = Date.now();
            const uniqueScopes = [...new Set(input.scopes)];
            const record: StoredTokenRecord = {
                id: randomUUID(),
                label: input.label.trim().slice(0, 120),
                prefix: secret.slice(0, 14),
                hash: sha256Hex(secret),
                scopes: uniqueScopes,
                modeLimit: input.modeLimit,
                createdAt: now,
                ...(input.ttlDays ? { expiresAt: now + input.ttlDays * 86_400_000 } : {}),
            };
            await this.saveTokens([...records, record]);
            return { token: secret, info: this.toPublicInfo(record) };
        });
    }

    async revokeToken(tokenId: string): Promise<boolean> {
        const revoked = await this.enqueue(async () => {
            const records = await this.loadTokens();
            const next = records.filter((r) => r.id !== tokenId);
            if (next.length === records.length) return false;
            await this.saveTokens(next);
            return true;
        });
        if (revoked) {
            this.notifyRevoked(tokenId);
        }
        return revoked;
    }

    private touchTokenLastUsed(tokenId: string, now: number): void {
        void this.enqueue(async () => {
            const records = await this.loadTokens();
            const idx = records.findIndex((r) => r.id === tokenId);
            // Skip if the token was revoked before this queued write ran.
            if (idx === -1) return;
            const current = records[idx];
            if (current.lastUsedAt && now - current.lastUsedAt <= 60_000) return;
            const updated = [...records];
            updated[idx] = { ...current, lastUsedAt: now };
            await this.saveTokens(updated);
        }).catch(() => undefined);
    }

    async authenticate(
        rawBearer: string | undefined,
        opts: { allowLocalAutoAuth: boolean; defaultModeLimit: ApiModeLimit },
    ): Promise<AuthenticatedCaller | undefined> {
        const token = rawBearer?.trim();
        if (!token) return undefined;

        if (opts.allowLocalAutoAuth) {
            const localSecret = await this.ensureLocalSecret();
            if (constantTimeEquals(token, localSecret)) {
                return {
                    kind: 'local-auto',
                    id: 'local-auto',
                    label: 'Local user session',
                    // Local auto-auth grants full workbench & MCP usage without admin self-escalation.
                    scopes: ['read', 'operate', 'mcp'],
                    modeLimit: opts.defaultModeLimit,
                };
            }
        }

        const hash = sha256Hex(token);
        const records = await this.loadTokens();
        const now = Date.now();
        for (const rec of records) {
            if (!constantTimeEquals(hash, rec.hash)) continue;
            if (rec.expiresAt !== undefined && rec.expiresAt <= now) {
                return undefined;
            }
            if (!rec.lastUsedAt || now - rec.lastUsedAt > 60_000) {
                this.touchTokenLastUsed(rec.id, now);
            }
            return {
                kind: 'token',
                id: rec.id,
                label: rec.label,
                scopes: [...rec.scopes],
                modeLimit: rec.modeLimit,
                ...(rec.expiresAt !== undefined ? { expiresAt: rec.expiresAt } : {}),
            };
        }
        return undefined;
    }
}
