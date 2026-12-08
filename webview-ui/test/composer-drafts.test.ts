import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProjectedProject } from '../../desktop/shared/contracts';
import {
    collectSavedDrafts,
    composerDraftKey,
    promoteComposerDraft,
    promoteDesktopDraftMap,
    promoteLeftDraftEntries,
    readComposerDraft,
    readComposerRecoveries,
    saveComposerDraft,
    saveComposerRecoveries,
    tryAppendTextAttachment,
} from '../src/composerDrafts';
import { resolveSidebarDrafts } from '../src/DesktopSidebar';
import { getWebviewState, patchWebviewState } from '../src/webviewState';

const a = composerDraftKey('/project', 'A');
const b = composerDraftKey('/project', 'B');
const other = composerDraftKey('/other', 'A');
patchWebviewState({ unrelated: { keep: true }, composerDrafts: null });
saveComposerDraft(a, 'draft A', []);
saveComposerDraft(b, 'draft B', []);
assert.equal(readComposerDraft(a).text, 'draft A');
assert.equal(readComposerDraft(b).text, 'draft B');
assert.equal(readComposerDraft(other).text, '');
assert.deepEqual(getWebviewState().unrelated, { keep: true });

const fresh = composerDraftKey('/project', null);
saveComposerDraft(fresh, 'next turn', []);
promoteComposerDraft(fresh, other);
assert.equal(readComposerDraft(fresh).text, '');
assert.equal(readComposerDraft(other).text, 'next turn');
saveComposerDraft(other, '', []);
assert.equal(readComposerDraft(other).text, '');

patchWebviewState({ composerDrafts: { [a]: 14, [b]: 'valid', invalid: 'x'.repeat(200_001) } });
assert.equal(readComposerDraft(a).text, '');
assert.equal(readComposerDraft(b).text, 'valid');
for (let i = 0; i < 40; i++) saveComposerDraft(composerDraftKey('/project', String(i)), 'x'.repeat(10_000), []);
const stored = Object.values(getWebviewState().composerDrafts as Record<string, string>);
assert.ok(stored.length <= 32);
assert.ok(stored.reduce((sum, text) => sum + text.length, 0) <= 200_000);
assert.equal(readComposerDraft(composerDraftKey('/project', '39')).text.length, 10_000);
saveComposerRecoveries(a, [{ id: 'rejected', value: 'do not overwrite newer typing', attachments: [{ id: 'file', name: 'private.txt', mimeType: 'text/plain', size: 6, dataBase64: 'c2VjcmV0' }], missingNames: [] }]);
assert.ok(!JSON.stringify(getWebviewState().composerRecoveries).includes('c2VjcmV0'), 'recovery persistence excludes attachment bytes');
assert.equal(readComposerRecoveries(a)[0].attachments[0].name, 'private.txt');
const restored = composerDraftKey('/restored', 'A');
patchWebviewState({ composerRecoveries: { [restored]: [{ id: 'disk', value: 'recover text', names: ['private.txt'] }] } });
assert.deepEqual(readComposerRecoveries(restored)[0].missingNames, ['private.txt']);
assert.deepEqual(readComposerRecoveries(restored)[0].attachments, []);
saveComposerRecoveries(a, [{ id: 'large', value: 'x'.repeat(200_000), attachments: [], missingNames: [] }]);
assert.equal((getWebviewState().composerRecoveries as Record<string, Array<{ value: string }>>)[a][0].value.length, 200_000, 'metadata must not evict the newest maximum-length recovery');
console.log('composer-drafts: isolation, promotion, merged state, validation and bounds passed');

test('resolveSidebarDrafts keeps active thread out of draft mode until the user leaves it', () => {
    const project = {
        id: 'proj-1',
        name: 'Demo',
        path: '/tmp/demo',
        available: true,
        sessionId: 'sess-1',
    } as ProjectedProject;

    // While actively typing in the open thread (left: false), neither draftByThreadId nor draftCards should include it.
    const activeTyping = resolveSidebarDrafts({
        savedDrafts: [
            { key: 'sess-1', projectId: 'proj-1', sessionId: 'sess-1', preview: 'typing now...', left: false },
            { key: 'proj-1:new', projectId: 'proj-1', preview: 'new thread typing...', left: false },
        ],
        projects: [project],
        sentThreadIds: new Set(['sess-1']),
        threadsByProject: { 'proj-1': { selected: 'sess-1' } },
        settledView: false,
        projectFilterId: null,
    });
    assert.equal(activeTyping.draftByThreadId.size, 0);
    assert.equal(activeTyping.draftCards.length, 0);

    // Once the user leaves the threads (left: true), existing threads style as draft and unsent drafts show as draft cards.
    const afterLeaving = resolveSidebarDrafts({
        savedDrafts: [
            { key: 'sess-1', projectId: 'proj-1', sessionId: 'sess-1', preview: 'unfinished reply', left: true },
            { key: 'proj-1:new', projectId: 'proj-1', sessionId: 'unsent-2', preview: 'new draft card', left: true },
        ],
        projects: [project],
        sentThreadIds: new Set(['sess-1']),
        threadsByProject: { 'proj-1': { selected: 'sess-1' } },
        settledView: false,
        projectFilterId: null,
    });
    assert.equal(afterLeaving.draftByThreadId.get('sess-1'), 'unfinished reply');
    assert.equal(afterLeaving.draftCards.length, 1);
    assert.equal(afterLeaving.draftCards[0].preview, 'new draft card');
});

test('collectSavedDrafts gives active thread left=false precedence when reopening a previously left draft', () => {
    const project = {
        id: 'proj-1',
        name: 'Demo',
        path: '/tmp/demo',
        available: true,
        sessionId: 'sess-1',
    } as ProjectedProject;
    const drafts = new Map([
        ['sess-1', { prompt: 'reopened draft text', attachments: [] }],
        ['sess-2', { prompt: 'still left behind', attachments: [] }],
    ]);
    const leftDraftEntries = [
        { key: 'sess-1', projectId: 'proj-1', sessionId: 'sess-1' },
        { key: 'sess-2', projectId: 'proj-1', sessionId: 'sess-2' },
    ];

    // User reopened sess-1 while sess-1 is still present in leftDraftEntries.
    const savedDrafts = collectSavedDrafts({
        projectIds: new Set(['proj-1']),
        drafts,
        leftDraftEntries,
        legacySessions: new Map(),
        activeEntry: { key: 'sess-1', projectId: 'proj-1', sessionId: 'sess-1' },
    });
    const reopened = savedDrafts.find((d) => d.key === 'sess-1');
    const stillLeft = savedDrafts.find((d) => d.key === 'sess-2');
    assert.equal(reopened?.left, false, 'active reopened thread must have left: false');
    assert.equal(stillLeft?.left, true, 'other left threads stay left: true');

    const resolved = resolveSidebarDrafts({
        savedDrafts,
        projects: [project],
        sentThreadIds: new Set(['sess-1', 'sess-2']),
        threadsByProject: { 'proj-1': { selected: 'sess-1' } },
        settledView: false,
        projectFilterId: null,
    });
    assert.equal(resolved.draftByThreadId.has('sess-1'), false, 'reopened active thread must not render in draft mode');
    assert.equal(resolved.draftByThreadId.get('sess-2'), 'still left behind');
});

test('promoteDesktopDraftMap promotes originating draft after user navigated away', () => {
    const originalDraft = { prompt: 'new session draft', attachments: [] };
    const otherDraft = { prompt: 'other thread draft', attachments: [] };
    const current = new Map([
        ['proj-1', originalDraft],
        ['sess-other', otherDraft],
    ]);

    // Calling without nextDraft pulls directly from `fromKey` so navigation cannot overwrite with another view's draft.
    const promoted = promoteDesktopDraftMap(current, 'proj-1', 'sess-created');
    assert.equal(promoted.has('proj-1'), false);
    assert.deepEqual(promoted.get('sess-created'), originalDraft);
    assert.deepEqual(promoted.get('sess-other'), otherDraft);

    const updatedLeft = promoteLeftDraftEntries(
        [{ key: 'proj-1', projectId: 'proj-1' }, { key: 'sess-other', projectId: 'proj-1', sessionId: 'sess-other' }],
        'proj-1',
        'sess-created',
        'sess-created',
    );
    assert.deepEqual(updatedLeft, [
        { key: 'sess-created', projectId: 'proj-1', sessionId: 'sess-created' },
        { key: 'sess-other', projectId: 'proj-1', sessionId: 'sess-other' },
    ]);
});

test('tryAppendTextAttachment preserves existing text attachments instead of silently replacing them', () => {
    const existingImg = { id: 'img-1', name: 'shot.png', mimeType: 'image/png', size: 10, dataBase64: 'AA==' };
    const existingTxt = { id: 'txt-1', name: 'notes.md', mimeType: 'text/plain', size: 12, dataBase64: 'aGVsbG8=' };
    const virtualDiff = { id: 'diff-1', name: 'git-diff.patch', mimeType: 'text/plain', size: 20, dataBase64: 'ZGlmZg==' };

    const withImageOnly = tryAppendTextAttachment([existingImg], virtualDiff);
    assert.equal(withImageOnly.blocked, false);
    assert.equal(withImageOnly.attachments.length, 2);
    assert.equal(withImageOnly.attachments[0].id, 'img-1');
    assert.equal(withImageOnly.attachments[1].name, 'git-diff.patch');

    const withExistingText = tryAppendTextAttachment([existingImg, existingTxt], virtualDiff);
    assert.equal(withExistingText.blocked, true);
    assert.equal(withExistingText.attachments.length, 2);
    assert.equal(withExistingText.attachments[1].id, 'txt-1', 'existing text attachment must not be discarded');
});
