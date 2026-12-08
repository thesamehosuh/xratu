/**
 * Shared live browser host running inside Electron's main process.
 *
 * Uses a hidden, sandboxed, ephemeral-partition BrowserWindow so both the
 * user (Right Surface Panel `Browser [B]` tab) and the coding agent
 * (`browser_*` tools) inspect and control the EXACT SAME isolated page with
 * zero external Chrome download, zero persistent cookies, and strict URL +
 * offline policy enforcement via `packages/engine/src/browserPolicy.ts`.
 */

import { randomUUID } from 'node:crypto';
import { BrowserWindow, session, type NativeImage } from 'electron';
import { browserPoint, browserScrollDelta, browserUrl, browserViewport } from '../../packages/engine/src/browserPolicy';
import { isLoopbackUrl } from '../../packages/engine/src/networkPolicy';
import type {
    BrowserCommandInput,
    BrowserResultReply,
    BrowserScope,
    DesktopBrowserFrame,
    DesktopBrowserState,
} from '../shared/workflow-contracts';
import type { BrowserProxyRulesConfig } from './network-policy';

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const MAX_CONSOLE_ENTRIES = 25;
const MAX_FAILED_REQUESTS = 25;
const MAX_EVAL_BYTES = 64 * 1024;
const EVAL_TIMEOUT_MS = 15_000;
const PAINT_TIMEOUT_MS = 1_500;
const MAX_FRAME_BYTES = 4_500_000;

/**
 * In-page locator resolver supporting standard CSS selectors as well as:
 * - `role=button[name="Save"]` / `role=link`
 * - `button:has-text("Save")` / `:has-text("Save")`
 * - `text=Save` / `text="Save"`
 */
const LOCATOR_HELPER_JS = `
const __xratuVisible = (el) => el instanceof HTMLElement
    && el.getClientRects().length > 0
    && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
const __xratuName = (el) => {
    const refs = (el.getAttribute('aria-labelledby') || '').trim().split(/\\s+/);
    const labelledBy = refs.map(id => document.getElementById(id)?.textContent || '').join(' ').trim();
    const labels = Array.from(el.labels || [], label => label.textContent || '').join(' ').trim();
    return (labelledBy || el.getAttribute('aria-label') || labels
        || (el.matches('input[type="button"],input[type="submit"],input[type="reset"]') ? el.value : '')
        || el.innerText || el.getAttribute('title') || el.getAttribute('placeholder') || '').trim().replace(/\\s+/g, ' ');
};
const __xratuResolveLocator = (raw) => {
    const sel = String(raw || '').trim();
    if (!sel) return null;
    const textMatch = sel.match(/^text=(?:"([^"]*)"|'([^']*)'|(.+))$/i);
    if (textMatch) {
        const needle = (textMatch[1] ?? textMatch[2] ?? textMatch[3] ?? '').trim().toLowerCase();
        if (!needle) return null;
        const all = Array.from(document.querySelectorAll('a,button,label,input,textarea,select,[role],h1,h2,h3,h4,p,span,div,li'));
        return all.find((el) => __xratuVisible(el) && (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim().toLowerCase().includes(needle)) || null;
    }
    const roleMatch = sel.match(/^role=([a-z0-9_-]+)(?:\\[name=(?:"([^"]*)"|'([^']*)'|([^\\]]*))\\])?$/i);
    if (roleMatch) {
        const wantedRole = roleMatch[1].toLowerCase();
        const wantedName = (roleMatch[2] ?? roleMatch[3] ?? roleMatch[4] ?? '').trim().toLowerCase();
        const roleTagMap = { button: 'button,[role="button"],input[type="button"],input[type="submit"]', link: 'a,[role="link"]', textbox: 'input:not([type]),input:is([type=text],[type=email],[type=tel],[type=url],[type=password]),textarea,[contenteditable="true"],[role="textbox"]', heading: 'h1,h2,h3,h4,h5,h6,[role="heading"]', checkbox: 'input[type="checkbox"],[role="checkbox"]' };
        const q = roleTagMap[wantedRole] || ('[role="' + wantedRole + '"],' + wantedRole);
        const candidates = Array.from(document.querySelectorAll(q)).filter(__xratuVisible);
        if (!wantedName) return candidates[0] || null;
        return candidates.find((el) => {
            const label = __xratuName(el).toLowerCase();
            return label.includes(wantedName);
        }) || null;
    }
    const hasTextMatch = sel.match(/^(.*?):has-text\\((?:"([^"]*)"|'([^']*)')\\)$/i);
    if (hasTextMatch) {
        const base = (hasTextMatch[1] || '*').trim() || '*';
        const needle = (hasTextMatch[2] ?? hasTextMatch[3] ?? '').toLowerCase();
        let candidates = [];
        try { candidates = Array.from(document.querySelectorAll(base)); } catch { return null; }
        return candidates.find((el) => __xratuVisible(el) && (el.innerText || el.textContent || el.getAttribute('aria-label') || '').toLowerCase().includes(needle)) || null;
    }
    try {
        return document.querySelector(sel);
    } catch {
        return null;
    }
};
`;

export class DesktopBrowserHost {
    private win: BrowserWindow | null = null;
    private browserId = randomUUID().slice(0, 12);
    private partitionName = '';
    private viewport = { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
    private viewportMode: 'fill' | 'fixed' = 'fixed';
    private consoleErrors: string[] = [];
    private failedRequests: string[] = [];
    private lastError: string | undefined;
    private loading = false;
    private destroyed = false;
    private lastOffline = false;
    private proxyConfig: BrowserProxyRulesConfig = { mode: 'direct', routeLabel: 'direct' };

    constructor(
        private readonly onUpdate: (state: DesktopBrowserState, frame?: DesktopBrowserFrame, agentOpened?: true) => void,
    ) {}

    async setProxyConfig(config: BrowserProxyRulesConfig): Promise<void> {
        this.proxyConfig = { ...config };
        if (this.win && !this.win.isDestroyed()) {
            await this.applySessionProxy(this.win.webContents.session).catch(() => undefined);
            if (!this.destroyed) this.onUpdate(this.currentState());
        }
    }

    async setOffline(offline: boolean): Promise<void> {
        const enteringOffline = offline && !this.lastOffline;
        this.lastOffline = offline;
        if (!enteringOffline || !this.win || this.win.isDestroyed()) return;
        const wc = this.win.webContents;
        try {
            wc.stop();
        } catch {
            // ignore
        }
        await wc.session.closeAllConnections().catch(() => undefined);
        const currentUrl = wc.getURL();
        let isRemote = false;
        if (currentUrl) {
            try {
                const parsed = new URL(currentUrl);
                isRemote = ['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol) && !isLoopbackUrl(parsed);
            } catch {
                isRemote = false;
            }
        }
        if (isRemote && this.win && !this.win.isDestroyed()) {
            await this.win.loadURL('about:blank').catch(() => undefined);
            this.loading = false;
        }
        if (!this.destroyed) this.onUpdate(this.currentState());
    }

    private async applySessionProxy(ses: Electron.Session): Promise<void> {
        if (this.proxyConfig.mode === 'fixed_servers' && this.proxyConfig.proxyRules) {
            await ses.setProxy({
                mode: 'fixed_servers',
                proxyRules: this.proxyConfig.proxyRules,
                proxyBypassRules: this.proxyConfig.proxyBypassRules ?? '<local>;localhost;127.0.0.1;[::1]',
            });
        } else {
            await ses.setProxy({ mode: 'direct' });
        }
    }

    private currentState(): DesktopBrowserState {
        const alive = Boolean(this.win && !this.win.isDestroyed());
        const wc = alive ? this.win!.webContents : null;
        return {
            browserId: this.browserId,
            status: alive ? 'ready' : (this.lastError ? 'error' : 'closed'),
            url: wc?.getURL().slice(0, 8192) ?? '',
            title: wc?.getTitle().slice(0, 512) ?? '',
            loading: alive && this.loading,
            viewport: { ...this.viewport },
            viewportMode: this.viewportMode,
            consoleErrors: this.consoleErrors.slice(-MAX_CONSOLE_ENTRIES),
            failedRequests: this.failedRequests.slice(-MAX_FAILED_REQUESTS),
            proxyRoute: this.proxyConfig.routeLabel?.slice(0, 160),
            ...(this.lastError ? { error: this.lastError } : {}),
        };
    }

    private ensureWindow(): BrowserWindow {
        if (this.win && !this.win.isDestroyed()) return this.win;
        this.browserId = randomUUID().slice(0, 12);
        // Ephemeral in-memory partition (no `persist:` prefix) isolates cookies & storage from the app!
        this.partitionName = `xratu-shared-browser-${this.browserId}`;
        this.consoleErrors = [];
        this.failedRequests = [];
        this.lastError = undefined;

        const ses = session.fromPartition(this.partitionName, { cache: false });
        void this.applySessionProxy(ses).catch(() => undefined);
        ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
        ses.setPermissionCheckHandler(() => false);
        ses.on('will-download', (event) => event.preventDefault());
        ses.webRequest.onBeforeRequest((details, callback) => {
            try {
                const parsed = new URL(details.url);
                const allowedScheme = ['http:', 'https:', 'ws:', 'wss:', 'data:', 'blob:', 'about:'].includes(parsed.protocol);
                if (!allowedScheme) {
                    callback({ cancel: true });
                    return;
                }
                if (this.lastOffline && ['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol) && !isLoopbackUrl(parsed)) {
                    callback({ cancel: true });
                    return;
                }
                callback({});
            } catch {
                callback({ cancel: true });
            }
        });
        ses.webRequest.onErrorOccurred((details) => {
            if (details.error === 'net::ERR_ABORTED') return;
            this.failedRequests.push(`${details.method} ${details.url} (${details.error})`.slice(0, 500));
            if (this.failedRequests.length > MAX_FAILED_REQUESTS) this.failedRequests.shift();
        });

        const win = new BrowserWindow({
            width: this.viewport.width,
            height: this.viewport.height,
            show: false,
            paintWhenInitiallyHidden: true,
            backgroundColor: '#ffffff',
            webPreferences: {
                partition: this.partitionName,
                nodeIntegration: false,
                contextIsolation: true,
                sandbox: true,
                webviewTag: false,
                offscreen: true,
                backgroundThrottling: false,
            },
        });
        win.setContentSize(this.viewport.width, this.viewport.height);

        const wc = win.webContents;
        wc.setWindowOpenHandler(() => ({ action: 'deny' }));
        wc.on('will-navigate', (event, targetUrl) => {
            try {
                browserUrl(targetUrl, this.lastOffline);
            } catch {
                event.preventDefault();
            }
        });
        wc.on('console-message', (_ev, level, message, line, sourceId) => {
            if (level >= 2) {
                const entry = `[${level === 3 ? 'error' : 'warn'}] ${message}${sourceId ? ` (${sourceId}:${line})` : ''}`.slice(0, 500);
                this.consoleErrors.push(entry);
                if (this.consoleErrors.length > MAX_CONSOLE_ENTRIES) this.consoleErrors.shift();
            }
        });
        wc.on('did-start-loading', () => {
            this.loading = true;
            this.onUpdate(this.currentState());
        });
        wc.on('did-stop-loading', () => {
            this.loading = false;
            void this.captureFrame('image/jpeg').then((frame) => {
                if (!this.destroyed) this.onUpdate(this.currentState(), frame);
            }).catch(() => {
                if (!this.destroyed) this.onUpdate(this.currentState());
            });
        });
        wc.on('page-title-updated', () => {
            this.onUpdate(this.currentState());
        });
        win.on('closed', () => {
            if (this.win === win) {
                this.win = null;
                this.loading = false;
                if (!this.destroyed) this.onUpdate(this.currentState());
            }
        });

        this.win = win;
        return win;
    }

    private async captureFrame(mime: 'image/jpeg' | 'image/png' = 'image/jpeg'): Promise<DesktopBrowserFrame | undefined> {
        const win = this.win;
        if (!win || win.isDestroyed()) return undefined;
        const wc = win.webContents;
        // A hidden native window can stop delivering capturePage callbacks
        // after its first frame. Request a paint from the offscreen compositor.
        let cleanup: (() => void) | undefined;
        const image = await new Promise<NativeImage | undefined>((resolve) => {
            const onPaint = (_event: Electron.Event, _dirty: Electron.Rectangle, image: NativeImage) => {
                if (!image.isEmpty()) resolve(image);
            };
            const onDestroyed = () => resolve(undefined);
            const timer = setTimeout(onDestroyed, PAINT_TIMEOUT_MS);
            cleanup = () => {
                clearTimeout(timer);
                wc.removeListener('paint', onPaint);
                wc.removeListener('destroyed', onDestroyed);
            };
            wc.on('paint', onPaint);
            wc.once('destroyed', onDestroyed);
            wc.invalidate();
        }).finally(() => cleanup?.());
        if (!image || image.isEmpty() || this.win !== win) return undefined;
        let frame = image;
        let { width, height } = frame.getSize();
        if (width > 4096 || height > 4096) {
            frame = frame.resize(width >= height ? { width: 4096 } : { height: 4096 });
        }
        let buf = mime === 'image/png' ? frame.toPNG() : frame.toJPEG(78);
        if (buf.length > MAX_FRAME_BYTES) {
            mime = 'image/jpeg';
            buf = frame.toJPEG(65);
        }
        if (buf.length > MAX_FRAME_BYTES) return undefined;
        ({ width, height } = frame.getSize());
        return { browserId: this.browserId, width, height, mime, dataBase64: buf.toString('base64'), capturedAt: Date.now() };
    }

    private async buildSnapshotText(): Promise<string> {
        if (!this.win || this.win.isDestroyed()) return 'Browser is closed.';
        const data = await this.win.webContents.executeJavaScript(`(() => {
            ${LOCATOR_HELPER_JS}
            const title = document.title || '';
            const url = location.href || '';
            const text = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 8000);
            const items = [];
            const els = document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],h1,h2,h3');
            for (const el of Array.from(els).filter(__xratuVisible).slice(0, 80)) {
                const tag = el.tagName.toLowerCase();
                const role = el.getAttribute('role') || tag;
                const id = el.id ? '#' + el.id : '';
                const name = (__xratuName(el) || el.getAttribute('name') || '').slice(0, 80);
                if (name || id) items.push(\`[\${role}\${id}] \${name}\`);
            }
            return { title, url, text, items };
        })()`, true) as { title: string; url: string; text: string; items: string[] };

        const lines: string[] = [
            `URL: ${data.url}`,
            `Title: ${data.title}`,
            `Viewport: ${this.viewport.width}x${this.viewport.height}`,
        ];
        if (data.items.length) {
            lines.push('\nInteractive elements:\n' + data.items.map((item) => `- ${item}`).join('\n'));
        }
        if (data.text) {
            lines.push('\nVisible text:\n' + data.text);
        }
        if (this.consoleErrors.length) {
            lines.push('\nConsole errors:\n' + this.consoleErrors.slice(-10).join('\n'));
        }
        if (this.failedRequests.length) {
            lines.push('\nFailed requests:\n' + this.failedRequests.slice(-10).join('\n'));
        }
        return lines.join('\n').slice(0, 32_000);
    }

    private complete(frame?: DesktopBrowserFrame, output?: Pick<BrowserResultReply, 'snapshotText' | 'evalResult'>): BrowserResultReply {
        this.lastError = undefined;
        const state = this.currentState();
        this.onUpdate(state, frame);
        return { status: 'browserResult', state, ...output, ...(frame ? { frame } : {}) };
    }

    async execute(cmd: BrowserCommandInput, offline: boolean, agent = false): Promise<BrowserResultReply> {
        this.lastOffline = offline;
        try {
            if (cmd.action === 'status') {
                const frame = this.win && !this.win.isDestroyed() ? await this.captureFrame('image/jpeg') : undefined;
                return { status: 'browserResult', state: this.currentState(), ...(frame ? { frame } : {}) };
            }

            if (cmd.action === 'close') {
                await this.close();
                return { status: 'browserResult', state: this.currentState() };
            }

            if (cmd.action === 'open' || cmd.action === 'navigate') {
                const safeUrl = browserUrl(cmd.url, offline);
                const win = this.ensureWindow();
                await this.applySessionProxy(win.webContents.session).catch(() => undefined);
                this.lastError = undefined;
                this.loading = true;
                this.onUpdate(this.currentState(), undefined, agent ? true : undefined);
                await win.loadURL(safeUrl);
                this.loading = false;
                return this.complete(await this.captureFrame('image/jpeg'));
            }

            if (!this.win || this.win.isDestroyed()) {
                return {
                    status: 'browserResult',
                    state: this.currentState(),
                    error: 'Browser is not open. Call browser_open first.',
                };
            }
            const wc = this.win.webContents;
            this.lastError = undefined;

            if (cmd.action === 'back') {
                if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
                await new Promise((r) => setTimeout(r, 180));
            } else if (cmd.action === 'forward') {
                if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
                await new Promise((r) => setTimeout(r, 180));
            } else if (cmd.action === 'reload') {
                wc.reload();
                await new Promise((r) => setTimeout(r, 220));
            } else if (cmd.action === 'resize') {
                const dims = browserViewport(cmd.width, cmd.height);
                this.viewport = dims;
                this.viewportMode = cmd.mode ?? 'fixed';
                this.win.setContentSize(dims.width, dims.height);
                await new Promise((r) => setTimeout(r, 80));
            } else if (cmd.action === 'click') {
                if (cmd.locator) {
                    const sel = JSON.stringify(cmd.locator);
                    const clicked = await wc.executeJavaScript(`(() => {
                        ${LOCATOR_HELPER_JS}
                        const el = __xratuResolveLocator(${sel});
                        if (!__xratuVisible(el) || el.matches(':disabled') || el.closest('[inert], [aria-disabled=true]')) return false;
                        el.scrollIntoView({ block: 'center' });
                        el.click();
                        return true;
                    })()`, true);
                    if (!clicked) throw new Error(`No visible, enabled element matched locator: ${cmd.locator}`);
                } else {
                    const pt = browserPoint(cmd.x, cmd.y, this.viewport);
                    wc.sendInputEvent({ type: 'mouseDown', x: Math.round(pt.x), y: Math.round(pt.y), button: 'left', clickCount: 1 });
                    wc.sendInputEvent({ type: 'mouseUp', x: Math.round(pt.x), y: Math.round(pt.y), button: 'left', clickCount: 1 });
                }
                await new Promise((r) => setTimeout(r, 120));
            } else if (cmd.action === 'fill') {
                if (!cmd.locator) throw new Error('locator is required for fill.');
                const sel = JSON.stringify(cmd.locator);
                const val = JSON.stringify(cmd.text ?? '');
                const ok = await wc.executeJavaScript(`(() => {
                    ${LOCATOR_HELPER_JS}
                    const el = __xratuResolveLocator(${sel});
                    if (!__xratuVisible(el) || el.matches(':disabled,[readonly],input[type=hidden],input[type=file]')
                        || el.closest('[inert], [aria-disabled=true]')) return false;
                    el.scrollIntoView({ block: 'center' });
                    el.focus();
                    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
                        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                        if (setter) setter.call(el, ${val});
                        else el.value = ${val};
                        el.dispatchEvent(new Event('input', { bubbles: true }));
                        el.dispatchEvent(new Event('change', { bubbles: true }));
                        return true;
                    }
                    if (el instanceof HTMLSelectElement) {
                        el.value = ${val};
                        el.dispatchEvent(new Event('input', { bubbles: true }));
                        el.dispatchEvent(new Event('change', { bubbles: true }));
                        return true;
                    }
                    if (el.isContentEditable) {
                        el.textContent = ${val};
                        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${val}, inputType: 'insertText' }));
                        return true;
                    }
                    return false;
                })()`, true);
                if (!ok) throw new Error(`No editable element matched locator: ${cmd.locator}`);
                await new Promise((r) => setTimeout(r, 80));
            } else if (cmd.action === 'type') {
                if (cmd.text) await wc.insertText(cmd.text);
                await new Promise((r) => setTimeout(r, 80));
            } else if (cmd.action === 'press') {
                const key = cmd.key?.trim();
                if (!key) throw new Error('key is required.');
                const parts = key.split('+');
                const keyCode = parts.pop() || key;
                const modMap: Record<string, 'shift' | 'control' | 'alt' | 'meta'> = {
                    shift: 'shift',
                    control: 'control',
                    ctrl: 'control',
                    alt: 'alt',
                    option: 'alt',
                    meta: 'meta',
                    cmd: 'meta',
                    command: 'meta',
                };
                const modifiers = parts
                    .map((p) => modMap[p.trim().toLowerCase()])
                    .filter((m): m is 'shift' | 'control' | 'alt' | 'meta' => Boolean(m));
                wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
                if (keyCode.length === 1 && !modifiers.includes('control') && !modifiers.includes('meta') && !modifiers.includes('alt')) {
                    wc.sendInputEvent({ type: 'char', keyCode, modifiers });
                }
                wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
                await new Promise((r) => setTimeout(r, 80));
            } else if (cmd.action === 'scroll') {
                const { deltaX, deltaY } = browserScrollDelta(cmd.deltaX, cmd.deltaY);
                const pt = cmd.x !== undefined || cmd.y !== undefined
                    ? browserPoint(cmd.x ?? Math.floor(this.viewport.width / 2), cmd.y ?? Math.floor(this.viewport.height / 2), this.viewport)
                    : { x: Math.floor(this.viewport.width / 2), y: Math.floor(this.viewport.height / 2) };
                wc.sendInputEvent({ type: 'mouseWheel', x: Math.round(pt.x), y: Math.round(pt.y), deltaX: -deltaX, deltaY: -deltaY });
                await new Promise((r) => setTimeout(r, 100));
            } else if (cmd.action === 'waitFor') {
                const timeoutMs = Math.max(100, Math.min(30_000, Math.round(cmd.timeoutMs ?? 10_000)));
                const hasCond = Boolean(cmd.locator?.trim() || cmd.text?.trim() || cmd.urlIncludes?.trim());
                if (!hasCond) throw new Error('Provide at least one of locator, text, or url_includes for browser_wait_for.');
                const deadline = Date.now() + timeoutMs;
                const loc = cmd.locator?.trim() ? JSON.stringify(cmd.locator.trim()) : 'null';
                const txt = cmd.text?.trim() ? JSON.stringify(cmd.text.trim()) : 'null';
                const urlSub = cmd.urlIncludes?.trim() ?? '';
                let matched = false;
                while (Date.now() <= deadline) {
                    if (!this.win || this.win.isDestroyed()) throw new Error('Browser closed while waiting.');
                    const urlOk = !urlSub || (wc.getURL() || '').includes(urlSub);
                    if (urlOk) {
                        const domOk = await wc.executeJavaScript(`(() => {
                            ${LOCATOR_HELPER_JS}
                            const loc = ${loc};
                            const txt = ${txt};
                            if (loc && !__xratuResolveLocator(loc)) return false;
                            if (txt && !(document.body?.innerText || '').includes(txt)) return false;
                            return true;
                        })()`, true).catch(() => false);
                        if (domOk) { matched = true; break; }
                    }
                    await new Promise((r) => setTimeout(r, 150));
                }
                if (!matched) {
                    throw new Error(`Timed out after ${timeoutMs}ms waiting for browser condition.`);
                }
            } else if (cmd.action === 'snapshot') {
                const snapshotText = await this.buildSnapshotText();
                return this.complete(await this.captureFrame('image/jpeg'), { snapshotText });
            } else if (cmd.action === 'screenshot') {
                const frame = await this.captureFrame('image/png');
                if (!frame) throw new Error('No browser frame was available.');
                return this.complete(frame);
            } else if (cmd.action === 'evaluate') {
                if (!cmd.expression?.trim()) throw new Error('expression is required.');
                let evalTimer: ReturnType<typeof setTimeout> | undefined;
                const raw = await Promise.race([
                    wc.executeJavaScript(cmd.expression, true),
                    new Promise<never>((_res, rej) => {
                        evalTimer = setTimeout(() => rej(new Error(`browser_evaluate timed out after ${EVAL_TIMEOUT_MS / 1000}s.`)), EVAL_TIMEOUT_MS);
                    }),
                ]).finally(() => { if (evalTimer) clearTimeout(evalTimer); });
                const serialized = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2) ?? String(raw);
                if (Buffer.byteLength(serialized, 'utf8') > MAX_EVAL_BYTES) {
                    throw new Error('Browser evaluation result exceeds 64 KiB. Return a smaller value or page through the result.');
                }
                return this.complete(await this.captureFrame('image/jpeg'), { evalResult: serialized });
            }

            return this.complete(await this.captureFrame('image/jpeg'));
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.lastError = msg.slice(0, 512);
            const state = this.currentState();
            this.onUpdate(state);
            return { status: 'browserResult', state, error: this.lastError };
        }
    }

    async close(): Promise<void> {
        const win = this.win;
        this.win = null;
        this.loading = false;
        this.lastError = undefined;
        if (win && !win.isDestroyed()) {
            try {
                await win.webContents.session.clearStorageData();
            } catch {
                // Ignore cleanup error during shutdown.
            }
            win.destroy();
        }
        if (!this.destroyed) this.onUpdate(this.currentState());
    }

    async shutdown(): Promise<void> {
        this.destroyed = true;
        await this.close();
    }
}

/** The renderer and agent share the browser belonging to the same thread. */
export class DesktopBrowserSessions {
    private readonly hosts = new Map<string, DesktopBrowserHost>();
    private proxyConfig: BrowserProxyRulesConfig = { mode: 'direct', routeLabel: 'direct' };
    private offline = false;

    constructor(private readonly onUpdate: (
        state: DesktopBrowserState, frame?: DesktopBrowserFrame, scope?: BrowserScope, agentOpened?: true,
    ) => void) {}

    async execute(command: BrowserCommandInput, offline: boolean, agent = false): Promise<BrowserResultReply> {
        const effectiveOffline = this.offline || offline;
        const { scope } = command;
        const key = scope ? `${scope.projectId}:${scope.sessionId}` : '';
        let host = this.hosts.get(key);
        if (!host) {
            host = new DesktopBrowserHost((state, frame, agentOpened) => this.onUpdate(state, frame, scope, agentOpened));
            this.hosts.set(key, host);
            void host.setProxyConfig(this.proxyConfig);
            void host.setOffline(effectiveOffline);
        }
        return host.execute(command, effectiveOffline, agent);
    }

    async setOffline(offline: boolean): Promise<void> {
        this.offline = offline;
        await Promise.all([...this.hosts.values()].map((host) => host.setOffline(offline)));
    }

    async setProxyConfig(config: BrowserProxyRulesConfig): Promise<void> {
        this.proxyConfig = config;
        await Promise.all([...this.hosts.values()].map((host) => host.setProxyConfig(config)));
    }

    async shutdown(): Promise<void> {
        await Promise.all([...this.hosts.values()].map((host) => host.shutdown()));
        this.hosts.clear();
    }
}
