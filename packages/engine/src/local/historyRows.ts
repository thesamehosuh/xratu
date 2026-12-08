import { boundedStructuredContent } from '../mcpToolContent';
import { readResearchEvidence } from '../web/types';
/**
 * Model-ledger row mapping - the SINGLE place a committed agent event becomes
 * a persisted history row, and a row becomes the message the next request
 * replays.
 *
 * Dependency-free on purpose (type-only imports, no `vscode`), so the host and
 * the `test:prompt-cache-rate` suite exercise the SAME code. A test that
 * reimplements this mapping cannot catch a regression in it.
 *
 * PROMPT CACHING: providers match the longest byte-identical PREFIX of the
 * request. The in-run loop sends provider-native carriers (`providerBlocks`,
 * `reasoningContent`) and internal flags (`isError`); if the replayed row drops
 * them - or emits the same keys in a different ORDER - the bytes differ and
 * prefix caching misses from that message onward. So this module:
 *   - carries the carriers through verbatim, and
 *   - emits message keys in the SAME order the in-run loop produces them
 *     (chat tool rows: role, tool_call_id, content, isError).
 */
import { base64ByteLength, type LocalAgentEvent, type LocalAgentMessage } from './localAgent';
import type { LocalSessionHistoryMessage } from './localSessionStore';
import { IN_MEMORY_CONTENT_CAP, clipHistoryContent, clipToolCallArguments } from './historyBounds';

/**
 * What a persisted tool row remembers about an image it no longer carries:
 * METADATA ONLY. The base64 payload is never written - a session file is
 * rewritten on every turn, and a long session's screenshots would make it
 * hundreds of MB. `toolResultReplayText` turns this into the note the model
 * reads on the next request.
 */
export interface ToolImageMeta {
    mimeType: string;
    /** Decoded byte size of the original image. */
    bytes: number;
    caption?: string;
}

/**
 * The persisted transcript event for one model-ledger event (the shape the host
 * pushes to `outcome.events`). Only `assistantMessage`/`toolResult` produce
 * rows; display-only events return null.
 *
 * It lives here, next to `historyRowFromEvent`, so the host and the cache-rate
 * suite run the SAME pipeline: raw agent event -> persisted event -> history
 * row -> replayed message. Capture uses the run's window-relative cap too:
 * clipping at a smaller floor here would irreversibly lose content before
 * `_pushLocalHistory` can apply its more generous large-window bound.
 */
export function persistedEventFromAgentEvent(event: LocalAgentEvent, cap = IN_MEMORY_CONTENT_CAP): any | null {
    if (event.type === 'assistantMessage') {
        const providerBlocks = event.toolCalls.length === 0 && Array.isArray(event.providerBlocks)
            ? event.providerBlocks.filter((raw) => {
                if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
                const block = raw as Record<string, unknown>;
                const type = typeof block.type === 'string' ? block.type : '';
                if (type === 'tool_use' || type === 'function_call') return false;
                if ('functionCall' in block && block.functionCall != null) return false;
                return true;
            })
            : event.providerBlocks;
        return {
            type: 'assistant_message',
            content: clipHistoryContent(event.text, cap),
            tool_calls: event.toolCalls.map((call) => ({
                id: call.id,
                type: 'function',
                // OpenAI wire shape: `arguments` (string). Storing any other key
                // here corrupts the REPLAYED history - strict local servers
                // (LM Studio) 400 on the NEXT request. Bounded as valid JSON: a
                // large edit patch must not sit in the per-turn array at full
                // size.
                function: { name: call.name, arguments: clipToolCallArguments(call.argumentsJson, cap) },
            })),
            // Provider-native replay carriers: persisted into the MODEL ledger
            // so the next request replays the bytes the provider cached.
            // `trimDisplayEvent` strips them before they reach the UI.
            ...(providerBlocks?.length ? { providerBlocks } : {}),
            ...(event.reasoningContent ? { reasoningContent: event.reasoningContent } : {}),
            ...(event.contextNote ? { contextNote: event.contextNote } : {}),
        };
    }
    if (event.type === 'compactionCheckpoint') return {
        type: 'compaction_checkpoint',
        content: event.value,
        compactedToolCalls: event.compactedToolCalls,
        ...(event.keptToolCalls?.length ? { compactedKeptToolCalls: event.keptToolCalls } : {}),
        ...(typeof event.steerCount === 'number' ? { compactedSteerCount: event.steerCount } : {}),
    };
    if (event.type === 'toolResult') {
        return {
            type: 'tool_result',
            ...(event.research ? { research: readResearchEvidence(event.research) } : {}),
            ...(event.structuredContent ? { structuredContent: boundedStructuredContent(event.structuredContent) } : {}),
            id: event.id,
            tool: event.tool,
            // Bound the retained copy: a single terminal/expansion result can
            // be 100k+ chars and this array is held for the whole turn. The live
            // webview postMessage stays full so the render is unchanged.
            output: clipHistoryContent(event.output, cap),
            // Replayed to the provider (Messages maps it to `is_error`);
            // keeping the exact flag makes the replayed tool row byte-identical
            // to the one the provider cached.
            ...(event.isError != null ? { isError: event.isError } : {}),
            // Images persist as METADATA ONLY (never base64 - the session file
            // is rewritten every turn). `historyRowFromEvent` substitutes the
            // text note a replay needs from this.
            ...(Array.isArray(event.images) && event.images.length
                ? { images: event.images.map(toolImageMeta) }
                : {}),
        };
    }
    return null;
}

/**
 * The text a REPLAYED tool row carries when its images are gone. Only the
 * metadata survived persistence, so this is the model's only signal that the
 * picture it saw earlier is no longer attached.
 */
export function toolResultReplayText(output: string, images: unknown): string {
    if (!Array.isArray(images) || images.length === 0) return output;
    const sizes = images
        .map((i: any) => (typeof i?.bytes === 'number' && i.bytes > 0
            ? `${(i.bytes / 1024).toFixed(0)} KB`
            : null))
        .filter(Boolean);
    const detail = sizes.length ? ` (${sizes.join(', ')})` : '';
    const note = `[${images.length} image(s) from this tool result are not retained in session history${detail} - re-run the tool if you need to see them again]`;
    return output ? `${output}\n${note}` : note;
}

/** Size/mime summary of a tool image, safe to write to disk. */
function toolImageMeta(image: any): ToolImageMeta {
    const dataBase64 = typeof image?.dataBase64 === 'string' ? image.dataBase64 : '';
    return {
        mimeType: typeof image?.mimeType === 'string' ? image.mimeType : '',
        bytes: base64ByteLength(dataBase64),
        ...(typeof image?.caption === 'string' && image.caption ? { caption: image.caption } : {}),
    };
}

/**
 * The row for one committed agent event, or null for display-only events.
 * `providerBlocks`/`reasoningContent` are persisted so the NEXT request
 * replays the bytes the provider cached; `isError` so the Messages transport
 * can map the same `is_error` on replay.
 */
export function historyRowFromEvent(event: any): LocalSessionHistoryMessage | null {
    if (!event || typeof event !== 'object') return null;
    if (event.type === 'compaction_checkpoint') return {
        role: 'assistant',
        content: event.content,
        compactedToolCalls: event.compactedToolCalls,
        ...(Array.isArray(event.compactedKeptToolCalls) && event.compactedKeptToolCalls.length ? { compactedKeptToolCalls: event.compactedKeptToolCalls } : {}),
        ...(typeof event.compactedSteerCount === 'number' ? { compactedSteerCount: event.compactedSteerCount } : {}),
    };
    if (event.type === 'assistant_message') {
        return {
            role: 'assistant',
            content: event.content || '',
            ...(event.tool_calls?.length ? { tool_calls: event.tool_calls } : {}),
            ...(event.providerBlocks ? { providerBlocks: event.providerBlocks } : {}),
            ...(event.reasoningContent ? { reasoningContent: event.reasoningContent } : {}),
            ...(event.contextNote ? { contextNote: event.contextNote } : {}),
        };
    }
    if (event.type === 'tool_result') {
        return {
            role: 'tool',
            tool_call_id: event.id,
            // A replayed tool row has no images (only metadata was persisted),
            // so the text must SAY so. Replaying the bare text would leave the
            // model reading a screenshot description with no picture attached,
            // which reads as a broken tool rather than a restored session.
            content: toolResultReplayText(event.output, event.images),
            ...(event.isError != null ? { isError: event.isError } : {}),
        };
    }
    if (event.type === 'steer_system' && typeof event.text === 'string') return { role: 'user', content: event.text, backgroundNotice: true };
    if (event.type === 'steer_user') {
        return { role: 'user', content: event.text };
    }
    return null;
}

/**
 * Convert persisted model-ledger rows into the messages the next request
 * replays. Normalizes for strict OpenAI-compatible servers (assistant content
 * must be a STRING; `tool_calls` must carry `function.arguments`) and repairs
 * turns persisted by older builds that stored `argumentsJson` or dropped
 * content. Key order matches the in-run loop's `messages.push` calls.
 *
 * ORPHAN `tool` rows are dropped. A provider requires every `tool` message to
 * answer a `tool_calls` entry in a PRECEDING assistant message, and rejects the
 * whole request otherwise. A row can lose its owner: the crash snapshot keeps
 * only the last `PENDING_TURN_EVENT_LIMIT` pending-turn events, and that cut
 * can land between an `assistant_message` (which carries the tool_calls) and its
 * `tool_result`. The result is replayed as a `tool` row with nothing above it,
 * and every later message in the session then fails with an opaque
 * `invalid_request_error` - the session is unrecoverable without discarding it.
 * Filtering here rather than only at persist time is deliberate: it also
 * REPAIRS snapshots already on disk, which no re-save would otherwise fix.
 *
 * Missing answers are closed with an explicit unknown-completion result.
 * This also repairs interrupted child runs and legacy snapshots whose commit
 * path did not record a result; it never re-executes the action.
 */
export function buildReplayHistory(rows: readonly LocalSessionHistoryMessage[]): LocalAgentMessage[] {
    const out: LocalAgentMessage[] = [];
    // Only the current unanswered batch owns tool results. IDs from older
    // batches must not make duplicate or displaced results look valid.
    const declared = new Set<string>();
    const closeInterruptedBatch = () => {
        for (const id of declared) out.push({ role: 'tool', tool_call_id: id,
            content: '[No result was recorded before interruption. Completion is unknown; verify the current state before retrying this action.]', isError: true });
        declared.clear();
    };
    for (const row of rows) {
        if (row.role === 'assistant' && Array.isArray(row.compactedToolCalls)) {
            closeInterruptedBatch();
            const ids = new Set(row.compactedToolCalls);
            const keptCallIds = Array.isArray(row.compactedKeptToolCalls) && row.compactedKeptToolCalls.length
                ? new Set(row.compactedKeptToolCalls)
                : null;
            let recentStart = out.length;
            if (keptCallIds) {
                for (let i = out.length - 1; i >= 0; i--) {
                    const msg = out[i];
                    if (msg.role === 'assistant' && msg.tool_calls?.some(call => keptCallIds.has(call.id))) {
                        recentStart = i;
                        break;
                    }
                }
            } else {
                // Legacy checkpoint without keptCallIds: locate the kept newest tool round
                // within this turn (stopping at the turn's user boundary).
                for (let i = out.length - 1; i >= 0; i--) {
                    const msg = out[i];
                    if (msg.role === 'user') break;
                    if (msg.role === 'assistant' && msg.tool_calls?.length && !msg.tool_calls.some(call => ids.has(call.id))) {
                        recentStart = i;
                        break;
                    }
                }
            }
            let steersToSkip = typeof row.compactedSteerCount === 'number' && row.compactedSteerCount >= 0
                ? row.compactedSteerCount
                : 0;
            let turnBodyStart = 0;
            for (let i = recentStart - 1; i >= 0; i--) {
                if (out[i].role === 'user') {
                    if (steersToSkip > 0) {
                        steersToSkip--;
                        continue;
                    }
                    turnBodyStart = i + 1;
                    break;
                }
            }
            const olderSlice = out.slice(turnBodyStart, recentStart);
            const recentSlice = out.slice(recentStart);
            const checkpointMsg: LocalAgentMessage = {
                role: 'assistant',
                content: row.content ?? '',
                compactedToolCalls: row.compactedToolCalls,
                ...(row.compactedKeptToolCalls ? { compactedKeptToolCalls: row.compactedKeptToolCalls } : {}),
                ...(row.compactedSteerCount != null ? { compactedSteerCount: row.compactedSteerCount } : {}),
            };
            const hasCompactedTarget = olderSlice.some(msg =>
                (msg.role === 'tool' && ids.has(msg.tool_call_id ?? ''))
                || (msg.role === 'assistant' && (msg.tool_calls?.some(call => ids.has(call.id)) || msg.compactedToolCalls?.some(id => ids.has(id)))));
            if (hasCompactedTarget) {
                const keptSteers = olderSlice.filter(msg => msg.role === 'user');
                out.splice(turnBodyStart, out.length - turnBodyStart, ...keptSteers, checkpointMsg, ...recentSlice);
            } else {
                out.push(checkpointMsg);
            }
            continue;
        }
        if (row.role === 'tool') {
            if (row.tool_call_id == null || !declared.has(row.tool_call_id)) continue;
            out.push({
                role: 'tool',
                tool_call_id: row.tool_call_id,
                content: row.content ?? '',
                ...(row.isError != null ? { isError: row.isError } : {}),
            });
            declared.delete(row.tool_call_id);
            continue;
        }
        closeInterruptedBatch();
        const toolCalls = (row.role === 'assistant' ? row.tool_calls : undefined)?.map((tc) => ({
            id: tc.id,
            type: 'function' as const,
            function: {
                name: tc.function?.name,
                arguments: typeof tc.function?.arguments === 'string'
                    ? tc.function.arguments
                    : JSON.stringify(tc.function?.arguments ?? tc.function?.argumentsJson ?? {}),
            },
        }));
        for (const tc of toolCalls ?? []) {
            if (tc.id != null) declared.add(tc.id);
        }
        out.push({
            role: row.role as LocalAgentMessage['role'],
            content: row.content ?? '',
            ...(row.backgroundNotice === true ? { backgroundNotice: true } : {}),
            ...(toolCalls ? { tool_calls: toolCalls } : {}),
            ...(row.isError != null ? { isError: row.isError } : {}),
            ...(row.providerBlocks ? { providerBlocks: row.providerBlocks } : {}),
            ...(row.reasoningContent ? { reasoningContent: row.reasoningContent } : {}),
            ...(row.compactedToolCalls ? { compactedToolCalls: row.compactedToolCalls } : {}),
            ...(row.role === 'assistant' && typeof row.contextNote === 'string' && row.contextNote ? { contextNote: row.contextNote } : {}),
        });
    }
    closeInterruptedBatch();
    return out;
}
