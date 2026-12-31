#!/usr/bin/env node
/**
 * Generate SHA256SUMS.txt and latest.json (schema v1) for a Xratu release directory.
 *
 * The generated latest.json is uploaded as a GitHub Release asset and fetched by
 * Xratu via https://github.com/<owner>/<repo>/releases/latest/download/latest.json
 * so update checks hit GitHub's static CDN and never incur api.github.com rate limits.
 *
 * Also writes release-history.json (newest first) containing the release notes of
 * this version plus any older releases supplied via --history-file (previous
 * release-history.json) or --releases-file (GitHub Releases API payload), so the
 * updater can show every missed version's notes.
 *
 * Usage:
 *   node scripts/generate-release-manifest.mjs \
 *     --dir release-artifacts \
 *     --tag v0.1.0 \
 *     --repo thesamehosuh/xratu \
 *     [--notes-file release-notes.md] \
 *     [--history-file release-history.json] \
 *     [--releases-file github-releases.json] \
 *     [--published-at 2026-01-01T00:00:00Z]
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SEMVER_TAG_RE = /^v(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?)$/;
// Keep in sync with MAX_RELEASE_HISTORY_ENTRIES in desktop/shared/updater-contracts.ts.
const MAX_HISTORY_ENTRIES = 256;

function parseArgs(argv) {
    const out = {
        dir: '',
        tag: '',
        repo: 'thesamehosuh/xratu',
        notesFile: '',
        historyFile: '',
        releasesFile: '',
        publishedAt: new Date().toISOString(),
        downloadBaseUrl: '',
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        const next = () => {
            i += 1;
            return argv[i] ?? '';
        };
        if (arg === '--dir') out.dir = next();
        else if (arg === '--tag') out.tag = next();
        else if (arg === '--repo') out.repo = next();
        else if (arg === '--notes-file') out.notesFile = next();
        else if (arg === '--history-file') out.historyFile = next();
        else if (arg === '--releases-file') out.releasesFile = next();
        else if (arg === '--published-at') out.publishedAt = next();
        else if (arg === '--download-base-url') out.downloadBaseUrl = next();
        else throw new Error(`Unknown argument: ${arg}`);
    }
    if (!out.dir) throw new Error('Missing required --dir <directory>');
    if (!out.tag) throw new Error('Missing required --tag <vX.Y.Z>');
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(out.repo)) {
        throw new Error(`Invalid --repo "${out.repo}" (expected owner/repo)`);
    }
    return out;
}

async function sha256File(filePath) {
    return new Promise((resolve, reject) => {
        const hash = createHash('sha256');
        const stream = createReadStream(filePath);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

function parseSemver(raw) {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(raw).trim());
    if (!match) return null;
    return {
        major: Number.parseInt(match[1], 10),
        minor: Number.parseInt(match[2], 10),
        patch: Number.parseInt(match[3], 10),
        prerelease: match[4] ? match[4].split('.') : [],
    };
}

function compareSemver(aRaw, bRaw) {
    const a = parseSemver(aRaw);
    const b = parseSemver(bRaw);
    if (!a || !b) return 0;
    if (a.major !== b.major) return a.major > b.major ? 1 : -1;
    if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
    if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
    if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
    if (a.prerelease.length === 0) return 1;
    if (b.prerelease.length === 0) return -1;
    const len = Math.max(a.prerelease.length, b.prerelease.length);
    for (let i = 0; i < len; i += 1) {
        const ai = a.prerelease[i];
        const bi = b.prerelease[i];
        if (ai === undefined) return -1;
        if (bi === undefined) return 1;
        if (ai === bi) continue;
        const aNum = /^\d+$/.test(ai);
        const bNum = /^\d+$/.test(bi);
        if (aNum && bNum) return Number.parseInt(ai, 10) > Number.parseInt(bi, 10) ? 1 : -1;
        if (aNum) return -1;
        if (bNum) return 1;
        return ai > bi ? 1 : -1;
    }
    return 0;
}

function normalizeHistoryEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const version = typeof raw.version === 'string' ? raw.version.trim() : '';
    const tag = typeof raw.tag === 'string' ? raw.tag.trim() : '';
    const releaseUrl = typeof raw.releaseUrl === 'string' ? raw.releaseUrl.trim() : '';
    const notes = typeof raw.notes === 'string' ? raw.notes.trim().slice(0, 16_000) : '';
    const parsed = parseSemver(version);
    // Stable update feeds only surface stable releases; prereleases are not skipped updates.
    if (!parsed || parsed.prerelease.length > 0 || !tag || !releaseUrl || !notes) return null;
    return { version, tag, releaseUrl, notes };
}

async function loadHistoryEntries(opts, repo) {
    const byVersion = new Map();
    if (opts.historyFile) {
        try {
            const raw = JSON.parse(await readFile(path.resolve(opts.historyFile), 'utf8'));
            if (Array.isArray(raw)) {
                for (const item of raw) {
                    const entry = normalizeHistoryEntry(item);
                    if (entry) byVersion.set(entry.version, entry);
                }
            }
        } catch {
            // Missing/invalid history file is non-fatal.
        }
    }
    if (opts.releasesFile) {
        try {
            const raw = JSON.parse(await readFile(path.resolve(opts.releasesFile), 'utf8'));
            if (Array.isArray(raw)) {
                for (const release of raw) {
                    if (!release || typeof release !== 'object' || release.draft || release.prerelease) continue;
                    const tag = typeof release.tag_name === 'string' ? release.tag_name.trim() : '';
                    const match = SEMVER_TAG_RE.exec(tag);
                    if (!match) continue;
                    const entry = normalizeHistoryEntry({
                        version: match[1],
                        tag,
                        releaseUrl: typeof release.html_url === 'string' && release.html_url
                            ? release.html_url
                            : `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
                        notes: typeof release.body === 'string' ? release.body : '',
                    });
                    if (entry && !byVersion.has(entry.version)) byVersion.set(entry.version, entry);
                }
            }
        } catch {
            // Missing/invalid GitHub releases payload is non-fatal.
        }
    }
    return byVersion;
}

function classifyAsset(filename) {
    const lower = filename.toLowerCase();
    if (lower.endsWith('.exe')) {
        if (lower.includes('arm64')) return null;
        return { key: 'win32-x64', installKind: 'nsis' };
    }
    if (lower.endsWith('.appimage')) {
        if (lower.includes('arm64') || lower.includes('aarch64')) return null;
        return { key: 'linux-x64-appimage', installKind: 'appimage' };
    }
    if (lower.endsWith('.deb')) {
        if (lower.includes('arm64') || lower.includes('aarch64')) return null;
        return { key: 'linux-x64-deb', installKind: 'deb' };
    }
    if (lower.endsWith('.dmg')) {
        if (lower.includes('arm64') || lower.includes('aarch64')) {
            return { key: 'darwin-arm64', installKind: 'dmg' };
        }
        return { key: 'darwin-x64', installKind: 'dmg' };
    }
    return null;
}

async function run() {
    const opts = parseArgs(process.argv.slice(2));
    const match = SEMVER_TAG_RE.exec(opts.tag);
    if (!match) {
        throw new Error(`Invalid --tag "${opts.tag}". Expected vX.Y.Z or vX.Y.Z-(alpha|beta|rc).N.`);
    }
    const version = match[1];
    const dir = path.resolve(opts.dir);
    const entries = (await readdir(dir)).sort();

    const baseDownloadUrl = opts.downloadBaseUrl
        ? opts.downloadBaseUrl.replace(/\/+$/, '')
        : `https://github.com/${opts.repo}/releases/download/${encodeURIComponent(opts.tag)}`;
    const releaseUrl = `https://github.com/${opts.repo}/releases/tag/${encodeURIComponent(opts.tag)}`;

    const checksumLines = [];
    const assets = {};

    for (const name of entries) {
        if (name === 'SHA256SUMS.txt' || name === 'latest.json' || name === 'release-history.json') continue;
        const abs = path.join(dir, name);
        const info = await stat(abs);
        if (!info.isFile()) continue;

        const sha256 = await sha256File(abs);
        checksumLines.push(`${sha256}  ${name}`);

        const classified = classifyAsset(name);
        if (!classified) continue;
        if (assets[classified.key]) {
            throw new Error(`Duplicate release asset for platform key "${classified.key}": ${assets[classified.key].filename} and ${name}`);
        }
        assets[classified.key] = {
            filename: name,
            url: `${baseDownloadUrl}/${encodeURIComponent(name)}`,
            sha256,
            size: info.size,
            installKind: classified.installKind,
        };
    }

    if (Object.keys(assets).length === 0) {
        throw new Error(`No release installer assets found in ${dir}`);
    }

    let notes = '';
    if (opts.notesFile) {
        notes = (await readFile(path.resolve(opts.notesFile), 'utf8')).trim().slice(0, 16_000);
    }

    const manifest = {
        schemaVersion: 1,
        version,
        tag: opts.tag,
        publishedAt: opts.publishedAt,
        releaseUrl,
        ...(notes ? { notes } : {}),
        assets,
    };

    const historyByVersion = await loadHistoryEntries(opts, opts.repo);
    const parsedVersion = parseSemver(version);
    if (notes && parsedVersion && parsedVersion.prerelease.length === 0) {
        historyByVersion.set(version, { version, tag: opts.tag, releaseUrl, notes });
    }
    const history = [...historyByVersion.values()]
        .sort((a, b) => compareSemver(b.version, a.version))
        .slice(0, MAX_HISTORY_ENTRIES);

    await writeFile(path.join(dir, 'SHA256SUMS.txt'), `${checksumLines.join('\n')}\n`, 'utf8');
    await writeFile(path.join(dir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await writeFile(path.join(dir, 'release-history.json'), `${JSON.stringify(history, null, 2)}\n`, 'utf8');

    console.log(`Generated SHA256SUMS.txt (${checksumLines.length} files), latest.json (${Object.keys(assets).length} platforms), and release-history.json (${history.length} versions) for ${opts.tag}`);
}

run().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
});
