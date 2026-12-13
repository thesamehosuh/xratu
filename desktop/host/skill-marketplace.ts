import { createHash, randomUUID } from 'node:crypto';
import { readBoundedFileSync } from '../../packages/engine/src/tooling/boundedRead';
import { realpath } from 'node:fs/promises';
import os from 'node:os';
import { SafeDirectory } from './safe-directory';
import path from 'node:path';
import { z } from 'zod';
import { isOfflineMode } from '../../packages/engine/src/networkPolicy';
import { proxyFetch } from '../../packages/engine/src/proxyFetch';
import {
    MAX_DESCRIPTION_CHARS, MAX_NAME_CHARS, MAX_RAW_FILE_BYTES, NAME_RE, parseSkillMd,
} from '../../packages/engine/src/skills';
import type { Command, Reply } from '../shared/contracts';
import { marketReceipt, marketEntry, type BrowseSkills, type SkillPreview } from '../shared/ecosystem-contracts';
import { getProxyDispatcherForUrl } from './network-policy';

type MarketCommand = Extract<Command, { type: 'browseSkills' | 'previewSkill' | 'installSkill' }>;
type Failure = Extract<Reply, { status: 'skillMarketError' }>['reason'];
class MarketError extends Error {
    constructor(readonly reason: Failure) { super(reason); }
}

const treeSchema = z.object({
    truncated: z.literal(false),
    tree: z.array(z.object({
        path: z.string(), mode: z.string(), type: z.string(),
        sha: z.string().regex(/^[a-f0-9]{40}$/), size: z.int().nonnegative().optional(),
    })),
});
type BlobEntry = z.infer<typeof treeSchema>['tree'][number] & { relative: string };
type Preview = {
    projectId?: string;
    source: string;
    name: string;
    files: BlobEntry[];
    revision: string;
    expires: number;
};
const packageLimit = 32 * 1024 * 1024;

const receiptFile = '.xratu-source.json';

export function readMarketReceipt(dir: string) {
    try {
        const file = path.join(dir, receiptFile);
        const bytes = readBoundedFileSync(file, 1024, true);
        if (bytes.length > 1024) return;
        return marketReceipt.parse(JSON.parse(bytes.toString('utf8')));
    } catch { return undefined; }
}

function revisionOf(files: { relative: string; sha: string; mode?: string }[], withMode = true) {
    const hashes = files.map(file => withMode ? [file.relative, file.sha, file.mode === '100755' ? 'x' : '-'] : [file.relative, file.sha]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return createHash('sha256').update(JSON.stringify(hashes)).digest('hex');
}

function blobHash(bytes: Buffer) {
    return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

// An update is allowed only for the same publisher, after verifying the installed
// tree. Treat extra files, empty subdirectories and links as local changes.
function assertUnmodified(target: SafeDirectory, source: string, expected: string) {
    const receipt = marketReceipt.parse(JSON.parse(target.read(receiptFile, 1024).toString('utf8')));
    if (receipt.source !== source || receipt.revision !== expected) throw new MarketError('marketConflict');
    const files: { relative: string; sha: string; mode: string }[] = [];
    let total = 0;
    function walk(dir: SafeDirectory, prefix: string) {
        const entries = dir.list();
        if (!entries.length) throw new MarketError('marketConflict');
        for (const entry of entries) {
            const relative = prefix + entry.name;
            if (relative === receiptFile) continue;
            if (entry.type === 'directory') {
                const child = dir.child(entry.name);
                try { walk(child, relative + '/'); } finally { child.close(); }
            } else {
                if (entry.type !== 'file' || files.length >= 2048) throw new MarketError('marketConflict');
                const bytes = dir.read(entry.name, packageLimit - total);
                total += bytes.length;
                files.push({ relative, sha: blobHash(bytes), mode: entry.executable ? '100755' : '100644' });
            }
        }
    }
    walk(target, '');
    if (revisionOf(files, false) !== (receipt.contentRevision ?? expected)
        || (receipt.contentRevision && process.platform !== 'win32' && revisionOf(files) !== expected)) throw new MarketError('marketConflict');
}

async function download(url: string, limit: number, signal: AbortSignal): Promise<Buffer> {
    const response = await proxyFetch(url, {
        signal, redirect: 'error', dispatcher: getProxyDispatcherForUrl(url, 'auto'),
        headers: { 'User-Agent': 'XratuDesktop' },
    });
    if (!response.ok || !response.body) {
        await response.body?.cancel();
        if (response.status === 403 || response.status === 429) throw new MarketError('marketRateLimit');
        throw new MarketError(response.status === 404 ? 'marketMissing' : 'marketNetwork');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) {
            await reader.cancel();
            throw new MarketError('marketInvalid');
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks, bytes);
}

async function json(url: string, limit: number, signal: AbortSignal): Promise<unknown> {
    const bytes = await download(url, limit, signal);
    try { return JSON.parse(bytes.toString('utf8')); }
    catch { throw new MarketError('marketInvalid'); }
}

async function catalog({ query, feed, page }: BrowseSkills) {
    const url = query
        ? 'https://skills.sh/api/search?' + new URLSearchParams({ q: query, limit: '100' })
        : `https://skills.sh/api/skills/${feed}/${page}`;
    const payload = z.object({ skills: z.array(z.unknown()).max(500), hasMore: z.boolean().optional() })
        .parse(await json(url, 4_000_000, AbortSignal.timeout(18_000)));
    const entries = payload.skills.flatMap(raw => {
        const parsed = marketEntry.safeParse(raw);
        return parsed.success ? [parsed.data] : [];
    });
    if (payload.skills.length && !entries.length) throw new MarketError('marketInvalid');
    return { status: 'skillCatalog' as const, entries, hasMore: !query && !!payload.hasMore };
}

// Git paths are POSIX even on Windows. Reject aliases, device names, ADS, traversal and links.
export function validMarketPath(file: string) {
    return file.length <= 1024 && file.split('/').every(part =>
        part && part.length <= 255 && !/[. ]$/.test(part) && !/[\p{Cc}\\:*?"<>|]/u.test(part)
        && !/^(?:\.git|con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));
}

async function blob(source: string, file: BlobEntry, signal: AbortSignal) {
    const encoded = file.path.split('/').map(encodeURIComponent).join('/');
    const bytes = await download(`https://raw.githubusercontent.com/${source}/HEAD/${encoded}`, file.size!, signal);
    const digest = blobHash(bytes);
    if (digest !== file.sha) throw new MarketError('marketChanged');
    return bytes;
}

async function prepare(source: string, skillId: string, projectId?: string) {
    const signal = AbortSignal.timeout(45_000);
    const { tree } = treeSchema.parse(await json(
        `https://api.github.com/repos/${source}/git/trees/HEAD?recursive=1`, 20_000_000, signal,
    ));
    const rank = (file: string) => {
        const dir = file.split('/').at(-2);
        if (file === 'skills/' + skillId + '/SKILL.md') return 0;
        if (dir === skillId) return 1;
        if (dir && skillId.endsWith('-' + dir)) return 2;
        return file === 'SKILL.md' ? 3 : 4;
    };
    const candidates = tree.filter(f => (f.path === 'SKILL.md' || f.path.endsWith('/SKILL.md')) && rank(f.path) < 4)
        .sort((a, b) => rank(a.path) - rank(b.path) || a.path.length - b.path.length);
    for (const candidate of candidates) {
        if (!validMarketPath(candidate.path) || !/^100(644|755)$/.test(candidate.mode)
            || !candidate.size || candidate.size > MAX_RAW_FILE_BYTES) throw new MarketError('marketInvalid');
        let content: string;
        try { content = new TextDecoder('utf-8', { fatal: true }).decode(await blob(source, { ...candidate, relative: 'SKILL.md' }, signal)); }
        catch (error) { if (error instanceof MarketError) throw error; throw new MarketError('marketInvalid'); }
        const { name, description, body } = parseSkillMd(content);
        if (name !== skillId) continue;
        if (!NAME_RE.test(name) || name.length > MAX_NAME_CHARS || !validMarketPath(name)
            || !description || description.length > MAX_DESCRIPTION_CHARS || !body) throw new MarketError('marketInvalid');
        const prefix = candidate.path.slice(0, -'SKILL.md'.length);
        const files = tree.filter(f => f.type !== 'tree' && f.path.startsWith(prefix))
            .map(f => ({ ...f, relative: f.path.slice(prefix.length) }));
        const seen = new Set<string>();
        let bytes = 0;
        for (const file of files) {
            const key = file.relative.normalize('NFC').toLowerCase();
            if (key === receiptFile || !validMarketPath(file.relative) || !validMarketPath(file.path) || seen.has(key)
                || file.type !== 'blob' || !/^100(644|755)$/.test(file.mode)
                || file.size === undefined) throw new MarketError('marketInvalid');
            seen.add(key);
            bytes += file.size;
        }
        if (bytes > packageLimit || files.length > 2048) throw new MarketError('marketInvalid');
        const revision = revisionOf(files);
        const preview: SkillPreview = {
            revision,
            status: 'skillPreview', token: randomUUID(), name, content, bytes, files: files.map(f => f.relative),
        };
        return { preview, manifest: { source, projectId, name, files, revision, expires: Date.now() + 15 * 60_000 } };
    }
    throw new MarketError('marketMissing');
}

async function install(manifest: Preview, scope: 'global' | 'project', root?: string, home?: string, replaceRevision?: string) {
    const signal = AbortSignal.timeout(110_000);
    const queue = [...manifest.files];
    const contents = new Map<string, Buffer>();
    // Verify the whole reviewed manifest before creating any files in the destination.
    await Promise.all(Array.from({ length: 6 }, async () => {
        for (let file = queue.pop(); file; file = queue.pop()) {
            contents.set(file.relative, await blob(manifest.source, file, signal));
        }
    }));
    if (isOfflineMode()) throw new MarketError('marketNetwork');
    try {
        if (scope === 'project' && (!root || await realpath(root) !== root)) throw new MarketError('marketStorage');
        const pinned = SafeDirectory.pin(scope === 'project' ? root! : await realpath(home ?? os.homedir()));
        const handles: SafeDirectory[] = [pinned];
        try {
            const xratu = pinned.child('.xratu', true); handles.push(xratu);
            const base = xratu.child('skills', true); handles.push(base);
            if (replaceRevision) {
                const target = base.child(manifest.name);
                try { assertUnmodified(target, manifest.source, replaceRevision); } finally { target.close(); }
            } else if (base.list().some(entry => entry.name === manifest.name)) throw new MarketError('marketConflict');
            const stageName = '.install-' + randomUUID();
            const stage = base.child(stageName, true); handles.push(stage);
            for (const [relative, bytes] of contents) {
                const parts = relative.split('/');
                let parent = stage;
                const children: SafeDirectory[] = [];
                try {
                    for (const part of parts.slice(0, -1)) { parent = parent.child(part, true); children.push(parent); }
                    parent.write(parts.at(-1)!, bytes, manifest.files.find(file => file.relative === relative)?.mode === '100755');
                } finally { for (const child of children.reverse()) child.close(); }
            }
            stage.write(receiptFile, Buffer.from(JSON.stringify({ source: manifest.source, revision: manifest.revision, contentRevision: revisionOf(manifest.files, false) })));
            if (replaceRevision) {
                const target = base.child(manifest.name);
                try { assertUnmodified(target, manifest.source, replaceRevision); } finally { target.close(); }
                const backupName = '.previous-' + randomUUID();
                base.move(manifest.name, base, backupName);
                try {
                    const backup = base.child(backupName);
                    try { assertUnmodified(backup, manifest.source, replaceRevision); } finally { backup.close(); }
                    stage.close();
                    base.move(stageName, base, manifest.name);
                } catch (error) {
                    try { base.move(backupName, base, manifest.name); } catch { /* Preserve both trees when another writer owns the name. */ }
                    throw error;
                }
            } else {
                if (base.list().some(entry => entry.name === manifest.name)) throw new MarketError('marketConflict');
                stage.close();
                base.move(stageName, base, manifest.name);
            }
            // Retain previous trees and failed stages for recovery without recursive path cleanup.
        } finally { for (const handle of handles.reverse()) handle.close(); }
    } catch (error) {
        if (error instanceof MarketError) throw error;
        throw new MarketError('marketStorage');
    }
}

export class SkillMarketplace {
    private readonly previews = new Map<string, Preview>();
    private readonly listed = new Set<string>();
    constructor(private readonly home?: string) {}

    async handle(command: MarketCommand, root?: string): Promise<Reply | undefined> {
        if (isOfflineMode()) return { status: 'error', code: 'offlineBlocked' };
        try {
            if (command.type === 'browseSkills') {
                const result = await catalog(command);
                for (const entry of result.entries) this.listed.add(entry.source + '/' + entry.skillId);
                return result;
            }
            if (command.projectId && !root) return { status: 'error', code: 'invalidRequest' };
            if (command.type === 'previewSkill') {
                const { source, skillId, projectId } = command;
                if (!source.includes('/') || !this.listed.has(source + '/' + skillId)) throw new MarketError('marketMissing');
                const { preview, manifest } = await prepare(source, skillId, projectId);
                for (const [key, entry] of this.previews) if (entry.expires <= Date.now()) this.previews.delete(key);
                this.previews.set(preview.token, manifest);
                return preview;
            }
            const manifest = this.previews.get(command.token);
            if (!manifest || manifest.expires <= Date.now() || manifest.projectId !== command.projectId
                || (command.scope === 'project' && !root)) throw new MarketError('marketChanged');
            this.previews.delete(command.token);
            await install(manifest, command.scope, root, this.home, command.replaceRevision);
            return undefined;
        } catch (error) {
            if (isOfflineMode()) return { status: 'error', code: 'offlineBlocked' };
            return { status: 'skillMarketError', reason: error instanceof MarketError ? error.reason
                : error instanceof z.ZodError ? 'marketInvalid' : 'marketNetwork' };
        }
    }
}
