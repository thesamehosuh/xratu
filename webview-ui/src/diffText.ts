/**
 * Unified-diff parsing and code-language mapping, shared by the transcript's
 * diff pills and the approval card. Pure text in, pure data out - no React and
 * no VS Code APIs, so it is directly unit-testable.
 */

export interface DiffLine {
    kind: 'add' | 'del' | 'ctx';
    text: string;
    oldNo?: number;
    newNo?: number;
}

export function parseDiffLines(lines: string[]): DiffLine[] {
    let oldNo = 0;
    let newNo = 0;
    const out: DiffLine[] = [];

    for (const line of lines) {
        const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        if (hunk) {
            oldNo = Number(hunk[1]);
            newNo = Number(hunk[2]);
            continue;
        }

        if (line.startsWith('+') && !line.startsWith('+++')) {
            out.push({ kind: 'add', text: line.slice(1), newNo });
            newNo += 1;
        } else if (line.startsWith('-') && !line.startsWith('---')) {
            out.push({ kind: 'del', text: line.slice(1), oldNo });
            oldNo += 1;
        } else {
            out.push({ kind: 'ctx', text: line.startsWith(' ') ? line.slice(1) : line, oldNo, newNo });
            oldNo += 1;
            newNo += 1;
        }
    }

    return out;
}

export function filterWhitespaceLines(lines: DiffLine[]): DiffLine[] {
    const stripWs = (s: string) => s.replace(/\s+/g, '');
    const out: DiffLine[] = [];
    let i = 0;

    while (i < lines.length) {
        if (lines[i].kind === 'ctx') {
            out.push(lines[i++]);
            continue;
        }
        const dels: DiffLine[] = [];
        const adds: DiffLine[] = [];
        while (i < lines.length && lines[i].kind !== 'ctx') {
            if (lines[i].kind === 'del') dels.push(lines[i]);
            else adds.push(lines[i]);
            i += 1;
        }

        const n = dels.length;
        const m = adds.length;
        const delNorm = dels.map((d) => stripWs(d.text));
        const addNorm = adds.map((a) => stripWs(a.text));

        // Pair whitespace-equivalent lines between `dels` and `adds` using LCS.
        const pairs: Array<[number, number]> = [];
        if (n > 0 && m > 0 && n * m <= 250_000) {
            const dp = new Uint16Array((n + 1) * (m + 1));
            const stride = m + 1;
            for (let di = n - 1; di >= 0; di--) {
                const dn = delNorm[di];
                for (let ai = m - 1; ai >= 0; ai--) {
                    if (dn === addNorm[ai]) {
                        dp[di * stride + ai] = dp[(di + 1) * stride + (ai + 1)] + 1;
                    } else {
                        const down = dp[(di + 1) * stride + ai];
                        const right = dp[di * stride + (ai + 1)];
                        dp[di * stride + ai] = down >= right ? down : right;
                    }
                }
            }
            let di = 0;
            let ai = 0;
            while (di < n && ai < m) {
                if (delNorm[di] === addNorm[ai]) {
                    pairs.push([di, ai]);
                    di += 1;
                    ai += 1;
                } else if (dp[(di + 1) * stride + ai] >= dp[di * stride + (ai + 1)]) {
                    di += 1;
                } else {
                    ai += 1;
                }
            }
        } else if (n > 0 && m > 0) {
            // Bounded linear fallback for very large blocks.
            let ai = 0;
            for (let di = 0; di < n && ai < m; di++) {
                for (let scan = ai; scan < Math.min(m, ai + 64); scan++) {
                    if (delNorm[di] === addNorm[scan]) {
                        pairs.push([di, scan]);
                        ai = scan + 1;
                        break;
                    }
                }
            }
        }

        let di = 0;
        let ai = 0;
        for (const [matchD, matchA] of pairs) {
            while (di < matchD) {
                if (delNorm[di] !== '') out.push(dels[di]);
                di += 1;
            }
            while (ai < matchA) {
                if (addNorm[ai] === '') out.push({ kind: 'ctx', text: adds[ai].text, newNo: adds[ai].newNo });
                else out.push(adds[ai]);
                ai += 1;
            }
            out.push({ kind: 'ctx', text: adds[matchA].text, oldNo: dels[matchD].oldNo, newNo: adds[matchA].newNo });
            di = matchD + 1;
            ai = matchA + 1;
        }
        while (di < n) {
            if (delNorm[di] !== '') out.push(dels[di]);
            di += 1;
        }
        while (ai < m) {
            if (addNorm[ai] === '') out.push({ kind: 'ctx', text: adds[ai].text, newNo: adds[ai].newNo });
            else out.push(adds[ai]);
            ai += 1;
        }
    }

    return out;
}

/** Escape text for `dangerouslySetInnerHTML`. Every string that reaches it is
 *  model-controlled (a diff body, a file's contents), so an unescaped one
 *  would inject markup verbatim. */
export function escapeHtml(s = ''): string {
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

const LANG_BY_EXT: Record<string, string> = {
    ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
    py: 'python', pyw: 'python', rs: 'rust', go: 'go', java: 'java', kt: 'kotlin', kts: 'kotlin',
    c: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', h: 'c', hpp: 'cpp', cs: 'csharp',
    rb: 'ruby', php: 'php', swift: 'swift', scala: 'scala', dart: 'dart', zig: 'zig',
    ex: 'elixir', exs: 'elixir', hs: 'haskell', lua: 'lua', r: 'r', pl: 'perl', pm: 'perl',
    html: 'html', htm: 'html', css: 'css', scss: 'scss', less: 'css',
    json: 'json', jsonc: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', xml: 'xml',
    ini: 'ini', cfg: 'ini', conf: 'ini',
    md: 'markdown', markdown: 'markdown',
    sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'bash',
    ps1: 'powershell', psm1: 'powershell', bat: 'bat', cmd: 'bat',
    sql: 'sql', gql: 'graphql', graphql: 'graphql',
    vue: 'vue', svelte: 'svelte', cmake: 'cmake', diff: 'diff', patch: 'diff',
};

const LANG_BY_NAME: Record<string, string> = {
    dockerfile: 'dockerfile',
    makefile: 'makefile',
    gnumakefile: 'makefile',
    'cmakelists.txt': 'cmake',
    '.bashrc': 'bash',
    '.zshrc': 'bash',
    '.profile': 'bash',
};

export function extToLang(file: string): string {
    const base = splitPath(file).base.toLowerCase();
    if (base in LANG_BY_NAME) return LANG_BY_NAME[base];
    const dot = base.lastIndexOf('.');
    if (dot <= 0) return 'text';
    const ext = base.slice(dot + 1);
    return LANG_BY_EXT[ext] ?? 'text';
}

/** Split a path into a directory prefix and a basename, normalising Windows
 *  separators first: this repo is Windows-first and the agent may hand back
 *  either slash style, so splitting on `/` alone would leave a whole
 *  `src\lib` path sitting in the dim half and an empty-looking basename. */
export function splitPath(path: string): { dir: string; base: string } {
    const normalized = path.replace(/\\/g, '/');
    const i = normalized.lastIndexOf('/');
    if (i < 0) return { dir: '', base: normalized };
    return { dir: normalized.slice(0, i + 1), base: normalized.slice(i + 1) };
}