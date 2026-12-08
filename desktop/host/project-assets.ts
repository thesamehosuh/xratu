import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const MAX_LOGO_BYTES = 512 * 1024;
const LOGO_CACHE_TTL_MS = 30_000;
const GIT_BRANCH_CACHE_TTL_MS = 2_000;

const MIME_BY_EXT: Record<string, string> = {
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
};

const ASSET_DIRS = [
    '',
    'public',
    'static',
    'assets',
    'images',
    'img',
    'icons',
    'media',
    'resources',
    'build',
    'src',
    'src/assets',
    'app',
    'desktop/renderer/assets',
    'webview-ui/public',
    'webview-ui/src/assets',
    'apps/web/public',
    'client/public',
    'frontend/public',
];

const STANDARD_BASENAMES = ['logo', 'icon', 'app-icon', 'brand', 'favicon', 'apple-touch-icon'];
const LOGO_EXTENSIONS = ['.svg', '.png', '.webp', '.ico', '.jpg', '.jpeg'];

interface LogoCacheEntry {
    checkedAt: number;
    filePath?: string;
    mtimeMs?: number;
    logoUrl?: string;
}

interface BranchCacheEntry {
    checkedAt: number;
    branch?: string;
}

const logoCache = new Map<string, LogoCacheEntry>();
const branchCache = new Map<string, BranchCacheEntry>();

function isPathInside(rootReal: string, candidateReal: string): boolean {
    const rel = path.relative(rootReal, candidateReal);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function loadLogoFile(rootReal: string, candidatePath: string): Promise<{ filePath: string; mtimeMs: number; logoUrl: string } | null> {
    const ext = path.extname(candidatePath).toLowerCase();
    const mime = MIME_BY_EXT[ext];
    if (!mime) return null;
    try {
        const real = await realpath(candidatePath);
        if (!isPathInside(rootReal, real)) return null;
        const info = await stat(real);
        if (!info.isFile() || info.size === 0 || info.size > MAX_LOGO_BYTES) return null;
        const buf = await readFile(real);
        if (buf.length === 0 || buf.length > MAX_LOGO_BYTES) return null;
        return {
            filePath: real,
            mtimeMs: info.mtimeMs,
            logoUrl: `data:${mime};base64,${buf.toString('base64')}`,
        };
    } catch {
        return null;
    }
}

async function candidatesFromManifests(rootReal: string): Promise<string[]> {
    const found: string[] = [];
    try {
        const raw = await readFile(path.join(rootReal, 'package.json'), 'utf8');
        const pkg = JSON.parse(raw) as Record<string, unknown>;
        const addIfString = (v: unknown) => {
            if (typeof v === 'string' && v.trim()) {
                const clean = v.trim();
                found.push(path.resolve(rootReal, clean));
            }
        };
        addIfString(pkg.icon);
        const build = pkg.build && typeof pkg.build === 'object' ? pkg.build as Record<string, unknown> : undefined;
        if (build) {
            addIfString(build.icon);
            const linux = build.linux && typeof build.linux === 'object' ? build.linux as Record<string, unknown> : undefined;
            const mac = build.mac && typeof build.mac === 'object' ? build.mac as Record<string, unknown> : undefined;
            const win = build.win && typeof build.win === 'object' ? build.win as Record<string, unknown> : undefined;
            addIfString(linux?.icon);
            addIfString(mac?.icon);
            addIfString(win?.icon);
        }
    } catch {
        // No package.json or unreadable.
    }

    for (const htmlRel of ['index.html', 'public/index.html', 'desktop/renderer/index.html', 'webview-ui/index.html']) {
        try {
            const htmlPath = path.join(rootReal, htmlRel);
            const html = await readFile(htmlPath, 'utf8');
            const matches = html.matchAll(/<link\b[^>]*rel=["'][^"']*icon[^"']*["'][^>]*>/gi);
            for (const match of matches) {
                const hrefMatch = match[0].match(/href=["']([^"'?#]+)/i);
                const href = hrefMatch?.[1]?.trim();
                if (!href || /^https?:|^data:|^blob:/i.test(href)) continue;
                const baseDir = path.dirname(htmlPath);
                if (href.startsWith('/')) {
                    found.push(path.resolve(rootReal, 'public', href.slice(1)));
                    found.push(path.resolve(rootReal, href.slice(1)));
                } else {
                    found.push(path.resolve(baseDir, href));
                }
            }
        } catch {
            // Optional HTML entrypoint.
        }
    }

    return found;
}

function projectNameTokens(projectName: string): string[] {
    const clean = projectName.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!clean) return [];
    const tokens = new Set<string>([clean]);
    const first = clean.split(/[-_.]/)[0];
    if (first && first.length >= 2) tokens.add(first);
    return [...tokens];
}

export async function resolveProjectLogoUrl(projectPath: string, projectName: string): Promise<string | undefined> {
    const now = Date.now();
    const cached = logoCache.get(projectPath);
    if (cached) {
        if (cached.filePath && cached.logoUrl) {
            try {
                const info = await stat(cached.filePath);
                if (info.isFile() && info.mtimeMs === cached.mtimeMs) return cached.logoUrl;
            } catch {
                // Re-scan if removed.
            }
        } else if (now - cached.checkedAt < LOGO_CACHE_TTL_MS) {
            return cached.logoUrl;
        }
    }

    let rootReal: string;
    try {
        rootReal = await realpath(projectPath);
    } catch {
        logoCache.set(projectPath, { checkedAt: now, logoUrl: undefined });
        return undefined;
    }

    const candidates: string[] = [];
    const seen = new Set<string>();
    const pushCandidate = (p: string) => {
        if (!seen.has(p)) {
            seen.add(p);
            candidates.push(p);
        }
    };

    for (const p of await candidatesFromManifests(rootReal)) {
        pushCandidate(p);
    }

    const nameTokens = projectNameTokens(projectName);
    const basenames = [...nameTokens, ...STANDARD_BASENAMES];
    for (const dir of ASSET_DIRS) {
        const dirPath = dir ? path.join(rootReal, dir) : rootReal;
        for (const base of basenames) {
            for (const ext of LOGO_EXTENSIONS) {
                pushCandidate(path.join(dirPath, `${base}${ext}`));
            }
        }
    }

    for (const candidate of candidates) {
        const loaded = await loadLogoFile(rootReal, candidate);
        if (loaded) {
            logoCache.set(projectPath, {
                checkedAt: now,
                filePath: loaded.filePath,
                mtimeMs: loaded.mtimeMs,
                logoUrl: loaded.logoUrl,
            });
            return loaded.logoUrl;
        }
    }

    logoCache.set(projectPath, { checkedAt: now, logoUrl: undefined });
    return undefined;
}

export async function resolveProjectGitBranch(projectPath: string): Promise<string | undefined> {
    const now = Date.now();
    const cached = branchCache.get(projectPath);
    if (cached && now - cached.checkedAt < GIT_BRANCH_CACHE_TTL_MS) {
        return cached.branch;
    }

    try {
        let dir = path.resolve(projectPath);
        let gitDir: string | undefined;
        for (let depth = 0; depth < 8; depth++) {
            const dotGit = path.join(dir, '.git');
            try {
                const info = await stat(dotGit);
                if (info.isDirectory()) {
                    gitDir = dotGit;
                    break;
                }
                if (info.isFile()) {
                    const text = await readFile(dotGit, 'utf8');
                    const m = text.match(/^gitdir:\s*(.+)$/im);
                    if (m?.[1]) {
                        gitDir = path.resolve(dir, m[1].trim());
                        break;
                    }
                }
            } catch {
                // Walk up parent directories.
            }
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
        if (!gitDir) {
            branchCache.set(projectPath, { checkedAt: now, branch: undefined });
            return undefined;
        }
        const head = (await readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
        let branch: string | undefined;
        if (head.startsWith('ref:')) {
            const ref = head.slice(4).trim();
            branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
        } else if (/^[0-9a-f]{7,40}$/i.test(head)) {
            branch = head.slice(0, 7);
        }
        branchCache.set(projectPath, { checkedAt: now, branch });
        return branch;
    } catch {
        branchCache.set(projectPath, { checkedAt: now, branch: undefined });
        return undefined;
    }
}
