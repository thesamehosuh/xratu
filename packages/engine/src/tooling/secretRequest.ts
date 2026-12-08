/**
 * Pure contract, argument validation, URL hygiene, and log sanitization for the
 * `request_secret` private-input card tool.
 *
 * Adapted from `~/repos/t3code` (commit e668e6141faef533509e1d38d0f984bb38431d3f):
 * - packages/contracts/src/secretRequest.ts
 * - packages/contracts/src/orchestratorMcp.ts
 * - packages/client-runtime/src/secretRequest.ts
 *
 * Keeps secrets out of transcripts, step logs, replay history, projections, and model context.
 */

export const SECRET_REQUEST_TOOL_NAME = 'request_secret';

export const DEFAULT_SECRET_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
export const MIN_SECRET_REQUEST_TIMEOUT_MS = 1_000;
export const MAX_SECRET_REQUEST_TIMEOUT_MS = 60 * 60 * 1000;

export type SecretRequestDelivery = 'file';

export type SecretRequestStatus = 'pending' | 'saved' | 'declined' | 'cancelled' | 'timed_out' | 'error';

export interface SecretRequestField {
    name: string;
    label: string;
    placeholder?: string;
    /** Defaults to true (masked password input with show/hide toggle). false shows plain text, e.g. email. */
    secret?: boolean;
}

export interface ParsedSecretRequest {
    label: string;
    reason: string;
    url?: string;
    placeholder?: string;
    delivery: SecretRequestDelivery;
    fields?: SecretRequestField[];
    timeoutMs: number;
    clientRequestId?: string;
}

export type SecretRequestParse =
    | { ok: true; value: ParsedSecretRequest }
    | { ok: false; error: string };

/** What the agent reads when its card ends without a secret. */
export const SECRET_REQUEST_UNSAVED_NOTE = {
    declined:
        "The user declined. Don't ask for it in chat or another way; say what's blocked and go on without it.",
    cancelled:
        'The card closed with the run. Ask again with a new clientRequestId only if the secret is still needed.',
    timed_out:
        "No answer in time. Don't ask in chat; ask again with a new clientRequestId only if it is still needed.",
} as const;

const FIELD_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const LABEL_MAX = 120;
const REASON_MAX = 2000;
const PLACEHOLDER_MAX = 160;
const URL_MAX = 2048;
const CLIENT_REQUEST_ID_MAX = 128;
const MAX_FIELDS = 8;

/** Matches `request_secret` and bridged MCP variants like `mcp__xratu__request_secret`. */
export function isSecretRequestToolName(name: string | undefined): boolean {
    if (!name) return false;
    return name === SECRET_REQUEST_TOOL_NAME
        || name.endsWith(`__${SECRET_REQUEST_TOOL_NAME}`)
        || name.endsWith(`/${SECRET_REQUEST_TOOL_NAME}`);
}

/** The http(s) page a secret card may open, or null for anything else. */
export function secretRequestPageUrl(value: string): URL | null {
    try {
        const url = new URL(value.trim());
        return (url.protocol === 'https:' || url.protocol === 'http:') && url.host !== '' ? url : null;
    } catch {
        return null;
    }
}

// Backticks, <angle brackets>, and markdown link targets keep their exact text;
// bare links drop trailing sentence punctuation.
const REASON_LINK_RE =
    /`(https?:\/\/[^`\s]+)`|<(https?:\/\/[^>\s]+)>|\]\((https?:\/\/(?:[^()\s]|\([^()\s]*\))+)\)|(https?:\/\/[^\s<>"'`[\]]+)/giu;

function trimPunctuation(link: string): string {
    let end = link.length;
    while (end > 0 && '.,;:!?)'.includes(link[end - 1]!)) {
        const kept = link.slice(0, end);
        if (link[end - 1] === ')' && kept.split('(').length > kept.split(')').length - 1) break;
        end -= 1;
    }
    return link.slice(0, end);
}

function trimEmphasis(link: string, before: string): string {
    const run = /(\*{1,3}|_{1,3})$/u.exec(link)?.[1];
    if (run === undefined) return link;
    const escaped = run.replaceAll('*', '\\*');
    const opener = [...before.matchAll(new RegExp(`(?:^|[\\s(*_])${escaped}(?=\\S|$)`, 'gu'))].at(-1);
    if (opener === undefined) return link;
    const closed = new RegExp(`\\S${escaped}(?:[\\s.,;:!?)]|$)`, 'u').test(
        before.slice(opener.index + opener[0].length),
    );
    return closed ? link : trimPunctuation(link.slice(0, -run.length));
}

/** The one distinct http(s) link in `reason`, for agents that put it there instead of `url`. */
export function extractSingleReasonUrl(reason: string): string | undefined {
    const raw = Array.from(reason.matchAll(REASON_LINK_RE), (match) => {
        const [, ticked, angled, target, bare] = match;
        if (bare === undefined) return ticked ?? angled ?? target ?? '';
        const before = reason.slice(0, match.index ?? 0);
        let link = trimPunctuation(bare);
        for (let next = trimEmphasis(link, before); next !== link; next = trimEmphasis(link, before)) {
            link = next;
        }
        return link;
    });
    const links = new Set(raw.map((link) => secretRequestPageUrl(link)?.href ?? link));
    return links.size === 1 ? [...links][0] : undefined;
}

/** Validated http(s) link for the card's sign-in / setup button, or null. */
export function secretRequestLink(item: { url?: string; reason: string }): { href: string; host: string } | null {
    const raw = item.url ?? extractSingleReasonUrl(item.reason);
    const url = raw === undefined ? null : secretRequestPageUrl(raw);
    return url === null ? null : { href: url.href, host: url.host };
}

function trimmedString(value: unknown, max: number): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed.slice(0, max) : undefined;
}

/**
 * Strictly validate and normalize `request_secret` tool arguments.
 * Rejects plaintext `value` arguments (credentials must enter via the private card)
 * and unsupported delivery modes.
 */
export function parseSecretRequestArgs(args: Record<string, unknown>): SecretRequestParse {
    if (args.value !== undefined) {
        return {
            ok: false,
            error: 'Do not pass secret values in tool arguments. Call request_secret with label and reason so the user enters the value in the private card.',
        };
    }

    const label = trimmedString(args.label, LABEL_MAX);
    if (!label) {
        return { ok: false, error: 'Missing required argument: label (card title, e.g. "sudo password").' };
    }
    const reason = trimmedString(args.reason, REASON_MAX);
    if (!reason) {
        return { ok: false, error: 'Missing required argument: reason (what the secret is needed for).' };
    }

    let url: string | undefined;
    if (args.url !== undefined) {
        if (typeof args.url !== 'string' || !args.url.trim()) {
            return { ok: false, error: 'Invalid argument: url must be an http(s) URL.' };
        }
        const parsedUrl = secretRequestPageUrl(args.url.slice(0, URL_MAX));
        if (!parsedUrl) {
            return { ok: false, error: 'Invalid argument: url must use http:// or https:// with a valid host.' };
        }
        url = parsedUrl.href;
    }

    const placeholder = trimmedString(args.placeholder, PLACEHOLDER_MAX);

    if (args.delivery !== undefined && args.delivery !== 'file') {
        return { ok: false, error: 'Invalid argument: delivery must be "file".' };
    }

    let fields: SecretRequestField[] | undefined;
    if (args.fields !== undefined) {
        if (!Array.isArray(args.fields) || args.fields.length < 1 || args.fields.length > MAX_FIELDS) {
            return { ok: false, error: `Invalid argument: fields must be an array of 1 to ${MAX_FIELDS} items.` };
        }
        const seen = new Set<string>();
        const parsedFields: SecretRequestField[] = [];
        for (const raw of args.fields) {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
                return { ok: false, error: 'Invalid argument: each field must be an object with name and label.' };
            }
            const entry = raw as Record<string, unknown>;
            const name = typeof entry.name === 'string' ? entry.name.trim() : '';
            if (!FIELD_NAME_RE.test(name)) {
                return {
                    ok: false,
                    error: 'Invalid field name: must start with an ASCII letter and contain only letters, digits, or underscores (max 32 chars).',
                };
            }
            if (seen.has(name)) {
                return { ok: false, error: `Field names must be unique (duplicate "${name}").` };
            }
            seen.add(name);
            const fieldLabel = trimmedString(entry.label, LABEL_MAX);
            if (!fieldLabel) {
                return { ok: false, error: `Field "${name}" requires a non-empty label.` };
            }
            const fieldPlaceholder = trimmedString(entry.placeholder, PLACEHOLDER_MAX);
            if (entry.secret !== undefined && typeof entry.secret !== 'boolean') {
                return { ok: false, error: `Field "${name}" secret flag must be a boolean.` };
            }
            parsedFields.push({
                name,
                label: fieldLabel,
                ...(fieldPlaceholder ? { placeholder: fieldPlaceholder } : {}),
                ...(entry.secret === false ? { secret: false } : {}),
            });
        }
        fields = parsedFields;
    }

    let timeoutMs = DEFAULT_SECRET_REQUEST_TIMEOUT_MS;
    if (args.timeoutMs !== undefined) {
        if (typeof args.timeoutMs !== 'number' || !Number.isFinite(args.timeoutMs)) {
            return { ok: false, error: 'Invalid argument: timeoutMs must be a number.' };
        }
        timeoutMs = Math.max(
            MIN_SECRET_REQUEST_TIMEOUT_MS,
            Math.min(MAX_SECRET_REQUEST_TIMEOUT_MS, Math.floor(args.timeoutMs)),
        );
    }

    const clientRequestId = trimmedString(args.clientRequestId, CLIENT_REQUEST_ID_MAX);

    return {
        ok: true,
        value: {
            label,
            reason,
            ...(url ? { url } : {}),
            ...(placeholder ? { placeholder } : {}),
            delivery: 'file',
            ...(fields ? { fields } : {}),
            timeoutMs,
            ...(clientRequestId ? { clientRequestId } : {}),
        },
    };
}

/**
 * Keep only safe display metadata before recording `request_secret` arguments in
 * transcript steps, replay history, hooks, or logs (never persists any `value`).
 */
export function sanitizeSecretRequestArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
    if (!args || typeof args !== 'object') return {};
    const safe: Record<string, unknown> = {};
    if (typeof args.label === 'string') safe.label = args.label.trim().slice(0, LABEL_MAX);
    if (typeof args.reason === 'string') safe.reason = args.reason.trim().slice(0, REASON_MAX);
    if (typeof args.url === 'string') {
        const parsed = secretRequestPageUrl(args.url.slice(0, URL_MAX));
        if (parsed) safe.url = parsed.href;
    }
    if (args.delivery === 'file') safe.delivery = 'file';
    if (Array.isArray(args.fields)) {
        safe.fields = args.fields
            .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object' && !Array.isArray(f)))
            .slice(0, MAX_FIELDS)
            .map((f) => ({
                ...(typeof f.name === 'string' ? { name: f.name.trim().slice(0, 32) } : {}),
                ...(typeof f.label === 'string' ? { label: f.label.trim().slice(0, LABEL_MAX) } : {}),
                ...(f.secret === false ? { secret: false } : {}),
            }));
    }
    return safe;
}

/**
 * Sanitize the tool result stored in persisted `ThreadStep.result`: keep only the
 * safe status (`saved` | `declined` | `cancelled` | `timed_out` | `error`), dropping
 * file paths from the visible transcript step.
 */
export function sanitizeSecretRequestStepResult(output: string, isError?: boolean): string {
    if (isError) return JSON.stringify({ status: 'error' });
    try {
        const parsed = JSON.parse(output) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') {
            const status = parsed.status;
            if (status === 'saved' || status === 'declined' || status === 'cancelled' || status === 'timed_out' || status === 'error') {
                return JSON.stringify({ status });
            }
        }
    } catch {
        // Not JSON; fall through to error/cancelled.
    }
    return JSON.stringify({ status: 'error' });
}
