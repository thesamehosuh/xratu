import { readBoundedFile } from '../../packages/engine/src/tooling/boundedRead';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
    emptyGitStatus,
    isSafeBranchName,
    isSafeRelativeGitPath,
    parseBranchList,
    parseGitNumstat,
    parseGitPorcelainFiles,
    parseGitStatus,
    parseWorktreeList,
    sanitizeWorktreeSlug,
} from '../../packages/engine/src/tooling/gitStatus';
import { looksBinary, resolvedPath, sanitizePath } from '../../packages/engine/src/tooling/paths';
import { killTree } from '../../packages/engine/src/tooling/processTree';
import { terminalSpawn } from '../../packages/engine/src/tooling/shellPlatform';
import { buildProxyEnvForSubprocess } from './network-policy';
import { isPrivateWorkspacePath } from './project-edit';
import { projectScript } from '../shared/workbench-contracts';
import type {
    GitChangedFileDto,
    GitStatusSummaryDto,
    ProjectScript,
    SearchMatch,
    WorktreeInfo,
} from '../shared/workbench-contracts';

interface ExecResult {
    code: number;
    stdout: string;
    stderr: string;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'out', 'build', '.venv', 'venv', '__pycache__', 'target']);

/** Run explicit user git commands with argv arrays and without inherited GIT_DIR/GIT_WORK_TREE leaks. */
function runGit(cwd: string, args: string[], timeoutMs = 15_000, maxBuffer = 8 * 1024 * 1024, signal?: AbortSignal): Promise<ExecResult> {
    const env: NodeJS.ProcessEnv = {
        ...buildProxyEnvForSubprocess('inherit', process.env, { subsystem: 'git' }),
        GIT_TERMINAL_PROMPT: '0',
        GIT_LITERAL_PATHSPECS: '1',
    };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_INDEX_FILE;
    delete env.GIT_COMMON_DIR;
    delete env.GIT_OBJECT_DIRECTORY;
    delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    delete env.GIT_GLOB_PATHSPECS;
    delete env.GIT_NOGLOB_PATHSPECS;
    delete env.GIT_ICASE_PATHSPECS;
    return new Promise((resolve) => {
        execFile(
            'git',
            args,
            { cwd, env, signal, timeout: timeoutMs, maxBuffer, encoding: 'utf8', windowsHide: true },
            (error, stdout, stderr) => {
                const rawCode = error ? (error as NodeJS.ErrnoException).code : 0;
                const code = typeof rawCode === 'number' ? rawCode : error ? 1 : 0;
                resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
            },
        );
    });
}

export async function getGitStatus(
    cwd: string,
    projectRoot: string,
    worktreeBranch?: string,
    appData?: string,
): Promise<{
    summary: GitStatusSummaryDto;
    cwd: string;
    isWorktree: boolean;
    worktreeBranch?: string;
    files: GitChangedFileDto[];
    totalAdded: number;
    totalRemoved: number;
}> {
    const isWorktree = path.resolve(cwd) !== path.resolve(projectRoot);
    const statusRes = await runGit(cwd, ['--no-optional-locks', 'status', '--porcelain=v1', '--branch', '-uall']);
    if (statusRes.code !== 0) {
        return {
            summary: emptyGitStatus(),
            cwd,
            isWorktree,
            ...(worktreeBranch ? { worktreeBranch } : {}),
            files: [],
            totalAdded: 0,
            totalRemoved: 0,
        };
    }
    const summary = parseGitStatus(statusRes.stdout);
    const parsedFiles = parseGitPorcelainFiles(statusRes.stdout).slice(0, 500);
    const files = appData
        ? parsedFiles.filter((file) => {
            try {
                const abs = sanitizePath(file.path, cwd);
                return !isPrivateWorkspacePath(appData, cwd, abs);
            } catch {
                return false;
            }
        })
        : parsedFiles;

    // Enrich tracked files with unstaged + staged numstat counts without mutating .git/index.
    // Note: plumbing `diff-files` never refreshes/rewrites `.git/index`, whereas porcelain `diff` can.
    const [unstagedStat, stagedStat] = await Promise.all([
        runGit(cwd, ['diff-files', '--numstat']),
        runGit(cwd, ['--no-optional-locks', 'diff', '--cached', '--numstat']),
    ]);
    const unstagedMap = unstagedStat.code === 0 ? parseGitNumstat(unstagedStat.stdout) : new Map();
    const stagedMap = stagedStat.code === 0 ? parseGitNumstat(stagedStat.stdout) : new Map();

    let totalAdded = 0;
    let totalRemoved = 0;
    for (const file of files) {
        const u = unstagedMap.get(file.path);
        const s = stagedMap.get(file.path);
        if (u) {
            file.added += u.added;
            file.removed += u.removed;
            file.binary = file.binary || u.binary;
        }
        if (s) {
            file.added += s.added;
            file.removed += s.removed;
            file.binary = file.binary || s.binary;
        }
        if (file.status === 'untracked') {
            try {
                const abs = sanitizePath(file.path, cwd);
                const linfo = await lstat(abs);
                if (!linfo.isSymbolicLink() && linfo.isFile() && linfo.size <= 256 * 1024) {
                    const real = await realpath(abs);
                    if (!appData || !isPrivateWorkspacePath(appData, cwd, real)) {
                        const buf = await readFile(real);
                        if (looksBinary(buf)) {
                            file.binary = true;
                        } else {
                            const text = buf.toString('utf8').replace(/\r?\n$/, '');
                            file.added = text ? text.split(/\r?\n/).length : 0;
                        }
                    }
                }
            } catch {
                // Ignore transient untracked file errors.
            }
        }
        totalAdded += file.added;
        totalRemoved += file.removed;
    }

    return {
        summary,
        cwd,
        isWorktree,
        ...(worktreeBranch ? { worktreeBranch } : {}),
        files,
        totalAdded,
        totalRemoved,
    };
}

export async function getGitBranches(cwd: string): Promise<{ branches: string[]; current: string | null }> {
    const [listRes, headRes] = await Promise.all([
        runGit(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
        runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    ]);
    if (listRes.code !== 0) return { branches: [], current: null };
    const branches = parseBranchList(listRes.stdout).slice(0, 500);
    const current = headRes.code === 0 ? (headRes.stdout.trim() || null) : null;
    return { branches, current };
}

export async function checkoutGitBranch(
    cwd: string,
    branch: string,
): Promise<{ ok: boolean; message?: string; summary?: GitStatusSummaryDto }> {
    if (!isSafeBranchName(branch)) return { ok: false, message: 'Invalid branch name.' };
    const { branches } = await getGitBranches(cwd);
    if (!branches.includes(branch)) return { ok: false, message: `Branch not found: ${branch}` };
    const res = await runGit(cwd, ['checkout', branch]);
    const st = await runGit(cwd, ['status', '--porcelain=v1', '--branch']);
    const summary = st.code === 0 ? parseGitStatus(st.stdout) : undefined;
    if (res.code !== 0) {
        return { ok: false, message: (res.stderr || res.stdout).trim().slice(0, 500) || 'Checkout failed.', summary };
    }
    return { ok: true, summary };
}

export async function getGitFileDiff(
    cwd: string,
    filePath: string,
    staged = false,
    appData?: string,
): Promise<{ filePath: string; lines: string[]; added: number; removed: number; binary: boolean; truncated: boolean }> {
    if (!isSafeRelativeGitPath(filePath)) {
        return { filePath, lines: [], added: 0, removed: 0, binary: false, truncated: false };
    }
    let resolvedTarget: string;
    try {
        resolvedTarget = sanitizePath(filePath, cwd);
    } catch {
        return { filePath, lines: [], added: 0, removed: 0, binary: false, truncated: false };
    }
    if (appData && isPrivateWorkspacePath(appData, cwd, resolvedTarget)) {
        return { filePath, lines: [], added: 0, removed: 0, binary: false, truncated: false };
    }
    const args = staged
        ? ['--literal-pathspecs', '--no-optional-locks', 'diff', '--cached', '--no-color', '-U3', '--', filePath]
        : ['--literal-pathspecs', '--no-optional-locks', 'diff', '--no-color', '-U3', 'HEAD', '--', filePath];
    let res = await runGit(cwd, args);
    // Unborn HEAD (first commit not yet made) falls back to plain `git diff`.
    if (res.code !== 0 && !staged) {
        res = await runGit(cwd, ['--literal-pathspecs', '--no-optional-locks', 'diff', '--no-color', '-U3', '--', filePath]);
    }
    const stdout = res.stdout;

    // Untracked file: synthesize unified diff preview.
    if (!stdout.trim()) {
        try {
            const linfo = await lstat(resolvedTarget);
            if (!linfo.isSymbolicLink() && linfo.isFile()) {
                const real = await realpath(resolvedTarget);
                const realRoot = resolvedPath(cwd);
                const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
                const cmpReal = process.platform === 'win32' ? real.toLowerCase() : real;
                const cmpPrefix = process.platform === 'win32' ? rootPrefix.toLowerCase() : rootPrefix;
                if (!cmpReal.startsWith(cmpPrefix)) {
                    return { filePath, lines: [], added: 0, removed: 0, binary: false, truncated: false };
                }
                if (appData && isPrivateWorkspacePath(appData, cwd, real)) {
                    return { filePath, lines: [], added: 0, removed: 0, binary: false, truncated: false };
                }
                const maxRead = 256 * 1024;
                if (linfo.size > maxRead) {
                    return { filePath, lines: [], added: 0, removed: 0, binary: false, truncated: true };
                }
                const buf = await readFile(real);
                if (looksBinary(buf)) {
                    return { filePath, lines: [], added: 0, removed: 0, binary: true, truncated: false };
                }
                const rawLines = buf.toString('utf8').replace(/\r\n/g, '\n').split('\n');
                const truncated = rawLines.length > 1000;
                const slice = rawLines.slice(0, 1000);
                const diffLines = [
                    `@@ -0,0 +1,${slice.length} @@`,
                    ...slice.map((line) => `+${line.slice(0, 4000)}`),
                ];
                return {
                    filePath,
                    lines: diffLines,
                    added: rawLines.length,
                    removed: 0,
                    binary: false,
                    truncated,
                };
            }
        } catch {
            // File may be deleted or unreadable.
        }
    }

    if (/Binary files .* differ/m.test(stdout)) {
        return { filePath, lines: [], added: 0, removed: 0, binary: true, truncated: false };
    }

    const rawLines = stdout.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    const lines: string[] = [];
    let added = 0;
    let removed = 0;
    let inHunk = false;
    let truncated = false;
    for (const line of rawLines) {
        if (line.startsWith('@@')) {
            inHunk = true;
            if (lines.length < 1100) lines.push(line.slice(0, 4000));
            else truncated = true;
            continue;
        }
        if (!inHunk) continue;
        if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
        else if (line.startsWith('-') && !line.startsWith('---')) removed += 1;
        if (lines.length < 1100) lines.push(line.slice(0, 4000));
        else truncated = true;
    }

    return { filePath, lines, added, removed, binary: false, truncated };
}

export async function stageGitFiles(
    cwd: string,
    filePath?: string,
    unstage = false,
): Promise<{ ok: boolean; message?: string; summary?: GitStatusSummaryDto }> {
    if (filePath && !isSafeRelativeGitPath(filePath)) {
        return { ok: false, message: 'Invalid file path.' };
    }
    let res: ExecResult;
    if (unstage) {
        res = filePath
            ? await runGit(cwd, ['--literal-pathspecs', 'reset', 'HEAD', '--', filePath])
            : await runGit(cwd, ['reset', 'HEAD']);
    } else {
        res = filePath
            ? await runGit(cwd, ['--literal-pathspecs', 'add', '--', filePath])
            : await runGit(cwd, ['add', '-A']);
    }
    const st = await runGit(cwd, ['status', '--porcelain=v1', '--branch']);
    const summary = st.code === 0 ? parseGitStatus(st.stdout) : undefined;
    if (res.code !== 0) {
        return { ok: false, message: (res.stderr || res.stdout).trim().slice(0, 500) || 'Stage failed.', summary };
    }
    return { ok: true, summary };
}

export async function commitGitChanges(
    cwd: string,
    message: string,
    stageAll = true,
): Promise<{ ok: boolean; sha?: string; message?: string; summary?: GitStatusSummaryDto }> {
    const trimmed = message.trim();
    if (!trimmed) return { ok: false, message: 'Commit message is required.' };
    if (stageAll) {
        const addRes = await runGit(cwd, ['add', '-A']);
        if (addRes.code !== 0) {
            return { ok: false, message: (addRes.stderr || addRes.stdout).trim().slice(0, 500) || 'git add failed.' };
        }
    }
    const res = await runGit(cwd, ['commit', '-m', trimmed]);
    const st = await runGit(cwd, ['status', '--porcelain=v1', '--branch']);
    const summary = st.code === 0 ? parseGitStatus(st.stdout) : undefined;
    if (res.code !== 0) {
        return { ok: false, message: (res.stderr || res.stdout).trim().slice(0, 500) || 'git commit failed.', summary };
    }
    const head = await runGit(cwd, ['rev-parse', '--short', 'HEAD']);
    return {
        ok: true,
        sha: head.code === 0 ? head.stdout.trim() : undefined,
        summary,
    };
}

export async function listGitWorktrees(projectRoot: string, limit = 64): Promise<WorktreeInfo[]> {
    const res = await runGit(projectRoot, ['worktree', 'list', '--porcelain']);
    if (res.code !== 0) return [];
    const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
    const entries = parseWorktreeList(res.stdout).slice(0, limit);
    const out: WorktreeInfo[] = [];
    for (const entry of entries) {
        const resolved = await realpath(entry.path).catch(() => path.resolve(entry.path));
        out.push({
            ...entry,
            path: resolved,
            isPrimary: resolved === canonicalRoot,
        });
    }
    return out;
}

async function runWorktreeSetupScript(cwd: string, command: string, signal?: AbortSignal): Promise<{ output: string; ok: boolean }> {
    const spec = terminalSpawn(process.platform, command);
    return new Promise((resolve) => {
        const child = spawn(spec.file, spec.args, {
            cwd,
            detached: process.platform !== 'win32',
            windowsHide: true,
            windowsVerbatimArguments: spec.windowsVerbatimArguments,
        });
        const abort = () => { void killTree(child.pid); };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        let output = '';
        const append = (chunk: Buffer) => {
            if (output.length < 16_000) output += chunk.toString('utf8');
        };
        child.stdout?.on('data', append);
        child.stderr?.on('data', append);
        const timer = setTimeout(() => {
            void killTree(child.pid);
            resolve({ output: `${output}\n[setup script timed out after 30s]`.trim(), ok: false });
        }, 30_000);
        child.on('close', (code) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            resolve({ output: code === 0 ? output.trim() : `${output}\n[exit ${code ?? 1}]`.trim(), ok: code === 0 && !signal?.aborted });
        });
        child.on('error', (err) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            resolve({ output: `Setup script failed: ${err.message}`, ok: false });
        });
    });
}

export async function createGitWorktree(
    userDataDir: string,
    projectRoot: string,
    options: {
        branch?: string;
        branchPrefix?: string;
        baseRef?: string;
        slugHint?: string;
        setupScripts?: ProjectScript[];
        signal?: AbortSignal;
    },
): Promise<{ ok: true; worktreePath: string; branch: string; setupOutput?: string; setupFailed?: boolean } | { ok: false; error: string }> {
    options.signal?.throwIfAborted();
    const probe = await runGit(projectRoot, ['rev-parse', '--is-inside-work-tree'], 15_000, undefined, options.signal);
    if (probe.code !== 0) return { ok: false, error: 'Project is not a Git repository.' };

    const slugBase = sanitizeWorktreeSlug(options.slugHint || 'thread');
    const suffix = createHash('sha1').update(`${Date.now()}-${Math.random()}`).digest('hex').slice(0, 6);
    const prefix = (options.branchPrefix?.trim().replace(/[^a-zA-Z0-9._-]/g, '') || 'xratu').slice(0, 40);
    const branch = options.branch?.trim() || `${prefix}/${slugBase}-${suffix}`;
    if (!isSafeBranchName(branch)) return { ok: false, error: 'Invalid worktree branch name.' };

    const baseRef = options.baseRef?.trim();
    if (baseRef && !isSafeBranchName(baseRef)) return { ok: false, error: 'Invalid base ref.' };

    const projectHash = createHash('sha1').update(path.resolve(projectRoot)).digest('hex').slice(0, 12);
    const dirSlug = sanitizeWorktreeSlug(branch.replace(/\//g, '-'), 'work');
    const worktreesBase = path.join(userDataDir, 'worktrees', projectHash);
    await mkdir(worktreesBase, { recursive: true, mode: 0o700 });
    const targetPath = path.join(worktreesBase, `${dirSlug}-${suffix}`);

    // Check if branch already exists; if so attach it, otherwise create with -b.
    const existing = await runGit(projectRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    const args = existing.code === 0
        ? ['worktree', 'add', targetPath, branch]
        : baseRef
            ? ['worktree', 'add', '-b', branch, targetPath, baseRef]
            : ['worktree', 'add', '-b', branch, targetPath];

    const addRes = await runGit(projectRoot, args, 30_000, undefined, options.signal);
    if (addRes.code !== 0) {
        return { ok: false, error: (addRes.stderr || addRes.stdout).trim().slice(0, 500) || 'Failed to create worktree.' };
    }

    const canonicalWorktree = await realpath(targetPath).catch(() => targetPath);
    return setupGitWorktree(canonicalWorktree, branch, options);
}

export async function retryGitWorktreeSetup(
    projectRoot: string, retained: { worktreePath: string; branch: string },
    options: { setupScripts?: ProjectScript[]; signal?: AbortSignal },
): ReturnType<typeof createGitWorktree> {
    const worktrees = await listGitWorktrees(projectRoot, Infinity);
    const match = worktrees.find(entry => entry.path === retained.worktreePath && entry.branch === retained.branch
        && !entry.isPrimary && !entry.prunable && !entry.bare && !entry.detached);
    if (!match || await realpath(match.path).catch(() => undefined) !== match.path) {
        return { ok: false, error: 'The retained worktree is no longer available.' };
    }
    return setupGitWorktree(match.path, retained.branch, options);
}

async function setupGitWorktree(
    canonicalWorktree: string, branch: string, options: { setupScripts?: ProjectScript[]; signal?: AbortSignal },
): ReturnType<typeof createGitWorktree> {
    const setupOutputs: string[] = [];
    let setupFailed = !!options.signal?.aborted;
    for (const script of options.setupScripts ?? []) {
        if (!script.runOnWorktreeCreate) continue;
        if (options.signal?.aborted) { setupFailed = true; break; }
        const result = await runWorktreeSetupScript(canonicalWorktree, script.command, options.signal);
        if (result.output) setupOutputs.push(`$ ${script.command}\n${result.output}`);
        if (!result.ok) { setupFailed = true; break; }
    }

    return {
        ok: true,
        worktreePath: canonicalWorktree,
        branch,
        ...(setupFailed ? { setupFailed: true } : {}),
        ...(setupOutputs.length ? { setupOutput: setupOutputs.join('\n\n').slice(0, 32_000) } : {}),
    };
}

export async function removeGitWorktree(
    projectRoot: string,
    worktreePath: string,
    force = false,
): Promise<{ ok: boolean; error?: string; worktrees: WorktreeInfo[] }> {
    const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
    const canonicalTarget = await realpath(worktreePath).catch(() => path.resolve(worktreePath));
    if (canonicalTarget === canonicalRoot) {
        return { ok: false, error: 'Cannot remove the primary repository checkout.', worktrees: await listGitWorktrees(projectRoot) };
    }
    const existing = await listGitWorktrees(projectRoot);
    const match = existing.find((entry) => path.resolve(entry.path) === canonicalTarget || entry.path === worktreePath);
    if (!match) {
        return { ok: false, error: 'Worktree not found for this project.', worktrees: existing };
    }

    // Guard against losing uncommitted or untracked user work unless force is explicit.
    if (!force) {
        const st = await runGit(canonicalTarget, ['--no-optional-locks', 'status', '--porcelain=v1']);
        if (st.code === 0 && st.stdout.trim().length > 0) {
            return {
                ok: false,
                error: 'Worktree has uncommitted or untracked changes. Commit, clean, or force removal.',
                worktrees: existing,
            };
        }
    }

    const args = force
        ? ['worktree', 'remove', '--force', match.path]
        : ['worktree', 'remove', match.path];
    const res = await runGit(projectRoot, args, 20_000);
    const after = await listGitWorktrees(projectRoot);
    if (res.code !== 0) {
        return { ok: false, error: (res.stderr || res.stdout).trim().slice(0, 500) || 'Failed to remove worktree.', worktrees: after };
    }
    return { ok: true, worktrees: after };
}

export async function detectT3Scripts(cwd: string): Promise<ProjectScript[]> {
    const file = path.join(cwd, 't3.json');
    const bytes = await readBoundedFile(file, 1_000_000, true);
    if (bytes.length > 1_000_000) throw new Error('Invalid t3.json');
    const { scripts } = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(scripts) || scripts.length > 50) throw new Error('Invalid scripts');
    return scripts.map(({ name, command, icon }, index) => projectScript.parse({
        id: 't3-' + index, name, command, icon: icon ?? 'play',
        // Repository configuration cannot opt into automatic execution.
    }));
}

/** Auto-detect runnable npm/pnpm/yarn/bun scripts from package.json. */
export async function detectProjectScripts(cwd: string): Promise<ProjectScript[]> {
    const pkgPath = path.join(cwd, 'package.json');
    let raw: string;
    try {
        const bytes = await readBoundedFile(pkgPath, 2_000_000, true);
        if (bytes.length > 2_000_000) return [];
        raw = bytes.toString('utf8');
    } catch {
        return [];
    }
    let parsed: { scripts?: Record<string, unknown> };
    try {
        parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    } catch {
        return [];
    }
    if (!parsed.scripts || typeof parsed.scripts !== 'object') return [];

    // Detect package manager from lockfile presence.
    let runner = 'npm run';
    const hasFile = async (name: string) => {
        try { return (await stat(path.join(cwd, name))).isFile(); } catch { return false; }
    };
    if (await hasFile('pnpm-lock.yaml')) runner = 'pnpm';
    else if (await hasFile('yarn.lock')) runner = 'yarn';
    else if (await hasFile('bun.lockb') || await hasFile('bun.lock')) runner = 'bun run';

    const iconFor = (name: string): ProjectScript['icon'] => {
        const lower = name.toLowerCase();
        if (lower.includes('test') || lower.includes('spec')) return 'test';
        if (lower.includes('lint') || lower.includes('check') || lower.includes('fmt') || lower.includes('format')) return 'lint';
        if (lower.includes('build') || lower.includes('compile') || lower.includes('bundle')) return 'build';
        if (lower.includes('debug')) return 'debug';
        if (lower.includes('setup') || lower.includes('install') || lower.includes('prepare')) return 'configure';
        return 'play';
    };

    const priority = ['dev', 'start', 'test', 'lint', 'typecheck', 'build'];
    const entries = Object.entries(parsed.scripts)
        .filter(([k, v]) => /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,63}$/.test(k) && typeof v === 'string' && v.trim().length > 0)
        .sort(([a], [b]) => {
            const pa = priority.indexOf(a);
            const pb = priority.indexOf(b);
            if (pa >= 0 && pb >= 0) return pa - pb;
            if (pa >= 0) return -1;
            if (pb >= 0) return 1;
            return a.localeCompare(b);
        });

    return entries.map(([name]) => ({
        id: `pkg-${name}`,
        name,
        command: `${runner} ${name}`,
        icon: iconFor(name),
    }));
}

/** Fast workspace content search for Ctrl+Shift+F (ripgrep with pure-Node bounded fallback). */
export async function searchProjectContent(
    cwd: string,
    query: string,
    maxMatches = 120,
    appData?: string,
): Promise<{ query: string; matches: SearchMatch[]; truncated: boolean }> {
    const trimmed = query.trim();
    if (!trimmed) return { query: '', matches: [], truncated: false };
    if (appData && isPrivateWorkspacePath(appData, cwd, cwd)) {
        return { query: trimmed, matches: [], truncated: false };
    }

    const isPrivateCandidate = async (relFile: string): Promise<boolean> => {
        if (!appData) return false;
        const full = path.resolve(cwd, relFile);
        if (isPrivateWorkspacePath(appData, cwd, full)) return true;
        try {
            const real = await realpath(full);
            if (isPrivateWorkspacePath(appData, cwd, real)) return true;
        } catch {
            // Unreadable or gone; treat cautiously if path itself was already checked.
        }
        return false;
    };

    const rgExtraGlobs: string[] = [];
    if (appData) {
        try {
            const realCwd = await realpath(cwd);
            const realApp = await realpath(appData);
            const relApp = path.relative(realCwd, realApp).replace(/\\/g, '/');
            if (relApp && !relApp.startsWith('..') && !path.isAbsolute(relApp)) {
                rgExtraGlobs.push(`--glob=!${relApp}`, `--glob=!${relApp}/**`);
            }
        } catch {
            // Post-filter still enforces private path containment below.
        }
    }

    // Try ripgrep first for instant indexed search respecting .gitignore.
    const rgResult = await new Promise<ExecResult | null>((resolve) => {
        execFile(
            'rg',
            [
                '--fixed-strings',
                '--ignore-case',
                '--line-number',
                '--no-heading',
                '--color=never',
                '--max-count=10',
                '--max-filesize=256K',
                ...rgExtraGlobs,
                '--',
                trimmed,
                '.',
            ],
            { cwd, timeout: 6_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
            (error, stdout, stderr) => {
                if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
                    resolve(null);
                    return;
                }
                resolve({ code: error ? 1 : 0, stdout: stdout ?? '', stderr: stderr ?? '' });
            },
        );
    });

    if (rgResult !== null) {
        const matches: SearchMatch[] = [];
        let truncated = false;
        const privateCache = new Map<string, boolean>();
        for (const rawLine of rgResult.stdout.split(/\r?\n/)) {
            if (!rawLine) continue;
            const firstColon = rawLine.indexOf(':');
            if (firstColon <= 0) continue;
            const secondColon = rawLine.indexOf(':', firstColon + 1);
            if (secondColon <= firstColon) continue;
            const file = rawLine.slice(0, firstColon).replace(/^\.[\\/]/, '').replace(/\\/g, '/');
            const lineNum = Number.parseInt(rawLine.slice(firstColon + 1, secondColon), 10);
            const text = rawLine.slice(secondColon + 1).trim().slice(0, 400);
            if (!file || !Number.isFinite(lineNum) || lineNum < 1 || !isSafeRelativeGitPath(file)) continue;
            if (appData) {
                let blocked = privateCache.get(file);
                if (blocked === undefined) {
                    blocked = await isPrivateCandidate(file);
                    privateCache.set(file, blocked);
                }
                if (blocked) continue;
            }
            if (matches.length >= maxMatches) {
                truncated = true;
                break;
            }
            matches.push({ file, line: lineNum, text });
        }
        return { query: trimmed, matches, truncated };
    }

    // Pure-Node bounded fallback when ripgrep is not installed.
    const lowerNeedle = trimmed.toLowerCase();
    const matches: SearchMatch[] = [];
    let truncated = false;
    let scannedFiles = 0;

    async function walk(relDir: string, depth: number): Promise<void> {
        if (depth > 8 || truncated || scannedFiles > 800) return;
        const absDir = relDir ? path.join(cwd, relDir) : cwd;
        if (appData && isPrivateWorkspacePath(appData, cwd, absDir)) return;
        let entries;
        try {
            entries = await readdir(absDir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (truncated || scannedFiles > 800) break;
            const relEntry = relDir ? `${relDir}/${entry.name}` : entry.name;
            if (appData && isPrivateWorkspacePath(appData, cwd, path.join(cwd, relEntry))) continue;
            if (entry.name.startsWith('.') && entry.name !== '.env.example') {
                if (entry.isDirectory()) continue;
            }
            if (entry.isDirectory()) {
                if (SKIP_DIRS.has(entry.name)) continue;
                await walk(relEntry, depth + 1);
                continue;
            }
            if (!entry.isFile()) continue;
            if (!isSafeRelativeGitPath(relEntry)) continue;
            if (await isPrivateCandidate(relEntry)) continue;
            scannedFiles += 1;
            try {
                const full = path.join(cwd, relEntry);
                const info = await stat(full);
                if (info.size > 256 * 1024) continue;
                const buf = await readFile(full);
                if (looksBinary(buf)) continue;
                const lines = buf.toString('utf8').split(/\r?\n/);
                let perFile = 0;
                for (let i = 0; i < lines.length; i++) {
                    if (!lines[i].toLowerCase().includes(lowerNeedle)) continue;
                    matches.push({ file: relEntry, line: i + 1, text: lines[i].trim().slice(0, 400) });
                    perFile += 1;
                    if (matches.length >= maxMatches) {
                        truncated = true;
                        break;
                    }
                    if (perFile >= 10) break;
                }
            } catch {
                // Ignore unreadable files.
            }
        }
    }

    await walk('', 0);
    return { query: trimmed, matches, truncated };
}

/** Validate a Git clone URL: allow https://, ssh://, git@host:path, and loopback http:// only. */
export function isSafeGitCloneUrl(raw: string): boolean {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 2048 || trimmed.startsWith('-') || /[\s\0]/.test(trimmed)) return false;
    if (/^ext::/i.test(trimmed) || /^file:/i.test(trimmed)) return false;
    if (/^git@[A-Za-z0-9._-]+:[A-Za-z0-9._/-]+(?:\.git)?$/.test(trimmed)) return true;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'https:' || parsed.protocol === 'ssh:') {
            return Boolean(parsed.hostname);
        }
        if (parsed.protocol === 'http:') {
            return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
        }
        return false;
    } catch {
        return false;
    }
}

export async function initGitRepository(
    parentDir: string,
    name: string,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
    const cleanName = name.trim();
    if (!cleanName || cleanName === '.' || cleanName === '..' || /[\\/\0:]/.test(cleanName)) {
        return { ok: false, error: 'Invalid repository folder name.' };
    }
    const base = await realpath(parentDir).catch(() => path.resolve(parentDir));
    await mkdir(base, { recursive: true });
    const target = path.join(base, cleanName);
    try {
        await stat(target);
        return { ok: false, error: `Folder "${cleanName}" already exists.` };
    } catch {
        // Expected: folder does not exist yet.
    }
    await mkdir(target, { recursive: true });
    let initRes = await runGit(target, ['init', '-b', 'main']);
    if (initRes.code !== 0) {
        initRes = await runGit(target, ['init']);
    }
    if (initRes.code !== 0) {
        return { ok: false, error: (initRes.stderr || initRes.stdout).trim().slice(0, 400) || 'git init failed.' };
    }
    const canonical = await realpath(target).catch(() => target);
    return { ok: true, path: canonical };
}

export async function cloneGitRepository(
    url: string,
    parentDir: string,
    name?: string,
    offline = false,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
    const trimmedUrl = url.trim();
    if (!isSafeGitCloneUrl(trimmedUrl)) {
        return { ok: false, error: 'Enter a valid HTTPS or SSH Git repository URL.' };
    }
    const isLoopback = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(trimmedUrl);
    if (offline && !isLoopback) {
        return { ok: false, error: 'Offline mode blocks cloning remote repositories.' };
    }
    const derivedName = name?.trim()
        || trimmedUrl.replace(/\/+$/, '').split(/[/:]/).pop()?.replace(/\.git$/i, '')
        || 'repository';
    const cleanName = derivedName.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120) || 'repository';
    const base = await realpath(parentDir).catch(() => path.resolve(parentDir));
    await mkdir(base, { recursive: true });
    const target = path.join(base, cleanName);
    try {
        await stat(target);
        return { ok: false, error: `Destination folder "${cleanName}" already exists.` };
    } catch {
        // Good: destination does not exist.
    }
    const cloneRes = await runGit(base, ['clone', '--', trimmedUrl, target], 120_000);
    if (cloneRes.code !== 0) {
        return { ok: false, error: (cloneRes.stderr || cloneRes.stdout).trim().slice(0, 500) || 'git clone failed.' };
    }
    const canonical = await realpath(target).catch(() => target);
    return { ok: true, path: canonical };
}
