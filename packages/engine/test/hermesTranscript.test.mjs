import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LocalSessionStore } from '../out/local/localSessionStore.js';
import { hermesAnswer, parseHermesPrompt, visibleConversation } from '../out/local/hermesTranscript.js';
import { clipHistoryContent } from '../out/local/historyBounds.js';

const nonce = 'a'.repeat(32);
const start = `<hermes_tool_call id="${nonce}">`;
const tag = start + '{"name":"read"}' + '</hermes_tool_call>';
const prompt = (messages, schema = '') => 'Continue this Hermes conversation. \n'
    + "Hermes also provides the external tools below. Xratu's native tools remain in Xratu.\n"
    + start + schema + '\nConversation:\n' + JSON.stringify(messages);
const row = (id, role, content) => ({ id, role, content, status: 'complete' });

test('Hermes displays the last request once, excludes tools and review, and preserves replay', () => {
    const input = [
        row('1', 'user', prompt([row('s', 'system', 'private'), row('u', 'user', 'earlier'), row('v', 'user', 'سلام')])),
        row('1', 'assistant', tag),
        row('2', 'user', prompt([row('t', 'tool', 'private tool output')])),
        { ...row('2', 'assistant', 'Answer' + tag + '!'), steps: [{ text: 'private' }] },
        row('3', 'user', prompt([row('r', 'user', 'Review the conversation above and update the skill library. Be ACTIVE — example')])),
        row('3', 'assistant', 'private review'),
        row('4', 'user', 'Ordinary desktop conversation with Hermes'),
        row('4', 'assistant', tag),
    ];
    const original = structuredClone(input);
    const visible = visibleConversation(input);
    assert.deepEqual(visible.map(m => m.content), ['سلام', 'Answer!', input[6].content, tag]);
    assert.equal(visible[1].steps, undefined);
    assert.deepEqual(input, original);
    assert.equal(parseHermesPrompt('Continue this Hermes conversation. \nConversation:\n[]'), undefined);
    assert.equal(parseHermesPrompt('User pasted ' + input[0].content), undefined);
    assert.equal(parseHermesPrompt(prompt([]) + 'corrupt').text, '');
});

test('streamed tool calls stay hidden at every token boundary and unrelated tags survive', () => {
    const turn = parseHermesPrompt(prompt([]));
    for (let i = 0; i <= tag.length; i++) assert.equal(hermesAnswer('A' + tag.slice(0, i), turn, true), 'A');
    const other = tag.replace(nonce, 'b'.repeat(32));
    assert.equal(hermesAnswer(other, turn), other);
});

test('titles, search and reload use display text even when stored prompts are clipped', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xratu-hermes-store-'));
    try {
        const store = new LocalSessionStore(root);
        const { id } = await store.create(root);
        const content = prompt([{role: 'user', content: 'Find my project'}], 'private-schema'.repeat(3400));
        const legacy = clipHistoryContent(content.replace('{"role":"user","content":', '{"role": "user", "content":'));
        assert.equal(parseHermesPrompt(legacy).text, 'Find my project');
        const user = { ...row('1', 'user', content), hermes: parseHermesPrompt(content) };
        const uiHistory = [user, row('1', 'assistant', 'Found it' + tag)];
        await store.save(id, { workspace: root, model: null, summary: null, localHistory: [], uiHistory });
        assert.equal((await store.list(root))[0].title, 'Find my project');
        assert.equal((await store.search('found it', root))[0].hermes, true);
        assert.equal((await store.search('private-schema', root)).length, 0);
        assert.equal((await store.search('hermes_tool_call', root)).length, 0);
        assert.deepEqual(visibleConversation((await store.load(id)).uiHistory).map(m => m.content), ['Find my project','Found it']);
        await store.rename(id, 'Custom name');
        await store.reconcile();
        const [item] = await store.list(root);
        assert.equal(item.title, 'Custom name');
        assert.equal(item.hermes, true);
    } finally { await rm(root, { recursive: true, force: true }); }
});


test('clipped prompts recover the last user even when the conversation delimiter survives', () => {
    const raw = prompt([{role:'user', content:'x'.repeat(80000)}, {role:'user', content:'Final request'}])
        .replaceAll('"role":"user","content":', '"role": "user", "content": ');
    assert.equal(parseHermesPrompt(clipHistoryContent(raw)).text, 'Final request');
});

test('projection before truncation preserves hidden tool and review context', () => {
    const input = [row('1','user',prompt([{role:'user',content:'Question'}])),row('1','assistant','Answer'+tag)];
    assert.equal(visibleConversation(input).slice(-1)[0].content,'Answer');
    const review = prompt([{role:'user',content:'Review the conversation above and update two things:\nMemory'}]);
    const continuation = prompt([{role:'tool',content:'result'}]);
    const messages=[row('a','user',review),row('a','assistant','private'),row('b','user',continuation),row('b','assistant','private continuation')];
    assert.deepEqual(visibleConversation(messages), []);
});


test('Hermes display preserves literal delimiters inside hidden JSON arguments', () => {
    const turn = parseHermesPrompt(prompt([]));
    const raw = 'A' + start + JSON.stringify({name:'read',arguments:{text:'literal </hermes_tool_call> text'}}) + '</hermes_tool_call>B';
    assert.equal(hermesAnswer(raw,turn), 'AB');
});

test('clipped tool JSON and null history rows preserve the surrounding answer', () => {
    const payload = JSON.stringify({ first: 'x'.repeat(171), second: 'y'.repeat(600) });
    const text = clipHistoryContent('Before' + start + payload + '</hermes_tool_call>After', 436);
    const turn = { text: 'request', toolId: nonce };
    assert.equal(hermesAnswer(text, turn), 'BeforeAfter');
    assert.equal(hermesAnswer(text.replace('After', 'Middle' + tag + 'After'), turn), 'BeforeMiddleAfter');
    assert.doesNotThrow(() => visibleConversation([null, { ...row('1', 'assistant', text), hermes: turn }]));
});

test('Hermes title jobs stay out of chat even with legacy cached request text', () => {
    const content = 'Continue this Hermes conversation. \nNo Hermes tools are available for this request. Return the requested answer directly.\nConversation:\n'
        + JSON.stringify([{ role: 'system', content: "You name chat sessions. Given the user's opening message, write a title" }, { role: 'user', content: 'Nyx' }]);
    const answer = row('a', 'assistant', '{"title":"Discuss Nyx"}');
    assert.deepEqual(visibleConversation([{ ...row('a', 'user', content), hermes: { text: 'Nyx' } }, answer]), []);
    assert.deepEqual(visibleConversation([row('a', 'user', 'Nyx'), answer]).at(-1), answer);
});
