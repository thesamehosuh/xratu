import { z } from 'zod';
import { localEndpoint, protectedKey } from './model-connection';

const credentialSecret = z.string().min(1).max(32_768);
const identity = { ownerId: z.uuid(), endpoint: localEndpoint };
export const credentialPayload = z.strictObject({ ...identity, key: credentialSecret });
export const legacyCredentialPayload = z.strictObject({ projectId: z.uuid(), endpoint: localEndpoint, key: credentialSecret });
export const credentialRequest = z.discriminatedUnion('operation', [
    z.strictObject({ operation: z.literal('seal'), id: z.uuid(), payload: credentialPayload }),
    z.strictObject({ operation: z.literal('unseal'), id: z.uuid(), ...identity, sealed: protectedKey }),
]);
export const credentialReply = z.discriminatedUnion('outcome', [
    z.strictObject({ outcome: z.literal('sealed'), id: z.uuid(), sealed: protectedKey }),
    z.strictObject({ outcome: z.literal('unsealed'), id: z.uuid(), key: credentialSecret }),
    z.strictObject({ outcome: z.literal('unavailable'), id: z.uuid() }),
]);
export type CredentialRequest = z.infer<typeof credentialRequest>;
export type CredentialReply = z.infer<typeof credentialReply>;
