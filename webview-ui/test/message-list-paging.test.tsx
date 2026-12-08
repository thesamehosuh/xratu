/**
 * Paged message window: MessageList must mount only the trailing window of a
 * long transcript (the host keeps the transcript complete; only the DOM is
 * bounded) while keeping indices absolute and offering a "show earlier"
 * control when older bubbles are hidden.
 */

import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { buildHistoryIndex, canReuseHistoryCache, MessageList } from '../src/components/MessageList';
import type { ChatMessage } from '../src/types';

let pass = 0;
let fail = 0;
function ok(cond: boolean, name: string): void {
    if (cond) pass++;
    else { fail++; console.error('  FAIL:', name); }
}

function buildMessages(n: number): ChatMessage[] {
    return Array.from({ length: n }, (_, i) => ({
        id: `m${i}`,
        role: 'user' as const,
        text: `ZZ${i}ZZ`,
        steps: [],
        status: 'done' as const,
        createdAt: i,
    }));
}

function render(messages: ChatMessage[], firstVisible: number, onShowEarlier?: () => void): string {
    return renderToString(createElement(MessageList, {
        messages,
        onScroll: () => {},
        onPickSuggestion: () => {},
        firstVisible,
        onShowEarlier,
    }));
}

const messages = buildMessages(60);

// 1. Unwindowed: the whole transcript mounts, no control.
let html = render(messages, 0);
ok(html.includes('ZZ0ZZ'), 'firstVisible=0 renders the oldest bubble');
ok(html.includes('ZZ59ZZ'), 'firstVisible=0 renders the newest bubble');
ok(!html.includes('show-earlier'), 'no show-earlier control when nothing is hidden');

// 2. Windowed: only the tail mounts.
html = render(messages, 20);
ok(html.includes('ZZ20ZZ'), 'window starts at firstVisible');
ok(html.includes('ZZ59ZZ'), 'window always includes the newest bubble');
ok(!html.includes('ZZ19ZZ'), 'bubbles before firstVisible are not mounted');
ok(html.includes('show-earlier'), 'show-earlier control appears when bubbles are hidden');

// 3. A transcript shorter than the window renders fully.
html = render(buildMessages(5), 0);
ok(html.includes('ZZ4ZZ'), 'short transcript renders fully');
ok(!html.includes('show-earlier'), 'short transcript shows no control');

// 4. An out-of-range firstVisible clamps to the tail (never renders nothing).
html = render(buildMessages(5), 99);
ok(html.includes('ZZ4ZZ'), 'over-large firstVisible clamps to the newest bubble');

// 5. The control is wired to the handler.
let clicks = 0;
html = render(messages, 20, () => { clicks++; });
ok(html.includes('show-earlier'), 'control rendered with a handler');
ok(clicks === 0, 'handler is not invoked during render');

// 6. History memoization hits cache on unchanged streaming deltas and invalidates when a middle row is replaced.
const m0 = { id: 'm0', role: 'user' as const, text: 'first', steps: [], status: 'done' as const, createdAt: 0 };
const m1 = { id: 'm1', role: 'assistant' as const, text: 'middle-v1', steps: [], status: 'done' as const, createdAt: 1 };
const m2 = { id: 'm2', role: 'user' as const, text: 'second', steps: [], status: 'done' as const, createdAt: 2, cp: 'sha-1' };
const live1 = { id: 'm3', role: 'assistant' as const, text: 'stream-1', steps: [], status: 'streaming' as const, createdAt: 3 };
const list1 = [m0, m1, m2, live1];
const cache = buildHistoryIndex(list1, 3, 0, null);

const live2 = { ...live1, text: 'stream-2' };
const list2 = [m0, m1, m2, live2];
ok(canReuseHistoryCache(cache, list2, 3, 0, true), 'unchanged history references hit cache during streaming');

const m1Updated = { ...m1, text: 'middle-v2' };
const listWithReplacedMiddle = [m0, m1Updated, m2, live2];
ok(!canReuseHistoryCache(cache, listWithReplacedMiddle, 3, 0, true), 'replacing a middle history row invalidates cache');

if (fail) {
    console.error(`\n${fail} check(s) failed`);
    process.exit(1);
}
console.log(`message-list paging: ${pass} checks passed`);
