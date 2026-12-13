/** Public proxy wire types. Node views never contain subscription credentials. */
export type XratuProxyRoute = 'inherit' | 'auto' | 'direct' | 'proxy' | 'fastest' | 'opencode-smart' | `node:${string}`;
export type XratuProxySubsystem = 'threads' | 'downloads' | 'browser' | 'terminal' | 'git' | 'updates';
export type XratuProxyMode = 'builtin' | 'auto' | 'custom' | 'off';
export type XratuProxyDefaults = Record<XratuProxySubsystem, XratuProxyRoute>;

export interface XratuBuiltinProxyConfig {
    activeNodeId?: string | null;
    foreignThreadRoute?: XratuProxyRoute;
    iranianThreadRoute?: XratuProxyRoute;
    opencodeFreeThreadRoute?: XratuProxyRoute;
    iranDirectBypass?: boolean;
    opencodeSmartRotation?: boolean;
    geoBlockAutoRotation?: boolean;
    fragmentMode?: 'off' | 'balanced' | 'aggressive';
    customBinaryPath?: string;
    autoUpdateHours?: number;
    subsystemDefaults?: Omit<XratuProxyDefaults, 'updates'> & { updates?: XratuProxyRoute };
    disabledNodeIds?: string[];
}

export interface XratuNetworkConfig {
    offline: boolean;
    proxyMode: XratuProxyMode;
    /** Redacted on reads; the service preserves redacted credentials on save. */
    proxyUrl: string;
    noProxy: string;
    builtin?: XratuBuiltinProxyConfig;
}

export interface XratuNetworkState {
    config: XratuNetworkConfig;
    resolvedUrl: string | null;
    resolvedSource: 'builtin' | 'setting' | 'vscode' | 'env' | 'system' | 'none';
    systemProxy: string | null;
}

export interface XratuProxyNode {
    id: string;
    subscriptionId: string;
    name: string;
    protocol: 'vless' | 'vmess' | 'trojan' | 'ss' | 'hysteria2' | 'tuic' | 'http' | 'socks5';
    region: string;
    serverMasked: string;
    enabled: boolean;
    latencyMs: number | null;
    testedAt: number | null;
    opencodeStatus: 'unknown' | 'clean' | 'rate_limited' | 'geo_blocked' | 'dead';
    cooldownUntil: number | null;
    opencodeModels?: Record<string, { status: XratuProxyNode['opencodeStatus']; cooldownUntil: number | null; validUntil?: number }>;
    geoBlockedHosts?: string[];
}

export interface XratuProxyStatus {
    coreState: 'stopped' | 'starting' | 'running' | 'missing_binary' | 'error';
    coreVersion: string | null;
    corePath: string | null;
    coreError: string | null;
    pendingReload: boolean;
    ports: { mux: number | null; browser: number | null; terminal: number | null };
    mode: XratuProxyMode;
    offline: boolean;
    systemProxyDetected: string | null;
    activeNodeId: string | null;
    activeNodeName: string | null;
    opencodeNodeId: string | null;
    opencodeNodeName: string | null;
    subsystemDefaults: XratuProxyDefaults;
    builtinConfig: Required<Omit<XratuBuiltinProxyConfig, 'subsystemDefaults'>> & { subsystemDefaults: XratuProxyDefaults };
    subscriptions: Array<{
        id: string; name: string; sourceType: 'url' | 'inline'; maskedSource: string;
        enabled: boolean; fetchRoute: 'auto' | 'direct' | 'proxy'; nodeCount: number;
        lastUpdatedAt: number; lastError?: string | null;
        uploadBytes?: number; downloadBytes?: number; totalBytes?: number; expireAt?: number;
    }>;
    nodes: XratuProxyNode[];
    hunt: {
        active: boolean; target: 'opencode' | 'geo' | 'general';
        phase: 'idle' | 'hunting' | 'switched' | 'exhausted' | 'error';
        fromNodeName: string | null; toNodeName: string | null; tested: number; total: number;
        message?: string; updatedAt: number; threadId?: string; model?: string;
    } | null;
    vaultMode?: 'keyring' | 'memory';
    vaultState?: 'empty' | 'unlocked' | 'locked' | 'error' | 'memory';
    uplinkInterface?: string | null;
    vpnCoexistence?: 'direct' | 'isolated' | 'unisolated';
}

export interface XratuProxyTestOptions {
    nodeIds?: string[];
    target?: 'general' | 'opencode';
    model?: string;
    useOpenCodeCli?: boolean;
    limit?: number;
    passive?: boolean;
}

export interface XratuProxyFindOptions {
    target: 'opencode' | 'geo' | 'general';
    targetUrl?: string;
    model?: string;
    useOpenCodeCli?: boolean;
    excludeCurrentNode?: boolean;
    projectId?: string;
    sessionId?: string;
    bindToThread?: boolean;
}
