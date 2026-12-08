import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
    filePreviewLimit, folderName, maxDirectoryEntries, maxFolders,
    type DirectoryEntry, type Reply,
} from '../shared/contracts';
import { projectFilePath } from '../shared/text-attachment';
import { readBoundedHandle } from '../../packages/engine/src/tooling/boundedRead';
import { isPrivateWorkspacePath } from './project-edit';
import { sameFileVersion } from './read-project-file';

function resolveDirectory(root: string, directory: readonly string[]): string | undefined {
    if (directory.some((name) => !folderName.safeParse(name).success)) return undefined;
    const target = path.join(root, ...directory);
    const relative = path.relative(root, target);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return undefined;
    return target;
}

// T3 Code WorkspaceEntries.browse, adapted to a selected canonical project root.
export async function browseProjectFolders(
    root: string, directory: readonly string[], prefix: string,
): Promise<Reply> {
    const target = resolveDirectory(root, directory);
    if (!target) return { status: 'error', code: 'invalidRequest' };

    try {
        if (await realpath(target) !== target) return { status: 'error', code: 'folderUnavailable' };
        const entries = await readdir(target, { withFileTypes: true });
        if (await realpath(target) !== target) return { status: 'error', code: 'folderUnavailable' };
        const showHidden = prefix === '' || prefix.startsWith('.');
        const lowerPrefix = prefix.toLowerCase();
        const names = entries.filter((entry) =>
            entry.isDirectory() &&
            entry.name.toLowerCase().startsWith(lowerPrefix) &&
            (showHidden || !entry.name.startsWith('.')) &&
            folderName.safeParse(entry.name).success,
        ).map((entry) => entry.name).sort((left, right) => left.localeCompare(right));
        return { status: 'folders', names: names.slice(0, maxFolders), truncated: names.length > maxFolders };
    } catch {
        return { status: 'error', code: 'folderUnavailable' };
    }
}

export async function listProjectDirectory(
    root: string, appData: string, directory: readonly string[], filter = '',
): Promise<Reply> {
    const target = resolveDirectory(root, directory);
    if (!target) return { status: 'error', code: 'invalidRequest' };
    if (isPrivateWorkspacePath(appData, root, target)) return { status: 'error', code: 'folderUnavailable' };

    try {
        if (await realpath(target) !== target) return { status: 'error', code: 'folderUnavailable' };
        const rawEntries = await readdir(target, { withFileTypes: true });
        if (await realpath(target) !== target) return { status: 'error', code: 'folderUnavailable' };

        const needle = filter.trim().toLowerCase();
        const dirs: DirectoryEntry[] = [];
        const files: DirectoryEntry[] = [];

        for (const entry of rawEntries) {
            if (!folderName.safeParse(entry.name).success) continue;
            if (needle && !entry.name.toLowerCase().includes(needle)) continue;
            const fullPath = path.join(target, entry.name);
            if (isPrivateWorkspacePath(appData, root, fullPath)) continue;
            if (entry.isDirectory()) {
                dirs.push({ name: entry.name, kind: 'dir' });
            } else if (entry.isFile()) {
                const info = await stat(fullPath).catch(() => undefined);
                files.push({
                    name: entry.name,
                    kind: 'file',
                    size: info && Number.isSafeInteger(info.size) ? info.size : undefined,
                });
            }
        }

        dirs.sort((a, b) => a.name.localeCompare(b.name));
        files.sort((a, b) => a.name.localeCompare(b.name));
        const combined = [...dirs, ...files];
        return {
            status: 'directoryEntries',
            directory: [...directory],
            entries: combined.slice(0, maxDirectoryEntries),
            truncated: combined.length > maxDirectoryEntries,
        };
    } catch {
        return { status: 'error', code: 'folderUnavailable' };
    }
}

export async function readProjectFilePreview(
    root: string, appData: string, filePath: string,
): Promise<Reply> {
    const parsed = projectFilePath.safeParse(filePath);
    if (!parsed.success || /^[\\/]{2}/.test(filePath)) return { status: 'error', code: 'invalidRequest' };
    const full = path.join(root, ...parsed.data.split('/'));
    if (isPrivateWorkspacePath(appData, root, full)) return { status: 'error', code: 'fileUnavailable' };

    try {
        const real = await realpath(full);
        if (real !== full || isPrivateWorkspacePath(appData, root, real)) return { status: 'error', code: 'fileUnavailable' };
        const expected = await lstat(full);
        if (!expected.isFile()) return { status: 'error', code: 'fileUnavailable' };
        const handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            const opened = await handle.stat();
            const recheckedReal = await realpath(full);
            if (!opened.isFile() || !sameFileVersion(opened, expected) || recheckedReal !== full || isPrivateWorkspacePath(appData, root, recheckedReal)) {
                return { status: 'error', code: 'fileUnavailable' };
            }
            const bytes = await readBoundedHandle(handle, filePreviewLimit);
            const truncated = bytes.length > filePreviewLimit;
            const slice = truncated ? bytes.subarray(0, filePreviewLimit) : bytes;
            if (slice.includes(0)) {
                return {
                    status: 'fileContent',
                    path: parsed.data,
                    content: '',
                    size: opened.size,
                    truncated: false,
                    binary: true,
                };
            }
            const content = new TextDecoder('utf-8', { fatal: false }).decode(slice);
            return {
                status: 'fileContent',
                path: parsed.data,
                content,
                size: opened.size,
                truncated,
                binary: false,
            };
        } finally {
            await handle.close();
        }
    } catch {
        return { status: 'error', code: 'fileUnavailable' };
    }
}
