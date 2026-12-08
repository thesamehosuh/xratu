import { Check, Code2, Copy, Eye, Maximize2, X } from 'lucide-react';
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { strings } from '../../../desktop/shared/strings';
import { getLocale, t } from '../i18n';
import { TranscriptClipboard } from '../transcriptClipboard';
import { TranscriptLinks } from '../transcriptLinks';

// Reuses T3 Code's sandboxed HtmlRenderDocument architecture (packages/shared/src/htmlRender.ts
// & apps/web/src/components/files/BrowserDocumentFrame.tsx) with Xratu Desktop's live CSS tokens.
// Served from an isolated protocol host (`xratu://sandbox/render.html`) with its own sandboxed CSP
// so the main renderer keeps strict `script-src 'self'; style-src 'self'` while inline previews stay themed.

const SANDBOX_RENDER_URL = 'xratu://sandbox/render.html';
const MIN_FRAME_HEIGHT = 96;
const MAX_FRAME_HEIGHT = 1200;
const READY_METHOD = 'xratu/ready';
const RENDER_METHOD = 'xratu/render';
const SIZE_CHANGED_METHOD = 'ui/notifications/size-changed';
const HOST_CONTEXT_CHANGED_METHOD = 'ui/notifications/host-context-changed';
const OPEN_LINK_METHOD = 'ui/open-link';
const ESCAPE_METHOD = 'xratu/escape';
const FOCUS_WRAP_METHOD = 'xratu/focus-wrap';

const EXPANDED_ESCAPE_SCRIPT = `<script>(function(){if(window.__xratuEscBound)return;window.__xratuEscBound=true;var sel='button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';window.addEventListener('keydown',function(ev){if(ev.key==='Escape'){ev.preventDefault();window.parent.postMessage({jsonrpc:'2.0',method:'${ESCAPE_METHOD}',params:{}},'*');return;}if(ev.key==='Tab'){var items=Array.prototype.slice.call(document.querySelectorAll(sel)).filter(function(el){return el.offsetParent!==null;});var active=document.activeElement;var atStart=!items.length||active===items[0]||active===document.body||active===document.documentElement;var atEnd=!items.length||active===items[items.length-1];if(ev.shiftKey&&atStart){ev.preventDefault();window.parent.postMessage({jsonrpc:'2.0',method:'${FOCUS_WRAP_METHOD}',params:{direction:'backward'}},'*');}else if(!ev.shiftKey&&atEnd){ev.preventDefault();window.parent.postMessage({jsonrpc:'2.0',method:'${FOCUS_WRAP_METHOD}',params:{direction:'forward'}},'*');}}},true);})();</script>`;

export function withExpandedEscapeBridge(sourceHtml: string): string {
    return /<\/body>/i.test(sourceHtml)
        ? sourceHtml.replace(/<\/body>/i, `${EXPANDED_ESCAPE_SCRIPT}</body>`)
        : `${sourceHtml}${EXPANDED_ESCAPE_SCRIPT}`;
}

const MODAL_FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"]):not([data-focus-sentinel])';
const FOCUS_SENTINEL_STYLE = {
    position: 'fixed',
    width: 1,
    height: 1,
    padding: 0,
    margin: -1,
    overflow: 'hidden',
    opacity: 0,
    pointerEvents: 'none',
} as const;

interface XratuHtmlTheme {
    appearance: 'dark' | 'light';
    variables: Record<string, string>;
}

function readLiveXratuTheme(): XratuHtmlTheme {
    if (typeof document === 'undefined') {
        return {
            appearance: 'dark',
            variables: {
                '--background': 'transparent',
                '--foreground': '#e6e8eb',
                '--muted': '#222629',
                '--muted-foreground': '#9aa4b0',
                '--card': '#1b1e21',
                '--card-foreground': '#e6e8eb',
                '--popover': '#1b1e21',
                '--popover-foreground': '#e6e8eb',
                '--secondary': '#222629',
                '--secondary-foreground': '#e6e8eb',
                '--border': 'rgba(255,255,255,0.1)',
                '--primary': '#82dbc5',
                '--primary-foreground': '#082c24',
                '--accent': '#82dbc5',
                '--accent-foreground': '#082c24',
                '--destructive': '#e09690',
                '--warning': '#e7bf72',
                '--success': '#63d297',
                '--info': '#93baff',
                '--code-background': '#16191c',
                '--radius': '10px',
                '--chart-1': '#82dbc5',
                '--chart-2': '#93baff',
                '--chart-3': '#f3a5bd',
                '--chart-4': '#e7bf72',
                '--chart-5': '#bda7ff',
                '--chart-6': '#63d297',
                '--font-sans': 'system-ui, -apple-system, sans-serif',
                '--font-mono': 'ui-monospace, monospace',
            },
        };
    }

    const appRoot = document.querySelector<HTMLElement>('.desktop-app') ?? document.documentElement;
    const style = getComputedStyle(appRoot);
    const appearance = appRoot.getAttribute('data-color-scheme') === 'light' ? 'light' : 'dark';
    const pick = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
    const fg = pick('--page-ink', appearance === 'light' ? '#18181b' : '#e6e8eb');
    const mutedFg = pick('--vscode-descriptionForeground', appearance === 'light' ? '#636973' : '#9aa4b0');
    const accent = pick('--surface-accent', appearance === 'light' ? '#0d7c74' : '#82dbc5');
    const accentInk = pick('--xratu-accent-ink', appearance === 'light' ? '#ffffff' : '#082c24');
    const card = 'transparent';
    const popover = appearance === 'light' ? 'rgba(255, 255, 255, 0.94)' : 'rgba(24, 28, 31, 0.90)';
    const secondary = appearance === 'light' ? 'rgba(15, 23, 42, 0.045)' : 'rgba(255, 255, 255, 0.06)';
    const border = pick('--page-line', appearance === 'light' ? 'rgba(15, 23, 42, 0.10)' : 'rgba(255,255,255,0.10)');
    const codeBg = pick('--xratu-code-bg', appearance === 'light' ? '#f6f8fa' : '#16191c');
    const err = pick('--vscode-errorForeground', appearance === 'light' ? '#cf222e' : '#e09690');
    const warn = pick('--vscode-editorWarning-foreground', appearance === 'light' ? '#a65e00' : '#e7bf72');
    const ok = pick('--vscode-testing-iconPassed', appearance === 'light' ? '#157f3d' : '#63d297');
    const fontSans = pick('--vscode-font-family', 'system-ui, -apple-system, sans-serif');
    const fontMono = pick('--vscode-editor-font-family', 'ui-monospace, monospace');

    return {
        appearance,
        variables: {
            '--background': 'transparent',
            '--foreground': fg,
            '--muted': secondary,
            '--muted-foreground': mutedFg,
            '--card': card,
            '--card-foreground': fg,
            '--popover': popover,
            '--popover-foreground': fg,
            '--secondary': secondary,
            '--secondary-foreground': fg,
            '--border': border,
            '--ring': accent,
            '--primary': accent,
            '--primary-foreground': accentInk,
            '--accent': accent,
            '--accent-foreground': accentInk,
            '--accent-surface': appearance === 'light' ? 'rgba(0, 127, 112, 0.10)' : 'rgba(130, 219, 197, 0.14)',
            '--destructive': err,
            '--destructive-foreground': '#ffffff',
            '--destructive-surface': appearance === 'light' ? 'rgba(181, 69, 64, 0.10)' : 'rgba(224, 150, 144, 0.14)',
            '--warning': warn,
            '--warning-foreground': appearance === 'light' ? '#1b2023' : '#16140f',
            '--warning-surface': appearance === 'light' ? 'rgba(155, 101, 0, 0.10)' : 'rgba(231, 191, 114, 0.14)',
            '--success': ok,
            '--info': appearance === 'light' ? '#2563eb' : '#93baff',
            '--code-background': codeBg,
            '--radius': '10px',
            '--chart-1': accent,
            '--chart-2': appearance === 'light' ? '#2563eb' : '#93baff',
            '--chart-3': appearance === 'light' ? '#db2777' : '#f3a5bd',
            '--chart-4': appearance === 'light' ? '#d97706' : '#e7bf72',
            '--chart-5': appearance === 'light' ? '#7c3aed' : '#bda7ff',
            '--chart-6': ok,
            '--font-sans': fontSans,
            '--font-mono': fontMono,
        },
    };
}

export function DesktopHtmlRenderFrame({ html }: { html: string }) {
    const locale = getLocale();
    const labels = strings[locale];
    const writeText = useContext(TranscriptClipboard);
    const { onOpenExternal } = useContext(TranscriptLinks);
    const [view, setView] = useState<'preview' | 'code'>('preview');
    const [height, setHeight] = useState(140);
    const [copied, setCopied] = useState(false);
    const [expanded, setExpanded] = useState(false);
    const iframeRef = useRef<HTMLIFrameElement>(null);
    const expandedIframeRef = useRef<HTMLIFrameElement>(null);
    const modalRef = useRef<HTMLDivElement>(null);
    const closeButtonRef = useRef<HTMLButtonElement>(null);
    const previousFocusRef = useRef<HTMLElement | null>(null);

    const [theme, setTheme] = useState<XratuHtmlTheme>(() => readLiveXratuTheme());
    const themeRef = useRef(theme);
    themeRef.current = theme;

    // Keep sandboxed iframe theme synced whenever color scheme or accent changes.
    useEffect(() => {
        if (typeof MutationObserver === 'undefined') return;
        const appRoot = document.querySelector<HTMLElement>('.desktop-app');
        if (!appRoot) return;
        const sync = () => {
            const next = readLiveXratuTheme();
            setTheme((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        };
        const observer = new MutationObserver(sync);
        observer.observe(appRoot, {
            attributes: true,
            attributeFilter: ['data-color-scheme', 'data-accent', 'data-theme-preset', 'style'],
        });
        return () => observer.disconnect();
    }, []);

    const postRenderTo = useCallback((frame: HTMLIFrameElement | null, sourceHtml: string, nextTheme: XratuHtmlTheme) => {
        frame?.contentWindow?.postMessage(
            {
                jsonrpc: '2.0',
                method: RENDER_METHOD,
                params: { html: sourceHtml, theme: nextTheme },
            },
            '*',
        );
    }, []);

    const postThemeTo = useCallback((frame: HTMLIFrameElement | null, nextTheme: XratuHtmlTheme) => {
        frame?.contentWindow?.postMessage(
            {
                jsonrpc: '2.0',
                method: HOST_CONTEXT_CHANGED_METHOD,
                params: { theme: nextTheme.appearance, styles: { variables: nextTheme.variables } },
            },
            '*',
        );
    }, []);

    useEffect(() => {
        postThemeTo(iframeRef.current, theme);
        postThemeTo(expandedIframeRef.current, theme);
    }, [theme, postThemeTo]);

    useEffect(() => {
        postRenderTo(iframeRef.current, html, themeRef.current);
        postRenderTo(expandedIframeRef.current, withExpandedEscapeBridge(html), themeRef.current);
    }, [html, postRenderTo]);

    useLayoutEffect(() => {
        const onMessage = (event: MessageEvent) => {
            const fromInline = event.source === iframeRef.current?.contentWindow;
            const fromExpanded = event.source === expandedIframeRef.current?.contentWindow;
            if (!fromInline && !fromExpanded) return;
            const data = event.data as { jsonrpc?: unknown; method?: unknown; params?: Record<string, unknown> } | null;
            if (!data || data.jsonrpc !== '2.0') return;
            if (data.method === READY_METHOD) {
                if (fromInline) postRenderTo(iframeRef.current, html, themeRef.current);
                if (fromExpanded) postRenderTo(expandedIframeRef.current, withExpandedEscapeBridge(html), themeRef.current);
                return;
            }
            if (data.method === ESCAPE_METHOD && fromExpanded) {
                setExpanded(false);
                return;
            }
            if (data.method === FOCUS_WRAP_METHOD && fromExpanded) {
                closeButtonRef.current?.focus();
                return;
            }
            if (data.method === SIZE_CHANGED_METHOD && fromInline) {
                const rawH = data.params?.height;
                if (typeof rawH === 'number' && Number.isFinite(rawH) && rawH > 0) {
                    setHeight(Math.max(MIN_FRAME_HEIGHT, Math.min(MAX_FRAME_HEIGHT, Math.ceil(rawH) + 4)));
                }
                return;
            }
            if (data.method === OPEN_LINK_METHOD) {
                const url = data.params?.url;
                if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
                    onOpenExternal?.(url);
                }
            }
        };
        window.addEventListener('message', onMessage);
        return () => window.removeEventListener('message', onMessage);
    }, [html, onOpenExternal, postRenderTo]);

    useEffect(() => {
        if (!expanded) return;
        previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        closeButtonRef.current?.focus();

        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setExpanded(false);
                return;
            }
            if (event.key === 'Tab') {
                const modal = modalRef.current;
                if (!modal) return;
                const focusables = Array.from(modal.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR))
                    .filter((el) => el.offsetParent !== null || el.tagName === 'IFRAME');
                if (!focusables.length) {
                    event.preventDefault();
                    modal.focus();
                    return;
                }
                const first = focusables[0];
                const last = focusables[focusables.length - 1];
                const active = document.activeElement;
                if (event.shiftKey) {
                    if (active === first || !modal.contains(active)) {
                        event.preventDefault();
                        last.focus();
                    }
                } else if (active === last || !modal.contains(active)) {
                    event.preventDefault();
                    first.focus();
                }
            }
        };
        const onFocusIn = (event: FocusEvent) => {
            const modal = modalRef.current;
            if (!modal) return;
            const target = event.target;
            if (target instanceof Node && !modal.contains(target)) {
                closeButtonRef.current?.focus();
            }
        };
        window.addEventListener('keydown', onKey, true);
        document.addEventListener('focusin', onFocusIn, true);
        return () => {
            window.removeEventListener('keydown', onKey, true);
            document.removeEventListener('focusin', onFocusIn, true);
            const prev = previousFocusRef.current;
            previousFocusRef.current = null;
            if (prev && prev.isConnected) prev.focus();
        };
    }, [expanded]);

    const handleCopy = async () => {
        if (!writeText) return;
        const ok = await writeText(html).catch(() => false);
        if (ok) {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1400);
        }
    };

    return (
        <div className="xratu-html-card">
            <div className="xratu-html-card-head">
                <div className="xratu-html-seg" role="tablist" aria-label={labels.htmlPreviewTitle}>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={view === 'preview'}
                        className={`xratu-html-seg-btn${view === 'preview' ? ' active' : ''}`}
                        onClick={() => setView('preview')}
                    >
                        <Eye size={12} aria-hidden="true" />
                        <span>{labels.htmlPreviewTab}</span>
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={view === 'code'}
                        className={`xratu-html-seg-btn${view === 'code' ? ' active' : ''}`}
                        onClick={() => setView('code')}
                    >
                        <Code2 size={12} aria-hidden="true" />
                        <span>{labels.htmlCodeTab}</span>
                    </button>
                </div>
                <div className="xratu-html-card-actions">
                    <button
                        type="button"
                        className="xratu-html-action-btn"
                        aria-label={t('copyCode')}
                        title={t('copyCode')}
                        onClick={() => void handleCopy()}
                    >
                        {copied ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                    {view === 'preview' && (
                        <button
                            type="button"
                            className="xratu-html-action-btn"
                            aria-label={labels.htmlExpand}
                            title={labels.htmlExpand}
                            onClick={() => setExpanded(true)}
                        >
                            <Maximize2 size={12} />
                        </button>
                    )}
                </div>
            </div>

            {view === 'preview' ? (
                <div className="xratu-html-stage" style={{ height }}>
                    <iframe
                        ref={iframeRef}
                        src={SANDBOX_RENDER_URL}
                        title={labels.htmlPreviewTitle}
                        // Never allow-same-origin: opaque sandbox isolates HTML responses from app IPC & storage.
                        sandbox="allow-scripts allow-forms"
                        className="xratu-html-iframe"
                        onLoad={() => postRenderTo(iframeRef.current, html, themeRef.current)}
                    />
                </div>
            ) : (
                <div className="code-surface xratu-html-code" dir="ltr">
                    <pre><code>{html}</code></pre>
                </div>
            )}

            {expanded && (
                <div
                    className="xratu-html-modal-backdrop"
                    role="dialog"
                    aria-modal="true"
                    aria-label={labels.htmlPreviewTitle}
                    onClick={(event) => {
                        if (event.target === event.currentTarget) setExpanded(false);
                    }}
                >
                    <div ref={modalRef} className="xratu-html-modal" tabIndex={-1}>
                        <span
                            tabIndex={0}
                            aria-hidden="true"
                            data-focus-sentinel="start"
                            style={FOCUS_SENTINEL_STYLE}
                            onFocus={() => {
                                (expandedIframeRef.current ?? closeButtonRef.current)?.focus();
                            }}
                        />
                        <header className="xratu-html-modal-head">
                            <strong>{labels.htmlPreviewTitle}</strong>
                            <button
                                ref={closeButtonRef}
                                type="button"
                                className="ghost-btn small"
                                aria-label={labels.close}
                                onClick={() => setExpanded(false)}
                            >
                                <X size={15} />
                            </button>
                        </header>
                        <iframe
                            ref={expandedIframeRef}
                            src={SANDBOX_RENDER_URL}
                            title={labels.htmlPreviewTitle}
                            sandbox="allow-scripts allow-forms"
                            className="xratu-html-iframe is-expanded"
                            onLoad={() => postRenderTo(expandedIframeRef.current, withExpandedEscapeBridge(html), themeRef.current)}
                        />
                        <span
                            tabIndex={0}
                            aria-hidden="true"
                            data-focus-sentinel="end"
                            style={FOCUS_SENTINEL_STYLE}
                            onFocus={() => {
                                closeButtonRef.current?.focus();
                            }}
                        />
                    </div>
                </div>
            )}
        </div>
    );
}
