#!/usr/bin/env node
/**
 * Generate structured T3 Code-style release notes from git history.
 *
 * Output layout:
 *   - Summary header: `**v0.1.2** · 4 changes from 1 contributor`
 *   - Grouped highlights (`### Features`, `### Improvements`, `### Fixes`)
 *   - Optional maintenance count footer (`### Plus N more maintenance updates.`)
 *   - Folded `<details><summary>Full changelog</summary>...</details>` section
 *     for GitHub Releases (in-app update popovers slice before `<details>` so
 *     the summary stays crisp while GitHub carries the complete log).
 *
 * Usage:
 *   node scripts/generate-release-notes.mjs \
 *     --tag v0.1.2 \
 *     --repo thesamehosuh/xratu \
 *     [--previous-tag v0.1.1] \
 *     [--output release-notes.md] \
 *     [--summary-output release-summary.md]
 */

import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_TAG_RE = /^v(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?)$/;
const CONVENTIONAL_RE = /^([a-z]+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/i;
const PR_SUFFIX_RE = /\s*\(#(\d+)\)\s*$/;
const SKIP_SUBJECT_RE = /^(?:Merge\b|chore\(release\):|release:|Revert "chore\(release\))/i;

function parseArgs(argv) {
    const out = {
        tag: '',
        previousTag: '',
        repo: 'thesamehosuh/xratu',
        ref: 'HEAD',
        output: '',
        summaryOutput: '',
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        const next = () => {
            i += 1;
            return argv[i] ?? '';
        };
        if (arg === '--tag') out.tag = next();
        else if (arg === '--previous-tag') out.previousTag = next();
        else if (arg === '--repo') out.repo = next();
        else if (arg === '--ref') out.ref = next();
        else if (arg === '--output') out.output = next();
        else if (arg === '--summary-output') out.summaryOutput = next();
        else throw new Error(`Unknown argument: ${arg}`);
    }
    if (!out.tag) throw new Error('Missing required --tag <vX.Y.Z>');
    if (!SEMVER_TAG_RE.test(out.tag)) {
        throw new Error(`Invalid --tag "${out.tag}". Expected vX.Y.Z or vX.Y.Z-(alpha|beta|rc).N.`);
    }
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(out.repo)) {
        throw new Error(`Invalid --repo "${out.repo}" (expected owner/repo)`);
    }
    return out;
}

function git(args) {
    return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function findPreviousTag(currentTag) {
    const raw = git(['tag', '--list', 'v*', '--sort=-version:refname']);
    if (!raw) return '';
    const tags = raw.split('\n').map((t) => t.trim()).filter((t) => SEMVER_TAG_RE.test(t));
    const idx = tags.indexOf(currentTag);
    if (idx >= 0 && idx + 1 < tags.length) return tags[idx + 1];
    return tags.find((t) => t !== currentTag) ?? '';
}

function readCommits(previousTag, ref) {
    const range = previousTag ? `${previousTag}..${ref}` : ref;
    const raw = git(['log', '--no-merges', '--reverse', '--format=%H%x1f%s%x1f%an%x1f%ae', range]);
    if (!raw) return [];
    return raw.split('\n').filter(Boolean).map((line) => {
        const [sha = '', subject = '', author = '', email = ''] = line.split('\x1f');
        return { sha, subject: subject.trim(), author: author.trim(), email: email.trim().toLowerCase() };
    });
}

function capitalize(text) {
    if (!text) return '';
    return text[0].toUpperCase() + text.slice(1);
}

function formatScope(scope) {
    if (!scope) return '';
    const clean = scope.trim();
    if (!clean) return '';
    return clean
        .split(/[-_/]+/)
        .filter(Boolean)
        .map((part) => (part.length <= 3 ? part.toUpperCase() : capitalize(part)))
        .join(' ');
}

function plural(count, singular, pluralWord = `${singular}s`) {
    return `${count} ${count === 1 ? singular : pluralWord}`;
}

export function formatReleaseNotes({ tag, previousTag, repo, commits }) {
    const relevant = commits.filter((commit) => (
        commit.subject
        && !SKIP_SUBJECT_RE.test(commit.subject)
        && !commit.author.endsWith('[bot]')
    ));

    const contributors = new Set(
        relevant.map((c) => (c.email || c.author).trim().toLowerCase()).filter(Boolean),
    );
    const features = [];
    const improvements = [];
    const fixes = [];
    let maintenanceCount = 0;

    for (const commit of relevant) {
        let subject = commit.subject;
        const prMatch = PR_SUFFIX_RE.exec(subject);
        const prNumber = prMatch ? prMatch[1] : null;
        if (prMatch) subject = subject.slice(0, prMatch.index).trim();
        const prLink = prNumber ? ` ([#${prNumber}](https://github.com/${repo}/pull/${prNumber}))` : '';

        const match = CONVENTIONAL_RE.exec(subject);
        const type = match ? match[1].toLowerCase() : 'other';
        const scopeLabel = match ? formatScope(match[2] ?? '') : '';
        const rawSummary = match ? match[4].trim() : subject;
        const sentence = capitalize(rawSummary).replace(/\.+$/, '');
        const bullet = scopeLabel
            ? `- **${scopeLabel}:** ${sentence}.${prLink}`
            : `- ${sentence}.${prLink}`;

        if (type === 'feat') features.push(bullet);
        else if (type === 'fix') fixes.push(bullet);
        else if (type === 'perf' || type === 'refactor' || type === 'style') improvements.push(bullet);
        else maintenanceCount += 1;
    }

    const version = tag.replace(/^v/, '');
    const header = relevant.length > 0
        ? `**v${version}** · ${plural(relevant.length, 'change')} from ${plural(Math.max(1, contributors.size), 'contributor')}`
        : `**v${version}**`;

    const summarySections = [header];
    if (features.length > 0) summarySections.push(`### Features\n${features.join('\n')}`);
    if (improvements.length > 0) summarySections.push(`### Improvements\n${improvements.join('\n')}`);
    if (fixes.length > 0) summarySections.push(`### Fixes\n${fixes.join('\n')}`);

    if (maintenanceCount > 0) {
        const maintenanceLabel = plural(maintenanceCount, 'maintenance update');
        summarySections.push(
            features.length + improvements.length + fixes.length > 0
                ? `### Plus ${maintenanceLabel}.`
                : `**${maintenanceLabel}.**`,
        );
    }

    const summary = `${summarySections.join('\n\n')}\n`;

    const rawLines = commits
        .filter((commit) => commit.subject && !SKIP_SUBJECT_RE.test(commit.subject))
        .map((commit) => `- ${commit.subject} (${commit.sha.slice(0, 7)})`);
    const compareLine = previousTag
        ? `\n\n**Full Changelog**: https://github.com/${repo}/compare/${encodeURIComponent(previousTag)}...${encodeURIComponent(tag)}`
        : '';

    const fullBody = rawLines.length > 0
        ? `${summary}\n<details>\n<summary>Full changelog</summary>\n\n${rawLines.join('\n')}${compareLine}\n\n</details>\n`
        : summary;

    return { summary, fullBody };
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const previousTag = opts.previousTag || findPreviousTag(opts.tag);
    const commits = readCommits(previousTag, opts.ref);
    const { summary, fullBody } = formatReleaseNotes({
        tag: opts.tag,
        previousTag,
        repo: opts.repo,
        commits,
    });

    if (opts.summaryOutput) {
        await writeFile(path.resolve(opts.summaryOutput), summary, 'utf8');
    }
    if (opts.output) {
        await writeFile(path.resolve(opts.output), fullBody, 'utf8');
    } else {
        process.stdout.write(fullBody);
    }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
    main().catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    });
}
