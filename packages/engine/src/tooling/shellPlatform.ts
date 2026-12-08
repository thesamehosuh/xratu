/**
 * Shell-dialect handling for the `run_terminal_command` tool.
 * Ported from ~/Projects/xratu/src/tooling/shellPlatform.ts.
 */

import * as fs from 'node:fs';

interface ShellAdvice {
    equivalent?: string[];
    tool?: string;
    note?: string;
}

const WINDOWS_MISSING: Record<string, ShellAdvice> = {
    ls: { equivalent: ['dir'] },
    cat: { equivalent: ['type <file>'], tool: 'read_file' },
    grep: { equivalent: ['findstr /s /n /i "pattern" .'], tool: 'grep_search' },
    egrep: { equivalent: ['findstr /s /n /i "pattern" .'], tool: 'grep_search' },
    fgrep: { equivalent: ['findstr /s /n /i "pattern" .'], tool: 'grep_search' },
    rg: { tool: 'grep_search' },
    find: { equivalent: ['dir /s /b'], tool: 'glob_search' },
    head: { tool: 'read_file' },
    tail: { tool: 'read_file' },
    sed: { equivalent: ['node -e "<script>"', 'python -c "<script>"'] },
    awk: { equivalent: ['node -e "<script>"', 'python -c "<script>"'] },
    wc: { equivalent: ['find /c /v "" <file>'], tool: 'read_file' },
    rm: { equivalent: ['del <file>', 'rmdir /s /q <dir>'] },
    cp: { equivalent: ['copy <src> <dst>', 'xcopy /e /i <src> <dst>'] },
    mv: { equivalent: ['move <src> <dst>'] },
    touch: { equivalent: ['type nul > <file>'] },
    which: { equivalent: ['where <name>'] },
    pwd: { equivalent: ['cd'] },
    python3: { equivalent: ['python'] },
    pip3: { equivalent: ['pip'] },
    diff: { equivalent: ['fc /n <file1> <file2>', 'git diff -- <path>'] },
    sleep: { equivalent: ['timeout /t <seconds> /nobreak'] },
    clear: { equivalent: ['cls'] },
    source: { note: 'A virtualenv activates on Windows by running its own script, e.g. `.venv\\Scripts\\activate`.' },
    chmod: {},
    chown: {},
    sudo: {},
    apt: {},
    'apt-get': {},
    brew: {},
    export: {},
    uname: {},
    ps: {},
    kill: {},
    ln: {},
    bash: {},
    sh: {},
    zsh: {},
    jq: {},
    nano: {},
    vim: { note: 'Edit the file with the write_file / edit_file tools rather than a terminal editor.' },
};

const POSIX_MISSING: Record<string, ShellAdvice> = {
    dir: { equivalent: ['ls'] },
    findstr: { equivalent: ['grep -rn'] },
    where: { equivalent: ['which'] },
    del: { equivalent: ['rm'] },
    copy: { equivalent: ['cp'] },
    move: { equivalent: ['mv'] },
    xcopy: { equivalent: ['cp -r'] },
    robocopy: { equivalent: ['cp -r'] },
    tasklist: { equivalent: ['ps aux'] },
    taskkill: { equivalent: ['kill'] },
    cls: { equivalent: ['clear'] },
    set: { equivalent: ['export VAR=value'] },
    type: { equivalent: ['cat'] },
    more: { equivalent: ['less', 'cat'] },
    fc: { equivalent: ['diff'] },
};

function binaryName(raw: string): string {
    const tail = raw.trim().replace(/^.*[\\/]/, '');
    return tail.replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

function adviceSentence(win: boolean, advice: ShellAdvice | undefined): string {
    if (advice?.note) return advice.note;
    const equivalents = advice?.equivalent?.length
        ? advice.equivalent.map((cmd) => `\`${cmd}\``).join(' or ')
        : '';
    if (equivalents && advice?.tool) {
        return `Use the ${advice.tool} tool instead (${equivalents} in ${win ? 'cmd.exe' : 'bash'}).`;
    }
    if (equivalents) {
        return `Use ${equivalents} instead.`;
    }
    if (advice?.tool) {
        return `Use the ${advice.tool} tool instead.`;
    }
    return win
        ? 'Use the cmd.exe equivalent (dir, type, findstr, where, del, copy, move), or the built-in tools '
            + '(read_file, grep_search, glob_search, list_files) which work the same on every platform.'
        : 'Use the POSIX equivalent (ls, cat, grep, which, rm, cp, mv), or the built-in tools '
            + '(read_file, grep_search, glob_search, list_files) which work the same on every platform.';
}

const WINDOWS_NOT_FOUND = /'?([^'\r\n]+?)'? is not recognized as an internal or external command/i;
const POSIX_NOT_FOUND = /^(?:\/bin\/|\/usr\/bin\/)?(?:bash|dash|sh|zsh): (?:(?:line )?\d+: )?([^\s:]+): (?:command )?not found\s*$/m;
const WINDOWS_FIND_MISUSE = /\bFIND: Parameter format not correct\b/i;

export function terminalFailureHint(platform: NodeJS.Platform, stderr: string): string | null {
    if (!stderr) return null;
    const win = platform === 'win32';

    if (win && WINDOWS_FIND_MISUSE.test(stderr)) {
        return "Windows `find` filters lines of a file - it is not a file finder. Use the glob_search tool to locate "
            + 'files by name, grep_search for contents, or `findstr /s /n /i "pattern" .`.';
    }

    const match = win ? stderr.match(WINDOWS_NOT_FOUND) : stderr.match(POSIX_NOT_FOUND);
    if (!match) return null;

    const raw = match[1].trim();
    const name = binaryName(raw);
    if (!name) return null;

    if (win && /^(get|set|select|write|out|remove|copy|new|test|invoke|start|stop|add|move|rename)-[a-z]+$/i.test(name)) {
        return `'${raw}' is a PowerShell cmdlet, and this tool runs cmd.exe (PowerShell is not launched for you). `
            + 'Use the built-in tools (read_file, grep_search, glob_search, list_files) or a cmd.exe command instead - '
            + 'pipe through `powershell -Command "..."` only if it is really needed.';
    }

    const advice = (win ? WINDOWS_MISSING : POSIX_MISSING)[name];
    return `'${raw}' is not a ${win ? 'cmd.exe' : 'bash'} command (or is not on PATH). `
        + `${adviceSentence(win, advice)} `
        + `Do not retry ${win ? 'POSIX commands' : 'cmd.exe/PowerShell commands'} in this shell.`;
}

export function appendHintToResult(result: string, hint: string | null, limit = 200000): string {
    const head = clipResult(result, limit);
    return hint ? `${head}\nHint: ${hint}` : head;
}

function clipResult(text: string, limit: number): string {
    if (text.length <= limit) return text;
    const marker = '\n… [output truncated] …\n';
    const budget = limit - marker.length;
    if (budget <= 0) return text.slice(0, limit);
    const head = Math.floor(budget * 0.6);
    const tail = budget - head;
    return text.slice(0, head) + marker + text.slice(-tail);
}

export function terminalToolDescription(platform: NodeJS.Platform): string {
    const win = platform === 'win32';
    const shell = win ? 'Windows cmd.exe - this is NOT bash, PowerShell or WSL' : '/bin/bash';

    const dialect = win
        ? 'POSIX commands do not exist here: ls, cat, grep, head, tail, sed, awk, rm, cp, mv, touch and which all '
            + 'fail with "is not recognized". `find` is different: it EXISTS as a line filter, not a file finder, so '
            + 'a POSIX-style `find . -name "*.ts"` reports an argument error instead - use glob_search to find files. '
            + 'Write cmd.exe commands (dir, type, findstr, where, del, copy, move) or, better, use the built-in '
            + 'read_file / grep_search / glob_search / list_files tools, which behave the same on every platform.'
        : 'Write bash commands; cmd.exe/PowerShell commands such as dir, findstr, where, del, copy and move do not '
            + 'exist here. For reading and searching files the built-in read_file / grep_search / glob_search / '
            + 'list_files tools are available too.';

    const stdinEof = 'By default stdin closes after optional initial input. Set interactive=true with yield_ms or background to keep piped input open, then use process_input (separately approved). No PTY is allocated.';

    const watch = win
        ? 'Killed after 10 minutes without output or at a 30-minute hard cap - quiet-but-working builds survive the idle window; for a dev server, watcher or anything that does not exit on its own, pass background=true so the turn is released and the process is tracked.'
        : 'Killed after 10 minutes without output or at a 30-minute hard cap - quiet-but-working builds survive the idle window; for a dev server, watcher or anything that does not exit on its own, pass background=true so the turn is released and the process is tracked.';

    return [
        `Runs one shell command in the selected workspace directory via ${shell}.`,
        dialect,
        'Pipes, redirection and chaining work; each call starts fresh; cwd selects a workspace-relative directory. timeout_seconds overrides the hard cap, and yield_ms can return a managed job handle.',
        stdinEof,
        watch,
        'Terminal execution is unavailable in Plan mode. Inspect files with read_file/grep_search/glob_search/list_files.',
    ].join(' ');
}

export function terminalCommandParamDescription(platform: NodeJS.Platform): string {
    return platform === 'win32'
        ? 'Shell command for cmd.exe, e.g. "python test.py" or "findstr /s /n /i pattern *.ts" or "dir /b *.json"'
        : 'Shell command, e.g. "python test.py" or "cat data.csv | wc -l"';
}

function resolvePosixShell(platform: NodeJS.Platform): string {
    if (platform === process.platform) {
        if (fs.existsSync('/bin/bash')) return '/bin/bash';
        if (fs.existsSync('/usr/bin/bash')) return '/usr/bin/bash';
        if (fs.existsSync('/bin/sh')) return '/bin/sh';
    }
    return '/bin/bash';
}

function resolveWindowsShell(platform: NodeJS.Platform): string {
    if (platform === 'win32' && process.platform === 'win32' && process.env.ComSpec?.trim()) {
        return process.env.ComSpec.trim();
    }
    return 'cmd.exe';
}

export function terminalSpawn(platform: NodeJS.Platform, command: string): {
    file: string;
    args: string[];
    windowsVerbatimArguments: boolean;
} {
    const windows = platform === 'win32';
    // `cmd.exe /s /c` strips the outermost quote pair whenever the command string
    // both starts and ends with `"` (e.g. `"C:\Program Files\node.exe" "a.js"`),
    // which would otherwise corrupt both quoted tokens. Wrap only in that case.
    const winCmd = command.startsWith('"') && command.endsWith('"') ? `"${command}"` : command;
    return {
        file: windows ? resolveWindowsShell(platform) : resolvePosixShell(platform),
        args: windows ? ['/d', '/s', '/c', winCmd] : ['-c', command],
        windowsVerbatimArguments: windows,
    };
}
