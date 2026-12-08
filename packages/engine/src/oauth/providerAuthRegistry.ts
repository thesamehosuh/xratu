import type { OAuthProviderHandler } from './types';

const handlers = new Map<string, OAuthProviderHandler>();

export function registerOAuthProvider(handler: OAuthProviderHandler): void {
    if (!handler.providerId || !handler.storageKey) {
        throw new Error('OAuth handler requires providerId and storageKey');
    }
    if (handlers.has(handler.providerId)) {
        throw new Error(`OAuth provider already registered: ${handler.providerId}`);
    }
    handlers.set(handler.providerId, handler);
}

export function getOAuthProvider(providerId: string): OAuthProviderHandler | undefined {
    return handlers.get(providerId);
}

export function listOAuthProviders(): OAuthProviderHandler[] {
    return [...handlers.values()];
}

export function _resetOAuthRegistryForTests(): void {
    handlers.clear();
}
