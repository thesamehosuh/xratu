import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedHandle } from '../../packages/engine/src/tooling/boundedRead';
import { projectFilePath } from '../shared/text-attachment';

export const projectTextLimit = 32_768;
const input = z.strictObject({ path: projectFilePath });

export function sameFileVersion(a: Stats, b: Stats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size &&
        a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.nlink === b.nlink;
}

export async function projectFileVersion(workspace: string, value: unknown, limit = projectTextLimit) {
    const parsed = input.parse(value);
    if (/^[\\/]{2}/.test(parsed.path)) {
        throw new Error('Use a relative project file path.');
    }

    const file = path.join(workspace, ...parsed.path.split('/'));
    if (await realpath(file) !== file) throw new Error('Symbolic paths are unavailable.');
    const expected = await lstat(file);
    if (!expected.isFile()) throw new Error('Choose a regular file.');
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const opened = await handle.stat();
        if (!opened.isFile() || !sameFileVersion(opened, expected) ||
            await realpath(file) !== file) {
            throw new Error('File changed before it could be read.');
        }
        const bytes = await readBoundedHandle(handle, limit);
        if (bytes.length > limit) throw new Error('File exceeds the read limit.');
        if (bytes.includes(0)) throw new Error('Choose a UTF-8 text file.');
        if (!sameFileVersion(opened, await handle.stat())) throw new Error('File changed while it was being read.');
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return { path: parsed.path, file, text, bytes, info: opened };
    } finally {
        await handle.close();
    }
}

export async function readProjectFile(workspace: string, value: unknown): Promise<{ path: string; text: string }> {
    const { path, text } = await projectFileVersion(workspace, value);
    return { path, text };
}
