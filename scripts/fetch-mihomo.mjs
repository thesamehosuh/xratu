#!/usr/bin/env node
/**
 * Fetches and verifies pinned official MetaCubeX/mihomo release binaries
 * for bundling as Xratu Desktop's external proxy engine sidecar.
 *
 * Usage:
 *   node scripts/fetch-mihomo.mjs                     # current host platform-arch
 *   node scripts/fetch-mihomo.mjs --target linux-x64  # specific target
 *   node scripts/fetch-mihomo.mjs --all               # all supported desktop targets
 *   node scripts/fetch-mihomo.mjs --force             # re-download even if cached
 */

import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, inflateRawSync } from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_ROOT = path.join(REPO_ROOT, 'desktop', 'resources', 'bin');
const ARCHIVE_CACHE_ROOT = path.join(REPO_ROOT, 'out', '.mihomo-cache');
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export const MIHOMO_VERSION = 'v1.19.34';
const RELEASE_BASE = `https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}`;

export const MIHOMO_TARGETS = {
    'linux-x64': {
        asset: `mihomo-linux-amd64-compatible-${MIHOMO_VERSION}.gz`,
        archiveType: 'gz',
        binary: 'mihomo',
        archiveSha256: '2763f5b414527f7baf6dc57e3f82f3ab561eedf34bfd7c2f2cde1f7e592efe06',
    },
    'linux-arm64': {
        asset: `mihomo-linux-arm64-${MIHOMO_VERSION}.gz`,
        archiveType: 'gz',
        binary: 'mihomo',
        archiveSha256: 'daaf78a6240a282cdfd75bcbf98fe321f6bd52765cc29e79f344191198f0b50f',
    },
    'darwin-x64': {
        asset: `mihomo-darwin-amd64-compatible-${MIHOMO_VERSION}.gz`,
        archiveType: 'gz',
        binary: 'mihomo',
        archiveSha256: '703bceaa494732fa456f47e6ac2f06bf0bc5593d4c927d5f61e10f1a31039c37',
    },
    'darwin-arm64': {
        asset: `mihomo-darwin-arm64-${MIHOMO_VERSION}.gz`,
        archiveType: 'gz',
        binary: 'mihomo',
        archiveSha256: '1a7a20eca63fbbaec90137717465bfde488d0db2a3a79b8fadebf9b2545b6e4c',
    },
    'win32-x64': {
        asset: `mihomo-windows-amd64-compatible-${MIHOMO_VERSION}.zip`,
        archiveType: 'zip',
        binary: 'mihomo.exe',
        archiveSha256: 'cd6738d4648cc1a5f48049a1343b697ab510889d648f045c5c780fc1ab443a79',
    },
    'win32-arm64': {
        asset: `mihomo-windows-arm64-${MIHOMO_VERSION}.zip`,
        archiveType: 'zip',
        binary: 'mihomo.exe',
        archiveSha256: '076cb04a21377675bcf009b2d1dd83006ce2464aa537e37bce1faf6d3504f554',
    },
};

function sha256Hex(buf) {
    return createHash('sha256').update(buf).digest('hex');
}

/**
 * Minimal dependency-free ZIP extractor for single-binary release archives.
 * Finds the `.exe` entry via the End of Central Directory (EOCD) + Central Directory.
 */
function extractExeFromZip(zipBuf) {
    // Locate EOCD signature 0x06054b50 from the tail (max comment 65535 + 22)
    const minPos = Math.max(0, zipBuf.length - 65557);
    let eocdOffset = -1;
    for (let i = zipBuf.length - 22; i >= minPos; i--) {
        if (zipBuf.readUInt32LE(i) === 0x06054b50) {
            eocdOffset = i;
            break;
        }
    }
    if (eocdOffset < 0) {
        throw new Error('Invalid ZIP archive: EOCD not found');
    }
    const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
    const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
    let cursor = cdOffset;
    const cdEnd = cdOffset + cdSize;

    while (cursor < cdEnd) {
        if (zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
            throw new Error('Invalid ZIP central directory signature');
        }
        const method = zipBuf.readUInt16LE(cursor + 10);
        const compressedSize = zipBuf.readUInt32LE(cursor + 20);
        const nameLen = zipBuf.readUInt16LE(cursor + 28);
        const extraLen = zipBuf.readUInt16LE(cursor + 30);
        const commentLen = zipBuf.readUInt16LE(cursor + 32);
        const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);
        const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
        cursor += 46 + nameLen + extraLen + commentLen;

        if (!name.toLowerCase().endsWith('.exe')) continue;

        if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
            throw new Error('Invalid ZIP local file header');
        }
        const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
        const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
        const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
        const compressed = zipBuf.subarray(dataStart, dataStart + compressedSize);

        if (method === 0) return Buffer.from(compressed);
        if (method === 8) return inflateRawSync(compressed);
        throw new Error(`Unsupported ZIP compression method ${method}`);
    }
    throw new Error('No .exe binary found inside Mihomo ZIP archive');
}

function extractBinaryFromArchive(archiveBuf, archiveType) {
    return archiveType === 'gz'
        ? gunzipSync(archiveBuf)
        : extractExeFromZip(archiveBuf);
}

async function isAlreadyVerified(targetKey, spec) {
    if (!SHA256_HEX_RE.test(spec.archiveSha256 ?? '')) return false;
    const dir = path.join(BIN_ROOT, targetKey);
    const binPath = path.join(dir, spec.binary);
    const manifestPath = path.join(dir, 'manifest.json');
    try {
        const binBuf = await readFile(binPath);
        const actualBinSha = sha256Hex(binBuf).toLowerCase();
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        if (manifest.version !== MIHOMO_VERSION) return false;
        if (String(manifest.archiveSha256 ?? '').toLowerCase() !== spec.archiveSha256.toLowerCase()) return false;

        // Never trust an unverified local manifest hash to validate the cached binary:
        // verify against either a repo-pinned binary digest or a cached archive whose
        // digest matches the repo-pinned archiveSha256.
        if (SHA256_HEX_RE.test(spec.binarySha256 ?? '')) {
            return actualBinSha === spec.binarySha256.toLowerCase();
        }

        const cachedArchivePath = path.join(ARCHIVE_CACHE_ROOT, spec.asset);
        const cachedArchive = await readFile(cachedArchivePath);
        const actualArchiveSha = sha256Hex(cachedArchive).toLowerCase();
        if (actualArchiveSha !== spec.archiveSha256.toLowerCase()) return false;

        const expectedBinSha = sha256Hex(extractBinaryFromArchive(cachedArchive, spec.archiveType)).toLowerCase();
        return actualBinSha === expectedBinSha;
    } catch {
        return false;
    }
}

async function fetchTarget(targetKey, force) {
    const spec = MIHOMO_TARGETS[targetKey];
    if (!spec) {
        throw new Error(`Unsupported target '${targetKey}'. Supported: ${Object.keys(MIHOMO_TARGETS).join(', ')}`);
    }
    if (!SHA256_HEX_RE.test(spec.archiveSha256 ?? '')) {
        throw new Error(`Target '${targetKey}' is missing a pinned SHA-256 archive digest`);
    }

    if (!force && await isAlreadyVerified(targetKey, spec)) {
        console.log(`[mihomo] ${targetKey} (${MIHOMO_VERSION}) already verified.`);
        return;
    }

    const url = `${RELEASE_BASE}/${spec.asset}`;
    console.log(`[mihomo] Downloading ${url} ...`);
    const res = await fetch(url, {
        redirect: 'follow',
        headers: { 'User-Agent': 'xratu-desktop-build/1.0' },
    });
    if (!res.ok) {
        throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
    }
    const archiveBuf = Buffer.from(await res.arrayBuffer());
    const actualArchiveSha = sha256Hex(archiveBuf);
    if (actualArchiveSha.toLowerCase() !== spec.archiveSha256.toLowerCase()) {
        throw new Error(
            `SHA-256 mismatch for ${spec.asset}!\n  expected: ${spec.archiveSha256}\n  actual:   ${actualArchiveSha}`,
        );
    }

    const binaryBuf = extractBinaryFromArchive(archiveBuf, spec.archiveType);
    const binarySha = sha256Hex(binaryBuf);
    if (spec.binarySha256 && (!SHA256_HEX_RE.test(spec.binarySha256) || binarySha.toLowerCase() !== spec.binarySha256.toLowerCase())) {
        throw new Error(
            `SHA-256 mismatch for extracted ${spec.binary}!\n  expected: ${spec.binarySha256}\n  actual:   ${binarySha}`,
        );
    }

    await mkdir(ARCHIVE_CACHE_ROOT, { recursive: true });
    const cachedArchivePath = path.join(ARCHIVE_CACHE_ROOT, spec.asset);
    const tmpArchive = `${cachedArchivePath}.tmp`;
    await writeFile(tmpArchive, archiveBuf);
    await rename(tmpArchive, cachedArchivePath);
    const outDir = path.join(BIN_ROOT, targetKey);
    await mkdir(outDir, { recursive: true });

    const binPath = path.join(outDir, spec.binary);
    const tmpBin = `${binPath}.tmp`;
    await writeFile(tmpBin, binaryBuf);
    if (!targetKey.startsWith('win32-')) {
        await chmod(tmpBin, 0o755);
    }
    await rename(tmpBin, binPath);

    const manifest = {
        version: MIHOMO_VERSION,
        target: targetKey,
        asset: spec.asset,
        archiveSha256: actualArchiveSha,
        sha256: binarySha,
        binary: spec.binary,
        sourceUrl: 'https://github.com/MetaCubeX/mihomo',
        license: 'GPL-3.0',
    };
    const manifestPath = path.join(outDir, 'manifest.json');
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(`[mihomo] Verified and installed ${targetKey} -> ${path.relative(REPO_ROOT, binPath)} (sha256 ${binarySha.slice(0, 12)}…)`);
}

async function main() {
    const args = process.argv.slice(2);
    const force = args.includes('--force');
    const all = args.includes('--all');
    const targetIdx = args.indexOf('--target');
    const explicitTarget = targetIdx >= 0 ? args[targetIdx + 1] : null;

    const targets = all
        ? Object.keys(MIHOMO_TARGETS)
        : explicitTarget
            ? explicitTarget.split(',').map((t) => t.trim()).filter(Boolean)
            : [`${process.platform}-${process.arch}`];

    for (const target of targets) {
        await fetchTarget(target, force);
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((err) => {
        console.error('[mihomo] Fetch failed:', err instanceof Error ? err.message : err);
        process.exit(1);
    });
}
