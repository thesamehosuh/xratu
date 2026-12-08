import assert from 'node:assert/strict';
import test from 'node:test';
import { costForUsage, resolvePrice } from '../out/pricing.js';
import { browserPoint, browserUrl, browserViewport } from '../out/browserPolicy.js';
import { normalizeCheckStatus, pullRequestKey, pullRequestTarget, summarizePullRequestChange } from '../out/pullRequests.js';
import { computeNextRunAt, parseTimeOfDay } from '../out/scheduler.js';

test('current GPT rates keep cached input as a subset and use standard prices', () => {
    for (const [model, input, output, cachedInput] of [
        ['gpt-6.2-astra', 8, 40, 0.4], ['gpt-6.2-sol', 2, 10, 0.1],
        ['gpt-6.1-sol', 2, 10, 0.1], ['gpt-6.1-terra', 1, 5, 0.05], ['gpt-6-luna', 0.1, 0.5, 0.01],
    ]) {
        const resolved = resolvePrice(model);
        assert.equal(resolved?.price.input, input);
        assert.equal(resolved?.price.output, output);
        assert.equal(resolved?.price.cachedInput, cachedInput);
        const cost = costForUsage(resolved.price, { promptTokens: 1_000_000, completionTokens: 100_000, cachedTokens: 900_000 });
        assert.ok(Math.abs(cost.amount - (input * 0.1 + cachedInput * 0.9 + output * 0.1)) < 1e-10);
    }
});

test('pricing keeps USD and IRT ledgers strictly isolated with cache write premiums and gateway markups', () => {
    // 1. Anthropic 1.25x cache write premium
    const claude = resolvePrice('claude-sonnet-4-6');
    assert.ok(claude);
    assert.equal(claude.source, 'usd-table');
    const claudeCost = costForUsage(claude.price, {
        promptTokens: 1_000_000,
        completionTokens: 100_000,
        cachedTokens: 400_000,
        cacheWriteTokens: 200_000,
    });
    // uncached 400k @ 3 = 1.2; cached 400k @ 0.3 = 0.12; write 200k @ 3.75 = 0.75; output 100k @ 15 = 1.5 -> 3.57
    assert.ok(claudeCost);
    assert.equal(claudeCost.currency, 'USD');
    assert.ok(Math.abs(claudeCost.amount - 3.57) < 0.0001);

    // 2. Iranian gateway without rate resolves to null (never fakes USD as Toman)
    assert.equal(resolvePrice('gpt-4o', null, { iranian: true, host: 'api.avalai.ir' }), null);

    // 3. Iranian gateway with per-host rate + 10% markup resolves strictly to IRT
    const irt = resolvePrice('gpt-4o', null, {
        iranian: true,
        host: 'api.avalai.ir',
        gatewayRate: { tomanPerUsd: 90_000, markupPercent: 10 },
    });
    assert.ok(irt);
    assert.equal(irt.source, 'gateway');
    assert.equal(irt.price.currency, 'IRT');
    const irtCost = costForUsage(irt.price, { promptTokens: 1_000_000, completionTokens: 0 });
    assert.ok(irtCost);
    assert.equal(irtCost.currency, 'IRT');
    assert.equal(Math.round(irtCost.amount), Math.round(2.5 * 90_000 * 1.1));

    // 4. User override beats everything
    const overridden = resolvePrice('custom-local', {
        'custom-local': { input: 500, output: 1000, currency: 'IRT' },
    });
    assert.equal(overridden?.source, 'override');
    assert.equal(overridden?.price.currency, 'IRT');
});

test('browserPolicy validates URLs, enforces offline loopback boundary, and bounds viewports/points', () => {
    assert.equal(browserUrl('localhost:3000', true), 'http://localhost:3000/');
    assert.equal(browserUrl('127.0.0.1:8080/app', true), 'http://127.0.0.1:8080/app');
    assert.equal(browserUrl('example.com/docs', false), 'https://example.com/docs');

    assert.throws(() => browserUrl('file:///etc/passwd', false), /Local file paths/);
    assert.throws(() => browserUrl('/etc/passwd', false), /Local file paths/);
    assert.throws(() => browserUrl('https://user:pass@example.com', false), /embedded credentials/);
    assert.throws(() => browserUrl('https://example.com', true), /offline mode/);

    assert.deepEqual(browserViewport(1280, 800), { width: 1280, height: 800 });
    assert.throws(() => browserViewport(100, 800), /240 and 2560/);
    assert.deepEqual(browserPoint(10, 20, { width: 1280, height: 800 }), { x: 10, y: 20 });
    assert.throws(() => browserPoint(1280, 20, { width: 1280, height: 800 }), /inside the browser viewport/);
});

test('pullRequests parses canonical GitHub PR targets and detects CI/merge/comment changes', () => {
    const target = pullRequestTarget('https://github.com/TheSameHosuh/xratu-desktop/pull/42/files');
    assert.equal(target.repository, 'thesamehosuh/xratu-desktop');
    assert.equal(target.number, 42);
    assert.equal(target.url, 'https://github.com/thesamehosuh/xratu-desktop/pull/42');
    assert.equal(pullRequestKey(target), 'github.com/thesamehosuh/xratu-desktop#42');

    assert.throws(() => pullRequestTarget('http://github.com/a/b/pull/1'));
    assert.throws(() => pullRequestTarget('https://evil.example/a/b/pull/1'));
    assert.equal(normalizeCheckStatus('IN_PROGRESS', null), 'pending');
    assert.equal(normalizeCheckStatus('COMPLETED', 'FAILURE'), 'failure');

    const base = {
        title: 'Test PR',
        state: 'open',
        isDraft: false,
        headBranch: 'feat',
        baseBranch: 'main',
        headSha: 'a'.repeat(40),
        mergeability: 'clean',
        reviewDecision: null,
        checks: [{ name: 'ci', status: 'pending', required: true, url: null }],
        comments: [],
        author: { login: 'hosuh' },
        syncedAt: new Date().toISOString(),
    };
    const failed = { ...base, checks: [{ name: 'ci', status: 'failure', required: true, url: null }] };
    const delta = summarizePullRequestChange(base, failed);
    assert.equal(delta.changed, true);
    assert.match(delta.reason ?? '', /CI check failed: ci/);
});

test('scheduler computes deterministic next run timestamps for interval, fixed_time, and once schedules', () => {
    assert.deepEqual(parseTimeOfDay('09:30'), { hours: 9, minutes: 30 });
    assert.equal(parseTimeOfDay('25:00'), null);

    const now = new Date(2026, 4, 10, 10, 0, 0, 0).getTime(); // Sunday 10:00 local
    assert.equal(computeNextRunAt({ type: 'interval', everyMs: 300_000 }, now), now + 300_000);
    assert.equal(computeNextRunAt({ type: 'interval', everyMs: 1_000 }, now), null);

    // Same-day later fixed_time
    const sameDay = computeNextRunAt({ type: 'fixed_time', timeOfDay: '14:15' }, now);
    assert.equal(sameDay, new Date(2026, 4, 10, 14, 15, 0, 0).getTime());

    // Weekday filter (Monday = 1)
    const mondayOnly = computeNextRunAt({ type: 'fixed_time', timeOfDay: '09:00', weekdays: [1] }, now);
    assert.equal(mondayOnly, new Date(2026, 4, 11, 9, 0, 0, 0).getTime());

    // Once schedule in future vs past
    const futureIso = new Date(now + 3_600_000).toISOString();
    assert.equal(computeNextRunAt({ type: 'once', runAt: futureIso }, now), now + 3_600_000);
    assert.equal(computeNextRunAt({ type: 'once', runAt: new Date(now - 1000).toISOString() }, now), null);
});
