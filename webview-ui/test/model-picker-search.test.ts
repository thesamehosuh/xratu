import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pruneThinkingLevels } from '../../desktop/shared/model-connection';
import { catalogFromItems, modelFlagshipScore, partitionLegacyModels, resolveModelForEngineSwitch, scoreModelQueryMatch } from '../src/desktopConnections';

test('scoreModelQueryMatch handles multi-word, version, and vendor-prefixed searches', () => {
    assert.ok(scoreModelQueryMatch({ model: 'google/gemini-3.5-flash', label: 'Gemini 3.5 Flash' }, 'gemini flash') > 0);
    assert.ok(scoreModelQueryMatch({ model: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }, 'claude 4.6') > 0);
    assert.ok(scoreModelQueryMatch({ model: 'anthropic/claude-opus-4-6[1m]', label: 'Claude Opus 4.6 [1M]' }, 'opus 1m') > 0);
    assert.equal(scoreModelQueryMatch({ model: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }, 'gemini flash'), 0);

    const exact = scoreModelQueryMatch({ model: 'gpt-5.4', label: 'GPT 5.4' }, 'gpt-5.4');
    const partial = scoreModelQueryMatch({ model: 'openai/gpt-5.4-mini', label: 'GPT 5.4 Mini' }, 'gpt-5.4');
    assert.ok(exact > partial);
});

test('modelFlagshipScore ranks frontier families above arbitrary alphabetical prefixes', () => {
    assert.ok(modelFlagshipScore('anthropic/claude-opus-4-7') > modelFlagshipScore('01-ai/yi-large'));
    assert.ok(modelFlagshipScore('openai/gpt-5.4') > modelFlagshipScore('aion-labs/aion-1.0'));
});

test('catalogFromItems preserves pricing, ownedBy, noReasoning, and reasoningLevels', () => {
    const catalog = catalogFromItems([
        {
            id: 'openai/gpt-4o',
            ownedBy: 'openai',
            contextWindow: 128_000,
            supportsVision: true,
            supportsReasoning: false,
            pricing: { input: 2.5, output: 10 },
        },
        {
            id: 'deepseek/deepseek-v4-pro',
            ownedBy: 'deepseek',
            contextWindow: 128_000,
            supportsReasoning: true,
            reasoningLevels: ['high', 'max'],
            pricing: { input: 0, output: 0, free: true },
        },
    ]);
    assert.equal(catalog.capabilities['openai/gpt-4o']?.noReasoning, true);
    assert.equal(catalog.capabilities['openai/gpt-4o']?.ownedBy, 'openai');
    assert.equal(catalog.capabilities['openai/gpt-4o']?.pricing?.input, 2.5);
    assert.equal(catalog.capabilities['deepseek/deepseek-v4-pro']?.free, true);
    assert.deepEqual(catalog.capabilities['deepseek/deepseek-v4-pro']?.reasoningLevels, ['high', 'max']);
});

test('pruneThinkingLevels trims oldest entries at the 200-entry ceiling', () => {
    const many: Record<string, 'high'> = {};
    for (let i = 0; i < 230; i++) {
        many[`conn::model-${i}`] = 'high';
    }
    const pruned = pruneThinkingLevels(many);
    const keys = Object.keys(pruned);
    assert.equal(keys.length, 200);
    assert.equal(keys[0], 'conn::model-30');
    assert.equal(keys[199], 'conn::model-229');
});

test('partitionLegacyModels automatically separates older versions & dated snapshots without hardcoded lists', () => {
    const models = [
        // Anthropic Claude (mixed 3.x / 4.x order, [1m] variant, dated snapshots)
        'anthropic/claude-opus-4-7',
        'anthropic/claude-opus-4-6',
        'anthropic/claude-opus-4-6[1m]',
        'anthropic/claude-3-opus-20240229',
        'anthropic/claude-sonnet-4-6',
        'anthropic/claude-sonnet-4-5-20250929',
        'anthropic/claude-3-7-sonnet-20250219',
        'anthropic/claude-3-5-sonnet-20241022',
        'anthropic/claude-haiku-4-5',
        'anthropic/claude-3-5-haiku-20241022',
        // OpenAI GPT (base vs mini vs codex vs sol + dated pins)
        'gpt-5.4',
        'gpt-5.3',
        'gpt-4.1',
        'gpt-4o',
        'gpt-4o-2024-08-06',
        'gpt-3.5-turbo-0125',
        'gpt-5.4-mini',
        'gpt-4o-mini',
        'gpt-5.3-codex',
        'gpt-5.1-codex',
        'gpt-6.2-sol',
        'gpt-6-sol',
        // Google Gemini (flash vs pro vs preview + revision pins)
        'gemini-3.5-flash',
        'gemini-2.5-flash',
        'gemini-2.0-flash-001',
        'gemini-3-pro',
        'gemini-2.5-pro-preview-03-25',
        'gemini-1.5-pro-002',
        // Open-weight sizes must NOT collapse across parameter counts, but older gen of same size DOES demote
        'qwen3-32b',
        'qwen3-8b',
        'qwen2.5-32b',
        'llama-3.3-70b-instruct',
        'llama-3.1-70b-instruct',
        // Date-only family: keep newest date (2411), demote older (2407)
        'mistral-large-2411',
        'mistral-large-2407',
        // Free variant stays distinct from paid
        'deepseek/deepseek-v4',
        'deepseek/deepseek-v3:free',
        // Future version self-updating test: imaginary v6 automatically demotes v5
        'grok-6',
        'grok-5',
    ];

    const { current, legacy } = partitionLegacyModels(models, {
        getModelId: (id) => id,
        isPinned: (id) => id === 'gpt-4o', // pinned/selected legacy model must stay visible in current!
    });

    const cur = new Set(current);
    const leg = new Set(legacy);

    // Current latest per lineage & distinct tier
    for (const expectedCurrent of [
        'anthropic/claude-opus-4-7',
        'anthropic/claude-opus-4-6[1m]',
        'anthropic/claude-sonnet-4-6',
        'anthropic/claude-haiku-4-5',
        'gpt-5.4',
        'gpt-4o', // pinned!
        'gpt-5.4-mini',
        'gpt-5.3-codex',
        'gpt-6.2-sol',
        'gemini-3.5-flash',
        'gemini-3-pro',
        'qwen3-32b',
        'qwen3-8b',
        'llama-3.3-70b-instruct',
        'mistral-large-2411',
        'deepseek/deepseek-v4',
        'deepseek/deepseek-v3:free',
        'grok-6',
    ]) {
        assert.ok(cur.has(expectedCurrent), `Expected ${expectedCurrent} in current`);
    }

    // Superseded versions & dated snapshots in legacy
    for (const expectedLegacy of [
        'anthropic/claude-opus-4-6',
        'anthropic/claude-3-opus-20240229',
        'anthropic/claude-sonnet-4-5-20250929',
        'anthropic/claude-3-7-sonnet-20250219',
        'anthropic/claude-3-5-sonnet-20241022',
        'anthropic/claude-3-5-haiku-20241022',
        'gpt-5.3',
        'gpt-4.1',
        'gpt-4o-2024-08-06',
        'gpt-3.5-turbo-0125',
        'gpt-4o-mini',
        'gpt-5.1-codex',
        'gpt-6-sol',
        'gemini-2.5-flash',
        'gemini-2.0-flash-001',
        'gemini-2.5-pro-preview-03-25',
        'gemini-1.5-pro-002',
        'qwen2.5-32b',
        'llama-3.1-70b-instruct',
        'mistral-large-2407',
        'grok-5',
    ]) {
        assert.ok(leg.has(expectedLegacy), `Expected ${expectedLegacy} in legacy`);
    }
});

test('partitionLegacyModels respects deprecated flag and snapshotsOnly for local runtimes', () => {
    const localModels = ['qwen3:8b', 'qwen2.5:8b', 'llama3.2:3b'];
    const localResult = partitionLegacyModels(localModels, {
        getModelId: (id) => id,
        snapshotsOnly: true,
    });
    assert.deepEqual(localResult.current, localModels);
    assert.deepEqual(localResult.legacy, []);

    const withDeprecated = [
        { id: 'custom-alpha', deprecated: false },
        { id: 'custom-beta', deprecated: true },
    ];
    const depResult = partitionLegacyModels(withDeprecated, {
        getModelId: (m) => m.id,
        isDeprecated: (m) => m.deprecated,
    });
    assert.deepEqual(depResult.current.map((m) => m.id), ['custom-alpha']);
    assert.deepEqual(depResult.legacy.map((m) => m.id), ['custom-beta']);
});

test('resolveModelForEngineSwitch preserves remembered models and falls back to visible engine defaults', () => {
    // Switching back to Xratu restores remembered connection + model when still saved
    assert.deepEqual(
        resolveModelForEngineSwitch({
            targetEngine: 'xratu',
            remembered: { model: 'gpt-5.4', connectionId: 'conn-2' },
            effectiveXratu: { model: 'claude-sonnet-4-6', connectionId: 'conn-1' },
            savedConnectionIds: ['conn-1', 'conn-2'],
        }),
        { engineId: 'xratu', model: 'gpt-5.4', connectionId: 'conn-2' },
    );

    // Falls back to effective Xratu connection if remembered connection was removed
    assert.deepEqual(
        resolveModelForEngineSwitch({
            targetEngine: 'xratu',
            remembered: { model: 'gpt-5.4', connectionId: 'conn-deleted' },
            effectiveXratu: { model: 'claude-sonnet-4-6', connectionId: 'conn-1' },
            savedConnectionIds: ['conn-1'],
        }),
        { engineId: 'xratu', model: 'claude-sonnet-4-6', connectionId: 'conn-1' },
    );

    // Returns null for Xratu when no connection is configured yet
    assert.equal(
        resolveModelForEngineSwitch({ targetEngine: 'xratu', savedConnectionIds: [] }),
        null,
    );

    // Claude / Codex prefer remembered or configured model, falling back to first discovered / CLI default
    assert.deepEqual(
        resolveModelForEngineSwitch({
            targetEngine: 'claude',
            configuredCliModels: { claude: 'opus' },
        }),
        { engineId: 'claude', model: 'opus' },
    );
    assert.deepEqual(
        resolveModelForEngineSwitch({
            targetEngine: 'codex',
            discoveredCliModels: {
                codex: [
                    { id: 'default', label: 'CLI Default' },
                    { id: 'gpt-5.4', label: 'GPT-5.4' },
                ],
            },
        }),
        { engineId: 'codex', model: 'default' },
    );

    // OpenCode Free mode guarantees a visible free model even if a paid model was remembered
    assert.deepEqual(
        resolveModelForEngineSwitch({
            targetEngine: 'opencode',
            remembered: { model: 'anthropic/claude-sonnet-4' },
            discoveredCliModels: {
                opencode: [
                    { id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4', provider: 'anthropic' },
                    { id: 'opencode/big-pickle', label: 'Big Pickle', provider: 'opencode', free: true },
                ],
            },
            opencodeFreeOnly: true,
        }),
        { engineId: 'opencode', model: 'opencode/big-pickle' },
    );

    // OpenCode All mode keeps remembered model when present in discovered catalog
    assert.deepEqual(
        resolveModelForEngineSwitch({
            targetEngine: 'opencode',
            remembered: { model: 'anthropic/claude-sonnet-4' },
            discoveredCliModels: {
                opencode: [
                    { id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4', provider: 'anthropic' },
                    { id: 'opencode/big-pickle', label: 'Big Pickle', provider: 'opencode', free: true },
                ],
            },
            opencodeFreeOnly: false,
        }),
        { engineId: 'opencode', model: 'anthropic/claude-sonnet-4' },
    );
});
