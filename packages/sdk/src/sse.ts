import type { XratuServiceEvent } from './types.js';
import { XratuApiError } from './types.js';

export interface EventStreamOptions {
    readonly origin: string;
    readonly headers: Record<string, string>;
    readonly afterSeq?: number;
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: typeof fetch;
}

export async function* openXratuEventStream(
    options: EventStreamOptions,
): AsyncGenerator<XratuServiceEvent, void, void> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const url = new URL(`${options.origin}/v1/events`);
    if (options.afterSeq !== undefined) url.searchParams.set('afterSeq', String(options.afterSeq));
    if (options.projectId) url.searchParams.set('projectId', options.projectId);
    if (options.sessionId) url.searchParams.set('sessionId', options.sessionId);

    const response = await fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
            Accept: 'text/event-stream',
            ...options.headers,
        },
        signal: options.signal,
    });

    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new XratuApiError(
            `Xratu event stream failed with HTTP ${response.status}${text ? `: ${text}` : ''}`,
            'event_stream_failed',
            response.status,
        );
    }

    if (!response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            // Normalize CRLF to LF so both \n\n and \r\n\r\n SSE delimiters parse cleanly.
            buffer += decoder.decode(value, { stream: true });
            // Normalize after concatenation: a CRLF can straddle network chunks.
            buffer = buffer.replace(/\r\n/g, '\n');

            while (true) {
                const boundary = buffer.indexOf('\n\n');
                if (boundary === -1) break;
                const rawBlock = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);

                const dataLines: string[] = [];
                for (const line of rawBlock.split('\n')) {
                    if (line.startsWith(':')) continue;
                    if (line.startsWith('data:')) {
                        dataLines.push(line.slice(5).trimStart());
                    }
                }
                if (dataLines.length === 0) continue;
                try {
                    const parsed = JSON.parse(dataLines.join('\n')) as XratuServiceEvent;
                    // The server's gap control frame has no seq. Surface it instead of
                    // silently skipping lost events; currentSeq is its recovery cursor.
                    if (parsed?.type === 'gap' && typeof parsed.currentSeq === 'number') {
                        yield { ...parsed, seq: parsed.currentSeq };
                        continue;
                    }
                    if (parsed && typeof parsed.type === 'string' && typeof parsed.seq === 'number') {
                        yield parsed;
                    }
                } catch {
                    // Ignore malformed SSE event chunks.
                }
            }
        }
    } finally {
        try {
            await reader.cancel();
        } catch {
            // ignore
        }
    }
}
