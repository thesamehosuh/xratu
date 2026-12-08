/**
 * Desktop coding-agent tool suite:
 * read_file, edit_file, apply_patch, write_file, list_files, glob_search,
 * grep_search, run_terminal_command, process, process_input, web_search, fetch_url.
 *
 * All file mutations run through canonical workspace boundary checks,
 * stale-read verification, bounded diff previews, private shadow-Git checkpoints,
 * and atomic temp-file renames.
 */

import * as cp from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { link, lstat, mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from '../../packages/engine/src/local/localSessionStore';
import type { LocalToolDefinition, LocalToolResult } from '../../packages/engine/src/local/localTypes';
import { fileHead, filePage } from '../../packages/engine/src/tooling/filePage';
import {
    looksBinary,
    parsePatchBlocks,
    pathIdentity,
    repairPatchMarkers,
    resolvedPath,
    sanitizePath,
    withPathAlias,
} from '../../packages/engine/src/tooling/paths';
import { applyMarkerPatch, computeDiffHunks, preserveEol } from '../../packages/engine/src/tooling/editDiff';
import {
    resolveEditContentFrom,
    resolveEditMode,
    UNPARSED_ARGS_KEY,
} from '../../packages/engine/src/tooling/editFileArgs';
import { killTree } from '../../packages/engine/src/tooling/processTree';
import { USER_QUESTION_TOOL_NAME } from '../../packages/engine/src/tooling/userQuestion';
import { SECRET_REQUEST_TOOL_NAME } from '../../packages/engine/src/tooling/secretRequest';
import {
    terminalCommandParamDescription,
    terminalToolDescription,
} from '../../packages/engine/src/tooling/shellPlatform';
import {
    awaitTerminalJob,
    DEFAULT_LOG_LINES,
    DEFAULT_WAIT_MS,
    describeBackgroundHandoff,
    describeTerminalJob,
    formatTerminalResult,
    getTerminalJob,
    listTerminalJobs,
    markCompletionConsumed,
    MAX_WAIT_MS,
    readJobOutput,
    spawnTerminalJob,
    waitForTerminalJob,
} from '../../packages/engine/src/tooling/backgroundJobs';
import {
    isAvailableTool,
    isCatastrophicCommand,
    toolRequiresApprovalForMode,
    type ExecutionMode,
} from '../../packages/engine/src/tooling/toolPolicy';
import { proxyFetch } from '../../packages/engine/src/proxyFetch';
import { assertPublicWebUrl, MAX_FETCH_CHARS, runFetchUrlTool, runWebSearchTool } from '../../packages/engine/src/web/desktopWeb';
import { proxyRouteSpecSchema, type ProxyRouteSpec } from '../shared/network';
import type { DiffPreview } from '../shared/thread-contracts';
import { editFileLimit, readEditCheckpoint, saveEditCheckpoint } from './edit-checkpoints';
import {
    buildProxyEnvForSubprocess,
    getProxyDispatcherForUrl,
    isBuiltInProxyActive,
    resolveProxyUrlForRoute,
} from './network-policy';
import { EditConflict, isPrivateWorkspacePath } from './project-edit';

const HEAVY_DIRS = new Set([
    '.git', 'node_modules', 'dist', 'build', 'out', 'target', '.venv', 'venv',
    '__pycache__', '.cache', '.next', '.nuxt', '.svelte-kit', 'coverage',
]);

export interface ReadStamp {
    sha256: string;
    size: number;
    mtimeMs: number;
}

export class ReadTracker {
    private readonly stamps = new Map<string, ReadStamp>();

    record(fullPath: string, bytes: Buffer, mtimeMs: number): void {
        const key = pathIdentity(fullPath);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        this.stamps.set(key, { sha256, size: bytes.length, mtimeMs });
    }

    async recordFromDisk(fullPath: string): Promise<void> {
        try {
            const info = await stat(fullPath);
            if (!info.isFile() || info.size > editFileLimit) return;
            const bytes = await readFile(fullPath);
            this.record(fullPath, bytes, info.mtimeMs);
        } catch {
            // Best-effort tracking for oversized or transient files.
        }
    }

    checkFresh(fullPath: string, currentBytes: Buffer): boolean {
        const stamp = this.stamps.get(pathIdentity(fullPath));
        if (!stamp) return true;
        const currentHash = createHash('sha256').update(currentBytes).digest('hex');
        return currentHash === stamp.sha256;
    }
}

export interface PreparedFileMutation {
    toolName: 'edit_file' | 'apply_patch' | 'write_file';
    fullPath: string;
    relativePath: string;
    created: boolean;
    beforeBytes: Buffer;
    afterBytes: Buffer;
    expectedMode: number;
    expectedNlink: number;
    expectedMtimeMs?: number;
    expectedSize?: number;
    diff: DiffPreview;
    summary: string;
    repairs?: string[];
}

export interface StoredEditCheckpoint {
    before: string;
    after: string;
    created?: boolean;
    /** Recorded only when the edit landed in a different checkout (e.g. a child worktree). */
    workspace?: string;
}

async function assertRealDirInsideWorkspace(workspaceRoot: string, appData: string, dir: string): Promise<string> {
    const realDir = await realpath(dir);
    const realWs = resolvedPath(workspaceRoot);
    const rootWithSep = realWs.endsWith(path.sep) ? realWs : realWs + path.sep;
    const comparableDir = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
    const comparableRoot = process.platform === 'win32' ? realWs.toLowerCase() : realWs;
    const comparablePrefix = process.platform === 'win32' ? rootWithSep.toLowerCase() : rootWithSep;
    if (comparableDir !== comparableRoot && !comparableDir.startsWith(comparablePrefix)) {
        throw new EditConflict();
    }
    if (isPrivateWorkspacePath(appData, workspaceRoot, realDir)) {
        throw new EditConflict();
    }
    return realDir;
}

function isGitMetadataPath(relativePath: string): boolean {
    return relativePath.split(/[\\/]/).some((segment) => segment.toLowerCase() === '.git');
}

function toWorkspaceRelative(workspaceRoot: string, fullPath: string): string {
    const root = resolvedPath(workspaceRoot);
    return path.relative(root, fullPath).split(path.sep).join('/');
}

function assertEditablePath(workspaceRoot: string, appData: string, userPath: string): { fullPath: string; relativePath: string } {
    const fullPath = sanitizePath(userPath, workspaceRoot);
    const relativePath = toWorkspaceRelative(workspaceRoot, fullPath);
    if (!relativePath || relativePath === '.' || isGitMetadataPath(relativePath)) {
        throw new Error('Git metadata and workspace root cannot be edited directly.');
    }
    if (isPrivateWorkspacePath(appData, workspaceRoot, fullPath)) {
        throw new Error('App data files cannot be modified by workspace tools.');
    }
    return { fullPath, relativePath };
}

function lineNumberAtOffset(text: string, offset: number): number {
    let line = 1;
    for (let i = 0; i < offset && i < text.length; i++) {
        if (text.charCodeAt(i) === 10) line++;
    }
    return line;
}

function findMatchLineNumbers(text: string, needle: string, maxSamples = 6): { count: number; lines: number[] } {
    const lines: number[] = [];
    let count = 0;
    let pos = 0;
    while (pos <= text.length) {
        const idx = text.indexOf(needle, pos);
        if (idx === -1) break;
        count++;
        if (lines.length < maxSamples) lines.push(lineNumberAtOffset(text, idx));
        pos = idx + Math.max(1, needle.length);
    }
    return { count, lines };
}

function findTrimEndLineMatches(contentLines: readonly string[], searchLines: readonly string[]): number[] {
    const matches: number[] = [];
    if (searchLines.length === 0 || searchLines.length > contentLines.length) return matches;
    for (let i = 0; i <= contentLines.length - searchLines.length; i++) {
        let ok = true;
        for (let j = 0; j < searchLines.length; j++) {
            if (contentLines[i + j].trimEnd() !== searchLines[j].trimEnd()) {
                ok = false;
                break;
            }
        }
        if (ok) matches.push(i);
    }
    return matches;
}

function nearestLineHint(content: string, oldText: string): string {
    const anchor = oldText.split('\n').map((l) => l.trim()).find((l) => l.length >= 6);
    if (!anchor) return '';
    const lines = content.split('\n');
    const exactTrimIdx = lines.findIndex((l) => l.trim() === anchor);
    if (exactTrimIdx !== -1) {
        return ` Line ${exactTrimIdx + 1} has matching text with different indentation/context: ${JSON.stringify(lines[exactTrimIdx].slice(0, 140))}.`;
    }
    const probe = anchor.slice(0, 32);
    const partialIdx = lines.findIndex((l) => l.includes(probe));
    if (partialIdx !== -1) {
        return ` Closest line (${partialIdx + 1}): ${JSON.stringify(lines[partialIdx].slice(0, 140))}.`;
    }
    let bestIdx = -1;
    let bestCommon = 7;
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        let common = 0;
        const limit = Math.min(trimmed.length, anchor.length);
        while (common < limit && trimmed.charCodeAt(common) === anchor.charCodeAt(common)) common++;
        if (common > bestCommon) {
            bestCommon = common;
            bestIdx = i;
        }
    }
    if (bestIdx !== -1) {
        return ` Closest line (${bestIdx + 1}): ${JSON.stringify(lines[bestIdx].slice(0, 140))}.`;
    }
    return '';
}

function normalizeEditItems(args: Record<string, unknown>): Array<{ oldText: string; newText: string; replaceAll: boolean }> {
    const rawList = Array.isArray(args.edits)
        ? args.edits
        : (args.old_text !== undefined || args.old_string !== undefined || args.search !== undefined)
            ? [{
                old_text: args.old_text ?? args.old_string ?? args.search,
                new_text: args.new_text ?? args.new_string ?? args.replace,
                replace_all: args.replace_all,
            }]
            : null;
    if (!rawList || rawList.length === 0 || rawList.length > 100) {
        throw new Error('Provide 1-100 replacements in "edits" (each with old_text and new_text).');
    }
    return rawList.map((raw, idx) => {
        if (!raw || typeof raw !== 'object') {
            throw new Error(`Edit #${idx + 1} must be an object with old_text and new_text.`);
        }
        const rec = raw as Record<string, unknown>;
        const oldTextRaw = rec.old_text ?? rec.old_string ?? rec.search;
        const newTextRaw = rec.new_text ?? rec.new_string ?? rec.replace;
        if (typeof oldTextRaw !== 'string' || !oldTextRaw || typeof newTextRaw !== 'string') {
            throw new Error(`Edit #${idx + 1} requires nonempty string old_text and string new_text.`);
        }
        return {
            oldText: oldTextRaw.replace(/\r\n/g, '\n'),
            newText: newTextRaw.replace(/\r\n/g, '\n'),
            replaceAll: rec.replace_all === true || args.replace_all === true,
        };
    });
}

function diagnosePatchError(content: string, blocks: Array<{ search: string; replace: string }>, relativePath: string): string {
    let working = content;
    for (let idx = 0; idx < blocks.length; idx++) {
        const { search, replace } = blocks[idx];
        const exactCount = search ? working.split(search).length - 1 : 0;
        if (exactCount === 1) {
            working = working.replace(search, () => replace);
            continue;
        }
        const sLines = search.split('\n');
        const cLines = working.split('\n');
        let at = -1;
        let matches = 0;
        for (let i = 0; i <= cLines.length - sLines.length; i++) {
            let match = true;
            for (let j = 0; j < sLines.length; j++) {
                if (cLines[i + j].trimEnd() !== sLines[j].trimEnd()) { match = false; break; }
            }
            if (match) { at = i; matches++; }
        }
        if (matches === 0) {
            return `Patch block #${idx + 1} did not match any lines in ${relativePath}; re-read the file and copy exact lines.`;
        }
        if (matches > 1) {
            return `Patch block #${idx + 1} matched ${matches} places in ${relativePath}; include more surrounding context so it matches uniquely.`;
        }
        cLines.splice(at, sLines.length, ...replace.split('\n'));
        working = cLines.join('\n');
    }
    return `Patch block(s) could not be matched uniquely in ${relativePath}; re-read the file and retry.`;
}

function sniffImageMime(buf: Buffer): string | null {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
        && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
        return 'image/png';
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return 'image/jpeg';
    }
    if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) {
        return 'image/gif';
    }
    if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
        return 'image/webp';
    }
    return null;
}

const MAX_VIEW_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_GREP_FALLBACK_FILE_BYTES = 2 * 1024 * 1024;

function normalizeRgPath(raw: string): string {
    return raw.replace(/\\/g, '/').replace(/^\.\//, '');
}

function normalizeRgGrepLine(line: string): string {
    // Handles `file:line:text`, `file-line-text` (context), `file:count`, or plain `file`.
    const sepIdx = line.search(/[:\-](?=\d+(?:[:\-]|$))/);
    if (sepIdx > 0) {
        return normalizeRgPath(line.slice(0, sepIdx)) + line.slice(sepIdx);
    }
    const countIdx = line.indexOf(':');
    if (countIdx > 0 && /^\d+$/.test(line.slice(countIdx + 1))) {
        return normalizeRgPath(line.slice(0, countIdx)) + line.slice(countIdx);
    }
    return line === '--' ? line : normalizeRgPath(line);
}

function escapeRgGlobLiteral(segment: string): string {
    return segment.replace(/([?*[\]{}!\\])/g, '\\$1');
}

function privateAppDataRgExclusions(searchRoot: string, appData: string): string[] {
    const realRoot = resolvedPath(searchRoot);
    const realAppData = resolvedPath(appData);
    const cmpRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
    const cmpAppData = process.platform === 'win32' ? realAppData.toLowerCase() : realAppData;
    const rel = path.relative(cmpRoot, cmpAppData);
    if (!rel || rel === '.' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
        return [];
    }
    const rawRel = path.relative(realRoot, realAppData).split(path.sep).map(escapeRgGlobLiteral).join('/');
    return ['-g', `!${rawRel}`, '-g', `!${rawRel}/**`];
}

function extractRgGrepFilePath(normalizedLine: string): string | null {
    if (normalizedLine === '--') return null;
    const sepIdx = normalizedLine.search(/[:\-](?=\d+(?:[:\-]|$))/);
    if (sepIdx > 0) return normalizedLine.slice(0, sepIdx);
    const countIdx = normalizedLine.indexOf(':');
    if (countIdx > 0 && /^\d+$/.test(normalizedLine.slice(countIdx + 1))) {
        return normalizedLine.slice(0, countIdx);
    }
    return normalizedLine;
}

function assertReadableSearchRoot(workspaceRoot: string, appData: string, fullPath: string): string {
    const rel = toWorkspaceRelative(workspaceRoot, fullPath);
    if ((rel && isGitMetadataPath(rel)) || isPrivateWorkspacePath(appData, workspaceRoot, fullPath)) {
        throw new Error('Cannot inspect restricted path (.git or app data).');
    }
    return rel;
}

export function buildDiffPreview(relativePath: string, beforeText: string, afterText: string): DiffPreview {
    const normalizedBefore = beforeText.replace(/\r\n/g, '\n');
    const normalizedAfter = afterText.replace(/\r\n/g, '\n');
    const hunks = computeDiffHunks(normalizedBefore, normalizedAfter);
    if (!hunks) {
        const beforeLines = normalizedBefore ? normalizedBefore.split('\n').length : 0;
        const afterLines = normalizedAfter ? normalizedAfter.split('\n').length : 0;
        return {
            file: relativePath,
            added: afterLines,
            removed: beforeLines,
            lines: [`@@ -1,${beforeLines} +1,${afterLines} @@`, ` [diff too large to inline: ${beforeLines} → ${afterLines} lines]`],
        };
    }
    const rawLines = hunks.flatMap((hunk) => [
        `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`,
        ...hunk.removedLines.map((line) => '-' + line),
        ...hunk.addedLines.map((line) => '+' + line),
    ]);
    const cappedLines: string[] = [];
    let chars = 0;
    for (const line of rawLines) {
        if (cappedLines.length >= 798) {
            cappedLines.push(' … [diff preview truncated]');
            break;
        }
        const safeLine = line.length > 4000 ? line.slice(0, 4000) + '…' : line;
        if (chars + safeLine.length > 130_000) {
            cappedLines.push(' … [diff preview truncated]');
            break;
        }
        cappedLines.push(safeLine);
        chars += safeLine.length;
    }
    return {
        file: relativePath,
        added: hunks.reduce((total, hunk) => total + hunk.newCount, 0),
        removed: hunks.reduce((total, hunk) => total + hunk.oldCount, 0),
        lines: cappedLines,
    };
}

export async function prepareFileMutation(
    workspaceRoot: string,
    appData: string,
    toolName: 'edit_file' | 'apply_patch' | 'write_file',
    rawArgs: Record<string, unknown>,
    readTracker: ReadTracker,
): Promise<PreparedFileMutation> {
    if (rawArgs && rawArgs[UNPARSED_ARGS_KEY]) {
        throw new Error(
            `Error: tool-call arguments arrived malformed or truncated and could not be parsed (received head: ${String(rawArgs[UNPARSED_ARGS_KEY])}). ` +
            'For large files, write in smaller chunks with write_file mode "create" then "append" or edit_file.',
        );
    }
    const args = withPathAlias({ ...rawArgs });
    const { fullPath, relativePath } = assertEditablePath(workspaceRoot, appData, String(args.path ?? ''));

    let existed = false;
    let beforeBytes = Buffer.alloc(0);
    let beforeText = '';
    let hasBom = false;
    let expectedMode = 0o644;
    let expectedNlink = 1;
    let expectedMtimeMs: number | undefined;
    let expectedSize: number | undefined;

    try {
        const info = await lstat(fullPath);
        if (info.isSymbolicLink() || !info.isFile()) {
            throw new Error(`Path '${relativePath}' is not a regular file.`);
        }
        if (info.nlink !== 1) {
            throw new Error(`Refusing to edit '${relativePath}' because it has multiple hard links.`);
        }
        if (info.size > editFileLimit) {
            throw new Error(`File '${relativePath}' exceeds the ${Math.round(editFileLimit / 1024)} KiB edit limit.`);
        }
        beforeBytes = await readFile(fullPath);
        if (looksBinary(beforeBytes)) {
            throw new Error(`Refusing to edit binary file '${relativePath}'.`);
        }
        if (!readTracker.checkFresh(fullPath, beforeBytes)) {
            throw new Error(`File '${relativePath}' changed on disk since you last read it. Call read_file again before editing.`);
        }
        existed = true;
        hasBom = beforeBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
        beforeText = beforeBytes.subarray(hasBom ? 3 : 0).toString('utf8');
        expectedMode = info.mode & 0o777;
        expectedNlink = info.nlink;
        expectedMtimeMs = info.mtimeMs;
        expectedSize = info.size;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT') throw error;
    }

    let afterText = '';
    let summary = '';
    let repairs: string[] | undefined;

    if (toolName === 'edit_file') {
        if (!existed) {
            throw new Error(`File '${relativePath}' does not exist. Use write_file with mode "create" to create a new file.`);
        }
        const edits = normalizeEditItems(args);
        let working = beforeText.replace(/\r\n/g, '\n');
        let totalReplacements = 0;
        for (let idx = 0; idx < edits.length; idx++) {
            const { oldText, newText, replaceAll } = edits[idx];
            const label = edits.length > 1 ? `Edit #${idx + 1} of ${edits.length}: ` : '';
            if (replaceAll) {
                const { count } = findMatchLineNumbers(working, oldText, 1);
                if (count > 0) {
                    working = working.split(oldText).join(newText);
                    totalReplacements += count;
                    continue;
                }
                const sLines = oldText.split('\n');
                const cLines = working.split('\n');
                const trimMatches = findTrimEndLineMatches(cLines, sLines);
                if (trimMatches.length > 0) {
                    const rLines = newText.split('\n');
                    for (let m = trimMatches.length - 1; m >= 0; m--) {
                        cLines.splice(trimMatches[m], sLines.length, ...rLines);
                    }
                    working = cLines.join('\n');
                    totalReplacements += trimMatches.length;
                    continue;
                }
                throw new Error(
                    `${label}old_text did not match in ${relativePath}; no changes were written.${nearestLineHint(working, oldText)} Re-read the file to copy exact lines.`,
                );
            }
            const firstIdx = working.indexOf(oldText);
            if (firstIdx !== -1) {
                if (working.indexOf(oldText, firstIdx + 1) !== -1) {
                    const { count, lines } = findMatchLineNumbers(working, oldText);
                    const loc = lines.length ? ` (lines ${lines.join(', ')}${count > lines.length ? ', …' : ''})` : '';
                    throw new Error(
                        `${label}old_text matched ${count} times in ${relativePath}${loc}; include more surrounding context so it matches uniquely, or set replace_all: true.`,
                    );
                }
                working = working.slice(0, firstIdx) + newText + working.slice(firstIdx + oldText.length);
                totalReplacements += 1;
                continue;
            }
            // Fallback: unique trailing-whitespace-tolerant line match (same safety bar as apply_patch).
            const sLines = oldText.split('\n');
            const cLines = working.split('\n');
            const trimMatches = findTrimEndLineMatches(cLines, sLines);
            if (trimMatches.length === 1) {
                cLines.splice(trimMatches[0], sLines.length, ...newText.split('\n'));
                working = cLines.join('\n');
                totalReplacements += 1;
                continue;
            }
            if (trimMatches.length > 1) {
                const lineList = trimMatches.slice(0, 6).map((i) => i + 1).join(', ');
                throw new Error(
                    `${label}old_text matched ${trimMatches.length} places in ${relativePath} (lines ${lineList}${trimMatches.length > 6 ? ', …' : ''}); include more surrounding context so it matches uniquely, or set replace_all: true.`,
                );
            }
            throw new Error(
                `${label}old_text did not match in ${relativePath}; no changes were written.${nearestLineHint(working, oldText)} Re-read the file to copy exact lines.`,
            );
        }
        afterText = preserveEol(beforeText, working);
        summary = `Applied ${totalReplacements} replacement(s) to ${relativePath}.`;
    } else if (toolName === 'apply_patch') {
        const patchText = typeof args.patch === 'string' ? args.patch : '';
        if (!patchText.trim()) {
            throw new Error('The "patch" argument is required and must contain SEARCH/REPLACE blocks.');
        }
        const repaired = repairPatchMarkers(patchText);
        repairs = repaired.repairs.length ? repaired.repairs : undefined;
        const blocks = parsePatchBlocks(repaired.patch);
        if (blocks.length === 0) {
            throw new Error('No valid SEARCH/REPLACE blocks found in patch.');
        }
        const allEmptySearch = blocks.every((b) => !b.search);
        if (allEmptySearch) {
            if (existed && beforeText.length > 0) {
                throw new Error(`File '${relativePath}' already exists; provide non-empty SEARCH text or use write_file.`);
            }
            afterText = blocks.map((b) => b.replace).join('\n');
            summary = `Created ${relativePath} via apply_patch.`;
        } else {
            if (!existed) {
                throw new Error(`File '${relativePath}' does not exist. Use empty SEARCH block or write_file mode "create".`);
            }
            const normalizedBefore = beforeText.replace(/\r\n/g, '\n');
            const patched = applyMarkerPatch(normalizedBefore, repaired.patch);
            if (patched === null) {
                throw new Error(diagnosePatchError(normalizedBefore, blocks, relativePath));
            }
            afterText = preserveEol(beforeText, patched);
            summary = `Applied ${blocks.length} patch block(s) to ${relativePath}.`;
        }
    } else {
        const resolvedMode = resolveEditMode(args.mode);
        if ('error' in resolvedMode) throw new Error(resolvedMode.error);
        const resolvedContent = resolveEditContentFrom(args);
        if ('error' in resolvedContent) throw new Error(resolvedContent.error);
        if (!resolvedContent.content.isWellFormed() || resolvedContent.content.includes('\0')) {
            throw new Error('Only valid UTF-8 text without NUL bytes is supported.');
        }
        const mode = resolvedMode.mode;
        if (mode === 'create' && existed) {
            throw new Error(`Error: ${relativePath} already exists - use mode "overwrite" to replace it, "append" to add to it, or edit_file for targeted changes.`);
        }
        const cleaned = resolvedContent.content.replace(/^\uFEFF/, '');
        if (mode === 'append' && existed) {
            const eol = beforeText.includes('\r\n') ? '\r\n' : '\n';
            afterText = beforeText + (beforeText && !beforeText.endsWith('\n') ? eol : '') + preserveEol(beforeText, cleaned);
        } else if (existed) {
            afterText = preserveEol(beforeText, cleaned);
        } else {
            afterText = cleaned.replace(/\r\n/g, '\n');
        }
        const prevLines = beforeText ? beforeText.split('\n').length : 0;
        const nextLines = afterText ? afterText.split('\n').length : 0;
        if (
            existed && mode === 'overwrite' && args.confirm_overwrite !== true
            && ((prevLines >= 200 && nextLines < prevLines / 2) || (prevLines >= 20 && nextLines < prevLines / 4))
        ) {
            throw new Error(
                `Error: refusing to overwrite ${relativePath}: it has ${prevLines} lines and new_content would shrink it to ${nextLines}. ` +
                'Resend with confirm_overwrite: true if intentional, or use edit_file for targeted changes.',
            );
        }
        const delta = nextLines - prevLines;
        summary = existed
            ? `Updated ${relativePath} (${prevLines} → ${nextLines} lines, ${delta >= 0 ? '+' : ''}${delta}).`
            : `Created ${relativePath} (${nextLines} lines).`;
    }

    if (!afterText.isWellFormed() || afterText.includes('\0')) {
        throw new Error('Refusing to write non-UTF-8 or NUL bytes.');
    }
    const afterBytes = Buffer.from((hasBom ? '\uFEFF' : '') + afterText, 'utf8');
    if (afterBytes.length > editFileLimit) {
        throw new Error(`Resulting file exceeds the ${Math.round(editFileLimit / 1024)} KiB safety limit.`);
    }
    if (existed && afterBytes.equals(beforeBytes)) {
        throw new Error(`No changes to write for ${relativePath}.`);
    }

    const diff = buildDiffPreview(relativePath, beforeText, afterText);
    return {
        toolName,
        fullPath,
        relativePath,
        created: !existed,
        beforeBytes,
        afterBytes,
        expectedMode,
        expectedNlink,
        expectedMtimeMs,
        expectedSize,
        diff,
        summary,
        repairs,
    };
}

export async function commitFileMutation(
    workspaceRoot: string,
    checkpointDir: string,
    prepared: PreparedFileMutation,
    readTracker: ReadTracker,
    signal?: AbortSignal,
    beforeReplace?: (checkpoint: StoredEditCheckpoint) => Promise<void>,
): Promise<{ checkpoint: StoredEditCheckpoint; output: string }> {
    signal?.throwIfAborted();
    const realWs = resolvedPath(workspaceRoot);
    const rawCheckpoint = await saveEditCheckpoint(checkpointDir, prepared.beforeBytes, prepared.afterBytes, signal);
    const checkpoint: StoredEditCheckpoint = {
        ...rawCheckpoint,
        ...(prepared.created ? { created: true } : {}),
        workspace: realWs,
    };
    signal?.throwIfAborted();

    const dir = path.dirname(prepared.fullPath);
    if (prepared.created) {
        await mkdir(dir, { recursive: true });
    }
    const realDir = await realpath(dir);
    const rootWithSep = realWs.endsWith(path.sep) ? realWs : realWs + path.sep;
    const comparableDir = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
    const comparableRoot = process.platform === 'win32' ? realWs.toLowerCase() : realWs;
    const comparablePrefix = process.platform === 'win32' ? rootWithSep.toLowerCase() : rootWithSep;
    if (comparableDir !== comparableRoot && !comparableDir.startsWith(comparablePrefix)) {
        throw new EditConflict();
    }

    const verifyTargetUnchanged = async (): Promise<void> => {
        if (prepared.created) {
            try {
                await lstat(prepared.fullPath);
                throw new EditConflict();
            } catch (err) {
                if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
            }
            return;
        }
        const currentInfo = await lstat(prepared.fullPath).catch(() => undefined);
        if (!currentInfo || currentInfo.isSymbolicLink() || !currentInfo.isFile() || currentInfo.nlink !== 1) {
            throw new EditConflict();
        }
        const currentBytes = await readFile(prepared.fullPath).catch(() => undefined);
        if (!currentBytes || !currentBytes.equals(prepared.beforeBytes)) {
            throw new EditConflict();
        }
    };

    const temp = path.join(realDir, `.xratu-${randomUUID()}.tmp`);
    const handle = await open(temp, 'wx', 0o600);
    try {
        try {
            await handle.writeFile(prepared.afterBytes);
            await handle.chmod(prepared.expectedMode || 0o644);
            await handle.sync();
        } finally {
            await handle.close();
        }
        await verifyTargetUnchanged();
        signal?.throwIfAborted();
        if (beforeReplace) {
            await beforeReplace(checkpoint);
            signal?.throwIfAborted();
            // Revalidate after awaiting receipt persistence so an external save
            // that landed while persisting the receipt is never overwritten.
            await verifyTargetUnchanged();
        }
        if (prepared.created) {
            // No-clobber commit for newly created files: atomic hardlink fails with EEXIST
            // if another writer created the path concurrently.
            try {
                await link(temp, prepared.fullPath);
            } catch (err) {
                const code = (err as NodeJS.ErrnoException)?.code;
                if (code === 'EEXIST') throw new EditConflict();
                if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOSYS' || code === 'ENOTSUP') {
                    let createHandle;
                    try {
                        createHandle = await open(prepared.fullPath, 'wx', prepared.expectedMode || 0o644);
                    } catch (openErr) {
                        if ((openErr as NodeJS.ErrnoException)?.code === 'EEXIST') throw new EditConflict();
                        throw openErr;
                    }
                    try {
                        await createHandle.writeFile(prepared.afterBytes);
                        await createHandle.sync();
                    } finally {
                        await createHandle.close();
                    }
                } else {
                    throw err;
                }
            }
        } else {
            const retryDelays = [15, 45, 120];
            for (let attempt = 0; ; attempt++) {
                try {
                    await rename(temp, prepared.fullPath);
                    break;
                } catch (err) {
                    const code = (err as NodeJS.ErrnoException)?.code;
                    if (attempt >= retryDelays.length || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
                        throw err;
                    }
                    await new Promise((r) => setTimeout(r, retryDelays[attempt]));
                    signal?.throwIfAborted();
                    await verifyTargetUnchanged();
                }
            }
        }
    } finally {
        await rm(temp, { force: true }).catch(() => undefined);
    }

    const writtenStat = await stat(prepared.fullPath).catch(() => undefined);
    readTracker.record(prepared.fullPath, prepared.afterBytes, writtenStat?.mtimeMs ?? Date.now());
    const repairNote = prepared.repairs?.length ? `\nNote: ${prepared.repairs.join(' ')}` : '';
    return { checkpoint, output: `${prepared.summary}${repairNote}` };
}

function matchesCheckpointBlobId(bytes: Buffer, blobId: string): boolean {
    const algo = blobId.length === 40 ? 'sha1' : 'sha256';
    return createHash(algo).update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === blobId;
}

/**
 * Reconciles an in-progress `'pending'` edit receipt persisted right before atomic
 * rename against the actual file currently on disk after a crash/reload.
 */
export async function reconcilePendingEditCheckpoint(
    workspaceRoot: string,
    appData: string,
    relativePath: string,
    checkpoint: StoredEditCheckpoint,
): Promise<'applied' | 'failed' | 'interrupted'> {
    if (checkpoint.workspace && pathIdentity(checkpoint.workspace) !== pathIdentity(workspaceRoot)) {
        return 'interrupted';
    }
    let target: { fullPath: string; relativePath: string };
    try {
        target = assertEditablePath(workspaceRoot, appData, relativePath);
    } catch {
        return 'interrupted';
    }
    const info = await lstat(target.fullPath).catch(() => undefined);
    if (!info) {
        return checkpoint.created ? 'failed' : 'interrupted';
    }
    if (info.isSymbolicLink() || !info.isFile() || info.size > editFileLimit) {
        return 'interrupted';
    }
    const currentBytes = await readFile(target.fullPath).catch(() => undefined);
    if (!currentBytes) return 'interrupted';
    if (matchesCheckpointBlobId(currentBytes, checkpoint.after)) return 'applied';
    if (!checkpoint.created && matchesCheckpointBlobId(currentBytes, checkpoint.before)) return 'failed';
    return 'interrupted';
}

export async function restoreFileMutation(
    workspaceRoot: string,
    appData: string,
    checkpointDir: string,
    relativePath: string,
    checkpoint: StoredEditCheckpoint,
): Promise<'restored' | 'conflict' | 'checkpointUnavailable' | 'storageUnavailable'> {
    if (checkpoint.workspace && pathIdentity(checkpoint.workspace) !== pathIdentity(workspaceRoot)) {
        return 'conflict';
    }
    let target: { fullPath: string; relativePath: string };
    try {
        target = assertEditablePath(workspaceRoot, appData, relativePath);
    } catch {
        return 'conflict';
    }
    const blobs = await Promise.all([
        readEditCheckpoint(checkpointDir, checkpoint.before),
        readEditCheckpoint(checkpointDir, checkpoint.after),
    ]).catch(() => undefined);
    if (!blobs) return 'checkpointUnavailable';
    const [before, after] = blobs;

    const currentInfo = await lstat(target.fullPath).catch(() => undefined);
    if (!currentInfo || currentInfo.isSymbolicLink() || !currentInfo.isFile() || currentInfo.nlink !== 1) {
        return 'conflict';
    }
    const currentBytes = await readFile(target.fullPath).catch(() => undefined);
    if (!currentBytes || !currentBytes.equals(after)) {
        return 'conflict';
    }

    let realDir: string;
    try {
        realDir = await assertRealDirInsideWorkspace(workspaceRoot, appData, path.dirname(target.fullPath));
    } catch {
        return 'conflict';
    }
    const realTarget = path.join(realDir, path.basename(target.fullPath));

    try {
        if (checkpoint.created) {
            const recheckInfo = await lstat(realTarget).catch(() => undefined);
            if (!recheckInfo || recheckInfo.isSymbolicLink() || !recheckInfo.isFile() || recheckInfo.nlink !== 1) {
                return 'conflict';
            }
            const recheckBytes = await readFile(realTarget).catch(() => undefined);
            if (!recheckBytes || !recheckBytes.equals(after)) return 'conflict';
            try {
                await rm(realTarget, { force: false });
            } catch (err) {
                if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'conflict';
                throw err;
            }
            return 'restored';
        }
        const temp = path.join(realDir, `.xratu-${randomUUID()}.tmp`);
        const handle = await open(temp, 'wx', 0o600);
        try {
            try {
                await handle.writeFile(before);
                await handle.chmod(currentInfo.mode & 0o777);
                await handle.sync();
            } finally {
                await handle.close();
            }
            const recheckInfo = await lstat(realTarget).catch(() => undefined);
            if (!recheckInfo || recheckInfo.isSymbolicLink() || !recheckInfo.isFile() || recheckInfo.nlink !== 1) {
                return 'conflict';
            }
            const recheck = await readFile(realTarget).catch(() => undefined);
            if (!recheck || !recheck.equals(after)) return 'conflict';
            await renameWithRetry(temp, realTarget);
        } finally {
            await rm(temp, { force: true }).catch(() => undefined);
        }
        return 'restored';
    } catch {
        return 'storageUnavailable';
    }
}

// ---------------------------------------------------------------------------
// Ripgrep discovery + pure-Node fallback for glob_search & grep_search
// ---------------------------------------------------------------------------

let rgProbePromise: Promise<string | null> | null = null;
function findRipgrep(): Promise<string | null> {
    if (!rgProbePromise) {
        rgProbePromise = new Promise((resolve) => {
            const timeout = process.platform === 'win32' ? 4000 : 1500;
            cp.execFile('rg', ['--version'], { timeout, windowsHide: true }, (err) => {
                if (!err) { resolve('rg'); return; }
                const code = (err as NodeJS.ErrnoException).code;
                if (code === 'ETIMEDOUT' || code === 'EACCES' || code === 'EPERM' || (err as { killed?: boolean }).killed) {
                    rgProbePromise = null;
                }
                resolve(null);
            });
        });
    }
    return rgProbePromise;
}

function searchOperand(root: string, file: string): string {
    const relative = path.relative(root, file);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return file;
    return relative === '-' ? '.' + path.sep + relative : relative || '.';
}

function runRipgrepWindow(
    rg: string,
    rgArgs: string[],
    workspaceRoot: string,
    offset: number,
    limit: number,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<{ lines: string[]; more: boolean; stderr: string; exitCode: number | null; timedOut: boolean; spawnError?: Error }> {
    return new Promise((resolve) => {
        const child = cp.spawn(rg, rgArgs, {
            cwd: workspaceRoot,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        const lines: string[] = [];
        let seen = 0;
        let more = false;
        let remainder = '';
        let stderr = '';
        let timedOut = false;
        let settled = false;
        let stoppedEarly = false;

        const finish = (exitCode: number | null, spawnError?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            if (!stoppedEarly && remainder.trim()) {
                const line = remainder.replace(/\r$/, '');
                if (line) {
                    if (seen >= offset && lines.length < limit) lines.push(line);
                    else if (seen >= offset + limit) more = true;
                    seen++;
                }
            }
            resolve({ lines, more, stderr, exitCode, timedOut, spawnError });
        };

        const stopChild = () => {
            stoppedEarly = true;
            void killTree(child.pid).catch(() => undefined);
        };

        const onAbort = () => {
            stopChild();
            finish(null, new DOMException('Search cancelled', 'AbortError') as unknown as Error);
        };

        const timer = setTimeout(() => {
            timedOut = true;
            stopChild();
        }, timeoutMs);

        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });

        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
            if (stoppedEarly) return;
            remainder += chunk;
            let nl = remainder.indexOf('\n');
            while (nl !== -1) {
                const rawLine = remainder.slice(0, nl).replace(/\r$/, '');
                remainder = remainder.slice(nl + 1);
                if (rawLine.length > 0) {
                    if (seen < offset) {
                        seen++;
                    } else if (lines.length < limit) {
                        lines.push(rawLine);
                        seen++;
                    } else {
                        more = true;
                        stopChild();
                        return;
                    }
                }
                nl = remainder.indexOf('\n');
            }
        });

        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk: string) => {
            if (stderr.length < 16_384) stderr += chunk.slice(0, 16_384 - stderr.length);
        });

        child.on('error', (err) => finish(null, err));
        child.on('close', (code) => finish(code));
    });
}

export function globToRegExp(glob: string): RegExp {
    const normalized = glob.replace(/\\/g, '/').replace(/^\.\//, '');
    let out = '^';
    if (!normalized.includes('/')) out += '(?:.*/)?';
    let braceDepth = 0;
    for (let i = 0; i < normalized.length; i++) {
        const ch = normalized[i];
        if (ch === '*') {
            if (normalized[i + 1] === '*') {
                if (normalized[i + 2] === '/') { out += '(?:.*/)?'; i += 2; }
                else { out += '.*'; i++; }
            } else {
                out += '[^/]*';
            }
        } else if (ch === '?') {
            out += '[^/]';
        } else if (ch === '{') {
            braceDepth++;
            out += '(?:';
        } else if (ch === '}' && braceDepth > 0) {
            braceDepth--;
            out += ')';
        } else if (ch === ',' && braceDepth > 0) {
            out += '|';
        } else if (ch === '[') {
            const close = normalized.indexOf(']', i + 1);
            if (close > i + 1) {
                let inner = normalized.slice(i + 1, close);
                if (inner.startsWith('!')) inner = '^' + inner.slice(1);
                out += '[' + inner.replace(/\\/g, '\\\\') + ']';
                i = close;
            } else {
                out += '\\[';
            }
        } else if ('\\^$.|+()]{}'.includes(ch)) {
            out += '\\' + ch;
        } else {
            out += ch;
        }
    }
    while (braceDepth-- > 0) out += ')';
    out += '$';
    return new RegExp(out, process.platform === 'win32' ? 'i' : '');
}

async function walkWorkspaceFiles(
    root: string,
    startDir: string,
    appData: string,
    opts: { hidden?: boolean; maxFiles?: number; signal?: AbortSignal },
): Promise<string[]> {
    const maxFiles = opts.maxFiles ?? 8_000;
    const files: string[] = [];
    const walk = async (dir: string): Promise<void> => {
        if (files.length >= maxFiles) return;
        opts.signal?.throwIfAborted();
        const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
            if (files.length >= maxFiles) return;
            opts.signal?.throwIfAborted();
            if (entry.name === '.git' || (!opts.hidden && entry.name.startsWith('.'))) continue;
            const full = path.join(dir, entry.name);
            if (isPrivateWorkspacePath(appData, root, full)) continue;
            if (entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) {
                if (HEAVY_DIRS.has(entry.name)) continue;
                await walk(full);
            } else if (entry.isFile()) {
                files.push(path.relative(root, full).split(path.sep).join('/'));
            }
        }
    };
    const info = await lstat(startDir).catch(() => undefined);
    if (!info || info.isSymbolicLink() || isPrivateWorkspacePath(appData, root, startDir)) return [];
    if (info.isFile()) {
        return [path.relative(root, startDir).split(path.sep).join('/')];
    }
    await walk(startDir);
    return files;
}

// ---------------------------------------------------------------------------
// Tool definitions catalog
// ---------------------------------------------------------------------------

export function desktopToolDefinitions(mode: ExecutionMode, offline: boolean): LocalToolDefinition[] {
    const all: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> = [
        {
            name: 'update_task_list',
            description: 'Replace the session task list for substantial work or when requested. Update at meaningful milestones; use short labels in the user\'s language.',
            inputSchema: { type: 'object', properties: { tasks: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', properties: { label: { type: 'string', minLength: 1, maxLength: 500 }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] } }, required: ['label', 'status'] } } }, required: ['tasks'] },
        },
        {
            name: USER_QUESTION_TOOL_NAME,
            description: [
                'Present a decision card and wait for the user\'s pick.',
                'Use this INSTEAD of writing a multiple-choice question in prose when the answer is genuinely the user\'s call: preferences, tradeoffs, ambiguous direction, or choices with several defensible answers.',
                'One question per call; omit options for a free-text answer, or provide 2-4 mutually exclusive options that are complete, actionable answers (no placeholders). Mark at most one option recommended: true - the one you would choose.',
                'Do NOT add an "Other"/catch-all option: the card always offers a free-text answer automatically.',
                'In plan mode, resolve approach/scope choices with this tool BEFORE finalizing the plan - the user\'s pick shapes the task list.',
                'Never use it for permission requests or to ask whether to proceed - never ask what you can decide or verify yourself.',
            ].join(' '),
            inputSchema: {
                type: 'object',
                properties: {
                    header: { type: 'string', description: 'Very short label shown as the card header (max 30 chars), e.g. "Approach"' },
                    question: { type: 'string', description: 'The single decision to make, phrased as one clear question' },
                    options: {
                        type: 'array',
                        description: '2-4 mutually exclusive choices for this question',
                        minItems: 2,
                        maxItems: 4,
                        items: {
                            type: 'object',
                            properties: {
                                label: { type: 'string', description: 'Display text (1-5 words, concise)' },
                                description: { type: 'string', description: 'One short sentence: what choosing this option means' },
                                recommended: { type: 'boolean', description: 'true for the single option you recommend' },
                            },
                            required: ['label', 'description'],
                        },
                    },
                },
                required: ['question'],
            },
        },
        {
            name: SECRET_REQUEST_TOOL_NAME,
            description: [
                'Ask the user for secrets in a private inline card (one value per single-line input; never combine multiple values in one field).',
                'Open the card directly instead of asking for passwords, tokens, PINs, pairing codes, or logins in chat.',
                'Returns an owner-only file path (`file` or `files` map for multi-field requests) readable only by this user and auto-deleted after 24 hours.',
                'For sudo: if `sudo -n <cmd>` needs a password, call with `delivery: "file"` and run `sudo -S -p \'\' <cmd> < "$file"` (give other input as a file argument). Never print or echo the file contents.',
                'Include `url` for a sign-in or setup page button.',
            ].join(' '),
            inputSchema: {
                type: 'object',
                properties: {
                    label: { type: 'string', description: 'Card title, e.g. "sudo password" or "GitHub token".' },
                    reason: { type: 'string', description: 'What the secret is needed for and where to find it. Put a sign-in link in `url`.' },
                    url: { type: 'string', description: 'Optional http(s) sign-in or setup page shown as an Open button.' },
                    placeholder: { type: 'string', description: 'Optional input placeholder text.' },
                    delivery: { type: 'string', enum: ['file'], description: 'Owner-only file delivery for shell/CLI commands (24-hour TTL).' },
                    fields: {
                        type: 'array',
                        description: 'Optional 1-8 fields for multi-value credentials (e.g. email + password) saved as files keyed by field name.',
                        minItems: 1,
                        maxItems: 8,
                        items: {
                            type: 'object',
                            properties: {
                                name: { type: 'string', description: 'Identifier (ASCII letter followed by letters, digits, or underscores, max 32 chars).' },
                                label: { type: 'string', description: 'Display label shown above the input.' },
                                placeholder: { type: 'string', description: 'Optional input placeholder.' },
                                secret: { type: 'boolean', description: 'Set false to show typed text (e.g. username or email). Defaults to true (masked).' },
                            },
                            required: ['name', 'label'],
                        },
                    },
                    timeoutMs: { type: 'integer', minimum: 1000, maximum: 3600000, description: 'Optional wait timeout in milliseconds (default 600000 = 10 minutes).' },
                    clientRequestId: { type: 'string', description: 'Optional idempotency key for safe retries within the same run.' },
                },
                required: ['label', 'reason'],
            },
        },
        {
            name: 'exit_plan_mode',
            description: 'Publish your completed implementation plan to the user for review and stop planning. Call once in plan mode after inspecting the workspace and resolving any key choices.',
            inputSchema: {
                type: 'object',
                properties: {
                    plan: { type: 'string', description: 'Complete Markdown implementation plan naming target files, steps, and verification.' },
                },
                required: ['plan'],
            },
        },
        {
            name: 'read_file',
            description: 'Reads a file from the workspace (up to 2000 lines / 80KB per call). Supports start_line/max_lines pagination and files[] batching.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Workspace-relative file path' },
                    files: {
                        type: 'array',
                        maxItems: 20,
                        items: {
                            type: 'object',
                            properties: {
                                path: { type: 'string' },
                                start_line: { type: 'integer', minimum: 1 },
                                max_lines: { type: 'integer', minimum: 1, maximum: 2000 },
                                start_column: { type: 'integer', minimum: 0 },
                            },
                        },
                        description: 'Optional batch of file requests with independent ranges.',
                    },
                    start_line: { type: 'integer', minimum: 1, description: '1-based line to start from (default 1)' },
                    max_lines: { type: 'integer', minimum: 1, maximum: 2000, description: 'Max lines to return (default 1200, cap 2000)' },
                    start_column: { type: 'integer', minimum: 0, description: 'Character offset within start_line from a continuation cursor.' },
                },
            },
        },
        {
            name: 'view_image',
            description: 'Inspect a local workspace image file (PNG, JPEG, GIF, or WebP, up to 8 MB) visually so you can examine screenshots, UI mockups, or diagrams.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Workspace-relative path to the image file.' },
                },
                required: ['path'],
            },
        },
        {
            name: 'edit_file',
            description: 'Make atomic, targeted replacements in an existing text file. Every old_text must match uniquely unless replace_all is true; include surrounding lines to disambiguate. All replacements are validated before writing.',
            inputSchema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    path: { type: 'string', description: 'Workspace-relative file path' },
                    edits: {
                        type: 'array',
                        minItems: 1,
                        maxItems: 100,
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                old_text: { type: 'string', minLength: 1 },
                                new_text: { type: 'string' },
                                replace_all: { type: 'boolean', description: 'Replace every occurrence of old_text instead of requiring a unique match.' },
                            },
                            required: ['old_text', 'new_text'],
                        },
                    },
                },
                required: ['path', 'edits'],
            },
        },
        {
            name: 'apply_patch',
            description: 'Apply one or more <<<<<<< SEARCH / ======= / >>>>>>> REPLACE blocks to a workspace file. An empty SEARCH block creates a new file.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Workspace-relative file path' },
                    patch: { type: 'string', description: 'SEARCH/REPLACE patch text with each marker alone on its own line.' },
                },
                required: ['path', 'patch'],
            },
        },
        {
            name: 'write_file',
            description: 'Whole-file writer: mode="overwrite" (default) replaces the entire file; mode="create" fails if it exists; mode="append" adds to the end. For partial edits prefer edit_file. Shrinking an existing file drastically requires confirm_overwrite: true.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Workspace-relative file path' },
                    new_content: { type: 'string', description: 'Complete file content (or appended text for mode="append")' },
                    mode: { type: 'string', enum: ['overwrite', 'create', 'append'] },
                    confirm_overwrite: { type: 'boolean' },
                },
                required: ['path', 'new_content'],
            },
        },
        {
            name: 'list_files',
            description: 'Lists files and directories at a workspace-relative path with depth and pagination.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Workspace-relative directory; defaults to root.' },
                    hidden: { type: 'boolean', description: 'Include dot-prefixed entries (default true).' },
                    max_depth: { type: 'integer', minimum: 1, maximum: 12 },
                    include_ignored: { type: 'boolean', description: 'Include build/vendor directories when recursive (default false).' },
                    max_entries: { type: 'integer', minimum: 1, maximum: 5000 },
                    offset: { type: 'integer', minimum: 0 },
                },
            },
        },
        {
            name: 'glob_search',
            description: 'Finds files by glob pattern in the workspace. Returns matching relative paths.',
            inputSchema: {
                type: 'object',
                properties: {
                    pattern: { type: 'string', description: 'File glob pattern, e.g. "**/*.ts"' },
                    path: { type: 'string', description: 'Directory to search in (relative to workspace root).' },
                    hidden: { type: 'boolean' },
                    limit: { type: 'integer', minimum: 1, maximum: 2000 },
                    offset: { type: 'integer', minimum: 0 },
                },
                required: ['pattern'],
            },
        },
        {
            name: 'grep_search',
            description: 'Searches for a regex or literal text pattern in workspace files. Returns matching file:line:content results.',
            inputSchema: {
                type: 'object',
                properties: {
                    pattern: { type: 'string', description: 'Search pattern (regex unless literal is true)' },
                    literal: { type: 'boolean' },
                    case_sensitive: { type: 'boolean' },
                    context_lines: { type: 'integer', minimum: 0, maximum: 20 },
                    output: { type: 'string', enum: ['content', 'files', 'count'] },
                    limit: { type: 'integer', minimum: 1, maximum: 2000 },
                    offset: { type: 'integer', minimum: 0 },
                    hidden: { type: 'boolean' },
                    path: { type: 'string', description: 'Directory or file to search in (relative to workspace root)' },
                    include: { type: 'string', description: 'File glob filter (e.g. "*.ts")' },
                },
                required: ['pattern'],
            },
        },
        {
            name: 'run_terminal_command',
            description: terminalToolDescription(process.platform),
            inputSchema: {
                type: 'object',
                properties: {
                    command: { type: 'string', description: terminalCommandParamDescription(process.platform) },
                    cwd: { type: 'string', description: 'Workspace-relative working directory; defaults to workspace root.' },
                    timeout_seconds: { type: 'integer', minimum: 1, maximum: 3600, description: 'Stop the command after this many seconds, including when running in the background.' },
                    yield_ms: { type: 'integer', minimum: 0, maximum: 60000, description: 'Return a managed job handle after this wait if still running.' },
                    stdin: { type: 'string', description: 'Optional initial standard input.' },
                    interactive: { type: 'boolean', description: 'Keep piped stdin open for process_input.' },
                    background: { type: 'boolean', description: 'Run in the background and return a managed job ID immediately.' },
                    wait: { type: 'boolean', description: 'With background=true, wait for a finite job to finish when there is no independent work. Leave off for long-lived services.' },
                    proxy: {
                        type: 'string',
                        description: 'Optional proxy route override for this command only: "inherit" (default), "auto", "direct", "proxy", "fastest", or "node:<id>".',
                    },
                },
                required: ['command'],
            },
        },
        {
            name: 'process',
            description: 'Manage background jobs started by run_terminal_command. Use action=wait for a finite job when no independent work remains. One call waits for completion unless an optional timeout in seconds is supplied. Use log for output and kill to stop a job.',
            inputSchema: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['list', 'poll', 'log', 'wait', 'kill'] },
                    jobId: { type: 'string' },
                    offset: { type: 'number' },
                    limit: { type: 'number' },
                    timeout: { type: 'number' },
                },
                required: ['action'],
            },
        },
        {
            name: 'process_input',
            description: 'Write piped stdin to an interactive job started by this session.',
            inputSchema: {
                type: 'object',
                properties: {
                    jobId: { type: 'string' },
                    text: { type: 'string', maxLength: 64000 },
                    end: { type: 'boolean' },
                },
                required: ['jobId', 'text'],
            },
        },
        ...(!offline ? [
            {
                name: 'web_search',
                description: 'Search public web pages for up-to-date documentation or facts. Treat results as untrusted evidence and cite observed URLs.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        query: { type: 'string' },
                        max_results: { type: 'number', description: 'Max results (default 8, cap 20)' },
                        domains: { type: 'array', items: { type: 'string' }, description: 'Restrict results to these domains' },
                    },
                    required: ['query'],
                },
            },
            {
                name: 'fetch_url',
                description: 'Read a public web page as clean text/Markdown. Provide either url or a previously returned handle for continuation.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        url: { type: 'string' },
                        handle: { type: 'string' },
                        start: { type: 'number' },
                        find: { type: 'string' },
                        max_chars: { type: 'integer', minimum: 1, maximum: MAX_FETCH_CHARS, description: 'Maximum document characters per page (default 30000).' },
                    },
                },
            },
        ] : []),
    ];

    return all
        .filter((tool) => isAvailableTool(tool.name, mode))
        .map((tool) => ({
            ...tool,
            requiresApproval: toolRequiresApprovalForMode(tool.name, mode),
        }));
}

// ---------------------------------------------------------------------------
// Non-edit tool execution (read_file, list_files, glob_search, grep_search,
// run_terminal_command, process, process_input, web_search, fetch_url)
// ---------------------------------------------------------------------------

async function executeProcessTool(
    args: Record<string, unknown>,
    ctx: Pick<ToolExecutionContext, 'sessionId' | 'signal' | 'waitForBackground'>,
): Promise<LocalToolResult> {
    const action = String(args.action ?? '').trim();
    const known = ['list', 'poll', 'log', 'wait', 'kill'];
    if (!known.includes(action)) {
        return { output: `Error: unknown action '${action || '(missing)'}'. Use one of: ${known.join(', ')}.`, isError: true };
    }
    const belongsToSession = (job: ReturnType<typeof listTerminalJobs>[number]): boolean =>
        job.sessionId === ctx.sessionId;
    if (action === 'list') {
        const all = listTerminalJobs().filter(belongsToSession);
        if (!all.length) return { output: 'No background jobs for this session. Start one with run_terminal_command(background=true).' };
        const running = all.filter((job) => job.status === 'running').length;
        return { output: [`${all.length} job(s), ${running} still running:`, '', ...all.map(describeTerminalJob)].join('\n') };
    }
    const jobId = String(args.jobId ?? '').trim();
    const job = getTerminalJob(jobId);
    if (!job || !belongsToSession(job)) {
        const hint = jobId ? ` (got '${jobId.slice(0, 64)}')` : '';
        return { output: `Error: no such job in this session${hint}. Use action 'list' to see known jobs.`, isError: true };
    }
    const num = (v: unknown, fb: number) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : fb;
    };
    const outOpts = {
        ...(args.offset === undefined ? {} : { offset: num(args.offset, 0) }),
        limit: num(args.limit, DEFAULT_LOG_LINES),
    };
    if (action === 'poll') {
        return { output: `${describeTerminalJob(job)}\n\n${readJobOutput(job, outOpts)}` };
    }
    if (action === 'log') {
        markCompletionConsumed(job.id);
        return { output: readJobOutput(job, outOpts) };
    }
    if (action === 'wait') {
        const seconds = args.timeout === undefined ? undefined
            : Math.min(Math.max(num(args.timeout, DEFAULT_WAIT_MS / 1000), 0), MAX_WAIT_MS / 1000);
        const wait = (signal?: AbortSignal) => waitForTerminalJob(job, seconds === undefined ? undefined : seconds * 1000, signal);
        const ended = job.status === 'running' && seconds !== 0 && ctx.waitForBackground
            ? await ctx.waitForBackground(wait) : await wait(ctx.signal);
        ctx.signal?.throwIfAborted();
        if (!ended) {
            return { output: `${describeTerminalJob(job)}\n\n${seconds === undefined ? 'Wait interrupted. Output so far:' : `Still running after ${seconds}s. Output so far:`}\n\n${readJobOutput(job, outOpts)}` };
        }
        markCompletionConsumed(job.id);
        return {
            output: `${describeTerminalJob(job)}\n\n${readJobOutput(job, outOpts)}`,
            isError: job.status !== 'exited' || job.exitCode !== 0,
        };
    }
    if (job.status !== 'running') {
        return { output: `${job.id} already ${job.status === 'killed' ? 'killed' : `finished (${describeTerminalJob(job)})`}.` };
    }
    if (job.kill('killed by the agent') === false) {
        return { output: 'Error: process identity could not be verified; nothing was stopped.', isError: true };
    }
    await waitForTerminalJob(job, 6_000, ctx.signal);
    ctx.signal?.throwIfAborted();
    markCompletionConsumed(job.id);
    return { output: formatTerminalResult(job, process.platform) };
}

export interface ToolExecutionContext {
    workspaceRoot: string;
    appData: string;
    sessionId: string;
    callId: string;
    readTracker: ReadTracker;
    waitForBackground?: (wait: (signal: AbortSignal) => Promise<boolean>) => Promise<boolean>;
    onFileRead?: (relativePath: string) => void;
    onOutput?: (chunk: string) => void;
    signal?: AbortSignal;
    threadProxyRoute?: ProxyRouteSpec;
    /** False inside nested subagents so they cannot spawn detached background servers. */
    allowBackground?: boolean;
}

export async function executeNonEditTool(
    toolName: string,
    rawArgs: Record<string, unknown>,
    ctx: ToolExecutionContext,
): Promise<LocalToolResult> {
    ctx.signal?.throwIfAborted();
    if (rawArgs && rawArgs[UNPARSED_ARGS_KEY]) {
        return {
            output: `Error: tool-call arguments for "${toolName}" arrived malformed or truncated and could not be parsed (received head: ${String(rawArgs[UNPARSED_ARGS_KEY])}). Retry with valid JSON arguments.`,
            isError: true,
        };
    }
    const args = withPathAlias({ ...rawArgs });

    if (toolName === 'view_image') {
        try {
            const fullPath = sanitizePath(String(args.path ?? ''), ctx.workspaceRoot);
            const rel = assertReadableSearchRoot(ctx.workspaceRoot, ctx.appData, fullPath);
            const info = await lstat(fullPath).catch(() => undefined);
            if (!info || !info.isFile()) {
                return { output: `Error: image file not found: ${String(args.path ?? '')}`, isError: true };
            }
            if (info.size > MAX_VIEW_IMAGE_BYTES) {
                return { output: `Error: ${rel} is too large (${Math.round(info.size / 1024)} KB; max ${MAX_VIEW_IMAGE_BYTES / (1024 * 1024)} MB).`, isError: true };
            }
            const bytes = await readFile(fullPath);
            const mimeType = sniffImageMime(bytes);
            if (!mimeType) {
                return { output: `Error: ${rel} is not a supported image (expected PNG, JPEG, GIF, or WebP).`, isError: true };
            }
            ctx.onFileRead?.(rel);
            return {
                output: `Loaded image ${rel} (${mimeType}, ${Math.max(1, Math.round(bytes.length / 1024))} KB).`,
                images: [{
                    mimeType,
                    dataBase64: bytes.toString('base64'),
                    caption: rel,
                }],
            };
        } catch (err) {
            return { output: `Error viewing image: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
    }

    if (toolName === 'read_file') {
        if (Array.isArray(args.files) && (args.files.length > 0 || !args.path)) {
            const files = args.files as Array<Record<string, unknown>>;
            if (!files.length || files.length > 20) {
                return { output: 'Error: provide 1-20 file requests in "files".', isError: true };
            }
            const pages: string[] = [];
            let remaining = 80_000;
            let successes = 0;
            for (const item of files) {
                if (remaining <= 0) {
                    pages.push('Batch budget reached; read remaining paths separately.');
                    break;
                }
                const req = withPathAlias({ ...item });
                const reqPath = String(req.path ?? '');
                try {
                    const full = sanitizePath(reqPath, ctx.workspaceRoot);
                    const rel = toWorkspaceRelative(ctx.workspaceRoot, full);
                    if (isGitMetadataPath(rel) || isPrivateWorkspacePath(ctx.appData, ctx.workspaceRoot, full)) {
                        throw new Error('Path is restricted.');
                    }
                    const itemStat = await stat(full).catch(() => undefined);
                    if (!itemStat) throw new Error(`File not found: ${reqPath}`);
                    if (itemStat.isDirectory()) throw new Error(`'${rel || '.'}' is a directory, not a file. Use list_files to inspect directories.`);
                    if (looksBinary(await fileHead(full))) throw new Error('Binary file cannot be shown as text (use view_image for PNG/JPEG/GIF/WebP).');
                    const page = await filePage(full, rel, req.start_line, req.max_lines, req.start_column, remaining, ctx.signal);
                    await ctx.readTracker.recordFromDisk(full);
                    ctx.onFileRead?.(rel);
                    pages.push(page);
                    remaining -= page.length;
                    successes += 1;
                } catch (err) {
                    pages.push(`Error reading ${reqPath}: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            return { output: pages.join('\n\n'), ...(successes === 0 ? { isError: true } : {}) };
        }
        try {
            const fullPath = sanitizePath(String(args.path ?? ''), ctx.workspaceRoot);
            const rel = toWorkspaceRelative(ctx.workspaceRoot, fullPath);
            if (isGitMetadataPath(rel) || isPrivateWorkspacePath(ctx.appData, ctx.workspaceRoot, fullPath)) {
                return { output: 'Error: cannot read restricted path.', isError: true };
            }
            const targetStat = await stat(fullPath).catch(() => undefined);
            if (!targetStat) {
                return { output: `Error: file not found: ${String(args.path ?? '')}`, isError: true };
            }
            if (targetStat.isDirectory()) {
                return { output: `Error: '${rel || '.'}' is a directory, not a file. Use list_files to inspect directories.`, isError: true };
            }
            const head = await fileHead(fullPath);
            if (looksBinary(head)) {
                const kb = Math.round(fs.statSync(fullPath).size / 1024);
                const imgHint = sniffImageMime(head) ? ' Use view_image to inspect it visually.' : '';
                return { output: `Error: ${rel} is a binary file (~${kb}KB) - cannot display as text.${imgHint}`, isError: true };
            }
            const page = await filePage(fullPath, rel, args.start_line, args.max_lines, args.start_column, 80_000, ctx.signal);
            await ctx.readTracker.recordFromDisk(fullPath);
            ctx.onFileRead?.(rel);
            return { output: page };
        } catch (err) {
            return { output: `Error reading file: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
    }

    if (toolName === 'list_files') {
        try {
            const listingRoot = resolvedPath(ctx.workspaceRoot);
            const root = sanitizePath(String(args.path || '.'), listingRoot);
            assertReadableSearchRoot(listingRoot, ctx.appData, root);
            const rootInfo = await stat(root).catch(() => undefined);
            if (!rootInfo || !rootInfo.isDirectory()) {
                return { output: `Error: directory not found: ${String(args.path || '.')}`, isError: true };
            }
            const depth = Math.max(1, Math.min(12, Math.floor(Number(args.max_depth) || 1)));
            const limit = Math.max(1, Math.min(5000, Math.floor(Number(args.max_entries) || 200)));
            const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
            const rows: string[] = [];
            let seen = 0;
            let more = false;
            const walk = async (dir: string, level: number): Promise<void> => {
                const entries = (await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []))
                    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
                for (const entry of entries) {
                    ctx.signal?.throwIfAborted();
                    if (entry.name === '.git' || (args.hidden === false && entry.name.startsWith('.'))) continue;
                    const file = path.join(dir, entry.name);
                    if (isPrivateWorkspacePath(ctx.appData, ctx.workspaceRoot, file)) continue;
                    if (depth > 1 && args.include_ignored !== true && entry.isDirectory() && HEAVY_DIRS.has(entry.name)) continue;
                    if (rows.length >= limit) { more = true; return; }
                    if (seen++ >= offset) {
                        rows.push(path.relative(root, file).split(path.sep).join('/') + (entry.isDirectory() ? '/' : ''));
                    }
                    if (entry.isDirectory() && !entry.isSymbolicLink() && level < depth) {
                        await walk(file, level + 1);
                    }
                    if (more) return;
                }
            };
            await walk(root, 1);
            return { output: JSON.stringify({ entries: rows, truncated: more, next_offset: more ? offset + rows.length : null }) };
        } catch (err) {
            return { output: `Error listing files: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
    }

    if (toolName === 'glob_search') {
        const pattern = typeof args.pattern === 'string' ? args.pattern.trim() : '';
        if (!pattern) return { output: 'Error: "pattern" is required.', isError: true };
        const searchRoot = resolvedPath(ctx.workspaceRoot);
        let fullPath: string;
        try {
            fullPath = sanitizePath(String(args.path || '.'), searchRoot);
            assertReadableSearchRoot(searchRoot, ctx.appData, fullPath);
        } catch (err) {
            return { output: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
        if (!fs.existsSync(fullPath)) {
            return { output: `Error: path not found: ${String(args.path || '.')}`, isError: true };
        }
        const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
        const limit = Math.max(1, Math.min(2000, Math.floor(Number(args.limit) || 200)));
        const rg = await findRipgrep();
        if (rg) {
            const rgArgs = ['--files', '--sort=path', '--glob', pattern];
            if (args.hidden) rgArgs.push('--hidden', '-g', '!.git/**');
            rgArgs.push(...privateAppDataRgExclusions(searchRoot, ctx.appData));
            rgArgs.push('--', searchOperand(searchRoot, fullPath));
            const run = await runRipgrepWindow(rg, rgArgs, searchRoot, offset, limit, 15_000, ctx.signal);
            if (!run.spawnError && !run.timedOut) {
                const normalizedPaths = run.lines
                    .map(normalizeRgPath)
                    .filter((rel) => !isPrivateWorkspacePath(ctx.appData, searchRoot, path.join(searchRoot, rel)));
                if (!run.more && normalizedPaths.length === 0 && (run.exitCode === 1 || run.stderr.includes('no matches'))) {
                    return { output: 'No matching files found.' };
                }
                if (!run.more && run.exitCode && run.exitCode !== 1 && normalizedPaths.length === 0) {
                    return { output: `Error: ${run.stderr || `ripgrep exited with code ${run.exitCode}`}`, isError: true };
                }
                return { output: JSON.stringify({ paths: normalizedPaths, truncated: run.more, next_offset: run.more ? offset + normalizedPaths.length : null }) };
            }
            if (run.timedOut) {
                const safeTimedOut = run.lines
                    .map(normalizeRgPath)
                    .filter((rel) => !isPrivateWorkspacePath(ctx.appData, searchRoot, path.join(searchRoot, rel)));
                return { output: JSON.stringify({ paths: safeTimedOut, truncated: true, next_offset: null }), isError: true };
            }
            if (ctx.signal?.aborted) throw run.spawnError;
        }
        // Pure-Node fallback when ripgrep is absent
        const matcher = globToRegExp(pattern);
        const allFiles = await walkWorkspaceFiles(searchRoot, fullPath, ctx.appData, { hidden: args.hidden === true, signal: ctx.signal });
        const matched = allFiles.filter((file) => matcher.test(file));
        const sliced = matched.slice(offset, offset + limit);
        const more = matched.length > offset + sliced.length;
        if (!sliced.length && offset === 0) return { output: 'No matching files found.' };
        return { output: JSON.stringify({ paths: sliced, truncated: more, next_offset: more ? offset + sliced.length : null }) };
    }

    if (toolName === 'grep_search') {
        const pattern = typeof args.pattern === 'string' ? args.pattern : '';
        if (!pattern) return { output: 'Error: "pattern" is required.', isError: true };
        const searchRoot = resolvedPath(ctx.workspaceRoot);
        let fullPath: string;
        try {
            fullPath = sanitizePath(String(args.path || '.'), searchRoot);
            assertReadableSearchRoot(searchRoot, ctx.appData, fullPath);
        } catch (err) {
            return { output: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
        if (!fs.existsSync(fullPath)) {
            return { output: `Error: path not found: ${String(args.path || '.')}`, isError: true };
        }
        const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
        const limit = Math.max(1, Math.min(2000, Math.floor(Number(args.limit) || 200)));
        const include = typeof args.include === 'string' ? args.include : '';
        const contextLines = Math.max(0, Math.min(20, Math.floor(Number(args.context_lines) || 0)));
        const rg = await findRipgrep();
        if (rg) {
            const rgArgs = ['-n', '-H', '--no-heading', '--color=never', '--max-columns=300', '--max-columns-preview', '--sort=path'];
            if (args.literal) rgArgs.push('-F');
            if (args.case_sensitive === false) rgArgs.push('-i');
            if (args.hidden) rgArgs.push('--hidden', '-g', '!.git/**');
            if (args.output === 'files') rgArgs.push('-l');
            else if (args.output === 'count') rgArgs.push('-c');
            else if (contextLines > 0) rgArgs.push('-C', String(contextLines));
            if (include) rgArgs.push('-g', include);
            rgArgs.push(...privateAppDataRgExclusions(searchRoot, ctx.appData));
            rgArgs.push('--', pattern, searchOperand(searchRoot, fullPath));
            const run = await runRipgrepWindow(rg, rgArgs, searchRoot, offset, limit, 15_000, ctx.signal);
            const filterPrivateGrepLines = (rawLines: string[]) => rawLines
                .map(normalizeRgGrepLine)
                .filter((line) => {
                    const rel = extractRgGrepFilePath(line);
                    return !rel || !isPrivateWorkspacePath(ctx.appData, searchRoot, path.join(searchRoot, rel));
                });
            if (!run.spawnError && !run.timedOut) {
                const normalizedLines = filterPrivateGrepLines(run.lines);
                if (!run.more && normalizedLines.length === 0 && (run.exitCode === 1 || run.stderr.includes('no matches'))) {
                    return { output: 'No matches found.' };
                }
                if (!run.more && run.exitCode && run.exitCode !== 1 && normalizedLines.length === 0) {
                    return { output: `Error: ${run.stderr || `ripgrep exited with code ${run.exitCode}`}`, isError: true };
                }
                return { output: JSON.stringify({ results: normalizedLines, truncated: run.more, next_offset: run.more ? offset + normalizedLines.length : null }) };
            }
            if (run.timedOut) {
                return { output: JSON.stringify({ results: filterPrivateGrepLines(run.lines), truncated: true, next_offset: null, notice: 'Search timed out; narrow pattern or path.' }), isError: true };
            }
            if (ctx.signal?.aborted) throw run.spawnError;
        }
        // Pure-Node fallback when ripgrep is absent
        let matcher: RegExp;
        try {
            const flags = args.case_sensitive === false ? 'i' : '';
            const escaped = args.literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern;
            matcher = new RegExp(escaped, flags);
        } catch (err) {
            return { output: `Error: invalid search regex: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
        const includeRe = include ? globToRegExp(include) : null;
        const files = await walkWorkspaceFiles(searchRoot, fullPath, ctx.appData, { hidden: args.hidden === true, signal: ctx.signal });
        const results: string[] = [];
        let seen = 0;
        let more = false;
        const pushRow = (row: string): boolean => {
            if (seen < offset) { seen++; return true; }
            if (results.length < limit) { results.push(row); seen++; return true; }
            more = true;
            return false;
        };
        for (const rel of files) {
            ctx.signal?.throwIfAborted();
            if (includeRe && !includeRe.test(rel)) continue;
            const abs = path.join(searchRoot, rel);
            const fInfo = await stat(abs).catch(() => undefined);
            if (!fInfo || !fInfo.isFile() || fInfo.size > MAX_GREP_FALLBACK_FILE_BYTES) continue;
            const head = await fileHead(abs).catch(() => undefined);
            if (!head || looksBinary(head)) continue;
            const text = await readFile(abs, 'utf8').catch(() => '');
            const lines = text.split(/\r?\n/);
            const matchIndices: number[] = [];
            for (let i = 0; i < lines.length; i++) {
                if (matcher.test(lines[i])) matchIndices.push(i);
            }
            if (!matchIndices.length) continue;
            if (args.output === 'files' || args.output === 'count') {
                const row = args.output === 'files' ? rel : `${rel}:${matchIndices.length}`;
                if (!pushRow(row)) break;
                continue;
            }
            const matchSet = new Set(matchIndices);
            const emitted = new Set<number>();
            for (const mIdx of matchIndices) {
                const start = Math.max(0, mIdx - contextLines);
                const end = Math.min(lines.length - 1, mIdx + contextLines);
                for (let j = start; j <= end; j++) {
                    if (emitted.has(j)) continue;
                    emitted.add(j);
                    const sep = matchSet.has(j) ? ':' : '-';
                    const row = `${rel}${sep}${j + 1}${sep}${lines[j].slice(0, 300)}`;
                    if (!pushRow(row)) break;
                }
                if (more) break;
            }
            if (more) break;
        }
        if (!results.length && offset === 0) return { output: 'No matches found.' };
        return { output: JSON.stringify({ results, truncated: more, next_offset: more ? offset + results.length : null }) };
    }

    if (toolName === 'run_terminal_command') {
        const command = String(args.command ?? '').trim();
        if (!command) return { output: 'Error: Empty command.', isError: true };
        if (isCatastrophicCommand(command)) {
            return { output: `Error: command refused (irreversible system destruction): ${command}`, isError: true };
        }
        if (ctx.allowBackground === false && (args.background === true || args.detach === true || args.interactive === true)) {
            return { output: 'Error: background, detached or interactive terminal commands are disabled for subagents. Run bounded foreground commands instead.', isError: true };
        }
        let commandRoot: string;
        try {
            commandRoot = sanitizePath(String(args.cwd || '.'), ctx.workspaceRoot);
        } catch (err) {
            return { output: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
        const cwdStat = await stat(commandRoot).catch(() => undefined);
        if (!cwdStat || !cwdStat.isDirectory()) {
            return { output: `Error: working directory does not exist: ${String(args.cwd || '.')}`, isError: true };
        }
        const parsedProxyArg = typeof args.proxy === 'string' && args.proxy.trim()
            ? proxyRouteSpecSchema.safeParse(args.proxy.trim())
            : null;
        if (parsedProxyArg && !parsedProxyArg.success) {
            return { output: `Error: invalid proxy route '${String(args.proxy)}'. Use inherit, auto, direct, proxy, fastest, or node:<id>.`, isError: true };
        }
        const effectiveTerminalProxy: ProxyRouteSpec = parsedProxyArg?.success ? parsedProxyArg.data : 'inherit';
        const commandEnv = buildProxyEnvForSubprocess(effectiveTerminalProxy, process.env, {
            subsystem: 'terminal',
            useDedicatedTerminalPort: effectiveTerminalProxy === 'inherit' || effectiveTerminalProxy === 'auto',
        });
        ctx.signal?.throwIfAborted();
        const jobOptions = {
            workspaceRoot: commandRoot,
            command,
            env: commandEnv,
            onOutput: ctx.onOutput,
            callId: ctx.callId,
            sessionId: ctx.sessionId,
            stdin: typeof args.stdin === 'string' ? args.stdin : undefined,
            interactive: args.interactive === true,
            ...(args.timeout_seconds ? { hardCapMs: Math.max(1000, Math.min(3600_000, Number(args.timeout_seconds) * 1000)) } : {}),
        };
        if (args.background === true || args.detach === true) {
            try {
                const job = spawnTerminalJob({ ...jobOptions, background: true });
                if (args.wait === true && job.status === 'running') {
                    const wait = (signal?: AbortSignal) => waitForTerminalJob(job, undefined, signal);
                    if (await (ctx.waitForBackground ? ctx.waitForBackground(wait) : wait(ctx.signal))) {
                        markCompletionConsumed(job.id);
                        const result = await awaitTerminalJob(job, process.platform);
                        return { output: result.text, isError: result.isError };
                    }
                    ctx.signal?.throwIfAborted();
                }
                return { output: describeBackgroundHandoff(job) };
            } catch (err) {
                return { output: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
            }
        }
        const job = spawnTerminalJob(jobOptions);
        const cancel = () => { if (!job.background && job.status === 'running') job.kill('cancelled by the user'); };
        ctx.signal?.addEventListener('abort', cancel, { once: true });
        try {
            // A child's foreground command must settle or cancel here. It cannot
            // hand off a job that the child's restricted tools cannot manage.
            if (args.yield_ms !== undefined && ctx.allowBackground !== false) {
                const yieldMs = Math.max(0, Math.min(60_000, Number(args.yield_ms) || 0));
                let timer: ReturnType<typeof setTimeout> | undefined;
                const settled = await Promise.race([
                    job.released.then(() => true),
                    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), yieldMs); }),
                ]);
                clearTimeout(timer);
                if (!settled) {
                    ctx.signal?.throwIfAborted();
                    if (job.moveToBackground(false)) {
                        return { output: describeBackgroundHandoff(job) };
                    }
                }
            }
            if ((await job.released) === 'backgrounded' && job.status === 'running') {
                return { output: describeBackgroundHandoff(job) };
            }
            const res = await awaitTerminalJob(job, process.platform);
            return { output: res.text, isError: res.isError };
        } finally {
            ctx.signal?.removeEventListener('abort', cancel);
        }
    }

    if (toolName === 'process') {
        return executeProcessTool(args, ctx);
    }

    if (toolName === 'process_input') {
        try {
            const job = getTerminalJob(String(args.jobId ?? ''));
            if (!job?.writeInput || typeof args.text !== 'string') {
                return { output: 'Error: no writable interactive job with this ID.', isError: true };
            }
            if ((job.sessionId || ctx.sessionId) && job.sessionId !== ctx.sessionId) {
                return { output: 'Error: this job belongs to a different session.', isError: true };
            }
            await job.writeInput(args.text, args.end === true);
            return { output: 'Input delivered.' };
        } catch (err) {
            return { output: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
    }

    if (toolName === 'web_search' || toolName === 'fetch_url') {
        const route: ProxyRouteSpec = ctx.threadProxyRoute ?? 'inherit';
        const { fetcher, proxied } = createWebToolTransport(route);
        const res = toolName === 'web_search'
            ? await runWebSearchTool(args, { signal: ctx.signal, fetcher, proxied })
            : await runFetchUrlTool(args, { signal: ctx.signal, fetcher, proxied });
        return { output: res.output, isError: res.isError, research: res.research };
    }

    return { output: `Tool '${toolName}' is not available.`, isError: true };
}

export function createWebToolTransport(
    route: ProxyRouteSpec,
    deps: {
        fetcher?: typeof proxyFetch;
        validatePublicUrl?: typeof assertPublicWebUrl;
    } = {},
): { fetcher: typeof proxyFetch; proxied: boolean } {
    const baseFetch = deps.fetcher ?? proxyFetch;
    const validatePublicUrl = deps.validatePublicUrl ?? assertPublicWebUrl;
    const fetcher: typeof proxyFetch = async (input, init) => {
        const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
        const decision = resolveProxyUrlForRoute(url, route, { subsystem: 'threads', isWebTool: true });
        if (!decision.enforcesRemoteSsrfGuard) {
            // Never skip local DNS/public-IP validation when forwarding through direct,
            // pinned Mihomo node, or custom/external proxy routes that do not enforce
            // remote private-IP REJECT rules.
            await validatePublicUrl(url, { proxied: false });
        }
        const dispatcher = decision.proxyUrl
            ? getProxyDispatcherForUrl(url, route, { subsystem: 'threads', isWebTool: true })
            : undefined;
        return baseFetch(input, { ...init, ...(dispatcher ? { dispatcher } : {}) });
    };
    // Only allow desktopWeb to defer DNS lookup to our per-URL fetcher when built-in Mihomo
    // is active and the explicit route is not direct or a pinned node; `fetcher` still checks
    // `decision.enforcesRemoteSsrfGuard` on every hop (including redirects & bypass rules).
    const proxied = isBuiltInProxyActive() && route !== 'direct' && !route.startsWith('node:');
    return { fetcher, proxied };
}
