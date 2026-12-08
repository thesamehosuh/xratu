export interface ParsedOAuthError {
    error: string;
    description?: string;
}

export const OAUTH_ERROR_BODY_MAX = 8 * 1024;

const FORM_ERROR_RE = /(?:^|&)error=([^&]*)/;
const FORM_DESC_RE = /(?:^|&)error_description=([^&]*)/;

function safeDecode(value: string): string {
    try {
        return decodeURIComponent(value.replace(/\+/g, ' '));
    } catch {
        return value;
    }
}

export function parseOAuthErrorBody(body: string): ParsedOAuthError | null {
    if (!body || body.length > OAUTH_ERROR_BODY_MAX) return null;
    const trimmed = body.trim();
    if (!trimmed) return null;

    if (trimmed.startsWith('{')) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            return null;
        }
        if (!parsed || typeof parsed !== 'object') return null;
        const rec = parsed as Record<string, unknown>;
        const err = rec.error;
        if (typeof err === 'string' && err) {
            const desc = rec.error_description;
            return {
                error: err,
                description: typeof desc === 'string' ? desc : undefined,
            };
        }
        if (err && typeof err === 'object') {
            const nested = err as Record<string, unknown>;
            const code = typeof nested.code === 'string' ? nested.code
                : typeof nested.type === 'string' ? nested.type
                : null;
            if (code) {
                const msg = typeof nested.message === 'string' ? nested.message : undefined;
                return { error: code, description: msg };
            }
        }
        return null;
    }

    const m = FORM_ERROR_RE.exec(trimmed);
    if (!m) return null;
    const desc = FORM_DESC_RE.exec(trimmed);
    return {
        error: safeDecode(m[1]),
        description: desc ? safeDecode(desc[1]) : undefined,
    };
}

export function expiryFromJwt(token: string): number | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
        if (!payload || typeof payload !== 'object') return null;
        const exp = (payload as Record<string, unknown>).exp;
        if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) return null;
        return exp * 1000;
    } catch {
        return null;
    }
}

export function tokenExpiryMs(tokens: { accessToken: string; expiresAt?: number }): number {
    if (typeof tokens.expiresAt === 'number' && tokens.expiresAt > 0) return tokens.expiresAt;
    return expiryFromJwt(tokens.accessToken) ?? 0;
}

export function isTokenExpired(
    tokens: { accessToken: string; expiresAt?: number },
    skewMs: number,
    nowMs = Date.now(),
): boolean {
    const expiry = tokenExpiryMs(tokens);
    if (expiry <= 0) return true;
    return expiry <= nowMs + skewMs;
}

export function resolveAuthorizationCodeInput(input: string): string | null {
    const trimmed = input.trim();
    if (!trimmed) return null;

    if (/^https?:\/\//i.test(trimmed)) {
        try {
            const u = new URL(trimmed);
            const fromQuery = u.searchParams.get('code');
            if (fromQuery) return fromQuery;
            const hash = u.hash.startsWith('#') ? u.hash.slice(1) : u.hash;
            if (hash) {
                const m = /(?:^|&)code=([^&]*)/.exec(hash);
                if (m && m[1]) return safeDecode(m[1]);
            }
            return null;
        } catch {
            return null;
        }
    }

    const m = /(?:^|&)code=([^&]*)/.exec(trimmed);
    if (m && m[1]) return safeDecode(m[1]);

    const hashIdx = trimmed.indexOf('#');
    const candidate = (hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx)).trim();
    return candidate || null;
}

export interface ParsedCallbackPaste {
    code: string;
    state?: string;
    clientId?: string;
}

export function parseCallbackPaste(input: string): ParsedCallbackPaste | null {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (/^https?:\/\//i.test(trimmed)) {
        try {
            const u = new URL(trimmed);
            const code = u.searchParams.get('code') ?? resolveAuthorizationCodeInput(trimmed);
            if (!code) return null;
            const state = u.searchParams.get('state') ?? undefined;
            const clientId = u.searchParams.get('client_id') ?? undefined;
            return {
                code,
                ...(state ? { state } : {}),
                ...(clientId ? { clientId } : {}),
            };
        } catch {
            return null;
        }
    }
    const code = resolveAuthorizationCodeInput(trimmed);
    return code ? { code } : null;
}
