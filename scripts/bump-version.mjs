#!/usr/bin/env node
/**
 * Synchronize or validate the Xratu SemVer version across all workspace manifests,
 * shared version constants, SDK/engine client headers, and test fixtures.
 *
 * Usage:
 *   node scripts/bump-version.mjs 0.2.0
 *   node scripts/bump-version.mjs 0.2.0-beta.1
 *   node scripts/bump-version.mjs --check
 *   node scripts/bump-version.mjs --check --tag v0.2.0
 */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;

function parseArgs(argv) {
    let check = false;
    let tag = null;
    let version = null;
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--check') {
            check = true;
        } else if (arg === '--tag') {
            tag = argv[i + 1] ?? '';
            i += 1;
        } else if (arg.startsWith('--tag=')) {
            tag = arg.slice('--tag='.length);
        } else if (!arg.startsWith('-') && !version) {
            version = arg;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    return { check, tag, version };
}

async function readJson(relPath) {
    const abs = path.join(ROOT, relPath);
    return JSON.parse(await readFile(abs, 'utf8'));
}

async function updateTextFile(relPath, replacer, checkOnly, mismatches) {
    const abs = path.join(ROOT, relPath);
    const before = await readFile(abs, 'utf8');
    const after = replacer(before);
    if (after === before) return false;
    if (checkOnly) {
        mismatches.push(relPath);
        return true;
    }
    await writeFile(abs, after, 'utf8');
    return true;
}

async function run() {
    const { check, tag, version: rawVersion } = parseArgs(process.argv.slice(2));
    const rootPkg = await readJson('package.json');
    const targetVersion = check ? rootPkg.version : (rawVersion ?? '').replace(/^v/, '');

    if (!SEMVER_RE.test(targetVersion)) {
        throw new Error(
            `Invalid version "${targetVersion}". Expected SemVer like 0.2.0 or 0.2.0-beta.1.`,
        );
    }

    if (tag !== null) {
        const expectedTag = `v${targetVersion}`;
        if (tag !== expectedTag) {
            throw new Error(`Tag "${tag}" does not match package.json version "${targetVersion}" (expected "${expectedTag}").`);
        }
    }

    const mismatches = [];
    const changed = [];

    const jsonFiles = ['package.json', 'packages/engine/package.json', 'packages/sdk/package.json'];
    for (const rel of jsonFiles) {
        const dirty = await updateTextFile(
            rel,
            (text) => text.replace(/("version"\s*:\s*")([^"]+)(")/, `$1${targetVersion}$3`),
            check,
            mismatches,
        );
        if (dirty) changed.push(rel);
    }

    // Update package-lock.json root and workspace package entries cleanly without re-resolving deps.
    {
        const rel = 'package-lock.json';
        const abs = path.join(ROOT, rel);
        const raw = await readFile(abs, 'utf8');
        const lock = JSON.parse(raw);
        let lockDirty = false;
        if (lock.version !== targetVersion) {
            lock.version = targetVersion;
            lockDirty = true;
        }
        for (const pkgKey of ['', 'packages/engine', 'packages/sdk']) {
            const entry = lock.packages?.[pkgKey];
            if (entry && entry.version !== targetVersion) {
                entry.version = targetVersion;
                lockDirty = true;
            }
        }
        if (lockDirty) {
            if (check) {
                mismatches.push(rel);
            } else {
                await writeFile(abs, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
                changed.push(rel);
            }
        }
    }

    const textTargets = [
        {
            rel: 'desktop/shared/version.ts',
            replace: (s) => s.replace(
                /(export const XRATU_APP_VERSION = ')([^']+)(';)/,
                `$1${targetVersion}$3`,
            ),
        },
        {
            rel: 'packages/engine/src/mcp/mcpClient.ts',
            replace: (s) => s.replace(
                /(clientInfo:\s*\{\s*name:\s*'xratu-desktop',\s*version:\s*')([^']+)('\s*\})/g,
                `$1${targetVersion}$3`,
            ),
        },
        {
            rel: 'packages/sdk/src/client.ts',
            replace: (s) => s.replace(
                /(async initialize\(clientName = 'xratu-sdk', clientVersion = ')([^']+)('\))/,
                `$1${targetVersion}$3`,
            ),
        },
        {
            rel: 'packages/sdk/README.md',
            replace: (s) => s.replace(/xratu-sdk-\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?\.tgz/g, `xratu-sdk-${targetVersion}.tgz`),
        },
        {
            rel: 'desktop/test/window.cjs',
            replace: (s) => s.replace(/'Xratu \d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?'/g, `'Xratu ${targetVersion}'`),
        },
        {
            rel: 'desktop/test/external-api-sdk.test.ts',
            replace: (s) => s
                .replace(/(appVersion:\s*')([^']+)(')/g, `$1${targetVersion}$3`)
                .replace(/(app:\s*'xratu-desktop',\s*version:\s*')([^']+)(')/g, `$1${targetVersion}$3`),
        },
    ];

    for (const target of textTargets) {
        const dirty = await updateTextFile(target.rel, target.replace, check, mismatches);
        if (dirty) changed.push(target.rel);
    }

    if (check) {
        if (mismatches.length > 0) {
            console.error(`Version mismatch against package.json (${targetVersion}) in:\n- ${mismatches.join('\n- ')}`);
            process.exit(1);
        }
        console.log(`Version check passed: ${targetVersion}${tag ? ` (tag ${tag})` : ''}`);
        return;
    }

    if (changed.length === 0) {
        console.log(`Already at version ${targetVersion}.`);
    } else {
        console.log(`Updated version to ${targetVersion} in ${changed.length} files:\n- ${changed.join('\n- ')}`);
    }
}

run().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
});
