/**
 * Built-in Managed Mihomo Sidecar, Keyring-Sealed Subscription Vault,
 * Zero-Reload Multiplexing Controller, and Smart Exit-IP Hunter Orchestrator.
 *
 * Security & Reliability guarantees:
 *  - Binds strictly to 127.0.0.1 on ephemeral OS-assigned ports.
 *  - Random per-boot controller secret & xratu-mux password (never persisted).
 *  - Raw subscription URLs, inline configs, and node credentials are encrypted
 *    with AES-256-GCM using a master key sealed in the OS keyring (falling back
 *    to memory-only when no keyring is available; plaintext secrets never touch disk).
 *  - Orphan cleanup via `captureIdentity` + `processIdentityStatus` + `killTree`.
 *  - Active-stream-safe reload deferral (`pendingReload`) so running SSE turns
 *    or downloads are never severed mid-flight.
 */

import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import * as net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { Agent, fetch as undiciFetch, ProxyAgent } from 'undici';
import { isOpenCodeHost, type ApiStyle } from '../../packages/engine/src/local/apiStyle';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { abortable } from '../../packages/engine/src/oauth/refreshLock';
import {
    buildMuxProxyUrl,
    generateMihomoConfig,
    muxUserForNode,
    type FragmentMode,
} from '../../packages/engine/src/network/mihomoConfig';
import {
    discoverExternalClientSubscriptions,
    type DiscoverClientOptions,
    type DiscoveredClientProfile,
} from '../../packages/engine/src/network/clientImporter';
import {
    computeInterfaceSnapshotSignature,
    detectPhysicalUplink,
    type PhysicalUplinkInfo,
} from '../../packages/engine/src/network/uplinkInterface';
import { isHttpProxy, resolveProxyUrl } from '../../packages/engine/src/network/proxy';
import {
    buildOpenCodeProbeRequest,
    classifyGeoBlockRotatableError,
    classifyOpenCodeProbeResponse,
    isLikelyInfoBannerNode,
    normalizeOpenCodeModelSlug,
    openCodeReputationKey,
    OPEN_CODE_CLEAN_TTL_MS,
    ProxyReputationStore,
    runSmartNodeHunt,
    type HuntOutcome,
    type HuntProgress,
    type HuntReason,
    type NodeReputation,
    type OpenCodeNodeStatus,
    type ProxyProbeResult,
} from '../../packages/engine/src/network/smartHunter';
import {
    maskSubscriptionSource,
    parseSubscriptionPayload,
    parseSubscriptionUserinfo,
    type NormalizedProxyNode,
} from '../../packages/engine/src/network/subscriptionParser';
import { proxyFetch } from '../../packages/engine/src/proxyFetch';
import { assertPublicWebUrl } from '../../packages/engine/src/web/desktopWeb';
import {
    captureIdentityAsync,
    processIdentityStatus,
    type ProcessIdentity,
} from '../../packages/engine/src/tooling/processIdentity';
import { killTree } from '../../packages/engine/src/tooling/processTree';
import {
    defaultBuiltinProxyConfig,
    normalizeBuiltinProxyConfig,
    type BuiltInProxyStatus,
    type ExternalProxyImportItem,
    type NetworkConfig,
    type ProxyHuntActivity,
    type ProxyNodeView,
    type ProxyProviderScope,
    type ProxyRouteSpec,
    type ProxySubsystem,
    type ProxySubscriptionView,
    type ResolvedBuiltinProxyConfig,
} from '../shared/network';
import type { ServiceEventPayload } from '../shared/thread-contracts';

const execFileAsync = promisify(execFile);
const PROXY_SECRET_OWNER_ID = '00000000-0000-4000-8000-000000000002';
const PROXY_MASTER_KEY_ENDPOINT = 'https://proxy-secret.xratu.local/master-key';
const OPENCODE_DIRECT_CANDIDATE = {
    id: 'DIRECT',
    name: 'Direct',
    server: '__direct__',
    enabled: true,
} as const;

export interface ProxyKeyringAdapter {
    seal(ownerId: string, endpoint: string, key: string): Promise<string | undefined>;
    unseal(ownerId: string, endpoint: string, sealed: string): Promise<string | undefined>;
}

export interface MihomoMockEndpoints {
    controllerUrl: string;
    controllerSecret: string;
    muxPort: number;
    muxPassword: string;
    browserPort: number;
    terminalPort: number;
    version?: string;
}

export interface MihomoManagerOptions {
    dataDir: string;
    emitEvent: (event: ServiceEventPayload) => void;
    keyring?: ProxyKeyringAdapter;
    getNetworkConfig: () => NetworkConfig;
    saveBuiltinConfig: (next: ResolvedBuiltinProxyConfig) => Promise<void>;
    getSystemProxy: () => Promise<string | null>;
    hasActiveStreams?: () => boolean;
    /** Desktop starts its configured core; API-only hosts start it on demand. */
    autoStart?: boolean;
    /** Optional real OpenCode CLI probe (tests OpenCode's native runtime/quota bucket through `proxyUrl`). */
    probeOpenCodeCli?: (opts: {
        model: string;
        proxyUrl: string;
        signal: AbortSignal;
    }) => Promise<ProxyProbeResult>;
    mockEndpoints?: MihomoMockEndpoints;
}

interface StoredSubscriptionSecret {
    id: string;
    name: string;
    sourceType: 'url' | 'inline';
    rawSource: string;
    maskedSource: string;
    enabled: boolean;
    fetchRoute: 'auto' | 'direct' | 'proxy';
    lastUpdatedAt: number;
    lastError?: string | null;
    uploadBytes?: number;
    downloadBytes?: number;
    totalBytes?: number;
    expireAt?: number;
    nodes: NormalizedProxyNode[];
    nodeAliases?: Record<string, string>;
}

interface VaultPayload {
    version: 1;
    subscriptions: StoredSubscriptionSecret[];
}

interface EncryptedVaultFile {
    version: 1;
    iv: string;
    tag: string;
    data: string;
}

interface RuntimeProcessRecord {
    identity: ProcessIdentity;
    startedAt: number;
}

interface BinaryManifest {
    version?: string;
    sha256?: string;
    binary?: string;
}

function maskServerHost(server: string): string {
    const clean = server.trim();
    if (!clean) return '•••';
    if (net.isIPv4(clean)) {
        const parts = clean.split('.');
        return `${parts[0]}.${parts[1]}.•.•`;
    }
    if (net.isIPv6(clean)) {
        return `${clean.slice(0, 8)}•••`;
    }
    const labels = clean.split('.');
    if (labels.length >= 2) {
        const tail = labels.slice(-2).join('.');
        return labels.length > 2 ? `•.${tail}` : tail;
    }
    return clean.length > 6 ? `${clean.slice(0, 3)}•••` : '•••';
}

function allocateLoopbackPort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            srv.close((err) => {
                if (err || !port) reject(err ?? new Error('Failed to allocate loopback port'));
                else resolve(port);
            });
        });
    });
}

async function fileExistsReadable(targetPath: string): Promise<boolean> {
    try {
        await access(targetPath, fsConstants.F_OK);
        return true;
    } catch {
        return false;
    }
}

async function sha256File(targetPath: string): Promise<string> {
    const bytes = await readFile(targetPath);
    return createHash('sha256').update(bytes).digest('hex');
}

function defaultBinaryName(): string {
    return process.platform === 'win32' ? 'mihomo.exe' : 'mihomo';
}

function platformArchFolder(): string {
    return `${process.platform}-${process.arch}`;
}

export async function resolveMihomoBinary(customPath?: string): Promise<{ path: string; bundled: boolean } | null> {
    const custom = (customPath ?? '').trim();
    if (custom) {
        if (await fileExistsReadable(custom)) {
            return { path: custom, bundled: false };
        }
        return null;
    }

    const binName = defaultBinaryName();
    const candidates: Array<{ file: string; bundled: boolean }> = [];

    // 1. Packaged Electron app resourcesPath
    const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (resPath) {
        candidates.push({ file: path.join(resPath, 'bin', binName), bundled: true });
        candidates.push({ file: path.join(resPath, 'bin', platformArchFolder(), binName), bundled: true });
    }

    // 2. Development repo resources (relative to dist/ or source tree)
    const devBases = [
        path.resolve(__dirname, '..', 'resources', 'bin', platformArchFolder(), binName),
        path.resolve(__dirname, '..', '..', 'resources', 'bin', platformArchFolder(), binName),
        path.resolve(__dirname, '..', '..', 'desktop', 'resources', 'bin', platformArchFolder(), binName),
        path.resolve(process.cwd(), 'desktop', 'resources', 'bin', platformArchFolder(), binName),
    ];
    for (const file of devBases) {
        candidates.push({ file, bundled: true });
    }

    for (const candidate of candidates) {
        if (await fileExistsReadable(candidate.file)) {
            // Verify optional SHA-256 manifest next to bundled binary
            const manifestPath = path.join(path.dirname(candidate.file), 'manifest.json');
            if (candidate.bundled && await fileExistsReadable(manifestPath)) {
                try {
                    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as BinaryManifest;
                    if (manifest.sha256 && /^[a-f0-9]{64}$/i.test(manifest.sha256)) {
                        const actual = await sha256File(candidate.file);
                        if (actual.toLowerCase() !== manifest.sha256.toLowerCase()) {
                            throw new Error('Bundled proxy engine checksum mismatch');
                        }
                    }
                } catch (err) {
                    if (err instanceof Error && err.message.includes('checksum mismatch')) throw err;
                }
            }
            if (process.platform !== 'win32') {
                await chmod(candidate.file, 0o755).catch(() => undefined);
            }
            return { path: candidate.file, bundled: candidate.bundled };
        }
    }

    // 3. Fallback to PATH lookup (`mihomo`)
    try {
        const finder = process.platform === 'win32' ? 'where' : 'which';
        const { stdout } = await execFileAsync(finder, [binName], { timeout: 2_500, windowsHide: true, encoding: 'utf8' });
        const found = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
        if (found && await fileExistsReadable(found)) {
            return { path: found, bundled: false };
        }
    } catch {
        // Not on PATH.
    }

    return null;
}

function parseMockEndpointsFromEnv(): MihomoMockEndpoints | undefined {
    const raw = process.env.XRATU_MIHOMO_MOCK_JSON;
    if (!raw) return undefined;
    try {
        const parsed = JSON.parse(raw) as Partial<MihomoMockEndpoints>;
        if (
            typeof parsed.controllerUrl === 'string'
            && typeof parsed.controllerSecret === 'string'
            && typeof parsed.muxPort === 'number'
            && typeof parsed.muxPassword === 'string'
            && typeof parsed.browserPort === 'number'
            && typeof parsed.terminalPort === 'number'
        ) {
            return {
                controllerUrl: parsed.controllerUrl,
                controllerSecret: parsed.controllerSecret,
                muxPort: parsed.muxPort,
                muxPassword: parsed.muxPassword,
                browserPort: parsed.browserPort,
                terminalPort: parsed.terminalPort,
                version: typeof parsed.version === 'string' ? parsed.version : 'mock-1.19',
            };
        }
    } catch {
        // Ignore malformed env mock JSON.
    }
    return undefined;
}

export class MihomoManager {
    private readonly proxyDir: string;
    private readonly keyFile: string;
    private readonly vaultFile: string;
    private readonly reputationFile: string;
    private readonly runtimeFile: string;
    private readonly configFile: string;

    private readonly reputation = new ProxyReputationStore();
    private subscriptions: StoredSubscriptionSecret[] = [];
    private masterKey: Buffer | null = null;
    private vaultMemoryOnly = false;
    private vaultState: NonNullable<BuiltInProxyStatus['vaultState']> = 'empty';
    private initialized = false;
    private initPromise: Promise<void> | null = null;
    private startPromise: Promise<boolean> | null = null;
    private lastCustomBinaryPath = '';

    private coreState: BuiltInProxyStatus['coreState'] = 'stopped';
    private coreVersion: string | null = null;
    private corePath: string | null = null;
    private coreError: string | null = null;
    private pendingReload = false;

    private child: ChildProcess | null = null;
    private ctrlPort: number | null = null;
    private ctrlBaseUrl: string | null = null;
    private ctrlSecret = '';
    private muxPort: number | null = null;
    private muxPassword = '';
    private browserPort: number | null = null;
    private terminalPort: number | null = null;
    private lastAppliedFingerprint = '';
    private systemProxyDetected: string | null = null;

    private activeNodeId: string | null = null;
    private opencodeNodeId: string | null = null;
    private huntActivity: ProxyHuntActivity | null = null;
    private huntClearTimer: NodeJS.Timeout | undefined;
    private autoUpdateTimer: NodeJS.Timeout | undefined;
    private uplinkWatchTimer: NodeJS.Timeout | undefined;
    private activeHunt: Promise<HuntOutcome> | null = null;
    private activeHuntReason: HuntReason | null = null;
    private activeHuntTarget: 'opencode' | 'geo' | 'general' | null = null;
    private routeRevision = 0;
    private openCodeHuntAbort?: AbortController;

    private cancelOpenCodeHunt(): void {
        this.routeRevision++;
        this.openCodeHuntAbort?.abort();
        if (this.huntActivity?.target === 'opencode') this.setHuntActivity(null);
    }

    private stopping = false;
    private mockEndpoints?: MihomoMockEndpoints;
    private readonly controllerAgent = new Agent();
    private uplinkInfo: PhysicalUplinkInfo | null = null;
    private stagedExternalImport: {
        token: string;
        createdAt: number;
        items: DiscoveredClientProfile[];
    } | null = null;

    constructor(private readonly opts: MihomoManagerOptions) {
        this.proxyDir = path.join(opts.dataDir, 'proxy');
        this.keyFile = path.join(this.proxyDir, 'vault-key.json');
        this.vaultFile = path.join(this.proxyDir, 'subscriptions.enc');
        this.reputationFile = path.join(this.proxyDir, 'reputation.json');
        this.runtimeFile = path.join(this.proxyDir, 'runtime.json');
        this.configFile = path.join(this.proxyDir, 'runtime-config.yaml');
        this.mockEndpoints = opts.mockEndpoints ?? parseMockEndpointsFromEnv();
    }

    async initialize(): Promise<void> {
        if (this.initialized) return;
        if (this.initPromise) return this.initPromise;
        this.initPromise = this.doInitialize();
        try {
            await this.initPromise;
            this.initialized = true;
        } finally {
            this.initPromise = null;
        }
    }

    private async doInitialize(): Promise<void> {
        await mkdir(this.proxyDir, { recursive: true, mode: 0o700 });
        await this.cleanupOrphanedCore();
        await this.loadVault();
        await this.loadReputation();

        const cfg = this.builtinConfig();
        this.activeNodeId = cfg.activeNodeId;
        this.systemProxyDetected = await this.opts.getSystemProxy().catch(() => null);
        await this.refreshUplinkInfo();

        if (this.opts.autoStart !== false && !['locked', 'error'].includes(this.vaultState)
            && this.opts.getNetworkConfig().proxyMode === 'builtin' && !this.opts.getNetworkConfig().offline) {
            await this.ensureCoreRunningInternal().catch(() => undefined);
        }
        this.scheduleAutoRefresh();
        this.emitStatus();
    }

    private builtinConfig(): ResolvedBuiltinProxyConfig {
        return normalizeBuiltinProxyConfig(this.opts.getNetworkConfig().builtin);
    }

    private async cleanupOrphanedCore(): Promise<void> {
        try {
            const raw = JSON.parse(await readFile(this.runtimeFile, 'utf8')) as Partial<RuntimeProcessRecord>;
            if (raw?.identity && processIdentityStatus(raw.identity) === 'same') {
                await killTree(raw.identity.pid).catch(() => undefined);
            }
        } catch {
            // No prior runtime record.
        }
        await rm(this.runtimeFile, { force: true }).catch(() => undefined);
        await rm(this.configFile, { force: true }).catch(() => undefined);
    }

    // ── Keyring-Sealed AES-256-GCM Vault ──────────────────────────────────────

    private async ensureMasterKey(createIfMissing: boolean): Promise<Buffer | null> {
        if (this.masterKey) return this.masterKey;
        if (this.opts.keyring) {
            try {
                const raw = JSON.parse(await readFile(this.keyFile, 'utf8')) as { sealed?: string };
                if (typeof raw.sealed === 'string' && raw.sealed.length > 0) {
                    const unsealed = await this.opts.keyring.unseal(
                        PROXY_SECRET_OWNER_ID,
                        PROXY_MASTER_KEY_ENDPOINT,
                        raw.sealed,
                    );
                    if (unsealed && /^[a-f0-9]{64}$/i.test(unsealed)) {
                        this.masterKey = Buffer.from(unsealed, 'hex');
                        this.vaultMemoryOnly = false;
                        return this.masterKey;
                    }
                }
            } catch {
                // Key file missing or unreadable.
            }
            if (!createIfMissing) return null;
            const fresh = randomBytes(32);
            const sealed = await this.opts.keyring.seal(
                PROXY_SECRET_OWNER_ID,
                PROXY_MASTER_KEY_ENDPOINT,
                fresh.toString('hex'),
            ).catch(() => undefined);
            if (sealed) {
                await mkdir(this.proxyDir, { recursive: true, mode: 0o700 });
                const tmp = `${this.keyFile}.${randomUUID()}.tmp`;
                await writeFile(tmp, JSON.stringify({ sealed }), { encoding: 'utf8', mode: 0o600 });
                await rename(tmp, this.keyFile);
                this.masterKey = fresh;
                this.vaultMemoryOnly = false;
                return this.masterKey;
            }
        }
        // Keyring unavailable: stay memory-only (masterKey null prevents writing plaintext to disk).
        this.vaultMemoryOnly = true;
        return null;
    }

    private unlocking?: Promise<void>;

    // A login-time gateway may precede the keyring. Retry only on demand and
    // share one unseal across callers. Never mint a replacement vault key.
    async retryLockedVault(): Promise<void> {
        await this.initialize();
        if (this.vaultState !== 'locked' || !this.opts.keyring) return;
        this.unlocking ??= this.loadVault().then(async () => {
            if (this.vaultState === 'unlocked') {
                this.coreError = null;
                if (this.isRunning()) {
                    await this.syncConfigIfNeeded(false);
                } else if (this.opts.autoStart !== false
                    && this.opts.getNetworkConfig().proxyMode === 'builtin'
                    && !this.opts.getNetworkConfig().offline) {
                    await this.ensureCoreRunning().catch(() => undefined);
                }
                this.scheduleAutoRefresh();
                this.emitStatus();
            }
        }).finally(() => { this.unlocking = undefined; });
        await this.unlocking;
    }

    private async loadVault(): Promise<void> {
        let raw: string;
        try { raw = await readFile(this.vaultFile, 'utf8'); }
        catch (error) {
            this.vaultState = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'empty' : 'error';
            return;
        }
        const key = await this.ensureMasterKey(false);
        if (!key) {
            this.vaultState = 'locked';
            this.vaultMemoryOnly = true;
            return;
        }
        try {
            const enc = JSON.parse(raw) as Partial<EncryptedVaultFile>;
            if (enc.version !== 1 || !enc.iv || !enc.tag || !enc.data) throw new Error('Invalid proxy vault');
            const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(enc.iv, 'base64'));
            decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
            const plain = Buffer.concat([
                decipher.update(Buffer.from(enc.data, 'base64')),
                decipher.final(),
            ]).toString('utf8');
            const payload = JSON.parse(plain) as Partial<VaultPayload>;
            if (payload.version === 1 && Array.isArray(payload.subscriptions)) {
                const loaded: StoredSubscriptionSecret[] = [];
                const ordered = [...payload.subscriptions].sort((a, b) => Number(!!b.nodeAliases) - Number(!!a.nodeAliases) || Number(b.enabled) - Number(a.enabled));
                for (const sub of ordered) {
                    if (!sub || typeof sub.id !== 'string' || typeof sub.enabled !== 'boolean' || !Array.isArray(sub.nodes)
                        || sub.nodes.some(node => !node || typeof node.id !== 'string' || !node.mihomo)) throw new Error('Invalid proxy profile');
                    const originals = new Map(Object.entries(sub.nodeAliases ?? {}).map(([original, alias]) => [alias, original]));
                    this.assignProfileNodes(sub, sub.nodes.map(node => ({ ...node, id: originals.get(node.id) ?? node.id })), loaded);
                    loaded.push(sub);
                }
                this.subscriptions = payload.subscriptions.map(sub => loaded.find(entry => entry.id === sub.id)!);
                this.vaultState = 'unlocked';
            } else throw new Error('Invalid proxy vault');
        } catch {
            this.vaultState = 'error';
        }
    }

    private assertVaultWritable(): void {
        if (this.vaultState === 'locked' || this.vaultState === 'error') {
            throw new Error('Saved proxy subscriptions could not be unlocked. Retry when the OS keyring is available; the existing vault has been preserved.');
        }
    }

    private async saveVault(): Promise<void> {
        this.assertVaultWritable();
        const key = await this.ensureMasterKey(true);
        if (!key) { this.vaultState = 'memory'; return; }
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, iv);
        const payload: VaultPayload = { version: 1, subscriptions: this.subscriptions };
        const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
        const fileObj: EncryptedVaultFile = {
            version: 1,
            iv: iv.toString('base64'),
            tag: cipher.getAuthTag().toString('base64'),
            data: encrypted.toString('base64'),
        };
        await mkdir(this.proxyDir, { recursive: true, mode: 0o700 });
        const tmp = `${this.vaultFile}.${randomUUID()}.tmp`;
        await writeFile(tmp, JSON.stringify(fileObj), { encoding: 'utf8', mode: 0o600 });
        await rename(tmp, this.vaultFile);
        this.vaultState = 'unlocked';
    }

    private async loadReputation(): Promise<void> {
        try {
            const raw = JSON.parse(await readFile(this.reputationFile, 'utf8')) as { version?: number; entries?: NodeReputation[] } | NodeReputation[];
            const legacy = Array.isArray(raw) ? raw : raw?.version === 2 ? raw.entries : undefined;
            if (Array.isArray(legacy)) {
                // Older caches mixed CLI and anonymous Zen verdicts and propagated sibling cooldowns.
                this.reputation.load(legacy.filter((entry) => entry?.nodeId).map((entry) => ({
                    nodeId: entry.nodeId,
                    serverHost: entry.serverHost,
                    latencyMs: entry.latencyMs,
                    alive: entry.opencodeStatus === 'dead' && entry.latencyMs !== null ? null : entry.alive,
                    geoBlockedHosts: entry.geoBlockedHosts,
                    geoCooldownUntil: entry.geoCooldownUntil,
                    lastTestedAt: entry.lastTestedAt,
                    opencodeStatus: 'unknown',
                })));
            } else if (!Array.isArray(raw) && raw?.version === 3 && Array.isArray(raw.entries)) {
                this.reputation.load(raw.entries);
            }
        } catch {
            // Fresh reputation cache.
        }
    }

    private reputationSaveQueue: Promise<void> = Promise.resolve();

    private saveReputation(): Promise<void> {
        const write = async () => {
            try {
                await mkdir(this.proxyDir, { recursive: true, mode: 0o700 });
                const tmp = `${this.reputationFile}.${randomUUID()}.tmp`;
                await writeFile(tmp, JSON.stringify({ version: 3, entries: this.reputation.export() }), { encoding: 'utf8', mode: 0o600 });
                await rename(tmp, this.reputationFile);
            } catch {
                // Non-fatal persistence failure.
            }
        };
        const next = this.reputationSaveQueue.then(write, write);
        this.reputationSaveQueue = next;
        return next;
    }

    // ── Node Enumeration & Helpers ────────────────────────────────────────────

    // Parser IDs are local to one payload. Preserve existing pins and only
    // disambiguate collisions, including with temporarily disabled profiles.
    private assignProfileNodes(sub: StoredSubscriptionSecret, nodes: NormalizedProxyNode[], pool = this.subscriptions): void {
        const used = new Set(pool.filter(other => other !== sub).flatMap(other => [...other.nodes.map(n => n.id), ...Object.values(other.nodeAliases ?? {})]));
        const aliases: Record<string, string> = { ...sub.nodeAliases };
        sub.nodes = nodes.map(node => {
            const original = node.id;
            let id = sub.nodeAliases?.[original] ?? original;
            if (used.has(id)) {
                id = 'xr-n-' + createHash('sha256').update(sub.id + ':' + original).digest('hex').slice(0, 20);
            }
            used.add(id);
            if (id === original) return node;
            aliases[original] = id;
            return { ...node, id, mihomo: { ...node.mihomo, name: id } };
        });
        sub.nodeAliases = aliases;
    }

    allNodes(): Array<NormalizedProxyNode & { subscriptionId: string; enabled: boolean }> {
        const disabledIds = new Set(this.builtinConfig().disabledNodeIds);
        const out: Array<NormalizedProxyNode & { subscriptionId: string; enabled: boolean }> = [];
        const seen = new Set<string>();
        for (const sub of this.subscriptions) {
            if (!sub.enabled) continue;
            for (const node of sub.nodes) {
                if (seen.has(node.id)) continue;
                seen.add(node.id);
                out.push({
                    ...node,
                    subscriptionId: sub.id,
                    enabled: !disabledIds.has(node.id),
                });
            }
        }
        return out;
    }

    getNodeById(nodeId: string | null | undefined): (NormalizedProxyNode & { subscriptionId: string; enabled: boolean }) | undefined {
        if (!nodeId) return undefined;
        return this.allNodes().find((n) => n.id === nodeId);
    }

    isRunning(): boolean {
        return this.coreState === 'running' && this.muxPort !== null && Boolean(this.ctrlBaseUrl);
    }

    /** True when built-in Mihomo is bound to a physical uplink NIC to bypass an active OS VPN/TUN. */
    isBypassingVpnTunnel(): boolean {
        return !this.mockEndpoints
            && this.isRunning()
            && Boolean(this.uplinkInfo?.hasVpnTunnel && this.uplinkInfo.interfaceName);
    }

    private effectiveBindInterface(): string | null {
        if (this.mockEndpoints) return null;
        if (this.uplinkInfo?.hasVpnTunnel && this.uplinkInfo.interfaceName) {
            return this.uplinkInfo.interfaceName;
        }
        return null;
    }

    private async refreshUplinkInfo(): Promise<boolean> {
        if (this.mockEndpoints) return false;
        const prevIface = this.effectiveBindInterface();
        const prevHasVpn = Boolean(this.uplinkInfo?.hasVpnTunnel);
        const next = await detectPhysicalUplink().catch(() => null);
        if (!next) return false;
        this.uplinkInfo = next;
        return this.effectiveBindInterface() !== prevIface || Boolean(next.hasVpnTunnel) !== prevHasVpn;
    }

    private startUplinkWatcher(): void {
        clearInterval(this.uplinkWatchTimer);
        this.uplinkWatchTimer = undefined;
        if (this.mockEndpoints) return;
        this.uplinkWatchTimer = setInterval(() => {
            if (this.stopping || !this.isRunning()) return;
            const currentSig = computeInterfaceSnapshotSignature();
            if (this.uplinkInfo && currentSig === this.uplinkInfo.signature) return;
            void this.refreshUplinkInfo().then((changed) => {
                if (changed && this.isRunning()) {
                    void this.syncConfigIfNeeded(false).catch(() => undefined);
                } else {
                    this.emitStatus();
                }
            });
        }, 5_000);
        this.uplinkWatchTimer.unref?.();
    }

    private stopUplinkWatcher(): void {
        clearInterval(this.uplinkWatchTimer);
        this.uplinkWatchTimer = undefined;
    }

    private sanitizedSidecarEnv(): NodeJS.ProcessEnv {
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const key of Object.keys(env)) {
            if (/^(?:http|https|all|no)_proxy$/i.test(key)) {
                delete env[key];
            }
        }
        return env;
    }

    private probeLoopbackPortOpen(port: number, timeoutMs = 400): Promise<boolean> {
        return new Promise((resolve) => {
            const sock = net.connect({ host: '127.0.0.1', port });
            let settled = false;
            const done = (ok: boolean) => {
                if (settled) return;
                settled = true;
                sock.destroy();
                resolve(ok);
            };
            sock.setTimeout(timeoutMs, () => done(false));
            sock.once('connect', () => done(true));
            sock.once('error', () => done(false));
        });
    }

    getPorts(): { mux: number | null; browser: number | null; terminal: number | null } {
        return { mux: this.muxPort, browser: this.browserPort, terminal: this.terminalPort };
    }

    getMuxProxyUrl(username: string): string | null {
        if (!this.isRunning() || this.muxPort === null) return null;
        return buildMuxProxyUrl(this.muxPort, username, this.muxPassword);
    }

    getTerminalPortUrl(): string | null {
        if (!this.isRunning() || this.terminalPort === null) return null;
        return `http://127.0.0.1:${this.terminalPort}`;
    }

    getBrowserPort(): number | null {
        return this.isRunning() ? this.browserPort : null;
    }

    getActiveOpenCodeNode(): { id: string; name: string } | null {
        if (this.opencodeNodeId === 'DIRECT') {
            return { id: 'DIRECT', name: 'Direct' };
        }
        const enabledNodes = this.allNodes().filter((n) => n.enabled);
        // Report the selected slot even when a separate latency check timed out.
        const preferredId = enabledNodes.find(n => n.id === this.opencodeNodeId)?.id
            ?? this.pickPreferredNode(enabledNodes, this.activeNodeId);
        const target = (preferredId ? this.getNodeById(preferredId) : null)
            ?? this.getNodeById(this.opencodeNodeId)
            ?? this.getNodeById(this.activeNodeId)
            ?? enabledNodes[0];
        return target ? { id: target.id, name: target.name } : { id: 'DIRECT', name: 'Direct' };
    }

    getOpenCodeNodeState(
        nodeId: string,
        model?: string | null,
    ): { status: OpenCodeNodeStatus; alive: boolean | null; cooldownUntil?: number; isBanner: boolean } {
        const st = this.reputation.getOpenCodeModelStatus(nodeId, model);
        if (nodeId === 'DIRECT') {
            return { status: st.status, alive: true, ...(st.cooldownUntil ? { cooldownUntil: st.cooldownUntil } : {}), isBanner: false };
        }
        const node = this.getNodeById(nodeId);
        const rep = this.reputation.get(nodeId, node?.server ?? '');
        return {
            status: st.status,
            alive: rep.alive,
            ...(st.cooldownUntil ? { cooldownUntil: st.cooldownUntil } : {}),
            isBanner: node ? isLikelyInfoBannerNode(node.name, node.server, node.port) : false,
        };
    }

    /** Pick the best enabled node, avoiding dead (`alive === false`) and subscription info-banner nodes. */
    private pickPreferredNode(
        enabledNodes: ReadonlyArray<NormalizedProxyNode & { subscriptionId: string; enabled: boolean }>,
        preferredId?: string | null,
    ): string | null {
        if (enabledNodes.length === 0) return null;
        if (preferredId) {
            const existing = enabledNodes.find((n) => n.id === preferredId);
            if (existing) {
                const rep = this.reputation.get(existing.id, existing.server);
                const isBanner = isLikelyInfoBannerNode(existing.name, existing.server, existing.port);
                if (rep.alive !== false && !isBanner) {
                    return existing.id;
                }
            }
        }
        const scored = [...enabledNodes].sort((a, b) => {
            const score = (n: NormalizedProxyNode) => {
                const rep = this.reputation.get(n.id, n.server);
                const st = rep.opencodeStatus;
                const ocTier = st === 'clean' ? 0 : st === 'unknown' ? 1 : 2;
                const deadPen = rep.alive === false ? 500_000 : 0;
                const bannerPen = isLikelyInfoBannerNode(n.name, n.server, n.port) ? 250_000 : 0;
                const aliveBonus = rep.alive === true ? -50_000 : 0;
                const lat = rep.latencyMs ?? 99_999;
                return ocTier * 1_000_000 + deadPen + bannerPen + aliveBonus + lat;
            };
            return score(a) - score(b);
        });
        return scored[0]?.id ?? null;
    }

    describeRoute(route: ProxyRouteSpec): string | undefined {
        if (route === 'direct') return 'Direct';
        if (route === 'fastest') return 'Fastest';
        if (route === 'opencode-smart') {
            const oc = this.getActiveOpenCodeNode();
            return oc ? oc.name : 'OpenCode Smart';
        }
        if (route.startsWith('node:')) {
            const node = this.getNodeById(route.slice(5));
            return node?.name ?? route.slice(5);
        }
        const active = this.getNodeById(this.activeNodeId) ?? this.allNodes().find((n) => n.enabled);
        return active?.name;
    }

    // ── Mihomo Core Lifecycle & Zero-Reload Config Sync ───────────────────────

    private computeConfigFingerprint(cfg: ResolvedBuiltinProxyConfig, nodes: readonly NormalizedProxyNode[]): string {
        const bindInterface = this.effectiveBindInterface();
        return createHash('sha256')
            .update(JSON.stringify({
                iranDirectBypass: cfg.iranDirectBypass,
                fragmentMode: cfg.fragmentMode,
                disabledNodeIds: cfg.disabledNodeIds,
                noProxy: this.opts.getNetworkConfig().noProxy,
                interfaceName: bindInterface,
                extraDns: bindInterface ? (this.uplinkInfo?.safeOsDnsServers ?? []) : [],
                nodes: nodes.map((n) => n.mihomo),
            }))
            .digest('hex');
    }

    private buildYamlForCurrentState(cfg: ResolvedBuiltinProxyConfig): { yaml: string; fingerprint: string } {
        const nodes = this.allNodes();
        const disabled = new Set(cfg.disabledNodeIds);
        const extraBypassDomains = (this.opts.getNetworkConfig().noProxy || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        const bindInterface = this.effectiveBindInterface();
        // Always generate full listener config even when 0 nodes are enabled so
        // mux/browser/terminal ports stay open and route DIRECT without ECONNREFUSED.
        const yaml = generateMihomoConfig({
            controllerPort: this.ctrlPort ?? 0,
            controllerSecret: this.ctrlSecret,
            muxPort: this.muxPort ?? 0,
            muxPassword: this.muxPassword,
            browserPort: this.browserPort ?? 0,
            terminalPort: this.terminalPort ?? 0,
            nodes,
            disabledNodeIds: disabled,
            iranDirectBypass: cfg.iranDirectBypass,
            fragmentMode: cfg.fragmentMode as FragmentMode,
            extraBypassDomains,
            ...(bindInterface ? {
                interfaceName: bindInterface,
                bypassSystemDns: true,
                extraNameservers: this.uplinkInfo?.safeOsDnsServers ?? [],
            } : {}),
        });
        return { yaml, fingerprint: this.computeConfigFingerprint(cfg, nodes) };
    }

    async ensureCoreRunning(): Promise<boolean> {
        if (this.stopping) return false;
        const netCfg = this.opts.getNetworkConfig();
        if (netCfg.offline || netCfg.proxyMode !== 'builtin') {
            return false;
        }
        await this.initialize();
        if (this.vaultState === 'locked') {
            await this.retryLockedVault();
        }
        if (this.vaultState === 'locked' || this.vaultState === 'error') {
            this.coreError = 'Saved proxy subscriptions are locked. Retry when the host OS keyring is available.';
            this.emitStatus();
            return false;
        }
        return this.ensureCoreRunningInternal();
    }

    private async ensureCoreRunningInternal(): Promise<boolean> {
        if (this.stopping) return false;
        const netCfg = this.opts.getNetworkConfig();
        if (netCfg.offline || netCfg.proxyMode !== 'builtin') {
            return false;
        }
        if (this.isRunning()) {
            await this.syncConfigIfNeeded(false);
            return true;
        }
        if (this.startPromise) {
            return this.startPromise;
        }
        this.startPromise = this.doEnsureCoreRunning().finally(() => {
            this.startPromise = null;
        });
        return this.startPromise;
    }

    private async doEnsureCoreRunning(): Promise<boolean> {
        if (this.stopping) return false;
        const netCfg = this.opts.getNetworkConfig();
        if (netCfg.offline || netCfg.proxyMode !== 'builtin') {
            return false;
        }
        if (this.isRunning()) {
            await this.syncConfigIfNeeded(false);
            return true;
        }

        // Mock / local test controller mode (zero binary dependency in CI/unit tests)
        if (this.mockEndpoints) {
            this.ctrlBaseUrl = this.mockEndpoints.controllerUrl.replace(/\/+$/, '');
            this.ctrlSecret = this.mockEndpoints.controllerSecret;
            this.muxPort = this.mockEndpoints.muxPort;
            this.muxPassword = this.mockEndpoints.muxPassword;
            this.browserPort = this.mockEndpoints.browserPort;
            this.terminalPort = this.mockEndpoints.terminalPort;
            this.corePath = 'mock://mihomo';
            this.coreVersion = this.mockEndpoints.version ?? 'mock-1.19';
            this.coreError = null;
            this.coreState = 'running';
            const cfg = this.builtinConfig();
            this.lastCustomBinaryPath = cfg.customBinaryPath;
            const { yaml, fingerprint } = this.buildYamlForCurrentState(cfg);
            this.lastAppliedFingerprint = fingerprint;
            await writeFile(this.configFile, yaml, { encoding: 'utf8', mode: 0o600 }).catch(() => undefined);
            await this.controllerFetch('/configs?force=true', {
                method: 'PUT',
                body: JSON.stringify({ path: this.configFile, payload: yaml }),
            }).catch(() => undefined);
            await this.syncAllGroupSelections();
            this.emitStatus();
            return true;
        }

        const cfg = this.builtinConfig();
        let resolved: { path: string; bundled: boolean } | null = null;
        try {
            resolved = await resolveMihomoBinary(cfg.customBinaryPath);
        } catch (err) {
            this.coreState = 'error';
            this.coreError = err instanceof Error ? err.message : String(err);
            this.emitStatus();
            return false;
        }

        if (!resolved) {
            this.coreState = 'missing_binary';
            this.corePath = null;
            this.coreError = cfg.customBinaryPath
                ? `Custom Mihomo binary not found at '${cfg.customBinaryPath}'.`
                : 'Built-in proxy engine binary is not installed. Run `npm run fetch:mihomo` or set a custom binary path.';
            this.emitStatus();
            return false;
        }

        this.coreState = 'starting';
        this.corePath = resolved.path;
        this.lastCustomBinaryPath = cfg.customBinaryPath;
        this.coreError = null;
        this.emitStatus();

        try {
            await this.refreshUplinkInfo();
            const [ctrlPort, muxPort, browserPort, terminalPort] = await Promise.all([
                allocateLoopbackPort(),
                allocateLoopbackPort(),
                allocateLoopbackPort(),
                allocateLoopbackPort(),
            ]);
            this.ctrlPort = ctrlPort;
            this.ctrlBaseUrl = `http://127.0.0.1:${ctrlPort}`;
            this.ctrlSecret = randomBytes(24).toString('hex');
            this.muxPort = muxPort;
            this.muxPassword = randomBytes(18).toString('base64url');
            this.browserPort = browserPort;
            this.terminalPort = terminalPort;

            const { yaml, fingerprint } = this.buildYamlForCurrentState(cfg);
            await mkdir(this.proxyDir, { recursive: true, mode: 0o700 });
            await writeFile(this.configFile, yaml, { encoding: 'utf8', mode: 0o600 });

            const child = spawn(resolved.path, ['-d', this.proxyDir, '-f', this.configFile], {
                cwd: this.proxyDir,
                env: this.sanitizedSidecarEnv(),
                stdio: ['ignore', 'pipe', 'pipe'],
                detached: process.platform !== 'win32',
                windowsHide: true,
            });
            this.child = child;

            let spawnError: Error | null = null;
            child.once('error', (err) => {
                spawnError = err;
                if (this.child === child) {
                    this.child = null;
                    this.stopUplinkWatcher();
                    this.muxPort = null;
                    this.browserPort = null;
                    this.terminalPort = null;
                    this.ctrlPort = null;
                    this.ctrlBaseUrl = null;
                    if (!this.stopping) {
                        this.coreState = 'error';
                        this.coreError = (err.message || String(err)).slice(0, 480);
                        this.emitStatus();
                    }
                }
            });

            let stderrTail = '';
            child.stderr?.on('data', (chunk: Buffer) => {
                stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1200);
            });
            child.stdout?.on('data', (chunk: Buffer) => {
                stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1200);
            });

            if (child.pid) {
                captureIdentityAsync(child.pid, (identity) => {
                    if (this.child !== child) return;
                    const record: RuntimeProcessRecord = { identity, startedAt: Date.now() };
                    void writeFile(this.runtimeFile, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 }).catch(() => undefined);
                });
            }

            child.once('exit', (code, signal) => {
                if (this.child === child) {
                    this.child = null;
                    this.stopUplinkWatcher();
                    this.muxPort = null;
                    this.browserPort = null;
                    this.terminalPort = null;
                    this.ctrlPort = null;
                    this.ctrlBaseUrl = null;
                    if (!this.stopping && this.coreState === 'running') {
                        this.coreState = 'error';
                        this.coreError = `Proxy engine exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`;
                        this.emitStatus();
                    }
                }
            });

            // Poll /version AND muxPort readiness on local loopback until ready (up to 6s).
            const deadline = Date.now() + 6_000;
            let version: string | null = null;
            while (Date.now() < deadline && this.child === child) {
                if (spawnError) {
                    throw spawnError;
                }
                if (child.exitCode !== null) {
                    throw new Error(stderrTail.trim() || `Proxy engine exited with code ${child.exitCode}`);
                }
                const ver = await this.fetchCoreVersion();
                if (ver && await this.probeLoopbackPortOpen(muxPort, 300)) {
                    version = ver;
                    break;
                }
                await new Promise((r) => setTimeout(r, 100));
            }
            if (spawnError) {
                throw spawnError;
            }
            if (!version) {
                if (child.pid) await killTree(child.pid).catch(() => undefined);
                this.child = null;
                throw new Error(stderrTail.trim() || 'Timed out waiting for built-in proxy engine to start.');
            }

            this.coreVersion = version;
            this.coreState = 'running';
            this.coreError = null;
            this.lastAppliedFingerprint = fingerprint;
            this.pendingReload = false;
            this.startUplinkWatcher();
            await this.syncAllGroupSelections();
            this.emitStatus();
            return true;
        } catch (err) {
            this.muxPort = null;
            this.browserPort = null;
            this.terminalPort = null;
            this.ctrlPort = null;
            this.ctrlBaseUrl = null;
            this.coreState = 'error';
            this.coreError = (err instanceof Error ? err.message : String(err)).slice(0, 480);
            this.emitStatus();
            return false;
        }
    }

    async stopCore(): Promise<void> {
        this.cancelOpenCodeHunt();
        this.stopUplinkWatcher();
        const proc = this.child;
        this.child = null;
        if (proc?.pid) {
            await killTree(proc.pid).catch(() => undefined);
        }
        // Only remove profile runtime files if this manager actually owned/initialized the sidecar.
        if (this.initialized || proc) {
            await rm(this.runtimeFile, { force: true }).catch(() => undefined);
            await rm(this.configFile, { force: true }).catch(() => undefined);
        }
        this.coreState = 'stopped';
        this.pendingReload = false;
        this.muxPort = null;
        this.browserPort = null;
        this.terminalPort = null;
        this.ctrlPort = null;
        this.ctrlBaseUrl = null;
        this.emitStatus();
    }

    async restartCore(): Promise<BuiltInProxyStatus> {
        await this.retryLockedVault();
        await this.stopCore();
        if (this.opts.getNetworkConfig().proxyMode === 'builtin' && !this.opts.getNetworkConfig().offline) {
            await this.ensureCoreRunning();
        }
        return this.getStatus();
    }

    async syncConfigIfNeeded(forceReload = false): Promise<void> {
        if (!this.isRunning()) return;
        const cfg = this.builtinConfig();
        const { yaml, fingerprint } = this.buildYamlForCurrentState(cfg);
        if (!forceReload && fingerprint === this.lastAppliedFingerprint) {
            return;
        }
        if (!forceReload && this.opts.hasActiveStreams?.()) {
            this.pendingReload = true;
            this.emitStatus();
            return;
        }
        await mkdir(this.proxyDir, { recursive: true, mode: 0o700 });
        await writeFile(this.configFile, yaml, { encoding: 'utf8', mode: 0o600 });
        const res = await this.controllerFetch('/configs?force=true', {
            method: 'PUT',
            body: JSON.stringify({ path: this.configFile, payload: yaml }),
        }).catch((err: unknown) => {
            this.coreError = (err instanceof Error ? err.message : String(err)).slice(0, 480);
            return null;
        });
        if (res?.ok) {
            this.lastAppliedFingerprint = fingerprint;
            this.pendingReload = false;
            this.coreError = null;
            await this.syncAllGroupSelections();
        } else if (res) {
            const errText = await res.text().catch(() => '');
            this.coreError = (errText.trim() || `Proxy engine rejected configuration reload (HTTP ${res.status}).`).slice(0, 480);
        }
        this.emitStatus();
    }

    async applyPendingReload(): Promise<BuiltInProxyStatus> {
        await this.syncConfigIfNeeded(true);
        return this.getStatus();
    }

    async onNetworkConfigChanged(config: NetworkConfig): Promise<void> {
        if (config.offline || config.proxyMode !== 'builtin' || !normalizeBuiltinProxyConfig(config.builtin).opencodeSmartRotation) {
            this.cancelOpenCodeHunt();
        }
        this.systemProxyDetected = await this.opts.getSystemProxy().catch(() => null);
        const cfg = normalizeBuiltinProxyConfig(config.builtin);
        this.activeNodeId = cfg.activeNodeId;
        this.scheduleAutoRefresh();
        if (config.offline || config.proxyMode !== 'builtin') {
            if (this.coreState === 'running' || this.coreState === 'starting') {
                await this.stopCore();
            } else {
                this.emitStatus();
            }
            return;
        }
        if (!this.isRunning()) {
            await this.ensureCoreRunning();
        } else if (cfg.customBinaryPath !== this.lastCustomBinaryPath) {
            await this.restartCore();
        } else {
            await this.refreshUplinkInfo();
            await this.syncConfigIfNeeded(false);
            await this.syncAllGroupSelections();
            this.emitStatus();
        }
    }

    // ── Controller REST API Helpers ───────────────────────────────────────────

    private async controllerFetch(
        pathname: string,
        init: RequestInit = {},
        timeoutMs = 5_000,
    ): Promise<Response> {
        if (!this.ctrlBaseUrl) {
            throw new Error('Built-in proxy controller is not running.');
        }
        const headers: Record<string, string> = {
            Authorization: `Bearer ${this.ctrlSecret}`,
            ...(init.body ? { 'Content-Type': 'application/json' } : {}),
            ...(init.headers as Record<string, string> | undefined),
        };
        const signal = init.signal
            ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs);
        return undiciFetch(`${this.ctrlBaseUrl}${pathname}`, {
            ...init,
            headers,
            signal,
            dispatcher: this.controllerAgent,
        } as never) as unknown as Promise<Response>;
    }

    private async fetchCoreVersion(): Promise<string | null> {
        try {
            const res = await this.controllerFetch('/version', { method: 'GET' }, 1_200);
            if (!res.ok) return null;
            const data = await res.json() as { version?: string };
            return typeof data.version === 'string' && data.version ? data.version : 'mihomo';
        } catch {
            return null;
        }
    }

    private readonly groupSelections = new Map<string, Promise<boolean>>();
    async selectGroupProxy(group: string, targetProxy: string | (() => string | null)): Promise<boolean> {
        const previous = this.groupSelections.get(group) ?? Promise.resolve(true);
        const next = previous.catch(() => false).then(async () => {
            const target = typeof targetProxy === 'function' ? targetProxy() : targetProxy;
            const accepted = await this.putGroupProxy(group, target ?? 'DIRECT');
            if (accepted && group === 'XRATU-OPENCODE') this.opencodeNodeId = target;
            return accepted;
        });
        this.groupSelections.set(group, next);
        void next.finally(() => { if (this.groupSelections.get(group) === next) this.groupSelections.delete(group); });
        return next;
    }

    private async putGroupProxy(group: string, targetProxy: string): Promise<boolean> {
        if (!this.isRunning()) return false;
        try {
            const res = await this.controllerFetch(`/proxies/${encodeURIComponent(group)}`, {
                method: 'PUT',
                body: JSON.stringify({ name: targetProxy }),
            }, 3_000);
            return res.ok;
        } catch {
            return false;
        }
    }

    async testNodeDelay(nodeId: string, signal?: AbortSignal, url = 'https://www.gstatic.com/generate_204', timeoutMs = 4_500): Promise<number | null> {
        if (!this.isRunning()) return null;
        try {
            const q = new URLSearchParams({ url, timeout: String(timeoutMs) });
            const res = await this.controllerFetch(`/proxies/${encodeURIComponent(nodeId)}/delay?${q.toString()}`, {
                method: 'GET',
                signal,
            }, timeoutMs + 1_500);
            if (!res.ok) return null;
            const data = await res.json() as { delay?: number };
            return typeof data.delay === 'number' && data.delay > 0 ? Math.round(data.delay) : null;
        } catch {
            return null;
        }
    }

    /** Measure response latency without sending artifact paths, queries or bodies. */
    async findFastestDownloadNode(origin: string, signal: AbortSignal): Promise<string | undefined> {
        const budget = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
        // Validate locally before exposing the origin to a pool of proxy nodes.
        if (!await abortable(assertPublicWebUrl(origin), budget).catch(() => null) || budget.aborted) return undefined;
        const nodes = this.allNodes().filter(node => node.enabled);
        let next = 0;
        let fastest: { id: string; elapsed: number } | undefined;
        await Promise.all(Array.from({ length: Math.min(8, nodes.length) }, async () => {
            while (!budget.aborted && next < nodes.length) {
                const node = nodes[next++];
                const proxyUrl = this.getMuxProxyUrl(muxUserForNode(node.id));
                if (!proxyUrl) continue;
                const agent = new ProxyAgent(proxyUrl);
                const started = performance.now();
                try {
                    const response = await proxyFetch(origin, {
                        method: 'HEAD',
                        redirect: 'manual',
                        dispatcher: agent,
                        signal: AbortSignal.any([budget, AbortSignal.timeout(3_000)]),
                    });
                    const elapsed = performance.now() - started;
                    if ((response.status < 400 || response.status === 404 || response.status === 405)
                        && (!fastest || elapsed < fastest.elapsed)) {
                        fastest = { id: node.id, elapsed };
                    }
                } catch {
                    // An unreachable or slow node does not delay the other probes.
                } finally {
                    await agent.destroy().catch(() => undefined);
                }
            }
        }));
        return fastest?.id;
    }

    /** Close stale keep-alive connections for a specific mux user + optional destination host substring. */
    async closeConnectionsForUserHost(inboundUser: string, hostContains?: string): Promise<number> {
        if (!this.isRunning()) return 0;
        try {
            const res = await this.controllerFetch('/connections', { method: 'GET' }, 3_000);
            if (!res.ok) return 0;
            const data = await res.json() as {
                connections?: Array<{
                    id?: string;
                    metadata?: { inboundUser?: string; host?: string; destinationIP?: string };
                }>;
            };
            const list = Array.isArray(data.connections) ? data.connections : [];
            let closed = 0;
            for (const conn of list) {
                if (!conn.id) continue;
                const user = conn.metadata?.inboundUser ?? '';
                const host = (conn.metadata?.host ?? conn.metadata?.destinationIP ?? '').toLowerCase();
                if (user !== inboundUser) continue;
                if (hostContains && !host.includes(hostContains.toLowerCase())) continue;
                const del = await this.controllerFetch(`/connections/${encodeURIComponent(conn.id)}`, {
                    method: 'DELETE',
                }, 2_000).catch(() => null);
                if (del?.ok) closed++;
            }
            return closed;
        } catch {
            return 0;
        }
    }

    private mapRouteToMihomoTarget(route: ProxyRouteSpec, fallbackGroup = 'XRATU-DEFAULT'): string {
        if (route === 'direct') return 'DIRECT';
        if (route === 'fastest') return 'XRATU-FASTEST';
        if (route === 'opencode-smart') return 'XRATU-OPENCODE';
        if (route.startsWith('node:')) {
            const id = route.slice(5);
            if (this.getNodeById(id)?.enabled) return id;
        }
        return fallbackGroup;
    }

    private async syncAllGroupSelections(): Promise<void> {
        if (!this.isRunning()) return;
        const cfg = this.builtinConfig();
        const enabledNodes = this.allNodes().filter((n) => n.enabled);
        if (enabledNodes.length === 0) {
            this.activeNodeId = null;
            await Promise.all([
                this.selectGroupProxy('XRATU-DEFAULT', 'DIRECT'),
                // An empty pool uses DIRECT without making it a sticky hunt winner.
                this.selectGroupProxy('XRATU-OPENCODE', () => null),
                this.selectGroupProxy('XRATU-BROWSER', 'DIRECT'),
                this.selectGroupProxy('XRATU-TERMINAL', 'DIRECT'),
            ]);
            return;
        }

        // Ensure active default node points to an enabled live/non-banner node
        const defaultNode = this.pickPreferredNode(enabledNodes, this.activeNodeId) ?? enabledNodes[0].id;
        this.activeNodeId = defaultNode;
        await this.selectGroupProxy('XRATU-DEFAULT', defaultNode);

        // OpenCode sticky slot (preserve DIRECT if OpenCode Smart selected direct exit)
        await this.selectGroupProxy('XRATU-OPENCODE', () => this.opencodeNodeId === 'DIRECT'
            ? 'DIRECT' : enabledNodes.find(n => n.id === this.opencodeNodeId)?.id ?? defaultNode);

        // Browser & Terminal dedicated listener groups
        const browserTarget = cfg.subsystemDefaults.browser === 'auto'
            ? 'XRATU-DEFAULT'
            : this.mapRouteToMihomoTarget(cfg.subsystemDefaults.browser, 'XRATU-DEFAULT');
        await this.selectGroupProxy('XRATU-BROWSER', browserTarget);

        const terminalTarget = cfg.subsystemDefaults.terminal === 'auto'
            ? 'XRATU-DEFAULT'
            : this.mapRouteToMihomoTarget(cfg.subsystemDefaults.terminal, 'XRATU-DEFAULT');
        await this.selectGroupProxy('XRATU-TERMINAL', terminalTarget);
    }

    // ── Subscriptions Import / Refresh / Toggle / Remove ──────────────────────

    private async fetchSubscriptionBody(
        url: string,
        fetchRoute: 'auto' | 'direct' | 'proxy',
    ): Promise<{ body: string; userinfo?: string }> {
        if (isOfflineMode()) {
            throw new Error('Offline mode is enabled; disable Offline mode to fetch remote subscriptions.');
        }
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error('Subscription URL must use http:// or https://.');
        }

        const tryFetch = async (dispatcher?: ProxyAgent): Promise<{ body: string; userinfo?: string }> => {
            const res = await proxyFetch(parsed.href, {
                method: 'GET',
                signal: AbortSignal.timeout(12_000),
                headers: {
                    'User-Agent': 'clash-verge/v1.7.7 mihomo/1.19 XratuDesktop/1.0',
                    Accept: 'text/plain, application/yaml, */*',
                },
                ...(dispatcher ? { dispatcher } : {}),
            });
            if (!res.ok) {
                throw new Error(`Subscription server returned HTTP ${res.status}`);
            }
            const body = await res.text();
            const userinfo = res.headers.get('subscription-userinfo') ?? undefined;
            return { body, userinfo };
        };

        const resolveFallbackProxy = async (): Promise<string | null> => {
            if (this.isRunning() && this.allNodes().some((n) => n.enabled)) {
                return this.getMuxProxyUrl('default');
            }
            const netCfg = this.opts.getNetworkConfig();
            const sys = await this.opts.getSystemProxy().catch(() => null);
            const ext = resolveProxyUrl({
                mode: netCfg.proxyMode === 'builtin' ? 'auto' : netCfg.proxyMode,
                explicit: netCfg.proxyUrl,
                env: process.env,
                systemProxy: sys,
            });
            return ext.url && isHttpProxy(ext.url) ? ext.url : null;
        };

        const tryDirectFetch = async (): Promise<{ body: string; userinfo?: string }> => {
            if (this.isBypassingVpnTunnel()) {
                const directMux = this.getMuxProxyUrl('direct');
                if (directMux) {
                    const agent = new ProxyAgent(directMux);
                    try {
                        return await tryFetch(agent);
                    } finally {
                        await agent.close().catch(() => undefined);
                    }
                }
            }
            return tryFetch(undefined);
        };

        if (fetchRoute === 'direct') {
            return tryDirectFetch();
        }

        if (fetchRoute === 'proxy') {
            const pUrl = await resolveFallbackProxy();
            if (!pUrl) throw new Error('No proxy available to fetch subscription via Proxy route.');
            const agent = new ProxyAgent(pUrl);
            try {
                return await tryFetch(agent);
            } finally {
                await agent.close().catch(() => undefined);
            }
        }

        // 'auto': try Direct first (via physical NIC if bypassing VPN TUN), fallback to existing/detected proxy.
        try {
            return await tryDirectFetch();
        } catch (directErr) {
            const pUrl = await resolveFallbackProxy();
            if (!pUrl) throw directErr;
            const agent = new ProxyAgent(pUrl);
            try {
                return await tryFetch(agent);
            } finally {
                await agent.close().catch(() => undefined);
            }
        }
    }

    private isInlineHttpProxyLink(raw: string): boolean {
        try {
            const u = new URL(raw);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
            const emptyPath = u.pathname === '' || u.pathname === '/';
            return Boolean((u.username || u.password) && emptyPath && !u.search);
        } catch {
            return false;
        }
    }

    async addSubscription(input: {
        name?: string;
        source: string;
        fetchRoute?: 'auto' | 'direct' | 'proxy';
    }): Promise<{ status: BuiltInProxyStatus; importedCount: number; skippedCount: number; message?: string }> {
        await this.retryLockedVault();
        this.assertVaultWritable();
        const raw = input.source.trim();
        const isUrl = /^https?:\/\/[^\s]+$/i.test(raw) && !raw.includes('\n') && !this.isInlineHttpProxyLink(raw);
        const sourceType: 'url' | 'inline' = isUrl ? 'url' : 'inline';
        const fetchRoute = input.fetchRoute ?? 'auto';

        let body = raw;
        let userinfoHeader: string | undefined;
        const fetchError: string | null = null;

        if (sourceType === 'url') {
            const fetched = await this.fetchSubscriptionBody(raw, fetchRoute);
            body = fetched.body;
            userinfoHeader = fetched.userinfo;
        }

        const parsed = parseSubscriptionPayload(body);
        if (parsed.nodes.length === 0) {
            const reason = parsed.skipped[0]?.reason ?? 'No valid proxy nodes were found in this source.';
            throw new Error(reason);
        }

        const usage = parseSubscriptionUserinfo(userinfoHeader);
        let derivedName = input.name?.trim() ?? '';
        if (!derivedName) {
            if (sourceType === 'url') {
                try {
                    derivedName = new URL(raw).hostname;
                } catch {
                    derivedName = 'Subscription';
                }
            } else {
                derivedName = parsed.nodes.length === 1 ? parsed.nodes[0].name : `Imported (${parsed.nodes.length})`;
            }
        }

        const existingUrlSub = sourceType === 'url'
            ? this.subscriptions.find((s) => s.sourceType === 'url' && s.rawSource === raw)
            : undefined;

        if (existingUrlSub) {
            if (input.name?.trim()) existingUrlSub.name = input.name.trim().slice(0, 120);
            existingUrlSub.fetchRoute = fetchRoute;
            existingUrlSub.enabled = true;
            existingUrlSub.lastUpdatedAt = Date.now();
            existingUrlSub.lastError = null;
            this.assignProfileNodes(existingUrlSub, parsed.nodes);
            if (usage) {
                existingUrlSub.uploadBytes = usage.upload;
                existingUrlSub.downloadBytes = usage.download;
                existingUrlSub.totalBytes = usage.total;
                if (usage.expire) existingUrlSub.expireAt = usage.expire;
            }
        } else {
            const record: StoredSubscriptionSecret = {
                id: `sub-${randomUUID().slice(0, 12)}`,
                name: derivedName.slice(0, 120),
                sourceType,
                rawSource: raw,
                maskedSource: maskSubscriptionSource(raw, sourceType),
                enabled: true,
                fetchRoute,
                lastUpdatedAt: Date.now(),
                lastError: fetchError,
                ...(usage ? {
                    uploadBytes: usage.upload,
                    downloadBytes: usage.download,
                    totalBytes: usage.total,
                    ...(usage.expire ? { expireAt: usage.expire } : {}),
                } : {}),
                nodes: parsed.nodes,
            };
            this.assignProfileNodes(record, record.nodes);
            this.subscriptions.unshift(record);
        }

        if ((!this.activeNodeId || !this.getNodeById(this.activeNodeId)?.enabled) && parsed.nodes[0]) {
            const enabledNow = this.allNodes().filter((n) => n.enabled);
            this.activeNodeId = this.pickPreferredNode(enabledNow) ?? parsed.nodes[0].id;
            const cfg = this.builtinConfig();
            await this.opts.saveBuiltinConfig({ ...cfg, activeNodeId: this.activeNodeId });
        }
        await this.saveVault();
        await this.syncConfigIfNeeded(false);
        this.emitStatus();

        return {
            status: this.getStatus(),
            importedCount: parsed.nodes.length,
            skippedCount: parsed.skipped.length,
            ...(parsed.skipped.length > 0
                ? { message: `Imported ${parsed.nodes.length} node(s), skipped ${parsed.skipped.length}.` }
                : {}),
        };
    }

    async refreshSubscription(subscriptionId: string): Promise<{ status: BuiltInProxyStatus; importedCount: number; skippedCount: number }> {
        await this.retryLockedVault();
        const sub = this.subscriptions.find((s) => s.id === subscriptionId);
        if (!sub) throw new Error('Subscription not found.');
        if (sub.sourceType !== 'url') {
            return { status: this.getStatus(), importedCount: sub.nodes.length, skippedCount: 0 };
        }
        try {
            const fetched = await this.fetchSubscriptionBody(sub.rawSource, sub.fetchRoute);
            const parsed = parseSubscriptionPayload(fetched.body);
            if (parsed.nodes.length === 0) {
                throw new Error(parsed.skipped[0]?.reason ?? 'Subscription returned no valid nodes.');
            }
            const usage = parseSubscriptionUserinfo(fetched.userinfo);
            this.assignProfileNodes(sub, parsed.nodes);
            await this.reconcileActiveNodePointers();
            sub.lastUpdatedAt = Date.now();
            sub.lastError = null;
            if (usage) {
                sub.uploadBytes = usage.upload;
                sub.downloadBytes = usage.download;
                sub.totalBytes = usage.total;
                if (usage.expire) sub.expireAt = usage.expire;
            }
            await this.saveVault();
            await this.syncConfigIfNeeded(false);
            this.emitStatus();
            return { status: this.getStatus(), importedCount: parsed.nodes.length, skippedCount: parsed.skipped.length };
        } catch (err) {
            sub.lastError = (err instanceof Error ? err.message : String(err)).slice(0, 480);
            await this.saveVault();
            this.emitStatus();
            throw err;
        }
    }

    private async reconcileActiveNodePointers(): Promise<void> {
        const enabledNodes = this.allNodes().filter((n) => n.enabled);
        const preferred = this.pickPreferredNode(enabledNodes, this.activeNodeId);
        if (this.activeNodeId !== preferred) {
            this.activeNodeId = preferred;
            const cfg = this.builtinConfig();
            await this.opts.saveBuiltinConfig({ ...cfg, activeNodeId: this.activeNodeId });
        }
        if (this.opencodeNodeId && this.opencodeNodeId !== 'DIRECT' && !this.getNodeById(this.opencodeNodeId)?.enabled) {
            this.opencodeNodeId = this.activeNodeId;
        }
    }

    async removeSubscription(subscriptionId: string): Promise<BuiltInProxyStatus> {
        await this.retryLockedVault();
        this.subscriptions = this.subscriptions.filter((s) => s.id !== subscriptionId);
        await this.reconcileActiveNodePointers();
        await this.saveVault();
        await this.syncConfigIfNeeded(false);
        this.emitStatus();
        return this.getStatus();
    }

    async toggleSubscription(subscriptionId: string, enabled: boolean): Promise<BuiltInProxyStatus> {
        await this.retryLockedVault();
        const sub = this.subscriptions.find((s) => s.id === subscriptionId);
        if (sub) {
            sub.enabled = enabled;
            await this.reconcileActiveNodePointers();
            await this.saveVault();
            await this.syncConfigIfNeeded(false);
            this.emitStatus();
        }
        return this.getStatus();
    }

    async selectDefaultNode(nodeId: string | null): Promise<BuiltInProxyStatus> {
        await this.retryLockedVault();
        const target = nodeId ? this.getNodeById(nodeId) : undefined;
        this.activeNodeId = target ? target.id : null;
        const cfg = this.builtinConfig();
        await this.opts.saveBuiltinConfig({ ...cfg, activeNodeId: this.activeNodeId });
        if (this.isRunning() && this.activeNodeId) {
            await this.selectGroupProxy('XRATU-DEFAULT', this.activeNodeId);
        }
        this.emitStatus();
        return this.getStatus();
    }

    async toggleNode(nodeId: string, enabled: boolean): Promise<BuiltInProxyStatus> {
        await this.retryLockedVault();
        const cfg = this.builtinConfig();
        const disabled = new Set(cfg.disabledNodeIds);
        if (enabled) disabled.delete(nodeId);
        else disabled.add(nodeId);
        await this.opts.saveBuiltinConfig({ ...cfg, disabledNodeIds: [...disabled] });
        await this.reconcileActiveNodePointers();
        await this.syncConfigIfNeeded(false);
        this.emitStatus();
        return this.getStatus();
    }

    // ── Staged Read-Only Import from External Proxy Clients ───────────────────

    async scanExternalClients(opts?: DiscoverClientOptions): Promise<{
        token: string;
        items: ExternalProxyImportItem[];
    }> {
        await this.retryLockedVault();
        const discovered = await discoverExternalClientSubscriptions(opts);
        const existingUrls = new Set(
            this.subscriptions.filter((s) => s.sourceType === 'url').map((s) => s.rawSource),
        );
        const existingInline = new Set(this.subscriptions.filter(s => s.sourceType === 'inline').map(s => s.rawSource));

        const token = randomUUID();
        this.stagedExternalImport = {
            token,
            createdAt: Date.now(),
            items: discovered,
        };

        const items: ExternalProxyImportItem[] = discovered.map((cand) => {
            const alreadyImported = cand.sourceType === 'url'
                ? existingUrls.has(cand.rawSource)
                : existingInline.has(cand.rawSource);
            return {
                id: cand.id,
                client: cand.client,
                name: cand.name,
                sourceType: cand.sourceType,
                maskedSource: cand.maskedSource,
                nodeCount: cand.nodes.length,
                needsFetch: cand.needsFetch,
                alreadyImported,
                ...(cand.uploadBytes !== undefined ? { uploadBytes: cand.uploadBytes } : {}),
                ...(cand.downloadBytes !== undefined ? { downloadBytes: cand.downloadBytes } : {}),
                ...(cand.totalBytes !== undefined ? { totalBytes: cand.totalBytes } : {}),
                ...(cand.expireAt !== undefined ? { expireAt: cand.expireAt } : {}),
            };
        });

        return { token, items };
    }

    async commitExternalImport(
        token: string,
        itemIds: readonly string[],
    ): Promise<{ status: BuiltInProxyStatus; importedCount: number; skippedCount: number; message?: string }> {
        await this.retryLockedVault();
        this.assertVaultWritable();
        const staged = this.stagedExternalImport;
        const STAGING_TTL_MS = 10 * 60_000;
        if (!staged || staged.token !== token || Date.now() - staged.createdAt > STAGING_TTL_MS) {
            this.stagedExternalImport = null;
            throw new Error('Import preview expired - please scan again.');
        }

        const wanted = new Set(itemIds);
        const selected = staged.items.filter((c) => wanted.has(c.id));
        if (selected.length === 0) {
            throw new Error('No profiles were selected to import.');
        }

        let duplicateSkips = 0;
        let importedSubs = 0;
        let importedNodes = 0;
        let skipped = 0;

        for (const cand of selected) {
            if (cand.sourceType === 'inline' && this.subscriptions.some(sub => sub.sourceType === 'inline' && sub.rawSource === cand.rawSource)) {
                skipped++; duplicateSkips++;
                continue;
            }
            let nodes = cand.nodes;
            let uploadBytes = cand.uploadBytes;
            let downloadBytes = cand.downloadBytes;
            let totalBytes = cand.totalBytes;
            let expireAt = cand.expireAt;

            if (nodes.length === 0 && cand.sourceType === 'url') {
                try {
                    const fetched = await this.fetchSubscriptionBody(cand.rawSource, 'auto');
                    const parsed = parseSubscriptionPayload(fetched.body);
                    nodes = parsed.nodes;
                    const usage = parseSubscriptionUserinfo(fetched.userinfo);
                    if (usage) {
                        uploadBytes = usage.upload;
                        downloadBytes = usage.download;
                        totalBytes = usage.total;
                        if (usage.expire) expireAt = usage.expire;
                    }
                } catch {
                    skipped += 1;
                    continue;
                }
            }

            if (nodes.length === 0) {
                skipped += 1;
                continue;
            }

            const existingUrlSub = cand.sourceType === 'url'
                ? this.subscriptions.find((s) => s.sourceType === 'url' && s.rawSource === cand.rawSource)
                : undefined;

            if (existingUrlSub) {
                existingUrlSub.enabled = true;
                this.assignProfileNodes(existingUrlSub, nodes);
                existingUrlSub.lastUpdatedAt = Date.now();
                existingUrlSub.lastError = null;
                if (uploadBytes !== undefined) existingUrlSub.uploadBytes = uploadBytes;
                if (downloadBytes !== undefined) existingUrlSub.downloadBytes = downloadBytes;
                if (totalBytes !== undefined) existingUrlSub.totalBytes = totalBytes;
                if (expireAt !== undefined) existingUrlSub.expireAt = expireAt;
            } else {
                const record: StoredSubscriptionSecret = {
                    id: `sub-${randomUUID().slice(0, 12)}`,
                    name: cand.name.slice(0, 120),
                    sourceType: cand.sourceType,
                    rawSource: cand.rawSource,
                    maskedSource: cand.maskedSource,
                    enabled: true,
                    fetchRoute: 'auto',
                    lastUpdatedAt: cand.updatedAt ?? Date.now(),
                    lastError: null,
                    ...(uploadBytes !== undefined ? { uploadBytes } : {}),
                    ...(downloadBytes !== undefined ? { downloadBytes } : {}),
                    ...(totalBytes !== undefined ? { totalBytes } : {}),
                    ...(expireAt !== undefined ? { expireAt } : {}),
                    nodes,
                };
                this.assignProfileNodes(record, record.nodes);
                this.subscriptions.unshift(record);
            }

            importedSubs += 1;
            importedNodes += nodes.length;
        }

        this.stagedExternalImport = null;

        if (importedSubs === 0 && duplicateSkips === selected.length) {
            return { status: this.getStatus(), importedCount: 0, skippedCount: skipped };
        }
        if (importedSubs === 0) {
            throw new Error('Selected profiles contained no importable nodes (or could not be fetched).');
        }

        await this.reconcileActiveNodePointers();
        await this.saveVault();
        await this.syncConfigIfNeeded(false);
        this.emitStatus();

        return {
            status: this.getStatus(),
            importedCount: importedNodes,
            skippedCount: skipped,
            message: `Imported ${importedSubs} profile(s) (${importedNodes} nodes)${skipped > 0 ? `, skipped ${skipped}` : ''}.`,
        };
    }

    async setSubsystemRoute(subsystem: ProxySubsystem, route: ProxyRouteSpec): Promise<BuiltInProxyStatus> {
        await this.retryLockedVault();
        const cfg = this.builtinConfig();
        const nextDefaults = { ...cfg.subsystemDefaults, [subsystem]: route };
        const extra: Partial<ResolvedBuiltinProxyConfig> = subsystem === 'threads'
            ? { foreignThreadRoute: route === 'inherit' ? 'fastest' : route }
            : {};
        await this.opts.saveBuiltinConfig({ ...cfg, ...extra, subsystemDefaults: nextDefaults });
        if (this.isRunning()) {
            if (subsystem === 'browser') {
                await this.selectGroupProxy('XRATU-BROWSER', this.mapRouteToMihomoTarget(route, 'XRATU-DEFAULT'));
            } else if (subsystem === 'terminal') {
                await this.selectGroupProxy('XRATU-TERMINAL', this.mapRouteToMihomoTarget(route, 'XRATU-DEFAULT'));
            }
        }
        this.emitStatus();
        return this.getStatus();
    }

    async setProviderScopeRoute(scope: ProxyProviderScope, route: ProxyRouteSpec): Promise<BuiltInProxyStatus> {
        await this.retryLockedVault();
        const cfg = this.builtinConfig();
        const resolvedRoute: ProxyRouteSpec = route === 'inherit'
            ? (scope === 'iranian' ? 'auto' : scope === 'opencode-free' ? 'opencode-smart' : 'fastest')
            : route;
        const next: ResolvedBuiltinProxyConfig = scope === 'iranian'
            ? { ...cfg, iranianThreadRoute: resolvedRoute }
            : scope === 'opencode-free'
                ? { ...cfg, opencodeFreeThreadRoute: resolvedRoute, opencodeSmartRotation: resolvedRoute === 'opencode-smart' }
                : {
                    ...cfg,
                    foreignThreadRoute: resolvedRoute,
                    subsystemDefaults: { ...cfg.subsystemDefaults, threads: resolvedRoute },
                };
        if (scope === 'opencode-free') {
            this.cancelOpenCodeHunt();
        }
        if (scope === 'opencode-free' && resolvedRoute.startsWith('node:')) {
            const target = this.getNodeById(resolvedRoute.slice(5));
            if (target?.enabled) {
                if (!this.isRunning()) this.opencodeNodeId = target.id;
                if (this.isRunning()) {
                    await this.selectGroupProxy('XRATU-OPENCODE', target.id);
                    await this.closeConnectionsForUserHost('opencode', 'opencode.ai');
                }
            }
        }
        if (scope === 'foreign' && resolvedRoute.startsWith('node:')) {
            const target = this.getNodeById(resolvedRoute.slice(5));
            if (target?.enabled) {
                this.activeNodeId = target.id;
                next.activeNodeId = target.id;
                if (this.isRunning()) {
                    await this.selectGroupProxy('XRATU-DEFAULT', target.id);
                }
            }
        }
        await this.opts.saveBuiltinConfig(next);
        this.emitStatus();
        return this.getStatus();
    }

    // ── Latency & Target Testing + Smart Exit-IP Hunting ──────────────────────

    private poolLatencyTest?: Promise<BuiltInProxyStatus>;

    testNodes(options?: {
        nodeIds?: string[];
        target?: 'general' | 'opencode';
        model?: string;
        useOpenCodeCli?: boolean;
        limit?: number;
        passive?: boolean;
        signal?: AbortSignal;
    }): Promise<BuiltInProxyStatus> {
        const wholePoolLatency = (!options?.target || options.target === 'general')
            && !options?.nodeIds?.length && options?.limit === undefined && !options?.signal;
        if (!wholePoolLatency) return this.runNodeTests(options);
        if (!this.poolLatencyTest) {
            this.poolLatencyTest = this.runNodeTests(options).finally(() => { this.poolLatencyTest = undefined; });
        }
        return this.poolLatencyTest;
    }

    private async runNodeTests(options?: {
        nodeIds?: string[];
        target?: 'general' | 'opencode';
        model?: string;
        useOpenCodeCli?: boolean;
        limit?: number;
        passive?: boolean;
        signal?: AbortSignal;
    }): Promise<BuiltInProxyStatus> {
        await this.retryLockedVault();
        if (!this.isRunning()) {
            if (options?.passive) return { ...this.getStatus(), probes: [] };
            await this.ensureCoreRunning();
        }
        if (!this.isRunning()) return { ...this.getStatus(), probes: [] };

        const target = options?.target ?? 'general';
        const probeModel = target === 'opencode' ? normalizeOpenCodeModelSlug(options?.model) : undefined;
        const limit = options?.limit === undefined ? Infinity : Math.max(1, Math.min(100, options.limit));
        const all = this.allNodes().filter((n) => n.enabled);
        const requested = options?.nodeIds?.length
            ? all.filter((n) => options.nodeIds!.includes(n.id))
            : [...all].sort((a, b) => {
                const ta = this.reputation.get(a.id, a.server).lastTestedAt ?? 0;
                const tb = this.reputation.get(b.id, b.server).lastTestedAt ?? 0;
                return ta - tb;
            });
        const batch = requested.slice(0, limit);

        const useOpenCodeCli = target === 'opencode' && options?.useOpenCodeCli === true;
        const concurrency = useOpenCodeCli ? 3 : 8;
        const includeDirect = Boolean(probeModel && (!options?.nodeIds?.length || options.nodeIds.includes('DIRECT')));
        const pool = includeDirect ? [...batch, OPENCODE_DIRECT_CANDIDATE] : batch;
        const probes: { id: string; latencyMs: number | null; ok: boolean }[] = [];
        let next = 0;
        let completed = 0;
        const testNode = async (node: typeof pool[number]) => {
            if (!probeModel) {
                const ms = await this.testNodeDelay(node.id, options?.signal, 'https://www.gstatic.com/generate_204', 4_000);
                if (options?.signal?.aborted) return;
                probes.push({ id: node.id, latencyMs: ms, ok: ms !== null });
                this.reputation.recordLatency(node.id, node.server, ms);
                return;
            }
            const key = openCodeReputationKey(probeModel, useOpenCodeCli);
            const probeStartedAt = Date.now();
            // Pass only caller cancellation so probeOpenCodeThroughNode / probeOpenCodeCliModel
            // own their per-probe deadline and can classify local timeouts as 'dead'.
            const callerSignal = options?.signal ?? new AbortController().signal;
            const res = await this.probeOpenCodeThroughNode(node, {
                endpoint: 'https://opencode.ai/zen/v1', model: probeModel, useOpenCodeCli,
            }, callerSignal);
            if (options?.signal?.aborted) return;
            const ok = res.ok && this.reputation.markOpenCodeClean(node.id, node.server, res.latencyMs, undefined, key, probeStartedAt);
            probes.push({ id: node.id, latencyMs: res.latencyMs ?? null, ok });
            if (!res.ok && res.kind) {
                this.reputation.markOpenCodeFailed(node.id, node.server, res.kind, res.cooldownUntil, undefined, key);
            }
        };
        const worker = async () => {
            while (next < pool.length && this.isRunning() && !options?.signal?.aborted) {
                await testNode(pool[next++]);
                if (++completed % concurrency === 0) this.emitStatus();
            }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, pool.length) }, worker));

        await this.saveReputation();
        // Refresh Mihomo's XRATU-FASTEST url-test group so threads on the
        // fastest preset pick the lowest-latency node immediately without
        // touching sticky/default/opencode selections.
        if (target === 'general' && !options?.nodeIds?.length && batch.length > 0 && this.isRunning()) {
            const url = encodeURIComponent('https://cp.cloudflare.com/generate_204');
            try {
                const res = await this.controllerFetch(`/group/XRATU-FASTEST/delay?url=${url}&timeout=3000`, { method: 'GET' }, 3_500);
                if (!res.ok) {
                    console.warn(`[mihomo] XRATU-FASTEST refresh returned HTTP ${res.status}`);
                }
            } catch (err) {
                console.warn('[mihomo] XRATU-FASTEST refresh failed:', err instanceof Error ? err.message : String(err));
            }
        }
        this.emitStatus();
        return { ...this.getStatus(), probes };
    }

    private setHuntActivity(activity: ProxyHuntActivity | null, autoClearMs?: number): void {
        clearTimeout(this.huntClearTimer);
        this.huntActivity = activity;
        this.emitStatus();
        if (activity && autoClearMs && autoClearMs > 0) {
            this.huntClearTimer = setTimeout(() => {
                if (this.huntActivity?.updatedAt === activity.updatedAt) {
                    this.huntActivity = null;
                    this.emitStatus();
                }
            }, autoClearMs);
            this.huntClearTimer.unref?.();
        }
    }

    async recordOpenCodeTurnSuccess(
        nodeId: string | undefined,
        model: string | undefined,
        threadId: string,
        turnStartedAt?: number,
        useOpenCodeCli = false,
    ): Promise<void> {
        const hunt = this.huntActivity;
        const slug = normalizeOpenCodeModelSlug(model);
        const clearWarning = hunt?.target === 'opencode'
            && (hunt.phase === 'exhausted' || hunt.phase === 'error')
            && hunt.model === slug && (!hunt.threadId || hunt.threadId === threadId);
        const node = nodeId === 'DIRECT' ? OPENCODE_DIRECT_CANDIDATE : this.getNodeById(nodeId);
        const key = openCodeReputationKey(slug, useOpenCodeCli);
        const existing = node ? this.reputation.getOpenCodeModelStatus(node.id, key) : undefined;
        // Never let an older concurrent turn's completion overwrite a newer failure/cooldown.
        const newerFailureRecorded = Boolean(
            existing
            && existing.status !== 'clean'
            && existing.status !== 'unknown'
            && turnStartedAt !== undefined
            && existing.lastTestedAt !== undefined
            && existing.lastTestedAt >= turnStartedAt,
        );
        const newCleanNode = node && !newerFailureRecorded ? node : undefined;
        if (newCleanNode) this.reputation.markOpenCodeClean(newCleanNode.id, newCleanNode.server, undefined, undefined, key);
        if (clearWarning) this.setHuntActivity(null);
        else if (newCleanNode) this.emitStatus();
        if (newCleanNode) await this.saveReputation();
    }

    async recordOpenCodeTurnFailure(
        nodeId: string | undefined,
        model: string | undefined,
        kind: 'rate_limited' | 'geo_blocked' | 'dead',
        cooldownUntil?: number,
        useOpenCodeCli = false,
    ): Promise<void> {
        const node = nodeId === 'DIRECT' ? OPENCODE_DIRECT_CANDIDATE : this.getNodeById(nodeId);
        if (!node) return;
        this.reputation.markOpenCodeFailed(node.id, node.server, kind, cooldownUntil, undefined,
            openCodeReputationKey(model, useOpenCodeCli));
        this.emitStatus();
        await this.saveReputation();
    }

    private async probeOpenCodeThroughNode(
        node: { id: string; server: string },
        opts: { endpoint: string; model: string; useOpenCodeCli?: boolean; apiKey?: string | null; apiStyle?: ApiStyle; sessionId?: string },
        signal: AbortSignal,
    ): Promise<ProxyProbeResult> {
        const proxyUrl = this.getMuxProxyUrl(node.id === 'DIRECT' ? 'direct' : muxUserForNode(node.id));
        if (!proxyUrl) return { ok: false, kind: 'dead' };
        if (opts.useOpenCodeCli) {
            return await this.opts.probeOpenCodeCli?.({
                model: opts.model,
                proxyUrl,
                signal,
            }).catch(() => ({ ok: false })) ?? { ok: false };
        }
        const req = buildOpenCodeProbeRequest({
            endpoint: opts.endpoint,
            model: opts.model,
            apiKey: opts.apiKey,
            apiStyle: opts.apiStyle,
            sessionId: opts.sessionId,
        });
        const agent = new ProxyAgent(proxyUrl);
        const start = Date.now();
        try {
            const res = await proxyFetch(req.url, {
                ...req.init,
                dispatcher: agent,
                signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
            });
            const latencyMs = Date.now() - start;
            const body = await res.text().catch(() => '');
            const verdict = classifyOpenCodeProbeResponse({
                endpoint: opts.endpoint,
                status: res.status,
                body,
                retryAfterHeader: res.headers.get('retry-after'),
            });
            if (verdict.ok) {
                return { ok: true, latencyMs };
            }
            return {
                ok: false,
                latencyMs,
                kind: verdict.kind,
                cooldownUntil: verdict.cooldownUntil,
            };
        } catch {
            return signal.aborted ? { ok: false } : { ok: false, kind: 'dead' };
        } finally {
            await agent.close().catch(() => undefined);
        }
    }

    private async probeUrlThroughNode(
        node: { id: string; server: string },
        targetUrl: string,
        mode: 'geo' | 'general',
        signal: AbortSignal,
    ): Promise<{ ok: boolean; latencyMs?: number | null; kind?: 'geo_blocked' | 'dead' }> {
        const proxyUrl = this.getMuxProxyUrl(muxUserForNode(node.id));
        if (!proxyUrl) return { ok: false, kind: 'dead' };
        const agent = new ProxyAgent(proxyUrl);
        const start = Date.now();
        try {
            const res = await proxyFetch(targetUrl, {
                method: 'GET',
                redirect: 'manual',
                dispatcher: agent,
                signal: AbortSignal.any([signal, AbortSignal.timeout(4_500)]),
            });
            const latencyMs = Date.now() - start;
            const body = res.status >= 400 ? (await res.text().catch(() => '')).slice(0, 1200) : '';
            if (mode === 'geo') {
                const geo = classifyGeoBlockRotatableError({ endpoint: targetUrl, status: res.status, body });
                if (geo.rotatable) {
                    return { ok: false, latencyMs, kind: 'geo_blocked' };
                }
            }
            // Any non-5xx / non-geo-blocked response (including 401/404 from an API base) confirms clean reachability.
            return res.status < 500
                ? { ok: true, latencyMs }
                : { ok: false, latencyMs, kind: 'dead' };
        } catch {
            return signal.aborted ? { ok: false } : { ok: false, kind: 'dead' };
        } finally {
            await agent.close().catch(() => undefined);
        }
    }

    async huntWorkingNode(input: {
        target: 'opencode' | 'geo' | 'general';
        reason: HuntReason;
        endpoint?: string;
        model?: string;
        useOpenCodeCli?: boolean;
        apiKey?: string | null;
        apiStyle?: ApiStyle;
        sessionId?: string;
        failedNodeId?: string;
        failedNodeName?: string;
        failedKind?: 'rate_limited' | 'geo_blocked' | 'dead';
        failedCooldownUntil?: number;
        /** On manual hunts ("Next clean IP"), skip the active node without poisoning its reputation. */
        excludeCurrentNode?: boolean;
        threadId?: string;
        signal?: AbortSignal;
        /** Whether to update XRATU-OPENCODE or XRATU-DEFAULT group immediately when found. */
        applyToGroup?: boolean;
        wallClockMs?: number;
    }, enqueuedAt = Date.now()): Promise<HuntOutcome> {
        await this.retryLockedVault();
        if (!this.isRunning()) {
            const started = await this.ensureCoreRunning();
            if (!started) {
                return { found: false, tested: 0, total: 0, reason: 'core_not_running' };
            }
        }
        const appliesToGroup = input.applyToGroup !== false;
        const revision = this.routeRevision;
        if (this.activeHunt) {
            // An interactive manual OpenCode hunt preempts a background automatic OpenCode hunt
            // so the user never stalls behind a long automatic pool scan.
            if (input.target === 'opencode' && input.reason === 'manual'
                && this.activeHuntTarget === 'opencode' && this.activeHuntReason !== 'manual') {
                this.openCodeHuntAbort?.abort();
            }
            // Different models, threads and probe runtimes must never share a result.
            await new Promise<void>((resolve) => {
                const finish = () => { input.signal?.removeEventListener('abort', finish); resolve(); };
                input.signal?.addEventListener('abort', finish, { once: true });
                if (input.signal?.aborted) finish();
                void this.activeHunt!.then(finish, finish);
            });
            if (input.signal?.aborted || (input.target === 'opencode' && this.routeRevision !== revision)) {
                return { found: false, tested: 0, total: 0, reason: 'aborted' };
            }
            return this.huntWorkingNode(input, enqueuedAt);
        }

        const cancellation = input.target === 'opencode' ? new AbortController() : undefined;
        this.openCodeHuntAbort = cancellation;
        this.activeHuntReason = input.reason;
        this.activeHuntTarget = input.target;
        const run = async (): Promise<HuntOutcome> => {
            const nodes = this.allNodes();
            const probeModel = input.target === 'opencode' ? normalizeOpenCodeModelSlug(input.model) : undefined;
            const key = probeModel ? openCodeReputationKey(probeModel, input.useOpenCodeCli) : undefined;
            const endpoint = input.endpoint?.trim()
                || (input.target === 'opencode' ? 'https://opencode.ai/zen/v1' : 'https://www.gstatic.com/generate_204');
            let targetHost = '';
            try {
                targetHost = new URL(endpoint).hostname.toLowerCase();
            } catch {
                targetHost = '';
            }

            const currentActiveNode = input.target === 'opencode'
                ? ((this.opencodeNodeId === 'DIRECT' || (!this.opencodeNodeId && !this.activeNodeId && nodes.length === 0))
                    ? OPENCODE_DIRECT_CANDIDATE
                    : nodes.find((n) => n.id === (this.opencodeNodeId ?? this.activeNodeId)))
                : nodes.find((n) => n.id === this.activeNodeId);

            // Include Direct (no proxy) as a real candidate for OpenCode Smart probing.
            const candidatePool = input.target === 'opencode'
                ? [
                    ...nodes.map((n) => ({ id: n.id, name: n.name, server: n.server, region: n.region, enabled: n.enabled })),
                    { ...OPENCODE_DIRECT_CANDIDATE },
                ]
                : nodes.map((n) => ({ id: n.id, name: n.name, server: n.server, region: n.region, enabled: n.enabled }));

            // Only record failure & cooldown when a real failure occurred (never poison an untested/clean node on manual click).
            const shouldRecordFailure = input.reason !== 'manual' || Boolean(input.failedNodeId);
            const failedNode = shouldRecordFailure
                ? (input.failedNodeId
                    ? candidatePool.find((n) => n.id === input.failedNodeId)
                    : currentActiveNode)
                : undefined;

            if (failedNode) {
                if (input.target === 'opencode') {
                    this.reputation.markOpenCodeFailed(
                        failedNode.id,
                        failedNode.server,
                        input.failedKind ?? 'rate_limited',
                        input.failedCooldownUntil,
                        undefined,
                        key,
                    );
                } else if (input.target === 'geo' && targetHost) {
                    this.reputation.markGeoBlocked(failedNode.id, failedNode.server, targetHost, nodes);
                } else if (input.failedKind === 'dead') {
                    this.reputation.recordLatency(failedNode.id, failedNode.server, null);
                }
            }

            const excludeNodeId = failedNode?.id
                ?? (input.excludeCurrentNode ? currentActiveNode?.id : undefined);
            const fromNodeName = input.failedNodeName
                ?? failedNode?.name
                ?? (input.excludeCurrentNode ? currentActiveNode?.name : null)
                ?? null;
            let switched: HuntProgress | undefined;
            const onProgress = (p: HuntProgress) => {
                if (input.target === 'opencode' && this.routeRevision !== revision) return;
                const activity: ProxyHuntActivity = {
                    active: p.state === 'hunting',
                    target: input.target,
                    phase: p.state,
                    fromNodeName,
                    toNodeName: p.activeNodeName ?? null,
                    tested: p.tested,
                    total: p.total,
                    ...(p.message ? { message: p.message } : {}),
                    updatedAt: Date.now(),
                    ...(probeModel ? { model: probeModel } : {}),
                    ...(input.threadId ? { threadId: input.threadId } : {}),
                };
                this.setHuntActivity(
                    activity,
                    p.state === 'switched' ? 5_000 : p.state === 'exhausted' || p.state === 'error' ? 7_000 : undefined,
                );
            };

            const useOpenCodeCli = input.target === 'opencode' && input.useOpenCodeCli === true;
            const eligibleOpenCodeCount = input.target === 'opencode'
                ? this.reputation.selectUniqueCandidates(candidatePool, {
                    mode: 'opencode',
                    model: key,
                    excludeNodeId,
                }).length
                : 0;
            const queueElapsedMs = Math.max(0, Date.now() - enqueuedAt);
            const openCodeMaxBudgetMs = input.reason === 'manual'
                ? (useOpenCodeCli ? 14 * 60_000 : 270_000)
                : (useOpenCodeCli ? 4 * 60_000 : 120_000);
            const baseBudgetMs = input.wallClockMs ?? (input.target === 'opencode'
                ? Math.min(
                    openCodeMaxBudgetMs,
                    Math.max(
                        input.reason === 'manual' ? 135_000 : 45_000,
                        Math.ceil(eligibleOpenCodeCount / (useOpenCodeCli ? 3 : 4)) * (useOpenCodeCli ? 30_000 : 12_000),
                    ),
                )
                : 20_000);
            const remainingBudgetMs = input.wallClockMs !== undefined
                ? input.wallClockMs
                : Math.max(3_000, baseBudgetMs - queueElapsedMs);
            const outcome = await runSmartNodeHunt({
                mode: input.target,
                reason: input.reason,
                targetLabel: input.target === 'opencode' ? (probeModel ?? 'OpenCode') : (targetHost || 'target'),
                model: key,
                targetHost,
                nodes: candidatePool,
                reputation: this.reputation,
                failedNodeId: excludeNodeId,
                failedNodeName: fromNodeName ?? undefined,
                concurrency: useOpenCodeCli ? 3 : 4,
                wallClockMs: remainingBudgetMs,
                signal: cancellation && input.signal ? AbortSignal.any([input.signal, cancellation.signal])
                    : cancellation?.signal ?? input.signal,
                precheckDelay: (node, sig) => (
                    node.id === 'DIRECT'
                        ? Promise.resolve(1)
                        : this.testNodeDelay(node.id, sig, 'https://www.gstatic.com/generate_204', 2_500)
                ),
                probeNode: (node, sig) => {
                    if (input.target === 'opencode') {
                        return this.probeOpenCodeThroughNode(node, {
                            endpoint: isOpenCodeHost(endpoint) ? endpoint : 'https://opencode.ai/zen/v1',
                            model: probeModel || 'big-pickle',
                            useOpenCodeCli,
                            apiKey: input.apiKey,
                            apiStyle: input.apiStyle,
                            sessionId: input.sessionId,
                        }, sig);
                    }
                    return this.probeUrlThroughNode(node, endpoint, input.target, sig);
                },
                onProgress: progress => {
                    if (progress.state === 'switched') switched = progress;
                    else onProgress(progress);
                },
            });

            if (input.target === 'opencode' && this.routeRevision !== revision) {
                await this.saveReputation();
                return { ...outcome, found: false, nodeId: undefined, reason: 'aborted' };
            }
            let committed = false;
            if (outcome.found && outcome.nodeId && appliesToGroup) {
                if (cancellation?.signal.aborted || input.signal?.aborted) return { found: false, reason: 'aborted', tested: outcome.tested, total: outcome.total };
                if (input.target === 'opencode') {
                    if (!await this.selectGroupProxy('XRATU-OPENCODE', outcome.nodeId)) {
                        onProgress({ state: 'error', targetLabel: probeModel ?? 'OpenCode', reason: input.reason,
                            tested: outcome.tested, total: outcome.total });
                        await this.saveReputation();
                        return { found: false, reason: 'core_not_running', tested: outcome.tested, total: outcome.total };
                    }
                    committed = true;
                    if (this.routeRevision !== revision) {
                        // Newer route PUTs queue after this commit and retain their own pointer.
                        await this.saveReputation();
                        return outcome;
                    }
                    await this.closeConnectionsForUserHost('opencode', 'opencode.ai');
                } else {
                    this.activeNodeId = outcome.nodeId;
                    const cfg = this.builtinConfig();
                    await this.opts.saveBuiltinConfig({ ...cfg, activeNodeId: outcome.nodeId });
                    await this.selectGroupProxy('XRATU-DEFAULT', outcome.nodeId);
                    committed = true;
                }
            }

            if (switched) onProgress(switched);
            await this.saveReputation();
            if (!committed && (cancellation?.signal.aborted || input.signal?.aborted)) {
                return { found: false, reason: 'aborted', tested: outcome.tested, total: outcome.total };
            }
            this.emitStatus();
            return outcome;
        };

        const promise = run().finally(() => {
            this.activeHunt = null;
            this.activeHuntReason = null;
            this.activeHuntTarget = null;
            this.openCodeHuntAbort = undefined;
        });
        this.activeHunt = promise;
        return promise;
    }

    // ── Auto-Refresh Scheduler ────────────────────────────────────────────────

    private scheduleAutoRefresh(): void {
        clearInterval(this.autoUpdateTimer);
        this.autoUpdateTimer = undefined;
        const hours = this.builtinConfig().autoUpdateHours;
        if (!hours || hours <= 0) return;
        const intervalMs = Math.max(1, hours) * 60 * 60 * 1000;
        this.autoUpdateTimer = setInterval(() => {
            if (isOfflineMode()) return;
            for (const sub of this.subscriptions) {
                if (sub.enabled && sub.sourceType === 'url') {
                    void this.refreshSubscription(sub.id).catch(() => undefined);
                }
            }
        }, intervalMs);
        this.autoUpdateTimer.unref?.();
    }

    // ── Status Snapshot & Push Event ──────────────────────────────────────────

    getStatus(): BuiltInProxyStatus {
        const netCfg = this.opts.getNetworkConfig();
        const cfg = normalizeBuiltinProxyConfig(netCfg.builtin);
        const subscriptions: ProxySubscriptionView[] = this.subscriptions.map((sub) => ({
            id: sub.id,
            name: sub.name,
            sourceType: sub.sourceType,
            maskedSource: sub.maskedSource,
            enabled: sub.enabled,
            fetchRoute: sub.fetchRoute,
            nodeCount: sub.nodes.length,
            lastUpdatedAt: sub.lastUpdatedAt,
            ...(sub.lastError ? { lastError: sub.lastError } : {}),
            ...(sub.uploadBytes !== undefined ? { uploadBytes: sub.uploadBytes } : {}),
            ...(sub.downloadBytes !== undefined ? { downloadBytes: sub.downloadBytes } : {}),
            ...(sub.totalBytes !== undefined ? { totalBytes: sub.totalBytes } : {}),
            ...(sub.expireAt !== undefined ? { expireAt: sub.expireAt } : {}),
        }));

        const now = Date.now();
        const nodes = this.allNodes().map((node): ProxyNodeView => {
            const rep = this.reputation.get(node.id, node.server);
            const state = this.reputation.getOpenCodeModelStatus(node.id, undefined, now);
            const models: NonNullable<ProxyNodeView['opencodeModels']> = {};
            for (const [key, entry] of Object.entries(rep.opencodeModels ?? {})) {
                const result = this.reputation.getOpenCodeModelStatus(node.id, key, now);
                if (result.status === 'unknown') continue;
                models[key] = {
                    status: result.status,
                    cooldownUntil: result.cooldownUntil ?? null,
                    ...(result.status === 'clean' && entry.lastSuccessAt
                        ? { validUntil: entry.lastSuccessAt + OPEN_CODE_CLEAN_TTL_MS } : {}),
                };
            }
            return {
                id: node.id, subscriptionId: node.subscriptionId, name: node.name,
                protocol: node.protocol, region: node.region ?? '', serverMasked: maskServerHost(node.server),
                enabled: node.enabled, latencyMs: rep.latencyMs ?? null, testedAt: rep.lastTestedAt ?? null,
                opencodeStatus: state.status, cooldownUntil: state.cooldownUntil ?? null,
                ...(Object.keys(models).length ? { opencodeModels: models } : {}),
                ...(rep.geoBlockedHosts.length ? { geoBlockedHosts: rep.geoBlockedHosts.slice(0, 16) } : {}),
            };
        });

        const activeNode = this.getNodeById(this.activeNodeId) ?? this.getNodeById(this.pickPreferredNode(this.allNodes()));
        const ocNode = this.opencodeNodeId === 'DIRECT'
            ? { id: 'DIRECT', name: 'Direct' }
            : (this.getNodeById(this.opencodeNodeId) ?? activeNode);

        const bindInterface = this.effectiveBindInterface();
        const vpnCoexistence: BuiltInProxyStatus['vpnCoexistence'] =
            bindInterface
                ? 'isolated'
                : this.uplinkInfo?.hasVpnTunnel
                    ? 'unisolated'
                    : this.systemProxyDetected
                        ? 'isolated'
                        : 'direct';

        return {
            coreState: this.coreState,
            coreVersion: this.coreVersion,
            corePath: this.corePath,
            coreError: this.coreError,
            pendingReload: this.pendingReload,
            ports: this.getPorts(),
            mode: netCfg.proxyMode,
            offline: netCfg.offline,
            systemProxyDetected: this.systemProxyDetected,
            activeNodeId: activeNode?.id ?? null,
            activeNodeName: activeNode?.name ?? null,
            opencodeNodeId: ocNode?.id ?? null,
            opencodeNodeName: ocNode?.name ?? null,
            subsystemDefaults: { ...cfg.subsystemDefaults },
            builtinConfig: {
                activeNodeId: activeNode?.id ?? null,
                foreignThreadRoute: cfg.foreignThreadRoute,
                iranianThreadRoute: cfg.iranianThreadRoute,
                opencodeFreeThreadRoute: cfg.opencodeFreeThreadRoute,
                iranDirectBypass: cfg.iranDirectBypass,
                opencodeSmartRotation: cfg.opencodeSmartRotation,
                geoBlockAutoRotation: cfg.geoBlockAutoRotation,
                fragmentMode: cfg.fragmentMode,
                customBinaryPath: cfg.customBinaryPath,
                autoUpdateHours: cfg.autoUpdateHours,
                subsystemDefaults: { ...cfg.subsystemDefaults },
                disabledNodeIds: [...cfg.disabledNodeIds],
            },
            subscriptions,
            nodes,
            hunt: this.huntActivity ? { ...this.huntActivity } : null,
            vaultMode: this.vaultMemoryOnly || !this.opts.keyring ? 'memory' : 'keyring',
            vaultState: this.vaultState,
            uplinkInterface: bindInterface,
            vpnCoexistence,
        };
    }

    emitStatus(): void {
        this.opts.emitEvent({ type: 'proxyStateChanged', status: this.getStatus() });
    }

    async shutdown(): Promise<void> {
        this.stopping = true;
        clearTimeout(this.huntClearTimer);
        clearInterval(this.autoUpdateTimer);
        this.stopUplinkWatcher();
        await this.saveReputation();
        await this.stopCore();
        await this.controllerAgent.close().catch(() => undefined);
    }
}

export { defaultBuiltinProxyConfig };
