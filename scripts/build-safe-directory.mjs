import { spawnSync } from 'node:child_process';
import { mkdir, copyFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = [path.join(root, 'node_modules/node-gyp/bin/node-gyp.js'), 'rebuild', '--directory', path.join(root, 'desktop/native')];
// Distribution headers are usable offline when they match the build runtime.
if (process.platform === 'linux' && existsSync('/usr/include/node/node_version.h')) {
    const { readFile } = await import('node:fs/promises');
    const headers = await readFile('/usr/include/node/node_version.h', 'utf8');
    if (new RegExp('#define NODE_MAJOR_VERSION\\s+' + process.versions.node.split('.')[0] + '\\b').test(headers)) args.push('--nodedir=/usr');
}
const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status ?? 1);
for (const target of ['out/desktop/host', 'out/checks']) {
    await mkdir(path.join(root, target), { recursive: true });
    // A concurrent test or desktop process can still have the old addon mapped.
    // Publish a new file without truncating the image that process is using.
    const destination = path.join(root, target, 'safe_directory.node');
    const temporary = destination + '.' + randomUUID() + '.tmp';
    try {
        await copyFile(path.join(root, 'desktop/native/build/Release/safe_directory.node'), temporary);
        await rename(temporary, destination);
    } finally {
        await rm(temporary, { force: true });
    }
}
