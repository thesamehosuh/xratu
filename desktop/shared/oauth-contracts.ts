import { z } from 'zod';
import { connectionId } from './model-connection';

export const oauthProviderView = z.strictObject({
    providerId: z.string().min(1).max(64),
    label: z.string().min(1).max(128),
    methods: z.array(z.enum(['browser', 'device'])).max(4).optional(),
});

export const oauthAccountView = z.strictObject({
    providerId: z.string().min(1).max(64),
    credentialId: connectionId,
    accountLabel: z.string().max(256).optional(),
    accountId: z.string().max(256).optional(),
    active: z.boolean().optional(),
    planEnabled: z.boolean().optional(),
});

export const oauthRegistrationView = z.strictObject({
    providerId: z.string().min(1).max(64),
    credentialId: connectionId,
    label: z.string().max(256),
});

export const oauthStateView = z.strictObject({
    providers: z.array(oauthProviderView).max(16),
    accounts: z.array(oauthAccountView).max(32),
    registrations: z.array(oauthRegistrationView).max(32).optional(),
    inProgress: z.strictObject({
        providerId: z.string().min(1).max(64),
        method: z.enum(['browser', 'device']),
    }).nullable().optional(),
    authorizeUrl: z.string().max(4096).nullable().optional(),
    deviceCode: z.strictObject({
        userCode: z.string().max(64),
        verificationUri: z.string().max(2048),
        verificationUriComplete: z.string().max(2048).optional(),
        expiresIn: z.number().int().min(0),
    }).nullable().optional(),
    error: z.strictObject({
        valueKey: z.string().max(96),
        detail: z.string().max(320).optional(),
    }).nullable().optional(),
});
export type DesktopOAuthState = z.infer<typeof oauthStateView>;

export const oauthGetStateCmd = z.strictObject({
    type: z.literal('oauthGetState'),
});

export const oauthStartSignInCmd = z.strictObject({
    type: z.literal('oauthStartSignIn'),
    providerId: z.string().min(1).max(64),
    method: z.enum(['browser', 'device']).optional(),
    credentialId: connectionId.optional(),
});

export const oauthSubmitManualCodeCmd = z.strictObject({
    type: z.literal('oauthSubmitManualCode'),
    code: z.string().min(1).max(4096),
});

export const oauthCancelSignInCmd = z.strictObject({
    type: z.literal('oauthCancelSignIn'),
});

export const oauthSignOutCmd = z.strictObject({
    type: z.literal('oauthSignOut'),
    connectionId,
});

export const oauthCommands = [
    oauthGetStateCmd,
    oauthStartSignInCmd,
    oauthSubmitManualCodeCmd,
    oauthCancelSignInCmd,
    oauthSignOutCmd,
] as const;

export const oauthReplies = [
    z.strictObject({
        status: z.literal('oauthState'),
        state: oauthStateView,
    }),
] as const;
