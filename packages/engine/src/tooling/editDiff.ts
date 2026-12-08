/**
 * Pure before/after diff reconstruction, marker patch application, and EOL preservation.
 * Ported from ~/Projects/xratu/src/editDiff.ts (zero editor dependencies).
 */

import { parsePatchBlocks, repairPatchMarkers } from './paths';

export interface EditDiffPayload {
    path: string;
    before: string;
    after: string;
}

const BLOCK_SEP = '\n\n';
const CLIP_MARKERS = /… \[\+(?:\d+ chars truncated|[^\]]*trimmed in history replay[^\]]*)\]/g;

export function preserveEol(original: string, updated: string): string {
    const crlf = original.includes('\r\n');
    return crlf ? updated.replace(/\r?\n/g, '\r\n') : updated.replace(/\r\n/g, '\n');
}

export function editDiffFromArgs(
    tool: string | undefined,
    argsText: string,
    resultText?: string,
): EditDiffPayload | null {
    let args: Record<string, unknown> | null = null;
    try {
        const parsed: unknown = JSON.parse(argsText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>;
        }
    } catch {
        // Fall through to raw marker patch handling.
    }
    if (!args) {
        return argsText.includes('<<<<<<<') ? patchDiff('', argsText) : null;
    }
    const path = typeof args.path === 'string' ? args.path : '';
    const toolName = tool ?? '';

    if (toolName === 'edit_file' && Array.isArray(args.edits) && args.edits.length) {
        const blocks = args.edits as Array<{ old_text?: unknown; new_text?: unknown } | null>;
        if (blocks.every(edit => typeof edit?.old_text === 'string' && typeof edit.new_text === 'string')) {
            return {
                path,
                before: blocks.map(edit => stripClips(edit!.old_text as string)).join(BLOCK_SEP),
                after: blocks.map(edit => stripClips(edit!.new_text as string)).join(BLOCK_SEP),
            };
        }
    }
    if (typeof args.patch === 'string') return patchDiff(path, args.patch);
    if (typeof args.old_str === 'string') {
        return {
            path,
            before: stripClips(args.old_str),
            after: stripClips(typeof args.new_str === 'string' ? args.new_str : ''),
        };
    }
    const content =
        typeof args.new_content === 'string' ? args.new_content
            : typeof args.content === 'string' ? args.content : null;
    if (content !== null && (toolName === '' || /^(edit|write|create)_file$/.test(toolName))) {
        const mode = typeof args.mode === 'string' ? args.mode : '';
        const created = mode === 'create' || /Successfully created/.test(resultText ?? '');
        if (created) return { path, before: '', after: stripClips(content) };
        return null;
    }
    return null;
}

function patchDiff(path: string, patchText: string): EditDiffPayload | null {
    try {
        const repaired = repairPatchMarkers(patchText);
        const blocks = parsePatchBlocks(repaired.patch);
        if (blocks.length === 0) return null;
        const allEmpty = blocks.every((b) => !b.search);
        return {
            path,
            before: allEmpty ? '' : blocks.map((b) => stripClips(b.search)).join(BLOCK_SEP),
            after: blocks.map((b) => stripClips(b.replace)).join(BLOCK_SEP),
        };
    } catch {
        return null;
    }
}

function stripClips(text: string): string {
    return text.replace(CLIP_MARKERS, '');
}

export const MAX_DIFF_LCS_CELLS = 4_000_000;

export function applyMarkerPatch(content: string, patch: string): string | null {
    let blocks: Array<{ search: string; replace: string }>;
    try {
        blocks = parsePatchBlocks(repairPatchMarkers(patch).patch);
    } catch {
        return null;
    }
    if (blocks.length === 0) return null;
    if (blocks.every((b) => !b.search)) {
        return blocks.map((b) => b.replace).join('\n');
    }
    let out = content;
    for (const { search, replace } of blocks) {
        if (out.split(search).length - 1 === 1) {
            out = out.replace(search, () => replace);
            continue;
        }
        const sLines = search.split('\n');
        const cLines = out.split('\n');
        let at = -1;
        let matches = 0;
        for (let i = 0; i <= cLines.length - sLines.length; i++) {
            let match = true;
            for (let j = 0; j < sLines.length; j++) {
                if (cLines[i + j].trimEnd() !== sLines[j].trimEnd()) { match = false; break; }
            }
            if (match) { at = i; matches++; }
        }
        if (at < 0 || matches !== 1) return null;
        cLines.splice(at, sLines.length, ...replace.split('\n'));
        out = cLines.join('\n');
    }
    return out;
}

export interface DiffHunk {
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
    removedLines: string[];
    addedLines: string[];
}

const MAX_MYERS_EDIT_DISTANCE = 1500;

function computeMyersChanges(
    oldLines: readonly string[],
    newLines: readonly string[],
): Array<{ type: 'keep' | 'remove' | 'add'; oldIdx: number; newIdx: number }> | null {
    const m = oldLines.length;
    const n = newLines.length;
    const maxD = Math.min(m + n, MAX_MYERS_EDIT_DISTANCE);
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace: Int32Array[] = [];

    let foundD = -1;
    for (let d = 0; d <= maxD; d++) {
        trace.push(v.slice(offset - d, offset + d + 1));
        for (let k = -d; k <= d; k += 2) {
            let x: number;
            if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
                x = v[offset + k + 1];
            } else {
                x = v[offset + k - 1] + 1;
            }
            let y = x - k;
            while (x < m && y < n && oldLines[x] === newLines[y]) {
                x++;
                y++;
            }
            v[offset + k] = x;
            if (x >= m && y >= n) {
                foundD = d;
                break;
            }
        }
        if (foundD >= 0) break;
    }
    if (foundD < 0) return null;

    const reversed: Array<{ type: 'keep' | 'remove' | 'add'; oldIdx: number; newIdx: number }> = [];
    let x = m;
    let y = n;
    for (let d = foundD; d > 0; d--) {
        const snap = trace[d];
        const k = x - y;
        const idx = (kk: number) => snap[kk + d];
        const prevK = (k === -d || (k !== d && idx(k - 1) < idx(k + 1))) ? k + 1 : k - 1;
        const prevX = idx(prevK);
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
            reversed.push({ type: 'keep', oldIdx: x - 1, newIdx: y - 1 });
            x--;
            y--;
        }
        if (x === prevX) {
            reversed.push({ type: 'add', oldIdx: prevX, newIdx: prevY });
        } else {
            reversed.push({ type: 'remove', oldIdx: prevX, newIdx: prevY });
        }
        x = prevX;
        y = prevY;
    }
    while (x > 0 && y > 0) {
        reversed.push({ type: 'keep', oldIdx: x - 1, newIdx: y - 1 });
        x--;
        y--;
    }
    reversed.reverse();
    return reversed;
}

export function computeDiffHunks(oldContent: string, newContent: string): DiffHunk[] | null {
    let oldLines = oldContent === '' ? [] : oldContent.split('\n');
    let newLines = newContent === '' ? [] : newContent.split('\n');
    let trimmed = 0;
    {
        let prefix = 0;
        while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
        let suffix = 0;
        while (
            suffix < oldLines.length - prefix
            && suffix < newLines.length - prefix
            && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
        ) suffix++;
        if (prefix > 0 || suffix > 0) {
            trimmed = prefix;
            oldLines = oldLines.slice(prefix, oldLines.length - suffix);
            newLines = newLines.slice(prefix, newLines.length - suffix);
        }
    }
    const hunks: DiffHunk[] = [];
    const m = oldLines.length;
    const n = newLines.length;
    if (m === 0 && n === 0) return hunks;

    let changes: Array<{ type: 'keep' | 'remove' | 'add'; oldIdx: number; newIdx: number }>;
    if (m * n > MAX_DIFF_LCS_CELLS) {
        const myers = computeMyersChanges(oldLines, newLines);
        if (!myers) return null;
        changes = myers;
    } else {
        const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
        for (let i = 1; i <= m; i++) {
            for (let j = 1; j <= n; j++) {
                if (oldLines[i - 1] === newLines[j - 1]) {
                    dp[i][j] = dp[i - 1][j - 1] + 1;
                } else {
                    dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
                }
            }
        }

        const reversed: Array<{ type: 'keep' | 'remove' | 'add'; oldIdx: number; newIdx: number }> = [];
        let i = m, j = n;
        while (i > 0 || j > 0) {
            if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
                reversed.push({ type: 'keep', oldIdx: i - 1, newIdx: j - 1 });
                i--; j--;
            } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
                reversed.push({ type: 'add', oldIdx: i, newIdx: j - 1 });
                j--;
            } else {
                reversed.push({ type: 'remove', oldIdx: i - 1, newIdx: j });
                i--;
            }
        }
        reversed.reverse();
        changes = reversed;
    }

    const contextLines = 2;
    let hunkStart = 0;
    while (hunkStart < changes.length) {
        while (hunkStart < changes.length && changes[hunkStart].type === 'keep') hunkStart++;
        if (hunkStart >= changes.length) break;

        let hunkEnd = hunkStart;
        let lastChangeIdx = hunkStart;
        while (hunkEnd < changes.length) {
            if (changes[hunkEnd].type !== 'keep') lastChangeIdx = hunkEnd;
            if (hunkEnd > lastChangeIdx + contextLines && hunkEnd < changes.length) {
                let hasMoreChanges = false;
                for (let k = hunkEnd; k < changes.length; k++) {
                    if (changes[k].type !== 'keep') { hasMoreChanges = true; break; }
                }
                if (!hasMoreChanges) break;
                hunkEnd = Math.min(hunkEnd + contextLines, changes.length);
                break;
            }
            hunkEnd++;
        }

        const hunkChanges = changes.slice(hunkStart, hunkEnd);
        const removedLines: string[] = [];
        const addedLines: string[] = [];
        let oldStart = -1;
        let oldCount = 0;
        let newStart = -1;
        let newCount = 0;

        for (const c of hunkChanges) {
            if (c.type === 'remove') {
                if (oldStart === -1) oldStart = c.oldIdx;
                removedLines.push(oldLines[c.oldIdx]);
                oldCount++;
            } else if (c.type === 'add') {
                if (newStart === -1) newStart = c.newIdx;
                addedLines.push(newLines[c.newIdx]);
                newCount++;
            }
        }

        if (removedLines.length > 0 || addedLines.length > 0) {
            hunks.push({
                oldStart: (oldStart >= 0 ? oldStart : Math.max(0, newStart)) + 1 + trimmed,
                oldCount,
                newStart: (newStart >= 0 ? newStart : Math.max(0, oldStart)) + 1 + trimmed,
                newCount,
                removedLines,
                addedLines,
            });
        }
        hunkStart = hunkEnd;
    }

    return hunks;
}

export interface HunkSummary {
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
    added: number;
    removed: number;
    sample: string;
}

export function hunkSummaries(before: string, after: string): HunkSummary[] | null {
    const hunks = computeDiffHunks(before, after);
    if (!hunks) return null;
    return hunks.map((h) => ({
        oldStart: h.oldStart,
        oldCount: h.oldCount,
        newStart: h.newStart,
        newCount: h.newCount,
        added: h.addedLines.length,
        removed: h.removedLines.length,
        sample: (h.addedLines[0] ?? h.removedLines[0] ?? '').trim().slice(0, 120),
    }));
}
