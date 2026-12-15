#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import {
    XratuApiError,
    XratuClient,
    discoverRuntimeState,
    resolveConnectionTarget,
    resolveDefaultXratuDataDir,
    type XratuCommand,
    type XratuEngineId,
    type XratuMode,
    type XratuScope,
    type XratuThinkingLevel,
} from '../../packages/sdk/src/index';
import { apiModeLimitSchema, apiScopeSchema } from '../shared/api-contracts';
import { locale, type Locale } from '../shared/contracts';
import { startHeadlessXratuServer } from './headless-server';
import { serveInBackground } from './serve-background';
import { serveWithDesktopRuntime } from './serve-desktop';
import { spawnSync } from 'node:child_process';
import { resolveWindowsCliSpawn } from './cli-engines';
import os from 'node:os';
import { cliInstallPaths, installHermesIntegration } from './cli-install';

const BOOLEAN_FLAGS = new Set<string>([
    'json',
    'no-wait',
    'no-local-auto-auth',
    'help',
    'background',
    'builtin-proxy',
    'no-keyring',
    'adopt',
]);

interface ParsedFlags {
    readonly positionals: string[];
    readonly flags: Record<string, string | boolean>;
}

function parseArgs(argv: readonly string[]): ParsedFlags {
    const positionals: string[] = [];
    const flags: Record<string, string | boolean> = {};
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--') {
            positionals.push(...argv.slice(i + 1));
            break;
        }
        if (arg.startsWith('--')) {
            const eq = arg.indexOf('=');
            if (eq !== -1) {
                flags[arg.slice(2, eq)] = arg.slice(eq + 1);
            } else {
                const key = arg.slice(2);
                if (BOOLEAN_FLAGS.has(key)) {
                    flags[key] = true;
                } else {
                    const next = argv[i + 1];
                    if (next !== undefined && !next.startsWith('--')) {
                        flags[key] = next;
                        i += 1;
                    } else {
                        flags[key] = true;
                    }
                }
            }
        } else {
            positionals.push(arg);
        }
    }
    return { positionals, flags };
}

function flagString(flags: Record<string, string | boolean>, key: string): string | undefined {
    const val = flags[key];
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function flagBool(flags: Record<string, string | boolean>, key: string): boolean {
    return flags[key] === true || flags[key] === 'true' || flags[key] === '1';
}

function flagInt(flags: Record<string, string | boolean>, key: string): number | undefined {
    const raw = flagString(flags, key);
    if (!raw) return undefined;
    const n = Number.parseInt(raw, 10);
    if (!Number.isInteger(n)) throw new Error(`Invalid integer for --${key}: ${raw}`);
    return n;
}

function readAllStdin(): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
        process.stdin.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        process.stdin.once('error', reject);
    });
}

function printHelp(): void {
    process.stdout.write(
        `Xratu CLI & External Agent Bridge\n\n`
        + `Usage:\n`
        + `  xratu status [--data-dir <dir>] [--json]\n`
        + `  xratu integrations hermes install [--home <Hermes home>] [--adopt]\n`
        + `  xratu serve [--background] [--no-keyring] [--data-dir <dir>] [--port <n>] [--mode-limit plan|ask|auto-edit|auto|full] [--locale en|fa] [--json]\n`
        + `  xratu run "<prompt>" [--project <path|uuid>] [--session <uuid>] [--engine xratu|claude|codex|opencode|antigravity]\n`
        + `                       [--model <id>] [--connection <id>] [--mode <mode>] [--thinking <level>] [--builtin-proxy] [--no-wait] [--timeout <ms>] [--json]\n`
        + `  xratu rpc '<json-command>' [--url <origin>] [--data-dir <dir>]\n`
        + `  xratu mcp-stdio [--url <origin>] [--data-dir <dir>] [--mode-limit <mode>]\n`
        + `  xratu mcp-call <tool> ['<json-args>'] [--url <origin>] [--data-dir <dir>] [--mode-limit <mode>]\n`
        + `  xratu events [--after-seq <n>] [--project <uuid>] [--session <uuid>]\n`
        + `  xratu token list | create <label> [--scopes mcp,read,operate,admin] [--mode-limit ask] [--ttl-days 30] | revoke <id>\n\n`
        + `Environment:\n`
        + `  XRATU_URL       Override server origin (default: discovered from runtime-state.json)\n`
        + `  XRATU_TOKEN     Bearer token (never pass secrets in CLI arguments)\n`
        + `  XRATU_DATA_DIR  Override Xratu userData directory\n\n`
        + `Exit codes (xratu run):\n`
        + `  0  Completed\n`
        + `  1  Error / failed\n`
        + `  2  Paused waiting for human approval, question, or secret\n`,
    );
}

async function connectFromFlags(flags: Record<string, string | boolean>): Promise<XratuClient> {
    const modeLimitRaw = flagString(flags, 'mode-limit');
    let modeLimit: XratuMode | undefined;
    if (modeLimitRaw) {
        const parsed = apiModeLimitSchema.safeParse(modeLimitRaw);
        if (!parsed.success) throw new Error(`Invalid --mode-limit: ${modeLimitRaw}`);
        modeLimit = parsed.data;
    }
    return XratuClient.connect({
        url: flagString(flags, 'url'),
        dataDir: flagString(flags, 'data-dir'),
        modeLimit,
    });
}

function extractSseJsonLines(body: string): string[] {
    const out: string[] = [];
    for (const block of body.replace(/\r\n/g, '\n').split('\n\n')) {
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
            if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        const joined = dataLines.join('\n').trim();
        if (joined) out.push(joined);
    }
    return out;
}

async function runMcpStdioBridge(flags: Record<string, string | boolean>): Promise<void> {
    const modeLimitRaw = flagString(flags, 'mode-limit');
    let modeLimit: XratuMode | undefined;
    if (modeLimitRaw) {
        const parsed = apiModeLimitSchema.safeParse(modeLimitRaw);
        if (!parsed.success) throw new Error(`Invalid --mode-limit: ${modeLimitRaw}`);
        modeLimit = parsed.data;
    }

    const target = await resolveConnectionTarget({
        url: flagString(flags, 'url'),
        dataDir: flagString(flags, 'data-dir'),
        modeLimit,
    });

    const endpoint = `${target.origin}/mcp`;
    let mcpSessionId: string | undefined;
    let initPending: Promise<void> = Promise.resolve();
    const inFlight = new Set<Promise<void>>();
    const activeById = new Map<string, AbortController>();

    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const sendLine = (obj: unknown) => {
        process.stdout.write(`${JSON.stringify(obj)}\n`);
    };

    const forwardMessage = async (trimmed: string, parsed: { id?: string | number | null; method?: string; params?: Record<string, unknown> }) => {
        const isInit = parsed.method === 'initialize';
        if (!isInit) {
            // Wait for initialize to finish so mcpSessionId is populated, then run concurrently!
            await initPending;
        }

        if (parsed.method === 'notifications/cancelled') {
            const reqId = parsed.params?.requestId;
            if (typeof reqId === 'string' || typeof reqId === 'number') {
                activeById.get(String(reqId))?.abort();
            }
        }

        const abort = new AbortController();
        const idKey = parsed.id !== undefined && parsed.id !== null ? String(parsed.id) : undefined;
        if (idKey) activeById.set(idKey, abort);

        try {
            const headers: Record<string, string> = {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                Authorization: `Bearer ${target.token}`,
                ...(mcpSessionId ? { 'Mcp-Session-Id': mcpSessionId } : {}),
                ...(modeLimit ? { 'Xratu-Mode-Limit': modeLimit } : {}),
            };
            const res = await fetch(endpoint, {
                method: 'POST',
                headers,
                body: trimmed,
                signal: abort.signal,
            });
            const sid = res.headers.get('mcp-session-id');
            if (sid) mcpSessionId = sid;
            if (res.status === 202 || res.status === 204) return;
            const text = await res.text();
            if (!res.ok) {
                if (parsed.id !== undefined) {
                    sendLine({
                        jsonrpc: '2.0',
                        id: parsed.id,
                        error: { code: -32000, message: `Xratu MCP HTTP ${res.status}: ${text}` },
                    });
                }
                return;
            }
            const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
            if (contentType.includes('text/event-stream')) {
                for (const payload of extractSseJsonLines(text)) {
                    process.stdout.write(`${payload}\n`);
                }
            } else if (text.trim().length > 0) {
                process.stdout.write(`${text.trim()}\n`);
            }
        } catch (err) {
            if (abort.signal.aborted) return;
            if (parsed.id !== undefined) {
                sendLine({
                    jsonrpc: '2.0',
                    id: parsed.id,
                    error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
                });
            }
        } finally {
            if (idKey && activeById.get(idKey) === abort) {
                activeById.delete(idKey);
            }
        }
    };

    const abortAll = () => {
        for (const ctrl of activeById.values()) ctrl.abort();
        activeById.clear();
    };
    process.once('SIGINT', abortAll);
    process.once('SIGTERM', abortAll);

    rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
        try {
            parsed = JSON.parse(trimmed) as { id?: string | number | null; method?: string; params?: Record<string, unknown> };
        } catch {
            sendLine({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
            return;
        }

        const task = forwardMessage(trimmed, parsed);
        if (parsed.method === 'initialize') {
            initPending = task.catch(() => undefined);
        }
        inFlight.add(task);
        void task.finally(() => inFlight.delete(task));
    });

    await new Promise<void>((resolve) => {
        rl.once('close', () => {
            void Promise.allSettled([...inFlight]).then(async () => {
                if (mcpSessionId) {
                    await fetch(endpoint, {
                        method: 'DELETE',
                        headers: {
                            Authorization: `Bearer ${target.token}`,
                            'Mcp-Session-Id': mcpSessionId,
                        },
                    }).catch(() => undefined);
                }
                resolve();
            });
        });
    });
}

async function main(): Promise<void> {
    const argv = process.argv.slice(2);
    const subcommand = argv[0];
    if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
        printHelp();
        return;
    }

    const { positionals, flags } = parseArgs(argv.slice(1));
    if (subcommand === 'integrations') {
        if (positionals[0] !== 'hermes' || positionals[1] !== 'install') throw new Error('Usage: xratu integrations hermes install [--home <Hermes home>] [--adopt]');
        if ('home' in flags && !flagString(flags, 'home')) throw new Error('--home requires a directory');
        const home = path.resolve(flagString(flags, 'home') || process.env.HERMES_HOME || path.join(os.homedir(), '.hermes'));
        const source = path.join(__dirname, 'integrations', 'hermes');
        const root = process.env.XRATU_CLI_INSTALL_ROOT || cliInstallPaths().root;
        installHermesIntegration(source, root, home, flagBool(flags, 'adopt'));
        const environment: NodeJS.ProcessEnv = { ...process.env, HERMES_HOME: home };
        if (process.platform === 'win32') {
            const currentPath = environment.PATH ?? environment.Path ?? '';
            delete environment.Path;
            environment.PATH = [
                currentPath,
                path.join(os.homedir(), '.local', 'bin'),
                path.join(home, 'hermes-agent', 'venv', 'Scripts'),
            ].filter(Boolean).join(path.delimiter);
        }
        const runHermes = (args: string[], opts: { encoding?: 'utf8'; stdio?: 'inherit' }) => {
            if (process.platform !== 'win32') {
                return spawnSync('hermes', args, { env: environment, windowsHide: true, ...opts });
            }
            const direct = spawnSync('hermes.exe', args, { env: environment, windowsHide: true, ...opts });
            if ((direct.error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return direct;
            const spec = resolveWindowsCliSpawn('hermes.cmd', args, 'win32', { env: environment });
            return spawnSync(spec.file, spec.args, {
                env: environment,
                windowsHide: true,
                ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
                ...opts,
            });
        };
        const key = 'platforms.telegram.extra.command_menu.priority';
        const current = runHermes(['config', 'get', key, '--json'], { encoding: 'utf8' });
        if (current.error) throw current.error;
        const value: unknown = current.status === 0 ? JSON.parse(String(current.stdout ?? '[]')) : [];
        const priorities = typeof value === 'string' ? [value] : value ?? [];
        if (!Array.isArray(priorities) || !priorities.every(item => typeof item === 'string')) throw new Error('Invalid Hermes command menu priority; preserving configuration');
        for (const args of [
            ['plugins', 'enable', 'xratu-controls', '--no-allow-tool-override'],
            ...(!priorities.includes('proxy') ? [['config', 'set', key, JSON.stringify(['proxy', ...priorities])]] : []),
        ]) {
            const result = runHermes(args, { stdio: 'inherit' });
            if (result.error || result.status !== 0) throw new Error(`Hermes configuration failed: ${result.error?.message || result.status}. Runtime files were installed; rerun this command to finish.`);
        }
        process.stdout.write(`Xratu Hermes integration installed in ${home}. Future Xratu app updates will refresh it. Restart a running Hermes gateway when idle to publish commands.\n`);
        return;
    }
    const jsonOut = flagBool(flags, 'json');

    if (subcommand === 'status') {
        const dataDir = flagString(flags, 'data-dir') ?? resolveDefaultXratuDataDir();
        const urlOverride = flagString(flags, 'url') ?? process.env.XRATU_URL;
        const state = await discoverRuntimeState(dataDir);
        const probeOrigin = urlOverride ? urlOverride.replace(/\/+$/, '') : state?.origin;
        let verified = false;
        let healthInfo: { ok?: boolean; app?: string; pid?: number } | null = null;
        if (probeOrigin) {
            try {
                const res = await fetch(`${probeOrigin}/v1/health`, { signal: AbortSignal.timeout(3000) });
                if (res.ok) {
                    const health = (await res.json()) as { ok?: boolean; app?: string; pid?: number };
                    healthInfo = health;
                    verified = health.ok === true && health.app === 'xratu-desktop'
                        && (urlOverride ? true : health.pid === state?.pid);
                }
            } catch {
                verified = false;
            }
        }
        if (!verified || (!state && !urlOverride)) {
            // Check whether Xratu Desktop is running locally with External API disabled.
            let desktopRunning = false;
            let desktopPid: number | undefined;
            try {
                const rawLock = await readFile(path.join(dataDir, 'xratu-service.lock'), 'utf8');
                const lock = JSON.parse(rawLock) as { pid?: number };
                if (typeof lock.pid === 'number' && lock.pid > 0) {
                    process.kill(lock.pid, 0);
                    desktopRunning = true;
                    desktopPid = lock.pid;
                }
            } catch {
                // Lock absent or PID no longer alive.
            }
            if (jsonOut) {
                process.stdout.write(`${JSON.stringify({
                    running: false,
                    dataDir,
                    ...(desktopRunning ? { desktopRunning: true, desktopPid, externalApiEnabled: false } : {}),
                })}\n`);
            } else if (desktopRunning) {
                process.stdout.write(
                    `Xratu is running (PID ${desktopPid}), but the External API & MCP server is disabled.\n`
                    + `Enable it in Settings -> API & SDK, or run \`xratu serve\`.\n`,
                );
            } else {
                process.stdout.write(`Xratu API server is not running (checked ${dataDir}).\n`);
            }
            process.exitCode = 1;
            return;
        }
        if (jsonOut) {
            process.stdout.write(`${JSON.stringify({
                running: true,
                ...(state ?? { origin: probeOrigin, pid: healthInfo?.pid }),
            })}\n`);
        } else {
            process.stdout.write(
                `Xratu API server running\n`
                + `  Origin:  ${state?.origin ?? probeOrigin}\n`
                + (state ? `  RPC:     ${state.rpcUrl}\n  SSE:     ${state.sseUrl}\n  MCP:     ${state.mcpUrl}\n` : '')
                + `  PID:     ${state?.pid ?? healthInfo?.pid ?? 'unknown'}\n`
                + `  Browser: ${state?.capabilities.browser ? 'available' : 'unavailable (headless)'}\n`,
            );
        }
        return;
    }

    if (subcommand === 'serve') {
        if (flagBool(flags, 'background')) {
            const ready = await serveInBackground(process.argv.slice(3), flagString(flags, 'data-dir'));
            process.stdout.write(jsonOut ? `${JSON.stringify(ready)}\n` : `Xratu server ready at ${ready.origin} (PID ${ready.pid})\n`);
            return;
        }
        const modeRaw = flagString(flags, 'mode-limit');
        const modeLimit = modeRaw ? apiModeLimitSchema.parse(modeRaw) : undefined;
        const locRaw = flagString(flags, 'locale');
        const defaultLocale: Locale | undefined = locRaw ? locale.parse(locRaw) : undefined;
        if (!flagBool(flags, 'no-keyring') && await serveWithDesktopRuntime(path.resolve(flagString(flags, 'data-dir') ?? resolveDefaultXratuDataDir()), {
            ...(flagInt(flags, 'port') !== undefined ? { port: flagInt(flags, 'port') } : {}),
            ...(modeLimit ? { defaultModeLimit: modeLimit } : {}),
            ...(flagBool(flags, 'no-local-auto-auth') ? { allowLocalAutoAuth: false } : {}),
        }, jsonOut, defaultLocale)) return;
        const { core, status, dataDirectory } = await startHeadlessXratuServer({
            dataDir: flagString(flags, 'data-dir'),
            port: flagInt(flags, 'port'),
            defaultModeLimit: modeLimit,
            defaultLocale,
            allowLocalAutoAuth: flagBool(flags, 'no-local-auto-auth') ? false : undefined,
        });
        // A launcher may terminate us immediately after receiving readiness.
        const stopped = new Promise<void>((resolve, reject) => {
            const stop = () => {
                process.removeListener('SIGINT', stop);
                process.removeListener('SIGTERM', stop);
                void core.shutdown().then(resolve, reject);
            };
            process.once('SIGINT', stop);
            process.once('SIGTERM', stop);
        });
        if (process.send && process.connected) {
            process.send({ ready: true, dataDir: dataDirectory, ...status }, () => {
                if (process.connected) process.disconnect();
            });
        }
        if (jsonOut) {
            process.stdout.write(`${JSON.stringify({ ready: true, dataDir: dataDirectory, ...status })}\n`);
        } else {
            process.stdout.write(
                `Xratu headless server listening at ${status.origin}\n`
                + `  RPC:  ${status.rpcUrl}\n`
                + `  SSE:  ${status.sseUrl}\n`
                + `  MCP:  ${status.mcpUrl}\n`
                + `  Data: ${dataDirectory}\n`,
            );
        }
        await stopped;
        return;
    }

    if (subcommand === 'mcp-stdio') {
        await runMcpStdioBridge(flags);
        return;
    }

    if (subcommand === 'mcp-call') {
        const toolName = positionals[0];
        if (!toolName) throw new Error('Usage: xratu mcp-call <tool> [json-arguments]');
        const rawArgs = positionals[1] ?? '{}';
        const args = JSON.parse(rawArgs) as Record<string, unknown>;
        const client = await connectFromFlags(flags);
        try {
            const result = await client.mcp.callTool(toolName, args);
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
            if (result.isError) process.exitCode = 1;
        } finally {
            await client.mcp.close();
        }
        return;
    }

    if (subcommand === 'rpc') {
        const raw = positionals[0] && positionals[0] !== '-'
            ? positionals[0]
            : await readAllStdin();
        const cmd = JSON.parse(raw) as XratuCommand;
        const client = await connectFromFlags(flags);
        const reply = await client.rpc(cmd);
        process.stdout.write(`${JSON.stringify(reply, null, 2)}\n`);
        if (reply.status === 'error') process.exitCode = 1;
        return;
    }

    if (subcommand === 'events') {
        const client = await connectFromFlags(flags);
        const controller = new AbortController();
        process.once('SIGINT', () => controller.abort());
        process.once('SIGTERM', () => controller.abort());
        try {
            for await (const ev of client.events({
                afterSeq: flagInt(flags, 'after-seq'),
                projectId: flagString(flags, 'project'),
                sessionId: flagString(flags, 'session'),
                signal: controller.signal,
            })) {
                process.stdout.write(`${JSON.stringify(ev)}\n`);
            }
        } catch (err) {
            if (!controller.signal.aborted) throw err;
        }
        return;
    }

    if (subcommand === 'token') {
        const action = positionals[0];
        const client = await connectFromFlags(flags);
        if (action === 'list') {
            const reply = await client.tokens.status();
            process.stdout.write(`${JSON.stringify(reply, null, 2)}\n`);
            return;
        }
        if (action === 'create') {
            const label = positionals[1];
            if (!label) throw new Error('Usage: xratu token create <label> [--scopes mcp,read,operate,admin] [--mode-limit ask]');
            const rawScopes = (flagString(flags, 'scopes') ?? 'mcp,read,operate')
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean);
            const scopes: XratuScope[] = rawScopes.map((s) => apiScopeSchema.parse(s));
            const modeLimit = apiModeLimitSchema.parse(flagString(flags, 'mode-limit') ?? 'ask');
            const ttlDays = flagInt(flags, 'ttl-days');
            const reply = await client.tokens.create({ label, scopes, modeLimit, ttlDays });
            process.stdout.write(`${JSON.stringify(reply, null, 2)}\n`);
            return;
        }
        if (action === 'revoke') {
            const tokenId = positionals[1];
            if (!tokenId) throw new Error('Usage: xratu token revoke <tokenId>');
            const reply = await client.tokens.revoke(tokenId);
            process.stdout.write(`${JSON.stringify(reply, null, 2)}\n`);
            return;
        }
        throw new Error(`Unknown token subcommand "${action ?? ''}". Expected list, create, or revoke.`);
    }

    if (subcommand === 'run') {
        const prompt = positionals.join(' ').trim() || (!process.stdin.isTTY ? (await readAllStdin()).trim() : '');
        if (!prompt) throw new Error('Usage: xratu run "<prompt>" [options]');
        const client = await connectFromFlags(flags);
        const projectArg = flagString(flags, 'project');
        const isUuid = projectArg ? /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectArg) : false;
        const modeRaw = flagString(flags, 'mode');
        const mode = modeRaw ? apiModeLimitSchema.parse(modeRaw) : undefined;
        const handle = await client.threads.run({
            prompt,
            ...(projectArg ? (isUuid ? { projectId: projectArg } : { projectPath: path.resolve(projectArg) }) : {}),
            sessionId: flagString(flags, 'session'),
            engineId: flagString(flags, 'engine') as XratuEngineId | undefined,
            connectionId: flagString(flags, 'connection'),
            model: flagString(flags, 'model'),
            mode,
            thinkingLevel: flagString(flags, 'thinking') as XratuThinkingLevel | undefined,
            builtinProxyEnabled: flagBool(flags, 'builtin-proxy'),
        });

        if (flagBool(flags, 'no-wait')) {
            process.stdout.write(`${JSON.stringify({
                outcome: 'started',
                projectId: handle.projectId,
                sessionId: handle.sessionId,
                runId: handle.runId,
            })}\n`);
            return;
        }

        let streamedAny = false;
        const result = await handle.wait({
            timeoutMs: flagInt(flags, 'timeout') ?? 120_000,
            onDelta: (delta) => {
                if (!jsonOut) {
                    streamedAny = true;
                    process.stdout.write(delta);
                }
            },
        });

        if (jsonOut) {
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
            if (!streamedAny && result.text) process.stdout.write(result.text);
            if (!result.text.endsWith('\n')) process.stdout.write('\n');
            if (result.outcome === 'needs_approval') {
                process.stderr.write(`Thread ${result.sessionId} paused waiting for approval (${result.pendingApproval?.approvalId ?? ''}).\n`);
            } else if (result.outcome === 'needs_answer') {
                process.stderr.write(`Thread ${result.sessionId} paused waiting for an answer (${result.pendingQuestion?.questionId ?? ''}).\n`);
            } else if (result.outcome === 'needs_secret') {
                process.stderr.write(`Thread ${result.sessionId} paused waiting for a secret in Xratu (${result.pendingSecretRequest?.requestId ?? ''}).\n`);
            }
        }

        if (result.outcome === 'needs_approval' || result.outcome === 'needs_answer' || result.outcome === 'needs_secret') {
            process.exitCode = 2;
        } else if (result.outcome !== 'completed') {
            process.exitCode = 1;
        }
        return;
    }

    throw new Error(`Unknown command "${subcommand}". Run \`xratu help\` for usage.`);
}

void main().catch((err) => {
    const message = err instanceof XratuApiError
        ? `${err.message} (${err.code})`
        : (err instanceof Error ? err.message : String(err));
    process.stderr.write(`xratu: ${message}\n`);
    process.exit(1);
});
