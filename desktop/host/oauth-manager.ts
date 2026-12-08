import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { ApiStyle } from '../../packages/engine/src/local/apiStyle';
import type { LocalModelInfo } from '../../packages/engine/src/local/localTypes';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { proxyFetch } from '../../packages/engine/src/proxyFetch';
import '../../packages/engine/src/oauth/providers/register';
import { oauthErrorDetail, oauthErrorValueKey } from '../../packages/engine/src/oauth/errorKeys';
import { createManualCodeSlot, type ManualCodeSlot } from '../../packages/engine/src/oauth/manualCode';
import { getOAuthProvider, listOAuthProviders } from '../../packages/engine/src/oauth/providerAuthRegistry';
import {
    chatGptPlanEnabled,
    chatGptStorageKey,
    OPENAI_CHATGPT_PROVIDER_ID,
} from '../../packages/engine/src/oauth/providers/openaiChatGpt';
import { startLoopbackServer, type LoopbackServer } from '../../packages/engine/src/oauth/server';
import { OAuthTokenManager, type OAuthTokenStore } from '../../packages/engine/src/oauth/tokenManager';
import {
    OAuthCancelledError,
    OAuthFlowError,
    OAuthReauthRequiredError,
    type OAuthAuthorization,
    type OAuthCallback,
    type OAuthLoginContext,
    type OAuthProviderHandler,
    type OAuthTokenSet,
} from '../../packages/engine/src/oauth/types';
import { parseCallbackPaste } from '../../packages/engine/src/oauth/utils';
import type { Locale } from '../shared/contracts';
import type { DesktopOAuthState } from '../shared/oauth-contracts';
import { strings } from '../shared/strings';
import type { ServiceEventPayload } from '../shared/thread-contracts';
import { getActiveNetworkConfig, getMihomoManager, getProxyDispatcherForUrlAsync, isBuiltInProxyActive } from './network-policy';

const CALLBACK_PORTS = [1455, 1457, 0];
const DEFAULT_CHATGPT_MODEL = 'gpt-5.4';
// Valid RFC 4122 UUID required by credentialRequest's `ownerId: z.uuid()` schema.
const OAUTH_RING_OWNER = '8d4f2b5a-6e7c-4f91-a2b3-9c8d7e6f5a4b';

interface StoredRegistration {
    providerId: string;
    credentialId: string;
    clientId: string;
    subject: string;
    email?: string;
    label: string;
}

export interface OAuthConnectionRecord {
    id: string;
    providerId: string;
    oauthProviderId?: string;
    oauthStorageKey?: string;
    label: string;
    endpoint: string;
    model: string;
    auth?: 'session' | 'protected' | 'oauth';
}

export interface DesktopOAuthCallbacks {
    emitEvent: (payload: ServiceEventPayload) => void;
    seal: (ownerId: string, endpoint: string, key: string) => Promise<string | undefined>;
    unseal: (ownerId: string, endpoint: string, sealed: string) => Promise<string | undefined>;
    listOAuthConnections: () => Promise<{ connections: OAuthConnectionRecord[]; activeConnectionId?: string }>;
    upsertOAuthConnection: (input: {
        id?: string;
        providerId: string;
        oauthProviderId: string;
        oauthStorageKey: string;
        label: string;
        endpoint: string;
        model: string;
        setActive?: boolean;
    }) => Promise<string | undefined>;
    deleteOAuthConnection: (connectionId: string) => Promise<void>;
    getLocale: () => Locale;
}

interface ActiveFlow {
    id: number;
    providerId: string;
    method: 'browser' | 'device';
    abort: AbortController;
    manual: ManualCodeSlot;
    server?: LoopbackServer;
    promise: Promise<void>;
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
    const dir = path.dirname(filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = `${filePath}.${randomUUID()}.tmp`;
    try {
        const handle = await open(temp, 'wx', 0o600);
        try {
            await handle.writeFile(JSON.stringify(data));
            await handle.sync();
        } finally {
            await handle.close();
        }
        await rename(temp, filePath);
    } finally {
        await rm(temp, { force: true }).catch(() => undefined);
    }
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
    try {
        const raw = await readFile(filePath, 'utf8');
        return JSON.parse(raw) as T;
    } catch {
        return fallback;
    }
}

function escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function callbackPageHtml(message: string, ok: boolean, rtl: boolean): string {
    const accent = ok ? '#14e3c8' : '#f87171';
    return `<!doctype html><html dir="${rtl ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><title>Xratu</title></head>` +
        '<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d0e;color:#e8eceb;font-family:system-ui,-apple-system,sans-serif;padding:24px;">' +
        `<main style="max-width:420px;padding:24px 28px;border-radius:14px;border:1px solid rgba(255,255,255,0.12);background:#121618;text-align:center;">` +
        `<div style="width:10px;height:10px;border-radius:50%;background:${accent};margin:0 auto 14px;"></div>` +
        `<p style="margin:0;font-size:15px;line-height:1.6;">${escapeHtml(message)}</p></main></body></html>`;
}

function isRetryableOAuthNetworkError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    if (err.name === 'AbortError') return false;
    const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
    const combined = `${err.name} ${err.message} ${cause?.code ?? ''} ${cause?.message ?? ''}`.toLowerCase();
    return /connect timeout|und_err_connect_timeout|econnrefused|econnreset|etimedout|socket|tls|fetch failed|ehostunreach|enetunreach|eai_again/.test(combined);
}

function networkTransportKey(): string {
    const cfg = getActiveNetworkConfig();
    return JSON.stringify({
        offline: cfg.offline,
        proxyMode: cfg.proxyMode,
        proxyUrl: cfg.proxyUrl,
        noProxy: cfg.noProxy,
        builtin: cfg.builtin ?? null,
    });
}

let cachedOAuthFetch: { key: string; fn: typeof fetch } | null = null;

/**
 * Returns a stable fetch transport reused across OAuth operations and refreshed only
 * when the active network configuration changes, so WeakMap-keyed OIDC/JWKS caches hit.
 */
export function oauthFetch(): typeof fetch {
    const key = networkTransportKey();
    if (cachedOAuthFetch && cachedOAuthFetch.key === key) {
        return cachedOAuthFetch.fn;
    }
    const fn: typeof fetch = async (input, init) => {
        if (isOfflineMode()) {
            throw new Error('Xratu offline mode blocks remote network requests.');
        }
        const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
        const dispatcher = await getProxyDispatcherForUrlAsync(url, 'inherit', {
            subsystem: 'threads',
            providerScope: 'foreign',
        });
        try {
            return await proxyFetch(input, { ...init, ...(dispatcher ? { dispatcher } : {}) });
        } catch (firstErr) {
            if (!isBuiltInProxyActive() || !isRetryableOAuthNetworkError(firstErr)) {
                throw firstErr;
            }
            // Retry once via Mihomo's fastest/verified node when built-in proxy is active and
            // the current node timed out or stalled during TLS/CONNECT to auth.openai.com.
            const mihomo = getMihomoManager();
            if (mihomo) {
                const outcome = await mihomo.huntWorkingNode({
                    target: 'general',
                    reason: 'proxy_error',
                    endpoint: url,
                    wallClockMs: 10_000,
                    signal: init?.signal ?? undefined,
                }).catch(() => null);
                if (outcome?.found && outcome.nodeId) {
                    const retryDispatcher = await getProxyDispatcherForUrlAsync(url, `node:${outcome.nodeId}`, {
                        subsystem: 'threads',
                        providerScope: 'foreign',
                    });
                    return proxyFetch(input, { ...init, ...(retryDispatcher ? { dispatcher: retryDispatcher } : {}) });
                }
            }
            const fastestDispatcher = await getProxyDispatcherForUrlAsync(url, 'fastest', {
                subsystem: 'threads',
                providerScope: 'foreign',
            });
            if (fastestDispatcher && fastestDispatcher !== dispatcher) {
                return proxyFetch(input, { ...init, dispatcher: fastestDispatcher });
            }
            throw firstErr;
        }
    };
    cachedOAuthFetch = { key, fn };
    return fn;
}

export class DesktopOAuthManager {
    private readonly tokensFile: string;
    private readonly registrationsFile: string;
    private readonly hostIdFile: string;
    private readonly memoryTokens = new Map<string, OAuthTokenSet>();
    private readonly tokenStore: OAuthTokenStore;
    private readonly tokenManager: OAuthTokenManager;
    private activeFlow: ActiveFlow | null = null;
    private flowSeq = 0;
    private authorizeUrl: string | null = null;
    private lastError: { valueKey: string; detail?: string } | null = null;
    private hostIdPromise?: Promise<string>;
    private storeQueue: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly storageDir: string,
        private readonly callbacks: DesktopOAuthCallbacks,
    ) {
        const oauthDir = path.join(storageDir, 'oauth');
        this.tokensFile = path.join(oauthDir, 'tokens.json');
        this.registrationsFile = path.join(oauthDir, 'registrations.json');
        this.hostIdFile = path.join(oauthDir, 'host-id.json');

        this.tokenStore = {
            read: (storageKey) => this.readToken(storageKey),
            write: (storageKey, tokens) => this.writeToken(storageKey, tokens),
        };
        this.tokenManager = new OAuthTokenManager({
            store: this.tokenStore,
            lockDir: path.join(oauthDir, 'locks'),
        });
    }

    private async readToken(storageKey: string): Promise<OAuthTokenSet | null> {
        const mem = this.memoryTokens.get(storageKey);
        if (mem) return mem;
        const map = await readJsonFile<Record<string, string>>(this.tokensFile, {});
        const sealed = map[storageKey];
        if (!sealed) return null;
        const unsealed = await this.callbacks.unseal(OAUTH_RING_OWNER, `oauth://${storageKey}`, sealed).catch(() => undefined);
        if (!unsealed) return null;
        try {
            const parsed = JSON.parse(unsealed) as OAuthTokenSet;
            if (parsed && typeof parsed.accessToken === 'string') {
                this.memoryTokens.set(storageKey, parsed);
                return parsed;
            }
        } catch {
            // Corrupt entry
        }
        return null;
    }

    private writeToken(storageKey: string, tokens: OAuthTokenSet | null): Promise<void> {
        const task = this.storeQueue.then(async () => {
            if (!tokens) {
                this.memoryTokens.delete(storageKey);
                const map = await readJsonFile<Record<string, string>>(this.tokensFile, {});
                if (storageKey in map) {
                    delete map[storageKey];
                    await atomicWriteJson(this.tokensFile, map);
                }
                return;
            }
            this.memoryTokens.set(storageKey, tokens);
            const sealed = await this.callbacks.seal(
                OAUTH_RING_OWNER,
                `oauth://${storageKey}`,
                JSON.stringify(tokens),
            ).catch(() => undefined);
            if (!sealed) {
                // Keyring unavailable: stay memory-only cleanly without writing plaintext tokens to disk.
                return;
            }
            const map = await readJsonFile<Record<string, string>>(this.tokensFile, {});
            map[storageKey] = sealed;
            await atomicWriteJson(this.tokensFile, map);
        });
        this.storeQueue = task.catch(() => undefined);
        return task;
    }

    private async getHostId(): Promise<string> {
        if (!this.hostIdPromise) {
            this.hostIdPromise = (async () => {
                const stored = await readJsonFile<{ hostId?: string }>(this.hostIdFile, {});
                if (typeof stored.hostId === 'string' && stored.hostId.startsWith('urn:uuid:')) {
                    return stored.hostId;
                }
                const next = `urn:uuid:${randomUUID()}`;
                await atomicWriteJson(this.hostIdFile, { hostId: next }).catch(() => undefined);
                return next;
            })();
        }
        return this.hostIdPromise;
    }

    private async readRegistrations(): Promise<Record<string, StoredRegistration>> {
        return readJsonFile<Record<string, StoredRegistration>>(this.registrationsFile, {});
    }

    private registrationIdentityKey(reg: Pick<StoredRegistration, 'providerId' | 'subject' | 'email' | 'label'>): string {
        const identity = (reg.subject || reg.email || reg.label || '').trim().toLowerCase();
        return `${reg.providerId}:${identity}`;
    }

    private async saveRegistration(reg: StoredRegistration): Promise<void> {
        const all = await this.readRegistrations();
        const key = this.registrationIdentityKey(reg);
        if (key && !key.endsWith(':')) {
            for (const [id, existing] of Object.entries(all)) {
                if (id !== reg.credentialId && this.registrationIdentityKey(existing) === key) {
                    delete all[id];
                }
            }
        }
        all[reg.credentialId] = reg;
        await atomicWriteJson(this.registrationsFile, all).catch(() => undefined);
    }

    private async deleteRegistration(credentialId: string): Promise<void> {
        const all = await this.readRegistrations();
        if (credentialId in all) {
            delete all[credentialId];
            await atomicWriteJson(this.registrationsFile, all).catch(() => undefined);
        }
    }

    private scopedHandler(handler: OAuthProviderHandler, storageKey?: string): OAuthProviderHandler {
        if (!storageKey || storageKey === handler.storageKey) return handler;
        return { ...handler, storageKey };
    }

    async getState(): Promise<DesktopOAuthState> {
        const providers = listOAuthProviders().map((h) => ({
            providerId: h.providerId,
            label: h.label ?? h.providerId,
            ...(h.methods?.length ? { methods: h.methods } : {}),
        }));
        const { connections, activeConnectionId } = await this.callbacks.listOAuthConnections();
        const accounts: DesktopOAuthState['accounts'] = [];
        const connectedIds = new Set<string>();

        for (const conn of connections) {
            if (conn.auth !== 'oauth' || !conn.oauthProviderId) continue;
            const handler = getOAuthProvider(conn.oauthProviderId);
            if (!handler) continue;
            const storageKey = conn.oauthStorageKey ?? handler.storageKey;
            const tokens = await this.readToken(storageKey);
            if (!tokens) continue;
            connectedIds.add(conn.id);
            accounts.push({
                providerId: conn.oauthProviderId,
                credentialId: conn.id,
                accountLabel: tokens.accountLabel ?? tokens.email ?? conn.label,
                ...(tokens.accountId ? { accountId: tokens.accountId } : {}),
                active: conn.id === activeConnectionId,
                ...(conn.oauthProviderId === OPENAI_CHATGPT_PROVIDER_ID
                    ? { planEnabled: chatGptPlanEnabled(tokens) }
                    : {}),
            });
        }

        const connectedIdentityKeys = new Set<string>();
        for (const account of accounts) {
            if (account.accountId) connectedIdentityKeys.add(`${account.providerId}:${account.accountId.trim().toLowerCase()}`);
            if (account.accountLabel) connectedIdentityKeys.add(`${account.providerId}:${account.accountLabel.trim().toLowerCase()}`);
        }

        const regsMap = await this.readRegistrations();
        const seenRegKeys = new Set<string>();
        const registrations: NonNullable<DesktopOAuthState['registrations']> = [];
        for (const r of Object.values(regsMap).reverse()) {
            if (connectedIds.has(r.credentialId)) continue;
            const subjectKey = r.subject ? `${r.providerId}:${r.subject.trim().toLowerCase()}` : '';
            const emailKey = r.email ? `${r.providerId}:${r.email.trim().toLowerCase()}` : '';
            const labelKey = r.label ? `${r.providerId}:${r.label.trim().toLowerCase()}` : '';
            if (
                (subjectKey && connectedIdentityKeys.has(subjectKey))
                || (emailKey && connectedIdentityKeys.has(emailKey))
                || (labelKey && connectedIdentityKeys.has(labelKey))
            ) {
                continue;
            }
            const dedupeKey = subjectKey || emailKey || labelKey || `${r.providerId}:${r.credentialId}`;
            if (seenRegKeys.has(dedupeKey)) continue;
            seenRegKeys.add(dedupeKey);
            registrations.push({
                providerId: r.providerId,
                credentialId: r.credentialId,
                label: r.label,
            });
            if (registrations.length >= 32) break;
        }
        registrations.reverse();

        return {
            providers,
            accounts,
            ...(registrations.length ? { registrations } : {}),
            inProgress: this.activeFlow
                ? { providerId: this.activeFlow.providerId, method: this.activeFlow.method }
                : null,
            authorizeUrl: this.authorizeUrl,
            deviceCode: null,
            error: this.lastError,
        };
    }

    async startSignIn(
        providerId: string,
        method: 'browser' | 'device' = 'browser',
        credentialId?: string,
    ): Promise<DesktopOAuthState> {
        const handler = getOAuthProvider(providerId);
        if (!handler) {
            this.lastError = { valueKey: 'oauthUnavailable' };
            this.callbacks.emitEvent({ type: 'oauthChanged' });
            return this.getState();
        }
        if (isOfflineMode()) {
            this.lastError = { valueKey: 'errOffline' };
            this.callbacks.emitEvent({ type: 'oauthChanged' });
            return this.getState();
        }

        await this.cancelSignInInternal(false);

        const seq = ++this.flowSeq;
        const abort = new AbortController();
        const manual = createManualCodeSlot();
        this.authorizeUrl = null;
        this.lastError = null;

        const locale = this.callbacks.getLocale();
        const labels = strings[locale];
        const rtl = locale === 'fa';
        const hostId = await this.getHostId();
        const regs = await this.readRegistrations();
        const existingReg = credentialId ? regs[credentialId] : undefined;

        const ready = Promise.withResolvers<void>();
        const resolveReady = () => ready.resolve();

        const flow: ActiveFlow = {
            id: seq,
            providerId,
            method,
            abort,
            manual,
            promise: Promise.resolve(),
        };
        this.activeFlow = flow;

        const authorize = async (options: OAuthAuthorization): Promise<OAuthCallback> => {
            const server = await startLoopbackServer({
                candidatePorts: CALLBACK_PORTS,
                callbackPath: '/auth/callback',
                expectedState: options.expectedState,
                stateMatches: options.stateMatches,
                timeoutMs: options.timeoutMs,
                successHtml: callbackPageHtml(labels.oauthCallbackDone, true, rtl),
                errorHtml: callbackPageHtml(labels.oauthCallbackFailed, false, rtl),
            });
            flow.server = server;
            const url = options.buildUrl(server.redirectUri);
            if (this.activeFlow?.id === seq) {
                this.authorizeUrl = url;
                this.callbacks.emitEvent({ type: 'oauthChanged' });
            }
            resolveReady();

            const abortPromise = new Promise<never>((_resolve, reject) => {
                if (abort.signal.aborted) {
                    reject(new OAuthCancelledError());
                    return;
                }
                abort.signal.addEventListener('abort', () => reject(new OAuthCancelledError()), { once: true });
            });
            abortPromise.catch(() => undefined);

            const manualPromise = manual.promise.then((raw): OAuthCallback => {
                if (!raw) throw new OAuthCancelledError();
                const parsed = parseCallbackPaste(raw);
                if (!parsed) throw new OAuthFlowError('bad_response', 'Invalid callback URL or code');
                const receivedState = parsed.state ?? options.expectedState;
                const stateOk = options.stateMatches
                    ? options.stateMatches(receivedState, options.expectedState)
                    : receivedState === options.expectedState;
                if (!stateOk) throw new OAuthFlowError('state_mismatch', 'OAuth state mismatch');
                return {
                    code: parsed.code,
                    state: receivedState,
                    clientId: parsed.clientId,
                    redirectUri: server.redirectUri,
                };
            });
            manualPromise.catch(() => undefined);

            const loopbackPromise = server.waitForCallback().then((res): OAuthCallback => ({
                code: res.code,
                state: res.state,
                clientId: res.clientId,
                redirectUri: server.redirectUri,
            }));
            loopbackPromise.catch(() => undefined);

            try {
                return await Promise.race([loopbackPromise, manualPromise, abortPromise]);
            } finally {
                manual.release();
                await server.dispose().catch(() => undefined);
            }
        };

        const ctx: OAuthLoginContext = {
            fetch: oauthFetch(),
            signal: abort.signal,
            method,
            hostId,
            ...(existingReg ? {
                registration: {
                    clientId: existingReg.clientId,
                    subject: existingReg.subject,
                    ...(existingReg.email ? { email: existingReg.email } : {}),
                },
            } : {}),
            authorize,
        };

        flow.promise = (async () => {
            try {
                const tokens = await handler.login(ctx);
                if (abort.signal.aborted) return;

                const storageKey = providerId === OPENAI_CHATGPT_PROVIDER_ID
                    ? chatGptStorageKey(tokens)
                    : handler.storageKey;
                await this.tokenStore.write(storageKey, tokens);

                // Discover default model best-effort so the connection is immediately usable.
                let defaultModel = DEFAULT_CHATGPT_MODEL;
                if (handler.discoverModels) {
                    try {
                        const found = await handler.discoverModels(
                            { fetch: oauthFetch(), signal: AbortSignal.timeout(12_000) },
                            tokens,
                        );
                        if (found.models[0]?.id) defaultModel = found.models[0].id;
                    } catch {
                        // Fall back cleanly to default model id.
                    }
                }

                // Match existing connection if reconnecting same account or explicit credentialId.
                const { connections } = await this.callbacks.listOAuthConnections();
                const matched = (credentialId ? connections.find((c) => c.id === credentialId) : undefined)
                    ?? connections.find((c) => c.oauthStorageKey === storageKey);

                const accountLabel = tokens.accountLabel ?? tokens.email ?? handler.label ?? 'ChatGPT';
                const savedId = await this.callbacks.upsertOAuthConnection({
                    ...(matched ? { id: matched.id } : {}),
                    providerId: handler.providerId,
                    oauthProviderId: handler.providerId,
                    oauthStorageKey: storageKey,
                    label: matched?.label || accountLabel,
                    endpoint: handler.canonicalBaseUrl,
                    model: matched?.model || defaultModel,
                    setActive: true,
                });

                if (savedId && tokens.clientId && tokens.subject) {
                    await this.saveRegistration({
                        providerId: handler.providerId,
                        credentialId: savedId,
                        clientId: tokens.clientId,
                        subject: tokens.subject,
                        ...(tokens.email ? { email: tokens.email } : {}),
                        label: accountLabel,
                    });
                }

                if (this.activeFlow?.id === seq) {
                    this.activeFlow = null;
                    this.authorizeUrl = null;
                    this.lastError = null;
                    this.callbacks.emitEvent({ type: 'snapshotChanged' });
                    this.callbacks.emitEvent({ type: 'oauthChanged' });
                }
            } catch (error) {
                if (existingReg && error instanceof OAuthFlowError && (error.code === 'invalid_client' || error.code === 'invalid_registration')) {
                    await this.deleteRegistration(existingReg.credentialId);
                }
                if (this.activeFlow?.id === seq) {
                    this.activeFlow = null;
                    this.authorizeUrl = null;
                    if (!(error instanceof OAuthCancelledError)) {
                        const detail = oauthErrorDetail(error);
                        this.lastError = {
                            valueKey: oauthErrorValueKey(error),
                            ...(detail ? { detail } : {}),
                        };
                    }
                    this.callbacks.emitEvent({ type: 'oauthChanged' });
                }
            } finally {
                resolveReady();
            }
        })();

        // Wait briefly for loopback server to bind & build authorizeUrl (or fail fast).
        await Promise.race([
            ready.promise,
            new Promise<void>((resolve) => setTimeout(resolve, 2500)),
        ]);

        return this.getState();
    }

    async submitManualCode(code: string): Promise<DesktopOAuthState> {
        if (!this.activeFlow) return this.getState();
        const trimmed = code.trim();
        if (!trimmed) return this.getState();
        this.activeFlow.manual.submit(trimmed);
        return this.getState();
    }

    async cancelSignIn(): Promise<DesktopOAuthState> {
        await this.cancelSignInInternal(true);
        return this.getState();
    }

    private async cancelSignInInternal(emit: boolean): Promise<void> {
        const current = this.activeFlow;
        this.activeFlow = null;
        this.authorizeUrl = null;
        this.lastError = null;
        if (current) {
            current.abort.abort();
            current.manual.release();
            await current.server?.cancel().catch(() => undefined);
            await current.promise.catch(() => undefined);
        }
        if (emit) this.callbacks.emitEvent({ type: 'oauthChanged' });
    }

    async clearConnectionTokens(connection: OAuthConnectionRecord, revokeRemote = true): Promise<void> {
        if (!connection.oauthProviderId) return;
        const handler = getOAuthProvider(connection.oauthProviderId);
        if (!handler) return;
        const storageKey = connection.oauthStorageKey ?? handler.storageKey;
        const scoped = this.scopedHandler(handler, storageKey);
        await this.tokenManager.withTokenLock(scoped, async () => {
            const existing = await this.readToken(storageKey);
            if (existing && revokeRemote && handler.revoke && !isOfflineMode()) {
                await handler.revoke(existing, {
                    fetch: oauthFetch(),
                    signal: AbortSignal.timeout(8_000),
                }).catch(() => undefined);
            }
            await this.tokenStore.write(storageKey, null);
        }).catch(() => undefined);
    }

    async signOut(connectionId: string): Promise<DesktopOAuthState> {
        const { connections } = await this.callbacks.listOAuthConnections();
        const target = connections.find((c) => c.id === connectionId);
        if (target) {
            await this.clearConnectionTokens(target, true);
        }
        await this.callbacks.deleteOAuthConnection(connectionId);
        this.lastError = null;
        this.callbacks.emitEvent({ type: 'snapshotChanged' });
        this.callbacks.emitEvent({ type: 'oauthChanged' });
        return this.getState();
    }

    async resolveAuth(connection: {
        oauthProviderId?: string;
        oauthStorageKey?: string;
    }, signal?: AbortSignal): Promise<{
        apiKey: string;
        apiStyle?: ApiStyle;
        subscription?: boolean;
        headers?: Record<string, string>;
        tokens: OAuthTokenSet;
    }> {
        if (!connection.oauthProviderId) {
            throw new OAuthReauthRequiredError('unknown');
        }
        const handler = getOAuthProvider(connection.oauthProviderId);
        if (!handler) throw new OAuthReauthRequiredError(connection.oauthProviderId);
        const storageKey = connection.oauthStorageKey ?? handler.storageKey;
        const scoped = this.scopedHandler(handler, storageKey);
        const tokens = await this.tokenManager.resolveTokens(scoped, {
            fetch: oauthFetch(),
            signal,
        });
        if (connection.oauthProviderId === OPENAI_CHATGPT_PROVIDER_ID && !chatGptPlanEnabled(tokens)) {
            throw new OAuthFlowError('plan_permission_missing', 'ChatGPT plan permission missing');
        }
        return {
            apiKey: tokens.accessToken,
            apiStyle: handler.apiStyle,
            subscription: handler.subscription,
            headers: handler.headers?.(tokens),
            tokens,
        };
    }

    async forceRefreshAuth(connection: {
        oauthProviderId?: string;
        oauthStorageKey?: string;
    }, signal?: AbortSignal): Promise<string | null> {
        if (!connection.oauthProviderId) return null;
        const handler = getOAuthProvider(connection.oauthProviderId);
        if (!handler) return null;
        const storageKey = connection.oauthStorageKey ?? handler.storageKey;
        const scoped = this.scopedHandler(handler, storageKey);
        try {
            const tokens = await this.tokenManager.forceRefreshTokens(scoped, {
                fetch: oauthFetch(),
                signal,
            });
            if (connection.oauthProviderId === OPENAI_CHATGPT_PROVIDER_ID && !chatGptPlanEnabled(tokens)) {
                return null;
            }
            return tokens.accessToken || null;
        } catch {
            return null;
        }
    }

    async discoverModels(connection: {
        oauthProviderId?: string;
        oauthStorageKey?: string;
    }, signal?: AbortSignal): Promise<LocalModelInfo[]> {
        if (!connection.oauthProviderId) throw new OAuthReauthRequiredError('unknown');
        const handler = getOAuthProvider(connection.oauthProviderId);
        if (!handler?.discoverModels) return [];
        const resolved = await this.resolveAuth(connection, signal);
        const result = await handler.discoverModels(
            { fetch: oauthFetch(), signal: signal ?? AbortSignal.timeout(12_000) },
            resolved.tokens,
        );
        return result.models;
    }

    async shutdown(): Promise<void> {
        await this.cancelSignInInternal(false);
    }
}
