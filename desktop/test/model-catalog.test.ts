import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { normalizeModelsDevDoc } from '../../packages/engine/src/local/modelMetadata';
import { setOfflineMode } from '../../packages/engine/src/networkPolicy';
import { endpointCatalogKey, ModelCatalogStore } from '../host/model-catalog-store';
import { buildModelsReply, inspectProviderModels } from '../host/model-connection';
import { UsageLedger } from '../host/usage-ledger';
import { defaultDesktopPrefs, modelContextOverrideId } from '../shared/workflow-contracts';

test('ModelCatalogStore persists catalogs, respects TTL, and resolves unified precedence + pricing', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-catalog-'));
    try {
        let now = 1_000_000;
        let mdFetches = 0;
        const mdDoc = normalizeModelsDevDoc({
            openai: {
                models: {
                    'gpt-5.4': {
                        name: 'GPT-5.4',
                        limit: { context: 400_000, output: 128_000 },
                        modalities: { input: ['text', 'image'] },
                        tool_call: true,
                        reasoning: true,
                        reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high'] }],
                        cost: { input: 2.5, output: 15, cache_read: 0.25 },
                    },
                    'gpt-4o-custom': {
                        limit: { context: 128_000, output: 16_384 },
                        tool_call: true,
                        reasoning: false,
                        cost: { input: 2, output: 8 },
                    },
                },
            },
        });

        // Endpoint key separates distinct paths on the same host (Zen vs Go).
        assert.notEqual(
            endpointCatalogKey('https://opencode.ai/zen/v1'),
            endpointCatalogKey('https://opencode.ai/zen/go/v1'),
        );

        const store = new ModelCatalogStore(dir, {
            now: () => now,
            fetchModelsDev: async () => {
                mdFetches++;
                return mdDoc;
            },
        });
        await store.ensureModelsDevCatalog();
        assert.equal(mdFetches, 1);

        // Second call within 24h TTL uses in-memory cache without re-fetching.
        await store.ensureModelsDevCatalog();
        assert.equal(mdFetches, 1);

        // Persist a provider catalog with live pricing & context window.
        await store.setEndpointCatalog('https://openrouter.ai/api/v1', [
            {
                id: 'custom/live-model',
                contextWindow: 512_000,
                contextWindowReported: true,
                maxOutputTokens: 32_000,
                supportsVision: true,
                supportsTools: true,
                supportsReasoning: true,
                reasoningLevels: ['low', 'high'],
                pricing: { input: 4, output: 12, cachedInput: 0.5 },
            },
            {
                id: 'custom/no-think',
                contextWindow: 65_536,
                contextWindowReported: true,
                supportsReasoning: false,
            },
        ], now);

        // Reload in a brand new store instance to verify disk persistence.
        const reloaded = new ModelCatalogStore(dir, {
            now: () => now,
            fetchModelsDev: async () => {
                mdFetches++;
                return mdDoc;
            },
        });
        await reloaded.ensureLoaded();
        const cached = await reloaded.getEndpointCatalog('https://openrouter.ai/api/v1');
        assert.ok(cached);
        assert.equal(cached.stale, false);
        assert.equal(cached.models.length, 2);

        // Provider-reported window beats knowledge fallback; user per-provider override beats all.
        const metaLive = reloaded.resolveModelMetadata({
            endpoint: 'https://openrouter.ai/api/v1',
            model: 'custom/live-model',
            prefs: defaultDesktopPrefs,
        });
        assert.equal(metaLive.contextWindow, 512_000);
        assert.equal(metaLive.maxOutputTokens, 32_000);
        assert.equal(metaLive.source, 'provider');

        const prefsWithOverride = {
            ...defaultDesktopPrefs,
            modelContextOverrides: [
                {
                    id: modelContextOverrideId('xratu', 'custom/live-model', 'openrouter'),
                    engineId: 'xratu' as const,
                    providerId: 'openrouter',
                    modelId: 'custom/live-model',
                    contextWindow: 1_000_000,
                },
            ],
        };
        const metaOverridden = reloaded.resolveModelMetadata({
            endpoint: 'https://openrouter.ai/api/v1',
            model: 'custom/live-model',
            prefs: prefsWithOverride,
        });
        assert.equal(metaOverridden.contextWindow, 1_000_000);
        assert.equal(metaOverridden.source, 'override');

        // Reasoning guard drops unsupported levels and non-reasoning models.
        assert.equal(reloaded.resolveReasoningEffort('high', { endpoint: 'https://openrouter.ai/api/v1', model: 'custom/live-model' }), 'high');
        assert.equal(reloaded.resolveReasoningEffort('xhigh', { endpoint: 'https://openrouter.ai/api/v1', model: 'custom/live-model' }), undefined);
        assert.equal(reloaded.resolveReasoningEffort('high', { endpoint: 'https://openrouter.ai/api/v1', model: 'custom/no-think' }), undefined);
        assert.equal(reloaded.resolveReasoningEffort('high', { endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-custom' }), undefined);

        // UsageLedger receives live provider pricing from ModelCatalogStore.
        const ledger = new UsageLedger(dir, (ep, model) => reloaded.resolveProviderPrice(ep, model));
        await ledger.record({
            model: 'custom/live-model',
            endpoint: 'https://openrouter.ai/api/v1',
            inputTokens: 1_000_000,
            outputTokens: 500_000,
        });
        const usageState = await ledger.getState();
        // 1M * $4 + 0.5M * $12 = $10
        assert.equal(usageState.allTime.USD, 10);
        assert.equal(usageState.rates[0].source, 'provider');

        // Stale flag flips after 6h TTL; offline mode serves stale models.dev without fetching.
        now += 7 * 60 * 60 * 1000;
        const staleEntry = await reloaded.getEndpointCatalog('https://openrouter.ai/api/v1');
        assert.equal(staleEntry?.stale, true);

        setOfflineMode(true);
        try {
            const offlineMd = await reloaded.ensureModelsDevCatalog({ force: true });
            assert.ok(offlineMd);
            assert.equal(mdFetches, 1);
        } finally {
            setOfflineMode(false);
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('buildModelsReply handles >300 models, filters non-chat IDs, and sanitizes fields individually', () => {
    const raw = [];
    for (let i = 0; i < 420; i++) {
        raw.push({
            id: `vendor/chat-model-${String(i).padStart(3, '0')}`,
            ownedBy: 'vendor',
            contextWindow: 128_000,
            contextWindowReported: true,
            maxOutputTokens: i === 0 ? 64 : 16_384, // i===0 has below-min maxOutputTokens; other fields must survive!
            supportsVision: true,
            supportsReasoning: true,
            reasoningLevels: ['low', 'high'] as Array<'low' | 'high'>,
            pricing: { input: 1, output: 2 },
        });
    }
    raw.push(
        { id: 'openai/text-embedding-3-large', contextWindow: 8192 },
        { id: 'openai/whisper-1' },
        { id: 'openai/dall-e-3' },
    );

    const reply = buildModelsReply(raw);
    assert.equal(reply.status, 'models');
    assert.equal(reply.models.length, 420);
    assert.equal(reply.totalCount, 420);
    assert.ok(!reply.models.includes('openai/text-embedding-3-large'));
    const first = reply.catalog?.find((m) => m.id === 'vendor/chat-model-000');
    assert.ok(first);
    assert.equal(first.contextWindow, 128_000);
    assert.equal(first.maxOutputTokens, undefined);
    assert.equal(first.supportsVision, true);
    assert.equal(first.pricing?.input, 1);
});

test('inspectProviderModels caches Ollama /api/show by digest and skips redundant detail probes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-ollama-'));
    let showCalls = 0;
    const server = http.createServer((req, res) => {
        if (req.url === '/api/tags') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                models: [
                    { name: 'qwen3:8b', digest: 'sha256:digest-v1', size: 5_000_000_000 },
                    { name: 'nomic-embed-text:latest', digest: 'sha256:embed-v1', size: 200_000_000 },
                ],
            }));
            return;
        }
        if (req.url === '/api/show' && req.method === 'POST') {
            showCalls++;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                model_info: { 'qwen3.context_length': 40960 },
                capabilities: ['completion', 'tools', 'thinking'],
            }));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const endpoint = `http://127.0.0.1:${addr.port}/v1`;

    try {
        const store = new ModelCatalogStore(dir, { fetchModelsDev: async () => null });
        const first = await inspectProviderModels(endpoint, undefined, { catalogStore: store });
        assert.equal(first.status, 'models');
        assert.equal(first.models.length, 1); // embedding filtered out
        assert.equal(first.catalog?.[0]?.id, 'qwen3:8b');
        assert.equal(first.catalog?.[0]?.contextWindow, 40960);
        assert.equal(first.catalog?.[0]?.supportsTools, true);
        assert.equal(first.catalog?.[0]?.supportsReasoning, true);
        const callsAfterFirst = showCalls;
        assert.ok(callsAfterFirst >= 1);

        // Second refresh with same digest should skip /api/show completely.
        const second = await inspectProviderModels(endpoint, undefined, { catalogStore: store });
        assert.equal(second.status, 'models');
        assert.equal(second.catalog?.[0]?.contextWindow, 40960);
        assert.equal(showCalls, callsAfterFirst);
    } finally {
        server.close();
        await rm(dir, { recursive: true, force: true });
    }
});
