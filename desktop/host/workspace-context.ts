import { opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { projectFilePath, textAttachmentLimit, workspaceFileLimit, type TextFile } from '../shared/text-attachment';
import { isPrivateWorkspacePath } from './project-edit';
import { projectFileVersion } from './read-project-file';

export async function workspaceFiles(workspace: string, appData: string) {
    if (await realpath(workspace) !== workspace || isPrivateWorkspacePath(appData, workspace, workspace)) {
        throw new Error('Choose an available project folder.');
    }
    // Adapted from T3 Code WorkspaceEntries: bound enumeration and return project-relative paths.
    const directories = [''];
    const names: string[] = [];
    let scanned = 0;
    let truncated = false;
    for (let index = 0; index < directories.length; index++) {
        const relative = directories[index];
        const absolute = path.join(workspace, relative);
        if (await realpath(absolute).catch(() => undefined) !== absolute) continue;
        const directory = await opendir(absolute).catch(() => undefined);
        if (!directory) {
            if (!relative) throw new Error('Could not list the project folder.');
            continue;
        }
        const start = names.length;
        const queueStart = directories.length;
        for await (const entry of directory) {
            if (++scanned > 4096 || names.length >= workspaceFileLimit) {
                truncated = true;
                break;
            }
            const item = relative ? `${relative}/${entry.name}` : entry.name;
            if (!projectFilePath.safeParse(item).success || isPrivateWorkspacePath(appData, workspace, path.join(workspace, item))) continue;
            if (entry.isDirectory() && entry.name.toLowerCase() !== 'node_modules') directories.push(item);
            if (entry.isFile()) names.push(item);
        }
        if (await realpath(absolute).catch(() => undefined) !== absolute) {
            names.length = start;
            directories.length = queueStart;
            if (!relative) throw new Error('Project folder changed.');
        }
        if (truncated) break;
    }
    names.sort((a, b) => a.localeCompare(b));
    return { names, truncated };
}

export async function resolveTextFile(workspace: string, appData: string, file: TextFile) {
    const reference = file.kind === 'reference' ? file.path : undefined;
    if (reference && isPrivateWorkspacePath(appData, workspace, path.join(workspace, reference))) throw new Error('File is in app data.');
    const resolved = reference ? await projectFileVersion(workspace, { path: reference }, textAttachmentLimit) : undefined;
    const bytes = resolved?.bytes ?? Buffer.from(file.kind === 'upload' ? file.dataBase64 : '', 'base64');
    if (bytes.length > textAttachmentLimit || bytes.includes(0)) throw new Error('Invalid text file.');
    const text = resolved?.text ?? new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!text.length) throw new Error('Empty text file.');
    const name = file.kind === 'reference' ? file.path : file.name;
    return { text, metadata: { name, path: reference, size: bytes.length, mime_type: 'text/plain' as const } };
}

// Adapted from Xratu buildLocalUserText, with a fence that the attachment cannot close.
export function attachTextToPrompt(prompt: string, name: string, text: string) {
    const longestRun = (pattern: RegExp) =>
        Array.from(text.matchAll(pattern)).reduce((length, match) => Math.max(length, match[0].length), 2);
    const ticks = longestRun(/`+/g);
    const tildes = longestRun(/~+/g);
    const fenceLength = Math.min(ticks, tildes) + 1;
    const heading = `[Attached file: ${JSON.stringify(name)}]`;
    let fence = (ticks <= tildes ? '`' : '~').repeat(Math.min(fenceLength, 32));
    if (fenceLength > 32) {
        let suffix = 0;
        do { fence = `[File boundary ${++suffix}]`; } while (text.includes(fence));
    }
    return [prompt, `${heading}\n${fence}\n${text}\n${fence}`].filter(Boolean).join('\n\n');
}
