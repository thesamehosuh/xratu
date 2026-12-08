import assert from 'node:assert/strict';
import test from 'node:test';
import { strings } from '../../desktop/shared/strings';
import { formatDesktopError } from '../src/desktopConnections';
import { renderDesktopMarkdown, splitCompletedMarkdown } from '../src/desktopMarkdown';
import { extToLang, filterWhitespaceLines, parseDiffLines } from '../src/diffText';
import { highlightedLines } from '../src/highlight';
import { computePdfScanLayout } from '../src/pdfScanLayout';
import { parseFileUrlHref, resolveWorkspaceRelativePath } from '../src/transcriptLinks';
import { toolFamily } from '../src/transcriptPrefs';

const rendered = renderDesktopMarkdown(
    '**Summary**\n\n`src/index.ts`\n\n```ts\nconst result = "<b>text</b>";\n```\n\n```html\n<div class="card">Hello</div>\n```',
    'Copy "code"',
);
assert.match(rendered, /<strong>Summary<\/strong>/);
assert.match(rendered, /class="xratu-inline-code xratu-path">src\/index\.ts/);
assert.match(rendered, /class="code-title">typescript/);
assert.match(rendered, /class="code-block is-html-render"/);
assert.match(rendered, /aria-label="Copy (?:&quot;|&#34;)code(?:&quot;|&#34;)"/);
assert.match(rendered, /&lt;b&gt;text&lt;\/b&gt;/);

// T3-grade links: safe external links + workspace file pills + GitHub callouts
const rich = renderDesktopMarkdown(
    'See [Docs](https://example.invalid/guide) and [README.md](README.md#L10-L20).\n\n> [!NOTE]\n> Helpful note.\n',
    'Copy',
);
assert.match(rich, /<a class="xratu-md-link is-external" href="https:\/\/example\.invalid\/guide" title="example\.invalid" rel="noopener noreferrer">/);
assert.match(rich, /<a class="xratu-md-link is-file" href="xratu-file:README\.md"/);
assert.match(rich, /L10-20/);
assert.match(rich, /class="xratu-callout is-note"/);

// Untrusted HTML, remote images, and javascript:/data: links remain strictly neutralized
const untrusted = renderDesktopMarkdown(
    '<img src="https://example.invalid/image">\n\n![Description](https://example.invalid/image)\n\n[Bad](javascript:alert(1))\n\n[Data](data:text/html,<script>alert(1)</script>)',
    'Copy',
);
assert.match(untrusted, /&lt;img/);
assert.match(untrusted, /<p>Description<\/p>/);
assert.doesNotMatch(untrusted, /<(?:img|script)\b/i);
assert.doesNotMatch(untrusted, /<a\b[^>]*href="(?:javascript|data):/i);
assert.doesNotMatch(untrusted, /<a\b[^>]*>(?:Bad|Data)<\/a>/i);

// Paragraph-finished streaming split: never emits partial paragraphs or unclosed code fences
assert.deepEqual(splitCompletedMarkdown('Still typing a sentence'), {
    completed: '',
    pending: true,
});
assert.deepEqual(splitCompletedMarkdown('Line one\n'), { completed: '', pending: true });
assert.deepEqual(splitCompletedMarkdown('First paragraph done.\n\nSecond paragraph in progress'), {
    completed: 'First paragraph done.',
    pending: true,
});
assert.deepEqual(splitCompletedMarkdown('First paragraph done.\n\n'), {
    completed: 'First paragraph done.',
    pending: false,
});
assert.deepEqual(splitCompletedMarkdown('Intro\n\n```ts\nconst x = 1;\n\nconst y = 2;'), {
    completed: 'Intro',
    pending: true,
});
assert.deepEqual(splitCompletedMarkdown('Intro\n\n```ts\nconst x = 1;\n```\n\nNext'), {
    completed: 'Intro\n\n```ts\nconst x = 1;\n```',
    pending: true,
});

// Multi-engine tool family classification (Claude Code, Codex, OpenCode, MCP)
assert.equal(toolFamily('Bash'), 'terminal');
assert.equal(toolFamily('Read'), 'read');
assert.equal(toolFamily('Skill'), 'read');
assert.equal(toolFamily('Edit'), 'edit');
assert.equal(toolFamily('MultiEdit'), 'edit');
assert.equal(toolFamily('Write'), 'edit');
assert.equal(toolFamily('Grep'), 'search');
assert.equal(toolFamily('Glob'), 'search');
assert.equal(toolFamily('LS'), 'search');
assert.equal(toolFamily('WebSearch'), 'web');
assert.equal(toolFamily('WebFetch'), 'web');
assert.equal(toolFamily('Task'), 'subagent');
assert.equal(toolFamily('Agent'), 'subagent');
assert.equal(toolFamily('context7:query'), 'mcp');

// Diff hide-whitespace: collapses multi-line re-indentation blocks, trailing spaces, and blank lines
// while preserving genuine code edits inside the same hunk.
const wsDiff = parseDiffLines([
    '@@ -1,6 +1,7 @@',
    ' function demo() {',
    '-  const a = 1;',
    '-  const b = 2;',
    '-  return a + b;',
    '+    const a = 1;',
    '+    const b = 3;',
    '+    return a + b;   ',
    '+',
    ' }',
]);
const wsFiltered = filterWhitespaceLines(wsDiff);
assert.deepEqual(
    wsFiltered.map((l) => [l.kind, l.text.trim()]),
    [
        ['ctx', 'function demo() {'],
        ['ctx', 'const a = 1;'],
        ['del', 'const b = 2;'],
        ['add', 'const b = 3;'],
        ['ctx', 'return a + b;'],
        ['ctx', ''],
        ['ctx', '}'],
    ],
);

// Extension & filename language resolution for Shiki
assert.equal(extToLang('src/App.tsx'), 'tsx');
assert.equal(extToLang('src/Button.jsx'), 'jsx');
assert.equal(extToLang('scripts/build.mjs'), 'javascript');
assert.equal(extToLang('Dockerfile'), 'dockerfile');
assert.equal(extToLang('Makefile'), 'makefile');

// Shiki highlighting emits CSP-safe data-code-color attributes (no inline style= blocked by style-src 'self')
test('Shiki highlightedLines emits CSP-safe data-code-color tokens without inline style attributes', async () => {
    const hi = await highlightedLines('const x: number = 42;\n// hi', 'tsx', 'github-dark');
    assert.equal(hi.length, 2);
    assert.match(hi[0], /data-code-color="#[0-9a-fA-F]{6}"/);
    assert.doesNotMatch(hi[0], /\bstyle="/);
    assert.doesNotMatch(hi[0], /<\/span><\/span>/);
});

test('renderDesktopMarkdown localizes GitHub callout titles in Persian and English', () => {
    const md = [
        '> [!NOTE]\n> A note.',
        '> [!TIP]\n> A tip.',
        '> [!IMPORTANT]\n> Important info.',
        '> [!WARNING]\n> A warning.',
        '> [!CAUTION]\n> Caution notice.',
    ].join('\n\n');
    const enHtml = renderDesktopMarkdown(md, 'Copy', 'en');
    assert.match(enHtml, /<p class="xratu-callout-title">Note<\/p>/);
    assert.match(enHtml, /<p class="xratu-callout-title">Tip<\/p>/);
    assert.match(enHtml, /<p class="xratu-callout-title">Important<\/p>/);
    assert.match(enHtml, /<p class="xratu-callout-title">Warning<\/p>/);
    assert.match(enHtml, /<p class="xratu-callout-title">Caution<\/p>/);

    const faHtml = renderDesktopMarkdown(md, 'کپی', 'fa');
    assert.match(faHtml, /<p class="xratu-callout-title">نکته<\/p>/);
    assert.match(faHtml, /<p class="xratu-callout-title">پیشنهاد<\/p>/);
    assert.match(faHtml, /<p class="xratu-callout-title">مهم<\/p>/);
    assert.match(faHtml, /<p class="xratu-callout-title">هشدار<\/p>/);
    assert.match(faHtml, /<p class="xratu-callout-title">احتیاط<\/p>/);
    assert.doesNotMatch(faHtml, /<p class="xratu-callout-title">(?:Note|Tip|Important|Warning|Caution)<\/p>/);
});

test('formatDesktopError classifies raw CLI geo-block errors with network and model guidance', () => {
    const samples = [
        '403 {"error":{"code":"unsupported_country_region_territory","message":"Country, region, or territory not supported"}}',
        'Error: This service is not available in your country or location.',
        'HTTP 451 Unavailable For Legal Reasons',
        'Request geo-blocked by upstream gateway',
    ];
    for (const detail of samples) {
        const en = formatDesktopError('en', { detail });
        assert.equal(en.headline, strings.en.errGeoBlocked);
        assert.equal(en.suggestNetwork, true);
        assert.equal(en.suggestModels, true);
        assert.equal(en.tone, 'warning');
        assert.notEqual(en.headline, strings.en.failedTurn);

        const fa = formatDesktopError('fa', { detail });
        assert.equal(fa.headline, strings.fa.errGeoBlocked);
        assert.equal(fa.suggestNetwork, true);
        assert.equal(fa.suggestModels, true);
    }
});

test('transcriptLinks preserves UNC authority and rejects external absolute paths outside workspace', () => {
    assert.deepEqual(
        parseFileUrlHref('file://fileserver/share/repo/src/app.ts#L12'),
        { path: '//fileserver/share/repo/src/app.ts', hash: '#L12' },
    );
    assert.deepEqual(
        parseFileUrlHref('file:///C:/repo/src/app.ts#L5'),
        { path: 'C:/repo/src/app.ts', hash: '#L5' },
    );
    assert.deepEqual(
        parseFileUrlHref('file://localhost/home/user/repo/src/app.ts'),
        { path: '/home/user/repo/src/app.ts', hash: '' },
    );

    // Reject external POSIX, drive, UNC, and home-relative paths
    assert.equal(resolveWorkspaceRelativePath('/etc/passwd', '/home/user/repo'), null);
    assert.equal(resolveWorkspaceRelativePath('/home/user/repo-other/a.ts', '/home/user/repo'), null);
    assert.equal(resolveWorkspaceRelativePath('/home/user/repo/a.ts', undefined), null);
    assert.equal(resolveWorkspaceRelativePath('D:\\other\\a.ts', 'C:\\repo'), null);
    assert.equal(resolveWorkspaceRelativePath('file://other/share/repo/a.ts', '\\\\fileserver\\share\\repo'), null);
    assert.equal(resolveWorkspaceRelativePath('~/secret.txt', '/home/user/repo'), null);
    assert.equal(resolveWorkspaceRelativePath('../outside.ts', '/home/user/repo'), null);

    // Resolve paths genuinely inside workspace or workspace-relative
    assert.equal(resolveWorkspaceRelativePath('/home/user/repo/src/app.ts:42', '/home/user/repo'), 'src/app.ts');
    assert.equal(resolveWorkspaceRelativePath('C:\\repo\\src\\app.ts', 'C:\\repo'), 'src/app.ts');
    assert.equal(resolveWorkspaceRelativePath('file://fileserver/share/repo/src/app.ts#L9', '\\\\fileserver\\share\\repo'), 'src/app.ts');
    assert.equal(resolveWorkspaceRelativePath('./src/app.ts', '/home/user/repo'), 'src/app.ts');
    assert.equal(resolveWorkspaceRelativePath('src/app.ts', '/home/user/repo'), 'src/app.ts');
});

test('computePdfScanLayout downscales oversized pages within canvas size limits', () => {
    const tall = computePdfScanLayout(1000, 20_000);
    assert.ok(tall.scale < 1);
    assert.ok(tall.height <= 4000);
    assert.ok(tall.width <= 2400);

    const wide = computePdfScanLayout(5000, 1000);
    assert.ok(wide.scale < 1);
    assert.ok(wide.width <= 1200);
    assert.ok(wide.height <= 4000);

    const letter = computePdfScanLayout(612, 792);
    assert.ok(letter.scale > 1 && letter.scale <= 2);
    assert.ok(letter.width <= 1200);
    assert.ok(letter.height <= 4000);
});
