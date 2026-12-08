import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
    resolveApiStyle,
    isAnthropicHost,
    isGoogleNativeHost,
    isXaiHost,
    supportsPromptCacheKey,
} = require('../out/local/apiStyle.js');
const {
    requestStreamingCompletion,
    chatWireMessages,
} = require('../out/local/wireAdapters.js');
const {
    CONTEXT_OVERFLOW_RE,
} = require('../out/local/transport.js');
const {
    boundToolResults,
    estimateMessageTokens,
    compactMessages,
    HISTORY_TRUNCATION_MARKER,
    TOOL_RESULT_ELISION_MARKER,
} = require('../out/local/contextWindow.js');
const {
    compactWithSummary,
    compactActiveTurn,
    extractSummaryText,
} = require('../out/local/compaction.js');
const {
    runLocalAgent,
} = require('../out/local/localAgent.js');

const encoder = new TextEncoder();
const frame = (value) => `data: ${JSON.stringify(value)}\n\n`;
function sseResponse(lines, status = 200) {
    return new Response(
        new ReadableStream({
            start(controller) {
                for (const line of lines) controller.enqueue(encoder.encode(line));
                controller.close();
            },
        }),
        { status, headers: { 'Content-Type': 'text/event-stream' } },
    );
}
function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

test('resolveApiStyle routes direct Anthropic, native Google, OpenCode, and OpenAI-compatible hosts safely', () => {
    assert.equal(isAnthropicHost('https://api.anthropic.com/v1'), true);
    assert.equal(isAnthropicHost('https://api.anthropic.com.evil.example/v1'), false);
    assert.equal(resolveApiStyle('https://api.anthropic.com/v1', 'claude-sonnet-4-6'), 'messages');

    assert.equal(isGoogleNativeHost('https://generativelanguage.googleapis.com/v1beta'), true);
    assert.equal(isGoogleNativeHost('https://generativelanguage.googleapis.com/v1beta/openai'), false);
    assert.equal(resolveApiStyle('https://generativelanguage.googleapis.com/v1beta', 'gemini-2.5-pro'), 'google');
    assert.equal(resolveApiStyle('https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-pro'), 'chat');

    assert.equal(isXaiHost('https://api.x.ai/v1'), true);
    assert.equal(isXaiHost('https://x.ai.attacker.invalid/v1'), false);

    assert.equal(resolveApiStyle('https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-4-6'), 'chat');
    assert.equal(resolveApiStyle('https://opencode.ai/zen/v1', 'claude-sonnet-5'), 'messages');
    assert.equal(resolveApiStyle('https://opencode.ai/zen/v1', 'gpt-5.4'), 'responses');
    assert.equal(resolveApiStyle('https://opencode.ai/zen/v1', 'gemini-3-flash'), 'google');
    assert.equal(resolveApiStyle('https://api.avalai.ir/v1', 'claude-sonnet-4-6'), 'chat');
    assert.equal(resolveApiStyle('http://127.0.0.1:11434/v1', 'qwen2.5-coder'), 'chat');
    assert.equal(resolveApiStyle('https://api.openai.com/v1', 'gpt-5.4', 'responses'), 'responses');

    assert.equal(supportsPromptCacheKey('https://api.openai.com/v1'), true);
    assert.equal(supportsPromptCacheKey('https://opencode.ai/zen/v1'), true);
    assert.equal(supportsPromptCacheKey('https://api.avalai.ir/v1'), false);
    assert.equal(supportsPromptCacheKey('http://localhost:11434/v1'), false);
});

test('OpenRouter Claude caching, xAI conv header, and 400 persistence across rounds', async () => {
    const seen = [];
    const mockFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        const headers = new Headers(init.headers);
        seen.push({ body, headers });
        return sseResponse([
            frame({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } } }),
            'data: [DONE]\n\n',
        ]);
    };

    // OpenRouter + Claude gets top-level cache_control
    await requestStreamingCompletion({
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'anthropic/claude-sonnet-4-6',
        apiStyle: 'chat',
        systemPrompt: 'S',
        userText: 'U',
        tools: [],
        cacheKey: 'sess-1',
        fetch: mockFetch,
    }, [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }], '', () => {});
    assert.deepEqual(seen.at(-1).body.cache_control, { type: 'ephemeral' });
    assert.equal(seen.at(-1).body.prompt_cache_key, undefined);
    assert.equal(seen.at(-1).headers.get('x-grok-conv-id'), null);

    // OpenRouter + non-Claude does NOT get cache_control
    await requestStreamingCompletion({
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'openai/gpt-5.4',
        apiStyle: 'chat',
        systemPrompt: 'S',
        userText: 'U',
        tools: [],
        cacheKey: 'sess-1',
        fetch: mockFetch,
    }, [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }], '', () => {});
    assert.equal(seen.at(-1).body.cache_control, undefined);

    // Iranian gateway + Claude model name does NOT get cache_control or prompt_cache_key
    await requestStreamingCompletion({
        baseUrl: 'https://api.avalai.ir/v1',
        model: 'claude-sonnet-4-6',
        apiStyle: 'chat',
        systemPrompt: 'S',
        userText: 'U',
        tools: [],
        cacheKey: 'sess-1',
        fetch: mockFetch,
    }, [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }], '', () => {});
    assert.equal(seen.at(-1).body.cache_control, undefined);
    assert.equal(seen.at(-1).body.prompt_cache_key, undefined);

    // xAI sends x-grok-conv-id header and never prompt_cache_key on /chat/completions
    await requestStreamingCompletion({
        baseUrl: 'https://api.x.ai/v1',
        model: 'grok-4',
        apiStyle: 'chat',
        systemPrompt: 'S',
        userText: 'U',
        tools: [],
        cacheKey: 'grok-conv-42',
        fetch: mockFetch,
    }, [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }], '', () => {});
    assert.equal(seen.at(-1).headers.get('x-grok-conv-id'), 'grok-conv-42');
    assert.equal(seen.at(-1).body.prompt_cache_key, undefined);

    // OpenRouter 400 on cache_control remembers openRouterCacheDisabled for subsequent rounds
    // AND preserves stream_options (must not be wrongly stripped by broad unknown-field regex)
    const sharedState = {};
    let rejectCount = 0;
    let lastAcceptedBody = null;
    const rejectingFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.cache_control) {
            rejectCount++;
            return new Response('Unsupported field: cache_control', { status: 400 });
        }
        lastAcceptedBody = body;
        return sseResponse([
            frame({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }),
            'data: [DONE]\n\n',
        ]);
    };
    const orReq = {
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'anthropic/claude-sonnet-4-6',
        apiStyle: 'chat',
        systemPrompt: 'S',
        userText: 'U',
        tools: [],
        promptCacheState: sharedState,
        fetch: rejectingFetch,
    };
    await requestStreamingCompletion(orReq, [{ role: 'user', content: 'turn 1' }], '', () => {});
    await requestStreamingCompletion(orReq, [{ role: 'user', content: 'turn 2' }], '', () => {});
    assert.equal(rejectCount, 1, 'cache_control rejection must be remembered across rounds');
    assert.equal(sharedState.openRouterCacheDisabled, true);
    assert.deepEqual(lastAcceptedBody?.stream_options, { include_usage: true }, 'stream_options must stay intact when another field is rejected');
});

test('Anthropic Messages cache_control never exceeds 4 breakpoints, remembers 400 disable, and commits boundary only on success', async () => {
    const bodies = [];
    let failNext = false;
    const mockFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        bodies.push(body);
        if (failNext) {
            failNext = false;
            return new Response('upstream overload', { status: 503 });
        }
        return sseResponse([
            frame({ type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 80, cache_creation_input_tokens: 20 } } }),
            frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'ok' } }),
            frame({ type: 'content_block_stop', index: 0 }),
            frame({ type: 'message_delta', usage: { output_tokens: 2 }, delta: { stop_reason: 'end_turn' } }),
            frame({ type: 'message_stop' }),
        ]);
    };

    const cacheState = {};
    const baseReq = {
        baseUrl: 'https://api.anthropic.com/v1',
        model: 'claude-sonnet-4-6',
        apiStyle: 'messages',
        systemPrompt: 'Stable',
        userText: 'Hi',
        tools: [{ name: 'read_file', description: 'Read', inputSchema: { type: 'object', properties: {} } }],
        promptCacheState: cacheState,
        fetch: mockFetch,
    };

    // Call 1 succeeds -> commits boundary
    const msgs1 = [{ role: 'system', content: 'Stable' }, { role: 'user', content: 'u1' }];
    await requestStreamingCompletion(baseReq, msgs1, '', () => {});
    const committedAfter1 = { ...cacheState.boundary };
    assert.ok(committedAfter1.hash, 'successful call commits cache boundary');
    assert.equal(cacheState.pendingBoundary, undefined);

    // Call 2 fails with 503 -> must NOT overwrite committed boundary from Call 1!
    failNext = true;
    const msgs2 = [...msgs1, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'u2' }];
    await assert.rejects(() => requestStreamingCompletion(baseReq, msgs2, '', () => {}));
    assert.deepEqual(cacheState.boundary, committedAfter1, 'failed request must not corrupt committed cache boundary');

    // Call 3 succeeds with many user turns -> total breakpoints <= 4 (1 system + 3 messages)
    const many = [{ role: 'system', content: 'Stable' }];
    for (let i = 0; i < 6; i++) {
        many.push({ role: 'user', content: `user ${i}` }, { role: 'assistant', content: `asst ${i}` });
    }
    many.push({ role: 'user', content: 'final' });
    await requestStreamingCompletion(baseReq, many, '', () => {});
    const lastBody = bodies.at(-1);
    const countBreakpoints = (b) => {
        let n = 0;
        for (const s of b.system ?? []) if (s.cache_control) n++;
        for (const t of b.tools ?? []) if (t.cache_control) n++;
        for (const m of b.messages ?? []) {
            for (const c of m.content ?? []) if (c.cache_control) n++;
        }
        return n;
    };
    assert.ok(countBreakpoints(lastBody) <= 4, `Anthropic breakpoint count must stay <= 4, got ${countBreakpoints(lastBody)}`);

    // Messages gateway rejecting cache_control disables it for subsequent rounds
    const gwState = {};
    let gw400s = 0;
    const gwFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        if (JSON.stringify(body).includes('cache_control')) {
            gw400s++;
            return new Response('cache_control is not supported', { status: 400 });
        }
        return sseResponse([
            frame({ type: 'message_start', message: { usage: { input_tokens: 50 } } }),
            frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'ok' } }),
            frame({ type: 'content_block_stop', index: 0 }),
            frame({ type: 'message_delta', usage: { output_tokens: 1 }, delta: { stop_reason: 'end_turn' } }),
            frame({ type: 'message_stop' }),
        ]);
    };
    const gwReq = { ...baseReq, baseUrl: 'https://opencode.ai/zen/v1', model: 'qwen3.8-max', promptCacheState: gwState, fetch: gwFetch };
    await requestStreamingCompletion(gwReq, msgs1, '', () => {});
    await requestStreamingCompletion(gwReq, msgs2, '', () => {});
    assert.equal(gw400s, 1, 'Messages cache_control 400 must be remembered across rounds');
    assert.equal(gwState.messagesCacheDisabled, true);
});

test('chatWireMessages strips empty reasoningContent and hostChildReport', () => {
    const wire = chatWireMessages([
        { role: 'user', content: 'report', hostChildReport: true },
        { role: 'assistant', content: 'ok', reasoningContent: '' },
    ]);
    assert.equal('hostChildReport' in wire[0], false);
    assert.equal('reasoningContent' in wire[1], false);
});

test('CONTEXT_OVERFLOW_RE recognizes cloud and local provider overflow messages without false positives', () => {
    assert.equal(CONTEXT_OVERFLOW_RE.test('{"error":{"code":"context_length_exceeded","message":"too long"}}'), true);
    assert.equal(CONTEXT_OVERFLOW_RE.test('The input token count (1050000) exceeds the maximum number of tokens allowed (1048576)'), true);
    assert.equal(CONTEXT_OVERFLOW_RE.test('input is too long for requested model'), true);
    assert.equal(CONTEXT_OVERFLOW_RE.test('request_too_large: too many tokens'), true);
    assert.equal(CONTEXT_OVERFLOW_RE.test('Unsupported parameter: max_tokens'), false);
    assert.equal(CONTEXT_OVERFLOW_RE.test('invalid_api_key'), false);
});

test('boundToolResults uses tile-token weight so 300KB screenshots survive on 128k models and still clip on 4k windows', () => {
    const fakePngBase64 = 'A'.repeat(400_000); // ~300 KB PNG
    const makeMsgs = () => [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'screenshot please' },
        { role: 'assistant', content: '', tool_calls: [{ id: 's1', type: 'function', function: { name: 'browser_screenshot', arguments: '{}' } }] },
        {
            role: 'tool',
            tool_call_id: 's1',
            content: [
                { type: 'text', text: 'Captured browser screenshot (1280x800)' },
                { type: 'image_url', image_url: { url: `data:image/png;base64,${fakePngBase64}`, width: 1280, height: 800 } },
            ],
        },
    ];

    const msgs128k = makeMsgs();
    const changed128k = boundToolResults(msgs128k, 128_000, 2000);
    assert.equal(changed128k, false, '300KB screenshot must NOT be stripped on a 128k model');
    assert.ok(Array.isArray(msgs128k[3].content), 'image part must remain intact');

    const msgs4k = makeMsgs();
    const changed4k = boundToolResults(msgs4k, 4096, 500);
    assert.equal(changed4k, true, '300KB screenshot must still be stripped on a tiny 4k model');
    assert.equal(typeof msgs4k[3].content, 'string');
    assert.match(msgs4k[3].content, /image\(s\) omitted/);
});

test('estimateMessageTokens does not double-count providerBlocks alongside content/tool_calls', () => {
    const msg = {
        role: 'assistant',
        content: 'a'.repeat(3000),
        providerBlocks: [{ type: 'text', text: 'a'.repeat(3000) }],
    };
    const est = estimateMessageTokens(msg);
    // ~1000 tokens (not ~2000 from double-counting both content and providerBlocks)
    assert.ok(est < 1300, `expected ~1000 tokens without double-counting, got ${est}`);
});

test('compaction on subscription Responses isolates promptCacheState and sends non-empty instructions', async () => {
    const seen = [];
    const mainCacheState = {
        responseId: 'resp_main_123',
        boundary: { message: 2, block: 0, hash: 'main-hash' },
    };
    const mockFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        seen.push(body);
        return sseResponse([
            frame({ type: 'response.output_text.delta', delta: '## Goal\nSummary text' }),
            frame({ type: 'response.completed', response: { id: 'resp_summary_999', output: [{ type: 'message', content: [{ type: 'output_text', text: '## Goal\nSummary text' }] }] } }),
        ]);
    };

    const msgs = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'old turn '.repeat(3000) },
        { role: 'assistant', content: 'old reply '.repeat(3000) },
        { role: 'user', content: 'current turn' },
    ];
    const summary = await compactWithSummary(
        msgs,
        {
            baseUrl: 'https://chatgpt.com/backend-api/codex',
            model: 'gpt-5.4',
            apiStyle: 'responses',
            subscription: true,
            cacheKey: 'main-thread-key',
            promptCacheState: mainCacheState,
            systemPrompt: 'sys',
            userText: 'current turn',
            tools: [],
            fetch: mockFetch,
        },
        8192,
        8000,
        null,
        0,
        3,
    );
    assert.ok(summary && summary.includes('Summary text'));
    assert.equal(seen.length, 1);
    assert.ok(typeof seen[0].instructions === 'string' && seen[0].instructions.length > 0, 'subscription compaction must include instructions');
    assert.equal(seen[0].prompt_cache_key, undefined, 'compaction must not reuse main conversation cacheKey');
    assert.equal(mainCacheState.responseId, 'resp_main_123', 'compaction must not clobber main responseId');
    assert.deepEqual(mainCacheState.boundary, { message: 2, block: 0, hash: 'main-hash' }, 'compaction must not clobber main boundary');
});

test('compactWithSummary handles Responses string->array input 400, chat array content, and skipElision for manual compaction', async () => {
    // Array content extraction in chat style
    assert.equal(
        extractSummaryText('chat', { choices: [{ message: { content: [{ type: 'text', text: 'part1 ' }, { type: 'text', text: 'part2' }] } }] }),
        'part1 part2',
    );

    // Responses 400 rejecting string input falls back to message array
    const seen = [];
    const responsesFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        seen.push(body);
        if (typeof body.input === 'string') {
            return new Response('Invalid field: input must be an array of messages', { status: 400 });
        }
        return jsonResponse({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Recovered summary' }] }] });
    };
    const msgs = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'u'.repeat(18000) },
        { role: 'assistant', content: 'a'.repeat(9000) },
        { role: 'user', content: 'now' },
    ];
    const summary = await compactWithSummary(
        msgs,
        {
            baseUrl: 'https://fixture.invalid/v1',
            model: 'gpt-5.4',
            apiStyle: 'responses',
            systemPrompt: 'sys',
            userText: 'now',
            tools: [],
            fetch: responsesFetch,
        },
        8192,
        8000,
        null,
        0,
        3,
    );
    assert.equal(summary, 'Recovered summary');
    assert.equal(seen.length, 2);
    assert.equal(typeof seen[0].input, 'string');
    assert.ok(Array.isArray(seen[1].input));

    // Manual compaction with skipElision: true summarizes even when tool results are large
    const toolHeavy = [{ role: 'system', content: 'Session compaction' }];
    for (let i = 0; i < 12; i++) {
        toolHeavy.push(
            { role: 'user', content: `turn ${i}` },
            { role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: `c${i}`, content: 'x'.repeat(15_000) },
        );
    }
    const manualSummary = await compactWithSummary(
        toolHeavy,
        {
            baseUrl: 'http://127.0.0.1:1/v1',
            model: 'fixture',
            apiStyle: 'chat',
            systemPrompt: '',
            userText: '',
            tools: [],
            fetch: async () => jsonResponse({ choices: [{ message: { content: '## Goal\nManual summary' } }] }),
        },
        128_000,
        128_000,
        null,
        0,
        undefined,
        0.01,
        { skipElision: true },
    );
    assert.equal(manualSummary, '## Goal\nManual summary');
    assert.ok(toolHeavy[1].content.startsWith(HISTORY_TRUNCATION_MARKER));
});

test('runLocalAgent respects disabled auto-compaction, compacts active turns on >32k windows, and recovers Turn 1 overflows', async () => {
    // 1. autoCompactRatio > 1 disables proactive pre-request compaction
    let summaryCalled = false;
    const history = [
        { role: 'user', content: 'u'.repeat(15_000) },
        { role: 'assistant', content: 'a'.repeat(15_000) },
        { role: 'user', content: 'u2 '.repeat(2000) },
        { role: 'assistant', content: 'a2 '.repeat(2000) },
    ];
    const eventsDisabled = [];
    for await (const ev of runLocalAgent(
        {
            baseUrl: 'http://127.0.0.1:1/v1',
            model: 'fixture',
            apiStyle: 'chat',
            systemPrompt: 'sys',
            userText: 'final question',
            history,
            tools: [],
            contextWindow: 12_000,
            autoCompactRatio: 100, // disabled
            fetch: async (_url, init) => {
                const body = JSON.parse(init.body);
                if (body.stream === false) {
                    summaryCalled = true;
                    return jsonResponse({ choices: [{ message: { content: 'summary' } }] });
                }
                return sseResponse([
                    frame({ choices: [{ delta: { content: 'answered without compaction' }, finish_reason: 'stop' }] }),
                    'data: [DONE]\n\n',
                ]);
            },
        },
        { execute: async () => ({ output: 'ok' }) },
        { requestApproval: async () => ({}) },
    )) {
        eventsDisabled.push(ev);
    }
    assert.equal(summaryCalled, false, 'disabled autoCompactRatio (>1) must not trigger proactive compaction');
    assert.equal(eventsDisabled.some((e) => e.type === 'compactionSummary'), false);

    // 2. Forced overflow recovery works on Turn 1 with unknown contextWindow by eliding older in-turn tool results
    let reqIdx = 0;
    const seenPayloads = [];
    const overflowEvents = [];
    for await (const ev of runLocalAgent(
        {
            baseUrl: 'http://127.0.0.1:1/v1',
            model: 'custom-unknown-window',
            apiStyle: 'chat',
            systemPrompt: 'sys',
            userText: 'inspect files',
            tools: [{ name: 'read_file', description: 'Read', inputSchema: { type: 'object', properties: {} } }],
            // contextWindow intentionally omitted!
            fetch: async (_url, init) => {
                const body = JSON.parse(init.body);
                seenPayloads.push(body);
                reqIdx++;
                if (reqIdx === 1) {
                    return sseResponse([
                        frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }),
                        'data: [DONE]\n\n',
                    ]);
                }
                if (reqIdx === 2) {
                    return sseResponse([
                        frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_2', function: { name: 'read_file', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }),
                        'data: [DONE]\n\n',
                    ]);
                }
                if (reqIdx === 3) {
                    return new Response('{"error":{"code":"context_length_exceeded","message":"maximum context length exceeded"}}', { status: 400 });
                }
                return sseResponse([
                    frame({ choices: [{ delta: { content: 'recovered!' }, finish_reason: 'stop' }] }),
                    'data: [DONE]\n\n',
                ]);
            },
        },
        { execute: async (call) => ({ output: `${call.id}:` + 'z'.repeat(12_000) }) },
        { requestApproval: async () => ({}) },
    )) {
        overflowEvents.push(ev);
    }
    assert.equal(reqIdx, 4, 'Turn 1 overflow with unknown window must recover and retry');
    const retryMsgs = seenPayloads[3].messages;
    const tool1 = retryMsgs.find((m) => m.tool_call_id === 'call_1');
    const tool2 = retryMsgs.find((m) => m.tool_call_id === 'call_2');
    assert.equal(tool1.content, TOOL_RESULT_ELISION_MARKER, 'older in-turn tool result must be elided on Turn 1 overflow');
    assert.ok(tool2.content.startsWith('call_2:'), 'most recent tool batch must remain intact');
    assert.ok(overflowEvents.some((e) => e.type === 'assistantMessage' && e.text === 'recovered!'));

    // 3. compactActiveTurn works on large (128k) windows even with only 2 tool rounds when older output is huge
    const bigOpener = { role: 'user', content: 'audit repo' };
    const bigTurn = [
        { role: 'system', content: 'sys' },
        bigOpener,
        { role: 'assistant', content: '', tool_calls: [{ id: 'b1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'b1', content: 'L'.repeat(150_000) }, // ~50k tokens (>35% of 128k)
        { role: 'assistant', content: '', tool_calls: [{ id: 'b2', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'b2', content: 'recent file content' },
    ];
    const cp = await compactActiveTurn(
        bigTurn,
        {
            baseUrl: 'http://127.0.0.1:1/v1',
            model: 'fixture',
            apiStyle: 'chat',
            systemPrompt: 'sys',
            userText: 'audit repo',
            tools: [],
            fetch: async () => jsonResponse({ choices: [{ message: { content: '## Goal\nCompacted 50k read' } }] }),
        },
        bigOpener,
        128_000,
        8,
    );
    assert.ok(cp, 'compactActiveTurn must compact huge older rounds even with <8 tool calls');
    assert.deepEqual(cp.compactedToolCalls, ['b1']);
    assert.deepEqual(cp.compactedKeptToolCalls, ['b2']);
    assert.ok(bigTurn.some((m) => m.tool_call_id === 'b2'), 'latest tool round must stay intact');
});
