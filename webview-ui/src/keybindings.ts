export type KeybindingActionId =
    | 'palette'
    | 'go-file'
    | 'search-code'
    | 'new-thread'
    | 'nav-back'
    | 'nav-fwd'
    | 'settings'
    | 'sidebar'
    | 'terminal'
    | 'diff';

export interface KeybindingDef {
    id: KeybindingActionId;
    group: 'navigation' | 'panels';
    defaultBinding: string;
}

/**
 * Canonical shortcut string format:
 *   Modifiers ordered as: Mod, Alt, Shift (where Mod = Cmd on macOS, Ctrl elsewhere)
 *   Followed by a canonical key token:
 *     A-Z, 0-9, F1-F12, Backquote, Comma, Period, Slash, Backslash, Semicolon,
 *     BracketLeft, BracketRight, Minus, Equal, ArrowLeft, ArrowRight, ArrowUp, ArrowDown,
 *     Enter, Space, Tab, Home, End, PageUp, PageDown.
 */
export const KEYBINDING_DEFS: readonly KeybindingDef[] = [
    { id: 'palette', group: 'navigation', defaultBinding: 'Mod+K' },
    { id: 'go-file', group: 'navigation', defaultBinding: 'Mod+P' },
    { id: 'search-code', group: 'navigation', defaultBinding: 'Mod+Shift+F' },
    { id: 'new-thread', group: 'navigation', defaultBinding: 'Mod+Shift+N' },
    { id: 'nav-back', group: 'navigation', defaultBinding: 'Alt+ArrowLeft' },
    { id: 'nav-fwd', group: 'navigation', defaultBinding: 'Alt+ArrowRight' },
    { id: 'settings', group: 'navigation', defaultBinding: 'Mod+Comma' },
    { id: 'sidebar', group: 'panels', defaultBinding: 'Mod+B' },
    { id: 'terminal', group: 'panels', defaultBinding: 'Mod+Backquote' },
    { id: 'diff', group: 'panels', defaultBinding: 'Mod+Shift+D' },
] as const;

export const DEFAULT_KEYBINDINGS: Record<KeybindingActionId, string> = Object.fromEntries(
    KEYBINDING_DEFS.map((d) => [d.id, d.defaultBinding]),
) as Record<KeybindingActionId, string>;

const CODE_KEY_MAP: Record<string, string> = {
    Backquote: 'Backquote',
    Comma: 'Comma',
    Period: 'Period',
    Slash: 'Slash',
    Backslash: 'Backslash',
    Semicolon: 'Semicolon',
    Quote: 'Quote',
    BracketLeft: 'BracketLeft',
    BracketRight: 'BracketRight',
    Minus: 'Minus',
    Equal: 'Equal',
};

const DISPLAY_TOKEN_MAP: Record<string, string> = {
    Backquote: '`',
    Comma: ',',
    Period: '.',
    Slash: '/',
    Backslash: '\\',
    Semicolon: ';',
    Quote: "'",
    BracketLeft: '[',
    BracketRight: ']',
    Minus: '-',
    Equal: '=',
    ArrowLeft: '←',
    ArrowRight: '→',
    ArrowUp: '↑',
    ArrowDown: '↓',
    Space: 'Space',
    Enter: 'Enter',
    Tab: 'Tab',
};

const MODIFIER_KEYS = new Set(['Control', 'Meta', 'Shift', 'Alt', 'AltGraph', 'CapsLock', 'OS']);

export function resolveKeybindings(overrides?: Record<string, string>): Record<KeybindingActionId, string> {
    const out = { ...DEFAULT_KEYBINDINGS };
    if (!overrides) return out;
    for (const def of KEYBINDING_DEFS) {
        const custom = overrides[def.id]?.trim();
        if (custom) out[def.id] = custom;
    }
    return out;
}

function keyTokenFromEvent(event: KeyboardEvent): string | null {
    if (MODIFIER_KEYS.has(event.key)) return null;
    if (event.code && CODE_KEY_MAP[event.code]) return CODE_KEY_MAP[event.code];
    if (event.code && /^Key([A-Z])$/.test(event.code)) return event.code.slice(3);
    if (event.code && /^Digit([0-9])$/.test(event.code)) return event.code.slice(5);
    if (/^F([1-9]|1[0-2])$/i.test(event.key)) return event.key.toUpperCase();
    if (event.key === ' ') return 'Space';
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
        return event.key;
    }
    if (event.key.length === 1) {
        if (event.key === '`') return 'Backquote';
        if (event.key === ',') return 'Comma';
        if (event.key === '.') return 'Period';
        if (event.key === '/') return 'Slash';
        if (event.key === '\\') return 'Backslash';
        if (event.key === ';') return 'Semicolon';
        if (event.key === "'") return 'Quote';
        if (event.key === '[') return 'BracketLeft';
        if (event.key === ']') return 'BracketRight';
        if (event.key === '-') return 'Minus';
        if (event.key === '=') return 'Equal';
        const upper = event.key.toUpperCase();
        if (/^[A-Z0-9]$/.test(upper)) return upper;
    }
    return null;
}

/**
 * Convert a KeyboardEvent into a canonical shortcut string for recording.
 * Requires at least Mod or Alt (or a function key F1-F12) so normal typing isn't stolen.
 */
export function eventToKeybinding(event: KeyboardEvent): string | null {
    const token = keyTokenFromEvent(event);
    if (!token) return null;
    const mod = event.metaKey || event.ctrlKey;
    const alt = event.altKey;
    const shift = event.shiftKey;
    const isFunctionKey = /^F([1-9]|1[0-2])$/.test(token);
    if (!mod && !alt && !isFunctionKey) return null;
    const parts: string[] = [];
    if (mod) parts.push('Mod');
    if (alt) parts.push('Alt');
    if (shift) parts.push('Shift');
    parts.push(token);
    return parts.join('+');
}

export function matchesKeybinding(event: KeyboardEvent, binding: string): boolean {
    if (!binding) return false;
    const parts = binding.split('+').filter(Boolean);
    if (parts.length === 0) return false;
    const keyToken = parts[parts.length - 1];
    const mods = new Set(parts.slice(0, -1));
    const wantMod = mods.has('Mod');
    const wantAlt = mods.has('Alt');
    const wantShift = mods.has('Shift');

    const hasMod = event.metaKey || event.ctrlKey;
    if (hasMod !== wantMod) return false;
    if (event.altKey !== wantAlt) return false;
    if (event.shiftKey !== wantShift) return false;

    const actual = keyTokenFromEvent(event);
    return actual !== null && actual.toLowerCase() === keyToken.toLowerCase();
}

export function keybindingToCaps(binding: string, isMac: boolean): string[] {
    return binding.split('+').filter(Boolean).map((part) => {
        if (part === 'Mod') return isMac ? '⌘' : 'Ctrl';
        if (part === 'Alt') return isMac ? '⌥' : 'Alt';
        if (part === 'Shift') return 'Shift';
        return DISPLAY_TOKEN_MAP[part] ?? part;
    });
}

export function formatKeybindingString(binding: string, isMac: boolean): string {
    return keybindingToCaps(binding, isMac).join('+');
}

export function findKeybindingConflict(
    resolved: Record<KeybindingActionId, string>,
    targetId: KeybindingActionId,
    candidate: string,
): KeybindingActionId | null {
    const normalized = candidate.toLowerCase();
    for (const def of KEYBINDING_DEFS) {
        if (def.id === targetId) continue;
        if (resolved[def.id].toLowerCase() === normalized) return def.id;
    }
    return null;
}
