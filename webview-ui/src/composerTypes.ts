import type { ProviderModelCatalog } from '../../src/modelPicker';

/** Reasoning-effort variants a model may accept (Default is encoded as
 *  null/absent, never a string). Superset of the efforts providers report. */
export type ThinkingLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

/** A file attached to a chat message.  `id` is UI-local only (never sent);
 *  `dataBase64` travels with the request but is NOT persisted
 *  into history - only metadata survives for rendering past turns.
 *  WORKSPACE REFERENCES (`path` set): a pointer to a file in the workspace -
 *  `dataBase64` is empty and `size` is 0 until the HOST reads the file at
 *  send time (Cursor/Claude Code/Cline-style @path mention).  `name` carries
 *  the workspace-relative path for these. */
export interface ComposerAttachment {
    id: string;
    name: string;
    mimeType: string;
    size: number;
    dataBase64: string;
    /** Workspace-relative path of a reference attachment (host resolves it). */
    path?: string;
}

export interface SavedCredential {
    id: string;
    providerId: string;
    baseUrl: string;
    maskedKey: string;
    label: string;
    active: boolean;
    /** True when the connection is backed by an OAuth token, not this key. */
    oauth?: boolean;
}

export interface ModelPingState {
    status: 'checking' | 'available' | 'rateLimited' | 'failed';
    checkedAt?: number;
    detail?: string;
}

export interface TokenUsage {
    input_tokens: number | null;
    output_tokens: number | null;
    /** Prompt tokens served from the provider's cache, when reported. */
    cached_tokens?: number | null;
    /** Estimated cost of this turn, when a price is known. */
    cost?: { amount: number; currency: 'USD' | 'IRT' } | null;
}

export type ProviderModels = { type: 'providerModels'; credentialId: string; requestId: string; catalog?: ProviderModelCatalog; errorKey?: string };
