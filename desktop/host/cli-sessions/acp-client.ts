/**
 * Reusable pure-Node Agent Client Protocol (ACP v1 / v2) bidirectional JSON-RPC 2.0
 * client over stdio.
 *
 * Protocol semantics adapted from ~/repos/t3code packages/effect-acp & packages/provider-acp
 * (MIT; see THIRD_PARTY_NOTICES.txt).
 *
 * Strictly spawns argv arrays (never shell interpolation) with cross-platform Windows
 * shim resolution and `killTree` process-tree cleanup.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { killTree } from '../../../packages/engine/src/tooling/processTree';
import { resolveWindowsCliSpawn } from '../cli-engines';

export interface AcpJsonRpcError {
    code: number;
    message: string;
    data?: unknown;
}

export class AcpRpcError extends Error {
    readonly code: number;
    readonly method: string;
    readonly data?: unknown;

    constructor(method: string, code: number, message: string, data?: unknown) {
        super(message || `ACP error ${code} on ${method}`);
        this.name = 'AcpRpcError';
        this.method = method;
        this.code = code;
        this.data = data;
    }
}

export interface AcpClientInfo {
    name: string;
    title?: string;
    version: string;
}

export interface AcpInitializeResult {
    protocolVersion: number;
    agentInfo?: { name?: string; title?: string; version?: string };
    agentCapabilities?: {
        loadSession?: boolean;
        promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
        mcpCapabilities?: { http?: boolean; sse?: boolean; acp?: boolean };
        sessionCapabilities?: { list?: unknown; resume?: unknown; fork?: unknown };
        auth?: { logout?: unknown };
        _meta?: Record<string, unknown>;
    };
    authMethods?: Array<{ id: string; name?: string; description?: string; type?: string }>;
}

export interface AcpSelectOptionEntry {
    value: string;
    name: string;
    description?: string;
}

export interface AcpSelectOptionGroup {
    group?: string;
    name?: string;
    options: AcpSelectOptionEntry[];
}

export interface AcpSessionConfigOption {
    id: string;
    name?: string;
    category?: string;
    type: 'select' | 'boolean' | string;
    currentValue?: unknown;
    options?: Array<AcpSelectOptionEntry | AcpSelectOptionGroup>;
}

export interface AcpSessionMode {
    id: string;
    name?: string;
    description?: string;
}

export interface AcpSessionModeState {
    currentModeId: string;
    availableModes: AcpSessionMode[];
}

export interface AcpSessionSetupResult {
    sessionId?: string;
    configOptions?: AcpSessionConfigOption[];
    models?: {
        currentModelId?: string;
        availableModels?: Array<{ modelId: string; name?: string }>;
    };
    modes?: AcpSessionModeState;
    _meta?: Record<string, unknown>;
}

export interface AcpPermissionOption {
    optionId: string;
    name: string;
    kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
    _meta?: Record<string, unknown>;
}

export interface AcpToolCallLocation {
    path: string;
    line?: number;
}

export interface AcpRequestPermissionParams {
    sessionId?: string;
    toolCall: {
        toolCallId: string;
        title?: string | null;
        kind?: string | null;
        status?: string | null;
        rawInput?: unknown;
        rawOutput?: unknown;
        content?: unknown[];
        locations?: AcpToolCallLocation[] | null;
        _meta?: Record<string, unknown> | null;
    };
    options: AcpPermissionOption[];
}

export interface AcpRequestPermissionResponse {
    outcome:
        | { outcome: 'selected'; optionId: string }
        | { outcome: 'cancelled' };
}

export interface AcpAvailableCommand {
    name: string;
    description?: string;
    input?: { hint?: string };
}

export interface AcpContentBlock {
    type: 'text' | 'image' | 'audio' | 'resource' | 'resource_link';
    text?: string;
    data?: string;
    mimeType?: string;
    uri?: string;
    name?: string;
    size?: number;
    resource?: { uri: string; mimeType?: string; text?: string };
}

export interface AcpStdioConnectionOptions {
    binary: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    /** Optional line filter for stdout lines that aren't JSON-RPC (e.g. Antigravity auth link). Return true to consume. */
    onNonJsonStdoutLine?: (line: string) => boolean | void;
    onStderrLine?: (line: string) => void;
    onNotification?: (method: string, params: unknown) => void;
    onRequest?: (method: string, params: unknown) => Promise<unknown>;
    onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void;
    /** Optional redactor applied to stderr tails and diagnostic error text. */
    redactText?: (text: string) => string;
}

const MAX_STDERR_TAIL = 32_768;
const MAX_STDOUT_LINE_CHARS = 16 * 1024 * 1024;
const MAX_STDERR_LINE_CHARS = 256 * 1024;
const EXIT_DRAIN_GRACE_MS = 250;

interface PendingRpc {
    method: string;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer?: NodeJS.Timeout;
}

export class AcpStdioConnection {
    private child: ChildProcess | null = null;
    private childPid: number | undefined;
    private nextId = 1;
    private readonly pending = new Map<number, PendingRpc>();
    private readonly stdoutDecoder = new StringDecoder('utf8');
    private readonly stderrDecoder = new StringDecoder('utf8');
    private stdoutBuffer = '';
    private stderrBuffer = '';
    private droppingStdoutLine = false;
    private droppingStderrLine = false;
    private stderrTail = '';
    private disposed = false;
    private disposePromise: Promise<void> | null = null;
    private exited = false;
    private childExited = false;
    private exitFinalized = false;
    private stdoutEnded = false;
    private stderrEnded = false;
    private exitDrainTimer: NodeJS.Timeout | null = null;
    private stdinBroken = false;
    private exitCode: number | null = null;
    private exitSignal: NodeJS.Signals | null = null;

    constructor(private readonly opts: AcpStdioConnectionOptions) {}

    get isAlive(): boolean {
        return Boolean(
            this.child
            && !this.exited
            && !this.childExited
            && !this.disposed
            && !this.stdinBroken
            && !this.stdoutEnded
            && this.child.exitCode === null,
        );
    }

    get stderr(): string {
        return this.redact(this.stderrTail);
    }

    private redact(text: string): string {
        return this.opts.redactText ? this.opts.redactText(text) : text;
    }

    start(): void {
        if (this.child || this.disposed) return;
        const spec = resolveWindowsCliSpawn(this.opts.binary, this.opts.args);
        const child = spawn(spec.file, spec.args, {
            cwd: this.opts.cwd,
            env: this.opts.env,
            detached: process.platform !== 'win32',
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            windowsVerbatimArguments: spec.windowsVerbatimArguments,
        });
        this.child = child;
        this.childPid = child.pid;
        this.stdoutEnded = !child.stdout;
        this.stderrEnded = !child.stderr;

        child.stdin?.on('error', (err: NodeJS.ErrnoException) => {
            if (this.disposed || this.exited) return;
            this.stdinBroken = true;
            this.rejectAllPending(new Error(this.redact(`ACP stdin write error: ${err.message}`)));
        });

        child.stdin?.on('close', () => {
            if (this.disposed || this.exited || this.childExited) return;
            this.stdinBroken = true;
            this.rejectAllPending(new Error('ACP stdin pipe closed unexpectedly'));
        });

        child.stdout?.on('data', (chunk: Buffer | string) => {
            const text = typeof chunk === 'string' ? chunk : this.stdoutDecoder.write(chunk);
            this.consumeStdoutChunk(text);
        });

        child.stdout?.once('end', () => {
            const tail = this.stdoutDecoder.end();
            if (tail) this.consumeStdoutChunk(tail);
            if (!this.droppingStdoutLine && this.stdoutBuffer.trim()) {
                const line = this.stdoutBuffer.replace(/\r$/, '');
                this.stdoutBuffer = '';
                this.handleStdoutLine(line);
            } else {
                this.stdoutBuffer = '';
                this.droppingStdoutLine = false;
            }
            this.stdoutEnded = true;
            this.handleStdoutTerminalEof();
        });

        child.stdout?.once('close', () => {
            if (!this.stdoutEnded) {
                this.stdoutEnded = true;
                this.handleStdoutTerminalEof();
            }
        });

        child.stderr?.on('data', (chunk: Buffer | string) => {
            const text = typeof chunk === 'string' ? chunk : this.stderrDecoder.write(chunk);
            this.consumeStderrChunk(text);
        });

        child.stderr?.once('end', () => {
            const tail = this.stderrDecoder.end();
            if (tail) this.consumeStderrChunk(tail);
            if (!this.droppingStderrLine && this.stderrBuffer.trim()) {
                this.opts.onStderrLine?.(this.redact(this.stderrBuffer.replace(/\r$/, '')));
            }
            this.stderrBuffer = '';
            this.droppingStderrLine = false;
            this.stderrEnded = true;
            this.maybeFinalizeExit();
        });

        child.stderr?.once('close', () => {
            if (!this.stderrEnded) {
                this.stderrEnded = true;
                this.maybeFinalizeExit();
            }
        });

        child.once('error', (err) => {
            this.childExited = true;
            this.exited = true;
            this.exitFinalized = true;
            if (this.exitDrainTimer) {
                clearTimeout(this.exitDrainTimer);
                this.exitDrainTimer = null;
            }
            const msg = this.redact(`ACP process error: ${err.message}`);
            this.rejectAllPending(new Error(msg));
            this.opts.onExit?.({ code: null, signal: null, stderr: this.redact(this.stderrTail || err.message) });
        });

        child.once('exit', (code, signal) => {
            this.childExited = true;
            this.exitCode = code;
            this.exitSignal = signal;
            if (this.stdoutEnded && this.stderrEnded) {
                this.finalizeExit();
                return;
            }
            if (!this.exitDrainTimer) {
                this.exitDrainTimer = setTimeout(() => {
                    this.exitDrainTimer = null;
                    this.finalizeExit();
                }, EXIT_DRAIN_GRACE_MS);
                this.exitDrainTimer.unref();
            }
        });
    }

    private failProtocolFrameTooLarge(): void {
        const err = new Error(`ACP stdout frame exceeded maximum size (${Math.round(MAX_STDOUT_LINE_CHARS / (1024 * 1024))} MiB).`);
        this.stdoutBuffer = '';
        this.droppingStdoutLine = true;
        this.exited = true;
        this.rejectAllPending(err);
        const shouldEmitExit = !this.exitFinalized;
        this.exitFinalized = true;
        void this.dispose();
        if (shouldEmitExit) {
            this.opts.onExit?.({ code: null, signal: null, stderr: err.message });
        }
    }

    private consumeStdoutChunk(text: string): void {
        if (this.disposed || this.exited) return;
        let offset = 0;
        while (offset < text.length) {
            if (this.disposed || this.exited) return;
            const nl = text.indexOf('\n', offset);
            if (nl === -1) {
                if (!this.droppingStdoutLine) {
                    const remaining = text.slice(offset);
                    if (this.stdoutBuffer.length + remaining.length > MAX_STDOUT_LINE_CHARS) {
                        this.failProtocolFrameTooLarge();
                        return;
                    }
                    this.stdoutBuffer += remaining;
                }
                return;
            }
            const segment = text.slice(offset, nl);
            offset = nl + 1;
            if (this.droppingStdoutLine) {
                this.droppingStdoutLine = false;
                this.stdoutBuffer = '';
                continue;
            }
            if (this.stdoutBuffer.length + segment.length > MAX_STDOUT_LINE_CHARS) {
                this.failProtocolFrameTooLarge();
                return;
            }
            const rawLine = (this.stdoutBuffer + segment).replace(/\r$/, '');
            this.stdoutBuffer = '';
            if (rawLine.trim()) this.handleStdoutLine(rawLine);
        }
    }

    private consumeStderrChunk(text: string): void {
        const redacted = this.redact(text);
        this.stderrTail = (this.stderrTail + redacted).slice(-MAX_STDERR_TAIL);
        let offset = 0;
        while (offset < redacted.length) {
            const nl = redacted.indexOf('\n', offset);
            if (nl === -1) {
                if (!this.droppingStderrLine) {
                    const remaining = redacted.slice(offset);
                    if (this.stderrBuffer.length + remaining.length > MAX_STDERR_LINE_CHARS) {
                        const truncated = (this.stderrBuffer + remaining).slice(0, MAX_STDERR_LINE_CHARS);
                        this.opts.onStderrLine?.(truncated.replace(/\r$/, ''));
                        this.stderrBuffer = '';
                        this.droppingStderrLine = true;
                    } else {
                        this.stderrBuffer += remaining;
                    }
                }
                return;
            }
            const segment = redacted.slice(offset, nl);
            offset = nl + 1;
            if (this.droppingStderrLine) {
                this.droppingStderrLine = false;
                this.stderrBuffer = '';
                continue;
            }
            const rawLine = (this.stderrBuffer + segment).slice(0, MAX_STDERR_LINE_CHARS).replace(/\r$/, '');
            this.stderrBuffer = '';
            this.opts.onStderrLine?.(rawLine);
        }
    }

    private handleStdoutTerminalEof(): void {
        if (this.childExited) {
            this.maybeFinalizeExit();
            return;
        }
        // In ACP over stdio, stdout EOF makes all future replies impossible even if the
        // subprocess stays alive with stdin open. Treat stdout EOF as terminal immediately.
        if (this.disposed || this.exitFinalized) return;
        this.exited = true;
        this.rejectAllPending(new Error('ACP stdout pipe closed unexpectedly'));
        this.finalizeExit();
        void this.dispose();
    }

    private maybeFinalizeExit(): void {
        if (!this.childExited || this.exitFinalized) return;
        if (this.stdoutEnded && this.stderrEnded) {
            this.finalizeExit();
        }
    }

    private finalizeExit(): void {
        if (this.exitFinalized) return;
        this.exitFinalized = true;
        if (this.exitDrainTimer) {
            clearTimeout(this.exitDrainTimer);
            this.exitDrainTimer = null;
        }
        const stdoutTail = this.stdoutDecoder.end();
        if (stdoutTail) this.consumeStdoutChunk(stdoutTail);
        if (!this.droppingStdoutLine && this.stdoutBuffer.trim()) {
            const line = this.stdoutBuffer.replace(/\r$/, '');
            this.stdoutBuffer = '';
            this.handleStdoutLine(line);
        } else {
            this.stdoutBuffer = '';
            this.droppingStdoutLine = false;
        }
        const stderrTail = this.stderrDecoder.end();
        if (stderrTail) this.consumeStderrChunk(stderrTail);
        if (!this.droppingStderrLine && this.stderrBuffer.trim()) {
            this.opts.onStderrLine?.(this.redact(this.stderrBuffer.replace(/\r$/, '')));
        }
        this.stderrBuffer = '';
        this.droppingStderrLine = false;
        this.exited = true;

        const reason = this.exitSignal
            ? `ACP process terminated by signal ${this.exitSignal}`
            : `ACP process exited with code ${this.exitCode ?? -1}`;
        const safeStderr = this.redact(this.stderrTail);
        const detail = safeStderr.trim() ? `${reason}: ${safeStderr.trim().slice(-400)}` : reason;
        this.rejectAllPending(new Error(detail));
        this.opts.onExit?.({ code: this.exitCode, signal: this.exitSignal, stderr: safeStderr });
    }

    private handleStdoutLine(line: string): void {
        if (this.opts.onNonJsonStdoutLine && !line.trimStart().startsWith('{')) {
            const consumed = this.opts.onNonJsonStdoutLine(line);
            if (consumed) return;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch {
            this.opts.onNonJsonStdoutLine?.(line);
            return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        const msg = parsed as Record<string, unknown>;

        // Strictly validate JSON-RPC 2.0 envelope before dispatching.
        if (msg.jsonrpc !== '2.0') {
            this.opts.onNonJsonStdoutLine?.(line);
            return;
        }

        // Incoming response to one of our outgoing requests (we only send numeric IDs)
        if ((typeof msg.id === 'number' || typeof msg.id === 'string') && typeof msg.method !== 'string') {
            if (typeof msg.id !== 'number' || !Number.isInteger(msg.id)) return;
            const entry = this.pending.get(msg.id);
            if (!entry) return;
            const hasResult = Object.prototype.hasOwnProperty.call(msg, 'result');
            const hasErrorProp = Object.prototype.hasOwnProperty.call(msg, 'error');
            const validError = hasErrorProp && msg.error !== null && typeof msg.error === 'object' && !Array.isArray(msg.error);
            if ((hasResult && hasErrorProp) || (!hasResult && !validError)) {
                this.pending.delete(msg.id);
                if (entry.timer) clearTimeout(entry.timer);
                entry.reject(new AcpRpcError(entry.method, -32600, 'Malformed JSON-RPC 2.0 response envelope'));
                return;
            }
            this.pending.delete(msg.id);
            if (entry.timer) clearTimeout(entry.timer);
            if (validError) {
                const errObj = msg.error as Partial<AcpJsonRpcError>;
                entry.reject(new AcpRpcError(
                    entry.method,
                    typeof errObj.code === 'number' ? errObj.code : -32603,
                    this.redact(typeof errObj.message === 'string' ? errObj.message : 'ACP request failed'),
                    errObj.data,
                ));
            } else {
                entry.resolve(msg.result);
            }
            return;
        }

        // Incoming server -> client request (has both id and method; preserve exact string|number id type)
        if (typeof msg.method === 'string' && (typeof msg.id === 'string' || typeof msg.id === 'number')) {
            const requestId = msg.id;
            const method = msg.method;
            const params = msg.params;
            void this.handleIncomingRequest(requestId, method, params);
            return;
        }

        // Incoming notification (method without id)
        if (typeof msg.method === 'string' && msg.id === undefined) {
            try {
                this.opts.onNotification?.(msg.method, msg.params);
            } catch {
                // Keep reader alive even if a notification handler throws.
            }
        }
    }

    private async handleIncomingRequest(id: string | number, method: string, params: unknown): Promise<void> {
        if (!this.opts.onRequest) {
            this.sendRaw({
                jsonrpc: '2.0',
                id,
                error: { code: -32601, message: `Method not found: ${method}` },
            });
            return;
        }
        try {
            const result = await this.opts.onRequest(method, params);
            this.sendRaw({ jsonrpc: '2.0', id, result: result ?? {} });
        } catch (err) {
            const code = err instanceof AcpRpcError ? err.code : -32603;
            const message = this.redact(err instanceof Error ? err.message : String(err));
            this.sendRaw({
                jsonrpc: '2.0',
                id,
                error: { code, message },
            });
        }
    }

    private sendRaw(
        payload: Record<string, unknown>,
        onWriteError?: (err: Error) => void,
    ): Error | null {
        const stdin = this.child?.stdin;
        if (!stdin || !stdin.writable || stdin.destroyed || this.stdinBroken || this.disposed || this.exited || this.childExited) {
            return new Error('ACP stdin is not writable');
        }
        let serialized: string;
        try {
            serialized = `${JSON.stringify(payload)}\n`;
        } catch (err) {
            return err instanceof Error ? err : new Error(String(err));
        }
        try {
            stdin.write(serialized, 'utf8', (err) => {
                if (!err) return;
                if (!this.disposed && !this.exited) {
                    this.stdinBroken = true;
                }
                const wrapped = new Error(this.redact(`ACP stdin write failed: ${err.message}`));
                onWriteError?.(wrapped);
            });
            return null;
        } catch (err) {
            this.stdinBroken = true;
            return new Error(this.redact(err instanceof Error ? err.message : String(err)));
        }
    }

    notify(method: string, params: unknown = {}): boolean {
        if (!this.isAlive) return false;
        return this.sendRaw({ jsonrpc: '2.0', method, params }) === null;
    }

    request<T = unknown>(
        method: string,
        params: unknown = {},
        opts?: { timeoutMs?: number; signal?: AbortSignal },
    ): Promise<T> {
        if (!this.child && !this.disposed) this.start();
        if (!this.isAlive) {
            return Promise.reject(new Error(`ACP connection is not running (${this.exitSignal ?? this.exitCode ?? 'closed'})`));
        }
        if (opts?.signal?.aborted) {
            return Promise.reject(new DOMException('Aborted', 'AbortError'));
        }
        const id = this.nextId++;
        return new Promise<T>((resolve, reject) => {
            let settled = false;
            const entry: PendingRpc = {
                method,
                resolve: (value) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve(value as T);
                },
                reject: (err) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    reject(err);
                },
            };
            const onAbort = () => {
                if (!this.pending.has(id)) return;
                this.pending.delete(id);
                entry.reject(new DOMException('Aborted', 'AbortError'));
            };
            const cleanup = () => {
                if (entry.timer) {
                    clearTimeout(entry.timer);
                    entry.timer = undefined;
                }
                opts?.signal?.removeEventListener('abort', onAbort);
            };
            if (opts?.timeoutMs && opts.timeoutMs > 0) {
                entry.timer = setTimeout(() => {
                    if (!this.pending.has(id)) return;
                    this.pending.delete(id);
                    entry.reject(new Error(`ACP request '${method}' timed out after ${Math.round(opts.timeoutMs! / 1000)}s`));
                }, opts.timeoutMs);
                entry.timer.unref();
            }
            if (opts?.signal) {
                opts.signal.addEventListener('abort', onAbort, { once: true });
            }
            this.pending.set(id, entry);
            const syncWriteErr = this.sendRaw({ jsonrpc: '2.0', id, method, params }, (asyncErr) => {
                if (!this.pending.has(id)) return;
                this.pending.delete(id);
                entry.reject(asyncErr);
            });
            if (syncWriteErr) {
                this.pending.delete(id);
                entry.reject(syncWriteErr);
            }
        });
    }

    private rejectAllPending(err: Error): void {
        const entries = [...this.pending.values()];
        this.pending.clear();
        for (const entry of entries) {
            if (entry.timer) clearTimeout(entry.timer);
            entry.reject(err);
        }
    }

    dispose(): Promise<void> {
        if (this.disposePromise) return this.disposePromise;
        this.disposed = true;
        if (this.exitDrainTimer) {
            clearTimeout(this.exitDrainTimer);
            this.exitDrainTimer = null;
        }
        this.rejectAllPending(new Error('ACP connection closed'));
        const child = this.child;
        const pid = child?.pid ?? this.childPid;
        this.child = null;
        this.disposePromise = (async () => {
            if (child) {
                try {
                    child.stdin?.end();
                } catch {
                    // ignore
                }
            }
            if (pid && (!child || (child.exitCode === null && child.signalCode === null))) {
                await killTree(pid).catch(() => undefined);
            }
        })();
        return this.disposePromise;
    }
}
