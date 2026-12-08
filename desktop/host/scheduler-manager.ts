/**
 * Durable Scheduled Tasks / Routines manager.
 *
 * Persists user routines under `<appData>/routines.json`, computes next run
 * timestamps deterministically via `packages/engine/src/scheduler.ts`, fires
 * due routines on a lightweight 15-second tick, supports manual `Run now`,
 * pause/resume, and emits `routinesChanged` push events.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { computeNextRunAt } from '../../packages/engine/src/scheduler';
import type { ServiceEventPayload } from '../shared/thread-contracts';
import type { DesktopRoutineView, SaveRoutineInput } from '../shared/workflow-contracts';

interface StoredRoutines {
    version: 1;
    routines: DesktopRoutineView[];
}

export type RoutineRunner = (routine: DesktopRoutineView) => Promise<{ sessionId?: string | null; error?: string }>;
export type ProjectNameResolver = (projectId: string) => Promise<string>;

export class SchedulerManager {
    private readonly filePath: string;
    private routines: DesktopRoutineView[] | null = null;
    private timer?: ReturnType<typeof setInterval>;
    private readonly running = new Set<string>();

    constructor(
        dataDir: string,
        private readonly emit: (event: ServiceEventPayload) => void,
        private readonly runRoutine: RoutineRunner,
        private readonly projectNameFor: ProjectNameResolver,
    ) {
        this.filePath = path.join(dataDir, 'routines.json');
    }

    start(): void {
        if (this.timer) return;
        this.timer = setInterval(() => {
            void this.tick().catch(() => undefined);
        }, 15_000);
        this.timer.unref?.();
    }

    shutdown(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    private async load(): Promise<DesktopRoutineView[]> {
        if (this.routines) return this.routines;
        try {
            const raw = JSON.parse(await readFile(this.filePath, 'utf8')) as Partial<StoredRoutines>;
            if (raw && raw.version === 1 && Array.isArray(raw.routines)) {
                this.routines = raw.routines;
                return this.routines;
            }
        } catch {
            // Fresh store.
        }
        this.routines = [];
        return this.routines;
    }

    private async persist(): Promise<void> {
        const list = await this.load();
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
        await writeFile(tmp, JSON.stringify({ version: 1, routines: list }, null, 2), 'utf8');
        await rename(tmp, this.filePath);
    }

    private broadcast(): void {
        if (!this.routines) return;
        this.emit({ type: 'routinesChanged', routines: this.routines.map((r) => ({ ...r })) });
    }

    async list(): Promise<DesktopRoutineView[]> {
        const list = await this.load();
        return list.map((r) => ({ ...r }));
    }

    async save(input: SaveRoutineInput): Promise<DesktopRoutineView[]> {
        const list = await this.load();
        const now = Date.now();
        const projectName = await this.projectNameFor(input.projectId);
        const existing = input.id ? list.find((r) => r.id === input.id) : undefined;
        const enabled = input.enabled ?? existing?.enabled ?? true;
        const nextRunAt = enabled ? computeNextRunAt(input.schedule, now, existing?.lastRunAt ?? undefined) : null;

        if (existing) {
            existing.title = input.title;
            existing.projectId = input.projectId;
            existing.projectName = projectName;
            existing.prompt = input.prompt;
            existing.mode = input.mode ?? existing.mode;
            existing.schedule = input.schedule;
            existing.enabled = enabled;
            existing.updatedAt = now;
            existing.nextRunAt = nextRunAt;
        } else {
            list.unshift({
                id: randomUUID(),
                title: input.title,
                projectId: input.projectId,
                projectName,
                prompt: input.prompt,
                mode: input.mode ?? 'ask',
                schedule: input.schedule,
                enabled,
                createdAt: now,
                updatedAt: now,
                nextRunAt,
                lastRunAt: null,
                lastStatus: 'idle',
                lastSessionId: null,
            });
        }
        await this.persist();
        this.broadcast();
        return list.map((r) => ({ ...r }));
    }

    async delete(id: string): Promise<DesktopRoutineView[]> {
        const list = await this.load();
        const idx = list.findIndex((r) => r.id === id);
        if (idx >= 0) list.splice(idx, 1);
        await this.persist();
        this.broadcast();
        return list.map((r) => ({ ...r }));
    }

    async toggle(id: string, enabled: boolean): Promise<DesktopRoutineView[]> {
        const list = await this.load();
        const item = list.find((r) => r.id === id);
        if (item) {
            item.enabled = enabled;
            item.updatedAt = Date.now();
            item.nextRunAt = enabled ? computeNextRunAt(item.schedule, Date.now(), item.lastRunAt ?? undefined) : null;
            await this.persist();
            this.broadcast();
        }
        return list.map((r) => ({ ...r }));
    }

    async runNow(id: string): Promise<DesktopRoutineView[]> {
        const list = await this.load();
        const item = list.find((r) => r.id === id);
        if (item && !this.running.has(id)) {
            await this.executeRoutine(item);
        }
        return list.map((r) => ({ ...r }));
    }

    async tick(nowMs = Date.now()): Promise<void> {
        const list = await this.load();
        for (const item of list) {
            if (!item.enabled || this.running.has(item.id)) continue;
            if (item.nextRunAt !== null && item.nextRunAt <= nowMs) {
                void this.executeRoutine(item);
            }
        }
    }

    private async executeRoutine(item: DesktopRoutineView): Promise<void> {
        this.running.add(item.id);
        const startedAt = Date.now();
        item.lastRunAt = startedAt;
        item.lastStatus = 'running';
        delete item.lastError;
        item.nextRunAt = item.enabled ? computeNextRunAt(item.schedule, startedAt, startedAt) : null;
        if (item.schedule.type === 'once') {
            item.enabled = false;
            item.nextRunAt = null;
        }
        await this.persist();
        this.broadcast();
        try {
            const res = await this.runRoutine(item);
            item.lastSessionId = res.sessionId ?? item.lastSessionId ?? null;
            if (res.error) {
                item.lastStatus = 'failed';
                item.lastError = res.error.slice(0, 400);
            } else {
                item.lastStatus = 'completed';
            }
        } catch (err) {
            item.lastStatus = 'failed';
            item.lastError = (err instanceof Error ? err.message : String(err)).slice(0, 400);
        } finally {
            this.running.delete(item.id);
            item.updatedAt = Date.now();
            await this.persist();
            this.broadcast();
        }
    }
}
