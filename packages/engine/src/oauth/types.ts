export interface OAuthTokenSet {
    accessToken: string;
    refreshToken?: string;
    expiresAt: number; // epoch ms; 0 = unknown
    accountId?: string;
    accountLabel?: string;
    scopes?: string[];
    tokenType?: string;
    clientId?: string;
    subject?: string;
    idToken?: string;
    email?: string;
}

export interface OAuthCallback {
    code: string;
    state?: string;
    clientId?: string;
    redirectUri: string;
}

export interface OAuthAuthorization {
    expectedState: string;
    stateMatches?: (received: string, expected: string) => boolean;
    buildUrl: (redirectUri: string) => string;
    timeoutMs?: number;
}

export type OAuthFlowEvent =
    | { type: 'browser-url'; url: string }
    | {
          type: 'device-code';
          userCode: string;
          verificationUri: string;
          verificationUriComplete?: string;
          expiresIn: number;
      };

export interface OAuthLoginContext {
    fetch: typeof fetch;
    openExternal?: (url: string) => void | Promise<void>;
    onEvent?: (event: OAuthFlowEvent) => void;
    signal?: AbortSignal;
    method?: 'browser' | 'device';
    hostId?: string;
    registration?: { clientId: string; subject: string; email?: string; idToken?: string };
    authorize?: (options: OAuthAuthorization) => Promise<OAuthCallback>;
    oidcCacheKey?: string;
}

export type OAuthRefreshResult =
    | { kind: 'refreshed'; tokens: OAuthTokenSet }
    | { kind: 'keep'; tokens: OAuthTokenSet }
    | { kind: 'persist_and_fail'; tokens: OAuthTokenSet; error: Error }
    | { kind: 'reauth' };

export interface OAuthProviderHandler {
    providerId: string;
    storageKey: string;
    canonicalBaseUrl: string;
    apiStyle?: 'chat' | 'messages' | 'responses' | 'google';
    label?: string;
    methods?: Array<'browser' | 'device'>;
    subscription?: boolean;
    discoverModels?(ctx: OAuthLoginContext, tokens: OAuthTokenSet): Promise<{ models: import('../local/localTypes').LocalModelInfo[] }>;
    headers?(tokens: OAuthTokenSet): Record<string, string>;
    login(ctx: OAuthLoginContext): Promise<OAuthTokenSet>;
    refresh(tokens: OAuthTokenSet, ctx: OAuthLoginContext): Promise<OAuthRefreshResult>;
    revoke?(tokens: OAuthTokenSet, ctx: OAuthLoginContext): Promise<void>;
}

export class OAuthFlowError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
        super(message);
        this.name = 'OAuthFlowError';
        this.code = code;
    }
}

export class OAuthReauthRequiredError extends Error {
    readonly providerId: string;
    constructor(providerId: string, message?: string) {
        super(message ?? `OAuth credentials for ${providerId} were rejected - sign in again`);
        this.name = 'OAuthReauthRequiredError';
        this.providerId = providerId;
    }
}

export class OAuthCancelledError extends Error {
    constructor(message = 'OAuth flow cancelled') {
        super(message);
        this.name = 'OAuthCancelledError';
    }
}
