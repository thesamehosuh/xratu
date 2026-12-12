import { useEffect, useMemo, useState } from 'react';
import type { ProxyNodeView } from '../../desktop/shared/network';
import { openCodeReputationKey } from '../../packages/engine/src/network/smartHunter';

export function modelNodeView(node: ProxyNodeView, key: string, now: number): ProxyNodeView {
    const result = node.opencodeModels?.[key];
    const expires = result?.validUntil ?? result?.cooldownUntil;
    const valid = expires && expires > now ? result : undefined;
    return { ...node, opencodeStatus: valid?.status ?? 'unknown', cooldownUntil: valid?.cooldownUntil ?? null };
}

/** Refresh only at a known expiry, including when a popover stays open across a quota reset. */
export function useProxyNodes(nodes: ProxyNodeView[] | undefined, model: string | null, cli: boolean) {
    const key = model === null ? null : openCodeReputationKey(model, cli);
    const [revision, setRevision] = useState(0);
    const { visible, expiry } = useMemo(() => {
        let expiry = Infinity;
        const now = Date.now();
        const visible = !key ? nodes ?? [] : (nodes ?? []).map(node => {
            const result = node.opencodeModels?.[key];
            const until = result?.validUntil ?? result?.cooldownUntil;
            if (until && until > now) expiry = Math.min(expiry, until);
            return modelNodeView(node, key, now);
        });
        return { visible, expiry };
    }, [nodes, key, revision]);
    useEffect(() => {
        if (!Number.isFinite(expiry)) return;
        const timer = window.setTimeout(() => setRevision(v => v + 1), Math.max(1, expiry - Date.now()));
        return () => window.clearTimeout(timer);
    }, [expiry, revision]);
    return visible;
}
