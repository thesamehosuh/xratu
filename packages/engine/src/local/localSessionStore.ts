import { hermesTurn, legacyHermesTitle, visibleConversation } from './hermesTranscript';
import {removeChildFamily, removeParentAndChildFamilies} from '../sessions/ownership';
import { readResearchEvidence } from '../web/types';
import { boundSubagentEvents, readSubagentTrace } from '../subagentObservation';
import type { EngineSessionRef } from '../engines/types';
import * as fs from 'fs/promises';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { withDirectoryLock } from '../oauth/refreshLock';
import { MAX_CONTENT_CAP, MAX_STORED_TURNS, boundCarriers, carrierSize, clipHistoryContent, clipJsonValue, clipToolCallArguments, countUserRows, keepLastUserTurns } from './historyBounds';

export interface LocalSessionHistoryMessage {
    role: string;
    content?: string;
    tool_calls?: any[];
    tool_call_id?: string;
    /** Provider-native assistant payload replayed verbatim on the next request
     *  (Anthropic thinking blocks with signatures, Responses reasoning items,
     *  Google model parts). Persisted so a replayed turn is byte-identical to
     *  what the provider cached - reconstruction is lossy and breaks prefix
     *  prompt caching from that message onward. Never clipped: an Anthropic
     *  thinking signature that is truncated is rejected outright. */
    providerBlocks?: unknown;
    /** Chat Completions `reasoning_content` replay carrier (same rationale). */
    reasoningContent?: string;
    contextNote?: string;
    compactedToolCalls?: string[];
    compactedKeptToolCalls?: string[];
    compactedSteerCount?: number;
    /** Tool-row failure flag. The Messages transport maps it to `is_error`;
     *  persisting it keeps the replayed tool row byte-stable. */
    isError?: boolean;
    /** Host-origin child report handoff row (never set on user-typed prompts). */
    hostChildReport?: boolean;
    backgroundNotice?: boolean;
}

/** An interrupted in-flight turn, persisted mid-run so a host crash can
 *  restore it instead of dropping the whole response. */
export interface LocalPendingTurn {
    hidden?: boolean;
    cp?: string;
    prompt: string;
    events: any[];
    text: string;
    thinking: string;
    attachments?: Array<{ name: string; mime_type: string; size: number }>;
}

export interface LocalSessionSnapshot {
    /** Nonsecret saved connection identity; absent in legacy sessions. */
    connectionId?: string;
    /** Random per-chat research ID, unrelated to paths or native session IDs. */
    researchConversationId?: string;
    childFamilyIds?: string[];
    engineSession?: EngineSessionRef;
    /** Workspace folder path the session belongs to (list filtering). */
    workspace?: string;
    model: string | null;
    summary: string | null;
    localHistory: LocalSessionHistoryMessage[];
    /** Leading user turns of `localHistory` already folded into `summary`, as a
     *  SUFFIX count of turns still to replay (null/absent = replay all). Stored
     *  as a suffix so the snapshot's front-trim can only shrink it. */
    replayUserTurns?: number | null;
    uiHistory: any[];
    pendingTurn?: LocalPendingTurn | null;
    /** Cumulative spend for this session in USD. Monotonic: rewinding the
     *  conversation or restoring a checkpoint does NOT refund spent tokens. */
    totalCostUsd?: number;
    /** Cumulative Toman spend (Iranian/gateway providers), tracked separately
     *  from USD - currencies are never converted into one another. */
    totalCostIrt?: number;
    /** Cumulative session TOKEN totals (input/output/cached), monotonic like
     *  the cost ledger - drives the Usage page's usage readout. */
    totalInputTokens?: number;
    totalOutputTokens?: number;
    totalCachedTokens?: number;
    /** Token totals per provider host, so usage can be attributed per
     *  provider without re-reading the transcript. */
    usageByHost?: Record<string, { input?: number; output?: number; cached?: number }>;
}

/** Slim list entry for the session picker: metadata only, never transcripts. */
function readEngineSession(raw: unknown): EngineSessionRef | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const value = raw as Record<string, unknown>;
    if (value.engineId !== 'xratu' && value.engineId !== 'opencode' && value.engineId !== 'claude' && value.engineId !== 'codex' && value.engineId !== 'antigravity') return undefined;
    const bounded = (key: string) => typeof value[key] === 'string' && value[key].length <= 4096 ? value[key] as string : undefined;
    return {
        engineId: value.engineId,
        nativeSessionId: bounded('nativeSessionId'),
        binaryPath: bounded('binaryPath'),
        workspace: bounded('workspace'),
        ...(value.engineId === 'opencode' && value.opencodeWorkspaceBound === true && { opencodeWorkspaceBound: true }),
    };
}

/** Slim list entry for the session picker: metadata only, never transcripts. */
export interface LocalSessionMeta {
    hermes?: boolean;
    engineId?: 'xratu' | 'opencode' | 'claude' | 'codex' | 'antigravity';
    model?: string | null;
    enginesUsed?: NonNullable<LocalSessionMeta['engineId']>[];
    lastAssistantStatus?: 'complete' | 'failed' | 'stopped' | 'interrupted';
    id: string;
    title: string;
    workspace: string;
    createdAt: number;
    updatedAt: number;
    /** True once the user renamed the session - auto-derivation stops. */
    renamed?: boolean;
    /** Number of visible messages persisted in uiHistory (0 for untouched new threads). */
    messageCount?: number;
}

export function transcriptMetadata(uiHistory: LocalSessionSnapshot['uiHistory']): Pick<LocalSessionMeta, 'hermes' | 'enginesUsed' | 'lastAssistantStatus' | 'messageCount'> {
    const messages = Array.isArray(uiHistory) ? uiHistory : [];
    const engines = new Set<NonNullable<LocalSessionMeta['engineId']>>();
    let lastAssistantStatus: LocalSessionMeta['lastAssistantStatus'];
    for (const message of messages) {
        if (message?.role !== 'assistant') continue;
        const engineId = message.engineId;
        if (engineId === 'xratu' || engineId === 'codex' || engineId === 'opencode' || engineId === 'claude' || engineId === 'antigravity') {
            engines.delete(engineId);
            engines.add(engineId);
        }
        const status = message.status;
        if (status === 'complete' || status === 'failed' || status === 'stopped' || status === 'interrupted') {
            lastAssistantStatus = status;
        }
    }
    const hermes = messages.some(hermesTurn);
    return {
        hermes, enginesUsed: [...engines], lastAssistantStatus,
        messageCount: hermes ? visibleConversation(messages).length : messages.length,
    };
}

/** Cap on the transcript text scanned per session during a search. */
const SEARCH_SCAN_CHARS = 200_000;

/** Event fields that carry visible transcript text. Deliberately EXCLUDES
 *  metadata (`role`, `type`, `id`, `tool`, …) - otherwise searching for
 *  "assistant" would match every session that has an assistant turn. */
const SEARCH_TEXT_FIELDS = ['text', 'output', 'content', 'value'];

/**
 * True when the session's visible transcript contains `needle` (lowercased).
 * Only the known text fields are examined, and each string is sliced to the
 * remaining scan budget BEFORE lowercasing, so a single huge field cannot
 * blow past the per-session cap.
 */
function transcriptMatches(uiHistory: unknown, needle: string): boolean {
    if (!Array.isArray(uiHistory) || !uiHistory.length) return false;
    let scanned = 0;
    for (const event of visibleConversation(uiHistory)) {
        if (!event || typeof event !== 'object') continue;
        const record = event as Record<string, unknown>;
        for (const field of SEARCH_TEXT_FIELDS) {
            const value = record[field];
            if (typeof value !== 'string' || !value) continue;
            const remaining = SEARCH_SCAN_CHARS - scanned;
            if (remaining <= 0) return false;
            const chunk = value.length > remaining ? value.slice(0, remaining) : value;
            scanned += chunk.length;
            if (chunk.toLowerCase().includes(needle)) return true;
        }
    }
    return false;
}

/**
 * Per-message content FLOOR in the PERSISTED snapshot (chars).
 *
 * Regression (verified from a real snapshot on disk, which contained
 * `[...clipped 41230 chars...]`): this sat at HALF the in-memory floor
 * (`IN_MEMORY_CONTENT_CAP` = 40_000), so a message of 61k chars was stored as
 * 20k. Reloading the window - which happens on every extension reinstall -
 * restored that shortened history, so the context meter dropped by tens of
 * thousands of tokens and then slowly climbed back: exactly the sawtooth
 * reported from dogfooding.
 *
 * `sanitizeSnapshot` now persists at the run's WINDOW-relative cap (the same
 * `contentCapForWindow` memory uses), so a reload restores what memory held.
 * This constant remains the floor for the aggregate-budget scaling and the
 * default when no cap is threaded (see `boundedContentCap`).
 */
const MAX_STORED_CONTENT = 40_000;
const TITLE_MAX_LEN = 48;

/** Windows transient rename failures: an AV scanner or the search indexer can
 *  briefly hold the destination. Retry with backoff before giving up. */
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST', 'ENOTEMPTY']);
const RENAME_RETRY_DELAYS_MS = [0, 20, 50, 120, 250, 500];

/**
 * `fs.rename` with a short backoff for transient Windows failures. Without
 * this a momentary lock could reject the write and silently drop a turn (the
 * caller only console.errors the save failure).
 *
 * If the destination stays locked through every retry, the error is rethrown.
 * There is deliberately NO in-place copy fallback: overwriting the live file
 * would break the temp+rename atomicity and let a concurrent reader parse a
 * half-written snapshot - worse than a clean, visible save failure.
 *
 * `renameFn` is injectable for tests.
 */
export async function renameWithRetry(
    from: string,
    to: string,
    renameFn: (from: string, to: string) => Promise<void> = fs.rename,
): Promise<void> {
    let lastError: unknown;
    for (const delay of RENAME_RETRY_DELAYS_MS) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        try {
            await renameFn(from, to);
            return;
        } catch (e) {
            lastError = e;
            const code = (e as NodeJS.ErrnoException)?.code;
            if (!code || !TRANSIENT_RENAME_CODES.has(code)) throw e;
        }
    }
    throw lastError;
}

/** Fallback title: just the folder name - never the full path. */
function workspaceLabel(workspace: string): string {
    const base = path.basename(workspace.trim());
    return base || workspace || 'default';
}

function deriveTitle(firstUserMessage: string | null | undefined, workspace: string): string {
    if (firstUserMessage) {
        const text = firstUserMessage.replace(/\s+/g, ' ').trim();
        if (text) {
            // Truncate by CODE POINTS - UTF-16 slicing splits surrogate
            // pairs (emoji at the boundary renders as a replacement char).
            const chars = Array.from(text);
            return chars.length > TITLE_MAX_LEN ? chars.slice(0, TITLE_MAX_LEN).join('') + '…' : text;
        }
    }
    return workspaceLabel(workspace);
}

/** Host-side title resolution for a loaded snapshot: a stored title that is
 *  still the auto workspace placeholder reads as UNTITLED (null) so the
 *  first user message can name the session. Without this the placeholder
 *  rode back into the host on every restore and was then passed to save()
 *  as renamedTitle - permanently locking every session to its workspace
 *  name. An explicit rename (even TO the workspace name) always wins, and
 *  so does a title that matches what the CURRENT first user message derives
 *  to - a prompt that literally reads like the workspace folder name names
 *  the session legitimately. */
export function resolveSessionTitle(
    title: string | null | undefined,
    renamed: boolean | undefined,
    workspace: string | undefined,
    uiHistory?: any[],
): string | null {
    if (!title) return null;
    if (renamed) return title;
    if (uiHistory && legacyHermesTitle(title) && uiHistory.some(hermesTurn)) {
        return deriveTitle(firstUserText(uiHistory) || 'Hermes', workspace ?? '');
    }
    const ws = workspace ?? 'default';
    // Guard on a NON-null first message: with no user turn, deriveTitle
    // itself falls back to the workspace label and the derived-match below
    // would degenerate into passing the placeholder through.
    const firstMessage = uiHistory?.length ? firstUserText(uiHistory) : null;
    if (firstMessage && title === deriveTitle(firstMessage, ws)) return title;
    return title === workspaceLabel(ws) ? null : title;
}

/** Clamp a persisted per-host usage map: finite, non-negative token counts
 *  only, dropping empty entries so a corrupt snapshot cannot inflate totals. */
function normalizeUsageByHost(raw: unknown): Record<string, { input: number; output: number; cached: number }> {
    if (!raw || typeof raw !== 'object') return {};
    const n = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
    const out: Record<string, { input: number; output: number; cached: number }> = {};
    for (const [host, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!value || typeof value !== 'object') continue;
        const v = value as { input?: unknown; output?: unknown; cached?: unknown };
        const entry = { input: n(v.input), output: n(v.output), cached: n(v.cached) };
        if (entry.input || entry.output || entry.cached) out[host] = entry;
    }
    return out;
}

/**
 * `contentCap` is the per-message ceiling to PERSIST. Callers pass the same
 * window-relative cap the run keeps in memory (`contentCapForWindow`), so a
 * reload restores exactly what memory held. It used to be a fixed
 * half-of-memory value, which is what silently shortened sessions on every
 * reinstall - verified from a real snapshot containing
 * `[...clipped 41230 chars...]`.
 */
function sanitizeSnapshot(snapshot: LocalSessionSnapshot, contentCap: number = MAX_STORED_CONTENT): LocalSessionSnapshot {
    // Trim BOTH ledgers to the SAME turn boundary. They have different
    // rows-per-turn (localHistory carries tool rows), so slicing each by a row
    // count independently could cut them at different turns - and rewind maps a
    // displayed userIndex to a row in both by counting user rows from the
    // front. The model ledger is normally a SUFFIX of the display turns
    // (in-memory eviction only drops its oldest turns), so the trim keeps the
    // last N turns of each and the offset is derivable from the counts. A
    // malformed ledger with MORE model turns than display turns (unreachable
    // through the normal paths) is repaired to the display boundary here.
    const localTurns = countUserRows(snapshot.localHistory);
    const uiTurns = countUserRows(snapshot.uiHistory);
    // Keep the last MAX_STORED_TURNS display turns, and the model turns that
    // fall inside that same window.
    const keepUi = Math.min(uiTurns, MAX_STORED_TURNS);
    const keepLocal = Math.min(localTurns, keepUi);
    // A ledger with no user turns is left untouched: `keepLastUserTurns(rows, 0)`
    // would wipe assistant-only display rows (legacy/crash snapshots).
    const trimRows = <T extends { role?: string }>(rows: readonly T[], turns: number): T[] =>
        turns === 0 ? rows.slice() : keepLastUserTurns(rows, turns);
    const localRows = trimRows(snapshot.localHistory, keepLocal);
    const uiRows = trimRows(snapshot.uiHistory, keepUi);
    // Provider-native replay carriers feed the NEXT request, so their bytes must
    // not be altered (an Anthropic thinking signature that is truncated is
    // rejected outright). A pathologically large payload is DROPPED, and the
    // aggregate carrier budget is enforced by dropping from the OLDEST rows -
    // `boundCarriers` does both, so unbounded rounds/turns cannot grow the
    // carriers without limit. This is the SAME policy the in-memory ledger
    // applies (`_trimLocalHistory`), so the two never disagree.
    const carriersBounded = boundCarriers(localRows);
    // The window-scaled cap is per MESSAGE; a 1M-window session could still
    // hold dozens of messages at the 200k ceiling, and the snapshot is
    // re-serialized on every turn (and every few seconds mid-run) on the main
    // thread. Scale the cap down when the kept rows blow the aggregate budget,
    // never below the floor, so small sessions are untouched and a reload can
    // only shrink below memory for pathologically large ones. Sizing runs on
    // the CARRIER-BOUNDED rows so a dropped carrier cannot clip unrelated
    // content.
    const cap = boundedContentCap(contentCap, carriersBounded, uiRows, snapshot.pendingTurn);
    const localHistory = carriersBounded.map((message) => ({
        ...message,
        content: typeof message.content === 'string'
            ? clipHistoryContent(message.content, cap)
            : message.content,
    }));
    const uiHistory = uiRows.map(message => ({
        ...message,
        ...(Array.isArray(message?.events) ? { events: message.events.map((event: { subagent?: unknown }) => event?.subagent ? { ...event, subagent: readSubagentTrace(event.subagent) } : event) } : {}),
        // Display rows carry their text on `content` (host push shape) or
        // `text` (legacy) - clip whichever is present so the on-disk policy
        // matches the in-memory one.
        ...(typeof message?.content === 'string'
            ? { content: clipHistoryContent(message.content, cap) }
            : {}),
        ...(typeof message?.text === 'string'
            ? { text: clipHistoryContent(message.text, cap) }
            : {}),
    }));
    const pendingTurn = snapshot.pendingTurn ? sanitizePendingTurn(snapshot.pendingTurn, cap) : null;
    const traceGroups = boundSubagentEvents([
        ...uiHistory.map(message => Array.isArray(message?.events) ? message.events : []),
        pendingTurn?.events ?? [],
    ]);
    const boundedUi = uiHistory.map((message, index) => Array.isArray(message?.events) ? { ...message, events: traceGroups[index] } : message);
    return { ...snapshot, localHistory, uiHistory: boundedUi, pendingTurn: pendingTurn ? { ...pendingTurn, events: traceGroups.at(-1)! } : null };
}

/**
 * Aggregate CONTENT ceiling for one persisted snapshot (chars); provider-native
 * replay carriers have their own aggregate ceiling (`CARRIER_BUDGET`) and are
 * counted here only so the per-message content cap scales down on a long
 * thinking session. The 40k floor still applies, so the hard ceiling is
 * MAX_STORED_TURNS rows x the floor (~12 MB) - this budget's job is to stop the
 * WINDOW-scaled cap (up to 200k) from multiplying that by up to 5x.
 */
const SNAPSHOT_CONTENT_BUDGET = 2_000_000;

/** Per-message cap adjusted so the snapshot's total content stays near budget. */
function boundedContentCap(
    contentCap: number,
    localRows: readonly any[],
    uiRows: readonly any[],
    pendingTurn: LocalPendingTurn | null | undefined,
): number {
    // A bad caller (0/NaN/negative) must never persist empty content.
    if (!Number.isFinite(contentCap) || contentCap <= 0) return MAX_STORED_CONTENT;
    let total = 0;
    const add = (s: unknown) => { if (typeof s === 'string') total += s.length; };
    for (const rows of [localRows, uiRows]) {
        for (const m of rows) { add(m?.content); add(m?.text); }
    }
    // ACCEPTED carrier bytes count toward the total so the per-message content
    // cap scales down on a long thinking session. `carrierSize` ignores a
    // carrier that will be dropped, so a discarded payload cannot shrink
    // unrelated content. The rows here are already carrier-bounded, so this can
    // never exceed CARRIER_BUDGET.
    for (const m of localRows) total += carrierSize(m);
    if (pendingTurn) {
        add(pendingTurn.prompt); add(pendingTurn.text); add(pendingTurn.thinking);
        const events = Array.isArray(pendingTurn.events) ? pendingTurn.events.slice(-40) : [];
        for (const e of events as any[]) { add(e?.output); add(e?.content); }
    }
    if (total <= SNAPSHOT_CONTENT_BUDGET || total === 0) return contentCap;
    const scaled = Math.floor(contentCap * (SNAPSHOT_CONTENT_BUDGET / total));
    return Math.max(MAX_STORED_CONTENT, Math.min(contentCap, scaled));
}

/**
 * Drop leading `tool_result` events from a head-truncated pending-turn window.
 *
 * The crash snapshot keeps the LAST `PENDING_TURN_EVENT_LIMIT` events, and that
 * cut lands mid-round: a window can open on the `tool_result` whose matching
 * `assistant_message` (which carries the `tool_calls`) was sliced off. Restoring
 * it replays that result as a `tool` row with no owning assistant message, and
 * an OpenAI-compatible provider rejects the whole next request with
 * `invalid_request_error` - one long turn made every later message in the
 * session fail with an opaque 400 (seen live: the window opened on a
 * `read_file` result, and `continue` / `bro?` both 400'd until the session was
 * discarded).
 *
 * Only LEADING results are dropped, and only while the window starts with one:
 * the first `tool_call`/`assistant_message` re-establishes the pairing for
 * everything after it. Dropping more would throw away real tool output, which
 * is the context the model needs most.
 */
const PENDING_TURN_EVENT_LIMIT = 40;

function alignPendingTurnEvents(events: any[]): any[] {
    let start = 0;
    while (start < events.length && events[start]?.type === 'tool_result') start++;
    return start === 0 ? events : events.slice(start);
}

function sanitizePendingTurn(pt: LocalPendingTurn, contentCap: number = MAX_STORED_CONTENT): LocalPendingTurn {
    const events = Array.isArray(pt.events) ? alignPendingTurnEvents(pt.events.slice(-PENDING_TURN_EVENT_LIMIT)).map((event: any) => {
        if (event?.research) event = { ...event, research: readResearchEvidence(event.research) };
        if (event?.subagent) event = { ...event, subagent: readSubagentTrace(event.subagent) };
        if (event?.type === 'thinking' && typeof event.content === 'string') {
            // A reasoning block can still be growing when a mid-run persist
            // fires; hold it to the SAME ceiling the in-memory ledger uses so
            // the crash snapshot cannot outgrow memory.
            return { ...event, content: clipHistoryContent(event.content, MAX_CONTENT_CAP) };
        }
        if (event?.type === 'tool_result' && typeof event.output === 'string') {
            return { ...event, output: clipHistoryContent(event.output, contentCap) };
        }
        if (event?.type === 'steer_system' && typeof event.text === 'string') {
            return { ...event, text: clipHistoryContent(event.text, contentCap) };
        }
        if (event?.type === 'assistant_message' && Array.isArray(event.tool_calls)) {
            // Provider-native carriers are model-ledger data and can be large;
            // the mid-run crash snapshot omits those large carriers. Compact
            // contextNote carriers remain so a restored request can replay them.
            const { providerBlocks: _providerBlocks, reasoningContent: _reasoningContent, ...rest } = event;
            return {
                ...rest,
                content: typeof event.content === 'string'
                    ? clipHistoryContent(event.content, contentCap)
                    : event.content,
                tool_calls: event.tool_calls.map((tc: any) => {
                    const args = tc?.function?.arguments;
                    return typeof args === 'string' && args.length > contentCap
                        ? { ...tc, function: { ...tc.function, arguments: clipToolCallArguments(args, contentCap) } }
                        : tc;
                }),
            };
        }
        if (event?.type === 'tool_call' && event.args && typeof event.args === 'object') {
            // Clip NESTED string leaves (a top-level-only pass let nested
            // arguments bypass the persisted limit), then enforce a total-size
            // ceiling on the re-serialized payload. The ceiling is `contentCap`,
            // NOT the fixed floor: with a large window the per-message cap is
            // larger, and comparing the re-serialized size against the smaller
            // floor collapsed an already-clipped payload to `{_truncated:true}`.
            const clipped = clipJsonValue(event.args, contentCap);
            let serialized = '';
            try { serialized = JSON.stringify(clipped); } catch { serialized = ''; }
            return {
                ...event,
                args: serialized.length <= contentCap ? clipped : { _truncated: true },
            };
        }
        return event;
    }) : [];
    return {
        prompt: clipHistoryContent(pt.prompt, contentCap),
        ...(typeof pt.cp === 'string' && /^[a-f0-9]{7,40}$/i.test(pt.cp) ? { cp: pt.cp } : {}),
        ...(pt.hidden === true ? { hidden: true } : {}),
        events: boundCarriers(events),
        text: clipHistoryContent(pt.text, contentCap),
        thinking: clipHistoryContent(pt.thinking, contentCap),
        attachments: Array.isArray(pt.attachments) ? pt.attachments : undefined,
    };
}

function firstUserText(uiHistory: any[]): string | null {
    for (const m of uiHistory) {
        if (m?.role !== 'user') continue;
        const turn = hermesTurn(m);
        if (turn) return turn.text || 'Hermes';
        // The host persists uiHistory user rows with `content` (the webview
        // HistoryMessage shape); older paths and tests use `text`. Read both.
        if (typeof m.text === 'string' && m.text.trim()) return m.text;
        if (typeof m.content === 'string' && m.content.trim()) return m.content;
    }
    return null;
}

/**
 * Multi-session persistence for the local runtime (Roo-style): one directory
 * per session under `<globalStorage>/sessions/<id>/` holding the full
 * transcript snapshot, plus a slim `_index.json` for instant list rendering.
 * The index is reconciled against the directories on every startup, and the
 * legacy single-snapshot-per-workspace `local-sessions.json` is imported on
 * first run.
 */
export class LocalSessionStore {
    private readonly rootDir: string;
    private readonly hermesClassification = new Map<string, { updatedAt: number; hermes: boolean; messageCount?: number; title?: string }>();
    private readonly legacyPath: string;
    /** Promise-chain mutex: every mutating operation runs serialized.
     *  Two concurrent saves share ONE snapshot.json.tmp path, so an
     *  interleaved writeFile/rename can rename a partially-written temp
     *  file (corrupt snapshot → load() returns null → reconcile() drops
     *  the session) or land a stale write last (resurrected pendingTurn).
     *  The directory lock extends serialization to other VS Code windows
     *  sharing this storage, including the index read/modify/write. */
    private _writeQueue: Promise<unknown> = Promise.resolve();

    private enqueue<T>(fn: () => Promise<T>): Promise<T> {
        const locked = async () => {
            await fs.mkdir(this.rootDir, { recursive: true });
            return withDirectoryLock(path.join(this.rootDir, '.write.lock.d'), {}, fn);
        };
        const run = this._writeQueue.then(locked, locked);
        this._writeQueue = run.catch(() => undefined);
        return run;
    }

    constructor(private readonly storageRoot: string) {
        this.rootDir = path.join(storageRoot, 'sessions');
        this.legacyPath = path.join(storageRoot, 'local-sessions.json');
    }

    private sessionDir(id: string): string {
        // Defensive: ids are store-generated UUIDs; this keeps any hostile
        // path fragments from escaping the sessions root.
        if (!/^[a-f0-9-]{16,64}$/i.test(id)) throw new Error('invalid session id');
        return path.join(this.rootDir, id);
    }

    private async readIndex(): Promise<Record<string, LocalSessionMeta>> {
        try {
            const raw = await fs.readFile(path.join(this.rootDir, '_index.json'), 'utf8');
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
            return {};
        }
    }

    private async writeIndex(index: Record<string, LocalSessionMeta>): Promise<void> {
        await fs.mkdir(this.rootDir, { recursive: true });
        const temp = path.join(this.rootDir, '_index.json.tmp');
        await fs.writeFile(temp, JSON.stringify(index), 'utf8');
        await renameWithRetry(temp, path.join(this.rootDir, '_index.json'));
    }

    /** Rebuild the index from the per-session directories (source of truth),
     *  importing the legacy single-snapshot file when present. */
    async reconcile(currentWorkspacePath?: string): Promise<void> {
        return this.enqueue(() => this._reconcile(currentWorkspacePath));
    }

    private async _reconcile(currentWorkspacePath?: string): Promise<void> {
        await this.migrateLegacy(currentWorkspacePath);
        await fs.mkdir(this.rootDir, { recursive: true });
        const index = await this.readIndex();
        const entries = await fs.readdir(this.rootDir, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory() || !/^[a-f0-9-]{16,64}$/i.test(entry.name)) continue;
            try {
                const raw = await fs.readFile(path.join(this.rootDir, entry.name, 'snapshot.json'), 'utf8');
                const parsed = JSON.parse(raw);
                index[entry.name] = {
                    id: entry.name,
                    title: resolveSessionTitle(parsed?.title, parsed?.renamed, parsed?.workspace, parsed?.uiHistory) || deriveTitle(firstUserText(parsed?.uiHistory ?? []), parsed?.workspace || 'default'),
                    workspace: parsed?.workspace || 'default',
                    createdAt: parsed?.createdAt ?? Date.now(),
                    updatedAt: parsed?.updatedAt ?? Date.now(),
                    engineId: readEngineSession(parsed?.engineSession)?.engineId ?? 'xratu',
                    model: typeof parsed?.model === 'string' ? parsed.model : null,
                    ...transcriptMetadata(parsed?.uiHistory),
                    ...(parsed?.renamed ? { renamed: true } : {}),
                };
            } catch {
                /* unreadable directory - leave it out of the list */
            }
        }
        for (const id of Object.keys(index)) {
            try {
                await fs.access(this.sessionDir(id));
            } catch {
                delete index[id];
            }
        }
        await this.writeIndex(index);
    }

    /** Rebind sessions from one workspace path to another (e.g. when a scratch
     *  project moves to a new folder). Updates the picker index and each
     *  snapshot's workspace field; transcript checkpoint records keep their
     *  historical paths and engine native bindings stay tied to their origin. */
    async migrateWorkspace(fromWorkspace: string, toWorkspace: string): Promise<number> {
        if (!fromWorkspace || !toWorkspace || fromWorkspace === toWorkspace) return 0;
        return this.enqueue(() => this._migrateWorkspace(fromWorkspace, toWorkspace));
    }

    private async _migrateWorkspace(fromWorkspace: string, toWorkspace: string): Promise<number> {
        const index = await this.readIndex();
        let migrated = 0;
        for (const [id, meta] of Object.entries(index)) {
            if (meta.workspace !== fromWorkspace) continue;
            const snapshotPath = path.join(this.sessionDir(id), 'snapshot.json');
            let parsed: Record<string, unknown>;
            try {
                const value = JSON.parse(await fs.readFile(snapshotPath, 'utf8'));
                if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
                parsed = value;
            } catch {
                continue;
            }
            if (typeof parsed.workspace === 'string' && parsed.workspace !== fromWorkspace) continue;
            parsed.workspace = toWorkspace;
            const temp = `${snapshotPath}.tmp`;
            await fs.writeFile(temp, JSON.stringify(parsed), 'utf8');
            await renameWithRetry(temp, snapshotPath);
            index[id] = { ...meta, workspace: toWorkspace };
            this.hermesClassification.delete(id);
            migrated += 1;
        }
        if (migrated > 0) await this.writeIndex(index);
        return migrated;
    }

    /** Legacy keys were sha256(resolved workspace path) - only the CURRENT
     *  workspace's path can be recovered, everything else migrates under a
     *  generic label (titles still come from the first user message). */
    private legacyKey(workspacePath: string): string {
        return createHash('sha256').update(path.resolve(workspacePath)).digest('hex');
    }

    /** Import legacy `local-sessions.json` (one snapshot per workspace) as
     *  individual sessions, then rename the file out of the way. */
    private async migrateLegacy(currentWorkspacePath?: string): Promise<void> {
        let legacy: Record<string, any>;
        try {
            legacy = JSON.parse(await fs.readFile(this.legacyPath, 'utf8'));
        } catch {
            return;
        }
        const currentKey = currentWorkspacePath ? this.legacyKey(currentWorkspacePath) : null;
        try {
            await fs.mkdir(this.rootDir, { recursive: true });
            for (const [key, snapshot] of Object.entries(legacy)) {
                if (!snapshot || !Array.isArray(snapshot.uiHistory) || snapshot.uiHistory.length === 0) continue;
                const id = randomUUID();
                const workspace = key === currentKey ? currentWorkspacePath! : 'workspace';
                const meta = {
                    id,
                    title: deriveTitle(firstUserText(snapshot.uiHistory), workspace),
                    workspace,
                    createdAt: snapshot.updatedAt ?? Date.now(),
                    updatedAt: snapshot.updatedAt ?? Date.now(),
                };
                const payload = { ...meta, model: snapshot.model ?? null, summary: snapshot.summary ?? null, localHistory: snapshot.localHistory ?? [], uiHistory: snapshot.uiHistory };
                const dir = this.sessionDir(id);
                await fs.mkdir(dir, { recursive: true });
                const temp = path.join(dir, 'snapshot.json.tmp');
                await fs.writeFile(temp, JSON.stringify(sanitizeSnapshot(payload)), 'utf8');
                await renameWithRetry(temp, path.join(dir, 'snapshot.json'));
            }
            await renameWithRetry(this.legacyPath, `${this.legacyPath}.migrated`);
        } catch {
            /* migration is best-effort; the legacy file stays for next run */
        }
    }

    async list(workspaceRoot?: string): Promise<LocalSessionMeta[]> {
        const index = Object.values(await this.readIndex());
        index.sort((a, b) => b.updatedAt - a.updatedAt);
        const items = workspaceRoot == null ? index : index.filter((m) => m.workspace === workspaceRoot);
        // Pre-integration indices have no origin field. Inspect only candidates,
        // without rewriting a user's saved conversations or custom titles.
        for (const item of items) {
            // Earlier indices counted the user/title JSON pair as a conversation.
            const possibleTitle = item.hermes && item.messageCount === 2;
            if (!possibleTitle && (item.hermes !== undefined || (!item.renamed && !legacyHermesTitle(item.title)))) continue;
            const cached = this.hermesClassification.get(item.id);
            if (cached?.updatedAt === item.updatedAt) {
                if (cached.hermes) {
                    item.hermes = true;
                    item.messageCount = cached.messageCount;
                    if (!item.renamed && cached.title) item.title = cached.title;
                }
                continue;
            }
            const old = await this.load(item.id);
            if (!old || !Array.isArray(old.uiHistory)) continue;
            const hermes = old.uiHistory.some(hermesTurn);
            if (hermes) {
                item.hermes = true;
                item.messageCount = visibleConversation(old.uiHistory).length;
                if (!possibleTitle && !item.renamed) item.title = deriveTitle(firstUserText(old.uiHistory) || 'Hermes', item.workspace);
            }
            this.hermesClassification.set(item.id, {
                updatedAt: item.updatedAt, hermes, messageCount: item.messageCount, title: item.title,
            });
        }
        return items;
    }

    /**
     * Full-text search across stored sessions: title, workspace, and the
     * visible transcript. Scans at most `limit` most-recent sessions and caps
     * the text examined per session so a large history stays responsive.
     */
    async search(query: string, workspaceRoot?: string, limit = 200): Promise<LocalSessionMeta[]> {
        const needle = query.trim().toLowerCase();
        if (!needle) return [];
        const candidates = (await this.list(workspaceRoot)).slice(0, limit);
        const hits: LocalSessionMeta[] = [];
        for (const meta of candidates) {
            if (meta.title.toLowerCase().includes(needle)
                || meta.workspace.toLowerCase().includes(needle)) {
                hits.push(meta);
                continue;
            }
            const snapshot = await this.load(meta.id);
            if (snapshot && transcriptMatches(snapshot.uiHistory, needle)) hits.push(meta);
        }
        return hits;
    }

    /** Session to reopen for a workspace: the preferred id when it still
     *  exists, else the most recent, else null. */
    async findCurrent(workspaceRoot: string, preferredId?: string | null, allowForeignPreferred = false): Promise<LocalSessionMeta | null> {
        const all = await this.list(allowForeignPreferred ? undefined : workspaceRoot);
        if (preferredId) {
            const preferred = all.find(meta => meta.id === preferredId);
            if (preferred) return preferred;
        }
        return all.find(meta => meta.workspace === workspaceRoot) ?? null;
    }

    async create(workspaceRoot: string, engineId?: 'xratu' | 'opencode' | 'claude' | 'codex' | 'antigravity', beforePublish?: (id: string) => Promise<void>): Promise<LocalSessionMeta> {
        return this.enqueue(() => this._create(workspaceRoot, engineId, beforePublish));
    }

    private async _create(workspaceRoot: string, engineId?: 'xratu' | 'opencode' | 'claude' | 'codex' | 'antigravity', beforePublish?: (id: string) => Promise<void>): Promise<LocalSessionMeta> {
        const id = randomUUID();
        await beforePublish?.(id);
        const now = Date.now();
        const meta: LocalSessionMeta = { id, title: workspaceLabel(workspaceRoot), workspace: workspaceRoot, createdAt: now, updatedAt: now, engineId, messageCount: 0 };
        await this.writeMeta(meta, { model: null, summary: null, localHistory: [], uiHistory: [], engineSession: engineId ? { engineId, workspace: workspaceRoot } : undefined });
        return meta;
    }

    async load(id: string): Promise<(LocalSessionSnapshot & { sessionId: string; title: string | null; workspace: string; renamed: boolean }) | null> {
        try {
            const raw = await fs.readFile(path.join(this.sessionDir(id), 'snapshot.json'), 'utf8');
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
            if (parsed.connectionId != null && (typeof parsed.connectionId !== 'string' || !parsed.connectionId || parsed.connectionId.length > 4096)) return null;
            return {
                sessionId: id,
                title: parsed?.title ?? null,
                workspace: parsed?.workspace ?? 'default',
                renamed: !!parsed?.renamed,
                connectionId: parsed.connectionId ?? undefined,
                model: parsed?.model ?? null,
                engineSession: readEngineSession(parsed?.engineSession),
                researchConversationId: typeof parsed.researchConversationId === 'string' && /^[a-f0-9-]{36}$/i.test(parsed.researchConversationId) ? parsed.researchConversationId : undefined,
                childFamilyIds: Array.isArray(parsed.childFamilyIds) ? parsed.childFamilyIds.filter((id: unknown): id is string=>typeof id==='string' && /^[a-f0-9-]{36}$/i.test(id)) : undefined,
                summary: parsed?.summary ?? null,
                localHistory: parsed?.localHistory ?? [],
                replayUserTurns: typeof parsed?.replayUserTurns === 'number' && Number.isFinite(parsed.replayUserTurns)
                    ? parsed.replayUserTurns
                    : null,
                uiHistory: parsed?.uiHistory ?? [],
                pendingTurn: parsed?.pendingTurn ?? null,
                // Clamp: a malformed/negative/overflowing value must not
                // violate the ledger invariant (spend is finite and >= 0).
                totalCostUsd: Number.isFinite(parsed?.totalCostUsd) && parsed.totalCostUsd > 0
                    ? parsed.totalCostUsd
                    : 0,
                totalCostIrt: Number.isFinite(parsed?.totalCostIrt) && parsed.totalCostIrt > 0
                    ? parsed.totalCostIrt
                    : 0,
                totalInputTokens: Number.isFinite(parsed?.totalInputTokens) && parsed.totalInputTokens > 0
                    ? parsed.totalInputTokens
                    : 0,
                totalOutputTokens: Number.isFinite(parsed?.totalOutputTokens) && parsed.totalOutputTokens > 0
                    ? parsed.totalOutputTokens
                    : 0,
                totalCachedTokens: Number.isFinite(parsed?.totalCachedTokens) && parsed.totalCachedTokens > 0
                    ? parsed.totalCachedTokens
                    : 0,
                usageByHost: normalizeUsageByHost(parsed?.usageByHost),
            };
        } catch {
            return null;
        }
    }

    private async writeMeta(meta: LocalSessionMeta, snapshot: LocalSessionSnapshot, contentCap: number = MAX_STORED_CONTENT): Promise<void> {
        const dir = this.sessionDir(meta.id);
        await fs.mkdir(dir, { recursive: true });
        const payload = { ...meta, ...sanitizeSnapshot(snapshot, contentCap) };
        const temp = path.join(dir, 'snapshot.json.tmp');
        await fs.writeFile(temp, JSON.stringify(payload), 'utf8');
        await renameWithRetry(temp, path.join(dir, 'snapshot.json'));
        const index = await this.readIndex();
        index[meta.id] = meta;
        // snapshot.json is the durable ownership boundary. The picker index
        // is derived data; failure after the snapshot rename must not reject
        // an already-owned send or make a rewind roll back only its files.
        try { await this.writeIndex(index); }
        catch (error) { console.error('xratu: session saved; picker index update failed (reconciled on startup):', error); }
    }

    /** Persist the transcript snapshot. The title tracks the first user
     *  message (server-matching rule) until the user explicitly renames the
     *  session - `_create` only seeds the workspace label, so without the
     *  re-derivation every session would keep that placeholder forever. */
    async save(
        id: string,
        snapshot: LocalSessionSnapshot,
        renamedTitle?: string,
        contentCap?: number,
        options?: { expectedUpdatedAt?: number },
    ): Promise<{ meta: LocalSessionMeta } | null> {
        return this.enqueue(() => this._save(id, snapshot, renamedTitle, contentCap, options));
    }

    private async _save(
        id: string,
        snapshot: LocalSessionSnapshot,
        renamedTitle?: string,
        contentCap?: number,
        options?: { expectedUpdatedAt?: number },
    ): Promise<{ meta: LocalSessionMeta } | null> {
        const index = await this.readIndex();
        const existing = index[id];
        if (options?.expectedUpdatedAt !== undefined) {
            if (!existing || existing.updatedAt !== options.expectedUpdatedAt) {
                return null;
            }
        }
        const title = renamedTitle ?? (existing?.renamed
            ? existing.title
            : deriveTitle(firstUserText(snapshot.uiHistory), snapshot.workspace ?? existing?.workspace ?? 'default'));
        const now = Date.now();
        const updatedAt = existing && now <= existing.updatedAt ? existing.updatedAt + 1 : now;
        const meta: LocalSessionMeta = {
            id,
            title,
            workspace: snapshot.workspace ?? existing?.workspace ?? 'default',
            createdAt: existing?.createdAt ?? now,
            updatedAt,
            engineId: snapshot.engineSession?.engineId ?? 'xratu',
            model: snapshot.model ?? null,
            ...transcriptMetadata(snapshot.uiHistory),
            ...(existing?.renamed ? { renamed: true } : {}),
        };
        await this.writeMeta(meta, snapshot, contentCap);
        return { meta };
    }

    async rename(id: string, title: string): Promise<boolean> {
        return this.enqueue(() => this._rename(id, title));
    }

    private async _rename(id: string, title: string): Promise<boolean> {
        const index = await this.readIndex();
        const existing = index[id];
        if (!existing) return false;
        const meta = { ...existing, title: title.trim() || existing.title, updatedAt: Date.now(), renamed: true };
        index[id] = meta;
        await this.writeIndex(index);
        // Keep the directory copy consistent for reconcile().
        try {
            const dir = this.sessionDir(id);
            const raw = await fs.readFile(path.join(dir, 'snapshot.json'), 'utf8');
            const parsed = JSON.parse(raw);
            parsed.title = meta.title;
            parsed.updatedAt = meta.updatedAt;
            parsed.renamed = true;
            const temp = path.join(dir, 'snapshot.json.tmp');
            await fs.writeFile(temp, JSON.stringify(parsed), 'utf8');
            await renameWithRetry(temp, path.join(dir, 'snapshot.json'));
        } catch (error) {
            // Reconciliation treats the snapshot as authoritative. A rename
            // cannot be acknowledged if only the derived picker changed.
            index[id] = existing;
            try { await this.writeIndex(index); }
            catch (rollbackError) { console.error('xratu: rename index rollback failed:', rollbackError); }
            throw error;
        }
        return true;
    }

    async delete(id: string): Promise<boolean> {
        return this.enqueue(() => this._delete(id));
    }

    async clearChildFamilies(): Promise<number> {
        const directory=path.join(this.storageRoot,'children');
        let files: string[];
        try{files=await fs.readdir(directory);}
        catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return 0;throw error;}
        const families = new Set<string>();
        for (const name of files) {
            const match = /^([a-f0-9-]{36}\.json)(?:\.[a-f0-9-]{36}\.tmp)?$/i.exec(name);
            if (match) families.add(match[1]);
        }
        let failed=0;
        for(const file of families){
            try{await removeChildFamily(path.join(directory,file));}catch{failed++;}
        }
        return failed;
    }

    private async readDeletionFamilies(id: string): Promise<Set<string>> {
        const file = path.join(this.sessionDir(id), 'snapshot.json');
        let raw: string;
        try {
            raw = await fs.readFile(file, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
            throw error;
        }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Invalid session snapshot');
        }
        const families = new Set<string>();
        const uuid = /^[a-f0-9-]{36}$/i;
        if (typeof parsed.researchConversationId === 'string' && uuid.test(parsed.researchConversationId)) {
            families.add(parsed.researchConversationId);
        }
        if (Array.isArray(parsed.childFamilyIds)) {
            for (const entry of parsed.childFamilyIds) {
                if (typeof entry === 'string' && uuid.test(entry)) families.add(entry);
            }
        }
        return families;
    }

    private async _delete(id: string): Promise<boolean> {
        try {
            const families = await this.readDeletionFamilies(id);
            const childFiles = [...families].map((family) => path.join(this.storageRoot, 'children', `${family}.json`));
            await removeParentAndChildFamilies(childFiles, () => fs.rm(this.sessionDir(id), { recursive: true, force: true }));
        } catch {
            // A real removal failure (e.g. EBUSY on Windows with an open
            // handle) or an active child family lease - keep the index entry
            // and all children intact so a later attempt can retry cleanly.
            return false;
        }
        const index = await this.readIndex();
        if (index[id]) {
            delete index[id];
            try {
                await this.writeIndex(index);
            } catch {
                /* reconcile heals the stale entry on next startup */
            }
        }
        return true;
    }
}
