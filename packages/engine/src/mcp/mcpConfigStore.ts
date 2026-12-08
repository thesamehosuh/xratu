/**
 * Desktop MCP server configuration store (Cline-compatible `{ "mcpServers": {...} }`).
 *
 * Adapted from ~/Projects/xratu/src/mcpConfig.ts@3c14c42 without VS Code APIs:
 * - Global:    <appDataDir>/mcp.json
 * - Workspace: <workspaceRoot>/.xratu/mcp.json (overrides global per key; opt-in trust aware)
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { link, lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { ExternalServerConfig, LoadedMcpConfig, McpConfigSource, McpTransportType } from './mcpClient';
import { MCP_REGISTRY } from './mcpRegistry';

export type McpSaveTarget = 'global' | 'workspace';

export const SECRET_REF_RE = /^\$\{secret:(xratu\.mcp\.[a-f0-9]{64})\}$/;

export interface McpSecretVault {
    store(id: string, plaintext: string): Promise<void>;
    get(id: string): Promise<string | undefined>;
}

export interface McpSecretContext {
    scope: string;
    server: string;
}

const secretContextByConfig = new WeakMap<ExternalServerConfig, McpSecretContext>();

export function bindMcpSecretContext(config: ExternalServerConfig, context: McpSecretContext): ExternalServerConfig {
    secretContextByConfig.set(config, context);
    return config;
}

export function getMcpSecretContext(config: ExternalServerConfig): McpSecretContext | undefined {
    return secretContextByConfig.get(config);
}

export type McpRuntimeDestination =
    | { transport: 'stdio'; command: string; args: string[]; cwd: string | null }
    | { transport: 'streamableHttp' | 'sse' | 'websocket'; url: string }
    | { transport: 'unknown' };

export function resolveMcpTransport(cfg: ExternalServerConfig): McpTransportType | null {
    if (cfg.type) return cfg.type;
    if (typeof cfg.url === 'string' && cfg.url.trim()) return 'streamableHttp';
    if (typeof cfg.command === 'string' && cfg.command.trim()) return 'stdio';
    return null;
}

function normalizeMcpUrl(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
        return new URL(trimmed).toString();
    } catch {
        return trimmed;
    }
}

export function resolveMcpRuntimeDestination(config: ExternalServerConfig): McpRuntimeDestination {
    const transport = resolveMcpTransport(config);
    if (transport === 'stdio') {
        return {
            transport: 'stdio',
            command: typeof config.command === 'string' ? config.command : '',
            args: Array.isArray(config.args) ? config.args.map((a) => String(a)) : [],
            cwd: typeof config.cwd === 'string' && config.cwd.trim() ? path.resolve(config.cwd) : null,
        };
    }
    if (transport === 'streamableHttp' || transport === 'sse' || transport === 'websocket') {
        return {
            transport,
            url: typeof config.url === 'string' ? normalizeMcpUrl(config.url) : '',
        };
    }
    return { transport: 'unknown' };
}

export function deriveMcpSecretId(
    scope: string,
    server: string,
    field: 'headers' | 'env',
    name: string,
    config: ExternalServerConfig,
): string {
    const destination = resolveMcpRuntimeDestination(config);
    return 'xratu.mcp.' + createHash('sha256')
        .update(JSON.stringify([scope, server, field, name, destination]))
        .digest('hex');
}

export function validateMcpSecretRefs(
    config: ExternalServerConfig,
    context: McpSecretContext,
): void {
    for (const field of ['headers', 'env'] as const) {
        if (!config[field]) continue;
        for (const [name, value] of Object.entries(config[field]!)) {
            if (typeof value !== 'string') throw new Error('MCP header and env values must be strings.');
            const match = SECRET_REF_RE.exec(value);
            if (!match && value.startsWith('${secret:')) {
                throw new Error('Only Xratu MCP secret references are allowed.');
            }
            if (match) {
                const expectedId = deriveMcpSecretId(context.scope, context.server, field, name, config);
                if (match[1] !== expectedId) {
                    throw new Error('MCP secret reference does not match this server configuration. Re-enter its value in Settings.');
                }
            }
        }
    }
}

export async function protectMcpSecrets(
    scope: string,
    servers: Record<string, ExternalServerConfig>,
    vault: McpSecretVault,
): Promise<Record<string, ExternalServerConfig>> {
    const result: Record<string, ExternalServerConfig> = {};
    for (const [server, config] of Object.entries(servers)) {
        const next: ExternalServerConfig = { ...config };
        for (const field of ['headers', 'env'] as const) {
            if (!config[field]) continue;
            next[field] = {};
            for (const [name, value] of Object.entries(config[field]!)) {
                if (typeof value !== 'string') throw new Error('MCP header and env values must be strings.');
                if (!value) {
                    next[field]![name] = value;
                    continue;
                }
                const expectedId = deriveMcpSecretId(scope, server, field, name, config);
                const match = SECRET_REF_RE.exec(value);
                if (match) {
                    if (match[1] !== expectedId) {
                        throw new Error('MCP secret reference cannot be reused across config scopes, servers, fields, or destinations.');
                    }
                    next[field]![name] = value;
                    continue;
                }
                if (value.startsWith('${secret:')) {
                    throw new Error('Only Xratu MCP secret references are allowed.');
                }
                await vault.store(expectedId, value);
                next[field]![name] = `\${secret:${expectedId}}`;
            }
        }
        result[server] = next;
    }
    return result;
}

export async function resolveMcpSecrets(
    config: ExternalServerConfig,
    vault: McpSecretVault,
    context?: McpSecretContext,
): Promise<ExternalServerConfig> {
    const effectiveContext = context ?? getMcpSecretContext(config);
    const result: ExternalServerConfig = { ...config };
    for (const field of ['headers', 'env'] as const) {
        if (!config[field]) continue;
        result[field] = {};
        for (const [name, value] of Object.entries(config[field]!)) {
            if (typeof value !== 'string') throw new Error('MCP header and env values must be strings.');
            const match = SECRET_REF_RE.exec(value);
            if (!match && value.startsWith('${secret:')) {
                throw new Error('Only Xratu MCP secret references are allowed.');
            }
            if (match) {
                if (!effectiveContext) {
                    throw new Error('MCP secret reference cannot be resolved without server scope context.');
                }
                const expectedId = deriveMcpSecretId(effectiveContext.scope, effectiveContext.server, field, name, config);
                if (match[1] !== expectedId) {
                    throw new Error('MCP secret reference does not match this server configuration. Re-enter its value in Settings.');
                }
            }
            const resolved = match ? await vault.get(match[1]) : value;
            if (resolved === undefined) {
                throw new Error('An MCP secret reference is unavailable. Re-enter its value in Settings.');
            }
            result[field]![name] = resolved;
        }
    }
    return result;
}

/** Mask secret references so UI views show that a value is protected without exposing plaintext. */
export function isMcpSecretRef(value: string): boolean {
    return SECRET_REF_RE.test(value);
}

function readServerFile(filePath: string): Record<string, ExternalServerConfig> | null {
    if (!fs.existsSync(filePath)) return null;
    try {
        const text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
        const raw = JSON.parse(text) as Record<string, unknown>;
        const servers = raw && typeof raw === 'object'
            ? (raw.mcpServers && typeof raw.mcpServers === 'object' ? raw.mcpServers : raw)
            : null;
        return servers && typeof servers === 'object' ? (servers as Record<string, ExternalServerConfig>) : {};
    } catch {
        return {};
    }
}

async function canonicalConfigScope(filePath: string): Promise<string> {
    try {
        const realDir = await realpath(path.dirname(filePath));
        return path.join(realDir, path.basename(filePath));
    } catch {
        return path.resolve(filePath);
    }
}

function isStrictlyWithin(root: string, target: string): boolean {
    const rel = path.relative(root, target);
    return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

async function writeServerFile(
    filePath: string,
    servers: Record<string, ExternalServerConfig>,
    replace: boolean,
): Promise<void> {
    const directory = path.dirname(filePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, `mcp-${randomUUID()}.tmp`);
    try {
        await writeFile(temporary, JSON.stringify({ mcpServers: servers }, null, 2) + '\n', {
            encoding: 'utf8',
            flag: 'wx',
            mode: 0o600,
        });
        if (replace) await rename(temporary, filePath);
        else await link(temporary, filePath);
    } catch (error) {
        if (replace || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
        await rm(temporary, { force: true });
    }
}

export class DesktopMcpConfigStore {
    private defaultSeed?: Promise<void>;

    constructor(
        private readonly appDataDir: string,
        private readonly vault?: McpSecretVault,
    ) {}

    get globalPath(): string {
        return path.join(this.appDataDir, 'mcp.json');
    }

    workspacePath(workspaceRoot?: string): string | null {
        return workspaceRoot ? path.join(workspaceRoot, '.xratu', 'mcp.json') : null;
    }

    private async seedDefaults(): Promise<void> {
        if (fs.existsSync(this.globalPath)) return;
        const servers: Record<string, ExternalServerConfig> = {};
        for (const entry of MCP_REGISTRY) {
            if (!entry.defaultEnabled) continue;
            const { name, ...config } = entry.server;
            servers[name] = config;
        }
        await writeServerFile(this.globalPath, servers, false);
    }

    async load(workspaceRoot?: string, trustWorkspaceConfig = true): Promise<LoadedMcpConfig> {
        this.defaultSeed ??= this.seedDefaults().catch(() => {
            // A read-only profile can still load existing MCP settings.
            this.defaultSeed = undefined;
        });
        await this.defaultSeed;
        const servers: Record<string, ExternalServerConfig> = {};
        const sources: Record<string, McpConfigSource> = {};
        const wsPath = this.workspacePath(workspaceRoot);
        const globalEntries = readServerFile(this.globalPath) ?? {};
        let workspaceEntries: Record<string, ExternalServerConfig> = {};

        const globalScope = await canonicalConfigScope(this.globalPath);
        let workspaceScope = wsPath ? await canonicalConfigScope(wsPath) : null;

        if (wsPath && workspaceRoot && trustWorkspaceConfig) {
            try {
                const wsReal = await realpath(workspaceRoot);
                const fileReal = await realpath(wsPath);
                if (isStrictlyWithin(wsReal, fileReal)) {
                    workspaceScope = fileReal;
                    workspaceEntries = readServerFile(fileReal) ?? {};
                }
            } catch {
                // Missing workspace mcp.json is normal.
            }
        }

        for (const [name, cfg] of Object.entries(globalEntries)) {
            if (cfg && typeof cfg === 'object') {
                const bound = bindMcpSecretContext({ ...cfg }, { scope: globalScope, server: name });
                servers[name] = bound;
                sources[name] = 'global';
            }
        }
        for (const [name, cfg] of Object.entries(workspaceEntries)) {
            if (cfg && typeof cfg === 'object') {
                const bound = bindMcpSecretContext({ ...cfg }, { scope: workspaceScope ?? wsPath ?? 'workspace', server: name });
                servers[name] = bound;
                sources[name] = 'workspace';
            }
        }

        const shadowedGlobalEntries: Record<string, ExternalServerConfig> = {};
        for (const [name, cfg] of Object.entries(globalEntries)) {
            if (cfg && typeof cfg === 'object' && workspaceEntries[name] && typeof workspaceEntries[name] === 'object') {
                shadowedGlobalEntries[name] = bindMcpSecretContext({ ...cfg }, { scope: globalScope, server: name });
            }
        }

        return {
            servers,
            sources,
            globalPath: this.globalPath,
            workspacePath: wsPath,
            shadowedGlobalEntries,
        };
    }

    async save(
        target: McpSaveTarget,
        servers: Record<string, ExternalServerConfig>,
        workspaceRoot?: string,
    ): Promise<void> {
        let filePath = target === 'global' ? this.globalPath : this.workspacePath(workspaceRoot);
        if (!filePath) throw new Error('A project folder is required to save workspace MCP servers.');

        if (target === 'workspace' && workspaceRoot) {
            const wsReal = await realpath(workspaceRoot);
            const xratuDir = path.join(wsReal, '.xratu');
            try {
                const st = await lstat(xratuDir);
                if (st.isSymbolicLink() || !st.isDirectory()) {
                    throw new Error('Refusing to save workspace MCP servers through a symlinked .xratu directory.');
                }
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
                await mkdir(xratuDir, { recursive: true, mode: 0o700 });
            }
            const realXratu = await realpath(xratuDir);
            if (!isStrictlyWithin(wsReal, realXratu)) {
                throw new Error('Refusing to save workspace MCP servers outside the project root.');
            }
            filePath = path.join(realXratu, 'mcp.json');
            try {
                const st = await lstat(filePath);
                if (st.isSymbolicLink() || !st.isFile()) {
                    throw new Error('Refusing to overwrite a symlinked mcp.json.');
                }
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
            }
        } else {
            await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
        }

        let toWrite = servers;
        if (target === 'global' && workspaceRoot) {
            // Preserve global entries shadowed by workspace overrides so saving never drops them.
            const loaded = await this.load(workspaceRoot, true);
            toWrite = { ...loaded.shadowedGlobalEntries, ...servers };
        }

        const scope = await canonicalConfigScope(filePath);
        const protectedServers = this.vault
            ? await protectMcpSecrets(scope, toWrite, this.vault)
            : toWrite;
        await writeServerFile(filePath, protectedServers, true);
    }
}
