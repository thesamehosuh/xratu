/**
 * Pure, injection-proof Mihomo YAML generator for Xratu Desktop.
 *
 * Architecture:
 *  - One managed Mihomo instance strictly bound to 127.0.0.1 on ephemeral ports.
 *  - `xratu-mux` authenticated `mixed` listener (`IN-USER` multiplexing without
 *    `skip-auth-prefixes`) allows concurrent per-thread, per-download, per-probe,
 *    and SSRF-guarded web-tool routing with ZERO config reloads.
 *  - Dedicated loopback `mixed` listeners for `xratu-browser` (`XRATU-BROWSER`)
 *    and `xratu-terminal` (`XRATU-TERMINAL`) avoid Chromium proxy-auth quirks
 *    and avoid exposing proxy passwords inside shell `$HTTP_PROXY` output.
 *  - Disables GeoIP/GeoSite auto-download (`geo-auto-update: false`) so startup
 *    never hangs in Iran; uses clean inline `.ir` & Iranian AI gateway/MCP rules.
 */

import * as net from 'node:net';
import type { NormalizedProxyNode } from './subscriptionParser';

export type FragmentMode = 'off' | 'balanced' | 'aggressive';

export interface MihomoConfigOptions {
    controllerPort: number;
    controllerSecret: string;
    muxPort: number;
    muxPassword: string;
    browserPort: number;
    terminalPort: number;
    nodes: readonly NormalizedProxyNode[];
    disabledNodeIds?: ReadonlySet<string>;
    iranDirectBypass: boolean;
    fragmentMode: FragmentMode;
    extraBypassDomains?: readonly string[];
    /**
     * Optional physical uplink interface name (e.g. `enp3s0`, `en0`, `Wi-Fi`)
     * used to bind Mihomo outbounds & DNS directly to the physical NIC so Xratu
     * coexists cleanly alongside an active OS VPN/TUN (Clash Verge, Hiddify, etc.).
     */
    interfaceName?: string | null;
    /**
     * When true (typically paired with `interfaceName` while an OS VPN TUN is active),
     * omits `system` from DNS nameservers so OS Fake-IP (`198.18.0.0/15`) resolvers
     * never poison Mihomo's DNS cache.
     */
    bypassSystemDns?: boolean;
    /** Optional safe non-loopback, non-Fake-IP OS DNS servers (IPv4) to include. */
    extraNameservers?: readonly string[];
}

export const IRANIAN_DIRECT_DOMAINS: readonly string[] = [
    'ir',
    'kayaai.ir',
    'avalai.ir',
    'gapgpt.app',
    'metisai.ir',
    'liara.ir',
    'arvancloud.ir',
    'navaan.ai',
    'divar.ir',
    'torob.com',
    'digikala.com',
    'zarinpal.com',
    'runflare.com',
    'parspack.com',
    'snapp.ir',
    'bale.ai',
    'eitaa.com',
    'rubika.ir',
];

const PRIVATE_CIDRS: readonly string[] = [
    '127.0.0.0/8',
    '10.0.0.0/8',
    '100.64.0.0/10',
    '169.254.0.0/16',
    '172.16.0.0/12',
    '192.168.0.0/16',
    'fc00::/7',
    'fe80::/10',
];

function yamlString(value: string): string {
    return JSON.stringify(value);
}

function serializeYamlValue(value: unknown, indent: number): string {
    const pad = ' '.repeat(indent);
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'boolean' || typeof value === 'number') return String(value);
    if (typeof value === 'string') return yamlString(value);
    if (Array.isArray(value)) {
        if (value.length === 0) return '[]';
        if (value.every((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
            return `[${value.map((v) => serializeYamlValue(v, 0)).join(', ')}]`;
        }
        return '\n' + value.map((item) => `${pad}- ${serializeYamlValue(item, indent + 2).trimStart()}`).join('\n');
    }
    if (typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
        if (entries.length === 0) return '{}';
        return '\n' + entries.map(([k, v]) => {
            const safeKey = /^[a-zA-Z0-9_-]+$/.test(k) ? k : yamlString(k);
            const serialized = serializeYamlValue(v, indent + 2);
            return serialized.startsWith('\n')
                ? `${pad}${safeKey}:${serialized}`
                : `${pad}${safeKey}: ${serialized}`;
        }).join('\n');
    }
    return yamlString(String(value));
}

function withFragmentTuning(mihomo: Record<string, unknown>, mode: FragmentMode): Record<string, unknown> {
    if (mode === 'off') return mihomo;
    // TLS Hello fragmentation applies to TLS-carrying TCP/WS/gRPC transports (not Hysteria2/TUIC QUIC).
    const type = String(mihomo.type ?? '');
    if (type !== 'vless' && type !== 'vmess' && type !== 'trojan') return mihomo;
    if (mihomo['reality-opts']) return mihomo; // REALITY manages its own TLS handshake
    return {
        ...mihomo,
        'tls-fragment': mode === 'aggressive'
            ? { length: '10-30', interval: '10-25' }
            : { length: '40-80', interval: '10-20' },
    };
}

/** Build the `IN-USER` username for a specific node ID. */
export function muxUserForNode(nodeId: string): string {
    return `n-${nodeId}`;
}

/** Build an authenticated `http://user:pass@127.0.0.1:<muxPort>` proxy URL for `xratu-mux`. */
export function buildMuxProxyUrl(muxPort: number, username: string, password: string): string {
    return `http://${encodeURIComponent(username)}:${encodeURIComponent(password)}@127.0.0.1:${muxPort}`;
}

/** Generate the complete Mihomo YAML configuration string. */
export function generateMihomoConfig(opts: MihomoConfigOptions): string {
    const disabled = opts.disabledNodeIds ?? new Set<string>();
    const activeNodes = opts.nodes.filter((n) => !disabled.has(n.id));
    const allNodeIds = activeNodes.map((n) => n.id);
    const hasNodes = allNodeIds.length > 0;

    // Users on the multiplexed listener (NO skip-auth-prefixes so IN-USER always matches!)
    const muxUsers: Array<{ username: string; password: string }> = [
        { username: 'auto', password: opts.muxPassword },
        { username: 'direct', password: opts.muxPassword },
        { username: 'default', password: opts.muxPassword },
        { username: 'fastest', password: opts.muxPassword },
        { username: 'opencode', password: opts.muxPassword },
        { username: 'web', password: opts.muxPassword },
        ...opts.nodes.map((n) => ({ username: muxUserForNode(n.id), password: opts.muxPassword })),
    ];

    const bindInterface = (opts.interfaceName ?? '').trim();
    const skipSystemDns = opts.bypassSystemDns === true || Boolean(bindInterface);
    const safeExtraDns = (opts.extraNameservers ?? [])
        .map((s) => s.trim())
        .filter((s) => net.isIPv4(s) && !s.startsWith('127.') && !s.startsWith('198.18.') && !s.startsWith('198.19.'));

    const dedupeDns = (list: string[]): string[] => [...new Set(list)];
    // Avoid slow/hijacking anti-sanction DNS proxies (e.g. Shecan) in general DNS -
    // they intercept foreign domains and degrade latency. Prefer OS/ISP resolvers plus
    // fast direct IP resolvers matching Clash Verge's low-latency behavior.
    const proxyServerNameservers = dedupeDns([
        ...(!skipSystemDns ? ['system'] : []),
        ...safeExtraDns,
        '1.1.1.1',
        '8.8.8.8',
        '223.5.5.5',
    ]);
    const defaultNameservers = dedupeDns([
        ...safeExtraDns,
        '1.1.1.1',
        '8.8.8.8',
        '223.5.5.5',
    ]);
    const mainNameservers = dedupeDns([
        ...(!skipSystemDns ? ['system'] : []),
        ...safeExtraDns,
        '1.1.1.1',
        '8.8.8.8',
        '1.0.0.1',
    ]);
    const irPolicyDns = `[${dedupeDns([...(!skipSystemDns ? ['system'] : []), ...safeExtraDns, '1.1.1.1', '8.8.8.8']).join(', ')}]`;

    const lines: string[] = [
        '# Generated by Xratu Desktop (managed built-in proxy engine)',
        'allow-lan: false',
        'bind-address: "127.0.0.1"',
        'mode: rule',
        'log-level: warning',
        'ipv6: false',
        'tcp-concurrent: true',
        'unified-delay: true',
        'global-client-fingerprint: chrome',
        'keep-alive-idle: 15',
        'keep-alive-interval: 15',
        'geo-auto-update: false',
        'find-process-mode: off',
        ...(bindInterface ? [`interface-name: ${yamlString(bindInterface)}`] : []),
        `external-controller: ${yamlString(`127.0.0.1:${opts.controllerPort}`)}`,
        `secret: ${yamlString(opts.controllerSecret)}`,
        'profile:',
        '  store-selected: false',
        '',
        'dns:',
        '  enable: true',
        '  ipv6: false',
        '  cache-algorithm: arc',
        '  enhanced-mode: redir-host',
        '  proxy-server-nameserver:',
        ...proxyServerNameservers.map((ns) => `    - ${ns}`),
        '  default-nameserver:',
        ...defaultNameservers.map((ns) => `    - ${ns}`),
        '  nameserver:',
        ...mainNameservers.map((ns) => `    - ${ns}`),
        '  fallback:',
        '    - https://1.1.1.1/dns-query',
        '    - https://8.8.8.8/dns-query',
        '  fallback-filter:',
        '    geoip: false',
        '    ipcidr:',
        '      - 198.18.0.0/15',
        '      - 240.0.0.0/4',
        '  nameserver-policy:',
        `    "+.ir": ${irPolicyDns}`,
        `    "kayaai.ir": ${irPolicyDns}`,
        `    "+.avalai.ir": ${irPolicyDns}`,
        `    "+.gapgpt.app": ${irPolicyDns}`,
        `    "+.metisai.ir": ${irPolicyDns}`,
        `    "+.liara.ir": ${irPolicyDns}`,
        `    "+.arvancloud.ir": ${irPolicyDns}`,
        '',
        'listeners:',
        '  - name: "xratu-mux"',
        '    type: mixed',
        `    port: ${opts.muxPort}`,
        '    listen: "127.0.0.1"',
        '    udp: true',
        '    users:',
        ...muxUsers.map((u) => `      - username: ${yamlString(u.username)}\n        password: ${yamlString(u.password)}`),
        '  - name: "xratu-browser"',
        '    type: mixed',
        `    port: ${opts.browserPort}`,
        '    listen: "127.0.0.1"',
        '    udp: true',
        '  - name: "xratu-terminal"',
        '    type: mixed',
        `    port: ${opts.terminalPort}`,
        '    listen: "127.0.0.1"',
        '    udp: true',
        '',
    ];

    // Outbound proxies (all parsed nodes, even disabled ones so explicit pin still works if requested)
    if (opts.nodes.length > 0) {
        lines.push('proxies:');
        for (const node of opts.nodes) {
            const tuned = withFragmentTuning({ ...node.mihomo, name: node.id }, opts.fragmentMode);
            const entries = Object.entries(tuned);
            entries.forEach(([k, v], idx) => {
                const safeKey = /^[a-zA-Z0-9_-]+$/.test(k) ? k : yamlString(k);
                const serialized = serializeYamlValue(v, 6);
                const prefix = idx === 0 ? '  - ' : '    ';
                lines.push(
                    serialized.startsWith('\n')
                        ? `${prefix}${safeKey}:${serialized}`
                        : `${prefix}${safeKey}: ${serialized}`,
                );
            });
        }
        lines.push('');
    } else {
        lines.push('proxies: []', '');
    }

    // Proxy groups
    const selectListWithFastest = hasNodes ? ['XRATU-FASTEST', ...allNodeIds, 'DIRECT'] : ['DIRECT'];
    const selectListDirectFirst = hasNodes ? ['DIRECT', 'XRATU-DEFAULT', 'XRATU-FASTEST', 'XRATU-OPENCODE', ...allNodeIds] : ['DIRECT'];
    const selectListBrowser = hasNodes ? ['XRATU-DEFAULT', 'DIRECT', 'XRATU-FASTEST', 'XRATU-OPENCODE', ...allNodeIds] : ['DIRECT'];
    const selectListOpenCode = hasNodes ? [...allNodeIds, 'DIRECT'] : ['DIRECT'];

    lines.push('proxy-groups:');
    if (hasNodes) {
        lines.push(
            '  - name: "XRATU-FASTEST"',
            '    type: url-test',
            '    url: "https://cp.cloudflare.com/generate_204"',
            '    interval: 180',
            '    timeout: 3000',
            '    tolerance: 50',
            '    lazy: false',
            '    proxies:',
            ...allNodeIds.map((id) => `      - ${yamlString(id)}`),
        );
    }
    lines.push(
        '  - name: "XRATU-DEFAULT"',
        '    type: select',
        '    proxies:',
        ...selectListWithFastest.map((id) => `      - ${yamlString(id)}`),
        '  - name: "XRATU-OPENCODE"',
        '    type: select',
        '    proxies:',
        ...selectListOpenCode.map((id) => `      - ${yamlString(id)}`),
        '  - name: "XRATU-BROWSER"',
        '    type: select',
        '    proxies:',
        ...selectListBrowser.map((id) => `      - ${yamlString(id)}`),
        '  - name: "XRATU-TERMINAL"',
        '    type: select',
        '    proxies:',
        ...selectListDirectFirst.map((id) => `      - ${yamlString(id)}`),
        '',
    );

    // Routing rules (evaluated top to bottom)
    lines.push('rules:');
    // 1. Explicit direct & dedicated slot users
    lines.push('  - IN-USER,direct,DIRECT');
    lines.push('  - IN-USER,opencode,XRATU-OPENCODE');
    lines.push(hasNodes ? '  - IN-USER,fastest,XRATU-FASTEST' : '  - IN-USER,fastest,DIRECT');
    lines.push('  - IN-USER,default,XRATU-DEFAULT');

    // 2. Hard SSRF guard for untrusted agent web tools (`web` user): block all private/loopback/metadata IPs
    for (const cidr of PRIVATE_CIDRS) {
        lines.push(`  - AND,((IN-USER,web),(IP-CIDR,${cidr},no-resolve)),REJECT`);
    }
    lines.push('  - AND,((IN-USER,web),(DOMAIN-SUFFIX,local)),REJECT');
    lines.push('  - AND,((IN-USER,web),(DOMAIN-SUFFIX,localhost)),REJECT');
    lines.push('  - AND,((IN-USER,web),(DOMAIN-SUFFIX,internal)),REJECT');

    // 3. Explicit per-node direct routing (`n-<nodeId>` -> `<nodeId>`)
    for (const node of opts.nodes) {
        lines.push(`  - IN-USER,${muxUserForNode(node.id)},${node.id}`);
    }

    // 4. Local/LAN always DIRECT (for non-web traffic)
    for (const cidr of PRIVATE_CIDRS) {
        lines.push(`  - IP-CIDR,${cidr},DIRECT,no-resolve`);
    }
    lines.push('  - DOMAIN-SUFFIX,localhost,DIRECT');
    lines.push('  - DOMAIN-SUFFIX,local,DIRECT');

    // 5. Iran-first auto-direct bypass (`.ir` + Iranian AI gateways + Iranian MCPs)
    if (opts.iranDirectBypass) {
        for (const domain of IRANIAN_DIRECT_DOMAINS) {
            lines.push(`  - DOMAIN-SUFFIX,${domain},DIRECT`);
        }
    }

    // 6. Extra user NO_PROXY domains
    for (const raw of opts.extraBypassDomains ?? []) {
        const clean = raw.trim().toLowerCase().replace(/^\*?\./, '');
        if (!clean || /[\s,/:]/.test(clean) || net.isIP(clean)) continue;
        lines.push(`  - DOMAIN-SUFFIX,${clean},DIRECT`);
    }

    // 7. Dedicated browser & terminal listeners (after local/Iran/NO_PROXY bypasses)
    lines.push('  - IN-NAME,xratu-browser,XRATU-BROWSER');
    lines.push('  - IN-NAME,xratu-terminal,XRATU-TERMINAL');

    // 8. Catch-all default
    lines.push('  - MATCH,XRATU-DEFAULT');
    lines.push('');

    return lines.join('\n');
}

/** Generate a tiny empty bootstrap YAML used only to start Mihomo cleanly before loading live config. */
export function generateBootstrapMihomoConfig(controllerPort: number, controllerSecret: string): string {
    return [
        'allow-lan: false',
        'bind-address: "127.0.0.1"',
        'mode: rule',
        'log-level: warning',
        'geo-auto-update: false',
        'find-process-mode: off',
        `external-controller: ${yamlString(`127.0.0.1:${controllerPort}`)}`,
        `secret: ${yamlString(controllerSecret)}`,
        'proxies: []',
        'rules:',
        '  - MATCH,DIRECT',
        '',
    ].join('\n');
}
