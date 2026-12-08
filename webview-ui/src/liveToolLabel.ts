/**
 * Present-tense live activity labels for currently executing tools, matching
 * T3 Code's `liveWorkEntryLabel` & `commandProgramName` (commandLabel.ts).
 */
import { t, tf } from './i18n';
import { toolLabel } from './toolMeta';
import { normalizeToolName, toolFamily } from './transcriptPrefs';

const SHELL_PROGRAMS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'fish']);
const WINDOWS_SHELL_PROGRAMS = new Set(['cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);
const SETUP_SHELL_PROGRAMS = new Set([
    'cd', 'pushd', 'popd', 'export', 'unset', 'set', 'shopt', 'umask', 'alias',
    'true', ':', '.', 'source', 'pwd', 'set-location', 'push-location', 'pop-location',
]);
const NON_PROGRAM_KEYWORDS = new Set([
    '!', '#', '[', '[[', 'if', 'then', 'elif', 'else', 'fi', 'for', 'in', 'do', 'done',
    'while', 'until', 'case', 'esac', 'select', 'function', 'return', 'break', 'continue',
    'exit', 'local', 'declare', 'typeset', 'readonly', 'let', 'eval', 'false', 'shift',
    'trap', 'wait', 'bg', 'fg', 'jobs', 'disown', 'echo', 'printf',
]);
const SIMPLE_WRAPPERS = new Set(['command', 'exec', 'builtin', 'nohup', 'caffeinate', 'rtk']);
const MAX_WRAPPER_DEPTH = 6;
const MAX_COMMAND_SEGMENTS = 32;

function tokenizeShell(command: string): string[] {
    const tokens: string[] = [];
    let current = '';
    let inToken = false;
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (quote) {
            if (quote === '"' && ch === '\\' && i + 1 < command.length) {
                current += command[++i];
                continue;
            }
            if (ch === quote) {
                quote = null;
                continue;
            }
            current += ch;
            continue;
        }
        if (ch === '\\' && i + 1 < command.length) {
            current += command[++i];
            inToken = true;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            inToken = true;
            continue;
        }
        if (/\s/.test(ch)) {
            if (inToken) {
                tokens.push(current);
                current = '';
                inToken = false;
            }
            continue;
        }
        current += ch;
        inToken = true;
    }
    if (inToken) tokens.push(current);
    return tokens;
}

function splitFirstSegment(command: string): { head: string; rest: string | null } {
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (quote) {
            if (quote === '"' && ch === '\\' && i + 1 < command.length) {
                i++;
                continue;
            }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '\\' && i + 1 < command.length) {
            i++;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === ';' || ch === '\n' || ch === '\r') {
            return { head: command.slice(0, i), rest: command.slice(i + 1) };
        }
        if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
            return { head: command.slice(0, i), rest: command.slice(i + 2) };
        }
    }
    return { head: command, rest: null };
}

function isEnvAssignment(token: string): boolean {
    return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function isRedirectionToken(token: string): boolean {
    return /^(?:\d*>|>>|&>|\d*<|<<)/.test(token);
}

function basenameExecutable(token: string): string {
    const clean = token.trim().replace(/^[([{]+|[)\]}]+$/g, '');
    const base = clean.split(/[\\/]/).at(-1) ?? '';
    return base.replace(/\.(?:exe|cmd|bat)$/i, '');
}

function unwrapShellPayload(program: string, tokens: string[], startIndex: number): string | null {
    const lower = program.toLowerCase();
    if (SHELL_PROGRAMS.has(lower)) {
        for (let i = startIndex; i < tokens.length; i++) {
            const tok = tokens[i];
            if (tok === '--') return null;
            if (/^-[A-Za-z]*c[A-Za-z]*$/.test(tok)) {
                return tokens[i + 1] ?? null;
            }
            if (tok === '-o' || tok === '-O' || tok === '--rcfile' || tok === '--init-file') {
                i++;
                continue;
            }
            if (!tok.startsWith('-')) return null;
        }
        return null;
    }
    if (WINDOWS_SHELL_PROGRAMS.has(lower) || WINDOWS_SHELL_PROGRAMS.has(`${lower}.exe`)) {
        for (let i = startIndex; i < tokens.length; i++) {
            const opt = tokens[i].toLowerCase();
            if (lower.startsWith('cmd')) {
                if (opt === '/c' || opt === '/k') return tokens.slice(i + 1).join(' ') || null;
                if (!opt.startsWith('/')) return null;
            } else {
                if (opt === '-c' || opt === '-command' || opt === '--command') {
                    return tokens.slice(i + 1).join(' ') || null;
                }
            }
        }
    }
    return null;
}

function unwrapPrefixWrapperIndex(program: string, tokens: string[], index: number): number | null {
    const lower = program.toLowerCase();
    if (SIMPLE_WRAPPERS.has(lower)) {
        let next = index + 1;
        while (next < tokens.length && tokens[next].startsWith('-')) {
            if (tokens[next] === '--') { next++; break; }
            next++;
        }
        return next < tokens.length ? next : null;
    }
    if (lower === 'time') {
        let next = index + 1;
        if (tokens[next] === '-p') next++;
        return next < tokens.length && !tokens[next].startsWith('-') ? next : null;
    }
    if (lower === 'env') {
        let next = index + 1;
        while (next < tokens.length) {
            const tok = tokens[next];
            if (tok === '--') { next++; break; }
            if (tok === '-u' || tok === '-C' || tok === '-S' || tok === '--chdir' || tok === '--unset') {
                next += 2;
                continue;
            }
            if (tok.startsWith('-') || isEnvAssignment(tok)) {
                next++;
                continue;
            }
            break;
        }
        return next < tokens.length ? next : null;
    }
    if (lower === 'sudo') {
        let next = index + 1;
        while (next < tokens.length) {
            const tok = tokens[next];
            if (tok === '--') { next++; break; }
            if (tok === '-u' || tok === '-g' || tok === '-p' || tok === '-h' || tok === '-C' || tok === '-D' || tok === '-r' || tok === '-t') {
                next += 2;
                continue;
            }
            if (tok.startsWith('-') || isEnvAssignment(tok)) {
                next++;
                continue;
            }
            break;
        }
        return next < tokens.length ? next : null;
    }
    if (lower === 'nice') {
        let next = index + 1;
        while (next < tokens.length && tokens[next].startsWith('-')) {
            const tok = tokens[next];
            if (tok === '--') { next++; break; }
            if (tok === '-n' || tok === '--adjustment') { next += 2; continue; }
            next++;
        }
        return next < tokens.length ? next : null;
    }
    if (lower === 'timeout') {
        let next = index + 1;
        while (next < tokens.length && tokens[next].startsWith('-')) {
            const tok = tokens[next];
            if (tok === '--') { next++; break; }
            if (tok === '-k' || tok === '-s' || tok === '--kill-after' || tok === '--signal') { next += 2; continue; }
            next++;
        }
        // Skip the duration operand (e.g. `30s`, `10`).
        if (next < tokens.length) next++;
        return next < tokens.length ? next : null;
    }
    if (lower === 'xvfb-run') {
        let next = index + 1;
        while (next < tokens.length && tokens[next].startsWith('-')) {
            const tok = tokens[next];
            if (tok === '--') { next++; break; }
            if (tok === '-s' || tok === '-n' || tok === '-f' || tok === '-e' || tok === '-p' || tok === '-w') { next += 2; continue; }
            next++;
        }
        return next < tokens.length ? next : null;
    }
    return null;
}

function commandProgramNameInternal(command: string, depth: number, segmentsLeft: number): string | null {
    if (depth > MAX_WRAPPER_DEPTH || segmentsLeft <= 0) return null;
    const trimmed = command.trim();
    if (!trimmed) return null;
    const { head, rest } = splitFirstSegment(trimmed);
    const tokens = tokenizeShell(head);
    let idx = 0;
    while (idx < tokens.length) {
        const tok = tokens[idx];
        if (!tok || isEnvAssignment(tok)) {
            idx++;
            continue;
        }
        if (isRedirectionToken(tok)) {
            idx += /^(?:\d*>|>>|&>|\d*<|<<)$/.test(tok) ? 2 : 1;
            continue;
        }
        break;
    }
    if (idx >= tokens.length) {
        return rest ? commandProgramNameInternal(rest, depth, segmentsLeft - 1) : null;
    }
    const rawTok = tokens[idx];
    const program = basenameExecutable(rawTok);
    const lower = program.toLowerCase();
    if (!program) {
        return rest ? commandProgramNameInternal(rest, depth, segmentsLeft - 1) : null;
    }
    if (SETUP_SHELL_PROGRAMS.has(lower)) {
        return rest ? commandProgramNameInternal(rest, depth, segmentsLeft - 1) : null;
    }
    const shellPayload = unwrapShellPayload(program, tokens, idx + 1);
    if (shellPayload) {
        const inner = commandProgramNameInternal(shellPayload, depth + 1, segmentsLeft);
        if (inner) return inner;
    }
    const wrapperNext = unwrapPrefixWrapperIndex(program, tokens, idx);
    if (wrapperNext !== null) {
        const wrapped = commandProgramNameInternal(tokens.slice(wrapperNext).join(' '), depth + 1, segmentsLeft);
        if (wrapped) return wrapped;
    }
    if (
        NON_PROGRAM_KEYWORDS.has(lower)
        || /^[<>(){}[\];|&$`#!%@:]/.test(program)
        || program.endsWith('()')
    ) {
        return rest ? commandProgramNameInternal(rest, depth, segmentsLeft - 1) : null;
    }
    return program;
}

/** Extract the user-facing program name from a shell command (e.g. `npm`, `git`, `rg`). */
export function commandProgramName(command: string): string | null {
    return commandProgramNameInternal(command, 0, MAX_COMMAND_SEGMENTS);
}

function parseArgsSafe(raw: string): Record<string, unknown> | null {
    if (!raw?.trim()) return null;
    try {
        const parsed: unknown = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
    } catch {
        return null;
    }
}

function firstString(args: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
    if (!args) return undefined;
    for (const key of keys) {
        const value = args[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
        if (Array.isArray(value) && typeof value[0] === 'string' && value[0].trim()) return value[0].trim();
    }
    return undefined;
}

function compactPathName(rawPath: string): string {
    const clean = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!clean) return '';
    const base = clean.split('/').at(-1) ?? clean;
    return base.length > 48 ? `${base.slice(0, 47)}…` : base;
}

function compactQueryText(raw: string, max = 38): string {
    const clean = raw.trim().replace(/\s+/g, ' ');
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function extractPatchPath(args: Record<string, unknown> | null, rawText: string): string | undefined {
    const direct = firstString(args, ['path', 'file_path', 'filePath', 'target_file']);
    if (direct) return direct;
    const patch = firstString(args, ['patch']) ?? rawText;
    const match = /^\*{3}\s+(?:Update|Add|Delete)\s+File:\s+([^\r\n]+)/m.exec(patch);
    return match?.[1]?.trim();
}

function extractUrlHost(rawUrl: string): string {
    try {
        const parsed = new URL(rawUrl);
        return parsed.hostname.replace(/^www\./, '');
    } catch {
        return compactQueryText(rawUrl, 36);
    }
}

/**
 * Format a present-tense live label describing what the model is doing RIGHT NOW
 * for an in-progress tool call (e.g. "Running npm", "Reading MessageItem.tsx",
 * "Editing CompactSteps.tsx", "Searching liveThoughtLine").
 */
export function liveToolActivityLabel(call: { tool?: string; text: string }): string {
    const tool = normalizeToolName(call.tool);
    const family = toolFamily(tool);
    const args = parseArgsSafe(call.text);

    if (family === 'terminal') {
        const cmd = firstString(args, ['command', 'cmd']);
        const program = cmd ? commandProgramName(cmd) : null;
        return program ? tf('txRunningProgram', { program }) : t('txRunningCommand');
    }

    if (family === 'read') {
        if (tool === 'skill' || tool === 'Skill') {
            const skillName = firstString(args, ['name', 'skill']);
            return skillName ? tf('txReadingTarget', { target: compactQueryText(skillName, 36) }) : toolLabel(tool).fa;
        }
        const path = firstString(args, ['path', 'file_path', 'filePath', 'paths', 'target_file']);
        const short = path ? compactPathName(path) : '';
        return short ? tf('txReadingTarget', { target: short }) : t('txReadingFile');
    }

    if (family === 'edit') {
        const path = extractPatchPath(args, call.text);
        const short = path ? compactPathName(path) : '';
        return short ? tf('txEditingTarget', { target: short }) : t('txEditingFile');
    }

    if (family === 'search') {
        if (tool && /^(?:LS|list|list_files|directory_tree)$/i.test(tool)) {
            const path = firstString(args, ['path', 'dir', 'directory']);
            const short = path ? compactPathName(path) : '';
            return short ? tf('txListingTarget', { target: short }) : t('txListingFiles');
        }
        const query = firstString(args, ['pattern', 'query', 'glob']);
        const short = query ? compactQueryText(query) : '';
        return short ? tf('txSearchingTarget', { target: short }) : t('txSearchingCode');
    }

    if (family === 'web') {
        if (tool && /search/i.test(tool)) {
            const query = firstString(args, ['query', 'q']);
            const short = query ? compactQueryText(query) : '';
            return short ? tf('txSearchingWebQuery', { query: short }) : t('txSearchingWeb');
        }
        const url = firstString(args, ['url', 'uri']);
        const host = url ? extractUrlHost(url) : '';
        return host ? tf('txFetchingHost', { host }) : t('txFetchingUrl');
    }

    if (family === 'subagent') {
        return t('txAgentRunning');
    }

    return toolLabel(tool).fa;
}
