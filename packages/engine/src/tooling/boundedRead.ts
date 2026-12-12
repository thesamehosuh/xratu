import * as fsSync from 'fs';
import * as fs from 'fs/promises';

/** Read at most limit + 1 bytes so callers can detect overflow without
 * materializing a growing file. A descriptor pins the selected file. */
export async function readBoundedFile(file: string, limit: number, rejectLinks = false): Promise<Buffer> {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid read limit');
    const before = rejectLinks ? await fs.lstat(file) : undefined;
    if (before && !before.isFile()) throw new Error('Not a regular file');
    const handle = await fs.open(file, fsSync.constants.O_RDONLY | (rejectLinks ? fsSync.constants.O_NOFOLLOW ?? 0 : 0) | (fsSync.constants.O_NONBLOCK ?? 0));
    try {
        const info = await handle.stat();
        if (!info.isFile()) throw new Error('Not a regular file');
        if (before && (before.dev !== info.dev || before.ino !== info.ino)) throw new Error('File changed');
        return await readBoundedHandle(handle, limit);
    } finally { await handle.close(); }
}

/** Synchronous counterpart to `readBoundedFile` for descriptor-pinned reads. */
export function readBoundedFileSync(file: string, limit: number, rejectLinks = false): Buffer {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid read limit');
    const before = rejectLinks ? fsSync.lstatSync(file) : undefined;
    if (before && !before.isFile()) throw new Error('Not a regular file');
    const fd = fsSync.openSync(file, fsSync.constants.O_RDONLY | (rejectLinks ? fsSync.constants.O_NOFOLLOW ?? 0 : 0) | (fsSync.constants.O_NONBLOCK ?? 0));
    try {
        const info = fsSync.fstatSync(fd);
        if (!info.isFile()) throw new Error('Not a regular file');
        if (before && (before.dev !== info.dev || before.ino !== info.ino)) throw new Error('File changed');
        const chunks: Buffer[] = [];
        let length = 0;
        while (length <= limit) {
            const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - length));
            const bytesRead = fsSync.readSync(fd, chunk, 0, chunk.length, length);
            if (!bytesRead) break;
            chunks.push(chunk.subarray(0, bytesRead));
            length += bytesRead;
        }
        return Buffer.concat(chunks, length);
    } finally {
        fsSync.closeSync(fd);
    }
}

export async function readBoundedHandle(handle: fs.FileHandle, limit: number): Promise<Buffer> {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid read limit');
    const chunks: Buffer[] = [];
    let length = 0;
    while (length <= limit) {
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - length));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, length);
        if (!bytesRead) break;
        chunks.push(chunk.subarray(0, bytesRead));
        length += bytesRead;
    }
    return Buffer.concat(chunks, length);
}
