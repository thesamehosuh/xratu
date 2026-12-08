/**
 * Process-tree termination for the tool layer.
 * Ported from ~/Projects/xratu/src/tooling/processTree.ts (no cross-spawn dependency).
 */

import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

function windowsTaskkillPath(): string {
    const sysRoot = process.env.SystemRoot || process.env.windir;
    if (sysRoot) {
        const full = path.join(sysRoot, 'System32', 'taskkill.exe');
        if (fs.existsSync(full)) return full;
    }
    return 'taskkill';
}

function descendantsOf(rootPid: number): number[] {
    let out = '';
    try {
        const r = cp.spawnSync('ps', ['-A', '-o', 'pid=,ppid='], {
            encoding: 'utf-8',
            timeout: 5000,
            windowsHide: true,
        });
        out = typeof r.stdout === 'string' ? r.stdout : '';
    } catch {
        return [];
    }
    const children = new Map<number, number[]>();
    for (const line of out.split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(\d+)$/);
        if (!m) continue;
        const pid = Number(m[1]);
        const ppid = Number(m[2]);
        if (!Number.isInteger(pid) || !Number.isInteger(ppid) || pid <= 0) continue;
        const siblings = children.get(ppid);
        if (siblings) siblings.push(pid);
        else children.set(ppid, [pid]);
    }
    const result: number[] = [];
    const stack = [...(children.get(rootPid) ?? [])];
    while (stack.length) {
        const pid = stack.pop() as number;
        result.push(pid);
        const kids = children.get(pid);
        if (kids) stack.push(...kids);
    }
    return result;
}

export function snapshotTree(pid: number | undefined): number[] {
    if (!pid || pid <= 0 || process.platform === 'win32') return [];
    return [pid, ...descendantsOf(pid)];
}

export function killPids(pids: readonly number[]): void {
    for (const pid of pids) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
}

export function killTree(pid: number | undefined): Promise<void> {
    if (!pid || pid <= 0) return Promise.resolve();
    if (process.platform === 'win32') {
        return new Promise((resolve) => {
            let settled = false;
            const finish = () => { if (settled) return; settled = true; resolve(); };
            try {
                const child = cp.spawn(windowsTaskkillPath(), ['/pid', String(pid), '/T', '/F'], {
                    windowsHide: true,
                    stdio: 'ignore',
                });
                child.on('close', finish);
                child.on('error', finish);
                setTimeout(finish, 10_000).unref?.();
            } catch {
                finish();
            }
        });
    }
    // Snapshot descendants BEFORE killing the process group so children that
    // called setsid() and left the group are still reaped reliably.
    const descendants = descendantsOf(pid);
    try {
        process.kill(-pid, 'SIGKILL');
    } catch { /* not a process-group leader */ }
    for (const child of descendants) {
        try { process.kill(child, 'SIGKILL'); } catch { /* already gone */ }
    }
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    return Promise.resolve();
}
