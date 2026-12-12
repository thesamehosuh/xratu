import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const source = path.join(root, 'integrations/hermes');
export const { version } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));

// Only release these files. Keep developer scripts, extra Python files, caches
// and local configuration out of both distribution formats.
const runtime = ['__init__.py', 'client.py', 'async_client.py', 'config.py', 'protocol.py',
    'setup.py', 'proxy.py', 'proxy_i18n.py', 'models.py'];

export async function copy(name, dest) {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(path.join(source, name), dest);
}

export async function buildRuntime(provider, licenses = provider) {
    for (const name of runtime) await copy(name, path.join(provider, name));
    for (const name of ['LICENSE', 'vendor/LICENSE.xratu']) await copy(name, path.join(licenses, name));
    await build({ entryPoints: [path.join(source, 'bridge.mjs')], bundle: true, platform: 'node', format: 'cjs', target: 'node22',
        alias: { '@xratu/sdk': path.join(root, 'packages/sdk/src/index.ts') }, outfile: path.join(provider, 'dist/bridge.cjs') });
}
