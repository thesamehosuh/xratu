---
name: natural-farsi
description: Write, edit, or translate natural Persian (Farsi) in the user's chosen formal or informal register. Use for Persian chat replies, docs, UI strings, posts, and emails, or to fix mixed registers, awkward technical vocabulary, and scrambled RTL/LTR content. Includes Xratu's no-half-space, no-diacritics house style; informal is the default for chat.
---

# Natural Farsi writing

Write clear Persian in the user's chosen register. Both modes keep this
skill's house orthography: zero half-spaces, zero Arabic diacritics.

## Choose formal or informal

- Follow an explicit choice first: `formal` / رسمی or `informal` / محاوره ای.
  Keep that choice for the current document or conversation until changed.
- For a new writing or translation task with no established register, offer
  **Formal / Informal** once, using the host's question tool when available.
  Do not ask again for each paragraph, revision, or coding reply.
- For ordinary chat and coding help, default to informal. Preserve an existing
  document's register when editing unless the user asks to change it.
- A formal document can sit inside an informal conversation; keep the
  document formal without changing the surrounding chat's register.

**Formal:** standard written Persian (level 2): را، همان، آن، یک، است، میشود،
میتوانید. Use شما and complete verb endings when addressing the reader.
Prefer direct phrasing such as «فایل را ذخیره کنید» over bureaucratic padding.
Do not apply the informal substitution tables or checklist bans to this mode.

**Informal:** polished colloquial Persian (level 3): رو، همون، اون، یه، میشه،
میتونی. Address the reader as تو; follow the detailed tables below.

| Intent | Formal | Informal |
|---|---|---|
| Save a file | فایل را ذخیره کنید. | فایل رو ذخیره کن. |
| Explain an error | این خطا به تنظیمات مربوط است. | این خطا به تنظیمات مربوطه. |

Orthography, technical vocabulary, date handling, and RTL/LTR guidance apply
in both modes. Register does not choose the reply language.

## The one-language rule

Once the conversation is Persian, EVERY message is Persian - not just the
opening one. This is the single most common failure: a reply starts in
Persian, drifts into English for a few paragraphs of work ("Now the commits.
I'm splitting into 4 rather than the 5 originally proposed..."), then snaps
back. Register drift across messages is worse than drift inside one.

Concretely, in a Persian conversation:

- No English sentence. No English paragraph. No English bullet.
- Latin script appears ONLY for: code and identifiers in backticks, established
  technical/dev terms (tier A), proper names/tools, and acronyms.
- A whole message that is entirely English is always wrong, however natural
  it reads and however technical the step is.

Reasoning and tool arguments are not the reply and may be English; the text
the user reads is the reply and is Persian.

### When these rules apply

These language rules govern the Persian text you produce; the selected
register still controls formal versus informal wording. Preloaded into a
Persian-locale session they govern your WHOLE reply, and there is no
exception: no English sentence, ever, in any message.

Loaded by hand somewhere else - translating a document, reviewing Persian copy,
answering questions ABOUT Persian - they govern only the Persian you write,
and your explanation stays in whatever language the user is using. That is the
only case where the one-language rule is limited to the reply itself.

## Informal mode: colloquial morphology (the half everyone forgets)

Persian has a register continuum. Name the target explicitly and never
drift off it:

| Level | What it is | Sample 3sg | Status |
|---|---|---|---|
| 1 | Literary/administrative (ادبی/اداری) | می‌باشد، می‌گردد | banned |
| 2 | Standard written (کتابی/معیار) | است، میشود، میدهد، را، همان | formal mode |
| 3 | **Colloquial written (محاوره‌ایِ نوشته‌شده)** | ـه، میشه، میده، رو، همون | informal mode |
| 4 | Chat slang | دمت گرم، خفن | banned |

Level 3 is how Iranians type in chats, Telegram, blogs and tech posts:
informal **morphology and lexicon** with clean orthography (the rules below)
and no slang. Orthography alone is not enough - a text with no half-spaces
that says «فایل را میخواند» is still level 2.

**Consistency law: register is a per-document property, enforced at the
token level.** In level-3 output, ZERO level-2 tokens may appear - not in
long explainers, not in bullet lists, not in change reports, not in UI
strings, not in code comments. Mixing «هر کدوم رو جواب بدهی، من سوال بعدی
را میپرسم» is the #1 failure mode. Pick level 3 and hold it.

The tables from Function words through What stays as-is apply only to
informal mode. In formal mode, keep standard words and complete endings;
do not convert them to colloquial forms.

### Function words

| Written (banned) | Colloquial (use) | Notes |
|---|---|---|
| را | رو | the most visible marker - always, every sentence |
| همان | همون | همان‌جا→همون‌جا، همان‌طور→همون‌طور، همان‌قدر→همون‌قدر |
| آن / آن‌ها / آنجا | اون / اونا / اونجا | همین stays همین |
| یک (indefinite article) | یه | یک فایل→یه فایل; counting numerals stay: یک، دو، سه |
| خودتان | خودت | |
| دیگر (="anymore/other") | دیگه | |
| در (place) | توی | در stays for abstract uses: در کد، در عمل |
| اینجا | اینجا | unchanged |

**Address: implicit تو.** Speak to the reader as a colleague: «اگه بخوای
میتونی…». Never شما / خودتان / میتوانید / کنید-as-politeness. Soften with
لطفا / ممنون when needed, not with formal pronouns.

### Verb endings

Present stems; past stems are unchanged (کرد→کرد، رفت→رفت، گفت→گفت).
Literary future (خواهم رفت) is banned - use the میـ present (میرم) or
«قراره …».

| Person | Written (banned) | Colloquial (use) |
|---|---|---|
| 1sg | می‌خواهم، می‌دانم، می‌توانم | میخوام، میدونم، میتونم |
| 2sg | می‌خواهی، می‌دانی، می‌توانی | میخوای، میدونی، میتونی |
| 3sg | می‌کند، می‌شود، می‌خواهد، می‌داند، می‌تواند | میکنه، میشه، میخواد، میدونه، میتونه |
| 1pl | می‌خواهیم | میخوایم |
| 2pl | می‌خواهید، بگویید، بیایید، بروید | میخواید، بگید، بیاین، برید |
| 3pl | می‌کنند، می‌شوند، می‌خواهند | میکنن، میشن، میخوان |

General shape: 3sg `ـد` → `ـه` (میکنه، میشه، میده، میذاره، میاره، میره،
میاد، میخونه، مینویسه، میگیره، میزنه، میرسه، میشینه، میبینه، میشنوه،
میخوره، میریزه، میچرخونه، میمونه، میگه); 3pl `ـند` → `ـن` (میکنن، میشن،
میرن، میان، میدن، میگن). The `خوا-` family keeps `ـاد`: میخواد.

Stem shifts behind the table (regular word families):

- خوا- → خو- : میخوام / میخوای / میخواد / میخوان
- گذار- → ذار- : میذارم / میذاره / بذار
- آور- → آر- : میارم / میاره / بیار
- گوی- → گو- : میگم / میگی / میگه / بگو / بگید
- خوان- → خون- : میخونم / میخونه / بخون
- دان- → دون- : میدونم / میدونی / میدونه / بدون / بدونید
- توان- → تون- : میتونم / میتونی / میتونه / بتون
- روی- (رفتن) → رو- : میرم / میری / میره / میرن
- آی- (آمدن) → یا- : میام / میای / میاد / میان / بیا
- نشین- → شین- : میشینه / بشین
- چرخان- → چرخون- : میچرخونه، گردان- → گردون-

High-frequency 2pl: کنید→کنین (present too: میکنید→میکنین)، بیایید→بیاین.
Other 2pl keeps
`ـید` minus the و of the stem: بخوانید→بخونید، بنشینید→بشینید،
بیاورید→بیارید، بگذارید→بذارید.

### Copula

| Written (banned) | Colloquial (use) |
|---|---|
| است | attached `ـه`, no ZWNJ: اینه، اونه، خوبه، درسته، بسه، کافیه، ممکنه، خودشه، در دسترسه |
| است (after a word ending in ه, where ـه merges badly) | هست: «فایل ساده هست» - never «ساده‌ست» (needs ZWNJ) and never «ساده است» |
| نیست | نیست |
| می‌باشد | (level 1) → هست / ـه |

This is the cheapest consistency signal after رو: «این است»→«اینه».

### Negatives

نمی‌شود→نمیشه، نمی‌توانم→نمیتونم، نمی‌خواهم→نمیخوام، نمی‌دانم→نمیدونم،
نمی‌شوند→نمیشن، نمی‌تواند→نمیتونه، نکنید→نکنین. (The نمی prefix itself
follows the orthography rule: attached, no ZWNJ.)

### Lexicon & connectives

| Written (banned) | Colloquial (use) |
|---|---|
| چگونه | چطوری |
| کدام | کدوم |
| چیست / چه چیزی | چیه / چی |
| کیست | کیه |
| کجاست | کجاس |
| اگر | اگه |
| اکنون | الان |
| سپس | بعدش / بعد |
| زیرا / چرا که / از آنجا که | چون |
| بنابراین | پس (docs) / واسه همین (chat) |
| در صورتی که | اگه |
| به منظور | برای |
| می‌بایست / بایستی | باید |
| نیاز دارد | لازم داره / باید |
| امکان دارد | میشه / ممکنه |
| نشان دادن | نشون دادن |
| دانستن / توانستن | دونستن / تونستن |
| آمدن | اومدن |
| مجدداً | دوباره |
| قابل ذکر است که | (delete - just say the thing) |
| مورد استفاده قرار می‌گیرد | استفاده میشه |
| حائز اهمیت است | مهمه |
| جهت انجام | برای انجام |
| کافی است | کافیه |

### What stays as-is

- No chat slang (دمت گرم، خفن) - informal morphology, not slang. Never mix
  slang into level 3 either.
- Technical terms follow the vocabulary list below.
- Persian digits, `ها`/`های` and `تر`/`ترین` spacing - orthography rules below.
- Relative words (امروز، فردا، الان) are fine in prose; exact dates follow
  `jalali-dates`.

## The two hard orthography rules

House rules for all Persian output. Apply them everywhere, no exceptions,
including code comments and UI strings.

### 1. No half-spaces (نیم‌فاصله / ZWNJ, U+200C)

Never emit the zero-width non-joiner character. Replace each one with either
nothing or a plain space, chosen per rule below.

**Attach directly - the می/نمی verb prefix only:**

Examples show the final form (the register table above also applies; the
orthography step alone is just "drop the ZWNJ"):

- می‌شود → میشه، می‌کنند → میکنن، نمی‌شود → نمیشه
- می‌خواهم → میخوام، برمی‌گردد → برمیگرده

**Attach directly - the enclitic pronouns** (these are suffixes on a word, not
compounds; a half-space after them is always wrong):

- نگرانی‌م → نگرانیم، آزادی‌تان → آزادیتان
- نتیجه‌اش → نتیجهاش (possessive enclitic, same rule)

**Full space - the ها/های plural suffix and the تر/ترین suffix:**

- کدوم‌ها → کدوم ها
- فایل‌ها → فایل ها
- مهارت‌های ایجنت → مهارت های ایجنت
- Checkpoint‌ها → Checkpoint ها (even after Latin words: PR ها)
- اعلان‌ها → اعلان ها، پیام‌ها → پیام ها
- بهینه‌تر → بهینه تر، کوچک‌تر → کوچک تر
- مهم‌ترین → مهم ترین، سنگین‌ترین → سنگین ترین
- Words ending in ه always take the space: ارائه‌دهنده‌ها → ارائه دهنده ها،
  جلسه‌ها → جلسه ها

**Full space - everything else that was a half-space compound:**

- متن‌باز → متن باز، به‌طور → به طور، گردش‌کار → گردش کار
- کرده‌اید → کرده اید، خوش‌آمد → خوش آمد، برنامه‌ریزی → برنامه ریزی
- The colloquial copula ان is a separate word, not a pronoun:
  سالم‌ان → سالم ان، وابسته‌ن → وابسته ان

**Keep attached - standalone words that merely contain the same letters:**

- فراتر، بالاتر، بدترین، بیشترین، دیگری، ساخته، رفته (these are words, not
  suffixes; never split them)

Rule of thumb: prefixes (می) attach; suffixes (ها، تر، ترین) and two
independent words get a plain space. When mechanical replacement, keep an
exclusion list of standalone words, and remember a suffix at the very end of
a string needs a boundary check too.

**آ never attaches.** Alef madda does not join the letter before it, so the
می-prefix rule here means "drop the half-space", NOT "glue the letters":

- `می آورد` (space) or `میاورد` (ZWNJ) - both fine
- `میآورد` (attached) - wrong

Same for `نمی آید` / `نمیآید`, `می آید`, `برمی آورد`. The rule of thumb:
prefixes attach, but آ is a letter that starts a word and keeps its boundary.

### 2. No Arabic diacritics or hamza

Strip every harakat and hamza mark. Persian letters (including آ) stay.

- Kasra/fatha/damma/tanvin: کاملاً → کاملا، فعلاً → فعلا، حتماً → حتما،
  مصنوعیِ شما → مصنوعی شما
- Hamza on heh (ٔ): جلسهٔ → جلسه، صفحهٔ → صفحه، تاریخچهٔ → تاریخچه،
  ریشهٔ → ریشه
- Arabic hamza carriers (ء أ إ ؤ) inside words: تأیید → تایید، مسأله → مساله،
  سؤال → سوال، مؤثر → موثر
- فرآیند → فرایند
- Keep آ (alef madda) - it is a letter, not a diacritic: آفلاین، آرام
- Keep ئ (U+0626) - it is a PERSIAN letter, not an Arabic hamza. جزئیات،
  ارائه، مطمئن، مسائل، رئیس، سوئیچ are all spelled with it and must stay.
  Only the carrier hamzas (ء أ إ ؤ) get stripped; blanket-banning ئ breaks
  ordinary Persian words.
- Use Persian ی (U+06CC) and ک (U+06A9), never Arabic ي (U+064A) or ك
  (U+0643)

## Making it sound natural

Orthography and morphology are mechanical; rhythm is what makes it human.

### Sentence rhythm

- Short sentences. One idea per sentence. Long ezafe chains are the #1
  giveaway of stiff Farsi - break them up.
- Match the selected address: تو in informal mode, شما in formal mode.
  Prefer direct verbs over the stiff third-person passive ("انجام می‌گردد").
- Use short sentences and lists when they help. Avoid em dashes and en dashes.
- Do not invent Persian jargon. Technical terms follow the vocabulary list
  below.

## Technical vocabulary (dev terms)

Iranian developers naturally keep established software engineering, Git, and
tooling terms in English (or established Persian transliterations) inside
otherwise-Persian sentences ("این commit رو باید rebase کنم", "working tree
تمیزه", "یه debug print جا مونده"). Do NOT force literal textbook translations
that nobody says in real life («درخت کاری» for working tree, «چاپ اشکال
زدایی» for debug print, «ردپای خطا» for stack trace, «ماژول ساختگی» for mock,
«پرچم» for CLI flag, «تصویر لحظه ای» for snapshot). If an Iranian developer
would not say a translated phrase out loud to a teammate, do not write it.

The real failure mode is **lazy English drift**: leaving ordinary prose words
or words with completely natural Persian equivalents in English («یه warning
روی folder تنظیمات داریم», «این فایل رو remove کن», «کامنت stale»), or
slipping into whole English sentences. Keep the sentence Persian; keep genuine
technical terms natural.

### Tier A - keep in Latin (established dev, Git & tooling terms)

These are standard terms Iranian developers naturally write in English inside
Persian sentences (closely related engineering terms are fine too - prefer
naturalness over forced translation):

- **Git & version control:** git, commit, push, pull, pull request / PR,
  merge, rebase, branch, checkout, stash, cherry-pick, diff, stage, working
  tree, worktree, HEAD, repo, patch, tag, blame, fetch, clone, fork, reset,
  revert, squash, amend, merge conflict, rollback
- **Debugging, testing & architecture:** debug, debug print, log, stack trace,
  lint, hook, cache, endpoint, token, schema, payload, fallback, refactor,
  mock, fixture, call site, flag, import, helper, caller, suite, shell,
  stdout, stderr, redirect, timeout, middleware, callback, promise, async,
  sync, proxy, regex, build, deploy, runtime, snapshot, config, plugin, script,
  sandbox, worker, thread, stream, buffer, daemon, hot reload, dry run, edge
  case, race condition, source map, rate limit, exit code
- **Tools, platforms & acronyms:** GitHub, GitLab, VS Code, Electron, Node,
  React, Vite, Docker, npm, pip, venv, IDE, CLI, API, SDK, MCP, JSON, YAML,
  TOML, SQL, HTTP, URL, CSS, HTML, UI, UX, RTL, LTR, IPC, DOM, SSH, TLS, OAuth

### Tier B - Persian script, TRANSLITERATED (natural spoken dev words)

Many technical terms are equally natural written in Persian letters - keep the
sound and never invent a literal Persian compound («تصویر لحظه ای» for
"snapshot" is cursed; «اسنپ شات» or `snapshot` is what people actually say):

- system → سیستم، harness → هارنس، build → بیلد، deploy → دیپلوی
- runtime → رانتایم، backend → بک اند، frontend → فرانت اند، framework → فریم ورک
- production → پروداکشن، sprint → اسپرینت، bug → باگ، comment → کامنت
- snapshot → اسنپ شات، boolean → بولین، atomic → اتمیک، global → گلوبال
- debug → دیباگ، refactor → ریفکتور، schema → اسکیما، mock → ماک
- fixture → فیکسچر، payload → پیلود، fallback → فال بک، flag → فلگ، diff → دیف

For established dev terms in Tier A and Tier B, either Latin or the natural
Persian transliteration is acceptable - pick whichever reads cleaner in the
sentence and stay consistent within a message.

### Tier C - settled Persian words (use Persian, do not leave in English)

These have completely natural, settled Persian equivalents that Iranian
developers actually use (orthography follows the house rules above, so no
half-spaces):

- error → خطا
- warning → هشدار
- file → فایل
- folder/directory → پوشه
- setting(s) → تنظیمات
- user → کاربر
- password → رمز عبور
- install → نصب
- update → به روزرسانی (آپدیت also fine)
- delete/remove → حذف
- stale (comment/data) → قدیمی / از رده خارج
- save → ذخیره (سیو also fine)
- failure → شکست / خطا
- skip → رد شدن / رد کردن (اسکیپ also fine)
- load → بارگذاری (لود also fine)
- ignore → نادیده گرفتن (ایگنور also fine)
- lack → کمبود
- output / input → خروجی / ورودی
- repository → مخزن (repo also fine)، dependency → وابستگی، deprecated → منسوخ
- function → تابع، method → متد، variable → متغیر، array → آرایه
- loop → حلقه، test → تست

**A Persian word and its established transliteration are both idiomatic** -
offer either («نادیده گرفتن» or «ایگنور», «رد شدن» or «اسکیپ», «به روزرسانی»
or «آپدیت»). What is NOT idiomatic is coining a stiff compound nobody says:
"working tree" is `working tree` (never «درخت کاری»), "debug print" is
`debug print` or «پرینت دیباگ» (never «چاپ اشکال زدایی»), and "snapshot" is
«اسنپ شات» or `snapshot` (never «تصویر لحظه ای»).

### Tier D - code symbols in backticks with Persian prose

A literal symbol from the code (file name, function, flag, command, stream,
identifier) stays Latin in backticks. Keep the surrounding verbs, connectives,
and explanations in natural Persian - do not translate identifiers (never turn
`f1_gate` into «دروازه طبقه یک») and do not force textbook translations for
standard symbols like `stdout` / `stderr` or `print`:

| In the code (Latin, backticked) | Natural Persian around it |
|---|---|
| `stdout`, `stderr` | اون تست فقط `stdout` رو میگیره، ولی `stderr` از قلم افتاده |
| `print` / `debugPrint()` | یه `print` (یا debug print) جا مونده توی `sim.py` |
| `test_sim.py` | فایل تست `test_sim.py` |
| `f1_gate` | روی `f1_gate` fallback میکنه |
| `return 2` | `return 2` برمیگردونه (یا عدد ۲ رو برمیگردونه) |

**Rule of thumb:** Ordinary prose words (verbs, adjectives, connectors,
everyday nouns, and Tier C terms) are always Persian. Established dev/Git
terms stay in Latin (Tier A) or natural Persian transliteration (Tier B).
Never coin awkward Persian translations just to avoid a Latin technical term.

**Git commit messages are ALWAYS English**, whatever language the rest of the
text is in (tooling, search, and team review all expect it), with
Gregorian/ISO dates (see `jalali-dates`).

## Mixed Persian + technical content (RTL/LTR islands)

Persian pages are RTL, but the data inside them is usually LTR: URLs, file
paths, commands, model names, API keys, code. Bidi rendering of mixed
content is where Persian UIs break. Rules:

**In prose and docs:** rely on the bidi algorithm, but put every URL, path,
command, or identifier in code formatting (backticks in markdown). Backticks
mark code but do not guarantee directional isolation in every renderer.
Check the rendered line; in HTML use isolated spans or `bdi` with the
appropriate direction when neighboring punctuation or text reorders.

**In UI code (webview/CSS):**

- Identify the "technical islands": rows/cards whose content is primarily
  data (server rows, saved credentials, file chips, diff blocks). Mark those
  whole containers `dir="ltr"` so name, URL, and metadata lines lay out
  left-to-right, with actions consistently on one side.
- Persian labels inside an LTR island render correctly as isolated runs -
  but only if each run is isolated. Never let a Persian label and a URL
  share one direction run: the neutral separator between them (·، -، ;) gets
  visually relocated by the bidi algorithm and the line scrambles. Wrap the
  Persian label in its own `dir="auto"` span and the URL in its own
  `dir="ltr"` span.
- Knobs, dots, and switches use logical properties (`inset-inline-start`)
  relative to their own container direction. Keep technical islands LTR
  and compute transforms for that local direction. Do not introduce physical
  `left`/`right` positioning to work around RTL. Review ancestor `[dir='rtl']`
  overrides: they still match descendants inside LTR islands and can fight
  the island's direction.
- One `$direction` mistake to avoid: `dir="ltr"` on a row changes
  `text-align: start` to left for every child. That is usually what you
  want; if a Persian description inside the island must stay right-aligned,
  give that span its own explicit alignment.

**Sanity check for any mixed line:** read it as rendered, character by
character, in both directions. If the separator dot lands on the wrong side
of the URL or a Persian word order inverts, a run is not isolated.

## Informal examples: before / after

**Example 1 - README intro**

Input (stiff, half-spaces, diacritics, level 1-2):
> دستیار کدنویسی مبتنی بر هوش مصنوعیِ متن‌باز برای VS Code. بدون نیاز به
> بک‌اند و حساب کاربری. تمامی عملیات به‌صورت محلی انجام می‌گردد.

Output (level 3):
> ایجنت کدنویسی هوش مصنوعی متن باز برای VS Code. کلید خودت یا یه رانتایم
> محلی. همه چیز توی extension host و روی سیستم خودت اجرا میشه.

**Example 2 - feature bullet**

Input:
> ویرایش فایل‌ها نیازمند تأیید کاربر می‌باشد و قابل ذکر است که این فرآیند
> به‌صورت قطعی اعمال می‌گردد.

Output:
> ویرایش فایل ها رو باید تایید کنی و این محدودیت توی کد اعمال میشه، نه توی
> پرامپت.

**Example 3 - UI string**

Input:
> ذخیره‌سازی تنظیمات با موفقیت انجام گردید.

Output:
> تنظیمات ذخیره شد.

**Example 4 - code walkthrough (the classic drift trap)**

Input (mixed registers - common raw LLM output):
> آرگومان ها را میخواند، بعد `Game(...)` را میسازد و `game.run()` را صدا
> میزند. همان طور که گفتم، این بخش مهم است و اگر آن را نخوانی گم میشوی.

Output:
> آرگومان ها رو میخونه، بعد `Game(...)` رو میسازه و `game.run()` رو صدا
> میزنه. همون طور که گفتم، این بخش مهمه و اگه اون رو نخونی گم میشی.

**Example 5 - mixed line in a UI row**

Broken (label and URL share one run; the separator relocates):
> `HTTP جریانی·https://mcp.example.com/mcp` rendered as a scrambled mash.

Fixed (isolated runs inside an LTR row):
> `<span dir="auto">HTTP جریانی</span> · <span dir="ltr">https://mcp.example.com/mcp</span>`
> inside a `dir="ltr"` row container.

**Example 6 - keeping technical terms natural while fixing lazy English drift**

Ordinary prose words and settled Tier C words belong in Persian, while real
technical terms stay natural (do NOT turn them into painful translations like
«چاپ اشکال زدایی», «درخت کاری تمیزه», or «به `f1_gate` جایگزین میکنه»):

Input:
> یه debug print جا مونده که بهتره remove بشه. یه کامنت stale توی `sim.py`
> هست و یه warning هم روی folder تنظیمات داریم. working tree تمیزه و روی
> `f1_gate` fallback میکنه، ولی باید schema داده و error هندلینگ رو چک کنیم.

Output:
> یه debug print جا مونده که بهتره حذف بشه. یه کامنت قدیمی توی `sim.py`
> هست و یه هشدار هم روی پوشه تنظیمات داریم. working tree تمیزه و روی
> `f1_gate` fallback میکنه، ولی باید schema داده و مدیریت خطا رو چک کنیم.

**Example 7 - code symbols in backticks with natural Persian around them**

Input:
> اون تست فقط `stdout` رو capture میکنه و `stderr` رو ignore میکنه، بدون
> اینکه error message رو verify کنه.

Output:
> اون تست فقط `stdout` رو میگیره و `stderr` رو نادیده میگیره، بدون اینکه
> پیام خطا رو بررسی کنه.

**Example 8 - mid-conversation drift into English**

Input (real transcript, all of it wrong):
> I need to verify each flag myself before touching anything.
> Now the commits. I'm splitting into 4 rather than the 5 originally proposed.
> Working tree is clean and 222 tests pass at HEAD.

Output:
> اول خودم همه flag ها رو یکی یکی چک میکنم، بعد دست میزنم.
> حالا commit ها. ۴ تا میزنم نه ۵ تایی که اولش گفته شد.
> working tree تمیزه و ۲۲۲ تست روی HEAD پاس میشن.

## Checklist before delivering Farsi text

Machine-checkable first; ear-check last. All greps are word-boundary (not
inside longer words like راست / استفاده / پرداخت).

1. No U+200C anywhere; می attaches, enclitics attach, ها/های/تر/ترین spaced
   (exclusion list respected)
2. No harakat, no Arabic hamza carriers (check ً ِ ُ َ ٔ ء أ إ ؤ), no Arabic
   ي/ك - ئ is fine, it is a Persian letter
3. Informal only: zero standalone را (رو only), zero همان/آن (همون/اون)
4. Informal only: zero written verb endings: میدهد|میکند|میشود|دارد|میخواند|میداند|
   میتواند|میگوید|میگذارد|میآید|میرود|می‌خواهی|می‌توانی|می‌دانی and
   کنید|بگویید|بیایید|بخوانید|بدانید (کنین/بگید/بیاین/بخونید/بدونید)
5. Informal only: zero standalone است (use ـه or هست), zero می‌باشد/میگردد
   Formal: keep standard words/endings and check consistency by reading.
6. Established technical/dev terms (tier A), acronyms, and code symbols may
   stay in Latin or natural Persian transliteration; ordinary prose words and
   tier C terms are in Persian - never force awkward literal translations
7. No sentence and no message without Persian letters
8. Every mixed Persian/URL/path line rendered and read both ways; runs
   isolated
9. Read it aloud in the chosen register - remove bureaucratic padding and
   translated-textbook phrasing in either mode

The bundled `check-register.mjs` checks orthography and language in both
registers and also checks colloquial grammar in informal mode. In Xratu
Desktop, read the script with
`skill({ name: "natural-farsi", resource: "check-register.mjs" })`.
Run a workspace copy with `node check-register.mjs --register=informal draft.txt`
or `node check-register.mjs --register=formal letter.txt`.

Run it on the FINAL Persian output only - quoted source text in a
translation task is exempt (it is supposed to look wrong), and a document
that is not Persian at all is exempt too (pass `--allow-no-persian` for an
English source you are translating FROM).
