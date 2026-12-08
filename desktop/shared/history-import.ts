import { z } from 'zod';
import { outputLimit } from './thread-limits';

export const archiveLimit = 100;
export const importedMessageLimit = 160;
const project = { projectId: z.uuid() };
const archiveId = z.string().regex(/^[a-f0-9]{64}$/);
export const historyPreview = z.strictObject({
    type: z.literal('previewHistory'), ...project, folder: z.string().min(1).max(32_768).refine(value => !value.includes('\0')),
});
export const historyCommit = z.strictObject({ type: z.literal('commitHistory'), ...project, token: z.uuid() });
export const historyList = z.strictObject({ type: z.literal('listHistory'), ...project });
export const historyRead = z.strictObject({ type: z.literal('readHistory'), ...project, id: archiveId });
export const historyCommand = z.discriminatedUnion('type', [historyPreview, historyCommit, historyList, historyRead]);
export type HistoryCommand = z.infer<typeof historyCommand>;

const archiveItem = z.strictObject({
    id: archiveId,
    title: z.string().min(1).max(160),
});
export const importedMessage = z.strictObject({
    role: z.enum(['user', 'assistant']),
    text: z.string().max(outputLimit),
    interrupted: z.boolean().optional(),
});
export const archivedThread = archiveItem.extend({ messages: z.array(importedMessage).min(1).max(importedMessageLimit) });
export type ArchivedThread = z.infer<typeof archivedThread>;

export const historyCounts = z.strictObject({
    ready: z.int().nonnegative().max(archiveLimit),
    duplicates: z.int().nonnegative(),
    skipped: z.int().nonnegative(),
    limited: z.boolean(),
});

export const historyReplies = [
    z.strictObject({ status: z.literal('historyPreview'), token: z.uuid(), counts: historyCounts }),
    z.strictObject({ status: z.literal('historySaved'), count: z.int().positive().max(archiveLimit) }),
    z.strictObject({ status: z.literal('historyList'), items: z.array(archiveItem).max(archiveLimit) }),
    z.strictObject({ status: z.literal('historyThread'), thread: archivedThread }),
] as const;
