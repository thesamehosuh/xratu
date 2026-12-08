/** Provider cache boundaries are not the same thing as matching JSON bytes.
 * Retain recent lookup boundaries when tool batches or steers move the end of
 * the conversation forward. Status notes themselves are replay carriers. */
import { isOpenCodeHost, isOpenRouterHost, supportsPromptCacheKey } from './apiStyle';
import { createHash } from 'crypto';
import { isChatGptSubscriptionHost } from '../providerIdentity';
import type { LocalAgentRequest } from './localTypes';

type Block = Record<string, unknown>;
type Message = Block & { content?: Block[]; output?: string | Block[] };
type CacheState = NonNullable<LocalAgentRequest['promptCacheState']>;
type Boundary = { message: number; block: number; value: Block };

function blocksOf(message?: Message): Block[] {
    const blocks = message?.type === 'function_call_output' ? message.output : message?.content;
    return Array.isArray(blocks) ? blocks : [];
}

/** Preserve the previous WRITE endpoint explicitly, even if several steers
 * or a large tool batch have pushed it outside a provider's lookback window.
 * A content-block boundary survives additions to the same user message.
 * Keep only a hash and indexes; never another copy of tool output.
 *
 * Stages `state.pendingBoundary` rather than overwriting `state.boundary`
 * eagerly: a failed/retried request (400/502/timeout) never wrote to the
 * provider cache, so its candidate must not evict the last confirmed write.
 * Call `commitPromptCacheBoundary(state)` once the stream completes. */
function selectBoundaries(messages: Message[], candidates: Boundary[], state: CacheState, maxTotal = 3): Boundary[] {
    const hash = (block: Block): string => createHash('sha256').update(JSON.stringify(block)).digest('hex');
    const previous = state.boundary;
    const block = previous && blocksOf(messages[previous.message])[previous.block];
    const retained = block && hash(block) === previous.hash
        ? { message: previous.message, block: previous.block, value: block } : undefined;
    const recentLimit = Math.max(1, retained ? maxTotal - 1 : maxTotal);
    const selected = candidates.slice(-recentLimit);
    if (retained && !selected.some(point => point.value === retained.value)) selected.push(retained);
    const latest = candidates[candidates.length - 1];
    state.pendingBoundary = latest ? { message: latest.message, block: latest.block, hash: hash(latest.value) } : undefined;
    return selected;
}

/** Commit the staged cache boundary after a provider response succeeds. */
export function commitPromptCacheBoundary(state?: CacheState): void {
    if (!state || !('pendingBoundary' in state)) return;
    state.boundary = state.pendingBoundary;
    delete state.pendingBoundary;
}

/** OpenRouter serves Anthropic Claude models over `/chat/completions`, where
 *  Anthropic prompt caching is opt-in via top-level `cache_control: { type: 'ephemeral' }`.
 *  Never sent to non-OpenRouter hosts or non-Claude models. */
export function usesOpenRouterAnthropicCache(request: LocalAgentRequest): boolean {
    return isOpenRouterHost(request.baseUrl)
        && /^(?:anthropic\/)?claude-/i.test(request.model.trim())
        && !request.promptCacheState?.openRouterCacheDisabled;
}

/** New Responses cache controls are not part of the generic compatible API.
 * Unknown gateways and older models must keep their existing wire format. */
export function usesResponsesCacheBreakpoints(request: LocalAgentRequest): boolean {
    const match = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(request.model);
    const modern = match && (Number(match[1]) >= 6 || (Number(match[1]) === 5 && Number(match[2]) >= 6));
    return !!modern && !isChatGptSubscriptionHost(request.baseUrl) && !request.promptCacheState?.disabled && (request.subscription === true
        || (supportsPromptCacheKey(request.baseUrl) && !isOpenCodeHost(request.baseUrl)));
}

/** These model families document persisted reasoning. Coding/tool loops need
 * the same rendered reasoning history on continuation, as Codex itself sends.
 * Keep this off arbitrary compatible providers and unsupported older models. */
export function supportsAllTurnsReasoning(request: LocalAgentRequest): boolean {
    return /^gpt-(?:5\.6(?:-|$)|6\.1-(?:sol|terra)(?:-|$))/i.test(request.model)
        && (request.subscription === true || isChatGptSubscriptionHost(request.baseUrl)
            || (supportsPromptCacheKey(request.baseUrl) && !isOpenCodeHost(request.baseUrl)));
}

export function usesAllTurnsReasoning(request: LocalAgentRequest): boolean {
    return !request.promptCacheState?.reasoningContextDisabled && supportsAllTurnsReasoning(request);
}

/** At most four writes: instructions plus the last three reusable message
 * endings. A tool batch has ONE ending, regardless of its number of results.
 * Convert all text outputs consistently, so advancing a marker never changes
 * an older result between string and block form. Input objects are wire-owned. */
export function markResponsesCache(input: Message[], instructions: string, state: CacheState): void {
    const candidates: Boundary[] = [];
    for (let i = 0; i < input.length; i++) {
        const item = input[i];
        if (item.type === 'function_call_output') {
            if (typeof item.output === 'string') item.output = [{ type: 'input_text', text: item.output }];
            if (input[i + 1]?.type === 'function_call_output') continue;
            const blocks = item.output;
            if (Array.isArray(blocks) && blocks.length) candidates.push({ message: i, block: blocks.length - 1, value: blocks[blocks.length - 1] });
        } else if (item.role === 'user' && item.content?.length) {
            const last = item.content[item.content.length - 1];
            if (last.type === 'input_text') candidates.push({ message: i, block: item.content.length - 1, value: last });
        }
    }
    for (const point of selectBoundaries(input, candidates, state, 3)) point.value.prompt_cache_breakpoint = { mode: 'explicit' };
    if (instructions) input.unshift({ role: 'developer', content: [{
        type: 'input_text', text: instructions, prompt_cache_breakpoint: { mode: 'explicit' },
    }] });
}

function isCacheableMessagesBlock(block: Block | undefined): boolean {
    if (!block || typeof block !== 'object') return false;
    // Anthropic rejects `cache_control` on empty text blocks with HTTP 400.
    if (block.type === 'text') return typeof block.text === 'string' && block.text.length > 0;
    return block.type === 'tool_result' || block.type === 'image' || block.type === 'document';
}

/** Anthropic looks back only 20 blocks from a breakpoint. Keep recent user
 * message endings explicit so a large new batch can still find the old write.
 * The caller owns the arrays; replacing a block must not edit replay carriers. */
export function markMessagesCache(messages: Message[], state: CacheState): void {
    if (state.messagesCacheDisabled) return;
    const candidates: Boundary[] = [];
    for (const [i, message] of messages.entries()) {
        if (message.role === 'user' && message.content?.length) {
            for (let b = message.content.length - 1; b >= 0; b--) {
                if (isCacheableMessagesBlock(message.content[b])) {
                    candidates.push({ message: i, block: b, value: message.content[b] });
                    break;
                }
            }
        }
    }
    for (const point of selectBoundaries(messages, candidates, state, 3)) {
        messages[point.message].content![point.block] = { ...point.value, cache_control: { type: 'ephemeral' } };
    }
}
