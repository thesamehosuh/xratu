/**
 * Display defaults and legacy expansion preferences. Defaults resolve at
 * render time; explicit stored choices survive changes to the default mode.
 * The host shares the closed presentation schema and persists the overrides.
 */
import type { StringKey } from './i18n';
import { sanitizeTranscriptOptions } from '../../src/transcriptPrefs';
import type { TranscriptOptions } from '../../src/transcriptPrefs';
export type { TranscriptOptions } from '../../src/transcriptPrefs';

export type ToolFamily = 'edit' | 'terminal' | 'read' | 'search' | 'git' | 'web' | 'ops' | 'mcp' | 'subagent' | 'generic';

export interface TranscriptPrefs {
    /** Row ids whose pill starts expanded. An absent id means collapsed. */
    expand: Record<string, boolean>;
    options?: Partial<TranscriptOptions>;
}

export function transcriptOptions(prefs?: TranscriptPrefs): TranscriptOptions {
    const detail = prefs?.options?.detail ?? 'balanced';
    return {
        detail,
        reasoning: prefs?.expand.thinking ? 'expanded' : prefs?.expand.thinking === false || detail === 'detailed' ? 'collapsed' : 'activity',
        commands: prefs?.expand.terminal ? 'expanded' : prefs?.expand.terminal === false ? 'collapsed' : 'errors',
        progress: detail === 'minimal' ? 'latest' : 'all',
        compactCompleted: true,
        followActivity: true,
        timestamps: true,
        showContextMeter: false,
        ...prefs?.options,
    };
}

/** Existing explicit expansion choices survive the new compact defaults. */
export function conversationPrefs(prefs?: TranscriptPrefs): TranscriptPrefs {
    const options = transcriptOptions(prefs);
    return { ...prefs, options, expand: {
        edit: options.detail === 'detailed',
        ...prefs?.expand,
        thinking: options.reasoning === 'expanded',
        terminal: options.commands === 'expanded',
    } };
}

export function normalizeToolName(tool?: string): string | undefined {
    return tool?.replace(/^(?:mcp__xratu__|xratu[:_])/, '');
}

/** Regex-ordered, first match wins - mirrors TOOL_ICONS/TOOL_LABELS style. */
export function toolFamily(tool?: string): ToolFamily {
    tool = normalizeToolName(tool);
    if (!tool) return 'generic';
    if (tool.startsWith('mcp__') || /^[a-z0-9_-]+:[a-z0-9_.-]+$/i.test(tool)) return 'mcp';
    if (/^(proxy_|browser_)/.test(tool)) return 'generic';
    if (/^(apply_patch|replace_in_file|edit_file|write_file|create_file|Edit|MultiEdit|Write|edit|write)$/.test(tool)) return 'edit';
    if (/^(Bash|bash|shell)$|terminal|command/.test(tool)) return 'terminal';
    if (/^(read_files?|file_info|Read|read|skill|Skill)$/.test(tool)) return 'read';
    if (/^(Grep|Glob|LS|list)$|grep|glob|find_|workspace_symbols|list_files|directory_tree/i.test(tool)) return 'search';
    if (/^git_/.test(tool)) return 'git';
    if (/^(WebSearch|WebFetch|websearch|webfetch)$|fetch_url|web_search|opencode_websearch|opencode_webfetch/.test(tool)) return 'web';
    if (/^run_tests$|^get_diagnostics$|^check_dependencies$|^install_dependency$|^copy_file$|^move_file$|^delete_file$/.test(tool)) return 'ops';
    if (/^(task|Task|Agent|subagent|spawn_agent|send_agent|inspect_agents|wait_agents|stop_agent|list_agent_targets)$/.test(tool)) return 'subagent';
    return 'generic';
}

export interface TranscriptRow {
    /** Prefs key: a tool family for pills, 'thinking' for the reasoning pill. */
    id: string;
    labelKey: StringKey;
    descKey: StringKey;
    /** Switch position before the user ever touched this row. */
    defaultOn: boolean;
}

/**
 * Pills stay collapsed until the reader opens them: mounting every diff,
 * output and reasoning stream up front froze long transcripts, so even
 * edits (whose diff used to be the payload) start closed. The switches
 * below opt back into auto-expand per family.
 */
export const TRANSCRIPT_ROWS: readonly TranscriptRow[] = [
    { id: 'edit', labelKey: 'txExpandEdits', descKey: 'txExpandEditsDesc', defaultOn: false },
    { id: 'terminal', labelKey: 'txExpandCommands', descKey: 'txExpandCommandsDesc', defaultOn: false },
    { id: 'thinking', labelKey: 'txExpandThinking', descKey: 'txExpandThinkingDesc', defaultOn: false },
];

/** The state a fresh install (or a corrupt store) resolves to. */
export const EMPTY_TRANSCRIPT_PREFS: TranscriptPrefs = { expand: {} };

function coerceMap(raw: unknown): Record<string, boolean> {
    const entries = new Map<string, boolean>();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
        if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
        if (typeof value === 'boolean') entries.set(id, value);
    }
    return Object.fromEntries(entries);
}

/** Tolerate anything on the wire (the blob is host-persisted JSON). */
export function coerceTranscriptPrefs(raw: unknown): TranscriptPrefs {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return EMPTY_TRANSCRIPT_PREFS;
    const input = raw as Record<string, unknown>;
    const options = sanitizeTranscriptOptions(input.options);
    return { expand: coerceMap(input.expand), ...(Object.keys(options).length ? { options } : {}) };
}

/** Resolve one switch/pill: stored override first, then the row's default,
 *  then collapsed - an id with no row never opens itself. */
export function prefOn(prefs: TranscriptPrefs | undefined, id: string): boolean {
    const stored = prefs?.expand?.[id];
    if (typeof stored === 'boolean') return stored;
    return TRANSCRIPT_ROWS.find((r) => r.id === id)?.defaultOn ?? false;
}
