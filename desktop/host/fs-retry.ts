import { readFile, rename } from 'node:fs/promises';

const TRANSIENT_FS_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const DEFAULT_RETRY_DELAYS_MS = [15, 35, 75, 150, 300] as const;

export interface FsRetryOptions {
    delaysMs?: readonly number[];
}

export function isTransientFsLockError(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return typeof code === 'string' && TRANSIENT_FS_LOCK_CODES.has(code);
}

/**
 * Retries a file operation across transient Windows NTFS sharing / AV-scanner
 * locks (`EPERM`, `EBUSY`, `EACCES`) while failing immediately on other errors.
 */
export async function withFsLockRetry<T>(
    operation: () => Promise<T>,
    options: FsRetryOptions = {},
): Promise<T> {
    const delays = options.delaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await operation();
        } catch (error) {
            if (attempt >= delays.length || !isTransientFsLockError(error)) {
                throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
        }
    }
}

export function renameWithRetry(
    sourcePath: string,
    targetPath: string,
    options?: FsRetryOptions,
): Promise<void> {
    return withFsLockRetry(() => rename(sourcePath, targetPath), options);
}

export function readFileUtf8WithRetry(
    filePath: string,
    options?: FsRetryOptions,
): Promise<string> {
    return withFsLockRetry(() => readFile(filePath, 'utf8'), options);
}
