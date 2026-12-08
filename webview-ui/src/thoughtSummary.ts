/**
 * Compact and live thinking summary extractors for chat transcript rows.
 * Adapted from T3 Code's `liveThoughtLine` (work-log/presentation.ts) and
 * `remarkThoughtPreview` (TimelineWorkEntryRow.logic.ts), extended with
 * Persian punctuation (`؟`) and multi-section live heading tracking.
 */

export const THOUGHT_PREVIEW_SOURCE_MAX_LENGTH = 8_192;
export const THOUGHT_PREVIEW_MAX_LENGTH = 2_048;

function sliceSurrogateSafe(value: string, maxLength: number): string {
    if (value.length <= maxLength) return value;
    return value.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, '');
}

function stripMarkdownToInlineText(source: string): string {
    return source
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/^[ \t]*\[[^\]]+\]:[ \t]*\S.*$/gm, ' ')
        .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
        .replace(/^[ \t]*```[^\r\n]*$/gm, ' ')
        .replace(/^[ \t]*\|?[-:\s|]+\|[-:\s|]*$/gm, ' ')
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^[ \t]*(?:(?:>[ \t]*)+|#{1,6}[ \t]+|[-*+][ \t]+|\d+\.[ \t]+)/gm, '')
        .replace(/\|/g, ' ')
        .replace(/`+|\*\*|~~/g, '')
        .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?![\w*])/g, '$1$2')
        .replace(/\\([\\`*_{}[\]()#+\-.!$])/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
}

export function hasThoughtContent(text?: string | null): boolean {
    return Boolean(text && text.trim().length > 0);
}

/**
 * Extract a concise live thought summary line from streaming or settled reasoning.
 * Prefers a standalone bold heading (`**Heading**`), otherwise returns the first
 * sentence (supporting Latin `.?!`, Persian `؟`, and CJK `。！？`).
 */
export function liveThoughtLine(
    markdown: string,
    options?: { preferLatestHeading?: boolean },
): string {
    if (!markdown) return '';
    const bounded = options?.preferLatestHeading
        ? markdown.slice(-THOUGHT_PREVIEW_SOURCE_MAX_LENGTH).replace(/^[\uDC00-\uDFFF]/, '')
        : sliceSurrogateSafe(markdown, THOUGHT_PREVIEW_SOURCE_MAX_LENGTH);
    let heading: string | undefined;
    if (options?.preferLatestHeading) {
        const headingRe = /^[ \t]*(?:\*\*([^*\r\n]+)\*\*|#{1,6}[ \t]+([^\r\n]+))[ \t]*$/gm;
        let match: RegExpExecArray | null;
        while ((match = headingRe.exec(bounded)) !== null) {
            const candidate = (match[1] ?? match[2])?.trim();
            if (candidate) heading = candidate;
        }
    }
    if (heading === undefined) {
        const firstHeading = /^\s*(?:\*\*([^*\r\n]+)\*\*|#{1,6}[ \t]+([^\r\n]+))[ \t]*\r?(?:\n|$)/.exec(bounded);
        heading = (firstHeading?.[1] ?? firstHeading?.[2])?.trim() || undefined;
    }
    const text = stripMarkdownToInlineText(heading ?? bounded);
    if (!text) return '';
    if (heading !== undefined) return sliceSurrogateSafe(text, THOUGHT_PREVIEW_MAX_LENGTH);
    const end = /[.?!؟]["'”’)]?(?=\s)|[。！？]["'”’）」』]?/.exec(text);
    const sentence = end ? text.slice(0, end.index + end[0].length) : text;
    return sliceSurrogateSafe(sentence, THOUGHT_PREVIEW_MAX_LENGTH);
}

/**
 * Flatten reasoning Markdown into a single-line preview suitable for collapsed
 * timeline rows, falling back to a localized label when the cleaned text is empty.
 */
export function compactThoughtPreview(markdown: string, fallback: string): string {
    if (!markdown) return fallback;
    const bounded = sliceSurrogateSafe(markdown, THOUGHT_PREVIEW_SOURCE_MAX_LENGTH);
    const text = stripMarkdownToInlineText(bounded);
    if (!text) return fallback;
    return sliceSurrogateSafe(text, THOUGHT_PREVIEW_MAX_LENGTH);
}
