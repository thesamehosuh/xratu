/**
 * Pure deterministic schedule math for Desktop Scheduled Tasks / Routines.
 *
 * Supports:
 *  - `interval`: run every `everyMs` milliseconds (min 60_000ms)
 *  - `fixed_time`: run daily (or on selected `weekdays` 0=Sun..6=Sat) at local `HH:MM`
 *  - `once`: run once at an ISO timestamp `runAt`
 */

export type RoutineSchedule =
    | { type: 'interval'; everyMs: number }
    | { type: 'fixed_time'; timeOfDay: string; weekdays?: number[] }
    | { type: 'once'; runAt: string };

export const MIN_INTERVAL_MS = 60_000;
export const MAX_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;

export function parseTimeOfDay(value: string): { hours: number; minutes: number } | null {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
    if (!match) return null;
    return { hours: Number(match[1]), minutes: Number(match[2]) };
}

/**
 * Compute the next epoch timestamp (ms) strictly after `nowMs`, or `null` if
 * the schedule is invalid or already exhausted (`once` in the past).
 */
export function computeNextRunAt(schedule: RoutineSchedule, nowMs: number, lastRunAt?: number): number | null {
    if (!Number.isFinite(nowMs)) return null;

    if (schedule.type === 'interval') {
        const every = Math.floor(schedule.everyMs);
        if (!Number.isFinite(every) || every < MIN_INTERVAL_MS || every > MAX_INTERVAL_MS) return null;
        const base = lastRunAt && Number.isFinite(lastRunAt) ? Math.max(lastRunAt, nowMs - every) : nowMs;
        const next = base + every;
        return next <= nowMs ? nowMs + every : next;
    }

    if (schedule.type === 'once') {
        const target = Date.parse(schedule.runAt);
        if (!Number.isFinite(target)) return null;
        if (lastRunAt && lastRunAt >= target) return null;
        return target > nowMs ? target : null;
    }

    if (schedule.type === 'fixed_time') {
        const parsed = parseTimeOfDay(schedule.timeOfDay);
        if (!parsed) return null;
        const allowed = schedule.weekdays?.length
            ? new Set(schedule.weekdays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))
            : null;
        if (allowed && allowed.size === 0) return null;

        const base = new Date(nowMs);
        for (let offsetDays = 0; offsetDays <= 8; offsetDays++) {
            const candidate = new Date(
                base.getFullYear(),
                base.getMonth(),
                base.getDate() + offsetDays,
                parsed.hours,
                parsed.minutes,
                0,
                0,
            );
            if (candidate.getTime() <= nowMs) continue;
            if (allowed && !allowed.has(candidate.getDay())) continue;
            return candidate.getTime();
        }
        return null;
    }

    return null;
}
