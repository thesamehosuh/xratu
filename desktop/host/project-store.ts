import { randomUUID } from 'node:crypto';
import { mkdir, open, realpath, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { providerIdForUrl, providerLabelForUrl } from '../../packages/engine/src/providerIdentity';
import { LocalSessionStore } from '../../packages/engine/src/local/localSessionStore';
import { redactProxyCredentials } from './network-policy';
import {
    isAllowedModelEndpoint,
    isInsecureRemoteHttpEndpoint,
    normalizeEndpointUrl,
    type ModelConnection,
    type ModelPreferences,
    type ProjectModelOverride,
    type SavedConnection,
} from '../shared/model-connection';
import type { NetworkConfig } from '../shared/network';
import { defaultEngineConfig, type EngineConfig } from '../shared/orchestration-contracts';
import { defaultDesktopPrefs, type DesktopPrefs } from '../shared/workflow-contracts';
import { defaultExternalApiConfig, type ExternalApiConfig } from '../shared/api-contracts';
import {
    maxConnections, maxRecentProjects, preferences,
    type Command, type Locale, type Preferences, type ProjectedProject, type Reply,
} from '../shared/contracts';
import { browseProjectFolders } from './browse-project-folders';
import { readFileUtf8WithRetry, renameWithRetry } from './fs-retry';
import { resolveProjectGitBranch, resolveProjectLogoUrl } from './project-assets';

async function projectOne(entry: Preferences['projects'][number], assets = true): Promise<ProjectedProject> {
    const {
        id, name, path: folderPath, scratch, connection, modelOverride, sessionId, scripts, approvalRules,
        trustProjectHooks, trustProjectMcp,
    } = entry;
    const [logoUrl, gitBranch] = scratch || !assets
        ? [undefined, undefined]
        : await Promise.all([
            entry.icon ? undefined : resolveProjectLogoUrl(folderPath, name).catch(() => undefined),
            resolveProjectGitBranch(folderPath).catch(() => undefined),
        ]);
    return {
        id,
        name,
        path: folderPath,
        ...(scratch && { scratch }),
        ...(entry.icon && { icon: entry.icon }),
        ...(entry.group && { group: entry.group }),
        ...(entry.pinned && { pinned: true }),
        ...(entry.archived && { archived: true }),
        ...(entry.defaultCli && { defaultCli: entry.defaultCli }),
        ...(entry.defaultMode && { defaultMode: entry.defaultMode }),
        ...(entry.defaultWorkspace && { defaultWorkspace: entry.defaultWorkspace }),
        ...(connection && { connection }),
        ...(modelOverride && { modelOverride }),
        ...(sessionId && { sessionId }),
        ...(scripts?.length && { scripts }),
        ...(approvalRules?.length && { approvalRules }),
        ...(trustProjectHooks !== undefined && { trustProjectHooks }),
        ...(trustProjectMcp !== undefined && { trustProjectMcp }),
        ...(logoUrl && { logoUrl }),
        ...(gitBranch && { gitBranch }),
    };
}

async function publicProjects(projects: Preferences['projects']): Promise<ProjectedProject[]> {
    const [selected, ...others] = projects.filter(entry => !entry.archived);
    if (!selected) return [];
    others.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
    return Promise.all([selected, ...others].slice(0, maxRecentProjects).map(entry => projectOne(entry)));
}

function normalizeProxyUrlForCompare(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed);
        // Never treat a URL carrying explicit credentials as a redacted placeholder.
        if (parsed.username || parsed.password) return null;
        const protocol = parsed.protocol.toLowerCase();
        const hostname = parsed.hostname.toLowerCase();
        const port = parsed.port;
        const pathname = parsed.pathname === '/' ? '' : parsed.pathname;
        return `${protocol}//${hostname}${port ? `:${port}` : ''}${pathname}${parsed.search}${parsed.hash}`;
    } catch {
        return trimmed.replace(/\/+$/, '');
    }
}

function redactPublicNetwork(network?: NetworkConfig): NetworkConfig | undefined {
    if (!network) return undefined;
    const rawUrl = network.proxyUrl?.trim();
    if (!rawUrl) return network;
    const redacted = redactProxyCredentials(network.proxyUrl);
    return redacted === network.proxyUrl ? network : { ...network, proxyUrl: redacted };
}

function publicConnections(connections: Preferences['connections']): SavedConnection[] | undefined {
    if (!connections?.length) return undefined;
    return connections.slice(0, maxConnections).map(({
        id, providerId, oauthProviderId, label, endpoint, model, auth, maskedKey, createdAt, updatedAt,
    }) => ({
        id,
        providerId,
        ...(oauthProviderId && { oauthProviderId }),
        label,
        endpoint,
        model,
        ...(auth && { auth }),
        ...(maskedKey && { maskedKey }),
        createdAt,
        updatedAt,
    }));
}

export async function canonicalFolder(folder: string): Promise<string | undefined> {
    if (!path.isAbsolute(folder)) return;
    try {
        const canonicalPath = await realpath(folder);
        if ((await stat(canonicalPath)).isDirectory()) return canonicalPath;
    } catch {
        // A project can be moved, disconnected or inaccessible.
    }
}

/** Timestamped scratch folder name, e.g. 2026-12-31_14-05-33. Windows-safe: no ':' or other reserved characters. */
export function scratchFolderName(now = new Date()): string {
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
        + `_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

function isInsideFolder(target: string, root: string): boolean {
    const relativePath = path.relative(root, target);
    return Boolean(relativePath)
        && relativePath !== '..'
        && !relativePath.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relativePath);
}

export interface ResolvedProjectConnection {
    ownerId: string;
    connectionId?: string;
    endpoint: string;
    model: string;
    auth?: SavedConnection['auth'];
    oauthProviderId?: string;
    oauthStorageKey?: string;
    isLegacyProjectScoped: boolean;
}

export interface StoredConnectionRecord {
    id: string;
    providerId: string;
    oauthProviderId?: string;
    oauthStorageKey?: string;
    label: string;
    endpoint: string;
    model: string;
    auth?: SavedConnection['auth'];
    maskedKey?: string;
    createdAt: number;
    updatedAt: number;
}

export class ProjectStore {
    private readonly file: string;
    private queue: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly directory: string,
        private readonly defaultLocale: Locale,
        private readonly homeDir: string = os.homedir(),
    ) {
        this.file = path.join(directory, 'projects.json');
    }

    handle(command: Command): Promise<Reply> {
        const result = this.queue.then(() => this.apply(command));
        this.queue = result.catch(() => undefined);
        return result;
    }

    async getProject(projectId: string): Promise<ProjectedProject | undefined> {
        try {
            const state = await this.read();
            const found = state.projects.find((entry) => entry.id === projectId);
            if (!found) return undefined;
            return await projectOne(found);
        } catch {
            return undefined;
        }
    }

    async listProjects(): Promise<ProjectedProject[]> {
        try {
            const state = await this.read();
            return await publicProjects(state.projects);
        } catch {
            return [];
        }
    }

    async getConnection(id: string): Promise<SavedConnection | undefined> {
        try {
            const state = await this.read();
            const found = state.connections?.find((entry) => entry.id === id);
            if (!found) return undefined;
            return {
                id: found.id,
                providerId: found.providerId,
                ...(found.oauthProviderId && { oauthProviderId: found.oauthProviderId }),
                label: found.label,
                endpoint: found.endpoint,
                model: found.model,
                ...(found.auth && { auth: found.auth }),
                ...(found.maskedKey && { maskedKey: found.maskedKey }),
                createdAt: found.createdAt,
                updatedAt: found.updatedAt,
            };
        } catch {
            return undefined;
        }
    }

    async getStoredConnection(id: string): Promise<StoredConnectionRecord | undefined> {
        try {
            const state = await this.read();
            const found = state.connections?.find((entry) => entry.id === id);
            if (!found) return undefined;
            return {
                id: found.id,
                providerId: found.providerId,
                ...(found.oauthProviderId && { oauthProviderId: found.oauthProviderId }),
                ...(found.oauthStorageKey && { oauthStorageKey: found.oauthStorageKey }),
                label: found.label,
                endpoint: found.endpoint,
                model: found.model,
                ...(found.auth && { auth: found.auth }),
                ...(found.maskedKey && { maskedKey: found.maskedKey }),
                createdAt: found.createdAt,
                updatedAt: found.updatedAt,
            };
        } catch {
            return undefined;
        }
    }

    async listStoredConnections(): Promise<{ connections: StoredConnectionRecord[]; activeConnectionId?: string }> {
        try {
            const state = await this.read();
            const list = (state.connections ?? []).map((found) => ({
                id: found.id,
                providerId: found.providerId,
                ...(found.oauthProviderId && { oauthProviderId: found.oauthProviderId }),
                ...(found.oauthStorageKey && { oauthStorageKey: found.oauthStorageKey }),
                label: found.label,
                endpoint: found.endpoint,
                model: found.model,
                ...(found.auth && { auth: found.auth }),
                ...(found.maskedKey && { maskedKey: found.maskedKey }),
                createdAt: found.createdAt,
                updatedAt: found.updatedAt,
            }));
            return { connections: list, activeConnectionId: state.activeConnectionId };
        } catch {
            return { connections: [] };
        }
    }

    async getDisabledSkills(): Promise<string[]> {
        try {
            return (await this.read()).disabledSkills ?? [];
        } catch {
            return [];
        }
    }

    setSkillEnabled(id: string, enabled: boolean): Promise<string[]> {
        const result = this.queue.then(async () => {
            const state = await this.read();
            const set = new Set(state.disabledSkills ?? []);
            if (enabled) set.delete(id);
            else set.add(id);
            const nextList = [...set];
            const nextState: Preferences = { ...state };
            if (nextList.length) nextState.disabledSkills = nextList;
            else delete nextState.disabledSkills;
            await this.write(preferences.parse(nextState));
            return nextList;
        });
        this.queue = result.catch(() => undefined);
        return result;
    }

    async getNetworkConfig(): Promise<NetworkConfig | undefined> {
        try {
            const state = await this.read();
            return state.network;
        } catch {
            return undefined;
        }
    }

    async getEngineConfig(): Promise<EngineConfig> {
        try {
            return (await this.read()).engineConfig ?? defaultEngineConfig;
        } catch {
            return defaultEngineConfig;
        }
    }

    async getLocale(): Promise<Locale> {
        return (await this.read()).locale;
    }

    async getDesktopPrefs(): Promise<DesktopPrefs> {
        try {
            return (await this.read()).desktopPrefs ?? defaultDesktopPrefs;
        } catch {
            return defaultDesktopPrefs;
        }
    }

    async getExternalApiConfig(): Promise<ExternalApiConfig> {
        try {
            return (await this.read()).externalApi ?? defaultExternalApiConfig;
        } catch {
            return defaultExternalApiConfig;
        }
    }

    async resolveConnectionForProject(
        projectId: string,
        explicitConnectionId?: string,
    ): Promise<ResolvedProjectConnection | undefined> {
        try {
            const state = await this.read();
            const proj = state.projects.find((entry) => entry.id === projectId);
            if (!proj) return undefined;
            const pool = state.connections ?? [];

            if (explicitConnectionId) {
                const chosen = pool.find((entry) => entry.id === explicitConnectionId);
                if (!chosen) return undefined;
                return {
                    ownerId: chosen.id,
                    connectionId: chosen.id,
                    endpoint: chosen.endpoint,
                    model: chosen.model,
                    auth: chosen.auth,
                    ...(chosen.oauthProviderId && { oauthProviderId: chosen.oauthProviderId }),
                    ...(chosen.oauthStorageKey && { oauthStorageKey: chosen.oauthStorageKey }),
                    isLegacyProjectScoped: false,
                };
            }

            if (proj.modelOverride) {
                const overridden = pool.find((entry) => entry.id === proj.modelOverride?.connectionId);
                if (overridden) {
                    return {
                        ownerId: overridden.id,
                        connectionId: overridden.id,
                        endpoint: overridden.endpoint,
                        model: proj.modelOverride.model,
                        auth: overridden.auth,
                        ...(overridden.oauthProviderId && { oauthProviderId: overridden.oauthProviderId }),
                        ...(overridden.oauthStorageKey && { oauthStorageKey: overridden.oauthStorageKey }),
                        isLegacyProjectScoped: false,
                    };
                }
            }

            const active = (state.activeConnectionId
                ? pool.find((entry) => entry.id === state.activeConnectionId)
                : undefined) ?? pool[0];
            if (active) {
                return {
                    ownerId: active.id,
                    connectionId: active.id,
                    endpoint: active.endpoint,
                    model: active.model,
                    auth: active.auth,
                    ...(active.oauthProviderId && { oauthProviderId: active.oauthProviderId }),
                    ...(active.oauthStorageKey && { oauthStorageKey: active.oauthStorageKey }),
                    isLegacyProjectScoped: false,
                };
            }

            if (proj.connection) {
                return {
                    ownerId: proj.id,
                    endpoint: proj.connection.endpoint,
                    model: proj.connection.model,
                    auth: proj.connection.auth,
                    isLegacyProjectScoped: true,
                };
            }
            return undefined;
        } catch {
            return undefined;
        }
    }

    async protectedKey(projectId: string, endpoint: string): Promise<string | undefined> {
        const found = (await this.read()).projects.find((entry) => entry.id === projectId);
        return found && found.connection?.endpoint === endpoint ? found.protectedKey : undefined;
    }

    async connectionProtectedKey(id: string, endpoint: string): Promise<string | undefined> {
        const found = (await this.read()).connections?.find((entry) => entry.id === id);
        return found && found.endpoint === endpoint ? found.protectedKey : undefined;
    }

    configureProvider(projectId: string, connection: ModelConnection, protectedKey?: string): Promise<Reply> {
        const result = this.queue.then(() => this.applyConfigureProvider(projectId, connection, protectedKey));
        this.queue = result.catch(() => undefined);
        return result;
    }

    saveAppConnection(
        input: {
            id?: string;
            newId?: string;
            providerId?: string;
            label?: string;
            endpoint: string;
            model: string;
            auth?: SavedConnection['auth'];
            maskedKey?: string;
            preserveExistingProtectedKey?: boolean;
            protectedKey?: string;
            setActive?: boolean;
        },
    ): Promise<Reply> {
        const result = this.queue.then(() => this.applySaveAppConnection(input));
        this.queue = result.catch(() => undefined);
        return result;
    }

    upsertOAuthConnection(input: {
        id?: string;
        providerId: string;
        oauthProviderId: string;
        oauthStorageKey: string;
        label: string;
        endpoint: string;
        model: string;
        setActive?: boolean;
    }): Promise<{ reply: Reply; id?: string }> {
        const result = this.queue.then(() => this.applyUpsertOAuthConnection(input));
        this.queue = result.catch(() => undefined);
        return result;
    }

    private async applyUpsertOAuthConnection(input: {
        id?: string;
        providerId: string;
        oauthProviderId: string;
        oauthStorageKey: string;
        label: string;
        endpoint: string;
        model: string;
        setActive?: boolean;
    }): Promise<{ reply: Reply; id?: string }> {
        try {
            const state = await this.read();
            const normalizedEndpoint = normalizeEndpointUrl(input.endpoint);
            if (!isAllowedModelEndpoint(normalizedEndpoint, true)) {
                return { reply: { status: 'error', code: 'invalidEndpoint' } };
            }
            const existingList = state.connections ?? [];
            const existing = (input.id ? existingList.find((c) => c.id === input.id) : undefined)
                ?? existingList.find((c) => c.oauthStorageKey === input.oauthStorageKey);
            const now = Date.now();
            const id = existing?.id ?? randomUUID();
            const record = {
                id,
                providerId: input.providerId,
                oauthProviderId: input.oauthProviderId,
                oauthStorageKey: input.oauthStorageKey,
                label: input.label.trim() || existing?.label || 'ChatGPT',
                endpoint: normalizedEndpoint,
                model: input.model.trim() || existing?.model || 'gpt-5.4',
                auth: 'oauth' as const,
                createdAt: existing?.createdAt ?? now,
                updatedAt: now,
            };
            const nextConnections = existing
                ? existingList.map((c) => (c.id === id ? record : c))
                : [record, ...existingList].slice(0, maxConnections);
            const shouldActivate = input.setActive !== false || !state.activeConnectionId;
            const next = preferences.parse({
                ...state,
                connections: nextConnections,
                activeConnectionId: shouldActivate ? id : state.activeConnectionId,
            });
            await this.write(next);
            return { reply: await this.snapshotReply(next), id };
        } catch {
            return { reply: { status: 'error', code: 'storageUnavailable' } };
        }
    }

    private async applySaveAppConnection(input: {
        id?: string;
        newId?: string;
        providerId?: string;
        label?: string;
        endpoint: string;
        model: string;
        auth?: SavedConnection['auth'];
        maskedKey?: string;
        preserveExistingProtectedKey?: boolean;
        protectedKey?: string;
        setActive?: boolean;
    }): Promise<Reply> {
        try {
            const state = await this.read();
            const normalizedEndpoint = normalizeEndpointUrl(input.endpoint);
            if (isInsecureRemoteHttpEndpoint(normalizedEndpoint)) {
                return { status: 'error', code: 'insecureEndpointHttp' };
            }
            if (!isAllowedModelEndpoint(normalizedEndpoint, !!input.auth)) {
                return { status: 'error', code: 'invalidEndpoint' };
            }
            const existingList = state.connections ?? [];
            const existing = input.id ? existingList.find((c) => c.id === input.id) : undefined;
            if (input.id && !existing) return { status: 'error', code: 'invalidRequest' };

            const now = Date.now();
            const id = existing?.id ?? input.newId ?? randomUUID();
            const providerId = input.providerId?.trim() || providerIdForUrl(normalizedEndpoint);
            const label = input.label?.trim() || existing?.label || providerLabelForUrl(normalizedEndpoint);
            const resolvedProtectedKey = input.auth === 'protected'
                ? (input.preserveExistingProtectedKey ? existing?.protectedKey : input.protectedKey)
                : undefined;
            if (input.auth === 'protected' && !resolvedProtectedKey) {
                return { status: 'error', code: 'keyStorageUnavailable' };
            }
            const resolvedMaskedKey = input.auth
                ? (input.maskedKey ?? existing?.maskedKey)
                : undefined;

            const record = {
                id,
                providerId,
                ...(input.auth === 'oauth' && existing?.oauthProviderId ? { oauthProviderId: existing.oauthProviderId } : {}),
                ...(input.auth === 'oauth' && existing?.oauthStorageKey ? { oauthStorageKey: existing.oauthStorageKey } : {}),
                label,
                endpoint: normalizedEndpoint,
                model: input.model.trim(),
                ...(input.auth ? { auth: input.auth } : {}),
                ...(resolvedMaskedKey ? { maskedKey: resolvedMaskedKey } : {}),
                ...(resolvedProtectedKey ? { protectedKey: resolvedProtectedKey } : {}),
                createdAt: existing?.createdAt ?? now,
                updatedAt: now,
            };

            const nextConnections = existing
                ? existingList.map((c) => (c.id === id ? record : c))
                : [record, ...existingList].slice(0, maxConnections);
            const shouldActivate = input.setActive !== false || !state.activeConnectionId;

            const next = preferences.parse({
                ...state,
                connections: nextConnections,
                activeConnectionId: shouldActivate ? id : state.activeConnectionId,
            });
            await this.write(next);
            return this.snapshotReply(next);
        } catch {
            return { status: 'error', code: 'storageUnavailable' };
        }
    }

    private async applyConfigureProvider(projectId: string, connection: ModelConnection, protectedKey?: string): Promise<Reply> {
        try {
            const state = await this.read();
            const target = state.projects.find((entry) => entry.id === projectId);
            if (!target || !connection.auth) return { status: 'error', code: 'invalidRequest' };
            if (isInsecureRemoteHttpEndpoint(connection.endpoint)) return { status: 'error', code: 'insecureEndpointHttp' };
            if (!isAllowedModelEndpoint(connection.endpoint, true)) return { status: 'error', code: 'invalidEndpoint' };
            const next = preferences.parse({
                ...state,
                projects: state.projects.map((entry) =>
                    entry.id === projectId ? { ...entry, connection, protectedKey } : entry),
            });
            await this.write(next);
            return this.snapshotReply(next);
        } catch {
            return { status: 'error', code: 'storageUnavailable' };
        }
    }

    private async read(): Promise<Preferences> {
        let data: string;
        try {
            data = await readFileUtf8WithRetry(this.file);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return { version: 1, locale: this.defaultLocale, projects: [] };
            }
            throw error;
        }

        const saved = preferences.parse(JSON.parse(data.replace(/^\uFEFF/, '')));
        if (saved.projects.some((project) => !path.isAbsolute(project.path))) {
            throw new Error('Saved project paths must be absolute');
        }
        // Heal legacy 400k or 95%-effective 258.4k auto-seeded context-window overrides to normal 272k.
        const overrides = saved.desktopPrefs?.modelContextOverrides;
        if (overrides?.length) {
            const legacy272kPattern = /gpt-6(?:\.\d+)?-(?:astra|luna)|gpt-6-sol|gpt-5\.6/i;
            let healed = false;
            const nextOverrides = overrides.map((entry) => {
                if ((entry.contextWindow === 400_000 || entry.contextWindow === 258_400) && legacy272kPattern.test(entry.modelId)) {
                    healed = true;
                    return { ...entry, contextWindow: 272_000 };
                }
                return entry;
            });
            if (healed && saved.desktopPrefs) {
                saved.desktopPrefs = { ...saved.desktopPrefs, modelContextOverrides: nextOverrides };
            }
        }
        if (saved.projects.length) saved.onboardingCompleted = true;
        return saved;
    }

    private async write(state: Preferences): Promise<void> {
        if (state.projects.length) state.onboardingCompleted = true;
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const temporary = path.join(this.directory, `projects-${randomUUID()}.tmp`);
        try {
            const file = await open(temporary, 'wx', 0o600);
            try {
                await file.writeFile(JSON.stringify(state));
                await file.sync();
            } finally {
                await file.close();
            }
            await renameWithRetry(temporary, this.file);
        } finally {
            await rm(temporary, { force: true }).catch(() => undefined);
        }
    }

    /** Creates a fresh timestamped folder under the scratch root and returns its canonical path. */
    private async createScratchFolder(scratchRoot: string, isTaken: (folder: string) => boolean): Promise<string | undefined> {
        await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
        for (let attempt = 0; attempt < 8; attempt += 1) {
            const name = attempt === 0
                ? scratchFolderName()
                : `${scratchFolderName()}-${randomUUID().slice(0, 8)}`;
            const candidate = path.join(scratchRoot, name);
            try {
                await mkdir(candidate, { mode: 0o700 });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
                return undefined;
            }
            const created = await canonicalFolder(candidate);
            if (!created) return undefined;
            if (isTaken(created)) {
                await rm(candidate, { recursive: true, force: true }).catch(() => undefined);
                continue;
            }
            return created;
        }
        return undefined;
    }

    private async snapshotReply(state: Preferences): Promise<Reply> {
        const projects = await publicProjects(state.projects);
        const selected = projects.at(0);
        const visible = new Set(projects.map(entry => entry.id));
        const otherProjects = await Promise.all(state.projects.filter(entry => !visible.has(entry.id))
            .map(entry => projectOne(entry, false)));
        const conns = publicConnections(state.connections);
        const activeId = state.activeConnectionId && conns?.some((c) => c.id === state.activeConnectionId)
            ? state.activeConnectionId
            : conns?.[0]?.id;
        return {
            status: 'ok',
            snapshot: {
                locale: state.locale,
                onboardingCompleted: state.onboardingCompleted ?? state.projects.length > 0,
                ...(state.appearance && { appearance: state.appearance }),
                ...(state.uiZoomPercent !== undefined && { uiZoomPercent: state.uiZoomPercent }),
                ...(conns && { connections: conns }),
                ...(activeId && { activeConnectionId: activeId }),
                ...(state.network && { network: redactPublicNetwork(state.network) }),
                ...(state.modelPrefs && { modelPrefs: state.modelPrefs }),
                ...(state.disabledSkills?.length && { disabledSkills: state.disabledSkills }),
                ...(state.engineConfig && { engineConfig: state.engineConfig }),
                ...(state.resilience && { resilience: state.resilience }),
                ...(state.desktopPrefs && { desktopPrefs: state.desktopPrefs }),
                ...(state.externalApi && { externalApi: state.externalApi }),
                projects,
                ...(otherProjects.length && { otherProjects }),
                selectedFolderAvailable: !!selected && await canonicalFolder(selected.path) === selected.path,
            },
        };
    }

    private async apply(command: Command): Promise<Reply> {
        try {
            let state = await this.read();
            if (command.type === 'browseFolders') {
                const target = state.projects.find((entry) => entry.id === command.id);
                if (!target) return { status: 'error', code: 'invalidRequest' };
                return browseProjectFolders(target.path, command.directory, command.prefix);
            }
            if (command.type === 'deleteConnection') {
                const existing = state.connections ?? [];
                if (!existing.some((c) => c.id === command.connectionId)) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                const remaining = existing.filter((c) => c.id !== command.connectionId);
                const nextActive = state.activeConnectionId === command.connectionId
                    ? remaining[0]?.id
                    : state.activeConnectionId;
                const nextProjects = state.projects.map((entry) => {
                    if (entry.modelOverride?.connectionId !== command.connectionId) return entry;
                    const copy = { ...entry };
                    delete copy.modelOverride;
                    return copy;
                });
                const copy: Preferences = {
                    ...state,
                    projects: nextProjects,
                    ...(remaining.length ? { connections: remaining } : {}),
                };
                if (!remaining.length) delete copy.connections;
                if (nextActive) copy.activeConnectionId = nextActive;
                else delete copy.activeConnectionId;
                state = preferences.parse(copy);
                await this.write(state);
            }
            if (command.type === 'setActiveConnection') {
                const existing = state.connections ?? [];
                const target = existing.find((c) => c.id === command.connectionId);
                if (!target) return { status: 'error', code: 'invalidRequest' };
                const updatedConnections = command.model
                    ? existing.map((c) => c.id === command.connectionId
                        ? { ...c, model: command.model!, updatedAt: Date.now() }
                        : c)
                    : existing;
                state = preferences.parse({
                    ...state,
                    connections: updatedConnections,
                    activeConnectionId: command.connectionId,
                });
                await this.write(state);
            }
            if (command.type === 'setProjectModelOverride') {
                const target = state.projects.find((entry) => entry.id === command.projectId);
                if (!target) return { status: 'error', code: 'invalidRequest' };
                const override: ProjectModelOverride | null = command.override;
                if (override && !(state.connections ?? []).some((c) => c.id === override.connectionId)) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                state = preferences.parse({
                    ...state,
                    projects: state.projects.map((entry) => {
                        if (entry.id !== command.projectId) return entry;
                        const copy = { ...entry };
                        delete copy.defaultCli;
                        if (override) copy.modelOverride = override;
                        else delete copy.modelOverride;
                        return copy;
                    }),
                });
                await this.write(state);
            }
            if (command.type === 'saveNetworkConfig') {
                const prevUrl = state.network?.proxyUrl?.trim();
                const incomingUrl = command.config.proxyUrl?.trim();
                const redactedPrev = prevUrl ? redactProxyCredentials(prevUrl) : '';
                const normalizedIncoming = incomingUrl ? normalizeProxyUrlForCompare(incomingUrl) : null;
                const normalizedRedactedPrev = redactedPrev ? normalizeProxyUrlForCompare(redactedPrev) : null;
                const preservedConfig = prevUrl
                    && incomingUrl
                    && redactedPrev !== prevUrl
                    && normalizedIncoming !== null
                    && normalizedIncoming === normalizedRedactedPrev
                    ? { ...command.config, proxyUrl: prevUrl }
                    : command.config;
                state = preferences.parse({ ...state, network: preservedConfig });
                await this.write(state);
            }
            if (command.type === 'setModelPreferences') {
                const prefs: ModelPreferences = command.preferences;
                state = preferences.parse({ ...state, modelPrefs: prefs });
                await this.write(state);
            }
            if (command.type === 'saveModel') {
                const target = state.projects.find((entry) => entry.id === command.projectId);
                if (!target) return { status: 'error', code: 'invalidRequest' };
                const { connection } = command;
                if (isInsecureRemoteHttpEndpoint(connection.endpoint)) return { status: 'error', code: 'insecureEndpointHttp' };
                if (!isAllowedModelEndpoint(connection.endpoint, !!connection.auth)) return { status: 'error', code: 'invalidEndpoint' };
                if (connection.auth && (connection.auth !== target.connection?.auth || connection.endpoint !== target.connection.endpoint)) {
                    return { status: 'error', code: 'invalidRequest' };
                }
                state = {
                    ...state,
                    projects: state.projects.map((entry) => entry.id === target.id
                        ? { ...entry, connection, protectedKey: connection.auth ? entry.protectedKey : undefined }
                        : entry),
                };
                await this.write(state);
            }
            if (command.type === 'saveProjectScripts') {
                const target = state.projects.find((entry) => entry.id === command.projectId);
                if (!target) return { status: 'error', code: 'invalidRequest' };
                state = preferences.parse({
                    ...state,
                    projects: state.projects.map((entry) => {
                        if (entry.id !== command.projectId) return entry;
                        const copy = { ...entry };
                        if (command.scripts.length) copy.scripts = command.scripts;
                        else delete copy.scripts;
                        return copy;
                    }),
                });
                await this.write(state);
            }
            if (command.type === 'saveProjectApprovalRules') {
                const target = state.projects.find((entry) => entry.id === command.projectId);
                if (!target) return { status: 'error', code: 'invalidRequest' };
                state = preferences.parse({
                    ...state,
                    projects: state.projects.map((entry) => {
                        if (entry.id !== command.projectId) return entry;
                        const copy = { ...entry };
                        if (command.rules.length) copy.approvalRules = command.rules;
                        else delete copy.approvalRules;
                        return copy;
                    }),
                });
                await this.write(state);
            }
            if (command.type === 'setProjectTrust') {
                const target = state.projects.find((entry) => entry.id === command.projectId);
                if (!target) return { status: 'error', code: 'invalidRequest' };
                state = preferences.parse({
                    ...state,
                    projects: state.projects.map((entry) => {
                        if (entry.id !== command.projectId) return entry;
                        const copy = { ...entry };
                        if (command.trustProjectHooks !== undefined) copy.trustProjectHooks = command.trustProjectHooks;
                        if (command.trustProjectMcp !== undefined) copy.trustProjectMcp = command.trustProjectMcp;
                        return copy;
                    }),
                });
                await this.write(state);
            }
            if (command.type === 'setAppearance') {
                state = { ...state, appearance: command.appearance };
                await this.write(state);
            }
            if (command.type === 'setUiZoom') {
                state = { ...state, uiZoomPercent: command.percent };
                await this.write(state);
            }
            if (command.type === 'setLocale' && command.locale !== state.locale) {
                state = { ...state, locale: command.locale };
                await this.write(state);
            }
            if (command.type === 'selectThread') {
                const target = state.projects.find((entry) => entry.id === command.projectId);
                if (!target) return { status: 'error', code: 'invalidRequest' };
                const updated = { ...target, archived: undefined, sessionId: command.sessionId };
                state = {
                    ...state,
                    projects: [updated, ...state.projects.filter((entry) => entry.id !== target.id)],
                };
                await this.write(state);
            }
            if (command.type === 'saveEngineConfig') {
                state = preferences.parse({ ...state, engineConfig: command.config });
                await this.write(state);
            }
            if (command.type === 'setComposerModel') {
                const project = state.projects.find(entry => entry.id === command.projectId);
                if (!project) return { status: 'error', code: 'invalidRequest' };
                const { engineId, model, connectionId } = command.selection;
                const config = state.engineConfig ?? defaultEngineConfig;
                state.engineConfig = engineId === 'xratu'
                    ? { ...config, activeEngine: engineId }
                    : { ...config, activeEngine: engineId, cliModels: { ...config.cliModels, [engineId]: model } };
                if (connectionId) {
                    if (!state.connections?.some(connection => connection.id === connectionId)) {
                        return { status: 'error', code: 'invalidRequest' };
                    }
                    if (!project.modelOverride) {
                        state.activeConnectionId = connectionId;
                        state.connections = state.connections.map(connection => connection.id === connectionId
                            ? { ...connection, model, updatedAt: Date.now() }
                            : connection);
                    }
                } else if (engineId === 'xratu' && project.connection) {
                    const connection = { ...project.connection, model };
                    state.projects = state.projects.map(entry => entry.id === project.id
                        ? { ...entry, connection }
                        : entry);
                }
                await this.write(preferences.parse(state));
            }
            if (command.type === 'saveResilienceConfig') {
                state = preferences.parse({ ...state, resilience: command.config });
                await this.write(state);
            }
            if (command.type === 'saveDesktopPrefs') {
                state = preferences.parse({ ...state, desktopPrefs: command.prefs });
                await this.write(state);
            }
            if (command.type === 'saveExternalApiConfig') {
                state = preferences.parse({ ...state, externalApi: command.config });
                await this.write(state);
            }
            if (command.type === 'updateProject') {
                const target = state.projects.find(entry => entry.id === command.projectId);
                if (!target || target.scratch) return { status: 'error', code: 'invalidRequest' };
                const { icon, ...fields } = command.patch;
                const updated = { ...target, ...fields, icon: icon === null ? undefined : icon ?? target.icon };
                if (fields.defaultCli) delete updated.modelOverride;
                const projects = state.projects.map(entry => entry.id === target.id ? updated : entry);
                // Keep selection independent of pin order. Archived folders stay recoverable by ID.
                if (fields.archived !== undefined && !!target.archived !== fields.archived) {
                    const rest = projects.filter(entry => entry.id !== target.id);
                    rest.splice(fields.archived ? rest.length : rest.findIndex(entry => !entry.archived) + 1, 0, updated);
                    state = preferences.parse({ ...state, projects: rest });
                } else {
                    state = preferences.parse({ ...state, projects });
                }
                await this.write(state);
            }
            if (command.type === 'removeProject') {
                const exists = state.projects.some((entry) => entry.id === command.id);
                if (!exists) return { status: 'error', code: 'invalidRequest' };
                state = {
                    ...state,
                    projects: state.projects.filter((entry) => entry.id !== command.id),
                };
                await this.write(state);
            }
            if (command.type === 'openScratch') {
                const scratchRoot = path.join(this.homeDir, '.xratu', 'scratch');
                const existing = state.projects.find((entry) => entry.scratch);
                const existingPath = existing ? await canonicalFolder(existing.path) : undefined;
                const canonicalRoot = await canonicalFolder(scratchRoot);
                const reusable = Boolean(
                    existing && existingPath && canonicalRoot
                    && isInsideFolder(existingPath, canonicalRoot),
                );
                // Reuse an existing folder under the scratch root (unarchiving it when needed).
                const nextPath = existing && reusable && existingPath
                    ? existingPath
                    : await this.createScratchFolder(
                        scratchRoot,
                        (folder) => state.projects.some((entry) => entry.id !== existing?.id && entry.path === folder),
                    );
                if (!nextPath) return { status: 'error', code: 'storageUnavailable' };
                if (existing && existing.path !== nextPath) {
                    // Legacy home, appData/scratch or deleted scratch entries move onto the scratch root.
                    // Preserve the project ID and re-home stored threads so chats stay linked.
                    try {
                        const sessionStore = new LocalSessionStore(path.join(this.directory, 'projects', existing.id));
                        await sessionStore.migrateWorkspace(existing.path, nextPath);
                    } catch (error) {
                        if (!reusable) await rm(nextPath, { recursive: true, force: true }).catch(() => undefined);
                        throw error;
                    }
                }
                let scratchProject: Preferences['projects'][number];
                if (existing) {
                    const changed = existing.path !== nextPath || existing.archived;
                    scratchProject = changed
                        ? { ...existing, path: nextPath, scratch: true, archived: false }
                        : existing;
                } else {
                    scratchProject = { id: randomUUID(), name: 'Scratch', path: nextPath, scratch: true };
                }
                if (scratchProject !== state.projects[0]) {
                    state = {
                        ...state,
                        projects: [scratchProject, ...state.projects.filter((entry) => entry.id !== scratchProject.id)],
                    };
                    await this.write(state);
                }
                return this.snapshotReply(state);
            }
            if (command.type === 'open' || command.type === 'select') {
                const existing = command.type === 'select'
                    ? state.projects.find((project) => project.id === command.id)
                    : undefined;
                if (command.type === 'select' && !existing) {
                    return { status: 'error', code: 'invalidRequest' };
                }

                const folder = command.type === 'open' ? command.path : existing?.path;
                const canonicalPath = folder && await canonicalFolder(folder);
                if (!canonicalPath || (existing && canonicalPath !== existing.path)) {
                    return { status: 'error', code: 'folderUnavailable' };
                }

                const project = state.projects.find((entry) => entry.path === canonicalPath) ?? {
                    id: randomUUID(),
                    name: path.basename(canonicalPath) || canonicalPath,
                    path: canonicalPath,
                };
                if (project.archived || project.id !== state.projects.at(0)?.id) {
                    delete project.archived;
                    state = {
                        ...state,
                        projects: [project, ...state.projects.filter((entry) => entry.id !== project.id)],
                    };
                    await this.write(state);
                }

                return this.snapshotReply(state);
            }

            return this.snapshotReply(state);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            console.error(`[project-store] ${command.type} failed: ${reason}`);
            return { status: 'error', code: 'storageUnavailable' };
        }
    }

    addProjectApprovalRule(projectId: string, scope: string, label: string): Promise<Reply> {
        const result = this.queue.then(async () => {
            try {
                let state = await this.read();
                const target = state.projects.find((entry) => entry.id === projectId);
                if (!target) return { status: 'error', code: 'invalidRequest' } as Reply;
                const existing = target.approvalRules ?? [];
                if (existing.some((r) => r.scope === scope)) {
                    return this.snapshotReply(state);
                }
                const nextRules = [
                    ...existing,
                    { id: randomUUID(), scope: scope.slice(0, 128), label: label.slice(0, 160), createdAt: Date.now() },
                ].slice(-64);
                state = preferences.parse({
                    ...state,
                    projects: state.projects.map((entry) =>
                        entry.id === projectId ? { ...entry, approvalRules: nextRules } : entry),
                });
                await this.write(state);
                return this.snapshotReply(state);
            } catch {
                return { status: 'error', code: 'storageUnavailable' } as Reply;
            }
        });
        this.queue = result.catch(() => undefined);
        return result;
    }

    selectThreadIfActiveUnselected(projectId: string, sessionId: string): Promise<Reply> {
        const result = this.queue.then(async () => {
            try {
                let state = await this.read();
                const active = state.projects.find(entry => !entry.archived);
                if (active && active.id === projectId && !active.sessionId) {
                    const updated = { ...active, sessionId };
                    state = {
                        ...state,
                        projects: state.projects.map(entry => entry.id === active.id ? updated : entry),
                    };
                    await this.write(state);
                }
                return this.snapshotReply(state);
            } catch {
                return { status: 'error', code: 'storageUnavailable' } as Reply;
            }
        });
        this.queue = result.catch(() => undefined);
        return result;
    }

    clearSessionSelection(projectId: string, deletedSessionId: string, nextSessionId?: string): Promise<Reply> {
        const result = this.queue.then(async () => {
            try {
                let state = await this.read();
                const target = state.projects.find((entry) => entry.id === projectId);
                if (!target) return { status: 'error', code: 'invalidRequest' } as Reply;
                if (target.sessionId === deletedSessionId) {
                    state = {
                        ...state,
                        projects: state.projects.map((entry) => {
                            if (entry.id !== projectId) return entry;
                            const copy = { ...entry };
                            if (nextSessionId) copy.sessionId = nextSessionId;
                            else delete copy.sessionId;
                            return copy;
                        }),
                    };
                    await this.write(state);
                }
                return this.snapshotReply(state);
            } catch {
                return { status: 'error', code: 'storageUnavailable' } as Reply;
            }
        });
        this.queue = result.catch(() => undefined);
        return result;
    }
}
