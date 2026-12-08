import { isAnthropicHost, isNonChatModel } from '../../packages/engine/src/local/apiStyle';
import { normalizeBaseUrl } from '../../packages/engine/src/local/baseUrl';
import { explainError } from '../../packages/engine/src/local/errorExplain';
import { discoverLocalRuntimes, ollamaContextLength } from '../../packages/engine/src/local/localModelClient';
import { THINKING_LEVELS, type LocalModelInfo, type ThinkingLevel } from '../../packages/engine/src/local/localTypes';
import {
    applyModelKnowledge,
    applyModelsDev,
    parseModelList,
    type ModelsDevCatalog,
} from '../../packages/engine/src/local/modelMetadata';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { classifyProviderHttpError } from '../../packages/engine/src/providerErrors';
import { providerIdForUrl } from '../../packages/engine/src/providerIdentity';
import type { Reply } from '../shared/contracts';
import {
    isAllowedModelEndpoint,
    isInsecureRemoteHttpEndpoint,
    isLocalModelEndpoint,
    modelCatalogItem,
    modelName,
    modelPricingSchema,
    type DiscoveredRuntime,
    type ModelCatalogItem,
} from '../shared/model-connection';
import type { ModelCatalogStore } from './model-catalog-store';
import { modelTransport } from './model-transport';

const MAX_MODEL_LIST_BYTES = 12 * 1024 * 1024;
const MAX_RETURNED_MODELS = 2000;
const OLLAMA_SHOW_CONCURRENCY = 6;
const OLLAMA_MAX_UNCACHED_PROBES = 60;
const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);

function redactSecret(text: string, secret?: string): string {
    const cleaned = secret ? text.replaceAll(secret, '[redacted]') : text;
    return cleaned.slice(0, 512);
}

async function readBoundedText(response: Response, limitBytes: number): Promise<string | null> {
    if (!response.body) return '';
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let data = '';
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > limitBytes) return null;
            data += decoder.decode(value, { stream: true });
        }
        data += decoder.decode();
        return data;
    } finally {
        await reader.cancel().catch(() => undefined);
    }
}

/**
 * Sanitize one model entry field-by-field so one out-of-range optional field
 * (e.g. an unusual maxOutputTokens) drops only that field rather than wiping
 * the entire model's metadata.
 */
function toCatalogItem(info: LocalModelInfo, secret?: string): ModelCatalogItem | null {
    const id = modelName.safeParse(info.id);
    if (!id.success || (secret && id.data.includes(secret))) return null;

    const item: ModelCatalogItem = { id: id.data };
    if (info.displayName && (!secret || !info.displayName.includes(secret))) {
        const clean = info.displayName.trim().slice(0, 256);
        if (clean && clean !== id.data) item.displayName = clean;
    }
    if (info.ownedBy && (!secret || !info.ownedBy.includes(secret))) {
        const owner = info.ownedBy.trim().slice(0, 128);
        if (owner) item.ownedBy = owner;
    }
    if (
        typeof info.contextWindow === 'number'
        && Number.isFinite(info.contextWindow)
        && info.contextWindow >= 1024
        && info.contextWindow <= 10_000_000
    ) {
        item.contextWindow = Math.floor(info.contextWindow);
        if (info.contextWindowReported) item.contextWindowReported = true;
    }
    if (
        typeof info.maxOutputTokens === 'number'
        && Number.isFinite(info.maxOutputTokens)
        && info.maxOutputTokens >= 256
        && info.maxOutputTokens <= 10_000_000
    ) {
        item.maxOutputTokens = Math.floor(info.maxOutputTokens);
    }
    if (typeof info.supportsVision === 'boolean') item.supportsVision = info.supportsVision;
    if (typeof info.supportsTools === 'boolean') item.supportsTools = info.supportsTools;
    if (typeof info.supportsReasoning === 'boolean') item.supportsReasoning = info.supportsReasoning;
    if (Array.isArray(info.reasoningLevels) && info.reasoningLevels.length > 0 && info.supportsReasoning !== false) {
        const levels = info.reasoningLevels
            .filter((lvl): lvl is ThinkingLevel => typeof lvl === 'string' && THINKING_LEVEL_SET.has(lvl))
            .slice(0, 10);
        if (levels.length > 0) item.reasoningLevels = levels;
    }
    if (info.pricing) {
        const parsedPrice = modelPricingSchema.safeParse({
            input: info.pricing.input,
            output: info.pricing.output,
            ...(info.pricing.cachedInput !== undefined ? { cachedInput: info.pricing.cachedInput } : {}),
            ...(info.pricing.cachedInputWrite !== undefined ? { cachedInputWrite: info.pricing.cachedInputWrite } : {}),
            ...(info.pricing.free ? { free: true } : {}),
        });
        if (parsedPrice.success) {
            item.pricing = parsedPrice.data;
            if (parsedPrice.data.free) item.free = true;
        }
    }
    if (!item.free && info.pricing?.free) item.free = true;
    if (info.deprecated === true) item.deprecated = true;

    const validated = modelCatalogItem.safeParse(item);
    return validated.success ? validated.data : { id: id.data };
}

function filterChatModels(infos: LocalModelInfo[]): LocalModelInfo[] {
    const chatOnly = infos.filter((info) => !isNonChatModel(info.id));
    // Safety net: if a custom server names every model with a matching token,
    // keep the raw list rather than returning an empty catalog.
    return chatOnly.length > 0 ? chatOnly : infos;
}

export interface BuildModelsReplyOptions {
    endpoint?: string;
    modelsDev?: ModelsDevCatalog | null;
    cached?: boolean;
    stale?: boolean;
    fetchedAt?: number;
    preserveOrder?: boolean;
}

export function buildModelsReply(
    infos: LocalModelInfo[],
    secret?: string,
    options?: BuildModelsReplyOptions,
): Reply {
    const chatFiltered = filterChatModels(infos);
    const providerId = options?.endpoint ? providerIdForUrl(options.endpoint) : undefined;
    const withModelsDev = options?.modelsDev
        ? applyModelsDev(chatFiltered, options.modelsDev, providerId)
        : chatFiltered;
    const enriched = applyModelKnowledge(withModelsDev);

    const byId = new Map<string, ModelCatalogItem>();
    for (const info of enriched) {
        const item = toCatalogItem(info, secret);
        if (item && !byId.has(item.id)) byId.set(item.id, item);
        if (byId.size >= MAX_RETURNED_MODELS) break;
    }
    const catalog = options?.preserveOrder
        ? [...byId.values()]
        : [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
    return {
        status: 'models',
        models: catalog.map((item) => item.id),
        catalog,
        ...(options?.cached !== undefined ? { cached: options.cached } : {}),
        ...(options?.stale !== undefined ? { stale: options.stale } : {}),
        ...(options?.fetchedAt !== undefined ? { fetchedAt: Math.max(0, Math.floor(options.fetchedAt)) } : {}),
        totalCount: chatFiltered.length,
    };
}

function errorReplyFromHttp(status: number, body: string, secret?: string): Reply {
    const detail = redactSecret(body || `HTTP ${status}`, secret);
    const kind = classifyProviderHttpError(status, body);
    if (kind === 'geoBlocked') {
        return { status: 'error', code: 'modelConnectionFailed', detailKey: 'errGeoBlocked', detail };
    }
    if (kind === 'auth' || status === 403) {
        return { status: 'error', code: 'providerAuthFailed', detailKey: 'errAuth', detail };
    }
    const explained = explainError(detail, status);
    return {
        status: 'error',
        code: 'modelConnectionFailed',
        ...(explained ? { detailKey: explained.valueKey } : {}),
        ...(detail ? { detail } : {}),
    };
}

async function fetchJsonChecked(
    transport: ReturnType<typeof modelTransport>,
    url: string,
    init: RequestInit,
    secret?: string,
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; body: string }> {
    const response = await transport(url, init);
    if (!response.ok) {
        const body = (await readBoundedText(response, 8_192)) ?? '';
        return { ok: false, status: response.status, body: redactSecret(body, secret) };
    }
    const text = await readBoundedText(response, MAX_MODEL_LIST_BYTES);
    if (text === null) return { ok: false, status: 413, body: 'Model catalog exceeded 12 MiB limit.' };
    try {
        return { ok: true, data: JSON.parse(text) };
    } catch {
        return { ok: false, status: 502, body: 'Provider returned non-JSON model catalog.' };
    }
}

async function mapWithConcurrency<T, R>(
    items: readonly T[],
    limit: number,
    worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    const results = new Array<R>(items.length);
    let cursor = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        for (;;) {
            const index = cursor++;
            if (index >= items.length) return;
            results[index] = await worker(items[index], index);
        }
    });
    await Promise.all(runners);
    return results;
}

async function enrichOllamaList(
    endpoint: string,
    origin: string,
    parsed: LocalModelInfo[],
    transport: ReturnType<typeof modelTransport>,
    catalogStore?: ModelCatalogStore,
): Promise<LocalModelInfo[]> {
    const chatModels = filterChatModels(parsed);
    let uncachedBudget = OLLAMA_MAX_UNCACHED_PROBES;
    return mapWithConcurrency(chatModels, OLLAMA_SHOW_CONCURRENCY, async (model) => {
        if (catalogStore && model.digest) {
            const cached = await catalogStore.getCachedOllamaDetail(endpoint, model.id, model.digest);
            if (cached) {
                return {
                    ...model,
                    ...(cached.contextWindow !== undefined ? { contextWindow: cached.contextWindow } : {}),
                    ...(cached.contextWindowReported ? { contextWindowReported: true } : {}),
                    ...(cached.supportsVision !== undefined ? { supportsVision: cached.supportsVision } : {}),
                    ...(cached.supportsTools !== undefined ? { supportsTools: cached.supportsTools } : {}),
                    ...(cached.supportsReasoning !== undefined ? { supportsReasoning: cached.supportsReasoning } : {}),
                };
            }
        }
        if (uncachedBudget <= 0) return model;
        uncachedBudget--;
        try {
            const showResp = await transport(`${origin}/api/show`, {
                method: 'POST',
                headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: model.id }),
                signal: AbortSignal.timeout(2_500),
            });
            if (!showResp.ok) {
                await showResp.body?.cancel().catch(() => undefined);
                return model;
            }
            const text = await readBoundedText(showResp, 512 * 1024);
            if (!text) return model;
            const detail = JSON.parse(text) as { model_info?: unknown; capabilities?: unknown };
            const contextWindow = ollamaContextLength(detail.model_info);
            const caps = Array.isArray(detail.capabilities)
                ? detail.capabilities.map((c) => String(c).toLowerCase())
                : [];
            return {
                ...model,
                ...(contextWindow !== undefined ? { contextWindow, contextWindowReported: true } : {}),
                ...(caps.length ? {
                    supportsVision: caps.includes('vision'),
                    supportsTools: caps.includes('tools'),
                    supportsReasoning: caps.includes('thinking') || caps.includes('reasoning'),
                } : {}),
            };
        } catch {
            return model;
        }
    });
}

function filterLmStudioChatModels(rawData: unknown, parsed: LocalModelInfo[]): LocalModelInfo[] {
    const rawModels = rawData && typeof rawData === 'object' ? (rawData as { models?: unknown }).models : undefined;
    if (!Array.isArray(rawModels)) return parsed;
    const llmIds = new Set(
        rawModels
            .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
            .filter((entry) => !entry.type || entry.type === 'llm')
            .map((entry) => (typeof entry.key === 'string' ? entry.key : typeof entry.id === 'string' ? entry.id : ''))
            .filter(Boolean),
    );
    const chatOnly = parsed.filter((m) => llmIds.has(m.id));
    return chatOnly.length > 0 ? chatOnly : parsed;
}

export interface InspectProviderOptions {
    catalogStore?: ModelCatalogStore;
    modelsDev?: ModelsDevCatalog | null;
    /** Persist freshly fetched models to `catalogStore`. Defaults to true when store is provided. */
    persist?: boolean;
}

export async function inspectProviderModels(
    endpoint: string,
    key?: string,
    options?: InspectProviderOptions,
): Promise<Reply> {
    if (isInsecureRemoteHttpEndpoint(endpoint)) {
        return { status: 'error', code: 'insecureEndpointHttp' };
    }
    if (!isAllowedModelEndpoint(endpoint, !!key)) {
        return { status: 'error', code: 'invalidEndpoint' };
    }
    const local = isLocalModelEndpoint(endpoint);
    if (isOfflineMode() && !local) {
        return { status: 'error', code: 'offlineBlocked', detailKey: 'errOffline' };
    }

    const catalogStore = options?.catalogStore;
    const modelsDevPromise: Promise<ModelsDevCatalog | null> = options?.modelsDev !== undefined
        ? Promise.resolve(options.modelsDev)
        : catalogStore
            ? (local
                ? catalogStore.ensureLoaded().then(() => catalogStore.peekModelsDevCatalog())
                : catalogStore.ensureModelsDevCatalog().catch(() => catalogStore.peekModelsDevCatalog()))
            : Promise.resolve(null);

    const finalize = async (infos: LocalModelInfo[]): Promise<Reply> => {
        const modelsDev = await modelsDevPromise;
        const providerId = providerIdForUrl(endpoint);
        const chatFiltered = filterChatModels(infos);
        const enriched = applyModelKnowledge(applyModelsDev(chatFiltered, modelsDev, providerId));
        const fetchedAt = Date.now();
        if (catalogStore && options?.persist !== false && enriched.length > 0) {
            await catalogStore.setEndpointCatalog(endpoint, enriched, fetchedAt).catch(() => undefined);
        }
        return buildModelsReply(enriched, key, {
            endpoint,
            modelsDev: null, // already enriched above
            cached: false,
            stale: false,
            fetchedAt,
        });
    };

    try {
        const base = new URL(endpoint);
        const transport = modelTransport(endpoint, !!key, { allowDiscoveryPaths: true });
        const timeoutMs = local ? 3_500 : 12_000;
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (key) headers.Authorization = `Bearer ${key}`;
        const init = (extra?: Record<string, string>): RequestInit => ({
            headers: extra ? { ...headers, ...extra } : headers,
            signal: AbortSignal.timeout(timeoutMs),
        });

        // Direct Anthropic API: requires `x-api-key` + `anthropic-version`, paginated via `after_id`.
        if (isAnthropicHost(endpoint)) {
            const anthropicHeaders: Record<string, string> = {
                Accept: 'application/json',
                'anthropic-version': '2023-06-01',
                ...(key ? { 'x-api-key': key } : {}),
            };
            const collected: LocalModelInfo[] = [];
            let afterId: string | undefined;
            for (let page = 0; page < 3; page++) {
                const url = new URL(`${normalizeBaseUrl(endpoint)}/models`);
                url.searchParams.set('limit', '1000');
                if (afterId) url.searchParams.set('after_id', afterId);
                const res = await fetchJsonChecked(transport, url.href, {
                    headers: anthropicHeaders,
                    signal: AbortSignal.timeout(timeoutMs),
                }, key);
                if (!res.ok) return errorReplyFromHttp(res.status, res.body, key);
                const parsed = parseModelList(res.data);
                if (parsed?.length) collected.push(...parsed);
                const payload = res.data as { has_more?: unknown; last_id?: unknown } | null;
                if (payload?.has_more === true && typeof payload.last_id === 'string' && payload.last_id) {
                    afterId = payload.last_id;
                } else {
                    break;
                }
            }
            if (!collected.length) {
                return { status: 'error', code: 'modelConnectionFailed', detail: 'Provider returned an empty or unrecognized model list.' };
            }
            return finalize(collected);
        }

        // OpenRouter's model catalog is public: verify credential on /key in parallel with /models.
        if (base.hostname.toLowerCase() === 'openrouter.ai') {
            const keyUrl = new URL('/api/v1/key', base.origin).href;
            const modelsUrl = `${normalizeBaseUrl(endpoint)}/models`;
            const [keyResult, modelsResult] = await Promise.all([
                transport(keyUrl, init()).then(async (resp) => {
                    if (!resp.ok) {
                        const body = (await readBoundedText(resp, 4_096)) ?? '';
                        return { ok: false as const, status: resp.status, body };
                    }
                    await resp.body?.cancel().catch(() => undefined);
                    return { ok: true as const };
                }),
                fetchJsonChecked(transport, modelsUrl, init(), key),
            ]);
            if (!keyResult.ok) return errorReplyFromHttp(keyResult.status, keyResult.body, key);
            if (!modelsResult.ok) return errorReplyFromHttp(modelsResult.status, modelsResult.body, key);
            const parsed = parseModelList(modelsResult.data);
            if (!parsed) {
                return { status: 'error', code: 'modelConnectionFailed', detail: 'Provider returned an empty or unrecognized model list.' };
            }
            return finalize(parsed);
        }

        // Google Gemini: use native `/v1beta/models` with `x-goog-api-key` header (no key in URL) + pagination.
        if (base.hostname.toLowerCase() === 'generativelanguage.googleapis.com') {
            const googleHeaders: Record<string, string> = {
                Accept: 'application/json',
                ...(key ? { 'x-goog-api-key': key } : {}),
            };
            const collected: LocalModelInfo[] = [];
            let pageToken: string | undefined;
            for (let page = 0; page < 5; page++) {
                const googleUrl = new URL('/v1beta/models', base.origin);
                googleUrl.searchParams.set('pageSize', '1000');
                if (pageToken) googleUrl.searchParams.set('pageToken', pageToken);
                const res = await fetchJsonChecked(transport, googleUrl.href, {
                    headers: googleHeaders,
                    signal: AbortSignal.timeout(timeoutMs),
                }, key);
                if (!res.ok) return errorReplyFromHttp(res.status, res.body, key);
                const parsed = parseModelList(res.data);
                if (parsed?.length) collected.push(...parsed);
                const next = (res.data as { nextPageToken?: unknown } | null)?.nextPageToken;
                if (typeof next === 'string' && next.trim()) pageToken = next.trim();
                else break;
            }
            return collected.length
                ? finalize(collected)
                : { status: 'error', code: 'modelConnectionFailed', detail: 'Provider returned an empty or unrecognized model list.' };
        }

        // LM Studio native endpoint on :1234 gives full context/capabilities metadata (LLMs only).
        if (local && base.port === '1234') {
            const native = await fetchJsonChecked(transport, `${base.origin}/api/v1/models`, init(), key).catch(() => null);
            if (native?.ok) {
                const parsed = parseModelList(native.data);
                if (parsed) return finalize(filterLmStudioChatModels(native.data, parsed));
            }
        }

        // Ollama native /api/tags + digest-cached /api/show on :11434 gives real context windows & capabilities.
        if (local && base.port === '11434') {
            const tags = await fetchJsonChecked(transport, `${base.origin}/api/tags`, init(), key).catch(() => null);
            if (tags?.ok) {
                const parsed = parseModelList(tags.data);
                if (parsed) {
                    const enriched = await enrichOllamaList(endpoint, base.origin, parsed, transport, catalogStore);
                    return finalize(enriched);
                }
            }
        }

        // Standard OpenAI-compatible /models (OpenAI, DeepSeek, Mistral, Kaya AI, Avalai,
        // GapGPT, Metis, Liara, ArvanCloud, Navaan, vLLM, llama.cpp, custom).
        const modelsUrl = `${normalizeBaseUrl(endpoint)}/models`;
        const res = await fetchJsonChecked(transport, modelsUrl, init(), key);
        if (!res.ok) {
            // Custom-port local fallback: try Ollama `/api/tags` or LM Studio `/api/v1/models`
            // if `/v1/models` isn't served on that port.
            if (local) {
                const tags = await fetchJsonChecked(transport, `${base.origin}/api/tags`, init(), key).catch(() => null);
                if (tags?.ok) {
                    const parsedTags = parseModelList(tags.data);
                    if (parsedTags) {
                        const enriched = await enrichOllamaList(endpoint, base.origin, parsedTags, transport, catalogStore);
                        return finalize(enriched);
                    }
                }
                const lms = await fetchJsonChecked(transport, `${base.origin}/api/v1/models`, init(), key).catch(() => null);
                if (lms?.ok) {
                    const parsedLms = parseModelList(lms.data);
                    if (parsedLms) return finalize(filterLmStudioChatModels(lms.data, parsedLms));
                }
            }
            return errorReplyFromHttp(res.status, res.body, key);
        }
        const parsed = parseModelList(res.data);
        if (!parsed) {
            return { status: 'error', code: 'modelConnectionFailed', detail: 'Provider returned an empty or unrecognized model list.' };
        }
        // Custom-port local Ollama/LM Studio enhancement: if `/v1/models` returned bare IDs
        // with no context window, opportunistically enrich via native local endpoints.
        if (local && parsed.every((m) => m.contextWindow === undefined) && base.port !== '11434' && base.port !== '1234') {
            const tags = await fetchJsonChecked(transport, `${base.origin}/api/tags`, init(), key).catch(() => null);
            if (tags?.ok) {
                const parsedTags = parseModelList(tags.data);
                if (parsedTags?.length) {
                    const enriched = await enrichOllamaList(endpoint, base.origin, parsedTags, transport, catalogStore);
                    return finalize(enriched);
                }
            }
            const lms = await fetchJsonChecked(transport, `${base.origin}/api/v1/models`, init(), key).catch(() => null);
            if (lms?.ok) {
                const parsedLms = parseModelList(lms.data);
                if (parsedLms?.length) return finalize(filterLmStudioChatModels(lms.data, parsedLms));
            }
        }
        return finalize(parsed);
    } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        const detail = redactSecret(raw, key);
        if (isOfflineMode() && !local) {
            return { status: 'error', code: 'offlineBlocked', detailKey: 'errOffline', detail };
        }
        const explained = explainError(detail);
        return {
            status: 'error',
            code: 'modelConnectionFailed',
            ...(explained ? { detailKey: explained.valueKey } : {}),
            ...(detail ? { detail } : {}),
        };
    }
}

export async function discoverDesktopLocalRuntimes(catalogStore?: ModelCatalogStore): Promise<Reply> {
    const found = await discoverLocalRuntimes();
    const runtimes: DiscoveredRuntime[] = [];
    for (const entry of found) {
        const filtered = filterChatModels(entry.models);
        if (catalogStore && filtered.length > 0) {
            await catalogStore.setEndpointCatalog(entry.connection.baseUrl, filtered).catch(() => undefined);
        }
        const catalog: ModelCatalogItem[] = [];
        for (const info of filtered) {
            const item = toCatalogItem(info);
            if (item) catalog.push(item);
            if (catalog.length >= 500) break;
        }
        runtimes.push({
            id: entry.connection.id,
            runtime: entry.connection.runtime,
            name: entry.connection.name,
            baseUrl: entry.connection.baseUrl,
            modelCount: filtered.length,
            models: catalog,
        });
    }
    return { status: 'discoveredRuntimes', runtimes };
}
