/**
 * Comprehensive Bilingual (English + Persian RTL) Slash Commands registry,
 * tokenizer, fuzzy cross-language matcher, and argument parsers.
 *
 * Pure module (zero React / DOM / Node dependencies) - unit-tested directly
 * in `webview-ui/test/slash-commands.test.ts`.
 *
 * All Persian display strings strictly follow Xratu orthography rules:
 * no ZWNJ (\u200c), Persian ی/ک, no Arabic diacritics/tatweel.
 * Runtime matching normalizes Arabic yeh/kaf, ZWNJ, and diacritics so users
 * on any Persian keyboard layout match effortlessly.
 */

import type { Locale } from '../../desktop/shared/contracts';
import type { DesktopSlashCommandView } from '../../desktop/shared/ecosystem-contracts';
import type { DesktopEngineId } from '../../desktop/shared/orchestration-contracts';
import type { ThreadSnapshot } from '../../desktop/shared/thread-contracts';
import type { SkillMentionItem } from './mention';
import { hasRightToLeftLetter, textDirection } from './textDirection';

export type SlashCommandCategory =
    | 'session'
    | 'mode'
    | 'workflow'
    | 'workbench'
    | 'engine'
    | 'custom'
    | 'skill';

export type SlashArgMode = 'none' | 'optional' | 'required';

export interface SlashCommandItem {
    /** Unique stable identifier (e.g. `builtin:btw`, `custom:deploy`, `engine:claude:pr-comments`, `skill:code-review`). */
    id: string;
    /** Primary English command name without leading `/` (e.g. `btw`). */
    name: string;
    /** Primary Persian display command name without leading `/` (e.g. `راستی`). */
    faName?: string;
    /** Extra English & Persian aliases without leading `/`. */
    aliases?: readonly string[];
    category: SlashCommandCategory;
    descriptionEn: string;
    descriptionFa: string;
    argHintEn?: string;
    argHintFa?: string;
    argMode: SlashArgMode;
    /** When true, picking from popup with Enter on a partial prefix executes immediately instead of waiting for args. */
    runOnPick?: boolean;
    /** Can run even while the current thread is actively streaming a turn. */
    allowWhileBusy?: boolean;
    /** Optional badge label (e.g. `Claude Code`, `Codex`, `OpenCode`, `Custom`, `Skill`). */
    badge?: string;
    /** Original discovered custom/engine command metadata. */
    discovered?: DesktopSlashCommandView;
    /** Original skill metadata when `category === 'skill'`. */
    skill?: SkillMentionItem;
}

export interface SlashTriggerState {
    /** Index of the leading `/` in the composer text. */
    start: number;
    /** Caret position at the end of the active slash token. */
    caret: number;
    /** Raw query typed after `/` up to the caret. */
    query: string;
    /** True when the user typed Persian/RTL letters in the query. */
    typedPersian: boolean;
}

export interface ParsedSlashSubmission {
    /** Raw command token (without leading `/`, original casing/script). */
    rawName: string;
    /** Normalized lookup token. */
    normalized: string;
    /** Everything after the first whitespace (trimmed). */
    args: string;
    /** Whether the user invoked the command using a Persian/RTL name. */
    usedPersian: boolean;
}

/**
 * Normalize a slash token or search term across English & Persian keyboards:
 * - Lowercases ASCII
 * - Converts Arabic yeh (U+064A, U+0649) -> Persian yeh (U+06CC)
 * - Converts Arabic kaf (U+0643) -> Persian kaf (U+06A9)
 * - Strips Arabic diacritics, tatweel, ZWNJ (U+200C), and zero-width chars
 * - Collapses hyphens/underscores in Persian tokens so hyphenated and joined forms all match.
 */
export function normalizeSlashToken(raw: string): string {
    const cleaned = raw
        .trim()
        .replace(/^\/+/, '')
        .toLowerCase()
        .replace(/[\u064a\u0649]/g, '\u06cc')
        .replace(/\u0643/g, '\u06a9')
        .replace(/[\u064b-\u0652\u0670\u0640\u200c\u200d\u200e\u200f]/g, '');
    if (hasRightToLeftLetter(cleaned)) {
        return cleaned.replace(/[-_\s]+/g, '');
    }
    return cleaned;
}

/** Convert Persian/Arabic-Indic digits (`۰-۹`, `٠-٩`) to ASCII digits (`0-9`). */
export function normalizeDigits(raw: string): string {
    return raw
        .replace(/[\u06f0-\u06f9]/g, (ch) => String(ch.charCodeAt(0) - 0x06f0))
        .replace(/[\u0660-\u0669]/g, (ch) => String(ch.charCodeAt(0) - 0x0660));
}

/**
 * Compute rock-solid text direction for the composer textarea so that:
 * - Typing `/` alone in Persian UI stays cleanly RTL on the right edge (never jumps to LTR!).
 * - Typing `/راستی این چجوری میشه؟` renders in crisp RTL with `/` on the right edge followed leftward by Persian text.
 * - Typing `/btw is this a new thing?` renders in crisp LTR with `/btw` on the left edge.
 * - Ordinary prose uses Xratu's sentence-majority `textDirection` with locale fallback.
 */
export function composerDirection(value: string, locale: Locale): 'rtl' | 'ltr' {
    const fallback: 'rtl' | 'ltr' = locale === 'fa' ? 'rtl' : 'ltr';
    const trimmedStart = value.trimStart();
    if (!trimmedStart) return fallback;

    if (trimmedStart.startsWith('/')) {
        const afterSlash = trimmedStart.slice(1);
        const firstSpace = afterSlash.search(/\s/);
        const cmdToken = firstSpace === -1 ? afterSlash : afterSlash.slice(0, firstSpace);
        if (hasRightToLeftLetter(cmdToken)) return 'rtl';
        if (/[A-Za-z]/.test(cmdToken)) return 'ltr';
        // Only `/` or digits/punctuation typed so far: preserve the active UI locale direction.
        return fallback;
    }

    return textDirection(value) ?? fallback;
}

/**
 * Detect an open slash-command token at the start of the composer.
 * Only activates for a leading `/` (ignoring leading whitespace), with no
 * whitespace or path separator (`/`, `\`) inside the token up to `caret`.
 */
export function detectSlashCommand(text: string, caret: number): SlashTriggerState | null {
    if (caret <= 0 || caret > text.length) return null;
    const leadMatch = /^\s*/.exec(text);
    const start = leadMatch ? leadMatch[0].length : 0;
    if (text[start] !== '/' || caret <= start) return null;

    // Must not have whitespace before caret inside the slash token.
    const query = text.slice(start + 1, caret);
    if (/\s/.test(query)) return null;
    if (query.length > 64) return null;

    // Check full token up to next whitespace - a second `/` or `\` means a file path (e.g. `/usr/bin`).
    let tokenEnd = caret;
    while (tokenEnd < text.length && !/\s/.test(text[tokenEnd])) tokenEnd++;
    const fullToken = text.slice(start + 1, tokenEnd);
    if (/[/\\]/.test(fullToken)) return null;

    return {
        start,
        caret,
        query,
        typedPersian: hasRightToLeftLetter(query),
    };
}

/** Parse a submitted composer prompt to see if it starts with a slash command. */
export function parseSlashSubmission(text: string): ParsedSlashSubmission | null {
    const trimmed = text.trim();
    if (!trimmed.startsWith('/')) return null;
    const match = /^\/([^\s/\\]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (!match) return null;
    const rawName = match[1];
    if (!rawName || rawName.length > 64) return null;
    const normalized = normalizeSlashToken(rawName);
    if (!normalized) return null;
    return {
        rawName,
        normalized,
        args: (match[2] ?? '').trim(),
        usedPersian: hasRightToLeftLetter(rawName),
    };
}

/**
 * Pick the best command display label to insert into the composer when the user
 * selects an item from the `/` popup:
 * - If user typed Persian letters, or UI is Persian with empty query and command has a `faName`: insert Persian `faName`.
 * - Otherwise insert the English `name`.
 */
export function preferredCommandToken(
    item: SlashCommandItem,
    locale: Locale,
    typedPersian: boolean,
    query: string,
): string {
    if (item.faName && (typedPersian || (locale === 'fa' && !query.trim()))) {
        return item.faName;
    }
    return item.name;
}

/** Replace the `/query` token with `/chosenCommand` (plus optional trailing space). */
export function applySlashCommandPick(
    text: string,
    start: number,
    caret: number,
    chosenToken: string,
    appendSpace = true,
): { text: string; caret: number } {
    const before = text.slice(0, start);
    const after = text.slice(caret);
    const inserted = `/${chosenToken}`;
    const spacer = appendSpace && (after.length === 0 || !/^\s/.test(after)) ? ' ' : '';
    const merged = `${before}${inserted}${spacer}${after}`;
    return {
        text: merged,
        caret: before.length + inserted.length + spacer.length,
    };
}

// ---------------------------------------------------------------------------
// Built-in Slash Command Catalog (45+ real, end-to-end wired commands)
// ---------------------------------------------------------------------------

export const BUILTIN_SLASH_COMMANDS: readonly SlashCommandItem[] = [
    // ── Session & Context ───────────────────────────────────────────────────
    {
        id: 'builtin:btw',
        name: 'btw',
        faName: 'راستی',
        aliases: ['side', 'جانبی', 'فرعی'],
        category: 'session',
        descriptionEn: 'Fork into a sidebar side chat to ask a quick question without cluttering this thread',
        descriptionFa: 'ساخت انشعاب در گفتگوی جانبی کنار صفحه برای پرسیدن سوال بدون شلوغ کردن این گفتگو',
        argHintEn: '[question]',
        argHintFa: '[سوال]',
        argMode: 'optional',
        runOnPick: false,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:compact',
        name: 'compact',
        faName: 'فشرده',
        aliases: ['خلاصه'],
        category: 'session',
        descriptionEn: 'Summarize and compress conversation history to free context window space',
        descriptionFa: 'خلاصه سازی و فشرده کردن تاریخچه گفتگو برای آزاد شدن فضای کانتکست',
        argHintEn: '[focus instruction]',
        argHintFa: '[موضوع تمرکز]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:rewind',
        name: 'rewind',
        faName: 'برگرد',
        aliases: ['undo', 'بازگشت', 'عقب'],
        category: 'session',
        descriptionEn: 'Rewind the last N turns and safely restore their file checkpoints',
        descriptionFa: 'برگرداندن آخرین نوبت ها و بازگردانی امن تغییرات فایل ها از چکپوینت',
        argHintEn: '[turns=1] [no-files]',
        argHintFa: '[تعداد=1]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:context',
        name: 'context',
        faName: 'کانتکست',
        aliases: ['زمینه'],
        category: 'session',
        descriptionEn: 'Inspect live context window breakdown, loaded rules, skills, and cache hits',
        descriptionFa: 'نمایش نمودار مصرف کانتکست، قوانین بارگذاری شده، مهارت ها و کش',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:status',
        name: 'status',
        faName: 'وضعیت',
        category: 'session',
        descriptionEn: 'Show current engine, model, mode, git branch, proxy route, and session grants',
        descriptionFa: 'نمایش وضعیت موتور فعال، مدل، حالت اجرا، برنچ گیت، پروکسی و دسترسی ها',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:fork',
        name: 'fork',
        faName: 'انشعاب',
        aliases: ['شاخه'],
        category: 'session',
        descriptionEn: 'Branch this conversation into a new independent thread',
        descriptionFa: 'ساخت یک گفتگوی مستقل جدید از ادامه همین گفتگو',
        argHintEn: '[title]',
        argHintFa: '[عنوان]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:new',
        name: 'new',
        faName: 'جدید',
        aliases: ['clear', 'پاک', 'تازه'],
        category: 'session',
        descriptionEn: 'Start a fresh conversation thread in this project',
        descriptionFa: 'شروع یک گفتگوی تازه در همین پروژه',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:rename',
        name: 'rename',
        faName: 'نام',
        aliases: ['title', 'عنوان'],
        category: 'session',
        descriptionEn: 'Rename the active conversation thread',
        descriptionFa: 'تغییر عنوان گفتگوی فعلی',
        argHintEn: '<new title>',
        argHintFa: '<عنوان جدید>',
        argMode: 'required',
        runOnPick: false,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:copy',
        name: 'copy',
        faName: 'کپی',
        category: 'session',
        descriptionEn: 'Copy the last assistant reply to your clipboard',
        descriptionFa: 'کپی کردن آخرین پاسخ دستیار در کلیپبورد',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:export',
        name: 'export',
        faName: 'خروجی',
        aliases: ['ذخیره'],
        category: 'session',
        descriptionEn: 'Export this conversation as Markdown (save file or copy)',
        descriptionFa: 'خروجی گرفتن از کل گفتگو به شکل فایل مارکداون یا کپی',
        argHintEn: '[file|copy]',
        argHintFa: '[فایل|کپی]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:stop',
        name: 'stop',
        faName: 'توقف',
        aliases: ['cancel', 'بسه'],
        category: 'session',
        descriptionEn: 'Stop the currently streaming agent turn',
        descriptionFa: 'توقف اجرای در حال انجام ایجنت',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:pin',
        name: 'pin',
        faName: 'پین',
        aliases: ['سنجاق'],
        category: 'session',
        descriptionEn: 'Pin or unpin the current thread in the sidebar',
        descriptionFa: 'پین کردن یا برداشتن پین گفتگوی فعلی در نوار کناری',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:settle',
        name: 'settle',
        faName: 'تکمیل',
        aliases: ['تمام'],
        category: 'session',
        descriptionEn: 'Mark the current thread as settled or active',
        descriptionFa: 'علامت زدن گفتگوی فعلی به عنوان انجام شده',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:archive',
        name: 'archive',
        faName: 'بایگانی',
        aliases: ['آرشیو'],
        category: 'session',
        descriptionEn: 'Archive the current thread',
        descriptionFa: 'انتقال گفتگوی فعلی به بایگانی',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },

    // ── Execution Mode, Model & Engine ──────────────────────────────────────
    {
        id: 'builtin:plan',
        name: 'plan',
        faName: 'برنامه',
        aliases: ['پلن', 'طرح'],
        category: 'mode',
        descriptionEn: 'Switch to read-only Plan mode (or immediately plan a prompt)',
        descriptionFa: 'تغییر به حالت برنامه ریزی فقط خواندنی (یا برنامه ریزی مستقیم دستور)',
        argHintEn: '[prompt]',
        argHintFa: '[درخواست]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:build',
        name: 'build',
        faName: 'ساخت',
        aliases: [],
        category: 'mode',
        descriptionEn: 'Return to Build mode with your previous permissions',
        descriptionFa: 'برگشت به حالت ساخت با دسترسی قبلی',
        argHintEn: '[prompt]',
        argHintFa: '[درخواست]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:ask',
        name: 'ask',
        faName: 'تایید',
        aliases: ['سوال'],
        category: 'mode',
        descriptionEn: 'Switch to Ask mode (confirm before edits and terminal commands)',
        descriptionFa: 'تغییر به حالت با تایید قبل از ویرایش فایل و اجرای دستور',
        argHintEn: '[prompt]',
        argHintFa: '[درخواست]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:auto',
        name: 'auto',
        faName: 'خودکار',
        aliases: ['auto-edit'],
        category: 'mode',
        descriptionEn: 'Switch to Auto-edit mode (auto-apply workspace edits, ask for shell)',
        descriptionFa: 'تغییر به حالت ویرایش خودکار (تایید خودکار ویرایش ها)',
        argHintEn: '[prompt]',
        argHintFa: '[درخواست]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:full',
        name: 'full',
        faName: 'کامل',
        aliases: ['yolo'],
        category: 'mode',
        descriptionEn: 'Switch to Full access mode (auto-approve edits & commands)',
        descriptionFa: 'تغییر به حالت دسترسی کامل (اجرای خودکار ویرایش ها و دستورها)',
        argHintEn: '[prompt]',
        argHintFa: '[درخواست]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:model',
        name: 'model',
        faName: 'مدل',
        aliases: ['models'],
        category: 'mode',
        descriptionEn: 'Open model picker or switch directly to a matching model name',
        descriptionFa: 'باز کردن انتخابگر مدل یا تغییر مستقیم به مدل دلخواه',
        argHintEn: '[model-name]',
        argHintFa: '[نام مدل]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:effort',
        name: 'effort',
        faName: 'تفکر',
        aliases: ['think', 'reasoning', 'دقت'],
        category: 'mode',
        descriptionEn: 'Set reasoning effort (none, low, medium, high, max, default)',
        descriptionFa: 'تنظیم عمق تفکر مدل (خاموش، کم، متوسط، زیاد، حداکثر، پیشفرض)',
        argHintEn: '[low|medium|high|max|default]',
        argHintFa: '[کم|متوسط|زیاد|حداکثر|پیشفرض]',
        argMode: 'optional',
        runOnPick: false,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:engine',
        name: 'engine',
        faName: 'موتور',
        aliases: ['engines'],
        category: 'mode',
        descriptionEn: 'Switch thread engine (xratu, claude, codex, opencode, antigravity) or open Engines settings',
        descriptionFa: 'تغییر موتور گفتگو (xratu، claude، codex، opencode، antigravity) یا باز کردن تنظیمات موتورها',
        argHintEn: '[xratu|claude|codex|opencode|antigravity]',
        argHintFa: '[xratu|claude|codex|opencode|antigravity]',
        argMode: 'optional',
        runOnPick: false,
        allowWhileBusy: false,
    },

    // ── Frontier Agent Workflows ────────────────────────────────────────────
    {
        id: 'builtin:review',
        name: 'review',
        faName: 'بازبینی',
        aliases: ['مرور'],
        category: 'workflow',
        descriptionEn: 'Run a thorough code review of current git changes or a target path',
        descriptionFa: 'بازبینی دقیق کدهای تغییر یافته گیت یا مسیر مشخص برای یافتن باگ و مشکل',
        argHintEn: '[path or branch]',
        argHintFa: '[مسیر یا برنچ]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:init',
        name: 'init',
        faName: 'شروع',
        aliases: ['مقدمه'],
        category: 'workflow',
        descriptionEn: 'Analyze the repository and generate or refine AGENTS.md project rules',
        descriptionFa: 'تحلیل ساختار پروژه و ساخت یا تکمیل فایل راهنمای AGENTS.md',
        argHintEn: '[extra notes]',
        argHintFa: '[نکات اضافه]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:recap',
        name: 'recap',
        faName: 'جمعبندی',
        aliases: ['گزارش'],
        category: 'workflow',
        descriptionEn: 'Generate a crisp summary of completed work, changed files, and next steps',
        descriptionFa: 'ارائه خلاصه دقیق از کارهای انجام شده، فایل های تغییر یافته و قدم های بعدی',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:commit',
        name: 'commit',
        faName: 'کامیت',
        aliases: ['ثبت'],
        category: 'workflow',
        descriptionEn: 'Inspect git diff and create a clean conventional commit',
        descriptionFa: 'بررسی تغییرات گیت و ساخت یک کامیت تمیز با پیام مناسب',
        argHintEn: '[message hint]',
        argHintFa: '[توضیح کامیت]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:fix',
        name: 'fix',
        faName: 'رفع',
        aliases: ['تعمیر', 'دیباگ'],
        category: 'workflow',
        descriptionEn: 'Diagnose root cause, fix a bug or failing test, and verify',
        descriptionFa: 'ریشه یابی باگ یا خطای تست، اصلاح کد و تایید نهایی',
        argHintEn: '[error or target]',
        argHintFa: '[خطا یا بخش هدف]',
        argMode: 'optional',
        runOnPick: false,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:explain',
        name: 'explain',
        faName: 'توضیح',
        aliases: ['شرح'],
        category: 'workflow',
        descriptionEn: 'Explain how a file, symbol, or architecture works (read-only Plan mode)',
        descriptionFa: 'توضیح معماری و نحوه کارکرد یک فایل یا بخش از کد (فقط خواندنی)',
        argHintEn: '<file or topic>',
        argHintFa: '<فایل یا موضوع>',
        argMode: 'optional',
        runOnPick: false,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:test',
        name: 'test',
        faName: 'تست',
        aliases: ['آزمون'],
        category: 'workflow',
        descriptionEn: 'Write or run targeted tests for recent changes or a specific module',
        descriptionFa: 'نوشتن یا اجرای تست های هدفمند برای تغییرات اخیر یا ماژول مشخص',
        argHintEn: '[target]',
        argHintFa: '[بخش هدف]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:security',
        name: 'security',
        faName: 'امنیت',
        aliases: ['security-review', 'audit'],
        category: 'workflow',
        descriptionEn: 'Run a focused security audit on pending changes or a module',
        descriptionFa: 'بررسی امنیتی دقیق روی تغییرات یا کد برای یافتن آسیب پذیری ها',
        argHintEn: '[target]',
        argHintFa: '[مسیر هدف]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:subagent',
        name: 'subagent',
        faName: 'زیرایجنت',
        aliases: ['agent', 'spawn'],
        category: 'workflow',
        descriptionEn: 'Spawn a parallel child sub-session in the Agents panel (e.g. /subagent @explore ...)',
        descriptionFa: 'اجرای یک زیرنشست موازی در پنل ایجنت ها برای تحقیق یا بررسی همزمان',
        argHintEn: '[@profile] <task>',
        argHintFa: '[@پروفایل] <وظیفه>',
        argMode: 'required',
        runOnPick: false,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:loop',
        name: 'loop',
        faName: 'زمانبندی',
        aliases: ['schedule', 'تکرار', 'روتین'],
        category: 'workflow',
        descriptionEn: 'Create a recurring scheduled routine (e.g. /loop 30m Check CI & summarize)',
        descriptionFa: 'ساخت کار زمانبندی شده تکراری (مثلا /زمانبندی 30m وضعیت تست ها رو بررسی کن)',
        argHintEn: '[15m|1h|daily 09:00] <prompt>',
        argHintFa: '[15m|1h] <دستور>',
        argMode: 'optional',
        runOnPick: false,
        allowWhileBusy: true,
    },

    // ── Workbench, Git, Proxy & Utilities ───────────────────────────────────
    {
        id: 'builtin:diff',
        name: 'diff',
        faName: 'تغییرات',
        aliases: ['changes', 'دیف'],
        category: 'workbench',
        descriptionEn: 'Open the Diff review surface in the right panel',
        descriptionFa: 'باز کردن پنل بررسی تغییرات و دیف در نوار سمت مقابل',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:files',
        name: 'files',
        faName: 'فایلها',
        category: 'workbench',
        descriptionEn: 'Open the interactive Files browser in the right panel',
        descriptionFa: 'باز کردن درخت فایل های پروژه در پنل کناری',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:terminal',
        name: 'terminal',
        faName: 'ترمینال',
        aliases: ['term', 'sh'],
        category: 'workbench',
        descriptionEn: 'Toggle the PTY terminal drawer or run a command inside it',
        descriptionFa: 'باز و بسته کردن ترمینال پایین صفحه یا اجرای مستقیم دستور در اون',
        argHintEn: '[command]',
        argHintFa: '[دستور]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:browser',
        name: 'browser',
        faName: 'مرورگر',
        aliases: ['وب'],
        category: 'workbench',
        descriptionEn: 'Open the shared live browser panel (optionally navigating to a URL)',
        descriptionFa: 'باز کردن مرورگر مشترک درون برنامه (با امکان رفتن مستقیم به آدرس)',
        argHintEn: '[url]',
        argHintFa: '[آدرس وب]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:agents',
        name: 'agents',
        faName: 'ایجنتها',
        aliases: ['subsessions'],
        category: 'workbench',
        descriptionEn: 'Open the Agents panel',
        descriptionFa: 'باز کردن پنل ایجنت ها',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:prs',
        name: 'prs',
        faName: 'پولریکوئست',
        aliases: ['pr'],
        category: 'workbench',
        descriptionEn: 'Open Pull Requests manager or link a GitHub PR URL to this thread',
        descriptionFa: 'باز کردن بخش PR ها یا اتصال مستقیم لینک PR به این گفتگو',
        argHintEn: '[github-pr-url]',
        argHintFa: '[لینک PR]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:worktree',
        name: 'worktree',
        faName: 'ورکتری',
        aliases: ['ایزوله'],
        category: 'workbench',
        descriptionEn: 'Create an isolated Git worktree for this thread',
        descriptionFa: 'ساخت یک ورک تری ایزوله گیت برای کار همزمان در این گفتگو',
        argHintEn: '[branch-name]',
        argHintFa: '[نام برنچ]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:branch',
        name: 'branch',
        faName: 'برنچ',
        category: 'workbench',
        descriptionEn: 'Open the Git branch picker or checkout a branch directly',
        descriptionFa: 'باز کردن انتخابگر برنچ گیت یا رفتن مستقیم به برنچ دلخواه',
        argHintEn: '[branch-name]',
        argHintFa: '[نام برنچ]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: false,
    },
    {
        id: 'builtin:cost',
        name: 'cost',
        faName: 'هزینه',
        aliases: ['usage', 'مصرف'],
        category: 'workbench',
        descriptionEn: 'Open dual USD + Toman usage and spend breakdown',
        descriptionFa: 'نمایش گزارش مصرف توکن و هزینه به دلار و تومان',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:proxy',
        name: 'proxy',
        faName: 'پروکسی',
        aliases: ['مسیر'],
        category: 'workbench',
        descriptionEn: 'Switch thread proxy route (auto, direct, rotate) or open Proxy Studio',
        descriptionFa: 'تغییر مسیر پروکسی گفتگو (خودکار، مستقیم، تعویض IP) یا باز کردن تنظیمات پروکسی',
        argHintEn: '[auto|direct|rotate|studio]',
        argHintFa: '[خودکار|مستقیم|تعویض]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:offline',
        name: 'offline',
        faName: 'آفلاین',
        category: 'workbench',
        descriptionEn: 'Toggle Offline mode (blocks remote providers while keeping local models)',
        descriptionFa: 'روشن یا خاموش کردن حالت آفلاین (مسدود کردن سرورهای راه دور)',
        argHintEn: '[on|off]',
        argHintFa: '[روشن|خاموش]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:doctor',
        name: 'doctor',
        faName: 'تشخیص',
        aliases: ['دکتر', 'سلامت'],
        category: 'workbench',
        descriptionEn: 'Run a live health check on model connection, proxy, Git, CLI engines, and MCP',
        descriptionFa: 'بررسی سلامت اتصال مدل، پروکسی، گیت، موتورهای CLI و سرورهای MCP',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:mcp',
        name: 'mcp',
        faName: 'امسیپی',
        category: 'workbench',
        descriptionEn: 'Open MCP servers and Marketplace settings',
        descriptionFa: 'باز کردن تنظیمات سرورها و فروشگاه MCP',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:skills',
        name: 'skills',
        faName: 'مهارتها',
        category: 'workbench',
        descriptionEn: 'Open Skills, instructions, and hooks settings',
        descriptionFa: 'باز کردن تنظیمات مهارت ها، دستورالعمل ها و هوک ها',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:hooks',
        name: 'hooks',
        faName: 'هوکها',
        category: 'workbench',
        descriptionEn: 'Open deterministic Lifecycle Hooks settings',
        descriptionFa: 'باز کردن تنظیمات هوک های چرخه اجرا',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:permissions',
        name: 'permissions',
        faName: 'دسترسیها',
        category: 'workbench',
        descriptionEn: 'Open Permissions & project scripts settings',
        descriptionFa: 'باز کردن تنظیمات مجوزها و اسکریپت های پروژه',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:theme',
        name: 'theme',
        faName: 'تم',
        aliases: ['ظاهر', 'پوسته'],
        category: 'workbench',
        descriptionEn: 'Switch color mode or unified theme (dark, light, system, sakura, obsidian, nordic, velvet, amber, linen)',
        descriptionFa: 'تغییر حالت رنگ یا تم یکپارچه (تاریک، روشن، سیستم، ساکورا، ابسیدین و غیره)',
        argHintEn: '[dark|light|system|preset]',
        argHintFa: '[تاریک|روشن|سیستم]',
        argMode: 'optional',
        runOnPick: false,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:lang',
        name: 'lang',
        faName: 'زبان',
        aliases: ['language', 'فارسی', 'انگلیسی'],
        category: 'workbench',
        descriptionEn: 'Switch interface language between English and Persian',
        descriptionFa: 'تغییر زبان برنامه بین فارسی و انگلیسی',
        argHintEn: '[en|fa]',
        argHintFa: '[fa|en]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:settings',
        name: 'settings',
        faName: 'تنظیمات',
        aliases: ['config'],
        category: 'workbench',
        descriptionEn: 'Open Settings studio (optionally jumping to a section name)',
        descriptionFa: 'باز کردن پنجره تنظیمات (با امکان رفتن مستقیم به بخش دلخواه)',
        argHintEn: '[section]',
        argHintFa: '[نام بخش]',
        argMode: 'optional',
        runOnPick: true,
        allowWhileBusy: true,
    },
    {
        id: 'builtin:help',
        name: 'help',
        faName: 'راهنما',
        aliases: ['commands', 'کمک'],
        category: 'workbench',
        descriptionEn: 'Browse all English & Persian slash commands, engine commands, and custom commands',
        descriptionFa: 'مشاهده فهرست کامل همه دستورهای فارسی، انگلیسی، موتورها و دستورهای سفارشی',
        argMode: 'none',
        runOnPick: true,
        allowWhileBusy: true,
    },
];

function engineBadgeLabel(engineId?: string): string | undefined {
    if (engineId === 'claude') return 'Claude Code';
    if (engineId === 'codex') return 'Codex';
    if (engineId === 'opencode') return 'OpenCode';
    if (engineId === 'antigravity') return 'Antigravity';
    return undefined;
}

/**
 * Merge built-in commands with host-discovered custom `.md` commands,
 * engine-exposed native commands, and enabled cross-harness Skills (`SKILL.md`).
 */
export function buildSlashCommandCatalog(opts: {
    discovered?: readonly DesktopSlashCommandView[];
    skills?: readonly SkillMentionItem[];
    activeEngine?: DesktopEngineId;
    locale: Locale;
}): SlashCommandItem[] {
    const out: SlashCommandItem[] = [...BUILTIN_SLASH_COMMANDS];
    const takenNames = new Set<string>();
    for (const item of out) {
        takenNames.add(normalizeSlashToken(item.name));
        if (item.faName) takenNames.add(normalizeSlashToken(item.faName));
        for (const a of item.aliases ?? []) takenNames.add(normalizeSlashToken(a));
    }

    for (const cmd of opts.discovered ?? []) {
        const isEngineNative = cmd.source.startsWith('engine-');
        const norm = normalizeSlashToken(cmd.name);
        if (!norm) continue;
        // Skip duplicate engine-native commands already covered by unified built-ins
        // unless they are custom `.md` files (which get priority visibility in Custom!).
        if (isEngineNative && takenNames.has(norm)) continue;
        const badge = isEngineNative
            ? engineBadgeLabel(cmd.engineId)
            : cmd.source.startsWith('project-')
                ? (opts.locale === 'fa' ? 'سفارشی پروژه' : 'Project')
                : (opts.locale === 'fa' ? 'سفارشی عمومی' : 'Global');
        const faAlias = cmd.aliases?.find((a) => hasRightToLeftLetter(a));
        const otherAliases = cmd.aliases?.filter((a) => a !== faAlias);
        out.push({
            id: `${isEngineNative ? 'engine' : 'custom'}:${cmd.source}:${cmd.name}`,
            name: cmd.name,
            ...(faAlias ? { faName: faAlias } : {}),
            ...(otherAliases?.length ? { aliases: otherAliases } : {}),
            category: isEngineNative ? 'engine' : 'custom',
            descriptionEn: cmd.description,
            descriptionFa: cmd.descriptionFa ?? cmd.description,
            ...(cmd.argumentHint ? { argHintEn: cmd.argumentHint, argHintFa: cmd.argumentHint } : {}),
            argMode: cmd.argumentHint ? 'optional' : 'optional',
            runOnPick: !cmd.argumentHint,
            allowWhileBusy: false,
            badge,
            discovered: cmd,
        });
        takenNames.add(norm);
    }

    for (const skill of opts.skills ?? []) {
        const norm = normalizeSlashToken(skill.name);
        if (!norm || takenNames.has(norm)) continue;
        out.push({
            id: `skill:${skill.name}`,
            name: skill.name,
            category: 'skill',
            descriptionEn: skill.description || `Invoke skill $${skill.name}`,
            descriptionFa: skill.description || `اجرای مهارت $${skill.name}`,
            argHintEn: '[instructions]',
            argHintFa: '[توضیحات]',
            argMode: 'optional',
            runOnPick: false,
            allowWhileBusy: false,
            badge: opts.locale === 'fa' ? 'مهارت' : 'Skill',
            skill,
        });
        takenNames.add(norm);
    }

    return out;
}

/** Find an exact slash command match by English name, Persian name, or any alias. */
export function resolveSlashCommand(
    catalog: readonly SlashCommandItem[],
    rawName: string,
): SlashCommandItem | null {
    const target = normalizeSlashToken(rawName);
    if (!target) return null;
    for (const item of catalog) {
        if (normalizeSlashToken(item.name) === target) return item;
        if (item.faName && normalizeSlashToken(item.faName) === target) return item;
        if (item.aliases?.some((a) => normalizeSlashToken(a) === target)) return item;
    }
    return null;
}

/**
 * Filter & rank slash commands across BOTH English and Persian names, aliases,
 * and localized descriptions. Typing `/راست` finds `/btw` (`/راستی`); typing
 * `/btw` finds it too even in Persian locale!
 */
export function filterSlashCommands(
    catalog: readonly SlashCommandItem[],
    query: string,
    opts?: { busy?: boolean; limit?: number },
): SlashCommandItem[] {
    const limit = opts?.limit ?? 30;
    const norm = normalizeSlashToken(query);
    if (!norm) {
        const ordered = opts?.busy
            ? [...catalog].sort((a, b) => Number(Boolean(b.allowWhileBusy)) - Number(Boolean(a.allowWhileBusy)))
            : catalog;
        return ordered.slice(0, limit);
    }

    const scored: Array<{ item: SlashCommandItem; score: number; order: number }> = [];
    for (let i = 0; i < catalog.length; i++) {
        const item = catalog[i];
        const names = [
            normalizeSlashToken(item.name),
            ...(item.faName ? [normalizeSlashToken(item.faName)] : []),
            ...(item.aliases ?? []).map(normalizeSlashToken),
        ].filter(Boolean);

        let score = 0;
        for (const candidate of names) {
            if (candidate === norm) score = Math.max(score, 100);
            else if (candidate.startsWith(norm)) score = Math.max(score, 75);
            else if (candidate.includes(norm)) score = Math.max(score, 45);
        }
        if (score === 0) {
            const descEn = item.descriptionEn.toLowerCase();
            const descFa = normalizeSlashToken(item.descriptionFa);
            if (descEn.includes(norm) || descFa.includes(norm)) {
                score = 20;
            }
        }
        if (score === 0) continue;
        if (opts?.busy && item.allowWhileBusy) score += 4;
        scored.push({ item, score, order: i });
    }
    scored.sort((a, b) => b.score - a.score || a.order - b.order);
    return scored.slice(0, limit).map((s) => s.item);
}

/** True when `query` is an exact normalized match to `item`'s English/Persian name or aliases. */
export function isExactSlashMatch(item: SlashCommandItem, query: string): boolean {
    const norm = normalizeSlashToken(query);
    if (!norm) return false;
    if (normalizeSlashToken(item.name) === norm) return true;
    if (item.faName && normalizeSlashToken(item.faName) === norm) return true;
    return Boolean(item.aliases?.some((a) => normalizeSlashToken(a) === norm));
}

// ---------------------------------------------------------------------------
// Argument Parsers for `/effort`, `/loop`, `/rewind`, `/theme`, `/lang`, `/export`
// ---------------------------------------------------------------------------

export function parseEffortArgument(raw: string): { valid: true; level: string | null } | { valid: false } {
    const norm = normalizeSlashToken(raw);
    if (!norm) return { valid: false };
    const map: Record<string, string | null> = {
        default: null, auto: null, پیشفرض: null, عادی: null,
        none: 'none', off: 'none', خاموش: 'none', بدون: 'none',
        minimal: 'minimal', حداقل: 'minimal',
        low: 'low', کم: 'low', پایین: 'low',
        medium: 'medium', med: 'medium', متوسط: 'medium',
        high: 'high', زیاد: 'high', بالا: 'high',
        xhigh: 'xhigh', خیلیزیاد: 'xhigh',
        max: 'max', حداکثر: 'max', بیشترین: 'max',
        ultra: 'ultra', الترا: 'ultra',
    };
    if (Object.prototype.hasOwnProperty.call(map, norm)) {
        return { valid: true, level: map[norm] };
    }
    return { valid: false };
}

export interface ParsedLoopSpec {
    schedule:
        | { type: 'interval'; everyMs: number }
        | { type: 'fixed_time'; timeOfDay: string };
    prompt: string;
    label: string;
}

/**
 * Parse `/loop <schedule> <prompt>` arguments, supporting:
 * - Intervals: `5m`, `30m`, `1h`, `2h`, `1d`, plus Persian units (`15د`, `۱۵د`, `2س`, `۲س`).
 * - Daily fixed time: `daily 09:30 <prompt>` or `روزانه 09:30 <prompt>`.
 */
export function parseLoopArgument(raw: string): ParsedLoopSpec | null {
    const text = raw.trim();
    if (!text) return null;

    // Daily fixed time: `daily 09:30 <prompt>` / `روزانه 09:30 <prompt>`
    const daily = /^(?:daily|روزانه)\s+([0-9۰-۹٠-٩]{1,2}:[0-9۰-۹٠-٩]{2})\s+([\s\S]+)$/i.exec(text);
    if (daily) {
        const hhmm = normalizeDigits(daily[1]);
        const [hStr, mStr] = hhmm.split(':');
        const hh = Number(hStr);
        const mm = Number(mStr);
        if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
            const timeOfDay = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
            return {
                schedule: { type: 'fixed_time', timeOfDay },
                prompt: daily[2].trim(),
                label: `daily ${timeOfDay}`,
            };
        }
    }

    // Interval: `15m`, `2h`, `1d`, `30د`, `۱س`
    const interval = /^([0-9۰-۹٠-٩]+)\s*(m|min|mins|h|hr|hrs|d|د|دقیقه|س|ساعت|ر|روز)\s+([\s\S]+)$/i.exec(text);
    if (!interval) return null;
    const amount = Number(normalizeDigits(interval[1]));
    if (!Number.isFinite(amount) || amount < 1) return null;
    const unit = normalizeSlashToken(interval[2]);
    let multMs = 60_000;
    if (unit === 'h' || unit === 'hr' || unit === 'hrs' || unit === 'س' || unit === 'ساعت') {
        multMs = 3_600_000;
    } else if (unit === 'd' || unit === 'ر' || unit === 'روز') {
        multMs = 86_400_000;
    }
    const everyMs = Math.max(60_000, Math.min(7 * 86_400_000, amount * multMs));
    const prompt = interval[3].trim();
    if (!prompt) return null;
    return {
        schedule: { type: 'interval', everyMs },
        prompt,
        label: `${amount}${interval[2]}`,
    };
}

/** Parse `/rewind [n] [no-files]` arguments. */
export function parseRewindArgument(raw: string): { turns: number; restoreFiles: boolean } {
    const tokens = raw.trim().split(/\s+/).filter(Boolean);
    let turns = 1;
    let restoreFiles = true;
    for (const tok of tokens) {
        const norm = normalizeSlashToken(tok);
        if (norm === 'no-files' || norm === 'nofiles' || norm === 'keep-files' || norm === 'بدونفایل') {
            restoreFiles = false;
            continue;
        }
        const n = Number(normalizeDigits(tok));
        if (Number.isInteger(n) && n >= 1 && n <= 20) {
            turns = n;
        }
    }
    return { turns, restoreFiles };
}

/** Format an entire thread snapshot into clean, portable Markdown for `/export`. */
export function formatThreadAsMarkdown(thread: ThreadSnapshot, projectName: string): string {
    const title = thread.title?.trim() || projectName || 'Xratu Conversation';
    const lines: string[] = [
        `# ${title}`,
        '',
        `- **Project:** ${projectName}`,
        ...(thread.engineId ? [`- **Engine:** ${thread.engineId}`] : []),
        ...(thread.model ? [`- **Model:** ${thread.model}`] : []),
        ...(thread.worktreeBranch ? [`- **Branch:** ${thread.worktreeBranch}`] : []),
        `- **Exported:** ${new Date().toISOString()}`,
        '',
        '---',
        '',
    ];
    for (const msg of thread.messages) {
        const roleHeading = msg.role === 'user' ? '## User' : '## Assistant';
        const stamp = msg.createdAt ? ` _(${new Date(msg.createdAt).toLocaleString()})_` : '';
        lines.push(`${roleHeading}${stamp}`, '');
        if (msg.steps?.length) {
            const toolSteps = msg.steps.filter((s) => s.kind === 'toolCall' && s.tool);
            if (toolSteps.length > 0) {
                lines.push(`> Tools used: ${toolSteps.map((s) => `\`${s.tool}\``).join(', ')}`, '');
            }
        }
        if (msg.content.trim()) {
            lines.push(msg.content.trim(), '');
        }
        const edits = msg.edits?.length ? msg.edits : (msg.edit ? [msg.edit] : []);
        if (edits.length > 0) {
            lines.push('**File changes:**');
            for (const edit of edits) {
                lines.push(`- \`${edit.diff.file}\` (+${edit.diff.added} / -${edit.diff.removed}) [${edit.state}]`);
            }
            lines.push('');
        }
    }
    return lines.join('\n').trim() + '\n';
}

/** Build structured agent workflow prompts for `/review`, `/init`, `/recap`, `/commit`, `/fix`, `/explain`, `/test`, `/security`. */
export function buildWorkflowPrompt(
    commandName: string,
    args: string,
    language: Locale,
): { prompt: string; preferredMode?: 'plan' } | null {
    const extra = args.trim();
    const fa = language === 'fa';
    switch (commandName) {
        case 'review':
            return {
                preferredMode: 'plan',
                prompt: extra
                    ? (fa
                        ? `لطفا یک بازبینی کد دقیق روی «${extra}» انجام بده. به ترتیب اهمیت باگ ها، رگرسیون ها، حالت های لبه ای، مسائل امنیتی و تست های جا افتاده رو با نام دقیق فایل و شماره خط گزارش کن.`
                        : `Perform a thorough code review of "${extra}". Report bugs, regressions, edge cases, security concerns, and missing tests in priority order with exact file paths and line references.`)
                    : (fa
                        ? 'تغییرات فعلی گیت، مرحله بندی شده و نشده، رو بخون و یک بازبینی کد دقیق انجام بده. باگ ها، رگرسیون ها، حالت های لبه ای، مسائل امنیتی و تست های جا افتاده رو به ترتیب اهمیت با نام فایل و خط گزارش کن.'
                        : 'Inspect the current git diff (staged and unstaged changes) and perform a thorough code review. Report bugs, regressions, edge cases, security concerns, and missing tests in priority order with exact file paths and line references.'),
            };
        case 'init':
            return {
                prompt: extra
                    ? (fa
                        ? `ساختار این مخزن، اسکریپت ها، معماری و قراردادهای کدنویسی اون رو تحلیل کن و یک فایل AGENTS.md تمیز و کاربردی در ریشه پروژه بساز یا به روزرسانی کن. نکات اضافه کاربر: ${extra}`
                        : `Analyze this repository's structure, build/test scripts, architecture, and coding conventions, then create or refine a concise, high-signal AGENTS.md at the project root. Extra user guidance: ${extra}`)
                    : (fa
                        ? 'ساختار این مخزن، اسکریپت های ساخت و تست، معماری و قراردادهای کدنویسی اون رو تحلیل کن و یک فایل AGENTS.md تمیز و کاربردی در ریشه پروژه بساز یا به روزرسانی کن.'
                        : 'Analyze this repository\'s structure, build/test scripts, architecture, and coding conventions, then create or refine a concise, high-signal AGENTS.md at the project root.'),
            };
        case 'recap':
            return {
                preferredMode: 'plan',
                prompt: fa
                    ? 'یک جمعبندی کوتاه و شفاف از این گفتگو ارائه بده: ۱) هدف اصلی، ۲) کارهای انجام شده و فایل های تغییر یافته، ۳) تصمیمات کلیدی، و ۴) کارهای باقی مانده یا قدم بعدی.'
                    : 'Provide a concise executive recap of this session: (1) Main goal, (2) Completed work and modified files, (3) Key decisions, and (4) Remaining TODOs or recommended next steps.',
            };
        case 'commit':
            return {
                prompt: extra
                    ? (fa
                        ? `وضعیت و تغییرات گیت رو بررسی کن و یک کامیت تمیز (conventional commit) با در نظر گرفتن این توضیح بساز: «${extra}». بدون اجازه پوش نکن.`
                        : `Inspect git status and diff, then create a clean conventional commit reflecting these changes (hint: "${extra}"). Do not push.`)
                    : (fa
                        ? 'وضعیت و تغییرات گیت رو بررسی کن، فایل های مرتبط رو stage کن و یک کامیت تمیز با پیام مناسب بساز. بدون اجازه پوش نکن.'
                        : 'Inspect git status and diff, stage the relevant changes, and create a clean conventional commit with a concise, accurate message. Do not push.'),
            };
        case 'fix':
            return {
                prompt: extra
                    ? (fa
                        ? `این مشکل رو ریشه یابی و برطرف کن و پس از اصلاح تاییدش کن: ${extra}`
                        : `Investigate the root cause, fix cleanly, and verify: ${extra}`)
                    : (fa
                        ? 'آخرین خطاها یا تست های ناموفق پروژه رو بررسی کن، علت اصلی رو پیدا کن، به شکل تمیز اصلاح کن و دوباره تست رو اجرا و تایید کن.'
                        : 'Check recent errors or failing tests in this project, diagnose the root cause, implement a clean fix, and re-run verification.'),
            };
        case 'explain':
            return {
                preferredMode: 'plan',
                prompt: extra
                    ? (fa
                        ? `معماری، جریان داده و جزئیات مهم «${extra}» رو با ارجاع به فایل ها و خط های دقیق، شفاف و منظم توضیح بده.`
                        : `Explain the architecture, data flow, and key implementation details of "${extra}" clearly, referencing exact files and symbols.`)
                    : (fa
                        ? 'ساختار کلی و معماری این پروژه یا تغییرات اخیر رو شفاف و منظم توضیح بده.'
                        : 'Explain the high-level architecture of this codebase or the most recent changes clearly and concisely.'),
            };
        case 'test':
            return {
                prompt: extra
                    ? (fa
                        ? `تست های مرتبط با «${extra}» رو پیدا کن، در صورت نیاز تست های هدفمند بنویس، اونا رو اجرا کن و نتیجه دقیق رو گزارش بده.`
                        : `Find and run targeted tests for "${extra}", add missing test coverage where helpful, and report exact pass/fail results.`)
                    : (fa
                        ? 'تست های مرتبط با تغییرات اخیر پروژه رو اجرا کن، در صورت نیاز تست جدید اضافه کن و نتیجه دقیق رو گزارش بده.'
                        : 'Identify and run the relevant test suite for recent changes, add regression tests if needed, and report exact results.'),
            };
        case 'security':
            return {
                preferredMode: 'plan',
                prompt: extra
                    ? (fa
                        ? `یک بررسی امنیتی دقیق روی «${extra}» انجام بده (تزریق دستور، مسیرهای فایل، SSRF، XSS، احراز هویت و نشت کلیدها) و یافته ها رو با شدت و راهکار گزارش کن.`
                        : `Perform a focused security audit on "${extra}" (injection, path traversal, SSRF, XSS, auth/permission boundaries, secret exposure) and report findings with severity and remediation.`)
                    : (fa
                        ? 'یک بررسی امنیتی دقیق روی تغییرات فعلی گیت انجام بده (تزریق دستور، مسیرهای فایل، SSRF، XSS، مرزهای مجوز و نشت کلیدها) و یافته ها رو با شدت و راهکار گزارش کن.'
                        : 'Perform a focused security audit on current git changes (command/SQL injection, path traversal, SSRF, XSS, permission boundaries, secret exposure) and report findings with severity and remediation.'),
            };
        default:
            return null;
    }
}

/**
 * Pure browser-safe template expansion for custom Markdown slash commands:
 * supports `$ARGUMENTS`, positional `$1`..`$9`, and `{{args}}`, falling back to
 * appending raw arguments when no placeholder exists.
 */
export function expandSlashCommandTemplate(template: string, rawArgs: string): string {
    const trimmedArgs = rawArgs.trim();
    const positional = trimmedArgs ? trimmedArgs.match(/"[^"]*"|'[^']*'|\S+/g)?.map((t) => t.replace(/^['"]|['"]$/g, '')) ?? [] : [];
    const hasPlaceholder = /\$ARGUMENTS|\{\{\s*args\s*\}\}|\$[1-9]\b/.test(template);
    if (!hasPlaceholder) {
        return trimmedArgs ? `${template.trimEnd()}\n\n${trimmedArgs}` : template;
    }
    return template
        .replace(/\$ARGUMENTS/g, trimmedArgs)
        .replace(/\{\{\s*args\s*\}\}/g, trimmedArgs)
        .replace(/\$([1-9])\b/g, (_m, n: string) => positional[Number(n) - 1] ?? '');
}
