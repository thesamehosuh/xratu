import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isTransientFsLockError, readFileUtf8WithRetry, renameWithRetry } from './fs-retry';
import {
    costForUsage, resolvePrice,
    type GatewayRate, type ModelPrice, type PriceOverride,
} from '../../packages/engine/src/pricing';
import {
    baseUrlHost, isIranianProvider, providerIdForUrl, usageProviderIdentity,
} from '../../packages/engine/src/providerIdentity';
import type { DesktopUsageState } from '../shared/workflow-contracts';

interface LedgerCell {
    model: string;
    host: string;
    input: number;
    output: number;
    cached: number;
    USD: number;
    IRT: number;
}

interface LedgerDay {
    day: string;
    cells: LedgerCell[];
}

interface StoredUsageLedger {
    version: 1;
    days: LedgerDay[];
    overrides: Record<string, PriceOverride>;
    gatewayRates: Record<string, GatewayRate>;
    fallbackTomanPerUsd: number | null;
}

const MAX_DAYS = 120;

function localDayKey(now = new Date()): string {
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function emptyLedger(): StoredUsageLedger {
    return {
        version: 1,
        days: [],
        overrides: {},
        gatewayRates: {},
        fallbackTomanPerUsd: null,
    };
}

export interface UsageRecordInput {
    model: string;
    endpoint: string;
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    cacheWriteTokens?: number;
    costUsd?: number;
    timestamp?: number;
}

export class UsageLedger {
    private readonly filePath: string;
    private state: StoredUsageLedger | null = null;
    private queue: Promise<unknown> = Promise.resolve();

    constructor(
        dataDir: string,
        private readonly resolveProviderPrice?: (endpointOrHost: string, model: string) => ModelPrice | null,
    ) {
        this.filePath = path.join(dataDir, 'usage-ledger.json');
    }

    private async load(): Promise<StoredUsageLedger> {
        if (this.state) return this.state;
        try {
            const raw = JSON.parse(await readFileUtf8WithRetry(this.filePath)) as Partial<StoredUsageLedger>;
            if (raw && raw.version === 1 && Array.isArray(raw.days)) {
                this.state = {
                    version: 1,
                    days: raw.days.slice(-MAX_DAYS),
                    overrides: raw.overrides && typeof raw.overrides === 'object' ? raw.overrides : {},
                    gatewayRates: raw.gatewayRates && typeof raw.gatewayRates === 'object' ? raw.gatewayRates : {},
                    fallbackTomanPerUsd: typeof raw.fallbackTomanPerUsd === 'number' && Number.isFinite(raw.fallbackTomanPerUsd) && raw.fallbackTomanPerUsd > 0
                        ? raw.fallbackTomanPerUsd
                        : null,
                };
                return this.state;
            }
        } catch (error) {
            if (isTransientFsLockError(error)) throw error;
            // Missing or unreadable ledger starts fresh.
        }
        this.state = emptyLedger();
        return this.state;
    }

    private async persist(ledger: StoredUsageLedger): Promise<void> {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
        try {
            await writeFile(tmp, JSON.stringify(ledger, null, 2), 'utf8');
            await renameWithRetry(tmp, this.filePath);
        } finally {
            await rm(tmp, { force: true }).catch(() => undefined);
        }
    }

    private enqueue<T>(fn: () => Promise<T>): Promise<T> {
        const next = this.queue.then(fn);
        this.queue = next.catch(() => undefined);
        return next;
    }

    record(input: UsageRecordInput): Promise<void> {
        return this.enqueue(async () => {
            const inputTokens = Math.max(0, Math.floor(input.inputTokens || 0));
            const outputTokens = Math.max(0, Math.floor(input.outputTokens || 0));
            const cachedTokens = Math.max(0, Math.floor(input.cachedTokens || 0));
            const cacheWriteTokens = Math.max(0, Math.floor(input.cacheWriteTokens || 0));
            const reportedCostUsd = typeof input.costUsd === 'number' && Number.isFinite(input.costUsd) && input.costUsd >= 0
                ? input.costUsd
                : undefined;
            if (inputTokens === 0 && outputTokens === 0 && reportedCostUsd === undefined) return;

            const ledger = await this.load();
            const model = input.model.trim() || 'unknown';
            const host = baseUrlHost(input.endpoint) ?? 'local';
            const providerId = providerIdForUrl(input.endpoint);
            const iranian = isIranianProvider(providerId);
            const gatewayRate = ledger.gatewayRates[host] ?? null;

            // Codex subscription usage has no provider quote. Use the verified
            // standard API table instead of cross-provider models.dev inference.
            const providerPrice = /^(?:cli:\/\/)?codex$/i.test(input.endpoint)
                ? null : this.resolveProviderPrice?.(input.endpoint, model) ?? null;
            const resolved = resolvePrice(model, ledger.overrides, {
                host,
                iranian,
                gatewayRate,
                fallbackRate: ledger.fallbackTomanPerUsd,
                providerPrice,
            });
            const cost = resolved
                ? costForUsage(resolved.price, {
                    promptTokens: inputTokens,
                    completionTokens: outputTokens,
                    cachedTokens,
                    cacheWriteTokens,
                })
                : null;

            const dayKey = localDayKey(input.timestamp ? new Date(input.timestamp) : new Date());
            let day = ledger.days.find((d) => d.day === dayKey);
            if (!day) {
                day = { day: dayKey, cells: [] };
                ledger.days.push(day);
                ledger.days.sort((a, b) => a.day.localeCompare(b.day));
                if (ledger.days.length > MAX_DAYS) {
                    ledger.days = ledger.days.slice(-MAX_DAYS);
                }
            }
            let cell = day.cells.find((c) => c.model === model && c.host === host);
            if (!cell) {
                cell = { model, host, input: 0, output: 0, cached: 0, USD: 0, IRT: 0 };
                day.cells.push(cell);
            }
            cell.input += inputTokens;
            cell.output += outputTokens;
            cell.cached += Math.min(cachedTokens, inputTokens);
            if (reportedCostUsd !== undefined) {
                cell.USD += reportedCostUsd;
            } else if (cost) {
                if (cost.currency === 'IRT') cell.IRT += cost.amount;
                else cell.USD += cost.amount;
            }
            await this.persist(ledger);
        });
    }

    saveModelPricing(
        model: string,
        input: number,
        output: number,
        cachedInput: number | null,
        currency: 'USD' | 'IRT',
    ): Promise<DesktopUsageState> {
        return this.enqueue(async () => {
            const ledger = await this.load();
            ledger.overrides[model.trim()] = {
                input,
                output,
                ...(cachedInput != null ? { cachedInput } : {}),
                currency,
            };
            await this.persist(ledger);
            return this.buildView(ledger);
        });
    }

    removeModelPricing(model: string): Promise<DesktopUsageState> {
        return this.enqueue(async () => {
            const ledger = await this.load();
            const needle = model.trim().toLowerCase();
            for (const key of Object.keys(ledger.overrides)) {
                if (key.trim().toLowerCase() === needle) delete ledger.overrides[key];
            }
            await this.persist(ledger);
            return this.buildView(ledger);
        });
    }

    saveGatewayRate(opts: {
        host?: string;
        tomanPerUsd?: number | null;
        markupPercent?: number;
        removeHost?: boolean;
        fallbackTomanPerUsd?: number | null;
    }): Promise<DesktopUsageState> {
        return this.enqueue(async () => {
            const ledger = await this.load();
            if (opts.fallbackTomanPerUsd !== undefined) {
                ledger.fallbackTomanPerUsd = opts.fallbackTomanPerUsd && opts.fallbackTomanPerUsd > 0
                    ? opts.fallbackTomanPerUsd
                    : null;
            }
            if (opts.host?.trim()) {
                const hostKey = (baseUrlHost(opts.host) ?? opts.host.trim()).toLowerCase();
                if (opts.removeHost || !opts.tomanPerUsd || opts.tomanPerUsd <= 0) {
                    delete ledger.gatewayRates[hostKey];
                } else {
                    ledger.gatewayRates[hostKey] = {
                        tomanPerUsd: opts.tomanPerUsd,
                        ...(opts.markupPercent && opts.markupPercent > 0 ? { markupPercent: opts.markupPercent } : {}),
                    };
                }
            }
            await this.persist(ledger);
            return this.buildView(ledger);
        });
    }

    clearHistory(): Promise<DesktopUsageState> {
        return this.enqueue(async () => {
            const ledger = await this.load();
            ledger.days = [];
            await this.persist(ledger);
            return this.buildView(ledger);
        });
    }

    getState(): Promise<DesktopUsageState> {
        return this.enqueue(async () => this.buildView(await this.load()));
    }

    private buildView(ledger: StoredUsageLedger): DesktopUsageState {
        const allTime = { input: 0, output: 0, cached: 0, USD: 0, IRT: 0 };
        const providerMap = new Map<string, DesktopUsageState['providers'][number]>();
        const modelHostTotals = new Map<string, {
            id: string; host: string; input: number; output: number; cached: number; USD: number; IRT: number;
        }>();

        for (const day of ledger.days) {
            for (const cell of day.cells) {
                allTime.input += cell.input;
                allTime.output += cell.output;
                allTime.cached += cell.cached;
                allTime.USD += cell.USD;
                allTime.IRT += cell.IRT;

                let prov = providerMap.get(cell.host);
                if (!prov) {
                    const identity = usageProviderIdentity(cell.host);
                    prov = {
                        host: cell.host,
                        label: identity.label,
                        iranian: isIranianProvider(identity.id),
                        input: 0,
                        output: 0,
                        cached: 0,
                        USD: 0,
                        IRT: 0,
                    };
                    providerMap.set(cell.host, prov);
                }
                prov.input += cell.input;
                prov.output += cell.output;
                prov.cached += cell.cached;
                prov.USD += cell.USD;
                prov.IRT += cell.IRT;

                const mhKey = `${cell.model}\0${cell.host}`;
                let mh = modelHostTotals.get(mhKey);
                if (!mh) {
                    mh = { id: cell.model, host: cell.host, input: 0, output: 0, cached: 0, USD: 0, IRT: 0 };
                    modelHostTotals.set(mhKey, mh);
                }
                mh.input += cell.input;
                mh.output += cell.output;
                mh.cached += cell.cached;
                mh.USD += cell.USD;
                mh.IRT += cell.IRT;
            }
        }

        // Also surface explicitly overridden models even before usage is recorded.
        for (const modelId of Object.keys(ledger.overrides)) {
            const exists = [...modelHostTotals.values()].some((e) => e.id.toLowerCase() === modelId.toLowerCase());
            if (!exists) {
                modelHostTotals.set(`${modelId}\0`, { id: modelId, host: '', input: 0, output: 0, cached: 0, USD: 0, IRT: 0 });
            }
        }

        const rates: DesktopUsageState['rates'] = [...modelHostTotals.values()].map((entry) => {
            const pid = entry.host ? providerIdForUrl(entry.host) : 'custom';
            const iranian = isIranianProvider(pid);
            const providerPrice = entry.host && usageProviderIdentity(entry.host).id !== 'codex'
                ? (this.resolveProviderPrice?.(entry.host, entry.id) ?? null) : null;
            const resolved = resolvePrice(entry.id, ledger.overrides, {
                host: entry.host || null,
                iranian,
                gatewayRate: entry.host ? (ledger.gatewayRates[entry.host] ?? null) : null,
                fallbackRate: ledger.fallbackTomanPerUsd,
                providerPrice,
            });
            const source: DesktopUsageState['rates'][number]['source'] = !resolved
                ? 'unknown'
                : resolved.source === 'override'
                    ? 'override'
                    : resolved.source === 'provider'
                        ? 'provider'
                        : resolved.source === 'gateway'
                            ? 'gateway'
                            : 'builtin';
            return {
                ...entry,
                source,
                currency: resolved?.price.currency ?? (iranian ? 'IRT' : 'USD'),
                inputRate: resolved?.price.input ?? 0,
                outputRate: resolved?.price.output ?? 0,
                cachedRate: resolved?.price.cachedInput ?? null,
            };
        }).sort((a, b) => (b.input + b.output) - (a.input + a.output) || a.id.localeCompare(b.id));

        return {
            providers: [...providerMap.values()].sort((a, b) => (b.input + b.output) - (a.input + a.output)),
            rates,
            history: ledger.days.map((d) => ({ day: d.day, cells: d.cells.map((c) => ({ ...c })) })),
            allTime,
            gatewayRates: Object.entries(ledger.gatewayRates)
                .map(([host, rate]) => ({ host, tomanPerUsd: rate.tomanPerUsd, ...(rate.markupPercent ? { markupPercent: rate.markupPercent } : {}) }))
                .sort((a, b) => a.host.localeCompare(b.host)),
            fallbackTomanPerUsd: ledger.fallbackTomanPerUsd,
        };
    }
}
