import type { OAuthLoginContext, OAuthProviderHandler, OAuthRefreshResult, OAuthTokenSet } from './types';
import { OAuthReauthRequiredError } from './types';
import { isTokenExpired } from './utils';
import { abortable, oauthLockPath, withDirectoryLock } from './refreshLock';

export interface OAuthTokenStore {
    read(storageKey: string): Promise<OAuthTokenSet | null>;
    write(storageKey: string, tokens: OAuthTokenSet | null): Promise<void>;
}

export interface TokenManagerOptions {
    store: OAuthTokenStore;
    lockDir: string;
    skewMs?: number;
    lockTimeoutMs?: number;
    refreshTimeoutMs?: number;
}

function sameRecord(a: OAuthTokenSet | null, b: OAuthTokenSet | null): boolean {
    if (a === null || b === null) return a === b;
    return a.refreshToken === b.refreshToken && a.accessToken === b.accessToken;
}

export class OAuthTokenManager {
    private readonly store: OAuthTokenStore;
    private readonly lockDir: string;
    private readonly skewMs: number;
    private readonly lockTimeoutMs?: number;
    private readonly refreshTimeoutMs: number;
    private readonly inFlight = new Map<string, Promise<OAuthTokenSet>>();
    private readonly inFlightForced = new Map<string, boolean>();

    constructor(opts: TokenManagerOptions) {
        this.store = opts.store;
        this.lockDir = opts.lockDir;
        this.skewMs = opts.skewMs ?? 5 * 60 * 1000;
        this.lockTimeoutMs = opts.lockTimeoutMs;
        this.refreshTimeoutMs = opts.refreshTimeoutMs ?? 60_000;
    }

    resolve(handler: OAuthProviderHandler, ctx: OAuthLoginContext): Promise<string> {
        return this.resolveInternal(handler, ctx, false).then((r) => r.accessToken);
    }

    resolveTokens(handler: OAuthProviderHandler, ctx: OAuthLoginContext): Promise<OAuthTokenSet> {
        return this.resolveInternal(handler, ctx, false);
    }

    forceRefresh(handler: OAuthProviderHandler, ctx: OAuthLoginContext): Promise<string> {
        return this.resolveInternal(handler, ctx, true).then((r) => r.accessToken);
    }

    withTokenLock<T>(handler: OAuthProviderHandler, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        return withDirectoryLock(oauthLockPath(this.lockDir, handler.storageKey), {
            timeoutMs: this.lockTimeoutMs, signal,
        }, fn);
    }

    forceRefreshTokens(handler: OAuthProviderHandler, ctx: OAuthLoginContext): Promise<OAuthTokenSet> {
        return this.resolveInternal(handler, ctx, true);
    }

    private resolveInternal(handler: OAuthProviderHandler, ctx: OAuthLoginContext, force: boolean): Promise<OAuthTokenSet> {
        ctx.signal?.throwIfAborted();
        const key = handler.storageKey;
        const existing = this.inFlight.get(key);
        if (existing && (!force || this.inFlightForced.get(key) === true)) return abortable(existing, ctx.signal);
        if (existing && force) {
            return abortable(existing, ctx.signal)
                .catch(() => undefined)
                .then(() => this.resolveInternal(handler, ctx, true));
        }
        const promise = this.doResolve(handler, ctx, force).finally(() => {
            if (this.inFlight.get(key) === promise) {
                this.inFlight.delete(key);
                this.inFlightForced.delete(key);
            }
        });
        this.inFlight.set(key, promise);
        this.inFlightForced.set(key, force);
        return abortable(promise, ctx.signal);
    }

    private async doResolve(handler: OAuthProviderHandler, ctx: OAuthLoginContext, force: boolean): Promise<OAuthTokenSet> {
        const key = handler.storageKey;
        const snapshot = await this.store.read(key);
        if (!snapshot) throw new OAuthReauthRequiredError(handler.providerId);
        if (!force && !isTokenExpired(snapshot, this.skewMs)) return snapshot;

        return this.withTokenLock(handler, async () => {
            const current = await this.store.read(key);
            if (!current) throw new OAuthReauthRequiredError(handler.providerId);
            let working = snapshot;
            if (!sameRecord(current, snapshot)) {
                if (force && current.accessToken !== snapshot.accessToken && !isTokenExpired(current, 0)) return current;
                if (!force && !isTokenExpired(current, this.skewMs)) return current;
                working = current;
            }
            if (!force && !isTokenExpired(working, this.skewMs)) return working;

            ctx.signal?.throwIfAborted();
            const refreshAbort = new AbortController();
            const hardAbort = new AbortController();
            let graceTimer: ReturnType<typeof setTimeout> | undefined;
            const refreshTimer = setTimeout(() => {
                const timeoutErr = new DOMException('OAuth token refresh timed out', 'TimeoutError');
                refreshAbort.abort(timeoutErr);
                // Allow a brief grace window after signaling abort so a handler that already
                // rotated the refresh token can return `persist_and_fail` before we hard-reject.
                graceTimer = setTimeout(() => hardAbort.abort(timeoutErr), 1_000);
            }, this.refreshTimeoutMs);
            let result: OAuthRefreshResult;
            try {
                result = await abortable(
                    handler.refresh(working, { ...ctx, signal: refreshAbort.signal }),
                    hardAbort.signal,
                );
            } finally {
                clearTimeout(refreshTimer);
                if (graceTimer) clearTimeout(graceTimer);
            }

            const latest = await this.store.read(key);
            if (!sameRecord(latest, working)) {
                if (latest && !isTokenExpired(latest, 0)) return latest;
                throw new OAuthReauthRequiredError(handler.providerId);
            }

            if (result.kind === 'keep') return result.tokens;
            if (result.kind === 'persist_and_fail') {
                await this.store.write(key, result.tokens);
                throw result.error;
            }
            if (result.kind === 'reauth') {
                await this.store.write(key, null);
                throw new OAuthReauthRequiredError(handler.providerId);
            }

            await this.store.write(key, result.tokens);
            return result.tokens;
        }, ctx.signal);
    }
}
