/**
 * Desktop Ecosystem Manager (Phase D1):
 * - Hierarchical rules (AGENTS.md, CLAUDE.md, .xratu/rules/*.md) & editable project/global Memory
 * - Cross-harness Agent Skills discovery, progressive disclosure, creation, editing & safe deletion
 * - External MCP servers (stdio / streamableHttp / sse), per-server proxy routing, OS keyring secret vault
 * - Live + Curated MCP Marketplace with disk caching & README detection
 * - Deterministic Lifecycle Hooks (PreToolUse / PostToolUse / Stop / Notification)
 */

import * as fs from 'node:fs';
import { readMarketReceipt } from './skill-marketplace';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { proxyFetch } from '../../packages/engine/src/proxyFetch';
import {
    discoverWorkspaceInstructions,
    formatLegacyProjectAndRepoMemoryPrompt,
    formatWorkspaceInstructionsPrompt,
    globalInstructionsFilePath,
    readGlobalInstructions,
    readMemoryState,
    saveGlobalInstructionsFile,
    saveMemoryFile,
} from '../../packages/engine/src/rulesMemory';
import {
    createSkillScaffold,
    deleteSkillDir,
    discoverSkills,
    extractMentionedSkillNames,
    listableSkills,
    readSkillBody,
    readSkillRaw,
    readSkillResource,
    resolveSkillForRun,
    saveSkillContent,
    skillId,
    type DiscoveredSkill,
} from '../../packages/engine/src/skills';
import {
    createAgentProfile as createEngineAgentProfile,
    deleteAgentProfile as deleteEngineAgentProfile,
    discoverSubagents,
    knownAgentRoots,
    readAgentProfile as readEngineAgentProfile,
    saveAgentProfile as saveEngineAgentProfile,
    type SubagentDefinition,
    type SubagentIsolation,
} from '../../packages/engine/src/subagents';
import {
    loadHooks,
    runHooksForEvent,
    runSingleHook,
    saveHooks,
    type HookEntry,
    type HookEvent,
} from '../../packages/engine/src/hooks';
import {
    ExternalMcpManager,
    type AggregatedTool,
    type ExternalServerConfig,
} from '../../packages/engine/src/mcp/mcpClient';
import {
    DesktopMcpConfigStore,
    resolveMcpSecrets,
    type McpSaveTarget,
    type McpSecretVault,
} from '../../packages/engine/src/mcp/mcpConfigStore';
import {
    CLINE_CATALOG_URL,
    MARKETPLACE_CACHE_VERSION,
    OFFICIAL_REGISTRY_URL,
    curatedMarketplaceEntries,
    detectInstallFromReadme,
    detectPayloadShape,
    mergeMarketplaceEntries,
    parseCatalogTagLabels,
    parseMarketplacePayload,
    searchMarketplaceEntries,
    type InstallConfidence,
    type MarketplaceCacheFile,
    type MarketplaceEntry,
    type MarketplaceInstall,
} from '../../packages/engine/src/mcp/mcpMarketplace';
import {
    discoverSlashCommands,
} from '../../packages/engine/src/slashCommands';
import type { CliEngineId, DesktopEngineId } from '../../packages/engine/src/engines/cliEngines';
import type { ProjectedProject, Reply } from '../shared/contracts';
import type {
    DesktopMarketplaceState,
    DesktopSkillView,
    McpServerPayload,
    McpServerView,
} from '../shared/ecosystem-contracts';
import type { ProxyRouteSpec } from '../shared/network';
import { buildProxyEnvForSubprocess, getProxyDispatcherForUrl } from './network-policy';

const MCP_SECRET_OWNER_ID = '00000000-0000-4000-8000-000000000001';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 12_000;
const MAX_CATALOG_BYTES = 4_000_000;

export interface KeyringAdapter {
    seal(ownerId: string, endpoint: string, key: string): Promise<string | undefined>;
    unseal(ownerId: string, endpoint: string, sealed: string): Promise<string | undefined>;
}

/** OS-keyring-backed MCP secret vault with session-memory fallback when no keyring is available. */
class DesktopMcpSecretVault implements McpSecretVault {
    private readonly filePath: string;
    private readonly sessionSecrets = new Map<string, string>();
    private diskCache: Record<string, string> | null = null;

    constructor(
        appDataDir: string,
        private readonly keyring?: KeyringAdapter,
    ) {
        this.filePath = path.join(appDataDir, 'mcp-secrets.json');
    }

    private endpointFor(id: string): string {
        return `https://mcp-secret.xratu.local/${encodeURIComponent(id)}`;
    }

    private async loadDisk(): Promise<Record<string, string>> {
        if (this.diskCache) return this.diskCache;
        try {
            const raw = JSON.parse(await readFile(this.filePath, 'utf8')) as unknown;
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                this.diskCache = Object.fromEntries(
                    Object.entries(raw as Record<string, unknown>).filter(([, v]) => typeof v === 'string'),
                ) as Record<string, string>;
                return this.diskCache;
            }
        } catch {
            // Fresh vault.
        }
        this.diskCache = {};
        return this.diskCache;
    }

    async store(id: string, plaintext: string): Promise<void> {
        this.sessionSecrets.set(id, plaintext);
        if (!this.keyring) return;
        const sealed = await this.keyring.seal(MCP_SECRET_OWNER_ID, this.endpointFor(id), plaintext).catch(() => undefined);
        if (!sealed) return;
        const map = await this.loadDisk();
        map[id] = sealed;
        await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
        await writeFile(this.filePath, JSON.stringify(map, null, 2), { encoding: 'utf8', mode: 0o600 });
    }

    async get(id: string): Promise<string | undefined> {
        const inMem = this.sessionSecrets.get(id);
        if (inMem !== undefined) return inMem;
        if (!this.keyring) return undefined;
        const map = await this.loadDisk();
        const sealed = map[id];
        if (!sealed) return undefined;
        const opened = await this.keyring.unseal(MCP_SECRET_OWNER_ID, this.endpointFor(id), sealed).catch(() => undefined);
        if (opened !== undefined) this.sessionSecrets.set(id, opened);
        return opened;
    }
}

async function fetchJsonProxied(url: string, timeoutMs: number): Promise<{ payload: unknown; error: string | null }> {
    if (isOfflineMode()) return { payload: null, error: 'Offline mode is active.' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const init: RequestInit & { dispatcher?: unknown } = {
            headers: { Accept: 'application/json', 'User-Agent': 'XratuDesktop' },
            signal: controller.signal,
        };
        const dispatcher = getProxyDispatcherForUrl(url, 'auto');
        if (dispatcher) init.dispatcher = dispatcher;
        const response = await proxyFetch(url, init);
        if (!response.ok) return { payload: null, error: `HTTP ${response.status}` };
        const text = await response.text();
        if (text.length > MAX_CATALOG_BYTES) return { payload: null, error: 'Catalog too large' };
        return { payload: JSON.parse(text), error: null };
    } catch (err) {
        const aborted = err instanceof Error && err.name === 'AbortError';
        const msg = err instanceof Error ? err.message : String(err);
        return { payload: null, error: aborted ? 'Timed out' : msg.slice(0, 120) };
    } finally {
        clearTimeout(timer);
    }
}

// The global VS Code download skill can reference tools only the extension ships.
const desktopBundledSkills = new Set(['native-downloads']);

export class EcosystemManager {
    private readonly vault: DesktopMcpSecretVault;
    private readonly mcpStore: DesktopMcpConfigStore;
    private readonly mcpManagers = new Map<string, ExternalMcpManager>();
    private readonly loadedMarketplaceEntries = new Map<string, MarketplaceEntry>();
    private readonly marketplaceCachePath: string;

    constructor(
        private readonly appDataDir: string,
        keyring?: KeyringAdapter,
    ) {
        this.vault = new DesktopMcpSecretVault(appDataDir, keyring);
        this.mcpStore = new DesktopMcpConfigStore(appDataDir, this.vault);
        this.marketplaceCachePath = path.join(appDataDir, 'mcp-marketplace.json');
    }

    private mcpKey(project?: ProjectedProject): string {
        return project?.trustProjectMcp === true ? `${project.id}:1` : '__global__';
    }

    private managerFor(project?: ProjectedProject): ExternalMcpManager {
        const key = this.mcpKey(project);
        let mgr = this.mcpManagers.get(key);
        if (!mgr) {
            mgr = new ExternalMcpManager({
                loadConfig: () => this.mcpStore.load(project?.path, project?.trustProjectMcp === true),
                resolveSecrets: (cfg) => resolveMcpSecrets(cfg, this.vault),
                getDispatcher: (url, route) => getProxyDispatcherForUrl(url, (route as ProxyRouteSpec) || 'auto', { subsystem: 'threads' }),
                buildStdioEnv: (baseEnv, route) => buildProxyEnvForSubprocess((route as ProxyRouteSpec) || 'auto', baseEnv, { subsystem: 'threads' }),
            });
            this.mcpManagers.set(key, mgr);
        }
        return mgr;
    }

    async stopAll(): Promise<void> {
        const list = [...this.mcpManagers.values()];
        this.mcpManagers.clear();
        await Promise.allSettled(list.map((m) => m.stopAll()));
    }

    async reloadAllMcp(): Promise<void> {
        const list = [...this.mcpManagers.values()];
        await Promise.allSettled(list.map((m) => m.reload()));
    }

    async listMcpState(project?: ProjectedProject, opts?: { connect?: boolean }): Promise<Reply> {
        const loaded = await this.mcpStore.load(project?.path, project?.trustProjectMcp === true);
        const mgr = this.managerFor(project);
        if (opts?.connect) {
            await Promise.race([
                mgr.listTools({ force: true }).catch(() => [] as AggregatedTool[]),
                new Promise<AggregatedTool[]>((resolve) => setTimeout(() => resolve([]), 12_000)),
            ]);
        }
        const statuses = await mgr.getServerStatuses();
        const statusByName = new Map(statuses.map((s) => [s.name, s]));
        const servers: McpServerView[] = Object.entries(loaded.servers).map(([name, cfg]) => {
            const st = statusByName.get(name);
            return {
                name,
                type: cfg.type ?? (cfg.url ? 'streamableHttp' : 'stdio'),
                ...(cfg.command ? { command: cfg.command } : {}),
                ...(cfg.args?.length ? { args: cfg.args } : {}),
                ...(cfg.env ? { env: cfg.env } : {}),
                ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
                ...(cfg.url ? { url: cfg.url } : {}),
                ...(cfg.headers ? { headers: cfg.headers } : {}),
                ...(cfg.disabled ? { disabled: true } : {}),
                ...(cfg.proxy ? { proxy: cfg.proxy } : {}),
                ...(cfg.autoApprove?.length ? { autoApprove: cfg.autoApprove } : {}),
                ...(cfg.timeoutMs !== undefined ? { timeoutMs: cfg.timeoutMs } : {}),
                ...(cfg.connectTimeoutMs !== undefined ? { connectTimeoutMs: cfg.connectTimeoutMs } : {}),
                source: loaded.sources[name] ?? 'global',
                state: cfg.disabled ? 'disabled' : (st?.state ?? 'unconfigured'),
                toolCount: st?.toolCount ?? null,
                ...(st?.tools?.length ? { tools: st.tools } : {}),
                lastError: st?.lastError ?? null,
            };
        });
        return {
            status: 'mcpState',
            servers,
            hasWorkspace: Boolean(project?.path),
            globalPath: loaded.globalPath,
            workspacePath: loaded.workspacePath,
            trustProjectMcp: project?.trustProjectMcp === true,
        };
    }

    async saveMcpServers(
        target: McpSaveTarget,
        payloads: McpServerPayload[],
        project?: ProjectedProject,
    ): Promise<Reply> {
        const map: Record<string, ExternalServerConfig> = {};
        for (const item of payloads) {
            const { name, ...rest } = item;
            map[name] = rest;
        }
        try {
            await this.mcpStore.save(target, map, project?.path);
            await this.reloadAllMcp();
            return this.listMcpState(project);
        } catch (err) {
            return {
                status: 'error',
                code: 'storageUnavailable',
                detail: err instanceof Error ? err.message : 'Failed to save MCP config.',
            };
        }
    }

    async restartMcpServer(name: string, project?: ProjectedProject): Promise<Reply> {
        const mgr = this.managerFor(project);
        await mgr.restart(name).catch(() => undefined);
        return this.listMcpState(project);
    }

    async listMcpToolsForTurn(project?: ProjectedProject): Promise<{
        tools: AggregatedTool[];
        bound: ReturnType<ExternalMcpManager['bindTools']>;
    }> {
        const mgr = this.managerFor(project);
        // Bound discovery so a stalled server cannot hang turn start.
        const tools = await Promise.race([
            mgr.listTools().catch(() => [] as AggregatedTool[]),
            new Promise<AggregatedTool[]>((resolve) => setTimeout(() => resolve([]), 12_000)),
        ]);
        return { tools, bound: mgr.bindTools(tools) };
    }

    // -----------------------------------------------------------------------
    // MCP Marketplace
    // -----------------------------------------------------------------------

    private readMarketplaceCache(): MarketplaceCacheFile | null {
        try {
            if (!fs.existsSync(this.marketplaceCachePath)) return null;
            const parsed = JSON.parse(fs.readFileSync(this.marketplaceCachePath, 'utf8').replace(/^\uFEFF/, '')) as MarketplaceCacheFile;
            if (!parsed || parsed.version !== MARKETPLACE_CACHE_VERSION || !Array.isArray(parsed.entries)) return null;
            return parsed;
        } catch {
            return null;
        }
    }

    async loadMarketplace(query = '', force = false): Promise<Reply> {
        const trimmed = query.trim();
        const sources = [CLINE_CATALOG_URL, OFFICIAL_REGISTRY_URL];
        const cached = this.readMarketplaceCache();
        const fresh = Boolean(cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS);

        let status: DesktopMarketplaceState['status'] = cached ? 'cached' : 'offline';
        let error: string | null = null;
        let fetchedAt: number | null = cached?.fetchedAt ?? null;
        let remote: MarketplaceEntry[] = fresh && cached ? cached.entries : [];
        let tagLabels: Record<string, string> = cached?.tagLabels ?? {};

        if (!isOfflineMode() && (!fresh || force)) {
            const results = await Promise.all(sources.map(async (sourceUrl) => {
                const url = `${sourceUrl}${sourceUrl.includes('?') ? '&' : '?'}limit=100`;
                const fetched = await fetchJsonProxied(url, FETCH_TIMEOUT_MS);
                if (fetched.error) return { entries: [] as MarketplaceEntry[], tagLabels: {} as Record<string, string>, error: fetched.error };
                const entries = parseMarketplacePayload(fetched.payload);
                const labels = parseCatalogTagLabels(fetched.payload);
                const shape = detectPayloadShape(fetched.payload);
                return { entries: shape === 'unknown' ? [] : entries, tagLabels: labels, error: null };
            }));
            const ok = results.filter((r) => !r.error);
            if (ok.length > 0) {
                remote = ok.flatMap((r) => r.entries);
                const mergedLabels: Record<string, string> = {};
                for (const r of ok) {
                    for (const [k, v] of Object.entries(r.tagLabels)) {
                        if (!(k in mergedLabels)) mergedLabels[k] = v;
                    }
                }
                tagLabels = mergedLabels;
                fetchedAt = Date.now();
                status = 'live';
                await mkdir(path.dirname(this.marketplaceCachePath), { recursive: true, mode: 0o700 });
                await writeFile(this.marketplaceCachePath, JSON.stringify({
                    version: MARKETPLACE_CACHE_VERSION,
                    fetchedAt,
                    sources,
                    entries: remote,
                    tagLabels,
                }), 'utf8').catch(() => undefined);
            } else {
                error = results.find((r) => r.error)?.error ?? 'Unavailable';
                status = cached ? 'cached' : 'offline';
                if (cached) remote = cached.entries;
            }
        } else if (isOfflineMode()) {
            status = 'offline';
            error = 'Offline mode is active.';
            if (cached) remote = cached.entries;
        }

        const merged = mergeMarketplaceEntries([curatedMarketplaceEntries(), remote]);
        this.loadedMarketplaceEntries.clear();
        for (const entry of merged) this.loadedMarketplaceEntries.set(entry.id, entry);
        const filtered = trimmed ? searchMarketplaceEntries(merged, trimmed) : merged;

        return {
            status: 'mcpMarketplace',
            state: {
                query: trimmed,
                entries: filtered.slice(0, 1600),
                tagLabels,
                sources,
                status,
                fetchedAt,
                error,
                liveSearch: false,
            },
        };
    }

    async detectMarketplaceInstall(id: string): Promise<Reply> {
        const entry = this.loadedMarketplaceEntries.get(id);
        if (!entry) {
            return { status: 'mcpMarketplaceDetection', id, install: null, confidence: 'none' };
        }
        if (entry.install) {
            return { status: 'mcpMarketplaceDetection', id, install: entry.install, confidence: entry.installConfidence };
        }
        const repoUrl = entry.repoUrl ?? entry.homepageUrl;
        if (!repoUrl || isOfflineMode()) {
            return { status: 'mcpMarketplaceDetection', id, install: null, confidence: 'none' };
        }
        // Only detect README from GitHub repos over HTTPS.
        const gh = /^https:\/\/github\.com\/([^/]+)\/([^/#?]+)/i.exec(repoUrl);
        if (!gh) {
            return { status: 'mcpMarketplaceDetection', id, install: null, confidence: 'none' };
        }
        const rawUrl = `https://raw.githubusercontent.com/${gh[1]}/${gh[2].replace(/\.git$/i, '')}/HEAD/README.md`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8_000);
        try {
            const init: RequestInit & { dispatcher?: unknown } = {
                headers: { 'User-Agent': 'XratuDesktop' },
                signal: controller.signal,
            };
            const dispatcher = getProxyDispatcherForUrl(rawUrl, 'auto');
            if (dispatcher) init.dispatcher = dispatcher;
            const res = await proxyFetch(rawUrl, init);
            if (!res.ok) return { status: 'mcpMarketplaceDetection', id, install: null, confidence: 'none' };
            const readme = (await res.text()).slice(0, 200_000);
            const detected = detectInstallFromReadme(readme);
            const install: MarketplaceInstall | null = detected;
            const confidence: InstallConfidence = detected ? 'detected' : 'none';
            return { status: 'mcpMarketplaceDetection', id, install, confidence };
        } catch {
            return { status: 'mcpMarketplaceDetection', id, install: null, confidence: 'none' };
        } finally {
            clearTimeout(timer);
        }
    }

    // -----------------------------------------------------------------------
    // Skills
    // -----------------------------------------------------------------------

    listSkillViews(workspaceRoot?: string, disabledIds?: readonly string[]): DesktopSkillView[] {
        const disabled = new Set(disabledIds ?? []);
        const discovered = discoverSkills({ workspaceRoot, preferBundled: desktopBundledSkills });
        return discovered.map((s: DiscoveredSkill) => {
            const id = skillId(s.source, s.name);
            const enabled = !disabled.has(id) && !disabled.has(s.name);
            return {
                id,
                name: s.name,
                description: s.description,
                dirPath: s.dirPath,
                source: s.source,
                ...(s.source.endsWith('-xratu') && { market: readMarketReceipt(s.dirPath) }),
                bodyChars: s.bodyChars,
                enabled,
                ...(s.error ? { error: s.error } : {}),
                ...(s.shadowed ? { shadowed: true } : {}),
            };
        });
    }

    listEnabledSkillsForTurn(workspaceRoot?: string, disabledIds?: readonly string[]): DiscoveredSkill[] {
        const disabled = new Set(disabledIds ?? []);
        return listableSkills(discoverSkills({ workspaceRoot, preferBundled: desktopBundledSkills }), disabled);
    }

    buildActivatedSkillsContext(prompt: string, workspaceRoot?: string, disabledIds?: readonly string[]): string {
        const mentioned = extractMentionedSkillNames(prompt);
        if (!mentioned.length) return '';
        const disabled = new Set(disabledIds ?? []);
        const blocks: string[] = [];
        for (const name of mentioned) {
            const resolved = resolveSkillForRun(workspaceRoot, name, disabled, undefined, desktopBundledSkills);
            if (resolved.status !== 'ok') continue;
            const body = readSkillBody(resolved.skill.dirPath);
            if (!body) continue;
            blocks.push(`## Skill: $${resolved.skill.name}\n${body}`);
        }
        return blocks.join('\n\n');
    }

    executeSkillTool(
        args: Record<string, unknown>,
        workspaceRoot?: string,
        disabledIds?: readonly string[],
    ): { output: string; isError?: boolean } {
        const name = typeof args.name === 'string' ? args.name.trim() : '';
        if (!name) return { output: 'Skill name is required.', isError: true };
        const disabled = new Set(disabledIds ?? []);
        const resolved = resolveSkillForRun(workspaceRoot, name, disabled, undefined, desktopBundledSkills);
        if (resolved.status === 'disabled') {
            return { output: `Skill "${name}" is disabled by the user.`, isError: true };
        }
        if (resolved.status === 'missing') {
            return { output: `Skill "${name}" was not found.`, isError: true };
        }
        const resource = typeof args.resource === 'string' ? args.resource.trim() : '';
        if (resource) {
            const text = readSkillResource(resolved.skill.dirPath, resource);
            if (text === null) {
                return { output: `Bundled resource "${resource}" could not be read for skill "${name}".`, isError: true };
            }
            return { output: text };
        }
        const body = readSkillBody(resolved.skill.dirPath);
        if (body === null) {
            return { output: `Skill "${name}" SKILL.md could not be read.`, isError: true };
        }
        return { output: `# Skill: ${resolved.skill.name}\n\n${body}` };
    }

    async createSkill(opts: {
        name: string;
        description: string;
        body?: string;
        scope: 'project' | 'global';
        workspaceRoot?: string;
        disabledIds?: readonly string[];
    }): Promise<Reply> {
        try {
            const created = await createSkillScaffold({
                name: opts.name,
                description: opts.description,
                body: opts.body,
                scope: opts.scope,
                workspaceRoot: opts.workspaceRoot,
            });
            return {
                status: 'skillCreated',
                dirPath: created.dirPath,
                filePath: created.filePath,
                skills: this.listSkillViews(opts.workspaceRoot, opts.disabledIds),
            };
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : 'Could not create skill.',
            };
        }
    }

    readSkillRawContent(dirPath: string, workspaceRoot?: string): Reply {
        const skills = discoverSkills({ workspaceRoot, preferBundled: desktopBundledSkills });
        if (!skills.some((s) => s.dirPath === dirPath || (!dirPath.startsWith('builtin://') && !s.dirPath.startsWith('builtin://') && path.resolve(s.dirPath) === path.resolve(dirPath)))) {
            return { status: 'error', code: 'invalidRequest' };
        }
        const content = readSkillRaw(dirPath);
        if (content === null) return { status: 'error', code: 'fileUnavailable' };
        return { status: 'skillContent', dirPath, content };
    }

    async saveSkillRawContent(dirPath: string, content: string, workspaceRoot?: string, disabledIds?: readonly string[]): Promise<Reply> {
        const ok = await saveSkillContent(dirPath, content, { workspaceRoot });
        if (!ok) return { status: 'error', code: 'invalidRequest' };
        return { status: 'skillsState', skills: this.listSkillViews(workspaceRoot, disabledIds) };
    }

    async deleteSkill(dirPath: string, workspaceRoot?: string, disabledIds?: readonly string[]): Promise<Reply> {
        const ok = await deleteSkillDir(dirPath, { workspaceRoot });
        if (!ok) return { status: 'error', code: 'invalidRequest' };
        return { status: 'skillsState', skills: this.listSkillViews(workspaceRoot, disabledIds) };
    }

    // -----------------------------------------------------------------------
    // Global & Workspace Instructions
    // -----------------------------------------------------------------------

    async getInstructions(project?: ProjectedProject): Promise<Reply> {
        const [rules, globalInstructions] = await Promise.all([
            project?.path ? discoverWorkspaceInstructions(project.path) : Promise.resolve([]),
            readGlobalInstructions(this.appDataDir),
        ]);
        return {
            status: 'instructionsState',
            rules: rules.map((r) => ({
                id: r.id,
                relativePath: r.relativePath,
                source: r.source,
                ...(r.description ? { description: r.description } : {}),
                globs: r.globs,
                chars: r.chars,
                preview: r.content.slice(0, 600),
                ...(r.truncated ? { truncated: true } : {}),
            })),
            globalInstructions,
            globalInstructionsPath: globalInstructionsFilePath(this.appDataDir),
        };
    }

    async saveGlobalInstructions(content: string, project?: ProjectedProject): Promise<Reply> {
        try {
            await saveGlobalInstructionsFile(this.appDataDir, content);
            return this.getInstructions(project);
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : 'Could not save global instructions.',
            };
        }
    }

    /** Legacy compatibility handler for `/v1/rpc`, SDK `memory.*`, and `xratu_memory_get`. */
    async getRulesAndMemory(project?: ProjectedProject): Promise<Reply> {
        const [rules, memory] = await Promise.all([
            project?.path ? discoverWorkspaceInstructions(project.path) : Promise.resolve([]),
            readMemoryState(this.appDataDir, project?.id, project?.path),
        ]);
        return {
            status: 'rulesAndMemory',
            rules: rules.map((r) => ({
                id: r.id,
                relativePath: r.relativePath,
                source: r.source,
                ...(r.description ? { description: r.description } : {}),
                globs: r.globs,
                chars: r.chars,
                preview: r.content.slice(0, 600),
                ...(r.truncated ? { truncated: true } : {}),
            })),
            memory,
        };
    }

    /** Legacy compatibility handler for `/v1/rpc` and SDK `memory.save`. */
    async saveMemory(scope: 'global' | 'project', content: string, project?: ProjectedProject): Promise<Reply> {
        try {
            await saveMemoryFile(this.appDataDir, scope, content, project?.id);
            return this.getRulesAndMemory(project);
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : 'Could not save memory.',
            };
        }
    }

    async buildTurnContext(
        effectiveWorkspace: string,
        referencedFiles: readonly string[],
        projectId?: string,
    ): Promise<{ globalInstructions: string; rulesContext: string; legacyMemoryContext: string }> {
        const [memory, rules] = await Promise.all([
            readMemoryState(this.appDataDir, projectId, effectiveWorkspace),
            discoverWorkspaceInstructions(effectiveWorkspace),
        ]);
        const formattedRules = formatWorkspaceInstructionsPrompt(rules, referencedFiles);
        const legacyMemoryContext = formatLegacyProjectAndRepoMemoryPrompt(memory);
        const rulesContext = [formattedRules, legacyMemoryContext].filter((s) => s.trim().length > 0).join('\n\n');
        return {
            globalInstructions: memory.globalMemory.trim(),
            rulesContext,
            legacyMemoryContext,
        };
    }

    // -----------------------------------------------------------------------
    // Deterministic Lifecycle Hooks
    // -----------------------------------------------------------------------

    async listHooksState(project?: ProjectedProject): Promise<Reply> {
        const loaded = await loadHooks(this.appDataDir, project?.path);
        return {
            status: 'hooksState',
            globalHooks: loaded.globalHooks,
            projectHooks: loaded.projectHooks,
            globalPath: loaded.globalPath,
            projectPath: loaded.projectPath,
            trustProjectHooks: project?.trustProjectHooks === true,
        };
    }

    async saveHooksState(target: 'global' | 'project', hooks: HookEntry[], project?: ProjectedProject): Promise<Reply> {
        try {
            await saveHooks(target, hooks, this.appDataDir, project?.path);
            return this.listHooksState(project);
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : 'Could not save hooks.',
            };
        }
    }

    async testHook(hook: HookEntry, project?: ProjectedProject, toolName?: string): Promise<Reply> {
        const cwd = project?.path ?? this.appDataDir;
        const result = await runSingleHook(hook, {
            event: hook.event,
            test: true,
            projectId: project?.id ?? null,
            workspace: cwd,
            toolName: toolName || 'edit_file',
            args: { path: 'sample.txt' },
        }, cwd);
        return { status: 'hookTestResult', result };
    }

    async runLifecycleHooks(opts: {
        event: HookEvent;
        project: ProjectedProject;
        cwd: string;
        toolName?: string;
        payload: Record<string, unknown>;
        signal?: AbortSignal;
    }) {
        const loaded = await loadHooks(this.appDataDir, opts.cwd);
        const activeHooks: HookEntry[] = [
            ...loaded.globalHooks,
            ...(opts.project.trustProjectHooks === true ? loaded.projectHooks : []),
        ];
        if (!activeHooks.length) {
            return { blocked: false, additionalContext: [] as string[], results: [] };
        }
        return runHooksForEvent({
            event: opts.event,
            hooks: activeHooks,
            cwd: opts.cwd,
            toolName: opts.toolName,
            payload: opts.payload,
            signal: opts.signal,
        });
    }

    // -----------------------------------------------------------------------
    // Agent / Sub-Session Profiles (.xratu/agents/*.md, .claude/agents/*.md)
    // -----------------------------------------------------------------------

    discoverAgentDefinitions(workspaceRoot?: string, validToolNames?: ReadonlySet<string>): SubagentDefinition[] {
        return discoverSubagents({
            workspaceRoot,
            ...(validToolNames ? { validation: { toolNames: validToolNames } } : {}),
        });
    }

    listAgentProfiles(workspaceRoot?: string, validToolNames?: ReadonlySet<string>): Reply {
        const defs = this.discoverAgentDefinitions(workspaceRoot, validToolNames);
        return {
            status: 'agentProfiles',
            profiles: defs.map((def) => ({
                name: def.name,
                description: def.description,
                source: def.source,
                ...(def.filePath ? { filePath: def.filePath } : {}),
                ...(def.tools ? { tools: def.tools } : {}),
                ...(def.model ? { model: def.model } : {}),
                ...(def.reasoningEffort ? { reasoningEffort: def.reasoningEffort } : {}),
                ...(def.isolation ? { isolation: def.isolation } : {}),
                ...(def.maxRounds ? { maxRounds: def.maxRounds } : {}),
                ...(def.error ? { error: def.error } : {}),
                ...(def.warning ? { warning: def.warning } : {}),
                editable: def.source !== 'builtin' && Boolean(def.filePath),
            })),
        };
    }

    createAgentProfile(opts: {
        scope: 'project' | 'global';
        workspaceRoot?: string;
        name: string;
        description: string;
        prompt: string;
        tools?: string[];
        model?: string;
        reasoningEffort?: string;
        isolation?: SubagentIsolation;
        maxRounds?: number;
    }): Reply {
        try {
            createEngineAgentProfile(opts);
            return this.listAgentProfiles(opts.workspaceRoot);
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : 'Could not create agent profile.',
            };
        }
    }

    readAgentProfile(filePath: string, workspaceRoot?: string): Reply {
        try {
            const content = readEngineAgentProfile(filePath, knownAgentRoots({ workspaceRoot }));
            return { status: 'agentProfileContent', filePath, content };
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : 'Could not read agent profile.',
            };
        }
    }

    saveAgentProfile(filePath: string, content: string, workspaceRoot?: string): Reply {
        try {
            saveEngineAgentProfile(filePath, content, knownAgentRoots({ workspaceRoot }));
            return this.listAgentProfiles(workspaceRoot);
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : 'Could not save agent profile.',
            };
        }
    }

    deleteAgentProfile(filePath: string, workspaceRoot?: string): Reply {
        try {
            deleteEngineAgentProfile(filePath, knownAgentRoots({ workspaceRoot }));
            return this.listAgentProfiles(workspaceRoot);
        } catch (err) {
            return {
                status: 'error',
                code: 'invalidRequest',
                detail: err instanceof Error ? err.message : 'Could not delete agent profile.',
            };
        }
    }

    // -----------------------------------------------------------------------
    // Cross-Harness Custom & Engine-Exposed Slash Commands
    // -----------------------------------------------------------------------

    listSlashCommands(opts: {
        workspaceRoot?: string;
        activeEngine?: DesktopEngineId;
        liveEngineCommands?: Partial<Record<CliEngineId, readonly string[]>>;
    }): Reply {
        const commands = discoverSlashCommands({
            workspaceRoot: opts.workspaceRoot,
            activeEngine: opts.activeEngine,
            liveEngineCommands: opts.liveEngineCommands,
        });
        return {
            status: 'slashCommandsState',
            commands,
        };
    }
}
