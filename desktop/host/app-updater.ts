/**
 * Zero-rate-limit in-app updater for Xratu.
 *
 * Fetches static release metadata from GitHub Releases CDN
 * (`https://github.com/thesamehosuh/xratu/releases/latest/download/latest.json`)
 * with ETag / 304 support - never calling `api.github.com` (60 req/hr cap).
 * Routes through Xratu's `updates` proxy subsystem (defaulting to direct,
 * user-configurable in Settings -> Network & Proxy) and strictly honors Offline mode.
 * Verifies every downloaded installer with streaming SHA-256 (`timingSafeEqual`)
 * before permitting OS-level handoff in Electron's main process.
 */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { proxyFetch } from '../../packages/engine/src/proxyFetch';
import type { ServiceEventPayload } from '../shared/thread-contracts';
import {
    compareSemver,
    isNewerVersion,
    MAX_RELEASE_HISTORY_ENTRIES,
    resolvePlatformAssetKey,
    updateManifestSchema,
    updateReleaseHistorySchema,
    type AppUpdateState,
    type UpdateAsset,
    type UpdateInstallKind,
    type UpdateManifest,
    type UpdatePlatformKey,
    type UpdateReleaseEntry,
} from '../shared/updater-contracts';
import {
    XRATU_APP_VERSION,
    XRATU_RELEASE_REPO,
    XRATU_UPDATE_MANIFEST_URL,
} from '../shared/version';
import { getProxyDispatcherForUrlAsync } from './network-policy';
import { readFileUtf8WithRetry, renameWithRetry } from './fs-retry';

export const PASSIVE_CHECK_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const MAX_MANIFEST_BYTES = 256 * 1024;
// Worst-case valid generated history: 256 entries x 16,000 JSON-escaped chars + envelope.
const MAX_HISTORY_BYTES = 32 * 1024 * 1024;
const HISTORY_TIMEOUT_MS = 10_000;
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB safety ceiling
const MAX_REDIRECTS = 6;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CHECK_TIMEOUT_MS = 20_000;
const PROGRESS_THROTTLE_MS = 120;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_STALL_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_CONSECUTIVE_RETRIES = 6;
const DEFAULT_MAX_TOTAL_ATTEMPTS = 40;
const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_RETRY_MAX_DELAY_MS = 15_000;
const SAFE_ETAG_PATTERN = /^(?:W\/)?"[\x21\x23-\x7e]{1,256}"$/;
const STRONG_ETAG_PATTERN = /^"[\x21\x23-\x7e]{1,256}"$/;
const SAFE_HTTP_DATE_PATTERN = /^[\x20-\x7e]{1,64}$/;
const CONTENT_RANGE_PATTERN = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i;
const CONTENT_RANGE_UNSATISFIED_PATTERN = /^bytes\s+\*\/(\d+)$/i;

function normalizeEtag(raw: string | null): string | undefined {
    if (!raw) return undefined;
    const trimmed = raw.trim();
    if (!SAFE_ETAG_PATTERN.test(trimmed)) return undefined;
    return trimmed;
}

function isStrongEtag(etag: string | undefined): etag is string {
    return typeof etag === 'string' && STRONG_ETAG_PATTERN.test(etag);
}

function normalizeLastModified(raw: string | null): string | undefined {
    if (!raw) return undefined;
    const trimmed = raw.trim();
    if (!SAFE_HTTP_DATE_PATTERN.test(trimmed)) return undefined;
    return Number.isNaN(Date.parse(trimmed)) ? undefined : trimmed;
}

export function parseContentRange(raw: string | null): { start: number; end: number; total: number | null } | null {
    if (!raw) return null;
    const match = CONTENT_RANGE_PATTERN.exec(raw.trim());
    if (!match) return null;
    const start = Number.parseInt(match[1], 10);
    const end = Number.parseInt(match[2], 10);
    const total = match[3] === '*' ? null : Number.parseInt(match[3], 10);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) return null;
    if (total !== null && (!Number.isSafeInteger(total) || total <= end)) return null;
    return { start, end, total };
}

function parseUnsatisfiedRangeTotal(raw: string | null): number | null {
    if (!raw) return null;
    const match = CONTENT_RANGE_UNSATISFIED_PATTERN.exec(raw.trim());
    if (!match) return null;
    const total = Number.parseInt(match[1], 10);
    return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

function isRetryableHttpStatus(status: number): boolean {
    return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function parseRetryAfterMs(raw: string | null, maxMs: number): number | undefined {
    if (!raw) return undefined;
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
        const seconds = Number.parseInt(trimmed, 10);
        if (Number.isFinite(seconds) && seconds >= 0) {
            return Math.min(maxMs, Math.max(0, seconds * 1000));
        }
    }
    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
        const delta = parsedDate - Date.now();
        if (delta > 0) return Math.min(maxMs, delta);
    }
    return undefined;
}

class ManagedDownloadError extends Error {
    readonly retryable: boolean;
    readonly code?: string;
    readonly retryAfterMs?: number;

    constructor(
        message: string,
        opts: { retryable: boolean; code?: string; retryAfterMs?: number },
    ) {
        super(message);
        this.name = 'ManagedDownloadError';
        this.retryable = opts.retryable;
        this.code = opts.code;
        this.retryAfterMs = opts.retryAfterMs;
    }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0) {
        return signal.aborted ? Promise.reject(new DOMException('Aborted', 'AbortError')) : Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

function parsePositiveHeaderLength(raw: string | null): number | null {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const value = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const ALLOWED_GITHUB_ASSET_HOSTS = new Set([
    'github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'github-releases.githubusercontent.com',
]);

interface PersistedPartialDownload {
    version: string;
    filename: string;
    sha256: string;
    size: number;
    installKind: UpdateInstallKind;
    etag?: string;
    lastModified?: string;
    downloadedBytes: number;
}

interface PersistedUpdateCache {
    etag?: string;
    checkedAt?: number;
    manifest?: UpdateManifest;
    history?: UpdateReleaseEntry[];
    historyVersion?: string;
    historyFeed?: string;
    staged?: {
        version: string;
        filename: string;
        sha256: string;
        size: number;
        installKind: UpdateInstallKind;
    };
    partial?: PersistedPartialDownload;
}

export interface AppUpdaterOptions {
    currentVersion?: string;
    manifestUrl?: string;
    platform?: NodeJS.Platform;
    arch?: string;
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof proxyFetch;
    now?: () => number;
    connectTimeoutMs?: number;
    stallTimeoutMs?: number;
    maxConsecutiveRetries?: number;
    maxTotalAttempts?: number;
    retryBaseDelayMs?: number;
    retryMaxDelayMs?: number;
}

export interface VerifiedInstallPlan {
    filePath: string;
    installKind: UpdateInstallKind;
    sha256: string;
    version: string;
    state: AppUpdateState;
}

function isDefaultFeedUrl(manifestUrl: string): boolean {
    return manifestUrl === XRATU_UPDATE_MANIFEST_URL;
}

/**
 * Verify that an update manifest or asset URL (and every redirect target) is safe.
 * For the default GitHub feed, only HTTPS URLs on GitHub's official release CDN hosts
 * are accepted (and `github.com` paths must stay inside this repository's `/releases/`).
 * When an explicit override URL is configured (tests or enterprise mirror), same-origin
 * URLs as the override manifest are also permitted.
 */
export function isAllowedUpdateUrl(rawUrl: string, manifestUrl: string): boolean {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return false;
    }
    if (parsed.username || parsed.password) return false;

    const host = parsed.hostname.toLowerCase();
    if (isDefaultFeedUrl(manifestUrl)) {
        if (parsed.protocol !== 'https:') return false;
        if (!ALLOWED_GITHUB_ASSET_HOSTS.has(host)) return false;
        if (host === 'github.com') {
            const expectedPrefix = `/${XRATU_RELEASE_REPO.toLowerCase()}/releases/`;
            if (!parsed.pathname.toLowerCase().startsWith(expectedPrefix)) return false;
        }
        return true;
    }

    // Explicit override (tests / enterprise mirror): allow same-origin as the manifest URL,
    // or standard GitHub HTTPS CDN hosts.
    let manifestParsed: URL;
    try {
        manifestParsed = new URL(manifestUrl);
    } catch {
        return false;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.origin === manifestParsed.origin) return true;
    if (parsed.protocol === 'https:' && ALLOWED_GITHUB_ASSET_HOSTS.has(host)) return true;
    return false;
}

export function isPathInsideDir(childPath: string, parentDir: string): boolean {
    const resolvedParent = path.resolve(parentDir);
    const resolvedChild = path.resolve(childPath);
    const rel = path.relative(resolvedParent, resolvedChild);
    return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export async function sha256File(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = createHash('sha256');
        const stream = createReadStream(filePath);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

export function digestsMatch(actualHex: string, expectedHex: string): boolean {
    const a = Buffer.from(actualHex.trim().toLowerCase(), 'utf8');
    const b = Buffer.from(expectedHex.trim().toLowerCase(), 'utf8');
    if (a.length !== b.length || a.length !== 64) return false;
    return timingSafeEqual(a, b);
}

/**
 * Atomically replace an active Linux AppImage in place, preserving a `.previous`
 * rollback copy in the same directory so a failed launch can be recovered.
 */
const APPIMAGE_ENV_KEYS_TO_DELETE = [
    'APPIMAGE',
    'APPDIR',
    'ARGV0',
    'OWD',
    'APPIMAGE_UUID',
    'APPIMAGE_SILENT_INSTALL',
    'ELECTRON_RUN_AS_NODE',
] as const;

const APPIMAGE_PATH_LIST_ENV_KEYS = [
    'LD_LIBRARY_PATH',
    'PATH',
    'XDG_DATA_DIRS',
    'XDG_CONFIG_DIRS',
    'GSETTINGS_SCHEMA_DIR',
    'QT_PLUGIN_PATH',
    'GTK_PATH',
] as const;

/**
 * Strip stale FUSE/mount environment variables inherited from an active
 * AppImage before spawning the replacement AppImage binary on Linux.
 * Leaving APPDIR or /tmp/.mount_* entries in LD_LIBRARY_PATH causes the new
 * AppImage runtime to fail with "Cannot mount AppImage" during relaunch.
 */
export function buildCleanAppImageRelaunchEnv(sourceEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const clean: NodeJS.ProcessEnv = { ...sourceEnv };
    let oldAppDir = typeof sourceEnv.APPDIR === 'string' && sourceEnv.APPDIR.trim()
        ? sourceEnv.APPDIR.trim()
        : null;
    if (oldAppDir) {
        while (oldAppDir.endsWith('/')) oldAppDir = oldAppDir.slice(0, -1);
        if (!oldAppDir) oldAppDir = null;
    }

    for (const key of APPIMAGE_ENV_KEYS_TO_DELETE) {
        delete clean[key];
    }

    const isStaleMountEntry = (entry: string): boolean => {
        const trimmed = entry.trim();
        if (!trimmed) return true;
        if (oldAppDir && (trimmed === oldAppDir || trimmed.startsWith(`${oldAppDir}/`))) return true;
        return /^\/tmp\/(?:\.mount_|appimage_extracted_)/.test(trimmed);
    };

    for (const key of APPIMAGE_PATH_LIST_ENV_KEYS) {
        const raw = clean[key];
        if (typeof raw !== 'string') continue;
        const kept = raw.split(':').filter((entry) => !isStaleMountEntry(entry));
        if (kept.length > 0) clean[key] = kept.join(':');
        else delete clean[key];
    }

    return clean;
}

export async function swapAppImageAtomic(stagedPath: string, targetAppImagePath: string): Promise<{ backupPath: string }> {
    if (!path.isAbsolute(targetAppImagePath)) {
        throw new Error('Target AppImage path must be absolute');
    }
    const targetInfo = await stat(targetAppImagePath);
    if (!targetInfo.isFile()) {
        throw new Error('Target AppImage path is not a file');
    }
    const dir = path.dirname(targetAppImagePath);
    const base = path.basename(targetAppImagePath);
    const backupPath = path.join(dir, `${base}.previous`);
    const nextPath = path.join(dir, `.${base}.update-${process.pid}-${Date.now()}`);

    await copyFile(targetAppImagePath, backupPath);
    try {
        await copyFile(stagedPath, nextPath);
        await chmod(nextPath, 0o755);
        await rename(nextPath, targetAppImagePath);
    } catch (err) {
        await rm(nextPath, { force: true }).catch(() => undefined);
        throw err;
    }
    return { backupPath };
}

function isPrereleaseSemver(version: string): boolean {
    return version.includes('-');
}

export function buildMissedReleaseNotes(
    manifest: UpdateManifest,
    currentVersion: string,
    history?: UpdateReleaseEntry[],
): UpdateReleaseEntry[] {
    if (!isNewerVersion(manifest.version, currentVersion)) return [];
    const stableManifest = !isPrereleaseSemver(manifest.version);
    const entries = new Map<string, UpdateReleaseEntry>();
    for (const entry of history ?? []) {
        if (!entry.notes.trim()) continue;
        if (stableManifest && isPrereleaseSemver(entry.version)) continue;
        if (!isNewerVersion(entry.version, currentVersion)) continue;
        if (isNewerVersion(entry.version, manifest.version)) continue;
        entries.set(entry.version, entry);
    }
    const hasManifestNotes = Boolean(manifest.notes?.trim());
    if (hasManifestNotes) {
        entries.set(manifest.version, {
            version: manifest.version,
            tag: manifest.tag,
            releaseUrl: manifest.releaseUrl,
            notes: manifest.notes ?? '',
        });
    }
    const sorted = [...entries.values()].sort((a, b) => compareSemver(b.version, a.version));
    const limited = sorted.slice(0, MAX_RELEASE_HISTORY_ENTRIES);
    const manifestIndex = limited.findIndex((entry) => entry.version === manifest.version);
    if (hasManifestNotes && manifestIndex === -1) {
        // Newest-first ordering normally keeps the manifest first; guarantee the
        // current release still fits even if a semver tie/oddity pushed it out.
        const current = entries.get(manifest.version);
        if (current) {
            limited.unshift(current);
            limited.splice(MAX_RELEASE_HISTORY_ENTRIES);
        }
    }
    return limited;
}

export class AppUpdater {
    private readonly updatesRoot: string;
    private readonly stagingDir: string;
    private readonly cachePath: string;
    private readonly currentVersion: string;
    private readonly manifestUrl: string;
    private readonly platform: NodeJS.Platform;
    private readonly arch: string;
    private readonly env: NodeJS.ProcessEnv;
    private readonly fetchFn: typeof proxyFetch;
    private readonly now: () => number;
    private readonly connectTimeoutMs: number;
    private readonly stallTimeoutMs: number;
    private readonly maxConsecutiveRetries: number;
    private readonly maxTotalAttempts: number;
    private readonly retryBaseDelayMs: number;
    private readonly retryMaxDelayMs: number;

    private cache: PersistedUpdateCache = {};
    private cacheLoaded = false;
    private historyRefreshInFlight: Promise<void> | null = null;
    private activeManifest: UpdateManifest | null = null;
    private activeAsset: UpdateAsset | null = null;
    private stagedFilePath: string | null = null;
    private activeAbort: AbortController | null = null;
    private abortIntent: 'pause' | 'cancel' | null = null;
    private checkInFlight: Promise<AppUpdateState> | null = null;
    private downloadInFlight: Promise<AppUpdateState> | null = null;
    private state: AppUpdateState;

    constructor(
        dataDir: string,
        private readonly emitEvent: (event: ServiceEventPayload) => void,
        opts: AppUpdaterOptions = {},
    ) {
        this.updatesRoot = path.join(dataDir, 'updates');
        this.stagingDir = path.join(this.updatesRoot, 'staging');
        this.cachePath = path.join(this.updatesRoot, 'state.json');
        this.currentVersion = opts.currentVersion ?? XRATU_APP_VERSION;
        this.env = opts.env ?? process.env;
        this.manifestUrl = opts.manifestUrl ?? (this.env.XRATU_UPDATE_MANIFEST_URL?.trim() || XRATU_UPDATE_MANIFEST_URL);
        this.platform = opts.platform ?? process.platform;
        this.arch = opts.arch ?? process.arch;
        this.fetchFn = opts.fetchFn ?? proxyFetch;
        this.now = opts.now ?? (() => Date.now());
        this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
        this.stallTimeoutMs = opts.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
        this.maxConsecutiveRetries = opts.maxConsecutiveRetries ?? DEFAULT_MAX_CONSECUTIVE_RETRIES;
        this.maxTotalAttempts = opts.maxTotalAttempts ?? DEFAULT_MAX_TOTAL_ATTEMPTS;
        this.retryBaseDelayMs = opts.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
        this.retryMaxDelayMs = opts.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
        this.state = {
            currentVersion: this.currentVersion,
            phase: 'idle',
            platformKey: this.platformKey(),
            downloadedBytes: 0,
        };
    }

    private platformKey(): UpdatePlatformKey | null {
        return resolvePlatformAssetKey(this.platform, this.arch, this.env);
    }

    private canAutoInstallKind(kind?: UpdateInstallKind): boolean {
        if (!kind) return false;
        if (kind === 'nsis') return this.platform === 'win32';
        if (kind === 'appimage') return this.platform === 'linux' && Boolean(this.env.APPIMAGE?.trim());
        return false;
    }

    private publish(next: AppUpdateState): void {
        this.state = next;
        this.emitEvent({ type: 'appUpdateChanged', state: { ...next } });
    }

    private async ensureCacheLoaded(): Promise<void> {
        if (this.cacheLoaded) return;
        this.cacheLoaded = true;
        try {
            const raw = JSON.parse(await readFileUtf8WithRetry(this.cachePath)) as PersistedUpdateCache;
            if (!raw || typeof raw !== 'object') return;
            const parsedManifest = raw.manifest ? updateManifestSchema.safeParse(raw.manifest) : null;
            const parsedHistory = raw.history ? updateReleaseHistorySchema.safeParse(raw.history) : null;
            if (parsedManifest?.success) {
                const {
                    historyVersion: rawHistoryVersion,
                    historyFeed: rawHistoryFeed,
                    ...rest
                } = raw as PersistedUpdateCache & Record<string, unknown>;
                this.cache = {
                    ...rest,
                    manifest: parsedManifest.data,
                    history: parsedHistory?.success ? parsedHistory.data : undefined,
                    historyVersion: typeof rawHistoryVersion === 'string' ? rawHistoryVersion : undefined,
                    historyFeed: typeof rawHistoryFeed === 'string' ? rawHistoryFeed : undefined,
                };
                this.activeManifest = parsedManifest.data;
                await this.reconcileManifest(parsedManifest.data, raw.checkedAt, false);
            } else {
                this.cache = raw.staged ? { staged: raw.staged } : {};
            }
        } catch {
            // No prior cache or corrupt cache - start fresh.
        }
    }

    private async persistCache(): Promise<void> {
        try {
            await mkdir(this.updatesRoot, { recursive: true });
            const tmp = `${this.cachePath}.${process.pid}.${randomUUID()}.tmp`;
            const safeCache: PersistedUpdateCache = {
                ...(normalizeEtag(this.cache.etag ?? null) ? { etag: normalizeEtag(this.cache.etag ?? null) } : {}),
                ...(typeof this.cache.checkedAt === 'number' ? { checkedAt: this.cache.checkedAt } : {}),
                ...(this.cache.manifest ? { manifest: this.cache.manifest } : {}),
                ...(this.cache.history ? { history: this.cache.history } : {}),
                ...(this.cache.historyVersion ? { historyVersion: this.cache.historyVersion } : {}),
                ...(this.cache.historyFeed ? { historyFeed: this.cache.historyFeed } : {}),
                ...(this.cache.staged ? { staged: this.cache.staged } : {}),
                ...(this.cache.partial ? { partial: this.cache.partial } : {}),
            };
            try {
                await writeFile(tmp, `${JSON.stringify(safeCache, null, 2)}\n`, 'utf8');
                await renameWithRetry(tmp, this.cachePath);
            } finally {
                await rm(tmp, { force: true }).catch(() => undefined);
            }
        } catch {
            // Non-fatal metadata write failure.
        }
    }

    private async removePartialFileIfSafe(partPath: string): Promise<void> {
        if (!isPathInsideDir(partPath, this.stagingDir)) return;
        try {
            const info = await lstat(partPath);
            if (!info.isSymbolicLink() && info.isFile()) {
                await rm(partPath, { force: true }).catch(() => undefined);
            }
        } catch {
            // File absent or inaccessible - ignore.
        }
    }

    private partialMatchesAsset(
        partial: PersistedPartialDownload | undefined,
        manifest: UpdateManifest,
        asset: UpdateAsset,
    ): partial is PersistedPartialDownload {
        return Boolean(
            partial
            && partial.version === manifest.version
            && partial.filename === asset.filename
            && partial.size === asset.size
            && digestsMatch(partial.sha256, asset.sha256),
        );
    }

    private async clearStalePartial(manifest: UpdateManifest, asset?: UpdateAsset): Promise<void> {
        const partial = this.cache.partial;
        if (!partial) return;
        if (asset && this.partialMatchesAsset(partial, manifest, asset)) return;
        const stalePartPath = path.join(this.stagingDir, `${partial.filename}.part`);
        await this.removePartialFileIfSafe(stalePartPath);
        delete this.cache.partial;
        await this.persistCache();
    }

    private async inspectPartialFile(manifest: UpdateManifest, asset: UpdateAsset): Promise<number> {
        const finalPath = path.join(this.stagingDir, asset.filename);
        const partPath = `${finalPath}.part`;
        if (!isPathInsideDir(finalPath, this.stagingDir) || !isPathInsideDir(partPath, this.stagingDir)) {
            throw new ManagedDownloadError('Invalid update staging filename.', {
                retryable: false,
                code: 'downloadFailed',
            });
        }

        if (this.cache.partial && !this.partialMatchesAsset(this.cache.partial, manifest, asset)) {
            await this.clearStalePartial(manifest, asset);
            // Also clear any leftover file with the same filename if a release was re-tagged with a new SHA-256.
            await this.removePartialFileIfSafe(partPath);
            return 0;
        }

        let info: Awaited<ReturnType<typeof lstat>>;
        try {
            info = await lstat(partPath);
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
                if (this.cache.partial) {
                    delete this.cache.partial;
                    await this.persistCache();
                }
                return 0;
            }
            throw err;
        }

        if (info.isSymbolicLink() || !info.isFile()) {
            throw new ManagedDownloadError('Refused to resume update into an unsafe staging path.', {
                retryable: false,
                code: 'downloadFailed',
            });
        }
        if (info.size <= 0 || info.size > asset.size || info.size > MAX_DOWNLOAD_BYTES) {
            await this.removePartialFileIfSafe(partPath);
            if (this.cache.partial) {
                delete this.cache.partial;
                await this.persistCache();
            }
            return 0;
        }
        return info.size;
    }

    private async reconcileManifest(manifest: UpdateManifest, checkedAt: number | undefined, emit: boolean): Promise<AppUpdateState> {
        const key = this.platformKey();
        const asset = key ? manifest.assets[key] : undefined;
        this.activeManifest = manifest;
        this.activeAsset = asset ?? null;
        const missedReleaseNotes = buildMissedReleaseNotes(
            manifest,
            this.currentVersion,
            this.cache.historyFeed === this.manifestUrl ? this.cache.history : undefined,
        );

        const base: AppUpdateState = {
            currentVersion: this.currentVersion,
            phase: 'up-to-date',
            ...(checkedAt !== undefined ? { checkedAt } : {}),
            latestVersion: manifest.version,
            tag: manifest.tag,
            publishedAt: manifest.publishedAt,
            releaseUrl: manifest.releaseUrl,
            ...(manifest.notes ? { notes: manifest.notes } : {}),
            ...(missedReleaseNotes.length > 0 ? { releaseNotes: missedReleaseNotes } : {}),
            platformKey: key,
            downloadedBytes: 0,
        };

        if (!isNewerVersion(manifest.version, this.currentVersion)) {
            this.stagedFilePath = null;
            await this.clearStalePartial(manifest);
            if (emit) this.publish(base);
            else this.state = base;
            return this.getState();
        }

        if (!asset) {
            await this.clearStalePartial(manifest);
            const noAsset: AppUpdateState = {
                ...base,
                phase: 'available',
                errorCode: 'noPlatformAsset',
                error: 'No installer asset is published for this platform yet. Open the release page to download manually.',
            };
            if (emit) this.publish(noAsset);
            else this.state = noAsset;
            return this.getState();
        }

        // Check if this exact release artifact was already downloaded & verified on disk.
        const candidatePath = path.join(this.stagingDir, asset.filename);
        if (
            this.cache.staged
            && this.cache.staged.version === manifest.version
            && this.cache.staged.filename === asset.filename
            && digestsMatch(this.cache.staged.sha256, asset.sha256)
            && isPathInsideDir(candidatePath, this.stagingDir)
        ) {
            try {
                const fileInfo = await stat(candidatePath);
                if (fileInfo.isFile() && fileInfo.size === asset.size) {
                    const actualHash = await sha256File(candidatePath);
                    if (digestsMatch(actualHash, asset.sha256)) {
                        this.stagedFilePath = candidatePath;
                        const readyState: AppUpdateState = {
                            ...base,
                            phase: 'ready',
                            installKind: asset.installKind,
                            assetFilename: asset.filename,
                            downloadedBytes: asset.size,
                            totalBytes: asset.size,
                            bytesPerSecond: 0,
                            sha256: asset.sha256.toLowerCase(),
                            verified: true,
                            canAutoInstall: this.canAutoInstallKind(asset.installKind),
                        };
                        if (emit) this.publish(readyState);
                        else this.state = readyState;
                        return this.getState();
                    }
                }
            } catch {
                // Staged file missing or changed - fall through to partial/available check.
            }
        }

        // Check if a resumable partial download exists on disk for this exact release artifact.
        try {
            const partBytes = await this.inspectPartialFile(manifest, asset);
            if (partBytes > 0) {
                const partPath = `${candidatePath}.part`;
                if (partBytes === asset.size) {
                    const actualHash = await sha256File(partPath);
                    if (digestsMatch(actualHash, asset.sha256)) {
                        await renameWithRetry(partPath, candidatePath);
                        if (asset.installKind === 'appimage') {
                            await chmod(candidatePath, 0o755).catch(() => undefined);
                        }
                        this.stagedFilePath = candidatePath;
                        this.cache.staged = {
                            version: manifest.version,
                            filename: asset.filename,
                            sha256: asset.sha256.toLowerCase(),
                            size: asset.size,
                            installKind: asset.installKind,
                        };
                        delete this.cache.partial;
                        await this.persistCache();
                        const readyState: AppUpdateState = {
                            ...base,
                            phase: 'ready',
                            installKind: asset.installKind,
                            assetFilename: asset.filename,
                            downloadedBytes: asset.size,
                            totalBytes: asset.size,
                            bytesPerSecond: 0,
                            sha256: asset.sha256.toLowerCase(),
                            verified: true,
                            canAutoInstall: this.canAutoInstallKind(asset.installKind),
                        };
                        if (emit) this.publish(readyState);
                        else this.state = readyState;
                        return this.getState();
                    }
                    await this.removePartialFileIfSafe(partPath);
                    delete this.cache.partial;
                    await this.persistCache();
                } else {
                    this.stagedFilePath = null;
                    const pausedState: AppUpdateState = {
                        ...base,
                        phase: 'paused',
                        installKind: asset.installKind,
                        assetFilename: asset.filename,
                        downloadedBytes: partBytes,
                        totalBytes: asset.size,
                        bytesPerSecond: 0,
                        sha256: asset.sha256.toLowerCase(),
                        verified: false,
                        canAutoInstall: this.canAutoInstallKind(asset.installKind),
                    };
                    if (emit) this.publish(pausedState);
                    else this.state = pausedState;
                    return this.getState();
                }
            }
        } catch {
            // Partial inspection failure - fall through to available.
        }

        this.stagedFilePath = null;
        const availableState: AppUpdateState = {
            ...base,
            phase: 'available',
            installKind: asset.installKind,
            assetFilename: asset.filename,
            downloadedBytes: 0,
            totalBytes: asset.size,
            bytesPerSecond: 0,
            sha256: asset.sha256.toLowerCase(),
            verified: false,
            canAutoInstall: this.canAutoInstallKind(asset.installKind),
        };
        if (emit) this.publish(availableState);
        else this.state = availableState;
        return this.getState();
    }

    private historyUrl(): string | null {
        try {
            return new URL('release-history.json', this.manifestUrl).href;
        } catch {
            return null;
        }
    }

    private async fetchReleaseHistory(manifest: UpdateManifest): Promise<boolean> {
        const url = this.historyUrl();
        if (!url) return false;
        try {
            const timeout = AbortSignal.timeout(HISTORY_TIMEOUT_MS);
            const res = await this.fetchWithRedirectGuard(url, { Accept: 'application/json' }, timeout);
            if (!res.ok) {
                await res.body?.cancel().catch(() => undefined);
                return false;
            }
            const text = await res.text();
            if (Buffer.byteLength(text, 'utf8') > MAX_HISTORY_BYTES) return false;
            let parsedJson: unknown;
            try {
                parsedJson = JSON.parse(text);
            } catch {
                return false;
            }
            const parsed = updateReleaseHistorySchema.safeParse(parsedJson);
            if (!parsed.success) return false;
            this.cache.history = parsed.data;
            this.cache.historyFeed = this.manifestUrl;
            this.cache.historyVersion = manifest.version;
            return true;
        } catch {
            // Release history is best-effort; a missing or malformed asset never blocks updates.
            return false;
        }
    }

    private shouldFetchHistoryFor(manifest: UpdateManifest): boolean {
        if (!isNewerVersion(manifest.version, this.currentVersion)) return false;
        if (this.cache.historyFeed === this.manifestUrl) {
            if (this.cache.historyVersion === manifest.version) return false;
            if (this.cache.history?.some((entry) => entry.version === manifest.version)) return false;
        }
        return true;
    }

    private scheduleReleaseHistoryRefresh(manifest: UpdateManifest): void {
        if (!this.shouldFetchHistoryFor(manifest) || this.historyRefreshInFlight) return;
        const run: Promise<void> = (async () => {
            const updated = await this.fetchReleaseHistory(manifest);
            if (!updated) return;
            await this.persistCache();
            if (this.activeManifest?.version !== manifest.version || this.state.latestVersion !== manifest.version) return;
            const missed = buildMissedReleaseNotes(
                manifest,
                this.currentVersion,
                this.cache.historyFeed === this.manifestUrl ? this.cache.history : undefined,
            );
            const next: AppUpdateState = { ...this.state };
            if (missed.length > 0) next.releaseNotes = missed;
            else delete next.releaseNotes;
            this.publish(next);
        })().catch(() => undefined).finally(() => {
            if (this.historyRefreshInFlight === run) this.historyRefreshInFlight = null;
            const active = this.activeManifest;
            if (active && active.version !== manifest.version && this.shouldFetchHistoryFor(active)) {
                this.scheduleReleaseHistoryRefresh(active);
            }
        });
        this.historyRefreshInFlight = run;
    }

    private async fetchWithRedirectGuard(
        url: string,
        headers: Record<string, string>,
        signal: AbortSignal,
    ): Promise<Response> {
        let current = url;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
            if (!isAllowedUpdateUrl(current, this.manifestUrl)) {
                const err = new Error(`Blocked untrusted update URL: ${current}`);
                (err as { code?: string }).code = 'untrustedUrl';
                throw err;
            }
            const dispatcher = await getProxyDispatcherForUrlAsync(current, 'inherit', { subsystem: 'updates' });
            const res = await this.fetchFn(current, {
                method: 'GET',
                redirect: 'manual',
                headers: {
                    'User-Agent': `Xratu/${this.currentVersion} (+https://github.com/${XRATU_RELEASE_REPO})`,
                    ...headers,
                },
                dispatcher,
                signal,
            });
            if (REDIRECT_STATUSES.has(res.status)) {
                const location = res.headers.get('location');
                await res.body?.cancel().catch(() => undefined);
                if (!location) {
                    throw new Error(`Redirect response (${res.status}) missing Location header`);
                }
                current = new URL(location, current).href;
                continue;
            }
            return res;
        }
        throw new Error('Too many redirects while fetching update');
    }

    async getState(): Promise<AppUpdateState> {
        await this.ensureCacheLoaded();
        return { ...this.state };
    }

    async check(opts: { force?: boolean; silent?: boolean } = {}): Promise<AppUpdateState> {
        await this.ensureCacheLoaded();
        if (this.downloadInFlight) return this.getState();
        if (this.checkInFlight) return this.checkInFlight;

        const force = opts.force === true;
        const silent = opts.silent === true;

        if (!force && this.cache.checkedAt && this.now() - this.cache.checkedAt < PASSIVE_CHECK_COOLDOWN_MS) {
            return this.getState();
        }

        if (isOfflineMode()) {
            if (silent) return this.getState();
            const offlineState: AppUpdateState = {
                ...this.state,
                phase: 'error',
                errorCode: 'offline',
                error: 'Offline mode is enabled. Disable Offline mode to check for updates.',
            };
            this.publish(offlineState);
            return offlineState;
        }

        this.checkInFlight = this.runCheck(silent).finally(() => {
            this.checkInFlight = null;
        });
        return this.checkInFlight;
    }

    private async runCheck(silent: boolean): Promise<AppUpdateState> {
        const previous = { ...this.state };
        if (!silent) {
            this.publish({
                ...previous,
                phase: 'checking',
                errorCode: undefined,
                error: undefined,
            });
        }

        const timeout = AbortSignal.timeout(CHECK_TIMEOUT_MS);
        try {
            const headers: Record<string, string> = { Accept: 'application/json' };
            if (this.cache.etag && this.cache.manifest) headers['If-None-Match'] = this.cache.etag;

            const res = await this.fetchWithRedirectGuard(this.manifestUrl, headers, timeout);
            const checkedAt = this.now();

            if (res.status === 304 && this.cache.manifest) {
                await res.body?.cancel().catch(() => undefined);
                this.cache.etag = normalizeEtag(res.headers.get('etag')) ?? this.cache.etag;
                this.cache.checkedAt = checkedAt;
                await this.persistCache();
                const state = await this.reconcileManifest(this.cache.manifest, checkedAt, true);
                this.scheduleReleaseHistoryRefresh(this.cache.manifest);
                return state;
            }

            if (!res.ok) {
                await res.body?.cancel().catch(() => undefined);
                if (silent) return previous;
                const errState: AppUpdateState = {
                    ...previous,
                    phase: 'error',
                    checkedAt,
                    errorCode: 'network',
                    error: res.status === 404
                        ? 'No published release manifest was found yet (HTTP 404).'
                        : `Update check failed (HTTP ${res.status}).`,
                };
                this.publish(errState);
                return errState;
            }

            const text = await res.text();
            if (Buffer.byteLength(text, 'utf8') > MAX_MANIFEST_BYTES) {
                throw new Error('Release manifest exceeds maximum allowed size');
            }
            let parsedJson: unknown;
            try {
                parsedJson = JSON.parse(text);
            } catch {
                const err = new Error('Release manifest is not valid JSON');
                (err as { code?: string }).code = 'invalidManifest';
                throw err;
            }
            const parsed = updateManifestSchema.safeParse(parsedJson);
            if (!parsed.success) {
                const err = new Error('Release manifest failed schema validation');
                (err as { code?: string }).code = 'invalidManifest';
                throw err;
            }

            const etag = normalizeEtag(res.headers.get('etag'));
            const manifestChanged = this.cache.manifest?.version !== parsed.data.version;
            this.cache = {
                ...this.cache,
                etag,
                checkedAt,
                manifest: parsed.data,
                ...(manifestChanged ? { historyVersion: undefined } : {}),
            };
            await this.persistCache();
            const state = await this.reconcileManifest(parsed.data, checkedAt, true);
            this.scheduleReleaseHistoryRefresh(parsed.data);
            return state;
        } catch (err) {
            if (silent) return previous;
            const code = (err as { code?: string })?.code;
            const errorCode = code === 'untrustedUrl'
                ? 'untrustedUrl'
                : code === 'invalidManifest'
                    ? 'invalidManifest'
                    : 'network';
            const message = err instanceof Error ? err.message : String(err);
            const errState: AppUpdateState = {
                ...previous,
                phase: 'error',
                errorCode,
                error: message.slice(0, 1000),
            };
            this.publish(errState);
            return errState;
        }
    }

    async download(): Promise<AppUpdateState> {
        await this.ensureCacheLoaded();
        if (this.downloadInFlight) return this.downloadInFlight;

        if (isOfflineMode()) {
            const offlineState: AppUpdateState = {
                ...this.state,
                phase: 'error',
                errorCode: 'offline',
                error: 'Offline mode is enabled. Disable Offline mode to download updates.',
            };
            this.publish(offlineState);
            return offlineState;
        }

        if (!this.activeManifest || !this.activeAsset || !isNewerVersion(this.activeManifest.version, this.currentVersion)) {
            await this.check({ force: true, silent: false });
        }
        if (!this.activeManifest || !this.activeAsset || !isNewerVersion(this.activeManifest.version, this.currentVersion)) {
            return this.getState();
        }
        if (this.state.phase === 'ready' && this.stagedFilePath) {
            return this.getState();
        }

        const manifest = this.activeManifest;
        const asset = this.activeAsset;
        this.downloadInFlight = this.runDownload(manifest, asset).finally(() => {
            this.downloadInFlight = null;
            this.activeAbort = null;
            this.abortIntent = null;
        });
        return this.downloadInFlight;
    }

    /**
     * Start or resume downloading in the background so IPC callers never hit RPC
     * timeouts on slow connections; progress, retries, verification, and completion
     * stream via `appUpdateChanged`.
     */
    async startDownload(): Promise<AppUpdateState> {
        await this.ensureCacheLoaded();
        if (this.downloadInFlight) return this.getState();
        if (isOfflineMode()) {
            const offlineState: AppUpdateState = {
                ...this.state,
                phase: 'error',
                bytesPerSecond: 0,
                retryAttempt: undefined,
                maxRetries: undefined,
                errorCode: 'offline',
                error: 'Offline mode is enabled. Disable Offline mode to download updates.',
            };
            this.publish(offlineState);
            return offlineState;
        }
        if (!this.activeManifest || !this.activeAsset || !isNewerVersion(this.activeManifest.version, this.currentVersion)) {
            await this.check({ force: true, silent: false });
        }
        if (!this.activeManifest || !this.activeAsset || !isNewerVersion(this.activeManifest.version, this.currentVersion)) {
            return this.getState();
        }
        if (this.state.phase === 'ready' && this.stagedFilePath) {
            return this.getState();
        }
        const manifest = this.activeManifest;
        const asset = this.activeAsset;
        if (!isAllowedUpdateUrl(asset.url, this.manifestUrl)) {
            const errState: AppUpdateState = {
                ...this.state,
                phase: 'error',
                bytesPerSecond: 0,
                errorCode: 'untrustedUrl',
                error: 'Update asset URL is outside the trusted release host allowlist.',
            };
            this.publish(errState);
            return errState;
        }
        if (asset.size > MAX_DOWNLOAD_BYTES) {
            const errState: AppUpdateState = {
                ...this.state,
                phase: 'error',
                bytesPerSecond: 0,
                errorCode: 'downloadFailed',
                error: 'Update asset exceeds maximum supported size.',
            };
            this.publish(errState);
            return errState;
        }

        // Transition synchronously so callers immediately observe `downloading` with
        // any preserved `downloadedBytes` rather than a stale `paused` or `available` state.
        this.publish({
            ...this.state,
            phase: 'downloading',
            installKind: asset.installKind,
            assetFilename: asset.filename,
            downloadedBytes: Math.min(this.state.downloadedBytes, asset.size),
            totalBytes: this.state.totalBytes ?? asset.size,
            bytesPerSecond: 0,
            retryAttempt: undefined,
            maxRetries: undefined,
            sha256: asset.sha256.toLowerCase(),
            verified: false,
            errorCode: undefined,
            error: undefined,
        });

        this.downloadInFlight = this.runDownload(manifest, asset).finally(() => {
            this.downloadInFlight = null;
            this.activeAbort = null;
            this.abortIntent = null;
        });
        void this.downloadInFlight.catch(() => undefined);
        return this.getState();
    }

    private async readChunkWithStallTimeout(
        reader: ReadableStreamDefaultReader<Uint8Array>,
        attemptAbort: AbortController,
        userSignal: AbortSignal,
    ): Promise<ReadableStreamReadResult<Uint8Array>> {
        let stalled = false;
        const timer = setTimeout(() => {
            stalled = true;
            attemptAbort.abort(new ManagedDownloadError('Update download stalled waiting for data.', { retryable: true }));
        }, this.stallTimeoutMs);
        try {
            return await reader.read();
        } catch (err) {
            if (stalled && !userSignal.aborted) {
                throw new ManagedDownloadError('Update download stalled waiting for data.', { retryable: true });
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    private async persistPartialProgress(
        manifest: UpdateManifest,
        asset: UpdateAsset,
        downloadedBytes: number,
        etag?: string,
        lastModified?: string,
    ): Promise<void> {
        if (downloadedBytes > 0) {
            this.cache.partial = {
                version: manifest.version,
                filename: asset.filename,
                sha256: asset.sha256.toLowerCase(),
                size: asset.size,
                installKind: asset.installKind,
                ...(etag ? { etag } : {}),
                ...(lastModified ? { lastModified } : {}),
                downloadedBytes,
            };
        } else {
            delete this.cache.partial;
        }
        await this.persistCache();
    }

    private async runDownload(manifest: UpdateManifest, asset: UpdateAsset): Promise<AppUpdateState> {
        if (!isAllowedUpdateUrl(asset.url, this.manifestUrl)) {
            const errState: AppUpdateState = {
                ...this.state,
                phase: 'error',
                bytesPerSecond: 0,
                retryAttempt: undefined,
                maxRetries: undefined,
                errorCode: 'untrustedUrl',
                error: 'Update asset URL is outside the trusted release host allowlist.',
            };
            this.publish(errState);
            return errState;
        }
        if (asset.size > MAX_DOWNLOAD_BYTES) {
            const errState: AppUpdateState = {
                ...this.state,
                phase: 'error',
                bytesPerSecond: 0,
                retryAttempt: undefined,
                maxRetries: undefined,
                errorCode: 'downloadFailed',
                error: 'Update asset exceeds maximum supported size.',
            };
            this.publish(errState);
            return errState;
        }

        const userAbort = new AbortController();
        this.activeAbort = userAbort;
        this.abortIntent = null;

        await mkdir(this.stagingDir, { recursive: true });
        const finalPath = path.join(this.stagingDir, asset.filename);
        const partPath = `${finalPath}.part`;
        if (!isPathInsideDir(finalPath, this.stagingDir) || !isPathInsideDir(partPath, this.stagingDir)) {
            const errState: AppUpdateState = {
                ...this.state,
                phase: 'error',
                bytesPerSecond: 0,
                retryAttempt: undefined,
                maxRetries: undefined,
                errorCode: 'downloadFailed',
                error: 'Invalid update staging filename.',
            };
            this.publish(errState);
            return errState;
        }

        let downloaded = 0;
        let expectedTotal = asset.size;
        let remoteEtag: string | undefined;
        let remoteLastModified: string | undefined;

        try {
            downloaded = await this.inspectPartialFile(manifest, asset);
            if (downloaded > 0 && this.partialMatchesAsset(this.cache.partial, manifest, asset)) {
                remoteEtag = this.cache.partial.etag;
                remoteLastModified = this.cache.partial.lastModified;
            }
        } catch (err) {
            const errState: AppUpdateState = {
                ...this.state,
                phase: 'error',
                downloadedBytes: 0,
                bytesPerSecond: 0,
                retryAttempt: undefined,
                maxRetries: undefined,
                verified: false,
                errorCode: 'downloadFailed',
                error: (err instanceof Error ? err.message : String(err)).slice(0, 1000),
            };
            this.publish(errState);
            return errState;
        }

        if (!userAbort.signal.aborted) {
            this.publish({
                ...this.state,
                phase: 'downloading',
                installKind: asset.installKind,
                assetFilename: asset.filename,
                downloadedBytes: downloaded,
                totalBytes: expectedTotal,
                bytesPerSecond: 0,
                retryAttempt: undefined,
                maxRetries: undefined,
                sha256: asset.sha256.toLowerCase(),
                verified: false,
                errorCode: undefined,
                error: undefined,
            });
        }

        let consecutiveFailures = 0;
        let totalAttempts = 0;
        let verifyCompleted = false;

        while (!verifyCompleted) {
            if (userAbort.signal.aborted) break;
            if (isOfflineMode()) {
                await this.persistPartialProgress(manifest, asset, downloaded, remoteEtag, remoteLastModified);
                const offlineState: AppUpdateState = {
                    ...this.state,
                    phase: 'error',
                    downloadedBytes: downloaded,
                    totalBytes: expectedTotal,
                    bytesPerSecond: 0,
                    retryAttempt: undefined,
                    maxRetries: undefined,
                    verified: false,
                    errorCode: 'offline',
                    error: 'Offline mode is enabled. Disable Offline mode to resume the update.',
                };
                this.publish(offlineState);
                return offlineState;
            }

            if (downloaded === expectedTotal && expectedTotal > 0) {
                verifyCompleted = true;
                break;
            }

            totalAttempts += 1;
            const attemptAbort = new AbortController();
            const onUserAbort = () => attemptAbort.abort(userAbort.signal.reason);
            userAbort.signal.addEventListener('abort', onUserAbort, { once: true });

            let handle: Awaited<ReturnType<typeof open>> | null = null;
            let connectTimedOut = false;
            let connectTimer: ReturnType<typeof setTimeout> | null = null;
            let bytesThisAttempt = 0;

            try {
                const headers: Record<string, string> = {};
                if (downloaded > 0) {
                    headers.Range = `bytes=${downloaded}-`;
                    if (isStrongEtag(remoteEtag)) {
                        headers['If-Range'] = remoteEtag;
                    } else if (remoteLastModified) {
                        headers['If-Range'] = remoteLastModified;
                    }
                }

                connectTimer = setTimeout(() => {
                    connectTimedOut = true;
                    attemptAbort.abort(new ManagedDownloadError('Timed out connecting to the update server.', { retryable: true }));
                }, this.connectTimeoutMs);

                let res: Response;
                try {
                    res = await this.fetchWithRedirectGuard(asset.url, headers, attemptAbort.signal);
                } catch (err) {
                    if (connectTimedOut && !userAbort.signal.aborted) {
                        throw new ManagedDownloadError('Timed out connecting to the update server.', { retryable: true });
                    }
                    throw err;
                } finally {
                    if (connectTimer) {
                        clearTimeout(connectTimer);
                        connectTimer = null;
                    }
                }

                if (res.status === 416 && downloaded > 0) {
                    const totalFrom416 = parseUnsatisfiedRangeTotal(res.headers.get('content-range'));
                    await res.body?.cancel().catch(() => undefined);
                    if (totalFrom416 !== null && totalFrom416 === downloaded) {
                        expectedTotal = totalFrom416;
                        verifyCompleted = true;
                        break;
                    }
                    await this.removePartialFileIfSafe(partPath);
                    downloaded = 0;
                    remoteEtag = undefined;
                    remoteLastModified = undefined;
                    await this.persistPartialProgress(manifest, asset, 0);
                    if (totalAttempts >= this.maxTotalAttempts) {
                        throw new ManagedDownloadError('Update server rejected the resume range (HTTP 416).', {
                            retryable: false,
                            code: 'downloadFailed',
                        });
                    }
                    continue;
                }

                if (!res.ok) {
                    const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'), this.retryMaxDelayMs);
                    await res.body?.cancel().catch(() => undefined);
                    if (isRetryableHttpStatus(res.status)) {
                        throw new ManagedDownloadError(`Update server temporarily unavailable (HTTP ${res.status}).`, {
                            retryable: true,
                            retryAfterMs,
                        });
                    }
                    throw new ManagedDownloadError(`Update download failed (HTTP ${res.status}).`, {
                        retryable: false,
                        code: 'downloadFailed',
                    });
                }

                if (!res.body) {
                    throw new ManagedDownloadError('Update download response had an empty body.', { retryable: true });
                }

                const respEtag = normalizeEtag(res.headers.get('etag'));
                const respLastMod = normalizeLastModified(res.headers.get('last-modified'));
                if (respEtag) remoteEtag = respEtag;
                if (respLastMod) remoteLastModified = respLastMod;

                const responseContentLength = parsePositiveHeaderLength(res.headers.get('content-length'));
                let isPartial = false;
                let rangeEnd: number | null = null;
                let attemptStartOffset = 0;

                if (res.status === 206 && downloaded > 0) {
                    const contentRange = parseContentRange(res.headers.get('content-range'));
                    if (contentRange && contentRange.start === downloaded) {
                        isPartial = true;
                        rangeEnd = contentRange.end;
                        attemptStartOffset = downloaded;
                        if (contentRange.total !== null) {
                            if (contentRange.total > MAX_DOWNLOAD_BYTES) {
                                await res.body.cancel().catch(() => undefined);
                                throw new ManagedDownloadError('Update download exceeds maximum allowed size.', {
                                    retryable: false,
                                    code: 'downloadFailed',
                                });
                            }
                            expectedTotal = contentRange.total;
                        } else if (responseContentLength !== null) {
                            const inferredTotal = downloaded + responseContentLength;
                            if (inferredTotal > MAX_DOWNLOAD_BYTES) {
                                await res.body.cancel().catch(() => undefined);
                                throw new ManagedDownloadError('Update download exceeds maximum allowed size.', {
                                    retryable: false,
                                    code: 'downloadFailed',
                                });
                            }
                            expectedTotal = Math.max(expectedTotal, inferredTotal);
                        }
                    } else {
                        // Server returned a malformed or misaligned 206; reset safely instead of corrupting the file.
                        await res.body.cancel().catch(() => undefined);
                        await this.removePartialFileIfSafe(partPath);
                        downloaded = 0;
                        remoteEtag = undefined;
                        remoteLastModified = undefined;
                        await this.persistPartialProgress(manifest, asset, 0);
                        if (totalAttempts >= this.maxTotalAttempts) {
                            throw new ManagedDownloadError('Update server returned an invalid byte range.', {
                                retryable: false,
                                code: 'downloadFailed',
                            });
                        }
                        continue;
                    }
                } else {
                    // Fresh transfer (or server ignored Range and returned full 200 OK).
                    isPartial = false;
                    downloaded = 0;
                    attemptStartOffset = 0;
                    if (responseContentLength !== null && responseContentLength > 0) {
                        if (responseContentLength > MAX_DOWNLOAD_BYTES) {
                            await res.body.cancel().catch(() => undefined);
                            throw new ManagedDownloadError('Update download exceeds maximum allowed size.', {
                                retryable: false,
                                code: 'downloadFailed',
                            });
                        }
                        expectedTotal = responseContentLength;
                    } else {
                        expectedTotal = asset.size;
                    }
                }

                // Verify staging target is still a regular file (never a symlink) before opening.
                const preInfo = await lstat(partPath).catch(() => null);
                if (preInfo && (preInfo.isSymbolicLink() || !preInfo.isFile())) {
                    await res.body.cancel().catch(() => undefined);
                    throw new ManagedDownloadError('Refused to write update into an unsafe staging path.', {
                        retryable: false,
                        code: 'downloadFailed',
                    });
                }

                if (isPartial) {
                    handle = await open(partPath, 'r+', 0o600);
                    await handle.truncate(downloaded);
                } else {
                    handle = await open(partPath, 'w', 0o600);
                }

                // Clear any previous retry banner as soon as the server responds cleanly.
                if (this.state.retryAttempt !== undefined || this.state.downloadedBytes !== downloaded) {
                    this.publish({
                        ...this.state,
                        phase: 'downloading',
                        downloadedBytes: downloaded,
                        totalBytes: expectedTotal,
                        bytesPerSecond: 0,
                        retryAttempt: undefined,
                        maxRetries: undefined,
                    });
                }

                let lastEmit = 0;
                let windowStart = this.now();
                let windowBytes = 0;
                let smoothedBps = 0;

                const reader = res.body.getReader();
                try {
                    while (true) {
                        const { done, value } = await this.readChunkWithStallTimeout(reader, attemptAbort, userAbort.signal);
                        if (done) break;
                        if (!value || value.byteLength === 0) continue;

                        if (downloaded + value.byteLength > MAX_DOWNLOAD_BYTES) {
                            await reader.cancel().catch(() => undefined);
                            throw new ManagedDownloadError('Update download exceeded safety size ceiling.', {
                                retryable: false,
                                code: 'downloadFailed',
                            });
                        }

                        let offset = 0;
                        while (offset < value.byteLength) {
                            const { bytesWritten } = await handle.write(
                                value,
                                offset,
                                value.byteLength - offset,
                                downloaded + offset,
                            );
                            if (bytesWritten <= 0) {
                                throw new ManagedDownloadError('Short write while saving update file.', {
                                    retryable: false,
                                    code: 'downloadFailed',
                                });
                            }
                            offset += bytesWritten;
                        }

                        downloaded += value.byteLength;
                        bytesThisAttempt += value.byteLength;
                        windowBytes += value.byteLength;
                        // Forward progress proves the link is alive - reset consecutive failure budget.
                        consecutiveFailures = 0;

                        const tNow = this.now();
                        const elapsedMs = tNow - windowStart;
                        if (elapsedMs >= 250) {
                            const instantBps = (windowBytes * 1000) / elapsedMs;
                            smoothedBps = smoothedBps > 0 ? Math.round(smoothedBps * 0.65 + instantBps * 0.35) : Math.round(instantBps);
                            windowStart = tNow;
                            windowBytes = 0;
                        }

                        if (tNow - lastEmit >= PROGRESS_THROTTLE_MS) {
                            lastEmit = tNow;
                            this.publish({
                                ...this.state,
                                phase: 'downloading',
                                downloadedBytes: downloaded,
                                totalBytes: expectedTotal,
                                bytesPerSecond: smoothedBps,
                                retryAttempt: undefined,
                                maxRetries: undefined,
                            });
                        }
                    }
                } finally {
                    reader.releaseLock();
                }

                await handle.close();
                handle = null;

                await this.persistPartialProgress(manifest, asset, downloaded, remoteEtag, remoteLastModified);

                // Detect mid-stream truncation (TCP FIN before response Content-Length/Content-Range finished).
                const expectedAttemptBytes = responseContentLength
                    ?? (rangeEnd !== null ? (rangeEnd - attemptStartOffset + 1) : null);
                if (expectedAttemptBytes !== null && bytesThisAttempt < expectedAttemptBytes) {
                    throw new ManagedDownloadError('Connection closed before the update finished downloading.', {
                        retryable: true,
                    });
                }

                // If the CDN served a bounded range chunk (end + 1 < total), seamlessly fetch the next slice.
                if (isPartial && rangeEnd !== null && rangeEnd + 1 < expectedTotal) {
                    if (totalAttempts >= this.maxTotalAttempts) {
                        throw new ManagedDownloadError('Exceeded maximum resume segments while downloading update.', {
                            retryable: false,
                            code: 'downloadFailed',
                        });
                    }
                    continue;
                }

                verifyCompleted = true;
                break;
            } catch (err) {
                if (connectTimer) {
                    clearTimeout(connectTimer);
                    connectTimer = null;
                }
                if (handle) {
                    await handle.close().catch(() => undefined);
                    handle = null;
                }

                if (userAbort.signal.aborted) {
                    break;
                }

                if (isOfflineMode()) {
                    await this.persistPartialProgress(manifest, asset, downloaded, remoteEtag, remoteLastModified);
                    const offlineState: AppUpdateState = {
                        ...this.state,
                        phase: 'error',
                        downloadedBytes: downloaded,
                        totalBytes: expectedTotal,
                        bytesPerSecond: 0,
                        retryAttempt: undefined,
                        maxRetries: undefined,
                        verified: false,
                        errorCode: 'offline',
                        error: 'Offline mode is enabled. Disable Offline mode to resume the update.',
                    };
                    this.publish(offlineState);
                    return offlineState;
                }

                const code = (err as { code?: string })?.code;
                const isUntrusted = code === 'untrustedUrl';
                const isExplicitFatal = err instanceof ManagedDownloadError && !err.retryable;

                if (isUntrusted || isExplicitFatal) {
                    // Only preserve partial progress if the error isn't a security/path violation.
                    if (isUntrusted) {
                        await this.persistPartialProgress(manifest, asset, downloaded, remoteEtag, remoteLastModified);
                    }
                    const errState: AppUpdateState = {
                        ...this.state,
                        phase: 'error',
                        downloadedBytes: downloaded,
                        totalBytes: expectedTotal,
                        bytesPerSecond: 0,
                        retryAttempt: undefined,
                        maxRetries: undefined,
                        verified: false,
                        errorCode: isUntrusted ? 'untrustedUrl' : 'downloadFailed',
                        error: (err instanceof Error ? err.message : String(err)).slice(0, 1000),
                    };
                    this.publish(errState);
                    return errState;
                }

                // Transient network error, socket reset, stall, or mid-stream truncation:
                // persist progress so nothing is lost and retry with backoff.
                await this.persistPartialProgress(manifest, asset, downloaded, remoteEtag, remoteLastModified);
                if (bytesThisAttempt > 0) {
                    consecutiveFailures = 0;
                } else {
                    consecutiveFailures += 1;
                }

                if (consecutiveFailures > this.maxConsecutiveRetries || totalAttempts >= this.maxTotalAttempts) {
                    const errState: AppUpdateState = {
                        ...this.state,
                        phase: 'error',
                        downloadedBytes: downloaded,
                        totalBytes: expectedTotal,
                        bytesPerSecond: 0,
                        retryAttempt: undefined,
                        maxRetries: undefined,
                        verified: false,
                        errorCode: 'downloadFailed',
                        error: (err instanceof Error ? err.message : String(err)).slice(0, 1000),
                    };
                    this.publish(errState);
                    return errState;
                }

                const retryAfterMs = err instanceof ManagedDownloadError ? err.retryAfterMs : undefined;
                const backoffMs = retryAfterMs ?? (
                    consecutiveFailures === 0
                        ? Math.min(this.retryBaseDelayMs, 250)
                        : Math.min(
                            this.retryMaxDelayMs,
                            this.retryBaseDelayMs * (2 ** (consecutiveFailures - 1)),
                        )
                );

                this.publish({
                    ...this.state,
                    phase: 'downloading',
                    downloadedBytes: downloaded,
                    totalBytes: expectedTotal,
                    bytesPerSecond: 0,
                    retryAttempt: Math.max(1, consecutiveFailures),
                    maxRetries: this.maxConsecutiveRetries,
                });

                try {
                    await sleepAbortable(backoffMs, userAbort.signal);
                } catch {
                    // User paused or cancelled during backoff sleep.
                    break;
                }
            } finally {
                userAbort.signal.removeEventListener('abort', onUserAbort);
            }
        }

        if (userAbort.signal.aborted) {
            if (this.abortIntent === 'cancel') {
                await this.removePartialFileIfSafe(partPath);
                await this.persistPartialProgress(manifest, asset, 0);
                const cancelledState: AppUpdateState = {
                    ...this.state,
                    phase: 'available',
                    downloadedBytes: 0,
                    totalBytes: asset.size,
                    bytesPerSecond: 0,
                    retryAttempt: undefined,
                    maxRetries: undefined,
                    verified: false,
                    errorCode: undefined,
                    error: undefined,
                };
                this.publish(cancelledState);
                return cancelledState;
            }

            // Pause: keep the partial file intact on disk so the next click resumes from `downloaded`.
            if (downloaded > 0) {
                await this.persistPartialProgress(manifest, asset, downloaded, remoteEtag, remoteLastModified);
                const pausedState: AppUpdateState = {
                    ...this.state,
                    phase: 'paused',
                    downloadedBytes: downloaded,
                    totalBytes: expectedTotal,
                    bytesPerSecond: 0,
                    retryAttempt: undefined,
                    maxRetries: undefined,
                    verified: false,
                    errorCode: undefined,
                    error: undefined,
                };
                this.publish(pausedState);
                return pausedState;
            }

            await this.removePartialFileIfSafe(partPath);
            await this.persistPartialProgress(manifest, asset, 0);
            const resetState: AppUpdateState = {
                ...this.state,
                phase: 'available',
                downloadedBytes: 0,
                totalBytes: asset.size,
                bytesPerSecond: 0,
                retryAttempt: undefined,
                maxRetries: undefined,
                verified: false,
                errorCode: undefined,
                error: undefined,
            };
            this.publish(resetState);
            return resetState;
        }

        this.publish({
            ...this.state,
            phase: 'verifying',
            downloadedBytes: downloaded,
            totalBytes: expectedTotal,
            bytesPerSecond: 0,
            retryAttempt: undefined,
            maxRetries: undefined,
        });

        try {
            const actualDigest = await sha256File(partPath);
            if (!digestsMatch(actualDigest, asset.sha256)) {
                await this.removePartialFileIfSafe(partPath);
                await this.persistPartialProgress(manifest, asset, 0);
                const errState: AppUpdateState = {
                    ...this.state,
                    phase: 'error',
                    downloadedBytes: 0,
                    totalBytes: asset.size,
                    bytesPerSecond: 0,
                    retryAttempt: undefined,
                    maxRetries: undefined,
                    verified: false,
                    errorCode: 'checksumMismatch',
                    error: 'SHA-256 verification failed. The downloaded file was discarded for your safety.',
                };
                this.publish(errState);
                return errState;
            }

            await renameWithRetry(partPath, finalPath);
            if (asset.installKind === 'appimage') {
                await chmod(finalPath, 0o755).catch(() => undefined);
            }

            this.stagedFilePath = finalPath;
            this.cache.staged = {
                version: manifest.version,
                filename: asset.filename,
                sha256: asset.sha256.toLowerCase(),
                size: downloaded,
                installKind: asset.installKind,
            };
            delete this.cache.partial;
            await this.persistCache();

            const readyState: AppUpdateState = {
                ...this.state,
                phase: 'ready',
                installKind: asset.installKind,
                assetFilename: asset.filename,
                downloadedBytes: downloaded,
                totalBytes: downloaded,
                bytesPerSecond: 0,
                retryAttempt: undefined,
                maxRetries: undefined,
                sha256: asset.sha256.toLowerCase(),
                verified: true,
                canAutoInstall: this.canAutoInstallKind(asset.installKind),
                errorCode: undefined,
                error: undefined,
            };
            this.publish(readyState);
            return readyState;
        } catch (err) {
            const errState: AppUpdateState = {
                ...this.state,
                phase: 'error',
                downloadedBytes: downloaded,
                totalBytes: expectedTotal,
                bytesPerSecond: 0,
                retryAttempt: undefined,
                maxRetries: undefined,
                verified: false,
                errorCode: 'downloadFailed',
                error: (err instanceof Error ? err.message : String(err)).slice(0, 1000),
            };
            this.publish(errState);
            return errState;
        }
    }

    /**
     * Pause an in-flight download without discarding the partial file on disk.
     * Calling `download()` / `startDownload()` later resumes via HTTP Range.
     */
    async pause(): Promise<AppUpdateState> {
        if (this.activeAbort) {
            this.abortIntent = 'pause';
            this.activeAbort.abort();
            this.activeAbort = null;
        }
        if (this.downloadInFlight) {
            await this.downloadInFlight.catch(() => undefined);
            return this.getState();
        }
        await this.ensureCacheLoaded();
        return this.getState();
    }

    /**
     * Cancel an active or paused download and discard any partial staging file.
     */
    async cancel(): Promise<AppUpdateState> {
        if (this.activeAbort) {
            this.abortIntent = 'cancel';
            this.activeAbort.abort();
            this.activeAbort = null;
        }
        if (this.downloadInFlight) {
            await this.downloadInFlight.catch(() => undefined);
            return this.getState();
        }
        await this.ensureCacheLoaded();
        if (this.activeManifest && this.activeAsset) {
            const partPath = path.join(this.stagingDir, `${this.activeAsset.filename}.part`);
            await this.removePartialFileIfSafe(partPath);
            delete this.cache.partial;
            await this.persistCache();
            if (this.state.phase === 'paused' || this.state.phase === 'error') {
                return this.reconcileManifest(this.activeManifest, this.cache.checkedAt, true);
            }
        }
        return this.getState();
    }

    /**
     * Re-verify the staged file's path containment and SHA-256 right before Electron's
     * main process launches or swaps the installer.
     */
    async prepareInstall(): Promise<VerifiedInstallPlan | null> {
        await this.ensureCacheLoaded();
        if (this.state.phase !== 'ready' || !this.stagedFilePath || !this.activeAsset || !this.activeManifest) {
            return null;
        }
        if (!isPathInsideDir(this.stagedFilePath, this.stagingDir)) {
            return null;
        }
        try {
            const actualHash = await sha256File(this.stagedFilePath);
            if (!digestsMatch(actualHash, this.activeAsset.sha256)) {
                await rm(this.stagedFilePath, { force: true }).catch(() => undefined);
                this.stagedFilePath = null;
                this.publish({
                    ...this.state,
                    phase: 'error',
                    verified: false,
                    errorCode: 'checksumMismatch',
                    error: 'Staged installer failed integrity check before launch and was removed.',
                });
                return null;
            }
            return {
                filePath: this.stagedFilePath,
                installKind: this.activeAsset.installKind,
                sha256: actualHash.toLowerCase(),
                version: this.activeManifest.version,
                state: { ...this.state },
            };
        } catch {
            return null;
        }
    }
}
