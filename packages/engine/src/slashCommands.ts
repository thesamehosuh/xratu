/**
 * Cross-harness Slash Commands discovery, template expansion, and native
 * CLI engine command catalog (pure Node - zero Electron/VS Code dependencies).
 *
 * Custom Markdown command discovery priority (highest wins):
 *   1. <workspace>/.xratu/commands/**\/*.md          (project-xratu)
 *   2. <workspace>/.claude/commands/**\/*.md         (project-claude)
 *   3. <workspace>/.codex/prompts/**\/*.md           (project-codex)
 *   4. <workspace>/.opencode/commands/**\/*.md       (project-opencode)
 *      <workspace>/.opencode/command/**\/*.md        (project-opencode)
 *      <workspace>/opencode.json(c) `command`        (project-opencode)
 *   5. <homedir>/.xratu/commands/**\/*.md            (global-xratu)
 *   6. <homedir>/.claude/commands/**\/*.md           (global-claude)
 *   7. <homedir>/.codex/prompts/**\/*.md             (global-codex)
 *   8. <homedir>/.config/opencode/commands/**\/*.md  (global-opencode)
 *      <homedir>/.config/opencode/command/**\/*.md   (global-opencode)
 *      <homedir>/.config/opencode/opencode.json(c)   (global-opencode)
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CliEngineId, DesktopEngineId } from './engines/cliEngines';
import type { ExecutionMode } from './tooling/toolPolicy';

export type SlashCommandSource =
    | 'project-xratu'
    | 'project-claude'
    | 'project-codex'
    | 'project-opencode'
    | 'global-xratu'
    | 'global-claude'
    | 'global-codex'
    | 'global-opencode'
    | 'engine-claude'
    | 'engine-codex'
    | 'engine-opencode'
    | 'engine-antigravity';

export interface DiscoveredSlashCommand {
    /** Canonical slash name without leading `/` (e.g. `review`, `git:commit`, `pr-comments`). */
    name: string;
    /** Optional alternative names (including Persian aliases). */
    aliases?: string[];
    description: string;
    descriptionFa?: string;
    argumentHint?: string;
    source: SlashCommandSource;
    engineId?: CliEngineId;
    filePath?: string;
    /** Optional execution mode hint from frontmatter (`ask` | `auto-edit` | `plan` | `full`). */
    mode?: ExecutionMode;
    /** When true and the matching CLI engine is active, pass `/name args` verbatim to the CLI. */
    passthrough?: boolean;
    /** Markdown prompt template body for custom `.md` / `opencode.json` commands. */
    template?: string;
}

const MAX_COMMAND_FILE_BYTES = 128_000;
const MAX_COMMANDS = 120;
const MAX_SCAN_DEPTH = 3;

function readTextFileCapped(filePath: string): string | null {
    let fd: number | undefined;
    try {
        fd = fs.openSync(filePath, 'r');
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size > MAX_COMMAND_FILE_BYTES) return null;
        const buf = Buffer.allocUnsafe(MAX_COMMAND_FILE_BYTES + 1);
        let read = 0;
        while (read < buf.length) {
            const n = fs.readSync(fd, buf, read, buf.length - read, read);
            if (n <= 0) break;
            read += n;
        }
        if (read > MAX_COMMAND_FILE_BYTES) return null;
        return buf.subarray(0, read).toString('utf8');
    } catch {
        return null;
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch { /* ignore */ }
        }
    }
}

export interface ParsedCommandMd {
    name?: string;
    aliases?: string[];
    description?: string;
    descriptionFa?: string;
    argumentHint?: string;
    mode?: ExecutionMode;
    body: string;
}

function unquoteScalar(raw: string): string {
    const v = raw.trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
        return v.slice(1, -1);
    }
    return v;
}

function parseInlineStringList(raw: string): string[] {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const inner = trimmed.startsWith('[') && trimmed.endsWith(']')
        ? trimmed.slice(1, -1)
        : trimmed;
    return inner
        .split(',')
        .map((part) => unquoteScalar(part).replace(/^\/+/, '').trim())
        .filter((part) => part.length > 0 && part.length <= 64);
}

function coerceExecutionMode(raw: string | undefined): ExecutionMode | undefined {
    const v = raw?.trim().toLowerCase();
    if (v === 'plan' || v === 'ask' || v === 'auto-edit' || v === 'full') return v;
    if (v === 'auto') return 'auto-edit';
    return undefined;
}

/** Parse YAML frontmatter + Markdown body from a custom command `.md` file. */
export function parseSlashCommandMd(raw: string): ParsedCommandMd {
    const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    if ((lines[0] ?? '').trim() !== '---') {
        return { body: text.trim() };
    }
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === '---') {
            end = i;
            break;
        }
    }
    if (end === -1) {
        return { body: text.trim() };
    }
    const parsed: ParsedCommandMd = { body: lines.slice(end + 1).join('\n').trim() };
    const frontLines = lines.slice(1, end);
    let collectingAliases = false;
    const aliases: string[] = [];

    for (const line of frontLines) {
        if (collectingAliases) {
            const bullet = /^\s*-\s+(.+)$/.exec(line);
            if (bullet) {
                const cleaned = unquoteScalar(bullet[1]).replace(/^\/+/, '').trim();
                if (cleaned && cleaned.length <= 64) aliases.push(cleaned);
                continue;
            }
            collectingAliases = false;
        }
        const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
        if (!m) continue;
        const key = m[1].toLowerCase();
        const rawValue = m[2].trim();
        if (key === 'aliases' || key === 'alias') {
            if (!rawValue) {
                collectingAliases = true;
            } else {
                aliases.push(...parseInlineStringList(rawValue));
            }
            continue;
        }
        const value = unquoteScalar(rawValue);
        if (!value) continue;
        if (key === 'name') {
            parsed.name = value.replace(/^\/+/, '').trim();
        } else if (key === 'description') {
            parsed.description = value.slice(0, 300);
        } else if (key === 'description-fa' || key === 'description_fa' || key === 'descriptionfa') {
            parsed.descriptionFa = value.slice(0, 300);
        } else if (key === 'argument-hint' || key === 'argument_hint' || key === 'args') {
            parsed.argumentHint = value.slice(0, 120);
        } else if (key === 'mode') {
            parsed.mode = coerceExecutionMode(value);
        }
    }
    if (aliases.length > 0) {
        parsed.aliases = [...new Set(aliases)].slice(0, 12);
    }
    return parsed;
}

function deriveDescription(parsed: ParsedCommandMd, fallbackName: string): string {
    if (parsed.description) return parsed.description;
    for (const line of parsed.body.split('\n')) {
        const cleaned = line.replace(/^#+\s*/, '').trim();
        if (cleaned) return cleaned.slice(0, 180);
    }
    return `Run /${fallbackName}`;
}

function isSafeCommandName(name: string): boolean {
    if (!name || name.length > 64) return false;
    if (/\s/.test(name)) return false;
    // Allow ASCII letters/digits/hyphens/underscores/colons/dots AND Persian/Unicode letters.
    return /^[\p{L}\p{N}][\p{L}\p{N}_:.-]*$/u.test(name);
}

function isContainedIn(candidate: string, rootReal: string): boolean {
    try {
        const candReal = fs.realpathSync(candidate);
        const rel = path.relative(rootReal, candReal);
        return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    } catch {
        return false;
    }
}

function scanCommandDir(
    baseDir: string,
    source: SlashCommandSource,
    engineId: CliEngineId | undefined,
    out: Map<string, DiscoveredSlashCommand>,
): void {
    let rootReal: string;
    try {
        rootReal = fs.realpathSync(baseDir);
        if (!fs.statSync(rootReal).isDirectory()) return;
    } catch {
        return;
    }

    const walk = (dir: string, prefix: string[], depth: number) => {
        if (depth > MAX_SCAN_DEPTH || out.size >= MAX_COMMANDS) return;
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (out.size >= MAX_COMMANDS) return;
            if (entry.name.startsWith('.')) continue;
            const fullPath = path.join(dir, entry.name);
            if (!isContainedIn(fullPath, rootReal)) continue;
            let isDir = entry.isDirectory();
            let isFile = entry.isFile();
            if (!isDir && !isFile && entry.isSymbolicLink()) {
                try {
                    const st = fs.statSync(fullPath);
                    isDir = st.isDirectory();
                    isFile = st.isFile();
                } catch {
                    continue;
                }
            }
            if (isDir) {
                walk(fullPath, [...prefix, entry.name], depth + 1);
                continue;
            }
            if (!isFile || !/\.md$/i.test(entry.name)) continue;
            const stem = entry.name.replace(/\.md$/i, '');
            const derivedName = [...prefix, stem].join(':');
            const raw = readTextFileCapped(fullPath);
            if (raw === null) continue;
            const parsed = parseSlashCommandMd(raw);
            if (!parsed.body) continue;
            const name = parsed.name && isSafeCommandName(parsed.name)
                ? parsed.name
                : derivedName;
            if (!isSafeCommandName(name)) continue;
            const key = name.toLowerCase();
            if (out.has(key)) continue;
            out.set(key, {
                name,
                ...(parsed.aliases?.length ? { aliases: parsed.aliases } : {}),
                description: deriveDescription(parsed, name),
                ...(parsed.descriptionFa ? { descriptionFa: parsed.descriptionFa } : {}),
                ...(parsed.argumentHint ? { argumentHint: parsed.argumentHint } : {}),
                source,
                ...(engineId ? { engineId } : {}),
                filePath: fullPath,
                ...(parsed.mode ? { mode: parsed.mode } : {}),
                passthrough: engineId === 'claude' || engineId === 'opencode',
                template: parsed.body.slice(0, 24_000),
            });
        }
    };

    walk(rootReal, [], 0);
}

/** Strip `//` and `/* ... *\/` comments from simple JSONC strings (preserving string literals). */
function stripJsoncComments(raw: string): string {
    let out = '';
    let inStr = false;
    let escaped = false;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        const next = raw[i + 1];
        if (inStr) {
            out += ch;
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inStr = false;
            }
            continue;
        }
        if (ch === '"') {
            inStr = true;
            out += ch;
            continue;
        }
        if (ch === '/' && next === '/') {
            while (i < raw.length && raw[i] !== '\n') i++;
            if (i < raw.length) out += '\n';
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
            i++;
            continue;
        }
        out += ch;
    }
    return out.replace(/,\s*([}\]])/g, '$1');
}

function scanOpenCodeJsonCommands(
    configFile: string,
    source: SlashCommandSource,
    out: Map<string, DiscoveredSlashCommand>,
): void {
    const raw = readTextFileCapped(configFile);
    if (!raw) return;
    let parsed: unknown;
    try {
        parsed = JSON.parse(stripJsoncComments(raw));
    } catch {
        return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const commandMap = (parsed as Record<string, unknown>).command;
    if (!commandMap || typeof commandMap !== 'object' || Array.isArray(commandMap)) return;
    for (const [rawName, val] of Object.entries(commandMap as Record<string, unknown>)) {
        if (out.size >= MAX_COMMANDS) break;
        const name = rawName.replace(/^\/+/, '').trim();
        if (!isSafeCommandName(name)) continue;
        const key = name.toLowerCase();
        if (out.has(key)) continue;
        if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
        const obj = val as Record<string, unknown>;
        const template = typeof obj.template === 'string' ? obj.template.trim() : '';
        const description = typeof obj.description === 'string' && obj.description.trim()
            ? obj.description.trim().slice(0, 300)
            : (template ? template.split('\n')[0].trim().slice(0, 180) : `OpenCode /${name}`);
        out.set(key, {
            name,
            description,
            source,
            engineId: 'opencode',
            filePath: configFile,
            passthrough: true,
            ...(template ? { template: template.slice(0, 24_000) } : {}),
        });
    }
}

/**
 * Curated native slash commands exposed by official CLI engines when active.
 * Commands that already exist as unified Xratu workbench actions (e.g. `/compact`,
 * `/review`, `/init`, `/plan`) stay integrated in the main catalog; commands here
 * surface engine-native capabilities (like Claude's `/pr-comments`, `/release-notes`,
 * `/insights`, `/security-review`, Codex's `/recap`, OpenCode's `/share`, `/redo`)
 * and pass through verbatim at the start of the prompt when that CLI engine is active.
 */
export const CLI_ENGINE_NATIVE_SLASH_COMMANDS: Readonly<Record<CliEngineId, readonly DiscoveredSlashCommand[]>> = {
    claude: [
        {
            name: 'pr-comments',
            aliases: ['نظرات-pr'],
            description: 'Fetch and address GitHub pull request review comments (Claude Code)',
            descriptionFa: 'دریافت و رسیدگی به نظرات پول ریکوئست گیت هاب (Claude Code)',
            argumentHint: '[pr-number]',
            source: 'engine-claude',
            engineId: 'claude',
            passthrough: true,
        },
        {
            name: 'release-notes',
            aliases: ['یادداشت-انتشار'],
            description: 'Inspect recent changes and draft structured release notes (Claude Code)',
            descriptionFa: 'بررسی تغییرات اخیر و نوشتن یادداشت انتشار (Claude Code)',
            source: 'engine-claude',
            engineId: 'claude',
            passthrough: true,
        },
        {
            name: 'insights',
            aliases: ['تحلیل-جلسات'],
            description: 'Generate workflow insights from recent Claude Code sessions',
            descriptionFa: 'تحلیل الگوی کار و پیشنهاد بهبود در نشست های Claude Code',
            source: 'engine-claude',
            engineId: 'claude',
            passthrough: true,
        },
        {
            name: 'simplify',
            aliases: ['ساده-سازی'],
            description: 'Review changed code for reuse, clarity, and efficiency (Claude Code)',
            descriptionFa: 'بررسی کدهای تغییر یافته برای ساده سازی و خوانایی بیشتر (Claude Code)',
            source: 'engine-claude',
            engineId: 'claude',
            passthrough: true,
        },
        {
            name: 'batch',
            aliases: ['دسته-ای'],
            description: 'Plan and run a large parallel codebase migration (Claude Code)',
            descriptionFa: 'برنامه ریزی و اجرای تغییرات گسترده به صورت موازی (Claude Code)',
            argumentHint: '<instruction>',
            source: 'engine-claude',
            engineId: 'claude',
            passthrough: true,
        },
    ],
    codex: [
        {
            name: 'codex-review',
            aliases: ['بازبینی-کدکس'],
            description: 'Run Codex native code review on your current branch changes',
            descriptionFa: 'اجرای بازبینی بومی Codex روی تغییرات برنچ فعلی',
            argumentHint: '[base-branch]',
            source: 'engine-codex',
            engineId: 'codex',
            passthrough: true,
            template: 'Review my current git changes carefully against the base branch, focusing on correctness, regressions, edge cases, and missing tests. $ARGUMENTS',
        },
        {
            name: 'codex-init',
            description: 'Generate or refine repository AGENTS.md with Codex conventions',
            descriptionFa: 'ساخت یا تکمیل فایل AGENTS.md با الگوی Codex',
            source: 'engine-codex',
            engineId: 'codex',
            passthrough: true,
            template: '/init $ARGUMENTS',
        },
    ],
    opencode: [
        {
            name: 'share',
            aliases: ['اشتراک'],
            description: 'Create a shareable OpenCode session link (OpenCode CLI)',
            descriptionFa: 'ساخت لینک اشتراک گذاری نشست در OpenCode',
            source: 'engine-opencode',
            engineId: 'opencode',
            passthrough: true,
        },
        {
            name: 'redo',
            aliases: ['انجام-دوباره'],
            description: 'Re-apply the last undone OpenCode edit step (OpenCode CLI)',
            descriptionFa: 'اعمال دوباره آخرین تغییر برگردانده شده در OpenCode',
            source: 'engine-opencode',
            engineId: 'opencode',
            passthrough: true,
        },
    ],
    antigravity: [
        {
            name: 'plan',
            aliases: ['برنامه'],
            description: 'Start Antigravity native planning mode (/plan)',
            descriptionFa: 'شروع حالت برنامه ریزی بومی Antigravity',
            source: 'engine-antigravity',
            engineId: 'antigravity',
            passthrough: true,
        },
        {
            name: 'goal',
            aliases: ['هدف'],
            description: 'Run an autonomous Antigravity native goal (/goal <objective>)',
            descriptionFa: 'اجرای هدف خودکار در Antigravity',
            argumentHint: '<objective>',
            source: 'engine-antigravity',
            engineId: 'antigravity',
            passthrough: true,
        },
        {
            name: 'compact',
            aliases: ['فشرده'],
            description: 'Summarize the Antigravity session context (/compact)',
            descriptionFa: 'خلاصه سازی متن گفتگوی Antigravity',
            source: 'engine-antigravity',
            engineId: 'antigravity',
            passthrough: true,
        },
    ],
};

/**
 * Discover custom project/global Markdown slash commands across Xratu, Claude Code,
 * Codex, and OpenCode, plus native slash commands for the active CLI engine
 * (including any live runtime-discovered commands from Claude's `system.init`).
 */
export function discoverSlashCommands(opts: {
    workspaceRoot?: string;
    homedir?: string;
    activeEngine?: DesktopEngineId;
    liveEngineCommands?: Partial<Record<CliEngineId, readonly string[]>>;
}): DiscoveredSlashCommand[] {
    const home = opts.homedir ?? os.homedir();
    const map = new Map<string, DiscoveredSlashCommand>();

    if (opts.workspaceRoot) {
        scanCommandDir(path.join(opts.workspaceRoot, '.xratu', 'commands'), 'project-xratu', undefined, map);
        scanCommandDir(path.join(opts.workspaceRoot, '.claude', 'commands'), 'project-claude', 'claude', map);
        scanCommandDir(path.join(opts.workspaceRoot, '.codex', 'prompts'), 'project-codex', 'codex', map);
        scanCommandDir(path.join(opts.workspaceRoot, '.opencode', 'commands'), 'project-opencode', 'opencode', map);
        scanCommandDir(path.join(opts.workspaceRoot, '.opencode', 'command'), 'project-opencode', 'opencode', map);
        scanOpenCodeJsonCommands(path.join(opts.workspaceRoot, 'opencode.json'), 'project-opencode', map);
        scanOpenCodeJsonCommands(path.join(opts.workspaceRoot, 'opencode.jsonc'), 'project-opencode', map);
    }

    scanCommandDir(path.join(home, '.xratu', 'commands'), 'global-xratu', undefined, map);
    scanCommandDir(path.join(home, '.claude', 'commands'), 'global-claude', 'claude', map);
    scanCommandDir(path.join(home, '.codex', 'prompts'), 'global-codex', 'codex', map);
    const openCodeConfigDir = path.join(home, '.config', 'opencode');
    scanCommandDir(path.join(openCodeConfigDir, 'commands'), 'global-opencode', 'opencode', map);
    scanCommandDir(path.join(openCodeConfigDir, 'command'), 'global-opencode', 'opencode', map);
    scanOpenCodeJsonCommands(path.join(openCodeConfigDir, 'opencode.json'), 'global-opencode', map);
    scanOpenCodeJsonCommands(path.join(openCodeConfigDir, 'opencode.jsonc'), 'global-opencode', map);

    const active = opts.activeEngine;
    if (active && active !== 'xratu') {
        for (const cmd of CLI_ENGINE_NATIVE_SLASH_COMMANDS[active]) {
            const key = cmd.name.toLowerCase();
            if (!map.has(key)) map.set(key, cmd);
        }
        const live = opts.liveEngineCommands?.[active] ?? [];
        const source: SlashCommandSource = active === 'claude'
            ? 'engine-claude'
            : active === 'codex'
                ? 'engine-codex'
                : active === 'antigravity'
                    ? 'engine-antigravity'
                    : 'engine-opencode';
        for (const rawName of live) {
            const name = rawName.replace(/^\/+/, '').trim();
            if (!isSafeCommandName(name)) continue;
            const key = name.toLowerCase();
            if (map.has(key)) continue;
            map.set(key, {
                name,
                description: `Native ${active} command /${name}`,
                descriptionFa: `دستور بومی ${active} (/${name})`,
                source,
                engineId: active,
                passthrough: true,
            });
        }
    }

    return [...map.values()].slice(0, MAX_COMMANDS);
}

/**
 * Expand a Markdown slash-command template using Claude Code / Codex / OpenCode
 * placeholder conventions: `$ARGUMENTS`, `{{args}}`, and positional `$1`..`$9`.
 * If the template contains no placeholder and arguments were supplied, appends them.
 */
export function expandSlashCommandTemplate(template: string, rawArgs: string): string {
    const args = rawArgs.trim();
    const positional = args ? (args.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((tok) => unquoteScalar(tok)) : [];
    let replaced = false;
    let out = template
        .replace(/\$ARGUMENTS\b|\{\{\s*args\s*\}\}/gi, () => {
            replaced = true;
            return args;
        })
        .replace(/\$([1-9])\b/g, (_match, digit: string) => {
            replaced = true;
            return positional[Number(digit) - 1] ?? '';
        });
    if (!replaced && args) {
        out = `${out.trimEnd()}\n\n${args}`;
    }
    return out.trim();
}
