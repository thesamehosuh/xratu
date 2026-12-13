// Build the Git source consumed by `hermes plugins install` and catalog pins.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildRuntime, copy, root, source, version } from './hermes-runtime.mjs';

const output = path.join(root, 'out/hermes-catalog');
const repo = path.join(output, 'xratu.git');
await fs.mkdir(output, { recursive: true });
const stage = await fs.mkdtemp(path.join(output, 'package-'));
try {
    await buildRuntime(path.join(stage, 'xratu_hermes'), stage);
    for (const name of ['plugin.yaml', 'pyproject.toml']) {
        const template = await fs.readFile(path.join(source, 'catalog', `${name}.in`), 'utf8');
        await fs.writeFile(path.join(stage, name), template.replace('@VERSION@', version));
    }
    await copy('catalog/README.md', path.join(stage, 'README.md'));
    await copy('controls/__init__.py', path.join(stage, '__init__.py'));

    // Keep an independent local release history so Hermes can clone and update it.
    // Never use the desktop checkout's Git index, hooks or signing configuration.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
    const git = (...args) => execFileSync('git', args, { cwd: stage, env, encoding: 'utf8' }).trim();
    const release = (...args) => git(`--git-dir=${repo}`, `--work-tree=${stage}`, ...args);
    if (!(await fs.readdir(output)).includes('xratu.git')) git('init', '--bare', '--initial-branch=main', repo);
    release('add', '--force', '--all', '--', '.');
    if (release('diff', '--cached', '--name-only')) {
        release('-c', 'user.name=Xratu', '-c', 'user.email=build@xratu.invalid', '-c', 'core.hooksPath=disabled-hooks',
            'commit', '--no-gpg-sign', '-m', `Package Xratu for Hermes ${version}`);
    }
    console.log(`Xratu ${version} · ${release('rev-parse', 'HEAD')}`);
    console.log(`hermes plugins install "${pathToFileURL(repo).href}" --enable --yes-deps`);
} finally {
    await fs.rm(stage, { recursive: true, force: true });
}
