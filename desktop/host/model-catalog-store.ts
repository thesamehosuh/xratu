import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from './fs-retry';
import {
    fetchModelsDevCatalog,
    MODELS_DEV_RETRY_MS,
    MODELS_DEV_TTL_MS,
    MODELS_DEV_URL,
} from '../../packages/engine/src/local/localModelClient';
import {
    THINKING_LEVELS,
    type LocalModelInfo,
    type ThinkingLevel,
} from '../../packages/engine/src/local/localTypes';
import {
    applyModelKnowledge,
    applyModelsDev,
    cachedModelInfo,
    catalogEntryFor,
    MODEL_CATALOG_TTL_MS,
    modelsDevModelInfo,
    readModelCatalog,
    readModelsDevCache,
    serializeModelCatalog,
    serializeModelsDevCache,
    setCatalogEntry,
    type CatalogLookup,
    type ModelCatalog,
    type ModelsDevCatalog,
} from '../../packages/engine/src/local/modelMetadata';
import { knownModelKnowledge } from '../../packages/engine/src/modelKnowledge';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import type { ModelPrice } from '../../packages/engine/src/pricing';
import { baseUrlHost, providerIdForUrl } from '../../packages/engine/src/providerIdentity';
import type { CliEngineModelView } from '../shared/orchestration-contracts';
import { resolveModelContextWindow, type DesktopPrefs } from '../shared/workflow-contracts';
import { getProxyDispatcherForUrlAsync } from './network-policy';

const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);
const CLI_MODELS_TTL_MS = 30 * 60 * 1000;

interface StoredCliCatalog {
    version: 1;
    entries: Record<string, { fetchedAt: number; models: CliEngineModelView[] }>;
}

/**
 * Canonical catalog key for an endpoint URL.
 * Keeps distinct paths on the same host separate (e.g. `opencode.ai/zen/v1` vs
 * `opencode.ai/zen/go/v1`) while normalizing trailing slashes and casing.
 */
export function endpointCatalogKey(endpoint: string | null | undefined): string | null {
    const raw = (endpoint ?? '').trim();
    if (!raw) return null;
    try {
        const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
        const parsed = new URL(withScheme);
        const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase();
        return `${parsed.host.toLowerCase()}${cleanPath}`;
    } catch {
        return raw.toLowerCase().replace(/\/+$/, '') || null;
    }
}

async function atomicWriteText(filePath: string, content: string): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const temp = `${filePath}.${randomUUID()}.tmp`;
    try {
        const handle = await open(temp, 'wx', 0o600);
        try {
            await handle.writeFile(content, 'utf8');
            await handle.sync();
        } finally {
            await handle.close();
        }
        await renameWithRetry(temp, filePath);
    } finally {
        await rm(temp, { force: true }).catch(() => undefined);
    }
}

export interface ResolvedModelMetadata {
    contextWindow?: number;
    maxOutputTokens?: number;
    supportsVision?: boolean;
    supportsTools?: boolean;
    supportsReasoning?: boolean;
    reasoningLevels?: readonly ThinkingLevel[];
    pricing?: ModelPrice;
    source: 'override' | 'provider' | 'models.dev' | 'knowledge' | 'none';
}

export interface ModelCatalogStoreOptions {
    /** Injectable models.dev fetcher for deterministic unit tests. */
    fetchModelsDev?: (signal?: AbortSignal) => Promise<ModelsDevCatalog | null>;
    /** Injectable clock for deterministic TTL tests. */
    now?: () => number;
}

/**
 * Host-owned persistent cache for:
 *   1. Per-endpoint provider model catalogs (`model-catalog.json`, 6h TTL)
 *   2. The `models.dev` enrichment catalog (`models-dev.json`, 24h TTL, 10m retry backoff)
 *   3. Discovered CLI engine model lists (`cli-catalog.json`, 30m TTL)
 *
 * Also serves as the single authoritative metadata resolver for turns,
 * compaction, subagents, reasoning-effort guards, and spend pricing.
 */
export class ModelCatalogStore {
    private readonly catalogFile: string;
    private readonly modelsDevFile: string;
    private readonly cliCatalogFile: string;
    private readonly nowFn: () => number;
    private readonly fetchModelsDevFn: (signal?: AbortSignal) => Promise<ModelsDevCatalog | null>;

    private catalog: ModelCatalog = {};
    private catalogLoaded: Promise<void> | null = null;
    private catalogWriteQueue: Promise<unknown> = Promise.resolve();

    private modelsDev: ModelsDevCatalog | null = null;
    private modelsDevFetchedAt = 0;
    private modelsDevNextAttemptAt = 0;
    private modelsDevLoaded: Promise<void> | null = null;
    private modelsDevInFlight: Promise<ModelsDevCatalog | null> | null = null;

    private cliCatalog: StoredCliCatalog = { version: 1, entries: {} };
    private cliLoaded: Promise<void> | null = null;
    private cliWriteQueue: Promise<unknown> = Promise.resolve();

    constructor(dataDir: string, options?: ModelCatalogStoreOptions) {
        this.catalogFile = path.join(dataDir, 'model-catalog.json');
        this.modelsDevFile = path.join(dataDir, 'models-dev.json');
        this.cliCatalogFile = path.join(dataDir, 'cli-catalog.json');
        this.nowFn = options?.now ?? (() => Date.now());
        this.fetchModelsDevFn = options?.fetchModelsDev ?? (async (signal) => {
            const dispatcher = await getProxyDispatcherForUrlAsync(MODELS_DEV_URL, 'auto', {
                subsystem: 'threads',
                providerScope: 'foreign',
            }).catch(() => undefined);
            return fetchModelsDevCatalog(signal, undefined, dispatcher);
        });
    }

    /** Load persisted caches from disk once (safe to call concurrently). */
    async ensureLoaded(): Promise<void> {
        await Promise.all([
            this.ensureCatalogLoaded(),
            this.ensureModelsDevLoaded(),
            this.ensureCliCatalogLoaded(),
        ]);
    }

    /** Non-blocking startup warmup: hydrates disk caches and refreshes models.dev if stale. */
    warmup(hasRemoteConnections: boolean): void {
        void this.ensureLoaded().then(() => {
            if (!isOfflineMode() && hasRemoteConnections) {
                void this.ensureModelsDevCatalog().catch(() => undefined);
            }
        }).catch(() => undefined);
    }

    private ensureCatalogLoaded(): Promise<void> {
        return (this.catalogLoaded ??= this.loadCatalogFromDisk());
    }

    private async loadCatalogFromDisk(): Promise<void> {
        try {
            const raw = await readFile(this.catalogFile, 'utf8');
            const loaded = readModelCatalog(raw);
            // Preserve entries that may have been written before disk load completed.
            this.catalog = { ...loaded, ...this.catalog };
        } catch {
            // Missing or unreadable cache starts empty.
        }
    }

    private persistCatalog(): Promise<void> {
        const snapshot = serializeModelCatalog(this.catalog);
        const task = this.catalogWriteQueue.then(() => atomicWriteText(this.catalogFile, snapshot).catch(() => undefined));
        this.catalogWriteQueue = task.catch(() => undefined);
        return task;
    }

    private ensureModelsDevLoaded(): Promise<void> {
        return (this.modelsDevLoaded ??= this.loadModelsDevFromDisk());
    }

    private async loadModelsDevFromDisk(): Promise<void> {
        try {
            const raw = await readFile(this.modelsDevFile, 'utf8');
            const parsed = readModelsDevCache(raw, this.nowFn());
            if (!parsed || this.modelsDev) return;
            this.modelsDev = parsed.catalog;
            this.modelsDevFetchedAt = parsed.fetchedAt;
        } catch {
            // Missing or corrupt cache will trigger a fresh fetch when needed.
        }
    }

    private async persistModelsDev(): Promise<void> {
        if (!this.modelsDev) return;
        const payload = serializeModelsDevCache({
            fetchedAt: this.modelsDevFetchedAt,
            catalog: this.modelsDev,
        });
        await atomicWriteText(this.modelsDevFile, payload).catch(() => undefined);
    }

    /**
     * Return the `models.dev` catalog, refreshing at most once per 24h TTL.
     * Serves stale cache while offline or when fetch fails, with a 10m retry backoff.
     */
    async ensureModelsDevCatalog(options?: { force?: boolean; signal?: AbortSignal }): Promise<ModelsDevCatalog | null> {
        await this.ensureModelsDevLoaded();
        if (isOfflineMode()) return this.modelsDev;
        const now = this.nowFn();
        if (!options?.force && this.modelsDev && now - this.modelsDevFetchedAt < MODELS_DEV_TTL_MS) {
            return this.modelsDev;
        }
        if (!options?.force && now < this.modelsDevNextAttemptAt) {
            return this.modelsDev;
        }
        if (this.modelsDevInFlight) return this.modelsDevInFlight;

        const run = (async (): Promise<ModelsDevCatalog | null> => {
            try {
                const fetched = await this.fetchModelsDevFn(options?.signal);
                if (!fetched) {
                    this.modelsDevNextAttemptAt = this.nowFn() + MODELS_DEV_RETRY_MS;
                    return this.modelsDev;
                }
                this.modelsDev = fetched;
                this.modelsDevFetchedAt = this.nowFn();
                this.modelsDevNextAttemptAt = 0;
                await this.persistModelsDev();
                return fetched;
            } catch {
                this.modelsDevNextAttemptAt = this.nowFn() + MODELS_DEV_RETRY_MS;
                return this.modelsDev;
            } finally {
                this.modelsDevInFlight = null;
            }
        })();
        this.modelsDevInFlight = run;
        return run;
    }

    /** Synchronous peek at the currently loaded `models.dev` catalog (never triggers network). */
    peekModelsDevCatalog(): ModelsDevCatalog | null {
        return this.modelsDev;
    }

    /** Enrich a list of provider-reported models with `models.dev` and `modelKnowledge`. */
    enrichModels(models: LocalModelInfo[], endpoint: string): LocalModelInfo[] {
        const providerId = providerIdForUrl(endpoint);
        return applyModelKnowledge(applyModelsDev(models, this.modelsDev, providerId));
    }

    /** Look up a cached provider catalog by endpoint (with legacy host fallback). */
    async getEndpointCatalog(
        endpoint: string,
        ttlMs = MODEL_CATALOG_TTL_MS,
    ): Promise<CatalogLookup | null> {
        await this.ensureCatalogLoaded();
        const now = this.nowFn();
        const key = endpointCatalogKey(endpoint);
        if (key) {
            const exact = catalogEntryFor(this.catalog, key, now, ttlMs);
            if (exact) return exact;
        }
        const host = baseUrlHost(endpoint);
        if (host && host !== key) {
            return catalogEntryFor(this.catalog, host, now, ttlMs);
        }
        return null;
    }

    /** Persist a freshly fetched provider model list under its canonical endpoint key. */
    async setEndpointCatalog(endpoint: string, models: LocalModelInfo[], fetchedAt = this.nowFn()): Promise<void> {
        await this.ensureCatalogLoaded();
        const key = endpointCatalogKey(endpoint);
        if (!key || !models.length) return;
        this.catalog = setCatalogEntry(this.catalog, key, models, fetchedAt);
        await this.persistCatalog();
    }

    /** Remove cached catalog for an endpoint (e.g. when a connection is edited or deleted). */
    async clearEndpointCatalog(endpoint: string): Promise<void> {
        await this.ensureCatalogLoaded();
        const key = endpointCatalogKey(endpoint);
        const host = baseUrlHost(endpoint);
        let changed = false;
        const copy = { ...this.catalog };
        if (key && key in copy) {
            delete copy[key];
            changed = true;
        }
        if (host && host in copy) {
            delete copy[host];
            changed = true;
        }
        if (changed) {
            this.catalog = copy;
            await this.persistCatalog();
        }
    }

    /**
     * Synchronous lookup of one cached model entry (tries canonical endpoint key,
     * then legacy bare host key, then any stored endpoint on that host - e.g. when
     * UsageLedger queries by bare host `openrouter.ai` while the catalog is stored
     * under `openrouter.ai/api/v1`).
     */
    getCachedModelSync(endpoint: string | null | undefined, modelId: string): LocalModelInfo | null {
        if (!endpoint || !modelId) return null;
        const key = endpointCatalogKey(endpoint);
        const exact = key ? cachedModelInfo(this.catalog, key, modelId) : null;
        if (exact) return exact;
        const host = baseUrlHost(endpoint);
        if (host && host !== key) {
            const byHost = cachedModelInfo(this.catalog, host, modelId);
            if (byHost) return byHost;
        }
        if (host) {
            const prefix = `${host}/`;
            for (const storedKey of Object.keys(this.catalog)) {
                if (storedKey.startsWith(prefix)) {
                    const hit = cachedModelInfo(this.catalog, storedKey, modelId);
                    if (hit) return hit;
                }
            }
        }
        return null;
    }

    /**
     * Reuse previously probed Ollama `/api/show` metadata when a model's blob `digest`
     * has not changed, avoiding redundant N+1 detail calls on every refresh.
     */
    async getCachedOllamaDetail(
        endpoint: string,
        modelId: string,
        digest?: string,
    ): Promise<LocalModelInfo | null> {
        if (!digest) return null;
        await this.ensureCatalogLoaded();
        const cached = this.getCachedModelSync(endpoint, modelId);
        if (!cached || cached.digest !== digest) return null;
        if (cached.contextWindowReported || cached.supportsVision !== undefined || cached.supportsTools !== undefined) {
            return cached;
        }
        return null;
    }

    /**
     * Unified metadata resolver with strict precedence:
     *   1. User per-model / global override (`desktopPrefs`)
     *   2. Provider-reported cached catalog entry
     *   3. `models.dev` catalog (exact provider → vendor prefix → cross-provider inference)
     *   4. Cached catalog entry (non-reported fallback)
     *   5. Curated `knownModelKnowledge` table
     */
    resolveModelMetadata(opts: {
        endpoint?: string | null;
        providerId?: string | null;
        engineId?: 'xratu' | 'opencode' | 'claude' | 'codex';
        model: string;
        prefs?: Pick<DesktopPrefs, 'contextWindowOverride' | 'modelContextOverrides'>;
    }): ResolvedModelMetadata {
        const model = opts.model.trim();
        const providerId = opts.providerId?.trim() || (opts.endpoint ? providerIdForUrl(opts.endpoint) : undefined);
        const cached = opts.endpoint ? this.getCachedModelSync(opts.endpoint, model) : null;
        const md = modelsDevModelInfo(this.modelsDev, providerId, model);
        const knowledge = knownModelKnowledge(model);

        const overrideWindow = opts.prefs
            ? resolveModelContextWindow(opts.prefs, {
                engineId: opts.engineId ?? 'xratu',
                providerId,
                modelId: model,
            })
            : undefined;

        let contextWindow: number | undefined;
        let source: ResolvedModelMetadata['source'] = 'none';
        if (overrideWindow !== undefined) {
            contextWindow = overrideWindow;
            source = 'override';
        } else if (cached?.contextWindowReported && cached.contextWindow) {
            contextWindow = cached.contextWindow;
            source = 'provider';
        } else if (md?.contextWindow) {
            contextWindow = md.contextWindow;
            source = 'models.dev';
        } else if (cached?.contextWindow) {
            contextWindow = cached.contextWindow;
            source = 'provider';
        } else if (knowledge?.contextWindow) {
            contextWindow = knowledge.contextWindow;
            source = 'knowledge';
        }

        const maxOutputTokens = cached?.maxOutputTokens
            ?? md?.maxOutputTokens
            ?? knowledge?.maxOutputTokens;

        const supportsVision = cached?.supportsVision
            ?? md?.supportsVision
            ?? knowledge?.supportsVision;

        const supportsTools = cached?.supportsTools
            ?? md?.supportsTools
            ?? knowledge?.supportsTools;

        const supportsReasoning = cached?.supportsReasoning
            ?? md?.supportsReasoning
            ?? knowledge?.supportsReasoning;

        const reasoningLevels = supportsReasoning === false
            ? undefined
            : (cached?.reasoningLevels?.length
                ? cached.reasoningLevels
                : md?.reasoningLevels?.length
                    ? md.reasoningLevels
                    : knowledge?.reasoningLevels);

        const rawPricing = cached?.pricing ?? md?.pricing;
        const pricing: ModelPrice | undefined = rawPricing
            ? {
                input: rawPricing.input,
                output: rawPricing.output,
                ...(rawPricing.cachedInput !== undefined ? { cachedInput: rawPricing.cachedInput } : {}),
                ...(rawPricing.cachedInputWrite !== undefined ? { cachedInputWrite: rawPricing.cachedInputWrite } : {}),
                currency: 'USD',
            }
            : undefined;

        return {
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
            ...(supportsVision !== undefined ? { supportsVision } : {}),
            ...(supportsTools !== undefined ? { supportsTools } : {}),
            ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
            ...(reasoningLevels?.length ? { reasoningLevels } : {}),
            ...(pricing ? { pricing } : {}),
            source,
        };
    }

    /**
     * Validate a requested reasoning effort against known model capabilities.
     * Drops the parameter when the model explicitly does not support reasoning
     * or advertises a level set that excludes the requested value - avoiding a
     * wasted 400 round-trip.
     */
    resolveReasoningEffort(
        level: string | null | undefined,
        opts: { endpoint?: string | null; providerId?: string | null; model: string },
    ): ThinkingLevel | undefined {
        const clean = level?.trim().toLowerCase();
        if (!clean || !THINKING_LEVEL_SET.has(clean)) return undefined;
        const meta = this.resolveModelMetadata(opts);
        if (meta.supportsReasoning === false) return undefined;
        if (meta.reasoningLevels?.length && !meta.reasoningLevels.includes(clean as ThinkingLevel)) {
            return undefined;
        }
        return clean as ThinkingLevel;
    }

    /** Look up live provider or `models.dev` USD pricing for spend accounting. */
    resolveProviderPrice(endpoint: string | null | undefined, model: string): ModelPrice | null {
        const meta = this.resolveModelMetadata({ endpoint, model });
        return meta.pricing ?? null;
    }

    // ── CLI engine discovered model cache (e.g. OpenCode CLI) ───────────────

    private ensureCliCatalogLoaded(): Promise<void> {
        return (this.cliLoaded ??= this.loadCliCatalogFromDisk());
    }

    private async loadCliCatalogFromDisk(): Promise<void> {
        try {
            const raw = JSON.parse(await readFile(this.cliCatalogFile, 'utf8')) as Partial<StoredCliCatalog>;
            if (raw && raw.version === 1 && raw.entries && typeof raw.entries === 'object') {
                this.cliCatalog = { version: 1, entries: { ...raw.entries, ...this.cliCatalog.entries } };
            }
        } catch {
            // Starts empty.
        }
    }

    async getCliModels(
        key: string,
        ttlMs = CLI_MODELS_TTL_MS,
    ): Promise<{ models: CliEngineModelView[]; fetchedAt: number; stale: boolean } | null> {
        await this.ensureCliCatalogLoaded();
        const entry = this.cliCatalog.entries[key];
        if (!entry || !Array.isArray(entry.models) || entry.models.length === 0) return null;
        return {
            models: entry.models,
            fetchedAt: entry.fetchedAt,
            stale: this.nowFn() - entry.fetchedAt > ttlMs,
        };
    }

    async setCliModels(key: string, models: CliEngineModelView[]): Promise<void> {
        await this.ensureCliCatalogLoaded();
        if (!models.length) {
            await this.clearCliModels(key);
            return;
        }
        this.cliCatalog.entries[key] = { fetchedAt: this.nowFn(), models };
        const snapshot = JSON.stringify(this.cliCatalog);
        const task = this.cliWriteQueue.then(() => atomicWriteText(this.cliCatalogFile, snapshot).catch(() => undefined));
        this.cliWriteQueue = task.catch(() => undefined);
        await task;
    }

    async clearCliModels(key: string): Promise<void> {
        await this.ensureCliCatalogLoaded();
        if (!(key in this.cliCatalog.entries)) return;
        delete this.cliCatalog.entries[key];
        const snapshot = JSON.stringify(this.cliCatalog);
        const task = this.cliWriteQueue.then(() => atomicWriteText(this.cliCatalogFile, snapshot).catch(() => undefined));
        this.cliWriteQueue = task.catch(() => undefined);
        await task;
    }
}
