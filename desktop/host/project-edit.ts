import { randomUUID } from 'node:crypto';
import { lstat, open, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { renameWithRetry } from '../../packages/engine/src/local/localSessionStore';
import { resolveEditContentFrom, resolveEditMode } from '../../packages/engine/src/tooling/editFileArgs';
import { resolvedPath } from '../../packages/engine/src/tooling/paths';
import { computeDiffHunks } from '../../src/diffHunks';
import { projectFileVersion, projectTextLimit, sameFileVersion } from './read-project-file';

const args = z.strictObject({
    path: z.string(),
    mode: z.unknown().optional(),
    new_content: z.unknown().optional(),
    content: z.unknown().optional(),
    contents: z.unknown().optional(),
    text: z.unknown().optional(),
});

export function inAppData(directory: string, file: string) {
    const canonDir = resolvedPath(directory);
    const canonFile = resolvedPath(file);
    const comparableDir = process.platform === 'win32' ? canonDir.toLowerCase() : canonDir;
    const comparableFile = process.platform === 'win32' ? canonFile.toLowerCase() : canonFile;
    const relative = path.relative(comparableDir, comparableFile);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

/** Managed worktrees are checkouts, not private state. Only the assigned
 * checkout is exempt; its parent, siblings and symlink targets stay private. */
export function isPrivateWorkspacePath(directory: string, workspace: string, file: string): boolean {
    if (!inAppData(directory, file)) return false;
    const root = resolvedPath(workspace);
    const managedBase = resolvedPath(path.join(directory, 'worktrees'));
    const parts = path.relative(managedBase, root).split(path.sep);
    const assignedWorktree = parts.length === 2 && /^[a-f0-9]{12}$/i.test(parts[0])
        && !!parts[1] && parts[1] !== '.' && parts[1] !== '..';
    return !assignedWorktree || !inAppData(root, file);
}

export async function previewEdit(workspace: string, value: unknown) {
    const input = args.parse(value);
    const mode = resolveEditMode(input.mode);
    const result = resolveEditContentFrom(input);
    if ('error' in mode || mode.mode !== 'overwrite' || 'error' in result || (!result.content.isWellFormed() || result.content.includes('\0'))) {
        throw new Error('Only UTF-8 overwrites of existing files are supported.');
    }
    if (Buffer.byteLength(result.content) > projectTextLimit) throw new Error('Edit exceeds the file size limit.');
    const current = await projectFileVersion(workspace, { path: input.path });
    if (current.file.split(path.sep).some(segment => segment.toLowerCase() === '.git')) throw new Error('Git metadata is unavailable.');
    if (current.info.nlink !== 1) throw new Error('Choose a file without additional hard links.');
    // Preserve the encoding and line endings from the reviewed file.
    const content = result.content.replace(/^\uFEFF/, '');
    const text = current.text.includes('\r\n') ? content.replace(/\r?\n/g, '\r\n') : content.replace(/\r\n/g, '\n');
    const hasBom = current.bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
    const bytes = Buffer.from((hasBom ? '\uFEFF' : '') + text);
    if (bytes.length > projectTextLimit || bytes.equals(current.bytes)) throw new Error('No bounded edit to approve.');
    const hunks = computeDiffHunks(current.text.replace(/\r\n/g, '\n'), text.replace(/\r\n/g, '\n'));
    if (!hunks?.length) throw new Error('The change cannot be reviewed.');
    const lines = hunks.flatMap(hunk => [
        `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`,
        ...hunk.removedLines.map(line => '-' + line),
        ...hunk.addedLines.map(line => '+' + line),
    ]);
    if (lines.length > 400) throw new Error('The preview exceeds 400 lines.');
    return { current, bytes, diff: { file: current.path, lines,
        added: hunks.reduce((total, hunk) => total + hunk.newCount, 0),
        removed: hunks.reduce((total, hunk) => total + hunk.oldCount, 0),
    } };
}

export class EditConflict extends Error {}

export async function replaceReviewedFile(workspace: string, expected: Awaited<ReturnType<typeof projectFileVersion>>,
    replacement: Buffer, signal?: AbortSignal) {
    const directory = path.dirname(expected.file);
    if (await realpath(directory) !== directory) throw new EditConflict();
    const temp = path.join(directory, `.xratu-${randomUUID()}.tmp`);
    const handle = await open(temp, 'wx', 0o600);
    try {
        try {
            await handle.writeFile(replacement);
            await handle.chmod(expected.info.mode & 0o777);
            await handle.sync();
        } finally {
            await handle.close();
        }
        const current = await projectFileVersion(workspace, { path: expected.path }).catch(() => undefined);
        if (!current || !current.bytes.equals(expected.bytes) || !sameFileVersion(current.info, expected.info) ||
            expected.info.nlink !== 1 || !sameFileVersion(await lstat(expected.file), current.info) ||
            await realpath(directory) !== directory) throw new EditConflict();
        signal?.throwIfAborted();
        await renameWithRetry(temp, expected.file);
    } finally {
        await rm(temp, { force: true }).catch(() => undefined);
    }
}
