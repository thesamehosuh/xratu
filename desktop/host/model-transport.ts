import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { Agent } from 'undici';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { proxyFetch } from '../../packages/engine/src/proxyFetch';
import { isAllowedModelEndpoint, isLocalModelEndpoint } from '../shared/model-connection';
import type { ProxyRouteSpec } from '../shared/network';
import { getProxyDispatcherForUrlAsync, type ResolvedRouteDecision } from './network-policy';

// Route only public addresses for a direct hosted provider. Node checks these exact
// addresses when opening a socket, including when reconnecting after DNS changes.
const reserved = new BlockList();
for (const [network, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) reserved.addSubnet(network, prefix);
for (const [network, prefix] of [
    ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) reserved.addSubnet(network, prefix, 'ipv6');
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');

const privateLan = new BlockList();
for (const [network, prefix] of [
    ['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16],
] as const) privateLan.addSubnet(network, prefix);

export function isPublicProviderAddress(address: string): boolean {
    const version = isIP(address);
    if (version === 4) return !reserved.check(address);
    return version === 6 && globalIPv6.check(address, 'ipv6') && !reserved.check(address, 'ipv6');
}

function isLoopbackAddress(address: string): boolean {
    return address === '127.0.0.1' || address === '::1';
}

function isLocalOrLanAddress(address: string): boolean {
    if (isLoopbackAddress(address)) return true;
    return isIP(address) === 4 && privateLan.check(address);
}

function directAgent(allow: (address: string) => boolean) {
    return new Agent({
        connect: {
            lookup(host, options, callback) {
                void lookup(host, { all: true, family: options.family }).then(records => {
                    if (!records.length || records.some(({ address }) => !allow(address))) throw new Error('Model address blocked.');
                    if (options.all) callback(null, records);
                    else callback(null, records[0].address, records[0].family);
                }).catch(() => callback(Object.assign(new Error('Model address unavailable.'), { code: 'ENOTFOUND' }), '', 0));
            },
        },
    });
}

const hosted = directAgent(isPublicProviderAddress);
const loopback = directAgent(isLoopbackAddress);
const localLan = directAgent(isLocalOrLanAddress);

function isLoopbackHostname(hostname: string): boolean {
    const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return clean === 'localhost' || clean.endsWith('.localhost') || clean === '127.0.0.1' || clean === '::1';
}

function isAllowedDiscoveryPath(base: URL, target: URL): boolean {
    if (base.hostname.toLowerCase() === 'generativelanguage.googleapis.com' && target.pathname === '/v1beta/models') {
        return true;
    }
    if (base.hostname.toLowerCase() === 'openrouter.ai' && target.pathname === '/api/v1/key') {
        return true;
    }
    if (isLocalModelEndpoint(base.href)) {
        return target.pathname === '/api/tags' || target.pathname === '/api/show' || target.pathname === '/api/v1/models';
    }
    return false;
}

export interface ModelTransportOptions {
    onRouteResolved?: (decision: ResolvedRouteDecision) => void;
    allowDiscoveryPaths?: boolean;
    route?: ProxyRouteSpec;
    routeResolver?: () => ProxyRouteSpec;
    isOpenCodeFree?: boolean;
}

export function modelTransport(
    endpoint: string,
    authenticated: boolean,
    options?: ModelTransportOptions,
): typeof proxyFetch {
    if (!isAllowedModelEndpoint(endpoint, authenticated)) throw new Error('Model endpoint blocked.');
    const local = isLocalModelEndpoint(endpoint);
    const base = new URL(endpoint);
    const prefix = base.pathname.replace(/\/+$/, '') + '/';

    return async (input, init) => {
        if (isOfflineMode() && !local) {
            throw new Error('Xratu offline mode blocks remote network requests.');
        }
        const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
        const discoveryAllowed = options?.allowDiscoveryPaths && isAllowedDiscoveryPath(base, target);
        const pathAllowed = target.pathname.startsWith(prefix) || discoveryAllowed;
        if (target.origin !== base.origin || !pathAllowed || target.username || target.password || target.hash) {
            throw new Error('Model request destination changed.');
        }
        const route = options?.routeResolver ? options.routeResolver() : (options?.route ?? 'auto');
        const dispatcher = local
            ? (isLoopbackHostname(base.hostname) ? loopback : localLan)
            : ((await getProxyDispatcherForUrlAsync(target.href, route, {
                subsystem: 'threads',
                onResolved: options?.onRouteResolved,
                ...(options?.isOpenCodeFree !== undefined ? { isOpenCode: options.isOpenCodeFree } : {}),
                ...(options?.isOpenCodeFree ? { providerScope: 'opencode-free' as const } : {}),
            })) ?? hosted);
        return proxyFetch(input, { ...init, dispatcher, redirect: 'error' });
    };
}
