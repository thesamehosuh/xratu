import { OAuthCancelledError, OAuthFlowError, OAuthReauthRequiredError } from './types';

const CODE_KEYS: Record<string, string> = {
    access_denied: 'oauthAccessDenied',
    missing_entitlement: 'oauthMissingEntitlement',
    state_mismatch: 'oauthStateMismatch',
    ports_busy: 'oauthPortsBusy',
    no_ports: 'oauthPortsBusy',
    timeout: 'oauthTimeout',
    cancelled: 'oauthCancelled',
    device_unavailable: 'oauthDeviceUnavailable',
    expired_token: 'oauthDeviceExpired',
    invalid_grant: 'oauthDeviceExpired',
    reauth_required: 'oauthReauthRequired',
    not_implemented: 'oauthUnavailable',
    bad_response: 'oauthBadResponse',
    invalid_id_token: 'oauthBadResponse',
    invalid_registration: 'oauthBadResponse',
    invalid_client: 'oauthBadResponse',
    account_mismatch: 'oauthBadResponse',
    plan_permission_missing: 'oauthPlanPermissionMissing',
};

export const OAUTH_GENERIC_ERROR_KEY = 'oauthFailed';

export function oauthErrorValueKey(error: unknown): string {
    if (error instanceof Error && error.name === 'TimeoutError') return 'oauthTimeout';
    if (error instanceof OAuthCancelledError) return 'oauthCancelled';
    if (error instanceof OAuthReauthRequiredError) return CODE_KEYS.reauth_required;
    if (error instanceof OAuthFlowError) return CODE_KEYS[error.code] ?? OAUTH_GENERIC_ERROR_KEY;
    return OAUTH_GENERIC_ERROR_KEY;
}

export function oauthErrorDetail(error: unknown): string | undefined {
    if (error instanceof OAuthCancelledError) return undefined;
    const parts: string[] = [];
    if (error instanceof OAuthFlowError) {
        if (error.code) parts.push(error.code);
        if (error.message && error.message !== error.code) parts.push(error.message);
    } else if (error instanceof Error) {
        const cause = (error as Error & { cause?: unknown }).cause;
        const causeMsg = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
        if (error.message) parts.push(error.message);
        if (causeMsg && causeMsg !== error.message) parts.push(causeMsg);
    } else if (typeof error === 'string' && error.trim()) {
        parts.push(error.trim());
    }
    const joined = parts.join(': ').replace(/\s+/g, ' ').trim();
    if (!joined) return undefined;
    // Never leak bearer tokens or long JWTs into UI diagnostics.
    const safe = joined.replace(/\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted-jwt]');
    return safe.slice(0, 280);
}

export function oauthErrorKeys(): string[] {
    return [...new Set([...Object.values(CODE_KEYS), OAUTH_GENERIC_ERROR_KEY, 'oauthCancelled', 'oauthReauthRequired'])];
}
