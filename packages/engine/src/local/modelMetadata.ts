/**
 * Provider model-list normalization + a host-scoped metadata cache.
 * Ported from Xratu extension `src/local/modelMetadata.ts`.
 */

import { knownModelKnowledge } from '../modelKnowledge';
import { THINKING_LEVELS, REASONING_EFFORTS, type ThinkingLevel, type LocalModelInfo, type LocalModelPricing } from './localTypes';

const MAX_WINDOW = 10_000_000;

function toWindow(value: unknown): number | undefined {
    const n = typeof value === 'string' ? Number(value.replaceAll(',', '')) : Number(value);
    if (!Number.isFinite(n) || n < 1024 || n > MAX_WINDOW) return undefined;
    return Math.floor(n);
}

function windowFrom(...values: unknown[]): number | undefined {
    for (const value of values) {
        const n = toWindow(value);
        if (n !== undefined) return n;
    }
    return undefined;
}

function toPerMillion(value: unknown, unit: 1 | 1000): number | undefined {
    const n = typeof value === 'number'
        ? value
        : typeof value === 'string' && value.trim() !== ''
            ? Number(value)
            : Number.NaN;
    if (!Number.isFinite(n) || n < 0) return undefined;
    const perMillion = n * (1_000_000 / unit);
    return Number.isFinite(perMillion) ? perMillion : undefined;
}

function modalityHasImage(value: unknown): boolean | undefined {
    if (!Array.isArray(value)) return undefined;
    const list = value.map((v) => String(v).toLowerCase());
    if (!list.length) return undefined;
    return list.includes('image') || list.includes('vision');
}

function stringList(value: unknown): string[] | null {
    return Array.isArray(value) ? value.map((v) => String(v).toLowerCase()) : null;
}

const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);

function normalizeEfforts(value: unknown): ThinkingLevel[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const seen = new Set<ThinkingLevel>();
    const out: ThinkingLevel[] = [];
    for (const raw of value) {
        const level = String(raw).trim().toLowerCase() as ThinkingLevel;
        if (!THINKING_LEVEL_SET.has(level) || seen.has(level)) continue;
        seen.add(level);
        out.push(level);
    }
    return out.length ? out : undefined;
}

function pickEfforts(m: Record<string, unknown> | null | undefined): ThinkingLevel[] | undefined {
    if (!m || typeof m !== 'object') return undefined;
    const reasoning = m.reasoning as Record<string, unknown> | null | undefined;
    if (reasoning && typeof reasoning === 'object' && 'supported_efforts' in reasoning) {
        if (reasoning.supported_efforts === null) return [...REASONING_EFFORTS];
        const normalized = normalizeEfforts(reasoning.supported_efforts);
        if (normalized) return normalized;
    }
    for (const key of ['reasoning_efforts', 'supported_efforts', 'reasoningLevels'] as const) {
        if (!(key in m)) continue;
        if (m[key] === null) return [...REASONING_EFFORTS];
        const normalized = normalizeEfforts(m[key]);
        if (normalized) return normalized;
    }
    return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseOpenAiItem(m: any): LocalModelInfo | null {
    const id = typeof m?.id === 'string' ? m.id : undefined;
    if (!id) return null;
    const model: LocalModelInfo = { id };
    if (typeof m.object === 'string') model.object = m.object;
    if (typeof m.owned_by === 'string') model.ownedBy = m.owned_by;
    else if (typeof m.ownedBy === 'string') model.ownedBy = m.ownedBy;
    const rawDisplay = typeof m.display_name === 'string' && m.display_name.trim()
        ? m.display_name.trim()
        : typeof m.name === 'string' && m.name.trim()
            ? m.name.trim()
            : undefined;
    if (rawDisplay && rawDisplay !== id) model.displayName = rawDisplay;

    model.contextWindow = windowFrom(
        m.context_length,
        m.context_window,
        m.contextWindow,
        m.max_context_length,
        m.max_model_len,
        m.top_provider?.context_length,
    );
    model.maxOutputTokens = windowFrom(
        m.max_completion_tokens,
        m.max_output_tokens,
        m.maxOutputTokens,
        m.top_provider?.max_completion_tokens,
    );

    const inputModalities = modalityHasImage(m.architecture?.input_modalities);
    if (inputModalities !== undefined) model.supportsVision = inputModalities;
    else if (m.capabilities?.vision === true) model.supportsVision = true;
    else if (m.capabilities?.vision === false) model.supportsVision = false;

    const params = stringList(m.supported_parameters);
    if (params) {
        model.supportsTools = params.includes('tools') || params.includes('tool_choice');
        model.supportsReasoning = params.includes('reasoning')
            || params.includes('reasoning_effort')
            || params.includes('include_reasoning');
    } else if (m.capabilities?.trained_for_tool_use === true) {
        model.supportsTools = true;
    } else if (m.capabilities?.tools === true) {
        model.supportsTools = true;
    } else if (m.capabilities?.tools === false) {
        model.supportsTools = false;
    }

    const efforts = pickEfforts(m);
    if (efforts) model.reasoningLevels = efforts;
    if (m.reasoning && typeof m.reasoning === 'object') model.supportsReasoning = true;

    if (m.pricing && typeof m.pricing === 'object') {
        const input = toPerMillion(m.pricing.prompt, 1);
        const output = toPerMillion(m.pricing.completion, 1);
        if (input !== undefined && output !== undefined) {
            const cachedInput = toPerMillion(
                m.pricing.input_cache_read ?? m.pricing.prompt_cache_read ?? m.pricing.cache_read,
                1,
            );
            const cachedInputWrite = toPerMillion(
                m.pricing.input_cache_write ?? m.pricing.prompt_cache_write ?? m.pricing.cache_write,
                1,
            );
            model.pricing = {
                input,
                output,
                ...(cachedInput !== undefined ? { cachedInput } : {}),
                ...(cachedInputWrite !== undefined ? { cachedInputWrite } : {}),
                ...(input === 0 && output === 0 ? { free: true } : {}),
            };
        }
    }
    if (m.deprecated === true || String(m.status ?? '').toLowerCase() === 'deprecated') {
        model.deprecated = true;
    }
    return model;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseKayaItem(m: any): LocalModelInfo | null {
    const id = typeof m?.id === 'string' ? m.id : (typeof m?.name === 'string' ? m.name : undefined);
    if (!id) return null;
    const model: LocalModelInfo = { id, object: 'model' };
    if (typeof m.provider === 'string') model.ownedBy = m.provider;
    const display = typeof m.displayName === 'string' ? m.displayName : (typeof m.name === 'string' ? m.name : undefined);
    if (display && display !== id) model.displayName = display;

    model.contextWindow = windowFrom(m.maxTokens, m.context_length, m.context_window, m.contextLength);
    model.maxOutputTokens = windowFrom(m.maxOutputTokens, m.max_completion_tokens);

    const modality = modalityHasImage(m.inputModalities);
    if (modality !== undefined) model.supportsVision = modality;
    else if (typeof m.modality === 'string' && /image/.test(m.modality)) model.supportsVision = true;
    if (typeof m.supportsTools === 'boolean') model.supportsTools = m.supportsTools;
    if (typeof m.supportsReasoning === 'boolean') model.supportsReasoning = m.supportsReasoning;
    const efforts = pickEfforts(m);
    if (efforts) model.reasoningLevels = efforts;

    const input = toPerMillion(m.inputPricePer1k, 1000);
    const output = toPerMillion(m.outputPricePer1k, 1000);
    if (input !== undefined && output !== undefined) {
        const cachedInput = toPerMillion(m.cacheReadPricePer1k, 1000);
        const free = m.isFree === true || (input === 0 && output === 0);
        model.pricing = {
            input,
            output,
            ...(cachedInput !== undefined ? { cachedInput } : {}),
            ...(free ? { free: true } : {}),
        };
    }
    if (m.deprecated === true || String(m.status ?? '').toLowerCase() === 'deprecated') {
        model.deprecated = true;
    }
    return model;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseLmStudioItem(m: any): LocalModelInfo | null {
    const id = m?.key ?? m?.id;
    if (typeof id !== 'string' || !id) return null;
    const model: LocalModelInfo = { id, object: 'model' };
    if (typeof m.publisher === 'string') model.ownedBy = m.publisher;
    if (typeof m.display_name === 'string' && m.display_name !== id) model.displayName = m.display_name;
    model.contextWindow = windowFrom(
        m.loaded_instances?.[0]?.config?.context_length,
        m.max_context_length,
        m.context_length,
    );
    if (m.capabilities?.vision === true) model.supportsVision = true;
    else if (m.capabilities?.vision === false) model.supportsVision = false;
    if (m.capabilities?.trained_for_tool_use === true) model.supportsTools = true;
    const reasoning = m.capabilities?.reasoning;
    if (reasoning === true || (reasoning && typeof reasoning === 'object')) model.supportsReasoning = true;
    if (m.deprecated === true || String(m.status ?? '').toLowerCase() === 'deprecated') {
        model.deprecated = true;
    }
    return model;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseOllamaItem(m: any): LocalModelInfo | null {
    const id = m?.name ?? m?.model ?? m?.id;
    if (typeof id !== 'string' || !id) return null;
    const model: LocalModelInfo = { id, object: 'model', ownedBy: 'ollama' };
    if (typeof m.digest === 'string' && m.digest.trim()) model.digest = m.digest.trim();
    const caps = stringList(m.capabilities);
    if (caps && caps.length) {
        model.supportsVision = caps.includes('vision');
        model.supportsTools = caps.includes('tools');
        model.supportsReasoning = caps.includes('thinking') || caps.includes('reasoning');
    }
    if (m.deprecated === true || String(m.status ?? '').toLowerCase() === 'deprecated') {
        model.deprecated = true;
    }
    return model;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseGoogleItem(m: any): LocalModelInfo | null {
    const raw = typeof m?.name === 'string' ? m.name : undefined;
    if (!raw) return null;
    if (Array.isArray(m.supportedGenerationMethods)) {
        const methods = m.supportedGenerationMethods.map((v: unknown) => String(v));
        if (!methods.includes('generateContent')) return null;
    }
    const id = raw.replace(/^models\//, '');
    if (!id) return null;
    const model: LocalModelInfo = { id, object: 'model', ownedBy: 'google' };
    if (typeof m.displayName === 'string' && m.displayName !== id) model.displayName = m.displayName;
    model.contextWindow = windowFrom(m.inputTokenLimit, m.contextWindow);
    model.maxOutputTokens = windowFrom(m.outputTokenLimit, m.maxOutputTokens);
    if (m.deprecated === true || String(m.status ?? '').toLowerCase() === 'deprecated') {
        model.deprecated = true;
    }
    return model;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function looksLikeLmStudio(m: any): boolean {
    return typeof m?.key === 'string' || typeof m?.max_context_length === 'number' || Array.isArray(m?.loaded_instances);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function looksLikeKaya(m: any): boolean {
    return m?.inputPricePer1k !== undefined
        || m?.outputPricePer1k !== undefined
        || Array.isArray(m?.inputModalities)
        || typeof m?.maxTokens === 'number';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function looksLikeGoogle(m: any): boolean {
    return typeof m?.inputTokenLimit === 'number'
        || Array.isArray(m?.supportedGenerationMethods)
        || (typeof m?.name === 'string' && m.name.startsWith('models/'));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function looksLikeOllama(m: any): boolean {
    return (typeof m?.name === 'string' || typeof m?.model === 'string')
        && (m?.digest !== undefined || m?.size !== undefined || m?.modified_at !== undefined || m?.details !== undefined);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseModelList(payload: any): LocalModelInfo[] | null {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const items: any[] = Array.isArray(payload)
        ? payload
        : Array.isArray(payload?.data)
            ? payload.data
            : Array.isArray(payload?.models)
                ? payload.models
                : [];
    if (!items.length) return (Array.isArray(payload?.models) && payload.models.length === 0)
        || (Array.isArray(payload?.data) && payload.data.length === 0) ? [] : null;

    const out: LocalModelInfo[] = [];
    for (const m of items) {
        let parsed: LocalModelInfo | null = null;
        if (looksLikeLmStudio(m)) parsed = parseLmStudioItem(m);
        else if (looksLikeKaya(m)) parsed = parseKayaItem(m);
        else if (looksLikeGoogle(m)) parsed = parseGoogleItem(m);
        else if (looksLikeOllama(m)) parsed = parseOllamaItem(m);
        else parsed = parseOpenAiItem(m);
        if (parsed) {
            if (parsed.contextWindow !== undefined) parsed.contextWindowReported = true;
            out.push(parsed);
        }
    }
    return out.length ? out : null;
}

export function applyModelKnowledge(models: LocalModelInfo[]): LocalModelInfo[] {
    return models.map((model) => {
        const known = knownModelKnowledge(model.id);
        if (!known) return model;
        const merged: LocalModelInfo = { ...model };
        if (merged.contextWindow === undefined) merged.contextWindow = known.contextWindow;
        if (merged.maxOutputTokens === undefined) merged.maxOutputTokens = known.maxOutputTokens;
        if (merged.supportsVision === undefined) merged.supportsVision = known.supportsVision;
        if (merged.supportsTools === undefined) merged.supportsTools = known.supportsTools;
        if (merged.supportsReasoning === undefined) merged.supportsReasoning = known.supportsReasoning;
        if (!merged.reasoningLevels?.length && known.reasoningLevels && merged.supportsReasoning !== false) {
            merged.reasoningLevels = [...known.reasoningLevels];
        }
        return merged;
    });
}

const MODELS_DEV_PROVIDERS: Readonly<Record<string, string>> = {
    openai: 'openai',
    anthropic: 'anthropic',
    google: 'google',
    deepseek: 'deepseek',
    openrouter: 'openrouter',
    mistral: 'mistral',
    xai: 'xai',
    zai: 'zai',
    groq: 'groq',
    cerebras: 'cerebras',
    nvidia: 'nvidia',
    huggingface: 'huggingface',
    cohere: 'cohere',
    perplexity: 'perplexity',
    together: 'togetherai',
    fireworks: 'fireworks-ai',
    moonshot: 'moonshotai-cn',
    opencode: 'opencode',
    'opencode-go': 'opencode-go',
};

const MODELS_DEV_PROVIDER_KEYS = new Set(Object.values(MODELS_DEV_PROVIDERS));

export function modelsDevProviderKey(providerId: string | null | undefined): string | null {
    const id = (providerId ?? '').trim().toLowerCase();
    return MODELS_DEV_PROVIDERS[id] ?? null;
}

export interface ModelsDevModel {
    displayName?: string;
    contextWindow?: number;
    maxOutputTokens?: number;
    supportsVision?: boolean;
    supportsTools?: boolean;
    supportsReasoning?: boolean;
    reasoningLevels?: ThinkingLevel[];
    pricing?: LocalModelPricing;
    deprecated?: boolean;
}

export type ModelsDevCatalog = Record<string, Record<string, ModelsDevModel>>;

function sanitizePricing(raw: unknown): LocalModelPricing | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const p = raw as Record<string, unknown>;
    const toRate = (v: unknown): number | undefined => {
        const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
        return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    const input = toRate(p.input);
    const output = toRate(p.output);
    if (input === undefined || output === undefined) return undefined;
    const cachedInput = toRate(p.cachedInput ?? p.cache_read);
    const cachedInputWrite = toRate(p.cachedInputWrite ?? p.cache_write);
    const free = p.free === true || (input === 0 && output === 0);
    return {
        input,
        output,
        ...(cachedInput !== undefined ? { cachedInput } : {}),
        ...(cachedInputWrite !== undefined ? { cachedInputWrite } : {}),
        ...(free ? { free: true } : {}),
    };
}

function modelsDevEfforts(value: unknown): ThinkingLevel[] | undefined {
    if (!Array.isArray(value)) return undefined;
    for (const option of value) {
        if (!option || typeof option !== 'object') continue;
        const opt = option as Record<string, unknown>;
        if (String(opt.type).toLowerCase() !== 'effort') continue;
        const normalized = normalizeEfforts(opt.values);
        if (normalized) return normalized;
    }
    return undefined;
}

function sanitizeModelsDevModel(entry: unknown): ModelsDevModel | null {
    if (!entry || typeof entry !== 'object') return null;
    const m = entry as Record<string, unknown>;
    const model: ModelsDevModel = {};
    const contextWindow = toWindow(m.contextWindow);
    if (contextWindow !== undefined) model.contextWindow = contextWindow;
    const maxOutputTokens = toWindow(m.maxOutputTokens);
    if (maxOutputTokens !== undefined) model.maxOutputTokens = maxOutputTokens;
    if (typeof m.displayName === 'string' && m.displayName.trim()) model.displayName = m.displayName.trim();
    if (typeof m.supportsVision === 'boolean') model.supportsVision = m.supportsVision;
    if (typeof m.supportsTools === 'boolean') model.supportsTools = m.supportsTools;
    if (typeof m.supportsReasoning === 'boolean') model.supportsReasoning = m.supportsReasoning;
    const levels = normalizeEfforts(m.reasoningLevels);
    if (levels) model.reasoningLevels = levels;
    const pricing = sanitizePricing(m.pricing);
    if (pricing) model.pricing = pricing;
    if (m.deprecated === true) model.deprecated = true;
    return Object.keys(model).length ? model : null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeModelsDevModel(raw: any, id: string): ModelsDevModel | null {
    const candidate: Record<string, unknown> = {
        contextWindow: raw?.limit?.context,
        maxOutputTokens: raw?.limit?.output,
    };
    if (typeof raw?.name === 'string' && raw.name.trim() && raw.name.trim() !== id) {
        candidate.displayName = raw.name.trim();
    }
    const input = raw?.modalities?.input;
    if (Array.isArray(input)) {
        candidate.supportsVision = input.some((v: unknown) => String(v).toLowerCase() === 'image');
    }
    if (typeof raw?.tool_call === 'boolean') candidate.supportsTools = raw.tool_call;
    if (typeof raw?.reasoning === 'boolean') candidate.supportsReasoning = raw.reasoning;
    const levels = modelsDevEfforts(raw?.reasoning_options);
    if (levels) candidate.reasoningLevels = levels;
    if (raw?.cost && typeof raw.cost === 'object') {
        const pricing = sanitizePricing(raw.cost);
        if (pricing) candidate.pricing = pricing;
    }
    if (raw?.deprecated === true || String(raw?.status ?? '').toLowerCase() === 'deprecated') {
        candidate.deprecated = true;
    }
    return sanitizeModelsDevModel(candidate);
}

export function normalizeModelsDevDoc(raw: unknown): ModelsDevCatalog {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const catalog: ModelsDevCatalog = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const [providerKey, provider] of Object.entries<any>(raw)) {
        if (!MODELS_DEV_PROVIDER_KEYS.has(providerKey) || !provider || typeof provider !== 'object') continue;
        const models = provider.models;
        if (!models || typeof models !== 'object' || Array.isArray(models)) continue;
        const out: Record<string, ModelsDevModel> = {};
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for (const [modelId, entry] of Object.entries<any>(models)) {
            const id = modelId.trim().toLowerCase();
            if (!id || !entry || typeof entry !== 'object') continue;
            const normalized = normalizeModelsDevModel(entry, modelId);
            if (normalized) out[id] = normalized;
        }
        if (Object.keys(out).length) catalog[providerKey] = out;
    }
    return catalog;
}

function sanitizeModelsDevCatalog(value: unknown): ModelsDevCatalog {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const catalog: ModelsDevCatalog = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const [providerKey, table] of Object.entries<any>(value)) {
        if (!MODELS_DEV_PROVIDER_KEYS.has(providerKey) || !table || typeof table !== 'object' || Array.isArray(table)) continue;
        const models: Record<string, ModelsDevModel> = {};
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for (const [modelId, entry] of Object.entries<any>(table)) {
            const id = modelId.trim().toLowerCase();
            const model = sanitizeModelsDevModel(entry);
            if (id && model) models[id] = model;
        }
        if (Object.keys(models).length) catalog[providerKey] = models;
    }
    return catalog;
}

export interface ModelsDevCache {
    fetchedAt: number;
    catalog: ModelsDevCatalog;
}

const MODELS_DEV_FUTURE_SLACK_MS = 5 * 60 * 1000;

export function readModelsDevCache(raw: unknown, now: number = Date.now()): ModelsDevCache | null {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let parsed: any = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
        } catch {
            return null;
        }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const catalog = sanitizeModelsDevCatalog(parsed.catalog);
    if (!Object.keys(catalog).length) return null;
    const stored = Number.isFinite(parsed.fetchedAt) ? Number(parsed.fetchedAt) : 0;
    const fetchedAt = stored > now + MODELS_DEV_FUTURE_SLACK_MS ? 0 : stored;
    return { fetchedAt, catalog };
}

export function serializeModelsDevCache(cache: ModelsDevCache): string {
    return JSON.stringify(cache);
}

const INFERRED_MODELS_DEV_PREFIXES: ReadonlyArray<readonly [RegExp, string]> = [
    [/^claude-/, 'anthropic'],
    [/^(?:gpt-|o1\b|o3\b|o3-|o4-|chatgpt-)/, 'openai'],
    [/^gemini-/, 'google'],
    [/^deepseek-/, 'deepseek'],
    [/^grok-/, 'xai'],
    [/^mistral-|^codestral|^devstral|^pixtral/, 'mistral'],
    [/^glm-/, 'zai'],
    [/^kimi-|^moonshot-/, 'moonshotai-cn'],
    [/^command-/, 'cohere'],
    [/^sonar/, 'perplexity'],
];

function inferModelsDevProviderForSlug(bareId: string): string | null {
    for (const [pattern, key] of INFERRED_MODELS_DEV_PREFIXES) {
        if (pattern.test(bareId)) return key;
    }
    return null;
}

function stripModelTag(id: string): string {
    const colon = id.indexOf(':');
    return colon > 0 ? id.slice(0, colon) : id;
}

export function modelsDevModelInfo(
    catalog: ModelsDevCatalog | null | undefined,
    providerId: string | null | undefined,
    modelId: string | null | undefined,
    options?: { allowCrossProviderFallback?: boolean },
): ModelsDevModel | null {
    if (!catalog) return null;
    const id = (modelId ?? '').trim().toLowerCase();
    if (!id) return null;
    const key = modelsDevProviderKey(providerId);
    const slash = id.indexOf('/');
    const vendorPrefix = slash > 0 ? id.slice(0, slash) : '';
    const bare = slash > 0 && slash < id.length - 1 ? id.slice(slash + 1) : id;
    const bareUntagged = stripModelTag(bare);

    if (key) {
        const direct = catalog[key];
        if (direct) {
            const hit = direct[id] ?? (bare !== id ? direct[bare] : undefined) ?? (bareUntagged !== bare ? direct[bareUntagged] : undefined);
            if (hit) return hit;
        }
    }

    // Vendor-prefixed model slugs (e.g. `anthropic/claude-sonnet-4-6` on OpenRouter,
    // OpenCode CLI, or Iranian gateways) resolve directly against the upstream vendor table.
    if (vendorPrefix) {
        const vendorKey = modelsDevProviderKey(vendorPrefix) ?? (MODELS_DEV_PROVIDER_KEYS.has(vendorPrefix) ? vendorPrefix : null);
        if (vendorKey && catalog[vendorKey]) {
            const hit = catalog[vendorKey][bare] ?? (bareUntagged !== bare ? catalog[vendorKey][bareUntagged] : undefined);
            if (hit) return hit;
        }
    }

    // Cross-provider fallback for gateways/aggregators (Iranian gateways, custom
    // endpoints, or OpenRouter entries missing from the aggregator table).
    if (options?.allowCrossProviderFallback !== false) {
        const inferred = inferModelsDevProviderForSlug(bareUntagged);
        if (inferred && inferred !== key && catalog[inferred]) {
            const hit = catalog[inferred][bare] ?? catalog[inferred][bareUntagged];
            if (hit) return hit;
        }
        if (!key && catalog.openrouter) {
            const hit = catalog.openrouter[id] ?? (inferred ? catalog.openrouter[`${inferred}/${bareUntagged}`] : undefined);
            if (hit) return hit;
        }
    }

    return null;
}

export function applyModelsDev(
    models: LocalModelInfo[],
    catalog: ModelsDevCatalog | null | undefined,
    providerId: string | null | undefined,
): LocalModelInfo[] {
    if (!catalog) return models;
    return models.map((model) => {
        const known = modelsDevModelInfo(catalog, providerId, model.id);
        if (!known) return model;
        const merged: LocalModelInfo = { ...model };
        if (merged.contextWindow === undefined) merged.contextWindow = known.contextWindow;
        if (merged.maxOutputTokens === undefined) merged.maxOutputTokens = known.maxOutputTokens;
        if (merged.supportsVision === undefined) merged.supportsVision = known.supportsVision;
        if (merged.supportsTools === undefined) merged.supportsTools = known.supportsTools;
        if (merged.supportsReasoning === undefined) merged.supportsReasoning = known.supportsReasoning;
        if (!merged.reasoningLevels?.length && known.reasoningLevels?.length && merged.supportsReasoning !== false) {
            merged.reasoningLevels = [...known.reasoningLevels];
        }
        if (merged.displayName === undefined && known.displayName) merged.displayName = known.displayName;
        if (merged.pricing === undefined && known.pricing) merged.pricing = { ...known.pricing };
        if (merged.deprecated === undefined && known.deprecated) merged.deprecated = true;
        return merged;
    });
}

export interface ModelCatalogEntry {
    fetchedAt: number;
    models: LocalModelInfo[];
}

export type ModelCatalog = Record<string, ModelCatalogEntry>;

export const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;

export function normalizeCatalogHost(host: string | null | undefined): string | null {
    const h = (host ?? '').trim().toLowerCase();
    return h || null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sanitizeCachedModel(m: any): LocalModelInfo {
    const copy = { ...m };
    const levels = Array.isArray(m.reasoningLevels)
        ? m.reasoningLevels.filter((l: unknown) => typeof l === 'string' && THINKING_LEVEL_SET.has(l))
        : undefined;
    if (!levels?.length) delete copy.reasoningLevels;
    else copy.reasoningLevels = levels;
    if (copy.pricing !== undefined) {
        const cleanPrice = sanitizePricing(copy.pricing);
        if (cleanPrice) copy.pricing = cleanPrice;
        else delete copy.pricing;
    }
    if (copy.digest !== undefined && (typeof copy.digest !== 'string' || !copy.digest.trim())) {
        delete copy.digest;
    }
    return copy;
}

export function readModelCatalog(raw: unknown): ModelCatalog {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let parsed: any = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw);
        } catch {
            return {};
        }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const catalog: ModelCatalog = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const [host, entry] of Object.entries<any>(parsed)) {
        const key = normalizeCatalogHost(host);
        if (!key || !entry || typeof entry !== 'object') continue;
        const models = Array.isArray(entry.models)
            ? entry.models
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                .filter((m: any) => m && typeof m.id === 'string' && m.id)
                .map(sanitizeCachedModel)
            : [];
        if (!models.length) continue;
        catalog[key] = {
            fetchedAt: Number.isFinite(entry.fetchedAt) ? Number(entry.fetchedAt) : 0,
            models,
        };
    }
    return catalog;
}

export function serializeModelCatalog(catalog: ModelCatalog): string {
    return JSON.stringify(catalog);
}

export function setCatalogEntry(
    catalog: ModelCatalog,
    host: string | null | undefined,
    models: LocalModelInfo[],
    now: number,
): ModelCatalog {
    const key = normalizeCatalogHost(host);
    if (!key) return catalog;
    return { ...catalog, [key]: { fetchedAt: now, models } };
}

export interface CatalogLookup {
    models: LocalModelInfo[];
    fetchedAt: number;
    stale: boolean;
}

export function catalogEntryFor(
    catalog: ModelCatalog,
    host: string | null | undefined,
    now: number,
    ttlMs = MODEL_CATALOG_TTL_MS,
): CatalogLookup | null {
    const key = normalizeCatalogHost(host);
    if (!key) return null;
    const entry = catalog[key];
    if (!entry || !entry.models.length) return null;
    return { models: entry.models, fetchedAt: entry.fetchedAt, stale: now - entry.fetchedAt > ttlMs };
}

export function cachedModelInfo(
    catalog: ModelCatalog,
    host: string | null | undefined,
    modelId: string,
): LocalModelInfo | null {
    const key = normalizeCatalogHost(host);
    if (!key || !modelId) return null;
    const models = catalog[key]?.models;
    if (!models) return null;
    const want = modelId.trim().toLowerCase();
    for (const m of models) {
        if (m.id.toLowerCase() === want) return m;
    }
    return null;
}
