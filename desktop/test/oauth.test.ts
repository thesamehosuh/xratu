import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computeChallenge, generateState, generateVerifier } from '../../packages/engine/src/oauth/pkce';
import { oauthErrorDetail } from '../../packages/engine/src/oauth/errorKeys';
import { buildChatGptAuthorizeUrl, chatGptPlanEnabled, chatGptStateMatches, chatGptStorageKey } from '../../packages/engine/src/oauth/providers/openaiChatGpt';
import { startLoopbackServer } from '../../packages/engine/src/oauth/server';
import { parseCallbackPaste } from '../../packages/engine/src/oauth/utils';
import { OAuthTokenManager } from '../../packages/engine/src/oauth/tokenManager';
import { OAuthFlowError, OAuthReauthRequiredError, type OAuthProviderHandler, type OAuthTokenSet } from '../../packages/engine/src/oauth/types';
import { credentialRequest } from '../shared/credential-broker';
import { isOAuthStorageEndpoint } from '../shared/model-connection';
import { isCliEngineEnabled } from '../shared/orchestration-contracts';
import { formatModelDisplayName } from '../../webview-ui/src/desktopConnections';
import { DesktopOAuthManager, oauthFetch } from '../host/oauth-manager';
import { applyNetworkConfig, getActiveNetworkConfig } from '../host/network-policy';

test('OAuth PKCE and ChatGPT authorize URL builder', () => {
    const verifier = generateVerifier();
    const state = generateState();
    const nonce = generateState();
    assert.ok(verifier.length >= 43);
    assert.ok(state.length >= 20);
    const challenge = computeChallenge(verifier);
    assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);

    const url = new URL(buildChatGptAuthorizeUrl({
        verifier,
        state,
        nonce,
        redirectUri: 'http://127.0.0.1:1455/auth/callback',
        hostId: 'urn:uuid:00000000-0000-4000-8000-000000000001',
    }));
    assert.equal(url.origin, 'https://auth.openai.com');
    assert.equal(url.pathname, '/api/accounts/authorize');
    assert.equal(url.searchParams.get('client_id'), 'dynamic_agent_client');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('code_challenge'), challenge);
    assert.equal(url.searchParams.get('state'), state);
    assert.equal(url.searchParams.get('nonce'), nonce);
    assert.equal(url.searchParams.get('agent_name_hint'), 'Xratu');
    assert.ok(url.searchParams.get('scope')?.includes('chatgpt.tokens.use.direct'));
});

test('OAuth callback paste parser and ChatGPT plan/storage helpers', () => {
    const parsedUrl = parseCallbackPaste('http://127.0.0.1:1455/auth/callback?code=abc123&state=st9&client_id=cid42');
    assert.deepEqual(parsedUrl, { code: 'abc123', state: 'st9', clientId: 'cid42' });
    const parsedRaw = parseCallbackPaste('raw_auth_code_99');
    assert.deepEqual(parsedRaw, { code: 'raw_auth_code_99' });

    const tokens: OAuthTokenSet = {
        accessToken: 'at',
        expiresAt: Date.now() + 60_000,
        clientId: 'client-1',
        subject: 'sub-1',
        scopes: ['openid', 'chatgpt.tokens.use.direct'],
    };
    assert.equal(chatGptPlanEnabled(tokens), true);
    assert.equal(chatGptPlanEnabled({ ...tokens, scopes: ['openid'] }), false);
    assert.match(chatGptStorageKey(tokens), /^openai-chatgpt\.[0-9a-f]{64}$/);
});

test('OAuth loopback server accepts matching callback and rejects state mismatch', async () => {
    const server = await startLoopbackServer({
        candidatePorts: [0],
        callbackPath: '/auth/callback',
        expectedState: 'expected-state',
    });
    const waiting = server.waitForCallback();
    const res = await fetch(`${server.redirectUri}?code=test-code&state=expected-state&client_id=issued-1`);
    assert.equal(res.status, 200);
    const result = await waiting;
    assert.deepEqual(result, { code: 'test-code', state: 'expected-state', iss: undefined, clientId: 'issued-1' });
    await server.dispose();

    const server2 = await startLoopbackServer({
        candidatePorts: [0],
        callbackPath: '/auth/callback',
        expectedState: 'good-state',
    });
    const waiting2 = server2.waitForCallback();
    const res2 = await fetch(`${server2.redirectUri}?code=test-code&state=wrong-state`);
    assert.equal(res2.status, 400);
    await assert.rejects(waiting2, (err: unknown) => err instanceof OAuthFlowError && err.code === 'state_mismatch');
    await server2.dispose();
});

test('OAuthTokenManager refreshes expired tokens and clears on permanent reauth', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-oauth-test-'));
    try {
        const backing = new Map<string, OAuthTokenSet>();
        let refreshCount = 0;
        const handler: OAuthProviderHandler = {
            providerId: 'test-oauth',
            storageKey: 'test-key',
            canonicalBaseUrl: 'https://api.example.com/v1',
            async login() {
                throw new Error('unused');
            },
            async refresh(tokens) {
                refreshCount++;
                if (tokens.refreshToken === 'revoked') return { kind: 'reauth' };
                return {
                    kind: 'refreshed',
                    tokens: { ...tokens, accessToken: `fresh-${refreshCount}`, expiresAt: Date.now() + 3_600_000 },
                };
            },
        };
        const mgr = new OAuthTokenManager({
            lockDir: path.join(dir, 'locks'),
            store: {
                read: async (k) => backing.get(k) ?? null,
                write: async (k, v) => { if (v) backing.set(k, v); else backing.delete(k); },
            },
        });
        backing.set('test-key', { accessToken: 'stale', refreshToken: 'ok', expiresAt: Date.now() - 1000 });
        const fresh = await mgr.resolve(handler, { fetch });
        assert.equal(fresh, 'fresh-1');
        assert.equal(refreshCount, 1);

        // Second call hits cache without refreshing
        assert.equal(await mgr.resolve(handler, { fetch }), 'fresh-1');
        assert.equal(refreshCount, 1);

        // Permanent reauth clears storage
        backing.set('test-key', { accessToken: 'stale2', refreshToken: 'revoked', expiresAt: Date.now() - 1000 });
        await assert.rejects(() => mgr.resolve(handler, { fetch }), OAuthReauthRequiredError);
        assert.equal(backing.has('test-key'), false);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('OAuth keyring endpoints, opt-in CLI engines, and model display formatting', () => {
    const storageEndpoint = 'oauth://openai-chatgpt.0123456789abcdef';
    assert.equal(isOAuthStorageEndpoint(storageEndpoint), true);
    assert.equal(isOAuthStorageEndpoint('https://api.openai.com/v1'), false);
    assert.equal(isOAuthStorageEndpoint('oauth://bad/path?x=1'), false);

    // OAuth token JSON blobs (including spaces & >4 KiB JWTs) must pass credentialRequest schema.
    const bigJwt = 'a'.repeat(5000);
    const parsed = credentialRequest.safeParse({
        operation: 'seal',
        id: '11111111-1111-4111-8111-111111111111',
        payload: {
            ownerId: '22222222-2222-4222-8222-222222222222',
            endpoint: storageEndpoint,
            key: JSON.stringify({ accessToken: bigJwt, accountLabel: 'User Name' }),
        },
    });
    assert.equal(parsed.success, true);

    // CLI engines must be strictly opt-in, not auto-enabled solely because a binary exists on PATH.
    assert.equal(isCliEngineEnabled({ activeEngine: 'xratu' }, 'opencode', true), false);
    assert.equal(isCliEngineEnabled({ activeEngine: 'xratu', enabledEngines: ['opencode'] }, 'opencode', true), true);
    assert.equal(isCliEngineEnabled({ activeEngine: 'codex' }, 'codex', true), true);

    // Human-readable model names
    assert.equal(formatModelDisplayName('gpt-6.2-sol'), 'GPT 6.2 Sol');
    assert.equal(formatModelDisplayName('gpt-6-luna'), 'GPT 6 Luna');
    assert.equal(formatModelDisplayName('claude-sonnet-4-6'), 'Claude Sonnet 4.6');
    assert.equal(formatModelDisplayName('openai/gpt-5.4-mini'), 'GPT 5.4 Mini');
    assert.equal(formatModelDisplayName('default'), 'CLI Default');
});

test('ChatGPT OAuth accepts decorated redirect state, preserves error callbacks without state, and redacts JWT details', async () => {
    assert.equal(chatGptStateMatches('abc123', 'abc123'), true);
    assert.equal(chatGptStateMatches('abc123.onboarding_entrypoint=codex', 'abc123'), true);
    assert.equal(chatGptStateMatches('abc123extra', 'abc123'), false);
    assert.equal(chatGptStateMatches('wrong.onboarding_entrypoint=codex', 'abc123'), false);

    // Loopback server accepts dot-decorated ChatGPT state via stateMatches
    const server = await startLoopbackServer({
        candidatePorts: [0],
        callbackPath: '/auth/callback',
        expectedState: 'base-state-1',
        stateMatches: chatGptStateMatches,
    });
    const waiting = server.waitForCallback();
    const res = await fetch(`${server.redirectUri}?code=code-1&state=base-state-1.onboarding_entrypoint%3Dchatgpt&client_id=cid-1`);
    assert.equal(res.status, 200);
    const callback = await waiting;
    assert.equal(callback.code, 'code-1');
    assert.equal(callback.state, 'base-state-1.onboarding_entrypoint=chatgpt');
    assert.equal(callback.clientId, 'cid-1');
    await server.dispose();

    // Error callback with no state reports the actual OAuth error instead of state_mismatch
    const errServer = await startLoopbackServer({
        candidatePorts: [0],
        callbackPath: '/auth/callback',
        expectedState: 'base-state-2',
        stateMatches: chatGptStateMatches,
    });
    const waitingErr = errServer.waitForCallback();
    const errRes = await fetch(`${errServer.redirectUri}?error=invalid_request&error_description=Bad+redirect`);
    assert.equal(errRes.status, 400);
    await assert.rejects(waitingErr, (err: unknown) => (
        err instanceof OAuthFlowError && err.code === 'invalid_request' && err.message.includes('Bad redirect')
    ));
    await errServer.dispose();

    // oauthErrorDetail keeps actionable error codes/messages while redacting JWTs
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturePayloadValue12345';
    const detail = oauthErrorDetail(new OAuthFlowError('invalid_id_token', `Token rejected: ${jwt}`));
    assert.ok(detail);
    assert.match(detail, /^invalid_id_token:/);
    assert.doesNotMatch(detail, /signaturePayloadValue12345/);
    assert.match(detail, /\[redacted-jwt\]/);
});

test('oauthFetch reuses a stable transport function until network config changes', () => {
    const prev = getActiveNetworkConfig();
    try {
        applyNetworkConfig({ offline: false, proxyMode: 'off', proxyUrl: '', noProxy: '' });
        const f1 = oauthFetch();
        const f2 = oauthFetch();
        assert.equal(f1, f2, 'repeated oauthFetch calls with unchanged network config must return the same function reference for OIDC WeakMap cache');

        // Re-applying an identical config preserves the transport reference
        applyNetworkConfig({ offline: false, proxyMode: 'off', proxyUrl: '', noProxy: '' });
        assert.equal(oauthFetch(), f1);

        // Changing network config refreshes the transport function
        applyNetworkConfig({ offline: false, proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890', noProxy: '' });
        const f3 = oauthFetch();
        assert.notEqual(f3, f1, 'changing network config must allocate a fresh transport reference');
        assert.equal(oauthFetch(), f3, 'subsequent calls reuse the refreshed transport');
    } finally {
        applyNetworkConfig(prev);
    }
});

test('DesktopOAuthManager deduplicates previous account registrations by subject/email', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-oauth-dedupe-'));
    try {
        const oauthDir = path.join(dir, 'oauth');
        await mkdir(oauthDir, { recursive: true });
        await writeFile(path.join(oauthDir, 'registrations.json'), JSON.stringify({
            'cred-1': {
                providerId: 'chatgpt-codex',
                credentialId: 'cred-1',
                clientId: 'c1',
                subject: 'sub-1',
                email: 'test@gmail.com',
                label: 'test@gmail.com',
            },
            'cred-2': {
                providerId: 'chatgpt-codex',
                credentialId: 'cred-2',
                clientId: 'c2',
                subject: 'sub-1',
                email: 'test@gmail.com',
                label: 'test@gmail.com',
            },
            'cred-3': {
                providerId: 'chatgpt-codex',
                credentialId: 'cred-3',
                clientId: 'c3',
                subject: 'sub-2',
                email: 'other@gmail.com',
                label: 'other@gmail.com',
            },
        }));
        const manager = new DesktopOAuthManager(dir, {
            emitEvent: () => undefined,
            seal: async () => undefined,
            unseal: async () => undefined,
            listOAuthConnections: async () => ({ connections: [] }),
            upsertOAuthConnection: async () => undefined,
            deleteOAuthConnection: async () => undefined,
            getLocale: () => 'en',
        });
        const state = await manager.getState();
        const labels = (state.registrations ?? []).map((r) => r.label);
        assert.deepEqual(labels, ['test@gmail.com', 'other@gmail.com']);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
