import { z } from 'zod';

export const textAttachmentLimit = 16 * 1024;
export const workspaceFileLimit = 1000;
const isPrintable = (value: string) => !Array.from(value).some(char => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
});

export const projectFilePath = z.string().min(1).max(4096).refine(value => isPrintable(value) &&
    value.split('/').every(segment => segment.length > 0 && segment.length <= 255 &&
        segment !== '.' && segment !== '..' && !/[\\:]/.test(segment) && !/[. ]$/.test(segment) &&
        segment.toLowerCase() !== '.git' &&
        !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment)));

const fileName = z.string().min(1).max(255).refine(value => isPrintable(value) && !/[/\\]/.test(value));
export const textFile = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('reference'), path: projectFilePath }),
    z.strictObject({
        kind: z.literal('upload'), name: fileName,
        dataBase64: z.base64().min(4).max(4 * Math.ceil(textAttachmentLimit / 3)),
    }),
]);
export type TextFile = z.infer<typeof textFile>;

export const savedTextFile = z.strictObject({
    name: z.union([fileName, projectFilePath]),
    path: projectFilePath.optional(),
    mime_type: z.literal('text/plain'),
    size: z.int().positive().max(textAttachmentLimit),
});

export const listWorkspaceFiles = z.strictObject({
    type: z.literal('listWorkspaceFiles'),
    projectId: z.uuid(),
    sessionId: z.uuid().optional(),
});
