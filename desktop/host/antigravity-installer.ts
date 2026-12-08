/**
 * Managed official Google Antigravity CLI (`agy`) installer & release validator.
 *
 * Ported & adapted from ~/repos/t3code/apps/server/src/provider/antigravityCliRelease.ts
 * and AntigravityInstallation.ts (MIT; see THIRD_PARTY_NOTICES.txt), routed cleanly
 * through Xratu's NetworkPolicy (`proxyFetch`) with SHA-512 verification, atomic
 * staging, and pure-Node tar.gz extraction (reusing `extractFileFromTar`).
 */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream, constants as fsConstants } from 'node:fs';
import { access, chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createGunzip } from 'node:zlib';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { proxyFetch } from '../../packages/engine/src/proxyFetch';
import type { AntigravityInstallState } from '../shared/orchestration-contracts';
import type { ServiceEventPayload } from '../shared/thread-contracts';
import { getProxyDispatcherForUrlAsync } from './network-policy';

export const ANTIGRAVITY_CLI_MANIFEST_BASE =
    'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';

const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const MAX_EXPANDED_ARCHIVE_BYTES = 1024 * 1024 * 1024; // 1 GiB expanded tar safety cap
const MAX_EXPANDED_ENTRY_BYTES = 768 * 1024 * 1024; // 768 MiB single entry cap
const MAX_REDIRECT_HOPS = 5;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const INSTALL_DIR_RE = /^\d+\.\d+\.\d+(?:-[a-f0-9]{8,36})?$/;
const SHA512_HEX_RE = /^[a-fA-F0-9]{128}$/;

export interface AntigravityCliReleaseAsset {
    readonly version: string;
    readonly url: string;
    readonly sha512: string;
    readonly executableName: string;
    readonly format: 'tar.gz' | 'executable';
}

export interface ManagedAntigravityRecord {
    readonly version: string;
    readonly installDir?: string;
    readonly executableName: string;
    readonly sha512: string;
    readonly binarySha512?: string;
}

export function isAllowedAntigravityManifestUrl(rawUrl: string): boolean {
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'https:'
            && parsed.origin === new URL(ANTIGRAVITY_CLI_MANIFEST_BASE).origin
            && parsed.pathname.startsWith('/manifests/')
            && !parsed.username
            && !parsed.password;
    } catch {
        return false;
    }
}

export function isAllowedAntigravityArchiveUrl(rawUrl: string): boolean {
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'https:'
            && parsed.origin === 'https://storage.googleapis.com'
            && parsed.pathname.startsWith('/antigravity-public/antigravity-cli/')
            && !parsed.username
            && !parsed.password;
    } catch {
        return false;
    }
}

export async function fetchWithAllowedRedirects(
    initialUrl: string,
    isAllowed: (url: string) => boolean,
    signal?: AbortSignal,
    fetchImpl: typeof proxyFetch = proxyFetch,
): Promise<Response> {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        signal?.throwIfAborted();
        if (!isAllowed(currentUrl)) {
            throw new Error(`Blocked Antigravity download redirect to untrusted URL: ${currentUrl}`);
        }
        const dispatcher = await getProxyDispatcherForUrlAsync(currentUrl, 'auto', {
            subsystem: 'downloads',
            providerScope: 'foreign',
        }).catch(() => undefined);
        const res = await fetchImpl(currentUrl, {
            signal,
            redirect: 'manual',
            ...(dispatcher ? { dispatcher } : {}),
        });
        if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location');
            try { await res.body?.cancel(); } catch { /* ignore */ }
            if (!location) {
                throw new Error(`Antigravity server returned HTTP ${res.status} without a Location header.`);
            }
            if (hop === MAX_REDIRECT_HOPS) {
                throw new Error('Antigravity download exceeded maximum redirect hops.');
            }
            currentUrl = new URL(location, currentUrl).toString();
            continue;
        }
        return res;
    }
    throw new Error('Antigravity download exceeded maximum redirect hops.');
}

async function computeFileSha512Hex(filePath: string, signal?: AbortSignal): Promise<string> {
    const hash = createHash('sha512');
    const stream = createReadStream(filePath);
    try {
        for await (const chunk of stream) {
            signal?.throwIfAborted();
            hash.update(chunk as Buffer);
        }
        return hash.digest('hex');
    } finally {
        stream.destroy();
    }
}

function parseTarOctal(buf: Buffer, start: number, len: number): number {
    const raw = buf.subarray(start, start + len).toString('utf8').replace(/\0.*$/, '').trim();
    if (!raw) return 0;
    const val = Number.parseInt(raw, 8);
    return Number.isFinite(val) && val >= 0 ? val : 0;
}

function parseTarString(buf: Buffer, start: number, len: number): string {
    const sub = buf.subarray(start, start + len);
    const zero = sub.indexOf(0);
    return (zero === -1 ? sub : sub.subarray(0, zero)).toString('utf8');
}

/**
 * Stream-extract a single matching regular file from a `.tar.gz` directly to disk
 * with hard expanded-archive and single-entry byte limits (O(1) RAM).
 */
export async function extractBinaryFromTarGzStream(
    tarGzPath: string,
    destPath: string,
    matches: (entryPath: string) => boolean,
    opts?: {
        signal?: AbortSignal;
        maxExpandedBytes?: number;
        maxEntryBytes?: number;
    },
): Promise<{ size: number; sha512: string }> {
    const maxExpanded = opts?.maxExpandedBytes ?? MAX_EXPANDED_ARCHIVE_BYTES;
    const maxEntry = opts?.maxEntryBytes ?? MAX_EXPANDED_ENTRY_BYTES;
    const signal = opts?.signal;

    const readStream = createReadStream(tarGzPath);
    const gunzip = createGunzip();
    const pipe = readStream.pipe(gunzip);

    let totalExpanded = 0;
    let buf: Buffer = Buffer.alloc(0);
    let state: 'header' | 'data' | 'pad' | 'done' = 'header';
    let remainingEntryBytes = 0;
    let remainingPadBytes = 0;
    let capturing = false;
    let captureKind: 'file' | 'longname' | null = null;
    let longNameChunks: Buffer[] = [];
    let pendingLongName: string | null = null;
    let found = false;
    let extractedSize = 0;
    const binaryHash = createHash('sha512');
    let outStream: ReturnType<typeof createWriteStream> | null = null;

    const writeToOut = async (chunk: Buffer): Promise<void> => {
        if (!outStream) return;
        binaryHash.update(chunk);
        extractedSize += chunk.length;
        if (!outStream.write(chunk)) {
            await new Promise<void>((resolve, reject) => {
                outStream!.once('drain', resolve);
                outStream!.once('error', reject);
            });
        }
    };

    try {
        for await (const rawChunk of pipe) {
            signal?.throwIfAborted();
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
            totalExpanded += chunk.length;
            if (totalExpanded > maxExpanded) {
                throw new Error(`Antigravity archive exceeded expanded size safety limit (${Math.round(maxExpanded / (1024 * 1024))} MiB).`);
            }
            buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);

            while (state !== 'done') {
                if (state === 'header') {
                    if (buf.length < 512) break;
                    const header = buf.subarray(0, 512);
                    buf = buf.subarray(512);
                    if (header.every((b) => b === 0)) {
                        state = 'done';
                        break;
                    }
                    const name = parseTarString(header, 0, 100);
                    const prefix = parseTarString(header, 345, 155);
                    const fullName = pendingLongName ?? (prefix ? `${prefix}/${name}` : name);
                    pendingLongName = null;
                    const size = parseTarOctal(header, 124, 12);
                    const typeFlag = header[156];

                    if (size > maxEntry) {
                        throw new Error(`Antigravity archive entry exceeded safety size limit (${Math.round(maxEntry / (1024 * 1024))} MiB).`);
                    }

                    const isLongName = typeFlag === 76; // 'L' GNU longname
                    const isRegularFile = typeFlag === 0 || typeFlag === 48; // '\0' or '0'

                    remainingEntryBytes = size;
                    remainingPadBytes = (512 - (size % 512)) % 512;

                    if (isLongName && size > 0 && size <= 8192) {
                        capturing = true;
                        captureKind = 'longname';
                        longNameChunks = [];
                    } else if (isRegularFile && !found && size > 0 && matches(fullName)) {
                        found = true;
                        capturing = true;
                        captureKind = 'file';
                        outStream = createWriteStream(destPath, { mode: 0o755 });
                    } else {
                        capturing = false;
                        captureKind = null;
                    }
                    state = remainingEntryBytes > 0 ? 'data' : 'pad';
                } else if (state === 'data') {
                    if (buf.length === 0) break;
                    const take = Math.min(buf.length, remainingEntryBytes);
                    const slice = buf.subarray(0, take);
                    buf = buf.subarray(take);
                    remainingEntryBytes -= take;

                    if (capturing && captureKind === 'longname') {
                        longNameChunks.push(Buffer.from(slice));
                    } else if (capturing && captureKind === 'file') {
                        await writeToOut(slice);
                    }

                    if (remainingEntryBytes === 0) {
                        if (capturing && captureKind === 'longname') {
                            pendingLongName = Buffer.concat(longNameChunks).toString('utf8').replace(/\0.*$/, '');
                            longNameChunks = [];
                        } else if (capturing && captureKind === 'file' && outStream) {
                            await new Promise<void>((resolve, reject) => {
                                outStream!.once('error', reject);
                                outStream!.end(resolve);
                            });
                            outStream = null;
                        }
                        capturing = false;
                        captureKind = null;
                        state = remainingPadBytes > 0 ? 'pad' : 'header';
                    }
                } else if (state === 'pad') {
                    if (buf.length < remainingPadBytes) break;
                    buf = buf.subarray(remainingPadBytes);
                    remainingPadBytes = 0;
                    state = 'header';
                }
            }
            if (found && !capturing && state === 'header') {
                // Target file fully extracted; stop inflating early.
                break;
            }
        }
    } finally {
        readStream.destroy();
        gunzip.destroy();
        if (outStream) {
            outStream.destroy();
            outStream = null;
        }
    }

    if (!found || extractedSize === 0) {
        await rm(destPath, { force: true }).catch(() => undefined);
        throw new Error('Antigravity executable not found inside release archive.');
    }
    return { size: extractedSize, sha512: binaryHash.digest('hex') };
}

export function antigravityCliTarget(
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
    musl = false,
): string | null {
    if (!['darwin', 'linux', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
        return null;
    }
    const osName = platform === 'win32' ? 'windows' : platform;
    return `${osName}_${arch === 'x64' ? 'amd64' : arch}${platform === 'linux' && musl ? '_musl' : ''}`;
}

export function detectLinuxMusl(): boolean {
    if (process.platform !== 'linux') return false;
    try {
        const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
        return !report?.header?.glibcVersionRuntime;
    } catch {
        return false;
    }
}

export function parseAntigravityCliRelease(
    value: unknown,
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
    musl = false,
): AntigravityCliReleaseAsset | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const rec = value as Record<string, unknown>;
    const version = typeof rec.version === 'string' ? rec.version.trim() : '';
    const url = typeof rec.url === 'string' ? rec.url.trim() : '';
    const sha512 = typeof rec.sha512 === 'string' ? rec.sha512.trim() : '';
    if (!SEMVER_RE.test(version) || !SHA512_HEX_RE.test(sha512)) return null;
    if (antigravityCliTarget(platform, arch, musl) === null) return null;

    const osName = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : 'linux';
    const cpu = arch === 'x64' ? 'x64' : 'arm64';
    const suffix = platform === 'linux' && musl ? '_musl' : '';
    const extension = platform === 'win32' ? 'exe' : 'tar.gz';
    const folder = `${platform === 'win32' ? 'windows' : platform}-${arch === 'arm64' ? 'arm' : 'x64'}${suffix ? '-musl' : ''}`;
    const prefix = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-`;
    const rest = url.startsWith(prefix) ? url.slice(prefix.length) : '';
    if (!/^\d+\//.test(rest) || rest.replace(/^\d+\//, '') !== `${folder}/cli_${osName}_${cpu}${suffix}.${extension}`) {
        return null;
    }
    return {
        version,
        url,
        sha512: sha512.toLowerCase(),
        executableName: platform === 'win32' ? 'agy.exe' : 'antigravity',
        format: platform === 'win32' ? 'executable' : 'tar.gz',
    };
}

export function compareAntigravityVersions(a: string, b: string): number {
    const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
    const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
        const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

export function managedAntigravityRoot(dataDir: string): string {
    return path.join(dataDir, 'engines', 'antigravity');
}

export function managedAntigravityProfileDir(dataDir: string): string {
    return path.join(managedAntigravityRoot(dataDir), 'profile');
}

export function managedAntigravityTempDir(dataDir: string): string {
    return path.join(managedAntigravityRoot(dataDir), 'tmp');
}

export async function getManagedAntigravityInfo(
    dataDir: string,
): Promise<{ binaryPath: string; version: string; sha512?: string; binarySha512?: string } | undefined> {
    const root = managedAntigravityRoot(dataDir);
    try {
        const raw = await readFile(path.join(root, 'active.json'), 'utf8');
        const parsed = JSON.parse(raw) as Partial<ManagedAntigravityRecord>;
        const version = typeof parsed.version === 'string' ? parsed.version.trim() : '';
        const execName = typeof parsed.executableName === 'string' ? parsed.executableName.trim() : '';
        const sha512 = typeof parsed.sha512 === 'string' && SHA512_HEX_RE.test(parsed.sha512.trim())
            ? parsed.sha512.trim().toLowerCase()
            : undefined;
        const binarySha512 = typeof parsed.binarySha512 === 'string' && SHA512_HEX_RE.test(parsed.binarySha512.trim())
            ? parsed.binarySha512.trim().toLowerCase()
            : undefined;
        if (!SEMVER_RE.test(version) || !/^(?:agy\.exe|antigravity|agy)$/.test(execName)) {
            return undefined;
        }
        const rawInstallDir = typeof parsed.installDir === 'string' ? parsed.installDir.trim() : version;
        if (!INSTALL_DIR_RE.test(rawInstallDir)) {
            return undefined;
        }
        const binaryPath = path.join(root, 'versions', rawInstallDir, execName);
        const st = await stat(binaryPath);
        if (!st.isFile()) return undefined;
        if (process.platform !== 'win32') {
            await access(binaryPath, fsConstants.X_OK);
        }
        return { binaryPath, version, sha512, binarySha512 };
    } catch {
        return undefined;
    }
}

export async function getManagedAntigravityBinary(dataDir: string): Promise<string | undefined> {
    const info = await getManagedAntigravityInfo(dataDir);
    return info?.binaryPath;
}

export async function fetchLatestAntigravityRelease(
    signal?: AbortSignal,
): Promise<AntigravityCliReleaseAsset | null> {
    if (isOfflineMode()) return null;
    const musl = detectLinuxMusl();
    const target = antigravityCliTarget(process.platform, process.arch, musl);
    if (!target) return null;
    const url = `${ANTIGRAVITY_CLI_MANIFEST_BASE}/${target}.json`;
    const res = await fetchWithAllowedRedirects(url, isAllowedAntigravityManifestUrl, signal);
    if (!res.ok) return null;
    const json: unknown = await res.json();
    return parseAntigravityCliRelease(json, process.platform, process.arch, musl);
}

export class AntigravityInstaller {
    private readonly root: string;
    private activeAbort: AbortController | null = null;
    private activePromise: Promise<AntigravityInstallState> | null = null;
    private removePromise: Promise<void> | null = null;
    private opGen = 0;
    private state: AntigravityInstallState = { phase: 'idle', downloadedBytes: 0 };
    private latestCheckedRelease: { checkedAt: number; asset: AntigravityCliReleaseAsset | null } | null = null;

    constructor(
        private readonly dataDir: string,
        private readonly emitEvent: (event: ServiceEventPayload) => void,
        private readonly verifyBinary?: (binaryPath: string, expectedVersion: string, signal: AbortSignal) => Promise<void>,
    ) {
        this.root = managedAntigravityRoot(dataDir);
    }

    getState(): AntigravityInstallState {
        return { ...this.state };
    }

    getCachedUpdateVersion(installedVersion?: string): string | undefined {
        const cached = this.latestCheckedRelease?.asset;
        if (cached && installedVersion && compareAntigravityVersions(cached.version, installedVersion) > 0) {
            return cached.version;
        }
        return undefined;
    }

    private publish(next: AntigravityInstallState): void {
        this.state = next;
        this.emitEvent({ type: 'antigravityInstallProgress', state: { ...next } });
    }

    cancel(): AntigravityInstallState {
        this.opGen++;
        if (this.activeAbort) {
            this.activeAbort.abort();
            this.activeAbort = null;
            this.publish({
                phase: 'cancelled',
                downloadedBytes: this.state.downloadedBytes,
                ...(this.state.totalBytes !== undefined ? { totalBytes: this.state.totalBytes } : {}),
            });
        }
        return this.getState();
    }

    async checkAvailableUpdate(installedVersion?: string, signal?: AbortSignal): Promise<string | undefined> {
        if (isOfflineMode()) return undefined;
        const now = Date.now();
        if (this.latestCheckedRelease && now - this.latestCheckedRelease.checkedAt < 60 * 60 * 1000) {
            return this.getCachedUpdateVersion(installedVersion);
        }
        const asset = await fetchLatestAntigravityRelease(signal).catch(() => null);
        if (signal?.aborted) return undefined;
        this.latestCheckedRelease = { checkedAt: now, asset };
        return this.getCachedUpdateVersion(installedVersion);
    }

    async remove(): Promise<void> {
        this.opGen++;
        if (this.activeAbort) {
            this.activeAbort.abort();
            this.activeAbort = null;
        }
        const doRemove = async () => {
            if (this.activePromise) {
                await this.activePromise.catch(() => undefined);
            }
            const versionsDir = path.join(this.root, 'versions');
            const activePath = path.join(this.root, 'active.json');
            await rm(activePath, { force: true }).catch(() => undefined);
            await rm(versionsDir, { recursive: true, force: true }).catch(() => undefined);
            this.publish({ phase: 'idle', downloadedBytes: 0 });
        };
        const p = doRemove();
        this.removePromise = p;
        try {
            await p;
        } finally {
            if (this.removePromise === p) this.removePromise = null;
        }
    }

    private async verifyExistingInstallation(
        existing: { binaryPath: string; version: string; sha512?: string; binarySha512?: string },
        asset: AntigravityCliReleaseAsset,
        signal: AbortSignal,
    ): Promise<boolean> {
        if (existing.version !== asset.version) return false;
        if (!existing.sha512 || existing.sha512 !== asset.sha512) return false;
        const expectedBinHash = asset.format === 'executable' ? asset.sha512 : existing.binarySha512;
        if (!expectedBinHash) return false;
        try {
            const actualHex = await computeFileSha512Hex(existing.binaryPath, signal);
            const expectedBuf = Buffer.from(expectedBinHash, 'hex');
            const actualBuf = Buffer.from(actualHex, 'hex');
            if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
                return false;
            }
            if (this.verifyBinary) {
                await this.verifyBinary(existing.binaryPath, asset.version, signal);
            }
            return true;
        } catch (err) {
            if (err instanceof Error && err.name === 'AbortError') throw err;
            return false;
        }
    }

    async install(externalSignal?: AbortSignal): Promise<AntigravityInstallState> {
        if (this.removePromise) {
            await this.removePromise.catch(() => undefined);
        }
        if (this.activePromise) return this.activePromise;
        if (isOfflineMode()) {
            const errState: AntigravityInstallState = {
                phase: 'error',
                downloadedBytes: 0,
                error: 'Offline mode is enabled. Disable Offline mode to download Antigravity.',
            };
            this.publish(errState);
            return errState;
        }

        const controller = new AbortController();
        const myGen = ++this.opGen;
        const onExternalAbort = () => controller.abort();
        if (externalSignal) {
            if (externalSignal.aborted) controller.abort();
            else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
        this.activeAbort = controller;

        const isCancelled = () => controller.signal.aborted || this.opGen !== myGen;

        const run = async (): Promise<AntigravityInstallState> => {
            const staging = path.join(this.root, `.staging-${randomUUID()}`);
            let pointerTmp: string | null = null;
            let candidateDir: string | null = null;
            let committed = false;
            try {
                if (isCancelled()) throw new DOMException('Aborted', 'AbortError');
                const musl = detectLinuxMusl();
                const target = antigravityCliTarget(process.platform, process.arch, musl);
                if (!target) {
                    throw new Error(`Google does not publish an Antigravity CLI release for ${process.platform}-${process.arch}.`);
                }
                this.publish({ phase: 'downloading', downloadedBytes: 0 });
                const asset = await fetchLatestAntigravityRelease(controller.signal);
                if (isCancelled()) throw new DOMException('Aborted', 'AbortError');
                if (!asset) {
                    throw new Error('Could not fetch or validate Google\'s Antigravity CLI release manifest.');
                }
                this.latestCheckedRelease = { checkedAt: Date.now(), asset };

                const existing = await getManagedAntigravityInfo(this.dataDir);
                if (existing && await this.verifyExistingInstallation(existing, asset, controller.signal)) {
                    if (isCancelled()) throw new DOMException('Aborted', 'AbortError');
                    const readyState: AntigravityInstallState = {
                        phase: 'ready',
                        downloadedBytes: 0,
                        version: existing.version,
                        binaryPath: existing.binaryPath,
                    };
                    this.publish(readyState);
                    return readyState;
                }

                await mkdir(staging, { recursive: true, mode: 0o700 });
                this.publish({ phase: 'downloading', downloadedBytes: 0, version: asset.version });

                const response = await fetchWithAllowedRedirects(
                    asset.url,
                    isAllowedAntigravityArchiveUrl,
                    controller.signal,
                );
                if (!response.ok || !response.body) {
                    throw new Error(`Antigravity download failed (HTTP ${response.status}).`);
                }

                const totalHeader = Number(response.headers.get('content-length'));
                const totalBytes = Number.isFinite(totalHeader) && totalHeader > 0 ? Math.floor(totalHeader) : undefined;
                const downloadPath = path.join(staging, asset.format === 'executable' ? asset.executableName : 'release.tar.gz');
                const digest = createHash('sha512');
                let downloadedBytes = 0;
                let lastEmitAt = 0;

                const handle = await open(downloadPath, 'wx', 0o600);
                try {
                    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
                        if (isCancelled()) throw new DOMException('Aborted', 'AbortError');
                        downloadedBytes += chunk.byteLength;
                        if (downloadedBytes > MAX_DOWNLOAD_BYTES) {
                            throw new Error('Antigravity release archive exceeds safety size limit (512 MiB).');
                        }
                        digest.update(chunk);
                        await handle.writeFile(chunk);
                        const now = Date.now();
                        if (now - lastEmitAt >= 120) {
                            lastEmitAt = now;
                            this.publish({
                                phase: 'downloading',
                                downloadedBytes,
                                ...(totalBytes ? { totalBytes } : {}),
                                version: asset.version,
                            });
                        }
                    }
                } finally {
                    await handle.close();
                }

                if (isCancelled()) throw new DOMException('Aborted', 'AbortError');
                this.publish({
                    phase: 'verifying',
                    downloadedBytes,
                    ...(totalBytes ? { totalBytes } : {}),
                    version: asset.version,
                });

                const expectedDigest = Buffer.from(asset.sha512, 'hex');
                const actualDigest = digest.digest();
                if (expectedDigest.length !== actualDigest.length || !timingSafeEqual(expectedDigest, actualDigest)) {
                    throw new Error('Antigravity release SHA-512 integrity check failed.');
                }

                let stagedBin = downloadPath;
                let binarySha512 = asset.sha512;
                if (asset.format === 'tar.gz') {
                    this.publish({
                        phase: 'extracting',
                        downloadedBytes,
                        ...(totalBytes ? { totalBytes } : {}),
                        version: asset.version,
                    });
                    stagedBin = path.join(staging, asset.executableName);
                    const extracted = await extractBinaryFromTarGzStream(
                        downloadPath,
                        stagedBin,
                        (entryPath) => {
                            const base = path.posix.basename(entryPath);
                            return base === asset.executableName || base === 'agy' || base === 'antigravity';
                        },
                        { signal: controller.signal },
                    );
                    binarySha512 = extracted.sha512;
                }

                if (isCancelled()) throw new DOMException('Aborted', 'AbortError');
                if (process.platform !== 'win32') {
                    await chmod(stagedBin, 0o755);
                }

                if (this.verifyBinary) {
                    this.publish({
                        phase: 'verifying',
                        downloadedBytes,
                        ...(totalBytes ? { totalBytes } : {}),
                        version: asset.version,
                    });
                    await this.verifyBinary(stagedBin, asset.version, controller.signal);
                }

                // Re-check cancellation right before committing the staged binary & pointer.
                if (isCancelled()) throw new DOMException('Aborted', 'AbortError');

                const previousActiveDir = existing ? path.dirname(existing.binaryPath) : null;
                const installDir = `${asset.version}-${randomUUID().slice(0, 12)}`;
                const destDir = path.join(this.root, 'versions', installDir);
                candidateDir = destDir;
                await mkdir(destDir, { recursive: true, mode: 0o755 });
                const finalBin = path.join(destDir, asset.executableName);
                await rename(stagedBin, finalBin);
                if (isCancelled()) {
                    throw new DOMException('Aborted', 'AbortError');
                }
                if (process.platform !== 'win32') {
                    await chmod(finalBin, 0o555).catch(() => undefined);
                }

                const record: ManagedAntigravityRecord = {
                    version: asset.version,
                    installDir,
                    executableName: asset.executableName,
                    sha512: asset.sha512,
                    binarySha512,
                };
                pointerTmp = path.join(this.root, `.active-${randomUUID()}.json`);
                await writeFile(pointerTmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
                if (isCancelled()) {
                    throw new DOMException('Aborted', 'AbortError');
                }
                await rename(pointerTmp, path.join(this.root, 'active.json'));
                pointerTmp = null;
                committed = true;

                // Best-effort cleanup of the superseded installation directory after pointer flip.
                if (previousActiveDir && previousActiveDir !== destDir) {
                    const versionsRoot = path.resolve(this.root, 'versions');
                    const resolvedPrev = path.resolve(previousActiveDir);
                    if (resolvedPrev.startsWith(`${versionsRoot}${path.sep}`)) {
                        await rm(resolvedPrev, { recursive: true, force: true }).catch(() => undefined);
                    }
                }

                const readyState: AntigravityInstallState = {
                    phase: 'ready',
                    downloadedBytes,
                    ...(totalBytes ? { totalBytes } : {}),
                    version: asset.version,
                    binaryPath: finalBin,
                };
                this.publish(readyState);
                return readyState;
            } catch (err) {
                if (isCancelled()) {
                    if (this.opGen === myGen) {
                        const cancelled: AntigravityInstallState = {
                            phase: 'cancelled',
                            downloadedBytes: this.state.downloadedBytes,
                            ...(this.state.totalBytes !== undefined ? { totalBytes: this.state.totalBytes } : {}),
                        };
                        this.publish(cancelled);
                        return cancelled;
                    }
                    return this.getState();
                }
                const message = err instanceof Error ? err.message : String(err);
                const errState: AntigravityInstallState = {
                    phase: 'error',
                    downloadedBytes: this.state.downloadedBytes,
                    ...(this.state.totalBytes !== undefined ? { totalBytes: this.state.totalBytes } : {}),
                    error: message.slice(0, 500),
                };
                this.publish(errState);
                return errState;
            } finally {
                externalSignal?.removeEventListener('abort', onExternalAbort);
                if (this.activeAbort === controller) this.activeAbort = null;
                this.activePromise = null;
                if (pointerTmp) await rm(pointerTmp, { force: true }).catch(() => undefined);
                if (!committed && candidateDir) await rm(candidateDir, { recursive: true, force: true }).catch(() => undefined);
                await rm(staging, { recursive: true, force: true }).catch(() => undefined);
            }
        };

        this.activePromise = run();
        return this.activePromise;
    }
}
