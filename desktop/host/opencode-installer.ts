/**
 * Managed OpenCode CLI binary installer for Xratu Desktop.
 *
 * Ported & adapted from ~/Projects/xratu/src/engines/opencode/installation.ts
 * (official npm release assets, SHA-512 integrity check before extraction,
 * atomic staging + activation pointer, routed through Xratu NetworkPolicy).
 * Dependency-free pure-Node gzip + ustar tar extraction (works identically on
 * Linux, macOS, and Windows without relying on external `tar` binaries).
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { access, chmod, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
    OPENCODE_RELEASES,
    OPENCODE_VERSION,
    resolveOpenCodeReleaseTarget,
} from '../../packages/engine/src/engines/opencodeReleases';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { proxyFetch } from '../../packages/engine/src/proxyFetch';
import type { OpenCodeInstallState } from '../shared/orchestration-contracts';
import type { ServiceEventPayload } from '../shared/thread-contracts';
import { getActiveNetworkConfig, getMihomoManager, getProxyDispatcherForUrlAsync } from './network-policy';

const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024;
const VERSION_RE = /^2\.\d+\.\d+$/;

function executableName(): string {
    return process.platform === 'win32' ? 'opencode.exe' : 'opencode';
}

/**
 * Minimal, dependency-free ustar / PAX tar entry extractor.
 * Extracts a single matching regular file from an uncompressed tar buffer.
 */
export function extractFileFromTar(tarBuffer: Buffer, matchPath: (entryPath: string) => boolean): Buffer | null {
    let offset = 0;
    let nextLongPath: string | null = null;
    while (offset + 512 <= tarBuffer.length) {
        const header = tarBuffer.subarray(offset, offset + 512);
        offset += 512;
        // Two consecutive zero blocks mark end-of-archive.
        if (header.every((b) => b === 0)) break;

        const nameRaw = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
        const sizeOctal = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
        const typeFlag = String.fromCharCode(header[156] || 48);
        const prefixRaw = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
        const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;
        if (!Number.isFinite(size) || size < 0) {
            throw new Error('Corrupt tar archive entry size');
        }
        const dataEnd = offset + size;
        if (dataEnd > tarBuffer.length) {
            throw new Error('Truncated tar archive entry');
        }
        const data = tarBuffer.subarray(offset, dataEnd);
        const padded = Math.ceil(size / 512) * 512;
        offset += padded;

        // GNU long name ('L')
        if (typeFlag === 'L') {
            nextLongPath = data.toString('utf8').replace(/\0.*$/, '');
            continue;
        }
        // PAX extended header ('x') may contain `path=...`
        if (typeFlag === 'x') {
            const text = data.toString('utf8');
            const m = /\d+ path=([^\n]+)\n/.exec(text);
            if (m?.[1]) nextLongPath = m[1];
            continue;
        }

        const fullPath = (nextLongPath ?? (prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw)).replace(/\\/g, '/').replace(/^\.\//, '');
        nextLongPath = null;

        if ((typeFlag === '0' || typeFlag === '\0') && matchPath(fullPath)) {
            return Buffer.from(data);
        }
    }
    return null;
}

function checkOpenCodeVersion(binary: string, signal?: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
        }
        const child = execFile(
            binary,
            ['--version'],
            {
                timeout: 15_000,
                maxBuffer: 256 * 1024,
                encoding: 'utf8',
                windowsHide: true,
                signal,
            },
            (err, stdout, stderr) => {
                if (err) {
                    reject(err);
                    return;
                }
                const combined = `${stdout ?? ''}\n${stderr ?? ''}`;
                const match = /(?:opencode\s+v?)?(\d+\.\d+\.\d+)/i.exec(combined);
                if (match?.[1]) resolve(match[1]);
                else reject(new Error('OpenCode binary did not report a version'));
            },
        );
        child.on('error', () => undefined);
    });
}

export function managedOpenCodeRoot(dataDir: string): string {
    return path.join(dataDir, 'engines', 'opencode');
}

export async function getManagedOpenCodeBinary(dataDir: string): Promise<string | undefined> {
    const root = managedOpenCodeRoot(dataDir);
    try {
        const version = (await readFile(path.join(root, 'active'), 'utf8')).trim();
        if (!VERSION_RE.test(version)) return undefined;
        const bin = path.join(root, version, executableName());
        await access(bin, fsConstants.F_OK);
        return bin;
    } catch {
        return undefined;
    }
}

export class OpenCodeInstaller {
    private readonly root: string;
    private activeAbort: AbortController | null = null;
    private activePromise: Promise<OpenCodeInstallState> | null = null;
    private state: OpenCodeInstallState = { phase: 'idle', downloadedBytes: 0 };

    constructor(
        private readonly dataDir: string,
        private readonly emitEvent: (event: ServiceEventPayload) => void,
    ) {
        this.root = managedOpenCodeRoot(dataDir);
    }

    getState(): OpenCodeInstallState {
        return { ...this.state };
    }

    private publish(next: OpenCodeInstallState): void {
        this.state = next;
        this.emitEvent({ type: 'opencodeInstallProgress', state: { ...next } });
    }

    cancel(): OpenCodeInstallState {
        if (this.activeAbort) {
            this.activeAbort.abort();
            this.activeAbort = null;
            this.publish({ phase: 'cancelled', downloadedBytes: this.state.downloadedBytes, totalBytes: this.state.totalBytes });
        }
        return this.getState();
    }

    async install(): Promise<OpenCodeInstallState> {
        if (this.activePromise) return this.activePromise;
        if (isOfflineMode()) {
            const errState: OpenCodeInstallState = {
                phase: 'error',
                downloadedBytes: 0,
                error: 'Offline mode is enabled. Disable Offline mode to download OpenCode.',
            };
            this.publish(errState);
            return errState;
        }

        const existing = await getManagedOpenCodeBinary(this.dataDir);
        if (existing) {
            const ver = await checkOpenCodeVersion(existing).catch(() => '');
            if (ver === OPENCODE_VERSION) {
                const readyState: OpenCodeInstallState = {
                    phase: 'ready',
                    downloadedBytes: 0,
                    version: ver,
                    binaryPath: existing,
                };
                this.publish(readyState);
                return readyState;
            }
        }

        const controller = new AbortController();
        this.activeAbort = controller;

        const run = async (): Promise<OpenCodeInstallState> => {
            const staging = path.join(this.root, `.staging-${randomUUID()}`);
            try {
                const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
                const isMusl = process.platform === 'linux' && !report?.header?.glibcVersionRuntime;
                const targetKey = resolveOpenCodeReleaseTarget(process.platform, process.arch, isMusl);
                const release = OPENCODE_RELEASES[targetKey];

                await mkdir(staging, { recursive: true, mode: 0o700 });
                this.publish({ phase: 'downloading', downloadedBytes: 0, version: OPENCODE_VERSION });

                const dispatcher = await getProxyDispatcherForUrlAsync(release.tarball, 'auto', {
                    subsystem: 'downloads',
                    providerScope: 'foreign',
                }).catch(() => undefined);

                const response = await proxyFetch(release.tarball, {
                    signal: controller.signal,
                    ...(dispatcher ? { dispatcher } : {}),
                });
                if (!response.ok || !response.body) {
                    throw new Error(`OpenCode download failed (HTTP ${response.status}).`);
                }

                const totalHeader = Number(response.headers.get('content-length'));
                const totalBytes = Number.isFinite(totalHeader) && totalHeader > 0 ? Math.floor(totalHeader) : undefined;
                const archivePath = path.join(staging, 'release.tgz');
                const digest = createHash('sha512');
                let downloadedBytes = 0;
                let lastEmitAt = 0;

                const handle = await open(archivePath, 'wx', 0o600);
                try {
                    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
                        controller.signal.throwIfAborted();
                        downloadedBytes += chunk.byteLength;
                        if (downloadedBytes > MAX_ARCHIVE_BYTES) {
                            throw new Error('OpenCode release archive exceeds safety size limit.');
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
                                version: OPENCODE_VERSION,
                            });
                        }
                    }
                } finally {
                    await handle.close();
                }

                this.publish({
                    phase: 'verifying',
                    downloadedBytes,
                    ...(totalBytes ? { totalBytes } : {}),
                    version: OPENCODE_VERSION,
                });

                const expectedDigest = Buffer.from(release.integrity.slice('sha512-'.length), 'base64');
                const actualDigest = digest.digest();
                if (expectedDigest.length !== actualDigest.length || !timingSafeEqual(expectedDigest, actualDigest)) {
                    throw new Error('OpenCode release SHA-512 integrity check failed.');
                }

                this.publish({
                    phase: 'extracting',
                    downloadedBytes,
                    ...(totalBytes ? { totalBytes } : {}),
                    version: OPENCODE_VERSION,
                });

                const gzipped = await readFile(archivePath);
                const tarBuf = gunzipSync(gzipped);
                const execName = executableName();
                const expectedTarPath = `package/bin/${execName}`;
                const binaryBytes = extractFileFromTar(tarBuf, (entryPath) => entryPath === expectedTarPath);
                if (!binaryBytes || binaryBytes.length === 0) {
                    throw new Error(`OpenCode executable (${expectedTarPath}) not found inside archive.`);
                }

                controller.signal.throwIfAborted();
                const stagedBin = path.join(staging, execName);
                await writeFile(stagedBin, binaryBytes, { mode: 0o755 });
                if (process.platform !== 'win32') {
                    await chmod(stagedBin, 0o755);
                }

                const verifiedVer = await checkOpenCodeVersion(stagedBin, controller.signal);
                if (verifiedVer !== OPENCODE_VERSION) {
                    throw new Error(`Downloaded OpenCode version mismatch (expected ${OPENCODE_VERSION}, got ${verifiedVer}).`);
                }

                const destDir = path.join(this.root, OPENCODE_VERSION);
                await mkdir(destDir, { recursive: true, mode: 0o755 });
                const finalBin = path.join(destDir, execName);
                const existingVer = await checkOpenCodeVersion(finalBin, controller.signal).catch(() => '');
                if (existingVer !== OPENCODE_VERSION) {
                    await rename(stagedBin, finalBin);
                }
                const pointerTmp = path.join(this.root, `.active-${randomUUID()}`);
                await writeFile(pointerTmp, OPENCODE_VERSION, { encoding: 'utf8', flag: 'wx' });
                await rename(pointerTmp, path.join(this.root, 'active'));

                const readyState: OpenCodeInstallState = {
                    phase: 'ready',
                    downloadedBytes,
                    ...(totalBytes ? { totalBytes } : {}),
                    version: OPENCODE_VERSION,
                    binaryPath: finalBin,
                };
                this.publish(readyState);
                return readyState;
            } catch (err) {
                if (controller.signal.aborted) {
                    const cancelled: OpenCodeInstallState = {
                        phase: 'cancelled',
                        downloadedBytes: this.state.downloadedBytes,
                        ...(this.state.totalBytes ? { totalBytes: this.state.totalBytes } : {}),
                    };
                    this.publish(cancelled);
                    return cancelled;
                }
                const formatInstallError = (raw: unknown): string => {
                    const parts: string[] = [];
                    let cur: unknown = raw;
                    const seen = new Set<unknown>();
                    while (cur && !seen.has(cur) && parts.length < 3) {
                        seen.add(cur);
                        if (cur instanceof Error) {
                            const code = (cur as Error & { code?: unknown }).code;
                            const codeText = typeof code === 'string' && code ? `[${code}] ` : '';
                            const msg = cur.message?.trim();
                            if (msg && !parts.some((p) => p.includes(msg))) parts.push(`${codeText}${msg}`);
                            cur = (cur as Error & { cause?: unknown }).cause;
                        } else {
                            const str = String(cur).trim();
                            if (str && !parts.includes(str)) parts.push(str);
                            break;
                        }
                    }
                    const base = parts.join(': ') || 'OpenCode download failed.';
                    if (getActiveNetworkConfig().proxyMode === 'builtin') {
                        const mihomo = getMihomoManager();
                        const st = mihomo?.getStatus();
                        const enabled = (st?.nodes ?? []).filter((n) => n.enabled);
                        const alive = enabled.filter((n) => typeof n.latencyMs === 'number' && n.latencyMs > 0).length;
                        const tested = enabled.filter((n) => n.testedAt !== null).length;
                        if (enabled.length > 0 && tested > 0 && alive === 0) {
                            return `${base} (Built-in proxy has 0/${enabled.length} reachable nodes. Check your subscription or switch proxy mode.)`.slice(0, 500);
                        }
                    }
                    return base.slice(0, 500);
                };
                const errState: OpenCodeInstallState = {
                    phase: 'error',
                    downloadedBytes: this.state.downloadedBytes,
                    ...(this.state.totalBytes ? { totalBytes: this.state.totalBytes } : {}),
                    error: formatInstallError(err),
                };
                this.publish(errState);
                return errState;
            } finally {
                await rm(staging, { recursive: true, force: true }).catch(() => undefined);
                if (this.activeAbort === controller) this.activeAbort = null;
            }
        };

        this.activePromise = run().finally(() => {
            this.activePromise = null;
        });
        return this.activePromise;
    }
}
