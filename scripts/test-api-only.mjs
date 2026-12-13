// Native service-only Desktop runtime: real OS-keyring broker, no workbench window.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { watch } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { XratuClient } from '../packages/sdk/out/index.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const { killTree } = require('../packages/engine/out/tooling/processTree.js');
const { captureIdentity, processIdentityStatus } = require('../packages/engine/out/tooling/processIdentity.js');
let childIdentity;
const dataDir = await mkdtemp(path.join(os.tmpdir(), 'xratu-api-only-'));
const env = { ...process.env };
const packaged = process.env.XRATU_PACKAGED_EXECUTABLE;
env.XRATU_CLI_INSTALL_ROOT = path.join(dataDir, 'installed-cli');
delete env.ELECTRON_RUN_AS_NODE;
let child;
let watcher;
let timeout;
let diagnostic = '';
const oldGeneration = 'a'.repeat(64);
const registeredHome = path.join(dataDir, 'hermes');
if (packaged) {
    const installed = env.XRATU_CLI_INSTALL_ROOT;
    const legacy = path.join(installed, 'releases', oldGeneration);
    await mkdir(legacy, { recursive: true });
    await writeFile(path.join(legacy, 'xratu-cli.cjs'), '// previous installed CLI');
    await writeFile(path.join(installed, 'current.json'), JSON.stringify({ version: '0.0.0', generation: oldGeneration }));
    await writeFile(path.join(installed, 'hermes-integrations.json'), JSON.stringify([registeredHome]));
    for (const relative of ['plugins/model-providers/xratu', 'plugins/xratu-controls']) {
        const plugin = path.join(registeredHome, relative);
        await mkdir(plugin, { recursive: true });
        await writeFile(path.join(plugin, '__init__.py'), '# old managed plugin');
        await writeFile(path.join(plugin, '.xratu-managed.json'), JSON.stringify({ version: '0.0.0', files: {
            '__init__.py': createHash('sha256').update('# old managed plugin').digest('hex'),
        } }));
    }
    await writeFile(path.join(registeredHome, 'config.yaml'), 'model: preserve-user-choice\n');
}
async function start(command, args) {
    diagnostic = '';
    const ready = new Promise((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(`API-only startup timed out: ${diagnostic}`)), 25000);
        watcher = watch(dataDir, (_event, file) => {
            if (file !== 'runtime-state.json') return;
            void readFile(path.join(dataDir, file), 'utf8').then(JSON.parse).then(resolve).catch(() => undefined);
        });
        child = spawn(command, args, {
            env, stdio: ['ignore', 'ignore', 'pipe'],
        });
        childIdentity = captureIdentity(child.pid);
        child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-2000); });
        child.once('error', reject);
        child.once('exit', code => reject(new Error(`API-only exited ${code}: ${diagnostic}`)));
    });
    await ready;
    clearTimeout(timeout);
    watcher.close();
}
async function stop(nativeHostPid) {
    const exited = once(child, 'exit');
    if (nativeHostPid) process.kill(nativeHostPid, 'SIGTERM');
    else child.kill('SIGTERM');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 7000);
    await exited;
    clearTimeout(deadline);
    await assert.rejects(() => stat(path.join(dataDir, 'runtime-state.json')), { code: 'ENOENT' });
}
try {
    await start(packaged || require('electron'), [...(packaged ? [] : [root]), '--api-only', `--user-data-dir=${dataDir}`]);
    const client = await XratuClient.connect({ dataDir });
    const health = await client.health();
    assert.equal(health.headless, true);
    assert.equal(health.capabilities.keyring, true);
    assert.equal(client.proxy.isEnabled(), false);
    const proxy = (await client.proxy.status()).proxy;
    assert.equal(proxy.coreState, 'stopped');
    assert.equal(proxy.vaultState, 'empty');
    if (packaged) {
        const installed = env.XRATU_CLI_INSTALL_ROOT;
        const current = JSON.parse(await readFile(path.join(installed, 'current.json'), 'utf8'));
        const generation = path.join(installed, 'releases', current.generation);
        assert.equal(current.version, JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version);
        await stat(path.join(generation, 'integrations/hermes/provider/.xratu-managed.json'));
        await stat(path.join(generation, 'integrations/hermes/provider/dist/bridge.cjs'));
        await stat(path.join(registeredHome, 'plugins/model-providers/xratu/proxy_i18n.py'));
        const descriptor = JSON.parse(await readFile(path.join(generation, 'desktop-runtime.json'), 'utf8'));
        assert.equal(descriptor.command, packaged);
        assert.notEqual(current.generation, oldGeneration);
        assert.equal(await readFile(path.join(installed, 'releases', oldGeneration, 'xratu-cli.cjs'), 'utf8'), '// previous installed CLI');
        for (const relative of ['plugins/model-providers/xratu', 'plugins/xratu-controls']) {
            const manifest = JSON.parse(await readFile(path.join(registeredHome, relative, '.xratu-managed.json'), 'utf8'));
            assert.equal(manifest.version, current.version);
            assert.notEqual(await readFile(path.join(registeredHome, relative, '__init__.py'), 'utf8'), '# old managed plugin');
        }
        assert.equal(await readFile(path.join(registeredHome, 'config.yaml'), 'utf8'), 'model: preserve-user-choice\n');
        const status = spawn(process.execPath, [path.join(installed, 'launcher.cjs'), 'status', '--data-dir', dataDir, '--json'], { env });
        let output = '';
        status.stdout.on('data', chunk => { output += chunk; });
        assert.equal((await once(status, 'exit'))[0], 0);
        assert.equal(JSON.parse(output).running, true);
        console.log('Packaged startup upgraded an older CLI and both registered Hermes plugins, preserved previous assets/model config, and installed the matching native-runtime descriptor and SDK bridge.');
    }
    assert.ok(health.nativeHostPid);
    await stop(health.nativeHostPid);

    // Exercise the installed CLI's native-runtime discovery with a saved, locked
    // vault. A missing key must preserve it and expose `locked`, never `empty`.
    const cliDir = path.join(dataDir, 'cli');
    await mkdir(cliDir);
    const cli = path.join(cliDir, 'xratu-cli.cjs');
    await copyFile(path.join(root, 'out/desktop/host/xratu-cli.cjs'), cli);
    await writeFile(path.join(cliDir, 'desktop-runtime.json'), JSON.stringify({ command: packaged || require('electron'), args: packaged ? [] : [root], cwd: root }));
    await mkdir(path.join(dataDir, 'proxy'), { recursive: true });
    const vault = path.join(dataDir, 'proxy/subscriptions.enc');
    const saved = '{"version":1,"fixture":"locked-vault"}';
    await writeFile(vault, saved);
    await start(process.execPath, [cli, 'serve', '--data-dir', dataDir, '--port', '0', '--mode-limit', 'full', '--json']);
    const native = await XratuClient.connect({ dataDir });
    assert.equal((await native.health()).capabilities.keyring, true);
    assert.equal((await native.proxy.status()).proxy.vaultState, 'locked');
    await assert.rejects(() => native.proxy.listNodes(), error => error.code === 'proxy_vault_locked');
    assert.equal(await readFile(vault, 'utf8'), saved);
    await stop();
    await start(process.execPath, [cli, 'serve', '--data-dir', dataDir, '--port', '0', '--mode-limit', 'full', '--json']);
    const crashClient = await XratuClient.connect({ dataDir });
    const crashHealth = await crashClient.health();
    const serviceIdentity = captureIdentity(crashHealth.pid);
    assert.ok(serviceIdentity && processIdentityStatus(serviceIdentity) === 'same');
    const crashed = once(child, 'exit');
    process.kill(crashHealth.pid, 'SIGKILL');
    let crashTimeout;
    try {
        const [code] = await Promise.race([crashed, new Promise((_, reject) => {
            crashTimeout = setTimeout(() => reject(new Error('CLI survived service loss')), 7000);
        })]);
        assert.notEqual(code, 0, 'Service loss must propagate a failing native host/CLI exit');
    } finally { clearTimeout(crashTimeout); }
    console.log('API-only service and CLI: keyring broker, SDK proxy off, locked-vault preservation, on-demand core and graceful shutdown passed.');
} finally {
    clearTimeout(timeout);
    watcher?.close();
    if (child && child.exitCode === null && child.signalCode === null && childIdentity && processIdentityStatus(childIdentity) === 'same') {
        const exited = once(child, 'exit').catch(() => undefined);
        await killTree(child.pid);
        await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 7000))]);
    }
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
}
