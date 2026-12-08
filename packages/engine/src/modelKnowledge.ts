/**
 * Curated model knowledge used ONLY as a fallback.
 * Ported from Xratu extension `src/modelKnowledge.ts`.
 *
 * Precedence at every call site is:
 *   1. the provider's own reported value (authoritative, live),
 *   2. models.dev catalog (when cached/fetched),
 *   3. this curated table,
 *   4. the caller's hard default.
 */

export type KnownReasoningLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export interface ModelKnowledge {
    contextWindow?: number;
    maxOutputTokens?: number;
    supportsVision?: boolean;
    supportsTools?: boolean;
    supportsReasoning?: boolean;
    reasoningLevels?: readonly KnownReasoningLevel[];
}

const KNOWLEDGE_TABLE: ReadonlyArray<readonly [RegExp, ModelKnowledge]> = [
    // --- Anthropic -------------------------------------------------------
    [/(?:^|\/)(?:claude-)?(?:opus|sonnet|fable|mythos)[^\s]*\[1m\]$/, { contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }],
    [/claude-(fable|mythos)-5/, { contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }],
    [/claude-opus-5|claude-opus-4-8|claude-opus-4-7/, { contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }],
    [/claude-opus-4-6/, { contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'max'] }],
    [/claude-opus-4-5/, { contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/claude-sonnet-5/, { contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }],
    [/claude-sonnet-4-6/, { contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'max'] }],
    [/claude-sonnet-4/, { contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/claude-haiku-4-5/, { contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/claude-3[.-]7-sonnet/, { contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/claude-3[.-]5-(?:sonnet|haiku)|claude-3-(?:opus|sonnet|haiku)/, { contextWindow: 200_000, maxOutputTokens: 8_192, supportsVision: true, supportsTools: true, supportsReasoning: false }],
    [/(?:^|\/)(?:opus|sonnet|haiku)$/, { contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'max'] }],
    // --- OpenAI ----------------------------------------------------------
    [/gpt-6\.(2|1)-(sol|terra)/, { contextWindow: 500_000, maxOutputTokens: 128_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }],
    [/gpt-6(?:\.\d+)?-(?:astra|luna)|gpt-6-sol|gpt-5\.6/, { contextWindow: 272_000, maxOutputTokens: 128_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }],
    [/gpt-6/, { contextWindow: 272_000, maxOutputTokens: 128_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] }],
    [/gpt-5\.(5|4)-pro/, { contextWindow: 400_000, maxOutputTokens: 128_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['medium', 'high', 'xhigh'] }],
    [/gpt-5\.3-codex-spark/, { contextWindow: 400_000, maxOutputTokens: 128_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh'] }],
    [/gpt-5\.(3|2)-codex/, { contextWindow: 400_000, maxOutputTokens: 128_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh'] }],
    [/gpt-5\.1-codex-max/, { contextWindow: 400_000, maxOutputTokens: 128_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh'] }],
    [/gpt-5\.1-codex/, { contextWindow: 400_000, maxOutputTokens: 128_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/gpt-5\.(5|4|3|2)/, { contextWindow: 400_000, maxOutputTokens: 128_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['none', 'low', 'medium', 'high', 'xhigh'] }],
    [/gpt-5\.1/, { contextWindow: 400_000, maxOutputTokens: 128_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['none', 'low', 'medium', 'high'] }],
    [/gpt-5-nano|gpt-5\b|gpt-5-codex/, { contextWindow: 400_000, maxOutputTokens: 128_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['minimal', 'low', 'medium', 'high'] }],
    [/gpt-4\.1/, { contextWindow: 1_047_576, maxOutputTokens: 32_768, supportsVision: true, supportsTools: true, supportsReasoning: false }],
    [/gpt-4o/, { contextWindow: 128_000, maxOutputTokens: 16_384, supportsVision: true, supportsTools: true, supportsReasoning: false }],
    [/gpt-4-turbo/, { contextWindow: 128_000, maxOutputTokens: 4_096, supportsVision: true, supportsTools: true, supportsReasoning: false }],
    [/(?:^|\/)(?:o1|o3-mini|o3\b|o4-mini)/, { contextWindow: 200_000, maxOutputTokens: 100_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    // --- Google ----------------------------------------------------------
    [/gemini-3-flash|gemini-3\.(5|6)-flash/, { contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['minimal', 'low', 'medium', 'high'] }],
    [/gemini-3-pro\b/, { contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'high'] }],
    [/gemini-3/, { contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/gemini-2\.5-pro/, { contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/gemini-2\.5-flash/, { contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['none', 'low', 'medium', 'high'] }],
    [/gemini-2\.0-flash-thinking/, { contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/gemini-2\.0/, { contextWindow: 1_048_576, maxOutputTokens: 8_192, supportsVision: true, supportsTools: true, supportsReasoning: false }],
    // --- xAI -------------------------------------------------------------
    [/grok-4\.(6|7)/, { contextWindow: 256_000, maxOutputTokens: 32_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh'] }],
    [/grok-4/, { contextWindow: 256_000, maxOutputTokens: 32_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/grok-3-mini/, { contextWindow: 131_072, maxOutputTokens: 32_000, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'high'] }],
    [/grok-3/, { contextWindow: 131_072, maxOutputTokens: 32_000, supportsTools: true, supportsReasoning: false }],
    // --- DeepSeek --------------------------------------------------------
    [/deepseek-v4-pro/, { contextWindow: 128_000, maxOutputTokens: 64_000, supportsTools: true, supportsReasoning: true, reasoningLevels: ['high', 'max'] }],
    [/deepseek-v4\.1|deepseek-v4-flash|deepseek-flash/, { contextWindow: 128_000, maxOutputTokens: 64_000, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'high', 'max'] }],
    [/deepseek-r1|deepseek-reasoner/, { contextWindow: 128_000, maxOutputTokens: 64_000, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/deepseek-v3|deepseek-chat/, { contextWindow: 128_000, maxOutputTokens: 8_192, supportsTools: true, supportsReasoning: false }],
    // --- Z.AI / GLM ------------------------------------------------------
    [/glm-5\.3/, { contextWindow: 128_000, maxOutputTokens: 32_000, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'high', 'max'] }],
    [/glm-5\.2/, { contextWindow: 128_000, maxOutputTokens: 32_000, supportsTools: true, supportsReasoning: true, reasoningLevels: ['high', 'max'] }],
    [/glm-5/, { contextWindow: 128_000, maxOutputTokens: 32_000, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/glm-4\.[5-9]/, { contextWindow: 128_000, maxOutputTokens: 32_000, supportsTools: true, supportsReasoning: true, reasoningLevels: ['none', 'low', 'medium', 'high'] }],
    [/glm-4/, { contextWindow: 128_000, maxOutputTokens: 8_192, supportsTools: true, supportsReasoning: false }],
    // --- Moonshot / Kimi -------------------------------------------------
    [/kimi-k3/, { contextWindow: 256_000, maxOutputTokens: 32_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['max'] }],
    [/kimi-k2\.(5|6|7)/, { contextWindow: 256_000, maxOutputTokens: 32_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/kimi-k2/, { contextWindow: 131_072, maxOutputTokens: 32_000, supportsTools: true, supportsReasoning: false }],
    // --- MiniMax ---------------------------------------------------------
    [/minimax-m3/, { contextWindow: 1_000_000, maxOutputTokens: 40_000, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/minimax-m/, { contextWindow: 196_608, maxOutputTokens: 40_000, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    // --- Qwen ------------------------------------------------------------
    [/qwen3\.8-flash/, { contextWindow: 262_144, maxOutputTokens: 32_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'xhigh'] }],
    [/qwen3\.[5-8]/, { contextWindow: 262_144, maxOutputTokens: 32_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/qwen3-coder/, { contextWindow: 262_144, maxOutputTokens: 65_536, supportsTools: true, supportsReasoning: false }],
    [/qwen3(?:-|\b)/, { contextWindow: 131_072, maxOutputTokens: 32_768, supportsTools: true, supportsReasoning: true, reasoningLevels: ['none', 'low', 'medium', 'high'] }],
    [/qwen2\.5/, { contextWindow: 131_072, maxOutputTokens: 8_192, supportsTools: true, supportsReasoning: false }],
    // --- Meta Llama & Muse Spark -----------------------------------------
    [/muse-spark/, { contextWindow: 262_144, maxOutputTokens: 32_000, supportsVision: true, supportsTools: true, supportsReasoning: true, reasoningLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'] }],
    [/llama-4/, { contextWindow: 1_000_000, maxOutputTokens: 32_768, supportsVision: true, supportsTools: true, supportsReasoning: false }],
    [/llama-3\.[123]/, { contextWindow: 131_072, maxOutputTokens: 8_192, supportsTools: true, supportsReasoning: false }],
    // --- Xiaomi MiMo -----------------------------------------------------
    [/mimo-v2/, { contextWindow: 262_144, maxOutputTokens: 32_000, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    // --- Others ----------------------------------------------------------
    [/longcat-2\.0|hy4-preview|hy3/, { contextWindow: 128_000, maxOutputTokens: 32_000, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    [/ling-3\.0/, { contextWindow: 128_000, maxOutputTokens: 32_000, supportsTools: true, supportsReasoning: true, reasoningLevels: ['low', 'medium', 'high'] }],
    // --- Mistral ---------------------------------------------------------
    [/mistral-large/, { contextWindow: 128_000, maxOutputTokens: 32_000, supportsTools: true, supportsReasoning: false }],
    [/mistral-small/, { contextWindow: 128_000, maxOutputTokens: 32_000, supportsTools: true, supportsReasoning: false }],
    [/codestral|devstral/, { contextWindow: 256_000, maxOutputTokens: 32_000, supportsTools: true, supportsReasoning: false }],
];

export function knownModelKnowledge(modelId: string): ModelKnowledge | null {
    const id = modelId.trim().toLowerCase();
    if (!id) return null;
    for (const [pattern, knowledge] of KNOWLEDGE_TABLE) {
        if (pattern.test(id)) return knowledge;
    }
    return null;
}

export function knownContextWindow(modelId: string): number | undefined {
    return knownModelKnowledge(modelId)?.contextWindow;
}

export function knownMaxOutputTokens(modelId: string): number | undefined {
    return knownModelKnowledge(modelId)?.maxOutputTokens;
}
