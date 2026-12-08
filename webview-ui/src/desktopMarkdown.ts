import MarkdownIt from 'markdown-it';
import type { Locale } from '../../desktop/shared/contracts';
import { _sanitizeHtml, escapeHtml } from '../../src/sanitizeHtml';
import {
    fileLinkBasename,
    formatFilePositionBadge,
    parseExternalHttpUrl,
    parseMarkdownFileLink,
} from './transcriptLinks';

function looksLikeFilePath(value: string): boolean {
    const v = value.trim();
    if (!v || /\s/.test(v)) return false;
    return (
        /^(?:\.?\.?[\\/]|~[\\/]|[A-Za-z]:[\\/])/.test(v) ||
        /^(?:src|app|lib|tests?|components|extension|webview-ui|desktop|packages)[\\/]/i.test(v) ||
        /\.(?:ts|tsx|js|jsx|py|rs|go|java|c|cc|cpp|h|hpp|json|md|css|scss|html|xml|yaml|yml|toml|sh|bash)(?::\d+(?::\d+)?)?$/i.test(v)
    );
}

function looksLikeSymbol(value: string): boolean {
    const v = value.trim();
    return /^(?:[A-Za-z_$][\w$]*\.)+[A-Za-z_$][\w$]*(?:\(\))?$/.test(v);
}

function languageLabel(lang: string): string {
    const normalized = lang.trim().split(/\s+/)[0].toLowerCase();
    if (!normalized) return 'code';
    const aliases: Record<string, string> = {
        js: 'javascript',
        jsx: 'jsx',
        ts: 'typescript',
        tsx: 'tsx',
        py: 'python',
        sh: 'bash',
        shell: 'bash',
        zsh: 'bash',
        yml: 'yaml',
        md: 'markdown',
        rs: 'rust',
        cs: 'csharp',
        'c++': 'cpp',
        htm: 'html',
        dockerfile: 'dockerfile',
    };
    return aliases[normalized] ?? normalized;
}

const EXTERNAL_ICON_SVG =
    '<svg class="xratu-link-icon" xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>';

const FILE_ICON_SVG =
    '<svg class="xratu-link-icon" xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>';

const ALERT_META: Record<string, { label: Record<Locale, string>; cls: string }> = {
    NOTE: { label: { en: 'Note', fa: 'نکته' }, cls: 'is-note' },
    TIP: { label: { en: 'Tip', fa: 'پیشنهاد' }, cls: 'is-tip' },
    IMPORTANT: { label: { en: 'Important', fa: 'مهم' }, cls: 'is-important' },
    WARNING: { label: { en: 'Warning', fa: 'هشدار' }, cls: 'is-warning' },
    CAUTION: { label: { en: 'Caution', fa: 'احتیاط' }, cls: 'is-caution' },
};

// T3 Code-inspired markdown pipeline: clickable external links with host/globe badge,
// workspace file pills that open in the right panel, GitHub callout alerts, and
// HTML code fences marked for sandboxed live preview inside RenderedMarkdown.
const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true });

markdown.renderer.rules.fence = markdown.renderer.rules.code_block = (tokens, index, _options, env: { copyLabel: string }) => {
    const token = tokens[index];
    const lang = languageLabel(token.info);
    const label = escapeHtml(lang);
    const copy = escapeHtml(env.copyLabel);
    const htmlClass = lang === 'html' ? ' is-html-render' : '';
    return `<div class="code-block${htmlClass}"><div class="code-header">` +
        `<span class="code-title">${label}</span><button type="button" class="code-copy" aria-label="${copy}" title="${copy}">${copy}</button>` +
        `</div><div class="code-surface"><pre><code>${escapeHtml(token.content)}</code></pre></div></div>`;
};

markdown.renderer.rules.code_inline = (tokens, index) => {
    const value = tokens[index].content;
    const modifier = looksLikeFilePath(value) ? ' xratu-path' : looksLikeSymbol(value) ? ' xratu-symbol' : '';
    return `<code class="xratu-inline-code${modifier}">${escapeHtml(value)}</code>`;
};

type LinkStackEntry = { kind: 'external' | 'file' | 'strip'; badge?: string };

markdown.renderer.rules.link_open = (tokens, index, _options, env: { linkStack?: LinkStackEntry[] }) => {
    const token = tokens[index];
    const rawHref = token.attrGet('href') ?? '';
    const stack = (env.linkStack ??= []);

    const external = parseExternalHttpUrl(rawHref);
    if (external) {
        stack.push({ kind: 'external' });
        const safeUrl = escapeHtml(external.url);
        const safeHost = escapeHtml(external.host);
        return `<a class="xratu-md-link is-external" href="${safeUrl}" title="${safeHost}" rel="noopener noreferrer">${EXTERNAL_ICON_SVG}<span class="xratu-md-link-label">`;
    }

    const fileLink = parseMarkdownFileLink(rawHref);
    if (fileLink) {
        const posBadge = formatFilePositionBadge(fileLink);
        const encoded = encodeURI(fileLink.path).replace(/"/g, '%22');
        const fullTitle = escapeHtml(posBadge ? `${fileLink.path} (${posBadge})` : fileLink.path);
        const base = fileLinkBasename(fileLink.path);
        stack.push({ kind: 'file', badge: posBadge });
        return `<a class="xratu-md-link is-file" href="xratu-file:${encoded}" title="${fullTitle || escapeHtml(base)}">${FILE_ICON_SVG}<span class="xratu-md-link-label">`;
    }

    // Disallow javascript:, data:, vbscript:, unknown protocols - render inner label as plain text.
    stack.push({ kind: 'strip' });
    return '';
};

markdown.renderer.rules.link_close = (_tokens, _index, _options, env: { linkStack?: LinkStackEntry[] }) => {
    const entry = env.linkStack?.pop();
    if (!entry || entry.kind === 'strip') return '';
    if (entry.kind === 'file' && entry.badge) {
        return `</span><span class="xratu-md-file-pos">${escapeHtml(entry.badge)}</span></a>`;
    }
    return '</span></a>';
};

// Keep remote markdown images as plain alt text (zero tracking beacons in offline coding chats).
markdown.renderer.rules.image = (tokens, index) => escapeHtml(tokens[index].content);

function transformGithubAlerts(renderedHtml: string, locale: Locale = 'en'): string {
    return renderedHtml.replace(
        /<blockquote>\s*<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:<br\s*\/?>|\s)+([\s\S]*?)<\/blockquote>/gi,
        (_match, rawType: string, rest: string) => {
            const meta = ALERT_META[rawType.toUpperCase()];
            if (!meta) return _match;
            const title = meta.label[locale] ?? meta.label.en;
            return `<blockquote class="xratu-callout ${meta.cls}"><p class="xratu-callout-title">${title}</p><p>${rest}</blockquote>`;
        },
    );
}

export function renderDesktopMarkdown(text: string, copyLabel: string, locale: Locale = 'en'): string {
    const raw = markdown.render(text, { copyLabel, linkStack: [] });
    return _sanitizeHtml(transformGithubAlerts(raw, locale));
}

const STREAM_FENCE_RE = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/;
const STREAM_CONTINUATION_RE = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)|\|)/;

/**
 * Split streaming markdown into completed top-level paragraphs/blocks vs an
 * unfinished trailing block (inspired by T3 Code's `markdownStreamBlocks.ts`).
 *
 * Only completed blocks are rendered while streaming so users never see raw
 * unrendered markdown (`**bold`, open fences, half-written links) flash across
 * the screen; each finished paragraph drops in cleanly once its block closes.
 */
export function splitCompletedMarkdown(text: string): { completed: string; pending: boolean } {
    if (!text) return { completed: '', pending: false };
    const normalized = text.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    let fence: string | null = null;
    let offset = 0;
    let lastBoundary = 0;
    let sawContentSinceBoundary = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineEnd = offset + line.length + (i < lines.length - 1 ? 1 : 0);
        const opener = STREAM_FENCE_RE.exec(line)?.[1];

        if (fence !== null) {
            if (opener && opener[0] === fence[0] && opener.length >= fence.length && line.trim() === opener) {
                fence = null;
                // A closed fenced code block is itself a complete block boundary if a newline followed it.
                if (i < lines.length - 1) {
                    lastBoundary = lineEnd;
                    sawContentSinceBoundary = false;
                }
            }
        } else if (opener) {
            fence = opener;
            sawContentSinceBoundary = true;
        } else if (line.trim() === '' && i < lines.length - 1) {
            if (sawContentSinceBoundary) {
                const nextLine = lines[i + 1];
                // Only close the block if it isn't continued by an indented/list/table line.
                if (nextLine === undefined || !STREAM_CONTINUATION_RE.test(nextLine)) {
                    lastBoundary = lineEnd;
                    sawContentSinceBoundary = false;
                }
            } else {
                lastBoundary = lineEnd;
            }
        } else {
            sawContentSinceBoundary = true;
        }
        offset = lineEnd;
    }

    const completed = normalized.slice(0, lastBoundary).trimEnd();
    const trailing = normalized.slice(lastBoundary);
    return {
        completed,
        pending: trailing.trim().length > 0,
    };
}
