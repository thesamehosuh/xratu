/**
 * Zero-dependency MCP JSON-RPC 2.0 client and external server manager.
 *
 * Adapted from ~/Projects/xratu/src/externalMcp.ts@3c14c42 without VS Code or
 * external SDK dependencies:
 * - Stdio transport (newline-delimited JSON-RPC + cross-platform process-tree cleanup)
 * - Streamable HTTP transport (Mcp-Session-Id, JSON + SSE responses, proxy routing, cleartext guard)
 * - Legacy SSE transport (GET endpoint discovery + POST JSON-RPC + proxy routing)
 * - Namespaced tools: mcp__<server>__<tool> with per-turn config-hash binding
 */

import * as cp from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mcpCleartextHeadersError } from '../endpointGuard';
import { mapMcpToolResult, type ExternalToolResult } from '../mcpToolContent';
import { normalizeProxyRoute, type ProxyRouteMode } from '../network/proxy';
import { isLoopbackUrl, isOfflineMode } from '../networkPolicy';
import { proxyFetch } from '../proxyFetch';
import { killPids, killTree, snapshotTree } from '../tooling/processTree';
import {
    bindMcpSecretContext,
    getMcpSecretContext,
    resolveMcpRuntimeDestination,
    resolveMcpTransport,
    validateMcpSecretRefs,
    type McpSecretContext,
} from './mcpConfigStore';

export const EXTERNAL_PREFIX = 'mcp__';
const MAX_WIRE_TOOL_NAME_LEN = 64;
const VALID_WIRE_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Sanitize an external MCP tool's namespaced wire name so it always conforms
 * to OpenAI / Anthropic / Gemini tool-name requirements (`^[a-zA-Z0-9_-]{1,64}$`).
 * Clean short names stay verbatim (`mcp__<server>__<tool>`); names with invalid
 * characters or length > 64 receive a deterministic 8-hex-char hash suffix.
 */
export function sanitizeMcpWireName(serverName: string, toolName: string): string {
    const raw = `${EXTERNAL_PREFIX}${serverName}__${toolName}`;
    if (VALID_WIRE_TOOL_NAME_RE.test(raw)) return raw;
    const cleanServer = serverName.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'srv';
    const cleanTool = toolName.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'tool';
    const digest = createHash('sha256').update(`${serverName}\0${toolName}`).digest('hex').slice(0, 8);
    const suffix = `_${digest}`;
    const maxBody = MAX_WIRE_TOOL_NAME_LEN - EXTERNAL_PREFIX.length - suffix.length;
    const body = `${cleanServer}__${cleanTool}`.slice(0, Math.max(1, maxBody)).replace(/_+$/, '') || 't';
    return `${EXTERNAL_PREFIX}${body}${suffix}`;
}

function disambiguatedMcpWireName(serverName: string, toolName: string, attempt = 0): string {
    const cleanServer = serverName.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'srv';
    const cleanTool = toolName.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'tool';
    const seed = attempt === 0
        ? JSON.stringify([serverName, toolName])
        : JSON.stringify([serverName, toolName, attempt]);
    const digest = createHash('sha256').update(seed).digest('hex').slice(0, 10);
    const suffix = `_${digest}`;
    const maxBody = MAX_WIRE_TOOL_NAME_LEN - EXTERNAL_PREFIX.length - suffix.length;
    const body = `${cleanServer}__${cleanTool}`.slice(0, Math.max(1, maxBody)).replace(/_+$/, '') || 't';
    return `${EXTERNAL_PREFIX}${body}${suffix}`;
}

/**
 * Resolve any wire-name collisions across servers/tools deterministically so
 * distinct `(serverName, originalName)` pairs never share a wire tool name.
 */
export function assignCollisionFreeWireNames(tools: readonly AggregatedTool[]): AggregatedTool[] {
    const counts = new Map<string, Set<string>>();
    for (const tool of tools) {
        const base = sanitizeMcpWireName(tool.serverName, tool.originalName);
        const pairKey = JSON.stringify([tool.serverName, tool.originalName]);
        let set = counts.get(base);
        if (!set) {
            set = new Set();
            counts.set(base, set);
        }
        set.add(pairKey);
    }

    const used = new Set<string>();
    const assignedByPair = new Map<string, string>();
    // Reserve all non-colliding base names first so disambiguated names cannot collide with them.
    for (const [base, pairs] of counts.entries()) {
        if (pairs.size === 1) used.add(base);
    }

    return tools.map((tool) => {
        const pairKey = JSON.stringify([tool.serverName, tool.originalName]);
        const existing = assignedByPair.get(pairKey);
        if (existing) return existing === tool.name ? tool : { ...tool, name: existing };

        const base = sanitizeMcpWireName(tool.serverName, tool.originalName);
        const pairs = counts.get(base);
        let wireName = base;
        if (!pairs || pairs.size > 1) {
            let attempt = 0;
            do {
                wireName = disambiguatedMcpWireName(tool.serverName, tool.originalName, attempt++);
            } while (used.has(wireName));
            used.add(wireName);
        }
        assignedByPair.set(pairKey, wireName);
        return wireName === tool.name ? tool : { ...tool, name: wireName };
    });
}

function asJsonRpcResponse(raw: unknown): JsonRpcResponse | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return raw as JsonRpcResponse;
}

function formatJsonRpcError(err: unknown): string {
    if (err && typeof err === 'object' && !Array.isArray(err)) {
        const rec = err as { message?: unknown; code?: unknown };
        if (typeof rec.message === 'string' && rec.message) return rec.message;
        if (rec.code !== undefined && rec.code !== null) return `MCP error ${String(rec.code)}`;
    } else if (typeof err === 'string' && err) {
        return err;
    }
    return 'MCP error';
}

export function validateSsePostEndpoint(baseUrl: string, rawEndpoint: string, headerCount: number): string {
    let base: URL;
    let target: URL;
    try {
        base = new URL(baseUrl);
        target = new URL(rawEndpoint, base);
    } catch {
        throw new Error('SSE server emitted an invalid endpoint URL.');
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        throw new Error(`SSE endpoint protocol "${target.protocol}" is not allowed.`);
    }
    if (target.username || target.password) {
        throw new Error('SSE endpoint URL must not contain embedded credentials.');
    }
    if (target.origin !== base.origin) {
        throw new Error(`SSE endpoint origin "${target.origin}" does not match configured server origin "${base.origin}".`);
    }
    const targetHref = target.toString();
    if (isOfflineMode() && !isLoopbackUrl(targetHref)) {
        throw new Error('Offline mode blocks remote MCP servers.');
    }
    const cleartextErr = mcpCleartextHeadersError(targetHref, headerCount);
    if (cleartextErr) throw new Error(cleartextErr);
    return targetHref;
}

/** Resolve a Windows cmd.exe argument safely so spaces/metacharacters survive `cmd.exe /c`. */
function quoteCmdArg(arg: string): string {
    if (!arg) return '""';
    if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
    return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * On Windows, npm-installed CLI binaries are `.cmd` shims wrapping `node <script>`.
 * Parsing the shim directly lets us spawn `node.exe` without `cmd.exe`, avoiding
 * shell metacharacter mangling and the 8 KB `cmd.exe` command-line limit.
 */
function unwrapWindowsCmdShim(cmd: string, args: string[]): { file: string; args: string[]; shell: boolean } {
    if (process.platform !== 'win32') return { file: cmd, args, shell: false };
    const ext = path.extname(cmd).toLowerCase();
    if (ext === '.exe' || ext === '.com') return { file: cmd, args, shell: false };
    let resolvedCmd = cmd;
    if (!/[\\/]/.test(cmd) && !ext) {
        const pathDirs = (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter(Boolean);
        for (const dir of pathDirs) {
            for (const candidateExt of ['.exe', '.cmd', '.bat']) {
                const candidate = path.join(dir, `${cmd}${candidateExt}`);
                if (fs.existsSync(candidate)) {
                    resolvedCmd = candidate;
                    break;
                }
            }
            if (resolvedCmd !== cmd) break;
        }
    }
    if (/\.exe$/i.test(resolvedCmd)) return { file: resolvedCmd, args, shell: false };
    if (/\.cmd$/i.test(resolvedCmd) && fs.existsSync(resolvedCmd)) {
        try {
            const text = fs.readFileSync(resolvedCmd, 'utf8');
            const match = text.match(/"%dp0%\\([^"\r\n]+\.(?:js|cjs|mjs))"/i)
                ?? text.match(/"%~dp0\\([^"\r\n]+\.(?:js|cjs|mjs))"/i);
            if (match?.[1]) {
                const scriptPath = path.resolve(path.dirname(resolvedCmd), match[1]);
                if (fs.existsSync(scriptPath)) {
                    const nodeExe = path.join(path.dirname(resolvedCmd), 'node.exe');
                    const runtime = fs.existsSync(nodeExe) ? nodeExe : process.execPath;
                    return { file: runtime, args: [scriptPath, ...args], shell: false };
                }
            }
        } catch {
            // Fall through to cmd.exe invocation below.
        }
    }
    const comspec = process.env.ComSpec?.trim() || 'cmd.exe';
    const cmdLine = [quoteCmdArg(resolvedCmd), ...args.map(quoteCmdArg)].join(' ');
    const winCmd = cmdLine.startsWith('"') && cmdLine.endsWith('"') ? `"${cmdLine}"` : cmdLine;
    return { file: comspec, args: ['/d', '/s', '/c', winCmd], shell: false };
}
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_TOOL_LIST_PAGES = 64;
const MAX_DISCOVERED_TOOLS = 4096;
const MCP_PROTOCOL_VERSION = '2025-03-26';

export type McpTransportType = 'stdio' | 'websocket' | 'streamableHttp' | 'sse';
export type McpConfigSource = 'global' | 'workspace';
export type ExternalServerState = 'disabled' | 'connected' | 'error' | 'unconfigured';

export interface ExternalServerConfig {
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
    url?: string;
    type?: McpTransportType;
    headers?: Record<string, string>;
    disabled?: boolean;
    proxy?: string;
    autoApprove?: string[];
    timeoutMs?: number;
    connectTimeoutMs?: number;
}

export interface LoadedMcpConfig {
    servers: Record<string, ExternalServerConfig>;
    sources: Record<string, McpConfigSource>;
    globalPath: string;
    workspacePath: string | null;
    shadowedGlobalEntries: Record<string, ExternalServerConfig>;
}

export interface ExternalServerStatus {
    name: string;
    transport: McpTransportType | 'unknown';
    state: ExternalServerState;
    toolCount: number | null;
    tools?: string[];
    lastError: string | null;
    source: McpConfigSource;
}

export interface AggregatedTool {
    name: string;
    originalName: string;
    serverName: string;
    description: string;
    inputSchema: Record<string, unknown>;
    autoApprove: boolean;
    serverConfigHash?: string;
}

interface JsonRpcResponse {
    jsonrpc?: string;
    id?: number | string | null;
    result?: unknown;
    error?: { code?: number; message?: string; data?: unknown };
}

interface McpConnection {
    request(method: string, params?: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<unknown>;
    notify(method: string, params?: Record<string, unknown>): Promise<void>;
    close(): Promise<void>;
}

function serverConfigHash(cfg: ExternalServerConfig, source: string): string {
    return createHash('sha256').update(JSON.stringify([source, cfg])).digest('hex');
}

function textErrorResult(text: string): ExternalToolResult {
    return { text, images: [], isError: true };
}

class StdioMcpConnection implements McpConnection {
    private nextId = 1;
    private buffer = '';
    private stderrTail = '';
    private closed = false;
    private readonly pending = new Map<number, {
        resolve: (value: unknown) => void;
        reject: (reason: Error) => void;
        timer: ReturnType<typeof setTimeout>;
    }>();
    private readonly child: cp.ChildProcess;

    constructor(
        cfg: ExternalServerConfig,
        buildStdioEnv?: (baseEnv: NodeJS.ProcessEnv, route?: string) => NodeJS.ProcessEnv,
    ) {
        const baseEnv = buildStdioEnv ? buildStdioEnv(process.env, cfg.proxy) : { ...process.env };
        const dest = resolveMcpRuntimeDestination(cfg);
        if (dest.transport !== 'stdio' || !dest.command) {
            throw new Error('Missing stdio command.');
        }
        const spawnSpec = unwrapWindowsCmdShim(dest.command, dest.args);
        const isWin = process.platform === 'win32';
        this.child = cp.spawn(spawnSpec.file, spawnSpec.args, {
            cwd: dest.cwd ?? undefined,
            env: { ...baseEnv, ...(cfg.env ?? {}) },
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: !isWin,
            windowsHide: true,
            windowsVerbatimArguments: isWin && /cmd\.exe$/i.test(spawnSpec.file),
        });
        this.child.stdin?.on('error', () => undefined);

        this.child.stdout?.on('data', (chunk: Buffer) => {
            try {
                this.buffer += chunk.toString('utf8');
                let idx: number;
                while ((idx = this.buffer.indexOf('\n')) !== -1) {
                    const line = this.buffer.slice(0, idx).replace(/\r$/, '').trim();
                    this.buffer = this.buffer.slice(idx + 1);
                    if (!line) continue;
                    try {
                        this.handleLine(line);
                    } catch {
                        // Contain malformed protocol payloads inside the connection handler.
                    }
                }
            } catch {
                // Never allow stdout event callbacks to throw uncaught exceptions.
            }
        });

        this.child.stderr?.on('data', (chunk: Buffer) => {
            this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-1024);
        });

        const failAll = (reason: string) => {
            this.closed = true;
            const detail = this.stderrTail.trim();
            const message = detail ? `${reason}: ${detail}` : reason;
            for (const entry of this.pending.values()) {
                clearTimeout(entry.timer);
                entry.reject(new Error(message));
            }
            this.pending.clear();
        };

        this.child.on('error', (err) => failAll(`MCP stdio process failed (${err.message})`));
        this.child.on('exit', (code, sig) => failAll(`MCP stdio process exited (${sig ?? code ?? 'closed'})`));
    }

    private handleLine(line: string): void {
        let raw: unknown;
        try {
            raw = JSON.parse(line);
        } catch {
            return;
        }
        const msg = asJsonRpcResponse(raw);
        if (!msg || typeof msg.id !== 'number') return;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error !== undefined && msg.error !== null) {
            entry.reject(new Error(formatJsonRpcError(msg.error)));
        } else {
            entry.resolve(msg.result);
        }
    }

    request(method: string, params?: Record<string, unknown>, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
        if (this.closed || !this.child.stdin || this.child.stdin.destroyed) {
            return Promise.reject(new Error('MCP stdio transport is closed'));
        }
        const id = this.nextId++;
        const payload = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }) + '\n';
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                const entry = this.pending.get(id);
                if (!entry) return;
                this.pending.delete(id);
                clearTimeout(entry.timer);
                reject(new Error('MCP call aborted'));
            };
            if (signal?.aborted) {
                reject(new Error('MCP call aborted'));
                return;
            }
            signal?.addEventListener('abort', onAbort, { once: true });
            const timer = setTimeout(() => {
                this.pending.delete(id);
                signal?.removeEventListener('abort', onAbort);
                reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs > 0 ? timeoutMs : 120_000);
            this.pending.set(id, {
                resolve: (value) => {
                    signal?.removeEventListener('abort', onAbort);
                    resolve(value);
                },
                reject: (err) => {
                    signal?.removeEventListener('abort', onAbort);
                    reject(err);
                },
                timer,
            });
            try {
                this.child.stdin!.write(payload);
            } catch (err) {
                const entry = this.pending.get(id);
                if (entry) {
                    this.pending.delete(id);
                    clearTimeout(entry.timer);
                }
                signal?.removeEventListener('abort', onAbort);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }

    async notify(method: string, params?: Record<string, unknown>): Promise<void> {
        if (this.closed || !this.child.stdin || this.child.stdin.destroyed) return;
        const payload = JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) + '\n';
        try {
            this.child.stdin.write(payload);
        } catch {
            // Best effort notification.
        }
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        const pid = this.child.pid;
        const descendants = pid ? snapshotTree(pid) : [];
        if (pid) await killTree(pid);
        try { this.child.stdin?.end(); } catch { /* ignore */ }
        killPids(descendants);
        for (const entry of this.pending.values()) {
            clearTimeout(entry.timer);
            entry.reject(new Error('MCP connection closed'));
        }
        this.pending.clear();
    }
}

function extractMatchingSseBlock(block: string, expectedId: number): JsonRpcResponse | null {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
        }
    }
    if (!dataLines.length) return null;
    try {
        const parsed = asJsonRpcResponse(JSON.parse(dataLines.join('\n')));
        if (parsed && parsed.id === expectedId && ('result' in parsed || 'error' in parsed)) {
            return parsed;
        }
    } catch {
        // Ignore non-JSON SSE events.
    }
    return null;
}

async function parseSseJsonRpcResponse(
    response: Response,
    expectedId: number,
    signal?: AbortSignal,
): Promise<JsonRpcResponse | null> {
    if (!response.body) {
        const text = await response.text();
        for (const block of text.split(/\r?\n\r?\n/)) {
            const match = extractMatchingSseBlock(block, expectedId);
            if (match) return match;
        }
        return null;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const onAbort = () => { void reader.cancel().catch(() => undefined); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
        for (;;) {
            if (signal?.aborted) throw new Error('MCP call aborted');
            const { value, done } = await reader.read();
            if (done) break;
            if (value) buffer += decoder.decode(value, { stream: true });
            let sepMatch: RegExpExecArray | null;
            while ((sepMatch = /\r?\n\r?\n/.exec(buffer)) !== null) {
                const block = buffer.slice(0, sepMatch.index);
                buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
                const match = extractMatchingSseBlock(block, expectedId);
                if (match) return match;
            }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
            const match = extractMatchingSseBlock(buffer, expectedId);
            if (match) return match;
        }
        return null;
    } finally {
        signal?.removeEventListener('abort', onAbort);
        await reader.cancel().catch(() => undefined);
        try { reader.releaseLock(); } catch { /* already released */ }
    }
}

class StreamableHttpMcpConnection implements McpConnection {
    private nextId = 1;
    private sessionId: string | null = null;

    constructor(
        private readonly url: string,
        private readonly headers: Record<string, string>,
        private readonly proxyRoute: string | undefined,
        private readonly getDispatcher?: (url: string, route?: string) => unknown,
    ) {}

    private buildInit(body: string, signal: AbortSignal): RequestInit & { dispatcher?: unknown } {
        const hdrs: Record<string, string> = {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...this.headers,
        };
        if (this.sessionId) hdrs['Mcp-Session-Id'] = this.sessionId;
        const init: RequestInit & { dispatcher?: unknown } = {
            method: 'POST',
            headers: hdrs,
            body,
            signal,
        };
        if (Object.keys(this.headers).length > 0) init.redirect = 'error';
        const dispatcher = this.getDispatcher?.(this.url, this.proxyRoute);
        if (dispatcher) init.dispatcher = dispatcher;
        return init;
    }

    async request(method: string, params?: Record<string, unknown>, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
        const id = this.nextId++;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs > 0 ? timeoutMs : 120_000);
        const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        try {
            const body = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
            const response = await proxyFetch(this.url, this.buildInit(body, combined));
            const sid = response.headers.get('mcp-session-id');
            if (sid) this.sessionId = sid;
            if (!response.ok) {
                const detail = (await response.text().catch(() => '')).trim().slice(0, 240);
                throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
            }
            const ct = (response.headers.get('content-type') ?? '').toLowerCase();
            let parsed: JsonRpcResponse | null;
            if (ct.includes('text/event-stream')) {
                parsed = await parseSseJsonRpcResponse(response, id, combined);
                if (!parsed) throw new Error(`Missing matching MCP response for "${method}" (expected id ${id})`);
            } else {
                const rawJson = await response.json();
                parsed = asJsonRpcResponse(rawJson);
                if (!parsed || parsed.id !== id || !('result' in parsed || 'error' in parsed)) {
                    throw new Error(`Mismatched or malformed MCP response for "${method}" (expected id ${id})`);
                }
            }
            if (parsed.error !== undefined && parsed.error !== null) {
                throw new Error(formatJsonRpcError(parsed.error));
            }
            return parsed.result;
        } finally {
            clearTimeout(timer);
        }
    }

    async notify(method: string, params?: Record<string, unknown>): Promise<void> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5_000);
        try {
            const body = JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
            await proxyFetch(this.url, this.buildInit(body, controller.signal));
        } catch {
            // Notifications are best effort.
        } finally {
            clearTimeout(timer);
        }
    }

    async close(): Promise<void> {
        if (!this.sessionId) return;
        const sid = this.sessionId;
        this.sessionId = null;
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 3_000);
            try {
                const init: RequestInit & { dispatcher?: unknown } = {
                    method: 'DELETE',
                    headers: { ...this.headers, 'Mcp-Session-Id': sid },
                    signal: controller.signal,
                };
                if (Object.keys(this.headers).length > 0) init.redirect = 'error';
                const dispatcher = this.getDispatcher?.(this.url, this.proxyRoute);
                if (dispatcher) init.dispatcher = dispatcher;
                await proxyFetch(this.url, init);
            } finally {
                clearTimeout(timer);
            }
        } catch {
            // Ignore cleanup failure.
        }
    }
}

class LegacySseMcpConnection implements McpConnection {
    private nextId = 1;
    private postUrl: string | null = null;
    private readonly abort = new AbortController();
    private activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    private readonly pending = new Map<number, {
        resolve: (value: unknown) => void;
        reject: (reason: Error) => void;
    }>();

    constructor(
        private readonly url: string,
        private readonly headers: Record<string, string>,
        private readonly proxyRoute: string | undefined,
        private readonly getDispatcher?: (url: string, route?: string) => unknown,
    ) {}

    async open(timeoutMs: number): Promise<void> {
        const effectiveTimeout = timeoutMs > 0 ? timeoutMs : CONNECT_TIMEOUT_MS;
        const controller = new AbortController();
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        let timedOut = false;

        let endpointSettled = false;
        let resolveEndpoint!: () => void;
        let rejectEndpoint!: (reason: Error) => void;
        const endpointPromise = new Promise<void>((res, rej) => {
            resolveEndpoint = () => {
                if (endpointSettled) return;
                endpointSettled = true;
                res();
            };
            rejectEndpoint = (err: Error) => {
                if (endpointSettled) return;
                endpointSettled = true;
                rej(err);
            };
        });
        endpointPromise.catch(() => undefined);

        // Single shared deadline covering BOTH the initial GET headers fetch
        // AND waiting for the SSE `endpoint` event.
        const deadlineTimer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            this.abort.abort();
            if (reader) {
                void reader.cancel().catch(() => undefined);
            }
            rejectEndpoint(new Error('SSE server did not emit endpoint event'));
        }, effectiveTimeout);

        const init: RequestInit & { dispatcher?: unknown } = {
            method: 'GET',
            headers: { Accept: 'text/event-stream', ...this.headers },
            signal: AbortSignal.any([this.abort.signal, controller.signal]),
        };
        if (Object.keys(this.headers).length > 0) init.redirect = 'error';
        const dispatcher = this.getDispatcher?.(this.url, this.proxyRoute);
        if (dispatcher) init.dispatcher = dispatcher;

        let response: Response;
        try {
            response = await proxyFetch(this.url, init);
        } catch (err) {
            clearTimeout(deadlineTimer);
            await this.close().catch(() => undefined);
            if (timedOut) throw new Error('SSE connect timed out');
            throw err;
        }
        if (timedOut) {
            clearTimeout(deadlineTimer);
            await response.body?.cancel().catch(() => undefined);
            await this.close().catch(() => undefined);
            throw new Error('SSE connect timed out');
        }
        if (!response.ok || !response.body) {
            clearTimeout(deadlineTimer);
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`SSE connect failed with HTTP ${response.status}`);
        }

        reader = response.body.getReader();
        this.activeReader = reader;
        const decoder = new TextDecoder();
        let buffer = '';
        const activeReader = reader;

        void (async () => {
            try {
                while (!this.abort.signal.aborted) {
                    const { value, done } = await activeReader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true });
                    let sepMatch: RegExpExecArray | null;
                    while ((sepMatch = /\r?\n\r?\n/.exec(buffer)) !== null) {
                        const block = buffer.slice(0, sepMatch.index);
                        buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
                        let eventName = 'message';
                        const dataLines: string[] = [];
                        for (const line of block.split(/\r?\n/)) {
                            if (line.startsWith('event:')) eventName = line.slice(6).trim();
                            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
                        }
                        const data = dataLines.join('\n').trim();
                        if (!data) continue;
                        if (eventName === 'endpoint' && !this.postUrl) {
                            try {
                                this.postUrl = validateSsePostEndpoint(this.url, data, Object.keys(this.headers).length);
                                clearTimeout(deadlineTimer);
                                resolveEndpoint();
                            } catch (err) {
                                clearTimeout(deadlineTimer);
                                this.abort.abort();
                                void activeReader.cancel().catch(() => undefined);
                                rejectEndpoint(err instanceof Error ? err : new Error(String(err)));
                                return;
                            }
                            continue;
                        }
                        try {
                            const parsed = asJsonRpcResponse(JSON.parse(data));
                            if (parsed && typeof parsed.id === 'number') {
                                const entry = this.pending.get(parsed.id);
                                if (entry) {
                                    this.pending.delete(parsed.id);
                                    if (parsed.error !== undefined && parsed.error !== null) {
                                        entry.reject(new Error(formatJsonRpcError(parsed.error)));
                                    } else {
                                        entry.resolve(parsed.result);
                                    }
                                }
                            }
                        } catch {
                            // Ignore non-JSON SSE data.
                        }
                    }
                }
            } catch {
                // Stream closed.
            } finally {
                clearTimeout(deadlineTimer);
                if (this.activeReader === activeReader) this.activeReader = null;
                await activeReader.cancel().catch(() => undefined);
                try { activeReader.releaseLock(); } catch { /* already released */ }
                rejectEndpoint(new Error('SSE stream closed before endpoint event'));
                for (const entry of this.pending.values()) {
                    entry.reject(new Error('SSE stream closed'));
                }
                this.pending.clear();
            }
        })();

        try {
            await endpointPromise;
        } catch (err) {
            await this.close().catch(() => undefined);
            throw err;
        } finally {
            clearTimeout(deadlineTimer);
        }
    }

    async request(method: string, params?: Record<string, unknown>, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
        if (!this.postUrl) throw new Error('SSE endpoint not connected');
        if (signal?.aborted) throw new Error('MCP SSE call aborted');
        const targetUrl = validateSsePostEndpoint(this.url, this.postUrl, Object.keys(this.headers).length);
        const id = this.nextId++;
        const payload = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
        const reqAbort = new AbortController();

        let settled = false;
        let resolveReply!: (value: unknown) => void;
        let rejectReply!: (reason: Error) => void;
        const replyPromise = new Promise<unknown>((res, rej) => {
            resolveReply = (value) => {
                if (settled) return;
                settled = true;
                res(value);
            };
            rejectReply = (err) => {
                if (settled) return;
                settled = true;
                rej(err);
            };
        });
        // Prevent unhandled rejections if the deadline/abort fires while POST is still in flight.
        replyPromise.catch(() => undefined);

        let deadlineErr: Error | null = null;
        const failAll = (err: Error) => {
            if (!deadlineErr) deadlineErr = err;
            this.pending.delete(id);
            reqAbort.abort(err);
            rejectReply(err);
        };
        const onCallerAbort = () => failAll(new Error('MCP SSE call aborted'));
        const onConnAbort = () => failAll(new Error('SSE connection closed'));
        signal?.addEventListener('abort', onCallerAbort, { once: true });
        this.abort.signal.addEventListener('abort', onConnAbort, { once: true });
        const timer = setTimeout(() => {
            failAll(new Error(`MCP SSE request "${method}" timed out`));
        }, timeoutMs > 0 ? timeoutMs : 120_000);

        const cleanup = () => {
            this.pending.delete(id);
            signal?.removeEventListener('abort', onCallerAbort);
            this.abort.signal.removeEventListener('abort', onConnAbort);
            clearTimeout(timer);
        };

        // Keep the deadline timer and abort listeners active until BOTH the SSE
        // reply AND the POST request have settled (cleaned up in `finally` below).
        this.pending.set(id, {
            resolve: (val) => { resolveReply(val); },
            reject: (err) => { rejectReply(err); },
        });

        try {
            const init: RequestInit & { dispatcher?: unknown } = {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...this.headers },
                body: payload,
                signal: reqAbort.signal,
            };
            if (Object.keys(this.headers).length > 0) init.redirect = 'error';
            const dispatcher = this.getDispatcher?.(targetUrl, this.proxyRoute);
            if (dispatcher) init.dispatcher = dispatcher;
            let response: Response;
            try {
                response = await proxyFetch(targetUrl, init);
            } catch (err) {
                if (settled) return await replyPromise;
                if (deadlineErr) throw deadlineErr;
                throw err;
            }
            if (!response.ok) {
                await response.body?.cancel().catch(() => undefined);
                if (settled) return await replyPromise;
                throw new Error(`HTTP ${response.status}`);
            }
            const ct = (response.headers.get('content-type') ?? '').toLowerCase();
            if (ct.includes('application/json')) {
                let rawJson: unknown;
                try {
                    rawJson = await response.json();
                } catch (err) {
                    if (deadlineErr) throw deadlineErr;
                    throw err;
                }
                const direct = asJsonRpcResponse(rawJson);
                if (!direct || direct.id !== id || !('result' in direct || 'error' in direct)) {
                    throw new Error(`Mismatched or malformed MCP response for "${method}" (expected id ${id})`);
                }
                if (direct.error !== undefined && direct.error !== null) {
                    throw new Error(formatJsonRpcError(direct.error));
                }
                return direct.result;
            }
            await response.body?.cancel().catch(() => undefined);
            return await replyPromise;
        } finally {
            cleanup();
        }
    }

    async notify(method: string, params?: Record<string, unknown>): Promise<void> {
        if (!this.postUrl) return;
        const targetUrl = validateSsePostEndpoint(this.url, this.postUrl, Object.keys(this.headers).length);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5_000);
        try {
            const init: RequestInit & { dispatcher?: unknown } = {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...this.headers },
                body: JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }),
                signal: AbortSignal.any([this.abort.signal, controller.signal]),
            };
            if (Object.keys(this.headers).length > 0) init.redirect = 'error';
            const dispatcher = this.getDispatcher?.(targetUrl, this.proxyRoute);
            if (dispatcher) init.dispatcher = dispatcher;
            await proxyFetch(targetUrl, init).catch(() => undefined);
        } finally {
            clearTimeout(timer);
        }
    }

    async close(): Promise<void> {
        this.abort.abort();
        const reader = this.activeReader;
        this.activeReader = null;
        if (reader) {
            await reader.cancel().catch(() => undefined);
        }
        for (const entry of this.pending.values()) {
            entry.reject(new Error('SSE connection closed'));
        }
        this.pending.clear();
    }
}

interface ActiveServerState {
    name: string;
    connection: McpConnection;
    configHash: string;
    transport: McpTransportType;
}

export interface ExternalMcpManagerDeps {
    loadConfig: () => Promise<LoadedMcpConfig>;
    resolveSecrets?: (cfg: ExternalServerConfig, context?: McpSecretContext) => Promise<ExternalServerConfig>;
    getDispatcher?: (url: string, route?: string) => unknown;
    buildStdioEnv?: (baseEnv: NodeJS.ProcessEnv, route?: string) => NodeJS.ProcessEnv;
}

export class ExternalMcpManager {
    private readonly states = new Map<string, Promise<ActiveServerState | null>>();
    private readonly statuses = new Map<string, ExternalServerStatus>();
    private readonly retryAfter = new Map<string, number>();
    private readonly wireNameMap = new Map<string, { serverName: string; originalName: string }>();
    private inventory: AggregatedTool[] = [];
    private inventoryConfigHash = '';
    private stopped = false;

    constructor(private readonly deps: ExternalMcpManagerDeps) {}

    bindTools(tools: readonly AggregatedTool[]): {
        callTool: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<ExternalToolResult>;
    } {
        const bound = new Map<string, AggregatedTool>();
        const ambiguous = new Set<string>();
        for (const t of tools) {
            const existing = bound.get(t.name);
            if (existing && (existing.serverName !== t.serverName || existing.originalName !== t.originalName)) {
                ambiguous.add(t.name);
            } else {
                bound.set(t.name, t);
            }
        }
        return {
            callTool: (name, args, signal) => {
                if (ambiguous.has(name)) {
                    return Promise.resolve(textErrorResult(`Ambiguous MCP wire tool name "${name}". Start a new turn to refresh its tools.`));
                }
                const entry = bound.get(name);
                if (!entry?.serverConfigHash) {
                    return Promise.resolve(textErrorResult('MCP tool binding is unavailable. Start a new turn to refresh its tools.'));
                }
                return this.callTool(name, args, signal, entry.serverConfigHash, {
                    serverName: entry.serverName,
                    originalName: entry.originalName,
                });
            },
        };
    }

    async stopAll(): Promise<void> {
        this.stopped = true;
        const pending = [...this.states.values()];
        this.states.clear();
        this.retryAfter.clear();
        await Promise.allSettled(pending.map((p) => p.then((s) => s?.connection.close())));
    }

    async reload(): Promise<void> {
        this.inventory = [];
        this.inventoryConfigHash = '';
        this.retryAfter.clear();
        this.statuses.clear();
        const pending = [...this.states.values()];
        this.states.clear();
        await Promise.allSettled(pending.map((p) => p.then((s) => s?.connection.close())));
    }

    async restart(name: string): Promise<void> {
        this.inventory = this.inventory.filter((t) => t.serverName !== name);
        this.inventoryConfigHash = '';
        this.retryAfter.delete(name);
        this.statuses.delete(name);
        const existing = this.states.get(name);
        this.states.delete(name);
        if (existing) {
            await existing.then((s) => s?.connection.close()).catch(() => undefined);
        }
        const config = await this.deps.loadConfig();
        const cfg = config.servers[name];
        if (cfg && !cfg.disabled) {
            const source = config.sources[name] ?? 'global';
            const fallbackScope = source === 'workspace' ? (config.workspacePath ?? 'workspace') : config.globalPath;
            const state = await this.getState(name, cfg, source, fallbackScope);
            if (state) {
                await this.listServerTools(state, cfg).catch(() => undefined);
            }
        }
    }

    private markStatus(name: string, patch: Partial<ExternalServerStatus>, source: McpConfigSource): void {
        const prev = this.statuses.get(name);
        this.statuses.set(name, {
            name,
            transport: patch.transport ?? prev?.transport ?? 'unknown',
            state: patch.state ?? prev?.state ?? 'unconfigured',
            toolCount: patch.toolCount !== undefined ? patch.toolCount : (prev?.toolCount ?? null),
            tools: patch.tools ?? prev?.tools,
            lastError: patch.lastError !== undefined ? patch.lastError : null,
            source,
        });
    }

    async getServerStatuses(): Promise<ExternalServerStatus[]> {
        const config = await this.deps.loadConfig();
        const out: ExternalServerStatus[] = [];
        for (const [name, cfg] of Object.entries(config.servers)) {
            const transport = resolveMcpTransport(cfg) ?? 'unknown';
            const base = this.statuses.get(name);
            const state: ExternalServerState = cfg.disabled
                ? 'disabled'
                : (base?.state === 'connected' ? 'connected' : (base?.state === 'error' ? 'error' : 'unconfigured'));
            out.push({
                name,
                transport,
                state,
                toolCount: state === 'connected' ? (base?.toolCount ?? null) : null,
                tools: state === 'connected' ? (base?.tools ?? []) : [],
                lastError: state === 'error' ? (base?.lastError ?? null) : null,
                source: config.sources[name] ?? 'global',
            });
        }
        return out;
    }

    private connect(name: string, cfg: ExternalServerConfig, source: McpConfigSource, fallbackScope: string): Promise<ActiveServerState | null> {
        let start!: Promise<ActiveServerState | null>;
        start = (async (): Promise<ActiveServerState | null> => {
            let connection: McpConnection | undefined;
            try {
                const secretContext = getMcpSecretContext(cfg) ?? { scope: fallbackScope, server: name };
                validateMcpSecretRefs(cfg, secretContext);
                const boundCfg = bindMcpSecretContext({ ...cfg }, secretContext);
                const resolved = this.deps.resolveSecrets ? await this.deps.resolveSecrets(boundCfg, secretContext) : boundCfg;
                if (this.stopped) return null;
                const destination = resolveMcpRuntimeDestination(resolved);
                if (destination.transport === 'unknown') {
                    this.markStatus(name, { state: 'error', transport: 'unknown', lastError: 'Missing url or command.' }, source);
                    return null;
                }
                const transport = destination.transport;
                const timeout = typeof resolved.connectTimeoutMs === 'number' && Number.isFinite(resolved.connectTimeoutMs) && resolved.connectTimeoutMs > 0
                    ? Math.min(120_000, resolved.connectTimeoutMs)
                    : CONNECT_TIMEOUT_MS;

                if (destination.transport === 'streamableHttp' || destination.transport === 'sse') {
                    if (!destination.url) throw new Error('Missing server URL.');
                    if (isOfflineMode() && !isLoopbackUrl(destination.url)) {
                        throw new Error('Offline mode blocks remote MCP servers.');
                    }
                    const headers = resolved.headers ?? {};
                    const cleartextErr = mcpCleartextHeadersError(destination.url, Object.keys(headers).length);
                    if (cleartextErr) throw new Error(cleartextErr);
                    const route = typeof resolved.proxy === 'string' && resolved.proxy.trim()
                        ? resolved.proxy.trim()
                        : normalizeProxyRoute(resolved.proxy);
                    if (destination.transport === 'streamableHttp') {
                        connection = new StreamableHttpMcpConnection(destination.url, headers, route, this.deps.getDispatcher);
                    } else {
                        const sse = new LegacySseMcpConnection(destination.url, headers, route, this.deps.getDispatcher);
                        connection = sse;
                        await sse.open(timeout);
                    }
                } else if (destination.transport === 'stdio') {
                    if (!destination.command) throw new Error('Missing stdio command.');
                    connection = new StdioMcpConnection(resolved, this.deps.buildStdioEnv);
                } else {
                    throw new Error(`Unsupported MCP transport "${destination.transport}".`);
                }

                await connection.request('initialize', {
                    protocolVersion: MCP_PROTOCOL_VERSION,
                    capabilities: {},
                    clientInfo: { name: 'xratu-desktop', version: '0.1.1' },
                }, timeout);
                await connection.notify('notifications/initialized', {});

                this.markStatus(name, { state: 'connected', transport, lastError: null }, source);
                return {
                    name,
                    connection,
                    configHash: serverConfigHash(cfg, source),
                    transport,
                };
            } catch (err) {
                await connection?.close().catch(() => undefined);
                if (this.states.get(name) === start) this.states.delete(name);
                const message = err instanceof Error ? err.message : String(err);
                this.retryAfter.set(name, Date.now() + 15_000);
                this.markStatus(name, { state: 'error', lastError: message.slice(0, 400) }, source);
                return null;
            }
        })();
        this.states.set(name, start);
        return start;
    }

    private async getState(name: string, cfg: ExternalServerConfig, source: McpConfigSource, fallbackScope: string): Promise<ActiveServerState | null> {
        if (this.stopped || cfg.disabled) return null;
        const destination = resolveMcpRuntimeDestination(cfg);
        if (isOfflineMode() && destination.transport !== 'stdio' && destination.transport !== 'unknown' && destination.url && !isLoopbackUrl(destination.url)) {
            this.markStatus(name, {
                state: 'error',
                transport: destination.transport,
                lastError: 'Offline mode blocks remote MCP servers.',
            }, source);
            return null;
        }
        let pending = this.states.get(name);
        if (!pending) {
            if ((this.retryAfter.get(name) ?? 0) > Date.now()) return null;
            pending = this.connect(name, cfg, source, fallbackScope);
        }
        let state = await pending;
        if (!state && this.states.get(name) === pending) {
            this.states.delete(name);
        }
        const desiredHash = serverConfigHash(cfg, source);
        if (state && state.configHash !== desiredHash) {
            if (this.states.get(name) !== pending) return null;
            this.states.delete(name);
            await state.connection.close().catch(() => undefined);
            if (this.stopped) return null;
            pending = this.connect(name, cfg, source, fallbackScope);
            state = await pending;
        }
        return state;
    }

    private async listServerTools(state: ActiveServerState, cfg: ExternalServerConfig): Promise<AggregatedTool[]> {
        const autoSet = new Set(cfg.autoApprove ?? []);
        const tools: AggregatedTool[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < MAX_TOOL_LIST_PAGES && tools.length < MAX_DISCOVERED_TOOLS; page++) {
            const res = await state.connection.request('tools/list', cursor ? { cursor } : {}, CONNECT_TIMEOUT_MS) as {
                tools?: Array<{ name?: string; description?: string; inputSchema?: Record<string, unknown> }>;
                nextCursor?: string;
            } | undefined;
            const rows = Array.isArray(res?.tools) ? res.tools : [];
            for (const row of rows) {
                if (!row || typeof row.name !== 'string' || !row.name) continue;
                const wireName = sanitizeMcpWireName(state.name, row.name);
                tools.push({
                    name: wireName,
                    originalName: row.name,
                    serverName: state.name,
                    description: typeof row.description === 'string' ? row.description.slice(0, 2048) : '',
                    inputSchema: row.inputSchema && typeof row.inputSchema === 'object'
                        ? row.inputSchema
                        : { type: 'object', properties: {} },
                    autoApprove: autoSet.has(row.name),
                    serverConfigHash: state.configHash,
                });
                if (tools.length >= MAX_DISCOVERED_TOOLS) break;
            }
            if (typeof res?.nextCursor === 'string' && res.nextCursor) cursor = res.nextCursor;
            else break;
        }
        this.markStatus(state.name, {
            state: 'connected',
            transport: state.transport,
            toolCount: tools.length,
            tools: tools.map((t) => t.originalName),
            lastError: null,
        }, this.statuses.get(state.name)?.source ?? 'global');
        return tools;
    }

    async listTools(opts?: { force?: boolean }): Promise<AggregatedTool[]> {
        const config = await this.deps.loadConfig();
        const cfgHash = createHash('sha256').update(JSON.stringify(config.servers)).digest('hex');
        if (opts?.force) {
            this.retryAfter.clear();
            this.inventoryConfigHash = '';
        } else if (this.inventoryConfigHash === cfgHash && this.inventory.length > 0) {
            return this.inventory;
        }
        const entries = Object.entries(config.servers).filter(([, cfg]) => !cfg.disabled);
        const groups = await Promise.all(entries.map(async ([name, cfg]) => {
            const source = config.sources[name] ?? 'global';
            const fallbackScope = source === 'workspace' ? (config.workspacePath ?? 'workspace') : config.globalPath;
            if (opts?.force) {
                const existing = this.states.get(name);
                if (existing) {
                    const resolved = await existing.catch(() => null);
                    if (!resolved && this.states.get(name) === existing) {
                        this.states.delete(name);
                    }
                }
            }
            const state = await this.getState(name, cfg, source, fallbackScope);
            if (!state) return [] as AggregatedTool[];
            try {
                return await this.listServerTools(state, cfg);
            } catch (err) {
                if (this.states.get(name)) {
                    this.states.delete(name);
                    await state.connection.close().catch(() => undefined);
                }
                this.markStatus(name, {
                    state: 'error',
                    lastError: (err instanceof Error ? err.message : String(err)).slice(0, 400),
                }, source);
                return [] as AggregatedTool[];
            }
        }));
        const flat = assignCollisionFreeWireNames(groups.flat().slice(0, MAX_DISCOVERED_TOOLS));
        this.wireNameMap.clear();
        for (const tool of flat) {
            this.wireNameMap.set(tool.name, { serverName: tool.serverName, originalName: tool.originalName });
        }
        this.inventory = flat;
        this.inventoryConfigHash = cfgHash;
        return flat;
    }

    async callTool(
        namespacedName: string,
        args: Record<string, unknown>,
        signal?: AbortSignal,
        expectedConfigHash?: string,
        resolvedTarget?: { serverName: string; originalName: string },
    ): Promise<ExternalToolResult> {
        if (!namespacedName.startsWith(EXTERNAL_PREFIX)) {
            return textErrorResult(`Unknown MCP tool "${namespacedName}".`);
        }
        const mappedTarget = resolvedTarget ?? this.wireNameMap.get(namespacedName);
        let serverName: string;
        let toolName: string;
        if (mappedTarget) {
            serverName = mappedTarget.serverName;
            toolName = mappedTarget.originalName;
        } else {
            const rest = namespacedName.slice(EXTERNAL_PREFIX.length);
            const sep = rest.indexOf('__');
            if (sep <= 0) return textErrorResult(`Malformed MCP tool name "${namespacedName}".`);
            serverName = rest.slice(0, sep);
            toolName = rest.slice(sep + 2);
        }

        const config = await this.deps.loadConfig();
        const cfg = config.servers[serverName];
        if (!cfg || cfg.disabled) {
            return textErrorResult(`MCP server "${serverName}" is disabled or not configured.`);
        }
        const source = config.sources[serverName] ?? 'global';
        const fallbackScope = source === 'workspace' ? (config.workspacePath ?? 'workspace') : config.globalPath;
        const state = await this.getState(serverName, cfg, source, fallbackScope);
        if (!state) {
            return textErrorResult(`MCP server "${serverName}" could not be reached.`);
        }
        if (expectedConfigHash && state.configHash !== expectedConfigHash) {
            return textErrorResult('MCP server configuration changed mid-turn. Start a new turn to refresh its tools.');
        }

        const timeout = typeof cfg.timeoutMs === 'number' && Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs >= 0
            ? cfg.timeoutMs
            : DEFAULT_CALL_TIMEOUT_MS;
        try {
            const res = await state.connection.request('tools/call', {
                name: toolName,
                arguments: args,
            }, timeout, signal) as Record<string, unknown> | undefined;
            if (!res || typeof res !== 'object') {
                return { text: '', images: [] };
            }
            const mapped = mapMcpToolResult(res, namespacedName);
            return { ...mapped, ...(res.isError === true ? { isError: true } : {}) };
        } catch (err) {
            return textErrorResult(`MCP tool "${namespacedName}" failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
}
