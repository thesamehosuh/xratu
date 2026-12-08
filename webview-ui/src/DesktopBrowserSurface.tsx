import {
    AlertTriangle, ArrowLeft, ArrowRight, Globe, LoaderCircle, RotateCw, X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import type { Locale } from '../../desktop/shared/contracts';
import type { BuiltInProxyStatus } from '../../desktop/shared/network';
import type {
    BrowserCommandInput, BrowserScope, DesktopBrowserFrame, DesktopBrowserState,
} from '../../desktop/shared/workflow-contracts';
import { strings } from '../../desktop/shared/strings';
import { Dropdown } from './components/Dropdown';
import { ProxyRoutePicker } from './components/ProxyRoutePicker';
import { getLocale, t } from './i18n';

export function DesktopBrowserSurface({
    language,
    browserState,
    browserFrame,
    scope,
    proxyStatus,
    defaultViewport = 'desktop',
    onBrowserUpdate,
}: {
    language: Locale;
    browserState: DesktopBrowserState | null;
    browserFrame: DesktopBrowserFrame | null;
    scope?: BrowserScope;
    proxyStatus?: BuiltInProxyStatus | null;
    defaultViewport?: 'fill' | 'desktop' | 'mobile';
    onBrowserUpdate: (state: DesktopBrowserState, frame?: DesktopBrowserFrame) => void;
}) {
    const labels = strings[language];
    const [url, setUrl] = useState(browserState?.url ?? '');
    const [busy, setBusy] = useState(false);
    const [localError, setLocalError] = useState<string | null>(null);
    const [issuesOpen, setIssuesOpen] = useState(false);
    const imgRef = useRef<HTMLImageElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const inputTrapRef = useRef<HTMLTextAreaElement>(null);
    const onBrowserUpdateRef = useRef(onBrowserUpdate);
    onBrowserUpdateRef.current = onBrowserUpdate;

    useEffect(() => {
        if (browserState?.url && browserState.url !== 'about:blank') {
            setUrl(browserState.url);
        }
    }, [browserState?.url]);

    const runCmd = useCallback(async (cmd: BrowserCommandInput) => {
        setBusy(true);
        setLocalError(null);
        try {
            const reply = await window.workspace.browserCommand({ ...cmd, scope });
            if (reply.status === 'browserResult') {
                onBrowserUpdateRef.current(reply.state, reply.frame);
                if (reply.error) setLocalError(reply.error);
            } else if (reply.status === 'error') {
                setLocalError(reply.detail ?? labels[reply.code]);
            }
        } catch {
            setLocalError(labels.serviceUnavailable);
        } finally {
            setBusy(false);
        }
    }, [labels, scope]);

    useEffect(() => {
        void runCmd({ action: 'status' });
    }, [runCmd]);

    const ready = browserState?.status === 'ready';
    const isRtl = getLocale() === 'fa';
    const BackIcon = isRtl ? ArrowRight : ArrowLeft;
    const ForwardIcon = isRtl ? ArrowLeft : ArrowRight;

    const openOrNavigate = async (targetUrl: string) => {
        const clean = targetUrl.trim();
        if (!clean) return;
        setUrl(clean);
        if (ready) {
            await runCmd({ action: 'navigate', url: clean });
            return;
        }
        await runCmd({ action: 'open', url: clean });
        if (defaultViewport === 'mobile') {
            await runCmd({ action: 'resize', width: 390, height: 844, mode: 'fixed' });
        } else if (defaultViewport === 'fill') {
            const rect = contentRef.current?.getBoundingClientRect();
            const w = Math.max(240, Math.min(2560, Math.floor(rect?.width ?? 900)));
            const h = Math.max(240, Math.min(2560, Math.floor(rect?.height ?? 680)));
            await runCmd({ action: 'resize', width: w, height: h, mode: 'fill' });
        }
    };

    const pointFromEvent = (event: MouseEvent | React.WheelEvent) => {
        const rect = imgRef.current?.getBoundingClientRect();
        if (!rect || !browserState || !rect.width || !rect.height) return null;
        return {
            x: Math.min(browserState.viewport.width - 1, Math.max(0, (event.clientX - rect.left) * browserState.viewport.width / rect.width)),
            y: Math.min(browserState.viewport.height - 1, Math.max(0, (event.clientY - rect.top) * browserState.viewport.height / rect.height)),
        };
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) return;
        if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const mods = [
            event.ctrlKey && 'Control',
            event.metaKey && 'Meta',
            event.altKey && 'Alt',
            event.shiftKey && 'Shift',
        ].filter(Boolean);
        void runCmd({ action: 'press', key: [...mods, event.key === ' ' ? 'Space' : event.key].join('+') });
    };

    const viewportPreset = ready
        ? (browserState?.viewportMode === 'fill'
            ? 'fill'
            : browserState?.viewport.width === 390
                ? 'mobile'
                : 'desktop')
        : defaultViewport;

    const issueCount = (browserState?.consoleErrors.length ?? 0) + (browserState?.failedRequests.length ?? 0);
    const errorText = localError ?? browserState?.error;
    const browserProxyRoute = proxyStatus?.subsystemDefaults.browser ?? 'auto';

    return (
        <div className="desktop-browser-surface">
            <form
                className="desktop-browser-toolbar"
                onSubmit={(e) => {
                    e.preventDefault();
                    void openOrNavigate(url);
                }}
            >
                <div className="desktop-browser-nav">
                    <button
                        type="button"
                        className="icon-btn"
                        aria-label={labels.browserBack}
                        title={labels.browserBack}
                        disabled={!ready || busy}
                        onClick={() => void runCmd({ action: 'back' })}
                    >
                        <BackIcon size={14} />
                    </button>
                    <button
                        type="button"
                        className="icon-btn"
                        aria-label={labels.browserForward}
                        title={labels.browserForward}
                        disabled={!ready || busy}
                        onClick={() => void runCmd({ action: 'forward' })}
                    >
                        <ForwardIcon size={14} />
                    </button>
                    <button
                        type="button"
                        className="icon-btn"
                        aria-label={labels.browserReload}
                        title={labels.browserReload}
                        disabled={!ready || busy}
                        onClick={() => void runCmd({ action: 'reload' })}
                    >
                        {browserState?.loading ? <LoaderCircle size={14} className="spinning" /> : <RotateCw size={14} />}
                    </button>
                </div>
                <div className="desktop-browser-address-wrap">
                    <input
                        type="text"
                        dir="ltr"
                        className="desktop-browser-address"
                        value={url}
                        placeholder={labels.browserUrlPlaceholder}
                        aria-label={labels.browserUrlPlaceholder}
                        spellCheck={false}
                        onChange={(e) => setUrl(e.target.value)}
                    />
                    <button
                        type="submit"
                        className="desktop-browser-go-btn"
                        disabled={busy || !url.trim()}
                        aria-label={labels.browserGo}
                        title={labels.browserGo}
                    >
                        <ArrowRight size={13} />
                    </button>
                </div>
                <div className="desktop-browser-controls">
                    {proxyStatus?.mode === 'builtin' && (
                        <ProxyRoutePicker
                            id="browser-proxy-route"
                            label={labels.proxyBrowserRouteLabel}
                            language={language}
                            value={browserProxyRoute}
                            proxyStatus={proxyStatus}
                            disabled={busy}
                            compact
                            onChange={(val) => {
                                void window.workspace.proxySetSubsystemRoute('browser', val);
                            }}
                        />
                    )}
                    <Dropdown
                        id="browser-viewport-preset"
                        label={t('browserViewport')}
                        value={viewportPreset}
                        disabled={!ready || busy}
                        options={[
                            { value: 'fill', label: labels.browserFit },
                            { value: 'desktop', label: t('browserDesktop') },
                            { value: 'mobile', label: t('browserMobile') },
                        ]}
                        onChange={(val) => {
                            if (val === 'fill') {
                                const rect = contentRef.current?.getBoundingClientRect();
                                const w = Math.max(240, Math.min(2560, Math.floor(rect?.width ?? 900)));
                                const h = Math.max(240, Math.min(2560, Math.floor(rect?.height ?? 680)));
                                void runCmd({ action: 'resize', width: w, height: h, mode: 'fill' });
                            } else if (val === 'mobile') {
                                void runCmd({ action: 'resize', width: 390, height: 844, mode: 'fixed' });
                            } else {
                                void runCmd({ action: 'resize', width: 1280, height: 800, mode: 'fixed' });
                            }
                        }}
                    />
                    {ready && (
                        <button
                            type="button"
                            className="icon-btn"
                            aria-label={labels.browserClose}
                            title={labels.browserClose}
                            onClick={() => void runCmd({ action: 'close' })}
                        >
                            <X size={13} />
                        </button>
                    )}
                </div>
            </form>

            {ready && (browserState?.title || issueCount > 0) && (
                <div className="desktop-browser-meta">
                    <span className="desktop-browser-title" dir="auto" title={browserState?.title || labels.surfaceBrowser}>
                        {browserState?.title || labels.surfaceBrowser}
                    </span>
                    <div className="desktop-browser-controls">
                        {browserState && (
                            <span className="desktop-eco-pill" dir="ltr">
                                {browserState.viewport.width}×{browserState.viewport.height}
                            </span>
                        )}
                        {issueCount > 0 && (
                            <button
                                type="button"
                                className={`desktop-eco-pill desktop-browser-issues-btn${issuesOpen ? ' active' : ''}`}
                                onClick={() => setIssuesOpen((v) => !v)}
                            >
                                <AlertTriangle size={11} />
                                <span dir="ltr">{issueCount}</span>
                            </button>
                        )}
                    </div>
                </div>
            )}

            {errorText && (
                <div className="desktop-eco-err desktop-browser-err" role="alert">
                    <AlertTriangle size={13} aria-hidden="true" />
                    <span>{errorText}</span>
                </div>
            )}

            {issuesOpen && browserState && issueCount > 0 && (
                <div className="desktop-browser-issues" role="region" aria-label={labels.browserIssuesLabel}>
                    {browserState.consoleErrors.map((msg, i) => (
                        <div key={`c-${i}`} className="desktop-browser-issue-line" dir="ltr">{msg}</div>
                    ))}
                    {browserState.failedRequests.map((msg, i) => (
                        <div key={`n-${i}`} className="desktop-browser-issue-line" dir="ltr">{msg}</div>
                    ))}
                </div>
            )}

            <div className="desktop-browser-stage" ref={contentRef}>
                {ready && browserFrame ? (
                    <div
                        className="desktop-browser-frame-wrap"
                        onClick={(ev) => {
                            const pt = pointFromEvent(ev);
                            if (pt) {
                                void runCmd({ action: 'click', x: pt.x, y: pt.y });
                                inputTrapRef.current?.focus({ preventScroll: true });
                            }
                        }}
                        onWheel={(ev) => {
                            const pt = pointFromEvent(ev);
                            if (!pt) return;
                            void runCmd({ action: 'scroll', x: pt.x, y: pt.y, deltaX: ev.deltaX, deltaY: ev.deltaY });
                        }}
                    >
                        <img
                            ref={imgRef}
                            src={`data:${browserFrame.mime};base64,${browserFrame.dataBase64}`}
                            alt={browserState.title || labels.surfaceBrowser}
                            draggable={false}
                        />
                        <textarea
                            ref={inputTrapRef}
                            className="sr-only"
                            aria-label={labels.surfaceBrowser}
                            onKeyDown={handleKeyDown}
                            onInput={(e) => {
                                const text = e.currentTarget.value;
                                if (text) {
                                    e.currentTarget.value = '';
                                    void runCmd({ action: 'type', text });
                                }
                            }}
                        />
                    </div>
                ) : (
                    <div className="surface-empty-state desktop-browser-empty">
                        <span className="surface-empty-icon"><Globe size={20} aria-hidden="true" /></span>
                        <strong>{labels.surfaceBrowser}</strong>
                        <button
                            type="button"
                            className="settings-ghost-action"
                            disabled={busy}
                            onClick={() => void openOrNavigate('http://localhost:3000')}
                        >
                            <span dir="ltr">{labels.browserQuickLocalhost}</span>
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
