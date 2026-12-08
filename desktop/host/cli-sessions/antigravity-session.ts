/**
 * Persistent bidirectional Google Antigravity CLI (`agy acp`) session & auth manager.
 *
 * Adapted from ~/repos/t3code's AntigravityDriver, AntigravityAuth, antigravityAuthSupport,
 * antigravityCallback, AntigravityAcpSupport, AntigravityProtocol, and clientPolicy
 * (MIT; see THIRD_PARTY_NOTICES.txt).
 *
 * ToS compliance boundary (Google Antigravity Additional Terms of Service, Section 6):
 * - Runs Google's unmodified official `agy acp` binary over the supported Agent Client
 *   Protocol (ACP) stdio interface.
 * - Keeps all authentication and Google API traffic strictly inside `agy`'s own runtime
 *   (`agy acp --login`, ACP `authenticate`, ACP `logout`).
 * - NEVER reads, extracts, copies, or replays `antigravity-oauth-token`, `acp_token.json`,
 *   or OS keyring credentials, and NEVER calls Google's `v1internal` APIs directly.
 * - Identifies honestly as Xratu Desktop via ACP `clientInfo`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { chmod, mkdir, readFile, readlink, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { killTree } from '../../../packages/engine/src/tooling/processTree';
import type { ExecutionMode } from '../../../packages/engine/src/tooling/toolPolicy';
import { thinkingLevelSchema, type ThinkingLevelValue } from '../../shared/model-connection';
import { XRATU_APP_VERSION } from '../../shared/version';
import type {
    AntigravityAuthMethod,
    AntigravityAuthState,
    AntigravityAuthStatus,
    CliEngineModelView,
    CliQuotaSnapshot,
    CliQuotaWindow,
    CliSlashCommandInfo,
} from '../../shared/orchestration-contracts';
import type { DiffPreview, ServiceEventPayload } from '../../shared/thread-contracts';
import { managedAntigravityProfileDir, managedAntigravityTempDir } from '../antigravity-installer';
import { resolveWindowsCliSpawn } from '../cli-engines';
import {
    AcpRpcError,
    AcpStdioConnection,
    type AcpAvailableCommand,
    type AcpContentBlock,
    type AcpInitializeResult,
    type AcpPermissionOption,
    type AcpRequestPermissionParams,
    type AcpRequestPermissionResponse,
    type AcpSelectOptionEntry,
    type AcpSessionConfigOption,
    type AcpSessionModeState,
    type AcpSessionSetupResult,
} from './acp-client';
import {
    CLI_ENGINE_CAPABILITIES,
    formatIsoResetTime,
    type CliEngineProbeResult,
    type CliLiveOptionsUpdate,
    type CliSessionCallbacks,
    type CliTurnHandle,
    type CliTurnRequest,
} from './types';

export const ANTIGRAVITY_AUTH_STDOUT_PREFIX =
    'Open the following link to authenticate the ACP server: ';
const ANTIGRAVITY_CODE_REDIRECT_URI = 'https://antigravity.google/oauth-callback';
const MAX_AUTH_URL_LENGTH = 16_384;
const AUTH_FLOW_TIMEOUT_MS = 5 * 60 * 1000;
const INITIALIZE_TIMEOUT_MS = 90_000;
const RPC_TIMEOUT_MS = 60_000;
const TOOL_TEXT_LIMIT = 8_000;
const TOOL_TEXT_TRUNCATED = '[Earlier output truncated]\n\n';
const QUESTION_LABEL_LIMIT = 300;
const QUESTION_TEXT_LIMIT = 4_000;
const QUESTION_MAX_OPTIONS = 24;
const CANCEL_GRACE_MS = 2_500;
const STEER_ACCEPT_WINDOW_MS = 150;
const SECURITY_WARNING_META_KEY = 'agy.security.warning';

const REMOVED_ENV_KEYS = new Set([
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT',
    'GOOGLE_CLOUD_LOCATION',
    'GOOGLE_CLOUD_QUOTA_PROJECT',
    'GOOGLE_GENAI_USE_VERTEXAI',
    'GCLOUD_PROJECT',
    'CLOUDSDK_CORE_PROJECT',
    'AGY_ACP_CCPA_PROJECT',
    'AGY_ACP_ENABLE_OAUTH',
    'GEMINI_HOME',
    'AGY_ACP_FORCE_FILE_STORAGE',
    'AGY_CLI_DISABLE_AUTO_UPDATE',
    'BROWSER',
    'PYTHONUNBUFFERED',
    'ELECTRON_RUN_AS_NODE',
    'CHROME_CRASHPAD_PIPE_NAME',
]);

export interface AntigravityAuthRuntimeConfig {
    readonly method: AntigravityAuthMethod;
    readonly apiKey?: string;
    readonly gcpProject?: string;
    readonly gcpLocation?: string;
}

export interface AntigravityAuthorizationUrl {
    readonly authorizationUrl: string;
    readonly redirectUri: string;
    readonly state: string;
}

export interface AntigravityProfile {
    readonly geminiHome: string;
    readonly acpDirectory: string;
    readonly tempDirectory: string;
    readonly caBundlePath?: string;
}

function asRecord(v: unknown): Record<string, unknown> | null {
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asString(v: unknown): string {
    return typeof v === 'string' ? v : '';
}

function asNum(v: unknown): number {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

function asCostUsd(v: unknown): number | undefined {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
    const rec = asRecord(v);
    if (!rec) return undefined;
    const amount = typeof rec.amount === 'number' && Number.isFinite(rec.amount) && rec.amount >= 0
        ? rec.amount
        : typeof rec.usd === 'number' && Number.isFinite(rec.usd) && rec.usd >= 0
            ? rec.usd
            : undefined;
    if (amount === undefined) return undefined;
    const currency = asString(rec.currency).trim().toUpperCase();
    if (currency && currency !== 'USD') return undefined;
    return amount;
}

export interface NormalizedAntigravityUsage {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedTokens: number;
    readonly cacheWriteTokens: number;
}

/**
 * Normalize an ACP / Antigravity `Usage` object onto Xratu's token contract:
 * `inputTokens` is the FULL prompt (`uncached + cachedTokens + cacheWriteTokens`),
 * with `cachedTokens` and `cacheWriteTokens` clamped as disjoint subsets of `inputTokens`.
 *
 * Antigravity 1.5+ reports uncached input in `inputTokens` and cached reads separately in
 * `cachedReadTokens` (`totalTokens = inputTokens + cachedReadTokens + outputTokens`);
 * Claude models routed via Antigravity may also report `cachedWriteTokens`.
 */
export function normalizeAntigravityUsage(usage: Record<string, unknown> | null | undefined): NormalizedAntigravityUsage {
    if (!usage) {
        return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 };
    }
    const rawInput = asNum(usage.inputTokens ?? usage.input_tokens);
    const outputTokens = asNum(usage.outputTokens ?? usage.output_tokens);
    const hasAcpCacheField = (usage.cachedReadTokens !== undefined && usage.cachedReadTokens !== null)
        || (usage.cachedWriteTokens !== undefined && usage.cachedWriteTokens !== null);
    const hasAnthropicCacheField = (usage.cacheCreationTokens !== undefined && usage.cacheCreationTokens !== null)
        || (usage.cache_creation_input_tokens !== undefined && usage.cache_creation_input_tokens !== null)
        || (usage.cache_read_input_tokens !== undefined && usage.cache_read_input_tokens !== null);
    const rawCachedRead = asNum(
        usage.cachedReadTokens
            ?? usage.cachedInputTokens
            ?? usage.cached_input_tokens
            ?? usage.cache_read_input_tokens,
    );
    const rawCachedWrite = asNum(
        usage.cachedWriteTokens
            ?? usage.cacheCreationTokens
            ?? usage.cache_creation_input_tokens,
    );
    const totalTokens = asNum(usage.totalTokens ?? usage.total_tokens);

    let fullInput = rawInput;
    if (rawCachedRead > 0 || rawCachedWrite > 0) {
        if (totalTokens > 0) {
            if (rawInput + outputTokens === totalTokens) {
                fullInput = rawInput;
            } else if (rawInput + rawCachedRead + rawCachedWrite + outputTokens === totalTokens) {
                fullInput = rawInput + rawCachedRead + rawCachedWrite;
            } else if (rawInput + rawCachedRead + outputTokens === totalTokens) {
                fullInput = rawInput + rawCachedRead;
            } else if (rawInput + rawCachedWrite + outputTokens === totalTokens) {
                fullInput = rawInput + rawCachedWrite;
            } else if (hasAcpCacheField || hasAnthropicCacheField || rawInput < rawCachedRead + rawCachedWrite) {
                if (rawInput + rawCachedRead + rawCachedWrite + outputTokens <= totalTokens) {
                    fullInput = rawInput + rawCachedRead + rawCachedWrite;
                } else if (rawInput + rawCachedRead + outputTokens <= totalTokens) {
                    fullInput = rawInput + rawCachedRead;
                } else if (rawInput + rawCachedWrite + outputTokens <= totalTokens) {
                    fullInput = rawInput + rawCachedWrite;
                }
            }
        } else if (hasAcpCacheField || hasAnthropicCacheField) {
            fullInput = rawInput + rawCachedRead + rawCachedWrite;
        } else if (rawInput < rawCachedRead + rawCachedWrite) {
            fullInput = rawInput + rawCachedRead + rawCachedWrite;
        }
    }

    const cachedTokens = Math.min(rawCachedRead, fullInput);
    const cacheWriteTokens = Math.min(rawCachedWrite, Math.max(0, fullInput - cachedTokens));
    return {
        inputTokens: fullInput,
        outputTokens,
        cachedTokens,
        cacheWriteTokens,
    };
}

export function redactAntigravitySecrets(
    text: string,
    secrets: readonly (string | undefined)[] = [],
): string {
    if (!text) return text;
    let out = text;
    for (const secret of secrets) {
        const trimmed = secret?.trim();
        if (trimmed && trimmed.length >= 4) {
            out = out.split(trimmed).join('[REDACTED]');
        }
    }
    out = out
        .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}\b/gi, '$1[REDACTED]')
        .replace(/\b((?:GEMINI|GOOGLE)_API_KEY\s*=\s*)[^\s'"`]+/gi, '$1[REDACTED]');
    return out;
}

function boundText(text: string, limit = TOOL_TEXT_LIMIT): string {
    if (text.length <= limit) return text;
    const tail = text.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, '');
    return `${TOOL_TEXT_TRUNCATED}${tail}`;
}

function parseSemverTuple(version: string | null | undefined): [number, number, number] | undefined {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? '');
    if (!match) return undefined;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(a: readonly number[], b: readonly number[]): number {
    for (let i = 0; i < 3; i++) {
        const d = (a[i] ?? 0) - (b[i] ?? 0);
        if (d !== 0) return d;
    }
    return 0;
}

export function antigravitySteersWithPrompt(version: string | null | undefined): boolean {
    const parsed = parseSemverTuple(version);
    return parsed !== undefined && compareSemver(parsed, [1, 5, 0]) >= 0;
}

export function antigravityAuthUsesBrowser(method: AntigravityAuthMethod): boolean {
    return method === 'oauth-personal' || method === 'oauth-business';
}

export function antigravityAuthConfigIssue(auth: AntigravityAuthRuntimeConfig): string | null {
    switch (auth.method) {
        case 'oauth-personal':
            return null;
        case 'oauth-business':
            return auth.gcpProject?.trim() && auth.gcpLocation?.trim()
                ? null
                : 'Gemini Enterprise requires a GCP project and location.';
        case 'gemini-api-key':
            return auth.apiKey?.trim()
                ? null
                : 'Enter a Gemini API key to connect with this sign-in method.';
        case 'agent-platform':
            return auth.apiKey?.trim() || (auth.gcpProject?.trim() && auth.gcpLocation?.trim())
                ? null
                : 'Agent Platform requires an API key, or a GCP project and location.';
    }
}

export function parseAntigravityAuthorizationUrl(
    authorizationUrl: string,
    kind: 'loopback' | 'code' = 'code',
): AntigravityAuthorizationUrl | null {
    const trimmed = authorizationUrl.trim();
    if (!trimmed || trimmed.length > MAX_AUTH_URL_LENGTH || /\s/.test(trimmed)) return null;
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return null;
    }
    const state = url.searchParams.get('state');
    const redirectUri = url.searchParams.get('redirect_uri');
    if (
        url.origin !== 'https://accounts.google.com'
        || url.pathname !== (kind === 'loopback' ? '/o/oauth2/v2/auth' : '/o/oauth2/auth')
        || url.username !== ''
        || url.password !== ''
        || url.hash !== ''
        || url.searchParams.getAll('state').length !== 1
        || url.searchParams.getAll('redirect_uri').length !== 1
        || url.searchParams.getAll('response_type').length !== 1
        || url.searchParams.get('response_type') !== 'code'
        || !state
        || state.length > 512
        || /\s/.test(state)
        || !redirectUri
    ) {
        return null;
    }
    if (kind === 'code') {
        if (redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI) return null;
        return { authorizationUrl: trimmed, redirectUri, state };
    }
    if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(redirectUri)) return null;
    try {
        const parsedRedirect = new URL(redirectUri);
        if (Number(parsedRedirect.port) < 1024) return null;
    } catch {
        return null;
    }
    return { authorizationUrl: trimmed, redirectUri, state };
}

/**
 * Validates user-submitted response for `agy acp --login`: either the bare code shown on
 * the Antigravity page or that page's full callback URL matching this flow's state.
 */
export function parseAntigravityLoginResponse(
    pending: AntigravityAuthorizationUrl,
    rawResponse: string,
): string | null {
    const value = rawResponse.trim();
    if (!value) return null;
    if (/^[\w./~-]{1,2048}$/.test(value)) return value;
    if (value.length > MAX_AUTH_URL_LENGTH || /\s/.test(value)) return null;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (
        `${url.origin}${url.pathname}` !== pending.redirectUri
        || url.username !== ''
        || url.password !== ''
        || url.searchParams.getAll('state').length !== 1
        || url.searchParams.get('state') !== pending.state
        || url.searchParams.getAll('code').length !== 1
        || !url.searchParams.get('code')
    ) {
        return null;
    }
    return value;
}

export function validateAntigravityLoopbackCallback(
    pending: AntigravityAuthorizationUrl,
    callbackUrl: string,
): URL | null {
    const trimmed = callbackUrl.trim();
    if (!trimmed || trimmed.length > MAX_AUTH_URL_LENGTH) return null;
    let callback: URL;
    let expected: URL;
    try {
        callback = new URL(trimmed);
        expected = new URL(pending.redirectUri);
    } catch {
        return null;
    }
    if (
        callback.protocol !== 'http:'
        || callback.hostname !== '127.0.0.1'
        || callback.origin !== expected.origin
        || callback.pathname !== expected.pathname
        || callback.username !== ''
        || callback.password !== ''
        || callback.hash !== ''
    ) {
        return null;
    }
    const states = callback.searchParams.getAll('state');
    if (states.length !== 1 || states[0] !== pending.state) return null;
    const codes = callback.searchParams.getAll('code');
    const errors = callback.searchParams.getAll('error');
    const validPair = (codes.length === 1 && Boolean(codes[0]) && errors.length === 0)
        || (errors.length === 1 && Boolean(errors[0]) && codes.length === 0);
    if (!validPair) return null;
    const issuers = callback.searchParams.getAll('iss');
    if (issuers.length > 1 || (issuers.length === 1 && issuers[0] !== 'https://accounts.google.com')) {
        return null;
    }
    return callback;
}

function forwardLoopbackCallback(callback: URL): Promise<void> {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                protocol: 'http:',
                hostname: callback.hostname,
                port: callback.port,
                path: `${callback.pathname}${callback.search}`,
                method: 'GET',
                agent: false,
                timeout: 10_000,
            },
            (res) => {
                res.once('error', reject);
                res.once('end', () => {
                    const status = res.statusCode ?? 0;
                    if (status >= 200 && status < 300) resolve();
                    else reject(new Error(`Loopback callback returned HTTP ${status}`));
                });
                res.resume();
            },
        );
        req.once('timeout', () => {
            req.destroy();
            reject(new Error('Sign-in callback timed out.'));
        });
        req.once('error', reject);
        req.end();
    });
}

function findLinuxCaBundle(baseEnv: NodeJS.ProcessEnv): string | undefined {
    if (process.platform !== 'linux') return undefined;
    if (baseEnv.SSL_CERT_FILE || baseEnv.SSL_CERT_DIR) return undefined;
    for (const candidate of [
        baseEnv.NIX_SSL_CERT_FILE,
        '/etc/ssl/certs/ca-bundle.crt',
        '/etc/ssl/certs/ca-certificates.crt',
        '/etc/pki/tls/certs/ca-bundle.crt',
        '/etc/ssl/cert.pem',
    ]) {
        if (candidate && path.isAbsolute(candidate) && existsSync(candidate)) {
            return candidate;
        }
    }
    return undefined;
}

async function linkUserGeminiSkills(profileDir: string): Promise<void> {
    const userGemini = path.join(os.homedir(), '.gemini');
    const dirType = process.platform === 'win32' ? 'junction' : 'dir';
    const links: Array<[string, string, 'dir' | 'junction' | 'file']> = [
        [path.join(profileDir, 'config', 'skills'), path.join(userGemini, 'config', 'skills'), dirType],
        [path.join(profileDir, 'antigravity-cli', 'skills'), path.join(userGemini, 'antigravity-cli', 'skills'), dirType],
    ];
    if (process.platform !== 'win32') {
        links.push(
            [path.join(profileDir, 'AGENTS.md'), path.join(userGemini, 'AGENTS.md'), 'file'],
            [path.join(profileDir, 'GEMINI.md'), path.join(userGemini, 'GEMINI.md'), 'file'],
            [path.join(profileDir, 'config', 'skills.json'), path.join(userGemini, 'config', 'skills.json'), 'file'],
        );
    }
    for (const [linkPath, targetPath, type] of links) {
        try {
            if (!existsSync(targetPath)) {
                const existingLink = await readlink(linkPath).catch(() => null);
                if (existingLink !== null) await unlink(linkPath).catch(() => undefined);
                continue;
            }
            const existingLink = await readlink(linkPath).catch(() => null);
            if (existingLink !== null) {
                if (path.resolve(path.dirname(linkPath), existingLink) === targetPath) continue;
                await unlink(linkPath).catch(() => undefined);
            } else if (existsSync(linkPath)) {
                // Remove empty placeholder folder if created by harness; rmdir refuses non-empty folders.
                await rmdir(linkPath).catch(() => undefined);
                if (existsSync(linkPath)) continue;
            }
            await mkdir(path.dirname(linkPath), { recursive: true });
            await symlink(targetPath, linkPath, type);
        } catch {
            // Non-fatal: skills linking is best-effort.
        }
    }
}

export async function prepareAntigravityProfile(
    dataDir: string,
    auth: AntigravityAuthRuntimeConfig,
    baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<AntigravityProfile> {
    const geminiHome = managedAntigravityProfileDir(dataDir);
    const acpDirectory = path.join(geminiHome, 'antigravity-acp');
    const tempDirectory = managedAntigravityTempDir(dataDir);
    for (const dir of [geminiHome, acpDirectory, tempDirectory]) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        if (process.platform !== 'win32') {
            await chmod(dir, 0o700).catch(() => undefined);
        }
    }
    const gcp: Record<string, string> = {};
    if (auth.gcpProject?.trim()) gcp.project = auth.gcpProject.trim();
    if (auth.gcpLocation?.trim()) gcp.location = auth.gcpLocation.trim();
    const settingsPayload = {
        auth: { type: auth.method },
        ...(Object.keys(gcp).length > 0 ? { gcp } : {}),
    };
    await writeFile(
        path.join(acpDirectory, 'settings.json'),
        `${JSON.stringify(settingsPayload, null, 2)}\n`,
        { mode: 0o600 },
    );
    await linkUserGeminiSkills(geminiHome);
    return {
        geminiHome,
        acpDirectory,
        tempDirectory,
        caBundlePath: findLinuxCaBundle(baseEnv),
    };
}

export function buildAntigravityEnv(
    profile: AntigravityProfile,
    auth: AntigravityAuthRuntimeConfig,
    baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(baseEnv)) {
        if (value === undefined) continue;
        if (!REMOVED_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
    }
    if (auth.method === 'gemini-api-key' && auth.apiKey?.trim()) {
        env.GEMINI_API_KEY = auth.apiKey.trim();
    } else if (auth.method === 'agent-platform' && auth.apiKey?.trim()) {
        env.GOOGLE_API_KEY = auth.apiKey.trim();
    }
    if (profile.caBundlePath && !env.SSL_CERT_FILE && !env.SSL_CERT_DIR) {
        env.SSL_CERT_FILE = profile.caBundlePath;
    }
    // Keep personal Google login isolated in this profile instead of sharing a single OS keyring entry.
    if (auth.method === 'oauth-personal' && !env.SSH_CONNECTION) {
        env.SSH_CONNECTION = '127.0.0.1 0 127.0.0.1 0';
    }
    env.GEMINI_HOME = profile.geminiHome;
    env.AGY_ACP_FORCE_FILE_STORAGE = '1';
    env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
    env.PYTHONUNBUFFERED = '1';
    if (process.platform === 'win32') {
        env.TEMP = profile.tempDirectory;
        env.TMP = profile.tempDirectory;
    } else {
        env.TMPDIR = profile.tempDirectory;
    }
    return env;
}

export function buildAntigravityAcpArgs(profile: AntigravityProfile): string[] {
    return [
        'acp',
        '--gemini-dir',
        profile.geminiHome,
        '--app-data-dir',
        'antigravity-acp',
    ];
}

// ---------------------------------------------------------------------------
// Config Options, Model Catalog & Thinking Levels
// ---------------------------------------------------------------------------

function flattenSelectOptions(option: AcpSessionConfigOption | undefined): AcpSelectOptionEntry[] {
    if (!option || option.type !== 'select' || !Array.isArray(option.options)) return [];
    const out: AcpSelectOptionEntry[] = [];
    for (const entry of option.options) {
        if ('value' in entry && typeof entry.value === 'string') {
            out.push(entry);
        } else if ('options' in entry && Array.isArray(entry.options)) {
            for (const sub of entry.options) {
                if (typeof sub.value === 'string') out.push(sub);
            }
        }
    }
    return out;
}

export function findModelConfigOption(
    configOptions?: readonly AcpSessionConfigOption[] | null,
): AcpSessionConfigOption | undefined {
    return configOptions?.find(
        (opt) => (opt.category === 'model' || opt.id === 'model') && opt.type === 'select',
    );
}

export function findThinkingConfigOption(
    configOptions?: readonly AcpSessionConfigOption[] | null,
): AcpSessionConfigOption | undefined {
    return configOptions?.find(
        (opt) => opt.category === 'thought_level' && opt.type === 'select',
    );
}

function mapRawThinkingToXratuLevel(rawValue: string): ThinkingLevelValue | null {
    const clean = rawValue.trim().toLowerCase();
    if (!clean || clean === 'auto' || clean === 'default') return null;
    if (clean === 'off' || clean === 'disabled' || clean === 'none') return 'none';
    if (clean === 'minimal' || clean === 'min') return 'minimal';
    if (clean === 'low') return 'low';
    if (clean === 'medium' || clean === 'med') return 'medium';
    if (clean === 'high') return 'high';
    if (clean === 'xhigh' || clean === 'extra_high' || clean === 'very_high') return 'xhigh';
    if (clean === 'max' || clean === 'ultra') return 'max';
    const direct = thinkingLevelSchema.safeParse(clean);
    return direct.success ? direct.data : null;
}

function resolveRawThinkingValue(
    thinkingOpt: AcpSessionConfigOption | undefined,
    requestedEffort: string | undefined,
): string | undefined {
    if (!thinkingOpt || !requestedEffort?.trim()) return undefined;
    const entries = flattenSelectOptions(thinkingOpt);
    if (entries.length === 0) return undefined;
    const reqLower = requestedEffort.trim().toLowerCase();
    // 1. Exact value match
    const exact = entries.find((e) => e.value.toLowerCase() === reqLower);
    if (exact) return exact.value;
    // 2. Normalized semantic match
    const normalizedReq = mapRawThinkingToXratuLevel(reqLower);
    if (normalizedReq) {
        const semantic = entries.find((e) => mapRawThinkingToXratuLevel(e.value) === normalizedReq);
        if (semantic) return semantic.value;
    }
    return undefined;
}

export function extractAntigravityModelsFromSetup(
    setup: Pick<AcpSessionSetupResult, 'configOptions' | 'models'>,
    observedThinkingByModel?: ReadonlyMap<string, AcpSessionConfigOption | null>,
): CliEngineModelView[] {
    const modelCfg = findModelConfigOption(setup.configOptions);
    const currentValue = modelCfg && typeof modelCfg.currentValue === 'string'
        ? modelCfg.currentValue
        : setup.models?.currentModelId;
    const rawEntries: Array<{ value: string; name: string }> = modelCfg
        ? flattenSelectOptions(modelCfg).map((e) => ({ value: e.value, name: e.name || e.value }))
        : (setup.models?.availableModels ?? []).map((m) => ({ value: m.modelId, name: m.name || m.modelId }));

    const currentThinking = findThinkingConfigOption(setup.configOptions);
    const seen = new Set<string>();
    const usedNames = new Set<string>();
    const out: CliEngineModelView[] = [];

    for (const entry of rawEntries) {
        const id = entry.value.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const baseName = entry.name.trim() || id;
        const label = usedNames.has(baseName) ? `${baseName} (${id})` : baseName;
        usedNames.add(baseName);

        const thinkingOpt = id === currentValue
            ? currentThinking
            : observedThinkingByModel?.has(id)
                ? (observedThinkingByModel.get(id) ?? undefined)
                : undefined;
        const levels: ThinkingLevelValue[] = [];
        for (const opt of flattenSelectOptions(thinkingOpt)) {
            const mapped = mapRawThinkingToXratuLevel(opt.value);
            if (mapped && !levels.includes(mapped)) levels.push(mapped);
        }
        out.push({
            id,
            label,
            provider: 'antigravity',
            supportsVision: true,
            supportsTools: true,
            supportsReasoning: levels.length > 0,
            ...(levels.length > 0 ? { reasoningLevels: levels } : {}),
        });
    }

    if (out.length === 0) {
        return [{ id: 'default', label: 'Account Default', provider: 'antigravity', supportsTools: true }];
    }
    // Put current/default model first if present
    if (currentValue) {
        const idx = out.findIndex((m) => m.id === currentValue);
        if (idx > 0) {
            const [first] = out.splice(idx, 1);
            out.unshift(first);
        }
    }
    return out;
}

export function extractAntigravitySlashCommands(
    rawCommands: readonly AcpAvailableCommand[],
): CliSlashCommandInfo[] {
    const out: CliSlashCommandInfo[] = [];
    const seen = new Set<string>();
    for (const cmd of rawCommands) {
        const name = (cmd.name ?? '').trim().replace(/^\/+/, '');
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const description = cmd.description?.trim();
        const argumentHint = cmd.input?.hint?.trim();
        out.push({
            name,
            ...(description ? { description } : {}),
            ...(argumentHint ? { argumentHint } : {}),
        });
    }
    return out;
}

// ---------------------------------------------------------------------------
// Permission Policy & Question Normalization (ported from clientPolicy & AntigravityProtocol)
// ---------------------------------------------------------------------------

function canonicalPathForContainment(target: string): string | undefined {
    let candidate = target;
    const missingSuffix: string[] = [];
    while (true) {
        try {
            return path.resolve(realpathSync.native(candidate), ...missingSuffix);
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return undefined;
        }
        try {
            lstatSync(candidate);
            return undefined;
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return undefined;
        }
        const parent = path.dirname(candidate);
        if (parent === candidate) return undefined;
        missingSuffix.unshift(path.basename(candidate));
        candidate = parent;
    }
}

function isPathInsideWorkspace(filePath: string, cwd: string): boolean {
    const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
    const canonicalTarget = canonicalPathForContainment(resolved);
    const canonicalRoot = canonicalPathForContainment(cwd);
    if (!canonicalTarget || !canonicalRoot) return false;
    const rel = path.relative(canonicalRoot, canonicalTarget);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function isAntigravityQuestionRequest(params: AcpRequestPermissionParams): boolean {
    return typeof params.toolCall?.toolCallId === 'string' && params.toolCall.toolCallId.startsWith('interaction_');
}

export function extractSecurityWarning(options: readonly AcpPermissionOption[]): string | undefined {
    const always = options.find((o) => o.kind === 'allow_always');
    const meta = asRecord(always?._meta);
    const warning = asRecord(meta?.[SECURITY_WARNING_META_KEY]);
    const text = asString(warning?.message).trim() || asString(warning?.title).trim();
    return text ? text.slice(0, 512) : undefined;
}

function pickPermissionOptionId(
    options: readonly AcpPermissionOption[],
    preferredKinds: readonly string[],
): string | undefined {
    for (const kind of preferredKinds) {
        const found = options.find((o) => o.kind === kind && o.optionId.trim());
        if (found) return found.optionId;
    }
    return undefined;
}

function pathExistsOnDisk(targetPath: string, cwd: string): boolean | 'unknown' {
    const resolved = path.isAbsolute(targetPath) ? targetPath : path.resolve(cwd, targetPath);
    try {
        lstatSync(resolved);
        return true;
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
        return 'unknown';
    }
}

function isAcpRequestAllowedByChildPolicy(
    params: AcpRequestPermissionParams,
    cwd: string,
    allowedTools: ReadonlySet<string>,
): boolean {
    const kind = (params.toolCall?.kind ?? 'other').toLowerCase();
    if (kind === 'think') return true;
    const mapped = mapAcpToolName(
        params.toolCall?.kind ?? undefined,
        params.toolCall?.title ?? undefined,
        params.toolCall?.rawInput,
    );
    const rawRec = asRecord(params.toolCall?.rawInput) ?? {};
    const title = params.toolCall?.title ?? '';
    const hasAny = (...names: string[]) => names.some((n) => allowedTools.has(n));

    if (kind === 'read') {
        const looksLikeListDir = (
            Boolean(asString(rawRec.DirectoryPath ?? rawRec.directoryPath ?? rawRec.dir ?? rawRec.directory))
            || /\b(?:list|ls|dir|directory)\b/i.test(title)
        ) && !asString(rawRec.TargetFile ?? rawRec.file_path ?? rawRec.filePath);
        if (looksLikeListDir) {
            if (!hasAny('list_directory', 'list_files')) return false;
            const dirPath = asString(rawRec.DirectoryPath ?? rawRec.directoryPath ?? rawRec.dir ?? rawRec.directory ?? rawRec.path);
            if (dirPath && !isPathInsideWorkspace(dirPath, cwd)) return false;
            return true;
        }
        const looksLikeGlob = (
            Boolean(asString(rawRec.Pattern ?? rawRec.glob ?? rawRec.pattern))
            || /\b(?:glob|find_by_name|find files)\b/i.test(title)
        ) && !asString(rawRec.TargetFile ?? rawRec.AbsolutePath ?? rawRec.file_path ?? rawRec.filePath);
        if (looksLikeGlob) {
            return hasAny('glob_files', 'glob_search', 'find_by_name');
        }
        if (!hasAny('read_file', 'view_file')) return false;
        const locations = params.toolCall?.locations ?? [];
        const rawPath = asString(mapped.args.path);
        const candidatePaths = locations.length > 0
            ? locations.map((loc) => loc.path).filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
            : (rawPath ? [rawPath] : []);
        if (candidatePaths.length === 0) return false;
        return candidatePaths.every((p) => isPathInsideWorkspace(p, cwd));
    }

    if (kind === 'search') {
        const looksLikeGlob = (
            Boolean(asString(rawRec.Pattern ?? rawRec.glob))
            || /\b(?:glob|find_by_name)\b/i.test(title)
        ) && !asString(rawRec.Query ?? rawRec.query);
        if (looksLikeGlob) {
            return hasAny('glob_files', 'glob_search', 'find_by_name');
        }
        return hasAny('grep_search', 'search_files');
    }

    if (kind === 'edit') {
        const locations = params.toolCall?.locations ?? [];
        if (locations.length === 0) return false;
        if (!locations.every((loc) => typeof loc.path === 'string' && isPathInsideWorkspace(loc.path, cwd))) {
            return false;
        }
        if (hasAny('edit_file', 'write_file', 'apply_patch')) {
            return true;
        }
        if (allowedTools.has('create_file')) {
            // `create_file` only authorizes creating brand-new files, never modifying existing files.
            return locations.every((loc) => typeof loc.path === 'string' && pathExistsOnDisk(loc.path, cwd) === false);
        }
        return false;
    }

    if (kind === 'delete') {
        if (!allowedTools.has('delete_file')) return false;
        const locations = params.toolCall?.locations ?? [];
        if (locations.length === 0) return false;
        return locations.every((loc) => typeof loc.path === 'string' && isPathInsideWorkspace(loc.path, cwd));
    }

    if (kind === 'move') {
        const canMove = allowedTools.has('move_file') || (hasAny('edit_file', 'write_file') && allowedTools.has('delete_file'));
        if (!canMove) return false;
        const locations = params.toolCall?.locations ?? [];
        if (locations.length === 0) return false;
        return locations.every((loc) => typeof loc.path === 'string' && isPathInsideWorkspace(loc.path, cwd));
    }

    if (kind === 'execute') {
        if (!hasAny('run_terminal_command', 'run_command')) return false;
        const command = asString(mapped.args.command).trim();
        if (!command) return false;
        const execCwd = asString(mapped.args.cwd).trim();
        if (execCwd && !isPathInsideWorkspace(execCwd, cwd)) return false;
        return true;
    }

    if (kind === 'fetch') {
        if (mapped.tool === 'fetch_url') return allowedTools.has('fetch_url');
        if (mapped.tool === 'web_search') return allowedTools.has('web_search');
        return false;
    }

    if (!mapped.tool || mapped.tool === 'tool') return false;
    return allowedTools.has(mapped.tool);
}

export function evaluateAcpPermissionDisposition(
    mode: ExecutionMode,
    cwd: string,
    params: AcpRequestPermissionParams,
    allowedTools?: ReadonlySet<string>,
): 'allow' | 'ask' | 'deny' {
    if (allowedTools && !isAcpRequestAllowedByChildPolicy(params, cwd, allowedTools)) {
        return 'deny';
    }
    const kind = (params.toolCall?.kind ?? 'other').toLowerCase();
    if (kind === 'read' || kind === 'search' || kind === 'think') return 'allow';

    const isMutation = kind === 'edit' || kind === 'delete' || kind === 'move';
    if (mode === 'plan') return 'deny';
    if (mode === 'full') return 'allow';
    if (mode === 'ask' || mode === 'auto') return 'ask';
    if (mode === 'auto-edit') {
        if (!isMutation) return 'ask';
        const locations = params.toolCall?.locations ?? [];
        if (locations.length === 0) return 'ask';
        return locations.every((loc) => typeof loc.path === 'string' && isPathInsideWorkspace(loc.path, cwd))
            ? 'allow'
            : 'ask';
    }
    return 'ask';
}

function buildDiffPreviewFromAcpContent(content: unknown[] | undefined, rawInput: unknown): DiffPreview | undefined {
    if (Array.isArray(content)) {
        for (const item of content) {
            const rec = asRecord(item);
            if (!rec || rec.type !== 'diff') continue;
            const filePath = asString(rec.path) || 'file';
            const oldText = typeof rec.oldText === 'string' ? rec.oldText : '';
            const newText = typeof rec.newText === 'string' ? rec.newText : '';
            if (oldText || newText) {
                const oldLines = oldText ? oldText.split('\n') : [];
                const newLines = newText ? newText.split('\n') : [];
                const lines: string[] = [
                    `--- a/${filePath}`,
                    `+++ b/${filePath}`,
                    ...oldLines.slice(0, 80).map((l) => `-${l}`),
                    ...newLines.slice(0, 80).map((l) => `+${l}`),
                ];
                return {
                    file: filePath,
                    added: newLines.length,
                    removed: oldLines.length,
                    lines,
                };
            }
        }
    }
    const inputRec = asRecord(rawInput);
    const filePath = asString(inputRec?.path ?? inputRec?.file_path ?? inputRec?.TargetFile);
    if (filePath && (typeof inputRec?.ReplacementContent === 'string' || typeof inputRec?.new_string === 'string')) {
        const oldText = asString(inputRec?.TargetContent ?? inputRec?.old_string);
        const newText = asString(inputRec?.ReplacementContent ?? inputRec?.new_string);
        const oldLines = oldText ? oldText.split('\n') : [];
        const newLines = newText ? newText.split('\n') : [];
        return {
            file: filePath,
            added: newLines.length,
            removed: oldLines.length,
            lines: [
                `--- a/${filePath}`,
                `+++ b/${filePath}`,
                ...oldLines.slice(0, 80).map((l) => `-${l}`),
                ...newLines.slice(0, 80).map((l) => `+${l}`),
            ],
        };
    }
    return undefined;
}

// ---------------------------------------------------------------------------
// Prompt Attachment ContentBlocks (ported from buildAntigravityPrompt)
// ---------------------------------------------------------------------------

const IMAGE_EXT_MIME: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
};

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 50 * 1024 * 1024;

export async function buildPromptBlocks(
    prompt: string,
    imagePaths: readonly string[] | undefined,
    caps?: AcpInitializeResult['agentCapabilities'],
): Promise<AcpContentBlock[]> {
    const blocks: AcpContentBlock[] = [];
    const text = prompt.trim();
    if (text) blocks.push({ type: 'text', text });

    const requested = (imagePaths ?? []).map((p) => p.trim()).filter(Boolean);
    let totalBytes = 0;
    const errors: string[] = [];
    for (const filePath of requested) {
        const ext = path.extname(filePath).toLowerCase();
        const mime = IMAGE_EXT_MIME[ext];
        const baseName = path.basename(filePath);
        if (mime) {
            if (caps?.promptCapabilities?.image !== true) {
                errors.push(`Antigravity did not advertise image attachment support (cannot attach ${baseName}).`);
                continue;
            }
            let st;
            try {
                st = await stat(filePath);
            } catch {
                errors.push(`Image attachment is unreadable or missing: ${baseName}`);
                continue;
            }
            if (!st.isFile()) {
                errors.push(`Attachment is not a regular file: ${baseName}`);
                continue;
            }
            if (st.size > MAX_IMAGE_BYTES || totalBytes + st.size > MAX_TOTAL_ATTACHMENT_BYTES) {
                errors.push(`Image attachment exceeds size limit: ${baseName}`);
                continue;
            }
            try {
                const data = await readFile(filePath);
                totalBytes += data.byteLength;
                blocks.push({ type: 'image', data: data.toString('base64'), mimeType: mime });
            } catch {
                errors.push(`Failed to read image attachment: ${baseName}`);
            }
        } else if (ext === '.pdf') {
            if (caps?.promptCapabilities?.embeddedContext !== true) {
                errors.push(`Antigravity did not advertise PDF/embedded attachment support (cannot attach ${baseName}).`);
                continue;
            }
            try {
                const st = await stat(filePath);
                if (!st.isFile()) {
                    errors.push(`Attachment is not a regular file: ${baseName}`);
                    continue;
                }
                blocks.push({
                    type: 'resource_link',
                    uri: pathToFileURL(filePath).href,
                    name: baseName,
                    mimeType: 'application/pdf',
                    size: st.size,
                });
            } catch {
                errors.push(`PDF attachment is unreadable or missing: ${baseName}`);
            }
        } else {
            errors.push(`Unsupported attachment format for Antigravity: ${baseName}`);
        }
    }
    if (errors.length > 0) {
        throw new Error(errors.join(' '));
    }
    if (blocks.length === 0) {
        throw new Error('Cannot send an empty prompt to Antigravity.');
    }
    return blocks;
}

// ---------------------------------------------------------------------------
// Tool Call Normalization (ported from AntigravityProtocol.ts & runtimeModel.ts)
// ---------------------------------------------------------------------------

function extractCommandFromTool(rawInput: unknown, title?: string, kind?: string): string | undefined {
    const rec = asRecord(rawInput);
    const direct = asString(
        rec?.CommandLine ?? rec?.command_line ?? rec?.commandLine ?? rec?.command,
    ).trim();
    if (direct) return boundText(direct, 2_000);
    if (kind === 'execute' && title) {
        const m = /`([^`]+)`/.exec(title);
        if (m?.[1]?.trim()) return boundText(m[1].trim(), 2_000);
    }
    return undefined;
}

function extractOutputTextFromTool(rawOutput: unknown, content: unknown[] | undefined): string {
    const parts: string[] = [];
    if (Array.isArray(content)) {
        for (const item of content) {
            const rec = asRecord(item);
            if (!rec) continue;
            if (rec.type === 'content') {
                const inner = asRecord(rec.content);
                if (inner?.type === 'text' && typeof inner.text === 'string' && inner.text.trim()) {
                    parts.push(inner.text);
                }
            } else if (rec.type === 'diff' && typeof rec.path === 'string') {
                parts.push(`Edited ${rec.path}`);
            }
        }
    }
    if (parts.length > 0) return boundText(parts.join('\n'));
    if (typeof rawOutput === 'string') return boundText(rawOutput);
    const rec = asRecord(rawOutput);
    if (rec) {
        const text = asString(
            rec.combinedOutput ?? rec.combined_output ?? rec.output ?? rec.stdout ?? rec.content ?? rec.text ?? rec.message,
        );
        if (text) return boundText(text);
    }
    return '';
}

function mapAcpToolName(kind: string | undefined, title: string | undefined, rawInput: unknown): {
    tool: string;
    args: Record<string, unknown>;
} {
    const rec = asRecord(rawInput) ?? {};
    const cmd = extractCommandFromTool(rawInput, title, kind);
    if (kind === 'execute' || cmd) {
        return {
            tool: 'run_terminal_command',
            args: {
                ...(cmd ? { command: cmd } : {}),
                ...(asString(rec.Cwd ?? rec.cwd ?? rec.WorkingDirectory) ? { cwd: asString(rec.Cwd ?? rec.cwd ?? rec.WorkingDirectory) } : {}),
            },
        };
    }
    if (kind === 'edit' || kind === 'delete' || kind === 'move') {
        const filePath = asString(rec.TargetFile ?? rec.AbsolutePath ?? rec.path ?? rec.file_path ?? rec.filePath);
        return {
            tool: kind === 'delete' ? 'delete_file' : kind === 'move' ? 'move_file' : 'edit_file',
            args: {
                ...(filePath ? { path: filePath } : {}),
                ...(title ? { title } : {}),
            },
        };
    }
    if (kind === 'read') {
        const filePath = asString(rec.AbsolutePath ?? rec.absolute_path ?? rec.path ?? rec.file_path);
        return {
            tool: 'read_file',
            args: filePath ? { path: filePath } : { ...rec },
        };
    }
    if (kind === 'search') {
        return {
            tool: 'grep_search',
            args: {
                ...(asString(rec.Query ?? rec.query ?? rec.pattern) ? { query: asString(rec.Query ?? rec.query ?? rec.pattern) } : {}),
                ...(asString(rec.SearchPath ?? rec.path) ? { path: asString(rec.SearchPath ?? rec.path) } : {}),
            },
        };
    }
    if (kind === 'fetch') {
        const url = asString(rec.Url ?? rec.url);
        return {
            tool: url ? 'fetch_url' : 'web_search',
            args: url ? { url } : { ...rec },
        };
    }
    const cleanTitle = (title ?? '').replace(/^Running\s+/i, '').replace(/^Run\s+/i, '').replace(/\?$/, '').trim();
    return {
        tool: cleanTitle || 'tool',
        args: rec,
    };
}

function isSignInRequiredRpcError(err: unknown): boolean {
    if (err instanceof AcpRpcError) {
        if (err.code === -32000) return true;
        if (err.code === -32603 && /No browser is available|not authenticated|sign in|login required/i.test(err.message)) {
            return true;
        }
    }
    return false;
}

function isSessionNotFoundOrUnsupportedError(err: unknown): boolean {
    if (err instanceof AcpRpcError) {
        if (err.code === -32601 || err.code === -32002) return true;
        if (/not found|unknown session|expired|invalid session|no such session|unsupported|not implemented/i.test(err.message)) {
            return true;
        }
    }
    return false;
}

function extractQuotaSignalFromPromptResult(result: Record<string, unknown> | null): string | undefined {
    if (!result) return undefined;
    const candidates: string[] = [
        asString(result.reason),
        asString(result.message),
        asString(asRecord(result.error)?.message),
        asString(asRecord(result.error)?.code),
        asString(asRecord(result._meta)?.reason),
        asString(asRecord(result._meta)?.code),
        asString(asRecord(result._meta)?.error),
    ].filter(Boolean);
    const combined = candidates.join(' ');
    if (/(?:quota|rate[_\s-]?limit|resource[_\s-]?exhausted|allowance|usage[_\s-]?limit|credits?[_\s-]?exhausted)/i.test(combined)) {
        return combined;
    }
    return undefined;
}

function extractRefusalDetailFromPromptResult(result: Record<string, unknown> | null): string | undefined {
    if (!result) return undefined;
    const detail = asString(result.message)
        || asString(result.reason)
        || asString(asRecord(result.error)?.message)
        || asString(asRecord(result._meta)?.message)
        || asString(asRecord(result._meta)?.reason);
    return detail.trim() || undefined;
}

// ---------------------------------------------------------------------------
// Persistent Antigravity ACP Session (warm per-thread connection)
// ---------------------------------------------------------------------------

interface TrackedTool {
    tool: string;
    kind?: string;
    title?: string;
    emittedCall: boolean;
    lastArgsKey?: string;
    lastOutput?: string;
    lastDiff?: DiffPreview;
    completed: boolean;
}

interface ActiveTurnScope {
    readonly turnId: number;
    readonly conn: AcpStdioConnection;
    readonly sessionId: string;
    active: boolean;
    readonly allowedTools?: ReadonlySet<string>;
    readonly pendingRequests: Set<() => void>;
    readonly pendingWriteApprovals: Set<() => void>;
    v2IdleSeq: number;
    v2LastIdleError?: string;
    v2ClosedError?: string;
    v2IdleWaiters: Set<(errMsg?: string) => void>;
}

interface PromptRpcResult {
    stopReason?: string;
    messageId?: string;
    usage?: Record<string, unknown>;
    cost?: unknown;
    message?: string;
    reason?: string;
    error?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
}

export class AntigravityPersistentSession {
    private conn: AcpStdioConnection | null = null;
    private initializeResult: AcpInitializeResult | null = null;
    private authenticated = false;
    private activeSessionId: string | null = null;
    private activeCwd: string | null = null;
    private configOptions: AcpSessionConfigOption[] = [];
    private modeState: AcpSessionModeState | undefined;
    private initialDefaultModelId: string | undefined;
    private readonly initialDefaultThinkingByModel = new Map<string, string>();
    private pendingResetToDefaultModel = false;
    private lastActivityAt = Date.now();
    private activeCallbacks: CliSessionCallbacks | null = null;
    private activeMode: ExecutionMode = 'ask';
    private activeTurnCwd: string;
    private activeTurnPromise: Promise<unknown> | null = null;
    private activeTurn: ActiveTurnScope | null = null;
    private activeMcpBridgeToken: string | undefined;
    private isReplayingHistory = false;
    private disposed = false;
    private startupGen = 0;
    private nextTurnId = 1;
    private readonly trackedTools = new Map<string, TrackedTool>();
    private readonly observedThinking = new Map<string, AcpSessionConfigOption | null>();
    private onModelsDiscovered?: (models: CliEngineModelView[], commands: CliSlashCommandInfo[]) => void;

    constructor(
        private readonly binary: string,
        private readonly cwd: string,
        private readonly dataDir: string,
        private readonly authConfig: AntigravityAuthRuntimeConfig,
        private readonly baseEnv?: NodeJS.ProcessEnv,
        onModelsDiscovered?: (models: CliEngineModelView[], commands: CliSlashCommandInfo[]) => void,
    ) {
        this.activeTurnCwd = cwd;
        this.onModelsDiscovered = onModelsDiscovered;
    }

    get idleMs(): number {
        return this.activeTurnPromise ? 0 : Date.now() - this.lastActivityAt;
    }

    get isAlive(): boolean {
        return Boolean(this.conn?.isAlive);
    }

    private redactText(text: string): string {
        return redactAntigravitySecrets(text, [this.authConfig.apiKey, this.activeMcpBridgeToken]);
    }

    private cancelPendingTurnRequests(scope: ActiveTurnScope | null, writeOnly = false): void {
        if (!scope) return;
        const target = writeOnly ? scope.pendingWriteApprovals : scope.pendingRequests;
        for (const cancel of [...target]) {
            try {
                cancel();
            } catch {
                // ignore
            }
        }
    }

    private handleConnectionExit(conn: AcpStdioConnection): void {
        if (this.conn === conn) {
            this.initializeResult = null;
            this.authenticated = false;
            this.activeSessionId = null;
            this.initialDefaultModelId = undefined;
            this.pendingResetToDefaultModel = false;
        }
        if (this.activeTurn && this.activeTurn.conn === conn) {
            this.activeTurn.active = false;
            this.cancelPendingTurnRequests(this.activeTurn);
            for (const wake of [...this.activeTurn.v2IdleWaiters]) {
                wake('ACP connection exited before turn completed');
            }
            this.activeTurn.v2IdleWaiters.clear();
        }
    }

    private async ensureConnected(cwd: string, signal?: AbortSignal): Promise<AcpInitializeResult> {
        if (this.disposed) throw new DOMException('Aborted', 'AbortError');
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        if (this.conn?.isAlive && this.initializeResult && this.authenticated) {
            return this.initializeResult;
        }
        await this.disposeConnection();
        if (this.disposed || signal?.aborted) throw new DOMException('Aborted', 'AbortError');

        const myGen = ++this.startupGen;
        const profile = await prepareAntigravityProfile(this.dataDir, this.authConfig, this.baseEnv);
        if (this.disposed || this.startupGen !== myGen || signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        const env = buildAntigravityEnv(profile, this.authConfig, this.baseEnv);
        const args = buildAntigravityAcpArgs(profile);

        const conn: AcpStdioConnection = new AcpStdioConnection({
            binary: this.binary,
            args,
            cwd,
            env,
            redactText: (text) => this.redactText(text),
            onNonJsonStdoutLine: (line) => {
                if (line.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)) {
                    return true;
                }
                return false;
            },
            onNotification: (method, params) => this.handleNotification(conn, method, params),
            onRequest: (method, params) => this.handleIncomingRequest(conn, method, params),
            onExit: () => this.handleConnectionExit(conn),
        });
        conn.start();
        this.conn = conn;

        try {
            const initResult = await conn.request<AcpInitializeResult>(
                'initialize',
                {
                    protocolVersion: 2,
                    clientInfo: { name: 'xratu-desktop', title: 'Xratu', version: XRATU_APP_VERSION },
                    clientCapabilities: {
                        fs: { readTextFile: false, writeTextFile: false },
                        terminal: false,
                        session: { notices: {}, compaction: {} },
                    },
                },
                { timeoutMs: INITIALIZE_TIMEOUT_MS, signal },
            );

            if (this.disposed || this.startupGen !== myGen || signal?.aborted) {
                throw new DOMException('Aborted', 'AbortError');
            }

            // Antigravity selects its credential source from the auth method on authenticate.
            // Support ACP v2 `auth/login` fallback if `authenticate` returns method-not-found.
            try {
                try {
                    await conn.request('authenticate', { methodId: this.authConfig.method }, {
                        timeoutMs: RPC_TIMEOUT_MS,
                        signal,
                    });
                } catch (authErr) {
                    if (authErr instanceof AcpRpcError && authErr.code === -32601) {
                        await conn.request('auth/login', { methodId: this.authConfig.method }, {
                            timeoutMs: RPC_TIMEOUT_MS,
                            signal,
                        });
                    } else {
                        throw authErr;
                    }
                }
            } catch (err) {
                if (isSignInRequiredRpcError(err)) {
                    throw new Error('Sign in to Antigravity in Settings → Engines before sending a message.');
                }
                if (err instanceof AcpRpcError && err.message.includes('SUBSCRIPTION_REQUIRED')) {
                    throw new Error('Google requires an eligible Antigravity subscription for this account.');
                }
                throw err;
            }

            if (this.disposed || this.startupGen !== myGen || this.conn !== conn || signal?.aborted) {
                throw new DOMException('Aborted', 'AbortError');
            }

            this.initializeResult = initResult;
            this.authenticated = true;
            return initResult;
        } catch (err) {
            if (this.conn === conn) {
                await this.disposeConnection();
            } else {
                await conn.dispose().catch(() => undefined);
            }
            throw err;
        }
    }

    private handleNotification(conn: AcpStdioConnection, method: string, params: unknown): void {
        if (this.conn !== conn) return;
        if (method !== 'session/update') return;
        const root = asRecord(params);
        if (!root) return;
        const sid = asString(root.sessionId);
        if (this.activeSessionId && sid && sid !== this.activeSessionId) return;
        const update = asRecord(root.update);
        if (!update) return;
        const kind = asString(update.sessionUpdate);
        const cb = this.activeCallbacks;

        if (kind === 'config_option_update') {
            if (Array.isArray(update.configOptions)) {
                this.configOptions = update.configOptions as AcpSessionConfigOption[];
                this.observeThinkingFromConfig(this.configOptions);
                const models = extractAntigravityModelsFromSetup({ configOptions: this.configOptions }, this.observedThinking);
                this.onModelsDiscovered?.(models, []);
            }
            return;
        }

        if (kind === 'available_commands_update') {
            const raw = Array.isArray(update.availableCommands)
                ? (update.availableCommands as AcpAvailableCommand[])
                : [];
            const commands = extractAntigravitySlashCommands(raw);
            if (commands.length > 0) {
                cb?.onSlashCommands?.(commands);
                this.onModelsDiscovered?.([], commands);
            }
            return;
        }

        if (kind === 'current_mode_update') {
            const modeId = asString(update.currentModeId);
            if (modeId && this.modeState) {
                this.modeState = { ...this.modeState, currentModeId: modeId };
            }
            return;
        }

        if (kind === 'session_info_update') {
            const title = asString(update.title).trim();
            if (title) cb?.onTitleChanged?.(title);
            return;
        }

        // Suppress historical replay notifications emitted during `session/load`.
        if (this.isReplayingHistory) return;

        // Only deliver turn-scoped streaming updates while a turn is active for this connection.
        const turn = this.activeTurn;
        if (!cb || !turn || !turn.active || turn.conn !== conn) return;

        if (kind === 'agent_message_chunk') {
            const content = asRecord(update.content);
            const text = content?.type === 'text' ? asString(content.text) : '';
            if (text) cb.onEvent({ type: 'text', text, fromDelta: true });
            return;
        }

        if (kind === 'agent_thought_chunk') {
            const content = asRecord(update.content);
            const text = content?.type === 'text' ? asString(content.text) : '';
            if (text) cb.onEvent({ type: 'thinking', text, fromDelta: true });
            return;
        }

        if (kind === 'tool_call' || kind === 'tool_call_update') {
            const id = asString(update.toolCallId);
            if (!id) return;
            const prev = this.trackedTools.get(id);
            const toolKind = asString(update.kind) || prev?.kind;
            const title = asString(update.title) || prev?.title;
            const status = asString(update.status);
            const mapped = mapAcpToolName(toolKind, title, update.rawInput);
            const toolName = prev?.tool ?? mapped.tool;
            const state: TrackedTool = prev ?? {
                tool: toolName,
                kind: toolKind,
                title,
                emittedCall: false,
                completed: false,
            };
            if (toolKind) state.kind = toolKind;
            if (title) state.title = title;
            this.trackedTools.set(id, state);

            const argsKey = JSON.stringify(mapped.args ?? {});
            if (!state.emittedCall || (!state.completed && argsKey !== '{}' && argsKey !== state.lastArgsKey)) {
                state.emittedCall = true;
                state.lastArgsKey = argsKey;
                cb.onEvent({ type: 'toolCall', id, tool: state.tool, args: mapped.args });
            }
            const contentArr = Array.isArray(update.content) ? update.content : undefined;
            const outText = extractOutputTextFromTool(update.rawOutput, contentArr);
            const diff = buildDiffPreviewFromAcpContent(contentArr, update.rawInput);
            if (outText) state.lastOutput = outText;
            if (diff) state.lastDiff = diff;

            if (status === 'completed' || status === 'failed') {
                if (!state.completed) {
                    state.completed = true;
                    const finalOutput = outText || state.lastOutput || (status === 'failed' ? 'Tool failed' : 'Done');
                    const finalDiff = diff ?? state.lastDiff;
                    cb.onEvent({
                        type: 'toolResult',
                        id,
                        output: finalOutput,
                        isError: status === 'failed',
                        ...(finalDiff ? { diff: finalDiff } : {}),
                    });
                }
            } else if (outText) {
                cb.onEvent({ type: 'toolOutput', id, output: outText });
            }
            return;
        }

        if (kind === 'plan') {
            const entries = Array.isArray(update.entries) ? update.entries : [];
            const tasks = entries
                .map((e) => asRecord(e))
                .filter((r): r is Record<string, unknown> => r !== null)
                .map((r) => {
                    const label = asString(r.content ?? r.step ?? r.title).trim();
                    const st = asString(r.status).toLowerCase();
                    const status = st === 'completed' || st === 'done'
                        ? 'completed'
                        : st === 'in_progress' || st === 'inprogress'
                            ? 'in_progress'
                            : 'pending';
                    return label ? { label, status } : null;
                })
                .filter((t): t is { label: string; status: string } => t !== null);
            if (tasks.length > 0) {
                const planId = `acp-plan-${Date.now()}`;
                cb.onEvent({ type: 'toolCall', id: planId, tool: 'update_task_list', args: { tasks } });
                cb.onEvent({ type: 'toolResult', id: planId, output: `Updated ${tasks.length} steps` });
            } else if (typeof update.markdown === 'string' && update.markdown.trim()) {
                cb.onProposedPlan?.(update.markdown.trim());
            }
            return;
        }

        if (kind === 'usage_update' || kind === 'state_update') {
            const usage = asRecord(update.usage ?? update);
            if (usage) {
                const hasExplicitTokens = usage.inputTokens !== undefined
                    || usage.input_tokens !== undefined
                    || usage.outputTokens !== undefined
                    || usage.output_tokens !== undefined;
                const usedOccupancy = asNum(usage.used);
                const contextWindow = asNum(usage.contextWindow ?? usage.size);
                const costUsd = asCostUsd(usage.cost ?? update.cost ?? usage.costUsd ?? usage.cost_usd);
                if (hasExplicitTokens) {
                    const norm = normalizeAntigravityUsage(usage);
                    if (norm.inputTokens > 0 || norm.outputTokens > 0) {
                        cb.onEvent({
                            type: 'usage',
                            scope: costUsd !== undefined ? 'billing' : 'context',
                            inputTokens: norm.inputTokens,
                            outputTokens: norm.outputTokens,
                            ...(norm.cachedTokens > 0 ? { cachedTokens: norm.cachedTokens } : {}),
                            ...(norm.cacheWriteTokens > 0 ? { cacheWriteTokens: norm.cacheWriteTokens } : {}),
                            ...(contextWindow >= 1024 ? { contextWindow } : {}),
                            ...(costUsd !== undefined ? { costUsd } : {}),
                        });
                    }
                } else if (usedOccupancy > 0 || costUsd !== undefined) {
                    const rawCachedRead = asNum(
                        usage.cachedReadTokens
                            ?? usage.cachedInputTokens
                            ?? usage.cached_input_tokens
                            ?? usage.cache_read_input_tokens,
                    );
                    const rawCachedWrite = asNum(
                        usage.cachedWriteTokens
                            ?? usage.cacheCreationTokens
                            ?? usage.cache_creation_input_tokens,
                    );
                    const cachedTokens = usedOccupancy > 0 ? Math.min(rawCachedRead, usedOccupancy) : 0;
                    const cacheWriteTokens = usedOccupancy > 0
                        ? Math.min(rawCachedWrite, Math.max(0, usedOccupancy - cachedTokens))
                        : 0;
                    cb.onEvent({
                        type: 'usage',
                        scope: 'context',
                        inputTokens: usedOccupancy,
                        outputTokens: 0,
                        ...(cachedTokens > 0 ? { cachedTokens } : {}),
                        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
                        ...(contextWindow >= 1024 ? { contextWindow } : {}),
                        ...(costUsd !== undefined ? { costUsd } : {}),
                    });
                }
            }
            if (kind === 'state_update' && update.state === 'idle') {
                const errRec = asRecord(update.error);
                const errMsg = errRec ? this.redactText(asString(errRec.message)) : undefined;
                if (errMsg) cb.onEvent({ type: 'error', message: errMsg });
                turn.v2IdleSeq += 1;
                turn.v2LastIdleError = errMsg;
                for (const wake of [...turn.v2IdleWaiters]) {
                    wake(errMsg);
                }
                turn.v2IdleWaiters.clear();
            }
        }
    }

    private async handleIncomingRequest(conn: AcpStdioConnection, method: string, params: unknown): Promise<unknown> {
        if (method === 'session/request_permission') {
            return this.handlePermissionRequest(conn, params as AcpRequestPermissionParams);
        }
        throw new AcpRpcError(method, -32601, `Client method not supported: ${method}`);
    }

    private async handlePermissionRequest(
        conn: AcpStdioConnection,
        params: AcpRequestPermissionParams,
    ): Promise<AcpRequestPermissionResponse> {
        const turn = this.activeTurn;
        const cb = this.activeCallbacks;
        if (!cb || !turn || !turn.active || turn.conn !== conn) {
            return { outcome: { outcome: 'cancelled' } };
        }
        const reqSessionId = asString(params?.sessionId).trim();
        if (reqSessionId && reqSessionId !== turn.sessionId) {
            return { outcome: { outcome: 'cancelled' } };
        }

        const options = Array.isArray(params?.options) ? params.options : [];

        // Antigravity fixed-choice user questions share `session/request_permission` with `interaction_` IDs.
        // Always ask the user; never auto-answer even in Full access!
        if (isAntigravityQuestionRequest(params) && options.length > 0) {
            const boundedOptions = options.slice(0, QUESTION_MAX_OPTIONS);
            const itemId = (params.toolCall.toolCallId || randomUUID()).slice(0, 128);
            const questionId = randomUUID();
            const rawTitle = params.toolCall.title?.trim() || 'Choose an option.';
            const questionText = rawTitle.length > QUESTION_TEXT_LIMIT
                ? `${rawTitle.slice(0, QUESTION_TEXT_LIMIT - 1)}…`
                : rawTitle;

            let cancelled = false;
            let cancelWaiter!: () => void;
            const cancelPromise = new Promise<null>((resolve) => {
                cancelWaiter = () => {
                    cancelled = true;
                    resolve(null);
                };
            });
            turn.pendingRequests.add(cancelWaiter);
            try {
                const decision = await Promise.race([
                    cb.onQuestionRequest({
                        questionId,
                        source: 'antigravity',
                        questions: [{
                            id: itemId,
                            header: 'Antigravity',
                            question: questionText,
                            multiSelect: false,
                            options: boundedOptions.map((opt) => {
                                const label = (opt.name?.trim() || opt.optionId).slice(0, QUESTION_LABEL_LIMIT);
                                return {
                                    ...(opt.optionId?.trim() ? { id: opt.optionId.trim().slice(0, 128) } : {}),
                                    label,
                                    description: '',
                                };
                            }),
                        }],
                    }),
                    cancelPromise,
                ]);
                if (cancelled || !decision || !turn.active || turn.conn !== conn || decision.cancelled) {
                    return { outcome: { outcome: 'cancelled' } };
                }
                const picked = decision.answers[itemId]?.[0];
                if (!picked) return { outcome: { outcome: 'cancelled' } };
                const byId = boundedOptions.find((o) => o.optionId === picked);
                if (byId) return { outcome: { outcome: 'selected', optionId: byId.optionId } };
                const byLabel = boundedOptions.find((o) => (o.name?.trim() || o.optionId).slice(0, QUESTION_LABEL_LIMIT) === picked);
                if (byLabel) return { outcome: { outcome: 'selected', optionId: byLabel.optionId } };
                return { outcome: { outcome: 'cancelled' } };
            } finally {
                turn.pendingRequests.delete(cancelWaiter);
            }
        }

        const kind = (params.toolCall?.kind ?? 'other').toLowerCase();
        const isReadOnlyKind = kind === 'read' || kind === 'search' || kind === 'think';
        const disposition = evaluateAcpPermissionDisposition(
            this.activeMode,
            this.activeTurnCwd,
            params,
            turn.allowedTools,
        );
        if (disposition === 'allow') {
            // Never silently select a persistent `allow_always` option for non-read operations.
            const optionId = pickPermissionOptionId(options, ['allow_once']);
            if (optionId) return { outcome: { outcome: 'selected', optionId } };
            if (isReadOnlyKind) {
                const fallbackRead = pickPermissionOptionId(options, ['allow_always']);
                return fallbackRead
                    ? { outcome: { outcome: 'selected', optionId: fallbackRead } }
                    : { outcome: { outcome: 'cancelled' } };
            }
            // Fall through to explicit user approval if ACP only offers `allow_always`.
        }
        if (disposition === 'deny') {
            // Never escalate a single denial to `reject_always`.
            const optionId = pickPermissionOptionId(options, ['reject_once']);
            return optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } };
        }

        const mapped = mapAcpToolName(
            params.toolCall?.kind ?? undefined,
            params.toolCall?.title ?? undefined,
            params.toolCall?.rawInput,
        );
        const warning = extractSecurityWarning(options);
        const onlyPersistentAllow = !pickPermissionOptionId(options, ['allow_once'])
            && Boolean(pickPermissionOptionId(options, ['allow_always']));
        const reason = onlyPersistentAllow
            ? [warning, 'Antigravity only offers a persistent Allow Always option for this action.'].filter(Boolean).join(' ')
            : warning;
        const diff = buildDiffPreviewFromAcpContent(params.toolCall?.content, params.toolCall?.rawInput);
        const locationPaths = (params.toolCall?.locations ?? [])
            .map((loc) => loc.path)
            .filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
        const argPath = asString(mapped.args.path).trim();
        const argCwd = asString(mapped.args.cwd).trim();
        const checkPaths = locationPaths.length > 0
            ? locationPaths
            : [argPath, argCwd].filter(Boolean);
        const outsideWorkspace = checkPaths.some((p) => !isPathInsideWorkspace(p, this.activeTurnCwd));

        let cancelled = false;
        let cancelWaiter!: () => void;
        const cancelPromise = new Promise<null>((resolve) => {
            cancelWaiter = () => {
                cancelled = true;
                resolve(null);
            };
        });
        turn.pendingRequests.add(cancelWaiter);
        if (!isReadOnlyKind) turn.pendingWriteApprovals.add(cancelWaiter);
        try {
            const decision = await Promise.race([
                cb.onApprovalRequest({
                    requestId: randomUUID(),
                    toolName: mapped.tool,
                    args: mapped.args,
                    ...(diff ? { diff } : {}),
                    ...(reason ? { reason } : {}),
                    ...(outsideWorkspace ? { outsideWorkspace: true } : {}),
                    sessionKind: params.toolCall?.kind ?? null,
                }),
                cancelPromise,
            ]);
            if (cancelled || !decision || !turn.active || turn.conn !== conn || decision.cancelled) {
                return { outcome: { outcome: 'cancelled' } };
            }

            // Re-evaluate mode & child policy after awaiting user decision (e.g. mode downgraded to Plan).
            const postDisposition = evaluateAcpPermissionDisposition(
                this.activeMode,
                this.activeTurnCwd,
                params,
                turn.allowedTools,
            );
            if (postDisposition === 'deny') {
                const rejectId = pickPermissionOptionId(options, ['reject_once']);
                return rejectId ? { outcome: { outcome: 'selected', optionId: rejectId } } : { outcome: { outcome: 'cancelled' } };
            }

            if (decision.approved) {
                // Keep scoped session/project grants in Xratu so revocation works; always prefer `allow_once` on ACP.
                // Only use `allow_always` if `allow_once` is unavailable AND the user explicitly granted a broader scope.
                const preferred = (decision.sessionApprove || decision.allowProject)
                    ? ['allow_once', 'allow_always']
                    : ['allow_once'];
                const optionId = pickPermissionOptionId(options, preferred);
                return optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } };
            }
            const rejectId = pickPermissionOptionId(options, ['reject_once']);
            return rejectId ? { outcome: { outcome: 'selected', optionId: rejectId } } : { outcome: { outcome: 'cancelled' } };
        } finally {
            turn.pendingRequests.delete(cancelWaiter);
            turn.pendingWriteApprovals.delete(cancelWaiter);
        }
    }

    private observeThinkingFromConfig(options?: readonly AcpSessionConfigOption[] | null): void {
        const modelOpt = findModelConfigOption(options);
        const current = typeof modelOpt?.currentValue === 'string' ? modelOpt.currentValue : undefined;
        if (current) {
            const thinkingOpt = findThinkingConfigOption(options) ?? null;
            this.observedThinking.set(current, thinkingOpt);
            if (typeof thinkingOpt?.currentValue === 'string' && !this.initialDefaultThinkingByModel.has(current)) {
                this.initialDefaultThinkingByModel.set(current, thinkingOpt.currentValue);
            }
        }
    }

    private async applySessionOptions(
        opts: {
            model?: string;
            reasoningEffort?: string;
            mode?: ExecutionMode;
        },
        signal?: AbortSignal,
    ): Promise<{ ok: boolean; error?: string }> {
        if (!this.conn?.isAlive || !this.activeSessionId) {
            return { ok: false, error: 'Antigravity ACP session is not connected.' };
        }
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

        const rawModel = opts.model?.trim();
        const wantsDefaultModel = rawModel !== undefined && (rawModel === '' || rawModel.toLowerCase() === 'default');
        const targetModel = wantsDefaultModel ? this.initialDefaultModelId : rawModel;

        if (wantsDefaultModel && !this.initialDefaultModelId) {
            this.pendingResetToDefaultModel = true;
        } else if (targetModel) {
            const modelCfg = findModelConfigOption(this.configOptions);
            const currentModel = typeof modelCfg?.currentValue === 'string' ? modelCfg.currentValue : undefined;
            if (currentModel !== targetModel) {
                let applied = false;
                let lastErr: unknown;
                try {
                    const res = await this.conn.request<{ configOptions?: AcpSessionConfigOption[] }>(
                        'session/set_config_option',
                        { sessionId: this.activeSessionId, configId: modelCfg?.id ?? 'model', value: targetModel },
                        { timeoutMs: RPC_TIMEOUT_MS, signal },
                    );
                    if (Array.isArray(res?.configOptions)) {
                        this.configOptions = res.configOptions;
                        this.observeThinkingFromConfig(this.configOptions);
                        const updatedModel = findModelConfigOption(this.configOptions)?.currentValue;
                        if (typeof updatedModel === 'string' && updatedModel !== targetModel) {
                            return { ok: false, error: `Antigravity rejected model '${targetModel}' (active: '${updatedModel}').` };
                        }
                    }
                    applied = true;
                } catch (err) {
                    if (err instanceof Error && err.name === 'AbortError') throw err;
                    lastErr = err;
                    // Fallback to ACP v1 `session/set_model` if `set_config_option` is rejected.
                    try {
                        await this.conn.request(
                            'session/set_model',
                            { sessionId: this.activeSessionId, modelId: targetModel },
                            { timeoutMs: RPC_TIMEOUT_MS, signal },
                        );
                        applied = true;
                    } catch (err2) {
                        if (err2 instanceof Error && err2.name === 'AbortError') throw err2;
                        lastErr = err2;
                    }
                }
                if (!applied) {
                    const msg = lastErr instanceof Error ? this.redactText(lastErr.message) : `Failed to switch Antigravity model to '${targetModel}'.`;
                    return { ok: false, error: msg };
                }
            }
            this.pendingResetToDefaultModel = false;
        }

        const rawEffort = opts.reasoningEffort?.trim().toLowerCase();
        const wantsDefaultEffort = rawEffort !== undefined && (rawEffort === '' || rawEffort === 'default' || rawEffort === 'auto');
        if (wantsDefaultEffort || (rawEffort && !['default', 'auto'].includes(rawEffort))) {
            const thinkingCfg = findThinkingConfigOption(this.configOptions);
            if (thinkingCfg) {
                const currentModelId = typeof findModelConfigOption(this.configOptions)?.currentValue === 'string'
                    ? (findModelConfigOption(this.configOptions)!.currentValue as string)
                    : (this.initialDefaultModelId ?? '__default__');
                const targetValue = wantsDefaultEffort
                    ? this.initialDefaultThinkingByModel.get(currentModelId)
                    : resolveRawThinkingValue(thinkingCfg, opts.reasoningEffort!);
                if (!wantsDefaultEffort && !targetValue) {
                    return { ok: false, error: `Antigravity model does not support reasoning level '${opts.reasoningEffort}'.` };
                }
                if (targetValue && thinkingCfg.currentValue !== targetValue) {
                    try {
                        const res = await this.conn.request<{ configOptions?: AcpSessionConfigOption[] }>(
                            'session/set_config_option',
                            { sessionId: this.activeSessionId, configId: thinkingCfg.id, value: targetValue },
                            { timeoutMs: RPC_TIMEOUT_MS, signal },
                        );
                        if (Array.isArray(res?.configOptions)) {
                            this.configOptions = res.configOptions;
                            this.observeThinkingFromConfig(this.configOptions);
                            const updatedThinking = findThinkingConfigOption(this.configOptions)?.currentValue;
                            if (typeof updatedThinking === 'string' && updatedThinking !== targetValue) {
                                return { ok: false, error: `Antigravity rejected reasoning level '${opts.reasoningEffort}'.` };
                            }
                        }
                    } catch (err) {
                        if (err instanceof Error && err.name === 'AbortError') throw err;
                        const msg = err instanceof Error ? this.redactText(err.message) : `Failed to set reasoning level '${opts.reasoningEffort}'.`;
                        return { ok: false, error: msg };
                    }
                }
            }
        }

        if (opts.mode && this.modeState) {
            // Match T3 Code: `agy` rejects `yolo`/`auto_edit`; keep `default` and enforce
            // Xratu's mode in `handlePermissionRequest`, except when `auto` is advertised.
            const hasAutoMode = this.modeState.availableModes.some((m) => m.id === 'auto');
            const hasDefaultMode = this.modeState.availableModes.some((m) => m.id === 'default');
            const targetMode = opts.mode === 'auto' && hasAutoMode ? 'auto' : 'default';
            if (opts.mode !== 'auto' && this.modeState.currentModeId === 'auto' && !hasDefaultMode) {
                return { ok: false, error: 'Antigravity does not advertise a non-auto mode to exit native Auto.' };
            }
            if (this.modeState.currentModeId !== targetMode && this.modeState.availableModes.some((m) => m.id === targetMode)) {
                try {
                    await this.conn.request(
                        'session/set_mode',
                        { sessionId: this.activeSessionId, modeId: targetMode },
                        { timeoutMs: RPC_TIMEOUT_MS, signal },
                    );
                    this.modeState = { ...this.modeState, currentModeId: targetMode };
                } catch (err) {
                    if (err instanceof Error && err.name === 'AbortError') throw err;
                    const msg = err instanceof Error ? this.redactText(err.message) : `Failed to switch native mode to '${targetMode}'.`;
                    return { ok: false, error: msg };
                }
            }
            if (opts.mode !== 'auto' && this.modeState.currentModeId === 'auto') {
                return { ok: false, error: 'Antigravity remained in native Auto mode after downgrade request.' };
            }
        }

        return { ok: true };
    }

    private waitForV2Idle(turn: ActiveTurnScope, minIdleSeq: number, signal: AbortSignal): Promise<{ errMsg?: string }> {
        return new Promise((resolve, reject) => {
            if (signal.aborted) {
                reject(new DOMException('Aborted', 'AbortError'));
                return;
            }
            if (turn.v2IdleSeq > minIdleSeq) {
                resolve({ errMsg: turn.v2LastIdleError });
                return;
            }
            if (!turn.active) {
                if (turn.v2ClosedError) {
                    resolve({ errMsg: turn.v2ClosedError });
                } else {
                    reject(new DOMException('Aborted', 'AbortError'));
                }
                return;
            }
            const onAbort = () => {
                turn.v2IdleWaiters.delete(onIdle);
                reject(new DOMException('Aborted', 'AbortError'));
            };
            const onIdle = (errMsg?: string) => {
                signal.removeEventListener('abort', onAbort);
                resolve({ errMsg });
            };
            turn.v2IdleWaiters.add(onIdle);
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    async startTurn(req: CliTurnRequest, callbacks: CliSessionCallbacks): Promise<CliTurnHandle> {
        if (this.disposed || req.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        this.lastActivityAt = Date.now();
        this.activeMcpBridgeToken = req.mcpBridge?.token;
        this.activeCallbacks = callbacks;
        this.activeMode = req.mode;
        this.activeTurnCwd = req.cwd;
        this.trackedTools.clear();

        if (this.pendingResetToDefaultModel) {
            this.pendingResetToDefaultModel = false;
            this.activeSessionId = null;
        }

        const initResult = await this.ensureConnected(req.cwd, req.signal);
        const conn = this.conn!;
        if (req.signal.aborted) throw new DOMException('Aborted', 'AbortError');

        const mcpServers: Array<Record<string, unknown>> = [];
        if (req.mcpBridge && initResult.agentCapabilities?.mcpCapabilities?.http === true) {
            mcpServers.push({
                type: 'http',
                name: 'xratu',
                url: req.mcpBridge.url,
                headers: [{ name: 'Authorization', value: `Bearer ${req.mcpBridge.token}` }],
            });
        }

        const effectiveAdditionalContext = (() => {
            const raw = req.additionalContext?.trim();
            if (!raw) return '';
            if (mcpServers.length > 0) return raw;
            return raw
                .split('\n\n')
                .filter((section) => !section.trimStart().startsWith('Xratu desktop MCP bridge is attached:'))
                .join('\n\n')
                .trim();
        })();

        const wantSessionId = req.nativeSessionId?.trim();
        const needsNewSession = !this.activeSessionId
            || this.activeCwd !== req.cwd
            || (wantSessionId && wantSessionId !== this.activeSessionId);

        let createdFreshSession = false;
        let attachedSystemPromptAppend = false;
        if (needsNewSession) {
            let setup: AcpSessionSetupResult | undefined;
            let resumeError: unknown;
            let loadError: unknown;

            if (wantSessionId && initResult.agentCapabilities?.sessionCapabilities?.resume) {
                try {
                    setup = await conn.request<AcpSessionSetupResult>(
                        'session/resume',
                        { sessionId: wantSessionId, cwd: req.cwd, mcpServers },
                        { timeoutMs: RPC_TIMEOUT_MS, signal: req.signal },
                    );
                    if (setup) this.activeSessionId = setup.sessionId || wantSessionId;
                } catch (err) {
                    if (err instanceof Error && err.name === 'AbortError') throw err;
                    resumeError = err;
                }
            }

            if (!setup && wantSessionId && initResult.agentCapabilities?.loadSession) {
                this.isReplayingHistory = true;
                try {
                    setup = await conn.request<AcpSessionSetupResult>(
                        'session/load',
                        { sessionId: wantSessionId, cwd: req.cwd, mcpServers },
                        { timeoutMs: RPC_TIMEOUT_MS, signal: req.signal },
                    );
                    if (setup) this.activeSessionId = setup.sessionId || wantSessionId;
                } catch (err) {
                    if (err instanceof Error && err.name === 'AbortError') throw err;
                    loadError = err;
                } finally {
                    this.isReplayingHistory = false;
                }
            }

            // Do not silently wipe an existing native conversation after a transient resume/load failure!
            // If EITHER session/resume OR session/load failed transiently (not a definitive missing-session
            // or unsupported method error), preserve wantSessionId instead of silently creating a new session.
            if (!setup && wantSessionId && (resumeError || loadError)) {
                const transientErr = (resumeError && !isSessionNotFoundOrUnsupportedError(resumeError))
                    ? resumeError
                    : (loadError && !isSessionNotFoundOrUnsupportedError(loadError))
                        ? loadError
                        : undefined;
                if (transientErr) {
                    const detail = transientErr instanceof Error
                        ? this.redactText(transientErr.message)
                        : 'Transient session recovery error';
                    throw new Error(`Could not reconnect to Antigravity session '${wantSessionId}': ${detail}`);
                }
            }

            if (!setup) {
                const sessionMeta = effectiveAdditionalContext
                    && asRecord(asRecord(initResult.agentCapabilities?._meta?.antigravity)?.systemPrompt)?.append === true
                    ? { antigravity: { systemPrompt: { append: effectiveAdditionalContext } } }
                    : undefined;
                if (sessionMeta) attachedSystemPromptAppend = true;
                setup = await conn.request<AcpSessionSetupResult>(
                    'session/new',
                    {
                        cwd: req.cwd,
                        mcpServers,
                        ...(sessionMeta ? { _meta: sessionMeta } : {}),
                    },
                    { timeoutMs: RPC_TIMEOUT_MS, signal: req.signal },
                );
                this.activeSessionId = setup.sessionId ?? '';
                createdFreshSession = true;
            }
            this.activeCwd = req.cwd;
            if (Array.isArray(setup.configOptions)) {
                this.configOptions = setup.configOptions;
                this.observeThinkingFromConfig(this.configOptions);
                const modelOpt = findModelConfigOption(this.configOptions);
                if (typeof modelOpt?.currentValue === 'string' && !this.initialDefaultModelId) {
                    this.initialDefaultModelId = modelOpt.currentValue;
                }
                const thinkingOpt = findThinkingConfigOption(this.configOptions);
                const observedModelId = typeof modelOpt?.currentValue === 'string'
                    ? modelOpt.currentValue
                    : (this.initialDefaultModelId ?? '__default__');
                if (typeof thinkingOpt?.currentValue === 'string' && !this.initialDefaultThinkingByModel.has(observedModelId)) {
                    this.initialDefaultThinkingByModel.set(observedModelId, thinkingOpt.currentValue);
                }
                const models = extractAntigravityModelsFromSetup(setup, this.observedThinking);
                this.onModelsDiscovered?.(models, []);
            } else if (setup.models?.currentModelId && !this.initialDefaultModelId) {
                this.initialDefaultModelId = setup.models.currentModelId;
            }
            if (setup.modes) this.modeState = setup.modes;
        }

        if (!this.activeSessionId) {
            throw new Error('Antigravity ACP did not return a session ID.');
        }
        if (req.signal.aborted) throw new DOMException('Aborted', 'AbortError');

        callbacks.onEvent({ type: 'session', nativeSessionId: this.activeSessionId });
        const applied = await this.applySessionOptions({
            model: req.model,
            reasoningEffort: req.reasoningEffort,
            mode: req.mode,
        }, req.signal);
        if (!applied.ok) {
            // If native 'auto' could not be exited when a restricted mode was requested, dispose connection so Auto cannot stay active.
            if (req.mode !== 'auto' && this.modeState?.currentModeId === 'auto') {
                await this.disposeConnection();
            }
            throw new Error(applied.error || 'Failed to apply Antigravity session options.');
        }

        if (req.signal.aborted) throw new DOMException('Aborted', 'AbortError');

        const isLeadingSlash = /^\/[^\s/\\]+(?:\s|$)/.test(req.prompt.trimStart());
        const effectivePrompt = createdFreshSession && !attachedSystemPromptAppend && !isLeadingSlash && effectiveAdditionalContext
            ? `${effectiveAdditionalContext}\n\n${req.prompt}`
            : req.prompt;
        const promptBlocks = await buildPromptBlocks(effectivePrompt, req.imagePaths, initResult.agentCapabilities);
        const sessionId = this.activeSessionId;

        if (req.signal.aborted || this.disposed) {
            throw new DOMException('Aborted', 'AbortError');
        }

        const turnScope: ActiveTurnScope = {
            turnId: this.nextTurnId++,
            conn,
            sessionId,
            active: true,
            ...(req.allowedTools ? { allowedTools: new Set(req.allowedTools) } : {}),
            pendingRequests: new Set(),
            pendingWriteApprovals: new Set(),
            v2IdleSeq: 0,
            v2IdleWaiters: new Set(),
        };
        this.activeTurn = turnScope;

        callbacks.onEvent({ type: 'turnStarted' });

        let cancelledByAbort = false;
        let cancelGraceTimer: NodeJS.Timeout | null = null;
        let isV2Turn = false;
        const triggerCancel = () => {
            if (cancelledByAbort) return;
            cancelledByAbort = true;
            turnScope.active = false;
            this.cancelPendingTurnRequests(turnScope);
            // For ACP v2 turns (waiting on `state_update: idle`), do NOT wake idle waiters
            // before ACP confirms idle or `cancelGraceTimer` disposes the worker process;
            // otherwise the turn would settle and return the busy worker to the pool early.
            if (this.conn === conn && conn.isAlive) {
                conn.notify('session/cancel', { sessionId });
            } else {
                for (const wake of [...turnScope.v2IdleWaiters]) {
                    wake('ACP connection closed');
                }
                turnScope.v2IdleWaiters.clear();
            }
            if (!cancelGraceTimer) {
                cancelGraceTimer = setTimeout(() => {
                    cancelGraceTimer = null;
                    if (this.conn === conn) {
                        void this.disposeConnection();
                    }
                }, CANCEL_GRACE_MS);
                cancelGraceTimer.unref();
            }
        };
        req.signal.addEventListener('abort', triggerCancel, { once: true });

        // Re-check immediately after registering the abort listener in case it fired concurrently.
        if (req.signal.aborted) {
            triggerCancel();
            req.signal.removeEventListener('abort', triggerCancel);
            if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
            this.activeTurn = null;
            this.activeCallbacks = null;
            throw new DOMException('Aborted', 'AbortError');
        }

        const settlePromptRpc = async (rpcPromise: Promise<PromptRpcResult>, sentIdleSeq: number): Promise<PromptRpcResult> => {
            const result = await rpcPromise;
            // True ACP v2 returns `{ messageId }` on prompt acceptance; settle on idle `state_update`
            // (passing a dummy non-aborted signal so Stop waits for idle or disposeConnection).
            if (result && typeof result.messageId === 'string' && !result.stopReason) {
                isV2Turn = true;
                const idle = await this.waitForV2Idle(turnScope, sentIdleSeq, new AbortController().signal);
                if (idle.errMsg) {
                    throw new Error(idle.errMsg);
                }
                return { ...result, stopReason: cancelledByAbort ? 'cancelled' : 'end_turn' };
            }
            return result;
        };

        const acceptedPrompts = new Set<Promise<void>>();
        let pendingSteers = 0;
        let lastResult: PromptRpcResult | undefined;
        let aggregatedUsage: { inputTokens: number; outputTokens: number; cachedTokens: number; cacheWriteTokens: number } | undefined;
        let aggregatedCostUsd: number | undefined;
        let fatalErr: unknown;
        let notifySettled: (() => void) | null = null;
        let initialSettled = false;
        const onInitialSettledWaiters = new Set<() => void>();

        const trackPrompt = (
            rpcPromise: Promise<PromptRpcResult>,
            sentIdleSeq: number,
            steerMeta?: { text: string },
        ) => {
            const p = settlePromptRpc(rpcPromise, sentIdleSeq).then(
                (res) => {
                    lastResult = res;
                    const usageRec = asRecord(res?.usage);
                    if (usageRec) {
                        const norm = normalizeAntigravityUsage(usageRec);
                        if (norm.inputTokens > 0 || norm.outputTokens > 0) {
                            aggregatedUsage = {
                                inputTokens: (aggregatedUsage?.inputTokens ?? 0) + norm.inputTokens,
                                outputTokens: (aggregatedUsage?.outputTokens ?? 0) + norm.outputTokens,
                                cachedTokens: (aggregatedUsage?.cachedTokens ?? 0) + norm.cachedTokens,
                                cacheWriteTokens: (aggregatedUsage?.cacheWriteTokens ?? 0) + norm.cacheWriteTokens,
                            };
                        }
                    }
                    const promptCostUsd = asCostUsd(res?.cost ?? usageRec?.cost ?? usageRec?.costUsd ?? usageRec?.cost_usd);
                    if (promptCostUsd !== undefined) {
                        aggregatedCostUsd = (aggregatedCostUsd ?? 0) + promptCostUsd;
                    }
                },
                (err) => {
                    if (steerMeta && acceptedPrompts.size > 1 && !cancelledByAbort) {
                        // A late steer rejection must not kill the still-running original turn;
                        // notify the host so the correction returns to the follow-up queue.
                        callbacks.onSteerRejected?.(
                            steerMeta.text,
                            this.redactText(err instanceof Error ? err.message : String(err)),
                        );
                        return;
                    }
                    if (!fatalErr) fatalErr = err;
                },
            ).finally(() => {
                acceptedPrompts.delete(p);
                notifySettled?.();
            });
            acceptedPrompts.add(p);
        };

        const initialIdleSeq = turnScope.v2IdleSeq;
        const initialRpc = conn.request<PromptRpcResult>(
            'session/prompt',
            { sessionId, prompt: promptBlocks },
        );
        void initialRpc.then(
            (res) => {
                if (res && typeof res.messageId === 'string' && !res.stopReason) {
                    isV2Turn = true;
                }
                initialSettled = true;
                for (const wake of [...onInitialSettledWaiters]) wake();
                onInitialSettledWaiters.clear();
            },
            () => {
                initialSettled = true;
                for (const wake of [...onInitialSettledWaiters]) wake();
                onInitialSettledWaiters.clear();
            },
        );
        trackPrompt(initialRpc, initialIdleSeq);

        const done = (async (): Promise<{ exitCode: number | null; stderr: string; nativeSessionId?: string; cancelled?: boolean }> => {
            try {
                while (acceptedPrompts.size > 0 || pendingSteers > 0) {
                    await new Promise<void>((resolve) => {
                        notifySettled = resolve;
                        if (acceptedPrompts.size > 0) {
                            void Promise.race([...acceptedPrompts]).then(resolve, resolve);
                        }
                    });
                    notifySettled = null;
                    if (fatalErr) break;
                }

                if (fatalErr) {
                    if (cancelledByAbort || req.signal.aborted) {
                        throw new DOMException('Aborted', 'AbortError');
                    }
                    const message = this.redactText(fatalErr instanceof Error ? fatalErr.message : String(fatalErr));
                    callbacks.onEvent({ type: 'error', message });
                    return { exitCode: 1, stderr: message, nativeSessionId: sessionId };
                }

                const result = lastResult;
                const stopReason = asString(result?.stopReason);
                if (stopReason === 'cancelled' || cancelledByAbort || req.signal.aborted) {
                    if (cancelledByAbort || req.signal.aborted) {
                        throw new DOMException('Aborted', 'AbortError');
                    }
                    return { exitCode: 1, stderr: 'Turn cancelled by Antigravity.', nativeSessionId: sessionId, cancelled: true };
                }

                if (stopReason === 'refusal') {
                    const resultRec = asRecord(result);
                    const quotaSignal = extractQuotaSignalFromPromptResult(resultRec);
                    if (quotaSignal) {
                        callbacks.onEvent({
                            type: 'error',
                            message: 'You have reached your Antigravity quota for this period.',
                        });
                        return { exitCode: 1, stderr: 'QUOTA_EXHAUSTED', nativeSessionId: sessionId };
                    }
                    const refusalDetail = this.redactText(
                        extractRefusalDetailFromPromptResult(resultRec) || 'Antigravity refused this request.',
                    );
                    callbacks.onEvent({ type: 'error', message: refusalDetail });
                    return { exitCode: 1, stderr: refusalDetail, nativeSessionId: sessionId };
                }

                if (aggregatedUsage || aggregatedCostUsd !== undefined) {
                    callbacks.onEvent({
                        type: 'usage',
                        scope: 'billing',
                        inputTokens: aggregatedUsage?.inputTokens ?? 0,
                        outputTokens: aggregatedUsage?.outputTokens ?? 0,
                        ...(aggregatedUsage && aggregatedUsage.cachedTokens > 0 ? { cachedTokens: aggregatedUsage.cachedTokens } : {}),
                        ...(aggregatedUsage && aggregatedUsage.cacheWriteTokens > 0 ? { cacheWriteTokens: aggregatedUsage.cacheWriteTokens } : {}),
                        ...(aggregatedCostUsd !== undefined ? { costUsd: aggregatedCostUsd } : {}),
                    });
                }
                callbacks.onEvent({ type: 'turnFinished' });
                return { exitCode: 0, stderr: '', nativeSessionId: sessionId };
            } finally {
                this.lastActivityAt = Date.now();
                this.activeTurnPromise = null;
                turnScope.active = false;
                this.cancelPendingTurnRequests(turnScope);
                if (this.activeTurn === turnScope) {
                    this.activeTurn = null;
                }
                if (this.activeCallbacks === callbacks) {
                    this.activeCallbacks = null;
                }
                req.signal.removeEventListener('abort', triggerCancel);
                if (cancelGraceTimer) {
                    clearTimeout(cancelGraceTimer);
                    cancelGraceTimer = null;
                }
            }
        })();

        this.activeTurnPromise = done;

        return {
            steer: async (text: string) => {
                if (!turnScope.active || this.conn !== conn || !conn.isAlive || this.activeSessionId !== sessionId) {
                    return false;
                }
                if (!antigravitySteersWithPrompt(this.initializeResult?.agentInfo?.version)) return false;

                pendingSteers++;
                try {
                    const steerIdleSeq = turnScope.v2IdleSeq;
                    const steerRpc = conn.request<PromptRpcResult>('session/prompt', {
                        sessionId,
                        prompt: [{ type: 'text', text }],
                    });
                    // Prevent unhandled rejection if rejected after acceptance window
                    steerRpc.catch(() => undefined);

                    let outcome: 'accepted' | 'rejected';
                    if (isV2Turn) {
                        // ACP v2 returns `{ messageId }` promptly on acceptance or rejects on busy.
                        // Never optimistically acknowledge before ACP actually replies.
                        outcome = await steerRpc.then(
                            () => 'accepted' as const,
                            () => 'rejected' as const,
                        );
                    } else {
                        // ACP v1 keeps `session/prompt` open until the steered turn finishes,
                        // typically settling the original prompt first on handoff. Wait for
                        // explicit reply or original-prompt handoff, with a bounded fallback window.
                        outcome = await new Promise<'accepted' | 'rejected'>((resolve) => {
                            let settled = false;
                            const finish = (v: 'accepted' | 'rejected') => {
                                if (settled) return;
                                settled = true;
                                clearTimeout(timer);
                                onInitialSettledWaiters.delete(onOrigSettled);
                                resolve(v);
                            };
                            const onOrigSettled = () => finish('accepted');
                            if (!initialSettled) {
                                onInitialSettledWaiters.add(onOrigSettled);
                            }
                            const timer = setTimeout(() => finish('accepted'), Math.max(STEER_ACCEPT_WINDOW_MS, 500));
                            timer.unref();
                            steerRpc.then(
                                () => finish('accepted'),
                                () => finish('rejected'),
                            );
                        });
                    }

                    if (outcome === 'rejected' || !turnScope.active) {
                        return false;
                    }
                    trackPrompt(steerRpc, steerIdleSeq, { text });
                    return true;
                } finally {
                    pendingSteers--;
                    notifySettled?.();
                }
            },
            interrupt: async () => {
                triggerCancel();
            },
            updateLiveOptions: async (opts: CliLiveOptionsUpdate) => {
                if (!turnScope.active || this.conn !== conn || !conn.isAlive) return false;
                const wasNativeAuto = this.modeState?.currentModeId === 'auto';
                const prevMode = this.activeMode;
                const modeRank: Record<ExecutionMode, number> = {
                    plan: 0,
                    ask: 1,
                    'auto-edit': 2,
                    auto: 3,
                    full: 4,
                };
                const isNarrowing = Boolean(opts.mode && modeRank[opts.mode] < modeRank[prevMode]);
                // Immediately apply stricter (narrowing) modes so pending approvals are cancelled
                // before the RPC round-trip; NEVER upgrade permissions until all options succeed.
                if (opts.mode && isNarrowing) {
                    this.activeMode = opts.mode;
                    if (opts.mode === 'plan') {
                        this.cancelPendingTurnRequests(turnScope, true);
                    }
                }
                const res = await this.applySessionOptions(opts, req.signal).catch((err) => ({
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                }));
                if (!res.ok) {
                    // Never leave native Auto running autonomously when a restricted downgrade failed.
                    if (opts.mode && opts.mode !== 'auto' && (wasNativeAuto || this.modeState?.currentModeId === 'auto')) {
                        if (this.conn === conn && conn.isAlive) {
                            conn.notify('session/cancel', { sessionId });
                        }
                        this.settleTurnForClose(turnScope, res.error || 'Failed to exit native Auto mode.');
                        await this.disposeConnection();
                    }
                    return false;
                }
                if (opts.mode) {
                    this.activeMode = opts.mode;
                }
                return true;
            },
            done,
        };
    }

    private settleTurnForClose(turn: ActiveTurnScope, reason: string): void {
        turn.active = false;
        turn.v2ClosedError = reason;
        this.cancelPendingTurnRequests(turn);
        for (const wake of [...turn.v2IdleWaiters]) {
            wake(reason);
        }
        turn.v2IdleWaiters.clear();
    }

    private async disposeConnection(): Promise<void> {
        const conn = this.conn;
        this.conn = null;
        this.initializeResult = null;
        this.authenticated = false;
        this.activeSessionId = null;
        this.activeCwd = null;
        this.initialDefaultModelId = undefined;
        this.initialDefaultThinkingByModel.clear();
        this.pendingResetToDefaultModel = false;
        if (this.activeTurn && (!conn || this.activeTurn.conn === conn)) {
            this.settleTurnForClose(this.activeTurn, 'ACP connection closed');
        }
        if (conn) await conn.dispose().catch(() => undefined);
    }

    async dispose(): Promise<void> {
        this.disposed = true;
        this.startupGen++;
        const turn = this.activeTurn;
        this.activeTurn = null;
        if (turn) {
            this.settleTurnForClose(turn, 'ACP session disposed');
        }
        this.activeCallbacks = null;
        this.activeTurnPromise = null;
        await this.disposeConnection();
    }
}

// ---------------------------------------------------------------------------
// Discovery Probe & Binary Verification (zero token reading, pure ACP!)
// ---------------------------------------------------------------------------

export async function verifyAntigravityAcpBinary(
    binary: string,
    dataDir: string,
    expectedVersion?: string,
    signal?: AbortSignal,
): Promise<AcpInitializeResult> {
    const profile = await prepareAntigravityProfile(dataDir, { method: 'oauth-personal' });
    const env = buildAntigravityEnv(profile, { method: 'oauth-personal' });
    const conn = new AcpStdioConnection({
        binary,
        args: buildAntigravityAcpArgs(profile),
        cwd: profile.tempDirectory,
        env,
    });
    try {
        conn.start();
        const init = await conn.request<AcpInitializeResult>(
            'initialize',
            {
                protocolVersion: 2,
                clientInfo: { name: 'xratu-desktop', title: 'Xratu', version: XRATU_APP_VERSION },
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            },
            { timeoutMs: INITIALIZE_TIMEOUT_MS, signal },
        );
        const ver = init.agentInfo?.version ?? '';
        if (expectedVersion && ver && ver !== expectedVersion && !ver.includes(expectedVersion)) {
            throw new Error(`Downloaded Antigravity reported version '${ver}', expected '${expectedVersion}'.`);
        }
        if (init.protocolVersion !== 1 && init.protocolVersion !== 2) {
            throw new Error(`Unsupported Antigravity ACP protocol version: ${String(init.protocolVersion)}`);
        }
        return init;
    } finally {
        await conn.dispose().catch(() => undefined);
    }
}

export async function probeAntigravityCapabilities(
    binary: string,
    cwd: string,
    dataDir: string,
    authConfig: AntigravityAuthRuntimeConfig,
    baseEnv?: NodeJS.ProcessEnv,
    signal?: AbortSignal,
): Promise<CliEngineProbeResult & { authStatus: AntigravityAuthStatus }> {
    const profile = await prepareAntigravityProfile(dataDir, authConfig, baseEnv);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const env = buildAntigravityEnv(profile, authConfig, baseEnv);
    let slashCommands: CliSlashCommandInfo[] = [];
    const observedThinking = new Map<string, AcpSessionConfigOption | null>();
    let latestConfigOptions: AcpSessionConfigOption[] = [];

    const conn = new AcpStdioConnection({
        binary,
        args: buildAntigravityAcpArgs(profile),
        cwd,
        env,
        redactText: (text) => redactAntigravitySecrets(text, [authConfig.apiKey]),
        onNonJsonStdoutLine: (line) => {
            if (line.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)) {
                return true;
            }
            return false;
        },
        onNotification: (method, params) => {
            if (method !== 'session/update') return;
            const update = asRecord(asRecord(params)?.update);
            if (!update) return;
            if (update.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
                slashCommands = extractAntigravitySlashCommands(update.availableCommands as AcpAvailableCommand[]);
            } else if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
                latestConfigOptions = update.configOptions as AcpSessionConfigOption[];
                const m = findModelConfigOption(latestConfigOptions);
                if (typeof m?.currentValue === 'string') {
                    observedThinking.set(m.currentValue, findThinkingConfigOption(latestConfigOptions) ?? null);
                }
            }
        },
    });

    try {
        conn.start();
        const init = await conn.request<AcpInitializeResult>(
            'initialize',
            {
                protocolVersion: 2,
                clientInfo: { name: 'xratu-desktop', title: 'Xratu', version: XRATU_APP_VERSION },
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            },
            { timeoutMs: INITIALIZE_TIMEOUT_MS, signal },
        );

        try {
            try {
                await conn.request('authenticate', { methodId: authConfig.method }, {
                    timeoutMs: 30_000,
                    signal,
                });
            } catch (authErr) {
                if (authErr instanceof AcpRpcError && authErr.code === -32601) {
                    await conn.request('auth/login', { methodId: authConfig.method }, {
                        timeoutMs: 30_000,
                        signal,
                    });
                } else {
                    throw authErr;
                }
            }
        } catch (err) {
            if (isSignInRequiredRpcError(err)) {
                return {
                    version: init.agentInfo?.version,
                    authStatus: 'unauthenticated',
                    capabilities: CLI_ENGINE_CAPABILITIES.antigravity,
                };
            }
            throw err;
        }

        const setup = await conn.request<AcpSessionSetupResult>(
            'session/new',
            { cwd, mcpServers: [] },
            { timeoutMs: RPC_TIMEOUT_MS, signal },
        );
        if (Array.isArray(setup.configOptions)) {
            latestConfigOptions = setup.configOptions;
            const modelOpt = findModelConfigOption(latestConfigOptions);
            const currentModel = typeof modelOpt?.currentValue === 'string' ? modelOpt.currentValue : undefined;
            if (currentModel) {
                observedThinking.set(currentModel, findThinkingConfigOption(latestConfigOptions) ?? null);
            }
            // Probe per-model thinking levels once during explicit refresh/sign-in (bounded to 30s total).
            if (setup.sessionId && findThinkingConfigOption(latestConfigOptions) && modelOpt) {
                const probeDeadline = Date.now() + 30_000;
                const entries = flattenSelectOptions(modelOpt).slice(0, 16);
                for (const entry of entries) {
                    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
                    if (Date.now() >= probeDeadline) break;
                    if (entry.value === currentModel) continue;
                    const remainingMs = Math.max(1_000, Math.min(8_000, probeDeadline - Date.now()));
                    const res = await conn.request<{ configOptions?: AcpSessionConfigOption[] }>(
                        'session/set_config_option',
                        { sessionId: setup.sessionId, configId: modelOpt.id, value: entry.value },
                        { timeoutMs: remainingMs, signal },
                    ).catch((err) => {
                        if (err instanceof Error && err.name === 'AbortError') throw err;
                        return undefined;
                    });
                    if (Array.isArray(res?.configOptions)) {
                        observedThinking.set(entry.value, findThinkingConfigOption(res.configOptions) ?? null);
                    }
                }
                if (currentModel && !signal?.aborted) {
                    await conn.request(
                        'session/set_config_option',
                        { sessionId: setup.sessionId, configId: modelOpt.id, value: currentModel },
                        { timeoutMs: 8_000, signal },
                    ).catch(() => undefined);
                }
            }
        }

        const models = extractAntigravityModelsFromSetup(
            { configOptions: latestConfigOptions, models: setup.models },
            observedThinking,
        );

        return {
            version: init.agentInfo?.version,
            models,
            ...(slashCommands.length > 0 ? { slashCommands } : {}),
            authStatus: 'authenticated',
            capabilities: CLI_ENGINE_CAPABILITIES.antigravity,
        };
    } finally {
        await conn.dispose().catch(() => undefined);
    }
}

// ---------------------------------------------------------------------------
// ToS-Safe Official CLI Usage Probe (`agy -p "/usage"`, zero internal APIs!)
// ---------------------------------------------------------------------------

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/**
 * Parse output from the official unmodified `agy -p "/usage"` headless CLI command
 * into Xratu's standard `CliQuotaSnapshot` for `CliQuotaBars`.
 * Never extracts OAuth tokens or calls private internal Google endpoints.
 */
export function parseAntigravityCliUsageOutput(rawOutput: string): CliQuotaSnapshot | undefined {
    const cleaned = rawOutput.replace(ANSI_ESCAPE_RE, '').trim();
    if (!cleaned) return undefined;

    // 1. JSON output support (if future `agy -p "/usage"` emits structured JSON)
    if (cleaned.startsWith('{') || cleaned.startsWith('[')) {
        try {
            const parsed = JSON.parse(cleaned) as Record<string, unknown>;
            const rawWindows = Array.isArray(parsed)
                ? parsed
                : Array.isArray(parsed.windows)
                    ? parsed.windows
                    : Array.isArray(parsed.buckets)
                        ? parsed.buckets
                        : [];
            const windows: CliQuotaWindow[] = [];
            for (let i = 0; i < rawWindows.length; i++) {
                const entry = asRecord(rawWindows[i]);
                if (!entry) continue;
                const label = asString(entry.label ?? entry.displayName ?? entry.name ?? entry.bucketId).trim();
                if (!label) continue;
                let usedPercent: number | undefined;
                if (typeof entry.usedPercent === 'number' && Number.isFinite(entry.usedPercent)) {
                    usedPercent = Math.max(0, Math.min(100, Math.round(entry.usedPercent)));
                } else if (typeof entry.remainingFraction === 'number' && Number.isFinite(entry.remainingFraction)) {
                    usedPercent = Math.max(0, Math.min(100, Math.round((1 - Math.max(0, Math.min(1, entry.remainingFraction))) * 100)));
                } else if (typeof entry.remainingPercent === 'number' && Number.isFinite(entry.remainingPercent)) {
                    usedPercent = Math.max(0, Math.min(100, Math.round(100 - entry.remainingPercent)));
                }
                if (usedPercent === undefined) continue;
                const windowStr = `${asString(entry.window)} ${label}`.toLowerCase();
                const kind: CliQuotaWindow['kind'] = /week|7\s*d/i.test(windowStr)
                    ? 'weekly'
                    : /5\s*h|5-hour|session/i.test(windowStr)
                        ? 'session'
                        : /month|30\s*d/i.test(windowStr)
                            ? 'monthly'
                            : 'other';
                const resetsAt = formatIsoResetTime(entry.resetsAt ?? entry.resetTime);
                windows.push({
                    id: asString(entry.id ?? entry.bucketId) || `agy-${i}`,
                    kind,
                    label: label.slice(0, 128),
                    usedPercent,
                    ...(resetsAt ? { resetsAt } : {}),
                    ...(kind === 'session' ? { windowDurationMins: 300 } : kind === 'weekly' ? { windowDurationMins: 10_080 } : {}),
                });
            }
            if (windows.length > 0) {
                const plan = asString(parsed.plan ?? parsed.tier).trim() || undefined;
                return { checkedAt: Date.now(), windows, ...(plan ? { plan } : {}) };
            }
        } catch {
            // Fall through to text parser
        }
    }

    // 2. Human-readable CLI `/usage` text lines
    const windows: CliQuotaWindow[] = [];
    let currentGroup = '';
    let detectedPlan: string | undefined;
    const seenIds = new Set<string>();

    for (const rawLine of cleaned.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;

        const planMatch = /^(?:plan|tier|subscription)\s*[:\-]\s*(.+)$/i.exec(line);
        if (planMatch?.[1]?.trim()) {
            detectedPlan = planMatch[1].trim().slice(0, 64);
            continue;
        }

        // Group heading without a percentage (e.g. "Gemini", "Claude & GPT", "Gemini Pro")
        if (!/%/.test(line) && /^(?:gemini|claude|gpt|3p|third[- ]party)/i.test(line) && line.length <= 60) {
            currentGroup = line.replace(/[:\-]+$/, '').trim();
            continue;
        }

        const pctMatch = /(\d+(?:\.\d+)?)\s*%\s*(remaining|left|available|used|consumed)?/i.exec(line);
        if (!pctMatch) continue;
        const rawNum = Number(pctMatch[1]);
        if (!Number.isFinite(rawNum) || rawNum < 0 || rawNum > 100) continue;
        const qualifier = (pctMatch[2] ?? '').toLowerCase();
        const isRemaining = qualifier === 'remaining' || qualifier === 'left' || qualifier === 'available'
            || (!qualifier && /\b(?:remaining|left|available)\b/i.test(line));
        const usedPercent = Math.max(0, Math.min(100, Math.round(isRemaining ? 100 - rawNum : rawNum)));

        // Extract clean label before percentage or colon
        let labelPart = line
            .slice(0, pctMatch.index)
            .replace(/[│┃|[\]█▓▒░━─=]+/g, ' ')
            .replace(/[:\-·•]+$/, '')
            .trim();
        if (!labelPart && currentGroup) labelPart = currentGroup;
        if (!labelPart) labelPart = 'Antigravity';
        if (currentGroup && !labelPart.toLowerCase().includes(currentGroup.toLowerCase())) {
            labelPart = `${currentGroup} · ${labelPart}`;
        }

        const lower = `${labelPart} ${line}`.toLowerCase();
        const kind: CliQuotaWindow['kind'] = /week|7\s*d/i.test(lower)
            ? 'weekly'
            : /5\s*h|5-hour|session/i.test(lower)
                ? 'session'
                : /month|30\s*d/i.test(lower)
                    ? 'monthly'
                    : 'other';

        const isoMatch = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/.exec(line);
        const resetsAt = isoMatch?.[1] ? formatIsoResetTime(isoMatch[1]) : undefined;

        const baseId = `agy:${labelPart.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'quota'}`;
        const id = seenIds.has(baseId) ? `${baseId}-${windows.length}` : baseId;
        seenIds.add(id);

        windows.push({
            id: id.slice(0, 128),
            kind,
            label: labelPart.slice(0, 128),
            usedPercent,
            ...(resetsAt ? { resetsAt } : {}),
            ...(kind === 'session' ? { windowDurationMins: 300 } : kind === 'weekly' ? { windowDurationMins: 10_080 } : {}),
        });
        if (windows.length >= 16) break;
    }

    if (windows.length === 0) return undefined;
    return {
        checkedAt: Date.now(),
        windows,
        ...(detectedPlan ? { plan: detectedPlan } : {}),
    };
}

/**
 * Probe Antigravity usage limits strictly via the official unmodified CLI command
 * `agy --gemini-dir <profile> --app-data-dir antigravity-acp -p "/usage"`
 * (permitted headless CLI usage per updated Antigravity ToS; zero internal API calls).
 */
export async function probeAntigravityUsageViaCli(
    binary: string,
    cwd: string,
    dataDir: string,
    authConfig: AntigravityAuthRuntimeConfig,
    baseEnv?: NodeJS.ProcessEnv,
    signal?: AbortSignal,
): Promise<CliQuotaSnapshot | undefined> {
    if (authConfig.method !== 'oauth-personal' && authConfig.method !== 'oauth-business') {
        return undefined;
    }
    const profile = await prepareAntigravityProfile(dataDir, authConfig, baseEnv);
    const env = buildAntigravityEnv(profile, authConfig, baseEnv);
    const args = [
        '--gemini-dir',
        profile.geminiHome,
        '--app-data-dir',
        'antigravity-acp',
        '-p',
        '/usage',
    ];
    const spec = resolveWindowsCliSpawn(binary, args);

    return new Promise<CliQuotaSnapshot | undefined>((resolve) => {
        if (signal?.aborted) {
            resolve(undefined);
            return;
        }
        const child = spawn(spec.file, spec.args, {
            cwd,
            env,
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            windowsVerbatimArguments: spec.windowsVerbatimArguments,
        });
        let stdout = '';
        let stderr = '';
        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        let stdoutEnded = !child.stdout;
        let stderrEnded = !child.stderr;
        let exited = false;
        let drainTimer: NodeJS.Timeout | null = null;
        let settled = false;
        const finish = (value: CliQuotaSnapshot | undefined) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (drainTimer) clearTimeout(drainTimer);
            signal?.removeEventListener('abort', onAbort);
            resolve(value);
        };
        const finalizeIfReady = () => {
            if (!exited || settled) return;
            if (stdoutEnded && stderrEnded) {
                if (stdout.length < 64_000) stdout += stdoutDecoder.end();
                if (stderr.length < 16_000) stderr += stderrDecoder.end();
                finish(parseAntigravityCliUsageOutput(stdout) ?? parseAntigravityCliUsageOutput(stderr));
            }
        };
        const stopChild = () => {
            if (child.exitCode === null && child.signalCode === null && child.pid) {
                void killTree(child.pid).catch(() => undefined);
            }
        };
        const onAbort = () => {
            stopChild();
            finish(undefined);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => {
            stopChild();
            finish(undefined);
        }, 45_000);
        timer.unref();

        child.stdout?.on('data', (chunk: Buffer | string) => {
            if (stdout.length < 64_000) {
                stdout += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
            }
        });
        child.stdout?.once('end', () => {
            if (stdout.length < 64_000) stdout += stdoutDecoder.end();
            stdoutEnded = true;
            finalizeIfReady();
        });
        child.stderr?.on('data', (chunk: Buffer | string) => {
            if (stderr.length < 16_000) {
                stderr += typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
            }
        });
        child.stderr?.once('end', () => {
            if (stderr.length < 16_000) stderr += stderrDecoder.end();
            stderrEnded = true;
            finalizeIfReady();
        });
        child.once('error', () => finish(undefined));
        child.once('exit', () => {
            exited = true;
            if (stdoutEnded && stderrEnded) {
                finalizeIfReady();
                return;
            }
            drainTimer = setTimeout(() => {
                stdoutEnded = true;
                stderrEnded = true;
                finalizeIfReady();
            }, 250);
            drainTimer.unref();
        });
    });
}

// ---------------------------------------------------------------------------
// Antigravity Auth Manager (`agy acp --login`, ACP authenticate & logout)
// ---------------------------------------------------------------------------

export interface AntigravityAuthVerifyContext {
    readonly flowId: string;
    readonly epoch: number;
    readonly isStillCurrent: () => boolean;
}

interface ActiveAuthFlow {
    readonly flowId: string;
    readonly epoch: number;
    readonly method: AntigravityAuthMethod;
    readonly abort: AbortController;
    readonly expiresAt: number;
    pendingAuthUrl?: AntigravityAuthorizationUrl;
    loginChild?: ChildProcess;
    acpConn?: AcpStdioConnection;
    submitted: boolean;
}

export class AntigravityAuthManager {
    private state: AntigravityAuthState = { phase: 'idle', method: 'oauth-personal' };
    private activeFlow: ActiveAuthFlow | null = null;
    private authStatus: AntigravityAuthStatus = 'unknown';
    private authEpoch = 0;

    constructor(
        private readonly dataDir: string,
        private readonly emitEvent: (event: ServiceEventPayload) => void,
    ) {}

    getState(): AntigravityAuthState {
        return { ...this.state };
    }

    getAuthStatus(): AntigravityAuthStatus {
        return this.authStatus;
    }

    setAuthStatus(status: AntigravityAuthStatus): void {
        this.authStatus = status;
    }

    private publish(next: AntigravityAuthState): void {
        this.state = next;
        this.emitEvent({ type: 'antigravityAuthProgress', state: { ...next } });
    }

    markSignedOut(method: AntigravityAuthMethod): AntigravityAuthState {
        const flow = this.activeFlow;
        this.activeFlow = null;
        this.authEpoch++;
        if (flow) {
            flow.abort.abort();
            if (flow.loginChild?.pid) void killTree(flow.loginChild.pid).catch(() => undefined);
            if (flow.acpConn) void flow.acpConn.dispose().catch(() => undefined);
        }
        this.authStatus = 'unauthenticated';
        this.publish({
            phase: 'idle',
            method,
            messageKey: 'antigravityAuthSignedOut',
            message: 'Signed out of Antigravity.',
        });
        return this.getState();
    }

    async cancel(flowId?: string): Promise<AntigravityAuthState> {
        const flow = this.activeFlow;
        if (!flow || (flowId && flow.flowId !== flowId)) {
            return this.getState();
        }
        this.activeFlow = null;
        this.authEpoch++;
        flow.abort.abort();
        if (flow.loginChild?.pid) await killTree(flow.loginChild.pid).catch(() => undefined);
        if (flow.acpConn) await flow.acpConn.dispose().catch(() => undefined);
        this.publish({
            phase: 'cancelled',
            method: flow.method,
            messageKey: 'antigravityAuthCancelled',
            message: 'Antigravity sign-in was cancelled.',
        });
        return this.getState();
    }

    async startSignIn(opts: {
        binary: string;
        cwd: string;
        authConfig: AntigravityAuthRuntimeConfig;
        env?: NodeJS.ProcessEnv;
        onVerified?: (
            probe: CliEngineProbeResult & { authStatus: AntigravityAuthStatus },
            ctx: AntigravityAuthVerifyContext,
        ) => void | Promise<void>;
    }): Promise<AntigravityAuthState> {
        await this.cancel();

        const issue = antigravityAuthConfigIssue(opts.authConfig);
        if (issue) {
            const errState: AntigravityAuthState = {
                phase: 'error',
                method: opts.authConfig.method,
                error: issue,
            };
            this.publish(errState);
            return errState;
        }

        const flowId = randomUUID();
        const epoch = ++this.authEpoch;
        const abort = new AbortController();
        const expiresAt = Date.now() + AUTH_FLOW_TIMEOUT_MS;
        const flow: ActiveAuthFlow = {
            flowId,
            epoch,
            method: opts.authConfig.method,
            abort,
            expiresAt,
            submitted: false,
        };
        this.activeFlow = flow;
        const expiresIso = new Date(expiresAt).toISOString();

        this.publish({
            phase: 'starting',
            method: opts.authConfig.method,
            flowId,
            expiresAt: expiresIso,
            messageKey: antigravityAuthUsesBrowser(opts.authConfig.method)
                ? 'antigravityAuthStartingBrowser'
                : 'antigravityAuthVerifyingCredentials',
            message: antigravityAuthUsesBrowser(opts.authConfig.method)
                ? 'Starting Google sign-in...'
                : 'Verifying Antigravity credentials...',
        });

        const timeout = setTimeout(() => {
            if (this.activeFlow !== flow) return;
            void this.failFlow(flow, 'Antigravity sign-in expired. Start sign-in again.');
        }, AUTH_FLOW_TIMEOUT_MS);
        timeout.unref();

        void (async () => {
            try {
                if (opts.authConfig.method === 'oauth-personal') {
                    await this.runCodeLoginFlow(flow, opts);
                } else if (opts.authConfig.method === 'oauth-business') {
                    await this.runLoopbackAuthFlow(flow, opts);
                } else {
                    await this.verifyAndFinishFlow(flow, opts);
                }
            } catch (err) {
                if (this.activeFlow !== flow || flow.abort.signal.aborted) return;
                const message = redactAntigravitySecrets(
                    err instanceof Error ? err.message : String(err),
                    [opts.authConfig.apiKey],
                );
                await this.failFlow(flow, message);
            } finally {
                clearTimeout(timeout);
            }
        })();

        return this.getState();
    }

    private async runCodeLoginFlow(
        flow: ActiveAuthFlow,
        opts: {
            binary: string;
            cwd: string;
            authConfig: AntigravityAuthRuntimeConfig;
            env?: NodeJS.ProcessEnv;
            onVerified?: (
                probe: CliEngineProbeResult & { authStatus: AntigravityAuthStatus },
                ctx: AntigravityAuthVerifyContext,
            ) => void | Promise<void>;
        },
    ): Promise<void> {
        const profile = await prepareAntigravityProfile(this.dataDir, opts.authConfig, opts.env);
        if (flow.abort.signal.aborted || this.activeFlow !== flow) return;
        const env = buildAntigravityEnv(profile, opts.authConfig, opts.env);
        // Strip DISPLAY/WAYLAND_DISPLAY so `agy acp --login` prints the Google URL instead of spawning a surprise browser.
        delete env.DISPLAY;
        delete env.WAYLAND_DISPLAY;
        const args = [...buildAntigravityAcpArgs(profile), '--login'];
        const spec = resolveWindowsCliSpawn(opts.binary, args);

        const child = spawn(spec.file, spec.args, {
            cwd: profile.tempDirectory,
            env,
            detached: process.platform !== 'win32',
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            windowsVerbatimArguments: spec.windowsVerbatimArguments,
        });
        flow.loginChild = child;
        child.stdin?.on('error', () => undefined);

        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        let stdoutBuf = '';
        let stderrTail = '';
        const inspectLine = (line: string) => {
            const trimmed = line.trim();
            if (!trimmed || flow.pendingAuthUrl) return;
            const candidate = trimmed.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)
                ? trimmed.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length).trim()
                : trimmed;
            if (!candidate.startsWith('https://accounts.google.com/')) return;
            const parsed = parseAntigravityAuthorizationUrl(candidate, 'code')
                ?? parseAntigravityAuthorizationUrl(candidate, 'loopback');
            if (!parsed) return;
            flow.pendingAuthUrl = parsed;
            const isCode = parsed.redirectUri === ANTIGRAVITY_CODE_REDIRECT_URI;
            this.publish({
                phase: 'waiting',
                method: flow.method,
                flowId: flow.flowId,
                authorizationUrl: parsed.authorizationUrl,
                expectsCode: isCode,
                expectsCallbackUrl: !isCode,
                expiresAt: new Date(flow.expiresAt).toISOString(),
                messageKey: isCode ? 'antigravityAuthWaitingCode' : 'antigravityAuthWaitingLoopback',
                message: isCode
                    ? 'Open the Google sign-in link, then paste the code from the Antigravity page here.'
                    : 'Open the Google sign-in link in your browser to finish signing in.',
            });
        };

        child.stdout?.on('data', (chunk: Buffer | string) => {
            stdoutBuf += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
            let nl = stdoutBuf.indexOf('\n');
            while (nl !== -1) {
                inspectLine(stdoutBuf.slice(0, nl));
                stdoutBuf = stdoutBuf.slice(nl + 1);
                nl = stdoutBuf.indexOf('\n');
            }
        });
        child.stderr?.on('data', (chunk: Buffer | string) => {
            const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
            stderrTail = (stderrTail + text).slice(-4096);
            for (const line of text.split(/\r?\n/)) inspectLine(line);
        });

        const exitCode = await new Promise<number | null>((resolve, reject) => {
            child.once('error', reject);
            child.once('exit', (code) => resolve(code));
        });
        stdoutBuf += stdoutDecoder.end();
        stderrTail = (stderrTail + stderrDecoder.end()).slice(-4096);
        if (stdoutBuf.trim()) inspectLine(stdoutBuf);
        flow.loginChild = undefined;
        if (flow.abort.signal.aborted || this.activeFlow !== flow) return;
        if (exitCode !== 0) {
            throw new Error(
                redactAntigravitySecrets(stderrTail.trim().slice(-240), [opts.authConfig.apiKey])
                || 'Antigravity could not finish Google sign-in. Start sign-in again.',
            );
        }

        await this.verifyAndFinishFlow(flow, opts);
    }

    private async runLoopbackAuthFlow(
        flow: ActiveAuthFlow,
        opts: {
            binary: string;
            cwd: string;
            authConfig: AntigravityAuthRuntimeConfig;
            env?: NodeJS.ProcessEnv;
            onVerified?: (
                probe: CliEngineProbeResult & { authStatus: AntigravityAuthStatus },
                ctx: AntigravityAuthVerifyContext,
            ) => void | Promise<void>;
        },
    ): Promise<void> {
        const profile = await prepareAntigravityProfile(this.dataDir, opts.authConfig, opts.env);
        if (flow.abort.signal.aborted || this.activeFlow !== flow) return;
        const env = buildAntigravityEnv(profile, opts.authConfig, opts.env);
        const handleUrlLine = (line: string) => {
            const trimmed = line.trim();
            if (!trimmed || flow.pendingAuthUrl) return false;
            const rawUrl = trimmed.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)
                ? trimmed.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length).trim()
                : trimmed;
            const parsed = parseAntigravityAuthorizationUrl(rawUrl, 'loopback');
            if (!parsed) return false;
            flow.pendingAuthUrl = parsed;
            this.publish({
                phase: 'waiting',
                method: flow.method,
                flowId: flow.flowId,
                authorizationUrl: parsed.authorizationUrl,
                expectsCallbackUrl: true,
                expiresAt: new Date(flow.expiresAt).toISOString(),
                messageKey: 'antigravityAuthWaitingCallback',
                message: 'Open the Google sign-in link. If signing in from another device, paste the redirect URL here.',
            });
            return true;
        };

        const conn: AcpStdioConnection = new AcpStdioConnection({
            binary: opts.binary,
            args: buildAntigravityAcpArgs(profile),
            cwd: profile.tempDirectory,
            env,
            redactText: (text) => redactAntigravitySecrets(text, [opts.authConfig.apiKey]),
            onNonJsonStdoutLine: handleUrlLine,
            onStderrLine: (line) => { handleUrlLine(line); },
        });
        flow.acpConn = conn;
        try {
            conn.start();
            await conn.request(
                'initialize',
                {
                    protocolVersion: 2,
                    clientInfo: { name: 'xratu-desktop', title: 'Xratu', version: XRATU_APP_VERSION },
                    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                },
                { timeoutMs: INITIALIZE_TIMEOUT_MS, signal: flow.abort.signal },
            );
            try {
                await conn.request(
                    'authenticate',
                    { methodId: opts.authConfig.method },
                    { timeoutMs: AUTH_FLOW_TIMEOUT_MS, signal: flow.abort.signal },
                );
            } catch (authErr) {
                if (authErr instanceof AcpRpcError && authErr.code === -32601) {
                    await conn.request(
                        'auth/login',
                        { methodId: opts.authConfig.method },
                        { timeoutMs: AUTH_FLOW_TIMEOUT_MS, signal: flow.abort.signal },
                    );
                } else {
                    throw authErr;
                }
            }
        } finally {
            flow.acpConn = undefined;
            await conn.dispose().catch(() => undefined);
        }
        if (flow.abort.signal.aborted || this.activeFlow !== flow) return;
        await this.verifyAndFinishFlow(flow, opts);
    }

    private async verifyAndFinishFlow(
        flow: ActiveAuthFlow,
        opts: {
            binary: string;
            cwd: string;
            authConfig: AntigravityAuthRuntimeConfig;
            env?: NodeJS.ProcessEnv;
            onVerified?: (
                probe: CliEngineProbeResult & { authStatus: AntigravityAuthStatus },
                ctx: AntigravityAuthVerifyContext,
            ) => void | Promise<void>;
        },
    ): Promise<void> {
        const isStillCurrent = () =>
            this.activeFlow === flow && this.authEpoch === flow.epoch && !flow.abort.signal.aborted;
        this.publish({
            phase: 'verifying',
            method: flow.method,
            flowId: flow.flowId,
            messageKey: 'antigravityAuthVerifyingAccess',
            message: 'Checking Antigravity access and loading models...',
        });
        const probe = await probeAntigravityCapabilities(
            opts.binary,
            opts.cwd,
            this.dataDir,
            opts.authConfig,
            opts.env,
            flow.abort.signal,
        );
        if (!isStillCurrent()) return;
        if (probe.authStatus !== 'authenticated') {
            throw new Error('Antigravity did not confirm account access. Start sign-in again.');
        }
        await opts.onVerified?.(probe, { flowId: flow.flowId, epoch: flow.epoch, isStillCurrent });
        if (!isStillCurrent()) return;
        this.activeFlow = null;
        this.authStatus = 'authenticated';
        this.publish({
            phase: 'signed_in',
            method: flow.method,
            messageKey: antigravityAuthUsesBrowser(flow.method)
                ? 'antigravityAuthSignedIn'
                : 'antigravityAuthConnected',
            message: antigravityAuthUsesBrowser(flow.method)
                ? 'Signed in to Antigravity.'
                : 'Connected to Antigravity.',
        });
    }

    async submitResponse(flowId: string, rawResponse: string): Promise<AntigravityAuthState> {
        const flow = this.activeFlow;
        if (!flow || flow.flowId !== flowId) {
            throw new Error('This Antigravity sign-in is no longer active.');
        }
        if (Date.now() >= flow.expiresAt) {
            await this.failFlow(flow, 'Antigravity sign-in expired. Start sign-in again.');
            throw new Error('Antigravity sign-in expired. Start sign-in again.');
        }
        if (!flow.pendingAuthUrl || flow.submitted) {
            throw new Error(
                flow.submitted
                    ? 'The sign-in response was already submitted. Waiting for Antigravity to finish.'
                    : 'Wait for the Google sign-in link before submitting a code.',
            );
        }

        if (flow.loginChild) {
            const parsed = parseAntigravityLoginResponse(flow.pendingAuthUrl, rawResponse);
            if (!parsed) {
                throw new Error('Paste the code shown on the Antigravity page, or that page\'s full URL.');
            }
            flow.submitted = true;
            this.publish({
                phase: 'verifying',
                method: flow.method,
                flowId: flow.flowId,
                messageKey: 'antigravityAuthWaitingFinish',
                message: 'Waiting for Google to finish sign-in...',
            });
            flow.loginChild.stdin?.write(`${parsed}\n`);
            flow.loginChild.stdin?.end();
            return this.getState();
        }

        const callback = validateAntigravityLoopbackCallback(flow.pendingAuthUrl, rawResponse);
        if (!callback) {
            throw new Error('Paste the complete redirect URL from the Google sign-in page.');
        }
        flow.submitted = true;
        this.publish({
            phase: 'verifying',
            method: flow.method,
            flowId: flow.flowId,
            messageKey: 'antigravityAuthWaitingFinish',
            message: 'Waiting for Google to finish sign-in...',
        });
        await forwardLoopbackCallback(callback);
        return this.getState();
    }

    async logout(opts: {
        binary: string;
        authConfig: AntigravityAuthRuntimeConfig;
        env?: NodeJS.ProcessEnv;
        signal?: AbortSignal;
    }): Promise<AntigravityAuthState> {
        await this.cancel();
        const profile = await prepareAntigravityProfile(this.dataDir, opts.authConfig, opts.env);
        const env = buildAntigravityEnv(profile, opts.authConfig, opts.env);
        const conn: AcpStdioConnection = new AcpStdioConnection({
            binary: opts.binary,
            args: buildAntigravityAcpArgs(profile),
            cwd: profile.tempDirectory,
            env,
            redactText: (text) => redactAntigravitySecrets(text, [opts.authConfig.apiKey]),
        });
        try {
            conn.start();
            const init = await conn.request<AcpInitializeResult>(
                'initialize',
                {
                    protocolVersion: 2,
                    clientInfo: { name: 'xratu-desktop', title: 'Xratu', version: XRATU_APP_VERSION },
                    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                },
                { timeoutMs: INITIALIZE_TIMEOUT_MS, signal: opts.signal },
            );
            if (!init.agentCapabilities?.auth?.logout) {
                throw new Error('This Antigravity version does not support ACP sign-out. Update Antigravity first.');
            }
            try {
                await conn.request('logout', {}, { timeoutMs: 30_000, signal: opts.signal });
            } catch (err) {
                if (err instanceof AcpRpcError && err.code === -32601) {
                    await conn.request('auth/logout', {}, { timeoutMs: 30_000, signal: opts.signal });
                } else {
                    throw err;
                }
            }
            return this.markSignedOut(opts.authConfig.method);
        } finally {
            await conn.dispose().catch(() => undefined);
        }
    }

    private async failFlow(flow: ActiveAuthFlow, message: string): Promise<void> {
        if (this.activeFlow !== flow || this.authEpoch !== flow.epoch) return;
        this.activeFlow = null;
        this.authEpoch++;
        flow.abort.abort();
        if (flow.loginChild?.pid) await killTree(flow.loginChild.pid).catch(() => undefined);
        if (flow.acpConn) await flow.acpConn.dispose().catch(() => undefined);
        this.publish({
            phase: 'error',
            method: flow.method,
            error: message.slice(0, 500),
        });
    }
}
