import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
    apiModeLimitSchema,
    BLOCKED_EXTERNAL_RPC_COMMANDS,
    canGrantScopes,
    clampModeToLimit,
    hasMcpAccess,
    hasRpcScope,
    isModeWithinLimit,
    narrowModeLimit,
    READ_ONLY_BROWSER_ACTIONS,
    type ApiModeLimit,
    type ApiScope,
    type ExternalApiCapabilities,
    type ExternalApiConfig,
    type ExternalApiStatus,
} from '../shared/api-contracts';
import { command as commandSchema, type Command, type Reply } from '../shared/contracts';
import type { ServiceEvent } from '../shared/thread-contracts';
import { XRATU_APP_VERSION } from '../shared/version';
import {
    clearRuntimeState,
    ExternalApiAuthStore,
    writeRuntimeState,
    type AuthenticatedCaller,
} from './external-api-auth';
import { ExternalMcpServer } from './external-mcp-server';
import type { ExternalCallContext } from './service-core';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const BODY_READ_TIMEOUT_MS = 30_000;
const EVENT_RING_LIMIT = 512;
const MAX_SSE_CLIENTS = 64;
const MAX_SSE_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_SETTIMEOUT_MS = 2_147_483_647;
const SSE_HEARTBEAT_MS = 15_000;
const MAX_CALLER_DEPTH = 4;
const APP_VERSION = XRATU_APP_VERSION;

/**
 * Exhaustive compile-time scope map for every Command in desktop/shared/contracts.ts.
 * TypeScript enforces that every new command added to `Command` is explicitly classified here.
 */
const COMMAND_SCOPE_MAP: Record<Command['type'], ApiScope> = {
    // -- Read-only queries --
    read: 'read',
    browseFolders: 'read',
    listDirectory: 'read',
    readFileContent: 'read',
    listWorkspaceFiles: 'read',
    listAttention: 'read',
    listBackgroundJobs: 'read',
    readThread: 'read',
    listThreads: 'read',
    searchThreads: 'read',
    listHistory: 'read',
    readHistory: 'read',
    getNetworkState: 'read',
    detectLocalProxies: 'read',
    testNetworkRoute: 'read',
    proxyGetStatus: 'read',
    gitStatus: 'read',
    gitBranches: 'read',
    gitDiff: 'read',
    listWorktrees: 'read',
    terminalList: 'read',
    searchProjectContent: 'read',
    detectProjectScripts: 'read',
    listMcpState: 'read',
    loadMcpMarketplace: 'read',
    detectMcpInstall: 'read',
    listSkills: 'read',
    readSkill: 'read',
    getInstructions: 'read',
    getRulesAndMemory: 'read',
    listHooks: 'read',
    listSlashCommands: 'read',
    detectCliEngines: 'read',
    antigravityAuthStatus: 'read',
    listAgentProfiles: 'read',
    readAgentProfile: 'read',
    listChildSessions: 'read',
    getUsageState: 'read',
    listPullRequests: 'read',
    listDownloads: 'read',
    listRoutines: 'read',
    oauthGetState: 'read',
    getAppUpdateState: 'read',

    // -- Operational workbench & agent commands --
    open: 'operate',
    openScratch: 'operate',
    select: 'operate',
    removeProject: 'operate',
    newThread: 'operate',
    selectThread: 'operate',
    markThreadRead: 'operate',
    renameThread: 'operate',
    deleteThread: 'operate',
    setComposerModel: 'operate',
    startTurn: 'operate',
    stopTurn: 'operate',
    decideEdit: 'operate',
    restoreEdit: 'operate',
    decideApproval: 'operate',
    revokeSessionGrant: 'operate',
    steerTurn: 'operate',
    updateQueuedTurn: 'operate',
    backgroundTerminal: 'operate',
    compactThread: 'operate',
    rewindThread: 'operate',
    answerQuestion: 'operate',
    answerSecretRequest: 'admin',
    dismissPromptSuggestion: 'operate',
    manageThreadGoal: 'operate',
    startCliReview: 'operate',
    updateLiveSessionOptions: 'operate',
    updateLimitRecovery: 'operate',
    killBackgroundJob: 'operate',
    inspectModels: 'operate',
    inspectConnectionModels: 'operate',
    refreshCliQuota: 'operate',
    proxyFindWorkingNode: 'operate',
    proxySetThreadRoute: 'operate',
    proxySetDownloadRoute: 'operate',
    gitCheckout: 'operate',
    gitStage: 'operate',
    gitCommit: 'operate',
    createWorktree: 'operate',
    removeWorktree: 'operate',
    createChildSession: 'operate',
    sendChildSession: 'operate',
    stopChildSession: 'operate',
    reportChildSession: 'operate',
    forkThread: 'operate',
    organizeThread: 'operate',
    initGitProject: 'operate',
    cloneGitProject: 'operate',
    browserCommand: 'operate',
    linkPullRequest: 'operate',
    unlinkPullRequest: 'operate',
    refreshPullRequest: 'operate',
    watchPullRequest: 'operate',
    startDownload: 'operate',
    downloadAction: 'operate',
    saveRoutine: 'operate',
    deleteRoutine: 'operate',
    toggleRoutine: 'operate',
    runRoutineNow: 'operate',
    checkAppUpdates: 'operate',

    // -- Blocked from external HTTP RPC (listed here for exhaustive type checking) --
    terminalCreate: 'admin',
    terminalWrite: 'admin',
    terminalResize: 'admin',
    terminalKill: 'admin',
    shutdown: 'admin',
    saveExternalApiConfig: 'admin',
    prepareAppUpdateInstall: 'admin',

    // -- Administrative configuration, credentials, hooks, MCP servers & tokens --
    setLocale: 'admin',
    setAppearance: 'admin',
    setUiZoom: 'admin',
    saveModel: 'admin',
    saveProvider: 'admin',
    saveConnection: 'admin',
    deleteConnection: 'admin',
    setActiveConnection: 'admin',
    setProjectModelOverride: 'admin',
    discoverLocalRuntimes: 'admin',
    setModelPreferences: 'admin',
    saveNetworkConfig: 'admin',
    proxyAddSubscription: 'admin',
    proxyRefreshSubscription: 'admin',
    proxyRemoveSubscription: 'admin',
    proxyToggleSubscription: 'admin',
    proxySelectDefaultNode: 'admin',
    proxyToggleNode: 'admin',
    proxyTestNodes: 'admin',
    proxySetSubsystemRoute: 'admin',
    proxyApplyPendingReload: 'admin',
    proxyRestartCore: 'admin',
    proxyScanExternalClients: 'admin',
    proxyCommitExternalImport: 'admin',
    previewHistory: 'admin',
    commitHistory: 'admin',
    saveProjectScripts: 'admin',
    saveProjectApprovalRules: 'admin',
    saveMcpServers: 'admin',
    restartMcpServer: 'admin',
    toggleSkill: 'admin',
    updateProject: 'admin',
    browseSkills: 'admin',
    previewSkill: 'admin',
    installSkill: 'admin',
    createSkill: 'admin',
    saveSkill: 'admin',
    deleteSkill: 'admin',
    saveGlobalInstructions: 'admin',
    saveMemory: 'admin',
    saveHooks: 'admin',
    testHook: 'admin',
    setProjectTrust: 'admin',
    installOpenCodeEngine: 'admin',
    cancelOpenCodeInstall: 'admin',
    installAntigravityEngine: 'admin',
    cancelAntigravityInstall: 'admin',
    removeAntigravityEngine: 'admin',
    antigravityAuthStart: 'admin',
    antigravityAuthSubmit: 'admin',
    antigravityAuthCancel: 'admin',
    antigravityAuthLogout: 'admin',
    consumeCliResetCredit: 'admin',
    saveEngineConfig: 'admin',
    createAgentProfile: 'admin',
    saveAgentProfile: 'admin',
    deleteAgentProfile: 'admin',
    saveResilienceConfig: 'admin',
    saveDesktopPrefs: 'admin',
    saveModelPricing: 'admin',
    removeModelPricing: 'admin',
    saveGatewayRate: 'admin',
    clearUsageHistory: 'admin',
    oauthStartSignIn: 'admin',
    oauthSubmitManualCode: 'admin',
    oauthCancelSignIn: 'admin',
    oauthSignOut: 'admin',
    getExternalApiState: 'admin',
    createApiToken: 'admin',
    revokeApiToken: 'admin',
    downloadAppUpdate: 'admin',
    pauseAppUpdate: 'admin',
    cancelAppUpdate: 'admin',
};

/** Explicit allowlist of non-read commands safe under `effectiveLimit === 'plan'`. */
function isAllowedUnderPlanMode(cmd: Command): boolean {
    if (COMMAND_SCOPE_MAP[cmd.type] === 'read') {
        if (cmd.type === 'listMcpState' && cmd.connect) return false;
        return true;
    }
    switch (cmd.type) {
        case 'startTurn':
            return !cmd.mode || cmd.mode === 'plan';
        case 'newThread':
        case 'selectThread':
        case 'markThreadRead':
        case 'stopTurn':
        case 'answerQuestion':
        case 'dismissPromptSuggestion':
            return true;
        case 'decideApproval':
            return !Object.values(cmd.decisions).some(Boolean) && !cmd.sessionApprove && !cmd.allowProject;
        case 'decideEdit':
            return cmd.approve === false;
        case 'browserCommand':
            return READ_ONLY_BROWSER_ACTIONS.has(cmd.action);
        default:
            return false;
    }
}

export interface ExternalApiServerHost {
    readonly dataDir: string;
    readonly headless?: boolean;
    readonly nativeHostPid?: number;
    handle(command: Command, external?: ExternalCallContext, signal?: AbortSignal): Promise<Reply>;
    subscribeEvents(listener: (event: ServiceEvent) => void): () => void;
    getCurrentEventSeq(): number;
    getCapabilities(): ExternalApiCapabilities;
    getActiveTurnMode?(projectId: string, sessionId: string, runId?: string): ApiModeLimit | undefined;
}

interface SseClient {
    readonly res: http.ServerResponse;
    readonly callerId: string;
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly heartbeat: ReturnType<typeof setInterval>;
    readonly expiresAt?: number;
    expiryTimer?: ReturnType<typeof setTimeout>;
}

function parseBearer(header: string | undefined): string | undefined {
    if (!header) return undefined;
    const trimmed = header.trim();
    if (trimmed.length < 7 || trimmed.slice(0, 6).toLowerCase() !== 'bearer' || !/^\s$/.test(trimmed[6]!)) {
        return undefined;
    }
    const token = trimmed.slice(7).trim();
    return token || undefined;
}

function isLoopbackHostHeader(host: string | undefined, expectedPort?: number): boolean {
    if (!host) return false;
    const clean = host.trim().toLowerCase();
    const match = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/.exec(clean);
    if (!match) return false;
    if (match[2] && expectedPort !== undefined && Number.parseInt(match[2], 10) !== expectedPort) {
        return false;
    }
    return true;
}

function eventMatchesFilter(event: ServiceEvent, projectId?: string, sessionId?: string): boolean {
    if (!projectId && !sessionId) return true;
    const rec = event as Record<string, unknown>;
    const evProject = typeof rec.projectId === 'string'
        ? rec.projectId
        : (event.type === 'threadUpdated' ? event.thread.projectId : undefined);
    const evSession = typeof rec.sessionId === 'string'
        ? rec.sessionId
        : (event.type === 'threadUpdated' ? event.thread.sessionId : undefined);
    if (projectId && evProject !== projectId) return false;
    if (sessionId && evSession !== sessionId) return false;
    return true;
}

function readRequestBody(
    req: http.IncomingMessage,
): Promise<{ ok: true; text: string } | { ok: false; status: number; error: string }> {
    return new Promise((resolve) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        let settled = false;
        const finish = (result: { ok: true; text: string } | { ok: false; status: number; error: string }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        const timer = setTimeout(() => {
            req.destroy();
            finish({ ok: false, status: 408, error: 'Request body timed out.' });
        }, BODY_READ_TIMEOUT_MS);
        req.on('data', (chunk: Buffer) => {
            if (settled) return;
            bytes += chunk.byteLength;
            if (bytes > MAX_BODY_BYTES) {
                req.destroy();
                finish({ ok: false, status: 413, error: 'Payload too large.' });
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => finish({ ok: true, text: Buffer.concat(chunks).toString('utf8') }));
        req.on('error', () => finish({ ok: false, status: 400, error: 'Request stream failed.' }));
    });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
    if (res.writableEnded || res.destroyed) return;
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Cache-Control': 'no-store',
        ...(extraHeaders ?? {}),
    });
    res.end(payload);
}

export class ExternalApiServer {
    readonly auth: ExternalApiAuthStore;
    private readonly mcp: ExternalMcpServer;
    private server?: http.Server;
    private config: ExternalApiConfig;
    private runningPort?: number;
    private lastError?: string;
    private readonly sseClients = new Set<SseClient>();
    private readonly eventRing: ServiceEvent[] = [];
    private unsubscribeEvents?: () => void;
    private unsubscribeRevocations?: () => void;
    private lifecycleQueue: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly host: ExternalApiServerHost,
        initialConfig: ExternalApiConfig,
    ) {
        this.config = initialConfig;
        this.auth = new ExternalApiAuthStore(host.dataDir);
        this.mcp = new ExternalMcpServer(host);
    }

    private enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> {
        const task = this.lifecycleQueue.then(fn);
        this.lifecycleQueue = task.catch(() => undefined);
        return task;
    }

    configure(next: ExternalApiConfig): Promise<ExternalApiStatus> {
        return this.enqueueLifecycle(async () => {
            const prev = this.config;
            this.config = next;
            this.lastError = undefined;
            if (!next.enabled) {
                await this.stopInternal();
                return this.getStatus();
            }
            if (!next.allowLocalAutoAuth) {
                this.disconnectCallerStreams('local-auto');
            }
            const needRestart = !this.server || prev.port !== next.port;
            if (needRestart) {
                await this.stopInternal();
                await this.startInternal();
            } else if (this.runningPort) {
                await this.persistState(this.runningPort);
            }
            return this.getStatus();
        });
    }

    start(): Promise<void> {
        return this.enqueueLifecycle(() => this.startInternal());
    }

    stop(): Promise<void> {
        return this.enqueueLifecycle(() => this.stopInternal());
    }

    private closeSseClient(client: SseClient): void {
        if (!this.sseClients.delete(client)) return;
        clearInterval(client.heartbeat);
        if (client.expiryTimer) {
            clearTimeout(client.expiryTimer);
            client.expiryTimer = undefined;
        }
        try {
            if (!client.res.writableEnded && !client.res.destroyed) {
                client.res.end();
            }
        } catch {
            // ignore
        }
    }

    private scheduleSseClientExpiry(client: SseClient): void {
        if (client.expiresAt === undefined || !this.sseClients.has(client)) return;
        const remainingMs = client.expiresAt - Date.now();
        if (remainingMs <= 0) {
            this.closeSseClient(client);
            return;
        }
        const delay = Math.min(remainingMs, MAX_SETTIMEOUT_MS);
        client.expiryTimer = setTimeout(() => {
            client.expiryTimer = undefined;
            this.scheduleSseClientExpiry(client);
        }, delay);
        client.expiryTimer.unref();
    }

    private disconnectCallerStreams(callerId: string): void {
        for (const client of [...this.sseClients]) {
            if (client.callerId === callerId) {
                this.closeSseClient(client);
            }
        }
        this.mcp.revokeCallerSessions(callerId);
    }

    private async startInternal(): Promise<void> {
        if (this.server) return;
        this.lastError = undefined;
        if (this.config.allowLocalAutoAuth) {
            await this.auth.ensureLocalSecret();
        }

        const server = http.createServer((req, res) => {
            void this.route(req, res).catch((err) => {
                sendJson(res, 500, {
                    error: 'internal_error',
                    message: err instanceof Error ? err.message : String(err),
                });
            });
        });
        server.requestTimeout = 130_000;
        server.headersTimeout = 15_000;

        try {
            await new Promise<void>((resolve, reject) => {
                server.once('error', reject);
                server.listen(this.config.port, '127.0.0.1', () => {
                    server.off('error', reject);
                    // Keep the listener referenced in headless mode so `xratu serve` stays alive!
                    if (!this.host.headless) {
                        server.unref();
                    }
                    resolve();
                });
            });
        } catch (err) {
            this.lastError = err instanceof Error ? err.message : String(err);
            return;
        }

        if (!this.unsubscribeEvents) {
            this.unsubscribeEvents = this.host.subscribeEvents((event) => this.onServiceEvent(event));
        }
        if (!this.unsubscribeRevocations) {
            this.unsubscribeRevocations = this.auth.onRevoked((callerId) => this.disconnectCallerStreams(callerId));
        }

        const address = server.address() as AddressInfo;
        this.server = server;
        this.runningPort = address.port;
        await this.persistState(address.port);
    }

    private async stopInternal(): Promise<void> {
        for (const client of [...this.sseClients]) {
            this.closeSseClient(client);
        }
        if (this.unsubscribeEvents) {
            this.unsubscribeEvents();
            this.unsubscribeEvents = undefined;
        }
        if (this.unsubscribeRevocations) {
            this.unsubscribeRevocations();
            this.unsubscribeRevocations = undefined;
        }
        const srv = this.server;
        this.server = undefined;
        this.runningPort = undefined;
        if (srv) {
            srv.closeAllConnections?.();
            await new Promise<void>((resolve) => srv.close(() => resolve()));
        }
        await clearRuntimeState(this.host.dataDir, process.pid);
    }

    async getStatus(): Promise<ExternalApiStatus> {
        const tokens = await this.auth.listTokens();
        const origin = this.runningPort ? `http://127.0.0.1:${this.runningPort}` : undefined;
        return {
            enabled: this.config.enabled,
            running: Boolean(this.server && this.runningPort),
            ...(origin ? {
                origin,
                rpcUrl: `${origin}/v1/rpc`,
                sseUrl: `${origin}/v1/events`,
                mcpUrl: `${origin}/mcp`,
                pid: process.pid,
            } : {}),
            capabilities: this.host.getCapabilities(),
            tokens,
            ...(this.lastError ? { error: this.lastError } : {}),
        };
    }

    private async persistState(port: number): Promise<void> {
        const origin = `http://127.0.0.1:${port}`;
        await writeRuntimeState(this.host.dataDir, {
            version: 1,
            pid: process.pid,
            host: '127.0.0.1',
            port,
            origin,
            rpcUrl: `${origin}/v1/rpc`,
            sseUrl: `${origin}/v1/events`,
            mcpUrl: `${origin}/mcp`,
            startedAt: new Date().toISOString(),
            appVersion: APP_VERSION,
            ...(this.host.headless ? { headless: true } : {}),
            capabilities: this.host.getCapabilities(),
        });
    }

    private onServiceEvent(event: ServiceEvent): void {
        this.eventRing.push(event);
        if (this.eventRing.length > EVENT_RING_LIMIT) {
            this.eventRing.splice(0, this.eventRing.length - EVENT_RING_LIMIT);
        }
        if (this.sseClients.size === 0) return;
        const payload = `id: ${event.seq}\nevent: xratu\ndata: ${JSON.stringify(event)}\n\n`;
        for (const client of [...this.sseClients]) {
            if (!eventMatchesFilter(event, client.projectId, client.sessionId)) continue;
            if (client.res.destroyed || client.res.writableEnded) {
                this.closeSseClient(client);
                continue;
            }
            try {
                // Drop severely stalled slow readers instead of buffering unbounded memory.
                if (client.res.writableLength > MAX_SSE_BUFFER_BYTES) {
                    this.closeSseClient(client);
                    continue;
                }
                client.res.write(payload);
            } catch {
                this.closeSseClient(client);
            }
        }
    }

    private async authenticate(req: http.IncomingMessage): Promise<AuthenticatedCaller | undefined> {
        const token = parseBearer(req.headers.authorization);
        return this.auth.authenticate(token, {
            allowLocalAutoAuth: this.config.allowLocalAutoAuth,
            defaultModeLimit: this.config.defaultModeLimit,
        });
    }

    private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        // Block cross-origin browser CSRF and DNS rebinding attacks.
        if (req.headers.origin !== undefined) {
            sendJson(res, 403, { error: 'origin_not_allowed', message: 'Cross-origin browser access is blocked.' });
            return;
        }
        if (!isLoopbackHostHeader(req.headers.host, this.runningPort)) {
            sendJson(res, 403, { error: 'host_not_allowed', message: 'Only loopback Host headers matching this port are allowed.' });
            return;
        }

        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = url.pathname;

        // Public health/identity check (no secrets) so SDK/CLI can verify a live server before sending tokens.
        if (req.method === 'GET' && pathname === '/v1/health') {
            sendJson(res, 200, {
                ok: true,
                app: 'xratu-desktop',
                version: APP_VERSION,
                pid: process.pid,
                headless: Boolean(this.host.headless),
                ...(this.host.nativeHostPid ? { nativeHostPid: this.host.nativeHostPid } : {}),
                currentSeq: this.host.getCurrentEventSeq(),
                apiFeatures: ['detachedThreads'],
                capabilities: this.host.getCapabilities(),
            });
            return;
        }

        if (!this.config.enabled || !this.server) {
            sendJson(res, 503, { error: 'api_disabled', message: 'Xratu external API server is disabled.' });
            return;
        }

        const caller = await this.authenticate(req);
        if (!caller) {
            sendJson(res, 401, {
                error: 'unauthorized',
                message: 'Valid Xratu Bearer token is required.',
            }, { 'WWW-Authenticate': 'Bearer realm="xratu-desktop"' });
            return;
        }

        if (pathname === '/mcp') {
            if (!hasMcpAccess(caller.scopes)) {
                sendJson(res, 403, {
                    error: 'insufficient_scope',
                    message: 'Token does not grant access to /mcp.',
                });
                return;
            }
            const body = req.method === 'POST' ? await readRequestBody(req) : { ok: true as const, text: '' };
            if (!body.ok) {
                sendJson(res, body.status, { error: body.error });
                return;
            }
            if (!this.config.enabled || !this.server) {
                sendJson(res, 503, { error: 'api_disabled', message: 'Xratu external API server is disabled.' });
                return;
            }
            const freshCaller = await this.authenticate(req);
            if (!freshCaller || freshCaller.id !== caller.id || !hasMcpAccess(freshCaller.scopes)) {
                sendJson(res, 401, {
                    error: 'unauthorized',
                    message: 'Token was revoked or expired.',
                }, { 'WWW-Authenticate': 'Bearer realm="xratu-desktop"' });
                return;
            }
            await this.mcp.handleHttpRequest(req, res, body.text, freshCaller);
            return;
        }

        if (req.method === 'GET' && pathname === '/v1/events') {
            if (!hasRpcScope(caller.scopes, 'read')) {
                sendJson(res, 403, {
                    error: 'insufficient_scope',
                    message: 'Token requires "read" or "operate" scope for /v1/events.',
                });
                return;
            }
            if (caller.expiresAt !== undefined && caller.expiresAt <= Date.now()) {
                sendJson(res, 401, {
                    error: 'unauthorized',
                    message: 'Token has expired.',
                }, { 'WWW-Authenticate': 'Bearer realm="xratu-desktop"' });
                return;
            }
            if (this.sseClients.size >= MAX_SSE_CLIENTS) {
                sendJson(res, 429, {
                    error: 'too_many_streams',
                    message: `Maximum concurrent SSE streams (${MAX_SSE_CLIENTS}) reached.`,
                });
                return;
            }
            const afterSeqParam = url.searchParams.get('afterSeq') ?? req.headers['last-event-id'];
            const afterSeq = typeof afterSeqParam === 'string' ? Number.parseInt(afterSeqParam, 10) : Number.NaN;
            const projectId = url.searchParams.get('projectId') || undefined;
            const sessionId = url.searchParams.get('sessionId') || undefined;

            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache, no-store',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no',
            });
            res.write(': connected\n\n');

            if (Number.isFinite(afterSeq)) {
                const currentSeq = this.host.getCurrentEventSeq();
                const oldestSeq = this.eventRing[0]?.seq;
                const hasGap = afterSeq >= 0 && (
                    (oldestSeq !== undefined && afterSeq + 1 < oldestSeq)
                    || (oldestSeq === undefined && currentSeq > afterSeq)
                );
                if (hasGap) {
                    const gapPayload = `event: gap\ndata: ${JSON.stringify({
                        type: 'gap',
                        requestedAfterSeq: afterSeq,
                        earliestAvailableSeq: oldestSeq ?? currentSeq,
                        currentSeq,
                    })}\n\n`;
                    try {
                        if (res.destroyed || res.writableEnded || res.writableLength > MAX_SSE_BUFFER_BYTES) {
                            if (!res.writableEnded && !res.destroyed) res.end();
                            return;
                        }
                        res.write(gapPayload);
                    } catch {
                        if (!res.writableEnded && !res.destroyed) res.end();
                        return;
                    }
                }
                for (const ev of this.eventRing) {
                    if (ev.seq <= afterSeq) continue;
                    if (!eventMatchesFilter(ev, projectId, sessionId)) continue;
                    if (res.destroyed || res.writableEnded || res.writableLength > MAX_SSE_BUFFER_BYTES) {
                        try {
                            if (!res.writableEnded && !res.destroyed) res.end();
                        } catch {
                            // ignore
                        }
                        return;
                    }
                    try {
                        res.write(`id: ${ev.seq}\nevent: xratu\ndata: ${JSON.stringify(ev)}\n\n`);
                        if (res.writableLength > MAX_SSE_BUFFER_BYTES) {
                            if (!res.writableEnded && !res.destroyed) res.end();
                            return;
                        }
                    } catch {
                        try {
                            if (!res.writableEnded && !res.destroyed) res.end();
                        } catch {
                            // ignore
                        }
                        return;
                    }
                }
            }

            if (res.destroyed || res.writableEnded) return;

            const heartbeat = setInterval(() => {
                if (res.writableEnded || res.destroyed || (client.expiresAt !== undefined && Date.now() >= client.expiresAt)) {
                    this.closeSseClient(client);
                    return;
                }
                try {
                    res.write(': ping\n\n');
                } catch {
                    this.closeSseClient(client);
                }
            }, SSE_HEARTBEAT_MS);
            heartbeat.unref();

            const client: SseClient = {
                res,
                callerId: caller.id,
                projectId,
                sessionId,
                heartbeat,
                expiresAt: caller.expiresAt,
            };
            this.sseClients.add(client);
            this.scheduleSseClientExpiry(client);
            res.once('close', () => this.closeSseClient(client));
            return;
        }

        if (req.method === 'POST' && pathname === '/v1/rpc') {
            const body = await readRequestBody(req);
            if (!body.ok) {
                sendJson(res, body.status, { error: body.error });
                return;
            }
            if (!this.config.enabled || !this.server) {
                sendJson(res, 503, { error: 'api_disabled', message: 'Xratu external API server is disabled.' });
                return;
            }
            // Revalidate token after reading body so tokens revoked or expired mid-request cannot execute commands.
            const freshCaller = await this.authenticate(req);
            if (!freshCaller || freshCaller.id !== caller.id) {
                sendJson(res, 401, {
                    error: 'unauthorized',
                    message: 'Token was revoked or expired.',
                }, { 'WWW-Authenticate': 'Bearer realm="xratu-desktop"' });
                return;
            }
            const activeCaller = freshCaller;
            let rawJson: unknown;
            try {
                rawJson = JSON.parse(body.text);
            } catch {
                sendJson(res, 400, { error: 'invalid_json', message: 'Request body must be valid JSON.' });
                return;
            }
            const parsed = commandSchema.safeParse(rawJson);
            if (!parsed.success) {
                sendJson(res, 400, {
                    error: 'invalid_command',
                    message: 'Request body did not match a valid Xratu command.',
                    issues: parsed.error.issues.slice(0, 8),
                });
                return;
            }
            let cmd: Command = parsed.data;
            if (BLOCKED_EXTERNAL_RPC_COMMANDS.has(cmd.type) || (cmd.type === 'proxyScanExternalClients' && cmd.clientFolder)) {
                sendJson(res, 403, {
                    error: 'command_not_allowed',
                    message: `Command "${cmd.type}" is not permitted over external HTTP RPC.`,
                });
                return;
            }

            const requiredScope = COMMAND_SCOPE_MAP[cmd.type];
            if (!hasRpcScope(activeCaller.scopes, requiredScope)) {
                sendJson(res, 403, {
                    error: 'insufficient_scope',
                    requiredScope,
                    message: `Command "${cmd.type}" requires "${requiredScope}" scope.`,
                });
                return;
            }

            // Read-only tokens must not trigger MCP stdio subprocess launches.
            if (cmd.type === 'listMcpState' && cmd.connect && !hasRpcScope(activeCaller.scopes, 'operate')) {
                sendJson(res, 403, {
                    error: 'insufficient_scope',
                    requiredScope: 'operate',
                    message: 'listMcpState with connect:true requires "operate" scope.',
                });
                return;
            }

            // Enforce effective mode ceiling (token ceiling narrowed by optional Xratu-Mode-Limit header).
            let effectiveLimit: ApiModeLimit = activeCaller.modeLimit;
            const headerLimit = typeof req.headers['xratu-mode-limit'] === 'string'
                ? req.headers['xratu-mode-limit'].trim()
                : undefined;
            if (headerLimit) {
                const parsedHeader = apiModeLimitSchema.safeParse(headerLimit);
                if (!parsedHeader.success) {
                    sendJson(res, 400, { error: 'invalid_mode_limit', message: 'Invalid Xratu-Mode-Limit header.' });
                    return;
                }
                effectiveLimit = narrowModeLimit(effectiveLimit, parsedHeader.data);
            }

            const rawDepth = typeof req.headers['xratu-caller-depth'] === 'string'
                ? Number.parseInt(req.headers['xratu-caller-depth'], 10)
                : 0;
            const depth = Number.isFinite(rawDepth) && rawDepth >= 0 ? rawDepth : 0;
            if (depth >= MAX_CALLER_DEPTH && (cmd.type === 'startTurn' || cmd.type === 'createChildSession')) {
                sendJson(res, 403, {
                    error: 'recursion_depth_exceeded',
                    message: `Caller recursion depth limit (${MAX_CALLER_DEPTH}) exceeded.`,
                });
                return;
            }

            // Strict explicit allowlist when caller is capped at `plan` (read-only).
            if (effectiveLimit === 'plan' && !isAllowedUnderPlanMode(cmd)) {
                sendJson(res, 403, {
                    error: 'mode_limit_exceeded',
                    modeLimit: effectiveLimit,
                    message: `Command "${cmd.type}" is blocked under a "plan" mode limit.`,
                });
                return;
            }

            // Mode ceiling checks across all non-plan modes too, including live-run control.
            if (cmd.type === 'startTurn') {
                const requested = cmd.mode ?? clampModeToLimit('ask', effectiveLimit);
                if (!isModeWithinLimit(requested, effectiveLimit)) {
                    sendJson(res, 403, {
                        error: 'mode_limit_exceeded',
                        requestedMode: requested,
                        modeLimit: effectiveLimit,
                        message: `Requested mode "${requested}" exceeds caller mode limit "${effectiveLimit}".`,
                    });
                    return;
                }
                cmd = { ...cmd, mode: requested };
            } else if (cmd.type === 'steerTurn' || cmd.type === 'backgroundTerminal') {
                const activeMode = this.host.getActiveTurnMode?.(cmd.projectId, cmd.sessionId, cmd.runId);
                if (activeMode && !isModeWithinLimit(activeMode, effectiveLimit)) {
                    sendJson(res, 403, {
                        error: 'mode_limit_exceeded',
                        requestedMode: activeMode,
                        modeLimit: effectiveLimit,
                        message: `Active run mode "${activeMode}" exceeds caller mode limit "${effectiveLimit}".`,
                    });
                    return;
                }
            } else if (cmd.type === 'updateQueuedTurn' && cmd.action !== 'cancel') {
                const activeMode = this.host.getActiveTurnMode?.(cmd.projectId, cmd.sessionId, cmd.runId);
                if (activeMode && !isModeWithinLimit(activeMode, effectiveLimit)) {
                    sendJson(res, 403, {
                        error: 'mode_limit_exceeded',
                        requestedMode: activeMode,
                        modeLimit: effectiveLimit,
                        message: `Active run mode "${activeMode}" exceeds caller mode limit "${effectiveLimit}".`,
                    });
                    return;
                }
            } else if (cmd.type === 'decideEdit' && cmd.approve) {
                const activeMode = this.host.getActiveTurnMode?.(cmd.projectId, cmd.sessionId, cmd.runId);
                if (activeMode && !isModeWithinLimit(activeMode, effectiveLimit)) {
                    sendJson(res, 403, {
                        error: 'mode_limit_exceeded',
                        requestedMode: activeMode,
                        modeLimit: effectiveLimit,
                        message: `Active run mode "${activeMode}" exceeds caller mode limit "${effectiveLimit}".`,
                    });
                    return;
                }
            } else if (cmd.type === 'updateLiveSessionOptions') {
                if (cmd.mode && !isModeWithinLimit(cmd.mode, effectiveLimit)) {
                    sendJson(res, 403, {
                        error: 'mode_limit_exceeded',
                        requestedMode: cmd.mode,
                        modeLimit: effectiveLimit,
                        message: `Requested live mode "${cmd.mode}" exceeds caller mode limit "${effectiveLimit}".`,
                    });
                    return;
                }
                const activeMode = this.host.getActiveTurnMode?.(cmd.projectId, cmd.sessionId);
                if (activeMode && !isModeWithinLimit(activeMode, effectiveLimit) && !cmd.mode) {
                    sendJson(res, 403, {
                        error: 'mode_limit_exceeded',
                        requestedMode: activeMode,
                        modeLimit: effectiveLimit,
                        message: `Active run mode "${activeMode}" exceeds caller mode limit "${effectiveLimit}".`,
                    });
                    return;
                }
            } else if (cmd.type === 'decideApproval') {
                if (cmd.allowProject && !activeCaller.scopes.includes('admin')) {
                    sendJson(res, 403, {
                        error: 'insufficient_scope',
                        requiredScope: 'admin',
                        message: 'Persisting project-wide approval rules requires "admin" scope.',
                    });
                    return;
                }
                const grantsAny = Object.values(cmd.decisions).some(Boolean) || Boolean(cmd.sessionApprove) || Boolean(cmd.allowProject);
                if (grantsAny) {
                    const activeMode = this.host.getActiveTurnMode?.(cmd.projectId, cmd.sessionId, cmd.runId);
                    if (activeMode && !isModeWithinLimit(activeMode, effectiveLimit)) {
                        sendJson(res, 403, {
                            error: 'mode_limit_exceeded',
                            requestedMode: activeMode,
                            modeLimit: effectiveLimit,
                            message: `Active run mode "${activeMode}" exceeds caller mode limit "${effectiveLimit}".`,
                        });
                        return;
                    }
                }
            } else if (cmd.type === 'saveRoutine') {
                const routineMode = cmd.mode ?? 'ask';
                if (!isModeWithinLimit(routineMode, effectiveLimit)) {
                    sendJson(res, 403, {
                        error: 'mode_limit_exceeded',
                        requestedMode: routineMode,
                        modeLimit: effectiveLimit,
                        message: `Routine mode "${routineMode}" exceeds caller mode limit "${effectiveLimit}".`,
                    });
                    return;
                }
            } else if (cmd.type === 'createApiToken') {
                if (!isModeWithinLimit(cmd.modeLimit, effectiveLimit)) {
                    sendJson(res, 403, {
                        error: 'mode_limit_exceeded',
                        requestedMode: cmd.modeLimit,
                        modeLimit: effectiveLimit,
                        message: `Cannot mint a token with modeLimit "${cmd.modeLimit}" above your own limit "${effectiveLimit}".`,
                    });
                    return;
                }
                if (!canGrantScopes(activeCaller.scopes, cmd.scopes)) {
                    sendJson(res, 403, {
                        error: 'insufficient_scope',
                        message: 'Cannot mint a token with scopes you do not possess.',
                    });
                    return;
                }
            }

            if (activeCaller.expiresAt !== undefined && activeCaller.expiresAt <= Date.now()) {
                sendJson(res, 401, {
                    error: 'unauthorized',
                    message: 'Token has expired.',
                }, { 'WWW-Authenticate': 'Bearer realm="xratu-desktop"' });
                return;
            }

            const seqBefore = this.host.getCurrentEventSeq();
            const admission = new AbortController();
            const disconnected = () => { if (!res.writableEnded) admission.abort(); };
            res.once('close', disconnected);
            if (res.destroyed) admission.abort();
            let reply: Reply;
            try { reply = await this.host.handle(cmd, {
                callerId: activeCaller.id,
                scopes: activeCaller.scopes,
                modeLimit: effectiveLimit,
            }, admission.signal); } finally { res.removeListener('close', disconnected); }
            if (res.destroyed) return;
            sendJson(res, 200, reply, {
                'X-Xratu-Event-Seq': String(this.host.getCurrentEventSeq()),
                'X-Xratu-Event-Seq-Before': String(seqBefore),
            });
            return;
        }

        sendJson(res, 404, { error: 'not_found', message: `No route for ${req.method} ${pathname}.` });
    }
}
