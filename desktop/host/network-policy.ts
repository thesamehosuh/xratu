import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ProxyAgent } from 'undici';
import { isLikelyLocalUrl } from '../../packages/engine/src/endpointGuard';
import { setOfflineMode } from '../../packages/engine/src/networkPolicy';
import { IRANIAN_DIRECT_DOMAINS, muxUserForNode } from '../../packages/engine/src/network/mihomoConfig';
import { proxyFetch } from '../../packages/engine/src/proxyFetch';
import {
    hostFromUrl,
    hostMatchesNoProxy,
    isHttpProxy,
    mergeNoProxyWithLoopback,
    parseGsettingsProxy,
    parseScutilProxy,
    parseWindowsProxyServer,
    pickNoProxy,
    redactProxyUrl,
    resolveProxyUrl,
    shouldBypassProxy,
} from '../../packages/engine/src/network/proxy';
import { detectLocalProxies, probeProxyReachable } from '../../packages/engine/src/network/proxyDetect';
import { planProxyTest, summarizeProxyTest, type ProxyTestOutcome } from '../../packages/engine/src/network/proxyTest';
import { isIranianProvider } from '../../packages/engine/src/providerIdentity';
import {
    applyProxyModeRouteFallback,
    defaultNetworkConfig,
    normalizeBuiltinProxyConfig,
    resolveClaudeSafeProxyRoute,
    type NetworkConfig,
    type NetworkStatus,
    type ProxyProviderScope,
    type ProxyRouteSpec,
    type ProxySubsystem,
    type ResolvedBuiltinProxyConfig,
} from '../shared/network';
import type { Reply } from '../shared/contracts';
import type { MihomoManager } from './mihomo-manager';

const execFileAsync = promisify(execFile);

let currentConfig: NetworkConfig = { ...defaultNetworkConfig };
let cachedSystemProxy: { value: string | null; checkedAt: number } | undefined;
let mihomoManager: MihomoManager | null = null;
const proxyAgents = new Map<string, ProxyAgent>();
const MAX_CACHED_PROXY_AGENTS = 48;
const SYSTEM_PROXY_TTL_MS = 15_000;

const PROXY_ENV_KEYS = [
    'HTTP_PROXY', 'http_proxy',
    'HTTPS_PROXY', 'https_proxy',
    'ALL_PROXY', 'all_proxy',
] as const;

export function setMihomoManager(manager: MihomoManager | null): void {
    mihomoManager = manager;
}

export function getMihomoManager(): MihomoManager | null {
    return mihomoManager;
}

async function readCommand(file: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync(file, args, {
        timeout: 1_000,
        windowsHide: true,
        encoding: 'utf8',
    });
    return stdout;
}

async function detectOsSystemProxy(): Promise<string | null> {
    try {
        if (process.platform === 'darwin') {
            return parseScutilProxy(await readCommand('scutil', ['--proxy']));
        }
        if (process.platform === 'win32') {
            const out = await readCommand('reg', [
                'query',
                'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
            ]);
            const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out);
            if (!enabled) return null;
            const server = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(out)?.[1]?.trim();
            return server ? parseWindowsProxyServer(server) : null;
        }
        if (process.platform === 'linux') {
            const mode = await readCommand('gsettings', ['get', 'org.gnome.system.proxy', 'mode']);
            if (mode.trim().replace(/^'|'$/g, '') !== 'manual') return null;
            const [httpsHost, httpsPort] = await Promise.all([
                readCommand('gsettings', ['get', 'org.gnome.system.proxy.https', 'host']).catch(() => ''),
                readCommand('gsettings', ['get', 'org.gnome.system.proxy.https', 'port']).catch(() => ''),
            ]);
            const https = parseGsettingsProxy(mode, httpsHost, httpsPort);
            if (https) return https;
            const [httpHost, httpPort] = await Promise.all([
                readCommand('gsettings', ['get', 'org.gnome.system.proxy.http', 'host']).catch(() => ''),
                readCommand('gsettings', ['get', 'org.gnome.system.proxy.http', 'port']).catch(() => ''),
            ]);
            return parseGsettingsProxy(mode, httpHost, httpPort);
        }
    } catch {
        // OS proxy command unavailable in headless/minimal environments.
    }
    return null;
}

export async function getSystemProxy(forceRefresh = false): Promise<string | null> {
    const now = Date.now();
    if (!forceRefresh && cachedSystemProxy && now - cachedSystemProxy.checkedAt < SYSTEM_PROXY_TTL_MS) {
        return cachedSystemProxy.value;
    }
    const value = await detectOsSystemProxy();
    cachedSystemProxy = { value, checkedAt: now };
    return value;
}

export function applyNetworkConfig(config?: NetworkConfig | null): void {
    currentConfig = config ? { ...config } : { ...defaultNetworkConfig };
    setOfflineMode(currentConfig.offline);
}

export function getActiveNetworkConfig(): NetworkConfig {
    return currentConfig;
}

export function isBuiltInProxyActive(): boolean {
    return !currentConfig.offline && currentConfig.proxyMode === 'builtin' && Boolean(mihomoManager?.isRunning());
}

export function effectiveNoProxy(): string {
    return pickNoProxy({
        explicit: currentConfig.noProxy,
        env: process.env,
    });
}

export function isIranianDirectTarget(targetUrl: string): boolean {
    if (!targetUrl) return false;
    if (isIranianProvider(targetUrl)) return true;
    const host = hostFromUrl(targetUrl);
    if (!host) return false;
    return hostMatchesNoProxy(host, [...IRANIAN_DIRECT_DOMAINS]);
}

function resolveExternalProxy(systemProxy: string | null) {
    if (currentConfig.proxyMode === 'builtin') {
        return { url: null as string | null, source: 'none' as const };
    }
    return resolveProxyUrl({
        mode: currentConfig.proxyMode,
        explicit: currentConfig.proxyUrl,
        env: process.env,
        systemProxy,
    });
}

export function redactProxyCredentials(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    if (!trimmed) return rawUrl;
    try {
        const parsed = new URL(trimmed);
        if (!parsed.username && !parsed.password) return rawUrl;
        return redactProxyUrl(trimmed);
    } catch {
        return trimmed.includes('@') ? redactProxyUrl(trimmed) : rawUrl;
    }
}

export function redactNetworkConfig(config: NetworkConfig): NetworkConfig {
    const rawUrl = config.proxyUrl?.trim();
    if (!rawUrl) return config;
    const redacted = redactProxyCredentials(config.proxyUrl);
    if (redacted === config.proxyUrl) return config;
    return { ...config, proxyUrl: redacted };
}

export async function getNetworkStatus(forceRefreshSystem = false): Promise<NetworkStatus> {
    const systemProxy = await getSystemProxy(forceRefreshSystem);
    const safeConfig = redactNetworkConfig(currentConfig);
    if (currentConfig.proxyMode === 'builtin') {
        const muxPort = mihomoManager?.isRunning() ? mihomoManager.getPorts().mux : null;
        return {
            config: safeConfig,
            resolvedUrl: muxPort ? `http://127.0.0.1:${muxPort}` : null,
            resolvedSource: muxPort ? 'builtin' : 'none',
            systemProxy: systemProxy ? redactProxyUrl(systemProxy) : null,
        };
    }
    const resolved = resolveExternalProxy(systemProxy);
    return {
        config: safeConfig,
        resolvedUrl: resolved.url ? redactProxyUrl(resolved.url) : null,
        resolvedSource: resolved.source,
        systemProxy: systemProxy ? redactProxyUrl(systemProxy) : null,
    };
}

export function resolveActiveProxyUrlSync(): string | null {
    if (currentConfig.offline) return null;
    if (currentConfig.proxyMode === 'builtin') {
        if (!mihomoManager?.isRunning()) return null;
        const builtin = normalizeBuiltinProxyConfig(currentConfig.builtin);
        const route = builtin.foreignThreadRoute;
        if (route === 'direct') return mihomoManager.isBypassingVpnTunnel() ? mihomoManager.getMuxProxyUrl('direct') : null;
        if (route === 'fastest') return mihomoManager.getMuxProxyUrl('fastest');
        if (route === 'opencode-smart') return mihomoManager.getMuxProxyUrl('opencode');
        if (route.startsWith('node:')) {
            const nodeId = route.slice(5);
            return mihomoManager.getMuxProxyUrl(mihomoManager.getNodeById(nodeId)?.enabled ? muxUserForNode(nodeId) : 'fastest');
        }
        return mihomoManager.getMuxProxyUrl('auto');
    }
    return resolveExternalProxy(cachedSystemProxy?.value ?? null).url;
}

export interface RouteResolutionOptions {
    onResolved?: (decision: ResolvedRouteDecision) => void;
    subsystem?: ProxySubsystem;
    providerScope?: ProxyProviderScope;
    isOpenCode?: boolean;
    isWebTool?: boolean;
}

export interface ResolvedRouteDecision {
    proxyUrl: string | null;
    effectiveRoute: 'proxy' | 'direct';
    effectiveNodeName?: string;
    usingBuiltIn: boolean;
    /** True only when Mihomo's `web` mux listener independently enforces remote private-IP REJECT rules. */
    enforcesRemoteSsrfGuard?: boolean;
}

export function resolveScopedThreadRoute(
    targetUrl: string,
    builtin: ResolvedBuiltinProxyConfig,
    opts?: { providerScope?: ProxyProviderScope; isOpenCode?: boolean },
): ProxyRouteSpec {
    if (opts?.providerScope === 'opencode-free' || opts?.isOpenCode === true) {
        return builtin.opencodeFreeThreadRoute;
    }
    const isIranian = opts?.providerScope === 'iranian'
        || (opts?.providerScope !== 'foreign' && Boolean(targetUrl) && isIranianDirectTarget(targetUrl));
    return isIranian ? builtin.iranianThreadRoute : builtin.foreignThreadRoute;
}

function requireThreadNode(nodeId: string): string {
    const url = mihomoManager?.isRunning() && mihomoManager.getNodeById(nodeId)?.enabled
        ? mihomoManager.getMuxProxyUrl(muxUserForNode(nodeId)) : null;
    if (!url) throw new Error('Selected proxy node is unavailable. Enable it or choose another route.');
    return url;
}

export function resolveProxyUrlForRoute(
    targetUrl: string,
    route: ProxyRouteSpec = 'auto',
    opts?: RouteResolutionOptions,
): ResolvedRouteDecision {
    if (currentConfig.offline) {
        return { proxyUrl: null, effectiveRoute: 'direct', usingBuiltIn: false };
    }

    const builtin = normalizeBuiltinProxyConfig(currentConfig.builtin);
    const subsystem = opts?.subsystem ?? 'threads';
    const resolvedSpec: ProxyRouteSpec = route === 'inherit'
        ? (subsystem === 'threads'
            ? resolveScopedThreadRoute(targetUrl, builtin, opts)
            : (builtin.subsystemDefaults[subsystem] ?? 'auto'))
        : route;
    // Built-in-only routes saved on a thread/subsystem must stop routing through
    // Mihomo once another proxy mode is active. Inherited built-in defaults keep
    // their existing meaning for external modes; with proxy mode off everything
    // resolves to Direct.
    const effectiveSpec = currentConfig.proxyMode === 'auto' || currentConfig.proxyMode === 'custom'
        ? (route === 'inherit' ? resolvedSpec : applyProxyModeRouteFallback(resolvedSpec, currentConfig.proxyMode))
        : applyProxyModeRouteFallback(resolvedSpec, currentConfig.proxyMode);

    if (targetUrl && isLikelyLocalUrl(targetUrl)) {
        return { proxyUrl: null, effectiveRoute: 'direct', effectiveNodeName: 'Direct', usingBuiltIn: false };
    }

    if (effectiveSpec === 'direct') {
        // When built-in Mihomo is isolating traffic onto the physical uplink NIC to bypass
        // an active OS VPN/TUN (e.g. Clash Verge / Hiddify), send non-local direct requests
        // through Mihomo's `direct` mux slot so they truly exit via the physical NIC instead
        // of getting hijacked by the OS VPN TUN or Fake-IP DNS!
        if (currentConfig.proxyMode === 'builtin' && mihomoManager?.isBypassingVpnTunnel()) {
            const directMux = mihomoManager.getMuxProxyUrl('direct');
            if (directMux) {
                return { proxyUrl: directMux, effectiveRoute: 'direct', effectiveNodeName: 'Direct', usingBuiltIn: true };
            }
        }
        return { proxyUrl: null, effectiveRoute: 'direct', effectiveNodeName: 'Direct', usingBuiltIn: false };
    }

    if (currentConfig.proxyMode === 'builtin' && subsystem === 'threads' && effectiveSpec.startsWith('node:')) {
        return {
            proxyUrl: requireThreadNode(effectiveSpec.slice(5)), effectiveRoute: 'proxy',
            effectiveNodeName: mihomoManager?.describeRoute(effectiveSpec), usingBuiltIn: true, enforcesRemoteSsrfGuard: false,
        };
    }

    // Built-in managed Mihomo multiplexing
    if (currentConfig.proxyMode === 'builtin') {
        if (!mihomoManager || !mihomoManager.isRunning()) {
            throw new Error('The selected built-in proxy route could not start');
        }
        const isAutoLike = effectiveSpec === 'auto' || effectiveSpec === 'opencode-smart';
        if (isAutoLike && targetUrl) {
            const bypass = shouldBypassProxy(targetUrl, effectiveNoProxy())
                || (builtin.iranDirectBypass && isIranianDirectTarget(targetUrl));
            if (bypass) {
                if (mihomoManager.isBypassingVpnTunnel()) {
                    const directMux = mihomoManager.getMuxProxyUrl('direct');
                    if (directMux) {
                        return { proxyUrl: directMux, effectiveRoute: 'direct', effectiveNodeName: 'Direct', usingBuiltIn: true };
                    }
                }
                return { proxyUrl: null, effectiveRoute: 'direct', effectiveNodeName: 'Direct', usingBuiltIn: true };
            }
        }

        let muxUser: string;
        if (opts?.isWebTool && !effectiveSpec.startsWith('node:')) {
            // `web` listener user enforces remote IP-CIDR REJECT guards against DNS rebinding/SSRF.
            muxUser = 'web';
        } else if (effectiveSpec.startsWith('node:')) {
            const nodeId = effectiveSpec.slice(5);
            muxUser = mihomoManager.getNodeById(nodeId)?.enabled
                ? muxUserForNode(nodeId)
                : (opts?.isWebTool ? 'web' : 'fastest');
        } else if (effectiveSpec === 'opencode-smart') {
            // OpenCode Smart slot is strictly for OpenCode free models; degrade cleanly for other targets.
            muxUser = opts?.isOpenCode === false ? 'fastest' : 'opencode';
        } else if (effectiveSpec === 'fastest') {
            muxUser = 'fastest';
        } else if (effectiveSpec === 'proxy') {
            muxUser = 'default';
        } else {
            muxUser = 'auto';
        }

        const muxUrl = mihomoManager.getMuxProxyUrl(muxUser);
        if (!muxUrl) {
            return { proxyUrl: null, effectiveRoute: 'direct', usingBuiltIn: false, enforcesRemoteSsrfGuard: false };
        }
        return {
            proxyUrl: muxUrl,
            effectiveRoute: 'proxy',
            effectiveNodeName: mihomoManager.describeRoute(effectiveSpec),
            usingBuiltIn: true,
            enforcesRemoteSsrfGuard: muxUser === 'web',
        };
    }

    // External proxy modes (auto / custom / off)
    const proxyUrl = resolveExternalProxy(cachedSystemProxy?.value ?? null).url;
    if (!proxyUrl || !isHttpProxy(proxyUrl)) {
        return { proxyUrl: null, effectiveRoute: 'direct', usingBuiltIn: false };
    }
    const forceProxy = effectiveSpec === 'proxy' || effectiveSpec === 'fastest' || effectiveSpec === 'opencode-smart' || effectiveSpec.startsWith('node:');
    if (!forceProxy && targetUrl && shouldBypassProxy(targetUrl, effectiveNoProxy())) {
        return { proxyUrl: null, effectiveRoute: 'direct', usingBuiltIn: false };
    }
    return {
        proxyUrl,
        effectiveRoute: 'proxy',
        usingBuiltIn: false,
    };
}

export function getProxyDispatcherForUrl(
    targetUrl: string,
    route: ProxyRouteSpec = 'auto',
    opts?: RouteResolutionOptions,
): ProxyAgent | undefined {
    const decision = resolveProxyUrlForRoute(targetUrl, route, opts);
    opts?.onResolved?.(decision);
    if (!decision.proxyUrl || !isHttpProxy(decision.proxyUrl)) return undefined;
    return getOrCreateProxyAgent(decision.proxyUrl);
}

export async function selectDownloadRoute(url: URL, route: ProxyRouteSpec, signal: AbortSignal, resume = false): Promise<ProxyRouteSpec> {
    const resolved = route === 'inherit'
        ? normalizeBuiltinProxyConfig(currentConfig.builtin).subsystemDefaults.downloads : route;
    const effective = (currentConfig.proxyMode === 'auto' || currentConfig.proxyMode === 'custom') && route === 'inherit'
        ? resolved
        : applyProxyModeRouteFallback(resolved, currentConfig.proxyMode);
    signal.throwIfAborted();
    if (effective !== 'direct' && currentConfig.proxyMode === 'builtin' && mihomoManager && !mihomoManager.isRunning()) {
        await mihomoManager.ensureCoreRunning();
        signal.throwIfAborted();
    }
    if (resume || (effective !== 'auto' && effective !== 'fastest')) return route;
    const decision = resolveProxyUrlForRoute(url.href, route, { subsystem: 'downloads' });
    if (!decision.usingBuiltIn || decision.effectiveRoute !== 'proxy' || !mihomoManager) return route;
    const node = await mihomoManager.findFastestDownloadNode(url.origin, signal);
    return node ? `node:${node}` : route;
}

export async function getProxyDispatcherForUrlAsync(
    targetUrl: string,
    route: ProxyRouteSpec = 'auto',
    opts?: RouteResolutionOptions,
): Promise<ProxyAgent | undefined> {
    if (currentConfig.offline) return undefined;
    if (route === 'direct' && !(currentConfig.proxyMode === 'builtin' && mihomoManager?.isBypassingVpnTunnel())) {
        opts?.onResolved?.({ proxyUrl: null, effectiveRoute: 'direct', usingBuiltIn: false });
        return undefined;
    }
    if (currentConfig.proxyMode === 'builtin' && mihomoManager && !mihomoManager.isRunning()) {
        await mihomoManager.ensureCoreRunning().catch(() => false);
    } else if (currentConfig.proxyMode === 'auto') {
        await getSystemProxy(false);
    }
    return getProxyDispatcherForUrl(targetUrl, route, opts);
}

const PROXY_AGENT_OPTS = {
    connectTimeout: 20_000,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 60_000,
    pipelining: 1,
} as const;

function getOrCreateProxyAgent(proxyUrl: string): ProxyAgent {
    const existing = proxyAgents.get(proxyUrl);
    if (existing) {
        // Refresh LRU order without tearing down active sockets.
        proxyAgents.delete(proxyUrl);
        proxyAgents.set(proxyUrl, existing);
        return existing;
    }
    if (proxyAgents.size >= MAX_CACHED_PROXY_AGENTS) {
        const oldestKey = proxyAgents.keys().next().value;
        if (oldestKey) {
            const evicted = proxyAgents.get(oldestKey);
            proxyAgents.delete(oldestKey);
            void evicted?.close().catch(() => undefined);
        }
    }
    const agent = new ProxyAgent({ uri: proxyUrl, ...PROXY_AGENT_OPTS });
    proxyAgents.set(proxyUrl, agent);
    return agent;
}

export function createDisposableProxyAgent(proxyUrl: string): ProxyAgent {
    return new ProxyAgent({ uri: proxyUrl, ...PROXY_AGENT_OPTS });
}

const ALL_PROXY_ENV_LOWER = new Set([
    ...PROXY_ENV_KEYS.map((k) => k.toLowerCase()),
    'no_proxy',
]);

/**
 * Build clean proxy environment variables for child subprocesses (CLI engines,
 * terminals, agent shell commands, git, gh, stdio MCP servers).
 */
export function buildProxyEnvForSubprocess(
    route: ProxyRouteSpec = 'inherit',
    baseEnv: NodeJS.ProcessEnv = process.env,
    opts?: {
        subsystem?: ProxySubsystem;
        isOpenCodeCli?: boolean;
        isClaudeCli?: boolean;
        useDedicatedTerminalPort?: boolean;
    },
): NodeJS.ProcessEnv {
    if (currentConfig.offline) {
        return proxyEnvForUrl(baseEnv, null);
    }

    const builtin = normalizeBuiltinProxyConfig(currentConfig.builtin);
    const subsystem = opts?.subsystem ?? 'terminal';
    // Resolve built-in-only route fallback before Claude rewrites auto-switch
    // presets to 'inherit', so a retired pin/preset goes Direct rather than
    // silently escalating to the configured external proxy.
    const fallbackRoute = applyProxyModeRouteFallback(route, currentConfig.proxyMode);
    const guardedRoute = opts?.isClaudeCli
        ? resolveClaudeSafeProxyRoute(fallbackRoute)
        : fallbackRoute;
    const resolvedSpec: ProxyRouteSpec = guardedRoute === 'inherit'
        ? (opts?.isClaudeCli
            ? 'inherit'
            : subsystem === 'threads'
                ? (opts?.isOpenCodeCli ? builtin.opencodeFreeThreadRoute : builtin.foreignThreadRoute)
                : (builtin.subsystemDefaults[subsystem] ?? 'auto'))
        : guardedRoute;
    const effectiveSpec = currentConfig.proxyMode === 'auto' || currentConfig.proxyMode === 'custom'
        ? (route === 'inherit' ? resolvedSpec : applyProxyModeRouteFallback(resolvedSpec, currentConfig.proxyMode))
        : applyProxyModeRouteFallback(resolvedSpec, currentConfig.proxyMode);

    if (effectiveSpec === 'direct') {
        return proxyEnvForUrl(baseEnv, null);
    }

    if (currentConfig.proxyMode === 'builtin' && subsystem === 'threads' && effectiveSpec.startsWith('node:')) {
        return proxyEnvForUrl(baseEnv, requireThreadNode(effectiveSpec.slice(5)), effectiveNoProxy());
    }
    let proxyUrl: string | null = null;
    if (opts?.isClaudeCli) {
        // Claude Code defaults to External Proxy (user's own OS/env/custom static proxy or OS VPN)
        // and never uses Xratu's built-in Mihomo rotating pool unless a single node is explicitly pinned.
        if (effectiveSpec.startsWith('node:')) {
            if (currentConfig.proxyMode === 'builtin' && mihomoManager?.isRunning()) {
                const nodeId = effectiveSpec.slice(5);
                if (mihomoManager.getNodeById(nodeId)?.enabled) {
                    proxyUrl = mihomoManager.getMuxProxyUrl(muxUserForNode(nodeId));
                }
            }
        } else {
            proxyUrl = resolveProxyUrl({
                mode: 'auto',
                explicit: currentConfig.proxyUrl,
                env: baseEnv,
                systemProxy: cachedSystemProxy?.value ?? null,
            }).url;
        }
    } else if (currentConfig.proxyMode === 'builtin' && subsystem === 'threads' && effectiveSpec.startsWith('node:')) {
        proxyUrl = requireThreadNode(effectiveSpec.slice(5));
    } else if (currentConfig.proxyMode === 'builtin') {
        if (mihomoManager?.isRunning()) {
            if (opts?.isOpenCodeCli && effectiveSpec === 'opencode-smart') {
                proxyUrl = mihomoManager.getMuxProxyUrl('opencode');
            } else if (opts?.useDedicatedTerminalPort && (effectiveSpec === 'auto' || effectiveSpec === 'proxy')) {
                proxyUrl = mihomoManager.getTerminalPortUrl();
            } else if (effectiveSpec.startsWith('node:')) {
                const nodeId = effectiveSpec.slice(5);
                const user = mihomoManager.getNodeById(nodeId)?.enabled ? muxUserForNode(nodeId) : 'default';
                proxyUrl = mihomoManager.getMuxProxyUrl(user);
            } else if (effectiveSpec === 'fastest' || effectiveSpec === 'opencode-smart') {
                proxyUrl = mihomoManager.getMuxProxyUrl('fastest');
            } else if (effectiveSpec === 'proxy') {
                proxyUrl = mihomoManager.getMuxProxyUrl('default');
            } else {
                proxyUrl = opts?.useDedicatedTerminalPort
                    ? mihomoManager.getTerminalPortUrl()
                    : mihomoManager.getMuxProxyUrl('auto');
            }
        }
    } else {
        proxyUrl = resolveExternalProxy(cachedSystemProxy?.value ?? null).url;
    }

    const noProxyParts = [effectiveNoProxy()];
    // When built-in Mihomo is bypassing an OS VPN/TUN via physical uplink, let Mihomo's
    // own Iran-direct rules handle .ir/Iranian gateways so they don't leak into the OS VPN TUN.
    const delegatingIranBypassToMihomo = currentConfig.proxyMode === 'builtin'
        && Boolean(mihomoManager?.isBypassingVpnTunnel());
    if (builtin.iranDirectBypass && effectiveSpec === 'auto' && !delegatingIranBypassToMihomo) {
        noProxyParts.push(...IRANIAN_DIRECT_DOMAINS.map((d) => (d.startsWith('.') ? d : `.${d}`)));
    }
    return proxyEnvForUrl(baseEnv, proxyUrl, noProxyParts.filter(Boolean).join(','));
}

/** Apply a specific proxy without inheriting stale or mixed-case proxy variables. */
export function proxyEnvForUrl(baseEnv: NodeJS.ProcessEnv, proxyUrl: string | null, noProxy = ''): NodeJS.ProcessEnv {
    const env = { ...baseEnv };
    for (const key of Object.keys(env)) {
        if (ALL_PROXY_ENV_LOWER.has(key.toLowerCase())) delete env[key];
    }
    if (!proxyUrl) return env;

    const isWindows = process.platform === 'win32';
    const isSocks = /^socks\d*h?:\/\//i.test(proxyUrl);
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    if (!isWindows) {
        env.http_proxy = proxyUrl;
        env.https_proxy = proxyUrl;
    }
    // Only set ALL_PROXY for SOCKS proxies - setting ALL_PROXY=http://... breaks
    // Rust reqwest / Codex CLI TLS & WebSocket CONNECT negotiation.
    if (isSocks) {
        env.ALL_PROXY = proxyUrl;
        if (!isWindows) env.all_proxy = proxyUrl;
    }

    const mergedNoProxy = mergeNoProxyWithLoopback(noProxy);
    if (mergedNoProxy) {
        env.NO_PROXY = mergedNoProxy;
        if (!isWindows) env.no_proxy = mergedNoProxy;
    }
    return env;
}

export interface BrowserProxyRulesConfig {
    mode: 'direct' | 'fixed_servers';
    proxyRules?: string;
    proxyBypassRules?: string;
    routeLabel: string;
}

export function getBrowserProxyConfig(): BrowserProxyRulesConfig {
    if (currentConfig.offline) {
        return { mode: 'direct', routeLabel: 'offline' };
    }
    const builtin = normalizeBuiltinProxyConfig(currentConfig.builtin);
    const browserRoute = applyProxyModeRouteFallback(builtin.subsystemDefaults.browser, currentConfig.proxyMode);
    if (browserRoute === 'direct') {
        return { mode: 'direct', routeLabel: 'direct' };
    }

    const baseBypass = ['<local>', 'localhost', '127.0.0.1', '[::1]'];
    const customNoProxy = effectiveNoProxy()
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    if (currentConfig.proxyMode === 'builtin') {
        const port = mihomoManager?.getBrowserPort() ?? null;
        if (!port) return { mode: 'direct', routeLabel: 'direct' };
        const bypass = [...baseBypass, ...customNoProxy];
        if (builtin.iranDirectBypass && browserRoute === 'auto' && !mihomoManager?.isBypassingVpnTunnel()) {
            bypass.push(...IRANIAN_DIRECT_DOMAINS.map((d) => (d.includes('.') ? `*.${d};${d}` : `*.${d}`)));
        }
        return {
            mode: 'fixed_servers',
            proxyRules: `http=127.0.0.1:${port};https=127.0.0.1:${port};socks5=127.0.0.1:${port}`,
            proxyBypassRules: bypass.join(';'),
            routeLabel: browserRoute,
        };
    }

    const extUrl = resolveExternalProxy(cachedSystemProxy?.value ?? null).url;
    if (!extUrl) return { mode: 'direct', routeLabel: 'direct' };
    try {
        const parsed = new URL(extUrl);
        const hostPort = `${parsed.hostname}:${parsed.port || (parsed.protocol === 'https:' ? '443' : '80')}`;
        const rules = parsed.protocol.startsWith('socks')
            ? `socks5://${hostPort}`
            : `http=${hostPort};https=${hostPort}`;
        return {
            mode: 'fixed_servers',
            proxyRules: rules,
            proxyBypassRules: [...baseBypass, ...customNoProxy].join(';'),
            routeLabel: 'external',
        };
    } catch {
        return { mode: 'direct', routeLabel: 'direct' };
    }
}

export async function scanLocalProxies(): Promise<Reply> {
    const groups = await detectLocalProxies();
    return { status: 'detectedProxies', groups };
}

export async function testNetworkRouteNow(providerEndpoint?: string): Promise<Reply> {
    if (currentConfig.offline) {
        return { status: 'networkTest', ok: false, detailKey: 'errOffline' };
    }
    const systemProxy = await getSystemProxy(true);
    let resolvedUrl: string | null;
    if (currentConfig.proxyMode === 'builtin') {
        if (!mihomoManager?.isRunning()) {
            const st = mihomoManager?.getStatus();
            return {
                status: 'networkTest',
                ok: false,
                detailKey: 'proxyDetailProxyDead',
                params: {
                    endpoint: 'Built-in Mihomo',
                    reason: st?.coreError ?? st?.coreState ?? 'stopped',
                },
            };
        }
        resolvedUrl = mihomoManager.getMuxProxyUrl('auto');
    } else {
        resolvedUrl = resolveExternalProxy(systemProxy).url;
    }

    const providerUrl = providerEndpoint?.trim() || null;
    const plan = planProxyTest({
        proxyUrl: resolvedUrl,
        providerUrl,
        providerIsLocal: providerUrl ? isLikelyLocalUrl(providerUrl) : false,
    });
    if (plan.blockedKey) {
        return { status: 'networkTest', ok: false, detailKey: plan.blockedKey };
    }
    if (resolvedUrl) {
        const unreachable = await probeProxyReachable(resolvedUrl);
        if (unreachable) {
            return {
                status: 'networkTest',
                ok: false,
                detailKey: 'proxyDetailProxyDead',
                params: { endpoint: unreachable.endpoint, reason: unreachable.reason },
            };
        }
    }

    const outcomes: ProxyTestOutcome[] = [];
    for (const target of plan.targets) {
        let host = target.url;
        try {
            host = new URL(target.url).host;
        } catch {
            // keep raw URL
        }
        try {
            const dispatcher = target.throughProxy && resolvedUrl
                ? getProxyDispatcherForUrl(target.url, 'inherit', { subsystem: 'threads' })
                : undefined;
            const response = await proxyFetch(target.url, {
                method: 'GET',
                signal: AbortSignal.timeout(4_500),
                redirect: 'manual',
                ...(dispatcher ? { dispatcher } : {}),
            });
            await response.body?.cancel().catch(() => undefined);
            if (response.status < 500) {
                outcomes.push({ ok: true, detailKey: 'proxyDetailHttp', params: { status: String(response.status), host } });
                break;
            }
            outcomes.push({ ok: false, detailKey: 'proxyDetailHttp', params: { status: String(response.status), host } });
        } catch (error) {
            const name = error instanceof Error ? error.name : '';
            const message = error instanceof Error ? error.message : String(error);
            if (name === 'TimeoutError' || name === 'AbortError' || /timed? ?out/i.test(message)) {
                outcomes.push({ ok: false, detailKey: 'proxyDetailTimeout', params: { host } });
            } else {
                outcomes.push({
                    ok: false,
                    detailKey: 'proxyDetailFetchFailed',
                    params: { message: message.slice(0, 140), host },
                });
            }
        }
    }
    const summary = summarizeProxyTest(outcomes);
    return {
        status: 'networkTest',
        ok: summary.ok,
        ...(summary.detailKey ? { detailKey: summary.detailKey } : {}),
        ...(summary.params ? { params: summary.params } : {}),
    };
}
