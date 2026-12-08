/**
 * Session-scoped approval kinds ("allow for this session").
 * Ported from ~/Projects/xratu/src/sessionApproval.ts with narrower
 * 2-token command prefix scoping for multi-subcommand developer CLIs.
 */

const TERMINAL_TOOL = 'run_terminal_command';

/** Shell composition characters: a command containing any of these is
 *  never session-approved, because its leading binary does not bound what
 *  the shell will actually execute. Covers && || ; | & > < ` CR/LF and
 *  command substitution $( … ). */
export const SHELL_COMPOSITION = /[;&|<>`\r\n]|\$\(/;

/** Shell interpreters and generic execution wrappers must never be granted
 *  session-wide approval by binary prefix, because e.g. approving
 *  `bash -c "echo hi"` would otherwise auto-approve arbitrary `bash -c ...`. */
const UNSAFE_SESSION_BINARIES = new Set([
    'sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'csh', 'tcsh',
    'cmd', 'powershell', 'pwsh', 'wsl',
    'sudo', 'doas', 'su', 'env', 'xargs', 'nohup', 'eval', 'exec',
]);

/** Multi-subcommand runners where a 2-token prefix (`npm test`, `git status`,
 *  `cargo check`) is safer and more intuitive than trusting the entire binary. */
const SUBCOMMAND_RUNNERS = new Set([
    'git', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'docker',
    'kubectl', 'gh', 'pip', 'pip3', 'uv', 'poetry', 'dotnet', 'make',
]);

const SAFE_SUBCOMMAND_TOKEN = /^[a-z0-9][a-z0-9:_-]{0,31}$/i;

export type SessionApprovalKind = string;

/** The kind a tool call belongs to, or null when the call must always
 *  prompt (e.g., shell-composed terminal commands or outside-workspace writes). */
export function sessionApprovalKind(toolName: string, args: Record<string, unknown>): SessionApprovalKind | null {
    if (Array.isArray(args.outside_workspace_paths) && args.outside_workspace_paths.length) return null;
    if (toolName === TERMINAL_TOOL) {
        const command = typeof args.command === 'string'
            ? args.command
            : typeof args.cmd === 'string' ? args.cmd : '';
        const trimmed = command.trim();
        if (!trimmed || SHELL_COMPOSITION.test(trimmed)) return null;
        const parts = trimmed.split(/\s+/);
        const rawExec = parts[0] ?? '';
        if (!rawExec || /[='"`$()]/.test(rawExec)) return null;
        const baseBinary = rawExec.replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
        if (!baseBinary || UNSAFE_SESSION_BINARIES.has(baseBinary)) return null;
        const hasPathPrefix = /[\\/]/.test(rawExec);
        const execKey = hasPathPrefix
            ? rawExec.replace(/\\/g, '/').replace(/\.(exe|cmd|bat|ps1)$/i, '')
            : baseBinary;
        if (SUBCOMMAND_RUNNERS.has(baseBinary)) {
            if (parts[1] && SAFE_SUBCOMMAND_TOKEN.test(parts[1])) {
                return `cmd:${execKey} ${parts[1].toLowerCase()}`;
            }
            return null;
        }
        return `cmd:${execKey}`;
    }
    if (toolName === 'process_input') return null;
    return `tool:${toolName}`;
}

/** Whether a call is covered by a previously trusted kind set. */
export function isSessionApproved(toolName: string, args: Record<string, unknown>, kinds: ReadonlySet<string>): boolean {
    const kind = sessionApprovalKind(toolName, args);
    if (kind === null) return false;
    return kinds.has(kind);
}
