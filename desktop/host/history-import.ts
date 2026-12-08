import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, readFile, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedHandle } from '../../packages/engine/src/tooling/boundedRead';
import { archiveLimit, archivedThread, importedMessageLimit, type ArchivedThread, type HistoryCommand } from '../shared/history-import';
import { outputLimit } from '../shared/thread-limits';
import type { Reply } from '../shared/contracts';
import { sameFileVersion } from './read-project-file';

const maxSnapshot = 8 * 1024 ** 2;
const maxArchive = 8 * 1024 ** 2;
const scanLimit = 256;
const archive = z.strictObject({ version: z.literal(1), items: z.array(archivedThread).max(archiveLimit) });
const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

async function readSource(file: string, budget: { remaining: number; limited: boolean }) {
    if (await realpath(file) !== file) throw new Error('Source path redirected.');
    const expected = await lstat(file);
    if (!expected.isFile()) throw new Error('Invalid source file.');
    if (expected.size > maxSnapshot || expected.size > budget.remaining) {
        budget.limited = true;
        throw new Error('History exceeds the scan budget.');
    }
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        if (!sameFileVersion(expected, await handle.stat())) throw new Error('Source file replaced.');
        budget.remaining -= expected.size;
        const bytes = await readBoundedHandle(handle, expected.size);
        if (bytes.length !== expected.size || !sameFileVersion(expected, await handle.stat()) || await realpath(file) !== file) {
            throw new Error('Source file changed.');
        }
        return record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    } finally {
        await handle.close();
    }
}

function resultText(value: unknown): string | undefined {
    const row = record(value);
    return typeof row?.persian_explanation === 'string' ? row.persian_explanation : undefined;
}

function conversation(snapshot: Record<string, unknown>) {
    if (!Array.isArray(snapshot.uiHistory)) return;
    const messages: ArchivedThread['messages'] = [];
    let limited = false;
    const add = (role: 'user' | 'assistant', value: unknown, interrupted?: boolean) => {
        if (typeof value !== 'string' || !value.trim()) return;
        if (value.length > outputLimit) limited = true;
        messages.push({ role, text: value.slice(0, outputLimit).toWellFormed(), ...(interrupted ? { interrupted } : {}) });
    };
    for (const value of snapshot.uiHistory) {
        const row = record(value);
        if (!row || row.hidden === true) continue;
        if (row.role === 'user') add('user', row.content);
        if (row.role !== 'assistant') continue;
        const results = Array.isArray(row.events)
            ? row.events.map(record).filter((event): event is Record<string, unknown> => event?.type === 'result')
            : [];
        const text = results.map(resultText).filter(Boolean).join('\n\n');
        const interrupted = results.some(event => event.error_key === 'requestCancelled' || event.error_key === 'localNoResponse');
        let content = row.content;
        if (!text && typeof content === 'string' && content.trimStart().startsWith('{')) {
            try {
                const parsed = record(JSON.parse(content));
                if (parsed && ['persian_explanation', 'error', 'error_key', 'commands'].some(key => key in parsed)) content = resultText(parsed);
            } catch {
                // Plain text can begin with a brace.
            }
        }
        add('assistant', text || content, interrupted);
    }
    const pending = record(snapshot.pendingTurn);
    if (pending && pending.hidden !== true) {
        add('user', pending.prompt, true);
        add('assistant', pending.text, true);
    }
    if (!messages.length) return;
    const first = messages.find(row => row.role === 'user')?.text ?? messages[0].text;
    const title = (typeof snapshot.title === 'string' && snapshot.title.trim() ? snapshot.title : first)
        .trim().split(/\r?\n/, 1)[0].trim().slice(0, 160).toWellFormed();
    const retained = messages.slice(-importedMessageLimit);
    const id = createHash('sha256').update(JSON.stringify(messages)).digest('hex');
    return { item: { id, title, messages: retained }, limited: limited || retained.length < messages.length };
}

export async function stageHistory(folder: string, workspace: string, items: ArchivedThread[]) {
    const root = await realpath(folder);
    const sessions = path.join(root, 'sessions');
    const candidates: string[] = [];
    let recognized = false;
    let limited = false;
    let skipped = 0;
    const budget = { remaining: 32 * 1024 ** 2, limited: false };
    if (await realpath(sessions).catch(() => undefined) === sessions) {
        const directory = await opendir(sessions);
        recognized = true;
        let scanned = 0;
        for await (const entry of directory) {
            if (++scanned > scanLimit) { limited = true; break; }
            if (!/^[a-f0-9-]{16,64}$/i.test(entry.name)) continue;
            if (entry.isDirectory()) candidates.push(path.join(sessions, entry.name, 'snapshot.json'));
            else skipped++;
        }
    }
    const next: ArchivedThread[] = [];
    const known = new Set(items.map(item => item.id));
    let used = Buffer.byteLength(JSON.stringify({ version: 1, items }));
    let duplicates = 0;
    const add = (snapshot?: Record<string, unknown>) => {
        const converted = snapshot && conversation(snapshot);
        if (!converted) { skipped++; return; }
        const { item, limited: trimmed } = converted;
        if (known.has(item.id)) { duplicates++; return; }
        const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
        if (next.length + items.length >= archiveLimit || used + bytes > maxArchive) { skipped++; limited = true; return; }
        used += bytes;
        limited ||= trimmed;
        known.add(item.id);
        next.push(item);
    };
    for (const file of candidates.sort()) {
        const snapshot = await readSource(file, budget).catch(() => undefined);
        const location = snapshot?.workspace;
        add(typeof location === 'string' && path.isAbsolute(location) && path.relative(workspace, location) === '' ? snapshot : undefined);
    }
    const legacy = path.join(root, 'local-sessions.json');
    if (await lstat(legacy).catch(() => undefined)) {
        recognized = true;
        const snapshots = await readSource(legacy, budget).catch(() => undefined);
        const key = createHash('sha256').update(path.resolve(workspace)).digest('hex');
        if (snapshots) {
            if (Object.hasOwn(snapshots, key)) add(record(snapshots[key]));
            skipped += Object.keys(snapshots).filter(candidate => candidate !== key).length;
        } else {
            skipped++;
        }
    }
    if (!recognized) return;
    return { next, counts: { ready: next.length, duplicates, skipped, limited: limited || budget.limited } };
}

export class ImportedHistory {
    private staged?: { token: string; projectId: string; next: ArchivedThread[] };
    constructor(private readonly data: string) {}

    async handle(workspace: string, command: HistoryCommand): Promise<Reply> {
        const folder = path.join(this.data, 'projects', command.projectId);
        const file = path.join(folder, 'extension-history.json');
        const items = await this.load(file);
        if (command.type === 'listHistory') return {
            status: 'historyList', items: items.map(({ id, title }) => ({ id, title })),
        };
        if (command.type === 'readHistory') {
            const thread = items.find(item => item.id === command.id);
            return thread ? { status: 'historyThread', thread } : { status: 'error', code: 'invalidRequest' };
        }
        if (command.type === 'previewHistory') {
            this.staged = undefined;
            const staged = path.isAbsolute(command.folder) && await stageHistory(command.folder, workspace, items).catch(() => undefined);
            if (!staged) return { status: 'error', code: 'invalidHistoryFolder' };
            const token = randomUUID();
            if (staged.next.length) this.staged = { token, projectId: command.projectId, next: staged.next };
            return { status: 'historyPreview', token, counts: staged.counts };
        }
        const staged = this.staged;
        if (!staged || staged.token !== command.token || staged.projectId !== command.projectId) {
            return { status: 'error', code: 'invalidRequest' };
        }
        const known = new Set(items.map(item => item.id));
        const fresh = staged.next.filter(item => !known.has(item.id));
        if (!fresh.length) return { status: 'error', code: 'invalidRequest' };
        const payload = JSON.stringify(archive.parse({ version: 1, items: [...items, ...fresh] }));
        if (Buffer.byteLength(payload) > maxArchive) return { status: 'error', code: 'storageUnavailable' };
        await mkdir(folder, { recursive: true, mode: 0o700 });
        const temp = path.join(folder, `history-${randomUUID()}.tmp`);
        try {
            const handle = await open(temp, 'wx', 0o600);
            try {
                await handle.writeFile(payload);
                await handle.sync();
            } finally {
                await handle.close();
            }
            await rename(temp, file);
            this.staged = undefined;
        } finally {
            await rm(temp, { force: true }).catch(() => undefined);
        }
        return { status: 'historySaved', count: fresh.length };
    }

    private async load(file: string) {
        try {
            return archive.parse(JSON.parse(await readFile(file, 'utf8'))).items;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }
    }
}
