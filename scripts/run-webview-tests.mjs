#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(REPO_ROOT, 'out', 'checks', 'webview');

const WEBVIEW_TESTS = [
    'webview-ui/test/ansi.test.ts',
    'webview-ui/test/composer-drafts.test.ts',
    'webview-ui/test/datetime.test.ts',
    'webview-ui/test/keybindings.test.ts',
    'webview-ui/test/mention.test.ts',
    'webview-ui/test/slash-commands.test.ts',
    'webview-ui/test/usage-tokens.test.ts',
    'webview-ui/test/work-surface-render.test.tsx',
    'webview-ui/test/desktop-markdown.test.ts',
    'webview-ui/test/model-picker-search.test.ts',
    'webview-ui/test/conversation-activity.test.tsx',
    'webview-ui/test/thought-summary.test.tsx',
    'webview-ui/test/cli-ui.test.tsx',
    'webview-ui/test/message-list-paging.test.tsx',
    'webview-ui/test/decision-card-render.test.tsx',
    'webview-ui/test/secret-request-card.test.tsx',
    'webview-ui/test/tool-pill-grouping.test.tsx',
    'webview-ui/test/background-tools.test.tsx',
    'webview-ui/test/tool-images.test.tsx',
    'webview-ui/test/agent-observation.test.tsx',
];

// Clean stale bundles before building so removed/renamed tests can never pollute runs.
rmSync(OUT_DIR, { recursive: true, force: true });

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

await esbuild.build({
    entryPoints: WEBVIEW_TESTS.map((rel) => path.join(REPO_ROOT, rel)),
    bundle: true,
    platform: 'node',
    loader: { '.svg': 'dataurl', '.jpg': 'dataurl' },
    outdir: OUT_DIR,
    outExtension: { '.js': '.cjs' },
});

const builtFiles = WEBVIEW_TESTS.map((rel) => {
    const base = path.basename(rel).replace(/\.tsx?$/, '.cjs');
    return path.join(OUT_DIR, base);
});

const run = spawnSync(process.execPath, ['--test', ...builtFiles], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
});
if (run.error) throw run.error;
process.exit(run.status ?? 1);
