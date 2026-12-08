/**
 * Local model discovery + capability probing.
 * Ported from Xratu extension `src/local/localModelClient.ts`.
 */

import { type LocalModelInfo, type LocalModelConnection } from './localTypes';
import { isLikelyLocalUrl } from '../endpointGuard';
import { proxyFetch } from '../proxyFetch';
import { providerIdForUrl } from '../providerIdentity';
import { normalizeBaseUrl } from './baseUrl';
import { applyModelKnowledge, applyModelsDev, normalizeModelsDevDoc, parseModelList, type ModelsDevCatalog } from './modelMetadata';

export interface DiscoveredLocalModel {
    connection: LocalModelConnection;
    models: LocalModelInfo[];
    supportsTools: boolean;
    supportsVision: boolean;
}

interface LocalRuntimePreset {
    runtime: LocalModelConnection['runtime'];
    name: string;
    baseUrl: string;
    apiPath?: string;
}

export const LOCAL_RUNTIME_PRESETS: LocalRuntimePreset[] = [
    { runtime: 'ollama', name: 'Ollama', baseUrl: 'http://localhost:11434/v1' },
    { runtime: 'lm-studio', name: 'LM Studio', baseUrl: 'http://localhost:1234/v1' },
    { runtime: 'vllm', name: 'vLLM', baseUrl: 'http://localhost:8000/v1' },
    { runtime: 'llama.cpp', name: 'llama.cpp', baseUrl: 'http://localhost:8080/v1' },
];

export const MODELS_DEV_URL = 'https://models.dev/api.json';
export const MODELS_DEV_TTL_MS = 24 * 60 * 60 * 1000;
export const MODELS_DEV_RETRY_MS = 10 * 60 * 1000;
export const MODELS_DEV_TIMEOUT_MS = 12_000;
const MODELS_DEV_MAX_BYTES = 16 * 1024 * 1024;
const MAX_DISCOVERY_JSON_BYTES = 16 * 1024 * 1024;

async function readBoundedResponseText(
    response: Response,
    maxBytes: number,
    signal: AbortSignal,
): Promise<string | null> {
    if (signal.aborted) {
        await response.body?.cancel().catch(() => undefined);
        return null;
    }
    if (response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let size = 0;
        let acc = '';
        const onAbort = () => { void reader.cancel().catch(() => undefined); };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
            for (;;) {
                if (signal.aborted) return null;
                const { done, value } = await reader.read();
                if (signal.aborted) return null;
                if (done) break;
                size += value.byteLength;
                if (size > maxBytes) return null;
                acc += decoder.decode(value, { stream: true });
            }
            acc += decoder.decode();
            return acc;
        } finally {
            signal.removeEventListener('abort', onAbort);
            await reader.cancel().catch(() => undefined);
            try { reader.releaseLock(); } catch { /* already released */ }
        }
    }
    let onAbortRef: (() => void) | undefined;
    try {
        const text = await Promise.race([
            response.text(),
            new Promise<never>((_, reject) => {
                if (signal.aborted) { reject(new Error('Aborted')); return; }
                onAbortRef = () => reject(new Error('Aborted'));
                signal.addEventListener('abort', onAbortRef, { once: true });
            }),
        ]);
        if (Buffer.byteLength(text, 'utf8') > maxBytes) return null;
        return text;
    } finally {
        if (onAbortRef) signal.removeEventListener('abort', onAbortRef);
    }
}

export async function fetchModelsDevCatalog(
    signal?: AbortSignal,
    timeoutMs = MODELS_DEV_TIMEOUT_MS,
    dispatcher?: unknown,
    transport: typeof proxyFetch = proxyFetch,
): Promise<ModelsDevCatalog | null> {
    if (signal?.aborted) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
        const init: RequestInit = {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: controller.signal,
        };
        const response = await transport(MODELS_DEV_URL, dispatcher ? ({ ...init, dispatcher } as RequestInit) : init);
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return null;
        }
        const rawText = await readBoundedResponseText(response, MODELS_DEV_MAX_BYTES, controller.signal);
        if (rawText === null) return null;
        const catalog = normalizeModelsDevDoc(JSON.parse(rawText));
        return Object.keys(catalog).length ? catalog : null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

async function fetchJson(
    url: string,
    signal?: AbortSignal,
    timeoutMs = 1800,
    apiKey?: string | null,
    dispatcher?: unknown,
    extraHeaders?: Record<string, string> | null,
    transport: typeof proxyFetch = proxyFetch,
// eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
    if (signal?.aborted) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
        const init: RequestInit & { dispatcher?: unknown } = {
            method: 'GET',
            headers: {
                Accept: 'application/json',
                ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
                ...(extraHeaders ?? {}),
            },
            signal: controller.signal,
            ...(dispatcher ? { dispatcher } : {}),
        };
        const response = await transport(url, init);
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return null;
        }
        const rawText = await readBoundedResponseText(response, MAX_DISCOVERY_JSON_BYTES, controller.signal);
        if (rawText === null) return null;
        return JSON.parse(rawText);
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

function isGoogleGenerativeHost(baseUrl: string): boolean {
    try {
        const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(baseUrl.trim()) ? baseUrl.trim() : `http://${baseUrl.trim()}`).hostname.toLowerCase();
        return host === 'generativelanguage.googleapis.com';
    } catch {
        return false;
    }
}

function googleModelsUrl(apiKey?: string | null): string {
    const base = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000';
    return apiKey ? `${base}&key=${encodeURIComponent(apiKey)}` : base;
}

function originOf(baseUrl: string): string | null {
    const raw = baseUrl.trim();
    try {
        return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`).origin;
    } catch {
        return null;
    }
}

function isLoopbackRuntime(baseUrl: string, port: number): boolean {
    const origin = originOf(baseUrl);
    if (!origin) return false;
    try {
        const host = new URL(origin);
        const name = host.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        return (name === 'localhost' || name === '127.0.0.1' || name === '::1') && host.port === String(port);
    } catch {
        return false;
    }
}

async function postJson(
    url: string,
    body: unknown,
    signal?: AbortSignal,
    timeoutMs = 2500,
    dispatcher?: unknown,
    transport: typeof proxyFetch = proxyFetch,
// eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
    if (signal?.aborted) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
        const init: RequestInit & { dispatcher?: unknown } = {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: controller.signal,
            ...(dispatcher ? { dispatcher } : {}),
        };
        const response = await transport(url, init);
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return null;
        }
        const rawText = await readBoundedResponseText(response, MAX_DISCOVERY_JSON_BYTES, controller.signal);
        if (rawText === null) return null;
        return JSON.parse(rawText);
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function ollamaContextLength(modelInfo: any): number | undefined {
    if (!modelInfo || typeof modelInfo !== 'object') return undefined;
    let best: number | undefined;
    for (const [key, value] of Object.entries(modelInfo)) {
        if (!key.toLowerCase().endsWith('context_length')) continue;
        const n = Number(value);
        if (Number.isFinite(n) && n >= 1024 && n <= 10_000_000) {
            if (best === undefined || n > best) best = Math.floor(n);
        }
    }
    return best;
}

async function enrichOllamaModels(
    origin: string,
    models: LocalModelInfo[],
    signal?: AbortSignal,
    transport: typeof proxyFetch = proxyFetch,
): Promise<LocalModelInfo[]> {
    const MAX_DETAIL_PROBES = 20;
    return Promise.all(models.map(async (model, index) => {
        if (index >= MAX_DETAIL_PROBES) return model;
        const detail = await postJson(`${origin}/api/show`, { model: model.id }, signal, 2500, undefined, transport);
        if (!detail) return model;
        const contextWindow = ollamaContextLength(detail.model_info);
        const caps: string[] = Array.isArray(detail.capabilities)
            ? detail.capabilities.map((c: unknown) => String(c).toLowerCase())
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
    }));
}

export async function probeLocalEndpoint(
    baseUrl: string,
    signal?: AbortSignal,
    apiKey?: string | null,
    dispatcher?: unknown,
    modelsDev?: ModelsDevCatalog | null,
    extraHeaders?: Record<string, string> | null,
    transport: typeof proxyFetch = proxyFetch,
): Promise<{ models: LocalModelInfo[] } | null> {
    const rawBase = baseUrl.trim().replace(/\/+$/, '');
    const proxy = isLikelyLocalUrl(baseUrl) ? undefined : dispatcher;
    const providerId = providerIdForUrl(baseUrl);
    const withFallbacks = (models: LocalModelInfo[]): LocalModelInfo[] =>
        applyModelKnowledge(applyModelsDev(models, modelsDev, providerId));

    const probeTimeoutMs = isLikelyLocalUrl(baseUrl) ? 1800 : 10_000;
    const origin = originOf(rawBase);

    if (isGoogleGenerativeHost(baseUrl)) {
        const google = await fetchJson(googleModelsUrl(apiKey), signal, probeTimeoutMs, null, proxy, null, transport);
        const parsed = parseModelList(google);
        if (parsed) return { models: withFallbacks(parsed) };
    }

    if (origin && isLoopbackRuntime(rawBase, 1234)) {
        const native = await fetchJson(`${origin}/api/v1/models`, signal, probeTimeoutMs, apiKey, proxy, null, transport);
        const parsed = parseModelList(native);
        if (parsed) {
            if (Array.isArray(native?.models)) {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const llms = native.models.filter((m: any) => !m?.type || m.type === 'llm');
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const ids = new Set(llms.map((m: any) => m?.key ?? m?.id));
                const chatOnly = parsed.filter((m) => ids.has(m.id));
                if (chatOnly.length) return { models: withFallbacks(chatOnly) };
            } else {
                return { models: withFallbacks(parsed) };
            }
        }
    }

    if (origin && isLoopbackRuntime(rawBase, 11434)) {
        const tags = await fetchJson(`${origin}/api/tags`, signal, probeTimeoutMs, apiKey, proxy, null, transport);
        const parsedTags = parseModelList(tags);
        if (parsedTags) {
            const enriched = await enrichOllamaModels(origin, parsedTags, signal, transport);
            return { models: withFallbacks(enriched) };
        }
    }

    let modelsUrl: string;
    try {
        modelsUrl = `${normalizeBaseUrl(baseUrl)}/models`;
    } catch {
        return null;
    }
    const openai = await fetchJson(modelsUrl, signal, probeTimeoutMs, apiKey, proxy, extraHeaders, transport);
    const parsed = parseModelList(openai);
    if (parsed) return { models: withFallbacks(parsed) };

    const tagsBase = isLoopbackRuntime(rawBase, 11434) ? (origin ?? rawBase) : rawBase;
    const ollama = await fetchJson(`${tagsBase}/api/tags`, signal, probeTimeoutMs, apiKey, proxy, null, transport);
    const parsedOllama = parseModelList(ollama);
    if (parsedOllama) return { models: withFallbacks(parsedOllama) };

    return null;
}

export async function discoverLocalRuntimes(
    signal?: AbortSignal,
): Promise<DiscoveredLocalModel[]> {
    const probes = await Promise.all(LOCAL_RUNTIME_PRESETS.map(async (preset) => {
        const probed = await probeLocalEndpoint(preset.baseUrl, signal);
        if (!probed) return null;
        const connection: LocalModelConnection = {
            id: `local-${preset.runtime}`,
            runtime: preset.runtime,
            name: preset.name,
            baseUrl: preset.baseUrl,
            apiKey: null,
            model: probed.models[0]?.id,
        };
        const capabilities = inferCapabilities(preset.runtime, probed.models);
        return { connection, models: probed.models, ...capabilities };
    }));
    return probes.filter((x): x is DiscoveredLocalModel => x !== null);
}

export async function probeCustomEndpoint(
    baseUrl: string,
    signal?: AbortSignal,
    apiKey?: string | null,
    dispatcher?: unknown,
    modelsDev?: ModelsDevCatalog | null,
    extraHeaders?: Record<string, string> | null,
): Promise<DiscoveredLocalModel | null> {
    const probed = await probeLocalEndpoint(baseUrl, signal, apiKey, dispatcher, modelsDev, extraHeaders);
    if (!probed) return null;

    const connection: LocalModelConnection = {
        id: `local-custom-${Date.now().toString(36)}`,
        runtime: 'custom',
        name: 'Custom',
        baseUrl,
        apiKey: null,
        model: probed.models[0]?.id,
    };

    const capabilities = inferCapabilities('custom', probed.models);
    return { connection, models: probed.models, ...capabilities };
}

function inferCapabilities(
    _runtime: LocalModelConnection['runtime'],
    models: LocalModelInfo[],
): { supportsTools: boolean; supportsVision: boolean } {
    const ids = models.map((m) => m.id.toLowerCase()).join(' ');
    const visionHints = ['vision', 'vl', 'multimodal', 'llava', 'qwen2-vl', 'qwen-vl', 'minicpm', 'bakllava', 'moondream'];
    const supportsVision = visionHints.some((hint) => ids.includes(hint));
    const noToolHints = ['instruct', 'base', 'pretrain'];
    const supportsTools = !noToolHints.some((hint) => ids.includes(hint));
    return { supportsTools, supportsVision };
}

export function modelIsLikelyVision(modelId: string): boolean {
    const id = modelId.toLowerCase();
    const visionHints = ['vision', 'vl', 'multimodal', 'llava', 'qwen2-vl', 'qwen-vl', 'minicpm', 'bakllava', 'moondream'];
    return visionHints.some((hint) => id.includes(hint));
}

export function modelLikelySupportsTools(modelId: string): boolean {
    const id = modelId.toLowerCase();
    const noToolHints = ['instruct-only', 'base-', '-pretrain'];
    return !noToolHints.some((hint) => id.includes(hint));
}
