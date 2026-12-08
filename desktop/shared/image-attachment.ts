import { z } from 'zod';
import { sniffImageMime } from '../../src/imageAttachmentMime';

export const imageAttachmentLimit = 2 * 1024 * 1024;
const maxEncodedLength = 4 * Math.ceil(imageAttachmentLimit / 3);

const imageMetadata = {
    name: z.string().min(1).max(255).refine(name => !/[/\\]/.test(name) &&
        Array.from(name).every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)),
    mime_type: z.enum(['image/png', 'image/jpeg']),
    size: z.int().positive().max(imageAttachmentLimit),
};

export const savedImage = z.strictObject({
    ...imageMetadata,
    previewDataUrl: z.string().max(maxEncodedLength + 64).optional(),
});
export const imageAttachment = z.strictObject({
    ...imageMetadata,
    dataBase64: z.string(),
}).refine(({ dataBase64, size, mime_type }) => {
    if (!dataBase64.length || dataBase64.length > maxEncodedLength || dataBase64.length % 4 !== 0) return false;
    const body = dataBase64.replace(/={1,2}$/, '');
    return !/[^a-zA-Z0-9+/]/.test(body) &&
        dataBase64.length / 4 * 3 - (dataBase64.length - body.length) === size &&
        sniffImageMime(dataBase64) === mime_type;
});
