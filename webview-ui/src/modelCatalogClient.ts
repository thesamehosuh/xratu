import { useEffect, useSyncExternalStore } from 'react';
import type { ModelCatalogItem } from '../../desktop/shared/model-connection';

let cacheSnapshot: Record<string, ModelCatalogItem[]> = {};
let globalGeneration = 0;
const generations = new Map<string, number>();
export function getCatalogGeneration(key: string) { return `${globalGeneration}:${generations.get(key) ?? 0}`; }
const listeners = new Set<() => void>();
let eventUnsubscribe: (() => void) | null = null;
let subscriberCount = 0;

function emit(): void {
    for (const listener of listeners) listener();
}

export function getSharedCatalog(key: string | undefined): ModelCatalogItem[] | undefined {
    return key ? cacheSnapshot[key] : undefined;
}

export function setSharedCatalog(key: string, items: ModelCatalogItem[]): void {
    if (!key) return;
    cacheSnapshot = { ...cacheSnapshot, [key]: items };
    emit();
}

export function invalidateSharedCatalog(key?: string): void {
    if (!key) {
        globalGeneration++;
        cacheSnapshot = {};
        emit();
        return;
    }
    generations.set(key, (generations.get(key) ?? 0) + 1);
    const next = { ...cacheSnapshot };
    delete next[key];
    cacheSnapshot = next;
    emit();
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function getSnapshot(): Record<string, ModelCatalogItem[]> {
    return cacheSnapshot;
}

/**
 * Shared renderer-wide model catalog cache across `DesktopThread`,
 * `DesktopChatSettings`, and `DesktopModelsSettings`. Automatically invalidates
 * matching keys when the host pushes a `catalogChanged` service event.
 */
export function useSharedCatalogCache(): Record<string, ModelCatalogItem[]> {
    useEffect(() => {
        subscriberCount++;
        if (!eventUnsubscribe && typeof window !== 'undefined' && window.workspace?.onServiceEvent) {
            eventUnsubscribe = window.workspace.onServiceEvent((ev) => {
                if (ev.type !== 'catalogChanged') return;
                if (ev.connectionId) invalidateSharedCatalog(ev.connectionId);
                if (ev.endpoint) invalidateSharedCatalog(ev.endpoint);
                if (!ev.connectionId && !ev.endpoint) invalidateSharedCatalog();
            });
        }
        return () => {
            subscriberCount--;
            if (subscriberCount <= 0 && eventUnsubscribe) {
                eventUnsubscribe();
                eventUnsubscribe = null;
                subscriberCount = 0;
            }
        };
    }, []);
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
