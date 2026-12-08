import { createContext } from 'react';

export interface TranscriptLinkHandlers {
    /** Active project root path (used to map file:// URLs inside the project to workspace-relative paths). */
    projectPath?: string;
    /** Open a workspace-relative file inside the Right Surface Panel File tab. */
    onOpenFile?: (relativePath: string) => void;
    /** Open a validated external http(s) URL in the user's system browser. */
    onOpenExternal?: (url: string) => void;
}

export const TranscriptLinks = createContext<TranscriptLinkHandlers>({});

// Ported & adapted from T3 Code (packages/shared/src/fileLinks.ts & markdownLinks.ts)
export interface FilePathPosition {
    readonly path: string;
    readonly line?: number;
    readonly column?: number;
    readonly endLine?: number;
}

const POSITION_SUFFIX_CAPTURE_PATTERN = /:(\d+)(?::(\d+)|-(\d+))?$/;
const POSITION_HASH_PATTERN = /^#L(\d+)(?:C(\d+)|-L?(\d+))?$/i;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/;
const RELATIVE_PATH_PREFIX_PATTERN = /^(~\/|\.{1,2}\/)/;
const RELATIVE_FILE_PATH_PATTERN =
    /^(?:[\p{L}\p{M}\p{N}._$+@()[\]-]+(?: +[\p{L}\p{M}\p{N}._$+@()[\]-]+)*\/)+(?:[\p{L}\p{M}\p{N}._$+@()[\]-]+(?: +[\p{L}\p{M}\p{N}._$+@()[\]-]+)*(?::\d+(?::\d+|-\d+)?)?)?$/u;
const RELATIVE_FILE_NAME_PATTERN =
    /^[\p{L}\p{M}\p{N}._$+()[\]-]+(?: +[\p{L}\p{M}\p{N}._$+()[\]-]+)*\.[\p{L}\p{M}\p{N}_-]+(?::\d+(?::\d+|-\d+)?)?$/u;
const EXTERNAL_SCHEME_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/;
const POSITION_ONLY_PATTERN = /^\d+(?::\d+|-\d+)?$/;
const ELIDED_PATH_SEGMENT_PATTERN = /(?:^|[\\/])(?:\.{3,}|…)(?:[\\/]|$)/;
const FILE_EXTENSION_PATTERN = /\.[A-Za-z0-9_-]+$/;
const VERSION_SUFFIX_PATTERN = /\d\.\d[^.]*$/;
const NUMERIC_DOTTED_PATTERN = /^\d+(?:\.\d+)+$/;

const EXTENSIONLESS_FILE_NAMES = new Set([
    'Makefile', 'makefile', 'GNUmakefile', 'Dockerfile', 'Containerfile',
    'Justfile', 'justfile', 'Rakefile', 'Gemfile', 'Procfile', 'Brewfile',
    'Caddyfile', 'Vagrantfile', 'Jenkinsfile', 'Podfile', 'Fastfile',
    'BUILD', 'WORKSPACE', 'LICENSE', 'LICENCE', 'COPYING', 'NOTICE',
    'AUTHORS', 'CONTRIBUTORS', 'CHANGELOG', 'README', 'CODEOWNERS',
]);

const GENERIC_HOSTNAME_TLDS = new Set([
    'com', 'net', 'org', 'io', 'dev', 'app', 'ai', 'co', 'edu', 'gov', 'mil',
    'info', 'biz', 'xyz', 'me', 'tv', 'gg', 'chat', 'cloud', 'site', 'online',
    'tech', 'store', 'link', 'ir',
]);

function safeDecode(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function stripSlashPrefixedWindowsDrive(rawPath: string): string {
    return /^\/[A-Za-z]:[\\/]/.test(rawPath) ? rawPath.slice(1) : rawPath;
}

export function splitFilePathPosition(rawPath: string, hash = ''): FilePathPosition {
    const suffixMatch = rawPath.match(POSITION_SUFFIX_CAPTURE_PATTERN);
    const match = suffixMatch ?? hash.match(POSITION_HASH_PATTERN);
    if (!match?.[1]) return { path: rawPath };
    const line = Number.parseInt(match[1], 10);
    const column = match[2] === undefined ? undefined : Number.parseInt(match[2], 10);
    const endLine = match[3] === undefined ? undefined : Number.parseInt(match[3], 10);
    return {
        path: suffixMatch ? rawPath.slice(0, -suffixMatch[0].length) : rawPath,
        ...(line > 0 ? { line } : {}),
        ...(column !== undefined && column > 0 ? { column } : {}),
        ...(line > 0 && endLine !== undefined && endLine > line ? { endLine } : {}),
    };
}

export function parseFileUrlHref(href: string): { path: string; hash: string } | null {
    if (!href.trim().toLowerCase().startsWith('file:')) return null;
    try {
        const parsed = new URL(href);
        if (parsed.protocol.toLowerCase() !== 'file:') return null;
        const host = safeDecode(parsed.hostname);
        const decodedPath = safeDecode(parsed.pathname);
        const p = host && host.toLowerCase() !== 'localhost'
            ? `//${host}${decodedPath.startsWith('/') ? decodedPath : `/${decodedPath}`}`
            : stripSlashPrefixedWindowsDrive(decodedPath);
        if (!p) return null;
        return { path: p, hash: safeDecode(parsed.hash) };
    } catch {
        return null;
    }
}

function hasExternalScheme(raw: string): boolean {
    if (WINDOWS_DRIVE_PATTERN.test(raw)) return false;
    const match = raw.match(EXTERNAL_SCHEME_PATTERN);
    if (!match) return false;
    const rest = match[2] ?? '';
    if (rest.startsWith('//')) return true;
    return !POSITION_ONLY_PATTERN.test(rest);
}

function looksLikeHostname(segment: string): boolean {
    if (segment.startsWith('.')) return false;
    const lower = segment.toLowerCase();
    if (lower === 'localhost' || NUMERIC_DOTTED_PATTERN.test(segment)) return true;
    const labels = lower.split('.');
    const tld = labels.at(-1);
    return labels.length >= 2 && Boolean(tld && GENERIC_HOSTNAME_TLDS.has(tld));
}

export function parseMarkdownFileLink(href: string): FilePathPosition | null {
    const trimmed = href.trim();
    const normalized = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1).trim() : trimmed;
    if (!normalized || normalized.startsWith('#') || normalized.startsWith('//')) return null;

    if (normalized.toLowerCase().startsWith('file:')) {
        const parsed = parseFileUrlHref(normalized);
        if (!parsed) return null;
        const pos = splitFilePathPosition(parsed.path, parsed.hash);
        return ELIDED_PATH_SEGMENT_PATTERN.test(pos.path) ? null : pos;
    }

    const hashIdx = normalized.indexOf('#');
    const pathWithQuery = hashIdx >= 0 ? normalized.slice(0, hashIdx) : normalized;
    const hash = hashIdx >= 0 ? safeDecode(normalized.slice(hashIdx)) : '';
    const queryIdx = pathWithQuery.indexOf('?');
    const rawPath = stripSlashPrefixedWindowsDrive(safeDecode((queryIdx >= 0 ? pathWithQuery.slice(0, queryIdx) : pathWithQuery).trim()));
    if (!rawPath || hasExternalScheme(rawPath)) return null;

    const pos = splitFilePathPosition(rawPath, hash);
    if (ELIDED_PATH_SEGMENT_PATTERN.test(pos.path)) return null;

    const p = pos.path;
    if (WINDOWS_DRIVE_PATTERN.test(p) || /^\\\\[^\\/]+\\[^\\/]+/.test(p) || RELATIVE_PATH_PREFIX_PATTERN.test(p)) return pos;
    if (p.startsWith('/')) {
        const base = p.slice(p.lastIndexOf('/') + 1);
        if (FILE_EXTENSION_PATTERN.test(base) || EXTENSIONLESS_FILE_NAMES.has(base) || pos.line) return pos;
        return null;
    }
    if (EXTENSIONLESS_FILE_NAMES.has(p)) return pos;
    if (RELATIVE_FILE_PATH_PATTERN.test(rawPath)) {
        const first = p.split('/')[0] ?? '';
        if (looksLikeHostname(first)) return null;
        return pos;
    }
    if (RELATIVE_FILE_NAME_PATTERN.test(p)) {
        if (looksLikeHostname(p) || VERSION_SUFFIX_PATTERN.test(p)) return null;
        return pos;
    }
    return null;
}

export function fileLinkBasename(rawPath: string): string {
    const normalized = rawPath.replaceAll('\\', '/').replace(/\/+$/, '');
    const slash = normalized.lastIndexOf('/');
    return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

export function formatFilePositionBadge(pos: FilePathPosition): string {
    if (!pos.line) return '';
    if (pos.endLine) return `L${pos.line}-${pos.endLine}`;
    if (pos.column) return `L${pos.line}:${pos.column}`;
    return `L${pos.line}`;
}

/** Map a file link path (relative or absolute inside projectPath) to a safe workspace-relative path for the File tab. */
export function resolveWorkspaceRelativePath(rawTarget: string, projectPath?: string): string | null {
    const trimmed = rawTarget.trim();
    const parsedUrl = trimmed.toLowerCase().startsWith('file:') ? parseFileUrlHref(trimmed) : null;
    const rawPath = parsedUrl ? parsedUrl.path : (trimmed.split('#')[0] ?? trimmed);
    const pos = splitFilePathPosition(rawPath);
    let cleaned = pos.path.replaceAll('\\', '/').trim();
    if (!cleaned || cleaned.includes('\0')) return null;

    if (cleaned.startsWith('~/')) return null;

    const isUnc = cleaned.startsWith('//');
    const isWindowsDrive = WINDOWS_DRIVE_PATTERN.test(cleaned);
    const isPosixAbsolute = !isUnc && cleaned.startsWith('/');
    const isAbsolute = isUnc || isWindowsDrive || isPosixAbsolute;

    if (isAbsolute) {
        if (!projectPath) return null;
        const rawRoot = projectPath.replaceAll('\\', '/').trim();
        const normRoot = rawRoot === '/' ? '/' : rawRoot.replace(/\/+$/, '');
        if (!normRoot) return null;
        if (isUnc) {
            if (!normRoot.startsWith('//') || !cleaned.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
                return null;
            }
            cleaned = cleaned.slice(normRoot.length + 1);
        } else if (isWindowsDrive) {
            if (!WINDOWS_DRIVE_PATTERN.test(normRoot) || !cleaned.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
                return null;
            }
            cleaned = cleaned.slice(normRoot.length + 1);
        } else {
            if (!normRoot.startsWith('/') || normRoot.startsWith('//')) return null;
            if (normRoot === '/') {
                cleaned = cleaned.slice(1);
            } else if (cleaned.startsWith(`${normRoot}/`)) {
                cleaned = cleaned.slice(normRoot.length + 1);
            } else {
                return null;
            }
        }
    } else {
        cleaned = cleaned.replace(/^(?:\.\/)+/, '');
    }

    if (!cleaned) return null;
    const segments = cleaned.split('/');
    if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null;
    return segments.join('/');
}

export function parseExternalHttpUrl(href: string): { url: string; host: string } | null {
    const trimmed = href.trim();
    if (!/^https?:\/\//i.test(trimmed)) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        return { url: parsed.toString(), host: parsed.hostname.replace(/^www\./i, '') };
    } catch {
        return null;
    }
}
