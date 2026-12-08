/**
 * Unified pool of persistent bidirectional CLI sessions (Codex app-server,
 * Claude Code control protocol, OpenCode v2 HTTP+SSE) with idle reaping,
 * proxy-keyed isolation, live quota cache, and graceful fallback when a
 * custom/mock binary only supports legacy one-shot flags.
 */

import { createHash } from 'node:crypto';
import type { CliEngineId } from '../../../packages/engine/src/engines/cliEngines';
import { isOfflineMode } from '../../../packages/engine/src/networkPolicy';
import type {
    AntigravityAuthStatus,
    CliEngineModelView,
    CliQuotaSnapshot,
    CliSlashCommandInfo,
} from '../../shared/orchestration-contracts';
import {
    AntigravityPersistentSession,
    probeAntigravityCapabilities,
    probeAntigravityUsageViaCli,
    type AntigravityAuthRuntimeConfig,
} from './antigravity-session';
import { ClaudePersistentSession, probeClaudeCapabilities } from './claude-session';
import { CODEX_BUILTIN_SLASH_COMMANDS, CodexAppServerClient } from './codex-app-server';
import { OpenCodeServerClient } from './opencode-session';
import {
    isNonFallbackCliError,
    NonFallbackCliError,
    type CliEngineProbeResult,
    type CliSessionCallbacks,
    type CliTurnHandle,
    type CliTurnRequest,
} from './types';

function envProxyFingerprint(env?: NodeJS.ProcessEnv): string {
    if (!env) return '';
    return [
        env.HTTPS_PROXY || env.https_proxy || '',
        env.HTTP_PROXY || env.http_proxy || '',
        env.ALL_PROXY || env.all_proxy || '',
        env.NO_PROXY || env.no_proxy || '',
    ].join('|');
}

function antigravityAuthFingerprint(auth: AntigravityAuthRuntimeConfig): string {
    const keyHash = auth.apiKey?.trim()
        ? createHash('sha256').update(auth.apiKey.trim()).digest('hex').slice(0, 16)
        : '';
    return [
        auth.method,
        auth.gcpProject?.trim() ?? '',
        auth.gcpLocation?.trim() ?? '',
        keyHash,
    ].join('\0');
}

export class CliSessionPool {
    private readonly codexClients = new Map<string, CodexAppServerClient>();
    private readonly claudeSessions = new Map<string, ClaudePersistentSession>();
    private readonly opencodeClients = new Map<string, OpenCodeServerClient>();
    private readonly antigravitySessions = new Map<string, AntigravityPersistentSession>();
    private readonly quotaCache = new Map<CliEngineId, CliQuotaSnapshot>();
    private readonly slashCache = new Map<CliEngineId, CliSlashCommandInfo[]>();
    private readonly unsupportedPersistent = new Set<string>();
    private readonly sweepTimer: NodeJS.Timeout;
    private antigravityEpoch = 0;
    private antigravityModelsCache: CliEngineModelView[] | undefined;
    private antigravityAuthStatus: AntigravityAuthStatus = 'unknown';
    private antigravityContextProvider?: () => Promise<{ dataDir: string; auth: AntigravityAuthRuntimeConfig }>;
    private onAntigravityModelsUpdated?: (models: CliEngineModelView[], commands: CliSlashCommandInfo[]) => void;

    constructor(private readonly onQuotaUpdated?: (engineId: CliEngineId, quota: CliQuotaSnapshot) => void) {
        this.slashCache.set('codex', [...CODEX_BUILTIN_SLASH_COMMANDS]);
        this.sweepTimer = setInterval(() => {
            void this.sweepIdle();
        }, 60_000);
        this.sweepTimer.unref();
    }

    configureAntigravity(opts: {
        getContext: () => Promise<{ dataDir: string; auth: AntigravityAuthRuntimeConfig }>;
        onModelsUpdated?: (models: CliEngineModelView[], commands: CliSlashCommandInfo[]) => void;
    }): void {
        this.antigravityContextProvider = opts.getContext;
        this.onAntigravityModelsUpdated = opts.onModelsUpdated;
    }

    getCachedAntigravityModels(): CliEngineModelView[] | undefined {
        return this.antigravityModelsCache;
    }

    setCachedAntigravityModels(models: CliEngineModelView[] | undefined, commands?: CliSlashCommandInfo[]): void {
        this.antigravityModelsCache = models && models.length > 0 ? models : undefined;
        if (commands === undefined) {
            if (!this.antigravityModelsCache) {
                this.slashCache.delete('antigravity');
                this.quotaCache.delete('antigravity');
            }
        } else if (commands.length > 0) {
            this.slashCache.set('antigravity', commands);
        } else {
            this.slashCache.delete('antigravity');
        }
    }

    getAntigravityEpoch(): number {
        return this.antigravityEpoch;
    }

    getAntigravityAuthStatus(): AntigravityAuthStatus {
        return this.antigravityAuthStatus;
    }

    setAntigravityAuthStatus(status: AntigravityAuthStatus): void {
        this.antigravityEpoch++;
        this.antigravityAuthStatus = status;
    }

    async disposeAntigravitySessions(): Promise<void> {
        this.antigravityEpoch++;
        const all = [...this.antigravitySessions.values()];
        this.antigravitySessions.clear();
        await Promise.all(all.map((s) => s.dispose().catch(() => undefined)));
    }

    async disposeOpenCodeClients(): Promise<void> {
        const all = [...this.opencodeClients.values()];
        this.opencodeClients.clear();
        await Promise.all(all.map((c) => c.dispose().catch(() => undefined)));
    }

    async disposeOpenCodeClientsFor(opts: { threadKey?: string; binary?: string; env?: NodeJS.ProcessEnv }): Promise<void> {
        const proxyFp = opts.env ? envProxyFingerprint(opts.env) : undefined;
        const toDispose: OpenCodeServerClient[] = [];
        for (const [key, client] of [...this.opencodeClients.entries()]) {
            const [keyBin, keyProxy, keyThread] = key.split('\0');
            if (opts.threadKey && keyThread !== opts.threadKey) continue;
            if (opts.binary && keyBin !== opts.binary) continue;
            if (proxyFp !== undefined && keyProxy !== proxyFp) continue;
            this.opencodeClients.delete(key);
            toDispose.push(client);
        }
        await Promise.all(toDispose.map((c) => c.dispose().catch(() => undefined)));
    }

    async invalidateThreadSessions(threadKey: string, engineId?: CliEngineId): Promise<void> {
        const jobs: Promise<void>[] = [];
        if (!engineId || engineId === 'claude') {
            for (const [key, session] of [...this.claudeSessions.entries()]) {
                if (key.startsWith(`${threadKey}\0`)) {
                    this.claudeSessions.delete(key);
                    jobs.push(session.dispose().catch(() => undefined));
                }
            }
        }
        if (!engineId || engineId === 'opencode') {
            for (const [key, client] of [...this.opencodeClients.entries()]) {
                const parts = key.split('\0');
                if (parts[2] === threadKey) {
                    this.opencodeClients.delete(key);
                    jobs.push(client.dispose().catch(() => undefined));
                }
            }
        }
        if (!engineId || engineId === 'antigravity') {
            for (const [key, session] of [...this.antigravitySessions.entries()]) {
                if (key.startsWith(`${threadKey}\0`)) {
                    this.antigravitySessions.delete(key);
                    jobs.push(session.dispose().catch(() => undefined));
                }
            }
        }
        await Promise.all(jobs);
    }

    async disposeAllCloudSessions(): Promise<void> {
        const codex = [...this.codexClients.values()];
        const claude = [...this.claudeSessions.values()];
        const opencode = [...this.opencodeClients.values()];
        const antigravity = [...this.antigravitySessions.values()];
        this.codexClients.clear();
        this.claudeSessions.clear();
        this.opencodeClients.clear();
        this.antigravitySessions.clear();
        this.antigravityEpoch++;
        await Promise.all([
            ...codex.map((c) => c.dispose().catch(() => undefined)),
            ...claude.map((s) => s.dispose().catch(() => undefined)),
            ...opencode.map((c) => c.dispose().catch(() => undefined)),
            ...antigravity.map((s) => s.dispose().catch(() => undefined)),
        ]);
    }

    private recordQuota(engineId: CliEngineId, quota: CliQuotaSnapshot): void {
        const prev = this.quotaCache.get(engineId);
        const merged = new Map<string, CliQuotaSnapshot['windows'][number]>();
        for (const w of prev?.windows ?? []) merged.set(w.id, w);
        for (const w of quota.windows) merged.set(w.id, w);
        const next: CliQuotaSnapshot = {
            checkedAt: quota.checkedAt,
            windows: [...merged.values()],
            ...(quota.accountEmail ?? prev?.accountEmail ? { accountEmail: quota.accountEmail ?? prev?.accountEmail } : {}),
            ...(quota.plan ?? prev?.plan ? { plan: quota.plan ?? prev?.plan } : {}),
            ...(quota.resetCredits !== undefined ? { resetCredits: quota.resetCredits } : prev?.resetCredits ? { resetCredits: prev.resetCredits } : {}),
        };
        this.quotaCache.set(engineId, next);
        this.onQuotaUpdated?.(engineId, next);
    }

    getCachedQuota(engineId: CliEngineId): CliQuotaSnapshot | undefined {
        return this.quotaCache.get(engineId);
    }

    getCachedSlashCommands(engineId: CliEngineId): CliSlashCommandInfo[] {
        return this.slashCache.get(engineId) ?? [];
    }

    getCodexClient(binary: string, env?: NodeJS.ProcessEnv): CodexAppServerClient {
        const key = `${binary}\0${envProxyFingerprint(env)}`;
        let client = this.codexClients.get(key);
        if (!client || (!client.isAlive && client.idleMs > 0)) {
            client = new CodexAppServerClient(binary, env, (q) => this.recordQuota('codex', q));
            this.codexClients.set(key, client);
        }
        return client;
    }

    getClaudeSession(threadKey: string, binary: string, cwd: string, env?: NodeJS.ProcessEnv): ClaudePersistentSession {
        const key = `${threadKey}\0${binary}\0${cwd}\0${envProxyFingerprint(env)}`;
        let session = this.claudeSessions.get(key);
        if (!session) {
            // Retire any stale warm Claude process for the same thread on an older route/cwd.
            for (const [otherKey, otherSession] of [...this.claudeSessions.entries()]) {
                if (otherKey.startsWith(`${threadKey}\0`) && otherKey !== key) {
                    this.claudeSessions.delete(otherKey);
                    void otherSession.dispose().catch(() => undefined);
                }
            }
            session = new ClaudePersistentSession(binary, cwd, env, (q) => this.recordQuota('claude', q));
            this.claudeSessions.set(key, session);
        }
        return session;
    }

    getOpenCodeClient(
        binary: string,
        env?: NodeJS.ProcessEnv,
        opts?: { threadKey?: string; disableProjectConfig?: boolean },
    ): OpenCodeServerClient {
        const disableFlag = opts?.disableProjectConfig ? '1' : '0';
        const key = `${binary}\0${envProxyFingerprint(env)}\0${opts?.threadKey ?? ''}\0${disableFlag}`;
        let client = this.opencodeClients.get(key);
        if (!client) {
            const effectiveEnv = opts?.disableProjectConfig
                ? { ...(env ?? process.env), OPENCODE_DISABLE_PROJECT_CONFIG: '1' }
                : env;
            client = new OpenCodeServerClient(binary, effectiveEnv, (q) => this.recordQuota('opencode', q));
            this.opencodeClients.set(key, client);
        }
        return client;
    }

    async getAntigravitySession(
        threadKey: string,
        binary: string,
        cwd: string,
        env?: NodeJS.ProcessEnv,
    ): Promise<AntigravityPersistentSession> {
        const epoch = this.antigravityEpoch;
        const ctx = this.antigravityContextProvider
            ? await this.antigravityContextProvider()
            : { dataDir: process.cwd(), auth: { method: 'oauth-personal' as const } };
        if (this.antigravityEpoch !== epoch) {
            throw new Error('Antigravity session configuration changed during startup; please retry.');
        }
        const key = `${threadKey}\0${binary}\0${cwd}\0${antigravityAuthFingerprint(ctx.auth)}\0${envProxyFingerprint(env)}`;
        let session = this.antigravitySessions.get(key);
        if (!session) {
            session = new AntigravityPersistentSession(
                binary,
                cwd,
                ctx.dataDir,
                ctx.auth,
                env,
                (models, commands) => {
                    if (this.antigravityEpoch !== epoch) return;
                    if (models.length > 0) this.antigravityModelsCache = models;
                    if (commands.length > 0) this.slashCache.set('antigravity', commands);
                    this.antigravityAuthStatus = 'authenticated';
                    this.onAntigravityModelsUpdated?.(models, commands);
                },
            );
            this.antigravitySessions.set(key, session);
        }
        return session;
    }

    /**
     * Try starting a turn over the CLI's persistent bidirectional protocol.
     * Returns `null` if the binary does not support the persistent protocol
     * (e.g. an older CLI or a legacy mock binary), so the caller can fall back
     * transparently to one-shot `runCliEngineTurn`.
     */
    async tryStartPersistentTurn(
        engineId: CliEngineId,
        threadKey: string,
        binary: string,
        req: CliTurnRequest,
        callbacks: CliSessionCallbacks,
    ): Promise<CliTurnHandle | null> {
        if (isOfflineMode()) {
            throw new NonFallbackCliError('offline', 'Xratu offline mode blocks external CLI engines that require cloud endpoints.');
        }
        const compatKey = `${engineId}\0${binary}`;
        if (this.unsupportedPersistent.has(compatKey)) {
            if (engineId === 'codex' && req.mode === 'ask') {
                throw new NonFallbackCliError(
                    'interactive_required',
                    'Codex interactive app-server is required for Ask mode approvals; one-shot codex exec cannot enforce interactive approvals.',
                );
            }
            return null;
        }

        const wrappedCallbacks: CliSessionCallbacks = {
            ...callbacks,
            onQuota: (q) => {
                this.recordQuota(engineId, q);
                callbacks.onQuota?.(q);
            },
            onSlashCommands: (cmds) => {
                if (cmds.length > 0) this.slashCache.set(engineId, cmds);
                callbacks.onSlashCommands?.(cmds);
            },
        };

        let openCodeClientKey: string | undefined;
        try {
            if (engineId === 'codex') {
                const client = this.getCodexClient(binary, req.env);
                return await client.startTurn(req, wrappedCallbacks);
            }
            if (engineId === 'claude') {
                const session = this.getClaudeSession(threadKey, binary, req.cwd, req.env);
                return await session.startTurn(req, wrappedCallbacks);
            }
            if (engineId === 'opencode') {
                const disableFlag = req.disableProjectConfig ? '1' : '0';
                openCodeClientKey = `${binary}\0${envProxyFingerprint(req.env)}\0${threadKey}\0${disableFlag}`;
                const client = this.getOpenCodeClient(binary, req.env, {
                    threadKey,
                    disableProjectConfig: req.disableProjectConfig,
                });
                return await client.startTurn(req, wrappedCallbacks);
            }
            if (engineId === 'antigravity') {
                const session = await this.getAntigravitySession(threadKey, binary, req.cwd, req.env);
                return await session.startTurn(req, wrappedCallbacks);
            }
        } catch (err) {
            const willFallback = !(err instanceof Error && err.name === 'AbortError') && !isNonFallbackCliError(err);
            if (openCodeClientKey) {
                const failedClient = this.opencodeClients.get(openCodeClientKey);
                if (failedClient && (!failedClient.isAlive || isNonFallbackCliError(err) || willFallback)) {
                    this.opencodeClients.delete(openCodeClientKey);
                    await failedClient.dispose().catch(() => undefined);
                }
            }
            // Never fall back past user aborts, policy/offline/checkout/ambiguous-admission errors, or Antigravity errors.
            if (err instanceof Error && err.name === 'AbortError') throw err;
            if (isNonFallbackCliError(err)) throw err;
            if (engineId === 'antigravity') throw err;
            const msg = err instanceof Error ? err.message : String(err);
            // Codex Ask mode must NEVER silently fall back to non-interactive `codex exec` (which uses approval_policy=Never).
            if (engineId === 'codex' && req.mode === 'ask') {
                throw new NonFallbackCliError(
                    'interactive_required',
                    `Codex interactive app-server failed (${msg}). Refusing to fall back to non-interactive codex exec in Ask mode.`,
                );
            }
            if (/timed out|exited|ENOENT|unknown command|unrecognized/i.test(msg)) {
                this.unsupportedPersistent.add(compatKey);
                return null;
            }
            // Fall back to one-shot runner for any bootstrap mismatch.
            return null;
        }
        return null;
    }

    async probeEngine(
        engineId: CliEngineId,
        binary: string,
        cwd?: string,
        env?: NodeJS.ProcessEnv,
        signal?: AbortSignal,
    ): Promise<CliEngineProbeResult | undefined> {
        const compatKey = `${engineId}\0${binary}`;
        if (this.unsupportedPersistent.has(compatKey)) return undefined;
        try {
            if (engineId === 'codex') {
                const res = await this.getCodexClient(binary, env).probe(cwd);
                if (res.quota) this.recordQuota('codex', res.quota);
                if (res.slashCommands?.length) this.slashCache.set('codex', res.slashCommands);
                return res;
            }
            if (engineId === 'claude') {
                const res = await probeClaudeCapabilities(binary, cwd ?? process.cwd(), env);
                if (res.quota) this.recordQuota('claude', res.quota);
                if (res.slashCommands?.length) this.slashCache.set('claude', res.slashCommands);
                return res;
            }
            if (engineId === 'opencode') {
                const res = await this.getOpenCodeClient(binary, env).probe(cwd);
                if (res.quota) this.recordQuota('opencode', res.quota);
                if (res.slashCommands?.length) this.slashCache.set('opencode', res.slashCommands);
                return res;
            }
            if (engineId === 'antigravity') {
                const epoch = this.antigravityEpoch;
                try {
                    const ctx = this.antigravityContextProvider
                        ? await this.antigravityContextProvider()
                        : { dataDir: process.cwd(), auth: { method: 'oauth-personal' as const } };
                    const res = await probeAntigravityCapabilities(binary, cwd ?? process.cwd(), ctx.dataDir, ctx.auth, env, signal);
                    if (this.antigravityEpoch !== epoch) {
                        return undefined;
                    }
                    this.antigravityAuthStatus = res.authStatus;
                    if (res.authStatus === 'authenticated') {
                        if (res.models?.length) this.antigravityModelsCache = res.models;
                        if (res.slashCommands?.length) this.slashCache.set('antigravity', res.slashCommands);
                        if (res.models?.length || res.slashCommands?.length) {
                            this.onAntigravityModelsUpdated?.(res.models ?? [], res.slashCommands ?? []);
                        }
                    } else {
                        this.antigravityModelsCache = undefined;
                        this.slashCache.delete('antigravity');
                        this.quotaCache.delete('antigravity');
                    }
                    return res;
                } catch (err) {
                    if (err instanceof Error && err.name === 'AbortError') throw err;
                    if (this.antigravityEpoch !== epoch) {
                        return undefined;
                    }
                    this.antigravityAuthStatus = 'unknown';
                    this.antigravityModelsCache = undefined;
                    this.slashCache.delete('antigravity');
                    this.quotaCache.delete('antigravity');
                    throw err;
                }
            }
        } catch (err) {
            if (err instanceof Error && err.name === 'AbortError') throw err;
            if (engineId === 'antigravity') throw err;
            return undefined;
        }
        return undefined;
    }

    async refreshQuota(
        engineId: CliEngineId,
        binary: string,
        cwd?: string,
        env?: NodeJS.ProcessEnv,
        signal?: AbortSignal,
    ): Promise<CliQuotaSnapshot | undefined> {
        const antigravityEpoch = engineId === 'antigravity' ? this.antigravityEpoch : undefined;
        try {
            if (engineId === 'codex') {
                const q = await this.getCodexClient(binary, env).refreshQuota();
                if (q) this.recordQuota('codex', q);
                return q;
            }
            if (engineId === 'claude') {
                const res = await probeClaudeCapabilities(binary, cwd ?? process.cwd(), env);
                if (res.quota) this.recordQuota('claude', res.quota);
                return res.quota;
            }
            if (engineId === 'opencode') {
                const q = await this.getOpenCodeClient(binary, env).refreshQuota();
                if (q) this.recordQuota('opencode', q);
                return q;
            }
            if (engineId === 'antigravity') {
                const ctx = this.antigravityContextProvider
                    ? await this.antigravityContextProvider()
                    : { dataDir: process.cwd(), auth: { method: 'oauth-personal' as const } };
                const q = await probeAntigravityUsageViaCli(binary, cwd ?? process.cwd(), ctx.dataDir, ctx.auth, env, signal);
                if (this.antigravityEpoch !== antigravityEpoch) {
                    return undefined;
                }
                if (q) this.recordQuota('antigravity', q);
                return q;
            }
        } catch {
            if (engineId === 'antigravity' && this.antigravityEpoch !== antigravityEpoch) {
                return undefined;
            }
            return this.quotaCache.get(engineId);
        }
        return undefined;
    }

    async consumeResetCredit(
        engineId: CliEngineId,
        binary: string,
        env?: NodeJS.ProcessEnv,
    ): Promise<'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed'> {
        if (engineId === 'codex') {
            return await this.getCodexClient(binary, env).consumeResetCredit();
        }
        return 'noCredit';
    }

    async closeThread(threadKey: string): Promise<void> {
        const toClose: Array<[string, ClaudePersistentSession]> = [];
        for (const [k, s] of this.claudeSessions) {
            if (k.startsWith(`${threadKey}\0`)) toClose.push([k, s]);
        }
        for (const [k, s] of toClose) {
            this.claudeSessions.delete(k);
            await s.dispose().catch(() => undefined);
        }
        const agyToClose: Array<[string, AntigravityPersistentSession]> = [];
        for (const [k, s] of this.antigravitySessions) {
            if (k.startsWith(`${threadKey}\0`)) agyToClose.push([k, s]);
        }
        for (const [k, s] of agyToClose) {
            this.antigravitySessions.delete(k);
            await s.dispose().catch(() => undefined);
        }
        const ocToClose: Array<[string, OpenCodeServerClient]> = [];
        for (const [k, c] of this.opencodeClients) {
            if (k.startsWith(`${threadKey}\0`)) ocToClose.push([k, c]);
        }
        for (const [k, c] of ocToClose) {
            this.opencodeClients.delete(k);
            await c.dispose().catch(() => undefined);
        }
    }

    private async sweepIdle(): Promise<void> {
        const maxIdleMs = 10 * 60 * 1000;
        for (const [k, c] of this.codexClients) {
            if (c.idleMs > maxIdleMs) {
                this.codexClients.delete(k);
                await c.dispose().catch(() => undefined);
            }
        }
        for (const [k, s] of this.claudeSessions) {
            if (s.idleMs > maxIdleMs) {
                this.claudeSessions.delete(k);
                await s.dispose().catch(() => undefined);
            }
        }
        for (const [k, c] of this.opencodeClients) {
            if (c.idleMs > maxIdleMs) {
                this.opencodeClients.delete(k);
                await c.dispose().catch(() => undefined);
            }
        }
        for (const [k, s] of this.antigravitySessions) {
            if (s.idleMs > maxIdleMs) {
                this.antigravitySessions.delete(k);
                await s.dispose().catch(() => undefined);
            }
        }
    }

    async disposeAll(): Promise<void> {
        clearInterval(this.sweepTimer);
        const all: Promise<void>[] = [];
        for (const c of this.codexClients.values()) all.push(c.dispose().catch(() => undefined));
        for (const s of this.claudeSessions.values()) all.push(s.dispose().catch(() => undefined));
        for (const c of this.opencodeClients.values()) all.push(c.dispose().catch(() => undefined));
        for (const s of this.antigravitySessions.values()) all.push(s.dispose().catch(() => undefined));
        this.codexClients.clear();
        this.claudeSessions.clear();
        this.opencodeClients.clear();
        this.antigravitySessions.clear();
        await Promise.all(all);
    }
}
