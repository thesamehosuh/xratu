import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Locale } from '../../desktop/shared/contracts';
import type { CliEngineId, CliEngineStatusView } from '../../desktop/shared/orchestration-contracts';
import type { DesktopUsageState } from '../../desktop/shared/workflow-contracts';
import { strings } from '../../desktop/shared/strings';
import { UsagePage } from './components/UsagePage';

export function DesktopUsageSettings({
    language,
    onSavedToast,
}: {
    language: Locale;
    onSavedToast?: (message?: string) => void;
}) {
    const labels = strings[language];
    const [usage, setUsage] = useState<DesktopUsageState | null>(null);
    const [cliEngines, setCliEngines] = useState<CliEngineStatusView[]>([]);
    const [refreshingQuota, setRefreshingQuota] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    useEffect(() => {
        if (!notice) return;
        onSavedToast?.(notice);
        setNotice(null);
    }, [notice, onSavedToast]);

    const refresh = useCallback(async () => {
        setError(null);
        try {
            const [reply, cliReply] = await Promise.all([
                window.workspace.getUsageState(),
                window.workspace.detectCliEngines().catch(() => undefined),
            ]);
            if (reply.status === 'usageState') setUsage(reply.state);
            else if (reply.status === 'error') setError(reply.detail ?? labels[reply.code]);
            if (cliReply?.status === 'cliEngines') setCliEngines(cliReply.engines);
        } catch {
            setError(labels.serviceUnavailable);
        }
    }, [labels]);

    const refreshCliLimits = useCallback(async () => {
        setRefreshingQuota(true);
        try {
            const reply = await window.workspace.refreshCliQuota();
            if (reply.status === 'cliEngines') setCliEngines(reply.engines);
        } finally {
            setRefreshingQuota(false);
        }
    }, []);

    const consumeCliResetCredit = useCallback(async (engineId: CliEngineId) => {
        try {
            const reply = await window.workspace.consumeCliResetCredit(engineId);
            if (reply.status === 'cliResetCredit') {
                setCliEngines(reply.engines);
                return { outcome: reply.outcome };
            }
            if (reply.status === 'error') {
                return { error: reply.detail ?? labels[reply.code] };
            }
            return { error: labels.serviceUnavailable };
        } catch {
            return { error: labels.serviceUnavailable };
        }
    }, [labels]);

    useEffect(() => {
        return window.workspace.onServiceEvent((ev) => {
            if (ev.type === 'cliQuotaUpdated') {
                setCliEngines((prev) => prev.map((e) => (e.id === ev.engineId ? { ...e, quota: ev.quota } : e)));
            }
        });
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const mappedState = useMemo(() => {
        if (!usage) return null;
        return {
            providers: usage.providers,
            rates: usage.rates.map((r) => ({
                id: r.id,
                host: r.host,
                input: r.inputRate,
                output: r.outputRate,
                cachedInput: r.cachedRate,
                currency: r.currency,
                source: r.source,
                USD: r.USD,
                IRT: r.IRT,
            })),
            history: usage.history,
            allTime: usage.allTime,
        };
    }, [usage]);

    const handleSaveModel = useCallback(async (
        id: string,
        input: number,
        output: number,
        cachedInput: number | null,
        currency: 'USD' | 'IRT',
    ) => {
        setBusy(true);
        setError(null);
        setNotice(null);
        try {
            const reply = await window.workspace.saveModelPricing({ model: id, input, output, cachedInput, currency });
            if (reply.status === 'usageState') {
                setUsage(reply.state);
                setNotice(labels.usageSavedNotice);
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } finally {
            setBusy(false);
        }
    }, [labels]);

    const handleRemoveModel = useCallback(async (id: string) => {
        setBusy(true);
        setError(null);
        setNotice(null);
        try {
            const reply = await window.workspace.removeModelPricing(id);
            if (reply.status === 'usageState') {
                setUsage(reply.state);
                setNotice(labels.usageSavedNotice);
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } finally {
            setBusy(false);
        }
    }, [labels]);

    return (
        <div className="desktop-usage-wrap xratu-usage-modal-body" aria-busy={busy}>
            {error && <div className="settings-status error" role="alert">{error}</div>}
            <UsagePage
                embedded
                state={mappedState}
                cliLimits={{
                    engines: cliEngines,
                    language,
                    refreshing: refreshingQuota,
                    onRefresh: () => void refreshCliLimits(),
                    onConsumeResetCredit: consumeCliResetCredit,
                }}
                onBack={() => undefined}
                onRefresh={() => void refresh()}
                onSaveModel={(id, input, output, cachedInput, currency) => {
                    void handleSaveModel(id, input, output, cachedInput, currency);
                }}
                onRemoveModel={(id) => {
                    void handleRemoveModel(id);
                }}
            />
        </div>
    );
}
