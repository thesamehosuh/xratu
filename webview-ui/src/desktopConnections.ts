import {
    CLI_ENGINES,
    isOpenCodeFreeModel,
    OPENCODE_FREE_FALLBACK_MODELS,
    type CliEngineId,
    type CliEngineModelOption,
    type DesktopEngineId,
} from '../../packages/engine/src/engines/cliEngines';
import { knownModelKnowledge } from '../../packages/engine/src/modelKnowledge';
import { providerIdForUrl, providerLabelForUrl } from '../../packages/engine/src/providerIdentity';
import type { ModelCapability, ProviderModelCatalog } from '../../src/modelPicker';
import type { ErrorCode, Locale, ProjectedProject, Snapshot } from '../../desktop/shared/contracts';
import type { ModelCatalogItem, SavedConnection, ThinkingLevelValue } from '../../desktop/shared/model-connection';
import type { ComposerModelSelection } from '../../desktop/shared/thread-contracts';
import { strings } from '../../desktop/shared/strings';
import { tf } from './i18n';

export interface EffectiveConnection {
    connectionId?: string;
    providerId: string;
    label: string;
    endpoint: string;
    model: string;
    auth?: SavedConnection['auth'];
    maskedKey?: string;
    isOverride: boolean;
    isLegacyProjectScoped: boolean;
}

export function resolveEffectiveConnection(
    snapshot?: Snapshot,
    project?: ProjectedProject,
    selected?: ComposerModelSelection,
): EffectiveConnection | undefined {
    const pool = snapshot?.connections ?? [];
    const threadPick = selected?.engineId === 'xratu' ? selected : undefined;
    const projectPick = project?.modelOverride;
    const threadConnection = pool.find(connection => connection.id === threadPick?.connectionId);
    const projectConnection = pool.find(connection => connection.id === projectPick?.connectionId);
    const active = threadConnection ?? projectConnection
        ?? pool.find(connection => connection.id === snapshot?.activeConnectionId) ?? pool[0];
    if (active) {
        return {
            connectionId: active.id,
            providerId: active.providerId,
            label: active.label,
            endpoint: active.endpoint,
            model: (threadConnection && threadPick?.model) ?? (projectConnection && projectPick?.model) ?? active.model,
            auth: active.auth,
            maskedKey: active.maskedKey,
            isOverride: !threadConnection && Boolean(projectConnection),
            isLegacyProjectScoped: false,
        };
    }
    if (project?.connection) {
        return {
            providerId: providerIdForUrl(project.connection.endpoint),
            label: providerLabelForUrl(project.connection.endpoint),
            endpoint: project.connection.endpoint,
            model: project.connection.model,
            auth: project.connection.auth,
            isOverride: false,
            isLegacyProjectScoped: true,
        };
    }
    return undefined;
}

const MODEL_WORD_CASE: Record<string, string> = {
    gpt: 'GPT',
    chatgpt: 'ChatGPT',
    openai: 'OpenAI',
    codex: 'Codex',
    claude: 'Claude',
    antigravity: 'Antigravity',
    opus: 'Opus',
    sonnet: 'Sonnet',
    haiku: 'Haiku',
    gemini: 'Gemini',
    deepseek: 'DeepSeek',
    qwen: 'Qwen',
    qwq: 'QwQ',
    llama: 'Llama',
    mistral: 'Mistral',
    mixtral: 'Mixtral',
    codestral: 'Codestral',
    glm: 'GLM',
    kimi: 'Kimi',
    minimax: 'MiniMax',
    nemotron: 'Nemotron',
    gemma: 'Gemma',
    phi: 'Phi',
    ai: 'AI',
    vl: 'VL',
    llm: 'LLM',
    r1: 'R1',
    v2: 'V2',
    v3: 'V3',
    o1: 'o1',
    o3: 'o3',
    o4: 'o4',
    sol: 'Sol',
    luna: 'Luna',
    mini: 'Mini',
    nano: 'Nano',
    pro: 'Pro',
    flash: 'Flash',
    max: 'Max',
    turbo: 'Turbo',
    coder: 'Coder',
    thinking: 'Thinking',
    instruct: 'Instruct',
    preview: 'Preview',
    free: 'Free',
    oss: 'OSS',
};

/**
 * Turn raw model slugs like `gpt-6.2-sol`, `gpt-6-luna`, or `claude-sonnet-4-6`
 * into clean human-readable display names (`GPT 6.2 Sol`, `GPT 6 Luna`, `Claude Sonnet 4.6`).
 */
export function formatModelDisplayName(id: string, explicitDisplayName?: string): string {
    const trimmedId = id.trim();
    if (!trimmedId) return '';
    if (trimmedId === 'default') return explicitDisplayName?.trim() || 'CLI Default';

    const explicit = explicitDisplayName?.trim();
    // Keep already-humanized display names that have whitespace (e.g. "GPT 6.1 Terra", "Claude Sonnet 4.6").
    // Hyphenated slugs like "GPT-6.2-Sol" or "gpt-6.2-sol" are normalized below so composer pill & selector match.
    if (explicit && explicit !== trimmedId && /\s/.test(explicit) && !/^[a-z0-9._:/-]+$/.test(explicit)) {
        return explicit;
    }

    const source = explicit || trimmedId;
    // Strip leading provider prefix (e.g. `openai/gpt-5.4-mini` -> `gpt-5.4-mini`)
    const slash = source.indexOf('/');
    const base = slash >= 0 && slash < source.length - 1 ? source.slice(slash + 1) : source;
    // Strip trailing `:free` / `:latest` tag while noting `:free`
    const colon = base.indexOf(':');
    const core = colon > 0 ? base.slice(0, colon) : base;

    const rawTokens = core.split(/[-_]+/).filter(Boolean);
    if (!rawTokens.length) return trimmedId;

    const formatted: string[] = [];
    for (let i = 0; i < rawTokens.length; i++) {
        const token = rawTokens[i];
        const lower = token.toLowerCase();
        // Join single-digit version pairs like `4` + `6` -> `4.6` (e.g. claude-sonnet-4-6)
        if (/^\d$/.test(token) && i + 1 < rawTokens.length && /^\d$/.test(rawTokens[i + 1])) {
            formatted.push(`${token}.${rawTokens[i + 1]}`);
            i++;
            continue;
        }
        // Handle fused brand+version like `qwen3` -> `Qwen 3`, `llama3` -> `Llama 3`
        const fused = /^(qwen|llama|gemma|phi|glm|mistral)(\d+(?:\.\d+)?)$/i.exec(token);
        if (fused) {
            const brand = MODEL_WORD_CASE[fused[1].toLowerCase()] ?? (fused[1][0].toUpperCase() + fused[1].slice(1).toLowerCase());
            formatted.push(`${brand} ${fused[2]}`);
            continue;
        }
        // Preserve parameter sizes like `70b`, `8b`, `32b` -> `70B`
        if (/^\d+(?:\.\d+)?b$/i.test(token)) {
            formatted.push(token.toUpperCase());
            continue;
        }
        if (Object.prototype.hasOwnProperty.call(MODEL_WORD_CASE, lower)) {
            formatted.push(MODEL_WORD_CASE[lower]);
            continue;
        }
        if (/^\d/.test(token)) {
            formatted.push(token);
            continue;
        }
        formatted.push(token[0].toUpperCase() + token.slice(1));
    }
    return formatted.join(' ');
}

export function catalogFromItems(
    items: readonly ModelCatalogItem[] | undefined,
    fallbackModelIds: readonly string[] = [],
): ProviderModelCatalog {
    const byId = new Map<string, ModelCatalogItem>();
    for (const item of items ?? []) byId.set(item.id, item);
    for (const id of fallbackModelIds) {
        if (id && !byId.has(id)) {
            const known = knownModelKnowledge(id);
            byId.set(id, {
                id,
                ...(known?.contextWindow ? { contextWindow: known.contextWindow } : {}),
                ...(known?.maxOutputTokens ? { maxOutputTokens: known.maxOutputTokens } : {}),
                ...(known?.supportsVision !== undefined ? { supportsVision: known.supportsVision } : {}),
                ...(known?.supportsTools !== undefined ? { supportsTools: known.supportsTools } : {}),
                ...(known?.supportsReasoning !== undefined ? { supportsReasoning: known.supportsReasoning } : {}),
                ...(known?.reasoningLevels?.length ? { reasoningLevels: [...known.reasoningLevels] as ThinkingLevelValue[] } : {}),
            });
        }
    }

    const models: string[] = [];
    const displayNames: Record<string, string> = {};
    const contextWindows: Record<string, number> = {};
    const capabilities: Record<string, ModelCapability> = {};

    for (const item of byId.values()) {
        models.push(item.id);
        const pretty = formatModelDisplayName(item.id, item.displayName);
        if (pretty && pretty !== item.id) {
            displayNames[item.id] = pretty;
        }
        if (item.contextWindow) {
            contextWindows[item.id] = item.contextWindow;
        }
        const cap: ModelCapability = {};
        if (item.ownedBy) cap.ownedBy = item.ownedBy;
        if (item.supportsVision === true) cap.vision = true;
        if (item.supportsTools === false) cap.noTools = true;
        if (item.supportsReasoning === true) cap.reasoning = true;
        if (item.supportsReasoning === false) cap.noReasoning = true;
        if (item.reasoningLevels?.length) cap.reasoningLevels = item.reasoningLevels;
        if (item.pricing) cap.pricing = item.pricing;
        if (item.free === true || item.pricing?.free === true) cap.free = true;
        if (item.deprecated === true) cap.deprecated = true;
        if (Object.keys(cap).length > 0) capabilities[item.id] = cap;
    }

    return { models, displayNames, contextWindows, capabilities };
}

function compactNormalize(value: string): string {
    return value.toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]/g, '');
}

function tokenizeQuery(query: string): string[] {
    return query
        .trim()
        .toLowerCase()
        .split(/[\s/_-]+/)
        .map((token) => token.replace(/[^a-z0-9.\u0600-\u06FF]/g, ''))
        .filter(Boolean);
}

/**
 * Multi-token + compact substring search scoring for large model catalogs.
 * Returns `> 0` when every query token matches across id/label/provider/owner,
 * with higher scores for exact, prefix, and word-boundary matches.
 *
 * Examples that now match cleanly:
 * - `"gemini flash"` → `"gemini-3.5-flash"`
 * - `"claude 4.6"` → `"Claude Sonnet 4.6"`
 * - `"opus 1m"` → `"anthropic/claude-opus-4-6[1m]"`
 */
export function scoreModelQueryMatch(
    target: { model: string; label: string; providerLabel?: string; ownedBy?: string },
    query: string,
): number {
    const trimmed = query.trim();
    if (!trimmed) return 1;
    const tokens = tokenizeQuery(trimmed);
    const compactNeedle = compactNormalize(trimmed);
    if (!tokens.length && !compactNeedle) return 1;

    const rawFields = [target.model, target.label, target.providerLabel ?? '', target.ownedBy ?? '']
        .map((v) => v.toLowerCase());
    const compactFields = rawFields.map(compactNormalize);
    const joinedRaw = rawFields.join(' ');
    const joinedCompact = compactFields.join(' ');

    if (rawFields[0] === trimmed.toLowerCase() || rawFields[1] === trimmed.toLowerCase()) return 1000;
    if (compactNeedle && (compactFields[0] === compactNeedle || compactFields[1] === compactNeedle)) return 950;

    // Require every whitespace/separator token to appear in at least one field (raw or compact).
    let score = 0;
    for (const token of tokens) {
        const compactToken = compactNormalize(token);
        const matchesRaw = joinedRaw.includes(token);
        const matchesCompact = compactToken ? joinedCompact.includes(compactToken) : false;
        if (!matchesRaw && !matchesCompact) return 0;

        if (rawFields[0].startsWith(token) || rawFields[1].startsWith(token)) score += 60;
        else if (rawFields[0].includes(token) || rawFields[1].includes(token)) score += 40;
        else if (compactToken && (compactFields[0].includes(compactToken) || compactFields[1].includes(compactToken))) score += 30;
        else score += 15;
    }

    if (compactNeedle) {
        if (compactFields[0].startsWith(compactNeedle) || compactFields[1].startsWith(compactNeedle)) score += 120;
        else if (compactFields[0].includes(compactNeedle) || compactFields[1].includes(compactNeedle)) score += 50;
    }

    return Math.max(1, score);
}

const FLAGSHIP_ORDER: ReadonlyArray<readonly [RegExp, number]> = [
    [/(?:^|\/)(?:claude-(?:opus|sonnet|fable|mythos)-(?:5|4-[678])|opus|sonnet)/i, 95],
    [/(?:^|\/)gpt-(?:6|5\.[3456])/i, 92],
    [/(?:^|\/)gemini-3/i, 90],
    [/(?:^|\/)deepseek-(?:v4|r1)/i, 85],
    [/(?:^|\/)(?:claude-(?:opus|sonnet|haiku)-4|gpt-5|grok-4)/i, 82],
    [/(?:^|\/)(?:gemini-2\.5|kimi-k[23]|glm-5|minimax-m[23]|qwen3)/i, 76],
    [/(?:^|\/)(?:o3|o4|gpt-4\.1|gpt-4o|deepseek-v3|deepseek-chat|deepseek-reasoner)/i, 68],
    [/(?:^|\/)(?:llama-4|mistral-large|codestral|devstral)/i, 60],
];

/** Priority rank for default display ordering on large multi-vendor catalogs. */
export function modelFlagshipScore(modelId: string): number {
    for (const [pattern, weight] of FLAGSHIP_ORDER) {
        if (pattern.test(modelId)) return weight;
    }
    return 0;
}

// ---------------------------------------------------------------------------
// Zero-maintenance relative legacy model classifier
//
// Determines older versions purely from the models present in the active
// provider's catalog + structural snapshot/deprecation signals - never a
// hardcoded list of "which models are old this year".
// ---------------------------------------------------------------------------

export interface ParsedModelLineage {
    /** Canonical vendor bucket (explicit `vendor/` prefix or inferred from brand). */
    vendor: string;
    /** Normalized base slug with date/revision snapshots stripped (retains vendor & variant tags). */
    unpinnedBase: string;
    /** Stable lineage key `(brand:tiers:tags)` when a version progression is recognized. */
    lineageKey: string | null;
    /** Numeric version tuple (e.g. `[4, 6]` for `4-6` / `4.6`), or null when unversioned. */
    version: number[] | null;
    /** True when the ID pins a specific date or numeric revision (e.g. `-20241022`, `-2024-08-06`, `-001`, `-2407`). */
    isSnapshot: boolean;
    /** Monotonic comparison score for ordering multiple snapshots of the same `unpinnedBase`. */
    snapshotScore: number;
    /** True for preview/experimental/beta/alpha releases. */
    isPreview: boolean;
    /** True when the ID itself explicitly states legacy/deprecated/retired/archived. */
    explicitLegacy: boolean;
}

const BRAND_TO_VENDOR: Record<string, string> = {
    claude: 'anthropic',
    gpt: 'openai',
    chatgpt: 'openai',
    o: 'openai',
    gemini: 'google',
    gemma: 'google',
    deepseek: 'deepseek',
    qwen: 'qwen',
    qwq: 'qwen',
    llama: 'meta',
    grok: 'xai',
    mistral: 'mistral',
    mixtral: 'mistral',
    codestral: 'mistral',
    devstral: 'mistral',
    pixtral: 'mistral',
    glm: 'zai',
    kimi: 'moonshot',
    moonshot: 'moonshot',
    minimax: 'minimax',
    command: 'cohere',
    sonar: 'perplexity',
    nova: 'amazon',
    mimo: 'xiaomi',
    phi: 'microsoft',
};

const PARAM_SIZE_RE = /^(?:a?\d+(?:\.\d+)?b|e\d+b|\d+x\d+b)$/i;
const CONTEXT_TAG_RE = /^\d+(?:k|m)$/i;
const EXPLICIT_LEGACY_RE = /(?:^|[/:_-])(deprecated|legacy|retired|archived)(?:$|[/:_-])/i;

function compareVersions(a: readonly number[], b: readonly number[]): number {
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
        const va = a[i] ?? 0;
        const vb = b[i] ?? 0;
        if (va !== vb) return va - vb;
    }
    return 0;
}

function parseVersionString(raw: string): number[] | null {
    const parts = raw.split(/[.-]/).filter(Boolean).map((p) => Number(p));
    if (!parts.length || parts.some((n) => !Number.isFinite(n) || n < 0 || n >= 100)) return null;
    return parts;
}

function stripSnapshotSuffix(slug: string): { core: string; isSnapshot: boolean; snapshotScore: number } {
    let core = slug;
    let isSnapshot = false;
    let snapshotScore = 0;

    // 1. Full ISO date: -YYYY-MM-DD (e.g. gpt-4o-2024-08-06)
    const isoDate = /-(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?=$|-)/.exec(core);
    if (isoDate) {
        isSnapshot = true;
        snapshotScore = Number(`${isoDate[1]}${isoDate[2]}${isoDate[3]}`);
        core = core.slice(0, isoDate.index) + core.slice(isoDate.index + isoDate[0].length);
    }

    // 2. Compact 8-digit date: -YYYYMMDD (e.g. claude-3-5-sonnet-20241022)
    if (!isSnapshot) {
        const compactDate = /-(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?=$|-)/.exec(core);
        if (compactDate) {
            isSnapshot = true;
            snapshotScore = Number(`${compactDate[1]}${compactDate[2]}${compactDate[3]}`);
            core = core.slice(0, compactDate.index) + core.slice(compactDate.index + compactDate[0].length);
        }
    }

    // 3. Trailing MM-DD date on preview/exp models (e.g. gemini-2.5-pro-preview-03-25)
    if (!isSnapshot) {
        const mmddDash = /-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(core);
        if (mmddDash) {
            isSnapshot = true;
            snapshotScore = Number(`${mmddDash[1]}${mmddDash[2]}`);
            core = core.slice(0, mmddDash.index);
        }
    }

    // 4. Trailing 4-digit YYMM or MMDD stamp (e.g. mistral-large-2411, grok-2-1212, gpt-4-0613, deepseek-v3-0324)
    if (!isSnapshot) {
        const fourDigit = /-(\d{4})$/.exec(core);
        if (fourDigit) {
            const code = fourDigit[1];
            const firstTwo = Number(code.slice(0, 2));
            const lastTwo = Number(code.slice(2, 4));
            const isYyMm = firstTwo >= 22 && firstTwo <= 39 && lastTwo >= 1 && lastTwo <= 12;
            const isMmDd = firstTwo >= 1 && firstTwo <= 12 && lastTwo >= 1 && lastTwo <= 31;
            if (isYyMm || isMmDd) {
                isSnapshot = true;
                snapshotScore = isYyMm ? Number(`20${code}00`) : Number(code);
                core = core.slice(0, fourDigit.index);
            }
        }
    }

    // 5. Trailing numeric revision pin (e.g. gemini-1.5-pro-001, gemini-2.0-flash-001)
    if (!isSnapshot) {
        const rev = /-(\d{3})$/.exec(core);
        if (rev) {
            isSnapshot = true;
            snapshotScore = Number(rev[1]);
            core = core.slice(0, rev.index);
        }
    }

    // Strip redundant `-latest` alias so unpinned `foo-latest` matches `foo`
    core = core.replace(/-latest$/i, '').replace(/-{2,}/g, '-').replace(/^-|-$/g, '');
    return { core, isSnapshot, snapshotScore };
}

function normalizeTierTokens(tokens: string[]): string[] {
    return tokens
        .map((t) => t.toLowerCase())
        .filter((t) => t && t !== 'instruct' && t !== 'latest' && t !== 'it');
}

export function parseModelLineage(modelId: string): ParsedModelLineage {
    const raw = modelId.trim().toLowerCase();
    const explicitLegacy = EXPLICIT_LEGACY_RE.test(raw);

    // Split optional vendor prefix (`anthropic/claude-sonnet-4-6`).
    const slash = raw.indexOf('/');
    const explicitVendor = slash > 0 ? raw.slice(0, slash) : '';
    let rest = slash > 0 && slash < raw.length - 1 ? raw.slice(slash + 1) : raw;

    // Extract distinct trailing variant tags (`[1m]`, `:free`, `:thinking`, etc.).
    const tags: string[] = [];
    const bracketTag = /\[([^\]]+)\]$/.exec(rest);
    if (bracketTag) {
        tags.push(`[${bracketTag[1]}]`);
        rest = rest.slice(0, bracketTag.index);
    }
    const colon = rest.indexOf(':');
    if (colon > 0) {
        const tag = rest.slice(colon + 1);
        rest = rest.slice(0, colon);
        if (tag && tag !== 'latest') tags.push(`:${tag}`);
    }
    if (/-free$/i.test(rest)) {
        tags.push(':free');
        rest = rest.slice(0, -5);
    }

    const { core: unpinnedCore, isSnapshot, snapshotScore } = stripSnapshotSuffix(rest);

    // Detect preview / experimental / beta / alpha flags.
    let isPreview = false;
    let clean = unpinnedCore.replace(/-(?:preview|exp|experimental|beta|alpha)(?=$|-)/gi, () => {
        isPreview = true;
        return '';
    });
    clean = clean.replace(/-{2,}/g, '-').replace(/^-|-$/g, '');

    let brand = '';
    let version: number[] | null = null;
    let tierTokens: string[] = [];

    // 1. Anthropic Claude: supports both `claude-3-5-sonnet` and `claude-sonnet-4-6` / `claude-opus-5`
    if (/^claude-/.test(clean)) {
        brand = 'claude';
        const parts = clean.slice('claude-'.length).split('-').filter(Boolean);
        const claudeTiers = new Set(['opus', 'sonnet', 'haiku', 'fable', 'mythos', 'instant']);
        const verParts: number[] = [];
        for (const p of parts) {
            if (claudeTiers.has(p)) {
                tierTokens.push(p);
            } else if (/^\d+(?:\.\d+)?$/.test(p) && !verParts.length) {
                const parsed = parseVersionString(p);
                if (parsed) verParts.push(...parsed);
            } else if (/^\d$/.test(p) && verParts.length === 1) {
                verParts.push(Number(p));
            } else {
                tierTokens.push(p);
            }
        }
        if (verParts.length) version = verParts;
    } else if (/^gpt-/.test(clean)) {
        // 2. OpenAI GPT: `gpt-4o`, `gpt-4o-mini`, `gpt-4.1`, `gpt-5.4`, `gpt-5.3-codex`, `gpt-6.2-sol`, `gpt-3.5-turbo`
        brand = 'gpt';
        const after = clean.slice('gpt-'.length);
        const omni = /^4o(?:-|$)/.exec(after);
        if (omni) {
            version = [4, 0];
            tierTokens = after.slice(2).split('-').filter(Boolean);
        } else {
            const m = /^(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(after);
            if (m) {
                version = parseVersionString(m[1]);
                tierTokens = (m[2] ?? '').split('-').filter(Boolean);
            }
        }
        // Treat `-turbo` on `gpt-3.5-turbo` / `gpt-4-turbo` as the base tier so newer GPT bases supersede them.
        tierTokens = tierTokens.filter((t) => t !== 'turbo');
    } else if (/^o(\d+(?:\.\d+)?)(?:-|$)/.test(clean)) {
        // 3. OpenAI o-series (`o1`, `o3`, `o3-mini`, `o4-mini`)
        const m = /^o(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(clean)!;
        brand = 'o';
        version = parseVersionString(m[1]);
        tierTokens = (m[2] ?? '').split('-').filter(Boolean);
    } else if (/^deepseek-v(\d+(?:\.\d+)?)(?:-|$)/.test(clean)) {
        // 4. DeepSeek v-series (`deepseek-v4-pro`, `deepseek-v4.1-flash`, `deepseek-v3`, `deepseek-v2.5`)
        const m = /^deepseek-v(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(clean)!;
        brand = 'deepseek';
        version = parseVersionString(m[1]);
        tierTokens = (m[2] ?? '').split('-').filter(Boolean);
    } else if (/^kimi-k(\d+(?:\.\d+)?)(?:-|$)/.test(clean)) {
        // 5. Moonshot Kimi (`kimi-k3`, `kimi-k2.7-code`, `kimi-k2.5`, `kimi-k2`)
        const m = /^kimi-k(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(clean)!;
        brand = 'kimi';
        version = parseVersionString(m[1]);
        tierTokens = (m[2] ?? '').split('-').filter(Boolean);
    } else if (/^minimax-m(\d+(?:\.\d+)?)(?:-|$)/.test(clean)) {
        // 6. MiniMax (`minimax-m3`, `minimax-m2.7`, `minimax-m2.5`)
        const m = /^minimax-m(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(clean)!;
        brand = 'minimax';
        version = parseVersionString(m[1]);
        tierTokens = (m[2] ?? '').split('-').filter(Boolean);
    } else {
        // 7. Generic pattern for all current & future families:
        //    `gemini-3.5-flash`, `qwen3.8-flash`, `qwen2.5-coder-32b`, `llama-3.3-70b-instruct`,
        //    `grok-4.6`, `glm-5.3`, `mimo-v2.5-pro`, `muse-spark-1.3`, `mistral-small-3.1`, etc.
        const tokens = clean.split('-').filter(Boolean);
        if (tokens.length > 0) {
            const fused = /^([a-z]+)(\d+(?:\.\d+)?)$/i.exec(tokens[0]);
            if (fused && !PARAM_SIZE_RE.test(tokens[0])) {
                brand = fused[1];
                version = parseVersionString(fused[2]);
                tierTokens = tokens.slice(1);
            } else {
                brand = tokens[0];
                let foundVersion = false;
                for (let i = 1; i < tokens.length; i++) {
                    const tok = tokens[i];
                    if (!foundVersion && !PARAM_SIZE_RE.test(tok) && !CONTEXT_TAG_RE.test(tok)) {
                        const vMatch = /^v?(\d+(?:\.\d+)?)$/.exec(tok);
                        if (vMatch) {
                            const parsed = parseVersionString(vMatch[1]);
                            if (parsed) {
                                version = parsed;
                                foundVersion = true;
                                continue;
                            }
                        }
                    }
                    tierTokens.push(tok);
                }
            }
        }
    }

    const vendor = explicitVendor || BRAND_TO_VENDOR[brand] || brand || 'other';
    const normalizedTiers = normalizeTierTokens(tierTokens);
    const tagSuffix = tags.length ? `|${tags.sort().join('')}` : '';
    const unpinnedBase = `${vendor}/${unpinnedCore}${tagSuffix}`;
    const lineageKey = brand && version
        ? `${brand}:${normalizedTiers.join('-') || 'base'}${tagSuffix}`
        : null;

    return {
        vendor,
        unpinnedBase,
        lineageKey,
        version,
        isSnapshot,
        snapshotScore,
        isPreview,
        explicitLegacy,
    };
}

export interface LegacyPartitionOptions<T> {
    getModelId: (item: T) => string;
    isDeprecated?: (item: T) => boolean;
    /** Items that must stay visible in the main section (e.g. currently selected or starred). */
    isPinned?: (item: T) => boolean;
    /** When true (local runtimes), only demote explicit deprecation / duplicate snapshots, not version differences. */
    snapshotsOnly?: boolean;
}

/**
 * Partition a provider's model rows into `{ current, legacy }` using purely
 * relative catalog progression + snapshot/deprecation signals.
 */
export function partitionLegacyModels<T>(
    items: readonly T[],
    options: LegacyPartitionOptions<T>,
): { current: T[]; legacy: T[] } {
    if (items.length <= 1) return { current: [...items], legacy: [] };

    const parsed = items.map((item) => ({
        item,
        info: parseModelLineage(options.getModelId(item)),
        deprecated: options.isDeprecated?.(item) === true,
        pinned: options.isPinned?.(item) === true,
    }));

    // 1. Track unpinned aliases & newest snapshot per `unpinnedBase`.
    const hasUnpinned = new Set<string>();
    const maxSnapshotByBase = new Map<string, number>();
    for (const { info } of parsed) {
        if (!info.isSnapshot) {
            hasUnpinned.add(info.unpinnedBase);
        } else {
            const prev = maxSnapshotByBase.get(info.unpinnedBase) ?? -1;
            if (info.snapshotScore > prev) maxSnapshotByBase.set(info.unpinnedBase, info.snapshotScore);
        }
    }

    // 2. Track highest version (overall + stable) per `(vendor, lineageKey)`.
    const maxVersionByLineage = new Map<string, number[]>();
    const maxStableByLineage = new Map<string, number[]>();
    if (!options.snapshotsOnly) {
        for (const { info, deprecated } of parsed) {
            if (deprecated || info.explicitLegacy || !info.lineageKey || !info.version) continue;
            const groupKey = `${info.vendor}::${info.lineageKey}`;
            const curMax = maxVersionByLineage.get(groupKey);
            if (!curMax || compareVersions(info.version, curMax) > 0) {
                maxVersionByLineage.set(groupKey, info.version);
            }
            if (!info.isPreview) {
                const curStable = maxStableByLineage.get(groupKey);
                if (!curStable || compareVersions(info.version, curStable) > 0) {
                    maxStableByLineage.set(groupKey, info.version);
                }
            }
        }
    }

    const current: T[] = [];
    const legacy: T[] = [];

    for (const entry of parsed) {
        if (entry.pinned) {
            current.push(entry.item);
            continue;
        }
        const { info, deprecated } = entry;
        let isLegacy = deprecated || info.explicitLegacy;

        // Dated/revision snapshot superseded by an unpinned alias or a newer snapshot of the same base.
        if (!isLegacy && info.isSnapshot) {
            if (hasUnpinned.has(info.unpinnedBase)) {
                isLegacy = true;
            } else {
                const newest = maxSnapshotByBase.get(info.unpinnedBase) ?? info.snapshotScore;
                if (info.snapshotScore < newest) isLegacy = true;
            }
        }

        // Older version within the same `(vendor, lineageKey)` in this catalog.
        if (!isLegacy && !options.snapshotsOnly && info.lineageKey && info.version) {
            const groupKey = `${info.vendor}::${info.lineageKey}`;
            const maxVer = maxVersionByLineage.get(groupKey);
            if (maxVer && compareVersions(info.version, maxVer) < 0) {
                isLegacy = true;
            } else if (info.isPreview) {
                const maxStable = maxStableByLineage.get(groupKey);
                if (maxStable && compareVersions(info.version, maxStable) <= 0) {
                    isLegacy = true;
                }
            }
        }

        if (isLegacy) legacy.push(entry.item);
        else current.push(entry.item);
    }

    // Safety net: if every single row would be classified legacy, keep them visible.
    if (current.length === 0 && legacy.length > 0) {
        return { current: legacy, legacy: [] };
    }
    return { current, legacy };
}

export function safeConnectionDisplayLabel(conn: {
    providerId?: string;
    auth?: string;
    label?: string;
    endpoint?: string;
}): string {
    if (conn.providerId === 'chatgpt-codex' || conn.auth === 'oauth') {
        return 'ChatGPT Codex';
    }
    const raw = conn.label?.trim() ?? '';
    if (raw && !/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(raw)) {
        return raw;
    }
    return conn.endpoint ? providerLabelForUrl(conn.endpoint) : 'Account';
}

export function thinkingStorageKey(connectionId: string | undefined, endpoint: string, model: string): string {
    return `${connectionId ?? endpoint}::${model}`;
}

const GEO_BLOCK_TEXT_RE = /\b(unsupported[_ ]country[_ ]region[_ ]territory|unsupported\s+(?:country|region)|country,\s*region,\s*or\s*territory|not\s+(?:available|supported)\s+in\s+your\s+(?:country|region|location|territory)(?:[\s/,]+(?:or\s+)?(?:country|region|location|territory))*|(?:country|region|location|territory)(?:[\s/,]+(?:or\s+)?(?:country|region|location|territory))*\s+(?:is\s+|are\s+)?not\s+(?:supported|available)|service\s+is\s+not\s+available\s+in\s+your|access\s+denied[^.]{0,80}(?:country|region|location)|geo[-_\s]?blocked?|unavailable\s+for\s+legal\s+reasons)\b/i;
const FREE_LIMIT_TEXT_RE = /provider\.free-limit|freeusagelimit|free[_\s-]?usage[_\s-]?(?:limit|quota)|free limit reached|quota[_\s-]?exceeded|too many requests|rate[_\s-]?limit|\bhttp\s*429\b/i;
const PROXY_CONNECT_TEXT_RE = /provider\.transport|econnrefused|econnreset|etimedout|bad gateway|socket hang up|\bhttp\s*(?:502|503|504)\b/i;

export function formatDesktopError(
    language: Locale,
    options: {
        code?: ErrorCode;
        detailKey?: string;
        detail?: string;
        authFailure?: boolean;
        imageTurn?: boolean;
    },
): { headline: string; detail?: string; suggestNetwork?: boolean; suggestModels?: boolean; tone?: 'warning' | 'error' } {
    const labels = strings[language];
    const cleanDetail = options.detail?.trim();
    const shortDetail = cleanDetail ? cleanDetail.split('\n')[0].slice(0, 180) : '';

    if (options.detailKey === 'errGeoBlocked' || (cleanDetail && GEO_BLOCK_TEXT_RE.test(cleanDetail))) {
        return {
            headline: labels.errGeoBlocked,
            detail: cleanDetail,
            suggestNetwork: true,
            suggestModels: true,
            tone: 'warning',
        };
    }
    if (options.detailKey === 'errOffline' || options.code === 'offlineBlocked') {
        return {
            headline: labels.errOffline,
            detail: cleanDetail,
            suggestNetwork: true,
            suggestModels: true,
            tone: 'warning',
        };
    }
    if (cleanDetail && FREE_LIMIT_TEXT_RE.test(cleanDetail)) {
        return {
            headline: labels.errFreeUsageLimit,
            detail: cleanDetail,
            suggestNetwork: true,
            suggestModels: true,
            tone: 'warning',
        };
    }

    const knownNetworkKeys = new Set(['errTimeout', 'errConnReset', 'errDns', 'errTls', 'errNetwork', 'errStream']);
    const knownModelKeys = new Set(['errAuth', 'errModelNotFound', 'errContextLength', 'errPromptTemplate', 'errConnRefused', 'errRateLimited', 'errServer']);

    if (options.detailKey === 'errConnRefused' && cleanDetail && !/localhost|127\.0\.0\.1|11434|1234|8080/i.test(cleanDetail)) {
        return {
            headline: labels.errConnectionRefusedGeneric,
            detail: cleanDetail,
            suggestNetwork: true,
            suggestModels: true,
            tone: 'error',
        };
    }

    if (options.detailKey && (knownNetworkKeys.has(options.detailKey) || knownModelKeys.has(options.detailKey))) {
        const detailText = (shortDetail || options.detailKey).replace(/[.。]+$/, '');
        const formatted = tf(options.detailKey, { detail: detailText });
        return {
            headline: formatted,
            detail: cleanDetail && cleanDetail.length > shortDetail.length ? cleanDetail : undefined,
            suggestNetwork: knownNetworkKeys.has(options.detailKey) || options.detailKey === 'errRateLimited',
            suggestModels: knownModelKeys.has(options.detailKey) || knownNetworkKeys.has(options.detailKey),
            tone: options.detailKey === 'errRateLimited' ? 'warning' : 'error',
        };
    }

    if (cleanDetail && PROXY_CONNECT_TEXT_RE.test(cleanDetail)) {
        return {
            headline: labels.errConnectionRefusedGeneric,
            detail: cleanDetail,
            suggestNetwork: true,
            suggestModels: true,
            tone: 'error',
        };
    }

    if (options.authFailure || options.code === 'providerAuthFailed') {
        return {
            headline: labels.providerAuthFailed,
            detail: cleanDetail,
            suggestModels: true,
            tone: 'error',
        };
    }

    if (options.code) {
        return {
            headline: labels[options.code],
            detail: cleanDetail,
            suggestNetwork: options.code === 'modelConnectionFailed',
            suggestModels: true,
            tone: 'error',
        };
    }

    return {
        headline: options.imageTurn ? labels.failedImageTurn : labels.failedTurn,
        detail: cleanDetail,
        suggestModels: true,
        tone: 'error',
    };
}

export interface EngineSwitchSelection {
    engineId: DesktopEngineId;
    model: string;
    connectionId?: string;
}

/**
 * Resolves the best model (and Xratu connection) to select immediately when
 * switching engines in the composer model selector, so an engine always keeps
 * a model selected without jumping or losing its reasoning/speed controls.
 */
export function resolveModelForEngineSwitch(opts: {
    targetEngine: DesktopEngineId;
    remembered?: { model: string; connectionId?: string };
    effectiveXratu?: { model: string; connectionId?: string };
    savedConnectionIds?: readonly string[];
    threadEngineId?: DesktopEngineId;
    threadModel?: string | null;
    configuredCliModels?: Partial<Record<CliEngineId, string>>;
    discoveredCliModels?: Partial<Record<CliEngineId, readonly CliEngineModelOption[]>>;
    opencodeFreeOnly?: boolean;
}): EngineSwitchSelection | null {
    const { targetEngine } = opts;

    if (targetEngine === 'xratu') {
        const rem = opts.remembered;
        if (rem?.model?.trim()) {
            const connValid = !rem.connectionId
                ? Boolean(opts.effectiveXratu && !opts.effectiveXratu.connectionId)
                : opts.savedConnectionIds
                    ? opts.savedConnectionIds.includes(rem.connectionId)
                    : rem.connectionId === opts.effectiveXratu?.connectionId;
            if (connValid) {
                return {
                    engineId: 'xratu',
                    model: rem.model.trim(),
                    ...(rem.connectionId ? { connectionId: rem.connectionId } : {}),
                };
            }
        }
        if (opts.effectiveXratu?.model?.trim()) {
            return {
                engineId: 'xratu',
                model: opts.effectiveXratu.model.trim(),
                ...(opts.effectiveXratu.connectionId ? { connectionId: opts.effectiveXratu.connectionId } : {}),
            };
        }
        return null;
    }

    const discovered = opts.discoveredCliModels?.[targetEngine];
    const baseList = discovered && discovered.length > 0
        ? discovered
        : (CLI_ENGINES.find((entry) => entry.id === targetEngine)?.models ?? []);
    const rememberedModel = (
        opts.remembered?.model
        || (opts.threadEngineId === targetEngine ? opts.threadModel : undefined)
        || opts.configuredCliModels?.[targetEngine]
    )?.trim();

    if (targetEngine === 'opencode') {
        if (opts.opencodeFreeOnly) {
            const freeList = baseList.filter((item) => isOpenCodeFreeModel({
                engineId: 'opencode',
                model: item.id,
                provider: item.provider,
                free: item.free,
            }));
            const visibleFree = freeList.length > 0 ? freeList : OPENCODE_FREE_FALLBACK_MODELS;
            if (rememberedModel && visibleFree.some((item) => item.id === rememberedModel)) {
                return { engineId: 'opencode', model: rememberedModel };
            }
            return { engineId: 'opencode', model: visibleFree[0]?.id ?? 'default' };
        }
        if (rememberedModel && (!discovered?.length || baseList.some((item) => item.id === rememberedModel))) {
            return { engineId: 'opencode', model: rememberedModel };
        }
        return { engineId: 'opencode', model: baseList[0]?.id ?? 'default' };
    }

    if (rememberedModel) {
        return { engineId: targetEngine, model: rememberedModel };
    }
    return { engineId: targetEngine, model: baseList[0]?.id ?? 'default' };
}
