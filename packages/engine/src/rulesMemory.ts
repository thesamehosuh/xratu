/**
 * Hierarchical workspace instructions (AGENTS.md, CLAUDE.md, .xratu/rules/*.md,
 * .claude/rules/*.md with optional path-scoped globs) and global user instructions.
 * Pure Node implementation (no Electron or VS Code dependency).
 *
 * Inspired by and upgraded from ~/Projects/xratu/src/projectRules.ts@3c14c42.
 */

import * as fs from 'node:fs';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { readBoundedFile } from './tooling/boundedRead';

export const MAX_RULE_FILE_BYTES = 24_000;
export const MAX_TOTAL_RULES_CHARS = 48_000;
export const MAX_GLOBAL_INSTRUCTIONS_BYTES = 32_000;
export const MAX_MEMORY_BYTES = MAX_GLOBAL_INSTRUCTIONS_BYTES;
export const MAX_RULE_FILES = 32;

export interface MemoryState {
    projectMemory: string;
    repoMemory: string;
    globalMemory: string;
    projectMemoryPath: string;
    globalMemoryPath: string;
    repoMemoryPath?: string;
}

export type InstructionRuleSource =
    | 'agents-md'
    | 'claude-md'
    | 'xratu-rules-file'
    | 'xratu-rules-dir'
    | 'claude-rules-dir';

export interface DiscoveredInstructionRule {
    id: string;
    relativePath: string;
    source: InstructionRuleSource;
    description?: string;
    /** Path globs from YAML frontmatter (`globs` or `paths`). Empty = always apply. */
    globs: string[];
    content: string;
    chars: number;
    truncated?: boolean;
}

/** Match a repo-relative POSIX path against a simple glob pattern (`*`, `**`, `?`). */
export function matchRuleGlob(pattern: string, relativePath: string): boolean {
    const cleanPattern = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const cleanPath = relativePath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleanPattern || !cleanPath) return false;
    let re = '^';
    let i = 0;
    while (i < cleanPattern.length) {
        const ch = cleanPattern[i];
        if (ch === '*') {
            if (cleanPattern[i + 1] === '*') {
                if (cleanPattern[i + 2] === '/') {
                    re += '(?:.*/)?';
                    i += 3;
                } else {
                    re += '.*';
                    i += 2;
                }
            } else {
                re += '[^/]*';
                i += 1;
            }
        } else if (ch === '?') {
            re += '[^/]';
            i += 1;
        } else if (/[.+^${}()|[\]\\]/.test(ch)) {
            re += '\\' + ch;
            i += 1;
        } else {
            re += ch;
            i += 1;
        }
    }
    re += '$';
    try {
        return new RegExp(re, process.platform === 'win32' ? 'i' : '').test(cleanPath);
    } catch {
        return false;
    }
}

/** Parse optional `---` YAML frontmatter for `globs` / `paths` and `description`. */
export function parseRuleFrontmatter(raw: string): {
    globs: string[];
    description?: string;
    body: string;
} {
    const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    if ((lines[0] ?? '').trim() !== '---') {
        return { globs: [], body: text.trim() };
    }
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === '---') {
            end = i;
            break;
        }
    }
    if (end === -1) {
        return { globs: [], body: text.trim() };
    }

    const globs: string[] = [];
    let description: string | undefined;
    let activeListKey: 'globs' | null = null;

    const stripQuotes = (value: string): string => {
        const v = value.trim();
        if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
            return v.slice(1, -1).trim();
        }
        return v;
    };

    for (const line of lines.slice(1, end)) {
        const listItem = /^\s*-\s+(.+)$/.exec(line);
        if (listItem && activeListKey === 'globs') {
            const val = stripQuotes(listItem[1]);
            if (val) globs.push(val);
            continue;
        }
        activeListKey = null;
        const field = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
        if (!field) continue;
        const key = field[1].toLowerCase();
        const rawVal = field[2].trim();
        if (key === 'description') {
            const cleaned = stripQuotes(rawVal);
            if (cleaned) description = cleaned.slice(0, 240);
            continue;
        }
        if (key === 'globs' || key === 'paths' || key === 'applyto') {
            if (!rawVal) {
                activeListKey = 'globs';
                continue;
            }
            if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
                const inner = rawVal.slice(1, -1);
                for (const part of inner.split(',')) {
                    const cleaned = stripQuotes(part);
                    if (cleaned) globs.push(cleaned);
                }
            } else {
                for (const part of rawVal.split(',')) {
                    const cleaned = stripQuotes(part);
                    if (cleaned) globs.push(cleaned);
                }
            }
        }
    }

    return {
        globs: [...new Set(globs)].slice(0, 24),
        description,
        body: lines.slice(end + 1).join('\n').trim(),
    };
}

async function readContainedTextFile(
    workspaceReal: string,
    candidatePath: string,
    maxBytes: number,
): Promise<{ text: string; truncated: boolean } | null> {
    let realTarget: string;
    try {
        realTarget = await realpath(candidatePath);
    } catch {
        return null;
    }
    const rel = path.relative(workspaceReal, realTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    try {
        const raw = await readBoundedFile(realTarget, maxBytes);
        const truncated = raw.length > maxBytes;
        const text = raw.subarray(0, maxBytes).toString('utf8').replace(/^\uFEFF/, '');
        return { text, truncated };
    } catch {
        return null;
    }
}

async function readDirRuleFiles(
    workspaceReal: string,
    relDir: string,
    source: InstructionRuleSource,
    out: DiscoveredInstructionRule[],
): Promise<void> {
    const dirPath = path.join(workspaceReal, relDir);
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
        return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
        if (out.length >= MAX_RULE_FILES) break;
        if (entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.md')) continue;
        const full = path.join(dirPath, entry.name);
        const read = await readContainedTextFile(workspaceReal, full, MAX_RULE_FILE_BYTES);
        if (!read || !read.text.trim()) continue;
        const parsed = parseRuleFrontmatter(read.text);
        if (!parsed.body) continue;
        const relativePath = `${relDir.replace(/\\/g, '/')}/${entry.name}`;
        out.push({
            id: `${source}:${relativePath}`,
            relativePath,
            source,
            ...(parsed.description ? { description: parsed.description } : {}),
            globs: parsed.globs,
            content: parsed.body,
            chars: parsed.body.length,
            ...(read.truncated ? { truncated: true } : {}),
        });
    }
}

/** Discover repo-level instruction files (AGENTS.md, CLAUDE.md, .xratu/rules.md,
 *  .xratu/rules/*.md, .claude/rules/*.md). */
export async function discoverWorkspaceInstructions(workspaceRoot: string): Promise<DiscoveredInstructionRule[]> {
    let workspaceReal: string;
    try {
        workspaceReal = await realpath(workspaceRoot);
    } catch {
        return [];
    }
    const out: DiscoveredInstructionRule[] = [];
    const seenReal = new Set<string>();

    const rootCandidates: Array<{ rel: string; source: InstructionRuleSource }> = [
        { rel: 'AGENTS.md', source: 'agents-md' },
        { rel: 'agents.md', source: 'agents-md' },
        { rel: 'CLAUDE.md', source: 'claude-md' },
        { rel: '.xratu/rules.md', source: 'xratu-rules-file' },
    ];

    for (const candidate of rootCandidates) {
        if (out.length >= MAX_RULE_FILES) break;
        const full = path.join(workspaceReal, candidate.rel);
        let realTarget: string;
        try {
            realTarget = await realpath(full);
        } catch {
            continue;
        }
        // On case-insensitive filesystems (macOS/Windows), AGENTS.md and agents.md resolve to the same file.
        const key = process.platform === 'win32' || process.platform === 'darwin'
            ? realTarget.toLowerCase()
            : realTarget;
        if (seenReal.has(key)) continue;
        const read = await readContainedTextFile(workspaceReal, full, MAX_RULE_FILE_BYTES);
        if (!read || !read.text.trim()) continue;
        seenReal.add(key);
        const parsed = parseRuleFrontmatter(read.text);
        if (!parsed.body) continue;
        out.push({
            id: `${candidate.source}:${candidate.rel}`,
            relativePath: candidate.rel,
            source: candidate.source,
            ...(parsed.description ? { description: parsed.description } : {}),
            globs: parsed.globs,
            content: parsed.body,
            chars: parsed.body.length,
            ...(read.truncated ? { truncated: true } : {}),
        });
    }

    await readDirRuleFiles(workspaceReal, '.xratu/rules', 'xratu-rules-dir', out);
    await readDirRuleFiles(workspaceReal, '.claude/rules', 'claude-rules-dir', out);
    return out;
}

/** Format discovered workspace instructions for the system prompt.
 *  Always-on rules are included in full; path-scoped rules are included when
 *  `referencedFiles` matches a glob, or listed by description/glob as guidance. */
export function formatWorkspaceInstructionsPrompt(
    rules: readonly DiscoveredInstructionRule[],
    referencedFiles: readonly string[] = [],
): string {
    if (!rules.length) return '';
    const sections: string[] = [];
    let budget = MAX_TOTAL_RULES_CHARS;

    for (const rule of rules) {
        if (budget <= 128) break;
        const isScoped = rule.globs.length > 0;
        const matched = !isScoped || referencedFiles.some((file) => rule.globs.some((g) => matchRuleGlob(g, file)));
        const header = isScoped
            ? `## ${rule.relativePath} (applies to: ${rule.globs.join(', ')})`
            : `## ${rule.relativePath}`;
        if (matched) {
            const body = rule.content.length > budget
                ? rule.content.slice(0, budget) + '\n… (truncated)'
                : rule.content;
            const block = `${header}\n${body}`;
            sections.push(block);
            budget -= block.length;
        } else if (rule.description) {
            const note = `${header} - ${rule.description} (read ${rule.relativePath} when editing matching files)`;
            sections.push(note);
            budget -= note.length;
        }
    }
    return sections.join('\n\n');
}

/**
 * Truncate a UTF-16 JS string so its UTF-8 encoding does not exceed `maxBytes`,
 * without splitting multi-byte UTF-8 sequences or UTF-16 surrogate pairs.
 */
export function truncateUtf8Bytes(input: string, maxBytes: number): string {
    if (maxBytes <= 0 || !input) return '';
    if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
    let bytes = 0;
    let end = 0;
    for (let i = 0; i < input.length; ) {
        const cp = input.codePointAt(i)!;
        const step = cp > 0xffff ? 2 : 1;
        const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
        if (bytes + charBytes > maxBytes) break;
        bytes += charBytes;
        i += step;
        end = i;
    }
    return input.slice(0, end);
}

/** Decode at most `maxBytes` of UTF-8 without producing a trailing U+FFFD from a split character. */
function decodeUtf8Bounded(raw: Buffer, maxBytes: number): string {
    const sliced = raw.length > maxBytes ? raw.subarray(0, maxBytes) : raw;
    let end = sliced.length;
    if (raw.length > maxBytes && end > 0) {
        // Walk back over any incomplete trailing UTF-8 sequence.
        let lead = end - 1;
        while (lead >= 0 && (sliced[lead] & 0xc0) === 0x80) lead--;
        if (lead >= 0) {
            const first = sliced[lead];
            const expectedLen = (first & 0x80) === 0
                ? 1
                : (first & 0xe0) === 0xc0
                    ? 2
                    : (first & 0xf0) === 0xe0
                        ? 3
                        : (first & 0xf8) === 0xf0
                            ? 4
                            : 1;
            if (end - lead < expectedLen) {
                end = lead;
            }
        }
    }
    return sliced.subarray(0, end).toString('utf8').replace(/^\uFEFF/, '');
}

async function readOptionalFileWithExists(filePath: string, maxBytes: number): Promise<{ exists: boolean; content: string }> {
    try {
        const raw = await readBoundedFile(filePath, maxBytes);
        return { exists: true, content: decodeUtf8Bounded(raw, maxBytes) };
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return { exists: false, content: '' };
        }
        return { exists: false, content: '' };
    }
}

async function readOptionalFile(filePath: string, maxBytes: number): Promise<string> {
    const res = await readOptionalFileWithExists(filePath, maxBytes);
    return res.content;
}

export function globalInstructionsFilePath(appDataDir: string): string {
    return path.join(appDataDir, 'instructions.md');
}

export function globalMemoryFilePath(appDataDir: string): string {
    return path.join(appDataDir, 'memory.md');
}

export function projectMemoryFilePath(appDataDir: string, projectId: string): string {
    return path.join(appDataDir, 'projects', projectId, 'memory.md');
}

export async function readGlobalInstructions(appDataDir: string): Promise<string> {
    const primaryPath = globalInstructionsFilePath(appDataDir);
    const primary = await readOptionalFileWithExists(primaryPath, MAX_GLOBAL_INSTRUCTIONS_BYTES);
    if (primary.exists) {
        return primary.content.replace(/\r\n/g, '\n');
    }
    // Seamless upgrade compatibility: if `instructions.md` does not exist yet, read legacy `memory.md`
    // and best-effort migrate it exclusively (`wx`) so it shows in Settings and reaches the model.
    const legacy = await readOptionalFileWithExists(globalMemoryFilePath(appDataDir), MAX_GLOBAL_INSTRUCTIONS_BYTES);
    if (!legacy.exists) return '';
    const normalized = truncateUtf8Bytes(legacy.content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'), MAX_GLOBAL_INSTRUCTIONS_BYTES);
    if (normalized.trim()) {
        try {
            await mkdir(path.dirname(primaryPath), { recursive: true, mode: 0o700 });
            await writeFile(primaryPath, normalized, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        } catch {
            // Ignore race (EEXIST) or read-only directory; still return the legacy content.
        }
    }
    return normalized;
}

export async function saveGlobalInstructionsFile(appDataDir: string, content: string): Promise<string> {
    const target = globalInstructionsFilePath(appDataDir);
    const bounded = truncateUtf8Bytes(content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'), MAX_GLOBAL_INSTRUCTIONS_BYTES);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, bounded, { encoding: 'utf8', mode: 0o600 });
    return target;
}

export async function readMemoryState(
    appDataDir: string,
    projectId?: string,
    workspaceRoot?: string,
): Promise<MemoryState> {
    const globalPath = globalInstructionsFilePath(appDataDir);
    const projPath = projectId ? projectMemoryFilePath(appDataDir, projectId) : '';
    const [globalMemory, projectMemory] = await Promise.all([
        readGlobalInstructions(appDataDir),
        projPath ? readOptionalFile(projPath, MAX_MEMORY_BYTES) : Promise.resolve(''),
    ]);
    let repoMemory = '';
    let repoMemoryPath: string | undefined;
    if (workspaceRoot) {
        try {
            const wsReal = await realpath(workspaceRoot);
            const candidate = path.join(wsReal, '.xratu', 'memory.md');
            const contained = await readContainedTextFile(wsReal, candidate, MAX_MEMORY_BYTES);
            if (contained?.text.trim()) {
                repoMemory = contained.text.replace(/\r\n/g, '\n');
                repoMemoryPath = '.xratu/memory.md';
            }
        } catch {
            // Optional legacy repository memory.
        }
    }
    return {
        projectMemory: projectMemory.replace(/\r\n/g, '\n'),
        repoMemory,
        globalMemory,
        projectMemoryPath: projPath,
        globalMemoryPath: globalPath,
        ...(repoMemoryPath ? { repoMemoryPath } : {}),
    };
}

export async function saveMemoryFile(
    appDataDir: string,
    scope: 'global' | 'project',
    content: string,
    projectId?: string,
): Promise<string> {
    if (scope === 'global') {
        return saveGlobalInstructionsFile(appDataDir, content);
    }
    if (!projectId) {
        throw new Error('Project ID is required to save project memory.');
    }
    const target = projectMemoryFilePath(appDataDir, projectId);
    const bounded = truncateUtf8Bytes(content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'), MAX_MEMORY_BYTES);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, bounded, { encoding: 'utf8', mode: 0o600 });
    return target;
}

export function formatLegacyProjectAndRepoMemoryPrompt(
    state: Pick<MemoryState, 'projectMemory' | 'repoMemory'>,
): string {
    const blocks: string[] = [];
    if (state.projectMemory.trim()) {
        blocks.push(`## Project Memory\n${state.projectMemory.trim()}`);
    }
    if (state.repoMemory.trim()) {
        blocks.push(`## .xratu/memory.md\n${state.repoMemory.trim()}`);
    }
    return blocks.join('\n\n');
}
