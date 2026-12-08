/**
 * Cross-platform physical uplink & system VPN/TUN detector for Xratu Desktop.
 *
 * Allows Xratu's built-in Mihomo sidecar to coexist seamlessly alongside any
 * system VPN/TUN client (Clash Verge, Mihomo/Clash Meta, Hiddify, Sing-Box,
 * v2rayN, Nekoray, FlClash, OpenVPN, WireGuard, Cloudflare WARP, etc.) on
 * Linux, macOS, and Windows without requiring root privileges or asking the
 * user to disable their OS VPN.
 *
 * How it works:
 *  - Detects active VPN/TUN interfaces (including Fake-IP 198.18.0.0/15 tunnels).
 *  - Resolves the real physical default-route interface (e.g. `enp3s0`, `wlan0`,
 *    `en0`, `Ethernet`, `Wi-Fi`) from the OS routing table / network interfaces.
 *  - Filters OS DNS servers to exclude loopback & Fake-IP (`198.18.0.0/15`)
 *    resolvers so Mihomo's outbound sockets & DNS queries bind directly to the
 *    physical NIC and bypass the OS VPN TUN cleanly.
 */

import { execFile } from 'node:child_process';
import * as dns from 'node:dns';
import * as net from 'node:net';
import * as os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface PhysicalUplinkInfo {
    /** Detected physical default-route interface name (suitable for Mihomo `interface-name`), or null. */
    interfaceName: string | null;
    /** Primary non-internal IPv4 address of `interfaceName`, or null. */
    ipv4: string | null;
    /** Active VPN/TUN interface names currently present on the host. */
    vpnTunnels: string[];
    /** True when at least one active VPN/TUN interface is detected on the host. */
    hasVpnTunnel: boolean;
    /** Non-loopback, non-Fake-IP IPv4 DNS servers from the OS suitable for direct physical-NIC resolution. */
    safeOsDnsServers: string[];
    /** Fast fingerprint of active IPv4 interfaces for lightweight change detection. */
    signature: string;
}

const VIRTUAL_OR_VPN_IFACE_RE = /^(?:lo\d*|loopback.*|meta|clash.*|mihomo.*|sing[-_]?tun.*|hiddify.*|nekoray.*|nekobox.*|flclash.*|v2ray.*|xray.*|wintun.*|tun\d*|tap\d*|tap-windows.*|utun\d*|wg\d*|wireguard.*|openvpn.*|tailscale\d*|ts\d*|zt[a-z0-9]*|warp.*|cloudflarewarp.*|nordlynx.*|proton.*|mullvad.*|expressvpn.*|surfshark.*|outline.*|amnezia.*|docker\d*|br-[a-f0-9]+|veth[a-f0-9]+|virbr\d*|vmnet\d*|vboxnet\d*|cni\d*|flannel.*|kube.*|podman.*|dummy\d*|sit\d*|ip6tnl\d*|gre\d*|bridge\d*|awdl\d*|llw\d*|ap\d*|anpi\d*|gif\d*|stf\d*|p2p\d*|vethernet.*|wsl.*|hyper-v.*)$/i;

const ACTIVE_VPN_TUNNEL_NAME_RE = /^(?:meta|clash.*|mihomo.*|sing[-_]?tun.*|hiddify.*|nekoray.*|nekobox.*|flclash.*|v2ray.*|xray.*|wintun.*|tun\d*|tap\d*|tap-windows.*|utun\d*|wg\d*|wireguard.*|openvpn.*|warp.*|cloudflarewarp.*|nordlynx.*|proton.*|mullvad.*|expressvpn.*|surfshark.*|outline.*|amnezia.*)$/i;

const PREFERRED_PHYSICAL_RE = /^(?:en\d|eth\d|eno\d|enp\d|ens\d|wl\w|wlan\d|wlp\d|ethernet|wi-?fi|local area connection)/i;

export function isFakeIpAddress(ip: string): boolean {
    if (!net.isIPv4(ip)) return false;
    const [a, b] = ip.split('.').map(Number);
    return a === 198 && (b === 18 || b === 19);
}

export function isLoopbackOrLinkLocalIpv4(ip: string): boolean {
    if (!net.isIPv4(ip)) return true;
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224;
}

export function isCgnatIpv4(ip: string): boolean {
    if (!net.isIPv4(ip)) return false;
    const [a, b] = ip.split('.').map(Number);
    return a === 100 && b >= 64 && b <= 127;
}

export function isVirtualOrVpnInterfaceName(name: string): boolean {
    const clean = name.trim();
    if (!clean) return true;
    return VIRTUAL_OR_VPN_IFACE_RE.test(clean);
}

/**
 * Distinguish real active VPN/TUN interfaces from idle macOS `utun` stubs and
 * Docker/VM bridges.
 */
export function isLikelyVpnTunnelInterface(name: string, ipv4Addresses: readonly string[]): boolean {
    const clean = name.trim();
    if (!clean) return false;
    if (ipv4Addresses.some((ip) => isFakeIpAddress(ip))) {
        return true;
    }
    if (!ACTIVE_VPN_TUNNEL_NAME_RE.test(clean)) {
        return false;
    }
    // macOS creates idle `utun0`/`utun1`/`utun2` with only link-local IPv6 by default;
    // require a real non-loopback/non-link-local IPv4 address for generic `utun*`.
    if (/^utun\d*$/i.test(clean)) {
        return ipv4Addresses.some((ip) => !isLoopbackOrLinkLocalIpv4(ip));
    }
    return true;
}

/** Parse `ip -4 route show table main` default routes on Linux, ordered by metric ascending. */
export function parseLinuxMainDefaultRoutes(output: string): string[] {
    const found: Array<{ iface: string; metric: number; order: number }> = [];
    const lines = output.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!/^default\b/i.test(line)) continue;
        const devMatch = /\bdev\s+([^\s]+)/.exec(line);
        if (!devMatch?.[1]) continue;
        const metricMatch = /\bmetric\s+(\d+)/.exec(line);
        const metric = metricMatch ? Number(metricMatch[1]) : 0;
        found.push({ iface: devMatch[1], metric, order: i });
    }
    found.sort((a, b) => (a.metric - b.metric) || (a.order - b.order));
    return [...new Set(found.map((f) => f.iface))];
}

/** Parse `netstat -rn -f inet` default routes on macOS in table order. */
export function parseDarwinDefaultRoutes(output: string): string[] {
    const out: string[] = [];
    for (const raw of output.split(/\r?\n/)) {
        const line = raw.trim();
        if (!/^default\s+/i.test(line)) continue;
        const cols = line.split(/\s+/);
        // Columns: Destination Gateway Flags [Refs Use] Netif [Expire]
        // Netif is the first token matching an interface name after flags (usually col index 3 or last non-numeric col).
        const candidate = cols.slice(3).find((c) => /^[a-z][a-z0-9._-]*\d*$/i.test(c) && !/^\d+$/.test(c));
        if (candidate && !out.includes(candidate)) {
            out.push(candidate);
        }
    }
    return out;
}

/** Parse newline-separated adapter names returned by Windows PowerShell default-route query. */
export function parseWindowsDefaultRoutes(output: string): string[] {
    const out: string[] = [];
    for (const raw of output.split(/\r?\n/)) {
        const clean = raw.trim();
        if (clean && !out.includes(clean)) {
            out.push(clean);
        }
    }
    return out;
}

/** Filter OS DNS server list to IPv4 addresses that are NOT loopback, link-local, or Fake-IP (198.18.0.0/15). */
export function filterSafeOsDnsServers(servers: readonly string[]): string[] {
    const out: string[] = [];
    for (const raw of servers) {
        const clean = raw.trim().replace(/^\[|\]$/g, '');
        if (!net.isIPv4(clean)) continue;
        if (isLoopbackOrLinkLocalIpv4(clean)) continue;
        if (isFakeIpAddress(clean)) continue;
        if (!out.includes(clean)) out.push(clean);
    }
    return out.slice(0, 4);
}

/** Fast in-process fingerprint of active non-internal IPv4 network interfaces (zero subprocess cost). */
export function computeInterfaceSnapshotSignature(
    ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string {
    const parts: string[] = [];
    for (const name of Object.keys(ifaces).sort()) {
        const addrs = (ifaces[name] ?? [])
            .filter((info) => !info.internal && (info.family === 'IPv4' || (info.family as unknown) === 4))
            .map((info) => info.address)
            .sort();
        if (addrs.length > 0) {
            parts.push(`${name}=${addrs.join(',')}`);
        }
    }
    return parts.join(';');
}

/**
 * Pure selector combining `os.networkInterfaces()` and OS default-route order
 * to identify both active VPN tunnels and the best real physical uplink NIC.
 */
export function pickPhysicalUplinkFromInterfaces(
    ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
    routeOrder: readonly string[] = [],
    osDnsServers: readonly string[] = [],
): PhysicalUplinkInfo {
    const vpnTunnels: string[] = [];
    const physicalCandidates = new Map<string, string>();

    for (const [name, list] of Object.entries(ifaces)) {
        if (!list || list.length === 0) continue;
        const ipv4s = list
            .filter((info) => !info.internal && (info.family === 'IPv4' || (info.family as unknown) === 4))
            .map((info) => info.address);

        if (isLikelyVpnTunnelInterface(name, ipv4s)) {
            vpnTunnels.push(name);
            continue;
        }
        if (isVirtualOrVpnInterfaceName(name)) {
            continue;
        }
        const usableIpv4 = ipv4s.find((ip) => !isLoopbackOrLinkLocalIpv4(ip) && !isFakeIpAddress(ip));
        if (usableIpv4) {
            physicalCandidates.set(name, usableIpv4);
        }
    }

    let pickedName: string | null = null;
    for (const iface of routeOrder) {
        if (physicalCandidates.has(iface)) {
            pickedName = iface;
            break;
        }
    }

    if (!pickedName && physicalCandidates.size > 0) {
        const ranked = [...physicalCandidates.entries()].sort(([nameA, ipA], [nameB, ipB]) => {
            const score = (name: string, ip: string): number => {
                let s = 0;
                if (!PREFERRED_PHYSICAL_RE.test(name)) s += 10;
                if (isCgnatIpv4(ip)) s += 5;
                return s;
            };
            return score(nameA, ipA) - score(nameB, ipB);
        });
        pickedName = ranked[0][0];
    }

    return {
        interfaceName: pickedName,
        ipv4: pickedName ? (physicalCandidates.get(pickedName) ?? null) : null,
        vpnTunnels: vpnTunnels.sort(),
        hasVpnTunnel: vpnTunnels.length > 0,
        safeOsDnsServers: filterSafeOsDnsServers(osDnsServers),
        signature: computeInterfaceSnapshotSignature(ifaces),
    };
}

async function queryOsDefaultRouteInterfaces(): Promise<string[]> {
    try {
        if (process.platform === 'linux') {
            const { stdout } = await execFileAsync('ip', ['-4', 'route', 'show', 'table', 'main'], {
                timeout: 1_500,
                windowsHide: true,
                encoding: 'utf8',
            });
            return parseLinuxMainDefaultRoutes(stdout);
        }
        if (process.platform === 'darwin') {
            const { stdout } = await execFileAsync('netstat', ['-rn', '-f', 'inet'], {
                timeout: 1_500,
                windowsHide: true,
                encoding: 'utf8',
            });
            return parseDarwinDefaultRoutes(stdout);
        }
        if (process.platform === 'win32') {
            const script = [
                "$routes = Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue;",
                '$ranked = $routes | Sort-Object { $_.RouteMetric + ((Get-NetIPInterface -InterfaceIndex $_.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue).InterfaceMetric) };',
                'foreach ($r in $ranked) { $a = Get-NetAdapter -InterfaceIndex $r.InterfaceIndex -ErrorAction SilentlyContinue; if ($a -and $a.Status -eq "Up") { $a.Name } }',
            ].join(' ');
            const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
                timeout: 2_500,
                windowsHide: true,
                encoding: 'utf8',
            });
            return parseWindowsDefaultRoutes(stdout);
        }
    } catch {
        // Fallback cleanly to os.networkInterfaces() heuristics.
    }
    return [];
}

/** Detect the host's physical uplink interface and any active system VPN/TUN tunnels. */
export async function detectPhysicalUplink(): Promise<PhysicalUplinkInfo> {
    const [routeOrder, ifaces] = await Promise.all([
        queryOsDefaultRouteInterfaces(),
        Promise.resolve(os.networkInterfaces()),
    ]);
    let osDns: string[] = [];
    try {
        osDns = dns.getServers();
    } catch {
        osDns = [];
    }
    return pickPhysicalUplinkFromInterfaces(ifaces, routeOrder, osDns);
}
