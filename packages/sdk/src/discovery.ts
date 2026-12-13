import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { XratuConnectOptions, XratuHealth, XratuRuntimeState } from './types.js';
import { XratuApiError } from './types.js';

const RUNTIME_STATE_FILE = 'runtime-state.json';
const LOCAL_AUTH_SECRET_FILE = 'local-api-secret';

export function resolveDefaultXratuDataDir(env: NodeJS.ProcessEnv = process.env): string {
    const explicit = env.XRATU_DATA_DIR?.trim();
    if (explicit) return path.resolve(explicit);
    const home = os.homedir();
    let base: string;
    if (process.platform === 'darwin') {
        base = path.join(home, 'Library', 'Application Support');
    } else if (process.platform === 'win32') {
        base = env.APPDATA?.trim() || path.join(home, 'AppData', 'Roaming');
    } else {
        base = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
    }
    const primary = path.join(base, 'Xratu');
    const legacy = path.join(base, 'Xratu Desktop');
    return !existsSync(primary) && existsSync(legacy) ? legacy : primary;
}

export function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'EPERM';
    }
}

function isLoopbackOrigin(origin: string): boolean {
    try {
        const parsed = new URL(origin);
        if (parsed.protocol !== 'http:') return false;
        const host = parsed.hostname.toLowerCase();
        return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
    } catch {
        return false;
    }
}

/** Health probes target the IPv4 loopback listener used by the local service. */
export function localRuntimeHealthUrl(origin: string): string {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1'
        || parsed.username || parsed.password || parsed.pathname !== '/'
        || parsed.search || parsed.hash) throw new Error('Invalid local runtime origin');
    const port = Number(parsed.port || '80');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local runtime port');
    return `http://127.0.0.1:${port}/v1/health`;
}

export async function discoverRuntimeState(dataDir?: string): Promise<XratuRuntimeState | undefined> {
    const dir = dataDir ? path.resolve(dataDir) : resolveDefaultXratuDataDir();
    try {
        const raw = await readFile(path.join(dir, RUNTIME_STATE_FILE), 'utf8');
        const parsed = JSON.parse(raw) as Partial<XratuRuntimeState>;
        if (
            parsed.version !== 1
            || typeof parsed.pid !== 'number'
            || typeof parsed.origin !== 'string'
            || !isLoopbackOrigin(parsed.origin)
            || !isProcessAlive(parsed.pid)
        ) {
            return undefined;
        }
        return parsed as XratuRuntimeState;
    } catch {
        return undefined;
    }
}

export async function readLocalAuthSecret(dataDir?: string): Promise<string | undefined> {
    const dir = dataDir ? path.resolve(dataDir) : resolveDefaultXratuDataDir();
    try {
        const raw = (await readFile(path.join(dir, LOCAL_AUTH_SECRET_FILE), 'utf8')).trim();
        return raw.length >= 32 ? raw : undefined;
    } catch {
        return undefined;
    }
}

export interface ResolvedConnectionTarget {
    readonly origin: string;
    readonly token: string;
    readonly dataDir: string;
    readonly health?: XratuHealth;
}

export async function resolveConnectionTarget(
    options: XratuConnectOptions = {},
): Promise<ResolvedConnectionTarget> {
    const dataDir = options.dataDir ? path.resolve(options.dataDir) : resolveDefaultXratuDataDir();
    const fetchImpl = options.fetchImpl ?? fetch;

    const runtimeState = await discoverRuntimeState(dataDir);
    let origin = options.url?.trim() || process.env.XRATU_URL?.trim();
    if (!origin) {
        if (!runtimeState) {
            throw new XratuApiError(
                `No running Xratu server found in ${dataDir}. Enable "Local API & MCP" in Xratu Settings or run \`xratu serve\`.`,
                'server_not_running',
            );
        }
        origin = runtimeState.origin;
    }
    while (origin.endsWith('/')) origin = origin.slice(0, -1);

    // Verify /v1/health before transmitting any bearer token.
    let health: XratuHealth | undefined;
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.min(options.timeoutMs ?? 10_000, 10_000));
        try {
            const res = await fetchImpl(`${origin}/v1/health`, { method: 'GET', signal: controller.signal });
            if (!res.ok) {
                throw new XratuApiError(
                    `Xratu server at ${origin} returned HTTP ${res.status} on /v1/health.`,
                    'server_unhealthy',
                    res.status,
                );
            }
            const json = (await res.json()) as Partial<XratuHealth>;
            if (json.ok !== true || json.app !== 'xratu-desktop') {
                throw new XratuApiError(
                    `Service at ${origin} is not a Xratu API server.`,
                    'unexpected_server',
                );
            }
            health = json as XratuHealth;
        } finally {
            clearTimeout(timer);
        }
    } catch (err) {
        if (err instanceof XratuApiError) throw err;
        throw new XratuApiError(
            `Could not connect to Xratu server at ${origin}: ${err instanceof Error ? err.message : String(err)}`,
            'server_unreachable',
            undefined,
            err,
        );
    }

    let token = options.token?.trim() || process.env.XRATU_TOKEN?.trim();
    if (!token) {
        // Never send the local auto-auth secret to an arbitrary URL or spoofed port:
        // require loopback origin AND exact runtime-state origin + verified PID match.
        const verifiedLocal = isLoopbackOrigin(origin)
            && runtimeState !== undefined
            && runtimeState.origin.replace(/\/+$/, '') === origin
            && health?.pid === runtimeState.pid;
        if (verifiedLocal) {
            token = await readLocalAuthSecret(dataDir);
        }
    }

    if (!token) {
        throw new XratuApiError(
            'No Xratu API token found. Pass `token`, set XRATU_TOKEN, or connect to the local discovered Xratu server with local auto-auth enabled.',
            'missing_token',
        );
    }

    return { origin, token, dataDir, health };
}
