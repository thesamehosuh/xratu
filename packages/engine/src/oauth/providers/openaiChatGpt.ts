/** OpenAI's public Sign in with ChatGPT contract, including dynamic clients. */
import { createHash, createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import { generateState, generateVerifier, computeChallenge } from '../pkce';
import { oauthRequest } from '../http';
import { abortable } from '../refreshLock';
import { refreshWithTokenEndpoint } from '../tokenEndpoint';
import { OAuthFlowError, type OAuthLoginContext, type OAuthProviderHandler, type OAuthTokenSet } from '../types';
import { parseOAuthErrorBody, expiryFromJwt } from '../utils';
import type { LocalModelInfo, ThinkingLevel } from '../../local/localTypes';
import { THINKING_LEVELS } from '../../local/localTypes';

export const OPENAI_CHATGPT_PROVIDER_ID = 'chatgpt-codex';
export const OPENAI_CHATGPT_STORAGE_KEY = 'openai-chatgpt';
export const OPENAI_CHATGPT_BASE_URL = 'https://api.openai.com/v1';
const ISSUER = 'https://auth.openai.com';
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const DYNAMIC_CLIENT = 'dynamic_agent_client';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const CLOCK_SKEW_SECONDS = 30;

/**
 * ChatGPT occasionally appends `.onboarding_entrypoint=...` (or similar dot-delimited
 * suffixes) to the returned `state` parameter. Accept both exact matches and decorated
 * prefixes of the expected random state token.
 */
export function chatGptStateMatches(received: string, expected: string): boolean {
    if (!received || !expected) return false;
    return received === expected || received.startsWith(`${expected}.`);
}

export function chatGptStorageKey(tokens: OAuthTokenSet): string {
    if (!tokens.clientId || !tokens.subject) throw new OAuthFlowError('bad_response', 'Missing validated registration');
    return `${OPENAI_CHATGPT_STORAGE_KEY}.${createHash('sha256').update(JSON.stringify([tokens.clientId, tokens.subject])).digest('hex')}`;
}

type JsonObject = Record<string, unknown>;
interface ValidatedIdentity extends JsonObject { sub: string }
function asObject(value: unknown): JsonObject | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null;
}

function jsonObject(body: string): JsonObject {
    try {
        const parsed = asObject(JSON.parse(body));
        if (parsed) return parsed;
    } catch { /* classified below */ }
    throw new OAuthFlowError('bad_response', 'Invalid OAuth JSON response');
}

function requireSuccess(status: number, body: string): void {
    if (status >= 200 && status < 300) return;
    const error = parseOAuthErrorBody(body);
    throw new OAuthFlowError(error?.error ?? `http_${status}`, error?.description ?? `OAuth HTTP ${status}`);
}

async function getJson(ctx: OAuthLoginContext, url: string): Promise<JsonObject> {
    const response = await oauthRequest(ctx, url, { headers: { accept: 'application/json' } });
    requireSuccess(response.status, response.body);
    return jsonObject(response.body);
}

const OIDC_METADATA_TTL_MS = 15 * 60_000;
const OIDC_JWKS_TTL_MS = 15 * 60_000;
const OIDC_VERIFY_TIMEOUT_MS = 15_000;
const MAX_OIDC_CACHE_KEYS = 16;

interface OidcCacheEntry {
    metadata?: { doc: JsonObject; expiresAt: number };
    jwks: Map<string, { doc: JsonObject; expiresAt: number }>;
}

const oidcCacheByKey = new Map<string, OidcCacheEntry>();

function oidcCacheFor(ctx: OAuthLoginContext): OidcCacheEntry {
    const key = ctx.oidcCacheKey || ISSUER;
    let entry = oidcCacheByKey.get(key);
    if (!entry) {
        if (oidcCacheByKey.size >= MAX_OIDC_CACHE_KEYS) {
            const oldest = oidcCacheByKey.keys().next().value;
            if (oldest !== undefined) oidcCacheByKey.delete(oldest);
        }
        entry = { jwks: new Map() };
        oidcCacheByKey.set(key, entry);
    }
    return entry;
}

export function clearChatGptOidcCache(cacheKey?: string): void {
    if (cacheKey) oidcCacheByKey.delete(cacheKey);
    else oidcCacheByKey.clear();
}

async function metadata(ctx: OAuthLoginContext, forceRefresh = false): Promise<JsonObject> {
    const cache = oidcCacheFor(ctx);
    const now = Date.now();
    if (!forceRefresh && cache.metadata && cache.metadata.expiresAt > now) {
        return cache.metadata.doc;
    }
    const doc = await getJson(ctx, `${ISSUER}/.well-known/openid-configuration`);
    if (doc.issuer !== ISSUER) throw new OAuthFlowError('bad_response', 'Unexpected OAuth issuer');
    cache.metadata = { doc, expiresAt: now + OIDC_METADATA_TTL_MS };
    return doc;
}

async function fetchJwks(ctx: OAuthLoginContext, jwksUri: string, forceRefresh = false): Promise<JsonObject> {
    const cache = oidcCacheFor(ctx);
    const now = Date.now();
    const cached = cache.jwks.get(jwksUri);
    if (!forceRefresh && cached && cached.expiresAt > now) {
        return cached.doc;
    }
    const doc = await getJson(ctx, jwksUri);
    if (cache.jwks.size > 16) cache.jwks.clear();
    cache.jwks.set(jwksUri, { doc, expiresAt: now + OIDC_JWKS_TTL_MS });
    return doc;
}

function findMatchingJwk(jwks: JsonObject, kid: string, expectedKty: string, alg: string): JsonObject | undefined {
    if (!Array.isArray(jwks.keys)) return undefined;
    return jwks.keys
        .map((candidate: unknown) => asObject(candidate))
        .find((k) => k && k.kid === kid && k.kty === expectedKty
            && (!k.use || k.use === 'sig') && (!k.alg || k.alg === alg)) ?? undefined;
}

function issuerEndpoint(value: unknown): string {
    if (typeof value !== 'string') throw new OAuthFlowError('bad_response', 'Missing OpenID endpoint');
    const url = new URL(value);
    if (url.origin !== ISSUER || url.username || url.password) throw new OAuthFlowError('bad_response', 'Unexpected OpenID endpoint');
    return url.toString();
}

export async function validateChatGptIdToken(ctx: OAuthLoginContext, token: string, clientId: string, nonce?: string): Promise<ValidatedIdentity> {
    const parts = token.split('.');
    if (parts.length !== 3) throw new OAuthFlowError('invalid_id_token', 'Malformed ID token');
    const header = jsonObject(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const claims = jsonObject(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const alg = header.alg;
    if ((alg !== 'RS256' && alg !== 'ES256') || typeof header.kid !== 'string') {
        throw new OAuthFlowError('invalid_id_token', 'Unsupported ID token signature');
    }
    const doc = await metadata(ctx);
    const jwksUri = issuerEndpoint(doc.jwks_uri);
    const expectedKty = alg === 'ES256' ? 'EC' : 'RSA';
    let jwks = await fetchJwks(ctx, jwksUri);
    let key = findMatchingJwk(jwks, header.kid, expectedKty, alg);
    if (!key) {
        // Key may have rotated since the last cached JWKS fetch; force one refresh.
        const freshDoc = await metadata(ctx, true);
        const freshJwksUri = issuerEndpoint(freshDoc.jwks_uri);
        jwks = await fetchJwks(ctx, freshJwksUri, true);
        key = findMatchingJwk(jwks, header.kid, expectedKty, alg);
    }
    if (!key) throw new OAuthFlowError('invalid_id_token', 'Invalid ID token signature');
    let validSignature = false;
    try {
        const publicKey = createPublicKey({ key: key as JsonWebKey, format: 'jwk' });
        const payload = Buffer.from(`${parts[0]}.${parts[1]}`);
        const sig = Buffer.from(parts[2], 'base64url');
        validSignature = alg === 'ES256'
            ? verify('sha256', payload, { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig)
            : verify('RSA-SHA256', payload, publicKey, sig);
    } catch {
        throw new OAuthFlowError('invalid_id_token', 'Invalid ID token signature');
    }
    if (!validSignature) {
        throw new OAuthFlowError('invalid_id_token', 'Invalid ID token signature');
    }
    const now = Date.now() / 1000;
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== ISSUER || !audience.includes(clientId)
        || (audience.length > 1 && claims.azp !== clientId)
        || typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= now - CLOCK_SKEW_SECONDS
        || (typeof claims.nbf === 'number' && claims.nbf > now + 60)
        || typeof claims.sub !== 'string' || !claims.sub
        || (nonce !== undefined && claims.nonce !== nonce)) {
        throw new OAuthFlowError('invalid_id_token', 'Invalid ID token claims');
    }
    return { ...claims, sub: claims.sub };
}

export function buildChatGptAuthorizeUrl(input: { verifier: string; state: string; nonce: string; redirectUri: string; hostId: string; registration?: OAuthLoginContext['registration']; authorizeEndpoint?: string }): string {
    const url = new URL(input.authorizeEndpoint ?? AUTHORIZE_URL);
    const registration = input.registration;
    const params = {
        client_id: registration?.clientId ?? DYNAMIC_CLIENT,
        ext_agent_host_id: input.hostId,
        response_type: 'code', redirect_uri: input.redirectUri,
        scope: `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`,
        resource: OPENAI_CHATGPT_BASE_URL,
        state: input.state, nonce: input.nonce,
        code_challenge_method: 'S256', code_challenge: computeChallenge(input.verifier),
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (!registration) url.searchParams.set('agent_name_hint', 'Xratu');
    if (registration?.idToken) url.searchParams.set('id_token_hint', registration.idToken);
    if (registration?.email) url.searchParams.set('login_hint', registration.email);
    return url.toString();
}

function tokenSet(json: JsonObject, clientId: string, claims?: ValidatedIdentity, previous?: OAuthTokenSet): OAuthTokenSet {
    if (typeof json.access_token !== 'string' || !json.access_token) throw new OAuthFlowError('bad_response', 'Missing access token');
    const seconds = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) && json.expires_in > 0 ? json.expires_in : 0;
    const subject = claims?.sub ?? previous?.subject;
    const email = typeof claims?.email === 'string' ? claims.email : previous?.email;
    return {
        accessToken: json.access_token,
        refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : previous?.refreshToken,
        expiresAt: seconds ? Date.now() + seconds * 1000 : expiryFromJwt(json.access_token) ?? 0,
        clientId, subject, email, accountId: subject,
        accountLabel: email,
        idToken: typeof json.id_token === 'string' ? json.id_token : previous?.idToken,
        scopes: typeof json.scope === 'string' ? json.scope.split(/\s+/).filter(Boolean) : previous?.scopes ?? [],
        tokenType: typeof json.token_type === 'string' ? json.token_type : previous?.tokenType,
    };
}

async function login(ctx: OAuthLoginContext): Promise<OAuthTokenSet> {
    if (!ctx.authorize || !ctx.hostId) throw new OAuthFlowError('not_implemented', 'Browser authorization unavailable');
    const verifier = generateVerifier(), state = generateState(), nonce = generateState();
    const callback = await ctx.authorize({
        expectedState: state,
        stateMatches: chatGptStateMatches,
        buildUrl: (redirectUri) => buildChatGptAuthorizeUrl({
            verifier, state, nonce, redirectUri, hostId: ctx.hostId!, registration: ctx.registration,
        }),
    });
    if (!callback.state || !chatGptStateMatches(callback.state, state)) {
        throw new OAuthFlowError('state_mismatch', 'OAuth state mismatch');
    }
    const clientId = callback.clientId ?? ctx.registration?.clientId;
    if (!clientId || clientId === DYNAMIC_CLIENT || (ctx.registration && callback.clientId && callback.clientId !== ctx.registration.clientId)) {
        throw new OAuthFlowError('invalid_registration', 'Missing or mismatched issued client ID');
    }
    let tokenEndpoint = TOKEN_URL;
    try {
        const doc = await metadata(ctx);
        if (typeof doc.token_endpoint === 'string') tokenEndpoint = issuerEndpoint(doc.token_endpoint);
    } catch {
        // Fall back to canonical token endpoint if discovery fails transiently.
    }
    const response = await oauthRequest(ctx, tokenEndpoint, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId,
            code: callback.code, code_verifier: verifier, redirect_uri: callback.redirectUri, resource: OPENAI_CHATGPT_BASE_URL }).toString(),
    });
    requireSuccess(response.status, response.body);
    const json = jsonObject(response.body);
    if (typeof json.id_token !== 'string') throw new OAuthFlowError('invalid_id_token', 'Missing ID token');
    const claims = await validateChatGptIdToken(ctx, json.id_token, clientId, nonce);
    if (ctx.registration && claims.sub !== ctx.registration.subject) throw new OAuthFlowError('account_mismatch', 'Returning account identity changed');
    return tokenSet(json, clientId, claims);
}

export function parseChatGptModels(data: unknown): LocalModelInfo[] {
    const list = data && typeof data === 'object' ? (data as Record<string, unknown>).models : null;
    if (!Array.isArray(list)) throw new OAuthFlowError('bad_response', 'Missing ChatGPT model catalog');
    const objects = list
        .map((m: unknown) => asObject(m))
        .filter((m): m is JsonObject & { slug: string } => !!m && typeof m.slug === 'string' && !!m.slug);
    const listed = objects.filter((m) => m.visibility === 'list');
    const visible = listed.length > 0 ? listed : objects.filter((m) => m.visibility !== 'hide');
    visible.sort((a, b) => {
        const pa = typeof a.priority === 'number' && Number.isFinite(a.priority) ? a.priority : 9999;
        const pb = typeof b.priority === 'number' && Number.isFinite(b.priority) ? b.priority : 9999;
        return pa - pb;
    });
    return visible.map((m) => {
        const levels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels
            .map((v: unknown) => asObject(v)?.effort).filter((v: unknown): v is ThinkingLevel => typeof v === 'string' && THINKING_LEVELS.includes(v as ThinkingLevel)) : [];
        const window = typeof m.context_window === 'number' && Number.isFinite(m.context_window) && m.context_window >= 1024
            ? Math.round(m.context_window)
            : undefined;
        return {
            id: m.slug, displayName: typeof m.display_name === 'string' ? m.display_name : m.slug,
            ...(window ? { contextWindow: window, contextWindowReported: true } : {}),
            supportsTools: true,
            ...(Array.isArray(m.input_modalities) ? { supportsVision: m.input_modalities.includes('image') } : {}),
            ...(levels.length ? { supportsReasoning: true, reasoningLevels: levels } : {}),
        };
    });
}

export const openAiChatGptHandler: OAuthProviderHandler = {
    providerId: OPENAI_CHATGPT_PROVIDER_ID, storageKey: OPENAI_CHATGPT_STORAGE_KEY,
    canonicalBaseUrl: OPENAI_CHATGPT_BASE_URL, apiStyle: 'responses', subscription: true,
    label: 'ChatGPT', methods: ['browser'], login,
    async refresh(tokens, ctx) {
        if (!tokens.clientId || !tokens.subject) return { kind: 'reauth' };
        const result = await refreshWithTokenEndpoint({ tokenUrl: TOKEN_URL, clientId: tokens.clientId,
            tokens, fetch: ctx.fetch, signal: ctx.signal, extraParams: { resource: OPENAI_CHATGPT_BASE_URL },
            isPermanentFailure: (_status, body) => /refresh_token_(expired|reused|invalidated)/i.test(body),
            parseTokens: (json) => tokenSet(json, tokens.clientId!, undefined, tokens),
        });
        if (result.kind === 'refreshed' && result.tokens.idToken !== tokens.idToken && result.tokens.idToken) {
            const verifyAbort = new AbortController();
            const verifyTimer = setTimeout(
                () => verifyAbort.abort(new DOMException('OIDC ID token verification timed out', 'TimeoutError')),
                OIDC_VERIFY_TIMEOUT_MS,
            );
            const verifySignal = ctx.signal
                ? AbortSignal.any([ctx.signal, verifyAbort.signal])
                : verifyAbort.signal;
            try {
                const claims = await validateChatGptIdToken(
                    { ...ctx, signal: verifySignal },
                    result.tokens.idToken,
                    tokens.clientId,
                );
                if (claims.sub !== tokens.subject) throw new OAuthFlowError('account_mismatch', 'Refreshed identity changed');
            } catch (err) {
                if (err instanceof OAuthFlowError && (err.code === 'invalid_id_token' || err.code === 'account_mismatch')) {
                    throw err;
                }
                // Token endpoint already rotated the refresh token; preserve it on disk
                // (with immediate expiry and WITHOUT accepting the unverified access token)
                // so a transient OIDC discovery/JWKS outage or timeout does not permanently lock the user out.
                if (result.tokens.refreshToken && result.tokens.refreshToken !== tokens.refreshToken) {
                    return {
                        kind: 'persist_and_fail',
                        tokens: {
                            ...tokens,
                            refreshToken: result.tokens.refreshToken,
                            expiresAt: 1,
                        },
                        error: err instanceof Error ? err : new Error(String(err)),
                    };
                }
                throw err;
            } finally {
                clearTimeout(verifyTimer);
            }
        }
        return result;
    },
    async discoverModels(ctx, tokens) {
        if (!chatGptPlanEnabled(tokens)) throw new OAuthFlowError('plan_permission_missing', 'ChatGPT plan permission was not granted');
        const response = await oauthRequest(ctx, `${OPENAI_CHATGPT_BASE_URL}/models`, {
            headers: { accept: 'application/json', authorization: `Bearer ${tokens.accessToken}` },
        });
        requireSuccess(response.status, response.body);
        return { models: parseChatGptModels(jsonObject(response.body)) };
    },
    async revoke(tokens, ctx) {
        if (!tokens.refreshToken || !tokens.clientId) return;
        for (let attempt = 0; ; attempt++) {
            let transient = true;
            try {
                const doc = await metadata(ctx);
                const response = await oauthRequest(ctx, issuerEndpoint(doc.revocation_endpoint), {
                    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({ token: tokens.refreshToken, token_type_hint: 'refresh_token', client_id: tokens.clientId }).toString(),
                });
                transient = response.status >= 500;
                requireSuccess(response.status, response.body);
                return;
            } catch (error) {
                ctx.signal?.throwIfAborted();
                if (!transient || attempt >= 1) throw error;
                await abortable(new Promise<void>((resolve) => setTimeout(resolve, 250)), ctx.signal);
            }
        }
    },
};

export function chatGptPlanEnabled(tokens: OAuthTokenSet): boolean { return tokens.scopes?.includes(PLAN_SCOPE) === true; }
