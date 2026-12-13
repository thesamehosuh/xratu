/**
 * Pure, dependency-free subscription & proxy-link parser and normalizer
 * for Xratu Desktop's built-in Mihomo proxy engine.
 *
 * Accepts:
 *  - Base64-encoded URI lists (Marzban, 3x-ui, Hiddify, Sanaei, Remnawave, etc.)
 *  - Plain text single/multi-line URI lists
 *  - Clash / Mihomo YAML (`proxies:` block only - strictly allowlisted fields)
 *
 * Supported schemes:
 *  - vless:// (TLS, REALITY, TCP, WS, gRPC, HTTPUpgrade, XHTTP/SplitHTTP, 3x-ui `extra` JSON)
 *  - vmess:// (standard v2rayN Base64 JSON)
 *  - trojan:// (TCP, WS, gRPC)
 *  - ss:// (SIP002 + legacy Base64 + Shadowsocks 2022)
 *  - hysteria2:// / hy2:// (Salamander obfs, SNI, insecure, pinSHA256)
 *  - tuic:// (v5/v4 uuid:password, congestion_control, alpn)
 *  - http:// / https:// / socks:// / socks5://
 *
 * Security invariants:
 *  - Subscription text is UNTRUSTED. Raw YAML is never interpolated into
 *    Mihomo's master config; only validated outbound proxy fields are kept.
 *  - Every node gets a deterministic safe ASCII internal ID (`xr-n-<12hex>`)
 *    for Mihomo rules and REST API paths; display names stay in Xratu metadata.
 *  - Loopback/RFC1918 proxy server hosts are rejected by default.
 */

import { createHash } from 'node:crypto';
import * as net from 'node:net';

export type ProxyProtocolKind =
    | 'vless'
    | 'vmess'
    | 'trojan'
    | 'ss'
    | 'hysteria2'
    | 'tuic'
    | 'http'
    | 'socks5';

export interface NormalizedProxyNode {
    /** Safe ASCII identifier used inside Mihomo YAML & REST paths (`xr-n-...`). */
    id: string;
    /** Human-readable display label (may contain Persian/emoji). */
    name: string;
    protocol: ProxyProtocolKind;
    server: string;
    port: number;
    /** Optional 2-letter region code inferred from node label (e.g. DE, NL, US). */
    region?: string;
    /** Strictly allowlisted Mihomo outbound dictionary (name = `id`). */
    mihomo: Record<string, unknown>;
}

export interface SkippedProxyNode {
    index: number;
    reason: string;
    preview?: string;
}

export interface SubscriptionParseResult {
    format: 'clash-yaml' | 'uri-base64' | 'uri-plain' | 'empty';
    nodes: NormalizedProxyNode[];
    skipped: SkippedProxyNode[];
}

export interface SubscriptionUsageInfo {
    upload: number;
    download: number;
    total: number;
    expire?: number;
}

const MAX_NODES_PER_SUBSCRIPTION = 500;
const MAX_INPUT_CHARS = 2 * 1024 * 1024;

const URI_SCHEME_RE = /^(vless|vmess|trojan|ss|hysteria2|hy2|tuic|socks5|socks|https?):\/\//i;

function isPrivateOrLoopbackHost(host: string): boolean {
    const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!clean) return true;
    if (clean === 'localhost' || clean.endsWith('.localhost') || clean.endsWith('.local') || clean.endsWith('.internal')) {
        return true;
    }
    if (net.isIPv4(clean)) {
        const [a, b] = clean.split('.').map(Number);
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a >= 224) return true;
        return false;
    }
    if (net.isIPv6(clean)) {
        if (clean === '::' || clean === '::1') return true;
        if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) {
            return true;
        }
        const v4 = clean.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
        if (v4) return isPrivateOrLoopbackHost(v4[1]);
        return false;
    }
    // Reject obvious control chars / spaces / YAML specials in hostname.
    if (/[\s\r\n\0'"\\,;{}[\]`$]/.test(clean)) return true;
    return false;
}

function safeDecodeUriComponent(raw: string): string {
    if (!raw) return '';
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

function sanitizeDisplayName(raw: string | undefined, fallback: string): string {
    let text = (raw ?? '').trim();
    if (text) {
        text = safeDecodeUriComponent(text);
    }
    // eslint-disable-next-line no-control-regex
    const cleaned = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    return (cleaned || fallback).slice(0, 120);
}

function sanitizeText(raw: unknown, maxLen = 512): string {
    if (typeof raw !== 'string') return '';
    // eslint-disable-next-line no-control-regex
    return raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

function validPort(raw: unknown): number | null {
    const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
    if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
    return n;
}

function safeBase64Decode(input: string): string | null {
    const cleaned = input.trim().replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
    const padded = cleaned.length % 4 === 0 ? cleaned : cleaned + '='.repeat(4 - (cleaned.length % 4));
    try {
        return Buffer.from(padded, 'base64').toString('utf8');
    } catch {
        return null;
    }
}

const REGION_KEYWORDS: ReadonlyArray<readonly [RegExp, string]> = [
    [/🇩🇪|\b(de|germany|frankfurt|falkenstein|nuremberg|berlin|munich)\b/i, 'DE'],
    [/🇳🇱|\b(nl|netherlands|amsterdam|rotterdam|holland)\b/i, 'NL'],
    [/🇺🇸|\b(us|usa|united states|new york|dallas|ashburn|miami|seattle|los angeles|silicon|chicago)\b/i, 'US'],
    [/🇬🇧|\b(gb|uk|london|britain|england|manchester)\b/i, 'GB'],
    [/🇫🇷|\b(fr|france|paris|marseille|strasbourg)\b/i, 'FR'],
    [/🇫🇮|\b(fi|finland|helsinki)\b/i, 'FI'],
    [/🇸🇪|\b(se|sweden|stockholm)\b/i, 'SE'],
    [/🇨🇭|\b(ch|switzerland|zurich|geneva)\b/i, 'CH'],
    [/🇦🇹|\b(at|austria|vienna)\b/i, 'AT'],
    [/🇵🇱|\b(pl|poland|warsaw)\b/i, 'PL'],
    [/🇹🇷|\b(tr|turkey|istanbul|ankara)\b/i, 'TR'],
    [/🇦🇪|\b(ae|uae|dubai|emirates)\b/i, 'AE'],
    [/🇸🇬|\b(sg|singapore)\b/i, 'SG'],
    [/🇯🇵|\b(jp|japan|tokyo|osaka)\b/i, 'JP'],
    [/🇨🇦|\b(ca|canada|toronto|montreal|vancouver)\b/i, 'CA'],
    [/🇮🇹|\b(it|italy|milan|rome)\b/i, 'IT'],
    [/🇪🇸|\b(es|spain|madrid|barcelona)\b/i, 'ES'],
    [/🇷🇺|\b(ru|russia|moscow)\b/i, 'RU'],
    [/🇭🇰|\b(hk|hong kong)\b/i, 'HK'],
    [/🇰🇷|\b(kr|korea|seoul)\b/i, 'KR'],
    [/🇧🇬|\b(bg|bulgaria|sofia)\b/i, 'BG'],
    [/🇷🇴|\b(ro|romania|bucharest)\b/i, 'RO'],
    [/🇱🇻|\b(lv|latvia|riga)\b/i, 'LV'],
    [/🇨🇿|\b(cz|czech|prague)\b/i, 'CZ'],
    [/🇮🇪|\b(ie|ireland|dublin)\b/i, 'IE'],
    [/🇦🇺|\b(au|australia|sydney|melbourne)\b/i, 'AU'],
];

export function inferNodeRegion(name: string): string | undefined {
    for (const [re, code] of REGION_KEYWORDS) {
        if (re.test(name)) return code;
    }
    return undefined;
}

function stableNodeId(protocol: ProxyProtocolKind, server: string, port: number, fingerprintSeed: string, seenIds: Set<string>): string {
    let salt = 0;
    while (salt < 50) {
        const digest = createHash('sha256')
            .update(`${protocol}|${server.toLowerCase()}|${port}|${fingerprintSeed}|${salt}`)
            .digest('hex')
            .slice(0, 12);
        const candidate = `xr-n-${digest}`;
        if (!seenIds.has(candidate)) {
            seenIds.add(candidate);
            return candidate;
        }
        salt++;
    }
    const fallback = `xr-n-${createHash('sha256').update(`${Date.now()}-${Math.random()}`).digest('hex').slice(0, 12)}`;
    seenIds.add(fallback);
    return fallback;
}

function parseBoolParam(value: string | null | undefined): boolean {
    if (!value) return false;
    const v = value.trim().toLowerCase();
    return v === '1' || v === 'true' || v === 'yes';
}

function parseAlpnList(raw: string | null | undefined): string[] | undefined {
    if (!raw) return undefined;
    const items = raw.split(',').map((s) => sanitizeText(s, 32)).filter(Boolean);
    return items.length ? items.slice(0, 6) : undefined;
}

function parseExtraJson(raw: string | null): Record<string, unknown> | null {
    if (!raw || raw.length > 8192) return null;
    try {
        const parsed = JSON.parse(raw) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
    } catch {
        return null;
    }
}

function isValidRealityPublicKey(pbk: string): boolean {
    const clean = pbk.trim();
    if (!clean || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(clean)) return false;
    try {
        const std = clean.replace(/-/g, '+').replace(/_/g, '/');
        const padded = std.length % 4 === 0 ? std : std + '='.repeat(4 - (std.length % 4));
        const decoded = Buffer.from(padded, 'base64');
        return decoded.length === 32;
    } catch {
        return false;
    }
}

function isValidRealityShortId(sid: string): boolean {
    return /^[0-9a-f]{1,16}$/i.test(sid.trim());
}

function parseWsEarlyData(rawPath: string): { path: string; maxEarlyData?: number } {
    const clean = sanitizeText(rawPath || '/', 512) || '/';
    const match = /([?&])ed=(\d+)(?:&|$)/i.exec(clean);
    if (!match) return { path: clean };
    const ed = Number(match[2]);
    let stripped = clean.replace(/([?&])ed=\d+(&?)/i, (_m, sep: string, tail: string) => (sep === '?' && tail ? '?' : tail ? sep : ''));
    stripped = stripped.replace(/[?&]$/, '') || '/';
    return Number.isFinite(ed) && ed > 0 && ed <= 65_536
        ? { path: stripped, maxEarlyData: Math.floor(ed) }
        : { path: stripped };
}

function buildWsOpts(rawPath: string, host: string, httpUpgrade = false): Record<string, unknown> {
    const { path: cleanPath, maxEarlyData } = parseWsEarlyData(rawPath);
    const wsOpts: Record<string, unknown> = { path: cleanPath };
    if (host) wsOpts.headers = { Host: host };
    if (httpUpgrade) {
        wsOpts['v2ray-http-upgrade'] = true;
    } else if (maxEarlyData) {
        wsOpts['max-early-data'] = maxEarlyData;
        wsOpts['early-data-header-name'] = 'Sec-WebSocket-Protocol';
    }
    return wsOpts;
}

function parseVlessUri(line: string, seenIds: Set<string>): NormalizedProxyNode | { error: string } {
    let u: URL;
    try {
        u = new URL(line);
    } catch {
        return { error: 'Invalid vless:// URL' };
    }
    const uuid = sanitizeText(safeDecodeUriComponent(u.username), 128);
    const server = sanitizeText(u.hostname.replace(/^\[|\]$/g, ''), 255);
    const port = validPort(u.port || '443');
    if (!uuid || !server || !port) return { error: 'Missing UUID, host, or port in vless://' };
    if (isPrivateOrLoopbackHost(server)) return { error: `Blocked private proxy server '${server}'` };

    const q = u.searchParams;
    const security = (q.get('security') || '').trim().toLowerCase();
    const rawType = (q.get('type') || q.get('net') || 'tcp').trim().toLowerCase();
    const network = rawType === 'splithttp' ? 'xhttp' : rawType;
    const sni = sanitizeText(q.get('sni') || q.get('peer') || '', 255);
    const fp = sanitizeText(q.get('fp') || q.get('fingerprint') || '', 64);
    const flow = sanitizeText(q.get('flow') || '', 64);
    const packetEncoding = sanitizeText(q.get('packetEncoding') || q.get('packet-encoding') || '', 32);
    const pbk = sanitizeText(q.get('pbk') || q.get('publicKey') || '', 256);
    const sid = sanitizeText(q.get('sid') || q.get('shortId') || '', 64);
    const alpn = parseAlpnList(q.get('alpn'));
    const skipCert = parseBoolParam(q.get('allowInsecure') || q.get('insecure'));
    const extra = parseExtraJson(q.get('extra'));

    const name = sanitizeDisplayName(u.hash ? u.hash.slice(1) : '', `VLESS ${server}:${port}`);
    const id = stableNodeId('vless', server, port, `${uuid}:${network}:${security}:${sni}:${pbk}:${q.get('path') || ''}`, seenIds);

    const mihomo: Record<string, unknown> = {
        name: id,
        type: 'vless',
        server,
        port,
        uuid,
        udp: true,
    };

    if (flow) mihomo.flow = flow;
    if (packetEncoding) mihomo['packet-encoding'] = packetEncoding;
    if (security === 'tls' || security === 'reality') {
        mihomo.tls = true;
        if (sni) mihomo.servername = sni;
        if (fp) mihomo['client-fingerprint'] = fp;
        if (alpn) mihomo.alpn = alpn;
        if (skipCert) mihomo['skip-cert-verify'] = true;
    }
    if (security === 'reality') {
        if (!pbk) return { error: 'VLESS REALITY node is missing public-key (pbk)' };
        if (!isValidRealityPublicKey(pbk)) return { error: 'VLESS REALITY node has invalid public-key (pbk)' };
        const realityOpts: Record<string, unknown> = { 'public-key': pbk };
        if (sid && isValidRealityShortId(sid)) realityOpts['short-id'] = sid;
        mihomo['reality-opts'] = realityOpts;
        if (!mihomo['client-fingerprint']) mihomo['client-fingerprint'] = 'chrome';
    }

    if (network === 'ws') {
        mihomo.network = 'ws';
        const host = sanitizeText(q.get('host') || '', 255);
        mihomo['ws-opts'] = buildWsOpts(q.get('path') || '/', host, false);
    } else if (network === 'grpc') {
        mihomo.network = 'grpc';
        const serviceName = sanitizeText(q.get('serviceName') || q.get('path') || '', 255);
        if (serviceName) mihomo['grpc-opts'] = { 'grpc-service-name': serviceName };
    } else if (network === 'httpupgrade') {
        mihomo.network = 'ws';
        const host = sanitizeText(q.get('host') || '', 255);
        mihomo['ws-opts'] = buildWsOpts(q.get('path') || '/', host, true);
    } else if (network === 'xhttp') {
        mihomo.network = 'xhttp';
        const modeRaw = sanitizeText(q.get('mode') || (typeof extra?.mode === 'string' ? extra.mode : '') || 'auto', 32);
        const pathVal = sanitizeText(q.get('path') || (typeof extra?.path === 'string' ? extra.path : '') || '/', 512) || '/';
        const hostVal = sanitizeText(q.get('host') || (typeof extra?.host === 'string' ? extra.host : '') || '', 255);
        const xhttpOpts: Record<string, unknown> = {
            path: pathVal,
            mode: modeRaw || 'auto',
        };
        if (hostVal) xhttpOpts.host = hostVal;
        mihomo['xhttp-opts'] = xhttpOpts;
    } else if (network === 'h2' || network === 'http') {
        mihomo.network = network === 'h2' ? 'h2' : 'http';
        const pathVal = sanitizeText(q.get('path') || '/', 512) || '/';
        const hostVal = sanitizeText(q.get('host') || '', 255);
        if (network === 'h2') {
            mihomo['h2-opts'] = { path: pathVal, ...(hostVal ? { host: [hostVal] } : {}) };
        } else {
            mihomo['http-opts'] = { path: [pathVal], ...(hostVal ? { headers: { Host: [hostVal] } } : {}) };
        }
    }

    return {
        id,
        name,
        protocol: 'vless',
        server,
        port,
        region: inferNodeRegion(name),
        mihomo,
    };
}

function parseVmessUri(line: string, seenIds: Set<string>): NormalizedProxyNode | { error: string } {
    const rawPayload = line.slice('vmess://'.length).trim();
    const decoded = safeBase64Decode(rawPayload);
    if (!decoded) return { error: 'Invalid base64 payload in vmess://' };
    let obj: Record<string, unknown>;
    try {
        const parsed = JSON.parse(decoded) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { error: 'vmess:// payload is not a JSON object' };
        }
        obj = parsed as Record<string, unknown>;
    } catch {
        return { error: 'Invalid JSON in vmess://' };
    }

    const server = sanitizeText(String(obj.add ?? ''), 255);
    const port = validPort(obj.port);
    const uuid = sanitizeText(String(obj.id ?? ''), 128);
    if (!server || !port || !uuid) return { error: 'Missing add/port/id in vmess://' };
    if (isPrivateOrLoopbackHost(server)) return { error: `Blocked private proxy server '${server}'` };

    const alterId = Number.isInteger(Number(obj.aid)) ? Math.max(0, Number(obj.aid)) : 0;
    const cipher = sanitizeText(String(obj.scy ?? 'auto'), 32) || 'auto';
    const rawNetType = sanitizeText(String(obj.net ?? 'tcp'), 32).toLowerCase();
    const netType = rawNetType === 'splithttp' ? 'xhttp' : rawNetType;
    const headerType = sanitizeText(String(obj.type ?? ''), 32).toLowerCase();
    const tlsEnabled = String(obj.tls ?? '').trim().toLowerCase() === 'tls' || obj.tls === true;
    const sni = sanitizeText(String(obj.sni ?? obj.host ?? ''), 255);
    const fp = sanitizeText(String(obj.fp ?? ''), 64);
    const host = sanitizeText(String(obj.host ?? ''), 255);
    const pathVal = sanitizeText(String(obj.path ?? '/'), 512) || '/';
    const alpn = parseAlpnList(typeof obj.alpn === 'string' ? obj.alpn : undefined);
    const skipCert = obj.allowInsecure === true || obj.insecure === true
        || parseBoolParam(typeof obj.allowInsecure === 'string' || typeof obj.allowInsecure === 'number' ? String(obj.allowInsecure) : undefined)
        || parseBoolParam(typeof obj.insecure === 'string' || typeof obj.insecure === 'number' ? String(obj.insecure) : undefined);

    const name = sanitizeDisplayName(String(obj.ps ?? ''), `VMess ${server}:${port}`);
    const id = stableNodeId('vmess', server, port, `${uuid}:${netType}:${tlsEnabled}:${sni}:${pathVal}`, seenIds);

    const mihomo: Record<string, unknown> = {
        name: id,
        type: 'vmess',
        server,
        port,
        uuid,
        alterId,
        cipher,
        udp: true,
    };
    if (tlsEnabled) {
        mihomo.tls = true;
        if (sni) mihomo.servername = sni;
        if (fp) mihomo['client-fingerprint'] = fp;
        if (alpn) mihomo.alpn = alpn;
        if (skipCert) mihomo['skip-cert-verify'] = true;
    }
    if (netType === 'ws') {
        mihomo.network = 'ws';
        mihomo['ws-opts'] = buildWsOpts(pathVal, host, false);
    } else if (netType === 'httpupgrade') {
        mihomo.network = 'ws';
        mihomo['ws-opts'] = buildWsOpts(pathVal, host, true);
    } else if (netType === 'xhttp') {
        mihomo.network = 'xhttp';
        mihomo['xhttp-opts'] = {
            path: pathVal,
            mode: 'auto',
            ...(host ? { host } : {}),
        };
    } else if (netType === 'grpc') {
        mihomo.network = 'grpc';
        mihomo['grpc-opts'] = { 'grpc-service-name': pathVal };
    } else if (netType === 'h2') {
        mihomo.network = 'h2';
        mihomo['h2-opts'] = { path: pathVal, ...(host ? { host: [host] } : {}) };
    } else if (netType === 'tcp' && headerType === 'http') {
        mihomo.network = 'http';
        mihomo['http-opts'] = {
            path: [pathVal],
            ...(host ? { headers: { Host: [host] } } : {}),
        };
    }

    return {
        id,
        name,
        protocol: 'vmess',
        server,
        port,
        region: inferNodeRegion(name),
        mihomo,
    };
}

function parseTrojanUri(line: string, seenIds: Set<string>): NormalizedProxyNode | { error: string } {
    let u: URL;
    try {
        u = new URL(line);
    } catch {
        return { error: 'Invalid trojan:// URL' };
    }
    const password = sanitizeText(safeDecodeUriComponent(u.username), 256);
    const server = sanitizeText(u.hostname.replace(/^\[|\]$/g, ''), 255);
    const port = validPort(u.port || '443');
    if (!password || !server || !port) return { error: 'Missing password, host, or port in trojan://' };
    if (isPrivateOrLoopbackHost(server)) return { error: `Blocked private proxy server '${server}'` };

    const q = u.searchParams;
    const sni = sanitizeText(q.get('sni') || q.get('peer') || '', 255);
    const fp = sanitizeText(q.get('fp') || '', 64);
    const alpn = parseAlpnList(q.get('alpn'));
    const skipCert = parseBoolParam(q.get('allowInsecure') || q.get('insecure'));
    const rawNetType = (q.get('type') || 'tcp').trim().toLowerCase();
    const netType = rawNetType === 'splithttp' ? 'xhttp' : rawNetType;

    const name = sanitizeDisplayName(u.hash ? u.hash.slice(1) : '', `Trojan ${server}:${port}`);
    const id = stableNodeId('trojan', server, port, `${password}:${netType}:${sni}:${q.get('path') || ''}`, seenIds);

    const mihomo: Record<string, unknown> = {
        name: id,
        type: 'trojan',
        server,
        port,
        password,
        udp: true,
    };
    if (sni) mihomo.sni = sni;
    if (fp) mihomo['client-fingerprint'] = fp;
    if (alpn) mihomo.alpn = alpn;
    if (skipCert) mihomo['skip-cert-verify'] = true;

    if (netType === 'ws') {
        mihomo.network = 'ws';
        const host = sanitizeText(q.get('host') || '', 255);
        mihomo['ws-opts'] = buildWsOpts(q.get('path') || '/', host, false);
    } else if (netType === 'httpupgrade') {
        mihomo.network = 'ws';
        const host = sanitizeText(q.get('host') || '', 255);
        mihomo['ws-opts'] = buildWsOpts(q.get('path') || '/', host, true);
    } else if (netType === 'xhttp') {
        mihomo.network = 'xhttp';
        const host = sanitizeText(q.get('host') || '', 255);
        mihomo['xhttp-opts'] = {
            path: sanitizeText(q.get('path') || '/', 512) || '/',
            mode: sanitizeText(q.get('mode') || 'auto', 32) || 'auto',
            ...(host ? { host } : {}),
        };
    } else if (netType === 'grpc') {
        mihomo.network = 'grpc';
        const serviceName = sanitizeText(q.get('serviceName') || q.get('path') || '', 255);
        if (serviceName) mihomo['grpc-opts'] = { 'grpc-service-name': serviceName };
    }

    return {
        id,
        name,
        protocol: 'trojan',
        server,
        port,
        region: inferNodeRegion(name),
        mihomo,
    };
}

function parseShadowsocksUri(line: string, seenIds: Set<string>): NormalizedProxyNode | { error: string } {
    const raw = line.slice('ss://'.length).trim();
    const hashIdx = raw.indexOf('#');
    const fragment = hashIdx >= 0 ? raw.slice(hashIdx + 1) : '';
    const beforeHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
    const queryIdx = beforeHash.indexOf('?');
    const main = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;

    let cipher = '';
    let password = '';
    let server = '';
    let port: number | null = null;

    if (main.includes('@')) {
        const atIdx = main.lastIndexOf('@');
        const userinfoRaw = main.slice(0, atIdx);
        const hostPort = main.slice(atIdx + 1);
        const decodedUser = userinfoRaw.includes(':')
            ? safeDecodeUriComponent(userinfoRaw)
            : (safeBase64Decode(safeDecodeUriComponent(userinfoRaw)) ?? safeDecodeUriComponent(userinfoRaw));
        const colon = decodedUser.indexOf(':');
        if (colon <= 0) return { error: 'Invalid credentials in ss://' };
        cipher = sanitizeText(decodedUser.slice(0, colon), 64);
        password = sanitizeText(decodedUser.slice(colon + 1), 256);
        try {
            const parsedHost = new URL(`http://${hostPort}`);
            server = sanitizeText(parsedHost.hostname.replace(/^\[|\]$/g, ''), 255);
            port = validPort(parsedHost.port || (/:0*80$/.test(hostPort) ? '80' : ''));
        } catch {
            return { error: 'Invalid host:port in ss://' };
        }
    } else {
        const decoded = safeBase64Decode(main);
        if (!decoded || !decoded.includes('@')) return { error: 'Invalid legacy ss:// payload' };
        const atIdx = decoded.lastIndexOf('@');
        const creds = decoded.slice(0, atIdx);
        const hostPort = decoded.slice(atIdx + 1);
        const colon = creds.indexOf(':');
        if (colon <= 0) return { error: 'Invalid legacy ss:// credentials' };
        cipher = sanitizeText(creds.slice(0, colon), 64);
        password = sanitizeText(creds.slice(colon + 1), 256);
        try {
            const parsedHost = new URL(`http://${hostPort}`);
            server = sanitizeText(parsedHost.hostname.replace(/^\[|\]$/g, ''), 255);
            port = validPort(parsedHost.port || (/:0*80$/.test(hostPort) ? '80' : ''));
        } catch {
            return { error: 'Invalid host:port in legacy ss://' };
        }
    }

    if (!cipher || !password || !server || !port) return { error: 'Incomplete ss:// URI' };
    if (isPrivateOrLoopbackHost(server)) return { error: `Blocked private proxy server '${server}'` };

    const name = sanitizeDisplayName(fragment, `SS ${server}:${port}`);
    const id = stableNodeId('ss', server, port, `${cipher}:${password}`, seenIds);

    return {
        id,
        name,
        protocol: 'ss',
        server,
        port,
        region: inferNodeRegion(name),
        mihomo: {
            name: id,
            type: 'ss',
            server,
            port,
            cipher,
            password,
            udp: true,
        },
    };
}

function parseHysteria2Uri(line: string, seenIds: Set<string>): NormalizedProxyNode | { error: string } {
    const normalized = line.replace(/^hy2:\/\//i, 'hysteria2://');
    let u: URL;
    try {
        u = new URL(normalized);
    } catch {
        return { error: 'Invalid hysteria2:// URL' };
    }
    const password = sanitizeText(safeDecodeUriComponent(u.username || u.password), 256);
    const server = sanitizeText(u.hostname.replace(/^\[|\]$/g, ''), 255);
    const port = validPort(u.port || '443');
    if (!password || !server || !port) return { error: 'Missing password, host, or port in hysteria2://' };
    if (isPrivateOrLoopbackHost(server)) return { error: `Blocked private proxy server '${server}'` };

    const q = u.searchParams;
    const sni = sanitizeText(q.get('sni') || q.get('peer') || '', 255);
    const obfs = sanitizeText(q.get('obfs') || '', 64);
    const obfsPassword = sanitizeText(q.get('obfs-password') || '', 256);
    const pin = sanitizeText(q.get('pinSHA256') || '', 128);
    const ports = sanitizeText(q.get('mport') || '', 64);
    const up = sanitizeText(q.get('up') || q.get('upmbps') || '', 32);
    const down = sanitizeText(q.get('down') || q.get('downmbps') || '', 32);
    const hopInterval = sanitizeText(q.get('hop-interval') || q.get('hopInterval') || '', 16);
    const fastOpen = parseBoolParam(q.get('fast-open') || q.get('fastopen'));
    const skipCert = parseBoolParam(q.get('insecure') || q.get('allowInsecure'));

    const name = sanitizeDisplayName(u.hash ? u.hash.slice(1) : '', `Hysteria2 ${server}:${port}`);
    const id = stableNodeId('hysteria2', server, port, `${password}:${sni}:${obfs}`, seenIds);

    const mihomo: Record<string, unknown> = {
        name: id,
        type: 'hysteria2',
        server,
        port,
        password,
    };
    if (sni) mihomo.sni = sni;
    if (obfs) mihomo.obfs = obfs;
    if (obfsPassword) mihomo['obfs-password'] = obfsPassword;
    if (pin) mihomo.fingerprint = pin;
    if (ports && /^[\d,-]+$/.test(ports)) mihomo.ports = ports;
    if (up) mihomo.up = /^\d+$/.test(up) ? `${up} Mbps` : up;
    if (down) mihomo.down = /^\d+$/.test(down) ? `${down} Mbps` : down;
    if (hopInterval && /^\d+$/.test(hopInterval)) mihomo['hop-interval'] = Number(hopInterval);
    if (fastOpen) mihomo['fast-open'] = true;
    if (skipCert) mihomo['skip-cert-verify'] = true;

    return {
        id,
        name,
        protocol: 'hysteria2',
        server,
        port,
        region: inferNodeRegion(name),
        mihomo,
    };
}

function parseTuicUri(line: string, seenIds: Set<string>): NormalizedProxyNode | { error: string } {
    let u: URL;
    try {
        u = new URL(line);
    } catch {
        return { error: 'Invalid tuic:// URL' };
    }
    const uuid = sanitizeText(safeDecodeUriComponent(u.username), 128);
    const password = sanitizeText(safeDecodeUriComponent(u.password), 256);
    const server = sanitizeText(u.hostname.replace(/^\[|\]$/g, ''), 255);
    const port = validPort(u.port || '443');
    if (!uuid || !server || !port) return { error: 'Missing uuid, host, or port in tuic://' };
    if (isPrivateOrLoopbackHost(server)) return { error: `Blocked private proxy server '${server}'` };

    const q = u.searchParams;
    const sni = sanitizeText(q.get('sni') || '', 255);
    const cc = sanitizeText(q.get('congestion_control') || 'bbr', 32);
    const alpn = parseAlpnList(q.get('alpn'));
    const udpRelay = sanitizeText(q.get('udp_relay_mode') || '', 32);
    const disableSni = parseBoolParam(q.get('disable_sni'));
    const reduceRtt = parseBoolParam(q.get('reduce_rtt') || q.get('reduce-rtt'));
    const fastOpen = parseBoolParam(q.get('fast_open') || q.get('fast-open'));
    const skipCert = parseBoolParam(q.get('allow_insecure') || q.get('insecure'));

    const name = sanitizeDisplayName(u.hash ? u.hash.slice(1) : '', `TUIC ${server}:${port}`);
    const id = stableNodeId('tuic', server, port, `${uuid}:${password}:${sni}`, seenIds);

    const mihomo: Record<string, unknown> = {
        name: id,
        type: 'tuic',
        server,
        port,
        uuid,
        ...(password ? { password } : {}),
        'congestion-control': cc || 'bbr',
    };
    if (sni) mihomo.sni = sni;
    if (alpn) mihomo.alpn = alpn;
    if (udpRelay) mihomo['udp-relay-mode'] = udpRelay;
    if (disableSni) mihomo['disable-sni'] = true;
    if (reduceRtt) mihomo['reduce-rtt'] = true;
    if (fastOpen) mihomo['fast-open'] = true;
    if (skipCert) mihomo['skip-cert-verify'] = true;

    return {
        id,
        name,
        protocol: 'tuic',
        server,
        port,
        region: inferNodeRegion(name),
        mihomo,
    };
}

function parseDirectProxyUri(line: string, seenIds: Set<string>): NormalizedProxyNode | { error: string } {
    const isSocks = /^socks5?:\/\//i.test(line);
    const isHttps = /^https:\/\//i.test(line);
    let u: URL;
    try {
        u = new URL(line);
    } catch {
        return { error: 'Invalid proxy URI' };
    }
    const server = sanitizeText(u.hostname.replace(/^\[|\]$/g, ''), 255);
    const explicitPort = /:(\d+)$/.exec(line.split(/[/?#]/)[2]?.split('@').at(-1) ?? '')?.[1];
    const port = validPort(u.port || explicitPort || (isHttps ? '443' : isSocks ? '1080' : '8080'));
    if (!server || !port) return { error: 'Missing host or port in proxy URI' };
    if (isPrivateOrLoopbackHost(server)) return { error: `Blocked private proxy server '${server}'` };

    const username = sanitizeText(safeDecodeUriComponent(u.username), 128);
    const password = sanitizeText(safeDecodeUriComponent(u.password), 256);
    const protocol: ProxyProtocolKind = isSocks ? 'socks5' : 'http';
    const name = sanitizeDisplayName(u.hash ? u.hash.slice(1) : '', `${protocol.toUpperCase()} ${server}:${port}`);
    const id = stableNodeId(protocol, server, port, `${username}:${password}:${isHttps}`, seenIds);

    const mihomo: Record<string, unknown> = {
        name: id,
        type: protocol,
        server,
        port,
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
        ...(isHttps ? { tls: true } : {}),
        ...(isSocks ? { udp: true } : {}),
    };

    return {
        id,
        name,
        protocol,
        server,
        port,
        region: inferNodeRegion(name),
        mihomo,
    };
}

function parseSingleUri(line: string, seenIds: Set<string>): NormalizedProxyNode | { error: string } {
    const trimmed = line.trim();
    if (/^vless:\/\//i.test(trimmed)) return parseVlessUri(trimmed, seenIds);
    if (/^vmess:\/\//i.test(trimmed)) return parseVmessUri(trimmed, seenIds);
    if (/^trojan:\/\//i.test(trimmed)) return parseTrojanUri(trimmed, seenIds);
    if (/^ss:\/\//i.test(trimmed)) return parseShadowsocksUri(trimmed, seenIds);
    if (/^(hysteria2|hy2):\/\//i.test(trimmed)) return parseHysteria2Uri(trimmed, seenIds);
    if (/^tuic:\/\//i.test(trimmed)) return parseTuicUri(trimmed, seenIds);
    if (/^(socks5?|https?):\/\//i.test(trimmed)) return parseDirectProxyUri(trimmed, seenIds);
    return { error: 'Unsupported proxy URI scheme' };
}

// ---------------------------------------------------------------------------
// Minimal, strict Clash/Mihomo YAML `proxies:` block extractor
// ---------------------------------------------------------------------------
// Extracts ONLY allowlisted proxy dictionaries from a Clash YAML subscription,
// ignoring `listeners`, `rules`, `dns`, `tun`, `external-controller`, etc.

const ALLOWED_YAML_PROXY_TYPES = new Set<ProxyProtocolKind>([
    'vless', 'vmess', 'trojan', 'ss', 'hysteria2', 'tuic', 'http', 'socks5',
]);

const ALLOWED_TOP_PROXY_KEYS = new Set([
    'name', 'type', 'server', 'port', 'uuid', 'password', 'username', 'cipher', 'alterId',
    'udp', 'tls', 'servername', 'sni', 'client-fingerprint', 'fingerprint', 'flow', 'network',
    'skip-cert-verify', 'alpn', 'obfs', 'obfs-password', 'ports', 'congestion-control',
    'udp-relay-mode', 'disable-sni', 'packet-encoding', 'tfo',
    'up', 'down', 'reduce-rtt', 'fast-open', 'disable-mtu-discovery', 'cwnd', 'hop-interval',
    'smux', 'max-open-streams', 'request-timeout', 'heartbeat-interval',
    'reality-opts', 'ws-opts', 'grpc-opts', 'xhttp-opts', 'h2-opts', 'http-opts',
]);

function parseYamlScalar(raw: string): unknown {
    const v = raw.trim();
    if (v === '' || v === 'null' || v === '~') return null;
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (/^-?\d+$/.test(v)) return Number(v);
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        const inner = v.slice(1, -1);
        return v.startsWith('"')
            ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
            : inner.replace(/''/g, "'");
    }
    if (v.startsWith('[') && v.endsWith(']')) {
        const inner = v.slice(1, -1).trim();
        if (!inner) return [];
        return inner.split(',').map((item) => parseYamlScalar(item));
    }
    return v;
}

function parseInlineYamlObject(line: string): Record<string, unknown> | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
    // Try strict JSON first (fast path for JSON-style flow mappings used by many panels).
    try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
    } catch {
        // Fall back to lightweight YAML flow-mapping tokenizer.
    }
    const inner = trimmed.slice(1, -1);
    const out: Record<string, unknown> = {};
    const parts: string[] = [];
    let depth = 0;
    let quote: string | null = null;
    let start = 0;
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (quote) {
            if (ch === quote && inner[i - 1] !== '\\') quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === '{' || ch === '[') depth++;
        else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
        else if (ch === ',' && depth === 0) {
            parts.push(inner.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(inner.slice(start));

    for (const part of parts) {
        const colon = part.indexOf(':');
        if (colon <= 0) continue;
        const key = String(parseYamlScalar(part.slice(0, colon)) ?? '').trim();
        const rawVal = part.slice(colon + 1).trim();
        if (!key) continue;
        if (rawVal.startsWith('{') && rawVal.endsWith('}')) {
            const nested = parseInlineYamlObject(rawVal);
            if (nested) out[key] = nested;
        } else {
            out[key] = parseYamlScalar(rawVal);
        }
    }
    return Object.keys(out).length ? out : null;
}

function stripYamlComment(rawLine: string): string {
    let quote: string | null = null;
    for (let i = 0; i < rawLine.length; i++) {
        const ch = rawLine[i];
        if (quote) {
            if (ch === quote && (quote === "'" || rawLine[i - 1] !== '\\')) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '#' && (i === 0 || /\s/.test(rawLine[i - 1]))) {
            return rawLine.slice(0, i);
        }
    }
    return rawLine;
}

function extractClashYamlProxies(rawText: string): Array<Record<string, unknown>> {
    const lines = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
    let inProxies = false;
    const entries: Array<Record<string, unknown>> = [];
    let current: Record<string, unknown> | null = null;
    let nestedKey: string | null = null;
    let nestedIndent = -1;
    let subNestedKey: string | null = null;

    const flush = () => {
        if (current && Object.keys(current).length > 0) entries.push(current);
        current = null;
        nestedKey = null;
        nestedIndent = -1;
        subNestedKey = null;
    };

    for (const rawLine of lines) {
        const strippedComment = stripYamlComment(rawLine);
        if (!strippedComment.trim()) continue;
        const indent = strippedComment.search(/\S/);

        if (!inProxies) {
            if (indent === 0 && /^proxies\s*:\s*$/.test(strippedComment.trim())) {
                inProxies = true;
            }
            continue;
        }
        // Any new top-level key ends `proxies:`.
        if (indent === 0 && !strippedComment.trim().startsWith('-')) {
            flush();
            break;
        }

        const trimmed = strippedComment.trim();
        if (trimmed.startsWith('- ')) {
            const afterDash = trimmed.slice(2).trim();
            // Inline list item inside nested key (e.g. `alpn:\n  - h2` or `alpn:\n- h2`)
            if (current && nestedKey && indent >= nestedIndent && !afterDash.includes(':')) {
                const existing = current[nestedKey];
                const arr = Array.isArray(existing) ? existing : [];
                arr.push(parseYamlScalar(afterDash));
                current[nestedKey] = arr;
                continue;
            }
            flush();
            if (afterDash.startsWith('{') && afterDash.endsWith('}')) {
                const inlineObj = parseInlineYamlObject(afterDash);
                if (inlineObj) entries.push(inlineObj);
                continue;
            }
            current = {};
            const colon = afterDash.indexOf(':');
            if (colon > 0) {
                const k = afterDash.slice(0, colon).trim();
                const v = afterDash.slice(colon + 1).trim();
                current[k] = parseYamlScalar(v);
            }
            continue;
        }

        if (!current) continue;
        const colon = trimmed.indexOf(':');
        if (colon <= 0) continue;
        const key = trimmed.slice(0, colon).trim();
        const valRaw = trimmed.slice(colon + 1).trim();

        if (nestedKey && indent > nestedIndent) {
            const parentObj = (current[nestedKey] && typeof current[nestedKey] === 'object' && !Array.isArray(current[nestedKey]))
                ? (current[nestedKey] as Record<string, unknown>)
                : {};
            current[nestedKey] = parentObj;
            if (!valRaw) {
                subNestedKey = key;
                parentObj[key] = {};
            } else if (subNestedKey && indent > nestedIndent + 2 && parentObj[subNestedKey] && typeof parentObj[subNestedKey] === 'object') {
                (parentObj[subNestedKey] as Record<string, unknown>)[key] = parseYamlScalar(valRaw);
            } else {
                subNestedKey = null;
                parentObj[key] = valRaw.startsWith('{') ? (parseInlineYamlObject(valRaw) ?? {}) : parseYamlScalar(valRaw);
            }
        } else {
            nestedKey = null;
            subNestedKey = null;
            nestedIndent = -1;
            if (!valRaw) {
                nestedKey = key;
                nestedIndent = indent;
                current[key] = {};
            } else if (valRaw.startsWith('{') && valRaw.endsWith('}')) {
                current[key] = parseInlineYamlObject(valRaw) ?? {};
            } else {
                current[key] = parseYamlScalar(valRaw);
            }
        }
    }
    flush();
    return entries;
}

function sanitizeYamlNested(value: unknown, depth = 0): unknown {
    if (depth > 3) return undefined;
    if (typeof value === 'string') return sanitizeText(value, 512);
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'boolean') return value;
    if (Array.isArray(value)) {
        return value.slice(0, 16).map((item) => sanitizeYamlNested(item, depth + 1)).filter((x) => x !== undefined);
    }
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 24)) {
            const cleanKey = sanitizeText(k, 64);
            if (!cleanKey || /[\s:]/.test(cleanKey)) continue;
            const cleanVal = sanitizeYamlNested(v, depth + 1);
            if (cleanVal !== undefined) out[cleanKey] = cleanVal;
        }
        return out;
    }
    return undefined;
}

function normalizeClashYamlEntry(raw: Record<string, unknown>, seenIds: Set<string>): NormalizedProxyNode | { error: string } {
    const rawType = sanitizeText(String(raw.type ?? ''), 32).toLowerCase();
    const protocol = (rawType === 'hy2' ? 'hysteria2' : rawType) as ProxyProtocolKind;
    if (!ALLOWED_YAML_PROXY_TYPES.has(protocol)) {
        return { error: `Unsupported proxy type '${rawType || 'unknown'}'` };
    }
    const server = sanitizeText(String(raw.server ?? ''), 255);
    const port = validPort(raw.port);
    if (!server || !port) return { error: 'Missing server or valid port' };
    if (isPrivateOrLoopbackHost(server)) return { error: `Blocked private proxy server '${server}'` };

    const displayName = sanitizeDisplayName(String(raw.name ?? ''), `${protocol.toUpperCase()} ${server}:${port}`);
    const secretSeed = sanitizeText(String(raw.uuid ?? raw.password ?? raw.username ?? ''), 128);
    const id = stableNodeId(protocol, server, port, `${secretSeed}:${displayName}`, seenIds);

    const mihomo: Record<string, unknown> = {
        name: id,
        type: protocol,
        server,
        port,
    };
    for (const [key, val] of Object.entries(raw)) {
        if (key === 'name' || key === 'type' || key === 'server' || key === 'port') continue;
        if (!ALLOWED_TOP_PROXY_KEYS.has(key)) continue;
        const clean = sanitizeYamlNested(val);
        if (clean !== undefined && clean !== null && clean !== '') {
            mihomo[key] = clean;
        }
    }
    const realityOpts = mihomo['reality-opts'];
    if (realityOpts && typeof realityOpts === 'object' && !Array.isArray(realityOpts)) {
        const ro = realityOpts as Record<string, unknown>;
        const pub = typeof ro['public-key'] === 'string' ? ro['public-key'] : '';
        if (!isValidRealityPublicKey(pub)) {
            return { error: 'REALITY node has invalid public-key' };
        }
        if (typeof ro['short-id'] === 'string' && ro['short-id'] && !isValidRealityShortId(ro['short-id'])) {
            delete ro['short-id'];
        }
    }
    return {
        id,
        name: displayName,
        protocol,
        server,
        port,
        region: inferNodeRegion(displayName),
        mihomo,
    };
}

/** Parse a subscription payload (Clash YAML, Base64 URI list, or plain URI list). */
export function parseSubscriptionPayload(rawInput: string): SubscriptionParseResult {
    const trimmed = (rawInput ?? '').slice(0, MAX_INPUT_CHARS).trim();
    if (!trimmed) {
        return { format: 'empty', nodes: [], skipped: [] };
    }

    const seenIds = new Set<string>();
    const nodes: NormalizedProxyNode[] = [];
    const skipped: SkippedProxyNode[] = [];

    // 1. Clash/Mihomo YAML detection (`proxies:` top-level block)
    const parseClashYaml = (yamlText: string): SubscriptionParseResult => {
        const rawEntries = extractClashYamlProxies(yamlText);
        for (let i = 0; i < rawEntries.length && nodes.length < MAX_NODES_PER_SUBSCRIPTION; i++) {
            const res = normalizeClashYamlEntry(rawEntries[i], seenIds);
            if ('error' in res) {
                skipped.push({ index: i, reason: res.error, preview: String(rawEntries[i].name ?? '').slice(0, 48) });
            } else {
                nodes.push(res);
            }
        }
        return { format: 'clash-yaml', nodes, skipped };
    };

    if (/^proxies\s*:/m.test(trimmed)) {
        return parseClashYaml(trimmed);
    }

    // 2. Plain URI list vs Base64-encoded URI list (or Base64-encoded Clash YAML)
    let format: SubscriptionParseResult['format'] = 'uri-plain';
    let lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

    if (!lines.some((l) => URI_SCHEME_RE.test(l))) {
        const decoded = safeBase64Decode(trimmed);
        if (decoded && /^proxies\s*:/m.test(decoded.trim())) {
            return parseClashYaml(decoded);
        }
        if (decoded && decoded.split(/\r?\n/).some((l) => URI_SCHEME_RE.test(l.trim()))) {
            format = 'uri-base64';
            lines = decoded.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
        }
    }

    for (let i = 0; i < lines.length && nodes.length < MAX_NODES_PER_SUBSCRIPTION; i++) {
        const line = lines[i];
        if (!URI_SCHEME_RE.test(line)) {
            skipped.push({ index: i, reason: 'Unrecognized proxy link', preview: line.slice(0, 40) });
            continue;
        }
        const res = parseSingleUri(line, seenIds);
        if ('error' in res) {
            skipped.push({ index: i, reason: res.error, preview: line.slice(0, 40) });
        } else {
            nodes.push(res);
        }
    }

    return { format, nodes, skipped };
}

/** Parse `Subscription-Userinfo: upload=...; download=...; total=...; expire=...` header. */
export function parseSubscriptionUserinfo(header: string | null | undefined): SubscriptionUsageInfo | undefined {
    if (!header) return undefined;
    const map = new Map<string, number>();
    for (const part of header.split(';')) {
        const eq = part.indexOf('=');
        if (eq <= 0) continue;
        const key = part.slice(0, eq).trim().toLowerCase();
        const val = Number(part.slice(eq + 1).trim());
        if (Number.isFinite(val) && val >= 0) map.set(key, val);
    }
    const total = map.get('total');
    if (total === undefined) return undefined;
    const upload = map.get('upload') ?? 0;
    const download = map.get('download') ?? 0;
    const expire = map.get('expire');
    return {
        upload,
        download,
        total,
        ...(expire && expire > 0 ? { expire: expire < 1e12 ? expire * 1000 : expire } : {}),
    };
}

/** Mask a subscription URL or pasted config string so tokens/UUIDs never leak to UI or logs. */
const SAFE_PUBLIC_SUB_PREFIXES = new Set([
    'sub', 'subscribe', 'subscription', 'api', 'link', 'clash', 'mihomo',
    'v1', 'v2', 'get', 'config', 'profile', 'profiles', 'node', 'nodes',
]);

export function maskSubscriptionSource(source: string, kind: 'url' | 'inline'): string {
    const trimmed = source.trim();
    if (kind === 'url') {
        try {
            const u = new URL(trimmed);
            const pathSegs = u.pathname.split('/').filter(Boolean);
            const first = pathSegs[0] ?? '';
            const showPrefix = pathSegs.length > 1 && SAFE_PUBLIC_SUB_PREFIXES.has(first.toLowerCase());
            const shortPath = pathSegs.length > 0
                ? (showPrefix ? `/${first}/…` : '/…')
                : '';
            return `${u.protocol}//${u.host}${shortPath}`;
        } catch {
            return 'Subscription URL';
        }
    }
    const scheme = trimmed.match(/^([a-z0-9+.-]+):\/\//i)?.[1]?.toLowerCase();
    return scheme ? `${scheme}://•••` : 'Pasted config';
}
