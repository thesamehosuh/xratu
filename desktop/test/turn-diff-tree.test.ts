import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { knownModelKnowledge } from '../../packages/engine/src/modelKnowledge';
import { ProjectStore } from '../host/project-store';
import { defaultDesktopPrefs, resolveModelContextWindow } from '../shared/workflow-contracts';
import type { EditReceipt } from '../shared/thread-contracts';
import { buildTurnDiffTree } from '../../webview-ui/src/turnDiffTree';

function receipt(id: string, file: string, added: number, removed: number): EditReceipt {
    return {
        id,
        state: 'applied',
        diff: { file, added, removed, lines: [] },
    };
}

test('buildTurnDiffTree groups sibling files under compacted directory nodes and aggregates stats', () => {
    const tree = buildTurnDiffTree([
        receipt('00000000-0000-4000-8000-000000000001', 'src/components/chat/MessageItem.tsx', 12, 4),
        receipt('00000000-0000-4000-8000-000000000002', 'src/components/chat/InputBar.tsx', 8, 2),
        receipt('00000000-0000-4000-8000-000000000003', 'README.md', 3, 1),
    ]);

    assert.equal(tree.length, 2);
    const dir = tree[0];
    assert.equal(dir.kind, 'directory');
    assert.equal(dir.name, 'src/components/chat');
    assert.equal(dir.fileCount, 2);
    assert.deepEqual(dir.stat, { added: 20, removed: 6 });
    assert.equal(dir.children.length, 2);
    assert.equal(dir.children[0].kind, 'file');
    assert.equal(dir.children[0].name, 'InputBar.tsx');
    assert.equal(dir.children[1].name, 'MessageItem.tsx');

    const rootFile = tree[1];
    assert.equal(rootFile.kind, 'file');
    assert.equal(rootFile.name, 'README.md');
    assert.deepEqual(rootFile.stat, { added: 3, removed: 1 });
});

test('gpt-6-luna reports 272000 context window and ProjectStore heals legacy 400k/258.4k overrides', async () => {
    assert.equal(knownModelKnowledge('gpt-6-luna')?.contextWindow, 272_000);
    assert.equal(knownModelKnowledge('gpt-6-astra')?.contextWindow, 272_000);

    // Engine-scoped override lookup: codex override does not leak onto xratu engine
    const prefs = {
        ...defaultDesktopPrefs,
        modelContextOverrides: [
            { id: 'codex:codex:gpt-6-luna', engineId: 'codex' as const, modelId: 'gpt-6-luna', contextWindow: 272_000 },
        ],
    };
    assert.equal(resolveModelContextWindow(prefs, { engineId: 'codex', modelId: 'gpt-6-luna' }), 272_000);
    assert.equal(resolveModelContextWindow(prefs, { engineId: 'xratu', modelId: 'gpt-6-luna' }), undefined);

    // Legacy 400_000 and 258_400 persisted overrides on gpt-6-luna heal to normal 272_000 on read
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xratu-ctx-heal-'));
    try {
        await writeFile(path.join(dir, 'projects.json'), JSON.stringify({
            version: 1,
            locale: 'en',
            projects: [],
            desktopPrefs: {
                ...defaultDesktopPrefs,
                modelContextOverrides: [
                    { id: 'codex:codex:gpt-6-luna', engineId: 'codex', modelId: 'gpt-6-luna', contextWindow: 400_000 },
                    { id: 'xratu:openai:gpt-6-astra', engineId: 'xratu', modelId: 'gpt-6-astra', contextWindow: 258_400 },
                ],
            },
        }), 'utf8');
        const store = new ProjectStore(dir, 'en');
        const loaded = await store.getDesktopPrefs();
        assert.equal(loaded.modelContextOverrides?.[0]?.contextWindow, 272_000);
        assert.equal(loaded.modelContextOverrides?.[1]?.contextWindow, 272_000);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
