import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, watch } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { localRuntimeHealthUrl, discoverRuntimeState, resolveDefaultXratuDataDir } from '../../packages/sdk/src/index';

/** Start/reuse one profile's server. The child reports readiness over IPC, never over a retained pipe. */
export async function serveInBackground(args: string[], dataDir?: string): Promise<Record<string, unknown>> {
    const directory = path.resolve(dataDir ?? resolveDefaultXratuDataDir());
    async function existing(): Promise<Record<string, unknown> | undefined> {
        const state = await discoverRuntimeState(directory);
        if (!state) return undefined;
        try {
            const response = await fetch(localRuntimeHealthUrl(state.origin), { redirect: 'error', signal: AbortSignal.timeout(2000) });
            const health = await response.json() as { ok?: boolean; app?: string; pid?: number };
            if (response.ok && health.ok && health.app === 'xratu-desktop' && health.pid === state.pid) {
                return { ...state, ready: true, reused: true, dataDir: directory };
            }
        } catch { /* stale discovery is not readiness */ }
        return undefined;
    }
    const ready = await existing();
    if (ready) return ready;
    const logs = path.join(directory, 'logs');
    mkdirSync(logs, { recursive: true, mode: 0o700 });
    const logPath = path.join(logs, `serve-${randomUUID()}.log`);
    const log = openSync(logPath, 'ax', 0o600);
    const childArgs = args.filter(arg => arg !== '--background' && !arg.startsWith('--background='));
    const child = spawn(process.execPath, [process.argv[1], 'serve', ...childArgs], {
        detached: true, stdio: ['ignore', log, log, 'ipc'], windowsHide: true,
    });
    closeSync(log);
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error, value?: Record<string, unknown>) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            watcher.close();
            if (child.connected) child.disconnect();
            if (error) { child.kill(); reject(error); }
            else { child.unref(); resolve(value!); }
        };
        // A concurrent launcher may win the profile lock. Its discovery publication
        // is the success signal even if our own child exits first.
        const watcher = watch(directory, () => { void existing().then(value => { if (value) finish(undefined, value); }); });
        const timer = setTimeout(() => finish(new Error(`Xratu server did not become ready. See ${logPath}`)), 20_000);
        child.once('error', error => finish(error));
        child.on('message', value => {
            if (value && typeof value === 'object' && 'ready' in value && value.ready === true) {
                void existing().then(verified => {
                    if (verified) finish(undefined, { ...verified, reused: false, logPath });
                });
            }
        });
        void existing().then(value => { if (value) finish(undefined, value); });
    });
}
