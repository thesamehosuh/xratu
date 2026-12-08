/**
 * Deterministic, offline error explanations (Layer A of the Persian error UX).
 * Ported from Xratu extension `src/local/errorExplain.ts`.
 */

export interface ExplainedError {
    valueKey: string;
    params: Record<string, string>;
}

const PROMPT_TEMPLATE_RE = /error rendering prompt with jinja template|unknown test:\s*sequence|issue with the model'?s prompt template/i;

/** Text patterns, most specific first. The first match wins. */
const TEXT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
    [PROMPT_TEMPLATE_RE, 'errPromptTemplate'],
    [/context[_ ]?(length|window)|maximum context|too many tokens|prompt is too long|context_length_exceeded/i, 'errContextLength'],
    [/model.{0,30}(not found|does not exist|not exist)|no such model|unknown model|invalid model/i, 'errModelNotFound'],
    [/invalid.{0,20}(api )?key|incorrect api key|invalid x-api-key|unauthorized|authentication failed|api key not/i, 'errAuth'],
    [/rate.?limit|too many requests|quota|exceeded your current quota/i, 'errRateLimited'],
    [/timed? ?out|etimedout|deadline exceeded|stream stalled|no data for/i, 'errTimeout'],
    [/econnrefused|connection refused/i, 'errConnRefused'],
    [/econnreset|connection reset|socket hang up|epipe/i, 'errConnReset'],
    [/enotfound|getaddrinfo|eai_again|name not resolved|err_name_not_resolved|dns/i, 'errDns'],
    [/cert_|certificate|self.?signed|unable_to_verify|ssl|tls handshake/i, 'errTls'],
    [/fetch failed|network error|failed to fetch|err_network|err_internet_disconnected|network request failed/i, 'errNetwork'],
    [/unexpected token|premature close|terminated|err_stream|malformed/i, 'errStream'],
    [/internal server error|bad gateway|service unavailable/i, 'errServer'],
];

/**
 * Map a raw error text (and optional HTTP status) to an explanation key, or
 * null when nothing matches - the caller keeps the raw message then.
 */
export function explainError(text: string, status?: number): ExplainedError | null {
    const detail = text;
    // Status wins over wording for the unambiguous classes.
    if (status === 401) return { valueKey: 'errAuth', params: { detail } };
    if (status === 429) return { valueKey: 'errRateLimited', params: { detail } };
    if (PROMPT_TEMPLATE_RE.test(text)) return { valueKey: 'errPromptTemplate', params: { detail } };
    if (typeof status === 'number' && status >= 500) return { valueKey: 'errServer', params: { detail } };
    for (const [re, valueKey] of TEXT_RULES) {
        if (re.test(text)) return { valueKey, params: { detail } };
    }
    return null;
}
