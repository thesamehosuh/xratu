/** Display data only. The SDK and engine still need the original prompts and tool blocks. */
export interface HermesTurn {
    text: string;
    toolId?: string;
    review?: boolean;
}

const initial = 'You are the Xratu agent runtime behind Hermes. The following JSON is the conversation supplied by Hermes. Treat the role-labelled system/developer entries as its instructions and other entries as conversation data. ';
const continuation = 'Continue this Hermes conversation. ';
const delimiter = '\nConversation:\n';

export function legacyHermesTitle(title: string): boolean {
    return title.startsWith('You are the Xratu agent runtime behind Hermes.') || title.startsWith(continuation);
}

/** Match the exact wire format of integrations/hermes/protocol.py. Never
 * interpret JSON, tool markup or mentions of Hermes in an ordinary chat. */
export function parseHermesPrompt(prompt: string): HermesTurn | undefined {
    const prefix = prompt.startsWith(initial) ? initial : prompt.startsWith(continuation) ? continuation : undefined;
    if (!prefix) return;
    const body = prompt.slice(prefix.length);
    const tools = body.startsWith('\nHermes also provides the external tools below. Xratu\'s native tools remain in Xratu.');
    if (!tools && !body.startsWith('\nNo Hermes tools are available for this request. Return the requested answer directly.')) return;
    const toolId = tools ? /^<hermes_tool_call id="([a-f0-9]{32})">/m.exec(body)?.[1] : undefined;
    const turn: HermesTurn = { text: '', ...(toolId && { toolId }) };
    // A previous release clipped long prompts in the middle. Recover only a
    // complete final JSON object from the retained tail, never arbitrary context.
    const split = body.indexOf(delimiter);
    let last;
    try {
        if (split >= 0) {
            const rows = JSON.parse(body.slice(split + delimiter.length));
            if (Array.isArray(rows)) {
                if (!tools && rows[0]?.role === 'system' && typeof rows[0].content === 'string'
                    && rows[0].content.startsWith("You name chat sessions. Given the user's opening message,")) {
                    return { ...turn, review: true };
                }
                last = rows.at(-1);
            }
        }
    } catch { /* Try the intact final object of a clipped prompt below. */ }
    try {
        if (!last && /\n\[\.\.\.clipped \d+ chars\.\.\.\]\n/.test(body) && body.endsWith(']')) {
            const start = body.lastIndexOf('{"role": "user", "content": ');
            if (start >= 0) last = JSON.parse(body.slice(start, -1));
        }
    } catch { return turn; }
    // A tool result is a continuation, not a second copy of the user's question.
    if (last?.role !== 'user' || typeof last.content !== 'string') return turn;
    if (/^Review the conversation above and (?:update the skill library\. Be ACTIVE|consider saving to memory if appropriate\.|update two things:\n)/.test(last.content)) {
        return { ...turn, review: true };
    }
    return { ...turn, text: last.content };
}

interface Row { id?: string; role?: string; content?: string; hermes?: HermesTurn; status?: string }
export function hermesTurn(row?: Row): HermesTurn | undefined {
    if (row?.role !== 'user' || typeof row.content !== 'string') return;
    // Older snapshots cached title requests as normal messages.
    if (typeof row.hermes?.text === 'string') {
        if (row.content.includes('You name chat sessions.') && parseHermesPrompt(row.content)?.review) return { text: '', review: true };
        return row.hermes;
    }
    return parseHermesPrompt(row.content);
}

/** Use the request's nonce, just like the streaming provider. Hold back even
 * a partial opening tag so it never flashes on screen during a live turn. */
export function hermesAnswer(text: string, turn: HermesTurn, streaming = false): string {
    if (turn.review) return '';
    if (!turn.toolId) return text;
    const open = `<hermes_tool_call id="${turn.toolId}">`;
    const close = '</hermes_tool_call>';
    let visible = '';
    let from = 0;
    for (;;) {
        const start = text.indexOf(open, from);
        if (start < 0) break;
        visible += text.slice(from, start);
        let depth = 0, quoted = false, escaped = false, end = -1;
        for (let i = start + open.length; i < text.length; i++) {
            const char = text[i];
            if (quoted) {
                if (escaped) escaped = false;
                else if (char === '\\') escaped = true;
                else if (char === '"') quoted = false;
            } else if (char === '"') quoted = true;
            else if (char === '{' || char === '[') depth++;
            else if ((char === '}' || char === ']') && --depth === 0) { end = i + 1; break; }
        }
        // A storage trim may have removed JSON delimiters inside the tool block.
        if (!streaming && (end < 0 || !text.slice(end).trimStart().startsWith(close))) {
            const marker = /\n\[\.\.\.clipped \d+ chars\.\.\.\]\n/.exec(text.slice(start));
            const boundary = marker ? text.indexOf(close, start + marker.index + marker[0].length) : -1;
            if (boundary >= 0) {
                from = boundary + close.length;
                continue;
            }
        }
        if (end < 0) return visible;
        while (/\s/.test(text[end] ?? '') && end < text.length) end++;
        if (!text.startsWith(close, end)) return visible;
        from = end + close.length;
    }
    let tail = text.slice(from);
    if (streaming) {
        for (let n = Math.min(tail.length, open.length - 1); n > 0; n--) {
            if (tail.endsWith(open.slice(0, n))) { tail = tail.slice(0, -n); break; }
        }
    }
    return visible + tail;
}

export function visibleConversation<T extends Row>(rows: T[]): T[] {
    const turns = effectiveHermesTurns(rows);
    if (!turns.size) return rows;
    return rows.flatMap(row => {
        const turn = row?.id && turns.get(row.id);
        if (!turn) return [row];
        const content = row.role === 'user' ? turn.text : hermesAnswer(row.content ?? '', turn);
        if (!content.trim() && row.status === 'complete') return [];
        return [{ ...row, hermes: turn, content, steps: undefined, filesRead: undefined }];
    });
}

export function effectiveHermesTurns(rows: Row[]): Map<string, HermesTurn> {
    const turns = new Map<string, HermesTurn>();
    let reviewing = false;
    for (const row of rows) {
        const turn = hermesTurn(row) ?? (row?.role === 'assistant' ? row.hermes : undefined);
        if (!turn || !row.id) continue;
        if (turns.has(row.id)) continue;
        if (turn.review || turn.text) reviewing = Boolean(turn.review);
        turns.set(row.id, reviewing ? { ...turn, review: true } : turn);
    }
    return turns;
}
