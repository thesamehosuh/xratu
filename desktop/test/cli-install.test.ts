import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { canInstallHermesPlugin, hermesPluginAction, cliInstallPaths, managedCliInvocation, installHermesIntegration, refreshCliInstallation, type CliInstallOptions } from '../host/cli-install';

function runInstalled(options: CliInstallOptions): string {
    return process.platform === 'win32'
        ? execFileSync(process.execPath, [path.join(options.root, 'launcher.cjs')], { encoding: 'utf8' })
        : execFileSync(options.bin, { encoding: 'utf8' });
}

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xratu-cli-' upgrade-"));
    const source = path.join(dir, 'source');
    fs.mkdirSync(source);
    const options: CliInstallOptions = { source, root: path.join(dir, 'install'), bin: path.join(dir, 'bin/xratu'), version: '1',
        runtime: { command: process.execPath, args: ['desktop'], cwd: dir } };
    const write = (name: string, value: string) => {
        const file = path.join(source, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value);
    };
    const bundle = (value: string) => {
        write('xratu-cli.cjs', `process.stdout.write(${JSON.stringify(value)});`);
        write('bundled-skills/test/SKILL.md', value);
        for (const kind of ['provider', 'controls']) {
            write(`integrations/hermes/${kind}/__init__.py`, value);
            write(`integrations/hermes/${kind}/.xratu-managed.json`, JSON.stringify({ version: value, files: { '__init__.py': createHash('sha256').update(value).digest('hex') } }));
        }
    };
    bundle('one');
    return { dir, options, bundle, write, clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('CLI upgrade switches generations, preserves running assets and updates native executable identity', () => {
    const f = fixture();
    try {
        fs.mkdirSync(path.dirname(f.options.bin), { recursive: true });
        fs.writeFileSync(f.options.bin, '#!/usr/bin/env bash\nexec node "$HOME/.local/share/xratu-cli/xratu-cli.cjs" "$@"\n');
        const first = refreshCliInstallation(f.options);
        assert.equal(runInstalled(f.options), 'one');
        const old = path.join(f.options.root, 'releases', first.generation);
        f.bundle('two');
        const second = refreshCliInstallation({ ...f.options, version: '2', runtime: { command: process.execPath, args: ['new-desktop'] } });
        assert.notEqual(first.generation, second.generation);
        assert.equal(runInstalled(f.options), 'two');
        assert.equal(fs.readFileSync(path.join(old, 'bundled-skills/test/SKILL.md'), 'utf8'), 'one');
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.options.root, 'releases', second.generation, 'desktop-runtime.json'), 'utf8')).args, ['new-desktop']);
        assert.equal(refreshCliInstallation({ ...f.options, version: '2', runtime: { command: process.execPath, args: ['new-desktop'] } }).generation, second.generation);
    } finally { f.clean(); }
});

test('failed or corrupted CLI upgrades retain the usable current generation', () => {
    const f = fixture();
    try {
        const first = refreshCliInstallation(f.options);
        const pointer = fs.readFileSync(path.join(f.options.root, 'current.json'), 'utf8');
        fs.unlinkSync(path.join(f.options.source, 'xratu-cli.cjs'));
        assert.throws(() => refreshCliInstallation(f.options), /Missing bundled/);
        assert.equal(fs.readFileSync(path.join(f.options.root, 'current.json'), 'utf8'), pointer);
        assert.equal(runInstalled(f.options), 'one');
        f.bundle('one');
        f.write('integrations/hermes/provider/__init__.py', 'damaged SDK payload');
        assert.throws(() => refreshCliInstallation(f.options), /Invalid Hermes bundle/);
        assert.equal(fs.readFileSync(path.join(f.options.root, 'current.json'), 'utf8'), pointer);
        f.bundle('one');
        fs.writeFileSync(path.join(f.options.root, 'releases', first.generation, 'bundled-skills/test/SKILL.md'), 'local edit');
        assert.throws(() => refreshCliInstallation(f.options), /Modified CLI generation/);
        assert.equal(fs.readFileSync(path.join(f.options.root, 'current.json'), 'utf8'), pointer);
    } finally { f.clean(); }
});

test('custom CLI wrappers survive upgrades and Windows launchers quote paths and percent signs', () => {
    const f = fixture();
    try {
        fs.mkdirSync(path.dirname(f.options.bin), { recursive: true });
        fs.writeFileSync(f.options.bin, '#!/bin/sh\nexec my-custom-xratu "$@"\n');
        assert.match(refreshCliInstallation(f.options).warnings[0], /Preserved custom/);
        assert.match(fs.readFileSync(f.options.bin, 'utf8'), /my-custom-xratu/);
        const winBin = path.join(f.dir, 'windows/xratu.cmd');
        refreshCliInstallation({ ...f.options, platform: 'win32', bin: winBin, runtime: { command: path.join(f.dir, '100% Xratu.exe'), args: [] } });
        const wrapper = fs.readFileSync(winBin, 'utf8');
        assert.match(wrapper, /set "ELECTRON_RUN_AS_NODE=1"/);
        assert.match(wrapper, /".*100%% Xratu.exe" ".*launcher.cjs" %\*/);
        assert.match(cliInstallPaths('/user', 'win32', '/local').root, /Xratu[/\\]cli$/);
        assert.match(cliInstallPaths('/user', 'darwin').bin, /\.local[/\\]bin[/\\]xratu$/);
    } finally { f.clean(); }
});

test('registered Hermes installs follow app updates while retaining settings and user files', () => {
    const f = fixture();
    try {
        const home = path.join(f.dir, 'hermes');
        const payload = path.join(f.options.source, 'integrations/hermes');
        installHermesIntegration(payload, f.options.root, home);
        const plugin = path.join(home, 'plugins/model-providers/xratu');
        fs.writeFileSync(path.join(plugin, 'local.txt'), 'keep');
        fs.writeFileSync(path.join(home, 'config.yaml'), 'model: user-chosen\n');
        f.bundle('two');
        assert.deepEqual(refreshCliInstallation(f.options).warnings, []);
        assert.equal(fs.readFileSync(path.join(plugin, '__init__.py'), 'utf8'), 'two');
        assert.equal(fs.readFileSync(path.join(home, 'plugins/xratu-controls/__init__.py'), 'utf8'), 'two');
        assert.equal(fs.readFileSync(path.join(plugin, 'local.txt'), 'utf8'), 'keep');
        assert.equal(fs.readFileSync(path.join(home, 'config.yaml'), 'utf8'), 'model: user-chosen\n');
        fs.writeFileSync(path.join(plugin, '__init__.py'), 'edited');
        f.bundle('three');
        assert.match(refreshCliInstallation(f.options).warnings[0], /locally edited/);
        assert.equal(fs.readFileSync(path.join(plugin, '__init__.py'), 'utf8'), 'edited');
    } finally { f.clean(); }
});

test('Hermes adoption is explicit and corrupt payloads cannot replace installed plugins', () => {
    const f = fixture();
    try {
        const home = path.join(f.dir, 'hermes');
        const plugin = path.join(home, 'plugins/model-providers/xratu');
        fs.mkdirSync(plugin, { recursive: true });
        fs.writeFileSync(path.join(plugin, '__init__.py'), 'old');
        const payload = path.join(f.options.source, 'integrations/hermes');
        assert.throws(() => installHermesIntegration(payload, f.options.root, home), /explicit --adopt/);
        installHermesIntegration(payload, f.options.root, home, true);
        f.write('integrations/hermes/provider/__init__.py', 'corrupted');
        assert.throws(() => installHermesIntegration(payload, f.options.root, home), /Invalid Hermes bundle/);
        assert.equal(fs.readFileSync(path.join(plugin, '__init__.py'), 'utf8'), 'one');
    } finally { f.clean(); }
});

test('editing a generated wrapper preserves it and an edited companion blocks both plugin updates', () => {
    const f = fixture();
    try {
        refreshCliInstallation(f.options);
        const wrapper = fs.readFileSync(f.options.bin, 'utf8') + '# my local change\n';
        fs.writeFileSync(f.options.bin, wrapper);
        const home = path.join(f.dir, 'hermes');
        installHermesIntegration(path.join(f.options.source, 'integrations/hermes'), f.options.root, home);
        const controls = path.join(home, 'plugins/xratu-controls/__init__.py');
        fs.writeFileSync(controls, 'edited');
        f.bundle('two');
        const result = refreshCliInstallation(f.options);
        assert.equal(result.warnings.length, 2);
        assert.equal(fs.readFileSync(f.options.bin, 'utf8'), wrapper);
        assert.equal(fs.readFileSync(controls, 'utf8'), 'edited');
        assert.equal(fs.readFileSync(path.join(home, 'plugins/model-providers/xratu/__init__.py'), 'utf8'), 'one');
    } finally { f.clean(); }
});

test('Hermes-managed Xratu stays a single installation across Desktop updates and removal', () => {
    const f = fixture();
    try {
        const home = path.join(f.dir, 'hermes');
        const payload = path.join(f.options.source, 'integrations/hermes');
        const catalog = path.join(home, 'plugins/xratu');
        fs.mkdirSync(catalog, { recursive: true });
        fs.writeFileSync(path.join(catalog, 'plugin.yaml'), 'name: xratu\n');
        for (const adopt of [false, true]) {
            assert.throws(() => installHermesIntegration(payload, f.options.root, home, adopt), /hermes plugins update xratu/);
        }
        fs.mkdirSync(f.options.root, { recursive: true });
        fs.writeFileSync(path.join(f.options.root, 'hermes-integrations.json'), JSON.stringify([home]));
        assert.deepEqual(refreshCliInstallation(f.options).warnings, []);
        assert.deepEqual(fs.readdirSync(path.join(home, 'plugins')), ['xratu']);
        assert.equal(fs.readFileSync(path.join(catalog, 'plugin.yaml'), 'utf8'), 'name: xratu\n');
        fs.rmSync(catalog, { recursive: true });
        f.bundle('two');
        assert.deepEqual(refreshCliInstallation(f.options).warnings, []);
        assert.deepEqual(fs.readdirSync(path.join(home, 'plugins')), []);
    } finally { f.clean(); }
});

test('obsolete plugin cleanup preserves linked ancestors and permits ordinary directories', () => {
    for (const linked of [false, true]) {
        const f = fixture();
        try {
            const home = path.join(f.dir, 'hermes');
            const payload = path.join(f.options.source, 'integrations/hermes');
            f.write('integrations/hermes/provider/lib/old.py', 'owned');
            f.write('integrations/hermes/provider/.xratu-managed.json', JSON.stringify({ version: '1', files: {
                '__init__.py': createHash('sha256').update('one').digest('hex'),
                'lib/old.py': createHash('sha256').update('owned').digest('hex'),
            } }));
            installHermesIntegration(payload, f.options.root, home);
            const plugin = path.join(home, 'plugins/model-providers/xratu');
            const outside = path.join(f.dir, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'old.py'), 'owned');
            if (linked) {
                fs.rmSync(path.join(plugin, 'lib'), { recursive: true });
                fs.symlinkSync(outside, path.join(plugin, 'lib'), process.platform === 'win32' ? 'junction' : 'dir');
            }
            fs.rmSync(path.join(payload, 'provider/lib'), { recursive: true });
            f.bundle('two');
            if (linked) assert.throws(() => installHermesIntegration(payload, f.options.root, home), /symlink/);
            else { installHermesIntegration(payload, f.options.root, home); assert.equal(fs.existsSync(path.join(plugin, 'lib/old.py')), false); }
            assert.equal(fs.readFileSync(path.join(outside, 'old.py'), 'utf8'), 'owned');
        } finally { f.clean(); }
    }
});


test('Hermes can invoke the installed Windows launcher with literal spaced data directory arguments', () => {
    const f = fixture();
    try {
        f.write('xratu-cli.cjs', 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
        const bin = path.join(f.dir, 'windows path 100%/xratu.cmd');
        refreshCliInstallation({ ...f.options, bin, platform: 'win32' });
        const args = ['serve', '--data-dir', path.join(f.dir, 'profile with spaces & %literal%')];
        const invocation = managedCliInvocation(bin, args, 'win32');
        const result = execFileSync(invocation.file, invocation.args, { env: invocation.env, encoding: 'utf8' });
        assert.deepEqual(JSON.parse(result), args);
    } finally { f.clean(); }
});

test('Hermes action follows bundled plugin changes and respects Hermes ownership', () => {
    const f = fixture();
    try {
        const source = path.join(f.options.source, 'integrations/hermes');
        const home = path.join(f.dir, 'hermes');
        assert.throws(() => hermesPluginAction(path.join(f.dir, 'missing-bundle'), home));
        assert.equal(hermesPluginAction(source, home), 'install');
        installHermesIntegration(source, f.options.root, home);
        assert.equal(hermesPluginAction(source, home), 'none');
        assert.equal(canInstallHermesPlugin(source, home), true);
        f.bundle('two');
        assert.equal(hermesPluginAction(source, home), 'update');
        assert.equal(canInstallHermesPlugin(source, home), true);
        // Locally edited or symlinked managed files cannot be auto-updated, so action must return 'none'.
        const providerDir = path.join(home, 'plugins/model-providers/xratu');
        const providerFile = path.join(providerDir, '__init__.py');
        fs.writeFileSync(providerFile, 'user-edit');
        assert.equal(hermesPluginAction(source, home), 'none');
        assert.equal(canInstallHermesPlugin(source, home), false);
        const outsideDir = path.join(f.dir, 'outside-plugin');
        fs.mkdirSync(outsideDir);
        fs.writeFileSync(path.join(outsideDir, '__init__.py'), 'one');
        fs.writeFileSync(path.join(outsideDir, '.xratu-managed.json'), fs.readFileSync(path.join(providerDir, '.xratu-managed.json')));
        fs.rmSync(providerDir, { recursive: true });
        fs.symlinkSync(outsideDir, providerDir, process.platform === 'win32' ? 'junction' : 'dir');
        assert.equal(hermesPluginAction(source, home), 'none');
        assert.equal(canInstallHermesPlugin(source, home), false);
        fs.rmSync(providerDir, { recursive: true });
        fs.mkdirSync(path.join(home, 'plugins/xratu'));
        fs.writeFileSync(path.join(home, 'plugins/xratu/plugin.yaml'), 'managed');
        assert.equal(hermesPluginAction(source, home), 'none');
        assert.equal(canInstallHermesPlugin(source, home), false);
    } finally { f.clean(); }
});
