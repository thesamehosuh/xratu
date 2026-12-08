/**
 * Pull request URL validation, status normalization, and watch delta computation.
 *
 * Ported & adapted from ~/Projects/xratu/src/pullRequests/types.ts@3c14c42
 * and ~/Projects/xratu/src/pullRequests/github.ts@3c14c42 (pure, zero Electron/VS Code).
 */

export interface PullRequestTarget {
    host: 'github.com';
    repository: string;
    number: number;
    url: string;
}

export type PullRequestCheckStatus =
    | 'pending'
    | 'success'
    | 'failure'
    | 'cancelled'
    | 'action-required'
    | 'neutral'
    | 'skipped';

export interface PullRequestCheck {
    name: string;
    status: PullRequestCheckStatus;
    required: boolean;
    url: string | null;
}

export interface PullRequestComment {
    id: string;
    body: string;
    createdAt: string;
    editedAt: string | null;
    author: { login: string } | null;
    path: string | null;
    url: string | null;
    reviewState: string | null;
}

export interface PullRequestSnapshot {
    title: string;
    state: 'open' | 'closed' | 'merged';
    isDraft: boolean;
    headBranch: string;
    baseBranch: string;
    headSha: string;
    mergeability: 'clean' | 'conflicting' | 'unknown';
    reviewDecision: string | null;
    checks: PullRequestCheck[];
    comments: PullRequestComment[];
    commentCount?: number;
    author: { login: string } | null;
    syncedAt: string;
}

export class PullRequestError extends Error {
    constructor(readonly valueKey: string, readonly detail = '') {
        super(detail || valueKey);
    }
}

export function pullRequestTarget(value: unknown): PullRequestTarget {
    if (typeof value !== 'string' || value.length > 2048) {
        throw new PullRequestError('prInvalidUrl');
    }
    let url: URL;
    try {
        url = new URL(value.trim());
    } catch {
        throw new PullRequestError('prInvalidUrl');
    }
    const match = /^\/([A-Za-z0-9][A-Za-z0-9-]{0,99})\/([A-Za-z0-9_.-]{1,100})\/pull\/([1-9][0-9]{0,9})(?:\/.*)?$/.exec(url.pathname);
    if (
        url.protocol !== 'https:'
        || url.hostname.toLowerCase() !== 'github.com'
        || url.port
        || url.username
        || url.password
        || !match
        || ['.', '..'].includes(match[2])
    ) {
        throw new PullRequestError('prInvalidUrl');
    }
    const repository = `${match[1]}/${match[2]}`.toLowerCase();
    const number = Number(match[3]);
    return {
        host: 'github.com',
        repository,
        number,
        url: `https://github.com/${repository}/pull/${number}`,
    };
}

export function pullRequestKey(target: PullRequestTarget): string {
    return `${target.host}/${target.repository}#${target.number}`;
}

export function normalizeCheckStatus(status: string | null | undefined, conclusion?: string | null): PullRequestCheckStatus {
    const raw = (status && status.toUpperCase() !== 'COMPLETED' ? 'PENDING' : (conclusion ?? status ?? 'PENDING')).toUpperCase();
    const map: Record<string, PullRequestCheckStatus> = {
        PENDING: 'pending',
        QUEUED: 'pending',
        IN_PROGRESS: 'pending',
        EXPECTED: 'pending',
        SUCCESS: 'success',
        FAILURE: 'failure',
        ERROR: 'failure',
        TIMED_OUT: 'failure',
        STARTUP_FAILURE: 'failure',
        STALE: 'failure',
        CANCELLED: 'cancelled',
        ACTION_REQUIRED: 'action-required',
        NEUTRAL: 'neutral',
        SKIPPED: 'skipped',
    };
    return map[raw] ?? 'pending';
}

export interface PullRequestDiffSummary {
    changed: boolean;
    reason?: string;
}

export function summarizePullRequestChange(
    previous: PullRequestSnapshot | null,
    next: PullRequestSnapshot,
): PullRequestDiffSummary {
    if (!previous) return { changed: false };
    if (previous.state !== next.state) {
        return { changed: true, reason: `PR state changed to ${next.state}` };
    }
    const prevFailed = new Set(previous.checks.filter((c) => c.status === 'failure' || c.status === 'cancelled' || c.status === 'action-required').map((c) => c.name));
    const newlyFailed = next.checks.filter((c) => (c.status === 'failure' || c.status === 'cancelled' || c.status === 'action-required') && !prevFailed.has(c.name));
    if (newlyFailed.length > 0) {
        return { changed: true, reason: `CI check failed: ${newlyFailed[0].name}` };
    }
    if (previous.mergeability !== 'conflicting' && next.mergeability === 'conflicting') {
        return { changed: true, reason: 'Merge conflicts detected' };
    }
    if (next.comments.length > previous.comments.length) {
        return { changed: true, reason: `${next.comments.length - previous.comments.length} new PR comment(s)` };
    }
    return { changed: false };
}

export const PR_TOOL_DEFINITIONS = [
    {
        name: 'link_pull_request',
        description: 'Link a GitHub pull request URL (https://github.com/owner/repo/pull/N) to the active thread so checks and reviews appear in the Pull requests panel.',
        inputSchema: {
            type: 'object',
            properties: {
                url: { type: 'string', description: 'GitHub PR URL (https://github.com/owner/repo/pull/123)' },
                watch: { type: 'boolean', description: 'Optionally watch the PR for CI failures, conflicts, and new comments.' },
            },
            required: ['url'],
            additionalProperties: false,
        },
    },
    {
        name: 'list_pull_requests',
        description: 'List pull requests linked to the active thread along with their latest CI checks and review status.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
    },
];
