/**
 * Streaming, proxy-routed, SHA-256 checksum-verified Download Manager.
 *
 * Adapted from ~/Projects/xratu/src/downloads/manager.ts@3c14c42 for Electron
 * desktop utility service: respects NetworkPolicy (auto/proxy/direct + offline
 * mode), enforces safe filenames & optional size limits, streams to `.part` with
 * atomic publish, verifies optional SHA-256 digests, and pushes `downloadsChanged`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, lstat, mkdir, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from '../../packages/engine/src/local/localSessionStore';
import { isLoopbackUrl, isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { pathIdentity } from '../../packages/engine/src/tooling/paths';
import { proxyFetch } from '../../packages/engine/src/proxyFetch';
import { applyProxyModeRouteFallback, type ProxyRouteSpec } from '../shared/network';
import { getActiveNetworkConfig, getProxyDispatcherForUrl, resolveProxyUrlForRoute, selectDownloadRoute } from './network-policy';
import type { ServiceEventPayload } from '../shared/thread-contracts';
import type { DesktopDownloadView, StartDownloadInput } from '../shared/workflow-contracts';

const MAX_RECORDS = 120;
const MAX_DOWNLOAD_REDIRECTS = 6;
const WIN_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export interface DownloadManagerOptions {
    /** Optional per-file byte limit; `null` / omitted allows streaming files of any size. */
    maxBytes?: number | null;
}

interface StoredDownloads {
    version: 1;
    records: DesktopDownloadView[];
}

function downloadActive(status: DesktopDownloadView['status']): boolean {
    return status === 'queued' || status === 'downloading' || status === 'retrying' || status === 'verifying';
}

export function safeDownloadFilename(rawUrl: string, override?: string): string {
    const candidate = (override?.trim() || (() => {
        try {
            const p = new URL(rawUrl).pathname;
            const base = path.posix.basename(p);
            return decodeURIComponent(base || 'download.bin');
        } catch {
            return 'download.bin';
        }
    })()).replace(/[\\/\0<>:"|?*]/g, '_').replace(/^\.+/, '').replace(/[. ]+$/g, '');
    let cleaned = candidate.slice(0, 120) || 'download.bin';
    if (cleaned === '.' || cleaned === '..') cleaned = 'download.bin';
    if (WIN_RESERVED_NAME_RE.test(cleaned)) cleaned = `_${cleaned}`;
    return cleaned;
}

function validateDownloadUrl(raw: string): URL {
    let parsed: URL;
    try {
        parsed = new URL(raw.trim());
    } catch {
        throw new Error('downloadUnsafeUrl');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
        throw new Error('downloadUnsafeUrl');
    }
    if (isOfflineMode() && !isLoopbackUrl(parsed)) {
        throw new Error('downloadOffline');
    }
    return parsed;
}

function isPathContained(root: string, candidate: string): boolean {
    const cleanRoot = path.resolve(root);
    const cleanCandidate = path.resolve(candidate);
    const rootWithSep = cleanRoot.endsWith(path.sep) ? cleanRoot : cleanRoot + path.sep;
    const comparableRoot = process.platform === 'win32' ? cleanRoot.toLowerCase() : cleanRoot;
    const comparableCandidate = process.platform === 'win32' ? cleanCandidate.toLowerCase() : cleanCandidate;
    const comparablePrefix = process.platform === 'win32' ? rootWithSep.toLowerCase() : rootWithSep;
    return comparableCandidate === comparableRoot || comparableCandidate.startsWith(comparablePrefix);
}

function stagingFilenameFor(id: string): string {
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) throw new Error('downloadUnsafeDestination');
    return `.xratu-dl-${safeId}.part`;
}

async function resolvePinnedRoot(authorizedRoot: string, createRoot = false): Promise<string> {
    const resolved = path.resolve(authorizedRoot);
    if (createRoot) {
        await mkdir(resolved, { recursive: true });
    }
    const rootInfo = await lstat(resolved);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
        throw new Error('downloadUnsafeDestination');
    }
    return realpath(resolved);
}

async function assertNoSymlinkChain(pinnedRoot: string, targetDir: string): Promise<void> {
    const resolvedRoot = path.resolve(pinnedRoot);
    const resolvedTarget = path.resolve(targetDir);
    if (!isPathContained(resolvedRoot, resolvedTarget)) {
        throw new Error('downloadUnsafeDestination');
    }
    const rootInfo = await lstat(resolvedRoot);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
        throw new Error('downloadUnsafeDestination');
    }
    const currentRealRoot = await realpath(resolvedRoot);
    if (pathIdentity(currentRealRoot) !== pathIdentity(resolvedRoot)) {
        throw new Error('downloadUnsafeDestination');
    }
    const rel = path.relative(resolvedRoot, resolvedTarget);
    const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
    let current = resolvedRoot;
    for (const seg of segments) {
        current = path.join(current, seg);
        try {
            const info = await lstat(current);
            if (info.isSymbolicLink() || !info.isDirectory()) {
                throw new Error('downloadUnsafeDestination');
            }
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') break;
            throw err;
        }
    }
}

async function assertContainedDownloadDir(
    pinnedRoot: string,
    dir: string,
    opts: { createDir?: boolean } = {},
): Promise<{ realRoot: string; realDir: string }> {
    await assertNoSymlinkChain(pinnedRoot, dir);
    if (opts.createDir) {
        await mkdir(dir, { recursive: true });
        await assertNoSymlinkChain(pinnedRoot, dir);
    }
    const realDir = await realpath(dir);
    if (!isPathContained(pinnedRoot, realDir) || pathIdentity(realDir) !== pathIdentity(path.resolve(dir))) {
        throw new Error('downloadUnsafeDestination');
    }
    return { realRoot: pinnedRoot, realDir };
}

export async function publishExclusive(
    partPath: string,
    destPath: string,
    linkFn: typeof link = link,
): Promise<void> {
    try {
        await linkFn(partPath, destPath);
    } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') {
            throw new Error('downloadFileExists');
        }
        if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS') {
            throw new Error('downloadAtomicPublishUnsupported');
        }
        throw err;
    }
    await unlink(partPath).catch(() => undefined);
}

export class DownloadManager {
    private readonly dataDir: string;
    private readonly filePath: string;
    private readonly maxBytes: number | null;
    private records: DesktopDownloadView[] | null = null;
    private loading: Promise<DesktopDownloadView[]> | undefined;
    private pendingWrite: Promise<void> = Promise.resolve();
    private readonly controllers = new Map<string, AbortController>();
    private readonly urls = new Map<string, string>();
    private readonly destinations = new Map<string, string>();
    private readonly roots = new Map<string, string>();
    private readonly waiters = new Set<() => void>();

    constructor(
        dataDir: string,
        private readonly emit: (event: ServiceEventPayload) => void,
        opts: DownloadManagerOptions = {},
    ) {
        this.dataDir = dataDir;
        this.filePath = path.join(dataDir, 'downloads.json');
        this.maxBytes = typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
            ? Math.floor(opts.maxBytes)
            : null;
    }

    private load(): Promise<DesktopDownloadView[]> {
        return this.loading ??= this.readRecords();
    }

    private async readRecords(): Promise<DesktopDownloadView[]> {
        try {
            const raw = JSON.parse(await readFile(this.filePath, 'utf8')) as Partial<StoredDownloads>;
            if (raw && raw.version === 1 && Array.isArray(raw.records)) {
                this.records = raw.records.map((r) => (
                    downloadActive(r.status)
                        ? { ...r, status: 'interrupted', bytesPerSecond: 0 }
                        : r
                ));
                return this.records;
            }
        } catch {
            // Fresh store.
        }
        this.records = [];
        return this.records;
    }

    private async persist(): Promise<void> {
        const list = (await this.load()).slice(0, MAX_RECORDS);
        const data = JSON.stringify({ version: 1, records: list }, null, 2);
        const write = this.pendingWrite.then(async () => {
            await mkdir(path.dirname(this.filePath), { recursive: true });
            const tmp = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
            try {
                await writeFile(tmp, data, 'utf8');
                await renameWithRetry(tmp, this.filePath);
            } finally {
                await rm(tmp, { force: true }).catch(() => undefined);
            }
        });
        this.pendingWrite = write.catch(() => undefined);
        await write;
    }

    private broadcast(): void {
        if (!this.records) return;
        this.emit({ type: 'downloadsChanged', downloads: this.records.map((r) => ({ ...r })) });
        for (const notify of this.waiters) notify();
    }

    hasActiveDownloads(): boolean {
        return this.controllers.size > 0;
    }

    async setRoute(id: string, route: ProxyRouteSpec): Promise<DesktopDownloadView[]> {
        const list = await this.load();
        const record = list.find((r) => r.id === id);
        if (!record) return list.map((r) => ({ ...r }));
        record.route = route;
        record.updatedAt = Date.now();
        await this.persist();
        this.broadcast();
        return list.map((r) => ({ ...r }));
    }

    async list(): Promise<DesktopDownloadView[]> {
        const list = await this.load();
        return list.map((r) => ({ ...r }));
    }

    async wait(id: string, owner: NonNullable<DesktopDownloadView['owner']>, signal: AbortSignal): Promise<DesktopDownloadView | undefined> {
        const list = await this.load();
        signal.throwIfAborted();
        const record = list.find(item => item.id === id
            && item.owner?.projectId === owner.projectId && item.owner.sessionId === owner.sessionId);
        if (!record || !downloadActive(record.status)) return record && { ...record };
        return new Promise((resolve, reject) => {
            const cleanup = () => {
                this.waiters.delete(notify);
                signal.removeEventListener('abort', abort);
            };
            const notify = () => {
                const removed = !list.includes(record);
                if (!removed && downloadActive(record.status)) return;
                cleanup();
                resolve(removed ? { ...record, status: 'cancelled', bytesPerSecond: 0 } : { ...record });
            };
            const abort = () => { cleanup(); reject(signal.reason); };
            this.waiters.add(notify);
            signal.addEventListener('abort', abort, { once: true });
        });
    }

    private async resolveRecordPinnedRoot(record: DesktopDownloadView): Promise<string | undefined> {
        const pinned = this.roots.get(record.id);
        if (pinned) return pinned;
        const inferred = path.dirname(path.dirname(record.path));
        try {
            const resolved = await resolvePinnedRoot(inferred, false);
            this.roots.set(record.id, resolved);
            return resolved;
        } catch {
            return undefined;
        }
    }

    private async safeRemoveStaging(record: DesktopDownloadView): Promise<void> {
        const pinnedRoot = await this.resolveRecordPinnedRoot(record);
        if (!pinnedRoot) return;
        const destDir = path.dirname(record.path);
        const contained = await assertContainedDownloadDir(pinnedRoot, destDir).catch(() => undefined);
        if (!contained) return;
        const partPath = path.join(contained.realDir, stagingFilenameFor(record.id));
        if (!isPathContained(pinnedRoot, partPath)) return;
        const info = await lstat(partPath).catch(() => undefined);
        if (info && !info.isSymbolicLink() && info.isFile()) {
            await unlink(partPath).catch(() => undefined);
        }
    }

    private releaseDestinationKeys(keys: readonly string[], id: string): void {
        for (const key of keys) {
            if (this.destinations.get(key) === id) {
                this.destinations.delete(key);
            }
        }
    }

    async start(input: StartDownloadInput, destRoot?: string, owner?: DesktopDownloadView['owner']): Promise<DesktopDownloadView> {
        const url = validateDownloadUrl(input.url);
        const filename = safeDownloadFilename(url.href, input.filename);
        const authorizedRoot = path.resolve(destRoot ? destRoot : this.dataDir);
        const id = randomUUID();
        const provisionalDest = path.join(authorizedRoot, 'downloads', filename);
        const provisionalKey = pathIdentity(provisionalDest);
        if (this.destinations.has(provisionalKey)) {
            throw new Error('A transfer already uses this destination. Choose a different filename.');
        }
        const reservedKeys = [provisionalKey];
        // Reserve destination synchronously BEFORE the first await so concurrent starts cannot race.
        this.destinations.set(provisionalKey, id);

        let list: DesktopDownloadView[];
        let pinnedRoot: string;
        let destPath: string;
        try {
            list = await this.load();
            pinnedRoot = await resolvePinnedRoot(authorizedRoot, !destRoot);
            const dir = path.join(pinnedRoot, 'downloads');
            const { realDir } = await assertContainedDownloadDir(pinnedRoot, dir, { createDir: true });
            destPath = path.join(realDir, filename);
            const canonicalKey = pathIdentity(destPath);
            if (canonicalKey !== provisionalKey) {
                if (this.destinations.has(canonicalKey)) {
                    throw new Error('A transfer already uses this destination. Choose a different filename.');
                }
                this.destinations.set(canonicalKey, id);
                reservedKeys.push(canonicalKey);
            }
            try {
                await lstat(destPath);
                throw new Error('Destination file already exists. Choose a different filename.');
            } catch (err) {
                if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
            }
        } catch (err) {
            this.releaseDestinationKeys(reservedKeys, id);
            throw err;
        }

        const now = Date.now();
        this.roots.set(id, pinnedRoot);
        const record: DesktopDownloadView = {
            id,
            ...(owner ? { owner } : {}),
            path: destPath,
            source: `${url.origin}${url.pathname}`.slice(0, 512),
            route: input.route ?? 'inherit',
            status: 'queued',
            received: 0,
            total: null,
            bytesPerSecond: 0,
            attempts: 0,
            ...(input.sha256 ? { sha256: input.sha256.toLowerCase() } : {}),
            createdAt: now,
            updatedAt: now,
        };
        this.urls.set(id, url.href);
        list.unshift(record);
        try {
            await this.persist();
        } catch (error) {
            const index = list.indexOf(record);
            if (index >= 0) list.splice(index, 1);
            this.urls.delete(id);
            this.roots.delete(id);
            this.releaseDestinationKeys(reservedKeys, id);
            throw error;
        }
        if (list.length > MAX_RECORDS) list.length = MAX_RECORDS;
        this.broadcast();
        const started = { ...record };
        if (record.status === 'queued' && list.includes(record)) {
            this.startTransfer(record, url.href, false, reservedKeys);
        } else {
            this.releaseDestinationKeys(reservedKeys, id);
        }
        return started;
    }

    async act(id: string, action: 'resume' | 'restart' | 'cancel' | 'remove'): Promise<DesktopDownloadView[]> {
        const list = await this.load();
        const idx = list.findIndex((r) => r.id === id);
        if (idx === -1) return list.map((r) => ({ ...r }));
        const record = list[idx];

        if (action === 'cancel') {
            this.controllers.get(id)?.abort();
            record.status = 'cancelled';
            record.bytesPerSecond = 0;
            record.updatedAt = Date.now();
            await this.safeRemoveStaging(record);
            await this.persist();
            this.broadcast();
            return list.map((r) => ({ ...r }));
        }

        if (action === 'remove') {
            this.controllers.get(id)?.abort();
            this.controllers.delete(id);
            this.urls.delete(id);
            list.splice(idx, 1);
            await this.safeRemoveStaging(record);
            this.roots.delete(id);
            await this.persist();
            this.broadcast();
            return list.map((r) => ({ ...r }));
        }

        const fullUrl = this.urls.get(id) ?? record.source;
        if (action === 'restart' || action === 'resume') {
            const destination = pathIdentity(record.path);
            if (this.destinations.has(destination)) return list.map((r) => ({ ...r }));
            this.destinations.set(destination, record.id);
            delete record.error;
            delete record.httpStatus;
            record.status = 'queued';
            record.updatedAt = Date.now();
            try {
                await this.persist();
            } catch (error) {
                this.releaseDestinationKeys([destination], record.id);
                throw error;
            }
            this.broadcast();
            if (record.status === 'queued' && list.includes(record)) {
                this.startTransfer(record, fullUrl, action === 'resume', [destination]);
            } else {
                this.releaseDestinationKeys([destination], record.id);
            }
        }
        return list.map((r) => ({ ...r }));
    }

    private startTransfer(record: DesktopDownloadView, url: string, resume: boolean, destinationKeys: readonly string[]): void {
        void this.runDownload(record, url, resume).catch(() => {
            if (downloadActive(record.status)) {
                record.status = 'failed';
                record.error = 'downloadFileError';
            }
            this.broadcast();
        }).finally(() => {
            this.releaseDestinationKeys(destinationKeys, record.id);
        });
    }

    private async runDownload(record: DesktopDownloadView, fullUrl: string, allowResume: boolean): Promise<void> {
        const controller = new AbortController();
        this.controllers.set(record.id, controller);
        const destDir = path.dirname(record.path);
        const stagingName = stagingFilenameFor(record.id);
        record.attempts += 1;

        let existingBytes = 0;

        try {
            const pinnedRoot = await this.resolveRecordPinnedRoot(record);
            if (!pinnedRoot) throw new Error('downloadUnsafeDestination');
            const initialContained = await assertContainedDownloadDir(pinnedRoot, destDir);
            if (pathIdentity(initialContained.realDir) !== pathIdentity(destDir)) {
                throw new Error('downloadUnsafeDestination');
            }
            const partPath = path.join(initialContained.realDir, stagingName);
            if (!isPathContained(pinnedRoot, partPath)) {
                throw new Error('downloadUnsafeDestination');
            }

            if (allowResume) {
                try {
                    const partInfo = await lstat(partPath);
                    if (partInfo.isSymbolicLink() || !partInfo.isFile()) {
                        throw new Error('downloadUnsafeDestination');
                    }
                    existingBytes = partInfo.size;
                } catch (err) {
                    if ((err as Error)?.message === 'downloadUnsafeDestination') throw err;
                    existingBytes = 0;
                }
            } else {
                await this.safeRemoveStaging(record);
            }

            let currentParsed = validateDownloadUrl(fullUrl);
            const selectedRoute = await selectDownloadRoute(currentParsed, record.route, controller.signal, allowResume);
            controller.signal.throwIfAborted();
            validateDownloadUrl(currentParsed.href);
            record.status = 'downloading';
            record.updatedAt = Date.now();
            this.broadcast();
            let res: Response | null = null;
            for (let hop = 0; hop <= MAX_DOWNLOAD_REDIRECTS; hop++) {
                const headers: Record<string, string> = {};
                if (existingBytes > 0) headers.Range = `bytes=${existingBytes}-`;

                const inherited = resolveProxyUrlForRoute(currentParsed.href, record.route, { subsystem: 'downloads' });
                const route = hop === 0 || inherited.effectiveRoute === 'proxy' ? selectedRoute : record.route;
                const decision = resolveProxyUrlForRoute(currentParsed.href, route, { subsystem: 'downloads' });
                const dispatcher = getProxyDispatcherForUrl(currentParsed.href, route, { subsystem: 'downloads' });
                const effectiveRecordRoute = applyProxyModeRouteFallback(record.route, getActiveNetworkConfig().proxyMode);
                const explicitProxyRequired = effectiveRecordRoute === 'proxy'
                    || effectiveRecordRoute === 'fastest'
                    || effectiveRecordRoute === 'opencode-smart'
                    || effectiveRecordRoute.startsWith('node:');
                if (explicitProxyRequired && !dispatcher && !isLoopbackUrl(currentParsed)) {
                    record.error = 'downloadProxyMissing';
                    record.status = 'failed';
                    record.bytesPerSecond = 0;
                    record.updatedAt = Date.now();
                    await this.persist();
                    this.broadcast();
                    return;
                }
                record.effectiveRoute = decision.effectiveRoute;
                if (decision.effectiveNodeName) {
                    record.effectiveNodeName = decision.effectiveNodeName;
                } else {
                    delete record.effectiveNodeName;
                }
                const attempt = await proxyFetch(currentParsed.href, {
                    headers,
                    redirect: 'manual',
                    signal: controller.signal,
                    ...(dispatcher ? { dispatcher } : {}),
                });
                if (attempt.status >= 300 && attempt.status < 400) {
                    const loc = attempt.headers.get('location');
                    if (!loc) { res = attempt; break; }
                    await attempt.body?.cancel().catch(() => undefined);
                    if (hop === MAX_DOWNLOAD_REDIRECTS) throw new Error('downloadNetworkError');
                    currentParsed = validateDownloadUrl(new URL(loc, currentParsed.href).href);
                    continue;
                }
                res = attempt;
                break;
            }
            if (!res) throw new Error('downloadNetworkError');
            if (!res.ok) {
                await res.body?.cancel().catch(() => undefined);
                record.httpStatus = res.status;
                record.error = 'downloadHttpError';
                record.status = 'failed';
                record.bytesPerSecond = 0;
                record.updatedAt = Date.now();
                await this.persist();
                this.broadcast();
                return;
            }

            const isPartial = res.status === 206 && existingBytes > 0;
            const startOffset = isPartial ? existingBytes : 0;
            const contentLen = Number(res.headers.get('content-length') || '');
            record.total = Number.isSafeInteger(contentLen) && contentLen > 0 && Number.isSafeInteger(startOffset + contentLen)
                ? startOffset + contentLen
                : null;
            if (this.maxBytes !== null && record.total !== null && record.total > this.maxBytes) {
                await res.body?.cancel().catch(() => undefined);
                record.error = 'downloadTooLarge';
                record.status = 'failed';
                record.updatedAt = Date.now();
                await this.persist();
                this.broadcast();
                return;
            }

            const { realDir } = await assertContainedDownloadDir(pinnedRoot, destDir);
            if (pathIdentity(realDir) !== pathIdentity(destDir)) {
                throw new Error('downloadUnsafeDestination');
            }
            const prePart = await lstat(partPath).catch(() => undefined);
            if (prePart && (prePart.isSymbolicLink() || !prePart.isFile())) {
                throw new Error('downloadUnsafeDestination');
            }
            if (!isPartial && prePart) {
                await unlink(partPath).catch(() => undefined);
            }
            const writer = createWriteStream(partPath, { flags: isPartial ? 'a' : 'wx' });
            let writeError: Error | null = null;
            writer.on('error', (err) => {
                writeError = err;
            });
            const reader = res.body?.getReader();
            if (!reader) {
                writer.destroy();
                throw new Error('downloadNetworkError');
            }

            let received = startOffset;
            const startedAt = Date.now();
            let lastEmit = startedAt - 180;
            let progressTimer: ReturnType<typeof setTimeout> | undefined;
            const publishProgress = () => {
                progressTimer = undefined;
                if (controller.signal.aborted) return;
                lastEmit = Date.now();
                const elapsedSec = Math.max(0.05, (lastEmit - startedAt) / 1000);
                record.received = received;
                record.bytesPerSecond = Math.round((received - startOffset) / elapsedSec);
                record.updatedAt = lastEmit;
                this.broadcast();
            };
            try {
                while (true) {
                    if (writeError) throw writeError;
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (!value) continue;
                    received += value.byteLength;
                    if (this.maxBytes !== null && received > this.maxBytes) {
                        await reader.cancel().catch(() => undefined);
                        throw new Error('downloadTooLarge');
                    }
                    if (!writer.write(value)) {
                        await new Promise<void>((resolve, reject) => {
                            const onDrain = () => {
                                writer.off('error', onErr);
                                resolve();
                            };
                            const onErr = (err: Error) => {
                                writer.off('drain', onDrain);
                                reject(err);
                            };
                            writer.once('drain', onDrain);
                            writer.once('error', onErr);
                        });
                    }
                    if (!progressTimer) {
                        const delay = lastEmit + 180 - Date.now();
                        if (delay > 0) progressTimer = setTimeout(publishProgress, delay);
                        else publishProgress();
                    }
                }
            } finally {
                clearTimeout(progressTimer);
                await new Promise<void>((resolve) => {
                    writer.end(() => resolve());
                });
                if (controller.signal.aborted) {
                    await this.safeRemoveStaging(record);
                }
            }
            if (writeError) throw writeError;

            record.received = received;
            record.bytesPerSecond = 0;

            if (record.sha256) {
                record.status = 'verifying';
                record.updatedAt = Date.now();
                this.broadcast();
                const actualHash = await new Promise<string>((resolve, reject) => {
                    const hash = createHash('sha256');
                    const rs = createReadStream(partPath);
                    rs.on('data', (chunk) => hash.update(chunk));
                    rs.on('error', reject);
                    rs.on('end', () => resolve(hash.digest('hex')));
                });
                if (actualHash !== record.sha256.toLowerCase()) {
                    await this.safeRemoveStaging(record);
                    record.error = 'downloadChecksumError';
                    record.status = 'failed';
                    record.updatedAt = Date.now();
                    await this.persist();
                    this.broadcast();
                    return;
                }
            }

            controller.signal.throwIfAborted();
            const { realDir: publishDir } = await assertContainedDownloadDir(pinnedRoot, destDir);
            if (pathIdentity(publishDir) !== pathIdentity(destDir)) {
                throw new Error('downloadUnsafeDestination');
            }
            const publishPart = await lstat(partPath).catch(() => undefined);
            if (!publishPart || publishPart.isSymbolicLink() || !publishPart.isFile()) {
                throw new Error('downloadUnsafeDestination');
            }
            const publishDest = path.join(publishDir, path.basename(record.path));
            if (!isPathContained(pinnedRoot, publishDest)) {
                throw new Error('downloadUnsafeDestination');
            }
            await publishExclusive(partPath, publishDest);
            record.status = 'completed';
            record.updatedAt = Date.now();
            await this.persist();
            this.broadcast();
        } catch (err) {
            if (controller.signal.aborted) return;
            const msg = err instanceof Error ? err.message : '';
            if (msg === 'downloadFileExists' || msg === 'downloadAtomicPublishUnsupported') {
                await this.safeRemoveStaging(record);
            }
            record.error = msg === 'downloadTooLarge'
                ? 'downloadTooLarge'
                : msg === 'downloadOffline'
                    ? 'downloadOffline'
                    : msg === 'downloadUnsafeUrl'
                        ? 'downloadUnsafeUrl'
                        : msg === 'downloadUnsafeDestination' || msg === 'downloadFileExists' || msg === 'downloadAtomicPublishUnsupported'
                            ? 'downloadFileError'
                            : 'downloadNetworkError';
            record.status = 'failed';
            record.bytesPerSecond = 0;
            record.updatedAt = Date.now();
            await this.persist();
            this.broadcast();
        } finally {
            this.controllers.delete(record.id);
        }
    }

    shutdown(): void {
        for (const ctrl of this.controllers.values()) ctrl.abort();
        this.controllers.clear();
    }
}
