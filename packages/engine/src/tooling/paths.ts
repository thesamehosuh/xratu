/**
 * Path safety + patch parsing shared by the local tools and host.
 * Ported from ~/Projects/xratu/src/paths.ts (zero editor dependencies).
 */

import * as fs from 'fs';
import * as path from 'path';

function realpathCanonicalSync(file: string): string {
    return typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(file)
        : fs.realpathSync(file);
}

export function resolvedPath(file: string): string {
    const abs = path.resolve(file);
    let probe = abs;
    const trailing: string[] = [];
    for (;;) {
        try {
            const real = realpathCanonicalSync(probe);
            return trailing.length ? path.join(real, ...trailing) : real;
        } catch {
            const parent = path.dirname(probe);
            if (parent === probe) return abs;
            trailing.unshift(path.basename(probe));
            probe = parent;
        }
    }
}

export function pathIdentity(file: string): string {
    if (process.platform !== 'win32') return resolvedPath(file);
    let canonical: string;
    try { canonical = fs.realpathSync.native(file); }
    catch { canonical = path.resolve(file); }
    return canonical.toLowerCase();
}

export function isPortablePathComponent(part: string): boolean {
    return !!part && part !== '.' && part !== '..' && Buffer.byteLength(part) <= 255
        && !/[\x00-\x1f\x7f<>:"|?*]/.test(part) && !/[. ]$/.test(part)
        && !/^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(part.split('.')[0].trimEnd());
}

export interface PatchBlock { search: string; replace: string; }

function countMarkerLines(patch: string, re: RegExp): number {
    return (patch.match(re) ?? []).length;
}

const OPENER_LINE_RE = /^<<<<<<<.*$/gm;
const SEPARATOR_LINE_RE = /^=======\r?$/gm;
const CLOSER_LINE_RE = /^>>>>>>>.*$/gm;
const OPENER_LINE = '<<<<<<< SEARCH';
const SEPARATOR_LINE = '=======';
const CLOSER_LINE = '>>>>>>> REPLACE';

interface MarkerCounts { opens: number; seps: number; closes: number; }

function countMarkers(patch: string): MarkerCounts {
    return {
        opens: countMarkerLines(patch, OPENER_LINE_RE),
        seps: countMarkerLines(patch, SEPARATOR_LINE_RE),
        closes: countMarkerLines(patch, CLOSER_LINE_RE),
    };
}

export function repairPatchMarkers(patch: string): { patch: string; repairs: string[] } {
    const repairs: string[] = [];
    if (!patch) return { patch, repairs };
    let normalized = 0;
    const canon = patch.split(/\r?\n/).map((line) => {
        if (/^<{5,7}\s*SEARCH\s*$/i.test(line)) {
            if (line === OPENER_LINE) return line;
            normalized++;
            return OPENER_LINE;
        }
        if (/^>{5,7}\s*REPLACE\s*$/i.test(line)) {
            if (line === CLOSER_LINE) return line;
            normalized++;
            return CLOSER_LINE;
        }
        if (/^={5,7}\s*$/.test(line)) {
            if (line === SEPARATOR_LINE) return line;
            normalized++;
            return SEPARATOR_LINE;
        }
        return line;
    }).join('\n');
    if (normalized > 0) {
        repairs.push(
            `${normalized} marker line(s) had a non-standard shape (wrong chevron count or case) `
            + `and were normalized to the canonical '${OPENER_LINE}' / '${SEPARATOR_LINE}' / '${CLOSER_LINE}'.`,
        );
    }
    const tokens = markerTokens(normalized > 0 ? canon : patch);
    if (tokens.length < 2) return { patch, repairs };
    const grammar = ['O', 'S', 'C'];
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i] !== grammar[i % 3]) return { patch, repairs };
    }
    if (tokens.length % 3 !== 2) return { patch: normalized > 0 ? canon : patch, repairs };
    const body = (normalized > 0 ? canon : patch).replace(/[\s\uFEFF]+$/, '');
    repairs.push(
        `the final block had no closing '${CLOSER_LINE}' marker (a dropped or truncated closer); `
        + `it was closed at end-of-input - verify that last hunk landed completely.`,
    );
    return { patch: `${body}\n${CLOSER_LINE}\n`, repairs };
}

function markerTokens(patch: string): string[] {
    const tokens: string[] = [];
    for (const line of patch.split(/\r?\n/)) {
        if (/^<{7}/.test(line)) tokens.push('O');
        else if (/^={7}\s*$/.test(line)) tokens.push('S');
        else if (/^>{7}/.test(line)) tokens.push('C');
    }
    return tokens;
}

const PATCH_TEMPLATE = '<<<<<<< SEARCH\n<current file lines>\n=======\n<replacement lines>\n>>>>>>> REPLACE';

export function diagnosePatchBlocks(patch: string): string | null {
    const oneLine = patch
        .split(/\r?\n/)
        .find((line) => /^\s*<<<<<<</.test(line) && (line.includes('=======') || line.includes('>>>>>>>')));
    if (oneLine) {
        return `the SEARCH/REPLACE markers are on ONE line: "${oneLine.trim().slice(0, 100)}". `
            + `Each marker must be ALONE on its own line. Write it as:\n${PATCH_TEMPLATE}`;
    }
    const { opens, seps, closes } = countMarkers(patch);
    if (opens === 0 && closes === 0) return null;

    if (opens > 0 && closes === 0) {
        if (seps === 0) {
            return `patch looks TRUNCATED: it has ${opens} '<<<<<<< SEARCH' marker line(s) but no `
                + `'=======' separator and no closing '>>>>>>> REPLACE' marker, so the block stops `
                + `before it is complete and there is nothing to apply. Re-send the COMPLETE block `
                + `(splitting it into smaller patches is fine). The exact shape:\n${PATCH_TEMPLATE}`;
        }
        return `patch has ${opens} opening '<<<<<<< SEARCH' marker line(s) but NO closing `
            + `'>>>>>>> REPLACE' marker. Add it directly after the replacement text and re-send the SAME block unchanged. `
            + `The exact shape:\n${PATCH_TEMPLATE}`;
    }
    if (opens > 0 && seps === 0) {
        return `patch has ${opens} '<<<<<<< SEARCH' marker line(s) but no '=======' separator `
            + `marker line. '=======' goes ALONE on its own line, between the search text and the `
            + `replacement text. The exact shape:\n${PATCH_TEMPLATE}`;
    }
    if (opens === 0 && closes > 0) {
        return `patch has ${closes} '>>>>>>> REPLACE' marker line(s) but no '<<<<<<< SEARCH' `
            + `opening marker - every block starts with '<<<<<<< SEARCH'. `
            + `The exact shape:\n${PATCH_TEMPLATE}`;
    }
    if (opens !== closes) {
        return `patch has ${opens} opening '<<<<<<< SEARCH' marker line(s) and ${closes} closing `
            + `'>>>>>>> REPLACE' marker line(s) - the counts must match, one closing marker per `
            + `opened block. The exact shape:\n${PATCH_TEMPLATE}`;
    }
    if (seps < opens) {
        return `patch opens ${opens} block(s) but has only ${seps} '=======' separator marker `
            + `line(s) - each block needs its own '=======' between search and replacement. `
            + `The exact shape:\n${PATCH_TEMPLATE}`;
    }
    return `patch contains SEARCH/REPLACE marker lines but no block parsed. Each marker must be `
        + `exactly '<<<<<<< SEARCH', '=======' and '>>>>>>> REPLACE', alone on its own line `
        + `(no trailing text, no leading whitespace). The exact shape:\n${PATCH_TEMPLATE}`;
}

export function parsePatchBlocks(patch: string): PatchBlock[] {
    const out: PatchBlock[] = [];
    const stdRe = /<<<<<<< SEARCH\r?\n([\s\S]*?)\r?\n?=======\r?\n([\s\S]*?)\r?\n>>>>>>> REPLACE/g;
    let m: RegExpExecArray | null;
    while ((m = stdRe.exec(patch)) !== null) {
        out.push({ search: m[1], replace: m[2] });
    }
    if (out.length > 0) {
        for (const b of out) {
            if (/^(?:<{7}|={7}|>{7})/m.test(b.search) || /^(?:<{7}|={7}|>{7})/m.test(b.replace)) {
                throw new Error(
                    "patch block content contains a line that looks like a SEARCH/REPLACE marker "
                    + "('<<<<<<<', '=======', '>>>>>>>'). Restructure the patch or use edit_file instead.",
                );
            }
        }
        const opened = countMarkerLines(patch, /^<<<<<<<.*$/gm);
        if (opened > out.length) {
            throw new Error(
                `patch opens ${opened} block(s) but only ${out.length} close with '>>>>>>> REPLACE' - `
                + `the counts must match. Add the missing closing marker and re-send the SAME patch.`,
            );
        }
        return out;
    }
    const legacy = patch
        .split('===<<<')
        .filter((b) => b.includes('>>>==='))
        .map((b) => {
            const parts = b.split('>>>===');
            return { search: (parts[0] ?? '').trim(), replace: (parts[1] ?? '').trim() };
        })
        .filter((b) => b.search.length > 0);
    if (legacy.length > 0) return legacy;

    const diagnosis = diagnosePatchBlocks(patch);
    if (diagnosis) throw new Error(diagnosis);
    return [];
}

function comparable(p: string): string {
    return process.platform === 'win32' ? p.toLowerCase() : p;
}

export const PATH_ALIASES = ['file', 'file_path', 'filePath', 'filename'] as const;

export function withPathAlias<T extends Record<string, unknown>>(args: T): T {
    const rec = args as Record<string, unknown>;
    const p = rec.path;
    if (typeof p === 'string' && p.trim() !== '') return args;
    for (const key of PATH_ALIASES) {
        const v = rec[key];
        if (typeof v === 'string' && v.trim() !== '') {
            rec.path = v;
            return args;
        }
    }
    return args;
}

export class OutsideWorkspacePathError extends Error {
    constructor(userPath: string, readonly resolvedPath: string) {
        super(`Path '${userPath}' is outside the workspace.`);
    }
}

export function sanitizePath(userPath: string, workspaceRoot: string, approvedPaths?: ReadonlySet<string>): string {
    if (typeof userPath !== 'string' || userPath.trim() === '') {
        throw new Error(
            `the "path" argument is required and must be a non-empty string (got ${
                typeof userPath === 'string' ? 'an empty string' : typeof userPath
            }) - send the workspace-relative file path as "path".`,
        );
    }
    if (!workspaceRoot) {
        throw new Error('No project folder open. Open a project folder before using file operations.');
    }
    if (/^[a-zA-Z]:(?![\\/])/.test(userPath)) {
        throw new Error(`Path '${userPath}' is outside the workspace.`);
    }
    let realRoot: string;
    try {
        realRoot = realpathCanonicalSync(workspaceRoot);
    } catch {
        realRoot = path.resolve(workspaceRoot);
    }
    const fullPath = path.normalize(path.isAbsolute(userPath) ? userPath : path.join(realRoot, userPath));
    let resolved: string;
    let probe = fullPath;
    const trailing: string[] = [];
    for (;;) {
        try {
            const realAncestor = realpathCanonicalSync(probe);
            resolved = trailing.length ? path.join(realAncestor, ...trailing) : realAncestor;
            break;
        } catch {
            let linkExists = false;
            try {
                fs.lstatSync(probe);
                linkExists = true;
            } catch { /* genuinely absent - keep walking up */ }
            if (linkExists) {
                throw new Error(`Path '${userPath}' is a symlink whose target does not exist (refused).`);
            }
            const parent = path.dirname(probe);
            if (parent === probe) {
                resolved = fullPath;
                break;
            }
            trailing.unshift(path.basename(probe));
            probe = parent;
        }
    }
    const rootWithSep = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    const inside = comparable(resolved).startsWith(comparable(rootWithSep));
    if (!inside && comparable(resolved) !== comparable(realRoot)) {
        if (!approvedPaths?.has(resolved)) throw new OutsideWorkspacePathError(userPath, resolved);
    }
    return resolved;
}

export function looksBinary(head: Buffer, sampleSize = 8192): boolean {
    const n = Math.min(head.length, sampleSize);
    if (n === 0) return false;
    const slice = head.subarray(0, n);
    for (let i = 0; i < n; i++) if (slice[i] === 0) return true;
    try {
        new TextDecoder('utf-8', { fatal: true }).decode(slice);
    } catch {
        try {
            new TextDecoder('utf-8', { fatal: true }).decode(slice.subarray(0, Math.max(0, n - 3)));
        } catch {
            return true;
        }
    }
    let control = 0;
    for (let i = 0; i < n; i++) {
        const b = slice[i];
        if (b < 9 || (b > 13 && b < 32)) control++;
    }
    return control / n > 0.1;
}

export function decodeUnicodeEscapes(text: string): string {
    return text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)));
}
