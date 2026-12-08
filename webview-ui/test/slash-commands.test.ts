import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    applySlashCommandPick,
    BUILTIN_SLASH_COMMANDS,
    buildSlashCommandCatalog,
    composerDirection,
    detectSlashCommand,
    filterSlashCommands,
    formatThreadAsMarkdown,
    normalizeSlashToken,
    parseEffortArgument,
    parseLoopArgument,
    parseRewindArgument,
    parseSlashSubmission,
    preferredCommandToken,
    resolveSlashCommand,
} from '../src/slashCommands';

// --- Normalization across Arabic/Persian keyboards -------------------------
assert.equal(normalizeSlashToken('/راستی'), 'راستی');
assert.equal(normalizeSlashToken('/راستي'), 'راستی'); // Arabic yeh -> Persian ی
assert.equal(normalizeSlashToken('/كانتكست'), 'کانتکست'); // Arabic kaf -> Persian ک
assert.equal(normalizeSlashToken('/باز\u200cبینی'), 'بازبینی'); // ZWNJ normalized away
assert.equal(normalizeSlashToken('/جمع-بندی'), 'جمعبندی');
assert.equal(normalizeSlashToken('/BTW'), 'btw');

// --- Composer RTL/LTR direction for bilingual slash commands ---------------
assert.equal(composerDirection('/', 'fa'), 'rtl');
assert.equal(composerDirection('/', 'en'), 'ltr');
assert.equal(composerDirection('/راستی این چجوری میشه؟', 'fa'), 'rtl');
assert.equal(composerDirection('/راستی این چجوری میشه؟', 'en'), 'rtl');
assert.equal(composerDirection('/btw is this a new thing?', 'en'), 'ltr');
assert.equal(composerDirection('/btw is this a new thing?', 'fa'), 'ltr');
assert.equal(composerDirection('سلام دنیا', 'en'), 'rtl');
assert.equal(composerDirection('hello world', 'fa'), 'ltr');

// --- detectSlashCommand ----------------------------------------------------
assert.deepEqual(detectSlashCommand('/', 1), { start: 0, caret: 1, query: '', typedPersian: false });
assert.deepEqual(detectSlashCommand('/راست', 5), { start: 0, caret: 5, query: 'راست', typedPersian: true });
assert.deepEqual(detectSlashCommand('  /bt', 5), { start: 2, caret: 5, query: 'bt', typedPersian: false });
// Paths with a second slash must NOT trigger the slash popup
assert.equal(detectSlashCommand('/usr/bin', 8), null);
assert.equal(detectSlashCommand('/usr/bin', 4), null);
// After whitespace (typing arguments), the popup closes
assert.equal(detectSlashCommand('/راستی این چجوری میشه؟', 22), null);
assert.equal(detectSlashCommand('check /btw', 10), null);

// --- parseSlashSubmission & resolveSlashCommand ----------------------------
const faBtw = parseSlashSubmission('/راستی این چجوری میشه؟');
assert.deepEqual(faBtw, {
    rawName: 'راستی',
    normalized: 'راستی',
    args: 'این چجوری میشه؟',
    usedPersian: true,
});
assert.equal(resolveSlashCommand(BUILTIN_SLASH_COMMANDS, faBtw!.rawName)?.name, 'btw');
assert.equal(resolveSlashCommand(BUILTIN_SLASH_COMMANDS, 'باز\u200cبینی')?.name, 'review');
assert.equal(resolveSlashCommand(BUILTIN_SLASH_COMMANDS, 'فشرده')?.name, 'compact');
assert.equal(resolveSlashCommand(BUILTIN_SLASH_COMMANDS, 'برگرد')?.name, 'rewind');
assert.equal(resolveSlashCommand(BUILTIN_SLASH_COMMANDS, 'پروکسی')?.name, 'proxy');

// --- Cross-language fuzzy filter & adaptive insertion ----------------------
const catalog = buildSlashCommandCatalog({
    locale: 'fa',
    discovered: [
        {
            name: 'pr-comments',
            description: 'Address GitHub PR comments',
            descriptionFa: 'رسیدگی به نظرات PR',
            source: 'engine-claude',
            engineId: 'claude',
            passthrough: true,
        },
        {
            name: 'deploy',
            aliases: ['انتشار'],
            description: 'Deploy build',
            source: 'project-xratu',
            template: 'Deploy $ARGUMENTS',
        },
    ],
    skills: [{ name: 'api-check', description: 'Check API schemas' }],
    activeEngine: 'claude',
});

assert.equal(filterSlashCommands(catalog, 'راست')[0]?.name, 'btw');
assert.equal(filterSlashCommands(catalog, 'btw')[0]?.name, 'btw');
assert.equal(filterSlashCommands(catalog, 'انتش')[0]?.name, 'deploy');
assert.equal(filterSlashCommands(catalog, 'pr-com')[0]?.name, 'pr-comments');
assert.equal(filterSlashCommands(catalog, 'api-ch')[0]?.name, 'api-check');

const btwItem = resolveSlashCommand(catalog, 'btw')!;
assert.equal(preferredCommandToken(btwItem, 'fa', true, 'راست'), 'راستی');
assert.equal(preferredCommandToken(btwItem, 'fa', false, ''), 'راستی');
assert.equal(preferredCommandToken(btwItem, 'fa', false, 'bt'), 'btw');
assert.equal(preferredCommandToken(btwItem, 'en', true, 'راست'), 'راستی');
assert.equal(preferredCommandToken(btwItem, 'en', false, 'bt'), 'btw');

assert.deepEqual(applySlashCommandPick('/راس', 0, 4, 'راستی', true), { text: '/راستی ', caret: 7 });
assert.deepEqual(applySlashCommandPick('/bt', 0, 3, 'btw', true), { text: '/btw ', caret: 5 });

// --- Effort, Loop, Rewind parsers & Markdown Export ------------------------
assert.deepEqual(parseEffortArgument('زیاد'), { valid: true, level: 'high' });
assert.deepEqual(parseEffortArgument('حداکثر'), { valid: true, level: 'max' });
assert.deepEqual(parseEffortArgument('پیشفرض'), { valid: true, level: null });
assert.deepEqual(parseEffortArgument('invalid-xyz'), { valid: false });

assert.deepEqual(parseLoopArgument('15m Check CI'), {
    schedule: { type: 'interval', everyMs: 900_000 },
    prompt: 'Check CI',
    label: '15m',
});
assert.deepEqual(parseLoopArgument('۳۰د وضعیت تست ها را بررسی کن'), {
    schedule: { type: 'interval', everyMs: 1_800_000 },
    prompt: 'وضعیت تست ها را بررسی کن',
    label: '30د',
});
assert.deepEqual(parseLoopArgument('روزانه 09:30 خلاصه روزانه'), {
    schedule: { type: 'fixed_time', timeOfDay: '09:30' },
    prompt: 'خلاصه روزانه',
    label: 'daily 09:30',
});

assert.deepEqual(parseRewindArgument(''), { turns: 1, restoreFiles: true });
assert.deepEqual(parseRewindArgument('۳ بدون-فایل'), { turns: 3, restoreFiles: false });

const md = formatThreadAsMarkdown({
    projectId: '11111111-1111-4111-8111-111111111111',
    sessionId: '22222222-2222-4222-8222-222222222222',
    title: 'Demo chat',
    model: 'gpt-5',
    engineId: 'xratu',
    messages: [
        { id: '33333333-3333-4333-8333-333333333333', role: 'user', content: 'Hello', status: 'complete' },
        { id: '44444444-4444-4444-8444-444444444444', role: 'assistant', content: 'Hi there!', status: 'complete' },
    ],
    run: null,
}, 'MyApp');
assert.match(md, /# Demo chat/);
assert.match(md, /## User[\s\S]*Hello/);
assert.match(md, /## Assistant[\s\S]*Hi there!/);

// --- Verify slashCommands.ts Persian display strings obey Xratu orthography -
const src = fs.readFileSync(path.resolve('webview-ui/src/slashCommands.ts'), 'utf8');
assert.equal(/\u200c/.test(src), false, 'No ZWNJ in slashCommands.ts');
assert.equal(/\u064a/.test(src), false, 'No Arabic yeh in slashCommands.ts');
assert.equal(/\u0643/.test(src), false, 'No Arabic kaf in slashCommands.ts');

console.log('slash-commands.test.ts: all assertions passed');
