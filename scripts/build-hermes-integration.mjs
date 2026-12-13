import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildRuntime, copy, root, source, version } from './hermes-runtime.mjs';

const target = path.join(root, 'out/desktop/host/integrations/hermes');
await fs.rm(target, { recursive: true, force: true });
await buildRuntime(path.join(target, 'provider'));
for (const name of ['plugin.yaml', 'README.md', 'SDK_CHANGES.md']) await copy(name, path.join(target, 'provider', name));
for (const name of ['__init__.py', 'plugin.yaml']) await copy(`controls/${name}`, path.join(target, 'controls', name));
await fs.mkdir(path.join(source, 'dist'), { recursive: true });
await fs.copyFile(path.join(target, 'provider/dist/bridge.cjs'), path.join(source, 'dist/bridge.cjs'));
async function manifest(dir, prefix = '') {
    const files = {};
    const entries = (await fs.readdir(path.join(dir, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
        const name = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) Object.assign(files, await manifest(dir, name));
        else files[name] = createHash('sha256').update(await fs.readFile(path.join(dir, name))).digest('hex');
    }
    return files;
}
for (const name of ['provider', 'controls']) {
    const dir = path.join(target, name);
    await fs.writeFile(path.join(dir, '.xratu-managed.json'), JSON.stringify({ version, files: await manifest(dir) }));
}
