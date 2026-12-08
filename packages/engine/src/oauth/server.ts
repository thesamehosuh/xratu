import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { OAuthCancelledError, OAuthFlowError } from './types';

export interface LoopbackCallbackResult {
    code: string;
    state?: string;
    iss?: string;
    clientId?: string;
}

export interface LoopbackServer {
    port: number;
    callbackPath: string;
    redirectUri: string;
    waitForCallback(): Promise<LoopbackCallbackResult>;
    cancel(): Promise<void>;
    dispose(): Promise<void>;
}

export interface LoopbackServerOptions {
    candidatePorts: number[];
    callbackPath?: string;
    expectedState?: string;
    stateMatches?: (received: string, expected: string) => boolean;
    timeoutMs?: number;
    successHtml?: string;
    errorHtml?: string;
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

const DEFAULT_SUCCESS_HTML =
    '<!doctype html><html><body style="font-family:sans-serif;text-align:center;padding:3em">' +
    '<p>Sign-in complete. You can close this tab and return to Xratu Desktop.</p></body></html>';
const DEFAULT_ERROR_HTML =
    '<!doctype html><html><body style="font-family:sans-serif;text-align:center;padding:3em">' +
    '<p>Sign-in could not be completed. Return to Xratu Desktop for details.</p></body></html>';

export async function startLoopbackServer(opts: LoopbackServerOptions): Promise<LoopbackServer> {
    const callbackPath = opts.callbackPath ?? '/callback';
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const successHtml = opts.successHtml ?? DEFAULT_SUCCESS_HTML;
    const errorHtml = opts.errorHtml ?? DEFAULT_ERROR_HTML;
    if (opts.candidatePorts.length === 0) {
        throw new OAuthFlowError('no_ports', 'No candidate callback ports configured');
    }

    let lastError: unknown = null;
    for (const port of opts.candidatePorts) {
        try {
            return await listenOn(port, callbackPath, timeoutMs, opts.expectedState, opts.stateMatches, successHtml, errorHtml);
        } catch (err) {
            lastError = err;
            if ((err as NodeJS.ErrnoException)?.code !== 'EADDRINUSE') throw err;
        }
    }
    throw new OAuthFlowError(
        'ports_busy',
        `Every callback port in [${opts.candidatePorts.join(', ')}] is in use`
            + ` (last error: ${(lastError as Error)?.message ?? 'unknown'}).`
            + ' Close the application holding the port, or use the manual code-paste sign-in.',
    );
}

function listenOn(
    port: number,
    callbackPath: string,
    timeoutMs: number,
    expectedState: string | undefined,
    stateMatches: ((received: string, expected: string) => boolean) | undefined,
    successHtml: string,
    errorHtml: string,
): Promise<LoopbackServer> {
    return new Promise((resolveListen, rejectListen) => {
        const sockets = new Set<Socket>();
        let settled = false;
        const timeout = setTimeout(() => {
            settle(undefined, new OAuthFlowError(
                'timeout',
                `No OAuth callback arrived within ${Math.round(timeoutMs / 1000)}s on port ${port}`,
            ));
        }, timeoutMs);
        timeout.unref();

        let resolveFlow!: (r: LoopbackCallbackResult) => void;
        let rejectFlow!: (e: Error) => void;
        const flow = new Promise<LoopbackCallbackResult>((res, rej) => {
            resolveFlow = res;
            rejectFlow = rej;
        });
        flow.catch(() => undefined);

        function settle(result: LoopbackCallbackResult | undefined, error: Error | undefined): void {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            for (const socket of sockets) socket.destroy();
            sockets.clear();
            server.close();
            if (error) rejectFlow(error);
            else if (result) resolveFlow(result);
        }

        function respondThen(
            res: http.ServerResponse,
            status: number,
            html: string,
            after?: () => void,
        ): void {
            const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
            if (after) headers['connection'] = 'close';
            res.writeHead(status, headers);
            if (!after) {
                res.end(html);
                return;
            }
            let fired = false;
            const once = () => {
                if (fired) return;
                fired = true;
                sockets.delete(res.socket as Socket);
                after();
            };
            res.on('finish', once);
            res.on('close', once);
            res.end(html);
        }

        const server = http.createServer((req, res) => {
            if (req.method && req.method !== 'GET') {
                respondThen(res, 405, errorHtml);
                return;
            }
            let url: URL;
            try {
                url = new URL(req.url ?? '/', 'http://127.0.0.1');
            } catch {
                respondThen(res, 400, errorHtml);
                return;
            }
            if (url.pathname !== callbackPath) {
                respondThen(res, 404, errorHtml);
                return;
            }
            if (settled) {
                respondThen(res, 410, errorHtml);
                return;
            }

            const errorParam = url.searchParams.get('error');
            if (errorParam !== null) {
                const state = url.searchParams.get('state');
                if (expectedState !== undefined && state !== null && !(stateMatches
                    ? stateMatches(state, expectedState) : state === expectedState)) {
                    respondThen(res, 400, errorHtml, () => settle(undefined,
                        new OAuthFlowError('state_mismatch', 'OAuth state mismatch')));
                    return;
                }
                const desc = url.searchParams.get('error_description');
                respondThen(res, 400, errorHtml, () => settle(undefined, new OAuthFlowError(
                    errorParam,
                    desc ? `Authorization failed: ${errorParam} - ${desc}` : `Authorization failed: ${errorParam}`,
                )));
                return;
            }

            const code = url.searchParams.get('code');
            if (!code) {
                respondThen(res, 400, errorHtml);
                return;
            }

            const state = url.searchParams.get('state') ?? undefined;
            const stateOk = expectedState === undefined
                ? true
                : state !== undefined
                    && (stateMatches
                        ? stateMatches(state, expectedState)
                        : state === expectedState);
            if (!stateOk) {
                respondThen(res, 400, errorHtml, () => settle(
                    undefined,
                    new OAuthFlowError('state_mismatch', 'OAuth state mismatch - possible stale or forged callback'),
                ));
                return;
            }

            const result: LoopbackCallbackResult = {
                code,
                state,
                iss: url.searchParams.get('iss') ?? undefined,
                clientId: url.searchParams.get('client_id') ?? undefined,
            };
            respondThen(res, 200, successHtml, () => settle(result, undefined));
        });

        const closed = new Promise<void>((resolve) => server.once('close', resolve));

        server.on('connection', (socket) => {
            sockets.add(socket);
            socket.on('close', () => sockets.delete(socket));
        });

        server.on('error', (err) => {
            if ((err as NodeJS.ErrnoException)?.code === 'EADDRINUSE' && !settled) {
                clearTimeout(timeout);
                rejectListen(err);
                return;
            }
            settle(undefined, err as Error);
            rejectListen(err);
        });

        server.listen(port, '127.0.0.1', () => {
            const address = server.address() as AddressInfo;
            resolveListen({
                port: address.port,
                callbackPath,
                redirectUri: `http://127.0.0.1:${address.port}${callbackPath}`,
                waitForCallback: () => flow,
                cancel: () => {
                    settle(undefined, new OAuthCancelledError());
                    return closed;
                },
                dispose: () => {
                    if (settled) return closed;
                    settled = true;
                    clearTimeout(timeout);
                    for (const socket of sockets) socket.destroy();
                    sockets.clear();
                    server.close();
                    return closed;
                },
            });
        });
    });
}
