import { randomUUID } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { killTree } from '../../packages/engine/src/tooling/processTree';
import type { ProxyRouteSpec } from '../shared/network';
import type { ServiceEventPayload } from '../shared/thread-contracts';
import type { TerminalInfo } from '../shared/workbench-contracts';
import { buildProxyEnvForSubprocess } from './network-policy';

const MAX_TERMINALS = 16;
const MAX_SCROLLBACK = 64 * 1024;

interface ManagedTerminal {
    id: string;
    projectId: string;
    sessionId?: string;
    title: string;
    cwd: string;
    shell: string;
    isPty: boolean;
    child: ChildProcess;
    ctrlPipe?: Writable;
    running: boolean;
    exited: boolean;
    exitCode: number | null;
    proxyRoute: ProxyRouteSpec;
    scrollback: string;
}

let cachedPython3: string | null | undefined;

function detectPython3(): string | null {
    if (cachedPython3 !== undefined) return cachedPython3;
    if (process.platform === 'win32') {
        cachedPython3 = null;
        return null;
    }
    // On macOS, probing `/usr/bin/python3` triggers Apple's "Install Command Line
    // Developer Tools" GUI dialog when Xcode CLT isn't installed. Only probe real
    // Homebrew / framework binaries on darwin.
    const candidates = process.platform === 'darwin'
        ? ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/Library/Frameworks/Python.framework/Versions/Current/bin/python3']
            .filter((p) => existsSync(p))
        : ['python3', 'python'];
    for (const candidate of candidates) {
        try {
            const out = execFileSync(candidate, ['-c', 'import pty, os, select, sys; print("ok")'], {
                encoding: 'utf8',
                timeout: 1500,
                stdio: ['ignore', 'pipe', 'ignore'],
            });
            if (out.trim() === 'ok') {
                cachedPython3 = candidate;
                return candidate;
            }
        } catch {
            // Try next candidate.
        }
    }
    cachedPython3 = null;
    return null;
}

/** Tiny POSIX PTY bridge executed via python3 when available - gives real TTY colors,
 *  prompts, line editing, and Ctrl+C handling without native C++ addon ABI fragility. */
const PYTHON_PTY_BRIDGE = [
    'import os, pty, select, signal, struct, sys, fcntl, termios',
    'shell = sys.argv[1]',
    'pid, fd = pty.fork()',
    'if pid == 0:',
    '    os.environ["TERM"] = "xterm-256color"',
    '    os.environ["COLORTERM"] = "truecolor"',
    '    os.environ["PS1"] = "$ "',
    '    args = [shell, "--norc", "--noprofile", "-i"] if os.path.basename(shell) == "bash" else [shell, "-i"]',
    '    os.execv(shell, args)',
    'def set_size(r, c):',
    '    try: fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))',
    '    except Exception: pass',
    'set_size(int(sys.argv[2]), int(sys.argv[3]))',
    'stdin_fd = sys.stdin.fileno()',
    'stdout_fd = sys.stdout.fileno()',
    'ctrl_fd = 3',
    'watch_ctrl = True',
    'ctrl_buf = b""',
    'while True:',
    '    fds = [fd, stdin_fd] + ([ctrl_fd] if watch_ctrl else [])',
    '    try: r, _, _ = select.select(fds, [], [], 0.25)',
    '    except Exception: break',
    '    if fd in r:',
    '        try: data = os.read(fd, 4096)',
    '        except OSError: break',
    '        if not data: break',
    '        if b"\\x1b[0c" in data or b"\\x1b[c" in data:',
    '            try: os.write(fd, b"\\x1b[?62;c")',
    '            except OSError: pass',
    '        os.write(stdout_fd, data)',
    '    if watch_ctrl and ctrl_fd in r:',
    '        try: cdata = os.read(ctrl_fd, 256)',
    '        except OSError: cdata = b""',
    '        if not cdata:',
    '            watch_ctrl = False',
    '        else:',
    '            ctrl_buf += cdata',
    '            while b"\\n" in ctrl_buf:',
    '                line, ctrl_buf = ctrl_buf.split(b"\\n", 1)',
    '                parts = line.strip().split()',
    '                if len(parts) == 2:',
    '                    try: set_size(int(parts[0]), int(parts[1]))',
    '                    except Exception: pass',
    '    if stdin_fd in r:',
    '        try: data = os.read(stdin_fd, 4096)',
    '        except OSError: break',
    '        if not data:',
    '            try: os.kill(pid, signal.SIGHUP)',
    '            except OSError: pass',
    '            break',
    '        os.write(fd, data)',
    '_, status = os.waitpid(pid, 0)',
    'sys.exit(os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8))',
].join('\n');

function resolveShell(): { file: string; name: string } {
    if (process.platform === 'win32') {
        const comspec = process.env.ComSpec || 'cmd.exe';
        return { file: comspec, name: path.basename(comspec) };
    }
    // Prefer POSIX-compatible interactive shells so project scripts & prompts render cleanly without VT DA1 hangs.
    const envShell = process.env.SHELL;
    const isPosixShell = envShell && /(?:^|[\\/])(bash|zsh|sh|dash|ash)$/.test(envShell);
    for (const candidate of [isPosixShell ? envShell : undefined, '/bin/bash', '/usr/bin/bash', '/bin/sh']) {
        if (candidate && existsSync(candidate)) {
            return { file: candidate, name: path.basename(candidate) };
        }
    }
    return { file: '/bin/sh', name: 'sh' };
}

export class TerminalManager {
    private readonly terminals = new Map<string, ManagedTerminal>();

    constructor(private readonly emit: (event: ServiceEventPayload) => void) {}

    create(options: {
        projectId: string;
        sessionId?: string;
        cwd: string;
        title?: string;
        command?: string;
        proxyRoute?: ProxyRouteSpec;
        cols?: number;
        rows?: number;
    }): TerminalInfo {
        if (this.terminals.size >= MAX_TERMINALS) {
            // Reap oldest exited terminal first if at cap.
            const exited = [...this.terminals.values()].find((t) => !t.running);
            if (exited) this.terminals.delete(exited.id);
            else throw new Error('Maximum open terminals reached.');
        }

        const id = randomUUID();
        const shell = resolveShell();
        const cols = options.cols ?? 100;
        const rows = options.rows ?? 24;
        const python = detectPython3();
        const isPty = Boolean(python);

        const spawnFile = python ?? shell.file;
        const spawnArgs = python
            ? ['-u', '-c', PYTHON_PTY_BRIDGE, shell.file, String(rows), String(cols)]
            : process.platform === 'win32'
                ? []
                : ['-i'];

        const effectiveRoute: ProxyRouteSpec = options.proxyRoute ?? 'inherit';
        const childEnv = buildProxyEnvForSubprocess(effectiveRoute, process.env, {
            subsystem: 'terminal',
            useDedicatedTerminalPort: effectiveRoute === 'inherit' || effectiveRoute === 'auto',
        });

        const child = spawn(spawnFile, spawnArgs, {
            cwd: options.cwd,
            detached: process.platform !== 'win32',
            stdio: isPty ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
            env: {
                ...childEnv,
                TERM: 'xterm-256color',
                COLORTERM: 'truecolor',
                XRATU_TERMINAL: '1',
            },
            windowsHide: true,
        });
        const ctrlPipe = isPty ? (child.stdio[3] as Writable | null | undefined) ?? undefined : undefined;
        ctrlPipe?.on('error', () => undefined);

        const title = options.title?.trim() || options.command?.trim().slice(0, 48) || shell.name;
        const managed: ManagedTerminal = {
            id,
            projectId: options.projectId,
            sessionId: options.sessionId,
            title,
            cwd: options.cwd,
            shell: shell.name,
            isPty,
            child,
            ctrlPipe,
            running: true,
            exited: false,
            exitCode: null,
            proxyRoute: effectiveRoute,
            scrollback: '',
        };
        this.terminals.set(id, managed);

        const pushChunk = (raw: Buffer | string) => {
            const chunk = typeof raw === 'string' ? raw : raw.toString('utf8');
            if (!chunk) return;
            managed.scrollback += chunk;
            if (managed.scrollback.length > MAX_SCROLLBACK) {
                managed.scrollback = managed.scrollback.slice(-MAX_SCROLLBACK);
            }
            // Stream in safe <= 32 KiB chunks to honor IPC validation bounds.
            for (let offset = 0; offset < chunk.length; offset += 32_768) {
                this.emit({
                    type: 'terminalData',
                    terminalId: id,
                    chunk: chunk.slice(offset, offset + 32_768),
                });
            }
        };

        child.stdout?.on('data', pushChunk);
        child.stderr?.on('data', pushChunk);
        child.stdin?.on('error', () => undefined);

        const finish = (code: number | null) => {
            managed.exited = true;
            if (!managed.running) return;
            managed.running = false;
            managed.exitCode = code;
            managed.ctrlPipe?.end();
            this.emit({ type: 'terminalExit', terminalId: id, code });
        };

        child.on('exit', () => {
            managed.exited = true;
        });
        child.on('close', (code) => finish(code));
        child.on('error', (err) => {
            pushChunk(`\r\n[terminal error: ${err.message}]\r\n`);
            finish(1);
        });

        // If started with a project script or initial command, send it straight into the shell.
        if (options.command?.trim()) {
            const nl = process.platform === 'win32' ? '\r\n' : '\n';
            setTimeout(() => {
                if (managed.running) this.write(id, `${options.command!.trim()}${nl}`);
            }, isPty ? 120 : 20);
        }

        return this.toInfo(managed);
    }

    write(terminalId: string, data: string): boolean {
        const managed = this.terminals.get(terminalId);
        if (!managed || !managed.running) return false;
        // Handle Ctrl+C in non-PTY stdio mode by sending SIGINT to the process group on POSIX.
        // Never call child.kill('SIGINT') on Windows because Node maps it to TerminateProcess,
        // which kills the entire cmd.exe shell instead of interrupting a foreground command.
        if (!managed.isPty && data === '\x03') {
            if (process.platform === 'win32') {
                return false;
            }
            try {
                if (managed.child.pid) {
                    process.kill(-managed.child.pid, 'SIGINT');
                    return true;
                }
                return false;
            } catch {
                return false;
            }
        }
        try {
            managed.child.stdin?.write(data);
            return true;
        } catch {
            return false;
        }
    }

    private isLiveChild(managed: ManagedTerminal): boolean {
        return managed.running
            && !managed.exited
            && managed.child.exitCode === null
            && managed.child.signalCode === null
            && Boolean(managed.child.pid);
    }

    resize(terminalId: string, cols: number, rows: number): boolean {
        const managed = this.terminals.get(terminalId);
        if (!managed || !this.isLiveChild(managed)) return false;
        if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols <= 0 || rows <= 0 || cols > 1000 || rows > 1000) {
            return false;
        }
        if (!managed.isPty || !managed.ctrlPipe || managed.ctrlPipe.destroyed || !managed.ctrlPipe.writable) {
            return false;
        }
        try {
            managed.ctrlPipe.write(`${rows} ${cols}\n`);
            return true;
        } catch {
            return false;
        }
    }

    async kill(terminalId: string): Promise<boolean> {
        const managed = this.terminals.get(terminalId);
        if (!managed) return false;
        this.terminals.delete(terminalId);
        const shouldKill = this.isLiveChild(managed);
        if (managed.running) {
            managed.running = false;
            managed.ctrlPipe?.end();
            if (shouldKill) {
                await killTree(managed.child.pid).catch(() => undefined);
            }
            this.emit({ type: 'terminalExit', terminalId, code: null });
        }
        return true;
    }

    list(projectId?: string): TerminalInfo[] {
        return [...this.terminals.values()]
            .filter((t) => !projectId || t.projectId === projectId)
            .map((t) => this.toInfo(t));
    }

    async shutdown(): Promise<void> {
        const live = [...this.terminals.values()].filter((t) => this.isLiveChild(t));
        this.terminals.clear();
        await Promise.all(live.map((t) => {
            t.running = false;
            t.ctrlPipe?.end();
            return killTree(t.child.pid).catch(() => undefined);
        }));
    }

    private toInfo(managed: ManagedTerminal): TerminalInfo {
        return {
            terminalId: managed.id,
            projectId: managed.projectId,
            ...(managed.sessionId ? { sessionId: managed.sessionId } : {}),
            title: managed.title,
            cwd: managed.cwd,
            shell: managed.shell,
            running: managed.running,
            exitCode: managed.exitCode,
            proxyRoute: managed.proxyRoute,
            scrollback: managed.scrollback,
        };
    }
}
