/**
 * Pure Git status, branch, worktree and diff-numstat parsers for Xratu Desktop.
 *
 * Ported from ~/Projects/xratu/src/tooling/gitStatus.ts (@3c14c42) and extended
 * with worktree porcelain parsing and per-file diff statistics for desktop
 * Git & Worktree workflows. Pure and dependency-free.
 */

export interface GitStatusSummary {
    /** False when the workspace is not a git repository (or git is missing). */
    isRepo: boolean;
    branch: string | null;
    /** True for a detached HEAD (`## HEAD (no branch)`). */
    detached: boolean;
    upstream: string | null;
    ahead: number;
    behind: number;
    /** Changes staged in the index (X column). */
    staged: number;
    /** Tracked files changed in the working tree (Y column). */
    modified: number;
    untracked: number;
    /** Unmerged paths. */
    conflicted: number;
}

export interface GitChangedFile {
    path: string;
    status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';
    staged: boolean;
    unstaged: boolean;
    added: number;
    removed: number;
    binary: boolean;
}

export interface WorktreeEntry {
    path: string;
    head: string | null;
    branch: string | null;
    detached: boolean;
    bare: boolean;
    locked: boolean;
    prunable: boolean;
}

/** Not-a-repo / git-unavailable state. */
export function emptyGitStatus(): GitStatusSummary {
    return {
        isRepo: false,
        branch: null,
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        staged: 0,
        modified: 0,
        untracked: 0,
        conflicted: 0,
    };
}

const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

/**
 * Parse `git status --porcelain=v1 --branch` output.
 */
export function parseGitStatus(stdout: string): GitStatusSummary {
    const out: GitStatusSummary = { ...emptyGitStatus(), isRepo: true };
    for (const rawLine of stdout.split(/\r?\n/)) {
        if (!rawLine) continue;
        if (rawLine.startsWith('## ')) {
            parseBranchLine(rawLine.slice(3), out);
            continue;
        }
        if (rawLine.length < 3) continue;
        const code = rawLine.slice(0, 2);
        if (code === '??') {
            out.untracked += 1;
            continue;
        }
        if (CONFLICT_CODES.has(code)) {
            out.conflicted += 1;
            continue;
        }
        if (code === '!!') continue;
        if (!/^[ MADRCU?!]{2}$/.test(code)) continue;
        if (code[0] !== ' ' && code[0] !== '?' && code[0] !== '!') out.staged += 1;
        if (code[1] !== ' ' && code[1] !== '?' && code[1] !== '!') out.modified += 1;
    }
    return out;
}

/**
 * Parse per-file porcelain entries from `git status --porcelain=v1 --branch -uall`.
 */
export function parseGitPorcelainFiles(stdout: string): GitChangedFile[] {
    const files: GitChangedFile[] = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith('## ') || rawLine.length < 4) continue;
        const code = rawLine.slice(0, 2);
        let rawPath = rawLine.slice(3).trim();
        if (!rawPath) continue;
        // Rename format: `old -> new`
        const arrow = rawPath.indexOf(' -> ');
        if (arrow >= 0 && (code[0] === 'R' || code[1] === 'R' || code[0] === 'C')) {
            rawPath = rawPath.slice(arrow + 4).trim();
        }
        // Strip git C-quoting when present.
        if (rawPath.startsWith('"') && rawPath.endsWith('"') && rawPath.length >= 2) {
            rawPath = rawPath.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        }
        if (!isSafeRelativeGitPath(rawPath)) continue;

        if (code === '??') {
            files.push({
                path: rawPath,
                status: 'untracked',
                staged: false,
                unstaged: true,
                added: 0,
                removed: 0,
                binary: false,
            });
            continue;
        }
        if (CONFLICT_CODES.has(code)) {
            files.push({
                path: rawPath,
                status: 'conflicted',
                staged: false,
                unstaged: true,
                added: 0,
                removed: 0,
                binary: false,
            });
            continue;
        }
        if (code === '!!') continue;
        if (!/^[ MADRCU?!]{2}$/.test(code)) continue;
        const staged = code[0] !== ' ' && code[0] !== '?' && code[0] !== '!';
        const unstaged = code[1] !== ' ' && code[1] !== '?' && code[1] !== '!';
        if (!staged && !unstaged) continue;
        let status: GitChangedFile['status'] = 'modified';
        if (code[0] === 'A') status = 'added';
        else if (code[0] === 'D' || code[1] === 'D') status = 'deleted';
        else if (code[0] === 'R' || code[1] === 'R') status = 'renamed';

        files.push({
            path: rawPath,
            status,
            staged,
            unstaged,
            added: 0,
            removed: 0,
            binary: false,
        });
    }
    return files;
}

/**
 * Parse `git diff --numstat` output into a map keyed by normalized relative path.
 */
export function parseGitNumstat(stdout: string): Map<string, { added: number; removed: number; binary: boolean }> {
    const map = new Map<string, { added: number; removed: number; binary: boolean }>();
    for (const raw of stdout.split(/\r?\n/)) {
        if (!raw) continue;
        const parts = raw.split('\t');
        if (parts.length < 3) continue;
        const [a, r, ...rest] = parts;
        let filePath = rest.join('\t').trim();
        // Handle rename shorthand like `dir/{old => new}.ts` or `old => new`
        if (filePath.includes(' => ')) {
            filePath = filePath.replace(/\{[^}]* => ([^}]*)\}/g, '$1');
            const arrow = filePath.indexOf(' => ');
            if (arrow >= 0) filePath = filePath.slice(arrow + 4).trim();
        }
        if (!filePath) continue;
        const binary = a === '-' || r === '-';
        const added = binary ? 0 : Math.max(0, Number.parseInt(a, 10) || 0);
        const removed = binary ? 0 : Math.max(0, Number.parseInt(r, 10) || 0);
        const prev = map.get(filePath);
        if (prev) {
            prev.added += added;
            prev.removed += removed;
            prev.binary = prev.binary || binary;
        } else {
            map.set(filePath, { added, removed, binary });
        }
    }
    return map;
}

/**
 * Parse `git for-each-ref --format=%(refname:short) refs/heads`.
 */
export function parseBranchList(stdout: string): string[] {
    const seen = new Set<string>();
    for (const raw of stdout.split(/\r?\n/)) {
        const name = raw.trim();
        if (!name || !isSafeBranchName(name)) continue;
        seen.add(name);
    }
    return [...seen].sort((a, b) => a.localeCompare(b));
}

/**
 * Parse `git worktree list --porcelain` output.
 */
export function parseWorktreeList(stdout: string): WorktreeEntry[] {
    const entries: WorktreeEntry[] = [];
    let current: WorktreeEntry | null = null;
    const flush = () => {
        if (current && current.path) entries.push(current);
        current = null;
    };
    for (const raw of stdout.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) {
            flush();
            continue;
        }
        if (line.startsWith('worktree ')) {
            flush();
            current = {
                path: line.slice('worktree '.length).trim(),
                head: null,
                branch: null,
                detached: false,
                bare: false,
                locked: false,
                prunable: false,
            };
            continue;
        }
        if (!current) continue;
        if (line.startsWith('HEAD ')) {
            current.head = line.slice('HEAD '.length).trim() || null;
        } else if (line.startsWith('branch ')) {
            const ref = line.slice('branch '.length).trim();
            current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
        } else if (line === 'detached') {
            current.detached = true;
        } else if (line === 'bare') {
            current.bare = true;
        } else if (line === 'locked' || line.startsWith('locked ')) {
            current.locked = true;
        } else if (line === 'prunable' || line.startsWith('prunable ')) {
            current.prunable = true;
        }
    }
    flush();
    return entries;
}

/**
 * True when a branch name is safe to hand to git as a standalone argv entry.
 */
export function isSafeBranchName(name: unknown): boolean {
    const s = String(name ?? '');
    if (!s || s.length > 255) return false;
    if (s.startsWith('-')) return false;
    if (s.startsWith('/') || s.endsWith('/') || s.endsWith('.') || s.endsWith('.lock')) return false;
    if (s.includes('..') || s.includes('@{') || s.includes('//') || /[\\~^:?*[\]]/.test(s)) return false;
    if (/\s/.test(s)) return false;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(s)) return false;
    return true;
}

export function isSafeRelativeGitPath(value: string): boolean {
    if (!value || value.length > 4096 || value.includes('\0')) return false;
    if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) return false;
    const parts = value.split(/[\\/]/);
    return !parts.some((seg) => seg === '..' || seg === '');
}

/** Slugify arbitrary thread title or label into a clean worktree branch suffix. */
export function sanitizeWorktreeSlug(input: string, fallback = 'work'): string {
    const ascii = input
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 36);
    return ascii || fallback;
}

function parseBranchLine(text: string, out: GitStatusSummary): void {
    const bracket = text.match(/\s\[([^\]]*)\]\s*$/);
    if (bracket) {
        const ahead = bracket[1].match(/ahead (\d+)/);
        const behind = bracket[1].match(/behind (\d+)/);
        out.ahead = ahead ? Number(ahead[1]) : 0;
        out.behind = behind ? Number(behind[1]) : 0;
    }
    const head = (bracket ? text.slice(0, text.length - bracket[0].length) : text).trim();
    if (/^HEAD \(no branch\)$/i.test(head)) {
        out.detached = true;
        return;
    }
    const unborn = head.match(/^(?:No commits yet on|Initial commit on)\s+(.+)$/i);
    if (unborn) {
        out.branch = unborn[1].trim() || null;
        return;
    }
    const [local, upstream] = head.split('...');
    out.branch = (local ?? '').trim() || null;
    if (upstream && upstream.trim()) out.upstream = upstream.trim();
    if (!out.branch) out.detached = true;
}
