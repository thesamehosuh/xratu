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
import { chmod, copyFile, mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { proxyFetch } from '../../packages/engine/src/proxyFetch';
import type { ServiceEventPayload } from '../shared/thread-contracts';
import {
    isNewerVersion,
    resolvePlatformAssetKey,
    updateManifestSchema,
    type AppUpdateState,
    type UpdateAsset,
    type UpdateInstallKind,
    type UpdateManifest,
    type UpdatePlatformKey,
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
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB safety ceiling
const MAX_REDIRECTS = 6;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CHECK_TIMEOUT_MS = 20_000;
const PROGRESS_THROTTLE_MS = 120;
const SAFE_ETAG_PATTERN = /^(?:W\/)?"[\x21\x23-\x7e]{1,256}"$/;

function normalizeEtag(raw: string | null): string | undefined {
    if (!raw) return undefined;
    const trimmed = raw.trim();
    if (!SAFE_ETAG_PATTERN.test(trimmed)) return undefined;
    return trimmed;
}

const ALLOWED_GITHUB_ASSET_HOSTS = new Set([
    'github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'github-releases.githubusercontent.com',
]);

interface PersistedUpdateCache {
    etag?: string;
    checkedAt?: number;
    manifest?: UpdateManifest;
    staged?: {
        version: string;
        filename: string;
        sha256: string;
        size: number;
        installKind: UpdateInstallKind;
    };
}

export interface AppUpdaterOptions {
    currentVersion?: string;
    manifestUrl?: string;
    platform?: NodeJS.Platform;
    arch?: string;
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof proxyFetch;
    now?: () => number;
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

    private cache: PersistedUpdateCache = {};
    private cacheLoaded = false;
    private activeManifest: UpdateManifest | null = null;
    private activeAsset: UpdateAsset | null = null;
    private stagedFilePath: string | null = null;
    private activeAbort: AbortController | null = null;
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
            if (parsedManifest?.success) {
                this.cache = { ...raw, manifest: parsedManifest.data };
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
                ...(this.cache.staged ? { staged: this.cache.staged } : {}),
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

    private async reconcileManifest(manifest: UpdateManifest, checkedAt: number | undefined, emit: boolean): Promise<AppUpdateState> {
        const key = this.platformKey();
        const asset = key ? manifest.assets[key] : undefined;
        this.activeManifest = manifest;
        this.activeAsset = asset ?? null;

        const base: AppUpdateState = {
            currentVersion: this.currentVersion,
            phase: 'up-to-date',
            ...(checkedAt !== undefined ? { checkedAt } : {}),
            latestVersion: manifest.version,
            tag: manifest.tag,
            publishedAt: manifest.publishedAt,
            releaseUrl: manifest.releaseUrl,
            ...(manifest.notes ? { notes: manifest.notes } : {}),
            platformKey: key,
            downloadedBytes: 0,
        };

        if (!isNewerVersion(manifest.version, this.currentVersion)) {
            this.stagedFilePath = null;
            if (emit) this.publish(base);
            else this.state = base;
            return this.getState();
        }

        if (!asset) {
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
                // Staged file missing or changed - fall through to available.
            }
        }

        this.stagedFilePath = null;
        const availableState: AppUpdateState = {
            ...base,
            phase: 'available',
            installKind: asset.installKind,
            assetFilename: asset.filename,
            downloadedBytes: 0,
            totalBytes: asset.size,
            sha256: asset.sha256.toLowerCase(),
            verified: false,
            canAutoInstall: this.canAutoInstallKind(asset.installKind),
        };
        if (emit) this.publish(availableState);
        else this.state = availableState;
        return this.getState();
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
                return this.reconcileManifest(this.cache.manifest, checkedAt, true);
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
            this.cache = {
                ...this.cache,
                etag,
                checkedAt,
                manifest: parsed.data,
            };
            await this.persistCache();
            return this.reconcileManifest(parsed.data, checkedAt, true);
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
        });
        return this.downloadInFlight;
    }

    /**
     * Start downloading in the background so IPC callers never hit RPC timeouts on
     * slow connections; progress, verification, and completion stream via `appUpdateChanged`.
     */
    async startDownload(): Promise<AppUpdateState> {
        await this.ensureCacheLoaded();
        if (this.downloadInFlight) return this.getState();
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
        });
        void this.downloadInFlight.catch(() => undefined);
        return this.getState();
    }

    private async runDownload(manifest: UpdateManifest, asset: UpdateAsset): Promise<AppUpdateState> {
        if (!isAllowedUpdateUrl(asset.url, this.manifestUrl)) {
            const errState: AppUpdateState = {
                ...this.state,
                phase: 'error',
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
                errorCode: 'downloadFailed',
                error: 'Update asset exceeds maximum supported size.',
            };
            this.publish(errState);
            return errState;
        }

        await mkdir(this.stagingDir, { recursive: true });
        const finalPath = path.join(this.stagingDir, asset.filename);
        const partPath = `${finalPath}.part`;
        if (!isPathInsideDir(finalPath, this.stagingDir) || !isPathInsideDir(partPath, this.stagingDir)) {
            const errState: AppUpdateState = {
                ...this.state,
                phase: 'error',
                errorCode: 'downloadFailed',
                error: 'Invalid update staging filename.',
            };
            this.publish(errState);
            return errState;
        }

        const abort = new AbortController();
        this.activeAbort = abort;

        this.publish({
            ...this.state,
            phase: 'downloading',
            installKind: asset.installKind,
            assetFilename: asset.filename,
            downloadedBytes: 0,
            totalBytes: asset.size,
            sha256: asset.sha256.toLowerCase(),
            verified: false,
            errorCode: undefined,
            error: undefined,
        });

        let handle: Awaited<ReturnType<typeof open>> | null = null;
        try {
            const res = await this.fetchWithRedirectGuard(asset.url, {}, abort.signal);
            if (!res.ok || !res.body) {
                await res.body?.cancel().catch(() => undefined);
                throw new Error(`Update download failed (HTTP ${res.status}).`);
            }

            const contentLengthHeader = res.headers.get('content-length');
            const totalBytes = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : asset.size;
            const effectiveTotal = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : asset.size;
            if (effectiveTotal > MAX_DOWNLOAD_BYTES) {
                await res.body.cancel().catch(() => undefined);
                throw new Error('Update download exceeds maximum allowed size.');
            }

            handle = await open(partPath, 'w', 0o600);
            const hash = createHash('sha256');
            let downloaded = 0;
            let lastEmit = 0;

            const reader = res.body.getReader();
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || value.byteLength === 0) continue;
                downloaded += value.byteLength;
                if (downloaded > MAX_DOWNLOAD_BYTES) {
                    await reader.cancel().catch(() => undefined);
                    throw new Error('Update download exceeded safety size ceiling.');
                }
                hash.update(value);
                await handle.write(value);
                const tNow = this.now();
                if (tNow - lastEmit >= PROGRESS_THROTTLE_MS) {
                    lastEmit = tNow;
                    this.publish({
                        ...this.state,
                        phase: 'downloading',
                        downloadedBytes: downloaded,
                        totalBytes: effectiveTotal,
                    });
                }
            }
            await handle.close();
            handle = null;

            this.publish({
                ...this.state,
                phase: 'verifying',
                downloadedBytes: downloaded,
                totalBytes: effectiveTotal,
            });

            const actualDigest = hash.digest('hex');
            if (!digestsMatch(actualDigest, asset.sha256)) {
                await rm(partPath, { force: true }).catch(() => undefined);
                const errState: AppUpdateState = {
                    ...this.state,
                    phase: 'error',
                    downloadedBytes: 0,
                    verified: false,
                    errorCode: 'checksumMismatch',
                    error: 'SHA-256 verification failed. The downloaded file was discarded for your safety.',
                };
                this.publish(errState);
                return errState;
            }

            await rename(partPath, finalPath);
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
            await this.persistCache();

            const readyState: AppUpdateState = {
                ...this.state,
                phase: 'ready',
                installKind: asset.installKind,
                assetFilename: asset.filename,
                downloadedBytes: downloaded,
                totalBytes: downloaded,
                sha256: asset.sha256.toLowerCase(),
                verified: true,
                canAutoInstall: this.canAutoInstallKind(asset.installKind),
                errorCode: undefined,
                error: undefined,
            };
            this.publish(readyState);
            return readyState;
        } catch (err) {
            if (handle) await handle.close().catch(() => undefined);
            await rm(partPath, { force: true }).catch(() => undefined);

            const isAborted = abort.signal.aborted
                || (err instanceof Error && (err.name === 'AbortError' || /abort/i.test(err.message)));
            if (isAborted) {
                const cancelledState: AppUpdateState = {
                    ...this.state,
                    phase: 'available',
                    downloadedBytes: 0,
                    verified: false,
                    errorCode: undefined,
                    error: undefined,
                };
                this.publish(cancelledState);
                return cancelledState;
            }

            const code = (err as { code?: string })?.code;
            const errState: AppUpdateState = {
                ...this.state,
                phase: 'error',
                downloadedBytes: 0,
                verified: false,
                errorCode: code === 'untrustedUrl' ? 'untrustedUrl' : 'downloadFailed',
                error: (err instanceof Error ? err.message : String(err)).slice(0, 1000),
            };
            this.publish(errState);
            return errState;
        }
    }

    cancel(): AppUpdateState {
        if (this.activeAbort) {
            this.activeAbort.abort();
            this.activeAbort = null;
        }
        return { ...this.state };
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
