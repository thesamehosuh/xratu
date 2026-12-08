/**
 * Desktop web research tools (`web_search` and `fetch_url`).
 * Zero extra npm dependencies: enforces offline mode, SSRF/public-host checks
 * across redirects, routes through `proxyFetch` (respecting user proxy settings),
 * strips unsafe HTML/scripts, and supports paginated document handles.
 */

import { randomBytes } from 'node:crypto';
import * as dnsCallback from 'node:dns';
import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import { Agent as UndiciAgent } from 'undici';
import { isLikelyLocalUrl } from '../endpointGuard';
import { isOfflineMode } from '../networkPolicy';
import { proxyFetch } from '../proxyFetch';
import { publicLink, type ResearchEvidence, type ResearchResult, type ResearchSource } from './types';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DEFAULT_MAX_CHARS = 30_000;
export const MAX_FETCH_CHARS = 120_000;
const HANDLE_TTL_MS = 15 * 60_000;
const MAX_STORED_HANDLES = 32;
const FETCH_TIMEOUT_MS = 20_000;

interface CachedDocument {
    handle: string;
    url: string;
    title: string;
    text: string;
    retrievedAt: string;
    expiresAt: number;
}

const documentCache = new Map<string, CachedDocument>();

function pruneDocuments(): void {
    const now = Date.now();
    for (const [key, doc] of [...documentCache]) {
        if (doc.expiresAt <= now) documentCache.delete(key);
    }
    while (documentCache.size > MAX_STORED_HANDLES) {
        const oldest = documentCache.keys().next().value;
        if (!oldest) break;
        documentCache.delete(oldest);
    }
}

export function isPrivateIpAddress(ip: string): boolean {
    const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
    if (net.isIPv4(normalized)) {
        const [a, b, c] = normalized.split('.').map(Number);
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
        if (a === 169 && b === 254) return true; // link-local / cloud metadata
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
        if (a === 192 && b === 168) return true;
        if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
        if (a >= 224) return true; // multicast/reserved
        return false;
    }
    if (net.isIPv6(normalized)) {
        if (normalized === '::' || normalized === '::1') return true;
        if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA fc00::/7
        if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) return true; // link-local fe80::/10
        if (normalized.startsWith('ff')) return true; // multicast ff00::/8
        // Dotted-quad IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1)
        const mappedDotted = normalized.match(/^(?:0{0,4}:){0,5}:ffff:(\d+\.\d+\.\d+\.\d+)$/i)
            ?? normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
        if (mappedDotted) return isPrivateIpAddress(mappedDotted[1]);
        // Hex-normalized IPv4-mapped IPv6 produced by Node's URL parser (e.g. ::ffff:7f00:1)
        // and NAT64 well-known prefix (64:ff9b::7f00:1)
        const mappedHex = normalized.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
        if (mappedHex) {
            const hi = parseInt(mappedHex[1], 16);
            const lo = parseInt(mappedHex[2], 16);
            const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
            return isPrivateIpAddress(ipv4);
        }
        return false;
    }
    return false;
}

function isDisallowedHostname(host: string): boolean {
    return (
        !host
        || host === 'localhost'
        || host.endsWith('.localhost')
        || host === 'metadata.google.internal'
        || host.endsWith('.local')
        || host.endsWith('.internal')
    );
}

/**
 * Connection-time DNS lookup guard for direct web fetches: rejects any hostname
 * that resolves to a private/loopback/link-local address at the moment the TCP
 * socket is created, eliminating DNS rebinding TOCTOU between URL validation
 * and socket connection.
 */
export function publicWebDnsLookup(
    hostname: string,
    options: dnsCallback.LookupOptions,
    callback: (err: NodeJS.ErrnoException | null, address: string | dnsCallback.LookupAddress[], family?: number) => void,
    resolver: typeof dnsCallback.lookup = dnsCallback.lookup,
): void {
    const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (isDisallowedHostname(normalized)) {
        callback(new Error(`Blocked non-public host '${normalized || hostname}'.`), options.all ? [] : '', 4);
        return;
    }
    if (net.isIP(normalized)) {
        if (isPrivateIpAddress(normalized)) {
            callback(new Error(`Blocked private IP address '${normalized}'.`), options.all ? [] : '', 4);
            return;
        }
        const family = net.isIPv6(normalized) ? 6 : 4;
        if (options.all) callback(null, [{ address: normalized, family }]);
        else callback(null, normalized, family);
        return;
    }
    resolver(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) {
            callback(err, options.all ? [] : '', 4);
            return;
        }
        const list = Array.isArray(addresses) ? addresses : [];
        if (!list.length) {
            callback(new Error(`Could not resolve public host '${normalized}'.`), options.all ? [] : '', 4);
            return;
        }
        for (const rec of list) {
            if (isPrivateIpAddress(rec.address)) {
                callback(new Error(`Blocked host '${normalized}' resolving to private address.`), options.all ? [] : '', 4);
                return;
            }
        }
        if (options.all) callback(null, list);
        else callback(null, list[0].address, list[0].family);
    });
}

let sharedPublicWebDispatcher: UndiciAgent | undefined;

export function getPublicWebDispatcher(): UndiciAgent {
    if (!sharedPublicWebDispatcher) {
        sharedPublicWebDispatcher = new UndiciAgent({
            connect: {
                lookup: (hostname, options, callback) => publicWebDnsLookup(
                    hostname,
                    options as dnsCallback.LookupOptions,
                    callback as (err: NodeJS.ErrnoException | null, address: string | dnsCallback.LookupAddress[], family?: number) => void,
                ),
            },
        });
    }
    return sharedPublicWebDispatcher;
}

export async function assertPublicWebUrl(rawUrl: string, opts?: { proxied?: boolean }): Promise<URL> {
    const safe = publicLink(rawUrl);
    if (!safe) throw new Error('Only public http(s) URLs without embedded credentials are allowed.');
    const parsed = new URL(safe);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (isDisallowedHostname(host) || isLikelyLocalUrl(safe)) {
        throw new Error(`Blocked non-public host '${host || parsed.hostname}'.`);
    }
    if (net.isIP(host)) {
        if (isPrivateIpAddress(host)) throw new Error(`Blocked private IP address '${host}'.`);
        return parsed;
    }
    // When traffic routes through the built-in proxy (which enforces remote
    // IP-CIDR REJECT rules for private ranges), skip local DNS lookup so
    // ISP DNS poisoning (e.g., 10.10.34.34 in Iran) cannot falsely block public sites.
    if (opts?.proxied) return parsed;
    let records: Array<{ address: string; family: number }>;
    try {
        records = await dns.lookup(host, { all: true });
    } catch (err) {
        throw new Error(`Could not resolve public host '${host}': ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!records.length) {
        throw new Error(`Could not resolve public host '${host}'.`);
    }
    for (const rec of records) {
        if (isPrivateIpAddress(rec.address)) {
            throw new Error(`Blocked host '${host}' resolving to private address.`);
        }
    }
    return parsed;
}

const NAMED_ENTITIES: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', ndash: '\u2013', mdash: '\u2014', hellip: '…', copy: '©',
};

export function decodeHtmlEntities(input: string): string {
    return input
        .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
            const code = parseInt(hex, 16);
            return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
        })
        .replace(/&#(\d+);/g, (_, dec: string) => {
            const code = parseInt(dec, 10);
            return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
        })
        .replace(/&([a-z]+);/gi, (full, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? full);
}

function stripRepeated(input: string, pattern: RegExp, replacement: string): string {
    let current = input;
    let previous = '';
    while (current !== previous) {
        previous = current;
        current = current.replace(pattern, replacement);
    }
    return current;
}

export function htmlToReadableText(html: string): { title: string; text: string } {
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()).slice(0, 300) : '';

    let stripped = stripRepeated(html, /<!--[\s\S]*?-->/g, ' ');
    stripped = stripRepeated(
        stripped,
        /<(script|style|noscript|svg|iframe|template|head)[^>]*>[\s\S]*?<\/\1>/gi,
        ' ',
    );

    stripped = stripped
        .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, inner: string) => {
            const clean = stripRepeated(inner, /<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            return clean ? `\n\n${'#'.repeat(Number(level))} ${clean}\n\n` : '\n';
        })
        .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, inner: string) => {
            const label = stripRepeated(inner, /<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            const safeHref = publicLink(href);
            if (!label) return '';
            return safeHref ? `[${label}](${safeHref})` : label;
        })
        .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner: string) => {
            const clean = stripRepeated(inner, /<[^>]+>/g, '');
            return `\n\n\`\`\`\n${clean.trim()}\n\`\`\`\n\n`;
        })
        .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, inner: string) => {
            const clean = stripRepeated(inner, /<[^>]+>/g, '').trim();
            return clean ? `\`${clean}\`` : '';
        })
        .replace(/<li[^>]*>/gi, '\n- ')
        .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div|section|article|main|header|footer|aside|tr|ul|ol|blockquote|table)>/gi, '\n\n');
    stripped = stripRepeated(stripped, /<[^>]+>/g, ' ');

    const decoded = decodeHtmlEntities(stripped)
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();

    return { title, text: decoded };
}

async function readBoundedText(response: Response, limit = MAX_RESPONSE_BYTES): Promise<{ text: string; truncated: boolean }> {
    const reader = response.body?.getReader();
    if (!reader) {
        const full = await response.text();
        return full.length > limit
            ? { text: full.slice(0, limit), truncated: true }
            : { text: full, truncated: false };
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;
            if (total + value.byteLength > limit) {
                chunks.push(value.subarray(0, Math.max(0, limit - total)));
                total = limit;
                truncated = true;
                await reader.cancel().catch(() => undefined);
                break;
            }
            chunks.push(value);
            total += value.byteLength;
        }
    } finally {
        reader.releaseLock();
    }
    return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

async function fetchPublicFollowingRedirects(
    initialUrl: string,
    opts: { signal?: AbortSignal; fetcher?: typeof proxyFetch; headers?: Record<string, string>; proxied?: boolean },
): Promise<{ response: Response; finalUrl: string }> {
    const fetcher = opts.fetcher ?? proxyFetch;
    // Never skip local DNS validation unless an explicit proxy-aware fetcher
    // was supplied; a bare `proxied: true` without a proxy fetcher would fall
    // back to direct `proxyFetch`. And always attach the connection-time
    // public-IP dispatcher as the default so any direct connection (including
    // a proxy fetcher falling back to direct on NO_PROXY) still enforces SSRF
    // policy at socket connect time.
    const effectiveProxied = Boolean(opts.proxied && opts.fetcher);
    const publicDispatcher = getPublicWebDispatcher();
    let current = (await assertPublicWebUrl(initialUrl, { proxied: effectiveProxied })).href;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
        const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
        const response = await fetcher(current, {
            method: 'GET',
            redirect: 'manual',
            signal,
            dispatcher: publicDispatcher,
            headers: {
                'User-Agent': 'Xratu/1.0 (+https://github.com/thesamehosuh/xratu)',
                Accept: 'text/html,text/plain,application/json,text/markdown;q=0.9,*/*;q=0.5',
                ...opts.headers,
            },
        });
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location');
            if (!location) return { response, finalUrl: current };
            await response.body?.cancel().catch(() => undefined);
            const resolved = new URL(location, current).href;
            current = (await assertPublicWebUrl(resolved, { proxied: effectiveProxied })).href;
            continue;
        }
        return { response, finalUrl: current };
    }
    throw new Error(`Too many redirects (>${MAX_REDIRECTS}).`);
}

function sliceDocument(
    doc: CachedDocument,
    args: { start?: unknown; find?: unknown; max_chars?: unknown },
): ResearchResult {
    const requestedLength = Number(args.max_chars);
    const maxChars = Number.isFinite(requestedLength) && requestedLength > 0
        ? Math.max(1, Math.min(MAX_FETCH_CHARS, Math.floor(requestedLength))) : DEFAULT_MAX_CHARS;
    let start = Math.min(doc.text.length, Math.max(0, Math.floor(Number(args.start) || 0)));
    const find = typeof args.find === 'string' ? args.find.trim() : '';
    if (find) {
        const idx = doc.text.toLowerCase().indexOf(find.toLowerCase(), start);
        if (idx === -1) {
            const evidence: ResearchEvidence = {
                version: 1,
                outcome: 'empty',
                provider: 'desktop-fetch',
                freshness: 'cached',
                sources: [{ id: doc.handle, url: doc.url, title: doc.title, excerpts: [], retrievedAt: doc.retrievedAt, route: 'direct' }],
                warnings: [`Text '${find.slice(0, 80)}' not found after offset ${start}.`],
                document: { handle: doc.handle, start, end: start, total: doc.text.length },
            };
            return { output: `Text "${find}" was not found after offset ${start} in ${doc.url} (total ${doc.text.length} chars, handle=${doc.handle}).`, research: evidence };
        }
        start = Math.max(0, idx - Math.min(400, Math.max(0, maxChars - find.length)));
    }
    const end = Math.min(doc.text.length, start + maxChars);
    const body = doc.text.slice(start, end);
    const truncated = end < doc.text.length;
    const header = [
        `URL: ${doc.url}`,
        ...(doc.title ? [`Title: ${doc.title}`] : []),
        `Handle: ${doc.handle} (chars ${start}-${end} of ${doc.text.length})`,
    ].join('\n');
    const footer = truncated
        ? `\n\n… [more content available - call fetch_url with handle="${doc.handle}", start=${end} or find="<query>"]`
        : '';
    const evidence: ResearchEvidence = {
        version: 1,
        outcome: 'success',
        provider: 'desktop-fetch',
        freshness: 'live',
        truncated,
        document: { handle: doc.handle, start, end, total: doc.text.length },
        sources: [{
            id: doc.handle,
            url: doc.url,
            title: doc.title || doc.url,
            excerpts: [body.slice(0, 1200)],
            retrievedAt: doc.retrievedAt,
            route: 'direct',
            truncated,
        }],
        warnings: [],
    };
    return { output: `${header}\n\n${body}${footer}`, research: evidence };
}

export async function runFetchUrlTool(
    args: Record<string, unknown>,
    opts: { signal?: AbortSignal; fetcher?: typeof proxyFetch; proxied?: boolean } = {},
): Promise<ResearchResult> {
    if (isOfflineMode()) {
        return {
            output: 'Error: fetch_url is unavailable while Offline mode is enabled.',
            isError: true,
            research: {
                version: 1,
                outcome: 'blocked',
                provider: 'desktop-fetch',
                freshness: 'unknown',
                sources: [],
                warnings: ['Offline mode is active.'],
            },
        };
    }
    pruneDocuments();
    const handleArg = typeof args.handle === 'string' ? args.handle.trim() : '';
    if (handleArg) {
        const cached = documentCache.get(handleArg);
        if (!cached) {
            return {
                output: `Error: document handle '${handleArg}' has expired or was not found. Refetch the original URL.`,
                isError: true,
                research: {
                    version: 1,
                    outcome: 'unavailable',
                    provider: 'desktop-fetch',
                    freshness: 'unknown',
                    sources: [],
                    warnings: ['Document handle expired.'],
                },
            };
        }
        return sliceDocument(cached, args);
    }

    const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
    if (!rawUrl) {
        return {
            output: 'Error: provide either "url" or "handle".',
            isError: true,
            research: { version: 1, outcome: 'unsupported', provider: 'desktop-fetch', freshness: 'unknown', sources: [], warnings: ['Missing url'] },
        };
    }

    try {
        const { response, finalUrl } = await fetchPublicFollowingRedirects(rawUrl, opts);
        if (!response.ok) {
            return {
                output: `Error: HTTP ${response.status} ${response.statusText} fetching ${finalUrl}`,
                isError: true,
                research: {
                    version: 1,
                    outcome: response.status === 429 ? 'rate-limited' : response.status === 401 || response.status === 403 ? 'blocked' : 'unavailable',
                    provider: 'desktop-fetch',
                    freshness: 'unknown',
                    sources: [],
                    warnings: [`HTTP ${response.status}`],
                },
            };
        }
        const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
        if (contentType && !/(text\/|json|xml|javascript|ecmascript|markdown|xhtml)/.test(contentType)) {
            return {
                output: `Error: unsupported content type '${contentType}' at ${finalUrl}. Only text/HTML/JSON/Markdown pages are supported.`,
                isError: true,
                research: {
                    version: 1,
                    outcome: 'unsupported',
                    provider: 'desktop-fetch',
                    freshness: 'unknown',
                    sources: [],
                    warnings: [`Unsupported content-type: ${contentType}`],
                },
            };
        }
        const { text: rawBody } = await readBoundedText(response);
        const isHtml = contentType.includes('html') || /^\s*<(?:!doctype|html|head|body)\b/i.test(rawBody);
        const { title, text } = isHtml ? htmlToReadableText(rawBody) : { title: '', text: rawBody };
        const handle = randomBytes(12).toString('hex');
        const doc: CachedDocument = {
            handle,
            url: finalUrl,
            title,
            text: text.slice(0, 500_000),
            retrievedAt: new Date().toISOString(),
            expiresAt: Date.now() + HANDLE_TTL_MS,
        };
        documentCache.set(handle, doc);
        return sliceDocument(doc, args);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const isBlocked = /Blocked|public http\(s\)|Offline/i.test(message);
        return {
            output: `Error fetching ${rawUrl}: ${message}`,
            isError: true,
            research: {
                version: 1,
                outcome: isBlocked ? 'blocked' : 'unavailable',
                provider: 'desktop-fetch',
                freshness: 'unknown',
                sources: [],
                warnings: [message.slice(0, 300)],
            },
        };
    }
}

function unwrapDdgRedirect(href: string): string | undefined {
    const cleaned = decodeHtmlEntities(href.trim());
    const normalized = cleaned.startsWith('//') ? `https:${cleaned}` : cleaned;
    try {
        const parsed = new URL(normalized, 'https://duckduckgo.com');
        const uddg = parsed.searchParams.get('uddg');
        if (uddg) return publicLink(uddg);
        return publicLink(parsed.href);
    } catch {
        return undefined;
    }
}

function isDdgChallengePage(html: string): boolean {
    return /anomaly-modal|captcha|bots use duckduckgo|challenge-form|please complete the following challenge/i.test(html);
}

export function parseDuckDuckGoHtml(html: string, maxResults = 8, domains?: string[]): ResearchSource[] {
    const sources: ResearchSource[] = [];
    const seen = new Set<string>();
    const retrievedAt = new Date().toISOString();
    const allowedDomains = (domains ?? []).map((d) => d.trim().toLowerCase().replace(/^\*\./, '')).filter(Boolean);

    // Attribute-order-agnostic anchor match for result__a links (handles single/double quotes and href before/after class).
    const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    const resultMatches: Array<{ href: string; inner: string; endIndex: number }> = [];
    let m: RegExpExecArray | null;
    while ((m = anchorRe.exec(html)) !== null) {
        const attrs = m[1];
        if (!/\bclass\s*=\s*(?:"[^"]*\bresult__a\b[^"]*"|'[^']*\bresult__a\b[^']*')/i.test(attrs)) continue;
        const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
        const href = hrefMatch?.[1] ?? hrefMatch?.[2] ?? '';
        if (!href) continue;
        resultMatches.push({ href, inner: m[2], endIndex: m.index + m[0].length });
    }

    for (let i = 0; i < resultMatches.length && sources.length < maxResults; i++) {
        const item = resultMatches[i];
        const nextStart = i + 1 < resultMatches.length ? Math.min(html.length, item.endIndex + 1800) : Math.min(html.length, item.endIndex + 1800);
        const tail = html.slice(item.endIndex, nextStart);
        const url = unwrapDdgRedirect(item.href);
        if (!url || seen.has(url)) continue;
        if (allowedDomains.length > 0) {
            try {
                const host = new URL(url).hostname.toLowerCase();
                if (!allowedDomains.some((dom) => host === dom || host.endsWith(`.${dom}`))) continue;
            } catch {
                continue;
            }
        }
        seen.add(url);
        const title = decodeHtmlEntities(item.inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 300);
        const snippetMatch = tail.match(/class\s*=\s*(?:"[^"]*result__snippet[^"]*"|'[^']*result__snippet[^']*')[^>]*>([\s\S]*?)<\/(?:a|div|span|td)>/i);
        const snippet = snippetMatch
            ? decodeHtmlEntities(snippetMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 600)
            : '';
        sources.push({
            id: `sr-${sources.length + 1}`,
            url,
            title: title || url,
            excerpts: snippet ? [snippet] : [],
            retrievedAt,
            route: 'duckduckgo-html',
        });
    }
    return sources;
}

export async function runWebSearchTool(
    args: Record<string, unknown>,
    opts: { signal?: AbortSignal; fetcher?: typeof proxyFetch; proxied?: boolean } = {},
): Promise<ResearchResult> {
    if (isOfflineMode()) {
        return {
            output: 'Error: web_search is unavailable while Offline mode is enabled.',
            isError: true,
            research: {
                version: 1,
                outcome: 'blocked',
                provider: 'duckduckgo-html',
                freshness: 'unknown',
                sources: [],
                warnings: ['Offline mode is active.'],
            },
        };
    }
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) {
        return {
            output: 'Error: "query" must be a non-empty string.',
            isError: true,
            research: { version: 1, outcome: 'unsupported', provider: 'duckduckgo-html', freshness: 'unknown', sources: [], warnings: ['Empty query'] },
        };
    }
    const maxResults = Math.max(1, Math.min(20, Math.floor(Number(args.max_results) || 8)));
    const domains = Array.isArray(args.domains) ? args.domains.filter((d): d is string => typeof d === 'string' && d.trim().length > 0) : [];
    const domainFilter = domains.length === 1
        ? ` site:${domains[0].trim()}`
        : domains.length > 1 && domains.length <= 5
            ? ` (${domains.map((d) => `site:${d.trim()}`).join(' OR ')})`
            : '';
    const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query + domainFilter)}`;

    try {
        const { response } = await fetchPublicFollowingRedirects(searchUrl, {
            ...opts,
            headers: { Accept: 'text/html' },
        });
        if (!response.ok) {
            return {
                output: `Web search failed with HTTP ${response.status}. Try fetch_url on a known documentation URL or check proxy settings.`,
                isError: true,
                research: {
                    version: 1,
                    outcome: response.status === 429 ? 'rate-limited' : 'unavailable',
                    provider: 'duckduckgo-html',
                    freshness: 'unknown',
                    sources: [],
                    warnings: [`HTTP ${response.status}`],
                },
            };
        }
        const { text: html } = await readBoundedText(response, 512 * 1024);
        const sources = parseDuckDuckGoHtml(html, maxResults, domains);
        if (!sources.length) {
            if (isDdgChallengePage(html)) {
                return {
                    output: `Web search was temporarily blocked by a search engine anti-bot challenge for "${query}". Try switching proxy node (proxy_find_working_node) or calling fetch_url directly on a known documentation URL.`,
                    isError: true,
                    research: {
                        version: 1,
                        outcome: 'blocked',
                        provider: 'duckduckgo-html',
                        freshness: 'unknown',
                        sources: [],
                        warnings: ['DuckDuckGo returned an anti-bot challenge page.'],
                    },
                };
            }
            return {
                output: `No web results found for "${query}".`,
                research: {
                    version: 1,
                    outcome: 'empty',
                    provider: 'duckduckgo-html',
                    freshness: 'live',
                    sources: [],
                    warnings: [],
                },
            };
        }
        const lines = sources.map((src, i) => [
            `${i + 1}. ${src.title}`,
            `   URL: ${src.url}`,
            ...(src.excerpts[0] ? [`   ${src.excerpts[0]}`] : []),
        ].join('\n'));
        return {
            output: `Search results for "${query}":\n\n${lines.join('\n\n')}`,
            research: {
                version: 1,
                outcome: 'success',
                provider: 'duckduckgo-html',
                freshness: 'live',
                sources,
                warnings: [],
            },
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            output: `Web search error: ${message}`,
            isError: true,
            research: {
                version: 1,
                outcome: 'unavailable',
                provider: 'duckduckgo-html',
                freshness: 'unknown',
                sources: [],
                warnings: [message.slice(0, 300)],
            },
        };
    }
}
