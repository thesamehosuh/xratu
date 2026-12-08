/**
 * Lightweight zero-dependency loopback MCP JSON-RPC 2.0 HTTP bridge for
 * external official CLI engines (Claude Code CLI, Codex CLI, OpenCode CLI).
 *
 * Exposes Xratu's desktop-only tools (shared browser, smart proxy, download
 * manager, PR tracking, etc.) over `127.0.0.1` with a per-turn bearer token
 * so all engines get first-class access to Xratu's desktop workbench tools.
 *
 * Adapted from ~/Projects/xratu/src/engines/opencode/mcpBridge.ts@3c14c42.
 */

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LocalToolDefinition, LocalToolResult } from '../../packages/engine/src/local/localTypes';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const PROTOCOL_VERSION = '2025-03-26';

export interface CliMcpBridgeHandle {
    url: string;
    token: string;
    update: (opts: {
        tools: readonly LocalToolDefinition[];
        execute: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<LocalToolResult>;
    }) => void;
    close: () => Promise<void>;
}

export async function startCliMcpBridge(opts: {
    tools: readonly LocalToolDefinition[];
    execute: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<LocalToolResult>;
}): Promise<CliMcpBridgeHandle> {
    const token = randomBytes(24).toString('hex');
    let currentTools: readonly LocalToolDefinition[] = opts.tools;
    let currentExecute = opts.execute;
    let toolMap = new Map(currentTools.map((t) => [t.name, t]));
    const server = http.createServer((req, res) => {
        const sendJson = (status: number, body: unknown) => {
            const payload = JSON.stringify(body);
            res.writeHead(status, {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
            });
            res.end(payload);
        };

        const auth = req.headers.authorization;
        if (auth !== `Bearer ${token}`) {
            sendJson(401, { error: 'Unauthorized' });
            return;
        }
        if (req.method === 'DELETE') {
            res.writeHead(204);
            res.end();
            return;
        }
        if (req.method !== 'POST') {
            sendJson(405, { error: 'Method Not Allowed' });
            return;
        }

        const chunks: Buffer[] = [];
        let bytes = 0;
        let overflow = false;
        req.on('data', (chunk: Buffer) => {
            bytes += chunk.byteLength;
            if (bytes > MAX_BODY_BYTES) {
                overflow = true;
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (overflow) {
                if (!res.writableEnded) sendJson(413, { error: 'Payload too large' });
                return;
            }
            let parsed: unknown;
            try {
                parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
                sendJson(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
                return;
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                sendJson(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
                return;
            }
            const rpc = parsed as { id?: string | number | null; method?: string; params?: Record<string, unknown> };
            const id = (typeof rpc.id === 'string' || typeof rpc.id === 'number') ? rpc.id : null;
            const method = typeof rpc.method === 'string' ? rpc.method : '';

            if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
                res.writeHead(202);
                res.end();
                return;
            }

            if (method === 'initialize') {
                sendJson(200, {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        protocolVersion: PROTOCOL_VERSION,
                        capabilities: { tools: {} },
                        serverInfo: { name: 'xratu-desktop', version: '1.0.0' },
                    },
                });
                return;
            }

            if (method === 'ping') {
                sendJson(200, { jsonrpc: '2.0', id, result: {} });
                return;
            }

            if (method === 'tools/list') {
                sendJson(200, {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        tools: currentTools.map((t) => ({
                            name: t.name,
                            description: t.description,
                            inputSchema: t.inputSchema,
                        })),
                    },
                });
                return;
            }

            if (method === 'tools/call') {
                const params = rpc.params ?? {};
                const name = typeof params.name === 'string' ? params.name : '';
                const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
                    ? (params.arguments as Record<string, unknown>)
                    : {};
                if (!toolMap.has(name)) {
                    sendJson(200, {
                        jsonrpc: '2.0',
                        id,
                        result: {
                            content: [{ type: 'text', text: `Unknown Xratu desktop tool "${name}".` }],
                            isError: true,
                        },
                    });
                    return;
                }
                const request = new AbortController();
                res.once('close', () => request.abort());
                void currentExecute(name, args, request.signal)
                    .then((result) => {
                        if (request.signal.aborted) return;
                        const content: Array<Record<string, unknown>> = [];
                        if (result.output) content.push({ type: 'text', text: result.output });
                        for (const img of result.images ?? []) {
                            content.push({ type: 'image', data: img.dataBase64, mimeType: img.mimeType });
                        }
                        if (!content.length) content.push({ type: 'text', text: 'OK' });
                        sendJson(200, {
                            jsonrpc: '2.0',
                            id,
                            result: {
                                content,
                                ...(result.isError ? { isError: true } : {}),
                            },
                        });
                    })
                    .catch((err) => {
                        if (request.signal.aborted) return;
                        sendJson(200, {
                            jsonrpc: '2.0',
                            id,
                            result: {
                                content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
                                isError: true,
                            },
                        });
                    });
                return;
            }

            sendJson(200, {
                jsonrpc: '2.0',
                id,
                error: { code: -32601, message: `Method not found: ${method}` },
            });
        });
    });

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            server.unref();
            resolve();
        });
    });

    const addr = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${addr.port}/mcp`;
    return {
        url,
        token,
        update: (next) => {
            currentTools = next.tools;
            currentExecute = next.execute;
            toolMap = new Map(currentTools.map((t) => [t.name, t]));
        },
        close: () => new Promise<void>((resolve) => {
            server.close(() => resolve());
        }),
    };
}
