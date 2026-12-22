import { resolveScopedThreadRoute } from './network-policy';
import { normalizeBuiltinProxyConfig } from '../shared/network';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

// Enrich macOS GUI PATH so Homebrew and user-installed CLIs/tools are discoverable.
if (process.platform === 'darwin') {
    const home = os.homedir();
    const extra = [
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/usr/local/bin',
        path.join(home, '.local', 'bin'),
        path.join(home, '.opencode', 'bin'),
        path.join(home, '.cargo', 'bin'),
        path.join(home, '.npm-global', 'bin'),
    ];
    const current = (process.env.PATH ?? '').split(':').filter(Boolean);
    const merged = [...current];
    for (const dir of extra) {
        if (!merged.includes(dir)) merged.push(dir);
    }
    process.env.PATH = merged.join(':');
}
import {
    serviceEventEnvelope,
    type Command, type Locale, type ProjectedProject, type Reply,
} from '../shared/contracts';
import {
    isAllowedModelEndpoint, isInsecureRemoteHttpEndpoint, isLocalModelEndpoint, maskApiKey,
    normalizeEndpointUrl, type SavedConnection,
} from '../shared/model-connection';
import { threadCommand, threadNavigation, type ServiceEvent, type ServiceEventPayload } from '../shared/thread-contracts';
import { historyCommand } from '../shared/history-import';
import { type CredentialReply, type CredentialRequest } from '../shared/credential-broker';
import {
    type BrowserCommandInput, type BrowserResultReply,
} from '../shared/workflow-contracts';
import {
    isModeWithinLimit,
    type ApiModeLimit,
    type ApiScope,
    type ExternalApiConfig,
    type ExternalApiStatus,
} from '../shared/api-contracts';
import { acquireProfileLock, ProfileAlreadyOwnedError, type ProfileLockHandle } from './external-api-auth';
import { ExternalApiServer } from './external-api-server';
import { canonicalFolder, ProjectStore } from './project-store';
import { listProjectDirectory, readProjectFilePreview } from './browse-project-folders';
import {
    checkoutGitBranch, cloneGitRepository, commitGitChanges, createGitWorktree, retryGitWorktreeSetup, detectProjectScripts, detectT3Scripts,
    getGitBranches, getGitFileDiff, getGitStatus, initGitRepository, listGitWorktrees, removeGitWorktree,
    searchProjectContent, stageGitFiles,
} from './git-ops';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { TOOL_POLICY } from '../../packages/engine/src/tooling/toolPolicy';
import type { ApiStyle } from '../../packages/engine/src/local/apiStyle';
import { oauthErrorValueKey } from '../../packages/engine/src/oauth/errorKeys';
import { desktopToolDefinitions } from './workspace-tools';
import { antigravityCatalogCacheKey, clearOpenCodeModelCache, detectCliEngines, isClaudeScheduledRoutineBlocked, probeOpenCodeCliModel, resolveCliEngineBinary } from './cli-engines';
import { AntigravityInstaller, getManagedAntigravityInfo, managedAntigravityRoot } from './antigravity-installer';
import { AntigravityAuthManager, verifyAntigravityAcpBinary, type AntigravityAuthRuntimeConfig } from './cli-sessions/antigravity-session';
import { OpenCodeInstaller } from './opencode-installer';
import { AppUpdater } from './app-updater';
import { buildModelsReply, discoverDesktopLocalRuntimes, inspectProviderModels } from './model-connection';
import { ModelCatalogStore } from './model-catalog-store';
import { DesktopOAuthManager } from './oauth-manager';
import {
    applyNetworkConfig, buildProxyEnvForSubprocess, getActiveNetworkConfig, getNetworkStatus, getSystemProxy,
    scanLocalProxies, setMihomoManager, testNetworkRouteNow,
} from './network-policy';
import { MihomoManager } from './mihomo-manager';
import { TerminalManager } from './terminal-manager';
import { Threads } from './threads';
import { ImportedHistory } from './history-import';
import { SkillMarketplace } from './skill-marketplace';
import { EcosystemManager } from './ecosystem-manager';
import { UsageLedger } from './usage-ledger';
import { PullRequestManager } from './pr-manager';
import { DownloadManager } from './download-manager';
import { SchedulerManager } from './scheduler-manager';

export type KeyringBrokerCommand =
    | Omit<Extract<CredentialRequest, { operation: 'seal' }>, 'id'>
    | Omit<Extract<CredentialRequest, { operation: 'unseal' }>, 'id'>;

export interface ServiceCoreOptions {
    readonly dataDirectory: string;
    readonly defaultLocale: Locale;
    readonly headless?: boolean;
    readonly nativeHostPid?: number;
    readonly hasBrowserCapability?: boolean;
    readonly hasKeyringCapability?: boolean;
    readonly externalApiOverride?: Partial<ExternalApiConfig>;
    readonly onEvent?: (event: ServiceEvent) => void;
    readonly keyring?: (command: KeyringBrokerCommand) => Promise<CredentialReply | undefined>;
    readonly browserBroker?: (
        cmd: BrowserCommandInput,
        offline: boolean,
        signal?: AbortSignal,
    ) => Promise<BrowserResultReply>;
}

export interface ExternalCallContext {
    readonly callerId: string;
    readonly scopes: readonly ApiScope[];
    readonly modeLimit: ApiModeLimit;
}

export interface XratuServiceCore {
    handle(command: Command, external?: ExternalCallContext, signal?: AbortSignal): Promise<Reply>;
    subscribeEvents(listener: (event: ServiceEvent) => void): () => void;
    getCurrentEventSeq(): number;
    getExternalApiStatus(): Promise<ExternalApiStatus>;
    ready(): Promise<void>;
    shutdown(): Promise<void>;
}

export function createXratuServiceCore(options: ServiceCoreOptions): XratuServiceCore {
const boot: [string, Locale] = [options.dataDirectory, options.defaultLocale];
const eventListeners = new Set<(event: ServiceEvent) => void>();

let eventSeq = 0;
function emitEvent(payload: ServiceEventPayload) {
    let envelope: { event: ServiceEvent };
    try {
        envelope = serviceEventEnvelope.parse({ event: { ...payload, seq: ++eventSeq } });
    } catch {
        return;
    }
    try {
        options.onEvent?.(envelope.event);
    } catch {
        // Ignore if host event sink closed during shutdown.
    }
    for (const listener of eventListeners) {
        try {
            listener(envelope.event);
        } catch {
            // Ignore subscriber errors so one listener never breaks event dispatch.
        }
    }
}

function subscribeEvents(listener: (event: ServiceEvent) => void): () => void {
    eventListeners.add(listener);
    return () => {
        eventListeners.delete(listener);
    };
}

let currentLocale = boot[1];
const store = new ProjectStore(...boot);
const skillMarketplace = new SkillMarketplace();
const ecosystem = new EcosystemManager(boot[0], {
    seal: async (ownerId, endpoint, key) => {
        const res = await keyring({ operation: 'seal', payload: { ownerId, endpoint, key } });
        return res?.outcome === 'sealed' ? res.sealed : undefined;
    },
    unseal: async (ownerId, endpoint, sealed) => {
        const res = await keyring({ operation: 'unseal', ownerId, endpoint, sealed });
        return res?.outcome === 'unsealed' ? res.key : undefined;
    },
});
const oauthManager = new DesktopOAuthManager(boot[0], {
    emitEvent,
    seal: async (ownerId, endpoint, key) => {
        const res = await keyring({ operation: 'seal', payload: { ownerId, endpoint, key } });
        return res?.outcome === 'sealed' ? res.sealed : undefined;
    },
    unseal: async (ownerId, endpoint, sealed) => {
        const res = await keyring({ operation: 'unseal', ownerId, endpoint, sealed });
        return res?.outcome === 'unsealed' ? res.key : undefined;
    },
    listOAuthConnections: () => store.listStoredConnections(),
    upsertOAuthConnection: async (input) => {
        const { reply, id } = await store.upsertOAuthConnection(input);
        return reply.status === 'ok' ? id : undefined;
    },
    deleteOAuthConnection: async (connectionId) => {
        await store.handle({ type: 'deleteConnection', connectionId });
    },
    getLocale: () => currentLocale,
});
const catalogStore = new ModelCatalogStore(boot[0]);
const opencodeInstaller = new OpenCodeInstaller(boot[0], emitEvent);
const antigravityInstaller = new AntigravityInstaller(
    boot[0],
    emitEvent,
    async (binaryPath, expectedVersion, signal) => {
        await verifyAntigravityAcpBinary(binaryPath, boot[0], expectedVersion, signal);
    },
);
const antigravityAuth = new AntigravityAuthManager(boot[0], emitEvent);
const ANTIGRAVITY_API_KEY_OWNER = 'antigravity-api-key';
const ANTIGRAVITY_API_KEY_ENDPOINT = 'https://generativelanguage.googleapis.com';
const antigravityApiKeyPath = path.join(managedAntigravityRoot(boot[0]), 'api-key.sealed.json');
let memoryAntigravityApiKey: string | undefined;

async function saveAntigravityApiKey(rawKey: string | undefined): Promise<boolean> {
    const clean = rawKey?.trim();
    if (!clean) {
        memoryAntigravityApiKey = undefined;
        await rm(antigravityApiKeyPath, { force: true }).catch(() => undefined);
        return false;
    }
    const sealed = await keyring({
        operation: 'seal',
        payload: { ownerId: ANTIGRAVITY_API_KEY_OWNER, endpoint: ANTIGRAVITY_API_KEY_ENDPOINT, key: clean },
    });
    if (sealed?.outcome === 'sealed') {
        memoryAntigravityApiKey = undefined;
        await mkdir(path.dirname(antigravityApiKeyPath), { recursive: true, mode: 0o700 });
        await writeFile(antigravityApiKeyPath, JSON.stringify({ sealed: sealed.sealed }), { mode: 0o600 });
        return true;
    }
    // Memory-only fallback when OS keyring is unavailable
    memoryAntigravityApiKey = clean;
    await rm(antigravityApiKeyPath, { force: true }).catch(() => undefined);
    return true;
}

async function readAntigravityApiKey(): Promise<string | undefined> {
    if (memoryAntigravityApiKey) return memoryAntigravityApiKey;
    try {
        const raw = JSON.parse(await readFile(antigravityApiKeyPath, 'utf8')) as { sealed?: unknown };
        if (typeof raw?.sealed !== 'string' || !raw.sealed) return undefined;
        const unsealed = await keyring({
            operation: 'unseal',
            ownerId: ANTIGRAVITY_API_KEY_OWNER,
            endpoint: ANTIGRAVITY_API_KEY_ENDPOINT,
            sealed: raw.sealed,
        });
        return unsealed?.outcome === 'unsealed' ? unsealed.key : undefined;
    } catch {
        return undefined;
    }
}

async function resolveAntigravityAuthConfig(): Promise<AntigravityAuthRuntimeConfig> {
    const cfg = await store.getEngineConfig();
    const method = cfg.antigravityAuth?.method ?? 'oauth-personal';
    const apiKey = method === 'gemini-api-key' || method === 'agent-platform'
        ? await readAntigravityApiKey()
        : undefined;
    return {
        method,
        ...(apiKey ? { apiKey } : {}),
        ...(cfg.antigravityAuth?.gcpProject ? { gcpProject: cfg.antigravityAuth.gcpProject } : {}),
        ...(cfg.antigravityAuth?.gcpLocation ? { gcpLocation: cfg.antigravityAuth.gcpLocation } : {}),
    };
}
const usageLedger = new UsageLedger(boot[0], (endpointOrHost, model) => catalogStore.resolveProviderPrice(endpointOrHost, model));
void store.listStoredConnections().then(({ connections }) => {
    const hasRemote = connections.some((c) => !isLocalModelEndpoint(c.endpoint));
    catalogStore.warmup(hasRemote);
}).catch(() => catalogStore.warmup(false));
const prManager = new PullRequestManager(boot[0], emitEvent);
const downloadManager = new DownloadManager(boot[0], emitEvent);
const appUpdater = new AppUpdater(boot[0], emitEvent);
async function browserBroker(cmd: BrowserCommandInput, offline: boolean, signal?: AbortSignal): Promise<BrowserResultReply> {
    if (options.browserBroker) {
        return options.browserBroker(cmd, offline, signal);
    }
    return {
        status: 'browserResult',
        state: {
            browserId: '',
            status: 'error',
            url: '',
            title: '',
            loading: false,
            viewport: { width: 1280, height: 800 },
            viewportMode: 'fixed',
            consoleErrors: [],
            failedRequests: [],
            error: 'Shared browser requires the Xratu app window to be running.',
        },
        error: 'Shared browser requires the Xratu app window to be running.',
    };
}

const threads = new Threads(
    boot[0],
    emitEvent,
    async (projectId, scope, label) => {
        const res = await store.addProjectApprovalRule(projectId, scope, label);
        if (res.status === 'ok') emitEvent({ type: 'snapshotChanged' });
    },
    ecosystem,
    () => store.getDisabledSkills(),
    () => store.getEngineConfig(),
    async (connectionId, model) => {
        const conn = await store.getStoredConnection(connectionId);
        if (!conn) return null;
        const resolved = await resolveConnectionAuth({
            ownerId: conn.id,
            endpoint: conn.endpoint,
            auth: conn.auth,
            oauthProviderId: conn.oauthProviderId,
            oauthStorageKey: conn.oauthStorageKey,
            isLegacyProjectScoped: false,
        });
        if (conn.auth && !resolved.key) return null;
        return {
            endpoint: conn.endpoint,
            model: model || conn.model,
            connectionId: conn.id,
            key: resolved.key,
            apiStyle: resolved.apiStyle,
            ...(resolved.authContext ? { auth: resolved.authContext } : {}),
        };
    },
    usageLedger,
    prManager,
    browserBroker,
    () => store.getDesktopPrefs(),
    downloadManager,
    catalogStore,
    async projectId => {
        const [{ connections }, effective] = await Promise.all([
            store.listStoredConnections(),
            store.resolveConnectionForProject(projectId),
        ]);
        return {
            defaultId: effective?.connectionId,
            connections: connections.map(({ id, label, providerId, model }) => ({ id, label, providerId, model })),
        };
    },
    async ({ engine, connectionId }) => {
        if (connectionId) {
            const reply = await handle({ type: 'inspectConnectionModels', connectionId, refresh: true });
            if (reply.status !== 'models') {
                throw new Error(reply.status === 'error' && reply.detail || 'Could not discover models for this connection. Check its credentials and network route.');
            }
            return { models: reply.catalog ?? reply.models.map(id => ({ id })), total: reply.totalCount };
        }
        if (!engine || engine === 'xratu') throw new Error('Provide a saved connection ID to discover Xratu provider models.');
        const reply = await handle({ type: 'detectCliEngines' });
        const cli = reply.status === 'cliEngines' ? reply.engines.find(item => item.id === engine) : undefined;
        if (!cli?.available) throw new Error(`${engine} is unavailable. Check its installation in Settings → Engines.`);
        return { models: cli.models ?? [] };
    },
    resolveAntigravityAuthConfig,
    async (projectId) => (await store.getProject(projectId))?.approvalRules ?? [],
);
let antigravityAuthMutationChain: Promise<void> = Promise.resolve();
function runAntigravityAuthMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = antigravityAuthMutationChain.then(fn, fn);
    antigravityAuthMutationChain = next.then(() => undefined, () => undefined);
    return next;
}
threads.cliSessions.configureAntigravity({
    getContext: async () => ({
        dataDir: boot[0],
        auth: await resolveAntigravityAuthConfig(),
    }),
    onModelsUpdated: (models) => {
        antigravityAuth.setAuthStatus('authenticated');
        if (models.length > 0) {
            void (async () => {
                const cfg = await store.getEngineConfig().catch(() => undefined);
                const resolved = await resolveCliEngineBinary('antigravity', cfg?.customPaths?.antigravity, boot[0]).catch(() => undefined);
                const key = antigravityCatalogCacheKey(resolved?.binaryPath, cfg);
                await catalogStore.setCliModels(key, models).catch(() => undefined);
            })();
            emitEvent({ type: 'snapshotChanged' });
        }
    },
});
const mihomoManager = new MihomoManager({
    dataDir: boot[0],
    emitEvent,
    autoStart: !options.headless,
    keyring: options.keyring ? {
        seal: async (ownerId, endpoint, key) => {
            const res = await keyring({ operation: 'seal', payload: { ownerId, endpoint, key } });
            return res?.outcome === 'sealed' ? res.sealed : undefined;
        },
        unseal: async (ownerId, endpoint, sealed) => {
            const res = await keyring({ operation: 'unseal', ownerId, endpoint, sealed });
            return res?.outcome === 'unsealed' ? res.key : undefined;
        },
    } : undefined,
    getNetworkConfig: () => getActiveNetworkConfig(),
    saveBuiltinConfig: async (nextBuiltin) => {
        const cur = getActiveNetworkConfig();
        const nextNet = { ...cur, builtin: nextBuiltin };
        const res = await store.handle({ type: 'saveNetworkConfig', config: nextNet });
        if (res.status === 'ok') {
            applyNetworkConfig(nextNet);
            emitEvent({ type: 'snapshotChanged' });
        }
    },
    getSystemProxy: () => getSystemProxy(false),
    hasActiveStreams: () => threads.hasActiveTurns() || downloadManager.hasActiveDownloads(),
    probeOpenCodeCli: async ({ model, proxyUrl, signal }) => {
        const engineCfg = await store.getEngineConfig().catch(() => undefined);
        return probeOpenCodeCliModel({
            dataDir: boot[0],
            customBinaryPath: engineCfg?.customPaths?.opencode,
            model,
            proxyUrl,
            signal,
        });
    },
});
setMihomoManager(mihomoManager);

const schedulerManager = new SchedulerManager(
    boot[0],
    emitEvent,
    async (routine) => {
        const project = await store.getProject(routine.projectId);
        if (!project) return { error: 'Project no longer exists.' };
        if (!await folderReady(project.path)) return { error: 'Project folder is unavailable.' };
        const engineCfg = await store.getEngineConfig();
        if (isClaudeScheduledRoutineBlocked(engineCfg.activeEngine, process.env)) {
            return {
                error: 'Scheduled routines are disabled for Claude Code subscription logins to prevent account bans. Switch to an API-key provider or use Claude Code native scheduling.',
            };
        }
        let endpoint = 'http://127.0.0.1:11434';
        let model: string = engineCfg.activeEngine;
        let connectionId: string | undefined;
        let key: string | undefined;
        let apiStyle: ApiStyle | undefined;
        let authContext: { subscription?: boolean; headers?: Record<string, string>; onUnauthorized?: () => Promise<string | null> } | undefined;
        if (engineCfg.activeEngine === 'xratu') {
            const resolved = await store.resolveConnectionForProject(project.id);
            if (!resolved) return { error: 'No active model connection configured.' };
            endpoint = resolved.endpoint;
            model = resolved.model;
            connectionId = resolved.connectionId;
            if (resolved.auth) {
                const auth = await resolveConnectionAuth(resolved);
                key = auth.key;
                apiStyle = auth.apiStyle;
                authContext = auth.authContext;
                if (!key) return { error: 'Provider API key is missing.' };
            }
        }
        const created = await threads.navigate(project, { type: 'newThread', projectId: project.id });
        const sessionId = 'sessionId' in created ? created.sessionId : (project.sessionId ?? null);
        if (sessionId) {
            await store.handle({ type: 'selectThread', projectId: project.id, sessionId });
            emitEvent({ type: 'threadsChanged', projectId: project.id });
        }
        const reply = await threads.handle(project, {
            type: 'startTurn',
            projectId: project.id,
            sessionId,
            runId: randomUUID(),
            endpoint,
            model,
            ...(connectionId ? { connectionId } : {}),
            mode: routine.mode,
            prompt: routine.prompt,
        }, key, apiStyle, authContext);
        if (reply.status === 'thread') {
            return { sessionId: reply.thread.sessionId };
        }
        return { error: reply.status === 'error' ? (reply.detail || reply.code) : 'Failed to start scheduled turn.' };
    },
    async (projectId) => (await store.getProject(projectId))?.name ?? projectId,
);
const terminalManager = new TerminalManager(emitEvent);
const history = new ImportedHistory(boot[0]);
const sessionKeys = new Map<string, { endpoint: string; key: string }>();
let shuttingDown = false;

let profileLock: ProfileLockHandle | undefined;
const externalApiServer = new ExternalApiServer(
    {
        dataDir: boot[0],
        headless: options.headless,
        nativeHostPid: options.nativeHostPid,
        handle: (cmd, external, signal) => handle(cmd, external, signal),
        subscribeEvents,
        getCurrentEventSeq: () => eventSeq,
        getCapabilities: () => ({
            browser: Boolean(options.hasBrowserCapability),
            keyring: Boolean(options.hasKeyringCapability),
        }),
        getActiveTurnMode: (projectId, sessionId, runId) => threads.getActiveTurnMode(projectId, sessionId, runId),
    },
    {
        enabled: false,
        port: 0,
        allowLocalAutoAuth: true,
        defaultModeLimit: 'ask',
        ...(options.externalApiOverride ?? {}),
    },
);

function initializeProfile() {
    const profileLockInitialized = acquireProfileLock(boot[0], options.headless ? 'headless' : 'desktop')
        .then((lock) => {
            profileLock = lock;
            if (!shuttingDown) {
                schedulerManager.start();
            }
        });

    const localeInitialized = profileLockInitialized
        .then(() => store.getLocale())
        .then((savedLocale) => {
            currentLocale = savedLocale;
            threads.setLocale(savedLocale);
        })
        .catch(() => undefined);

    const networkInitialized = profileLockInitialized
        .then(() => store.getNetworkConfig())
        .then(async (config) => {
            if (shuttingDown) return;
            applyNetworkConfig(config);
            await getSystemProxy(true);
            await mihomoManager.initialize();
        })
        .catch(() => undefined);

    const externalApiInitialized = profileLockInitialized
        .then(() => store.getExternalApiConfig())
        .then(async (savedConfig) => {
            if (shuttingDown) return;
            const effective: ExternalApiConfig = {
                ...savedConfig,
                ...(options.externalApiOverride ?? {}),
            };
            await externalApiServer.configure(effective);
        });

    return Promise.all([profileLockInitialized, localeInitialized, networkInitialized, externalApiInitialized]);
}

// Keep startup failures observable by ready(), even before the first IPC request.
let retryProfile = false;
let startup = startProfile();
function startProfile() {
    const attempt = initializeProfile();
    void attempt.catch(() => { retryProfile = !profileLock; });
    return attempt;
}

async function keyring(command: KeyringBrokerCommand): Promise<CredentialReply | undefined> {
    if (options.keyring) {
        return options.keyring(command);
    }
    return { outcome: 'unavailable', id: randomUUID() };
}

async function resolveOwnerKey(
    ownerId: string,
    endpoint: string,
    auth: SavedConnection['auth'],
    isLegacyProjectScoped: boolean,
): Promise<string | undefined> {
    if (auth === 'session') {
        const saved = sessionKeys.get(ownerId);
        return saved?.endpoint === endpoint ? saved.key : undefined;
    }
    if (auth === 'protected') {
        const sealed = isLegacyProjectScoped
            ? await store.protectedKey(ownerId, endpoint)
            : await store.connectionProtectedKey(ownerId, endpoint);
        if (!sealed) return;
        const opened = await keyring({ operation: 'unseal', ownerId, endpoint, sealed });
        if (opened?.outcome === 'unsealed') return opened.key;
    }
}

async function resolveConnectionAuth(target: {
    ownerId: string;
    endpoint: string;
    auth?: SavedConnection['auth'];
    oauthProviderId?: string;
    oauthStorageKey?: string;
    isLegacyProjectScoped: boolean;
}): Promise<{
    key?: string;
    apiStyle?: ApiStyle;
    authContext?: {
        subscription?: boolean;
        headers?: Record<string, string>;
        onUnauthorized?: () => Promise<string | null>;
    };
    errorKey?: string;
}> {
    if (!target.auth) return {};
    if (target.auth === 'oauth') {
        try {
            const auth = await oauthManager.resolveAuth({
                oauthProviderId: target.oauthProviderId,
                oauthStorageKey: target.oauthStorageKey,
            });
            return {
                key: auth.apiKey,
                apiStyle: auth.apiStyle,
                authContext: {
                    ...(auth.subscription ? { subscription: true } : {}),
                    ...(auth.headers ? { headers: auth.headers } : {}),
                    onUnauthorized: () => oauthManager.forceRefreshAuth({
                        oauthProviderId: target.oauthProviderId,
                        oauthStorageKey: target.oauthStorageKey,
                    }),
                },
            };
        } catch (err) {
            return { errorKey: oauthErrorValueKey(err) };
        }
    }
    const key = await resolveOwnerKey(target.ownerId, target.endpoint, target.auth, target.isLegacyProjectScoped);
    return { key };
}

async function folderReady(folderPath: string): Promise<boolean> {
    return (await canonicalFolder(folderPath)) === folderPath;
}

async function effectiveExternalApiConfig(): Promise<ExternalApiConfig> {
    const saved = await store.getExternalApiConfig();
    return {
        ...saved,
        ...(options.externalApiOverride ?? {}),
    };
}

async function handle(command: Command, external?: ExternalCallContext, signal?: AbortSignal): Promise<Reply> {
    const reply = await handleInner(command, external, signal);
    // Keep live Electron windows synchronized when an external CLI/MCP caller mutates workspace state.
    if (external && reply.status === 'ok' && command.type !== 'read' && command.type !== 'shutdown') {
        emitEvent({ type: 'snapshotChanged' });
    }
    return reply;
}

// These paths come only from successful Git creation in this service. A retry
// must match the initiating thread (or new-thread action), branch and base.
const pendingWorktrees = new Set<string>();
const retainedWorktrees = new Map<string, { worktreePath: string; branch: string }>();
async function prepareProjectWorktree(project: ProjectedProject, command: { branch?: string; baseRef?: string; sessionId?: string } = {}, signal?: AbortSignal) {
    const prefs = await store.getDesktopPrefs();
    const key = JSON.stringify([project.id, command.sessionId, command.branch, command.baseRef]);
    if (pendingWorktrees.has(key)) return { ok: false as const, error: 'Worktree setup is already in progress.' };
    const retained = retainedWorktrees.get(key);
    if (retained) pendingWorktrees.add(key);
    try {
        const setupScripts = prefs.worktreeRunSetupScripts ? project.scripts : [];
        const created = retained
            ? await retryGitWorktreeSetup(project.path, retained, { signal, setupScripts })
            : await createGitWorktree(boot[0], project.path, {
                signal, branch: command.branch, branchPrefix: prefs.worktreeBranchPrefix,
                baseRef: command.baseRef, slugHint: command.branch || project.name, setupScripts,
            });
        if (created.ok && (created.setupFailed || signal?.aborted)) {
            retainedWorktrees.set(key, { worktreePath: created.worktreePath, branch: created.branch });
        } else if (retained) retainedWorktrees.delete(key);
        return created;
    } finally {
        if (retained) pendingWorktrees.delete(key);
    }
}

function retainedWorktreeError(created: { worktreePath: string; setupOutput?: string }): Reply {
    return { status: 'error', code: 'invalidRequest', detailKey: 'worktreeSetupFailed',
        detail: [created.worktreePath, created.setupOutput].filter(Boolean).join('\n').slice(0, 1024) };
}

async function handleInner(command: Command, external?: ExternalCallContext, signal?: AbortSignal): Promise<Reply> {
    if (command.type === 'shutdown') {
        shuttingDown = true;
        await startup.catch(() => undefined);
        const ownsProfile = Boolean(profileLock);
        schedulerManager.shutdown();
        prManager.shutdown();
        downloadManager.shutdown();
        await Promise.all([
            appUpdater.pause().catch(() => undefined),
            externalApiServer.stop(),
            oauthManager.shutdown(),
            threads.shutdown(),
            terminalManager.shutdown(),
            ecosystem.stopAll(),
            ...(ownsProfile ? [mihomoManager.shutdown()] : []),
        ]);
        await profileLock?.release();
        profileLock = undefined;
        return store.handle({ type: 'read' });
    }
    if (!shuttingDown && retryProfile && command.type === 'read' && !external) {
        retryProfile = false;
        startup = startProfile();
    }
    try {
        await startup;
    } catch (error) {
        if (error instanceof ProfileAlreadyOwnedError) {
            return { status: 'error', code: error.ownerHost === 'headless' ? 'backgroundProfileBusy' : 'desktopProfileBusy' };
        }
        throw error;
    }
    if (shuttingDown) return { status: 'error', code: 'serviceUnavailable' };

    // -- External API & MCP Server --
    if (command.type === 'getExternalApiState') {
        const config = await effectiveExternalApiConfig();
        const state = await externalApiServer.getStatus();
        return { status: 'externalApiState', config, state };
    }
    if (command.type === 'saveExternalApiConfig') {
        const saved = await store.handle(command);
        if (saved.status !== 'ok') return saved;
        const effective: ExternalApiConfig = {
            ...command.config,
            ...(options.externalApiOverride ?? {}),
        };
        const state = await externalApiServer.configure(effective);
        emitEvent({ type: 'snapshotChanged' });
        return { status: 'externalApiState', config: effective, state };
    }
    if (command.type === 'createApiToken') {
        try {
            const { token, info } = await externalApiServer.auth.createToken({
                label: command.label,
                scopes: command.scopes,
                modeLimit: command.modeLimit,
                ttlDays: command.ttlDays,
            });
            const state = await externalApiServer.getStatus();
            return { status: 'apiTokenCreated', token, info, state };
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : String(err),
            };
        }
    }
    if (command.type === 'revokeApiToken') {
        await externalApiServer.auth.revokeToken(command.tokenId);
        const config = await effectiveExternalApiConfig();
        const state = await externalApiServer.getStatus();
        return { status: 'externalApiState', config, state };
    }
    if (command.type === 'browserCommand') {
        if (external) {
            const prefs = await store.getDesktopPrefs();
            if (!prefs.browserAgentAccess) {
                return {
                    status: 'error',
                    code: 'invalidRequest',
                    detail: 'Agent browser access is disabled in Settings -> Browser.',
                };
            }
        }
        return browserBroker(command, isOfflineMode());
    }

    // ── OAuth Sign-In (ChatGPT subscription) ───────────────────────────────
    if (command.type === 'oauthGetState') {
        return { status: 'oauthState', state: await oauthManager.getState() };
    }
    if (command.type === 'oauthStartSignIn') {
        return {
            status: 'oauthState',
            state: await oauthManager.startSignIn(command.providerId, command.method ?? 'browser', command.credentialId),
        };
    }
    if (command.type === 'oauthSubmitManualCode') {
        return { status: 'oauthState', state: await oauthManager.submitManualCode(command.code) };
    }
    if (command.type === 'oauthCancelSignIn') {
        return { status: 'oauthState', state: await oauthManager.cancelSignIn() };
    }
    if (command.type === 'oauthSignOut') {
        return { status: 'oauthState', state: await oauthManager.signOut(command.connectionId) };
    }

    // ── Phase D3: Usage Ledger, Pull Requests, Downloads, Routines ──────────
    if (command.type === 'getUsageState') {
        return { status: 'usageState', state: await usageLedger.getState() };
    }
    if (command.type === 'saveModelPricing') {
        return {
            status: 'usageState',
            state: await usageLedger.saveModelPricing(
                command.model,
                command.input,
                command.output,
                command.cachedInput,
                command.currency,
            ),
        };
    }
    if (command.type === 'removeModelPricing') {
        return { status: 'usageState', state: await usageLedger.removeModelPricing(command.model) };
    }
    if (command.type === 'saveGatewayRate') {
        return { status: 'usageState', state: await usageLedger.saveGatewayRate(command) };
    }
    if (command.type === 'clearUsageHistory') {
        return { status: 'usageState', state: await usageLedger.clearHistory() };
    }
    if (command.type === 'listPullRequests') {
        return {
            status: 'pullRequests',
            projectId: command.projectId,
            sessionId: command.sessionId,
            view: await prManager.list(command.projectId, command.sessionId),
        };
    }
    if (command.type === 'linkPullRequest') {
        const proj = await store.getProject(command.projectId);
        try {
            return {
                status: 'pullRequests',
                projectId: command.projectId,
                sessionId: command.sessionId,
                view: await prManager.link(command.projectId, command.sessionId, command.url, {
                    source: 'user',
                    watch: command.watch,
                    cwd: proj?.path,
                }),
            };
        } catch (err) {
            return { status: 'error', code: 'invalidRequest', detail: err instanceof Error ? err.message : String(err) };
        }
    }
    if (command.type === 'unlinkPullRequest') {
        try {
            return {
                status: 'pullRequests',
                projectId: command.projectId,
                sessionId: command.sessionId,
                view: await prManager.unlink(command.projectId, command.sessionId, command.url),
            };
        } catch (err) {
            return { status: 'error', code: 'invalidRequest', detail: err instanceof Error ? err.message : String(err) };
        }
    }
    if (command.type === 'refreshPullRequest') {
        const proj = await store.getProject(command.projectId);
        try {
            return {
                status: 'pullRequests',
                projectId: command.projectId,
                sessionId: command.sessionId,
                view: await prManager.refresh(command.projectId, command.sessionId, command.url, proj?.path),
            };
        } catch (err) {
            return { status: 'error', code: 'invalidRequest', detail: err instanceof Error ? err.message : String(err) };
        }
    }
    if (command.type === 'watchPullRequest') {
        const proj = await store.getProject(command.projectId);
        try {
            return {
                status: 'pullRequests',
                projectId: command.projectId,
                sessionId: command.sessionId,
                view: await prManager.setWatch(command.projectId, command.sessionId, command.url, command.watch, proj?.path),
            };
        } catch (err) {
            return { status: 'error', code: 'invalidRequest', detail: err instanceof Error ? err.message : String(err) };
        }
    }
    if (command.type === 'listDownloads') {
        return { status: 'downloads', downloads: await downloadManager.list() };
    }
    if (command.type === 'startDownload') {
        const proj = command.projectId ? await store.getProject(command.projectId) : undefined;
        try {
            await downloadManager.start(command, proj?.path);
            return { status: 'downloads', downloads: await downloadManager.list() };
        } catch (err) {
            return { status: 'error', code: 'invalidRequest', detail: err instanceof Error ? err.message : String(err) };
        }
    }
    if (command.type === 'downloadAction') {
        return { status: 'downloads', downloads: await downloadManager.act(command.id, command.action) };
    }
    if (command.type === 'listRoutines') {
        return { status: 'routines', routines: await schedulerManager.list() };
    }
    if (command.type === 'saveRoutine') {
        if (external) {
            const routineMode = command.mode ?? 'ask';
            if (!isModeWithinLimit(routineMode, external.modeLimit)) {
                return {
                    status: 'error',
                    code: 'invalidRequest',
                    detail: `Routine mode "${routineMode}" exceeds caller mode limit "${external.modeLimit}".`,
                };
            }
        }
        return { status: 'routines', routines: await schedulerManager.save(command) };
    }
    if (command.type === 'deleteRoutine') {
        return { status: 'routines', routines: await schedulerManager.delete(command.id) };
    }
    if (command.type === 'toggleRoutine') {
        if (external && command.enabled) {
            const routines = await schedulerManager.list();
            const target = routines.find((r) => r.id === command.id);
            if (target && !isModeWithinLimit(target.mode, external.modeLimit)) {
                return {
                    status: 'error',
                    code: 'invalidRequest',
                    detail: `Routine mode "${target.mode}" exceeds caller mode limit "${external.modeLimit}".`,
                };
            }
        }
        return { status: 'routines', routines: await schedulerManager.toggle(command.id, command.enabled) };
    }
    if (command.type === 'runRoutineNow') {
        if (external) {
            const routines = await schedulerManager.list();
            const target = routines.find((r) => r.id === command.id);
            if (target && !isModeWithinLimit(target.mode, external.modeLimit)) {
                return {
                    status: 'error',
                    code: 'invalidRequest',
                    detail: `Routine mode "${target.mode}" exceeds caller mode limit "${external.modeLimit}".`,
                };
            }
        }
        return { status: 'routines', routines: await schedulerManager.runNow(command.id) };
    }

    if (command.type === 'listAttention') {
        return { status: 'attention', items: threads.pendingAttention() };
    }
    if (command.type === 'listBackgroundJobs') {
        return threads.listBackgroundJobs();
    }
    if (command.type === 'killBackgroundJob') {
        return threads.killBackgroundJob(command.jobId);
    }
    if (command.type === 'setLocale') {
        const res = await store.handle(command);
        if (res.status === 'ok') {
            currentLocale = command.locale;
            threads.setLocale(command.locale);
        }
        return res;
    }

    if (command.type === 'getNetworkState') {
        return { status: 'networkState', state: await getNetworkStatus(true) };
    }
    if (command.type === 'saveNetworkConfig') {
        const result = await store.handle(command);
        if (result.status === 'ok') {
            const effectiveNet = (await store.getNetworkConfig()) ?? command.config;
            applyNetworkConfig(effectiveNet);
            await mihomoManager.onNetworkConfigChanged(effectiveNet);
            if (effectiveNet.offline) {
                await threads.enforceOfflineMode();
            }
        }
        return result;
    }
    if (command.type === 'detectLocalProxies') {
        return scanLocalProxies();
    }
    if (command.type === 'testNetworkRoute') {
        return testNetworkRouteNow(command.providerEndpoint);
    }

    // ── Built-in Managed Mihomo Proxy Engine ───────────────────────────────
    if (command.type === 'proxyGetStatus') {
        await mihomoManager.retryLockedVault();
        return { status: 'proxyStatus', proxy: mihomoManager.getStatus() };
    }
    if (command.type === 'proxyAddSubscription') {
        try {
            const added = await mihomoManager.addSubscription({
                name: command.name,
                source: command.source,
                fetchRoute: command.fetchRoute,
            });
            return {
                status: 'proxyStatus',
                proxy: added.status,
                importedCount: added.importedCount,
                skippedCount: added.skippedCount,
                ...(added.message ? { message: added.message } : {}),
            };
        } catch (err) {
            return { status: 'error', code: 'invalidRequest', detail: err instanceof Error ? err.message : String(err) };
        }
    }
    if (command.type === 'proxyRefreshSubscription') {
        try {
            const refreshed = await mihomoManager.refreshSubscription(command.subscriptionId);
            return {
                status: 'proxyStatus',
                proxy: refreshed.status,
                importedCount: refreshed.importedCount,
                skippedCount: refreshed.skippedCount,
            };
        } catch (err) {
            return { status: 'error', code: 'invalidRequest', detail: err instanceof Error ? err.message : String(err) };
        }
    }
    if (command.type === 'proxyRemoveSubscription') {
        return { status: 'proxyStatus', proxy: await mihomoManager.removeSubscription(command.subscriptionId) };
    }
    if (command.type === 'proxyToggleSubscription') {
        return { status: 'proxyStatus', proxy: await mihomoManager.toggleSubscription(command.subscriptionId, command.enabled) };
    }
    if (command.type === 'proxySelectDefaultNode') {
        return { status: 'proxyStatus', proxy: await mihomoManager.selectDefaultNode(command.nodeId) };
    }
    if (command.type === 'proxyToggleNode') {
        return { status: 'proxyStatus', proxy: await mihomoManager.toggleNode(command.nodeId, command.enabled) };
    }
    if (command.type === 'proxyTestNodes') {
        const fallbackModel = command.target === 'opencode' && !command.model
            ? (await store.getEngineConfig()).cliModels?.opencode
            : undefined;
        return {
            status: 'proxyStatus',
            proxy: await mihomoManager.testNodes({
                nodeIds: command.nodeIds,
                target: command.target,
                model: command.model ?? fallbackModel,
                useOpenCodeCli: command.useOpenCodeCli,
                limit: command.limit,
                passive: command.passive, signal,
            }),
        };
    }
    if (command.type === 'proxyFindWorkingNode') {
        const fallbackModel = command.target === 'opencode' && !command.model
            ? (await store.getEngineConfig()).cliModels?.opencode
            : undefined;
        const outcome = await mihomoManager.huntWorkingNode({
            target: command.target,
            reason: 'manual',
            endpoint: command.targetUrl,
            model: command.model ?? fallbackModel,
            useOpenCodeCli: command.useOpenCodeCli,
            excludeCurrentNode: command.excludeCurrentNode, signal,
            threadId: command.sessionId,
            wallClockMs: command.target === 'opencode' ? undefined : 14_000,
        });
        if (outcome.found && outcome.nodeId && command.bindToThread && command.projectId && command.sessionId) {
            const proj = await store.getProject(command.projectId);
            if (proj) {
                await threads.setThreadProxyRoute(proj, command.sessionId, outcome.nodeId === 'DIRECT' ? 'direct' : `node:${outcome.nodeId}`);
            }
        }
        return {
            status: 'proxyStatus',
            proxy: mihomoManager.getStatus(),
            selectedNodeId: outcome.nodeId ?? null,
            selectedNodeName: outcome.nodeName ?? null,
            ...(outcome.found
                ? { message: `Switched to ${outcome.nodeName}` }
                : { message: outcome.reason || 'No working exit node found.' }),
        };
    }
    if (command.type === 'proxySetThreadRoute') {
        const proj = await store.getProject(command.projectId);
        if (!proj) return { status: 'error', code: 'invalidRequest' };
        const effectiveRoute = command.route === 'inherit'
            ? command.providerScope
                ? resolveScopedThreadRoute('', normalizeBuiltinProxyConfig(getActiveNetworkConfig().builtin), { providerScope: command.providerScope })
                : await threads.inheritedThreadRoute(proj, command.sessionId, id => store.resolveConnectionForProject(proj.id, id))
            : command.route;
        if (effectiveRoute !== 'direct' && getActiveNetworkConfig().proxyMode === 'builtin') {
            await mihomoManager.retryLockedVault();
            const proxy = mihomoManager.getStatus();
            if (proxy.vaultState === 'locked' || proxy.vaultState === 'error') {
                return { status: 'error', code: 'invalidRequest', detail: 'Saved proxy subscriptions are locked. Retry when the host OS keyring is available.' };
            }
            if (!await mihomoManager.ensureCoreRunning()) {
                return { status: 'error', code: 'serviceUnavailable', detail: mihomoManager.getStatus().coreError ?? 'The built-in proxy core could not start.' };
            }
        }
        if (command.providerScope) {
            await mihomoManager.setProviderScopeRoute(command.providerScope, command.route);
            return threads.setThreadProxyRoute(proj, command.sessionId, 'inherit');
        }
        return threads.setThreadProxyRoute(proj, command.sessionId, command.route);
    }
    if (command.type === 'proxySetSubsystemRoute') {
        if (command.subsystem === 'threads' && command.providerScope) {
            return {
                status: 'proxyStatus',
                proxy: await mihomoManager.setProviderScopeRoute(command.providerScope, command.route),
            };
        }
        return {
            status: 'proxyStatus',
            proxy: await mihomoManager.setSubsystemRoute(command.subsystem, command.route),
        };
    }
    if (command.type === 'proxySetDownloadRoute') {
        return {
            status: 'downloads',
            downloads: await downloadManager.setRoute(command.downloadId, command.route),
        };
    }
    if (command.type === 'proxyApplyPendingReload') {
        return { status: 'proxyStatus', proxy: await mihomoManager.applyPendingReload() };
    }
    if (command.type === 'proxyRestartCore') {
        return { status: 'proxyStatus', proxy: await mihomoManager.restartCore() };
    }
    if (command.type === 'proxyScanExternalClients') {
        const scanned = await mihomoManager.scanExternalClients({ clientFolder: command.clientFolder });
        return { status: 'proxyExternalScan', token: scanned.token, items: scanned.items };
    }
    if (command.type === 'proxyCommitExternalImport') {
        try {
            const committed = await mihomoManager.commitExternalImport(command.token, command.itemIds);
            return {
                status: 'proxyStatus',
                proxy: committed.status,
                importedCount: committed.importedCount,
                skippedCount: committed.skippedCount,
                ...(committed.message ? { message: committed.message } : {}),
            };
        } catch (err) {
            return { status: 'error', code: 'invalidRequest', detail: err instanceof Error ? err.message : String(err) };
        }
    }

    if (command.type === 'discoverLocalRuntimes') {
        const reply = await discoverDesktopLocalRuntimes(catalogStore);
        if (reply.status === 'discoveredRuntimes' && reply.runtimes.length > 0) {
            const snap = await store.handle({ type: 'read' });
            const existing = snap.status === 'ok' ? (snap.snapshot.connections ?? []) : [];
            const existingEndpoints = new Set(existing.map((c) => normalizeEndpointUrl(c.endpoint)));
            let changed = false;
            let hasAnyConnection = existing.length > 0;
            for (const rt of reply.runtimes) {
                const normalized = normalizeEndpointUrl(rt.baseUrl);
                if (existingEndpoints.has(normalized)) continue;
                const providerId = rt.runtime === 'lm-studio'
                    ? 'lmstudio'
                    : rt.runtime === 'llama.cpp'
                        ? 'llamacpp'
                        : rt.runtime;
                const firstModel = rt.models[0]?.id ?? 'default';
                const saved = await store.handle({
                    type: 'saveConnection',
                    providerId,
                    label: rt.name,
                    endpoint: normalized,
                    model: firstModel,
                    setActive: !hasAnyConnection,
                });
                if (saved.status === 'ok') {
                    existingEndpoints.add(normalized);
                    hasAnyConnection = true;
                    changed = true;
                }
            }
            if (changed) emitEvent({ type: 'snapshotChanged' });
        }
        return reply;
    }

    if (command.type === 'inspectConnectionModels') {
        let endpoint = command.endpoint ? normalizeEndpointUrl(command.endpoint) : undefined;
        let key = command.key;
        let oauthConn: Awaited<ReturnType<typeof store.getStoredConnection>> | undefined;
        if (command.connectionId) {
            const conn = await store.getStoredConnection(command.connectionId);
            if (!conn) return { status: 'error', code: 'invalidRequest' };
            endpoint = endpoint ?? conn.endpoint;
            if (conn.auth === 'oauth' && !key && endpoint === conn.endpoint) {
                oauthConn = conn;
            } else if (command.useSavedKey || (!key && conn.auth && endpoint === conn.endpoint)) {
                if (!conn.auth || endpoint !== conn.endpoint) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                key = await resolveOwnerKey(conn.id, conn.endpoint, conn.auth, false);
                if (!key) return { status: 'error', code: 'providerKeyMissing' };
            }
        }
        if (!endpoint) return { status: 'error', code: 'invalidRequest' };

        // Stale-while-revalidate disk cache when browsing a saved connection without an explicit
        // refresh or a newly typed unsaved key.
        const canUseCache = !command.refresh && !command.key;
        if (canUseCache) {
            const cached = await catalogStore.getEndpointCatalog(endpoint);
            if (cached && cached.models.length > 0) {
                const modelsDev = catalogStore.peekModelsDevCatalog();
                if (cached.stale && !isOfflineMode()) {
                    const bgEndpoint = endpoint;
                    const bgConnectionId = command.connectionId;
                    const bgOauth = oauthConn;
                    const bgKey = key;
                    void (async () => {
                        try {
                            if (bgOauth) {
                                const fresh = await oauthManager.discoverModels(bgOauth);
                                if (fresh.length > 0) {
                                    await catalogStore.setEndpointCatalog(bgEndpoint, catalogStore.enrichModels(fresh, bgEndpoint));
                                    emitEvent({ type: 'catalogChanged', connectionId: bgConnectionId, endpoint: bgEndpoint });
                                }
                            } else {
                                const refreshed = await inspectProviderModels(bgEndpoint, bgKey, { catalogStore });
                                if (refreshed.status === 'models') {
                                    emitEvent({ type: 'catalogChanged', connectionId: bgConnectionId, endpoint: bgEndpoint });
                                }
                            }
                        } catch {
                            // Keep serving cached copy on transient background refresh error.
                        }
                    })();
                }
                return buildModelsReply(cached.models, key, {
                    endpoint,
                    modelsDev,
                    cached: true,
                    stale: cached.stale,
                    fetchedAt: cached.fetchedAt,
                    preserveOrder: Boolean(oauthConn),
                });
            }
        }

        if (oauthConn) {
            try {
                const models = await oauthManager.discoverModels(oauthConn);
                await catalogStore.ensureModelsDevCatalog().catch(() => undefined);
                const enriched = catalogStore.enrichModels(models, endpoint);
                const fetchedAt = Date.now();
                if (enriched.length > 0) {
                    await catalogStore.setEndpointCatalog(endpoint, enriched, fetchedAt);
                    if (command.refresh) {
                        emitEvent({ type: 'catalogChanged', connectionId: command.connectionId, endpoint });
                    }
                }
                return buildModelsReply(enriched, undefined, {
                    endpoint,
                    modelsDev: null,
                    cached: false,
                    stale: false,
                    fetchedAt,
                    preserveOrder: true,
                });
            } catch (err) {
                const staleFallback = await catalogStore.getEndpointCatalog(endpoint);
                if (staleFallback && !command.refresh) {
                    return buildModelsReply(staleFallback.models, undefined, {
                        endpoint,
                        cached: true,
                        stale: true,
                        fetchedAt: staleFallback.fetchedAt,
                        preserveOrder: true,
                    });
                }
                return {
                    status: 'error',
                    code: 'providerAuthFailed',
                    detailKey: oauthErrorValueKey(err),
                };
            }
        }

        const result = await inspectProviderModels(endpoint, key, { catalogStore });
        if (result.status === 'models' && command.refresh) {
            emitEvent({ type: 'catalogChanged', connectionId: command.connectionId, endpoint });
        }
        return result;
    }

    if (command.type === 'saveConnection') {
        const endpoint = normalizeEndpointUrl(command.endpoint);
        const existing = command.id ? await store.getConnection(command.id) : undefined;
        if (command.id && !existing) return { status: 'error', code: 'invalidRequest' };

        const usingSavedKey = Boolean(command.useSavedKey && existing?.auth);
        if (command.useSavedKey && (!existing?.auth || existing.endpoint !== endpoint)) {
            return { status: 'error', code: 'invalidRequest' };
        }
        const local = isLocalModelEndpoint(endpoint);
        const hasKey = Boolean(command.key) || usingSavedKey;
        if (isInsecureRemoteHttpEndpoint(endpoint)) {
            return { status: 'error', code: 'insecureEndpointHttp' };
        }
        if (!isAllowedModelEndpoint(endpoint, hasKey)) {
            return { status: 'error', code: 'invalidEndpoint' };
        }
        if (!local && !hasKey) {
            return { status: 'error', code: 'invalidEndpoint' };
        }

        const ownerId = existing?.id ?? randomUUID();
        let auth: SavedConnection['auth'] | undefined;
        let sealedValue: string | undefined;
        let maskedKey: string | undefined;
        let preserveProtected = false;

        if (command.key) {
            const storage = command.storage ?? 'session';
            auth = storage;
            maskedKey = maskApiKey(command.key);
            if (storage === 'protected') {
                const sealed = await keyring({ operation: 'seal', payload: { ownerId, endpoint, key: command.key } });
                if (sealed?.outcome !== 'sealed') return { status: 'error', code: 'keyStorageUnavailable' };
                sealedValue = sealed.sealed;
            }
        } else if (usingSavedKey && existing?.auth) {
            auth = existing.auth;
            maskedKey = existing.maskedKey;
            preserveProtected = existing.auth === 'protected';
        }

        const result = await store.saveAppConnection({
            id: existing?.id,
            newId: existing ? undefined : ownerId,
            providerId: command.providerId,
            label: command.label,
            endpoint,
            model: command.model,
            auth,
            maskedKey,
            preserveExistingProtectedKey: preserveProtected,
            protectedKey: sealedValue,
            setActive: command.setActive,
        });
        if (result.status === 'ok') {
            if (command.key) {
                if (auth === 'session') sessionKeys.set(ownerId, { endpoint, key: command.key });
                else sessionKeys.delete(ownerId);
            } else if (!usingSavedKey) {
                sessionKeys.delete(ownerId);
            }
            if (existing && (existing.endpoint !== endpoint || command.key)) {
                await catalogStore.clearEndpointCatalog(existing.endpoint).catch(() => undefined);
                emitEvent({ type: 'catalogChanged', connectionId: ownerId, endpoint });
            }
        }
        return result;
    }

    if (command.type === 'deleteConnection') {
        const stored = await store.getStoredConnection(command.connectionId);
        if (stored?.auth === 'oauth') {
            await oauthManager.clearConnectionTokens(stored, true);
        }
        const result = await store.handle(command);
        if (result.status === 'ok') {
            sessionKeys.delete(command.connectionId);
            if (stored?.endpoint) {
                await catalogStore.clearEndpointCatalog(stored.endpoint).catch(() => undefined);
                emitEvent({ type: 'catalogChanged', connectionId: command.connectionId, endpoint: stored.endpoint });
            }
            if (stored?.auth === 'oauth') emitEvent({ type: 'oauthChanged' });
        }
        return result;
    }

    if (command.type === 'setActiveConnection' || command.type === 'setProjectModelOverride' || command.type === 'setModelPreferences') {
        return store.handle(command);
    }

    if (command.type === 'listDirectory') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const { cwd } = await threads.resolveThreadCwd(project.id, project.path, command.sessionId ?? project.sessionId);
        return listProjectDirectory(cwd, boot[0], command.directory, command.filter ?? '');
    }

    if (command.type === 'readFileContent') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const { cwd } = await threads.resolveThreadCwd(project.id, project.path, command.sessionId ?? project.sessionId);
        return readProjectFilePreview(cwd, boot[0], command.filePath);
    }

    if (command.type === 'saveProjectScripts' || command.type === 'saveProjectApprovalRules') {
        return store.handle(command);
    }

    if (command.type === 'detectProjectScripts') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const { cwd } = await threads.resolveThreadCwd(project.id, project.path, command.sessionId ?? project.sessionId);
        try {
            return { status: 'detectedScripts', scripts: command.source === 't3'
                ? await detectT3Scripts(project.path) : await detectProjectScripts(command.source === 'package' ? project.path : cwd) };
        } catch {
            return { status: 'error', code: 'invalidRequest' };
        }
    }

    if (command.type === 'searchProjectContent') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const { cwd } = await threads.resolveThreadCwd(project.id, project.path, command.sessionId ?? project.sessionId);
        return { status: 'searchMatches', ...await searchProjectContent(cwd, command.query, 120, boot[0]) };
    }

    if (command.type === 'gitStatus') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const { cwd, worktree } = await threads.resolveThreadCwd(project.id, project.path, command.sessionId ?? project.sessionId);
        return { status: 'gitStatus', ...await getGitStatus(cwd, project.path, worktree?.branch, boot[0]) };
    }

    if (command.type === 'gitBranches') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const { cwd } = await threads.resolveThreadCwd(project.id, project.path, command.sessionId ?? project.sessionId);
        return { status: 'gitBranches', ...await getGitBranches(cwd) };
    }

    if (command.type === 'gitCheckout') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const { cwd } = await threads.resolveThreadCwd(project.id, project.path, command.sessionId ?? project.sessionId);
        const releaseLease = threads.tryAcquireCheckoutLease(cwd);
        if (!releaseLease) return { status: 'error', code: 'turnBusy' };
        try {
            return { status: 'gitAction', ...await checkoutGitBranch(cwd, command.branch) };
        } finally {
            releaseLease();
        }
    }

    if (command.type === 'gitDiff') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const { cwd } = await threads.resolveThreadCwd(project.id, project.path, command.sessionId ?? project.sessionId);
        return { status: 'gitDiff', ...await getGitFileDiff(cwd, command.filePath, command.staged, boot[0]) };
    }

    if (command.type === 'gitStage') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const { cwd } = await threads.resolveThreadCwd(project.id, project.path, command.sessionId ?? project.sessionId);
        return { status: 'gitAction', ...await stageGitFiles(cwd, command.filePath, command.unstage) };
    }

    if (command.type === 'gitCommit') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const { cwd } = await threads.resolveThreadCwd(project.id, project.path, command.sessionId ?? project.sessionId);
        return { status: 'gitAction', ...await commitGitChanges(cwd, command.message, command.stageAll !== false) };
    }

    if (command.type === 'listWorktrees') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        return { status: 'worktrees', worktrees: await listGitWorktrees(project.path) };
    }

    if (command.type === 'createWorktree') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const created = await prepareProjectWorktree(project, command, signal);
        if (!created.ok) {
            return { status: 'error', code: 'invalidRequest', detail: created.error };
        }
        if (created.setupFailed || signal?.aborted) return retainedWorktreeError(created);
        await threads.bindThreadWorktree(project.id, command.sessionId, created.worktreePath, created.branch);
        return {
            status: 'worktreeReady',
            worktreePath: created.worktreePath,
            branch: created.branch,
            ...(created.setupOutput ? { setupOutput: created.setupOutput } : {}),
        };
    }

    if (command.type === 'removeWorktree') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const releaseLease = threads.tryAcquireCheckoutLease(command.worktreePath);
        if (!releaseLease) return { status: 'error', code: 'turnBusy' };
        try {
            const res = await removeGitWorktree(project.path, command.worktreePath, command.force === true);
            if (!res.ok) return { status: 'error', code: 'invalidRequest', detail: res.error };
            await threads.unbindWorktree(project.id, command.worktreePath);
            return { status: 'worktrees', worktrees: res.worktrees };
        } finally {
            releaseLease();
        }
    }

    if (command.type === 'terminalCreate') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const { cwd } = await threads.resolveThreadCwd(project.id, project.path, command.sessionId ?? project.sessionId);
        try {
            const terminal = terminalManager.create({
                projectId: project.id,
                sessionId: command.sessionId,
                cwd,
                title: command.title,
                command: command.command,
                proxyRoute: command.proxyRoute,
                cols: command.cols,
                rows: command.rows,
            });
            return { status: 'terminalCreated', terminal };
        } catch (err) {
            return { status: 'error', code: 'invalidRequest', detail: err instanceof Error ? err.message : 'Terminal failed.' };
        }
    }

    if (command.type === 'terminalWrite') {
        return { status: 'terminalAck', ok: terminalManager.write(command.terminalId, command.data) };
    }
    if (command.type === 'terminalResize') {
        return { status: 'terminalAck', ok: terminalManager.resize(command.terminalId, command.cols, command.rows) };
    }
    if (command.type === 'terminalKill') {
        return { status: 'terminalAck', ok: await terminalManager.kill(command.terminalId) };
    }
    if (command.type === 'terminalList') {
        return { status: 'terminalList', terminals: terminalManager.list(command.projectId) };
    }

    if (command.type === 'setProjectTrust') {
        const result = await store.handle(command);
        if (result.status === 'ok') {
            await ecosystem.reloadAllMcp();
            emitEvent({ type: 'snapshotChanged' });
        }
        return result;
    }

    if (command.type === 'listMcpState') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.listMcpState(project, { connect: command.connect === true });
    }
    if (command.type === 'saveMcpServers') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.saveMcpServers(command.target, command.servers, project);
    }
    if (command.type === 'restartMcpServer') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.restartMcpServer(command.name, project);
    }
    if (command.type === 'loadMcpMarketplace') {
        return ecosystem.loadMarketplace(command.query ?? '', command.force === true);
    }
    if (command.type === 'detectMcpInstall') {
        return ecosystem.detectMarketplaceInstall(command.id);
    }
    if (command.type === 'browseSkills' || command.type === 'previewSkill' || command.type === 'installSkill') {
        if (external) return { status: 'error', code: 'invalidRequest' };
        const id = command.type !== 'browseSkills' && command.projectId;
        const project = id ? await store.getProject(id) : undefined;
        if (id && (!project || project.scratch)) return { status: 'error', code: 'invalidRequest' };
        const writing = command.type === 'installSkill' && command.scope === 'project';
        if (writing && (!project || !await folderReady(project.path))) return { status: 'error', code: 'folderUnavailable' };
        const release = writing && project ? threads.tryAcquireCheckoutLease(project.path) : undefined;
        if (writing && !release) return { status: 'error', code: 'turnBusy' };
        try {
            const result = await skillMarketplace.handle(command, project?.path);
            if (result) return result;
            return { status: 'skillsState', skills: ecosystem.listSkillViews(project?.path, await store.getDisabledSkills()) };
        } finally { release?.(); }
    }
    if (command.type === 'listSkills') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        const disabled = await store.getDisabledSkills();
        return { status: 'skillsState', skills: ecosystem.listSkillViews(project?.path, disabled) };
    }
    if (command.type === 'toggleSkill') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        const disabled = await store.setSkillEnabled(command.id, command.enabled);
        emitEvent({ type: 'snapshotChanged' });
        return { status: 'skillsState', skills: ecosystem.listSkillViews(project?.path, disabled) };
    }
    if (command.type === 'createSkill') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        const disabled = await store.getDisabledSkills();
        return ecosystem.createSkill({
            name: command.name,
            description: command.description,
            body: command.body,
            scope: command.scope,
            workspaceRoot: project?.path,
            disabledIds: disabled,
        });
    }
    if (command.type === 'readSkill') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.readSkillRawContent(command.dirPath, project?.path);
    }
    if (command.type === 'saveSkill') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        const disabled = await store.getDisabledSkills();
        return ecosystem.saveSkillRawContent(command.dirPath, command.content, project?.path, disabled);
    }
    if (command.type === 'deleteSkill') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        const disabled = await store.getDisabledSkills();
        return ecosystem.deleteSkill(command.dirPath, project?.path, disabled);
    }
    if (command.type === 'getInstructions') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.getInstructions(project);
    }
    if (command.type === 'saveGlobalInstructions') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.saveGlobalInstructions(command.content, project);
    }
    if (command.type === 'getRulesAndMemory') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.getRulesAndMemory(project);
    }
    if (command.type === 'saveMemory') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.saveMemory(command.scope, command.content, project);
    }
    if (command.type === 'listHooks') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.listHooksState(project);
    }
    if (command.type === 'saveHooks') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.saveHooksState(command.target, command.hooks, project);
    }
    if (command.type === 'testHook') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.testHook(command.hook, project, command.toolName);
    }
    if (command.type === 'listSlashCommands') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        const engineCfg = await store.getEngineConfig();
        const activeEngine = command.engineId ?? engineCfg.activeEngine;
        return ecosystem.listSlashCommands({
            workspaceRoot: project?.path,
            activeEngine,
            liveEngineCommands: threads.getLiveCliSlashCommands(),
        });
    }

    if (command.type === 'detectCliEngines') {
        const config = await store.getEngineConfig();
        const managedAgy = await getManagedAntigravityInfo(boot[0]);
        // Keep passive detection independent of remote update checks.
        const updateAvailable = managedAgy
            ? antigravityInstaller.getCachedUpdateVersion(managedAgy.version)
            : undefined;
        return {
            status: 'cliEngines',
            engines: await detectCliEngines(config, catalogStore, boot[0], threads.cliSessions, {
                antigravityUpdateVersion: updateAvailable,
                signal,
            }),
            config,
            antigravityInstallState: antigravityInstaller.getState(),
        };
    }
    if (command.type === 'refreshCliQuota') {
        const config = await store.getEngineConfig();
        const readReply = await store.handle({ type: 'read' });
        const selectedProject = readReply.status === 'ok' && readReply.snapshot.selectedFolderAvailable
            ? readReply.snapshot.projects[0]
            : undefined;
        const managedAgy = await getManagedAntigravityInfo(boot[0]);
        const updateAvailable = managedAgy
            ? await antigravityInstaller.checkAvailableUpdate(managedAgy.version, signal).catch(() => undefined)
            : undefined;
        return {
            status: 'cliEngines',
            engines: await detectCliEngines(config, catalogStore, boot[0], threads.cliSessions, {
                liveProbe: true,
                engineId: command.engineId,
                cwd: selectedProject?.path,
                antigravityUpdateVersion: updateAvailable,
                signal,
            }),
            config,
            antigravityInstallState: antigravityInstaller.getState(),
        };
    }
    if (command.type === 'consumeCliResetCredit') {
        const config = await store.getEngineConfig();
        const readReply = await store.handle({ type: 'read' });
        const selectedProject = readReply.status === 'ok' && readReply.snapshot.selectedFolderAvailable
            ? readReply.snapshot.projects[0]
            : undefined;
        const bin = config.customPaths?.[command.engineId]?.trim() || command.engineId;
        try {
            const outcome = await threads.cliSessions.consumeResetCredit(command.engineId, bin);
            const engines = await detectCliEngines(config, catalogStore, boot[0], threads.cliSessions, {
                liveProbe: true,
                engineId: command.engineId,
                cwd: selectedProject?.path,
            });
            return { status: 'cliResetCredit', outcome, engines, config };
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : String(err),
            };
        }
    }
    if (command.type === 'installOpenCodeEngine') {
        const state = await opencodeInstaller.install();
        if (state.phase === 'ready') {
            clearOpenCodeModelCache();
            let config = await store.getEngineConfig();
            const enabledSet = new Set(config.enabledEngines ?? []);
            enabledSet.add('opencode');
            const disabledNext = (config.disabledEngines ?? []).filter((id) => id !== 'opencode');
            const hiddenNext = (config.hiddenEngines ?? []).filter((id) => id !== 'opencode');
            const nextCfg = {
                ...config,
                enabledEngines: [...enabledSet],
                ...(disabledNext.length ? { disabledEngines: disabledNext } : {}),
                ...(hiddenNext.length ? { hiddenEngines: hiddenNext } : {}),
                ...(command.enableFreeOnly ? { opencodeFreeOnly: true } : {}),
            };
            if (!disabledNext.length) delete nextCfg.disabledEngines;
            if (!hiddenNext.length) delete nextCfg.hiddenEngines;
            const saved = await store.handle({ type: 'saveEngineConfig', config: nextCfg });
            if (saved.status === 'ok') {
                config = nextCfg;
                emitEvent({ type: 'snapshotChanged' });
            }
            const engines = await detectCliEngines(config, catalogStore, boot[0]);
            return { status: 'opencodeInstall', state, engines, config };
        }
        return { status: 'opencodeInstall', state };
    }
    if (command.type === 'cancelOpenCodeInstall') {
        return { status: 'opencodeInstall', state: opencodeInstaller.cancel() };
    }
    if (command.type === 'getAppUpdateState') {
        return { status: 'appUpdateState', state: await appUpdater.getState() };
    }
    if (command.type === 'checkAppUpdates') {
        return {
            status: 'appUpdateState',
            state: await appUpdater.check({ force: command.force, silent: command.silent }),
        };
    }
    if (command.type === 'downloadAppUpdate') {
        return { status: 'appUpdateState', state: await appUpdater.startDownload() };
    }
    if (command.type === 'pauseAppUpdate') {
        return { status: 'appUpdateState', state: await appUpdater.pause() };
    }
    if (command.type === 'cancelAppUpdate') {
        return { status: 'appUpdateState', state: await appUpdater.cancel() };
    }
    if (command.type === 'prepareAppUpdateInstall') {
        const plan = await appUpdater.prepareInstall();
        if (!plan) {
            return { status: 'appUpdateState', state: await appUpdater.getState() };
        }
        return {
            status: 'appUpdateInstallPlan',
            state: plan.state,
            filePath: plan.filePath,
            installKind: plan.installKind,
            sha256: plan.sha256,
            version: plan.version,
        };
    }
    if (command.type === 'installAntigravityEngine') {
        const state = await antigravityInstaller.install(signal);
        if (state.phase === 'ready') {
            await threads.cliSessions.disposeAntigravitySessions();
            let config = await store.getEngineConfig();
            const enabledSet = new Set(config.enabledEngines ?? []);
            enabledSet.add('antigravity');
            const disabledNext = (config.disabledEngines ?? []).filter((id) => id !== 'antigravity');
            const hiddenNext = (config.hiddenEngines ?? []).filter((id) => id !== 'antigravity');
            const nextCfg = {
                ...config,
                enabledEngines: [...enabledSet],
                ...(disabledNext.length ? { disabledEngines: disabledNext } : {}),
                ...(hiddenNext.length ? { hiddenEngines: hiddenNext } : {}),
            };
            if (!disabledNext.length) delete nextCfg.disabledEngines;
            if (!hiddenNext.length) delete nextCfg.hiddenEngines;
            const saved = await store.handle({ type: 'saveEngineConfig', config: nextCfg });
            if (saved.status === 'ok') {
                config = nextCfg;
                emitEvent({ type: 'snapshotChanged' });
            }
            const engines = await detectCliEngines(config, catalogStore, boot[0], threads.cliSessions, { signal });
            return { status: 'antigravityInstall', state, engines, config };
        }
        return { status: 'antigravityInstall', state };
    }
    if (command.type === 'cancelAntigravityInstall') {
        return { status: 'antigravityInstall', state: antigravityInstaller.cancel() };
    }
    if (command.type === 'removeAntigravityEngine') {
        await antigravityAuth.cancel();
        await threads.cliSessions.disposeAntigravitySessions();
        await antigravityInstaller.remove();
        const config = await store.getEngineConfig();
        const engines = await detectCliEngines(config, catalogStore, boot[0], threads.cliSessions);
        return { status: 'antigravityInstall', state: antigravityInstaller.getState(), engines, config };
    }
    if (command.type === 'antigravityAuthStart') {
        if (isOfflineMode()) {
            return {
                status: 'error',
                code: 'offlineBlocked',
                detailKey: 'errOffline',
            };
        }
        const config = await store.getEngineConfig();
        const resolved = await resolveCliEngineBinary('antigravity', config.customPaths?.antigravity, boot[0]);
        if (!resolved.binaryPath) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: 'Antigravity ACP runtime is not installed. Download it first or set a custom binary path.',
            };
        }
        const method = command.method ?? config.antigravityAuth?.method ?? 'oauth-personal';
        const gcpProject = command.gcpProject !== undefined ? command.gcpProject.trim() : config.antigravityAuth?.gcpProject;
        const gcpLocation = command.gcpLocation !== undefined ? command.gcpLocation.trim() : config.antigravityAuth?.gcpLocation;
        const existingKey = method === 'gemini-api-key' || method === 'agent-platform'
            ? await readAntigravityApiKey()
            : undefined;
        const candidateApiKey = command.apiKey !== undefined
            ? (command.apiKey.trim() || undefined)
            : existingKey;
        const candidateAuthConfig: AntigravityAuthRuntimeConfig = {
            method,
            ...(candidateApiKey ? { apiKey: candidateApiKey } : {}),
            ...(gcpProject ? { gcpProject } : {}),
            ...(gcpLocation ? { gcpLocation } : {}),
        };
        const readReply = await store.handle({ type: 'read' });
        const selectedProject = readReply.status === 'ok' && readReply.snapshot.selectedFolderAvailable
            ? readReply.snapshot.projects[0]
            : undefined;
        const agyEnv = buildProxyEnvForSubprocess('auto', process.env, { subsystem: 'threads' });
        // Stage candidate credentials and commit only after verification succeeds so failed/cancelled sign-in never breaks working credentials.
        const state = await antigravityAuth.startSignIn({
            binary: resolved.binaryPath,
            cwd: selectedProject?.path ?? boot[0],
            authConfig: candidateAuthConfig,
            env: agyEnv,
            onVerified: async (probe, ctx) => {
                await runAntigravityAuthMutation(async () => {
                    if (!ctx.isStillCurrent()) return;
                    const previousKey = await readAntigravityApiKey();
                    if (!ctx.isStillCurrent()) return;
                    let keyModified = false;
                    let hasApiKey = false;
                    if (method === 'gemini-api-key' || method === 'agent-platform') {
                        if (command.apiKey !== undefined) {
                            hasApiKey = await saveAntigravityApiKey(candidateApiKey);
                            keyModified = true;
                        } else {
                            hasApiKey = Boolean(existingKey);
                        }
                    } else {
                        hasApiKey = Boolean(previousKey);
                    }
                    if (!ctx.isStillCurrent()) {
                        if (keyModified) await saveAntigravityApiKey(previousKey).catch(() => undefined);
                        return;
                    }
                    const latestConfig = await store.getEngineConfig();
                    if (!ctx.isStillCurrent()) {
                        if (keyModified) await saveAntigravityApiKey(previousKey).catch(() => undefined);
                        return;
                    }
                    const nextCfg = {
                        ...latestConfig,
                        antigravityAuth: {
                            method,
                            ...(gcpProject ? { gcpProject } : {}),
                            ...(gcpLocation ? { gcpLocation } : {}),
                            ...(hasApiKey ? { hasApiKey: true } : {}),
                        },
                    };
                    const saveReply = await store.handle({ type: 'saveEngineConfig', config: nextCfg });
                    if (saveReply.status !== 'ok') {
                        if (keyModified) await saveAntigravityApiKey(previousKey).catch(() => undefined);
                        const detail = saveReply.status === 'error' && saveReply.detail
                            ? saveReply.detail
                            : 'Could not save Antigravity settings.';
                        throw new Error(detail);
                    }
                    if (!ctx.isStillCurrent()) {
                        if (keyModified) await saveAntigravityApiKey(previousKey).catch(() => undefined);
                        await store.handle({ type: 'saveEngineConfig', config: latestConfig }).catch(() => undefined);
                        return;
                    }
                    await threads.cliSessions.disposeAntigravitySessions();
                    if (!ctx.isStillCurrent()) return;
                    threads.cliSessions.setAntigravityAuthStatus(probe.authStatus);
                    if (probe.models?.length) {
                        threads.cliSessions.setCachedAntigravityModels(probe.models, probe.slashCommands);
                        const catalogKey = antigravityCatalogCacheKey(resolved.binaryPath, nextCfg);
                        await catalogStore.setCliModels(catalogKey, probe.models).catch(() => undefined);
                    }
                    emitEvent({ type: 'snapshotChanged' });
                });
            },
        });
        return { status: 'antigravityAuth', state, config };
    }
    if (command.type === 'antigravityAuthSubmit') {
        try {
            const state = await antigravityAuth.submitResponse(command.flowId, command.response);
            return { status: 'antigravityAuth', state };
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : String(err),
            };
        }
    }
    if (command.type === 'antigravityAuthCancel') {
        const state = await antigravityAuth.cancel(command.flowId);
        return { status: 'antigravityAuth', state };
    }
    if (command.type === 'antigravityAuthLogout') {
        // Immediately cancel any active sign-in flow before acquiring the commit mutex so a late verification cannot restore credentials.
        await antigravityAuth.cancel();
        return runAntigravityAuthMutation(async (): Promise<Reply> => {
            const prevConfig = await store.getEngineConfig();
            const authConfig = await resolveAntigravityAuthConfig();
            const isBrowserAuth = authConfig.method === 'oauth-personal' || authConfig.method === 'oauth-business';
            if (isBrowserAuth && isOfflineMode()) {
                return {
                    status: 'error',
                    code: 'offlineBlocked',
                    detailKey: 'errOffline',
                };
            }
            await threads.cliSessions.disposeAntigravitySessions();
            const resolved = await resolveCliEngineBinary('antigravity', prevConfig.customPaths?.antigravity, boot[0]);
            let nextCfg = prevConfig;
            const isKeyMethod = authConfig.method === 'gemini-api-key' || authConfig.method === 'agent-platform';
            if (isKeyMethod) {
                await saveAntigravityApiKey(undefined);
                nextCfg = {
                    ...prevConfig,
                    antigravityAuth: {
                        method: authConfig.method,
                        ...(prevConfig.antigravityAuth?.gcpProject ? { gcpProject: prevConfig.antigravityAuth.gcpProject } : {}),
                        ...(prevConfig.antigravityAuth?.gcpLocation ? { gcpLocation: prevConfig.antigravityAuth.gcpLocation } : {}),
                    },
                };
                const saveReply = await store.handle({ type: 'saveEngineConfig', config: nextCfg });
                if (saveReply.status !== 'ok') {
                    return saveReply;
                }
            }
            try {
                const state = isKeyMethod || !resolved.binaryPath
                    ? antigravityAuth.markSignedOut(authConfig.method)
                    : await antigravityAuth.logout({
                        binary: resolved.binaryPath,
                        authConfig,
                        env: buildProxyEnvForSubprocess('auto', process.env, { subsystem: 'threads' }),
                        signal,
                    });
                threads.cliSessions.setAntigravityAuthStatus('unauthenticated');
                threads.cliSessions.setCachedAntigravityModels(undefined);
                const prevKey = antigravityCatalogCacheKey(resolved.binaryPath, prevConfig);
                const nextKey = antigravityCatalogCacheKey(resolved.binaryPath, nextCfg);
                await catalogStore.clearCliModels(prevKey).catch(() => undefined);
                if (nextKey !== prevKey) await catalogStore.clearCliModels(nextKey).catch(() => undefined);
                await catalogStore.clearCliModels('antigravity').catch(() => undefined);
                emitEvent({ type: 'snapshotChanged' });
                const engines = await detectCliEngines(nextCfg, catalogStore, boot[0], threads.cliSessions, { signal });
                return { status: 'antigravityAuth', state, engines, config: nextCfg };
            } catch (err) {
                return {
                    status: 'error',
                    code: 'invalidRequest',
                    detail: err instanceof Error ? err.message : String(err),
                };
            }
        });
    }
    if (command.type === 'antigravityAuthStatus') {
        return { status: 'antigravityAuth', state: antigravityAuth.getState() };
    }
    if (command.type === 'saveEngineConfig') {
        const prev = await store.getEngineConfig();
        const reply = await store.handle(command);
        if (
            reply.status === 'ok'
            && (
                prev.antigravityAuth?.method !== command.config.antigravityAuth?.method
                || prev.antigravityAuth?.gcpProject !== command.config.antigravityAuth?.gcpProject
                || prev.antigravityAuth?.gcpLocation !== command.config.antigravityAuth?.gcpLocation
                || prev.antigravityAuth?.hasApiKey !== command.config.antigravityAuth?.hasApiKey
                || prev.customPaths?.antigravity !== command.config.customPaths?.antigravity
            )
        ) {
            await threads.cliSessions.disposeAntigravitySessions();
            threads.cliSessions.setAntigravityAuthStatus('unknown');
            threads.cliSessions.setCachedAntigravityModels(undefined);
            emitEvent({ type: 'snapshotChanged' });
        }
        return reply;
    }
    if (command.type === 'setComposerModel') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (command.selection.engineId === 'xratu' &&
            !await store.resolveConnectionForProject(project.id, command.selection.connectionId)) {
            return { status: 'error', code: 'invalidRequest' };
        }
        let sessionId = command.sessionId;
        if (!sessionId) {
            if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
            const created = await threads.navigate({ ...project, sessionId: undefined }, { type: 'newThread', projectId: project.id });
            if (!('sessionId' in created)) return { status: 'error', code: 'storageUnavailable' };
            sessionId = created.sessionId;
        }
        const saved = await threads.setComposerModel(project, sessionId, command.selection);
        if (saved.status !== 'thread') return saved;
        if (!command.sessionId) {
            const selected = await store.selectThreadIfActiveUnselected(project.id, sessionId);
            if (selected.status !== 'ok') return selected;
        }
        const remembered = await store.handle(command);
        if (remembered.status !== 'ok') return remembered;
        emitEvent({ type: 'snapshotChanged' });
        return { status: 'composerModelSaved', snapshot: remembered.snapshot, thread: saved.thread };
    }
    if (command.type === 'listAgentProfiles') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        const validToolNames = new Set([
            ...desktopToolDefinitions('ask', isOfflineMode()).map((t) => t.name),
            ...Object.keys(TOOL_POLICY),
        ]);
        return ecosystem.listAgentProfiles(project?.path, validToolNames);
    }
    if (command.type === 'createAgentProfile') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.createAgentProfile({
            scope: command.scope,
            workspaceRoot: project?.path,
            name: command.name,
            description: command.description,
            prompt: command.prompt,
            tools: command.tools,
            model: command.model,
            reasoningEffort: command.reasoningEffort,
            isolation: command.isolation,
            maxRounds: command.maxRounds,
        });
    }
    if (command.type === 'readAgentProfile') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.readAgentProfile(command.filePath, project?.path);
    }
    if (command.type === 'saveAgentProfile') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.saveAgentProfile(command.filePath, command.content, project?.path);
    }
    if (command.type === 'deleteAgentProfile') {
        const project = command.projectId ? await store.getProject(command.projectId) : undefined;
        return ecosystem.deleteAgentProfile(command.filePath, project?.path);
    }
    if (command.type === 'listChildSessions') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        return threads.listChildSessions(project, command.sessionId);
    }
    if (command.type === 'createChildSession' || command.type === 'sendChildSession') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const selected = command.type === 'createChildSession' ? command.connectionId : undefined;
        const resolved = await store.resolveConnectionForProject(project.id, selected);
        if (selected && !resolved) return { status: 'error', code: 'invalidEndpoint', detail: 'Child provider connection is unavailable.' };
        const auth = resolved?.auth ? await resolveConnectionAuth(resolved) : {};
        if (selected && resolved?.auth && !auth.key) {
            return {
                status: 'error',
                code: resolved.auth === 'oauth' ? 'providerAuthFailed' : 'providerKeyMissing',
                ...(auth.errorKey ? { detailKey: auth.errorKey } : {}),
            };
        }
        const conn = {
            endpoint: resolved?.endpoint ?? '',
            model: resolved?.model ?? '',
            connectionId: resolved?.connectionId,
            key: auth.key,
            apiStyle: auth.apiStyle,
            ...(auth.authContext ? { auth: auth.authContext } : {}),
        };
        return command.type === 'createChildSession'
            ? threads.createChildSession(project, command, conn, external?.modeLimit)
            : threads.sendChildSession(project, command.sessionId, command.childId, command.text, command.receipt, conn, external?.modeLimit);
    }
    if (command.type === 'stopChildSession') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        return threads.stopChildSession(project, command.sessionId, command.childId);
    }
    if (command.type === 'reportChildSession') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        return threads.reportChildSession(project, command.sessionId, command.childId);
    }
    if (command.type === 'forkThread') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        if (!await folderReady(project.path)) return { status: 'error', code: 'folderUnavailable' };
        const result = await threads.forkThread(project, command);
        if ('sideChat' in result) {
            return {
                status: 'sideChatForked',
                projectId: project.id,
                sessionId: result.sessionId,
                parentSessionId: result.parentSessionId,
                title: result.title,
            };
        }
        if ('sessionId' in result) {
            return store.handle({ type: 'selectThread', projectId: project.id, sessionId: result.sessionId });
        }
        return result;
    }
    if (command.type === 'organizeThread') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        return threads.organizeThread(project, command);
    }
    if (command.type === 'initGitProject') {
        const base = command.parentDir || path.join(os.homedir(), 'Projects');
        const created = await initGitRepository(base, command.name);
        if (!created.ok) return { status: 'error', code: 'invalidRequest', detail: created.error };
        return store.handle({ type: 'open', path: created.path });
    }
    if (command.type === 'cloneGitProject') {
        const base = command.parentDir || path.join(os.homedir(), 'Projects');
        const cloned = await cloneGitRepository(command.url, base, command.name, isOfflineMode());
        if (!cloned.ok) return { status: 'error', code: 'invalidRequest', detail: cloned.error };
        return store.handle({ type: 'open', path: cloned.path });
    }

    if (command.type === 'inspectModels' || command.type === 'saveProvider') {
        const project = await store.getProject(command.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        const { projectId, endpoint } = command;
        if (command.type === 'inspectModels') {
            let key = command.key;
            if (command.useSavedKey) {
                const resolved = await store.resolveConnectionForProject(projectId);
                if (!resolved?.auth || resolved.endpoint !== endpoint) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                key = await resolveOwnerKey(resolved.ownerId, resolved.endpoint, resolved.auth, resolved.isLegacyProjectScoped);
                if (!key) return { status: 'error', code: 'providerKeyMissing' };
            }
            return inspectProviderModels(endpoint, key, { catalogStore });
        }
        const { key, model, storage } = command;
        if (isInsecureRemoteHttpEndpoint(endpoint)) return { status: 'error', code: 'insecureEndpointHttp' };
        if (!isAllowedModelEndpoint(endpoint, true)) return { status: 'error', code: 'invalidEndpoint' };
        const probe = await inspectProviderModels(endpoint, key, { catalogStore });
        if (probe.status !== 'models') return probe;
        const sealed = storage === 'protected'
            ? await keyring({ operation: 'seal', payload: { ownerId: projectId, endpoint, key } })
            : undefined;
        if (storage === 'protected' && sealed?.outcome !== 'sealed') {
            return { status: 'error', code: 'keyStorageUnavailable' };
        }
        const result = await store.configureProvider(
            projectId,
            { endpoint, model, auth: storage },
            sealed?.outcome === 'sealed' ? sealed.sealed : undefined,
        );
        if (result.status === 'ok') {
            if (storage === 'session') sessionKeys.set(projectId, { endpoint, key });
            else sessionKeys.delete(projectId);
        }
        return result;
    }

    const imported = historyCommand.safeParse(command);
    if (imported.success) {
        const project = await store.getProject(imported.data.projectId);
        if (!project) return { status: 'error', code: 'invalidRequest' };
        return history.handle(project.path, imported.data);
    }

    const chat = threadCommand.safeParse(command);
    const navigation = threadNavigation.safeParse(command);

    if (command.type === 'saveModel') {
        const result = await store.handle(command);
        if (result.status === 'ok' && !command.connection.auth) sessionKeys.delete(command.projectId);
        return result;
    }
    if (command.type === 'updateProject' && command.patch.archived && threads.hasActiveProject(command.projectId)) {
        return { status: 'error', code: 'turnBusy' };
    }
    if (command.type === 'removeProject') {
        if (threads.hasActiveProject(command.id)) return { status: 'error', code: 'turnBusy' };
        sessionKeys.delete(command.id);
        return store.handle(command);
    }

    if (!chat.success && !navigation.success) return store.handle(command);

    if (navigation.success && navigation.data.type === 'searchThreads') {
        const projects = await store.listProjects();
        return threads.search(projects, navigation.data.query, navigation.data.projectId);
    }

    const targetProjectId = navigation.success
        ? navigation.data.projectId
        : chat.data?.projectId;
    if (!targetProjectId) return { status: 'error', code: 'invalidRequest' };
    const project = await store.getProject(targetProjectId);
    if (!project) return { status: 'error', code: 'invalidRequest' };

    if (navigation.success && navigation.data.type !== 'searchThreads') {
        if (navigation.data.type !== 'listThreads' && navigation.data.type !== 'deleteThread' && !await folderReady(project.path)) {
            return { status: 'error', code: 'folderUnavailable' };
        }
        const worktree = navigation.data.type === 'newThread' && navigation.data.select !== false
            && project.defaultWorkspace === 'worktree' && !external
            ? await prepareProjectWorktree(project, {}, signal) : undefined;
        if (worktree && !worktree.ok) return { status: 'error', code: 'invalidRequest', detail: worktree.error };
        if (worktree && (worktree.setupFailed || signal?.aborted)) return retainedWorktreeError(worktree);
        signal?.throwIfAborted();
        const result = await threads.navigate(project, navigation.data, worktree?.ok ? worktree : undefined);
        if ('sessionId' in result) {
            if (navigation.data.type === 'newThread' && navigation.data.select === false) {
                return threads.handle(project, { type: 'readThread', projectId: targetProjectId, sessionId: result.sessionId });
            }
            signal?.throwIfAborted();
            return store.handle({ type: 'selectThread', projectId: targetProjectId, sessionId: result.sessionId });
        }
        if ('deletedSessionId' in result) {
            return store.clearSessionSelection(targetProjectId, result.deletedSessionId, result.nextSessionId);
        }
        return result;
    }

    if (!chat.success) return { status: 'error', code: 'invalidRequest' };
    const available = await folderReady(project.path);
    const allowWhenUnavailable = chat.data.type === 'readThread' || chat.data.type === 'stopTurn'
        || chat.data.type === 'revokeSessionGrant' || chat.data.type === 'decideApproval'
        || chat.data.type === 'answerQuestion' || chat.data.type === 'answerSecretRequest' || chat.data.type === 'dismissPromptSuggestion'
        || chat.data.type === 'manageThreadGoal' || chat.data.type === 'updateLiveSessionOptions'
        || chat.data.type === 'steerTurn' || chat.data.type === 'updateQueuedTurn'
        || chat.data.type === 'backgroundTerminal';
    if (!available && !allowWhenUnavailable) {
        return { status: 'error', code: 'folderUnavailable' };
    }
    let key: string | undefined;
    let apiStyle: ApiStyle | undefined;
    let authContext: { subscription?: boolean; headers?: Record<string, string>; onUnauthorized?: () => Promise<string | null> } | undefined;
    if (chat.data.type === 'startTurn' || chat.data.type === 'compactThread') {
        const activeEngine = chat.data.type === 'startTurn'
            ? (chat.data.engineId ?? (await store.getEngineConfig()).activeEngine)
            : 'xratu';
        if (activeEngine === 'xratu') {
            const resolved = await store.resolveConnectionForProject(project.id, chat.data.connectionId);
            if (!resolved || resolved.endpoint !== normalizeEndpointUrl(chat.data.endpoint) ||
                (!chat.data.connectionId && resolved.model !== chat.data.model)) {
                return { status: 'error', code: 'invalidRequest' };
            }
            if (resolved.auth) {
                const auth = await resolveConnectionAuth(resolved);
                key = auth.key;
                apiStyle = auth.apiStyle;
                authContext = auth.authContext;
                if (!key) {
                    return {
                        status: 'error',
                        code: resolved.auth === 'oauth' ? 'providerAuthFailed' : 'providerKeyMissing',
                        ...(auth.errorKey ? { detailKey: auth.errorKey } : {}),
                    };
                }
            }
        }
    }
    return threads.handle(project, chat.data, key, apiStyle, authContext, external, signal);
}

return {
    handle,
    subscribeEvents,
    getCurrentEventSeq: () => eventSeq,
    getExternalApiStatus: async () => {
        await startup;
        return externalApiServer.getStatus();
    },
    ready: async () => {
        await startup;
    },
    shutdown: async () => {
        if (!shuttingDown) {
            await handle({ type: 'shutdown' });
        }
    },
};
}
