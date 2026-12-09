/**
 * Deterministic Smart Exit-IP Hunter & Reputation Store.
 *
 * Powers two separate user-controlled resilience modes:
 *  1. OpenCode Smart Exit-IP Rotation:
 *     Detects exit-IP limits (`FreeUsageLimitError` / 429 / Cloudflare / proxy drop)
 *     on OpenCode Zen (`opencode.ai/zen/v1`) and OpenCode CLI, deduplicates nodes
 *     by server address, latency-filters, runs bounded concurrent wave probes
 *     matching `resolveApiStyle(endpoint, model)` with immediate abort-on-first-200,
 *     and caches exit-IP reputation with `reset_time` cooldowns.
 *  2. Geo-Block Auto-Rotation (separate toggle):
 *     Detects `451` / `403` regional geo-blocks or Cloudflare blocks on general
 *     providers (OpenAI, Anthropic, Google, OpenRouter, etc.) and finds a clean
 *     non-geo-blocked exit node.
 */

import { isOpenCodeHost, resolveApiStyle, type ApiStyle } from '../local/apiStyle';
import { endpointUrl, makeGoogleHeaders, makeHeaders, makeMessagesHeaders } from '../local/transport';
import { classifyProviderHttpError, isGeoBlockedText, providerHttpStatus } from '../providerErrors';

export type OpenCodeNodeStatus = 'unknown' | 'clean' | 'rate_limited' | 'geo_blocked' | 'dead';

export interface ModelOpenCodeReputation {
    status: OpenCodeNodeStatus;
    cooldownUntil?: number;
    lastTestedAt?: number;
    lastSuccessAt?: number;
}

export interface NodeReputation {
    nodeId: string;
    serverHost: string;
    latencyMs: number | null;
    alive: boolean | null;
    opencodeStatus: OpenCodeNodeStatus;
    opencodeCooldownUntil?: number;
    /** Per-model OpenCode free-tier exit-IP reputation keyed by normalized model slug. */
    opencodeModels?: Record<string, ModelOpenCodeReputation>;
    geoBlockedHosts: string[];
    geoCooldownUntil?: Record<string, number>;
    lastTestedAt?: number;
    lastSuccessAt?: number;
}

export interface HuntCandidateNode {
    id: string;
    name: string;
    server: string;
    region?: string;
    enabled: boolean;
}

export type HuntReason = 'opencode_limit' | 'geo_block' | 'proxy_error' | 'manual';

export interface HuntProgress {
    state: 'hunting' | 'switched' | 'exhausted' | 'error';
    reason: HuntReason;
    targetLabel: string;
    failedNodeName?: string;
    activeNodeId?: string;
    activeNodeName?: string;
    activeLatencyMs?: number | null;
    tested: number;
    total: number;
    message?: string;
}

export interface HuntOutcome {
    found: boolean;
    nodeId?: string;
    nodeName?: string;
    latencyMs?: number | null;
    tested: number;
    total: number;
    earliestResetMs?: number;
    reason?: string;
}

const INFO_BANNER_NODE_RE = /(?:\b\d+(?:\.\d+)?\s*(?:gb|tb|mb)\s*\/\s*\d+|\b(?:expire|expired|remaining|traffic|update\s+before|renew|support|channel|user(?:name)?|account|status|notice|info)\b|آپدیت|انقضا|منقضی|حجم|تمدید|باقی|کانال|تلگرام|کاربر|سرویس|اشتراک|وضعیت|نامحدود|اطلاعیه|📅|🔋|⚠️|🚨|📢|👤|✅|❌|⏳|⏱|📊|♾|🆔|💎|🏷)/i;
const BANNER_PLACEHOLDER_HOSTS = new Set(['127.0.0.1', '0.0.0.0', 'localhost', 'example.com', 'example.org', 'example.net']);
const SHARED_CDN_RELAY_HOST_RE = /(?:^|\.)(?:cloudfront\.net|cloudflare(?:-dns)?\.com|cloudflareclient\.com|workers\.dev|pages\.dev|fastly\.net|akamaiedge\.net|akamai\.net|azureedge\.net|googleusercontent\.com|arvancloud\.(?:ir|com))$/i;

/** True when a subscription node looks like a provider status/quota banner rather than a real exit server. */
export function isLikelyInfoBannerNode(name: string, server?: string, port?: number): boolean {
    if (INFO_BANNER_NODE_RE.test(name)) return true;
    const host = (server ?? '').trim().toLowerCase();
    if (host && (BANNER_PLACEHOLDER_HOSTS.has(host) || host.startsWith('127.') || host.startsWith('198.18.') || host.startsWith('198.19.'))) {
        return true;
    }
    if (typeof port === 'number' && (port <= 1 || port > 65535)) {
        return true;
    }
    return false;
}

/**
 * True when a server hostname is a shared CDN / edge front where distinct nodes
 * (different paths, SNIs, or UUIDs) route to different backend exit IPs and must
 * NEVER be deduplicated or sibling-cooled together.
 */
export function isSharedCdnOrRelayHost(serverHost: string): boolean {
    const clean = (serverHost ?? '').trim().toLowerCase();
    if (!clean) return true;
    return SHARED_CDN_RELAY_HOST_RE.test(clean);
}

function exitGroupKey(node: { id: string; server: string; region?: string }): string {
    const host = (node.server ?? '').trim().toLowerCase();
    if (!host || isSharedCdnOrRelayHost(host)) return `id:${node.id}`;
    const region = (node.region ?? '').trim().toUpperCase();
    return region ? `${host}#${region}` : host;
}

const OPENCODE_LIMIT_RE = /free[_\s-]?usage[_\s-]?(?:limit|quota)|freeusagelimiterror|free limit reached|usage[_\s-]?limit|daily[_\s-]?limit|quota[_\s-]?exceeded|too many requests|rate[_\s-]?limit/i;
const PAID_ACCOUNT_QUOTA_RE = /insufficient[_\s-]?quota|billing|payment required|credit balance|upgrade your plan|exceeded your current quota/i;
const CLOUDFLARE_CHALLENGE_RE = /cf-mitigated|just a moment|attention required|cloudflare|error code:\s*10\d\d|access denied.*ray id/i;
const PROXY_DROP_RE = /econnreset|etimedout|econnrefused|epipe|socket hang up|und_err_|terminated|fetch failed|proxy|bad gateway|502|503|504/i;

/**
 * Normalize an OpenCode model identifier (CLI `opencode/minimax-m2.5-free#high`
 * or Zen `minimax-m2.5-free`) to the bare slug expected by `opencode.ai/zen/v1`
 * and used to key per-model exit-IP reputation.
 */
export function normalizeOpenCodeModelSlug(model?: string | null): string {
    const raw = (model ?? '').trim();
    if (!raw || raw.toLowerCase() === 'default' || raw.toLowerCase() === 'opencode') {
        return 'big-pickle';
    }
    const withoutEffort = raw.includes('#') ? raw.slice(0, raw.indexOf('#')).trim() : raw;
    const lower = withoutEffort.toLowerCase();
    if (lower.startsWith('opencode/')) {
        const bare = withoutEffort.slice('opencode/'.length).trim();
        return bare && bare.toLowerCase() !== 'default' ? bare : 'big-pickle';
    }
    return withoutEffort || 'big-pickle';
}

export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 20 * 60_000;
export const DEFAULT_GEO_BLOCK_COOLDOWN_MS = 6 * 60 * 60_000;
export const DEFAULT_DEAD_COOLDOWN_MS = 2 * 60_000;

/** Parse OpenCode's `details.reset_time` ISO string into epoch ms if present and in the future. */
export function parseOpenCodeResetTimeMs(body: string, now = Date.now()): number | undefined {
    if (!body) return undefined;
    try {
        const parsed = JSON.parse(body) as {
            error?: { details?: { reset_time?: unknown }; reset_time?: unknown };
            details?: { reset_time?: unknown };
            reset_time?: unknown;
        };
        const raw = parsed?.error?.details?.reset_time
            ?? parsed?.error?.reset_time
            ?? parsed?.details?.reset_time
            ?? parsed?.reset_time;
        if (typeof raw === 'string' && raw.trim()) {
            const ts = Date.parse(raw);
            if (Number.isFinite(ts) && ts > now && ts < now + 48 * 60 * 60_000) {
                return ts;
            }
        }
    } catch {
        const m = /"reset_time"\s*:\s*"([^"]+)"/i.exec(body);
        if (m?.[1]) {
            const ts = Date.parse(m[1]);
            if (Number.isFinite(ts) && ts > now && ts < now + 48 * 60 * 60_000) return ts;
        }
    }
    const rel = /\b(?:in|after)\s+(\d{1,3})\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i.exec(body);
    if (rel) {
        const qty = Number(rel[1]);
        const unit = rel[2].toLowerCase();
        const mult = unit.startsWith('h') ? 3_600_000 : unit.startsWith('m') ? 60_000 : 1_000;
        if (Number.isFinite(qty) && qty > 0 && qty * mult < 48 * 60 * 60_000) {
            return now + qty * mult;
        }
    }
    return undefined;
}

/** True when a failure on OpenCode Zen or OpenCode CLI looks like an exit-IP limit/block/proxy failure. */
export function classifyOpenCodeRotatableError(options: {
    endpoint: string;
    isOpenCodeCli?: boolean;
    status?: number;
    body?: string;
    error?: unknown;
}): { rotatable: boolean; kind?: 'rate_limited' | 'geo_blocked' | 'dead'; cooldownUntil?: number } {
    const isOc = options.isOpenCodeCli === true || isOpenCodeHost(options.endpoint);
    if (!isOc) return { rotatable: false };

    const http = providerHttpStatus(options.error);
    const rawBody = options.body ?? http?.body ?? (options.error instanceof Error ? options.error.message : String(options.error ?? ''));
    const cliStatus = options.isOpenCodeCli ? /\bHTTP\s+([45]\d\d)\b/i.exec(rawBody)?.[1] : undefined;
    const status = options.status ?? http?.status ?? (cliStatus ? Number(cliStatus) : undefined);

    // Paid OpenCode Go billing error is account-scoped, not exit-IP scoped.
    if (/\/zen\/go(?:\/|$)/i.test(options.endpoint) && PAID_ACCOUNT_QUOTA_RE.test(rawBody) && !OPENCODE_LIMIT_RE.test(rawBody)) {
        return { rotatable: false };
    }
    // Check explicit OpenCode exit-IP quota/free-usage limit even if returned with 400/422/429.
    if (status === 429 || OPENCODE_LIMIT_RE.test(rawBody)) {
        const reset = parseOpenCodeResetTimeMs(rawBody) ?? (Date.now() + DEFAULT_RATE_LIMIT_COOLDOWN_MS);
        return { rotatable: true, kind: 'rate_limited', cooldownUntil: reset };
    }
    // Never rotate on explicit invalid API key or malformed request.
    if (status === 401 || status === 400 || status === 404 || status === 422) {
        return { rotatable: false };
    }
    if (
        status === 451
        || (status === 403 && (classifyProviderHttpError(status, rawBody) === 'geoBlocked' || isGeoBlockedText(rawBody) || CLOUDFLARE_CHALLENGE_RE.test(rawBody)))
        || (!status && (isGeoBlockedText(rawBody) || CLOUDFLARE_CHALLENGE_RE.test(rawBody)))
    ) {
        return { rotatable: true, kind: 'geo_blocked', cooldownUntil: Date.now() + DEFAULT_GEO_BLOCK_COOLDOWN_MS };
    }
    if (status === 502 || status === 503 || status === 504 || (!status && PROXY_DROP_RE.test(rawBody))) {
        return { rotatable: true, kind: 'dead', cooldownUntil: Date.now() + DEFAULT_DEAD_COOLDOWN_MS };
    }
    return { rotatable: false };
}

/** True when a non-OpenCode provider rejected the exit IP with a regional geo-block or Cloudflare challenge. */
export function classifyGeoBlockRotatableError(options: {
    endpoint: string;
    status?: number;
    body?: string;
    error?: unknown;
}): { rotatable: boolean; host?: string } {
    const http = providerHttpStatus(options.error);
    const status = options.status ?? http?.status;
    const rawBody = options.body ?? http?.body ?? (options.error instanceof Error ? options.error.message : String(options.error ?? ''));
    if (!status || status === 401 || status === 400 || status === 429) return { rotatable: false };

    let host = '';
    try {
        host = new URL(options.endpoint).hostname.toLowerCase();
    } catch {
        host = options.endpoint.toLowerCase();
    }

    if (status === 451) return { rotatable: true, host };
    if (status === 403 && (classifyProviderHttpError(status, rawBody) === 'geoBlocked' || isGeoBlockedText(rawBody) || CLOUDFLARE_CHALLENGE_RE.test(rawBody))) {
        return { rotatable: true, host };
    }
    return { rotatable: false };
}

/**
 * Build an ultra-efficient minimal probe turn for the selected OpenCode free model
 * matching its exact API wire dialect (`/messages`, `/responses`, `/google`, or
 * `/chat/completions`), using minimal tokens (`max_tokens: 1` / `max_output_tokens: 16`)
 * and OpenCode's public free-tier auth fallback when no paid API key is present.
 */
export function buildOpenCodeProbeRequest(opts: {
    endpoint: string;
    model: string;
    apiKey?: string | null;
    apiStyle?: ApiStyle;
    sessionId?: string;
}): { url: string; model: string; style: ApiStyle; init: RequestInit } {
    const model = normalizeOpenCodeModelSlug(opts.model);
    const style = resolveApiStyle(opts.endpoint, model, opts.apiStyle);
    const sid = opts.sessionId || 'xratu-proxy-probe';
    // OpenCode Zen free-tier models accept `public` when no paid Zen key is configured.
    const effectiveKey = opts.apiKey?.trim() || (isOpenCodeHost(opts.endpoint) ? 'public' : undefined);

    if (style === 'messages') {
        const headers = makeMessagesHeaders(effectiveKey, sid, { 'x-opencode-client': 'cli', 'User-Agent': 'opencode/2.4.2' });
        headers.set('Accept', 'application/json');
        return {
            url: endpointUrl(opts.endpoint, 'messages'),
            model,
            style,
            init: {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    model,
                    max_tokens: 1,
                    stream: false,
                    messages: [{ role: 'user', content: 'ok' }],
                }),
            },
        };
    }
    if (style === 'responses') {
        const headers = makeHeaders(effectiveKey, sid, { 'x-opencode-client': 'cli', 'User-Agent': 'opencode/2.4.2' });
        headers.set('Accept', 'application/json');
        return {
            url: endpointUrl(opts.endpoint, 'responses'),
            model,
            style,
            init: {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    model,
                    max_output_tokens: 16,
                    stream: false,
                    input: 'ok',
                }),
            },
        };
    }
    if (style === 'google') {
        const cleanBase = opts.endpoint.replace(/\/+$/, '');
        const headers = makeGoogleHeaders(effectiveKey, sid, { 'x-opencode-client': 'cli', 'User-Agent': 'opencode/2.4.2' });
        headers.set('Accept', 'application/json');
        return {
            url: `${cleanBase}/models/${encodeURIComponent(model)}:generateContent`,
            model,
            style,
            init: {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    contents: [{ role: 'user', parts: [{ text: 'ok' }] }],
                    generationConfig: { maxOutputTokens: 1 },
                }),
            },
        };
    }
    const headers = makeHeaders(effectiveKey, sid, { 'x-opencode-client': 'cli', 'User-Agent': 'opencode/2.4.2' });
    headers.set('Accept', 'application/json');
    return {
        url: endpointUrl(opts.endpoint, 'chat/completions'),
        model,
        style,
        init: {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model,
                max_tokens: 1,
                stream: false,
                messages: [{ role: 'user', content: 'ok' }],
            }),
        },
    };
}

/**
 * Inspect an OpenCode free-model probe HTTP response (including HTTP 200 bodies
 * that wrap `FreeUsageLimitError` or Cloudflare HTML challenges) to determine
 * whether the exit IP truly has free-tier quota available for the probed model.
 */
export function classifyOpenCodeProbeResponse(opts: {
    endpoint: string;
    status: number;
    body: string;
    retryAfterHeader?: string | null;
    now?: number;
}): { ok: boolean; kind?: 'rate_limited' | 'geo_blocked' | 'dead'; cooldownUntil?: number } {
    const now = opts.now ?? Date.now();
    const body = opts.body ?? '';

    const parseRetryAfter = (): number | undefined => {
        const raw = opts.retryAfterHeader?.trim();
        if (!raw) return undefined;
        if (/^\d+$/.test(raw)) {
            const secs = Number(raw);
            if (Number.isFinite(secs) && secs > 0 && secs < 48 * 3600) return now + secs * 1000;
        }
        const ts = Date.parse(raw);
        if (Number.isFinite(ts) && ts > now && ts < now + 48 * 3600 * 1000) return ts;
        return undefined;
    };

    if (opts.status >= 200 && opts.status < 300) {
        // Guard against HTTP-200-wrapped FreeUsageLimitError JSON or Cloudflare HTML challenges.
        if (CLOUDFLARE_CHALLENGE_RE.test(body) || /^\s*<!doctype\s+html|^\s*<html/i.test(body)) {
            return { ok: false, kind: 'geo_blocked', cooldownUntil: now + DEFAULT_GEO_BLOCK_COOLDOWN_MS };
        }
        if (body.trim()) {
            try {
                const parsed = JSON.parse(body) as { error?: unknown; type?: unknown };
                if (parsed && typeof parsed === 'object' && (parsed.error || parsed.type === 'error')) {
                    const errText = typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error ?? parsed);
                    if (OPENCODE_LIMIT_RE.test(errText)) {
                        return {
                            ok: false,
                            kind: 'rate_limited',
                            cooldownUntil: parseOpenCodeResetTimeMs(body, now) ?? parseRetryAfter() ?? (now + DEFAULT_RATE_LIMIT_COOLDOWN_MS),
                        };
                    }
                    return { ok: false, kind: 'dead', cooldownUntil: now + DEFAULT_DEAD_COOLDOWN_MS };
                }
            } catch {
                if (OPENCODE_LIMIT_RE.test(body)) {
                    return {
                        ok: false,
                        kind: 'rate_limited',
                        cooldownUntil: parseOpenCodeResetTimeMs(body, now) ?? parseRetryAfter() ?? (now + DEFAULT_RATE_LIMIT_COOLDOWN_MS),
                    };
                }
            }
        }
        return { ok: true };
    }

    const classified = classifyOpenCodeRotatableError({
        endpoint: opts.endpoint,
        status: opts.status,
        body,
    });
    if (classified.rotatable) {
        const explicitCooldown = parseOpenCodeResetTimeMs(body, now) ?? parseRetryAfter();
        return {
            ok: false,
            kind: classified.kind,
            cooldownUntil: explicitCooldown ?? classified.cooldownUntil,
        };
    }
    if (opts.status === 429 || OPENCODE_LIMIT_RE.test(body)) {
        return {
            ok: false,
            kind: 'rate_limited',
            cooldownUntil: parseOpenCodeResetTimeMs(body, now) ?? parseRetryAfter() ?? (now + DEFAULT_RATE_LIMIT_COOLDOWN_MS),
        };
    }
    return { ok: false, kind: 'dead', cooldownUntil: now + DEFAULT_DEAD_COOLDOWN_MS };
}

export class ProxyReputationStore {
    private readonly entries = new Map<string, NodeReputation>();

    load(records: readonly NodeReputation[]): void {
        this.entries.clear();
        for (const rec of records) {
            if (!rec?.nodeId) continue;
            let opencodeModels: Record<string, ModelOpenCodeReputation> | undefined;
            if (rec.opencodeModels && typeof rec.opencodeModels === 'object') {
                const sanitized: Record<string, ModelOpenCodeReputation> = {};
                let count = 0;
                for (const [rawSlug, entry] of Object.entries(rec.opencodeModels)) {
                    if (count >= 32 || !rawSlug || !entry || typeof entry !== 'object') continue;
                    const slug = normalizeOpenCodeModelSlug(rawSlug);
                    sanitized[slug] = {
                        status: entry.status ?? 'unknown',
                        ...(typeof entry.cooldownUntil === 'number' ? { cooldownUntil: entry.cooldownUntil } : {}),
                        ...(typeof entry.lastTestedAt === 'number' ? { lastTestedAt: entry.lastTestedAt } : {}),
                        ...(typeof entry.lastSuccessAt === 'number' ? { lastSuccessAt: entry.lastSuccessAt } : {}),
                    };
                    count++;
                }
                if (count > 0) opencodeModels = sanitized;
            }
            this.entries.set(rec.nodeId, {
                nodeId: rec.nodeId,
                serverHost: rec.serverHost || '',
                latencyMs: typeof rec.latencyMs === 'number' ? rec.latencyMs : null,
                alive: typeof rec.alive === 'boolean' ? rec.alive : null,
                opencodeStatus: rec.opencodeStatus ?? 'unknown',
                ...(rec.opencodeCooldownUntil ? { opencodeCooldownUntil: rec.opencodeCooldownUntil } : {}),
                ...(opencodeModels ? { opencodeModels } : {}),
                geoBlockedHosts: Array.isArray(rec.geoBlockedHosts) ? rec.geoBlockedHosts.slice(0, 32) : [],
                ...(rec.geoCooldownUntil ? { geoCooldownUntil: { ...rec.geoCooldownUntil } } : {}),
                ...(rec.lastTestedAt ? { lastTestedAt: rec.lastTestedAt } : {}),
                ...(rec.lastSuccessAt ? { lastSuccessAt: rec.lastSuccessAt } : {}),
            });
        }
    }

    export(): NodeReputation[] {
        return [...this.entries.values()].slice(0, 1000);
    }

    get(nodeId: string, serverHost = ''): NodeReputation {
        let rec = this.entries.get(nodeId);
        if (!rec) {
            rec = {
                nodeId,
                serverHost,
                latencyMs: null,
                alive: null,
                opencodeStatus: 'unknown',
                geoBlockedHosts: [],
            };
            this.entries.set(nodeId, rec);
        } else if (serverHost && !rec.serverHost) {
            rec.serverHost = serverHost;
        }
        return rec;
    }

    /**
     * Resolve effective OpenCode exit-IP reputation for a specific free model
     * (or global OpenCode status when `model` is omitted), automatically
     * expiring stale cooldowns back to `'unknown'`.
     */
    getOpenCodeModelStatus(
        nodeId: string,
        model?: string | null,
        now = Date.now(),
    ): { status: OpenCodeNodeStatus; cooldownUntil?: number; lastTestedAt?: number } {
        const rec = this.entries.get(nodeId);
        if (!rec) return { status: 'unknown' };
        if (model) {
            const slug = normalizeOpenCodeModelSlug(model);
            const entry = rec.opencodeModels?.[slug];
            if (!entry) return { status: 'unknown' };
            const activeCooldown = entry.cooldownUntil && entry.cooldownUntil > now ? entry.cooldownUntil : undefined;
            if ((entry.status === 'rate_limited' || entry.status === 'geo_blocked' || entry.status === 'dead') && !activeCooldown) {
                return { status: 'unknown' };
            }
            return {
                status: entry.status,
                ...(activeCooldown ? { cooldownUntil: activeCooldown } : {}),
                ...(typeof entry.lastTestedAt === 'number' ? { lastTestedAt: entry.lastTestedAt } : {}),
            };
        }
        const activeCooldown = rec.opencodeCooldownUntil && rec.opencodeCooldownUntil > now ? rec.opencodeCooldownUntil : undefined;
        if ((rec.opencodeStatus === 'rate_limited' || rec.opencodeStatus === 'geo_blocked' || rec.opencodeStatus === 'dead') && !activeCooldown) {
            return { status: 'unknown' };
        }
        return {
            status: rec.opencodeStatus,
            ...(activeCooldown ? { cooldownUntil: activeCooldown } : {}),
            ...(typeof rec.lastTestedAt === 'number' ? { lastTestedAt: rec.lastTestedAt } : {}),
        };
    }

    recordLatency(nodeId: string, serverHost: string, latencyMs: number | null, now = Date.now()): void {
        const rec = this.get(nodeId, serverHost);
        rec.latencyMs = latencyMs;
        rec.alive = latencyMs !== null;
        rec.lastTestedAt = now;
        if (latencyMs === null && rec.opencodeStatus === 'clean') {
            rec.opencodeStatus = 'dead';
            rec.opencodeCooldownUntil = now + DEFAULT_DEAD_COOLDOWN_MS;
        }
        if (latencyMs === null && rec.opencodeModels) {
            for (const entry of Object.values(rec.opencodeModels)) {
                if (entry.status === 'clean') {
                    entry.status = 'dead';
                    entry.cooldownUntil = now + DEFAULT_DEAD_COOLDOWN_MS;
                    entry.lastTestedAt = now;
                }
            }
        }
    }

    markOpenCodeClean(
        nodeId: string,
        serverHost: string,
        latencyMs?: number | null,
        now = Date.now(),
        model?: string | null,
    ): void {
        const rec = this.get(nodeId, serverHost);
        rec.opencodeStatus = 'clean';
        delete rec.opencodeCooldownUntil;
        if (model) {
            const slug = normalizeOpenCodeModelSlug(model);
            rec.opencodeModels = {
                ...(rec.opencodeModels ?? {}),
                [slug]: { status: 'clean', lastTestedAt: now, lastSuccessAt: now },
            };
        }
        rec.alive = true;
        if (typeof latencyMs === 'number') rec.latencyMs = latencyMs;
        rec.lastTestedAt = now;
        rec.lastSuccessAt = now;
    }

    /** Mark a node AND all sibling nodes sharing the exact same server host as cooled down. */
    markOpenCodeFailed(
        nodeId: string,
        serverHost: string,
        kind: 'rate_limited' | 'geo_blocked' | 'dead',
        cooldownUntil?: number,
        siblings?: readonly HuntCandidateNode[],
        now = Date.now(),
        model?: string | null,
    ): void {
        const until = cooldownUntil ?? (now + (
            kind === 'geo_blocked'
                ? DEFAULT_GEO_BLOCK_COOLDOWN_MS
                : kind === 'dead'
                    ? DEFAULT_DEAD_COOLDOWN_MS
                    : DEFAULT_RATE_LIMIT_COOLDOWN_MS
        ));
        const slug = model ? normalizeOpenCodeModelSlug(model) : null;
        const apply = (id: string, host: string) => {
            const rec = this.get(id, host);
            rec.opencodeStatus = kind;
            rec.opencodeCooldownUntil = until;
            rec.lastTestedAt = now;
            if (slug) {
                rec.opencodeModels = {
                    ...(rec.opencodeModels ?? {}),
                    [slug]: { status: kind, cooldownUntil: until, lastTestedAt: now },
                };
            }
            if (kind === 'dead') {
                rec.alive = false;
                if (rec.opencodeModels) {
                    for (const [mSlug, entry] of Object.entries(rec.opencodeModels)) {
                        if (mSlug !== slug && entry.status === 'clean') {
                            entry.status = 'dead';
                            entry.cooldownUntil = until;
                            entry.lastTestedAt = now;
                        }
                    }
                }
            }
        };
        apply(nodeId, serverHost);
        // Only propagate cooldown to exact non-CDN siblings (never poison distinct CDN/relay exits!).
        if (kind !== 'dead' && serverHost && !isSharedCdnOrRelayHost(serverHost) && siblings) {
            const selfNode = siblings.find((s) => s.id === nodeId);
            const selfKey = exitGroupKey(selfNode ?? { id: nodeId, server: serverHost });
            for (const sib of siblings) {
                if (sib.id !== nodeId && exitGroupKey(sib) === selfKey) {
                    apply(sib.id, sib.server);
                }
            }
        }
    }

    markGeoBlocked(nodeId: string, serverHost: string, targetHost: string, siblings?: readonly HuntCandidateNode[], now = Date.now()): void {
        const until = now + DEFAULT_GEO_BLOCK_COOLDOWN_MS;
        const apply = (id: string, host: string) => {
            const rec = this.get(id, host);
            if (!rec.geoBlockedHosts.includes(targetHost)) rec.geoBlockedHosts.push(targetHost);
            rec.geoCooldownUntil = { ...(rec.geoCooldownUntil ?? {}), [targetHost]: until };
            rec.lastTestedAt = now;
        };
        apply(nodeId, serverHost);
        if (serverHost && siblings) {
            const norm = serverHost.toLowerCase();
            for (const sib of siblings) {
                if (sib.id !== nodeId && sib.server.toLowerCase() === norm) apply(sib.id, sib.server);
            }
        }
    }

    isOpenCodeCooledDown(nodeId: string, now = Date.now(), model?: string | null): boolean {
        const st = this.getOpenCodeModelStatus(nodeId, model, now);
        if (st.status === 'clean' || st.status === 'unknown') return false;
        return Boolean(st.cooldownUntil && st.cooldownUntil > now);
    }

    isGeoBlockedFor(nodeId: string, targetHost: string, now = Date.now()): boolean {
        const rec = this.entries.get(nodeId);
        if (!rec?.geoCooldownUntil) return false;
        const until = rec.geoCooldownUntil[targetHost];
        return Boolean(until && until > now);
    }

    earliestOpenCodeReset(nodes: readonly HuntCandidateNode[], now = Date.now(), model?: string | null): number | undefined {
        let earliest: number | undefined;
        for (const n of nodes) {
            const until = this.getOpenCodeModelStatus(n.id, model, now).cooldownUntil;
            if (until && until > now && (earliest === undefined || until < earliest)) {
                earliest = until;
            }
        }
        return earliest;
    }

    /**
     * Rank & deduplicate candidate nodes by server host so we test 1 node per
     * distinct exit IP first, prioritizing cached clean → unknown → lowest latency.
     */
    selectUniqueCandidates(
        nodes: readonly HuntCandidateNode[],
        opts: {
            mode: 'opencode' | 'geo' | 'general';
            model?: string;
            targetHost?: string;
            excludeNodeId?: string;
            now?: number;
            maxCount?: number;
        },
    ): HuntCandidateNode[] {
        const now = opts.now ?? Date.now();
        const eligible = nodes.filter((n) => {
            if (!n.enabled) return false;
            if (opts.excludeNodeId && n.id === opts.excludeNodeId) return false;
            if (opts.mode === 'opencode' && this.isOpenCodeCooledDown(n.id, now, opts.model)) return false;
            if (opts.mode === 'geo' && opts.targetHost && this.isGeoBlockedFor(n.id, opts.targetHost, now)) return false;
            return true;
        });

        const score = (n: HuntCandidateNode): number => {
            const rec = this.entries.get(n.id);
            let statusTier = 1;
            if (opts.mode === 'opencode') {
                const st = this.getOpenCodeModelStatus(n.id, opts.model, now).status;
                statusTier = st === 'clean' ? 0 : st === 'unknown' ? 1 : 2;
            } else {
                statusTier = rec?.alive === true ? 0 : rec?.alive === null ? 1 : 2;
            }
            const bannerPenalty = isLikelyInfoBannerNode(n.name) ? 250_000 : 0;
            const deadPenalty = rec?.alive === false ? 500_000 : 0;
            const latency = rec?.latencyMs ?? 99_999;
            return statusTier * 1_000_000 + deadPenalty + bannerPenalty + latency;
        };

        const sorted = [...eligible].sort((a, b) => score(a) - score(b));
        const seenGroups = new Set<string>();
        const unique: HuntCandidateNode[] = [];
        for (const node of sorted) {
            const groupKey = exitGroupKey(node);
            if (seenGroups.has(groupKey)) continue;
            seenGroups.add(groupKey);
            unique.push(node);
            if (opts.maxCount && unique.length >= opts.maxCount) break;
        }
        return unique;
    }
}

export interface ProxyProbeResult {
    ok: boolean;
    latencyMs?: number | null;
    kind?: 'rate_limited' | 'geo_blocked' | 'dead';
    cooldownUntil?: number;
}

export interface SmartHuntOptions {
    mode: 'opencode' | 'geo' | 'general';
    reason: HuntReason;
    targetLabel: string;
    /** Normalized or raw OpenCode free model identifier for per-model exit-IP reputation. */
    model?: string;
    targetHost?: string;
    nodes: readonly HuntCandidateNode[];
    reputation: ProxyReputationStore;
    failedNodeId?: string;
    failedNodeName?: string;
    concurrency?: number;
    maxProbes?: number;
    wallClockMs?: number;
    signal?: AbortSignal;
    /** Optional fast latency pre-check (e.g. Mihomo `/proxies/{id}/delay`). */
    precheckDelay?: (node: HuntCandidateNode, signal: AbortSignal) => Promise<number | null>;
    /** Actual target verification probe through `node`. */
    probeNode: (
        node: HuntCandidateNode,
        signal: AbortSignal,
    ) => Promise<ProxyProbeResult>;
    onProgress?: (progress: HuntProgress) => void;
}

/**
 * Multi-stage bounded concurrent exit-IP hunter:
 *  1. Selects deduplicated, non-cooled-down candidates (clean first, then unknown).
 *  2. Optionally runs fast latency pre-filter to discard dead nodes.
 *  3. Probes candidates in bounded concurrent waves (`concurrency = 4`) and aborts
 *     all remaining in-flight probes the instant the first clean node succeeds.
 */
export async function runSmartNodeHunt(opts: SmartHuntOptions): Promise<HuntOutcome> {
    const concurrency = Math.max(1, Math.min(6, opts.concurrency ?? 4));
    const maxProbes = Math.max(1, Math.min(40, opts.maxProbes ?? 20));
    const wallClockMs = Math.max(3_000, opts.wallClockMs ?? 22_000);
    const probeModel = opts.mode === 'opencode' && opts.model
        ? normalizeOpenCodeModelSlug(opts.model)
        : undefined;

    let candidates = opts.reputation.selectUniqueCandidates(opts.nodes, {
        mode: opts.mode,
        model: probeModel,
        targetHost: opts.targetHost,
        excludeNodeId: opts.failedNodeId,
        maxCount: maxProbes * 2,
    });

    if (candidates.length === 0) {
        const earliest = opts.mode === 'opencode'
            ? opts.reputation.earliestOpenCodeReset(opts.nodes, undefined, probeModel)
            : undefined;
        opts.onProgress?.({
            state: 'exhausted',
            reason: opts.reason,
            targetLabel: opts.targetLabel,
            failedNodeName: opts.failedNodeName,
            tested: 0,
            total: 0,
            message: 'No eligible exit nodes available.',
        });
        return { found: false, tested: 0, total: 0, earliestResetMs: earliest, reason: 'exhausted' };
    }

    const huntAbort = new AbortController();
    const timer = setTimeout(() => huntAbort.abort(), wallClockMs);
    const forwardAbort = () => huntAbort.abort();
    opts.signal?.addEventListener('abort', forwardAbort, { once: true });

    try {
        // Fast latency pre-filter only when we have > 2 candidates and no cached clean node at index 0.
        const hasCachedCleanFirst = opts.mode === 'opencode'
            && opts.reputation.getOpenCodeModelStatus(candidates[0].id, probeModel).status === 'clean';
        const willPrecheck = Boolean(opts.precheckDelay && candidates.length > 2 && !hasCachedCleanFirst);

        opts.onProgress?.({
            state: 'hunting',
            reason: opts.reason,
            targetLabel: opts.targetLabel,
            failedNodeName: opts.failedNodeName,
            tested: 0,
            total: willPrecheck ? 0 : Math.min(candidates.length, maxProbes),
        });

        if (willPrecheck && opts.precheckDelay) {
            const batch = candidates.slice(0, Math.min(32, candidates.length));
            const delays = await Promise.all(batch.map(async (node) => {
                if (huntAbort.signal.aborted) return { node, ms: null as number | null };
                const ms = await opts.precheckDelay!(node, huntAbort.signal).catch(() => null);
                opts.reputation.recordLatency(node.id, node.server, ms);
                return { node, ms };
            }));
            const live = delays
                .filter((d) => d.ms !== null)
                .sort((a, b) => (a.ms ?? 99_999) - (b.ms ?? 99_999))
                .map((d) => d.node);
            if (live.length > 0) {
                candidates = live;
            }
        }

        const queue = candidates.slice(0, maxProbes);
        const total = queue.length;
        if (willPrecheck) {
            opts.onProgress?.({
                state: 'hunting',
                reason: opts.reason,
                targetLabel: opts.targetLabel,
                failedNodeName: opts.failedNodeName,
                tested: 0,
                total,
            });
        }
        let tested = 0;
        let winner: { node: HuntCandidateNode; latencyMs: number | null } | null = null;

        for (let offset = 0; offset < queue.length && !winner && !huntAbort.signal.aborted; offset += concurrency) {
            const wave = queue.slice(offset, offset + concurrency);
            const waveAbort = new AbortController();
            const linkAbort = () => waveAbort.abort();
            huntAbort.signal.addEventListener('abort', linkAbort, { once: true });

            try {
                await Promise.all(wave.map(async (node) => {
                    if (winner || waveAbort.signal.aborted) return;
                    const res: ProxyProbeResult = await opts.probeNode(node, waveAbort.signal).catch(() => ({ ok: false }));
                    if (winner || waveAbort.signal.aborted) return;
                    tested++;
                    if (res.ok) {
                        winner = { node, latencyMs: res.latencyMs ?? opts.reputation.get(node.id, node.server).latencyMs };
                        if (opts.mode === 'opencode') {
                            opts.reputation.markOpenCodeClean(node.id, node.server, winner.latencyMs, undefined, probeModel);
                        } else if (typeof winner.latencyMs === 'number') {
                            opts.reputation.recordLatency(node.id, node.server, winner.latencyMs);
                        }
                        waveAbort.abort();
                    } else {
                        if (opts.mode === 'opencode' && res.kind) {
                            opts.reputation.markOpenCodeFailed(
                                node.id,
                                node.server,
                                res.kind,
                                res.cooldownUntil,
                                opts.nodes,
                                undefined,
                                probeModel,
                            );
                        } else if (opts.mode === 'geo' && opts.targetHost && res.kind === 'geo_blocked') {
                            opts.reputation.markGeoBlocked(node.id, node.server, opts.targetHost, opts.nodes);
                        } else if (res.kind === 'dead') {
                            opts.reputation.recordLatency(node.id, node.server, null);
                        }
                        opts.onProgress?.({
                            state: 'hunting',
                            reason: opts.reason,
                            targetLabel: opts.targetLabel,
                            failedNodeName: opts.failedNodeName,
                            tested,
                            total,
                        });
                    }
                }));
            } finally {
                huntAbort.signal.removeEventListener('abort', linkAbort);
            }
        }

        if (winner) {
            const w = winner as { node: HuntCandidateNode; latencyMs: number | null };
            opts.onProgress?.({
                state: 'switched',
                reason: opts.reason,
                targetLabel: opts.targetLabel,
                failedNodeName: opts.failedNodeName,
                activeNodeId: w.node.id,
                activeNodeName: w.node.name,
                activeLatencyMs: w.latencyMs,
                tested,
                total,
            });
            return {
                found: true,
                nodeId: w.node.id,
                nodeName: w.node.name,
                latencyMs: w.latencyMs,
                tested,
                total,
            };
        }

        const earliest = opts.mode === 'opencode'
            ? opts.reputation.earliestOpenCodeReset(opts.nodes, undefined, probeModel)
            : undefined;
        opts.onProgress?.({
            state: 'exhausted',
            reason: opts.reason,
            targetLabel: opts.targetLabel,
            failedNodeName: opts.failedNodeName,
            tested,
            total,
            message: opts.signal?.aborted ? 'Cancelled.' : `Checked ${tested} exit IP(s); none passed.`,
        });
        return { found: false, tested, total, earliestResetMs: earliest, reason: 'exhausted' };
    } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', forwardAbort);
    }
}
