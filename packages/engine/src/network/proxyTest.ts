/**
 * Planning + result-shaping for the Proxy/Network page's route test.
 * Ported from Xratu extension `src/proxyTest.ts`.
 */
import { isHttpProxy, isSocksProxy } from './proxy';

export const PROXY_TEST_ENDPOINTS: readonly string[] = [
    'https://www.msftconnecttest.com/connecttest.txt',
    'https://detectportal.firefox.com/success.txt',
    'https://cp.cloudflare.com/generate_204',
    'https://www.gstatic.com/generate_204',
];

export interface ProxyTestTarget {
    url: string;
    throughProxy: boolean;
}

export interface ProxyTestPlan {
    targets: ProxyTestTarget[];
    blockedKey?: string;
}

export function planProxyTest(options: {
    proxyUrl: string | null;
    providerUrl: string | null;
    providerIsLocal: boolean;
}): ProxyTestPlan {
    const proxyUrl = (options.proxyUrl ?? '').trim();
    if (proxyUrl) {
        if (isSocksProxy(proxyUrl)) {
            return { targets: [], blockedKey: 'proxySocksUnsupported' };
        }
        if (!isHttpProxy(proxyUrl)) {
            return { targets: [], blockedKey: 'proxyDetailBadScheme' };
        }
        const targets: ProxyTestTarget[] = [];
        if (options.providerUrl && !options.providerIsLocal) {
            targets.push({ url: options.providerUrl, throughProxy: true });
        }
        for (const url of PROXY_TEST_ENDPOINTS) {
            targets.push({ url, throughProxy: true });
        }
        return { targets };
    }
    const targets: ProxyTestTarget[] = [];
    if (options.providerUrl) {
        targets.push({ url: options.providerUrl, throughProxy: false });
    }
    for (const url of PROXY_TEST_ENDPOINTS) {
        targets.push({ url, throughProxy: false });
    }
    return { targets };
}

export interface ProxyTestOutcome {
    ok: boolean;
    detailKey: string;
    params?: Record<string, string>;
}

export interface ProxyTestResult {
    ok: boolean;
    detailKey?: string;
    params?: Record<string, string>;
}

export function summarizeProxyTest(outcomes: readonly ProxyTestOutcome[]): ProxyTestResult {
    if (outcomes.some((o) => o.ok)) return { ok: true };
    const concrete = outcomes.find((o) => o.detailKey !== 'proxyDetailTimeout');
    const chosen = concrete ?? outcomes[0];
    return chosen
        ? { ok: false, detailKey: chosen.detailKey, ...(chosen.params ? { params: chosen.params } : {}) }
        : { ok: false, detailKey: 'proxyDetailNoResponse' };
}
