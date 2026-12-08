import { test } from 'node:test';
import { deepEqual, equal, ok } from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { explainError } = require('../out/local/errorExplain.js');
const { knownModelKnowledge } = require('../out/modelKnowledge.js');
const { parseModelList, applyModelKnowledge, applyModelsDev, normalizeModelsDevDoc, modelsDevModelInfo } = require('../out/local/modelMetadata.js');
const { isNonChatModel } = require('../out/local/apiStyle.js');
const { requestStreamingCompletion } = require('../out/local/wireAdapters.js');
const {
    resolveProxyUrl,
    pickNoProxy,
    shouldBypassProxy,
    parseWindowsProxyServer,
    parseScutilProxy,
    parseGsettingsProxy,
    redactProxyUrl,
} = require('../out/network/proxy.js');
const { groupDetectedPorts, parseControllerFingerprint, serviceLabelFor } = require('../out/network/proxyDetect.js');
const { planProxyTest, summarizeProxyTest } = require('../out/network/proxyTest.js');

test('errorExplain maps HTTP statuses and provider/transport failures deterministically', () => {
    equal(explainError('Bad key', 401)?.valueKey, 'errAuth');
    equal(explainError('Too fast', 429)?.valueKey, 'errRateLimited');
    equal(explainError('Internal meltdown', 502)?.valueKey, 'errServer');
    equal(explainError('maximum context length is 128000 tokens')?.valueKey, 'errContextLength');
    equal(explainError('The model `foo-9` does not exist')?.valueKey, 'errModelNotFound');
    equal(explainError('connect ECONNREFUSED 127.0.0.1:11434')?.valueKey, 'errConnRefused');
    equal(explainError('getaddrinfo ENOTFOUND api.avalai.ir')?.valueKey, 'errDns');
    equal(explainError('UNABLE_TO_VERIFY_LEAF_SIGNATURE')?.valueKey, 'errTls');
    equal(explainError('Error rendering prompt with jinja template')?.valueKey, 'errPromptTemplate');
    equal(explainError('completely unknown custom text'), null);
});

test('modelMetadata parses OpenRouter, Kaya AI, LM Studio, Ollama and Google catalogs with curated fallbacks', () => {
    const openRouter = parseModelList({
        data: [{
            id: 'anthropic/claude-sonnet-4-6',
            name: 'Claude Sonnet 4.6',
            context_length: 200000,
            architecture: { input_modalities: ['text', 'image'] },
            supported_parameters: ['tools', 'reasoning'],
            reasoning: { supported_efforts: ['low', 'medium', 'high', 'max'] },
            pricing: { prompt: '0.000003', completion: '0.000015' },
        }],
    });
    equal(openRouter?.length, 1);
    equal(openRouter[0].displayName, 'Claude Sonnet 4.6');
    equal(openRouter[0].contextWindow, 200000);
    equal(openRouter[0].supportsVision, true);
    equal(openRouter[0].supportsTools, true);
    equal(openRouter[0].supportsReasoning, true);
    deepEqual(openRouter[0].reasoningLevels, ['low', 'medium', 'high', 'max']);

    const kaya = parseModelList({
        models: [{
            id: 'gpt-5.4',
            displayName: 'GPT-5.4',
            maxTokens: 400000,
            inputModalities: ['text', 'image'],
            supportsTools: true,
            inputPricePer1k: 0.002,
            outputPricePer1k: 0.008,
        }],
    });
    const enrichedKaya = applyModelKnowledge(kaya);
    equal(enrichedKaya[0].contextWindow, 400000);
    equal(enrichedKaya[0].supportsReasoning, true);
    ok(enrichedKaya[0].reasoningLevels.includes('high'));

    const lmStudio = parseModelList({
        models: [{
            key: 'qwen3-coder',
            display_name: 'Qwen 3 Coder',
            max_context_length: 131072,
            capabilities: { trained_for_tool_use: true, vision: false, reasoning: { default: true } },
        }],
    });
    equal(lmStudio[0].id, 'qwen3-coder');
    equal(lmStudio[0].supportsTools, true);
    equal(lmStudio[0].supportsReasoning, true);

    const google = parseModelList({
        models: [
            { name: 'models/gemini-3-flash', displayName: 'Gemini 3 Flash', inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ['generateContent'] },
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
        ],
    });
    equal(google?.length, 1);
    equal(google[0].id, 'gemini-3-flash');
    equal(knownModelKnowledge('gemini-3-flash')?.supportsVision, true);
    // Anchored [1m] regex fix: vendor-prefixed IDs must still resolve 1M context.
    equal(knownModelKnowledge('anthropic/claude-opus-4-6[1m]')?.contextWindow, 1_000_000);
    // Explicit non-reasoning models must report supportsReasoning: false.
    equal(knownModelKnowledge('gpt-4o')?.supportsReasoning, false);
    equal(knownModelKnowledge('gpt-4.1')?.supportsReasoning, false);
    equal(knownModelKnowledge('gpt-4.1')?.contextWindow, 1_047_576);
    equal(knownModelKnowledge('deepseek-chat')?.supportsReasoning, false);
    equal(knownModelKnowledge('qwen3-coder')?.supportsReasoning, false);
    equal(knownModelKnowledge('mistral-large')?.supportsReasoning, false);

    // Anthropic display_name + Ollama digest parsing.
    const anthropic = parseModelList({ data: [{ id: 'claude-opus-4-7', display_name: 'Claude Opus 4.7', type: 'model' }] });
    equal(anthropic?.[0]?.displayName, 'Claude Opus 4.7');
    const ollama = parseModelList({ models: [{ name: 'qwen3:8b', digest: 'sha256:abc123', size: 12345 }] });
    equal(ollama?.[0]?.digest, 'sha256:abc123');

    // models.dev pricing + cross-provider gateway fallback (e.g. Avalai serving Claude / OpenRouter vendor prefix).
    const mdCatalog = normalizeModelsDevDoc({
        anthropic: {
            models: {
                'claude-sonnet-4-6': {
                    name: 'Claude Sonnet 4.6',
                    limit: { context: 200000, output: 64000 },
                    modalities: { input: ['text', 'image'] },
                    tool_call: true,
                    reasoning: true,
                    reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high', 'max'] }],
                    cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
                },
            },
        },
    });
    const gatewayHit = modelsDevModelInfo(mdCatalog, 'avalai', 'claude-sonnet-4-6');
    equal(gatewayHit?.contextWindow, 200000);
    equal(gatewayHit?.pricing?.input, 3);
    equal(gatewayHit?.pricing?.cachedInputWrite, 3.75);
    const prefixedHit = applyModelsDev([{ id: 'anthropic/claude-sonnet-4-6' }], mdCatalog, 'openrouter');
    equal(prefixedHit[0].pricing?.output, 15);
    equal(prefixedHit[0].maxOutputTokens, 64000);

    // Non-chat filtering rejects embeddings/audio/image-gen/moderation while keeping chat/vision models.
    equal(isNonChatModel('text-embedding-3-large'), true);
    equal(isNonChatModel('openai/whisper-1'), true);
    equal(isNonChatModel('dall-e-3'), true);
    equal(isNonChatModel('gpt-image-1'), true);
    equal(isNonChatModel('omni-moderation-latest'), true);
    equal(isNonChatModel('claude-opus-4-6'), false);
    equal(isNonChatModel('qwen2.5-vl-72b-instruct'), false);
});

test('wireAdapters clamps Anthropic and Google thinking budgets within maxOutputLimit', async () => {
    const captured = [];
    const sseBody = (lines) => new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(lines.join('\n\n') + '\n\n'));
            controller.close();
        },
    });

    await requestStreamingCompletion({
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-test',
        model: 'claude-opus-4-7',
        apiStyle: 'messages',
        systemPrompt: 'sys',
        userText: 'hi',
        tools: [],
        reasoningEffort: 'ultra',
        maxOutputLimit: 64_000,
        fetch: async (_url, init) => {
            captured.push(JSON.parse(String(init?.body ?? '{}')));
            return new Response(sseBody([
                'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
                'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
                'data: {"type":"content_block_stop","index":0}',
                'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
                'data: {"type":"message_stop"}',
            ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
    }, [{ role: 'user', content: 'hi' }], '', () => undefined);

    equal(captured[0].max_tokens <= 64_000, true);
    equal(captured[0].thinking.budget_tokens < captured[0].max_tokens, true);
    equal(captured[0].thinking.budget_tokens, 59_904);

    await requestStreamingCompletion({
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'gm-test',
        model: 'gemini-3-flash',
        apiStyle: 'google',
        systemPrompt: 'sys',
        userText: 'hi',
        tools: [],
        reasoningEffort: 'ultra',
        maxOutputLimit: 65_536,
        fetch: async (_url, init) => {
            captured.push(JSON.parse(String(init?.body ?? '{}')));
            return new Response(sseBody([
                'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}',
            ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
    }, [{ role: 'user', content: 'hi' }], '', () => undefined);

    equal(captured[1].generationConfig.maxOutputTokens <= 65_536, true);
    equal(captured[1].generationConfig.thinkingConfig.thinkingBudget < captured[1].generationConfig.maxOutputTokens, true);
    equal(captured[1].generationConfig.thinkingConfig.thinkingBudget, 61_440);
});

test('proxy resolution, NO_PROXY matching, system parsers and proxyDetect grouping work', () => {
    deepEqual(resolveProxyUrl({ mode: 'off', explicit: 'http://127.0.0.1:7890' }), { url: null, source: 'none' });
    deepEqual(resolveProxyUrl({ mode: 'custom', explicit: 'http://127.0.0.1:7890', env: { HTTPS_PROXY: 'http://env:8080' } }), {
        url: 'http://127.0.0.1:7890', source: 'setting',
    });
    deepEqual(resolveProxyUrl({ mode: 'auto', env: { HTTPS_PROXY: 'http://env:8080' }, systemProxy: 'http://sys:7897' }), {
        url: 'http://env:8080', source: 'env',
    });
    deepEqual(resolveProxyUrl({ mode: 'auto', systemProxy: 'http://sys:7897' }), {
        url: 'http://sys:7897', source: 'system',
    });
    equal(pickNoProxy({ explicit: '.internal,kayaai.ir' }), '.internal,kayaai.ir');
    equal(shouldBypassProxy('http://127.0.0.1:11434/v1', ''), true);
    equal(shouldBypassProxy('https://kayaai.ir/api', 'kayaai.ir,.avalai.ir'), true);
    equal(shouldBypassProxy('https://api.avalai.ir/v1', 'kayaai.ir,.avalai.ir'), true);
    equal(shouldBypassProxy('https://api.openai.com/v1', 'kayaai.ir,.avalai.ir'), false);
    equal(parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891'), 'http://127.0.0.1:7891');
    equal(parseScutilProxy('HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7897\n'), 'http://127.0.0.1:7897');
    equal(parseGsettingsProxy("'manual'", "'127.0.0.1'", '10808'), 'http://127.0.0.1:10808');
    equal(redactProxyUrl('http://user:pass@127.0.0.1:7890'), 'http://127.0.0.1:7890/');

    equal(parseControllerFingerprint(200, '{"hello":"mihomo"}'), 'mihomo');
    equal(serviceLabelFor(7897, 'mixed'), 'Clash Verge Rev');
    equal(serviceLabelFor(12334, 'mixed'), 'Hiddify');
    const grouped = groupDetectedPorts([
        { port: 7898, protocol: 'socks5', url: 'socks5://127.0.0.1:7898', usable: false },
        { port: 7897, protocol: 'mixed', url: 'http://127.0.0.1:7897', usable: true },
    ], { port: 9097, fingerprint: 'mihomo' });
    equal(grouped.length, 1);
    equal(grouped[0].service, 'Clash Verge Rev');
    equal(grouped[0].url, 'http://127.0.0.1:7897');

    const socksPlan = planProxyTest({ proxyUrl: 'socks5://127.0.0.1:1080', providerUrl: 'https://api.openai.com/v1', providerIsLocal: false });
    equal(socksPlan.blockedKey, 'proxySocksUnsupported');
    const directSummary = summarizeProxyTest([
        { ok: false, detailKey: 'proxyDetailTimeout', params: { host: 'a' } },
        { ok: false, detailKey: 'proxyDetailHttp', params: { status: '403', host: 'b' } },
    ]);
    equal(directSummary.detailKey, 'proxyDetailHttp');
});
