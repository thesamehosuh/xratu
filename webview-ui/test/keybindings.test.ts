import assert from 'node:assert/strict';
import test from 'node:test';
import {
    DEFAULT_KEYBINDINGS,
    eventToKeybinding,
    findKeybindingConflict,
    formatKeybindingString,
    keybindingToCaps,
    matchesKeybinding,
    resolveKeybindings,
} from '../src/keybindings';

function fakeEvent(init: {
    key: string;
    code?: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
}): KeyboardEvent {
    return {
        key: init.key,
        code: init.code ?? '',
        ctrlKey: Boolean(init.ctrlKey),
        metaKey: Boolean(init.metaKey),
        altKey: Boolean(init.altKey),
        shiftKey: Boolean(init.shiftKey),
    } as KeyboardEvent;
}

test('resolveKeybindings merges overrides cleanly with defaults', () => {
    const resolved = resolveKeybindings({ sidebar: 'Mod+Shift+B', palette: '' });
    assert.equal(resolved.sidebar, 'Mod+Shift+B');
    assert.equal(resolved.palette, DEFAULT_KEYBINDINGS.palette);
    assert.equal(resolved.terminal, 'Mod+Backquote');
});

test('eventToKeybinding records modifier + key and ignores bare typing or bare modifiers', () => {
    assert.equal(eventToKeybinding(fakeEvent({ key: 'Control', ctrlKey: true })), null);
    assert.equal(eventToKeybinding(fakeEvent({ key: 'k', code: 'KeyK' })), null);
    assert.equal(eventToKeybinding(fakeEvent({ key: 'K', code: 'KeyK', shiftKey: true })), null);
    assert.equal(eventToKeybinding(fakeEvent({ key: 'k', code: 'KeyK', ctrlKey: true })), 'Mod+K');
    assert.equal(eventToKeybinding(fakeEvent({ key: 'b', code: 'KeyB', metaKey: true, shiftKey: true })), 'Mod+Shift+B');
    assert.equal(eventToKeybinding(fakeEvent({ key: 'ArrowLeft', altKey: true })), 'Alt+ArrowLeft');
    assert.equal(eventToKeybinding(fakeEvent({ key: '`', code: 'Backquote', ctrlKey: true })), 'Mod+Backquote');
    assert.equal(eventToKeybinding(fakeEvent({ key: 'F8' })), 'F8');
});

test('matchesKeybinding matches normalized shortcuts accurately and rejects extra modifiers', () => {
    assert.equal(matchesKeybinding(fakeEvent({ key: 'k', code: 'KeyK', ctrlKey: true }), 'Mod+K'), true);
    assert.equal(matchesKeybinding(fakeEvent({ key: 'k', code: 'KeyK', metaKey: true }), 'Mod+K'), true);
    assert.equal(matchesKeybinding(fakeEvent({ key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true }), 'Mod+K'), false);
    assert.equal(matchesKeybinding(fakeEvent({ key: 'f', code: 'KeyF', ctrlKey: true, shiftKey: true }), 'Mod+Shift+F'), true);
    assert.equal(matchesKeybinding(fakeEvent({ key: ',', code: 'Comma', ctrlKey: true }), 'Mod+Comma'), true);
});

test('findKeybindingConflict detects collisions with other actions only', () => {
    const resolved = resolveKeybindings({ sidebar: 'Mod+Shift+B' });
    assert.equal(findKeybindingConflict(resolved, 'sidebar', 'Mod+Shift+B'), null);
    assert.equal(findKeybindingConflict(resolved, 'palette', 'Mod+Shift+B'), 'sidebar');
    assert.equal(findKeybindingConflict(resolved, 'palette', 'Mod+Shift+Z'), null);
});

test('keybindingToCaps & formatKeybindingString render platform-appropriate labels', () => {
    assert.deepEqual(keybindingToCaps('Mod+Shift+Backquote', false), ['Ctrl', 'Shift', '`']);
    assert.deepEqual(keybindingToCaps('Mod+Alt+ArrowLeft', true), ['⌘', '⌥', '←']);
    assert.equal(formatKeybindingString('Mod+Comma', false), 'Ctrl+,');
    assert.equal(formatKeybindingString('Mod+Comma', true), '⌘+,');
});
