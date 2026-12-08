import { isInvalidGrantError } from '../providerErrors';
import type { OAuthRefreshResult, OAuthTokenSet } from './types';
import { OAuthFlowError } from './types';
import { oauthRequest } from './http';
import { isTokenExpired, parseOAuthErrorBody } from './utils';

export interface TokenEndpointRefreshOptions {
    tokenUrl: string;
    clientId: string;
    tokens: OAuthTokenSet;
    fetch: typeof fetch;
    extraParams?: Record<string, string>;
    skewMs?: number;
    isPermanentFailure?: (status: number, body: string) => boolean;
    parseTokens?: (json: Record<string, unknown>, previous: OAuthTokenSet) => OAuthTokenSet;
    signal?: AbortSignal;
}

export function defaultParseTokenResponse(
    json: Record<string, unknown>,
    previous: OAuthTokenSet,
): OAuthTokenSet {
    const accessToken = json.access_token;
    if (typeof accessToken !== 'string' || !accessToken) {
        throw new OAuthFlowError('bad_response', 'Token endpoint response missing access_token');
    }
    const expiresIn = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) && json.expires_in > 0
        ? json.expires_in
        : null;
    const scope = json.scope;
    return {
        accessToken,
        refreshToken: typeof json.refresh_token === 'string' && json.refresh_token
            ? json.refresh_token
            : previous.refreshToken,
        expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : 0,
        accountId: previous.accountId,
        scopes: typeof scope === 'string' && scope ? scope.split(' ') : previous.scopes,
        tokenType: typeof json.token_type === 'string' ? json.token_type : previous.tokenType,
    };
}

export async function refreshWithTokenEndpoint(opts: TokenEndpointRefreshOptions): Promise<OAuthRefreshResult> {
    const { tokens } = opts;
    if (!tokens.refreshToken) {
        return { kind: 'reauth' };
    }

    const parse = opts.parseTokens ?? defaultParseTokenResponse;
    const skewMs = opts.skewMs ?? 0;

    let status: number;
    let body: string;
    try {
        const res = await oauthRequest({ fetch: opts.fetch, signal: opts.signal }, opts.tokenUrl, {
            method: 'POST',
            headers: {
                'content-type': 'application/x-www-form-urlencoded',
                accept: 'application/json',
            },
            body: new URLSearchParams({
                grant_type: 'refresh_token',
                refresh_token: tokens.refreshToken,
                client_id: opts.clientId,
                ...opts.extraParams,
            }).toString(),
        });
        status = res.status;
        body = res.body;
    } catch (networkError) {
        opts.signal?.throwIfAborted();
        if (!isTokenExpired(tokens, skewMs)) return { kind: 'keep', tokens };
        throw networkError;
    }

    if (status === 200) {
        let json: Record<string, unknown>;
        try {
            json = JSON.parse(body) as Record<string, unknown>;
        } catch {
            if (!isTokenExpired(tokens, skewMs)) return { kind: 'keep', tokens };
            throw new OAuthFlowError('bad_response', 'Token endpoint 200 response was not JSON');
        }
        try {
            return { kind: 'refreshed', tokens: parse(json, tokens) };
        } catch (error) {
            if (!isTokenExpired(tokens, skewMs)) return { kind: 'keep', tokens };
            throw error;
        }
    }

    if (isInvalidGrantError(status, body) || opts.isPermanentFailure?.(status, body)) {
        return { kind: 'reauth' };
    }

    if (!isTokenExpired(tokens, skewMs)) return { kind: 'keep', tokens };
    const parsed = parseOAuthErrorBody(body);
    throw new OAuthFlowError(
        parsed?.error ?? `http_${status}`,
        parsed?.description ?? `Token refresh failed (HTTP ${status})`,
    );
}
