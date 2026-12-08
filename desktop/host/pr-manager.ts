/**
 * Pull Request tracker & watcher for Xratu Desktop threads.
 *
 * Persists linked GitHub PRs per thread under
 * `<appData>/projects/<projectId>/pull-requests/<sessionId>.json`.
 * Fetches PR state, CI checks, review decision, and recent comments via
 * `gh` CLI when available, falling back to the GitHub REST API routed
 * through Xratu's `proxyFetch` (respecting NetworkPolicy & Offline mode).
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from '../../packages/engine/src/local/localSessionStore';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import {
    normalizeCheckStatus, pullRequestTarget, summarizePullRequestChange,
    type PullRequestCheck, type PullRequestComment, type PullRequestSnapshot, type PullRequestTarget,
} from '../../packages/engine/src/pullRequests';
import { proxyFetch } from '../../packages/engine/src/proxyFetch';
import { killTree } from '../../packages/engine/src/tooling/processTree';
import { buildProxyEnvForSubprocess, getProxyDispatcherForUrl } from './network-policy';
import type { ServiceEventPayload } from '../shared/thread-contracts';
import type { DesktopPrLinkView, DesktopPrView } from '../shared/workflow-contracts';

interface StoredPrFile {
    version: 1;
    links: DesktopPrLinkView[];
}

export type PrFetcher = (target: PullRequestTarget, cwd?: string) => Promise<PullRequestSnapshot>;

function runGhJson(args: string[], cwd?: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const child = spawn('gh', args, {
            cwd: cwd || process.cwd(),
            env: buildProxyEnvForSubprocess('inherit', process.env, { subsystem: 'git' }),
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
        });
        let out = '';
        let err = '';
        let settled = false;
        const finish = (error: Error | null, value?: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error) reject(error);
            else resolve(value);
        };
        const timer = setTimeout(() => {
            void killTree(child.pid);
            finish(new Error('gh CLI timed out'));
        }, 15_000);
        child.stdout?.on('data', (chunk: Buffer) => {
            if (settled) return;
            out += chunk.toString('utf8');
            if (out.length > 2 * 1024 * 1024) {
                void killTree(child.pid);
                finish(new Error('gh output too large'));
            }
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            err = (err + chunk.toString('utf8')).slice(-800);
        });
        child.on('error', (e) => {
            finish(e instanceof Error ? e : new Error(String(e)));
        });
        child.on('close', (code) => {
            if (settled) return;
            if (code !== 0) {
                finish(new Error(err.trim() || `gh exited with code ${code}`));
                return;
            }
            try {
                finish(null, JSON.parse(out));
            } catch {
                finish(new Error('Invalid JSON from gh CLI'));
            }
        });
    });
}

async function fetchViaRestApi(target: PullRequestTarget): Promise<PullRequestSnapshot> {
    const apiBase = (process.env.XRATU_GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
    const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Xratu-Desktop',
    };
    const prUrl = `${apiBase}/repos/${target.repository}/pulls/${target.number}`;
    const dispatcher = getProxyDispatcherForUrl(prUrl, 'inherit', { subsystem: 'git' });
    const prRes = await proxyFetch(prUrl, { headers, signal: AbortSignal.timeout(15_000), ...(dispatcher ? { dispatcher } : {}) });
    if (!prRes.ok) {
        throw new Error(`GitHub API returned HTTP ${prRes.status}`);
    }
    const pr = await prRes.json() as Record<string, unknown>;
    const head = (pr.head && typeof pr.head === 'object' ? pr.head : {}) as Record<string, unknown>;
    const base = (pr.base && typeof pr.base === 'object' ? pr.base : {}) as Record<string, unknown>;
    const headSha = typeof head.sha === 'string' && head.sha ? head.sha : '0'.repeat(40);
    const merged = Boolean(pr.merged || pr.merged_at);
    const rawState = String(pr.state || 'open').toLowerCase();
    const state: PullRequestSnapshot['state'] = merged ? 'merged' : (rawState === 'closed' ? 'closed' : 'open');

    const checks: PullRequestCheck[] = [];
    try {
        const checksUrl = `${apiBase}/repos/${target.repository}/commits/${headSha}/check-runs?per_page=50`;
        const checksDispatcher = getProxyDispatcherForUrl(checksUrl, 'inherit', { subsystem: 'git' });
        const checksRes = await proxyFetch(
            checksUrl,
            { headers, signal: AbortSignal.timeout(12_000), ...(checksDispatcher ? { dispatcher: checksDispatcher } : {}) },
        );
        if (checksRes.ok) {
            const payload = await checksRes.json() as { check_runs?: Array<Record<string, unknown>> };
            for (const run of payload.check_runs ?? []) {
                checks.push({
                    name: String(run.name ?? 'check').slice(0, 200),
                    status: normalizeCheckStatus(String(run.status ?? ''), typeof run.conclusion === 'string' ? run.conclusion : null),
                    required: false,
                    url: typeof run.html_url === 'string' ? run.html_url : null,
                });
            }
        }
    } catch {
        // Optional check-runs fetch failure does not fail the PR snapshot.
    }

    const comments: PullRequestComment[] = [];
    try {
        const commentsUrl = `${apiBase}/repos/${target.repository}/issues/${target.number}/comments?per_page=20`;
        const commentsDispatcher = getProxyDispatcherForUrl(commentsUrl, 'inherit', { subsystem: 'git' });
        const commentsRes = await proxyFetch(
            commentsUrl,
            { headers, signal: AbortSignal.timeout(12_000), ...(commentsDispatcher ? { dispatcher: commentsDispatcher } : {}) },
        );
        if (commentsRes.ok) {
            const items = await commentsRes.json() as Array<Record<string, unknown>>;
            for (const c of Array.isArray(items) ? items.slice(-20) : []) {
                const user = c.user && typeof c.user === 'object' ? c.user as Record<string, unknown> : null;
                comments.push({
                    id: String(c.id ?? ''),
                    body: String(c.body ?? '').slice(0, 4000),
                    createdAt: String(c.created_at ?? new Date().toISOString()),
                    editedAt: typeof c.updated_at === 'string' && c.updated_at !== c.created_at ? c.updated_at : null,
                    author: user && typeof user.login === 'string' ? { login: user.login } : null,
                    path: null,
                    url: typeof c.html_url === 'string' ? c.html_url : null,
                    reviewState: null,
                });
            }
        }
    } catch {
        // Optional comments fetch failure does not fail the PR snapshot.
    }

    const user = pr.user && typeof pr.user === 'object' ? pr.user as Record<string, unknown> : null;
    const mergeableState = pr.mergeable === true ? 'clean' : pr.mergeable === false ? 'conflicting' : 'unknown';

    return {
        title: String(pr.title ?? `#${target.number}`).slice(0, 500),
        state,
        isDraft: Boolean(pr.draft),
        headBranch: String(head.ref ?? 'head').slice(0, 256),
        baseBranch: String(base.ref ?? 'main').slice(0, 256),
        headSha,
        mergeability: mergeableState,
        reviewDecision: typeof pr.review_decision === 'string' ? pr.review_decision : null,
        checks,
        comments,
        commentCount: typeof pr.comments === 'number' ? pr.comments : comments.length,
        author: user && typeof user.login === 'string' ? { login: user.login } : null,
        syncedAt: new Date().toISOString(),
    };
}

async function defaultFetchPr(target: PullRequestTarget, cwd?: string): Promise<PullRequestSnapshot> {
    if (process.env.XRATU_GITHUB_API_BASE) {
        return fetchViaRestApi(target);
    }
    try {
        const raw = await runGhJson([
            'pr', 'view', String(target.number), '--repo', target.repository,
            '--json', 'title,state,isDraft,headRefName,baseRefName,headRefOid,mergeable,reviewDecision,author,statusCheckRollup,comments',
        ], cwd) as Record<string, unknown>;
        const checks: PullRequestCheck[] = [];
        for (const item of Array.isArray(raw.statusCheckRollup) ? raw.statusCheckRollup as Array<Record<string, unknown>> : []) {
            checks.push({
                name: String(item.name ?? item.context ?? 'check').slice(0, 200),
                status: normalizeCheckStatus(
                    typeof item.status === 'string' ? item.status : (typeof item.state === 'string' ? item.state : null),
                    typeof item.conclusion === 'string' ? item.conclusion : null,
                ),
                required: Boolean(item.isRequired),
                url: typeof item.detailsUrl === 'string' ? item.detailsUrl : (typeof item.targetUrl === 'string' ? item.targetUrl : null),
            });
        }
        const comments: PullRequestComment[] = [];
        for (const item of Array.isArray(raw.comments) ? (raw.comments as Array<Record<string, unknown>>).slice(-20) : []) {
            const author = item.author && typeof item.author === 'object' ? item.author as Record<string, unknown> : null;
            comments.push({
                id: String(item.id ?? `${comments.length}`),
                body: String(item.body ?? '').slice(0, 4000),
                createdAt: String(item.createdAt ?? new Date().toISOString()),
                editedAt: null,
                author: author && typeof author.login === 'string' ? { login: author.login } : null,
                path: null,
                url: typeof item.url === 'string' ? item.url : null,
                reviewState: null,
            });
        }
        const stateRaw = String(raw.state ?? 'OPEN').toUpperCase();
        const author = raw.author && typeof raw.author === 'object' ? raw.author as Record<string, unknown> : null;
        return {
            title: String(raw.title ?? `#${target.number}`).slice(0, 500),
            state: stateRaw === 'MERGED' ? 'merged' : stateRaw === 'CLOSED' ? 'closed' : 'open',
            isDraft: Boolean(raw.isDraft),
            headBranch: String(raw.headRefName ?? 'head').slice(0, 256),
            baseBranch: String(raw.baseRefName ?? 'main').slice(0, 256),
            headSha: String(raw.headRefOid ?? '0'.repeat(40)).slice(0, 64),
            mergeability: raw.mergeable === 'MERGEABLE' ? 'clean' : raw.mergeable === 'CONFLICTING' ? 'conflicting' : 'unknown',
            reviewDecision: typeof raw.reviewDecision === 'string' ? raw.reviewDecision : null,
            checks,
            comments,
            commentCount: comments.length,
            author: author && typeof author.login === 'string' ? { login: author.login } : null,
            syncedAt: new Date().toISOString(),
        };
    } catch {
        return fetchViaRestApi(target);
    }
}

export class PullRequestManager {
    private readonly watchedKeys = new Map<string, { projectId: string; sessionId: string; cwd?: string }>();
    private watchTimer?: ReturnType<typeof setInterval>;

    constructor(
        private readonly dataDir: string,
        private readonly emit: (event: ServiceEventPayload) => void,
        private readonly fetcher: PrFetcher = defaultFetchPr,
    ) {}

    private filePath(projectId: string, sessionId: string): string {
        return path.join(this.dataDir, 'projects', projectId, 'pull-requests', `${sessionId}.json`);
    }

    private async loadLinks(projectId: string, sessionId: string): Promise<DesktopPrLinkView[]> {
        try {
            const raw = JSON.parse(await readFile(this.filePath(projectId, sessionId), 'utf8')) as Partial<StoredPrFile>;
            if (raw && raw.version === 1 && Array.isArray(raw.links)) return raw.links;
        } catch {
            // No stored PR links yet.
        }
        return [];
    }

    private async saveLinks(projectId: string, sessionId: string, links: DesktopPrLinkView[]): Promise<void> {
        const file = this.filePath(projectId, sessionId);
        await mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
        await writeFile(tmp, JSON.stringify({ version: 1, links }, null, 2), 'utf8');
        await renameWithRetry(tmp, file);
    }

    private makeView(links: DesktopPrLinkView[]): DesktopPrView {
        return { links, offline: isOfflineMode() };
    }

    private ensureWatchTimer(): void {
        if (this.watchedKeys.size === 0) {
            if (this.watchTimer) {
                clearInterval(this.watchTimer);
                this.watchTimer = undefined;
            }
            return;
        }
        if (this.watchTimer) return;
        this.watchTimer = setInterval(() => {
            if (isOfflineMode()) return;
            for (const entry of this.watchedKeys.values()) {
                void this.refresh(entry.projectId, entry.sessionId, undefined, entry.cwd).catch(() => undefined);
            }
        }, 60_000);
        this.watchTimer.unref?.();
    }

    async list(projectId: string, sessionId: string): Promise<DesktopPrView> {
        const links = await this.loadLinks(projectId, sessionId);
        return this.makeView(links);
    }

    async link(
        projectId: string,
        sessionId: string,
        rawUrl: string,
        opts?: { source?: 'user' | 'agent'; watch?: boolean; cwd?: string },
    ): Promise<DesktopPrView> {
        const target = pullRequestTarget(rawUrl);
        const links = await this.loadLinks(projectId, sessionId);
        let entry = links.find((l) => l.url === target.url);
        if (!entry) {
            entry = {
                ...target,
                linkedAt: new Date().toISOString(),
                source: opts?.source ?? 'user',
                watch: Boolean(opts?.watch),
                snapshot: null,
            };
            links.unshift(entry);
        } else if (opts?.watch !== undefined) {
            entry.watch = opts.watch;
        }

        if (!isOfflineMode()) {
            try {
                entry.snapshot = await this.fetcher(target, opts?.cwd);
                delete entry.error;
            } catch (err) {
                entry.error = (err instanceof Error ? err.message : String(err)).slice(0, 400);
            }
        }
        if (entry.watch) {
            this.watchedKeys.set(`${projectId}:${sessionId}`, { projectId, sessionId, cwd: opts?.cwd });
            this.ensureWatchTimer();
        }
        await this.saveLinks(projectId, sessionId, links.slice(0, 50));
        const view = this.makeView(links.slice(0, 50));
        this.emit({ type: 'pullRequestsChanged', projectId, sessionId, view });
        return view;
    }

    async unlink(projectId: string, sessionId: string, rawUrl: string): Promise<DesktopPrView> {
        const target = pullRequestTarget(rawUrl);
        const links = (await this.loadLinks(projectId, sessionId)).filter((l) => l.url !== target.url);
        if (!links.some((l) => l.watch)) {
            this.watchedKeys.delete(`${projectId}:${sessionId}`);
            this.ensureWatchTimer();
        }
        await this.saveLinks(projectId, sessionId, links);
        const view = this.makeView(links);
        this.emit({ type: 'pullRequestsChanged', projectId, sessionId, view });
        return view;
    }

    async setWatch(
        projectId: string,
        sessionId: string,
        rawUrl: string,
        watch: boolean,
        cwd?: string,
    ): Promise<DesktopPrView> {
        const target = pullRequestTarget(rawUrl);
        const links = await this.loadLinks(projectId, sessionId);
        const entry = links.find((l) => l.url === target.url);
        if (entry) {
            entry.watch = watch;
        }
        if (links.some((l) => l.watch)) {
            this.watchedKeys.set(`${projectId}:${sessionId}`, { projectId, sessionId, cwd });
        } else {
            this.watchedKeys.delete(`${projectId}:${sessionId}`);
        }
        this.ensureWatchTimer();
        await this.saveLinks(projectId, sessionId, links);
        const view = this.makeView(links);
        this.emit({ type: 'pullRequestsChanged', projectId, sessionId, view });
        return view;
    }

    async refresh(projectId: string, sessionId: string, rawUrl?: string, cwd?: string): Promise<DesktopPrView> {
        const links = await this.loadLinks(projectId, sessionId);
        if (isOfflineMode()) return this.makeView(links);
        const targetUrl = rawUrl ? pullRequestTarget(rawUrl).url : undefined;
        let updated = false;
        for (const entry of links) {
            if (targetUrl && entry.url !== targetUrl) continue;
            if (!targetUrl && !entry.watch && links.length > 5) continue;
            try {
                const nextSnap = await this.fetcher(entry, cwd);
                summarizePullRequestChange(entry.snapshot, nextSnap);
                entry.snapshot = nextSnap;
                delete entry.error;
                if (nextSnap.state !== 'open') entry.watch = false;
                updated = true;
            } catch (err) {
                entry.error = (err instanceof Error ? err.message : String(err)).slice(0, 400);
                updated = true;
            }
        }
        if (updated) {
            if (!links.some((l) => l.watch)) {
                this.watchedKeys.delete(`${projectId}:${sessionId}`);
                this.ensureWatchTimer();
            }
            await this.saveLinks(projectId, sessionId, links);
        }
        const view = this.makeView(links);
        this.emit({ type: 'pullRequestsChanged', projectId, sessionId, view });
        return view;
    }

    shutdown(): void {
        if (this.watchTimer) {
            clearInterval(this.watchTimer);
            this.watchTimer = undefined;
        }
        this.watchedKeys.clear();
    }
}
