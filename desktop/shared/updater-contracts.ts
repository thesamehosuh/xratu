import { z } from 'zod';

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]{1,180}$/;

export const updatePlatformKeySchema = z.enum([
    'win32-x64',
    'linux-x64-appimage',
    'linux-x64-deb',
    'darwin-arm64',
    'darwin-x64',
]);
export type UpdatePlatformKey = z.infer<typeof updatePlatformKeySchema>;

export const updateInstallKindSchema = z.enum(['nsis', 'appimage', 'deb', 'dmg']);
export type UpdateInstallKind = z.infer<typeof updateInstallKindSchema>;

export const updateAssetSchema = z.strictObject({
    filename: z.string().trim().regex(SAFE_FILENAME_RE),
    url: z.string().trim().min(1).max(2048),
    sha256: z.string().trim().regex(SHA256_RE),
    size: z.number().int().min(1).max(2_000_000_000),
    installKind: updateInstallKindSchema,
});
export type UpdateAsset = z.infer<typeof updateAssetSchema>;

export const updateManifestAssetsSchema = z.strictObject({
    'win32-x64': updateAssetSchema.optional(),
    'linux-x64-appimage': updateAssetSchema.optional(),
    'linux-x64-deb': updateAssetSchema.optional(),
    'darwin-arm64': updateAssetSchema.optional(),
    'darwin-x64': updateAssetSchema.optional(),
});

export const updateManifestSchema = z.strictObject({
    schemaVersion: z.literal(1),
    version: z.string().trim().regex(SEMVER_RE),
    tag: z.string().trim().min(1).max(64),
    publishedAt: z.string().trim().min(1).max(64),
    releaseUrl: z.string().trim().min(1).max(2048),
    notes: z.string().max(16_000).optional(),
    assets: updateManifestAssetsSchema,
});
export type UpdateManifest = z.infer<typeof updateManifestSchema>;

export const updateReleaseEntrySchema = z.strictObject({
    version: z.string().trim().regex(SEMVER_RE),
    tag: z.string().trim().min(1).max(64),
    releaseUrl: z.string().trim().min(1).max(2048),
    notes: z.string().max(16_000),
});
export type UpdateReleaseEntry = z.infer<typeof updateReleaseEntrySchema>;

export const MAX_RELEASE_HISTORY_ENTRIES = 256;
export const updateReleaseHistorySchema = z.array(updateReleaseEntrySchema).max(MAX_RELEASE_HISTORY_ENTRIES);

export const appUpdatePhaseSchema = z.enum([
    'idle',
    'checking',
    'up-to-date',
    'available',
    'downloading',
    'paused',
    'verifying',
    'ready',
    'installing',
    'error',
]);
export type AppUpdatePhase = z.infer<typeof appUpdatePhaseSchema>;

export const appUpdateErrorCodeSchema = z.enum([
    'offline',
    'network',
    'invalidManifest',
    'noPlatformAsset',
    'untrustedUrl',
    'checksumMismatch',
    'downloadFailed',
    'cancelled',
    'installFailed',
]);
export type AppUpdateErrorCode = z.infer<typeof appUpdateErrorCodeSchema>;

export const appUpdateStateSchema = z.strictObject({
    currentVersion: z.string().min(1).max(64),
    phase: appUpdatePhaseSchema,
    checkedAt: z.number().int().min(0).optional(),
    latestVersion: z.string().max(64).optional(),
    tag: z.string().max(64).optional(),
    publishedAt: z.string().max(64).optional(),
    releaseUrl: z.string().max(2048).optional(),
    notes: z.string().max(16_000).optional(),
    releaseNotes: updateReleaseHistorySchema.optional(),
    platformKey: updatePlatformKeySchema.nullable().optional(),
    installKind: updateInstallKindSchema.optional(),
    assetFilename: z.string().max(256).optional(),
    downloadedBytes: z.number().int().min(0),
    totalBytes: z.number().int().min(0).optional(),
    bytesPerSecond: z.number().int().min(0).optional(),
    retryAttempt: z.number().int().min(0).optional(),
    maxRetries: z.number().int().min(0).optional(),
    sha256: z.string().max(64).optional(),
    verified: z.boolean().optional(),
    canAutoInstall: z.boolean().optional(),
    errorCode: appUpdateErrorCodeSchema.optional(),
    error: z.string().max(1024).optional(),
});
export type AppUpdateState = z.infer<typeof appUpdateStateSchema>;

export const getAppUpdateStateCmd = z.strictObject({
    type: z.literal('getAppUpdateState'),
});

export const checkAppUpdatesCmd = z.strictObject({
    type: z.literal('checkAppUpdates'),
    force: z.boolean().optional(),
    silent: z.boolean().optional(),
});

export const downloadAppUpdateCmd = z.strictObject({
    type: z.literal('downloadAppUpdate'),
});

export const pauseAppUpdateCmd = z.strictObject({
    type: z.literal('pauseAppUpdate'),
});

export const cancelAppUpdateCmd = z.strictObject({
    type: z.literal('cancelAppUpdate'),
});

export const prepareAppUpdateInstallCmd = z.strictObject({
    type: z.literal('prepareAppUpdateInstall'),
});

export const updaterCommands = [
    getAppUpdateStateCmd,
    checkAppUpdatesCmd,
    downloadAppUpdateCmd,
    pauseAppUpdateCmd,
    cancelAppUpdateCmd,
    prepareAppUpdateInstallCmd,
] as const;

export const appUpdateInstallActionSchema = z.enum([
    'launchedInstaller',
    'relaunchedAppImage',
    'openedFile',
    'revealedFile',
]);
export type AppUpdateInstallAction = z.infer<typeof appUpdateInstallActionSchema>;

export const updaterReplies = [
    z.strictObject({
        status: z.literal('appUpdateState'),
        state: appUpdateStateSchema,
    }),
    z.strictObject({
        status: z.literal('appUpdateInstallPlan'),
        state: appUpdateStateSchema,
        filePath: z.string().min(1).max(32_768),
        installKind: updateInstallKindSchema,
        sha256: z.string().regex(SHA256_RE),
        version: z.string().min(1).max(64),
    }),
    z.strictObject({
        status: z.literal('appUpdateInstallResult'),
        action: appUpdateInstallActionSchema,
        state: appUpdateStateSchema,
    }),
] as const;

export interface ParsedSemver {
    major: number;
    minor: number;
    patch: number;
    prerelease: Array<number | string>;
}

export function parseSemver(raw: string): ParsedSemver | null {
    const match = SEMVER_RE.exec(raw.trim());
    if (!match) return null;
    const major = Number.parseInt(match[1], 10);
    const minor = Number.parseInt(match[2], 10);
    const patch = Number.parseInt(match[3], 10);
    if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
        return null;
    }
    const prerelease = match[4]
        ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part))
        : [];
    return { major, minor, patch, prerelease };
}

export function compareSemver(aRaw: string, bRaw: string): number {
    const a = parseSemver(aRaw);
    const b = parseSemver(bRaw);
    if (!a || !b) return 0;
    if (a.major !== b.major) return a.major > b.major ? 1 : -1;
    if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
    if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
    if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
    if (a.prerelease.length === 0) return 1;
    if (b.prerelease.length === 0) return -1;
    const len = Math.max(a.prerelease.length, b.prerelease.length);
    for (let i = 0; i < len; i += 1) {
        const ai = a.prerelease[i];
        const bi = b.prerelease[i];
        if (ai === undefined) return -1;
        if (bi === undefined) return 1;
        if (ai === bi) continue;
        if (typeof ai === 'number' && typeof bi === 'number') return ai > bi ? 1 : -1;
        if (typeof ai === 'number') return -1;
        if (typeof bi === 'number') return 1;
        return ai > bi ? 1 : -1;
    }
    return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
    if (!parseSemver(candidate) || !parseSemver(current)) return false;
    return compareSemver(candidate, current) > 0;
}

export function resolvePlatformAssetKey(
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
    env: NodeJS.ProcessEnv = process.env,
): UpdatePlatformKey | null {
    if (platform === 'win32' && arch === 'x64') return 'win32-x64';
    if (platform === 'darwin') {
        if (arch === 'arm64') return 'darwin-arm64';
        if (arch === 'x64') return 'darwin-x64';
        return null;
    }
    if (platform === 'linux' && arch === 'x64') {
        if (typeof env.APPIMAGE === 'string' && env.APPIMAGE.trim().length > 0) {
            return 'linux-x64-appimage';
        }
        return 'linux-x64-deb';
    }
    return null;
}
