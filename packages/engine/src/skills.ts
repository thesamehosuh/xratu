/**
 * Agent Skills (https://agentskills.io) - cross-harness discovery, loading,
 * creation, and safe deletion.
 *
 * Ported from ~/Projects/xratu/src/skills.ts@3c14c42 and extended to also scan
 * `.codex/skills` (project + global) and `~/.xratu/skills` (global), plus
 * `$skill-name` prompt mention extraction for desktop composer invocation.
 *
 * Discovery priority (highest wins):
 *   1. <workspaceRoot>/.xratu/skills/<name>/SKILL.md   (project-xratu)
 *   2. <workspaceRoot>/.agents/skills/<name>/SKILL.md  (project-agents)
 *   3. <workspaceRoot>/.claude/skills/<name>/SKILL.md  (project-claude)
 *   4. <workspaceRoot>/.codex/skills/<name>/SKILL.md   (project-codex)
 *   5. <homedir>/.xratu/skills/<name>/SKILL.md         (global-xratu)
 *   6. <homedir>/.agents/skills/<name>/SKILL.md        (global-agents)
 *   7. <homedir>/.claude/skills/<name>/SKILL.md        (global-claude)
 *   8. <homedir>/.codex/skills/<name>/SKILL.md         (global-codex)
 *   9. Skills shipped with the application                     (builtin)
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { looksBinary } from './tooling/paths';

function isStrictlyWithin(root: string, target: string): boolean {
    const rel = path.relative(root, target);
    return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export const BUILTIN_SKILL_PREFIX = 'builtin://';
const bundledSkillsRoot = path.join(__dirname, 'bundled-skills');

export const SKILL_FILE = 'SKILL.md';
export const MAX_BODY_CHARS = 32_000;
export const MAX_NAME_CHARS = 64;
export const MAX_DESCRIPTION_CHARS = 1024;
export const MAX_RESOURCE_CHARS = 80_000;
export const MAX_RAW_FILE_BYTES = 1_000_000;

function readTextFileCapped(filePath: string): string | null {
    let fd: number | undefined;
    try {
        fd = fs.openSync(filePath, 'r');
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size > MAX_RAW_FILE_BYTES) return null;
        const buffer = Buffer.allocUnsafe(MAX_RAW_FILE_BYTES + 1);
        let read = 0;
        while (read < buffer.length) {
            const n = fs.readSync(fd, buffer, read, buffer.length - read, read);
            if (n <= 0) break;
            read += n;
        }
        if (read > MAX_RAW_FILE_BYTES) return null;
        return buffer.subarray(0, read).toString('utf-8');
    } catch {
        return null;
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch { /* best effort */ }
        }
    }
}

export type SkillSource =
    | 'project-xratu'
    | 'project-agents'
    | 'project-claude'
    | 'project-codex'
    | 'global-xratu'
    | 'global-agents'
    | 'global-claude'
    | 'global-codex'
    | 'builtin';

export function skillId(source: SkillSource, name: string): string {
    return `${source}:${name}`;
}

export interface DiscoveredSkill {
    name: string;
    description: string;
    dirPath: string;
    source: SkillSource;
    bodyChars: number;
    error?: string;
    renamedFrom?: string;
    shadowed?: boolean;
}

export interface ParsedSkillMd {
    name?: string;
    description?: string;
    body: string;
}

export const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function parseSkillMd(raw: string): ParsedSkillMd {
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
    const parsed: ParsedSkillMd = { body: lines.slice(end + 1).join('\n').trim() };
    for (let index = 1; index < end; index++) {
        const line = lines[index];
        const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
        if (!m) continue;
        const key = m[1];
        let value = m[2].trim();
        if (key === 'description' && /^[>|][-+]?$/.test(value)) {
            const description: string[] = [];
            while (index + 1 < end && /^(?:\s|$)/.test(lines[index + 1])) {
                description.push(lines[++index].trim());
            }
            value = description.join(' ').trim();
        }
        if (value.length >= 2
            && ((value.startsWith('"') && value.endsWith('"'))
                || (value.startsWith("'") && value.endsWith("'")))) {
            value = value.slice(1, -1);
        }
        if (/^[>|&*!%@`]/.test(value) || /^-\s/.test(value)) continue;
        if (value === '') continue;
        if (key === 'name' || key === 'description') {
            parsed[key] = value;
        }
    }
    return parsed;
}

function validateSkillName(name: string | undefined, dirName: string): string | null {
    if (name === undefined || name === '') return 'name is missing';
    if (name.length > MAX_NAME_CHARS) return `name exceeds ${MAX_NAME_CHARS} characters`;
    if (!NAME_RE.test(name)) return `name "${name}" is invalid (lowercase alphanumeric with single hyphens)`;
    if (name !== dirName) return `name "${name}" does not match the directory name "${dirName}"`;
    return null;
}

function readSkillFile(skillDir: string): ParsedSkillMd | null {
    const raw = readTextFileCapped(path.join(skillDir, SKILL_FILE));
    return raw === null ? null : parseSkillMd(raw);
}

function scanSkillDir(
    baseDir: string,
    source: SkillSource,
    out: Map<string, DiscoveredSkill>,
    validNames: Set<string>,
    shadowed: DiscoveredSkill[],
    includeName?: (name: string) => boolean,
): void {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        if (entry.name.startsWith('.') || (includeName && !includeName(entry.name))) continue;
        let dirName = entry.name;
        let skillDir = path.join(baseDir, dirName);
        let isDir = entry.isDirectory();
        if (!isDir && entry.isSymbolicLink()) {
            try {
                isDir = fs.statSync(skillDir).isDirectory();
            } catch {
                isDir = false;
            }
        }
        if (!isDir) continue;
        if (!fs.existsSync(path.join(skillDir, SKILL_FILE))) continue;
        const parsed = readSkillFile(skillDir);

        const previous = out.get(dirName);
        const isShadowed = validNames.has(dirName);
        const dirPath = source === 'builtin' ? `${BUILTIN_SKILL_PREFIX}${dirName}` : skillDir;
        if (!parsed) {
            const entryOut: DiscoveredSkill = {
                name: dirName,
                description: '',
                dirPath,
                source,
                bodyChars: 0,
                error: `${SKILL_FILE} is not readable`,
                ...(isShadowed ? { shadowed: true } : {}),
            };
            if (isShadowed) shadowed.push(entryOut);
            else out.set(dirName, entryOut);
            continue;
        }
        const nameError = validateSkillName(parsed.name, dirName);
        const description = (parsed.description ?? '').trim();
        const error = nameError
            ?? (description ? undefined : 'description is missing')
            ?? (description.length > MAX_DESCRIPTION_CHARS
                ? `description exceeds ${MAX_DESCRIPTION_CHARS} characters`
                : undefined);
        const entryOut: DiscoveredSkill = {
            name: dirName,
            description: description.slice(0, MAX_DESCRIPTION_CHARS),
            dirPath,
            source,
            bodyChars: parsed.body.length,
            ...(error ? { error } : {}),
            ...(isShadowed ? { shadowed: true } : {}),
        };
        if (error) {
            if (isShadowed) shadowed.push(entryOut);
            else {
                if (previous) shadowed.push(previous);
                out.set(dirName, entryOut);
            }
            continue;
        }
        if (isShadowed) {
            shadowed.push(entryOut);
        } else {
            if (previous) shadowed.push(previous);
            out.set(dirName, entryOut);
            validNames.add(dirName);
        }
    }
}

export function skillSearchRoots(opts?: { workspaceRoot?: string; homedir?: string }): Array<{ dir: string; source: SkillSource }> {
    const home = opts?.homedir ?? os.homedir();
    const roots: Array<{ dir: string; source: SkillSource }> = [];
    if (opts?.workspaceRoot) {
        roots.push(
            { dir: path.join(opts.workspaceRoot, '.xratu', 'skills'), source: 'project-xratu' },
            { dir: path.join(opts.workspaceRoot, '.agents', 'skills'), source: 'project-agents' },
            { dir: path.join(opts.workspaceRoot, '.claude', 'skills'), source: 'project-claude' },
            { dir: path.join(opts.workspaceRoot, '.codex', 'skills'), source: 'project-codex' },
        );
    }
    roots.push(
        { dir: path.join(home, '.xratu', 'skills'), source: 'global-xratu' },
        { dir: path.join(home, '.agents', 'skills'), source: 'global-agents' },
        { dir: path.join(home, '.claude', 'skills'), source: 'global-claude' },
        { dir: path.join(home, '.codex', 'skills'), source: 'global-codex' },
    );
    return roots;
}

interface SkillDiscoveryOptions {
    workspaceRoot?: string;
    homedir?: string;
    preferBundled?: ReadonlySet<string>;
}

export function discoverSkills(opts?: SkillDiscoveryOptions): DiscoveredSkill[] {
    const found = new Map<string, DiscoveredSkill>();
    const validNames = new Set<string>();
    const shadowed: DiscoveredSkill[] = [];
    const roots = skillSearchRoots(opts);
    for (const root of roots.filter(({ source }) => source.startsWith('project-'))) {
        scanSkillDir(root.dir, root.source, found, validNames, shadowed);
    }
    const preferred = opts?.preferBundled;
    if (preferred?.size) {
        scanSkillDir(bundledSkillsRoot, 'builtin', found, validNames, shadowed, name => preferred.has(name));
    }
    for (const root of roots.filter(({ source }) => source.startsWith('global-'))) {
        scanSkillDir(root.dir, root.source, found, validNames, shadowed);
    }
    scanSkillDir(bundledSkillsRoot, 'builtin', found, validNames, shadowed, name => !preferred?.has(name));
    const skills = [
        ...Array.from(found.values()).sort((a, b) => a.name.localeCompare(b.name)),
        ...shadowed,
    ];
    return skills;
}

export function listableSkills(
    skills: DiscoveredSkill[],
    disabledIds?: ReadonlySet<string>,
): DiscoveredSkill[] {
    return skills.filter((s) => !s.error && !s.shadowed
        && !(disabledIds?.has(skillId(s.source, s.name)) || disabledIds?.has(s.name)));
}

export function buildSkillToolDescription(skills: DiscoveredSkill[]): string {
    if (skills.length === 0) return '';
    const escapeXmlText = (s: string): string =>
        s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const entries = skills.map((s) =>
        `  <skill>\n    <name>${escapeXmlText(s.name)}</name>\n    <description>${escapeXmlText(s.description.replace(/[\u0000-\u001f]/g, ' '))}</description>\n  </skill>`,
    ).join('\n');
    return [
        'Load the full instructions of an Agent Skill when the current task matches one.',
        'The instructions arrive as tool output; follow them for the task at hand.',
        'A skill may bundle extra files (scripts, references, templates) next to its SKILL.md. Read one with skill({ name, resource: "relative/path/from/SKILL.md" }) - resource paths stay inside the skill directory; traversal outside it is rejected.',
        'Available skills:',
        '<available_skills>',
        entries,
        '</available_skills>',
    ].join('\n');
}

export function buildSkillToolSchema(skills: DiscoveredSkill[]): Record<string, unknown> {
    return {
        type: 'object',
        properties: {
            name: {
                type: 'string',
                description: 'Skill name from <available_skills>',
                enum: skills.map((s) => s.name),
            },
            resource: {
                type: 'string',
                description: 'Optional: read a bundled file instead of the skill instructions, path relative to the skill directory (e.g. "references/guide.md")',
            },
        },
        required: ['name'],
    };
}

function resolveSkillDirectory(dirPath: string): string | null {
    if (!dirPath.startsWith(BUILTIN_SKILL_PREFIX)) return dirPath;
    const name = dirPath.slice(BUILTIN_SKILL_PREFIX.length);
    return NAME_RE.test(name) ? path.join(bundledSkillsRoot, name) : null;
}

export function readSkillBody(dirPath: string): string | null {
    const raw = readSkillRaw(dirPath);
    if (raw === null) return null;
    const body = parseSkillMd(raw).body;
    if (body.length > MAX_BODY_CHARS) {
        return body.slice(0, MAX_BODY_CHARS) + '\n… (skill body truncated)';
    }
    return body;
}

export function readSkillRaw(dirPath: string): string | null {
    const directory = resolveSkillDirectory(dirPath);
    return directory ? readTextFileCapped(path.join(directory, SKILL_FILE)) : null;
}

export function skillDirectoryDisplayPath(dirPath: string, workspaceRoot: string | undefined): string | null {
    if (!workspaceRoot) return null;
    let rel: string;
    try {
        rel = path.relative(workspaceRoot, dirPath);
    } catch {
        return null;
    }
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join('/');
}

export type SkillResolution =
    | { status: 'ok'; skill: DiscoveredSkill }
    | { status: 'disabled' }
    | { status: 'missing' };

export function resolveSkillForRun(
    workspaceRoot: string | undefined,
    name: string,
    disabledIds?: ReadonlySet<string>,
    homedir?: string,
    preferBundled?: ReadonlySet<string>,
): SkillResolution {
    try {
        const match = discoverSkills({ workspaceRoot, homedir, preferBundled })
            .find((s) => s.name === name && !s.error && !s.shadowed);
        if (!match) return { status: 'missing' };
        if (disabledIds
            && (disabledIds.has(skillId(match.source, match.name)) || disabledIds.has(match.name))) {
            return { status: 'disabled' };
        }
        return { status: 'ok', skill: match };
    } catch {
        return { status: 'missing' };
    }
}

export function readSkillResource(dirPath: string, resourceRel: string): string | null {
    const directory = resolveSkillDirectory(dirPath);
    if (!directory || !resourceRel || path.isAbsolute(resourceRel)) return null;
    const base = path.resolve(directory);
    let full: string;
    try {
        full = path.resolve(base, resourceRel);
    } catch {
        return null;
    }
    const rel = path.relative(base, full);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    try {
        const realDir = fs.realpathSync(base);
        const real = fs.realpathSync(full);
        const realRel = path.relative(realDir, real);
        if (realRel.startsWith('..') || path.isAbsolute(realRel)) return null;
        if (!fs.statSync(real).isFile()) return null;
        // Guard against binary files (images, archives, executables) bundled in a skill directory.
        const fd = fs.openSync(real, 'r');
        try {
            const probe = Buffer.alloc(4096);
            const n = fs.readSync(fd, probe, 0, probe.length, 0);
            if (looksBinary(probe.subarray(0, n))) return null;
        } finally {
            fs.closeSync(fd);
        }
        let text = readTextFileCapped(real);
        if (text === null) return null;
        if (text.length > MAX_RESOURCE_CHARS) {
            text = text.slice(0, MAX_RESOURCE_CHARS) + '\n… (resource truncated)';
        }
        return text;
    } catch {
        return null;
    }
}

/** Extract explicit `$skill-name` tokens from a user prompt. */
export function extractMentionedSkillNames(prompt: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const re = /(?:^|[\s(])\$([a-z0-9]+(?:-[a-z0-9]+)*)(?=$|[\s,.;:!?)\]])/g;
    for (const match of prompt.matchAll(re)) {
        const name = match[1];
        if (name && name.length <= MAX_NAME_CHARS && !seen.has(name)) {
            seen.add(name);
            out.push(name);
            if (out.length >= 6) break;
        }
    }
    return out;
}

async function resolveContainedSkillsDir(
    targetDir: string,
    opts?: { workspaceRoot?: string; homedir?: string },
): Promise<string | null> {
    if (targetDir.startsWith(BUILTIN_SKILL_PREFIX)) return null;
    let targetStat: fs.Stats;
    let realTarget: string;
    try {
        targetStat = await lstat(targetDir);
        if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) return null;
        realTarget = await realpath(targetDir);
    } catch {
        return null;
    }
    const wsReal = opts?.workspaceRoot ? await realpath(opts.workspaceRoot).catch(() => null) : null;
    const homeReal = await realpath(opts?.homedir ?? os.homedir()).catch(() => null);
    for (const { dir, source } of skillSearchRoots(opts)) {
        const allowedParent = source.startsWith('project-') ? wsReal : homeReal;
        if (!allowedParent) continue;
        let realBase: string;
        try {
            realBase = await realpath(dir);
        } catch {
            continue;
        }
        if (!isStrictlyWithin(allowedParent, realBase)) continue;
        if (isStrictlyWithin(realBase, realTarget)) {
            return realTarget;
        }
    }
    return null;
}

/** Verify a directory lives strictly inside one of the known skills roots. */
export async function isKnownSkillsPath(
    targetDir: string,
    opts?: { workspaceRoot?: string; homedir?: string },
): Promise<boolean> {
    return (await resolveContainedSkillsDir(targetDir, opts)) !== null;
}

export async function writableSkillRoot(opts: {
    scope: 'project' | 'global';
    workspaceRoot?: string;
    homedir?: string;
}): Promise<string> {
    const rawAllowedRoot = opts.scope === 'project'
        ? (opts.workspaceRoot ?? null)
        : (opts.homedir ?? os.homedir());
    if (!rawAllowedRoot) throw new Error('A project folder is required for project skills.');
    const allowedRoot = await realpath(rawAllowedRoot);
    const xratuDir = path.join(allowedRoot, '.xratu');
    try {
        const st = await lstat(xratuDir);
        if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new Error('Refusing to create skill inside a symlinked .xratu directory.');
        }
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const baseRoot = path.join(xratuDir, 'skills');
    try {
        const st = await lstat(baseRoot);
        if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new Error('Refusing to create skill inside a symlinked skills directory.');
        }
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    await mkdir(baseRoot, { recursive: true });
    const realBaseRoot = await realpath(baseRoot);
    if (!isStrictlyWithin(allowedRoot, realBaseRoot)) {
        throw new Error('Refusing to create skill outside the allowed root.');
    }
    return realBaseRoot;
}

/** Create a new skill scaffold (`SKILL.md`) in `.xratu/skills/<name>` (project)
 *  or `~/.xratu/skills/<name>` (global). Exclusive-create: refuses overwriting an existing skill. */
export async function createSkillScaffold(opts: {
    name: string;
    description: string;
    body?: string;
    scope: 'project' | 'global';
    workspaceRoot?: string;
    homedir?: string;
}): Promise<{ dirPath: string; filePath: string }> {
    const cleanName = opts.name.trim().toLowerCase();
    if (!NAME_RE.test(cleanName) || cleanName.length > MAX_NAME_CHARS) {
        throw new Error('Skill name must be lowercase alphanumeric with single hyphens.');
    }
    const cleanDesc = opts.description.replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_DESCRIPTION_CHARS);
    if (!cleanDesc) {
        throw new Error('Skill description is required.');
    }
    const realBaseRoot = await writableSkillRoot(opts);
    const skillDir = path.join(realBaseRoot, cleanName);
    await mkdir(skillDir);
    const body = (opts.body ?? '').trim() || `# ${cleanName}\n\nDescribe the workflow, checks, and constraints this skill should follow.\n`;
    const quotedDesc = JSON.stringify(cleanDesc);
    const content = `---\nname: ${cleanName}\ndescription: ${quotedDesc}\n---\n\n${body}\n`;
    const filePath = path.join(skillDir, SKILL_FILE);
    await writeFile(filePath, content, { encoding: 'utf8', flag: 'wx' });
    return { dirPath: skillDir, filePath };
}

/** Update an existing SKILL.md inside a verified known skills root. */
export async function saveSkillContent(
    dirPath: string,
    rawContent: string,
    opts?: { workspaceRoot?: string; homedir?: string },
): Promise<boolean> {
    const realDir = await resolveContainedSkillsDir(dirPath, opts);
    if (!realDir) return false;
    const filePath = path.join(realDir, SKILL_FILE);
    try {
        const st = await lstat(filePath);
        if (st.isSymbolicLink() || !st.isFile()) return false;
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    const tempPath = path.join(realDir, `.${SKILL_FILE}-${crypto.randomUUID()}.tmp`);
    try {
        if (Buffer.byteLength(rawContent, 'utf8') > MAX_RAW_FILE_BYTES) throw new Error('Skill exceeds UTF-8 byte limit');
        await writeFile(tempPath, rawContent, { encoding: 'utf8', flag: 'wx' });
        await rename(tempPath, filePath);
    } catch (err) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        throw err;
    }
    return true;
}

/** Delete a skill folder inside a verified known skills root. */
export async function deleteSkillDir(
    dirPath: string,
    opts?: { workspaceRoot?: string; homedir?: string },
): Promise<boolean> {
    const realDir = await resolveContainedSkillsDir(dirPath, opts);
    if (!realDir) return false;
    await rm(realDir, { recursive: true, force: true });
    return true;
}

export function sha256Hex(text: string): string {
    return crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
}
