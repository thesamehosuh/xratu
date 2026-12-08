/**
 * Reusable CLI subscription rate-limit bars (5h session, 7d weekly, monthly)
 * with T3 Code-style even-spending pace tick line, pace indicator icon, and
 * exact reset countdown + local clock time.
 * Shared by Usage -> Limits tab and Composer context-meter hover card.
 */

import { useEffect, useState } from 'react';
import { Gauge, TrendingDown, TrendingUp } from 'lucide-react';
import type { Locale } from '../../../desktop/shared/contracts';
import type { CliQuotaSnapshot, CliQuotaWindow } from '../../../desktop/shared/orchestration-contracts';
import { strings } from '../../../desktop/shared/strings';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export type LimitPace = 'ahead' | 'on' | 'under';

/** Exact human-readable countdown like "3h 57m", "4d 11h 42m", or "42m". */
export function formatExactDuration(ms: number, language: Locale): string {
    const remaining = Math.max(0, ms);
    const totalMins = Math.ceil(remaining / MINUTE_MS);
    const days = Math.floor(totalMins / (60 * 24));
    const hours = Math.floor((totalMins % (60 * 24)) / 60);
    const mins = totalMins % 60;
    const isSubHour = remaining < HOUR_MS;

    if (language === 'fa') {
        const parts: string[] = [];
        if (days > 0) parts.push(`${days} روز`);
        if (hours > 0) parts.push(`${hours} ساعت`);
        if (mins > 0 || parts.length === 0 || isSubHour) parts.push(`${Math.max(1, mins)} دقیقه`);
        return parts.join(' و ');
    }

    const parts: string[] = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0) parts.push(`${hours}h`);
    if (mins > 0 || parts.length === 0 || isSubHour) parts.push(`${Math.max(1, mins)}m`);
    return parts.join(' ');
}

/** Format exact local reset clock time (e.g. "05:05" or "Sun 12:50"). */
export function formatResetClock(resetsAt: string, language: Locale, nowMs = Date.now()): string | null {
    const targetMs = Date.parse(resetsAt);
    if (!Number.isFinite(targetMs)) return null;
    const target = new Date(targetMs);
    const now = new Date(nowMs);
    const sameDay = target.getFullYear() === now.getFullYear()
        && target.getMonth() === now.getMonth()
        && target.getDate() === now.getDate();
    const localeTag = language === 'fa' ? 'fa-IR' : 'en-US';
    try {
        if (sameDay) {
            return new Intl.DateTimeFormat(localeTag, { hour: '2-digit', minute: '2-digit', hour12: false }).format(target);
        }
        return new Intl.DateTimeFormat(localeTag, {
            weekday: 'short',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
        }).format(target);
    } catch {
        return null;
    }
}

export function formatResetDetail(
    resetsAt: string | undefined,
    language: Locale,
    nowMs = Date.now(),
    includeClock = true,
): string | null {
    if (!resetsAt) return null;
    const targetMs = Date.parse(resetsAt);
    if (!Number.isFinite(targetMs)) return null;
    const ms = targetMs - nowMs;
    const labels = strings[language];
    if (ms <= MINUTE_MS) return labels.quotaResetsSoon;
    const duration = formatExactDuration(ms, language);
    const base = labels.quotaResetsIn.replace('{time}', duration);
    if (!includeClock) return base;
    const clock = formatResetClock(resetsAt, language, nowMs);
    return clock ? `${base} · ${clock}` : base;
}

function defaultWindowMins(kind: CliQuotaWindow['kind']): number | null {
    if (kind === 'session') return 5 * 60;
    if (kind === 'weekly') return 7 * 24 * 60;
    if (kind === 'monthly') return 30 * 24 * 60;
    return null;
}

/** Share of the window elapsed [0..1], or null if duration/reset unknown. */
export function elapsedWindowShare(win: CliQuotaWindow, nowMs = Date.now()): number | null {
    if (!win.resetsAt) return null;
    const resetsMs = Date.parse(win.resetsAt);
    if (!Number.isFinite(resetsMs)) return null;
    const mins = win.windowDurationMins && win.windowDurationMins > 0
        ? win.windowDurationMins
        : defaultWindowMins(win.kind);
    if (!mins || mins <= 0) return null;
    const lengthMs = mins * MINUTE_MS;
    return Math.max(0, Math.min(1, (lengthMs - (resetsMs - nowMs)) / lengthMs));
}

/** Where the vertical even-spending pace line sits on a remaining-quota bar [0..100]. */
export function paceRemainingPercent(win: CliQuotaWindow, nowMs = Date.now()): number | null {
    const elapsed = elapsedWindowShare(win, nowMs);
    return elapsed === null ? null : Math.round((1 - elapsed) * 100);
}

/** Compare spent share against elapsed share with a ±5% deadband (matches T3 Code). */
export function computeLimitPace(win: CliQuotaWindow, nowMs = Date.now()): LimitPace | null {
    const elapsed = elapsedWindowShare(win, nowMs);
    if (elapsed === null) return null;
    const gap = win.usedPercent - elapsed * 100;
    if (gap > 5) return 'ahead';
    if (gap < -5) return 'under';
    return 'on';
}

function windowTone(usedPercent: number): 'ok' | 'warn' | 'danger' {
    if (usedPercent >= 90) return 'danger';
    if (usedPercent >= 70) return 'warn';
    return 'ok';
}

export function CliQuotaBars({
    quota,
    language,
    compact = false,
}: {
    quota: CliQuotaSnapshot;
    language: Locale;
    compact?: boolean;
}) {
    const labels = strings[language];
    const [nowMs, setNowMs] = useState(() => Date.now());
    useEffect(() => {
        const hasReset = quota.windows.some((w) => Boolean(w.resetsAt));
        if (!hasReset) return;
        const timer = setInterval(() => setNowMs(Date.now()), 30_000);
        return () => clearInterval(timer);
    }, [quota.windows]);

    if (!quota.windows.length) return null;
    return (
        <div className={`xratu-quota-list${compact ? ' is-compact' : ''}`}>
            {quota.windows.map((win: CliQuotaWindow) => {
                const usedPct = Math.max(0, Math.min(100, Math.round(win.usedPercent)));
                const remainingPct = Math.max(0, 100 - usedPct);
                const timeLeftPct = paceRemainingPercent(win, nowMs);
                const pace = computeLimitPace(win, nowMs);
                const resetLabel = formatResetDetail(win.resetsAt, language, nowMs, !compact);
                const tone = windowTone(usedPct);

                const paceLabel = pace === 'ahead'
                    ? labels.quotaPaceAhead
                    : pace === 'under'
                        ? labels.quotaPaceUnder
                        : pace === 'on'
                            ? labels.quotaPaceOn
                            : undefined;

                const tooltipLines = [
                    timeLeftPct !== null
                        ? `${labels.quotaRemainingLeft.replace('{percent}', String(remainingPct))} · ${labels.quotaWindowLeft.replace('{percent}', String(timeLeftPct))}`
                        : labels.quotaRemainingLeft.replace('{percent}', String(remainingPct)),
                    ...(timeLeftPct !== null ? [labels.quotaPaceHint] : []),
                    ...(resetLabel ? [resetLabel] : []),
                ].join('\n');

                // Cut a crisp 6px transparent gap around the vertical even-pace tick
                // so the tick reads clearly over both the filled bar and empty track.
                const paceAt = timeLeftPct !== null ? `clamp(3px, ${timeLeftPct}%, calc(100% - 3px))` : null;
                const gapClip = paceAt
                    ? `polygon(-1px -1px, calc(${paceAt} - 3px) -1px, calc(${paceAt} - 3px) calc(100% + 1px), calc(${paceAt} + 3px) calc(100% + 1px), calc(${paceAt} + 3px) -1px, calc(100% + 1px) -1px, calc(100% + 1px) calc(100% + 1px), -1px calc(100% + 1px))`
                    : undefined;

                return (
                    <div key={win.id} className={`xratu-quota-row tone-${tone}`}>
                        <div className="xratu-quota-meta">
                            <span className="xratu-quota-label-wrap">
                                <span className="xratu-quota-label" dir="auto">{win.label}</span>
                                <strong className="xratu-quota-pct" dir="auto">
                                    {labels.quotaRemainingLeft.replace('{percent}', String(remainingPct))}
                                </strong>
                            </span>
                            <span className="xratu-quota-stats">
                                {pace && !compact && (
                                    <span className={`xratu-quota-pace is-${pace}`} title={paceLabel} aria-label={paceLabel}>
                                        {pace === 'ahead' ? (
                                            <TrendingUp size={13} aria-hidden="true" />
                                        ) : pace === 'under' ? (
                                            <TrendingDown size={13} aria-hidden="true" />
                                        ) : (
                                            <Gauge size={13} aria-hidden="true" />
                                        )}
                                    </span>
                                )}
                                {resetLabel && (
                                    <span className="xratu-quota-reset" dir="auto">{resetLabel}</span>
                                )}
                            </span>
                        </div>
                        <div
                            className="xratu-quota-bar-wrap"
                            role="progressbar"
                            aria-valuenow={remainingPct}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label={`${win.label}: ${labels.quotaRemainingLeft.replace('{percent}', String(remainingPct))}`}
                            title={tooltipLines}
                            dir="ltr"
                        >
                            <div className="xratu-quota-track" style={gapClip ? { clipPath: gapClip } : undefined}>
                                {remainingPct > 0 && (
                                    <div className="xratu-quota-fill" style={{ width: `${remainingPct}%` }} />
                                )}
                            </div>
                            {paceAt && (
                                <span
                                    className="xratu-quota-pace-tick"
                                    style={{ left: paceAt }}
                                    aria-hidden="true"
                                />
                            )}
                        </div>
                    </div>
                );
            })}
        </div>
    );
}
