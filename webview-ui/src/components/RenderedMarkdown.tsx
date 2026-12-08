import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { TranscriptClipboard } from '../transcriptClipboard';
import { resolveWorkspaceRelativePath, TranscriptLinks } from '../transcriptLinks';
import { t } from '../i18n';
import { applyCodeColors, highlightedLines, useShikiTheme } from '../highlight';
import { DesktopHtmlRenderFrame } from './DesktopHtmlRenderFrame';
import { prefersReducedMotion } from '../motion';

const useColorEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

const CHECK_ICON = '<svg class="check-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';

const TOKEN_DELAY_MS = 22;
const TOKEN_WAVE_CAP_MS = 360;
const TOKEN_FADE_MS = 240;

interface WordAnim {
    delayMs: number;
    at: number;
}

type MarkdownSegment =
    | { kind: 'html'; content: string }
    | { kind: 'renderHtml'; source: string };

function isReducedMotionActive(): boolean {
    return prefersReducedMotion()
        || (typeof document !== 'undefined' && document.querySelector('[data-motion="reduced"]') !== null);
}

function isTopLevelHtmlRenderBlock(node: ChildNode): node is Element {
    return node.nodeType === 1
        && (node as Element).classList.contains('code-block')
        && (node as Element).classList.contains('is-html-render');
}

function splitHtmlRenderBlocks(html: string): MarkdownSegment[] {
    if (typeof DOMParser === 'undefined' || !html.includes('is-html-render')) {
        return [{ kind: 'html', content: html }];
    }
    const doc = new DOMParser().parseFromString(`<!DOCTYPE html><body>${html}</body>`, 'text/html');
    const hasTopLevel = Array.from(doc.body.childNodes).some(isTopLevelHtmlRenderBlock);
    if (!hasTopLevel) return [{ kind: 'html', content: html }];

    // Only extract top-level fenced HTML blocks (direct children of doc.body)
    // so HTML fences nested inside lists, blockquotes, or other containers keep
    // their surrounding Markdown DOM structure intact.
    const segments: MarkdownSegment[] = [];
    let buffer = doc.createElement('div');
    let hasRenderHtml = false;

    const flushBuffer = () => {
        if (buffer.childNodes.length > 0) {
            segments.push({ kind: 'html', content: buffer.innerHTML });
            buffer = doc.createElement('div');
        }
    };

    for (const child of Array.from(doc.body.childNodes)) {
        if (isTopLevelHtmlRenderBlock(child)) {
            const code = child.querySelector('pre code')?.textContent ?? '';
            if (code.trim()) {
                flushBuffer();
                segments.push({ kind: 'renderHtml', source: code });
                hasRenderHtml = true;
                continue;
            }
        }
        buffer.appendChild(child);
    }
    if (!hasRenderHtml) return [{ kind: 'html', content: html }];
    flushBuffer();
    return segments;
}

function wrapStreamedHtml(
    html: string,
    anims: Map<number, WordAnim>,
    seen: number | null,
): { html: string; seen: number } {
    if (isReducedMotionActive()) return { html, seen: seen ?? html.length };
    if (typeof DOMParser === 'undefined') return { html, seen: seen ?? 0 };
    const doc = new DOMParser().parseFromString(`<!DOCTYPE html><body>${html}</body>`, 'text/html');
    const body = doc.body;
    const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const nodes: Array<{ node: Text; base: number }> = [];
    let total = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const node = n as Text;
        nodes.push({ node, base: total });
        total += node.data.length;
    }
    if (seen === null) return { html: body.innerHTML, seen: total };
    const now = Date.now();
    let wave = 0;
    for (const { node, base } of nodes) {
        if (node.parentElement?.closest('button')) continue;
        const parts = node.data.split(/(\s+)/);
        const frag: Node[] = [];
        let pos = base;
        let changed = false;
        for (const part of parts) {
            const start = pos;
            pos += part.length;
            if (!part) continue;
            const isWord = !/^\s+$/.test(part);
            const prev = isWord ? anims.get(start) : undefined;
            const age = prev ? now - prev.at : Infinity;
            const span = () => {
                const s = doc.createElement('span');
                s.className = 'stream-tok';
                s.textContent = part;
                return s;
            };
            if (prev && age < prev.delayMs + TOKEN_FADE_MS) {
                const s = span();
                s.style.animationDelay = `${prev.delayMs - age}ms`;
                frag.push(s);
                changed = true;
            } else if (isWord && start >= seen) {
                const delayMs = Math.min(wave++ * TOKEN_DELAY_MS, TOKEN_WAVE_CAP_MS);
                anims.set(start, { delayMs, at: now });
                const s = span();
                s.style.animationDelay = `${delayMs}ms`;
                frag.push(s);
                changed = true;
            } else {
                frag.push(doc.createTextNode(part));
            }
        }
        if (changed) node.replaceWith(...frag);
    }
    for (const [key, anim] of anims) {
        if (now - anim.at > anim.delayMs + TOKEN_FADE_MS + 200) anims.delete(key);
    }
    return { html: body.innerHTML, seen: total };
}

interface RenderedMarkdownProps {
    className?: string;
    direction?: 'ltr' | 'rtl' | 'auto';
    html: string;
    streaming?: boolean;
    live?: boolean;
    reveal?: MarkdownRevealState;
}

export interface MarkdownRevealState {
    starts: number[];
    elements: WeakSet<Element>;
}

function collectRevealLines(root: HTMLElement): HTMLElement[] {
    const out: HTMLElement[] = [];
    const pushElement = (el: Element) => {
        if (!(el instanceof HTMLElement)) return;
        if (el.classList.contains('xratu-md-chunk')) {
            Array.from(el.children).forEach(pushElement);
            return;
        }
        const tag = el.tagName;
        if (tag === 'UL' || tag === 'OL') {
            const items = Array.from(el.children).filter((child): child is HTMLElement => child instanceof HTMLElement);
            if (items.length) {
                items.forEach((item) => out.push(item));
                return;
            }
        }
        if (tag === 'TABLE') {
            const rows = Array.from(el.querySelectorAll('tr'));
            if (rows.length) {
                rows.forEach((row) => out.push(row));
                return;
            }
        }
        if (tag === 'BLOCKQUOTE') {
            const inner = Array.from(el.children).filter((child): child is HTMLElement => child instanceof HTMLElement);
            if (inner.length) {
                inner.forEach(pushElement);
                return;
            }
        }
        out.push(el);
    };
    Array.from(root.children).forEach(pushElement);
    return out;
}

function revealMarkdownBlocks(root: HTMLElement, state: MarkdownRevealState): void {
    const targets = collectRevealLines(root);
    const now = performance.now();
    const reduced = isReducedMotionActive();
    const baseDuration = 380;
    let cursorMs = 0;

    targets.forEach((target, index) => {
        if (state.elements.has(target)) return;
        state.elements.add(target);

        let visualLines = 1;
        if (!reduced && target.tagName === 'P' && typeof window !== 'undefined') {
            const rect = target.getBoundingClientRect();
            const lh = Number.parseFloat(window.getComputedStyle(target).lineHeight) || 24;
            if (rect.height > lh * 1.45) {
                visualLines = Math.max(2, Math.min(10, Math.round(rect.height / lh)));
            }
        }

        const start = state.starts[index] ?? (now + Math.min(cursorMs, 920));
        state.starts[index] = start;
        cursorMs += 52 + (visualLines > 1 ? Math.min((visualLines - 1) * 34, 170) : 0);

        const delay = start - now;
        const duration = visualLines > 1 ? Math.min(340 + visualLines * 85, 820) : baseDuration;
        // Markdown and Shiki can replace nodes. Resume the original reveal
        // timing on those replacements so earlier lines never flash.
        if (!reduced && delay > -duration && typeof target.animate === 'function') {
            if (visualLines > 1) {
                const maskGrad = 'linear-gradient(to bottom, #000 0%, #000 44%, transparent 56%, transparent 100%)';
                target.style.webkitMaskImage = maskGrad;
                target.style.maskImage = maskGrad;
                target.style.webkitMaskSize = '100% 240%';
                target.style.maskSize = '100% 240%';
                target.style.webkitMaskRepeat = 'no-repeat';
                target.style.maskRepeat = 'no-repeat';
                const anim = target.animate(
                    [
                        { opacity: 0, transform: 'translateY(6px)', filter: 'blur(2.5px)', maskPosition: '0% 100%', webkitMaskPosition: '0% 100%' },
                        { opacity: 1, transform: 'translateY(0px)', filter: 'blur(0px)', maskPosition: '0% 0%', webkitMaskPosition: '0% 0%' },
                    ],
                    {
                        delay: Math.max(0, delay),
                        duration,
                        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
                        fill: 'backwards',
                    },
                );
                const clearMask = () => {
                    target.style.webkitMaskImage = '';
                    target.style.maskImage = '';
                    target.style.webkitMaskSize = '';
                    target.style.maskSize = '';
                    target.style.webkitMaskRepeat = '';
                    target.style.maskRepeat = '';
                };
                anim.onfinish = clearMask;
                anim.oncancel = clearMask;
            } else {
                target.animate(
                    [
                        { opacity: 0, transform: 'translateY(6px)', filter: 'blur(2.5px)' },
                        { opacity: 1, transform: 'translateY(0px)', filter: 'blur(0px)' },
                    ],
                    {
                        delay: Math.max(0, delay),
                        duration,
                        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
                        fill: 'backwards',
                    },
                );
            }
        }
    });
}

export function RenderedMarkdown({ className, html, direction, streaming = false, live = false, reveal }: RenderedMarkdownProps) {
    const content = useRef<HTMLDivElement>(null);
    const writeText = useContext(TranscriptClipboard);
    const { projectPath, onOpenFile, onOpenExternal } = useContext(TranscriptLinks);
    const theme = useShikiTheme();
    const [themed, setThemed] = useState<{ source: string; theme: string; html: string } | null>(null);

    // Highlight code blocks in BOTH Dark and Light schemes!
    useEffect(() => {
        if (streaming || !html.includes('code-block') || typeof DOMParser === 'undefined') return;
        let cancelled = false;
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const pres = [...doc.querySelectorAll('.code-block pre')].filter((pre) => {
            const block = pre.closest('.code-block');
            return !(block && block.classList.contains('is-html-render') && block.parentElement === doc.body);
        });
        void Promise.all(pres.map(async (pre) => {
            const code = pre.querySelector('code');
            if (!code) return;
            const source = code.textContent ?? '';
            const lang = pre.closest('.code-block')?.querySelector('.code-title')?.textContent?.trim().toLowerCase() || 'text';
            const lines = await highlightedLines(source, lang, theme);
            if (lines.length) {
                code.innerHTML = lines.join('\n');
                for (const span of code.querySelectorAll<HTMLElement>('span[style]')) {
                    const color = span.getAttribute('style')?.match(/^color:\s*(#[0-9a-f]{6})\s*;?$/i)?.[1];
                    span.removeAttribute('style');
                    if (color) span.dataset.codeColor = color;
                }
            } else {
                code.textContent = source;
            }
            pre.classList.add('xratu-dark-code', 'xratu-shiki-code');
        })).then(() => {
            if (!cancelled) setThemed({ source: html, theme, html: doc.body.innerHTML });
        });
        return () => { cancelled = true; };
    }, [html, streaming, theme]);

    const seenRef = useRef<number | null>(null);
    const animsRef = useRef(new Map<number, WordAnim>());
    const cacheRef = useRef<{ src: string; out: string } | null>(null);

    let rendered = !streaming && themed?.source === html && themed.theme === theme ? themed.html : html;
    if (streaming) {
        if (cacheRef.current?.src !== html) {
            const wrapped = wrapStreamedHtml(html, animsRef.current, seenRef.current);
            seenRef.current = wrapped.seen;
            cacheRef.current = { src: html, out: wrapped.html };
        }
        rendered = cacheRef.current.out;
    } else if (seenRef.current !== null || cacheRef.current) {
        seenRef.current = null;
        cacheRef.current = null;
        animsRef.current.clear();
    }

    const segments = useMemo(
        () => (streaming ? [{ kind: 'html' as const, content: rendered }] : splitHtmlRenderBlocks(rendered)),
        [rendered, streaming],
    );

    useColorEffect(() => {
        applyCodeColors(content.current);
        if (reveal && content.current) revealMarkdownBlocks(content.current, reveal);
    }, [segments, reveal]);

    const handleClick = useCallback(async (event: MouseEvent<HTMLDivElement>) => {
        const el = event.target as HTMLElement;

        // 1. Clickable markdown link (external http(s) or workspace file pill)
        const link = el.closest<HTMLAnchorElement>('a.xratu-md-link');
        if (link) {
            event.preventDefault();
            event.stopPropagation();
            const href = link.getAttribute('href') ?? '';
            if (link.classList.contains('is-file') && href.startsWith('xratu-file:')) {
                const rawPath = decodeURI(href.slice('xratu-file:'.length));
                const relative = resolveWorkspaceRelativePath(rawPath, projectPath);
                if (relative) onOpenFile?.(relative);
                return;
            }
            if (/^https?:\/\//i.test(href)) {
                onOpenExternal?.(href);
            }
            return;
        }

        // 2. Clickable inline code path (e.g. `src/index.ts`) -> open directly in File tab!
        const inlinePath = el.closest<HTMLElement>('code.xratu-inline-code.xratu-path');
        if (inlinePath && onOpenFile) {
            const raw = inlinePath.textContent?.trim() ?? '';
            const relative = resolveWorkspaceRelativePath(raw, projectPath);
            if (relative) {
                event.preventDefault();
                event.stopPropagation();
                onOpenFile(relative);
                return;
            }
        }

        // 3. Code block Copy button
        const target = el.closest<HTMLButtonElement>('.code-copy');
        if (!target) return;

        const block = target.closest('.code-block');
        const code = block?.querySelector('pre code')?.textContent
            ?? block?.querySelector('pre')?.textContent
            ?? '';

        const copyText = () => {
            target.innerHTML = t('copyCode');
        };

        if (!writeText) return;
        const copied = await writeText(code).catch(() => false);
        if (copied) {
            target.innerHTML = CHECK_ICON;
            target.classList.add('copied');
        } else {
            target.textContent = t('oauthCopyFailed');
        }
        window.setTimeout(() => {
            copyText();
            target.classList.remove('copied');
        }, 1400);
    }, [onOpenExternal, onOpenFile, projectPath, writeText]);

    const hasInlineHtmlRender = segments.some((seg) => seg.kind === 'renderHtml');
    const rootClass = `msg-content${className ? ` ${className}` : ''}`;

    if (!hasInlineHtmlRender) {
        return (
            <div
                ref={content}
                className={`${rootClass}${streaming ? ' streaming' : ''}`}
                dir={direction}
                onClick={handleClick}
                aria-live={live ? 'polite' : undefined}
                aria-atomic={live ? 'false' : undefined}
                dangerouslySetInnerHTML={{ __html: rendered }}
            />
        );
    }

    return (
        <div
            ref={content}
            className={rootClass}
            dir={direction}
            onClick={handleClick}
            aria-live={live ? 'polite' : undefined}
            aria-atomic={live ? 'false' : undefined}
        >
            {segments.map((seg, idx) => (
                seg.kind === 'renderHtml'
                    ? <DesktopHtmlRenderFrame key={`html-${idx}`} html={seg.source} />
                    : <div key={`md-${idx}`} className="xratu-md-chunk" dangerouslySetInnerHTML={{ __html: seg.content }} />
            ))}
        </div>
    );
}
