import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { watch } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { localRuntimeHealthUrl, discoverRuntimeState } from '../../packages/sdk/src/index';
import type { ExternalApiConfig } from '../shared/api-contracts';
import { captureIdentity, captureIdentityAsync, processIdentityStatus, type ProcessIdentity } from '../../packages/engine/src/tooling/processIdentity';
import { killTree, snapshotTree } from '../../packages/engine/src/tooling/processTree';

const runtimeSchema = z.strictObject({
    command: z.string().refine(path.isAbsolute),
    args: z.array(z.string()),
    cwd: z.string().refine(path.isAbsolute).optional(),
});

function decodeSystemdEnvValue(raw: string): string {
    if (raw.startsWith("$'") && raw.endsWith("'") && raw.length >= 3) {
        const inner = raw.slice(2, -1);
        return inner.replace(/\\(?:([abefnrtv\\'"?])|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([0-7]{1,3}))/g,
            (_m, esc?: string, hex?: string, u4?: string, u8?: string, oct?: string) => {
                if (esc) {
                    const map: Record<string, string> = {
                        a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
                        '\\': '\\', "'": "'", '"': '"', '?': '?',
                    };
                    return map[esc] ?? esc;
                }
                const cp = parseInt(hex ?? u4 ?? u8 ?? oct!, oct ? 8 : 16);
                return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
            });
    }
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
        return raw.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
    }
    return raw;
}

/** Use Xratu's native keyring broker for a saved proxy vault; no secrets leave Xratu. */
export async function serveWithDesktopRuntime(dataDir: string, config: Partial<ExternalApiConfig>, json: boolean, defaultLocale?: string): Promise<boolean> {
    // A gateway started before graphical login may not inherit the user's display or D-Bus session.
    // Reuse the native API-only host so opening Desktop attaches to the same service.
    const env = { ...process.env };
    if (process.platform === 'linux' && ((!env.DISPLAY && !env.WAYLAND_DISPLAY) || !env.DBUS_SESSION_BUS_ADDRESS || !env.XDG_RUNTIME_DIR)) {
        try {
            const session = execFileSync('/usr/bin/systemctl', ['--user', 'show-environment'], { encoding: 'utf8', timeout: 2000 });
            for (const line of session.split('\n')) {
                const match = /^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_CURRENT_DESKTOP|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR)=(.+)$/.exec(line);
                if (match && !env[match[1]]) env[match[1]] = decodeSystemdEnvValue(match[2]);
            }
        } catch { /* No graphical user session. */ }
    }
    let runtime: z.infer<typeof runtimeSchema>;
    try { runtime = runtimeSchema.parse(JSON.parse(await readFile(path.join(__dirname, 'desktop-runtime.json'), 'utf8'))); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw new Error('Invalid Xratu desktop-runtime.json; reinstall the Xratu CLI.');
    }
    for (const key of Object.keys(env)) {
        if (key.toLowerCase() === 'electron_run_as_node') delete env[key];
    }
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const displayArgs = process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY
        ? ['--ozone-platform=headless', '--disable-gpu'] : [];
    const localeArgs = defaultLocale ? [`--locale=${defaultLocale}`] : [];
    const child = spawn(runtime.command, [...runtime.args, ...displayArgs, ...localeArgs, '--api-only', `--user-data-dir=${dataDir}`, `--api-config=${JSON.stringify(config)}`], {
        env, cwd: runtime.cwd, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true,
    });
    const exited = once(child, 'exit');
    let launcherIdentity: ProcessIdentity | null = null;
    captureIdentityAsync(child.pid, identity => { launcherIdentity = identity; });
    let nativeIdentity: ProcessIdentity | null = null;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let stoppingTree: ProcessIdentity[] = [];
    const stop = () => {
        if (!stoppingTree.length) stoppingTree = snapshotTree(child.pid).flatMap(pid => {
            const identity = captureIdentity(pid);
            return identity ? [identity] : [];
        });
        // AppImage's launcher can kill the service before Electron drains it.
        // Signal the verified native host directly, then bound fallback cleanup.
        if (nativeIdentity && processIdentityStatus(nativeIdentity) === 'same') {
            try { process.kill(nativeIdentity.pid, 'SIGTERM'); } catch { /* exited */ }
        } else child.kill('SIGTERM');
        stopTimer ??= setTimeout(() => {
            if (nativeIdentity && processIdentityStatus(nativeIdentity) === 'same') void killTree(nativeIdentity.pid);
            if (launcherIdentity && processIdentityStatus(launcherIdentity) === 'same') void killTree(launcherIdentity.pid);
        }, 6000);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    let watcher: ReturnType<typeof watch> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const state = await new Promise<Record<string, unknown>>((resolve, reject) => {
            const check = async () => {
                const found = await discoverRuntimeState(dataDir);
                if (!found) return;
                try {
                    const response = await fetch(localRuntimeHealthUrl(found.origin), { redirect: 'error', signal: AbortSignal.timeout(2000) });
                    const health = await response.json() as { ok?: boolean; app?: string; pid?: number; nativeHostPid?: number; capabilities?: { keyring?: boolean } };
                    if (response.ok && health.ok && health.app === 'xratu-desktop' && health.pid === found.pid && health.capabilities?.keyring) {
                        const hostPid = health.nativeHostPid;
                        if (!hostPid || !(hostPid === child.pid || snapshotTree(child.pid).includes(hostPid))) {
                            reject(new Error('Native service does not belong to this launcher; update Xratu Desktop.'));
                            return;
                        }
                        nativeIdentity = captureIdentity(hostPid);
                        if (!nativeIdentity) throw new Error('Cannot verify native service process identity.');
                        resolve({ ...found });
                    }
                } catch { /* wait for the next runtime publication */ }
            };
            watcher = watch(dataDir, () => { void check().catch(reject); });
            timer = setTimeout(() => reject(new Error('Xratu native API service did not become ready. Check the Desktop/keyring session.')), 30000);
            child.once('error', reject);
            void exited.then(([code]) => { if (code !== 0) reject(new Error(`Xratu native API service exited (${code}).`)); }, reject);
            void check().catch(reject);
        });
        clearTimeout(timer);
        watcher?.close();
        const ready = { ...state, ready: true, dataDir };
        if (process.send && process.connected) process.send(ready, () => { if (process.connected) process.disconnect(); });
        process.stdout.write(json ? `${JSON.stringify(ready)}\n` : 'Xratu API service running with the Desktop keyring broker.\n');
        const [code] = await exited;
        if (typeof code === 'number' && code !== 0) process.exitCode = code;
        return true;
    } catch (error) {
        stop();
        await exited.catch(() => undefined);
        throw error;
    } finally {
        clearTimeout(timer);
        clearTimeout(stopTimer);
        // A launcher that died before publishing readiness must not leave its
        // own descendants behind. Incarnation tokens protect reused PIDs.
        for (const identity of stoppingTree) {
            if (processIdentityStatus(identity) === 'same') await killTree(identity.pid);
        }
        watcher?.close();
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
    }
}
