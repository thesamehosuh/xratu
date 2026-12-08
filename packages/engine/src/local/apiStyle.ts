/**
 * Which HTTP API a provider/model speaks.
 *
 * Xratu's local runtime historically assumed OpenAI `/chat/completions` for
 * everything. OpenCode Zen/Go are OpenAI-compatible for most models but route
 * a few families to the Anthropic Messages API (`/messages`) and others to the
 * OpenAI Responses API (`/responses`) on the SAME base URL - so the endpoint
 * cannot be inferred from the base URL, only from the model id.
 *
 * This is deliberately scoped to hosts we have a documented model->endpoint
 * map for. Everywhere else stays `chat`, because e.g. OpenRouter serves Claude
 * models over `/chat/completions`.
 *
 * Pure and dependency-free so it can be unit-tested.
 */

export type ApiStyle = 'chat' | 'messages' | 'responses' | 'google';

/** OpenCode Zen/Go model families documented under `/messages`. */
const OPENCODE_MESSAGES_PREFIXES = ['claude-', 'qwen', 'minimax-'];

/** OpenCode Zen/Go model families documented under `/responses`. */
const OPENCODE_RESPONSES_PREFIXES = ['gpt-', 'grok-', 'muse-spark-'];

/** OpenCode Zen model families served by the Google Generative Language API
 *  (`/models/{model}:streamGenerateContent`). */
const OPENCODE_GOOGLE_PREFIXES = ['gemini-'];

/** Models that are NOT chat/coding models and cannot drive the agent loop:
 *  Jev (`/systemone`), embeddings, audio/TTS/Whisper/transcribe/realtime,
 *  image/video generation (DALL-E, Imagen, Veo, Sora, gpt-image), moderation,
 *  rerankers, and legacy completion-only engines. Kept out of the picker. */
const NON_CHAT_MODEL_RE = /(?:^|\/)jev-|(?:^|[/:_-])(?:embedding|embeddings|embed|rerank|reranker|moderation|tts|whisper|dall-e|imagen|veo|sora|gpt-image|text-embedding|audio-preview|realtime|transcribe|babbage-002|davinci-002)(?:$|[/:_.-])|image-generation/i;

function hostOf(baseUrl: string): string | null {
    const raw = baseUrl.trim();
    if (!raw) return null;
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    try {
        // hostname (not host): an explicit :port must not defeat the match.
        return new URL(withScheme).hostname.toLowerCase();
    } catch {
        return null;
    }
}

/** True for opencode.ai (and subdomains), where the model decides the API. */
export function isOpenCodeHost(baseUrl: string): boolean {
    const host = hostOf(baseUrl);
    return host === 'opencode.ai' || (!!host && host.endsWith('.opencode.ai'));
}

/** True for openrouter.ai (and subdomains). OpenRouter serves every model over
 *  `/chat/completions` but only honors the unified `reasoning: { effort }`
 *  parameter for many of them - a bare `reasoning_effort` is dropped/ignored
 *  on those. The chat transport branches on this. */
export function isOpenRouterHost(baseUrl: string): boolean {
    const host = hostOf(baseUrl);
    return host === 'openrouter.ai' || (!!host && host.endsWith('.openrouter.ai'));
}

/** True for Anthropic's direct API (`api.anthropic.com` / `*.anthropic.com`),
 *  which serves the native Messages API (`/v1/messages`) rather than OpenAI
 *  `/chat/completions`. */
export function isAnthropicHost(baseUrl: string): boolean {
    const host = hostOf(baseUrl);
    return host === 'anthropic.com' || (!!host && host.endsWith('.anthropic.com'));
}

/** True for xAI's direct API (`api.x.ai` / `*.x.ai`), which supports server
 *  affinity prompt caching via the `x-grok-conv-id` header on chat requests. */
export function isXaiHost(baseUrl: string): boolean {
    const host = hostOf(baseUrl);
    return host === 'x.ai' || (!!host && host.endsWith('.x.ai'));
}

/** True for Google's native Generative Language API (`generativelanguage.googleapis.com`
 *  WITHOUT `/openai` in the path). Google's OpenAI-compatible endpoint under
 *  `/v1beta/openai` stays on `chat`. */
export function isGoogleNativeHost(baseUrl: string): boolean {
    const raw = baseUrl.trim();
    if (!raw) return false;
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    try {
        const parsed = new URL(withScheme);
        const host = parsed.hostname.toLowerCase();
        if (host !== 'generativelanguage.googleapis.com') return false;
        return !/\/openai(?:\/|$)/i.test(parsed.pathname);
    } catch {
        return false;
    }
}

/**
 * Resolve the API style for a request. Explicit `forced` style always wins;
 * direct Anthropic and native Google Gemini endpoints route to their native
 * wire dialects; OpenCode routes by documented model-family prefixes; all
 * other OpenAI-compatible providers default to `chat`.
 */
export function resolveApiStyle(baseUrl: string, model: string, forced?: ApiStyle): ApiStyle {
    // An OAuth credential knows its own dialect (the handler declares it), and
    // a subscription backend is NOT OpenAI-compatible: the ChatGPT Codex
    // endpoint serves the Responses API only. The host-prefix map below can
    // never infer that, so an explicit style wins over inference.
    if (forced) return forced;
    if (isAnthropicHost(baseUrl)) return 'messages';
    if (isGoogleNativeHost(baseUrl)) return 'google';
    if (!isOpenCodeHost(baseUrl)) return 'chat';
    const m = model.trim().toLowerCase();
    if (OPENCODE_MESSAGES_PREFIXES.some((prefix) => m.startsWith(prefix))) return 'messages';
    if (OPENCODE_RESPONSES_PREFIXES.some((prefix) => m.startsWith(prefix))) return 'responses';
    if (OPENCODE_GOOGLE_PREFIXES.some((prefix) => m.startsWith(prefix))) return 'google';
    return 'chat';
}

/** True for model ids that are not chat/coding models (Jev, image/video
 *  generation, embeddings, audio/TTS/Whisper, moderation, rerank) and must
 *  not be offered as agent models. */
export function isNonChatModel(model: string): boolean {
    return NON_CHAT_MODEL_RE.test(model.trim());
}

/**
 * Hosts where sending a stable `prompt_cache_key` is known to be accepted and
 * to improve caching (OpenAI's own APIs and the OpenCode gateway that proxies
 * them). OpenAI routes a request to a cache machine by hashing the initial
 * tokens plus this key, so reusing one key per conversation raises the cache
 * hit rate on models before GPT-5.6. Deliberately NOT sent to arbitrary
 * OpenAI-compatible servers - strict ones 400 on unknown top-level fields, and
 * a local runtime's cache is per-process anyway.
 */
export function supportsPromptCacheKey(baseUrl: string): boolean {
    const host = hostOf(baseUrl);
    if (!host) return false;
    if (isOpenCodeHost(baseUrl)) return true;
    return host === 'openai.com' || host.endsWith('.openai.com');
}
