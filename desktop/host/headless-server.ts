import path from 'node:path';
import { apiModeLimitSchema, type ApiModeLimit } from '../shared/api-contracts';
import { locale, type Locale } from '../shared/contracts';
import { resolveDefaultXratuDataDir } from './external-api-auth';
import { createXratuServiceCore } from './service-core';

export interface HeadlessServerOptions {
    readonly dataDir?: string;
    readonly defaultLocale?: Locale;
    readonly port?: number;
    readonly defaultModeLimit?: ApiModeLimit;
    readonly allowLocalAutoAuth?: boolean;
}

export async function startHeadlessXratuServer(opts: HeadlessServerOptions = {}) {
    const dataDirectory = path.resolve(opts.dataDir ?? resolveDefaultXratuDataDir());
    const core = createXratuServiceCore({
        dataDirectory,
        defaultLocale: opts.defaultLocale ?? 'en',
        headless: true,
        hasBrowserCapability: false,
        hasKeyringCapability: false,
        externalApiOverride: {
            enabled: true,
            ...(opts.port !== undefined ? { port: opts.port } : {}),
            ...(opts.defaultModeLimit !== undefined ? { defaultModeLimit: opts.defaultModeLimit } : {}),
            ...(opts.allowLocalAutoAuth !== undefined ? { allowLocalAutoAuth: opts.allowLocalAutoAuth } : {}),
        },
    });
    await core.ready();
    const status = await core.getExternalApiStatus();
    if (!status.running || !status.origin) {
        await core.shutdown();
        throw new Error(status.error || 'Failed to start Xratu local API server.');
    }
    return { core, status, dataDirectory };
}

function parseCliArgs(argv: readonly string[]): HeadlessServerOptions & { json?: boolean } {
    const opts: {
        dataDir?: string;
        defaultLocale?: Locale;
        port?: number;
        defaultModeLimit?: ApiModeLimit;
        allowLocalAutoAuth?: boolean;
        json?: boolean;
    } = {};
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--data-dir' && argv[i + 1]) {
            opts.dataDir = argv[++i];
        } else if (arg === '--port' && argv[i + 1]) {
            const p = Number.parseInt(argv[++i], 10);
            if (!Number.isInteger(p) || p < 0 || p > 65535) {
                throw new Error(`Invalid --port value: ${argv[i]}`);
            }
            opts.port = p;
        } else if (arg === '--mode-limit' && argv[i + 1]) {
            const parsed = apiModeLimitSchema.safeParse(argv[++i]);
            if (!parsed.success) throw new Error(`Invalid --mode-limit value: ${argv[i]}`);
            opts.defaultModeLimit = parsed.data;
        } else if (arg === '--locale' && argv[i + 1]) {
            const parsed = locale.safeParse(argv[++i]);
            if (!parsed.success) throw new Error(`Invalid --locale value: ${argv[i]}`);
            opts.defaultLocale = parsed.data;
        } else if (arg === '--no-local-auto-auth') {
            opts.allowLocalAutoAuth = false;
        } else if (arg === '--json') {
            opts.json = true;
        }
    }
    return opts;
}

const isDirectEntry = typeof require !== 'undefined'
    && require.main === module
    && path.basename(process.argv[1] ?? '').startsWith('headless-server');
if (isDirectEntry) {
    void (async () => {
        const opts = parseCliArgs(process.argv.slice(2));
        const { core, status, dataDirectory } = await startHeadlessXratuServer(opts);
        if (opts.json) {
            process.stdout.write(`${JSON.stringify({
                ready: true,
                dataDir: dataDirectory,
                origin: status.origin,
                rpcUrl: status.rpcUrl,
                sseUrl: status.sseUrl,
                mcpUrl: status.mcpUrl,
                pid: status.pid,
                capabilities: status.capabilities,
            })}\n`);
        } else {
            process.stdout.write(
                `Xratu headless server listening at ${status.origin}\n`
                + `  RPC: ${status.rpcUrl}\n`
                + `  SSE: ${status.sseUrl}\n`
                + `  MCP: ${status.mcpUrl}\n`
                + `  Data: ${dataDirectory}\n`,
            );
        }

        let stopping = false;
        const stop = () => {
            if (stopping) return;
            stopping = true;
            void core.shutdown().finally(() => process.exit(0));
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
    })().catch((err) => {
        process.stderr.write(`xratu headless server failed: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
    });
}
