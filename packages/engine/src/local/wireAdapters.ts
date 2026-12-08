import { ModelStreamError, streamIndex, validateStreamEvent } from './streamValidation';
/**
 * The four provider wire adapters (Chat Completions / Anthropic Messages /
 * OpenAI Responses / Google Generative Language) plus the projections they
 * share: body builders, SSE streaming, 400-field recovery, and the trailing
 * tail-note / reasoning-replay projections. Split out of localAgent.ts;
 * `requestStreamingCompletion` is the dispatch the agent loop calls.
 * VS Code-free: plain fetch + SSE.
 */

import { randomUUID } from 'node:crypto';
import { proxyFetch } from '../proxyFetch';
import { UNPARSED_ARGS_KEY } from '../tooling/editFileArgs';
import { isOpenRouterHost, isXaiHost, supportsPromptCacheKey } from './apiStyle';
import { HISTORY_TRUNCATION_MARKER } from './contextWindow';
import { isChatGptSubscriptionHost } from '../providerIdentity';
import { knownModelKnowledge } from '../modelKnowledge';
import { dataUrlMime, dataUrlPayload } from './imageFormat';
import {
    commitPromptCacheBoundary,
    markMessagesCache,
    markResponsesCache,
    supportsAllTurnsReasoning,
    usesAllTurnsReasoning,
    usesOpenRouterAnthropicCache,
    usesResponsesCacheBreakpoints,
} from './promptCache';
import type {
    LocalAgentMessage,
    LocalAgentRequest,
    LocalToolCall,
    LocalToolDefinition,
    LocalUsage,
    ThinkingLevel,
} from './localTypes';
import {
    FIRST_BYTE_TIMEOUT_MS,
    MAX_TOKENS_REJECT_RE,
    chatOutputTokenField,
    swapChatOutputTokenField,
    PROMPT_CACHE_KEY_REJECT_RE,
    REASONING_REJECT_RE,
    STREAM_OPTIONS_REJECT_RE,
    TOOL_CHOICE_REJECT_RE,
    endpointUrl,
    readSseData,
    makeGoogleHeaders,
    makeHeaders,
    makeMessagesHeaders,
    outputCapFor,
    providerHttpError,
    transportTimeoutError,
    withDispatcher,
} from './transport';

type OpenAITool = {
    type: 'function';
    function: {
        name: string;
        description?: string;
        parameters: Record<string, unknown>;
    };
};

function toOpenAITools(tools: LocalToolDefinition[]): OpenAITool[] {
    return tools.map((tool) => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
        },
    }));
}

export function parseArguments(raw: unknown): Record<string, unknown> {
    // Some providers deliver `function.arguments` as an already-parsed object.
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as Record<string, unknown>;
    }
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) return {};
    try {
        const value = JSON.parse(text);
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
        // Double-encoded arguments (a JSON string of a JSON string): unwrap
        // once - providers that stringify twice still mean the inner object.
        if (typeof value === 'string') {
            try {
                const inner = JSON.parse(value);
                if (inner && typeof inner === 'object' && !Array.isArray(inner)) return inner;
            } catch { /* fall through to the marker */ }
        }
        return { [UNPARSED_ARGS_KEY]: text.slice(0, 200) };
    } catch {
        return { [UNPARSED_ARGS_KEY]: text.slice(0, 200) };
    }
}

/** Anthropic extended-thinking and Gemini thinking budgets for a UI effort
 *  variant. The floor is Anthropic's minimum (1024); the ceiling is Gemini's
 *  max budget. `none` maps to 0 (disable). Ordered minimal → max so a higher
 *  variant never yields a smaller budget. */
function thinkingBudgetFor(level: ThinkingLevel): number {
    switch (level) {
        case 'none': return 0;
        case 'minimal': return 1_024;
        case 'low': return 4_096;
        case 'medium': return 8_192;
        case 'high': return 24_576;
        case 'xhigh': return 32_768;
        case 'max': return 49_152;
        case 'ultra': return 65_536;
    }
}

export interface CompletionResult {
    text: string;
    toolCalls: LocalToolCall[];
    usage: LocalUsage | null;
    /** Provider-native assistant content to replay verbatim on the next request
     *  (Anthropic thinking blocks with signatures, Responses reasoning items).
     *  Required when a thinking/reasoning turn also calls a tool - without it
     *  the continuation is rejected or loses reasoning state. */
    providerBlocks?: unknown[];
    /** Captured reasoning text for transports that replay it as a top-level
     *  field instead of content blocks (Chat Completions `reasoning_content`). */
    reasoningContent?: string;
    cacheDiagnostic?: { type?: string; reason?: string; reasoningContext?: string; outputTypes?: string[] };
}

/** Dispatch to the transport the resolved API style calls for. */
/**
 * Append the volatile note to the outgoing request (chat transport).
 *
 * Use its own trailing user message unless the last role is already user.
 * Strict compatible servers require alternating roles, so merge in that case.
 * The following assistant response retains the exact note in `contextNote`;
 * replaying that carrier through this same projection preserves the complete
 * previous prompt, including a note merged into a user message.
 */
export function appendTailNote(messages: LocalAgentMessage[], note: string): LocalAgentMessage[] {
    if (!note) return messages;
    if (!messages.length) return messages;
    const last = messages[messages.length - 1];
    if (last.role === 'user') {
        const merged: LocalAgentMessage = typeof last.content === 'string'
            ? { ...last, content: `${last.content}\n\n${note}` }
            : Array.isArray(last.content)
                ? { ...last, content: [...last.content, { type: 'text', text: note }] }
                : { ...last, content: note };
        return [...messages.slice(0, -1), merged];
    }
    return [...messages, { role: 'user', content: note }];
}

/** Replay the exact note that preceded each response. Omitting it makes the
 * next request diverge before the cached end of the previous request. */
function withHistoricalContextNotes(messages: LocalAgentMessage[]): LocalAgentMessage[] {
    let out: LocalAgentMessage[] = [];
    for (const message of messages) {
        if (message.role === 'assistant' && message.contextNote) out = appendTailNote(out, message.contextNote);
        out.push(message);
    }
    return out;
}

type WireMessage = Record<string, unknown> & {
    content?: Record<string, unknown>[];
    parts?: Record<string, unknown>[];
    output?: string | Record<string, unknown>[];
};

function appendMessagesNote(messages: WireMessage[], note: string): void {
    if (!note) return;
    const last = messages[messages.length - 1];
    if (last?.role === 'user') last.content!.push({ type: 'text', text: note });
    else messages.push({ role: 'user', content: [{ type: 'text', text: note }] });
}

function appendResponsesNote(input: WireMessage[], note: string, explicitCache: boolean): void {
    if (!note) return;
    const last = input[input.length - 1];
    if (explicitCache && last?.type === 'function_call_output') {
        if (typeof last.output === 'string') last.output = [{ type: 'input_text', text: last.output }];
        (last.output as Record<string, unknown>[]).push({ type: 'input_text', text: note });
    } else if (explicitCache && last?.role === 'user') {
        last.content!.push({ type: 'input_text', text: note });
    } else input.push({ role: 'developer', content: [{ type: 'input_text', text: note }] });
}

function appendGoogleNote(contents: WireMessage[], note: string): void {
    if (!note) return;
    const last = contents[contents.length - 1];
    if (last?.role === 'user') last.parts!.push({ text: note });
    else contents.push({ role: 'user', parts: [{ text: note }] });
}

/** The thinking-mode rejection that demands reasoning be replayed verbatim. */
const REASONING_CONTENT_REJECT_RE = /reasoning_content/i;

/**
 * Re-attach provider-native reasoning to outgoing assistant messages for the
 * Chat Completions transport.
 *
 * Unlike Anthropic/Gemini/Responses - which carry thinking inside content
 * blocks, served by `providerBlocks` - Chat Completions has no block channel
 * for it: reasoning rides a top-level `reasoning_content` field, and
 * thinking-mode APIs reject a replayed tool-call turn that omits it:
 *
 *   400 - The `reasoning_content` in the thinking mode must be passed back
 *   to the API.
 *
 * That killed whole turns: the stream parsed `reasoning_content` for display,
 * accumulated it, and dropped it at the return - so the SECOND round of any
 * tool-using thinking turn replayed an assistant message with no reasoning.
 * The field is added ONLY to messages that actually captured reasoning, so a
 * provider without the concept never sees an unknown field.
 *
 * `padMissing` is the recovery path for history persisted before capture
 * existed: the API demands the field, so send it empty rather than failing the
 * turn outright.
 */
export function withReasoningContent(
    messages: LocalAgentMessage[],
    padMissing = false,
): unknown[] {
    const needs = messages.some((m) => m.role === 'assistant'
        && (m.reasoningContent || (padMissing && (m.tool_calls?.length ?? 0) > 0)));
    if (!needs) return messages;
    return messages.map((m) => {
        if (m.role !== 'assistant') return m;
        // Strip the internal camelCase carriers before serializing: spreading
        // `m` would put BOTH `reasoningContent` AND `reasoning_content` (and
        // `providerBlocks`) on the wire, and a strict server that rejects the
        // unknown field returns a 400 whose text never matches this recovery.
        const { reasoningContent, providerBlocks: _providerBlocks, ...wire } = m;
        if (reasoningContent) return { ...wire, reasoning_content: reasoningContent };
        // Only tool-call turns need the field: a plain assistant reply has no
        // reasoning state the API can insist on.
        if (padMissing && (m.tool_calls?.length ?? 0) > 0) return { ...wire, reasoning_content: '' };
        return wire;
    });
}

/**
 * Project internal messages onto the Chat Completions wire.
 *
 * This transport passes stored messages through to the provider, so every
 * internal-only carrier that leaks here becomes part of the request BYTES. The
 * host rebuilds the next request's history from persisted rows that carry no
 * `isError`/`providerBlocks`, so a leaked field makes the replayed message
 * differ from the one the provider just cached - and prefix caching misses
 * from that message onward. Measured: every turn boundary re-sent the whole
 * previous turn (51%/75%/83% prefix coverage). `isError` is not part of the
 * OpenAI schema anyway; the Messages transport reads it off the stored
 * message (not this projection). `reasoningContent` is deliberately KEPT -
 * `withReasoningContent` turns it into the wire `reasoning_content` field
 * thinking-mode APIs require.
 */
function mergeUserContent(
    first: LocalAgentMessage['content'],
    second: LocalAgentMessage['content'],
): LocalAgentMessage['content'] {
    if (typeof first === 'string' && typeof second === 'string') {
        return first && second ? `${first}\n\n${second}` : (first || second);
    }
    const toParts = (c: LocalAgentMessage['content']) => {
        if (Array.isArray(c)) return c;
        if (typeof c === 'string' && c) return [{ type: 'text' as const, text: c }];
        return [];
    };
    return [...toParts(first), ...toParts(second)];
}

export function chatWireMessages(messages: LocalAgentMessage[]): LocalAgentMessage[] {
    const out: LocalAgentMessage[] = [];
    for (const m of messages) {
        let cleaned: LocalAgentMessage;
        if (m.role === 'tool') {
            const { isError: _isError, ...wire } = m;
            cleaned = stripLocalImageFields(wire);
        } else if (m.role === 'assistant') {
            const { providerBlocks: _providerBlocks, isError: _isError, contextNote: _contextNote, compactedToolCalls: _compactedToolCalls, compactedKeptToolCalls: _compactedKeptToolCalls, compactedSteerCount: _compactedSteerCount, ...wire } = m;
            if (!wire.reasoningContent) delete wire.reasoningContent;
            cleaned = stripLocalImageFields(wire);
        } else {
            const { backgroundNotice: _backgroundNotice, ...wire } = m as LocalAgentMessage & { hostChildReport?: unknown };
            if ('hostChildReport' in wire) delete (wire as Record<string, unknown>).hostChildReport;
            cleaned = stripLocalImageFields(wire);
        }
        const prev = out[out.length - 1];
        // Strict local Jinja templates (Llama 3, Mistral, Gemma, LFM) reject
        // consecutive user messages created by compaction (truncation marker +
        // user turn, or adjacent text steers) and consecutive assistant
        // messages (an active compaction checkpoint followed by the retained
        // latest tool round). Preserve distinct multimodal user turns intact.
        const prevIsMarker = prev?.role === 'user' && typeof prev.content === 'string' && prev.content.startsWith(HISTORY_TRUNCATION_MARKER);
        if (prev && prev.role === 'user' && cleaned.role === 'user'
            && (prevIsMarker || (typeof prev.content === 'string' && typeof cleaned.content === 'string'))) {
            out[out.length - 1] = { ...prev, content: mergeUserContent(prev.content, cleaned.content) };
            continue;
        }
        if (prev && prev.role === 'assistant' && cleaned.role === 'assistant'
            && !prev.tool_calls?.length
            && !prev.reasoningContent
            && (prev.content == null || typeof prev.content === 'string')
            && (cleaned.content == null || typeof cleaned.content === 'string')) {
            const prevText = typeof prev.content === 'string' ? prev.content : '';
            const nextText = typeof cleaned.content === 'string' ? cleaned.content : '';
            out[out.length - 1] = {
                ...cleaned,
                content: prevText && nextText ? `${prevText}\n\n${nextText}` : (prevText || nextText),
            };
            continue;
        }
        out.push(cleaned);
    }
    return out;
}

/**
 * Drop the LOCAL `width`/`height` bookkeeping from `image_url` parts.
 *
 * The chat transport serializes `LocalAgentMessage` near-verbatim, so those
 * estimation-only fields would otherwise reach the provider as unknown
 * `image_url` keys - and strict OpenAI-compatible servers 400 on unknown
 * fields (the same reason `prompt_cache_key` is not sent to arbitrary hosts).
 * The other three styles rebuild every image block field by field and never
 * carried the leak.
 */
function stripLocalImageFields(message: LocalAgentMessage): LocalAgentMessage {
    if (!Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map((part) => {
        if (part.type !== 'image_url') return part;
        if (part.image_url?.width === undefined && part.image_url?.height === undefined) return part;
        const { width: _w, height: _h, ...imageUrl } = part.image_url;
        changed = true;
        return { ...part, image_url: imageUrl };
    });
    return changed ? { ...message, content } : message;
}

export async function requestStreamingCompletion(
    request: LocalAgentRequest,
    messages: LocalAgentMessage[],
    tailNote: string,
    onDelta: (textDelta: string) => void,
    onThinking?: (thinking: string) => void,
    onToolCall?: () => void,
): Promise<CompletionResult> {
    request.promptCacheState ??= {};
    const controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
    let timedOut = false;
    // SSE heartbeats are transport activity, not model progress. Bound the
    // entire wait for text, thinking or a tool call, including header wait.
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, FIRST_BYTE_TIMEOUT_MS);
    const progressed = () => clearTimeout(timer);
    const delta = (value: string) => { if (value) progressed(); onDelta(value); };
    const thinking = (value: string) => { if (value) progressed(); onThinking?.(value); };
    const tool = () => { progressed(); onToolCall?.(); };
    const adapter = request.apiStyle === 'messages' ? requestMessagesCompletion
        : request.apiStyle === 'responses' ? requestResponsesCompletion
        : request.apiStyle === 'google' ? requestGoogleCompletion : requestChatCompletion;
    try {
        const result = await adapter({ ...request, signal }, messages, tailNote, delta, thinking, tool);
        if (result.usage && request.onCacheDiagnostic) {
            try {
                request.onCacheDiagnostic({
                    apiStyle: request.apiStyle ?? 'chat', model: request.model,
                    input: result.usage.promptTokens, cached: result.usage.cachedTokens ?? null,
                    cacheWrite: result.usage.cacheWriteTokens ?? null, ...result.cacheDiagnostic,
                });
            } catch { /* A closed diagnostic sink must not retry a paid request. */ }
        }
        return result;
    } catch (error) {
        if (timedOut && !request.signal?.aborted) throw transportTimeoutError('Model first-token timeout (300s): no text, thinking or tool call received.');
        throw error;
    } finally { clearTimeout(timer); }
}

function chatUsage(rawUsage: any): LocalUsage {
    // Cache-hit accounting differs per provider: OpenAI nests it under
    // prompt_tokens_details, Anthropic-style gateways use
    // cache_read_input_tokens, DeepSeek uses prompt_cache_hit_tokens.
    const cachedRaw = rawUsage.prompt_tokens_details?.cached_tokens
        ?? rawUsage.cache_read_input_tokens
        ?? rawUsage.prompt_cache_hit_tokens;
    // Cache-WRITE tokens are reported separately (OpenAI
    // `cache_write_tokens`, Anthropic-style `cache_creation_input_tokens`)
    // and are billed at 1.25x input, so they must reach cost accounting.
    const writeRaw = rawUsage.prompt_tokens_details?.cache_write_tokens
        ?? rawUsage.cache_creation_input_tokens;
    return {
        promptTokens: Number.isFinite(rawUsage.prompt_tokens) ? rawUsage.prompt_tokens : null,
        completionTokens: Number.isFinite(rawUsage.completion_tokens) ? rawUsage.completion_tokens : null,
        totalTokens: Number.isFinite(rawUsage.total_tokens) ? rawUsage.total_tokens : null,
        cachedTokens: Number.isFinite(cachedRaw) ? cachedRaw : null,
        cacheWriteTokens: Number.isFinite(writeRaw) ? writeRaw : null,
    };
}

async function requestChatCompletion(
    request: LocalAgentRequest,
    messages: LocalAgentMessage[],
    tailNote: string,
    onDelta: (textDelta: string) => void,
    onThinking?: (thinking: string) => void,
    onToolCall?: () => void,
): Promise<CompletionResult> {
    const url = endpointUrl(request.baseUrl, 'chat/completions');
    // Wire messages are built ONCE so the 400 recovery below can rebuild the
    // same array (with padding) without reconstructing the tail note.
    const wireMessages = chatWireMessages(appendTailNote(withHistoricalContextNotes(messages), tailNote));
    const body: Record<string, unknown> = {
        model: request.model,
        // Safe for strict servers, and the prefix before it stays cacheable.
        // Reasoning is re-attached here (see withReasoningContent).
        messages: withReasoningContent(wireMessages),
        stream: true,
        stream_options: { include_usage: true },
    };
    if (request.tools.length) {
        body.tools = toOpenAITools(request.tools.map((t) => ({ ...t, inputSchema: normalizeToolInputSchema(t.inputSchema) })));
    }
    body[chatOutputTokenField(request.baseUrl)] = outputCapFor(request);
    if (request.temperature != null) body.temperature = request.temperature;
    // Reasoning effort. OpenRouter accepts the unified `reasoning: { effort }`
    // object for every reasoning model, while a bare top-level `reasoning_effort`
    // is only honored by the subset that advertises it - so gateways that expose
    // effort selection get the object. Direct OpenAI-compatible servers keep the
    // OpenAI field name.
    if (request.reasoningEffort) {
        if (isOpenRouterHost(request.baseUrl)) body.reasoning = { effort: request.reasoningEffort };
        else body.reasoning_effort = request.reasoningEffort;
    }
    // OpenAI prompt caching: a stable per-conversation key helps route requests
    // that share a prefix to the same cache machine. Only sent to hosts known
    // to accept it (see supportsPromptCacheKey); dropped on a 400 below and
    // remembered for the rest of the run.
    if (request.cacheKey && supportsPromptCacheKey(request.baseUrl) && !request.promptCacheState?.cacheKeyDisabled) {
        body.prompt_cache_key = request.cacheKey;
    }
    // OpenRouter serves Anthropic Claude models over /chat/completions where
    // prompt caching is opt-in via top-level `cache_control: { type: 'ephemeral' }`.
    if (usesOpenRouterAnthropicCache(request)) {
        body.cache_control = { type: 'ephemeral' };
    }
    // Keep the tool definitions (cacheable prefix) and only forbid CALLS.
    if (request.tools.length && request.toolChoice === 'none') body.tool_choice = 'none';

    // Relay the caller's cancellation AND impose a headers deadline: a
    // wedged local server that accepts the connection but never answers
    // must not hang the agent loop. The idle deadline in readStreamChunk
    // covers the body phase.
    const outerSignal = request.signal ?? new AbortController().signal;
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    if (outerSignal.aborted) onOuterAbort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    // One first-byte deadline PER attempt: a slow first 400 must not eat the
    // retry's own deadline, nor replace a tagged provider HTTP error with a
    // timeout while its body is being read. The body phase has its own idle
    // deadline (readStreamChunk).
    const send = async (payload: Record<string, unknown>): Promise<Response> => {
        const headersTimer = setTimeout(() => controller.abort(), FIRST_BYTE_TIMEOUT_MS);
        try {
            const headers = makeHeaders(request.apiKey, request.sessionId, request.headers);
            // xAI Grok prompt caching uses per-server affinity via x-grok-conv-id.
            if (isXaiHost(request.baseUrl) && request.cacheKey) {
                headers.set('x-grok-conv-id', request.cacheKey);
            }
            return await (request.fetch ?? proxyFetch)(url, withDispatcher({
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
                signal: controller.signal,
            }, request.dispatcher));
        } finally {
            clearTimeout(headersTimer);
        }
    };

    try {
    let response: Response;
    try {
        response = await send(body);
        // Strict OpenAI-compatible servers reject non-standard or unsupported
        // fields with a 400. Negotiate the cap's spelling before considering
        // an unsupported derived cap optional. An explicit caller cap is never
        // dropped. Other optional fields degrade one at a time, with a bound
        // large enough to negotiate every supported field without looping.
        let capSpellingRetried = false;
        for (let attempt = 0; attempt < 9 && !response.ok && response.status === 400; attempt++) {
            const text = await response.text().catch(() => '');
            if ((body.max_tokens != null || body.max_completion_tokens != null) && MAX_TOKENS_REJECT_RE.test(text) && !capSpellingRetried) {
                swapChatOutputTokenField(body);
                capSpellingRetried = true;
            } else if (request.maxTokens == null && (body.max_tokens != null || body.max_completion_tokens != null) && MAX_TOKENS_REJECT_RE.test(text)) {
                delete body.max_tokens;
                delete body.max_completion_tokens;
            } else if (REASONING_CONTENT_REJECT_RE.test(text)) {
                // Thinking mode demands the assistant turn's reasoning BACK.
                // Checked BEFORE the generic reasoning-effort branch, which also
                // matches this text (it contains "thinking") and would only
                // delete `reasoning_effort` - a no-op when the level is default,
                // which let the 400 escape and killed the turn.
                body.messages = withReasoningContent(wireMessages, true);
            } else if ((body.reasoning_effort != null || body.reasoning != null) && REASONING_REJECT_RE.test(text)) {
                // The model/gateway does not accept the reasoning effort - drop
                // it and keep the run instead of failing on a UI convenience.
                delete body.reasoning_effort;
                delete body.reasoning;
            } else if (body.cache_control != null && /cache_control|prompt.?cach/i.test(text)) {
                delete body.cache_control;
                request.promptCacheState!.openRouterCacheDisabled = true;
            } else if (body.prompt_cache_key != null && PROMPT_CACHE_KEY_REJECT_RE.test(text)) {
                // Gateway has no prompt-cache routing key; OpenAI's automatic
                // routing still applies. Retry without the hint and remember.
                delete body.prompt_cache_key;
                request.promptCacheState!.cacheKeyDisabled = true;
            } else if (body.tool_choice != null && TOOL_CHOICE_REJECT_RE.test(text)) {
                // No tool-choice control: fall back to dropping the tool
                // definitions. The wrap-up still cannot call a tool, but its
                // cached prefix is lost - the old behavior.
                delete body.tool_choice;
                delete body.tools;
            } else if (body.stream_options && STREAM_OPTIONS_REJECT_RE.test(text)) {
                // Checked AFTER specific named fields because STREAM_OPTIONS_REJECT_RE
                // includes generic "unknown field / unsupported parameter" phrases that
                // must not wrongly strip usage reporting when another optional field
                // was rejected.
                delete body.stream_options;
            } else {
                throw providerHttpError(400, text);
            }
            response = await send(body);
        }
    } catch (e) {
        if (controller.signal.aborted && !outerSignal.aborted) {
            throw transportTimeoutError(`Model request timed out (no response for ${FIRST_BYTE_TIMEOUT_MS / 1000}s).`);
        }
        throw e;
    }

    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw providerHttpError(response.status, text);
    }

    if (!response.body) {
        throw new ModelStreamError('Model returned no response body.', 'modelStreamIncomplete');
    }

    let text = '';
    let reasoning = '';
    let usage: LocalUsage | null = null;
    const toolDeltas = new Map<number, { id: string; name: string; arguments: string }>();
    const toolSlots = new Map<string, number>();
    let activeToolSlot = 0;
    let nextToolSlot = 0;
    let streamEnded = false;
    let finishReason: string | null = null;

    const consume = (payload: string) => {
        if (payload.trim() === '[DONE]') { streamEnded = true; return; }
        let json: any;
        try {
            json = JSON.parse(payload);
        } catch {
            throw new ModelStreamError('Model returned malformed JSON in its stream; the batch was not executed.');
        }
        validateStreamEvent('chat', json);

        if (json?.error) throw new Error(`Model stream error: ${json.error?.message ?? 'unknown error'}`);
        if (json?.usage) usage = chatUsage(json.usage);
        const delta = json?.choices?.[0]?.delta;
        const hasContentAfterEnd = (d: Record<string, unknown>): boolean => {
            for (const key of ['content', 'reasoning_content', 'reasoning', 'refusal', 'tool_calls', 'function_call']) {
                const value = d[key];
                if (value == null || value === '') continue;
                if (Array.isArray(value) && value.length === 0) continue;
                return true;
            }
            return false;
        };
        if (streamEnded && delta && hasContentAfterEnd(delta)) {
            throw new ModelStreamError('Model returned content after completion.');
        }
        const reason = json?.choices?.[0]?.finish_reason;
        if (typeof reason === 'string' && reason.length > 0) {
            if (streamEnded && reason !== finishReason) throw new ModelStreamError('Model changed its terminal completion reason.');
            finishReason = reason;
            streamEnded = true;
        }
        if (!delta) return;

        const textDelta = typeof delta.content === 'string' ? delta.content : '';
        if (textDelta) {
            text += textDelta;
            onDelta(textDelta);
        }

        // Reasoning models stream chain-of-thought separately from content.
        // DeepSeek/QwQ use `reasoning_content`; some OpenAI-compatible gateways
        // (e.g. OpenRouter) use `reasoning`. The host's `thinking` event carries
        // a CUMULATIVE snapshot, so accumulate and re-emit the whole block.
        const reasoningDelta = typeof delta.reasoning_content === 'string'
            ? delta.reasoning_content
            : typeof delta.reasoning === 'string'
                ? delta.reasoning
                : '';
        if (reasoningDelta) {
            reasoning += reasoningDelta;
            onThinking?.(reasoning);
        }

        const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
        if (calls.length) onToolCall?.();
        for (const call of calls) {
            const existingSlot = call.id ? toolSlots.get(call.id) : undefined;
            const active = toolDeltas.get(activeToolSlot);
            const startsNewCall = call.id && active?.id && active.id !== call.id;
            const index = call.index ?? existingSlot ?? (startsNewCall ? nextToolSlot : activeToolSlot);
            if (!Number.isSafeInteger(index) || index < 0) throw new ModelStreamError('Model returned an invalid tool call identity.');
            const current = toolDeltas.get(index) ?? {
                id: '',
                name: '',
                arguments: '',
            };

            if (call.id) {
                if (current.id && current.id !== call.id) throw new ModelStreamError('Model changed a tool call identity during streaming.');
                if (existingSlot !== undefined && existingSlot !== index) throw new ModelStreamError('Model returned duplicate tool call IDs.');
                current.id = String(call.id);
                toolSlots.set(current.id, index);
            }
            if (call.function?.name) current.name += String(call.function.name);
            if (call.function?.arguments) {
                // Deltas carry strings, but some providers ship the whole
                // arguments object on the first delta - String() would turn it
                // into "[object Object]" and every key would go missing.
                current.arguments += typeof call.function.arguments === 'string'
                    ? call.function.arguments
                    : JSON.stringify(call.function.arguments);
            }

            toolDeltas.set(index, current);
            activeToolSlot = index;
            nextToolSlot = Math.max(nextToolSlot, index + 1);
        }
    };

    for await (const payload of readSseData(response.body, controller.signal)) consume(payload);

    // Compatible servers may use [DONE] instead of finish_reason. Neither
    // clean TCP EOF nor a token/filter cutoff completes an actionable batch.
    if (toolDeltas.size && (!streamEnded || (finishReason != null && !['tool_calls', 'stop', 'function_call'].includes(finishReason)))) {
        throw new ModelStreamError('Model stream ended with an incomplete tool-call batch; no tools were executed.', 'modelStreamIncomplete');
    }
    if (!streamEnded) {
        throw new ModelStreamError('Model stream ended before completion.', 'modelStreamIncomplete');
    }

    // `reasoning` MUST ride along: it is the only carrier of the thinking state
    // for this transport, and the next round has to replay it (see
    // withReasoningContent). Dropping it here is what caused the 400.
    return { ...finalizeCompletion(text, toolDeltas, usage), reasoningContent: reasoning || undefined };
    } finally {
        // Always detach: a throw during fetch/read/consume must not leave the
        // listener bound to the caller's long-lived run signal (parity with the
        // Messages/Responses/Google transports).
        outerSignal.removeEventListener('abort', onOuterAbort);
    }
}

// --- Anthropic Messages API (/messages) -------------------------------------
// Used by OpenCode Zen/Go for claude-*, qwen* and minimax-* models. The wire
// shape differs from chat/completions: system is a top-level param, content is
// a block array, tool calls are `tool_use` blocks and tool results are
// `tool_result` blocks inside a USER message.

function imageBlockFromDataUrl(url: string): Record<string, unknown> | null {
    const match = /^data:([^;]+);base64,(.+)$/i.exec(url);
    if (!match) return null;
    return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
}

function messagesContentBlocks(content: LocalAgentMessage['content']): any[] {
    if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
    if (!Array.isArray(content)) return [];
    const blocks: any[] = [];
    for (const part of content) {
        if (part.type === 'text' && typeof part.text === 'string' && part.text) {
            blocks.push({ type: 'text', text: part.text });
        } else if (part.type === 'image_url' && part.image_url?.url) {
            const image = imageBlockFromDataUrl(part.image_url.url);
            blocks.push(image ?? { type: 'image', source: { type: 'url', url: part.image_url.url } });
        }
    }
    return blocks;
}

/** Legacy snapshots may contain carriers from an earlier API dialect. Only
 * replay shapes this adapter understands; ordinary text/tool rows are the
 * portable fallback when a model or provider has changed. */
function hasReplayBlocks(value: unknown, style: 'messages' | 'responses' | 'google'): value is Record<string, unknown>[] {
    if (!Array.isArray(value) || !value.length) return false;
    return value.every((raw: unknown) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
        const block = raw as Record<string, unknown>;
        if (style === 'messages') return ['text', 'thinking', 'redacted_thinking', 'tool_use'].includes(String(block.type));
        if (style === 'responses') return ['message', 'reasoning', 'function_call'].includes(String(block.type));
        return !('type' in block) && ['text', 'functionCall', 'thoughtSignature', 'inlineData', 'fileData', 'executableCode', 'codeExecutionResult'].some(key => key in block);
    });
}

function toMessagesBody(
    request: LocalAgentRequest,
    messages: LocalAgentMessage[],
    tailNote = '',
): Record<string, unknown> {
    const systemParts: string[] = [];
    const out: any[] = [];

    for (const msg of messages) {
        if (msg.role === 'system') {
            if (typeof msg.content === 'string' && msg.content) systemParts.push(msg.content);
            continue;
        }
        if (msg.role === 'user') {
            const blocks = messagesContentBlocks(msg.content);
            if (!blocks.length) continue;
            const last = out[out.length - 1];
            if (last && last.role === 'user') last.content.push(...blocks);
            else out.push({ role: 'user', content: blocks });
            continue;
        }
        if (msg.role === 'assistant') {
            if (msg.compactedToolCalls?.length && typeof msg.content === 'string') {
                appendMessagesNote(out, msg.content);
                continue;
            }
            appendMessagesNote(out, msg.contextNote ?? '');
            // Prefer the provider-native blocks captured while streaming
            // (thinking + signature + tool_use). Reconstructing from text and
            // tool_calls would drop the thinking state the API requires when a
            // thinking turn is continued.
            if (hasReplayBlocks(msg.providerBlocks, 'messages')) {
                const replay = msg.providerBlocks.map(block => {
                    const { cache_control: _cacheControl, ...content } = block as Record<string, unknown>;
                    return content;
                });
                const last = out[out.length - 1];
                if (last && last.role === 'assistant') last.content.push(...replay);
                else out.push({ role: 'assistant', content: replay });
                continue;
            }
            const blocks: any[] = [];
            if (typeof msg.content === 'string' && msg.content) {
                blocks.push({ type: 'text', text: msg.content });
            } else if (Array.isArray(msg.content)) {
                for (const part of msg.content) {
                    if (part.type === 'text' && part.text) blocks.push({ type: 'text', text: part.text });
                }
            }
            for (const call of msg.tool_calls ?? []) {
                blocks.push({
                    type: 'tool_use',
                    id: call.id,
                    name: call.function.name,
                    input: parseArguments(call.function.arguments),
                });
            }
            if (blocks.length) {
                const last = out[out.length - 1];
                if (last && last.role === 'assistant') last.content.push(...blocks);
                else out.push({ role: 'assistant', content: blocks });
            }
            continue;
        }
        if (msg.role === 'tool') {
            // A tool result may be MULTIModal (MCP screenshots, rendered
            // output): `messagesContentBlocks` already maps both text and
            // image_url parts onto Anthropic blocks, so a screenshot rides the
            // tool_result instead of being dropped.
            const block: Record<string, unknown> = {
                type: 'tool_result',
                tool_use_id: msg.tool_call_id,
                content: typeof msg.content === 'string'
                    ? msg.content
                    : messagesContentBlocks(msg.content),
            };
            // Surface failures so the model can react instead of treating a
            // denied/failed tool as success.
            if (msg.isError) block.is_error = true;
            const last = out[out.length - 1];
            if (last && last.role === 'user' && Array.isArray(last.content)
                && last.content.every((b: any) => b.type === 'tool_result')) {
                last.content.push(block);
            } else {
                out.push({ role: 'user', content: [block] });
            }
            continue;
        }
    }

    // Anthropic requires tool_result blocks to come FIRST in a user turn.
    for (const turn of out) {
        if (turn.role === 'user' && Array.isArray(turn.content)
            && turn.content.some((b: any) => b.type === 'tool_result')) {
            turn.content.sort((a: any, b: any) => (a.type === 'tool_result' ? 0 : 1) - (b.type === 'tool_result' ? 0 : 1));
        }
    }

    // The note is retained on the following response, so cache through it.
    // tool_result blocks still come first in their user turn.
    appendMessagesNote(out, tailNote);
    markMessagesCache(out, request.promptCacheState!);

    const body: Record<string, unknown> = {
        model: request.model,
        // max_tokens is REQUIRED by the Messages API. With no explicit cap,
        // derive a generous one from the context window rather than a silent
        // 4096 that truncates long outputs.
        max_tokens: outputCapFor(request),
        messages: out,
        stream: true,
    };
    const system = systemParts.filter(Boolean).join('\n\n');
    const cacheEnabled = !request.promptCacheState?.messagesCacheDisabled;
    // The system prompt is the stable, cacheable prefix: mark its end as an
    // ephemeral cache breakpoint so Anthropic caches tools + system. The
    // volatile status/hint deliberately lives in the trailing note instead.
    if (system) {
        body.system = [{ type: 'text', text: system, ...(cacheEnabled ? { cache_control: { type: 'ephemeral' } } : {}) }];
    }
    if (request.tools.length) {
        const mappedTools: Record<string, unknown>[] = request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: normalizeToolInputSchema(tool.inputSchema),
        }));
        // When no system prompt is present, mark the last tool so the tool
        // schema prefix is still cached without exceeding the 4-breakpoint cap.
        if (!system && cacheEnabled && mappedTools.length) {
            mappedTools[mappedTools.length - 1].cache_control = { type: 'ephemeral' };
        }
        body.tools = mappedTools;
        // Keep the tool definitions (cached with tools + system) and only
        // forbid CALLS for the wrap-up. Anthropic supports { type: 'none' }.
        if (request.toolChoice === 'none') body.tool_choice = { type: 'none' };
    }
    if (request.temperature != null) body.temperature = request.temperature;
    // Extended thinking: budget_tokens is required, max_tokens MUST exceed it,
    // and Anthropic rejects a modified temperature alongside thinking - so the
    // budget raises the cap and the temperature is dropped when enabled.
    // Clamp both budget and max_tokens against maxOutputLimit (when known) so
    // `max`/`ultra` never exceed the model's hard ceiling (e.g. 64k) and 400.
    // `none` disables thinking: send no thinking block at all.
    if (request.reasoningEffort && request.reasoningEffort !== 'none') {
        const hardCap = Number.isFinite(request.maxOutputLimit) && (request.maxOutputLimit as number) >= 2048
            ? Math.floor(request.maxOutputLimit as number)
            : undefined;
        const rawBudget = thinkingBudgetFor(request.reasoningEffort);
        const budget = hardCap ? Math.min(rawBudget, Math.max(1024, hardCap - 4096)) : rawBudget;
        if ((body.max_tokens as number) <= budget) {
            const desired = budget + 4096;
            body.max_tokens = hardCap ? Math.min(desired, hardCap) : desired;
        }
        body.thinking = { type: 'enabled', budget_tokens: budget };
        delete body.temperature;
    }
    return body;
}

/** Remove every cache_control breakpoint from a Messages body (a gateway
 *  rejected the field). Returns true when something was removed. */
function stripCacheControl(body: Record<string, unknown>): boolean {
    let removed = false;
    const visit = (block: any) => {
        if (block && typeof block === 'object' && block.cache_control) {
            delete block.cache_control;
            removed = true;
        }
    };
    const system = body.system as any[] | undefined;
    if (Array.isArray(system)) system.forEach(visit);
    const tools = body.tools as any[] | undefined;
    if (Array.isArray(tools)) tools.forEach(visit);
    const messages = body.messages as any[] | undefined;
    if (Array.isArray(messages)) {
        for (const message of messages) {
            if (Array.isArray(message?.content)) message.content.forEach(visit);
        }
    }
    return removed;
}

function mergeMessagesUsage(raw: any, previous: LocalUsage | null): LocalUsage {
    // Anthropic reports `input_tokens` as the UNCACHED input only; the
    // cache-creation and cache-read portions are separate fields. The total
    // prompt - what actually occupies the window - is their sum, otherwise a
    // cached long prefix makes compaction think there is room to spare.
    const num = (value: unknown): number => (Number.isFinite(value) ? (value as number) : 0);
    const totalInput = num(raw?.input_tokens)
        + num(raw?.cache_creation_input_tokens)
        + num(raw?.cache_read_input_tokens);
    const input = totalInput > 0 ? totalInput : previous?.promptTokens ?? null;
    const output = Number.isFinite(raw?.output_tokens) ? raw.output_tokens : previous?.completionTokens ?? null;
    const cached = Number.isFinite(raw?.cache_read_input_tokens) ? raw.cache_read_input_tokens : previous?.cachedTokens ?? null;
    // Newly-written cache tokens are billed at 1.25x input; carry them out of
    // `input_tokens` so cost does not treat them as ordinary uncached input.
    const cacheWrite = Number.isFinite(raw?.cache_creation_input_tokens)
        ? raw.cache_creation_input_tokens
        : previous?.cacheWriteTokens ?? null;
    return { promptTokens: input, completionTokens: output, totalTokens: null, cachedTokens: cached, cacheWriteTokens: cacheWrite };
}

async function requestMessagesCompletion(
    request: LocalAgentRequest,
    messages: LocalAgentMessage[],
    tailNote: string,
    onDelta: (textDelta: string) => void,
    onThinking?: (thinking: string) => void,
    onToolCall?: () => void,
): Promise<CompletionResult> {
    const url = endpointUrl(request.baseUrl, 'messages');
    const body = toMessagesBody(request, messages, tailNote);

    const outerSignal = request.signal ?? new AbortController().signal;
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    if (outerSignal.aborted) onOuterAbort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    // One first-byte deadline PER attempt: a slow first 400 must not eat the
    // retry's own deadline, nor replace a tagged provider HTTP error with a
    // timeout while its body is being read. The body phase has its own idle
    // deadline (readStreamChunk).
    const send = async (payload: Record<string, unknown>): Promise<Response> => {
        const headersTimer = setTimeout(() => controller.abort(), FIRST_BYTE_TIMEOUT_MS);
        try {
            return await (request.fetch ?? proxyFetch)(url, withDispatcher({
                method: 'POST',
                headers: makeMessagesHeaders(request.apiKey, request.sessionId, request.headers),
                body: JSON.stringify(payload),
                signal: controller.signal,
            }, request.dispatcher));
        } finally {
            clearTimeout(headersTimer);
        }
    };

    try {
    let response: Response;
    try {
        response = await send(body);
        // Some Messages-compatible gateways reject `cache_control` and others
        // reject extended thinking. Strip them one at a time (bounded) rather
        // than failing the turn - caching and thinking are optimizations.
        for (let attempt = 0; attempt < 3 && !response.ok && response.status === 400; attempt++) {
            const text = await response.text().catch(() => '');
            if (/cache_control|prompt.?cach/i.test(text) && stripCacheControl(body)) {
                request.promptCacheState!.messagesCacheDisabled = true;
                delete request.promptCacheState!.pendingBoundary;
                response = await send(body);
            } else if (body.thinking && REASONING_REJECT_RE.test(text)) {
                // Gateway/model refuses extended thinking - drop it, restore
                // the temperature and output cap we suppressed for thinking,
                // and let the runtime's own default apply.
                delete body.thinking;
                if (request.temperature != null) body.temperature = request.temperature;
                body.max_tokens = outputCapFor(request);
                response = await send(body);
            } else if (body.tool_choice != null && TOOL_CHOICE_REJECT_RE.test(text)) {
                // No tool-choice control: drop the definitions too, so the
                // wrap-up still cannot call a tool (cached prefix is lost).
                delete body.tool_choice;
                delete body.tools;
                response = await send(body);
            } else {
                throw providerHttpError(400, text);
            }
        }
    } catch (e) {
        if (controller.signal.aborted && !outerSignal.aborted) {
            throw transportTimeoutError(`Model request timed out (no response for ${FIRST_BYTE_TIMEOUT_MS / 1000}s).`);
        }
        throw e;
    }

    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw providerHttpError(response.status, text);
    }
    if (!response.body) throw new ModelStreamError('Model returned no response body.', 'modelStreamIncomplete');

    let text = '';
    let reasoning = '';
    let usage: LocalUsage | null = null;
    const toolDeltas = new Map<number | string, { id: string; name: string; arguments: string }>();
    // Provider-native content blocks, in emission order, so a thinking +
    // tool_use turn can be replayed verbatim on the continuation request.
    const blockOrder: number[] = [];
    const blocks = new Map<number, any>();
    const partialJson = new Map<number, string>();
    const closedBlocks = new Set<number>();
    let streamEnded = false;
    let stopReason: string | null = null;

    const consume = (payload: string) => {
        let json: any;
        try {
            json = JSON.parse(payload);
        } catch {
            throw new ModelStreamError('Model returned malformed JSON in its stream; the batch was not executed.');
        }
        validateStreamEvent('messages', json);
        if (streamEnded && json.type !== 'ping') throw new ModelStreamError('Model returned content after completion.');
        if (stopReason && /^content_block_/.test(json.type)) throw new ModelStreamError('Model returned content after completion.');
        switch (json?.type) {
            case 'message_start':
                if (json.message?.usage) usage = mergeMessagesUsage(json.message.usage, usage);
                break;
            case 'content_block_start': {
                const block = json.content_block;
                const index = streamIndex(json.index);
                if (!Number.isSafeInteger(index) || index < 0) throw new ModelStreamError('Model returned an invalid content block identity.');
                if (blocks.has(index) || closedBlocks.has(index)) throw new ModelStreamError('Model returned a duplicate content block identity.');
                if (block?.type === 'tool_use') {
                    onToolCall?.();
                    toolDeltas.set(index, { id: String(block.id ?? ''), name: String(block.name ?? ''), arguments: '' });
                    blocks.set(index, { type: 'tool_use', id: String(block.id ?? ''), name: String(block.name ?? ''), input: block.input ?? {} });
                } else if (block?.type === 'thinking') {
                    const initial = typeof block.thinking === 'string' ? block.thinking : '';
                    if (initial) {
                        reasoning += initial;
                        onThinking?.(reasoning);
                    }
                    blocks.set(index, {
                        type: 'thinking',
                        thinking: initial,
                        signature: typeof block.signature === 'string' ? block.signature : '',
                    });
                } else if (block?.type === 'redacted_thinking') {
                    blocks.set(index, { type: 'redacted_thinking', data: block.data });
                } else if (block?.type === 'text') {
                    const initial = typeof block.text === 'string' ? block.text : '';
                    if (initial) {
                        text += initial;
                        onDelta(initial);
                    }
                    blocks.set(index, { type: 'text', text: initial });
                } else if (block?.type) {
                    blocks.set(index, { ...block });
                }
                if (blocks.has(index) && !blockOrder.includes(index)) blockOrder.push(index);
                break;
            }
            case 'content_block_delta': {
                const delta = json.delta;
                const index = streamIndex(json.index);
                const block = blocks.get(index);
                if (!block) throw new ModelStreamError('Model returned an unmatched content block delta.');
                if (closedBlocks.has(index)) throw new ModelStreamError('Model returned content after a block finished.');
                if ((delta.type === 'input_json_delta' && block.type !== 'tool_use')
                    || (delta.type === 'text_delta' && block.type !== 'text')
                    || (['thinking_delta', 'signature_delta'].includes(delta.type) && block.type !== 'thinking')) {
                    throw new ModelStreamError('Model returned an invalid content block delta type.');
                }
                if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
                    text += delta.text;
                    onDelta(delta.text);
                    if (block) block.text = (block.text ?? '') + delta.text;
                } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
                    reasoning += delta.thinking;
                    onThinking?.(reasoning);
                    if (block) block.thinking = (block.thinking ?? '') + delta.thinking;
                } else if (delta?.type === 'signature_delta' && typeof delta.signature === 'string') {
                    if (block) block.signature = (block.signature ?? '') + delta.signature;
                } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
                    onToolCall?.();
                    const current = toolDeltas.get(index);
                    if (current) current.arguments += delta.partial_json;
                    partialJson.set(index, (partialJson.get(index) ?? '') + delta.partial_json);
                }
                break;
            }
            case 'content_block_stop': {
                const index = streamIndex(json.index);
                const block = blocks.get(index);
                if (!block || closedBlocks.has(index)) throw new ModelStreamError('Model returned an unmatched or duplicate content block stop.');
                closedBlocks.add(index);
                if (block?.type === 'tool_use') {
                    const raw = partialJson.get(index) ?? '';
                    if (raw) block.input = parseArguments(raw);
                    toolDeltas.get(index)!.arguments = raw || JSON.stringify(block.input);
                }
                break;
            }
            case 'message_delta':
                if (json.usage) usage = mergeMessagesUsage(json.usage, usage);
                if (typeof json.delta?.stop_reason === 'string') {
                    if (stopReason && stopReason !== json.delta.stop_reason) throw new ModelStreamError('Model changed its terminal completion reason.');
                    stopReason = json.delta.stop_reason;
                }
                break;
            case 'message_stop':
                streamEnded = true;
                break;
            case 'error':
                throw new Error(`Model stream error: ${json.error?.message ?? 'unknown error'}`);
        }
    };

    for await (const payload of readSseData(response.body, controller.signal)) consume(payload);
    const hasOpenBlock = [...blocks.keys()].some(index => !closedBlocks.has(index));
    if (toolDeltas.size && (!streamEnded || (stopReason != null && !['tool_use', 'end_turn'].includes(stopReason)) || hasOpenBlock)) {
        throw new ModelStreamError('Model stream ended with an incomplete tool-call batch; no tools were executed.', 'modelStreamIncomplete');
    }
    if (!streamEnded || hasOpenBlock) {
        throw new ModelStreamError('Model stream ended before completion.', 'modelStreamIncomplete');
    }
    const providerBlocks = blockOrder.map((index) => blocks.get(index)).filter(Boolean);
    commitPromptCacheBoundary(request.promptCacheState);
    return { ...finalizeCompletion(text, toolDeltas, usage), providerBlocks };
    } finally {
        // Always detach: a throw during fetch/read/consume must not leave the
        // listener bound to the caller's long-lived run signal.
        outerSignal.removeEventListener('abort', onOuterAbort);
    }
}

// --- OpenAI Responses API (/responses) --------------------------------------
// Used by OpenCode Zen/Go for gpt-*, grok-* and muse-spark-* models. Streams
// typed events (`response.output_text.delta`, `response.function_call_arguments
// .delta`, `response.completed`) instead of chat-completion chunks.

/**
 * `{inlineData}` for a Google part. Accepts both wire encodings of an image:
 * a `data:` URL (the negotiated default) and RAW base64 (the negotiated swap
 * after a 400 - a bare base64 payload carries no MIME type, so we cannot
 * recover it here and drop the part rather than send an invalid one).
 */
function googleInlineData(url: string): { inlineData: { mimeType: string; data: string } } | null {
    const mime = dataUrlMime(url);
    const data = dataUrlPayload(url);
    if (!mime || !data) return null;
    return { inlineData: { mimeType: mime, data } };
}

/**
 * Whether a Google content part belongs to a tool-result turn (a
 * functionResponse, or an inlineData that rode along with one). Used to decide
 * whether another tool result merges into the existing user turn.
 */
function isGoogleToolResultPart(part: any): boolean {
    return !!part && (!!part.functionResponse || !!part.inlineData);
}

/** The concatenated text parts of a message, ignoring any image parts. */
function textPartOf(content: LocalAgentMessage['content']): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .filter((p) => p.type === 'text' && typeof p.text === 'string')
        .map((p) => (p as { text: string }).text)
        .join('\n');
}

function responsesUserContent(content: LocalAgentMessage['content']): any[] {
    if (typeof content === 'string') return content ? [{ type: 'input_text', text: content }] : [];
    if (!Array.isArray(content)) return [];
    const out: any[] = [];
    for (const part of content) {
        if (part.type === 'text' && typeof part.text === 'string' && part.text) {
            out.push({ type: 'input_text', text: part.text });
        } else if (part.type === 'image_url' && part.image_url?.url) {
            out.push({ type: 'input_image', image_url: part.image_url.url });
        }
    }
    return out;
}

function toResponsesBody(
    request: LocalAgentRequest,
    messages: LocalAgentMessage[],
    tailNote = '',
): Record<string, unknown> {
    const instructions: string[] = [];
    const input: any[] = [];
    const explicitCache = usesResponsesCacheBreakpoints(request);

    for (const msg of messages) {
        if (msg.role === 'system') {
            if (typeof msg.content === 'string' && msg.content) instructions.push(msg.content);
            continue;
        }
        if (msg.role === 'user') {
            const content = responsesUserContent(msg.content);
            if (content.length) input.push({ role: 'user', content });
            continue;
        }
        if (msg.role === 'assistant') {
            appendResponsesNote(input, msg.contextNote ?? '', explicitCache);
            // Prefer the provider-native output items (reasoning + message +
            // function_call) captured while streaming; the Responses API wants
            // them replayed verbatim so reasoning state survives a tool turn.
            if (hasReplayBlocks(msg.providerBlocks, 'responses')) {
                for (const item of msg.providerBlocks) input.push(item);
                continue;
            }
            const content: any[] = [];
            if (typeof msg.content === 'string' && msg.content) {
                content.push({ type: 'output_text', text: msg.content });
            } else if (Array.isArray(msg.content)) {
                for (const part of msg.content) {
                    if (part.type === 'text' && part.text) content.push({ type: 'output_text', text: part.text });
                }
            }
            if (content.length) input.push({ role: 'assistant', content });
            for (const call of msg.tool_calls ?? []) {
                input.push({
                    type: 'function_call',
                    call_id: call.id,
                    name: call.function.name,
                    arguments: call.function.arguments || '{}',
                    ...(request.subscription ? { namespace: 'xratu' } : {}),
                });
            }
            continue;
        }
        if (msg.role === 'tool') {
            // `function_call_output.output` is a TEXT field. A multimodal tool
            // result therefore splits: the text goes in the call output, and
            // any images follow as a separate user message. This is what goose
            // does for the same reason (formats/openai.rs:352-401) - lifting
            // the image rather than dropping it.
            const text = typeof msg.content === 'string' ? msg.content : textPartOf(msg.content);
            input.push({
                type: 'function_call_output',
                call_id: msg.tool_call_id,
                output: text,
            });
            if (Array.isArray(msg.content)) {
                const imageParts = msg.content.filter(
                    (p) => p.type === 'image_url' && p.image_url?.url,
                ) as Array<{ type: 'image_url'; image_url: { url: string } }>;
                if (imageParts.length) {
                    input.push({
                        role: 'user',
                        content: [
                            {
                                type: 'input_text',
                                text: imageParts.length === 1
                                    ? 'Image returned by the previous tool call:'
                                    : `Images returned by the previous tool call (${imageParts.length}):`,
                            },
                            ...imageParts.map((p) => ({ type: 'input_image', image_url: p.image_url.url })),
                        ],
                    });
                }
            }
            continue;
        }
    }

    const sys = instructions.filter(Boolean).join('\n\n');
    // Keep status in its own block and replay it from contextNote next time.
    // Cache through the complete prefix, including this now-retained note.
    appendResponsesNote(input, tailNote, explicitCache);
    if (explicitCache) markResponsesCache(input, sys, request.promptCacheState!);

    const body: Record<string, unknown> = { model: request.model, input, stream: true };
    if (explicitCache) {
        body.prompt_cache_options = { mode: 'explicit',
            ...(request.promptCacheState?.responseId ? { comparison_response_id: request.promptCacheState.responseId } : {}),
        };
    } else if (sys) body.instructions = sys;
    if (request.tools.length) {
        body.tools = request.tools.map((tool) => ({
            type: 'function',
            name: tool.name,
            description: tool.description,
            parameters: normalizeToolInputSchema(tool.inputSchema),
        }));
    }
    // The ChatGPT (Codex) backend REJECTS max_output_tokens, so sending a cap
    // there would spend a round trip on the 400-degradation retry below; it
    // also requires store:false, and only returns replayable reasoning when
    // it is asked for the encrypted form (Codex CLI sends all three).
    const subscriptionHost = request.subscription || isChatGptSubscriptionHost(request.baseUrl);
    if (subscriptionHost || supportsAllTurnsReasoning(request)) {
        body.store = false;
        body.include = ['reasoning.encrypted_content'];
        if (request.subscription && body.tools) body.tools = [{
            type: 'namespace', name: 'xratu', description: 'Tools executed locally by Xratu', tools: body.tools,
        }];
    }
    if (!subscriptionHost) body.max_output_tokens = outputCapFor(request);
    if (!request.subscription && request.temperature != null) body.temperature = request.temperature;
    // Responses reasoning models take an effort object (chat uses
    // `reasoning_effort`); forward the user's thinking level and request
    // concise reasoning summaries (`summary: 'auto'`) matching T3 Code.
    // When effort is unset (default), still request summaries for reasoning-
    // capable (or unknown) Responses models so thinking summaries stream; the
    // 400 retry fallback below drops `reasoning.summary` / `reasoning` if a
    // gateway or model rejects it.
    const known = knownModelKnowledge(request.model);
    if (request.reasoningEffort) {
        body.reasoning = request.reasoningEffort === 'none'
            ? { effort: request.reasoningEffort }
            : { effort: request.reasoningEffort, summary: 'auto' };
    } else if (known?.supportsReasoning !== false) {
        body.reasoning = { summary: 'auto' };
    }
    if (usesAllTurnsReasoning(request)) body.reasoning = {
        ...(body.reasoning as Record<string, unknown> | undefined), context: 'all_turns',
    };
    // OpenAI prompt caching routing hint (see requestChatCompletion).
    if (request.cacheKey && supportsPromptCacheKey(request.baseUrl) && !request.promptCacheState?.cacheKeyDisabled) {
        body.prompt_cache_key = request.cacheKey;
    }
    // Keep the tool definitions (cacheable prefix) and only forbid CALLS.
    if (request.tools.length && request.toolChoice === 'none') body.tool_choice = 'none';
    return body;
}

function responsesUsage(raw: any): LocalUsage {
    const cached = raw?.input_tokens_details?.cached_tokens;
    const cacheWrite = raw?.input_tokens_details?.cache_write_tokens;
    return {
        promptTokens: Number.isFinite(raw?.input_tokens) ? raw.input_tokens : null,
        completionTokens: Number.isFinite(raw?.output_tokens) ? raw.output_tokens : null,
        totalTokens: Number.isFinite(raw?.total_tokens) ? raw.total_tokens : null,
        cachedTokens: Number.isFinite(cached) ? cached : null,
        cacheWriteTokens: Number.isFinite(cacheWrite) ? cacheWrite : null,
    };
}

async function requestResponsesCompletion(
    request: LocalAgentRequest,
    messages: LocalAgentMessage[],
    tailNote: string,
    onDelta: (textDelta: string) => void,
    onThinking?: (thinking: string) => void,
    onToolCall?: () => void,
): Promise<CompletionResult> {
    const url = endpointUrl(request.baseUrl, 'responses');
    let body = toResponsesBody(request, messages, tailNote);

    const outerSignal = request.signal ?? new AbortController().signal;
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    if (outerSignal.aborted) onOuterAbort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    // One first-byte deadline PER attempt: a slow first 400 must not eat the
    // retry's own deadline, nor replace a tagged provider HTTP error with a
    // timeout while its body is being read. The body phase has its own idle
    // deadline (readStreamChunk).
    const send = async (payload: Record<string, unknown>): Promise<Response> => {
        const headersTimer = setTimeout(() => controller.abort(), FIRST_BYTE_TIMEOUT_MS);
        try {
            const headers = makeHeaders(request.apiKey, request.sessionId, request.headers);
            if ((request.subscription || isChatGptSubscriptionHost(request.baseUrl)) && request.cacheKey) {
                headers.set('session-id', request.cacheKey);
                headers.set('thread-id', request.cacheKey);
            }
            return await (request.fetch ?? proxyFetch)(url, withDispatcher({
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
                signal: controller.signal,
            }, request.dispatcher));
        } finally {
            clearTimeout(headersTimer);
        }
    };

    try {
    let response: Response;
    try {
        response = await send(body);
        // Not every Responses-compatible gateway accepts a derived
        // `max_output_tokens` or the reasoning effort object; drop them one at
        // a time (bounded) rather than fail the turn. An explicitly requested
        // cap is never dropped.
        for (let attempt = 0; attempt < 6 && !response.ok && (response.status === 400 || response.status === 422); attempt++) {
            const status = response.status;
            const text = await response.text().catch(() => '');
            if (body.prompt_cache_options && /prompt_cache_options|prompt_cache_breakpoint/i.test(text)) {
                request.promptCacheState!.disabled = true;
                request.promptCacheState!.responseId = undefined;
                request.promptCacheState!.boundary = undefined;
                request.promptCacheState!.pendingBoundary = undefined;
                const compatible = toResponsesBody(request, messages, tailNote);
                for (const field of ['max_output_tokens', 'reasoning', 'prompt_cache_key', 'tool_choice', 'tools']) {
                    if (!(field in body)) delete compatible[field];
                }
                body = compatible;
                response = await send(body);
            } else if ((body.reasoning as Record<string, unknown> | undefined)?.context
                && /reasoning[ ._]context|all_turns/i.test(text)) {
                delete (body.reasoning as Record<string, unknown>).context;
                if (!Object.keys(body.reasoning as Record<string, unknown>).length) delete body.reasoning;
                request.promptCacheState!.reasoningContextDisabled = true;
                response = await send(body);
            } else if (request.maxTokens == null && body.max_output_tokens != null && MAX_TOKENS_REJECT_RE.test(text)) {
                delete body.max_output_tokens;
                response = await send(body);
            } else if ((body.reasoning as Record<string, unknown> | undefined)?.summary
                && /summary|reasoning\.summary/i.test(text)) {
                delete (body.reasoning as Record<string, unknown>).summary;
                if (!Object.keys(body.reasoning as Record<string, unknown>).length) delete body.reasoning;
                response = await send(body);
            } else if (body.reasoning && (REASONING_REJECT_RE.test(text)
                || /\breasoning\b.{0,80}(?:extra_forbidden|not permitted|not allowed|unexpected|unknown|unrecognized|unsupported)/i.test(text))) {
                // Model/gateway rejects the reasoning object - retry
                // without it so the run proceeds at the runtime default.
                delete body.reasoning;
                response = await send(body);
            } else if (body.prompt_cache_key != null && PROMPT_CACHE_KEY_REJECT_RE.test(text)) {
                // No prompt-cache routing key on this gateway; automatic
                // routing still applies. Retry without the hint and remember.
                delete body.prompt_cache_key;
                request.promptCacheState!.cacheKeyDisabled = true;
                response = await send(body);
            } else if (body.tool_choice != null && TOOL_CHOICE_REJECT_RE.test(text)) {
                // No tool-choice control: drop the definitions too, so the
                // wrap-up still cannot call a tool (cached prefix is lost).
                delete body.tool_choice;
                delete body.tools;
                response = await send(body);
            } else {
                throw providerHttpError(status, text);
            }
        }
    } catch (e) {
        if (controller.signal.aborted && !outerSignal.aborted) {
            throw transportTimeoutError(`Model request timed out (no response for ${FIRST_BYTE_TIMEOUT_MS / 1000}s).`);
        }
        throw e;
    }

    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw providerHttpError(response.status, text);
    }
    if (!response.body) throw new ModelStreamError('Model returned no response body.', 'modelStreamIncomplete');

    let text = '';
    let reasoning = '';
    let usage: LocalUsage | null = null;
    const toolDeltas = new Map<number | string, { id: string; name: string; arguments: string }>();
    // Output items (reasoning, message, function_call) in order, so a reasoning
    // + tool-call turn can be replayed verbatim on the continuation request.
    const itemsByIndex = new Map<number, any>();
    const itemIndexById = new Map<string, number>();
    const closedItems = new Set<number>();
    const closedFunctionCalls = new Set<number>();
    let completedItems: any[] | null = null;
    let completed = false;
    let cacheDiagnostic: CompletionResult['cacheDiagnostic'];

    const rememberCall = (item: any) => {
        if (item?.type !== 'function_call') return;
        const key = String(item.id ?? item.call_id ?? '');
        if (!key) throw new ModelStreamError('Model returned an invalid tool call identity.');
        const previous = toolDeltas.get(key);
        if (previous && ((item.call_id && item.call_id !== previous.id) || (previous.name && item.name && item.name !== previous.name))) {
            throw new ModelStreamError('Model changed a tool call identity during streaming.');
        }
        if (!previous) onToolCall?.();
        toolDeltas.set(key, {
            id: String(item.call_id ?? item.id ?? ''),
            name: String(item.name ?? previous?.name ?? ''),
            arguments: typeof item.arguments === 'string' ? item.arguments : previous?.arguments ?? '',
        });
    };

    const rememberItem = (item: Record<string, unknown>, index: number, done: boolean) => {
        const previous = itemsByIndex.get(index);
        const identity = item.id ?? item.call_id;
        if (closedItems.has(index) || (!done && previous)) throw new ModelStreamError('Model returned a duplicate output item identity.');
        if (previous && (previous.type !== item.type || (previous.id ?? previous.call_id) !== identity
            || (previous.call_id && previous.call_id !== item.call_id))) {
            throw new ModelStreamError('Model changed an output item identity during streaming.');
        }
        if (typeof identity === 'string') {
            const owner = itemIndexById.get(identity);
            if (owner !== undefined && owner !== index) throw new ModelStreamError('Model returned a duplicate output item identity.');
            itemIndexById.set(identity, index);
        }
        itemsByIndex.set(index, item);
        if (done) closedItems.add(index);
        rememberCall(item);
    };

    const consume = (payload: string) => {
        let json: any;
        try {
            json = JSON.parse(payload);
        } catch {
            throw new ModelStreamError('Model returned malformed JSON in its stream; the batch was not executed.');
        }
        validateStreamEvent('responses', json);
        if (completed && /^response\.(completed|output_|function_call_|reasoning_|refusal)/.test(json.type ?? '')) {
            throw new ModelStreamError('Model returned content after completion.');
        }
        if (['response.output_text.delta', 'response.refusal.delta', 'response.reasoning_summary_text.delta', 'response.reasoning_text.delta'].includes(json.type)) {
            const index = itemIndexById.get(json.item_id);
            if ((index !== undefined && closedItems.has(index)) || closedItems.has(json.output_index)) {
                throw new ModelStreamError('Model returned content after its output item finished.');
            }
        }
        switch (json?.type) {
            case 'response.output_text.delta':
            case 'response.refusal.delta':
                if (typeof json.delta === 'string' && json.delta) {
                    text += json.delta;
                    onDelta(json.delta);
                }
                break;
            case 'response.reasoning_summary_part.added':
                if (reasoning.length > 0 && !reasoning.endsWith('\n\n')) {
                    reasoning += reasoning.endsWith('\n') ? '\n' : '\n\n';
                }
                break;
            case 'response.reasoning_summary_text.delta':
            case 'response.reasoning_text.delta':
                if (typeof json.delta === 'string' && json.delta) {
                    reasoning += json.delta;
                    onThinking?.(reasoning);
                }
                break;
            case 'response.output_item.added': {
                rememberItem(json.item, streamIndex(json.output_index), false);
                break;
            }
            case 'response.output_item.done': {
                // The done event carries the COMPLETE item (with arguments and
                // any reasoning payload) - the best thing to replay.
                rememberItem(json.item, streamIndex(json.output_index), true);
                break;
            }
            case 'response.function_call_arguments.delta': {
                onToolCall?.();
                const current = toolDeltas.get(String(json.item_id ?? ''));
                const index = itemIndexById.get(json.item_id);
                if (!current || index === undefined || closedItems.has(index)) throw new ModelStreamError('Model returned an unmatched or finalized argument item identity.');
                current.arguments += json.delta;
                break;
            }
            case 'response.function_call_arguments.done': {
                const current = toolDeltas.get(String(json.item_id ?? ''));
                const index = itemIndexById.get(json.item_id);
                if (!current || index === undefined || closedItems.has(index)) throw new ModelStreamError('Model returned an unmatched or finalized argument item identity.');
                current.arguments = json.arguments;
                closedFunctionCalls.add(index);
                break;
            }
            case 'response.completed':
                completed = true;
                if (json.response?.usage) usage = responsesUsage(json.response.usage);
                if (typeof json.response?.id === 'string') request.promptCacheState!.responseId = json.response.id;
                if (json.response?.prompt_cache_diagnostics) {
                    const diagnostic = json.response.prompt_cache_diagnostics;
                    cacheDiagnostic = {
                        ...(typeof diagnostic.type === 'string' ? { type: diagnostic.type.slice(0, 80) } : {}),
                        ...(typeof diagnostic.reason === 'string' ? { reason: diagnostic.reason.slice(0, 80) } : {}),
                    };
                }
                if (typeof json.response?.reasoning?.context === 'string') {
                    cacheDiagnostic = { ...cacheDiagnostic, reasoningContext: json.response.reasoning.context.slice(0, 80) };
                }
                if (Array.isArray(json.response?.output)) completedItems = json.response.output;
                break;
            case 'response.failed':
                throw new Error(`Model response failed: ${json.response?.error?.message ?? 'unknown error'}`);
            case 'response.incomplete':
                throw new Error(`Model response incomplete: ${json.response?.incomplete_details?.reason ?? 'unknown reason'}`);
            case 'error':
                throw new Error(`Model stream error: ${json.error?.message ?? 'unknown error'}`);
        }
    };

    for await (const payload of readSseData(response.body, controller.signal)) consume(payload);
    if (!completed && (request.subscription || toolDeltas.size > 0)) {
        throw new ModelStreamError('Model stream ended without response.completed', 'modelStreamIncomplete');
    }
    // If the stream omitted output_item.done / completed.output, the stored
    // function_call item still has empty arguments - backfill from the
    // accumulated deltas so the continuation isn't sent with an empty call.
    for (const item of itemsByIndex.values()) {
        if (item?.type === 'function_call' && !item.arguments) {
            const call = toolDeltas.get(String(item.id ?? item.call_id ?? ''));
            if (call?.arguments) item.arguments = call.arguments;
        }
    }
    // Some OpenAI subscription streams send complete output_item.done events
    // but leave completed.output empty. Do not erase those finalized calls
    // (or reasoning replay carriers) with the empty terminal snapshot. Never
    // promote an unfinished streamed item into an executable call, though.
    const terminalItems = completedItems as Record<string, unknown>[] | null;
    const hasOpenItem = [...itemsByIndex.keys()].some(index => !closedItems.has(index));
    const hasOpenFunctionCall = [...itemsByIndex.entries()].some(([index, item]) => !closedItems.has(index) && !closedFunctionCalls.has(index) && item?.type === 'function_call');
    if ((terminalItems?.length === 0 && hasOpenItem) || (!terminalItems && hasOpenFunctionCall)) {
        throw new ModelStreamError('Model completion omitted unfinished output items; no tools were executed.', 'modelStreamIncomplete');
    }
    const providerBlocks = terminalItems?.length ? terminalItems
        : [...itemsByIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item);
    // Finalized items are authoritative for execution as well as replay.
    // Relays may coalesce deltas, and an interrupted argument delta must not
    // replace the complete JSON that the final item actually approved.
    if (completedItems) {
        const itemIds = new Set<string>();
        for (const item of providerBlocks) {
            const identity = item?.id ?? (item?.type === 'function_call' ? item.call_id : undefined);
            if (typeof identity !== 'string' || !identity) continue;
            if (itemIds.has(identity)) throw new ModelStreamError('Model returned duplicate output item identities; the batch was not executed.');
            itemIds.add(identity);
        }
    }
    // Execution and replay share canonical output order even when the stream
    // interleaves declarations and omits completed.output.
    toolDeltas.clear();
    for (const item of providerBlocks) rememberCall(item);
    const finalText = providerBlocks.filter(item => item?.type === 'message')
        .flatMap(item => Array.isArray(item.content) ? item.content : [])
        .map(block => block?.type === 'output_text' ? block.text : block?.type === 'refusal' ? block.refusal : '')
        .filter(value => typeof value === 'string').join('');
    if (finalText) {
        if (finalText.startsWith(text) && finalText.length > text.length) onDelta(finalText.slice(text.length));
        text = finalText;
    }
    cacheDiagnostic = { ...cacheDiagnostic, outputTypes: providerBlocks.slice(0, 16)
        .map(item => String(item?.type ?? 'unknown').slice(0, 80)) };
    commitPromptCacheBoundary(request.promptCacheState);
    return { ...finalizeCompletion(text, toolDeltas, usage), providerBlocks, cacheDiagnostic };
    } finally {
        // Always detach: a throw during fetch/read/consume must not leave the
        // listener bound to the caller's long-lived run signal.
        outerSignal.removeEventListener('abort', onOuterAbort);
    }
}

// --- Google Generative Language API (:streamGenerateContent) ----------------
// Used by OpenCode Zen for gemini-* models. Different again: contents/parts,
// functionCall/functionResponse (by NAME, not id), and thought parts.

/** Best-effort MIME type from a URL's extension (Google's fileData needs one). */
function guessImageMime(url: string): string {
    const path = url.split(/[?#]/)[0].toLowerCase();
    if (path.endsWith('.png')) return 'image/png';
    if (path.endsWith('.webp')) return 'image/webp';
    if (path.endsWith('.gif')) return 'image/gif';
    return 'image/jpeg';
}

function googlePartsFromContent(content: LocalAgentMessage['content']): any[] {
    if (typeof content === 'string') return content ? [{ text: content }] : [];
    if (!Array.isArray(content)) return [];
    const parts: any[] = [];
    for (const part of content) {
        if (part.type === 'text' && typeof part.text === 'string' && part.text) {
            parts.push({ text: part.text });
        } else if (part.type === 'image_url' && part.image_url?.url) {
            const match = /^data:([^;]+);base64,(.+)$/i.exec(part.image_url.url);
            if (match) {
                parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
            } else if (/^https?:\/\//i.test(part.image_url.url)) {
                // Remote images can't be inlined; hand Google the URI (it
                // fetches/infer the type) instead of silently dropping it.
                parts.push({ fileData: { fileUri: part.image_url.url, mimeType: guessImageMime(part.image_url.url) } });
            }
        }
    }
    return parts;
}

/** Parallel executors report in completion order. Older Google models have
 * no call IDs, so preserve declaration order when returning a result batch,
 * especially when several calls share the same function name. */
function orderedToolResults(messages: LocalAgentMessage[]): LocalAgentMessage[] {
    const out: LocalAgentMessage[] = [];
    let order = new Map<string, number>();
    for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        if (message.role !== 'tool') {
            order = new Map((message.tool_calls ?? []).map((call, index) => [call.id, index]));
            out.push(message);
            continue;
        }
        const batch: LocalAgentMessage[] = [message];
        while (messages[i + 1]?.role === 'tool') batch.push(messages[++i]);
        batch.sort((a, b) => (order.get(a.tool_call_id ?? '') ?? Infinity) - (order.get(b.tool_call_id ?? '') ?? Infinity));
        out.push(...batch);
    }
    return out;
}

const GOOGLE_UNSUPPORTED_SCHEMA_KEYS = new Set([
    'additionalProperties',
    '$schema',
    '$id',
    '$defs',
    'definitions',
    '$comment',
    'default',
    'examples',
    'title',
    'readOnly',
    'writeOnly',
    'unevaluatedProperties',
    'patternProperties',
    'dependentRequired',
    'minLength',
    'maxLength',
    'minimum',
    'maximum',
    'exclusiveMinimum',
    'exclusiveMaximum',
    'multipleOf',
    'pattern',
    'uniqueItems',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
    'format',
    'const',
]);

/**
 * Normalize a tool's JSON Schema so OpenAI / Anthropic / Responses always
 * receive a valid root `type: "object"` schema with `properties`.
 */
export function normalizeToolInputSchema(raw: unknown): Record<string, unknown> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { type: 'object', properties: {} };
    }
    const obj = raw as Record<string, unknown>;
    const out: Record<string, unknown> = { ...obj };
    if (!out.type) out.type = 'object';
    if (out.type === 'object' && (!out.properties || typeof out.properties !== 'object' || Array.isArray(out.properties))) {
        out.properties = {};
    }
    return out;
}

/**
 * Recursively sanitize a JSON Schema for Google Gemini `functionDeclarations`.
 * Gemini strictly rejects `additionalProperties`, `$schema`, `default`, `const`, etc.
 */
export function sanitizeGoogleSchema(raw: unknown, isRoot = true): Record<string, unknown> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return isRoot ? { type: 'object', properties: {} } : { type: 'string' };
    }
    const src = raw as Record<string, unknown>;
    const out: Record<string, unknown> = {};

    const union = Array.isArray(src.anyOf) ? src.anyOf : Array.isArray(src.oneOf) ? src.oneOf : null;
    if (union && !src.type) {
        const nonNull = union.filter((item) => !(item && typeof item === 'object' && (item as Record<string, unknown>).type === 'null'));
        if (nonNull.length === 1 && nonNull[0] && typeof nonNull[0] === 'object') {
            const inner = sanitizeGoogleSchema(nonNull[0], false);
            if (nonNull.length < union.length) inner.nullable = true;
            if (typeof src.description === 'string' && !inner.description) inner.description = src.description;
            return inner;
        }
    }

    for (const [key, value] of Object.entries(src)) {
        if (GOOGLE_UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;
        if (key === 'anyOf' || key === 'oneOf' || key === 'allOf') continue;
        if (key === 'type') {
            if (Array.isArray(value)) {
                const nonNull = value.filter((t) => typeof t === 'string' && t !== 'null');
                if (nonNull.length > 0) out.type = nonNull[0];
                if (value.includes('null')) out.nullable = true;
            } else if (typeof value === 'string') {
                out.type = value;
            }
            continue;
        }
        if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
            const cleanProps: Record<string, unknown> = {};
            for (const [pKey, pVal] of Object.entries(value as Record<string, unknown>)) {
                cleanProps[pKey] = sanitizeGoogleSchema(pVal, false);
            }
            out.properties = cleanProps;
            continue;
        }
        if (key === 'items') {
            if (Array.isArray(value)) {
                out.items = value.length > 0 ? sanitizeGoogleSchema(value[0], false) : { type: 'string' };
            } else if (value && typeof value === 'object') {
                out.items = sanitizeGoogleSchema(value, false);
            }
            continue;
        }
        if (key === 'enum' && Array.isArray(value)) {
            const strings = value.map((v) => String(v));
            if (strings.length > 0) {
                out.enum = strings;
                if (!out.type) out.type = 'string';
            }
            continue;
        }
        if (key === 'required' && Array.isArray(value)) {
            out.required = value.filter((v): v is string => typeof v === 'string');
            continue;
        }
        out[key] = value;
    }

    if ('const' in src && src.const !== undefined && !out.enum) {
        out.enum = [String(src.const)];
        if (!out.type) out.type = 'string';
    }

    if (isRoot) {
        out.type = 'object';
        if (!out.properties || typeof out.properties !== 'object') out.properties = {};
    } else if (!out.type) {
        out.type = out.properties ? 'object' : out.items ? 'array' : 'string';
    }

    if (out.type === 'object' && (!out.properties || typeof out.properties !== 'object')) {
        out.properties = {};
    }
    if (out.type === 'array' && !out.items) {
        out.items = { type: 'string' };
    }
    if (Array.isArray(out.required) && out.properties && typeof out.properties === 'object') {
        const propKeys = new Set(Object.keys(out.properties as Record<string, unknown>));
        const filtered = (out.required as string[]).filter((k) => propKeys.has(k));
        if (filtered.length > 0) out.required = filtered;
        else delete out.required;
    }
    return out;
}

function toGoogleBody(
    request: LocalAgentRequest,
    messages: LocalAgentMessage[],
    tailNote = '',
): Record<string, unknown> {
    const systemParts: string[] = [];
    const contents: any[] = [];
    const toolNameById = new Map<string, string>();
    const nativeIdByCallId = new Map<string, string>();

    for (const msg of orderedToolResults(messages)) {
        if (msg.role === 'system') {
            if (typeof msg.content === 'string' && msg.content) systemParts.push(msg.content);
            continue;
        }
        if (msg.role === 'user') {
            const parts = googlePartsFromContent(msg.content);
            if (!parts.length) continue;
            const last = contents[contents.length - 1];
            if (last && last.role === 'user') last.parts.push(...parts);
            else contents.push({ role: 'user', parts });
            continue;
        }
        if (msg.role === 'assistant') {
            if (msg.compactedToolCalls?.length && typeof msg.content === 'string') {
                appendGoogleNote(contents, msg.content);
                continue;
            }
            appendGoogleNote(contents, msg.contextNote ?? '');
            if (hasReplayBlocks(msg.providerBlocks, 'google')) {
                // Replay Google's own model parts (functionCall + thoughtSignature).
                const parts = msg.providerBlocks as any[];
                const last = contents[contents.length - 1];
                if (last && last.role === 'model') last.parts.push(...parts);
                else contents.push({ role: 'model', parts: [...parts] });
                const nativeCalls = parts.filter(part => part?.functionCall);
                for (const [index, call] of (msg.tool_calls ?? []).entries()) {
                    toolNameById.set(call.id, call.function.name);
                    const nativeId = nativeCalls.find(part => part.functionCall.id === call.id)?.functionCall.id
                        ?? nativeCalls[index]?.functionCall.id;
                    if (typeof nativeId === 'string' && nativeId) nativeIdByCallId.set(call.id, nativeId);
                }
                continue;
            }
            const parts: any[] = [];
            if (typeof msg.content === 'string' && msg.content) {
                parts.push({ text: msg.content });
            } else if (Array.isArray(msg.content)) {
                for (const part of msg.content) {
                    if (part.type === 'text' && part.text) parts.push({ text: part.text });
                }
            }
            for (const call of msg.tool_calls ?? []) {
                toolNameById.set(call.id, call.function.name);
                parts.push({ functionCall: { name: call.function.name, args: parseArguments(call.function.arguments) } });
            }
            if (parts.length) {
                const last = contents[contents.length - 1];
                if (last?.role === 'model') last.parts.push(...parts);
                else contents.push({ role: 'model', parts });
            }
            continue;
        }
        if (msg.role === 'tool') {
            // Preserve a provider-issued ID when present; older models match
            // by name and must not receive Xratu's synthetic fallback IDs.
            const name = toolNameById.get(msg.tool_call_id ?? '') ?? 'tool';
            const nativeId = nativeIdByCallId.get(msg.tool_call_id ?? '');
            const part = {
                functionResponse: { ...(nativeId ? { id: nativeId } : {}), name,
                    response: msg.isError ? { error: textPartOf(msg.content) } : { result: textPartOf(msg.content) } },
            };
            const last = contents[contents.length - 1];
            // A multimodal tool result rides the SAME user turn as its
            // functionResponse: Google requires alternating user/model contents,
            // so a separate turn for the image would be rejected. `inlineData`
            // alongside a functionResponse is a legal part mix.
            const imageParts = Array.isArray(msg.content)
                ? msg.content
                    .filter((p) => p.type === 'image_url' && p.image_url?.url)
                    .map((p) => googleInlineData((p as { image_url: { url: string } }).image_url.url))
                    .filter((p): p is { inlineData: { mimeType: string; data: string } } => p !== null)
                : [];
            if (last && last.role === 'user' && last.parts.every(isGoogleToolResultPart)) {
                last.parts.push(part, ...imageParts);
            } else {
                contents.push({ role: 'user', parts: [part, ...imageParts] });
            }
            continue;
        }
    }

    // Volatile note: Google has no mid-conversation system role, so it rides
    // the last user content (or a fresh one). Gemini REQUIRES alternating
    // user/model contents, so a separate trailing user turn after an existing
    // user turn (functionResponse or prompt) is rejected - merge there. The
    // stable systemInstruction prefix stays byte-identical for implicit caching.
    appendGoogleNote(contents, tailNote);

    const body: Record<string, unknown> = { contents };
    const system = systemParts.filter(Boolean).join('\n\n');
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (request.tools.length) {
        body.tools = [{
            functionDeclarations: request.tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                parameters: sanitizeGoogleSchema(tool.inputSchema, true),
            })),
        }];
        // Keep the tool definitions (cacheable prefix) and only forbid CALLS.
        if (request.toolChoice === 'none') {
            body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
        }
    }
    const generationConfig: Record<string, unknown> = {};
    let outputCap = outputCapFor(request);
    // Gemini's thinking budget is drawn from maxOutputTokens, so the cap must
    // clear the budget or the answer is starved of output room. includeThoughts
    // makes the model stream its reasoning parts (parsed as `thinking`).
    if (request.reasoningEffort) {
        const hardCap = Number.isFinite(request.maxOutputLimit) && (request.maxOutputLimit as number) >= 2048
            ? Math.floor(request.maxOutputLimit as number)
            : undefined;
        const rawBudget = thinkingBudgetFor(request.reasoningEffort);
        const budget = rawBudget === 0
            ? 0
            : (hardCap ? Math.min(rawBudget, Math.max(1024, hardCap - 4096)) : rawBudget);
        if (budget > 0 && outputCap <= budget) {
            const desired = budget + 4096;
            outputCap = hardCap ? Math.min(desired, hardCap) : desired;
        }
        generationConfig.thinkingConfig = {
            thinkingBudget: budget,
            // `none` disables reasoning; requesting the thought trace would be
            // contradictory (and some gateways reject it).
            includeThoughts: request.reasoningEffort !== 'none',
        };
    }
    generationConfig.maxOutputTokens = outputCap;
    if (request.temperature != null) generationConfig.temperature = request.temperature;
    if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
    return body;
}

function googleUsage(raw: any): LocalUsage {
    const cached = raw?.cachedContentTokenCount;
    const candidates = Number.isFinite(raw?.candidatesTokenCount) ? raw.candidatesTokenCount : null;
    const thoughts = Number.isFinite(raw?.thoughtsTokenCount) ? raw.thoughtsTokenCount : null;
    return {
        promptTokens: Number.isFinite(raw?.promptTokenCount) ? raw.promptTokenCount : null,
        completionTokens: candidates == null && thoughts == null ? null : (candidates ?? 0) + (thoughts ?? 0),
        totalTokens: Number.isFinite(raw?.totalTokenCount) ? raw.totalTokenCount : null,
        cachedTokens: Number.isFinite(cached) ? cached : null,
    };
}

async function requestGoogleCompletion(
    request: LocalAgentRequest,
    messages: LocalAgentMessage[],
    tailNote: string,
    onDelta: (textDelta: string) => void,
    onThinking?: (thinking: string) => void,
    onToolCall?: () => void,
): Promise<CompletionResult> {
    const base = endpointUrl(
        request.baseUrl,
        `models/${encodeURIComponent(request.model)}:streamGenerateContent`,
    );
    const url = `${base}${base.includes('?') ? '&' : '?'}alt=sse`;
    const body = toGoogleBody(request, messages, tailNote);

    const outerSignal = request.signal ?? new AbortController().signal;
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    if (outerSignal.aborted) onOuterAbort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    // One first-byte deadline PER attempt: a slow first 400 must not eat the
    // retry's own deadline, nor replace a tagged provider HTTP error with a
    // timeout while its body is being read. The body phase has its own idle
    // deadline (readStreamChunk).
    const send = async (payload: Record<string, unknown>): Promise<Response> => {
        const headersTimer = setTimeout(() => controller.abort(), FIRST_BYTE_TIMEOUT_MS);
        try {
            return await (request.fetch ?? proxyFetch)(url, withDispatcher({
                method: 'POST',
                headers: makeGoogleHeaders(request.apiKey, request.sessionId, request.headers),
                body: JSON.stringify(payload),
                signal: controller.signal,
            }, request.dispatcher));
        } finally {
            clearTimeout(headersTimer);
        }
    };

    try {
    let response: Response;
    try {
        response = await send(body);
        // Some Google-compatible gateways reject `generationConfig` fields
        // they do not support; drop them one at a time (bounded). An
        // explicitly requested cap is never dropped.
        for (let attempt = 0; attempt < 3 && !response.ok && response.status === 400; attempt++) {
            const text = await response.text().catch(() => '');
            const config = body.generationConfig as Record<string, unknown> | undefined;
            if (request.maxTokens == null && config?.maxOutputTokens != null && MAX_TOKENS_REJECT_RE.test(text)) {
                delete config.maxOutputTokens;
                if (!Object.keys(config).length) delete body.generationConfig;
                response = await send(body);
            } else if (config?.thinkingConfig && REASONING_REJECT_RE.test(text)) {
                // Gateway rejects thinkingConfig - drop it and restore the
                // output cap the thinking budget had raised, rather than
                // failing the turn.
                delete config.thinkingConfig;
                if (config.maxOutputTokens != null) config.maxOutputTokens = outputCapFor(request);
                if (!Object.keys(config).length) delete body.generationConfig;
                response = await send(body);
            } else if (body.toolConfig && TOOL_CHOICE_REJECT_RE.test(text)) {
                // No functionCallingConfig control: drop the declarations too,
                // so the wrap-up still cannot call a tool (prefix is lost).
                delete body.toolConfig;
                delete body.tools;
                response = await send(body);
            } else {
                throw providerHttpError(400, text);
            }
        }
    } catch (e) {
        if (controller.signal.aborted && !outerSignal.aborted) {
            throw transportTimeoutError(`Model request timed out (no response for ${FIRST_BYTE_TIMEOUT_MS / 1000}s).`);
        }
        throw e;
    }

    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw providerHttpError(response.status, text);
    }
    if (!response.body) throw new ModelStreamError('Model returned no response body.', 'modelStreamIncomplete');

    let text = '';
    let reasoning = '';
    let usage: LocalUsage | null = null;
    const toolDeltas = new Map<number | string, { id: string; name: string; arguments: string }>();
    const modelParts: any[] = [];
    let finishReason: string | null = null;

    const consume = (payload: string) => {
        let json: any;
        try {
            json = JSON.parse(payload);
        } catch {
            throw new ModelStreamError('Model returned malformed JSON in its stream; the batch was not executed.');
        }
        validateStreamEvent('google', json);
        if (json?.error) throw new Error(`Model stream error: ${json.error?.message ?? 'unknown error'}`);
        if (json?.usageMetadata) usage = googleUsage(json.usageMetadata);
        if (finishReason && json?.candidates?.[0]?.content?.parts?.length) throw new ModelStreamError('Model returned content after completion.');
        if (finishReason && typeof json?.candidates?.[0]?.finishReason === 'string' && finishReason !== json.candidates[0].finishReason) {
            throw new ModelStreamError('Model changed its terminal completion reason.');
        }
        if (typeof json?.candidates?.[0]?.finishReason === 'string') finishReason = json.candidates[0].finishReason;
        const parts = json?.candidates?.[0]?.content?.parts;
        if (!Array.isArray(parts)) return;
        for (const part of parts) {
            if (typeof part?.text === 'string' && part.text) {
                // `thought: true` marks the model's internal reasoning.
                if (part.thought === true) {
                    reasoning += part.text;
                    onThinking?.(reasoning);
                } else {
                    text += part.text;
                    onDelta(part.text);
                }
                modelParts.push(part);
            } else if (part?.functionCall) {
                onToolCall?.();
                const id = typeof part.functionCall.id === 'string' && part.functionCall.id
                    ? part.functionCall.id : '';
                toolDeltas.set(toolDeltas.size, {
                    id,
                    name: String(part.functionCall.name ?? ''),
                    arguments: JSON.stringify(part.functionCall.args ?? {}),
                });
                modelParts.push(part);
            } else if (part) {
                modelParts.push(part);
            }
        }
    };

    for await (const payload of readSseData(response.body, controller.signal)) consume(payload);
    if (toolDeltas.size && finishReason !== 'STOP') {
        throw new ModelStreamError('Model stream ended with an incomplete tool-call batch; no tools were executed.', 'modelStreamIncomplete');
    }
    // Reserve every provider ID before assigning IDs to older ID-less calls.
    // Declaration-order map keys retain duplicates for batch validation.
    const reservedIds = new Set([...toolDeltas.values()].map(call => call.id).filter(Boolean));
    const anonymousBatch = randomUUID();
    let syntheticId = 0;
    for (const call of toolDeltas.values()) {
        if (call.id) continue;
        do { call.id = `google-call-${anonymousBatch}-${syntheticId++}`; } while (reservedIds.has(call.id));
        reservedIds.add(call.id);
    }
    return { ...finalizeCompletion(text, toolDeltas, usage), providerBlocks: modelParts };
    } finally {
        outerSignal.removeEventListener('abort', onOuterAbort);
    }
}

function finalizeCompletion(
    text: string,
    toolDeltas: Map<number | string, { id: string; name: string; arguments: string }>,
    usage: LocalUsage | null,
): CompletionResult {
    const toolCalls: LocalToolCall[] = [];
    const seen = new Set<string>();
    for (const call of toolDeltas.values()) {
        if (!call.id || !call.name) throw new ModelStreamError('Model returned an invalid tool call identity; the batch was not executed.');
        if (seen.has(call.id)) throw new ModelStreamError('Model returned duplicate tool call IDs; the batch was not executed.');
        seen.add(call.id);
        const args = parseArguments(call.arguments);
        if (UNPARSED_ARGS_KEY in args) throw new ModelStreamError('Model returned invalid tool arguments; the batch was not executed.');
        toolCalls.push({
            id: call.id,
            name: call.name,
            argumentsJson: call.arguments,
            arguments: args,
        });
    }
    return { text, toolCalls, usage };
}

/** Normalize non-streaming completion usage through the same wire rules. */
export function completionUsage(style: NonNullable<LocalAgentRequest['apiStyle']>, data: any): LocalUsage | null {
    if (style === 'google') return data?.usageMetadata ? googleUsage(data.usageMetadata) : null;
    if (!data?.usage) return null;
    if (style === 'messages') return mergeMessagesUsage(data.usage, null);
    if (style === 'responses') return responsesUsage(data.usage);
    return chatUsage(data.usage);
}
