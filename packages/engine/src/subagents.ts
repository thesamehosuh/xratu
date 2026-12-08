/**
 * Sub-sessions / Subagents: named, reusable agent profiles that the local
 * runtime can delegate a self-contained task to. Each delegated agent runs as
 * a durable child session with its own fresh context, optional model/effort
 * override, and optional isolated Git worktree.
 *
 * Ported and upgraded from ~/Projects/xratu/src/subagents.ts@3c14c42.
 * Pure Node (zero Electron/VS Code imports).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readBoundedFileSync } from './tooling/boundedRead';
import { USER_QUESTION_TOOL_NAME } from './tooling/userQuestion';
import { SECRET_REQUEST_TOOL_NAME } from './tooling/secretRequest';
import type { CliEngineId } from './engines/cliEngines';

export const SUBAGENT_TOOL_NAME = 'task';

export const SESSION_CONTROL_TOOLS = new Set([
    'update_task_list', 'exit_plan_mode', 'link_pull_request', 'watch_pull_request',
    'spawn_agent', 'send_agent', 'inspect_agents', 'wait_agents', 'stop_agent', 'list_agent_targets',
    'process', 'process_input',
]);

export const DEFAULT_SUBAGENT_ROUNDS = 50;
export const MAX_SUBAGENT_DEFINITIONS = 32;

const MAX_NAME_CHARS = 64;
const MAX_DESCRIPTION_CHARS = 600;
const MAX_PROMPT_CHARS = 20_000;
const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export type SubagentIsolation = 'shared' | 'worktree';
export const SUBAGENT_ENGINES = ['xratu', 'codex', 'claude', 'opencode', 'antigravity'] as const satisfies readonly ('xratu' | CliEngineId)[];
export interface SubagentTarget {
    engine?: (typeof SUBAGENT_ENGINES)[number];
    connectionId?: string;
}

export interface SubagentTargetQuery extends SubagentTarget {
    offset?: number;
}

export type SubagentSource =
    | 'builtin'
    | 'project-xratu'
    | 'project-agents'
    | 'project-claude'
    | 'global-xratu'
    | 'global-agents'
    | 'global-claude';

export interface SubagentDefinition {
    name: string;
    description: string;
    prompt: string;
    tools?: string[];
    maxRounds?: number;
    model?: string;
    reasoningEffort?: string;
    target?: SubagentTarget;
    isolation?: SubagentIsolation;
    source: SubagentSource;
    filePath?: string;
    error?: string;
    warning?: string;
}

export interface SubagentRunRequest {
    subagentType: string;
    description: string;
    prompt: string;
    taskId?: string;
    model?: string;
    reasoningEffort?: string;
    target?: SubagentTarget;
    isolation?: SubagentIsolation;
    background?: boolean;
    onOutput?: (chunk: string) => void;
    parentCallId?: string;
}

export interface SubagentRunner {
    run(request: SubagentRunRequest): Promise<{ output: string; isError?: boolean }>;
    create?(profile: string, prompt: string, receipt: string, options?: {
        model?: string;
        reasoningEffort?: string;
        target?: SubagentTarget;
        isolation?: SubagentIsolation;
    }): Promise<string>;
    configureChild?(sessionId: string, patch: { model?: string; effort?: string; rounds: number; revision: number }): Promise<void>;
    report?(sessionId: string): Promise<import('./sessions/types').SessionResult>;
    acknowledgeCommitted?(ids: string[]): Promise<void>;
    wait?(sessionIds: string[], signal?: AbortSignal): Promise<import('./sessions/types').ChildSession[]>;
    sessions?(): Promise<import('./sessions/types').ChildSession[]>;
    send?(sessionId: string, text: string, receipt: string): Promise<void>;
    stop?(sessionId: string): Promise<void>;
    stopAll?(): Promise<void>;
    targets?(query: SubagentTargetQuery): Promise<unknown>;
}

export function builtinSubagents(): SubagentDefinition[] {
    return [
        {
            name: 'explore',
            description: 'Strictly read-only codebase research using file search and web evidence. Reports findings with file references. No shell, writes, or external mutation tools.',
            prompt: [
                'You are a codebase research sub-session. Investigate the workspace and answer the task you were given with evidence: file paths and line numbers for every claim.',
                'You do not modify the workspace: no edits, no writes, no installs, no commits. Gather facts from files, searches and (if needed) the web, then report.',
                'You cannot run shell commands. Ask the parent to use the verify profile when a finding requires executing tests or commands.',
                'Prefer targeted searches over reading whole files.',
            ].join(' '),
            tools: [
                'read_file', 'view_image', 'grep_search', 'glob_search', 'list_files',
                'web_search', 'fetch_url', 'skill',
            ],
            source: 'builtin',
        },
        {
            name: 'verify',
            description: 'Verify findings with tests, builds and commands. Commands remain approval-gated and may write build artifacts. Holds the shared workspace writer slot (or its own worktree when isolation="worktree").',
            prompt: 'Verify the assigned claims using targeted tests and commands. Report exact outcomes and limitations. Do not change product source or expand the task.',
            tools: ['read_file', 'grep_search', 'glob_search', 'list_files', 'run_terminal_command'],
            source: 'builtin',
        },
        {
            name: 'general',
            description: 'General-purpose sub-session for multi-step work: inspects the workspace, makes edits, runs commands and verifies results. Supports isolation="worktree" for parallel edits.',
            prompt: [
                'You are a general-purpose coding sub-session. Complete the task you were given on your own: inspect the relevant code, make the changes (or gather the answers), and verify the result before finishing.',
                'Keep the work scoped to the task; do not wander into unrelated refactors.',
            ].join(' '),
            source: 'builtin',
        },
    ];
}

export interface ParsedSubagentMd {
    error?: string;
    name?: string;
    description?: string;
    tools?: string[];
    maxRounds?: number;
    model?: string;
    reasoningEffort?: string;
    isolation?: SubagentIsolation;
    prompt: string;
}

export function parseSubagentDefinition(raw: string): ParsedSubagentMd {
    const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    if ((lines[0] ?? '').trim() !== '---') {
        return { prompt: text.trim() };
    }
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === '---') {
            end = i;
            break;
        }
    }
    if (end === -1) {
        return { prompt: text.trim() };
    }
    const parsed: ParsedSubagentMd = { prompt: lines.slice(end + 1).join('\n').trim() };
    for (const line of lines.slice(1, end)) {
        const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
        if (!m) continue;
        const key = m[1];
        let value = m[2].trim();
        if (key === 'tools' && (!value || /^[>|&*!%@`[{]/.test(value))) {
            parsed.error = 'tools: use a nonempty comma-separated list of supported tool names';
            continue;
        }
        if (value.length >= 2
            && ((value.startsWith('"') && value.endsWith('"'))
                || (value.startsWith("'") && value.endsWith("'")))) {
            value = value.slice(1, -1);
        }
        if (/^[>|&*!%@`]/.test(value) || /^-\s/.test(value)) {
            continue;
        }
        if (value === '') {
            continue;
        }
        if (key === 'name' || key === 'description' || key === 'model') {
            parsed[key] = value;
        } else if (key === 'tools') {
            const names = value.split(',').map((s) => s.trim()).filter(Boolean);
            if (names.length > 0) parsed.tools = names;
        } else if (key === 'reasoning_effort' || key === 'reasoningEffort') {
            parsed.reasoningEffort = value;
        } else if (key === 'isolation') {
            if (value === 'worktree' || value === 'shared') parsed.isolation = value;
        } else if (key === 'max_rounds' || key === 'maxRounds') {
            const n = Number.parseInt(value, 10);
            if (Number.isFinite(n) && n > 0) parsed.maxRounds = n;
        }
    }
    return parsed;
}

function readCapped(filePath: string): string | null {
    try {
        const maxChars = MAX_PROMPT_CHARS + 4000;
        const maxBytes = maxChars * 4;
        const raw = readBoundedFileSync(filePath, maxBytes).subarray(0, maxBytes).toString('utf8');
        return raw.length > maxChars ? raw.slice(0, maxChars) : raw;
    } catch {
        return null;
    }
}

const MAX_NAMES_IN_MESSAGE = 24;

function nameList(names: Iterable<string>): string {
    const all = Array.from(new Set(names)).sort();
    const shown = all.slice(0, MAX_NAMES_IN_MESSAGE).join(', ');
    return all.length > MAX_NAMES_IN_MESSAGE ? `${shown}, … (+${all.length - MAX_NAMES_IN_MESSAGE} more)` : shown;
}

const ALWAYS_STRIPPED_HINT = new Set<string>([
    SUBAGENT_TOOL_NAME,
    ...SESSION_CONTROL_TOOLS,
    USER_QUESTION_TOOL_NAME,
    SECRET_REQUEST_TOOL_NAME,
]);

export interface SubagentValidationContext {
    toolNames?: ReadonlySet<string>;
    knownModels?: ReadonlySet<string>;
}

function buildFileDefinition(
    filePath: string,
    baseName: string,
    source: SubagentSource,
    validation?: SubagentValidationContext,
): SubagentDefinition {
    const raw = readCapped(filePath);
    if (raw === null) {
        return { name: baseName, description: '', prompt: '', source, filePath, error: `${baseName}.md is not readable` };
    }
    const parsed = parseSubagentDefinition(raw);
    const nameError = (parsed.name !== undefined && parsed.name !== baseName)
        ? `name "${parsed.name}" does not match the file name "${baseName}"`
        : (!NAME_RE.test(baseName)
            ? `file name "${baseName}" is invalid (lowercase alphanumeric with single hyphens)`
            : (baseName.length > MAX_NAME_CHARS ? `name exceeds ${MAX_NAME_CHARS} characters` : undefined));
    const description = (parsed.description ?? '').trim();
    const warnings: string[] = [];
    let tools = parsed.tools;
    let toolsError: string | undefined;
    if (parsed.tools && validation?.toolNames) {
        const resolved = parsed.tools.filter((n) => validation.toolNames!.has(n) && !ALWAYS_STRIPPED_HINT.has(n));
        const stripped = parsed.tools.filter((n) => ALWAYS_STRIPPED_HINT.has(n));
        const missing = parsed.tools.filter((n) => !validation.toolNames!.has(n) && !ALWAYS_STRIPPED_HINT.has(n));
        if (stripped.length > 0) {
            warnings.push(`tools: ${stripped.join(', ')} can never be used by a sub-session (always removed) and were dropped`);
        }
        if (missing.length > 0) {
            warnings.push(`tools: unknown tool names ignored: ${nameList(missing)}`);
        }
        if (resolved.length === 0) {
            toolsError = `tools: none of the listed tools exist (${nameList(parsed.tools)}). Valid names: ${nameList(validation.toolNames)}`;
        } else {
            tools = resolved;
        }
    }
    if (parsed.model && validation?.knownModels && validation.knownModels.size > 0
        && !validation.knownModels.has(parsed.model)) {
        warnings.push(`model: "${parsed.model}" is not in this provider's model list; the request may fail`);
    }
    const warning = warnings.length > 0 ? warnings.join('; ') : undefined;
    const error = nameError
        ?? parsed.error
        ?? (description ? undefined : 'description is missing')
        ?? (description.length > MAX_DESCRIPTION_CHARS ? `description exceeds ${MAX_DESCRIPTION_CHARS} characters` : undefined)
        ?? (parsed.prompt ? undefined : 'prompt body is missing')
        ?? toolsError;
    return {
        name: baseName,
        description: description.slice(0, MAX_DESCRIPTION_CHARS),
        prompt: parsed.prompt.slice(0, MAX_PROMPT_CHARS),
        ...(tools ? { tools } : {}),
        ...(parsed.maxRounds ? { maxRounds: parsed.maxRounds } : {}),
        ...(parsed.model ? { model: parsed.model } : {}),
        ...(parsed.reasoningEffort ? { reasoningEffort: parsed.reasoningEffort } : {}),
        ...(parsed.isolation ? { isolation: parsed.isolation } : {}),
        source,
        filePath,
        ...(error ? { error } : {}),
        ...(warning ? { warning } : {}),
    };
}

function scanAgentDir(baseDir: string, source: SubagentSource, out: Map<string, SubagentDefinition>, validation?: SubagentValidationContext): void {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        if (!entry.name.toLowerCase().endsWith('.md')) continue;
        const baseName = entry.name.slice(0, -3);
        const existing = out.get(baseName);
        if (existing && !existing.error) continue;
        const def = buildFileDefinition(path.join(baseDir, entry.name), baseName, source, validation);
        if (existing && existing.error && def.error) continue;
        out.set(baseName, def);
    }
}

export function knownAgentRoots(opts?: { workspaceRoot?: string; homedir?: string }): string[] {
    const home = opts?.homedir ?? os.homedir();
    const roots: string[] = [];
    if (opts?.workspaceRoot) {
        roots.push(
            path.join(opts.workspaceRoot, '.xratu', 'agents'),
            path.join(opts.workspaceRoot, '.agents', 'agents'),
            path.join(opts.workspaceRoot, '.claude', 'agents'),
        );
    }
    roots.push(
        path.join(home, '.xratu', 'agents'),
        path.join(home, '.agents', 'agents'),
        path.join(home, '.claude', 'agents'),
    );
    return roots;
}

export function discoverSubagents(opts?: {
    workspaceRoot?: string;
    homedir?: string;
    validation?: SubagentValidationContext;
}): SubagentDefinition[] {
    const workspaceRoot = opts?.workspaceRoot;
    const home = opts?.homedir ?? os.homedir();
    const validation = opts?.validation;
    const found = new Map<string, SubagentDefinition>();
    if (workspaceRoot) {
        scanAgentDir(path.join(workspaceRoot, '.xratu', 'agents'), 'project-xratu', found, validation);
        scanAgentDir(path.join(workspaceRoot, '.agents', 'agents'), 'project-agents', found, validation);
        scanAgentDir(path.join(workspaceRoot, '.claude', 'agents'), 'project-claude', found, validation);
    }
    scanAgentDir(path.join(home, '.xratu', 'agents'), 'global-xratu', found, validation);
    scanAgentDir(path.join(home, '.agents', 'agents'), 'global-agents', found, validation);
    scanAgentDir(path.join(home, '.claude', 'agents'), 'global-claude', found, validation);

    const custom = Array.from(found.values()).sort((a, b) => a.name.localeCompare(b.name)
        || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const customByName = new Map(custom.map((d) => [d.name, d]));
    const merged: SubagentDefinition[] = [];
    const deferredErrors: SubagentDefinition[] = [];
    for (const builtin of builtinSubagents()) {
        const override = customByName.get(builtin.name);
        if (!override) {
            merged.push(builtin);
            continue;
        }
        customByName.delete(builtin.name);
        if (override.error) {
            merged.push(builtin);
            deferredErrors.push(override);
        } else {
            merged.push(override);
        }
    }
    for (const def of custom) {
        if (customByName.has(def.name)) merged.push(def);
    }
    merged.push(...deferredErrors);
    return merged.slice(0, MAX_SUBAGENT_DEFINITIONS);
}

export function listableSubagents(defs: readonly SubagentDefinition[]): SubagentDefinition[] {
    return defs.filter((d) => !d.error);
}

export function subagentIssues(
    defs: readonly SubagentDefinition[],
): Array<{ def: SubagentDefinition; message: string; fatal: boolean }> {
    return defs
        .filter((d) => d.error || d.warning)
        .map((d) => ({
            def: d,
            message: d.error ?? d.warning!,
            fatal: !!d.error,
        }));
}

export function resolveSubagent(
    defs: readonly SubagentDefinition[],
    name: string,
): SubagentDefinition | null {
    return listableSubagents(defs).find((d) => d.name === name) ?? null;
}

export function filterToolsForSubagent<T extends { name: string }>(
    tools: readonly T[],
    def: Pick<SubagentDefinition, 'tools'> | null | undefined,
): T[] {
    const allow = def?.tools ? new Set(def.tools) : null;
    return tools.filter((tool) => tool.name !== SUBAGENT_TOOL_NAME
        && !SESSION_CONTROL_TOOLS.has(tool.name)
        && tool.name !== USER_QUESTION_TOOL_NAME
        && tool.name !== SECRET_REQUEST_TOOL_NAME
        && (allow === null || allow.has(tool.name)));
}

function assertUnderAgentRoots(filePath: string, allowedRoots: readonly string[]): string {
    const resolvedTarget = path.resolve(filePath);
    const parentReal = fs.realpathSync(path.dirname(resolvedTarget));
    const finalPath = fs.existsSync(resolvedTarget)
        ? fs.realpathSync(resolvedTarget)
        : path.join(parentReal, path.basename(resolvedTarget));
    if (!finalPath.toLowerCase().endsWith('.md')) {
        throw new Error('Agent profile path must end with .md');
    }
    for (const root of allowedRoots) {
        if (!fs.existsSync(root)) continue;
        const realRoot = fs.realpathSync(root);
        const rel = path.relative(realRoot, finalPath);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes(path.sep)) {
            return finalPath;
        }
    }
    throw new Error('Agent profile path is outside allowed agent directories.');
}

export function createAgentProfile(opts: {
    scope: 'project' | 'global';
    workspaceRoot?: string;
    homedir?: string;
    name: string;
    description: string;
    prompt: string;
    tools?: string[];
    model?: string;
    reasoningEffort?: string;
    isolation?: SubagentIsolation;
    maxRounds?: number;
}): string {
    const cleanName = opts.name.trim().toLowerCase();
    if (!NAME_RE.test(cleanName) || cleanName.length > MAX_NAME_CHARS) {
        throw new Error('Agent name must be lowercase letters, numbers, and single hyphens.');
    }
    const cleanDesc = opts.description.trim().replace(/\r?\n/g, ' ').slice(0, MAX_DESCRIPTION_CHARS);
    const cleanPrompt = opts.prompt.trim().slice(0, MAX_PROMPT_CHARS);
    if (!cleanDesc) throw new Error('Agent description is required.');
    if (!cleanPrompt) throw new Error('Agent instructions are required.');
    const baseDir = opts.scope === 'project'
        ? (() => {
            if (!opts.workspaceRoot) throw new Error('Select a project first.');
            return path.join(opts.workspaceRoot, '.xratu', 'agents');
        })()
        : path.join(opts.homedir ?? os.homedir(), '.xratu', 'agents');
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o755 });
    const filePath = path.join(baseDir, `${cleanName}.md`);
    if (fs.existsSync(filePath)) {
        throw new Error(`Agent profile "${cleanName}" already exists.`);
    }
    const frontmatter = [
        '---',
        `name: ${cleanName}`,
        `description: ${cleanDesc}`,
        ...(opts.tools && opts.tools.length > 0 ? [`tools: ${opts.tools.join(', ')}`] : []),
        ...(opts.model?.trim() ? [`model: ${opts.model.trim()}`] : []),
        ...(opts.reasoningEffort?.trim() ? [`reasoning_effort: ${opts.reasoningEffort.trim()}`] : []),
        ...(opts.isolation ? [`isolation: ${opts.isolation}`] : []),
        ...(opts.maxRounds && Number.isInteger(opts.maxRounds) && opts.maxRounds > 0 ? [`max_rounds: ${opts.maxRounds}`] : []),
        '---',
        '',
        cleanPrompt,
        '',
    ].join('\n');
    fs.writeFileSync(filePath, frontmatter, { encoding: 'utf8', mode: 0o644 });
    return filePath;
}

export function readAgentProfile(filePath: string, allowedRoots: readonly string[]): string {
    const safePath = assertUnderAgentRoots(filePath, allowedRoots);
    return fs.readFileSync(safePath, 'utf8');
}

export function saveAgentProfile(filePath: string, content: string, allowedRoots: readonly string[]): void {
    const safePath = assertUnderAgentRoots(filePath, allowedRoots);
    fs.writeFileSync(safePath, content, { encoding: 'utf8' });
}

export function deleteAgentProfile(filePath: string, allowedRoots: readonly string[]): void {
    const safePath = assertUnderAgentRoots(filePath, allowedRoots);
    fs.unlinkSync(safePath);
}

export function agentFileTemplate(name: string, toolNames: readonly string[]): string {
    const preferred = [
        'read_file', 'grep_search', 'glob_search', 'list_files',
        'run_terminal_command', 'web_search', 'fetch_url', 'skill',
    ].filter((tool) => toolNames.includes(tool));
    const shown = (preferred.length > 0 ? preferred : toolNames.slice(0, 8)).slice(0, 8);
    return [
        '---',
        `name: ${name}`,
        'description: One line, shown to the model - when should work be delegated to this agent?',
        ...(shown.length > 0 ? [`tools: ${shown.join(', ')}`] : []),
        '# model:            # optional: run this agent on one specific model',
        '# reasoning_effort: # optional: none | minimal | low | medium | high | xhigh | max',
        '# isolation: shared # optional: shared | worktree',
        '# max_rounds: 30    # optional: this agent\'s loop budget (default 50)',
        '---',
        '',
        `You are the ${name} agent.`,
        '',
        'Describe what you do, how you work, and what your final report must contain.',
        '',
    ].join('\n');
}

export interface TaskToolArgs {
    subagentType: string;
    description: string;
    prompt: string;
    taskId: string;
    model?: string;
    reasoningEffort?: string;
    target?: SubagentTarget;
    isolation?: SubagentIsolation;
}

export function parseTaskToolArgs(
    args: Record<string, unknown>,
): { ok: true; value: TaskToolArgs } | { ok: false; error: string } {
    const subagentType = typeof args.subagent_type === 'string' ? args.subagent_type.trim() : '';
    const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    const description = typeof args.description === 'string' ? args.description.trim() : '';
    const model = typeof args.model === 'string' ? args.model.trim() : '';
    const reasoningEffort = typeof args.reasoning_effort === 'string' ? args.reasoning_effort.trim() : '';
    const engine = typeof args.engine === 'string' ? args.engine.trim() : '';
    const connectionId = typeof args.connection_id === 'string' ? args.connection_id.trim() : '';
    const rawIsolation = typeof args.isolation === 'string' ? args.isolation.trim() : '';
    if (!prompt) {
        return { ok: false, error: 'Missing required argument: prompt' };
    }
    if (!subagentType && !taskId) {
        return {
            ok: false,
            error: 'Missing required argument: subagent_type (or task_id to continue a previous sub-session)',
        };
    }
    if ((args.model !== undefined && typeof args.model !== 'string') || model.length > 300 || (model && taskId)) {
        return { ok: false, error: 'Pass a valid model ID only when launching a new child. Omit model when continuing via task_id.' };
    }
    if (engine && !SUBAGENT_ENGINES.some(id => id === engine)) {
        return { ok: false, error: 'Choose xratu, codex, claude, opencode or antigravity for engine, or omit it to inherit.' };
    }
    if (connectionId && ((engine && engine !== 'xratu') || !/^[0-9a-f-]{36}$/i.test(connectionId))) {
        return { ok: false, error: 'connection_id must be the ID of a saved Xratu provider connection. Omit it for CLI engines.' };
    }
    if (reasoningEffort && !/^[a-z0-9_-]{1,24}$/i.test(reasoningEffort)) {
        return { ok: false, error: 'Pass an effort or variant name supported by the selected model.' };
    }
    if (taskId && (engine || connectionId || reasoningEffort || rawIsolation)) {
        return { ok: false, error: 'An existing child keeps its engine, provider, effort and isolation. Start a new child to change them.' };
    }
    if (rawIsolation && rawIsolation !== 'shared' && rawIsolation !== 'worktree') {
        return { ok: false, error: 'isolation must be "shared" or "worktree".' };
    }
    return {
        ok: true,
        value: {
            subagentType,
            description,
            prompt,
            taskId,
            ...(model ? { model } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(engine || connectionId ? { target: { engine: engine as SubagentTarget['engine'] || 'xratu', ...(connectionId ? { connectionId } : {}) } } : {}),
            ...(rawIsolation ? { isolation: rawIsolation as SubagentIsolation } : {}),
        },
    };
}

function typeLines(defs: readonly SubagentDefinition[]): string[] {
    return listableSubagents(defs).map((d) =>
        `- ${d.name}: ${d.description}${d.model ? ` (model: ${d.model})` : ''}${d.isolation === 'worktree' ? ' (worktree isolated)' : ''}`);
}

export function buildTaskToolDescription(defs: readonly SubagentDefinition[]): string {
    return [
        'Delegate a self-contained assignment to a durable child sub-session. Handle routine lookups and single-file edits directly.',
        'Each sub-session runs in a fresh context with its own persisted conversation history. Pass isolation="worktree" when delegating parallel file edits on a Git repository so the child edits in an isolated branch/checkout.',
        'Every run reports a durable session_id. Continue it via send_agent or wait for it via wait_agents; never poll inspect_agents in a loop.',
        'Available profiles (for subagent_type):',
        ...typeLines(defs),
    ].join('\n');
}

export interface ChildModelChoices {
    ids: readonly string[];
    lowerInputPrice: boolean;
}

export function buildTaskToolSchema(defs: readonly SubagentDefinition[], models?: ChildModelChoices): Record<string, unknown> {
    const names = listableSubagents(defs).map((d) => d.name).join(', ');
    const modelHint = models?.ids.length
        ? ` ${models.lowerInputPrice ? 'Lower input-price options for read-only bulk search' : 'Available alternatives'}: ${models.ids.join(', ')}.`
        : '';
    return {
        type: 'object',
        properties: {
            description: { type: 'string', description: 'A short (3-5 words) title for the sub-session.' },
            prompt: {
                type: 'string',
                description: 'The complete, self-contained task for the sub-session: goal, relevant paths, constraints.',
            },
            subagent_type: {
                type: 'string',
                description: `Profile to launch for a NEW sub-session. Must be one of: ${names}. Omit when continuing via task_id.`,
            },
            model: {
                type: 'string',
                description: 'Default: inherit the parent or selected connection/engine model. Override with a model available on that target.' + modelHint,
            },
            engine: {
                type: 'string',
                description: 'Usually omit to use the parent engine. Choose xratu, codex, claude, opencode or antigravity when a different engine benefits this assignment.',
            },
            connection_id: {
                type: 'string',
                description: 'Optional ID of a saved Xratu provider connection. Usually omit to use the parent provider. Run list_agent_targets for alternatives.',
            },
            reasoning_effort: {
                type: 'string',
                description: 'Optional reasoning effort or variant supported by the selected engine and model, such as low, high, xhigh or max.',
            },
            isolation: {
                type: 'string',
                enum: ['shared', 'worktree'],
                description: 'Use "worktree" to create an isolated Git worktree checkout for parallel edits; defaults to "shared".',
            },
            task_id: {
                type: 'string',
                description: 'Continue an existing durable child sub-session by ID.',
            },
        },
        required: ['prompt'],
    };
}
