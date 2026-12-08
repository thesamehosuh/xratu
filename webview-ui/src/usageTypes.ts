export interface UsageTotals {
    input: number;
    output: number;
    cached: number;
    USD: number;
    IRT: number;
}

export interface LedgerCell extends UsageTotals {
    model: string;
    host: string;
}

export interface LedgerDay {
    day: string;
    cells: LedgerCell[];
}

export interface ProviderUsageView extends UsageTotals {
    host: string;
    label: string;
    iranian: boolean;
}

export type ModelRateSource = 'override' | 'provider' | 'gateway' | 'builtin' | 'unknown';

export interface ModelRateView {
    id: string;
    host: string;
    input: number;
    output: number;
    cachedInput: number | null;
    currency: 'USD' | 'IRT';
    source: ModelRateSource;
    USD: number;
    IRT: number;
}

export interface ChatGptUsageView {
    totals: UsageTotals;
    models: Array<{ model: string; tokens: number }>;
    hasHistory: boolean;
}

export interface OAuthHostState {
    accounts?: Array<{
        providerId: string;
        credentialId: string;
        accountLabel?: string;
        accountId?: string;
        planEnabled?: boolean;
        active?: boolean;
    }>;
}
