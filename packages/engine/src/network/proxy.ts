/**
 * Proxy URL resolution shared by the agent runtime and the web tools.
 * Ported from Xratu extension `src/proxy.ts`.
 */

import { isLikelyLocalUrl } from '../endpointGuard';

export interface ProxySources {
    explicit?: string | null;
    vscodeHttpProxy?: string | null;
    env?: Record<string, string | undefined>;
    systemProxy?: string | null;
}

const ENV_KEYS = [
    'HTTPS_PROXY', 'https_proxy',
    'HTTP_PROXY', 'http_proxy',
    'ALL_PROXY', 'all_proxy',
];

export type ProxyMode = 'auto' | 'custom' | 'off';
export type ProxySourceKind = 'setting' | 'vscode' | 'env' | 'system' | 'none';
export type ProxyRouteMode = 'auto' | 'proxy' | 'direct';

export function normalizeProxyRoute(value: unknown): ProxyRouteMode | undefined {
    return value === 'auto' || value === 'proxy' || value === 'direct' ? value : undefined;
}

export interface ResolvedProxy {
    url: string | null;
    source: ProxySourceKind;
}

export function resolveProxyUrl(sources: ProxySources & { mode?: ProxyMode | null }): ResolvedProxy {
    const mode = sources.mode ?? 'auto';
    if (mode === 'off') return { url: null, source: 'none' };
    const explicit = (sources.explicit ?? '').trim();
    if (mode === 'custom') {
        return explicit ? { url: explicit, source: 'setting' } : { url: null, source: 'none' };
    }
    if (explicit) return { url: explicit, source: 'setting' };

    const http = (sources.vscodeHttpProxy ?? '').trim();
    if (http) return { url: http, source: 'vscode' };

    const env = sources.env ?? {};
    for (const key of ENV_KEYS) {
        const value = (env[key] ?? '').trim();
        if (value) return { url: value, source: 'env' };
    }

    const system = (sources.systemProxy ?? '').trim();
    if (system) return { url: system, source: 'system' };
    return { url: null, source: 'none' };
}

export function pickProxyUrl(sources: ProxySources): string | null {
    return resolveProxyUrl(sources).url;
}

export interface NoProxySources {
    explicit?: string | null;
    vscodeHttpNoProxy?: string | string[] | null;
    env?: Record<string, string | undefined>;
}

function normalizeNoProxyValue(value: string | string[] | null | undefined): string {
    if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean).join(',');
    return (value ?? '').trim();
}

const NO_PROXY_ENV_KEYS = ['NO_PROXY', 'no_proxy'];

export function pickNoProxy(sources: NoProxySources): string {
    const explicit = normalizeNoProxyValue(sources.explicit);
    if (explicit) return explicit;

    const vscode = normalizeNoProxyValue(sources.vscodeHttpNoProxy);
    if (vscode) return vscode;

    const env = sources.env ?? {};
    for (const key of NO_PROXY_ENV_KEYS) {
        const value = (env[key] ?? '').trim();
        if (value) return value;
    }
    return '';
}

export function parseNoProxy(value: string): string[] {
    return value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export function hostFromUrl(url: string): string | null {
    const raw = url.trim();
    if (!raw) return null;
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    try {
        return new URL(withScheme).host.toLowerCase();
    } catch {
        return null;
    }
}

export function hostMatchesNoProxy(host: string, patterns: string[]): boolean {
    const h = host.trim().toLowerCase();
    if (!h) return false;
    const [hname, hport] = splitHostPort(h);

    for (const raw of patterns) {
        if (!raw) continue;
        if (raw === '*') return true;
        const pattern = raw.startsWith('*') ? raw.slice(1) : raw;
        const [pname, pport] = splitHostPort(pattern);
        if (pport && hport !== pport) continue;
        if (!pname) continue;
        const bare = pname.startsWith('.') ? pname.slice(1) : pname;
        if (hname === bare || hname.endsWith(`.${bare}`)) return true;
    }
    return false;
}

const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1'];

export function shouldBypassProxy(
    targetUrl: string | undefined,
    noProxy: string,
    override?: ProxyRouteMode,
): boolean {
    if (override === 'direct') return true;
    if (override === 'proxy' || !targetUrl) return false;
    if (isLikelyLocalUrl(targetUrl)) return true;
    const host = hostFromUrl(targetUrl);
    return !!host && hostMatchesNoProxy(host, parseNoProxy(noProxy));
}

export function mergeNoProxyWithLoopback(noProxy: string): string {
    const entries: string[] = [];
    const seen = new Set<string>();
    for (const item of [...LOOPBACK_NO_PROXY, ...noProxy.split(',').map((s) => s.trim())]) {
        if (!item) continue;
        const key = item.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push(item);
    }
    return entries.join(',');
}

function splitHostPort(value: string): [string, string | null] {
    const idx = value.lastIndexOf(':');
    if (idx > 0 && /^\d+$/.test(value.slice(idx + 1))) {
        return [value.slice(0, idx), value.slice(idx + 1)];
    }
    return [value, null];
}

export function isSocksProxy(url: string): boolean {
    return /^socks(4|4a|5|5h)?:\/\//i.test(url.trim());
}

export function isHttpProxy(url: string): boolean {
    return /^https?:\/\//i.test(url.trim());
}

export function redactProxyUrl(url: string): string {
    try {
        const parsed = new URL(url.trim());
        parsed.username = '';
        parsed.password = '';
        return parsed.toString();
    } catch {
        return 'invalid URL';
    }
}

function withDefaultScheme(value: string, fallbackScheme = 'http'): string {
    const v = value.trim();
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `${fallbackScheme}://${v}`;
}

export function parseWindowsProxyServer(value: string): string | null {
    const raw = (value ?? '').trim();
    if (!raw) return null;
    if (!raw.includes('=')) return withDefaultScheme(raw);
    const entries = new Map<string, string>();
    for (const part of raw.split(';')) {
        const eq = part.indexOf('=');
        if (eq <= 0) continue;
        entries.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
    }
    const https = entries.get('https');
    if (https) return withDefaultScheme(https);
    const http = entries.get('http');
    if (http) return withDefaultScheme(http);
    const socks = entries.get('socks');
    return socks ? withDefaultScheme(socks, 'socks5') : null;
}

export function parseScutilProxy(output: string): string | null {
    const fields = new Map<string, string>();
    for (const line of (output ?? '').split('\n')) {
        const match = /^\s*([A-Za-z0-9_]+)\s*:\s*(.*?)\s*$/.exec(line);
        if (match) fields.set(match[1].toLowerCase(), match[2]);
    }
    const enabled = (key: string) => fields.get(key) === '1';
    const pair = (proto: 'https' | 'http' | 'socks'): string | null => {
        const host = fields.get(`${proto}proxy`);
        const port = fields.get(`${proto}port`);
        if (!host || !port) return null;
        return withDefaultScheme(`${host}:${port}`, proto === 'socks' ? 'socks5' : 'http');
    };
    if (enabled('httpsenable')) {
        const url = pair('https');
        if (url) return url;
    }
    if (enabled('httpenable')) {
        const url = pair('http');
        if (url) return url;
    }
    if (enabled('socksenable')) return pair('socks');
    return null;
}

export function parseGsettingsProxy(mode: string, host: string, port: string): string | null {
    const clean = (value: string) => (value ?? '').trim().replace(/^'|'$/g, '');
    if (clean(mode) !== 'manual') return null;
    const h = clean(host);
    const p = clean(port);
    if (!h || !/^\d+$/.test(p)) return null;
    return withDefaultScheme(`${h}:${p}`);
}
