import { cpSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = resolve(root, 'packages/engine/bundled-skills');
const output = process.argv[2];
if (!['packages/engine/out', 'out/desktop/host', 'out/checks'].includes(output)) {
    throw new Error('Expected a Xratu build output directory.');
}
const destination = resolve(root, output, 'bundled-skills');
rmSync(destination, { recursive: true, force: true });
cpSync(source, destination, { recursive: true });
