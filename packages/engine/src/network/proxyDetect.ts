/**
 * Local proxy-service detection on loopback.
 * Ported from Xratu extension `src/proxyDetect.ts`.
 */
import * as net from 'node:net';

export type ProxyProtocol = 'http' | 'socks5' | 'mixed';

export interface ProxyServicePort {
    service: string;
    port: number;
    protocol: ProxyProtocol;
    role: 'proxy' | 'controller';
}

export const PROXY_SERVICE_PORTS: readonly ProxyServicePort[] = [
    { service: 'mihomo / Clash Meta', port: 7890, protocol: 'mixed', role: 'proxy' },
    { service: 'mihomo / Clash Meta', port: 7891, protocol: 'socks5', role: 'proxy' },
    { service: 'mihomo / Clash Meta', port: 9090, protocol: 'http', role: 'controller' },
    { service: 'Clash Verge Rev', port: 7897, protocol: 'mixed', role: 'proxy' },
    { service: 'Clash Verge Rev', port: 7898, protocol: 'socks5', role: 'proxy' },
    { service: 'Clash Verge Rev', port: 7899, protocol: 'http', role: 'proxy' },
    { service: 'Clash Verge Rev', port: 9097, protocol: 'http', role: 'controller' },
    { service: 'Clash Nyanpasu', port: 17650, protocol: 'http', role: 'controller' },
    { service: 'v2rayN', port: 10808, protocol: 'mixed', role: 'proxy' },
    { service: 'v2rayN', port: 10809, protocol: 'mixed', role: 'proxy' },
    { service: 'v2rayA', port: 20171, protocol: 'http', role: 'proxy' },
    { service: 'v2rayA', port: 20170, protocol: 'socks5', role: 'proxy' },
    { service: 'NekoRay / NekoBox', port: 2080, protocol: 'mixed', role: 'proxy' },
    { service: 'Hiddify', port: 12334, protocol: 'mixed', role: 'proxy' },
    { service: 'MahsaNG', port: 10810, protocol: 'http', role: 'proxy' },
    { service: 'MahsaNG', port: 10809, protocol: 'socks5', role: 'proxy' },
    { service: 'Shadowsocks / ssh -D', port: 1080, protocol: 'mixed', role: 'proxy' },
    { service: 'Surge', port: 6152, protocol: 'http', role: 'proxy' },
    { service: 'Surge', port: 6153, protocol: 'socks5', role: 'proxy' },
    { service: 'Tor', port: 9050, protocol: 'socks5', role: 'proxy' },
    { service: 'Tor Browser', port: 9150, protocol: 'socks5', role: 'proxy' },
];

export interface DetectedProxyPort {
    port: number;
    protocol: ProxyProtocol;
    url: string;
    usable: boolean;
}

export interface DetectedProxyGroup {
    service: string;
    url: string | null;
    ports: DetectedProxyPort[];
}

export function isSocks5Reply(bytes: Uint8Array): boolean {
    return bytes.length >= 2 && bytes[0] === 0x05;
}

export function isHttpProxyConnectReply(statusLine: string): boolean {
    return /^HTTP\/\d\.\d\s+\d{3}/i.test(statusLine.trim());
}

export type ControllerFingerprint = 'clash' | 'mihomo' | 'clash-family';

export interface ControllerHit {
    port: number;
    fingerprint: ControllerFingerprint;
}

export function parseControllerFingerprint(status: number, body: string): ControllerFingerprint | null {
    if (status === 401) return 'clash-family';
    let parsed: Record<string, unknown> | null = null;
    try {
        const value = JSON.parse(body);
        if (value && typeof value === 'object') parsed = value as Record<string, unknown>;
    } catch {
        return null;
    }
    if (!parsed) return null;
    const hello = typeof parsed.hello === 'string' ? parsed.hello.toLowerCase() : '';
    if (hello === 'mihomo') return 'mihomo';
    if (hello === 'clash') return 'clash';
    if (parsed.meta === true) return 'mihomo';
    if (typeof parsed.version === 'string') return 'clash';
    return null;
}

const GENERIC_LABELS = new Set(['HTTP proxy', 'SOCKS5 proxy']);

function controllerName(controller: ControllerHit): string {
    if (controller.port === 9097) return 'Clash Verge Rev';
    if (controller.port === 17650) return 'Clash Nyanpasu';
    return controller.fingerprint === 'mihomo' ? 'mihomo (Clash Meta)' : 'Clash';
}

export function serviceLabelFor(
    port: number,
    protocol: ProxyProtocol,
    controller?: ControllerHit | null,
): string {
    const cataloged = PROXY_SERVICE_PORTS.find((p) => p.port === port && p.role === 'proxy');
    if (cataloged) {
        if (controller && (cataloged.service.startsWith('mihomo') || cataloged.service === 'Clash')) {
            return controllerName(controller);
        }
        return cataloged.service;
    }
    if (controller) return controllerName(controller);
    return protocol === 'socks5' ? 'SOCKS5 proxy' : 'HTTP proxy';
}

function groupKeyFor(port: number, label: string): string {
    return GENERIC_LABELS.has(label) ? `port:${port}` : `svc:${label}`;
}

export function groupDetectedPorts(
    entries: Array<{ port: number; protocol: ProxyProtocol; url: string; usable: boolean }>,
    controller?: ControllerHit | null,
): DetectedProxyGroup[] {
    const byPort = new Map<number, DetectedProxyPort>();
    for (const entry of entries) {
        if (!byPort.has(entry.port)) byPort.set(entry.port, { ...entry });
    }
    const groups = new Map<string, DetectedProxyGroup>();
    for (const entry of byPort.values()) {
        const label = serviceLabelFor(entry.port, entry.protocol, controller);
        const key = groupKeyFor(entry.port, label);
        const group = groups.get(key) ?? { service: label, url: null, ports: [] };
        group.ports.push(entry);
        groups.set(key, group);
    }
    for (const group of groups.values()) {
        group.ports.sort((a, b) => a.port - b.port);
        const primary = group.ports.find((p) => p.usable && p.protocol !== 'socks5')
            ?? group.ports.find((p) => p.usable);
        group.url = primary ? primary.url : null;
    }
    return [...groups.values()].sort((a, b) =>
        (a.url ? 0 : 1) - (b.url ? 0 : 1) || (a.ports[0]?.port ?? 0) - (b.ports[0]?.port ?? 0));
}

const PROBE_TIMEOUT_MS = 400;

function connect(host: string, port: number): Promise<net.Socket | null> {
    return new Promise((resolve) => {
        const socket = net.connect({ host, port });
        let settled = false;
        const finish = (value: net.Socket | null) => {
            if (settled) return;
            settled = true;
            socket.removeAllListeners();
            if (!value) socket.destroy();
            resolve(value);
        };
        socket.setTimeout(PROBE_TIMEOUT_MS, () => finish(null));
        socket.once('connect', () => finish(socket));
        socket.once('error', () => finish(null));
    });
}

function readOnce(socket: net.Socket, maxBytes: number, timeoutMs = PROBE_TIMEOUT_MS): Promise<Buffer> {
    return new Promise((resolve) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            socket.removeAllListeners('data');
            socket.removeAllListeners('end');
            socket.removeAllListeners('timeout');
            socket.removeAllListeners('error');
            resolve(Buffer.concat(chunks));
        };
        socket.setTimeout(timeoutMs, finish);
        socket.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            total += chunk.length;
            if (total >= maxBytes) finish();
        });
        socket.once('end', finish);
        socket.once('error', finish);
    });
}

export async function sniffProxyProtocol(host: string, port: number): Promise<ProxyProtocol | 'closed'> {
    const socks = await connect(host, port);
    if (!socks) return 'closed';
    let socksOk = false;
    try {
        socks.write(Buffer.from([0x05, 0x01, 0x00]));
        const reply = await readOnce(socks, 2);
        socksOk = isSocks5Reply(reply);
    } finally {
        socks.destroy();
    }

    const http = await connect(host, port);
    if (!http) return socksOk ? 'socks5' : 'closed';
    let httpOk = false;
    try {
        http.write('CONNECT detect.invalid:443 HTTP/1.1\r\nHost: detect.invalid:443\r\n\r\n');
        const reply = await readOnce(http, 128);
        httpOk = isHttpProxyConnectReply(reply.toString('latin1').split('\r\n')[0] ?? '');
    } finally {
        http.destroy();
    }

    if (socksOk && httpOk) return 'mixed';
    if (httpOk) return 'http';
    if (socksOk) return 'socks5';
    return 'closed';
}

function formatHost(host: string): string {
    return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export async function probeController(host: string, port: number): Promise<ControllerFingerprint | null> {
    for (const endpoint of ['/', '/version']) {
        try {
            const response = await fetch(`http://${formatHost(host)}:${port}${endpoint}`, {
                signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
                headers: { Accept: 'application/json' },
            });
            const body = await response.text().catch(() => '');
            const hit = parseControllerFingerprint(response.status, body);
            if (hit) return hit;
        } catch {
            // closed / timed out - try the next path
        }
    }
    return null;
}

export async function detectLocalProxies(): Promise<DetectedProxyGroup[]> {
    const hosts = ['127.0.0.1', '::1'];
    const proxyPorts = [...new Set(PROXY_SERVICE_PORTS.filter((p) => p.role === 'proxy').map((p) => p.port))];
    const controllerPorts = [...new Set(PROXY_SERVICE_PORTS.filter((p) => p.role === 'controller').map((p) => p.port))];

    const sniffed = await Promise.all(hosts.flatMap((host) =>
        proxyPorts.map(async (port) => ({ host, port, protocol: await sniffProxyProtocol(host, port) }))));
    const controllers = await Promise.all(hosts.flatMap((host) =>
        controllerPorts.map(async (port) => ({ host, port, fingerprint: await probeController(host, port) }))));
    const hit = controllers.find((c) => c.fingerprint);
    const controller: ControllerHit | null = hit ? { port: hit.port, fingerprint: hit.fingerprint! } : null;

    const byPort = new Map<number, DetectedProxyPort>();
    for (const sniff of sniffed) {
        if (sniff.protocol === 'closed' || byPort.has(sniff.port)) continue;
        const usable = sniff.protocol !== 'socks5';
        byPort.set(sniff.port, {
            port: sniff.port,
            protocol: sniff.protocol,
            url: usable ? `http://${formatHost(sniff.host)}:${sniff.port}` : `socks5://${formatHost(sniff.host)}:${sniff.port}`,
            usable,
        });
    }
    return groupDetectedPorts([...byPort.values()], controller);
}

export function probeProxyReachable(proxyUrl: string): Promise<{ endpoint: string; reason: string } | null> {
    return new Promise((resolve) => {
        let host = '127.0.0.1';
        let port = 80;
        try {
            const parsed = new URL(proxyUrl);
            host = parsed.hostname.replace(/^\[|\]$/g, '');
            port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
        } catch {
            resolve({ endpoint: 'invalid URL', reason: 'invalid URL' });
            return;
        }
        const endpoint = `${formatHost(host)}:${port}`;
        const socket = net.connect({ host, port });
        let settled = false;
        const finish = (value: { endpoint: string; reason: string } | null) => {
            if (settled) return;
            settled = true;
            socket.removeAllListeners();
            socket.destroy();
            resolve(value);
        };
        socket.setTimeout(3000, () => finish({ endpoint, reason: 'timed out after 3s' }));
        socket.once('connect', () => finish(null));
        socket.once('error', (err: NodeJS.ErrnoException) => finish({
            endpoint,
            reason: String(err?.code ?? err?.message ?? 'connection failed'),
        }));
    });
}
