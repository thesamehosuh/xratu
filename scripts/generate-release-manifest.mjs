#!/usr/bin/env node
/**
 * Generate SHA256SUMS.txt and latest.json (schema v1) for a Xratu release directory.
 *
 * The generated latest.json is uploaded as a GitHub Release asset and fetched by
 * Xratu via https://github.com/<owner>/<repo>/releases/latest/download/latest.json
 * so update checks hit GitHub's static CDN and never incur api.github.com rate limits.
 *
 * Usage:
 *   node scripts/generate-release-manifest.mjs \
 *     --dir release-artifacts \
 *     --tag v0.1.0 \
 *     --repo thesamehosuh/xratu \
 *     [--notes-file release-notes.md] \
 *     [--published-at 2026-01-01T00:00:00Z]
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SEMVER_TAG_RE = /^v(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?)$/;

function parseArgs(argv) {
    const out = {
        dir: '',
        tag: '',
        repo: 'thesamehosuh/xratu',
        notesFile: '',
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
        if (name === 'SHA256SUMS.txt' || name === 'latest.json') continue;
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

    await writeFile(path.join(dir, 'SHA256SUMS.txt'), `${checksumLines.join('\n')}\n`, 'utf8');
    await writeFile(path.join(dir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    console.log(`Generated SHA256SUMS.txt (${checksumLines.length} files) and latest.json (${Object.keys(assets).length} platforms) for ${opts.tag}`);
}

run().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
});
