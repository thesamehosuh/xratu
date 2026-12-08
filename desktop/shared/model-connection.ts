import { z } from 'zod';
import { isLikelyLocalUrl } from '../../packages/engine/src/endpointGuard';

export const connectionId = z.uuid();
export const localEndpoint = z.string().trim().min(1).max(2048);
export const modelName = z.string().trim().min(1).max(256);
export const keyStorage = z.enum(['session', 'protected']);
export const connectionAuth = z.enum(['session', 'protected', 'oauth']);
export const providerKey = z.string().trim().min(1).max(4096).regex(/^[\x21-\x7e]+$/);
export const protectedKey = z.base64().min(4).max(65_536);

export const thinkingLevelSchema = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export type ThinkingLevelValue = z.infer<typeof thinkingLevelSchema>;

export interface ProviderPreset {
    id: string;
    label: string;
    group: 'popular' | 'iranian' | 'other' | 'local';
    baseUrl: string;
    docs?: string;
    requiresCustomUrl?: boolean;
}

/**
 * Full Xratu provider preset catalog (mirrors Xratu 3.0 CredentialsPage presets).
 * Iranian providers (no VPN, Rial billing) are first-class presets alongside
 * global APIs, local runtimes, and custom OpenAI-compatible endpoints.
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
    { id: 'openai', label: 'OpenAI', group: 'popular', baseUrl: 'https://api.openai.com/v1' },
    { id: 'anthropic', label: 'Anthropic', group: 'popular', baseUrl: 'https://api.anthropic.com/v1' },
    { id: 'openrouter', label: 'OpenRouter', group: 'popular', baseUrl: 'https://openrouter.ai/api/v1' },
    { id: 'opencode', label: 'OpenCode Zen', group: 'popular', baseUrl: 'https://opencode.ai/zen/v1' },
    { id: 'opencode-go', label: 'OpenCode Go', group: 'popular', baseUrl: 'https://opencode.ai/zen/go/v1' },
    { id: 'deepseek', label: 'DeepSeek', group: 'popular', baseUrl: 'https://api.deepseek.com' },
    { id: 'mistral', label: 'Mistral', group: 'popular', baseUrl: 'https://api.mistral.ai/v1' },
    { id: 'google', label: 'Google Gemini', group: 'popular', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
    // Iranian providers - no VPN required, Rial payment.
    { id: 'kayaai', label: 'Kaya AI', group: 'iranian', baseUrl: 'https://kayaai.ir/api', docs: 'https://kayaai.ir' },
    { id: 'avalai', label: 'Avalai', group: 'iranian', baseUrl: 'https://api.avalai.ir/v1', docs: 'https://chat.avalai.ir/platform' },
    { id: 'gapgpt', label: 'GapGPT', group: 'iranian', baseUrl: 'https://api.gapgpt.app/v1', docs: 'https://gapgpt.app' },
    { id: 'metis', label: 'Metis AI', group: 'iranian', baseUrl: '', docs: 'https://metisai.ir', requiresCustomUrl: true },
    { id: 'liara', label: 'Liara AI', group: 'iranian', baseUrl: '', docs: 'https://console.liara.ir', requiresCustomUrl: true },
    { id: 'arvan', label: 'ArvanCloud AI', group: 'iranian', baseUrl: '', docs: 'https://www.arvancloud.ir', requiresCustomUrl: true },
    { id: 'navaan', label: 'Navaan', group: 'iranian', baseUrl: '', requiresCustomUrl: true },
    // Other global OpenAI-compatible providers.
    { id: 'groq', label: 'Groq', group: 'other', baseUrl: 'https://api.groq.com/openai/v1' },
    { id: 'xai', label: 'xAI', group: 'other', baseUrl: 'https://api.x.ai/v1' },
    { id: 'perplexity', label: 'Perplexity', group: 'other', baseUrl: 'https://api.perplexity.ai' },
    { id: 'cohere', label: 'Cohere', group: 'other', baseUrl: 'https://api.cohere.com/compatibility/v1' },
    { id: 'together', label: 'Together AI', group: 'other', baseUrl: 'https://api.together.xyz/v1' },
    { id: 'fireworks', label: 'Fireworks AI', group: 'other', baseUrl: 'https://api.fireworks.ai/inference/v1' },
    { id: 'cerebras', label: 'Cerebras', group: 'other', baseUrl: 'https://api.cerebras.ai/v1' },
    { id: 'nvidia', label: 'NVIDIA NIM', group: 'other', baseUrl: 'https://integrate.api.nvidia.com/v1' },
    { id: 'huggingface', label: 'Hugging Face', group: 'other', baseUrl: 'https://router.huggingface.co/v1' },
    { id: 'sambanova', label: 'SambaNova', group: 'other', baseUrl: 'https://api.sambanova.ai/v1' },
    { id: 'moonshot', label: 'Moonshot AI', group: 'other', baseUrl: 'https://api.moonshot.cn/v1' },
    { id: 'zai', label: 'Z.AI', group: 'other', baseUrl: 'https://api.z.ai/api/paas/v4' },
    // Local runtimes.
    { id: 'ollama', label: 'Ollama', group: 'local', baseUrl: 'http://localhost:11434/v1' },
    { id: 'lmstudio', label: 'LM Studio', group: 'local', baseUrl: 'http://localhost:1234/v1' },
    { id: 'llamacpp', label: 'llama.cpp', group: 'local', baseUrl: 'http://localhost:8080/v1' },
    { id: 'vllm', label: 'vLLM', group: 'local', baseUrl: 'http://localhost:8000/v1' },
    // Custom OpenAI-compatible endpoint.
    { id: 'custom', label: 'Custom', group: 'other', baseUrl: '', requiresCustomUrl: true },
];

export const modelConnection = z.strictObject({ endpoint: localEndpoint, model: modelName, auth: keyStorage.optional() });
export type ModelConnection = z.infer<typeof modelConnection>;

export const savedConnection = z.strictObject({
    id: connectionId,
    providerId: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(128),
    endpoint: localEndpoint,
    model: modelName,
    auth: connectionAuth.optional(),
    maskedKey: z.string().max(32).optional(),
    oauthProviderId: z.string().min(1).max(64).optional(),
    createdAt: z.number().int().min(0),
    updatedAt: z.number().int().min(0),
});
export type SavedConnection = z.infer<typeof savedConnection>;

export const projectModelOverride = z.strictObject({
    connectionId,
    model: modelName,
});
export type ProjectModelOverride = z.infer<typeof projectModelOverride>;

export const modelPricingSchema = z.strictObject({
    input: z.number().min(0),
    output: z.number().min(0),
    cachedInput: z.number().min(0).optional(),
    cachedInputWrite: z.number().min(0).optional(),
    free: z.boolean().optional(),
});
export type ModelCatalogPricing = z.infer<typeof modelPricingSchema>;

export const modelCatalogItem = z.strictObject({
    id: modelName,
    displayName: z.string().max(256).optional(),
    ownedBy: z.string().max(128).optional(),
    contextWindow: z.number().int().min(1024).max(10_000_000).optional(),
    contextWindowReported: z.boolean().optional(),
    maxOutputTokens: z.number().int().min(256).max(10_000_000).optional(),
    supportsVision: z.boolean().optional(),
    supportsTools: z.boolean().optional(),
    supportsReasoning: z.boolean().optional(),
    reasoningLevels: z.array(thinkingLevelSchema).max(10).optional(),
    pricing: modelPricingSchema.optional(),
    free: z.boolean().optional(),
    deprecated: z.boolean().optional(),
});
export type ModelCatalogItem = z.infer<typeof modelCatalogItem>;

export const discoveredRuntime = z.strictObject({
    id: z.string().min(1).max(64),
    runtime: z.enum(['ollama', 'lm-studio', 'llama.cpp', 'vllm', 'custom']),
    name: z.string().min(1).max(128),
    baseUrl: localEndpoint,
    modelCount: z.number().int().min(0).max(5000),
    models: z.array(modelCatalogItem).max(500),
});
export type DiscoveredRuntime = z.infer<typeof discoveredRuntime>;

export const modelFavoriteSchema = z.strictObject({
    engine: z.enum(['xratu', 'opencode', 'claude', 'codex', 'antigravity']),
    provider: z.string().min(1).max(512),
    model: modelName,
    label: z.string().max(256),
});

export const MAX_THINKING_LEVEL_ENTRIES = 200;

export function pruneThinkingLevels(
    record: Record<string, ThinkingLevelValue>,
    maxEntries = MAX_THINKING_LEVEL_ENTRIES,
): Record<string, ThinkingLevelValue> {
    const entries = Object.entries(record);
    if (entries.length <= maxEntries) return record;
    return Object.fromEntries(entries.slice(entries.length - maxEntries));
}

export const modelPreferences = z.strictObject({
    favorites: z.array(modelFavoriteSchema).max(200),
    thinkingLevels: z.record(z.string().min(1).max(320), thinkingLevelSchema)
        .refine((record) => Object.keys(record).length <= MAX_THINKING_LEVEL_ENTRIES),
});
export type ModelPreferences = z.infer<typeof modelPreferences>;

export const defaultModelPreferences: ModelPreferences = {
    favorites: [],
    thinkingLevels: {},
};

// App-wide connection management commands.
export const saveConnectionCmd = z.strictObject({
    type: z.literal('saveConnection'),
    id: connectionId.optional(),
    providerId: z.string().trim().min(1).max(64).optional(),
    label: z.string().trim().min(1).max(128).optional(),
    endpoint: localEndpoint,
    model: modelName,
    key: providerKey.optional(),
    storage: keyStorage.optional(),
    useSavedKey: z.boolean().optional(),
    setActive: z.boolean().optional(),
}).refine((req) => !req.key || !req.useSavedKey);
export type SaveConnectionInput = Omit<z.input<typeof saveConnectionCmd>, 'type'>;

export const deleteConnectionCmd = z.strictObject({
    type: z.literal('deleteConnection'),
    connectionId,
});

export const setActiveConnectionCmd = z.strictObject({
    type: z.literal('setActiveConnection'),
    connectionId,
    model: modelName.optional(),
});

export const setProjectModelOverrideCmd = z.strictObject({
    type: z.literal('setProjectModelOverride'),
    projectId: z.uuid(),
    override: projectModelOverride.nullable(),
});

export const discoverLocalRuntimesCmd = z.strictObject({
    type: z.literal('discoverLocalRuntimes'),
});

export const inspectConnectionModelsCmd = z.strictObject({
    type: z.literal('inspectConnectionModels'),
    connectionId: connectionId.optional(),
    endpoint: localEndpoint.optional(),
    key: providerKey.optional(),
    useSavedKey: z.boolean().optional(),
    refresh: z.boolean().optional(),
}).refine((req) => (!!req.connectionId || !!req.endpoint) && (!req.key || !req.useSavedKey));
export type InspectConnectionModelsInput = Omit<z.input<typeof inspectConnectionModelsCmd>, 'type'>;

export const setModelPreferencesCmd = z.strictObject({
    type: z.literal('setModelPreferences'),
    preferences: modelPreferences,
});

// Legacy per-project commands (kept backwards-compatible and seamlessly bridged to app-wide connections).
export const inspectModels = z.strictObject({
    type: z.literal('inspectModels'), projectId: z.uuid(), endpoint: localEndpoint, key: providerKey.optional(), useSavedKey: z.boolean().optional(),
}).refine(request => !request.key || !request.useSavedKey);
export const saveModel = z.strictObject({ type: z.literal('saveModel'), projectId: z.uuid(), connection: modelConnection });
export const saveProvider = z.strictObject({
    type: z.literal('saveProvider'), projectId: z.uuid(), endpoint: localEndpoint, model: modelName, key: providerKey,
    storage: keyStorage,
});
export type SaveProviderInput = Omit<z.input<typeof saveProvider>, 'type'>;

export function maskApiKey(key: string): string {
    const trimmed = key.trim();
    if (trimmed.length < 10) return '••••••••';
    return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

export function isLocalModelEndpoint(endpoint: string): boolean {
    try {
        const url = new URL(endpoint.trim());
        return (url.protocol === 'http:' || url.protocol === 'https:') &&
            !url.username && !url.password && !url.search && !url.hash &&
            isLikelyLocalUrl(endpoint);
    } catch {
        return false;
    }
}

export function isRemoteHttpsEndpoint(endpoint: string): boolean {
    try {
        const url = new URL(endpoint.trim());
        return url.protocol === 'https:' &&
            Boolean(url.hostname) &&
            !url.username && !url.password && !url.search && !url.hash &&
            !isLikelyLocalUrl(endpoint);
    } catch {
        return false;
    }
}

export function isInsecureRemoteHttpEndpoint(endpoint: string): boolean {
    try {
        const url = new URL(endpoint.trim());
        return url.protocol === 'http:' &&
            Boolean(url.hostname) &&
            !url.username && !url.password &&
            !isLikelyLocalUrl(endpoint);
    } catch {
        return false;
    }
}

/**
 * Local/LAN endpoints (`localhost`, `127.0.0.0/8`, `::1`, RFC1918) are allowed
 * over http: or https: with or without an API key.
 * Remote endpoints require https: and an API key - covering all 25+ Xratu
 * presets (including Iranian gateways) and any custom OpenAI-compatible URL,
 * while blocking cleartext remote HTTP and embedded URL credentials.
 */
export function isAllowedModelEndpoint(endpoint: string, authenticated: boolean): boolean {
    return isLocalModelEndpoint(endpoint) || (authenticated && isRemoteHttpsEndpoint(endpoint));
}

export function isOAuthStorageEndpoint(endpoint: string): boolean {
    return /^oauth:\/\/[a-zA-Z0-9._-]+$/.test(endpoint.trim());
}

export function normalizeEndpointUrl(endpoint: string): string {
    return endpoint.trim().replace(/\/+$/, '');
}
