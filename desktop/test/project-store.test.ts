import { threadMessage } from '../shared/thread-contracts';
import { DEFAULT_APPEARANCE } from '../../src/appearancePrefs';
import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { command, maxRecentProjects, serviceRequest, serviceResponse, type Reply } from '../shared/contracts';
import { ProjectStore } from '../host/project-store';
import { withFsLockRetry } from '../host/fs-retry';
import { listProjectDirectory, readProjectFilePreview } from '../host/browse-project-folders';
import { isAllowedModelEndpoint } from '../shared/model-connection';
import { isPublicProviderAddress, modelTransport } from '../host/model-transport';
import { isLinuxTilingDesktop, needsLinuxKeyringSwitch } from '../host/linux-keyring';

async function fixture(t: TestContext) {
    const root = await mkdtemp(path.join(tmpdir(), 'xratu-projects-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const data = path.join(root, 'data');
    const folder = path.join(root, 'نمونه پروژه');
    const second = path.join(root, 'Second project');
    await Promise.all([mkdir(folder), mkdir(second)]);
    return { root, data, folder, second, store: new ProjectStore(data, 'en') };
}

function success(reply: Reply) {
    ok(reply.status === 'ok', JSON.stringify(reply));
    return reply.snapshot;
}

test('canonical folders, locale and MRU selection survive serialization and restart', async (t) => {
    const { root, data, folder, second, store } = await fixture(t);
    deepEqual(success(await store.handle({ type: 'read' })), {
        projects: [], locale: 'en', selectedFolderAvailable: false, onboardingCompleted: false,
    });

    const alias = path.join(root, 'project alias');
    await symlink(folder, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const results = await Promise.all([
        store.handle({ type: 'open', path: alias }),
        store.handle({ type: 'open', path: folder }),
        store.handle({ type: 'setLocale', locale: 'fa' }),
        store.handle({ type: 'open', path: second }),
    ]);
    const original = success(results[0]).projects[0];
    deepEqual(success(results[1]).projects, [original]);
    equal(original.path, await realpath(folder));
    equal(original.name, 'نمونه پروژه');
    equal(success(results[2]).locale, 'fa');
    const afterOpen = success(results[3]);
    deepEqual(afterOpen.projects.map(({ name }) => name), ['Second project', 'نمونه پروژه']);

    const reopened = new ProjectStore(data, 'en');
    deepEqual(success(await reopened.handle({ type: 'read' })), afterOpen);
    const reselected = success(await reopened.handle({ type: 'select', id: original.id }));
    deepEqual(reselected.projects, [original, afterOpen.projects[0]]);
    deepEqual(await readdir(data), ['projects.json']);
    deepEqual(await readdir(folder), []);
});

test('invalid selections leave storage intact and missing or redirected folders can be recovered', async (t) => {
    const { root, data, folder, second, store } = await fixture(t);
    const { projects: [original] } = success(await store.handle({ type: 'open', path: folder }));
    const saved = await readFile(path.join(data, 'projects.json'), 'utf8');
    const file = path.join(root, 'file.txt');
    await writeFile(file, 'leave intact');

    for (const invalid of ['relative', file, path.join(root, 'missing')]) {
        deepEqual(await store.handle({ type: 'open', path: invalid }), {
            status: 'error', code: 'folderUnavailable',
        });
    }
    deepEqual(await store.handle({ type: 'select', id: randomUUID() }), {
        status: 'error', code: 'invalidRequest',
    });

    const moved = path.join(root, 'moved project');
    await rename(folder, moved);
    await symlink(second, folder, process.platform === 'win32' ? 'junction' : 'dir');
    const missing = success(await store.handle({ type: 'read' }));
    deepEqual(missing.projects, [original]);
    equal(missing.selectedFolderAvailable, false);
    deepEqual(await store.handle({ type: 'select', id: original.id }), {
        status: 'error', code: 'folderUnavailable',
    });
    equal(await readFile(path.join(data, 'projects.json'), 'utf8'), saved);
    const recovered = success(await store.handle({ type: 'open', path: moved }));
    equal(recovered.projects[0].path, await realpath(moved));
    equal(await readFile(file, 'utf8'), 'leave intact');
});

test('stores the local model explicitly by project ID without projects[0] coupling', async (t) => {
    const { data, folder, second, store } = await fixture(t);
    const [first] = success(await store.handle({ type: 'open', path: folder })).projects;
    const connection = { endpoint: 'http://127.0.0.1:11434/v1', model: 'fixture' };
    await store.handle({ type: 'open', path: second });
    deepEqual(await store.handle({ type: 'saveModel', projectId: randomUUID(), connection }), {
        status: 'error', code: 'invalidRequest',
    });
    for (const endpoint of ['https://example.invalid/v1', 'http://secret@localhost/v1', 'http://localhost/v1?key=secret']) {
        deepEqual(await store.handle({ type: 'saveModel', projectId: first.id, connection: { ...connection, endpoint } }), {
            status: 'error', code: 'invalidEndpoint',
        });
    }
    // Saving against a non-focused project works explicitly by projectId.
    success(await store.handle({ type: 'saveModel', projectId: first.id, connection }));
    const { projects } = success(await new ProjectStore(data, 'en').handle({ type: 'read' }));
    equal(projects[0].connection, undefined);
    deepEqual(projects[1].connection, connection);
});

test('keeps protected key envelopes private and bound to the saved project and endpoint', async t => {
    const { data, folder, second, store } = await fixture(t);
    const [first] = success(await store.handle({ type: 'open', path: folder })).projects;
    const connection = { endpoint: 'https://openrouter.ai/api/v1', model: 'fixture', auth: 'protected' } as const;
    const ciphertext = Buffer.from('fixture ciphertext', 'utf8').toString('base64');
    deepEqual(await store.handle({ type: 'saveModel', projectId: first.id, connection }), { status: 'error', code: 'invalidRequest' });
    const presenter = success(await store.configureProvider(first.id, connection, ciphertext));
    deepEqual(presenter.projects[0].connection, connection);
    ok(!JSON.stringify(presenter).includes(ciphertext));
    ok((await readFile(path.join(data, 'projects.json'), 'utf8')).includes(ciphertext));
    equal(await new ProjectStore(data, 'en').protectedKey(first.id, connection.endpoint), ciphertext);
    equal(await store.protectedKey(first.id, 'https://api.openai.com/v1'), undefined);
    await store.handle({ type: 'open', path: second });
    // Background projects stay addressable by projectId for concurrent runs.
    equal(await store.protectedKey(first.id, connection.endpoint), ciphertext);
    equal(await store.protectedKey(randomUUID(), connection.endpoint), undefined);
    success(await store.handle({ type: 'saveModel', projectId: first.id, connection: { ...connection, model: 'other' } }));
    equal(await store.protectedKey(first.id, connection.endpoint), ciphertext);
    success(await store.handle({ type: 'saveModel', projectId: first.id,
        connection: { endpoint: 'http://127.0.0.1:11434/v1', model: 'local' } }));
    ok(!(await readFile(path.join(data, 'projects.json'), 'utf8')).includes(ciphertext));
});

test('limits model traffic to the selected origin and refuses redirects and private hosted addresses', async t => {
    for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '198.18.1.20', '::1', 'fc00::1', '::ffff:127.0.0.1', '64:ff9b::a00:1']) {
        equal(isPublicProviderAddress(address), false, address);
    }
    equal(isPublicProviderAddress('1.1.1.1'), true);
    equal(isPublicProviderAddress('2606:4700::1111'), true);
    equal(isAllowedModelEndpoint('https://openrouter.ai/api/v1', false), false);
    equal(isAllowedModelEndpoint('https://openrouter.ai/api/v1', true), true);
    equal(isAllowedModelEndpoint('https://kayaai.ir/api', true), true);
    equal(isAllowedModelEndpoint('https://api.avalai.ir/v1', true), true);
    equal(isAllowedModelEndpoint('https://api.gapgpt.app/v1', true), true);
    equal(isAllowedModelEndpoint('https://custom-gateway.example.com/v1', true), true);
    equal(isAllowedModelEndpoint('http://custom-gateway.example.com/v1', true), false);
    equal(isAllowedModelEndpoint('http://192.168.1.50:11434/v1', false), true);
    equal(isAllowedModelEndpoint('https://user:pass@openrouter.ai/api/v1', true), false);
    const paths: string[] = [];
    const server = createServer((request, response) => {
        paths.push(request.url!);
        response.writeHead(307, { Location: '/v1/redirected' });
        response.end();
    });
    t.after(() => { server.close(); server.closeAllConnections(); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    const transport = modelTransport(`${base}/v1`, true);
    await rejects(transport(`${base}/v1/models`, { headers: { Authorization: 'Bearer fixture' } }));
    await rejects(transport(`${base}/elsewhere`));
    await rejects(transport('https://openrouter.ai/api/v1/models'));
    deepEqual(paths, ['/v1/models']);
});

test('selects a Linux secret service on unrecognized desktops and detects tiling WMs', () => {
    for (const desktop of ['Hyprland', 'niri', 'LXQt:KDE', undefined]) equal(needsLinuxKeyringSwitch(desktop), true);
    for (const desktop of ['GNOME', 'KDE', 'custom: XFCE']) equal(needsLinuxKeyringSwitch(desktop), false);
    for (const env of [
        { XDG_CURRENT_DESKTOP: 'Hyprland' },
        { XDG_CURRENT_DESKTOP: 'foo:HYPRLAND' },
        { XDG_SESSION_DESKTOP: 'sway' },
        { XDG_CURRENT_DESKTOP: 'niri' },
    ]) equal(isLinuxTilingDesktop(env), true);
    for (const env of [
        { XDG_CURRENT_DESKTOP: 'GNOME' },
        { XDG_CURRENT_DESKTOP: 'KDE', HYPRLAND_INSTANCE_SIGNATURE: 'stale' },
        {},
    ]) equal(isLinuxTilingDesktop(env), false);
});

test('reopening a known folder beyond the recent list keeps its project ID', async (t) => {
    // Adapted from T3 Code's ProjectService.test.ts bootstrap regression.
    const { root, data, folder, store } = await fixture(t);
    const original = success(await store.handle({ type: 'open', path: folder })).projects[0];
    for (let index = 0; index < maxRecentProjects; index++) {
        const next = path.join(root, `project-${index}`);
        await mkdir(next);
        success(await store.handle({ type: 'open', path: next }));
    }
    const reopened = new ProjectStore(data, 'en');
    const recent = success(await reopened.handle({ type: 'read' })).projects;
    equal(recent.length, maxRecentProjects);
    ok(!recent.some(({ id }) => id === original.id));
    const result = success(await reopened.handle({ type: 'open', path: folder }));
    deepEqual(result.projects[0], original);
});

test('unknown schemas and malformed records are preserved', async (t) => {
    const { data, folder, store } = await fixture(t);
    await mkdir(data);
    const file = path.join(data, 'projects.json');
    for (const bytes of ['{', '{"version":2,"projects":[]}', '{"version":1,"locale":"en","projects":[{}]}']) {
        await writeFile(file, bytes);
        deepEqual(await store.handle({ type: 'open', path: folder }), {
            status: 'error', code: 'storageUnavailable',
        });
        equal(await readFile(file, 'utf8'), bytes);
    }
});

test('browses real folders in the selected project, with T3-style hidden-prefix matching', async (t) => {
    const { folder, second, store } = await fixture(t);
    await mkdir(path.join(folder, '.config', 'rules'), { recursive: true });
    await mkdir(path.join(folder, 'Config'));
    await writeFile(path.join(folder, 'config.txt'), 'file');
    await symlink(second, path.join(folder, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    const { projects: [{ id }] } = success(await store.handle({ type: 'open', path: folder }));
    const browse = (directory: string[], prefix = '', projectId = id) =>
        store.handle({ type: 'browseFolders', id: projectId, directory, prefix });
    deepEqual(await browse([]), { status: 'folders', names: ['.config', 'Config'], truncated: false });
    deepEqual(await browse([], '.c'), { status: 'folders', names: ['.config'], truncated: false });
    deepEqual(await browse(['.config']), { status: 'folders', names: ['rules'], truncated: false });
    deepEqual(await browse(['escape']), { status: 'error', code: 'folderUnavailable' });
    deepEqual(await browse(['..']), { status: 'error', code: 'invalidRequest' });
    deepEqual(await browse([], '', randomUUID()), { status: 'error', code: 'invalidRequest' });
});

test('the utility process wire schemas reject malformed commands and replies', () => {
    const id = randomUUID();
    for (const input of [
        { type: 'read', path: '/etc' },
        { type: 'open', path: '/work\0project' },
        { type: 'select', id: '/tmp/project' },
        { type: 'setLocale', locale: 'fr' },
        { type: 'shell', args: [] },
    ]) {
        equal(command.safeParse(input).success, false);
        equal(serviceRequest.safeParse({ id, command: input }).success, false);
    }
    equal(serviceRequest.safeParse({ id: 'other', command: { type: 'read' } }).success, false);
    equal(serviceResponse.safeParse({ id, reply: { status: 'ok', snapshot: {} } }).success, false);
    equal(serviceResponse.safeParse({
        id, reply: { status: 'ok', snapshot: { locale: 'fa', projects: [], selectedFolderAvailable: false } },
    }).success, true);
});

test('appearance settings persist light, system, dark and font choices across restarts', async (t) => {
    const { folder, data, store } = await fixture(t);
    const appearance = { ...DEFAULT_APPEARANCE, scheme: 'light', font: 'editor', accent: 'custom', customAccent: '#4d93cc', width: 'wide' } as const;
    const save = command.parse({ type: 'setAppearance', appearance });
    deepEqual(success(await store.handle(save)).appearance, appearance);
    await store.handle({ type: 'setLocale', locale: 'fa' });
    const opened = success(await store.handle({ type: 'open', path: folder }));
    deepEqual(opened.appearance, appearance);
    deepEqual(success(await new ProjectStore(data, 'en').handle({ type: 'read' })), opened);
    const systemPref = { ...appearance, scheme: 'system' as const };
    deepEqual(success(await store.handle({ type: 'setAppearance', appearance: systemPref })).appearance, systemPref);
    for (const invalid of [{ customAccent: 'url(https://example.test)' }, { interfaceSize: 22 }, { darkContrast: -1 }]) {
        equal(command.safeParse({ type: 'setAppearance', appearance: { ...appearance, ...invalid } }).success, false);
    }
});

test('lists project directory entries and previews UTF-8 and binary files safely', async (t) => {
    const { data, folder, second } = await fixture(t);
    const canonical = await realpath(folder);
    await mkdir(path.join(canonical, 'src'));
    await writeFile(path.join(canonical, 'src', 'index.ts'), 'export const answer = 42;\n');
    await writeFile(path.join(canonical, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
    await symlink(second, path.join(canonical, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    const listing = await listProjectDirectory(canonical, data, []);
    ok(listing.status === 'directoryEntries');
    deepEqual(listing.entries.map(({ name, kind }) => [name, kind]), [
        ['src', 'dir'],
        ['binary.bin', 'file'],
    ]);
    const textPreview = await readProjectFilePreview(canonical, data, 'src/index.ts');
    ok(textPreview.status === 'fileContent');
    equal(textPreview.binary, false);
    equal(textPreview.truncated, false);
    equal(textPreview.content, 'export const answer = 42;\n');
    const binaryPreview = await readProjectFilePreview(canonical, data, 'binary.bin');
    ok(binaryPreview.status === 'fileContent');
    equal(binaryPreview.binary, true);
    equal(binaryPreview.content, '');
    deepEqual(await listProjectDirectory(canonical, data, ['escape']), { status: 'error', code: 'folderUnavailable' });
    deepEqual(await readProjectFilePreview(canonical, data, '../outside.txt'), { status: 'error', code: 'invalidRequest' });
});

test('desktop Persian strings obey Xratu orthography rules', async () => {
    const stringsFile = await readFile(path.resolve('desktop/shared/strings.ts'), 'utf8');
    const bad = [
        { name: 'ZWNJ', re: /\u200c/ },
        { name: 'me-prefix glued to alef madda', re: /\u0645\u06cc\u0622/ },
        { name: 'Arabic yeh', re: /\u064a/ },
        { name: 'Arabic kaf', re: /\u0643/ },
        { name: 'harakat/tatweel', re: /[\u064b-\u0652\u0670\u0640]/ },
    ];
    for (const rule of bad) {
        equal(rule.re.test(stringsFile), false, `Found forbidden ${rule.name} in desktop/shared/strings.ts`);
    }
});

test('previous transcript rows remain readable without timestamps', () => {
    const old = { id: randomUUID(), role: 'assistant', content: 'Saved reply', status: 'complete' };
    deepEqual(threadMessage.parse(old), old);
    const createdAt = 1_763_753_400_000;
    deepEqual(threadMessage.parse({ ...old, createdAt }), { ...old, createdAt });
    equal(threadMessage.safeParse({ ...old, createdAt: Number.MAX_SAFE_INTEGER }).success, false);
});

test('app-wide connections, project model overrides, network policy and model preferences persist cleanly', async (t) => {
    const { data, folder, second, store } = await fixture(t);
    const [firstProj] = success(await store.handle({ type: 'open', path: folder })).projects;
    const [secondProj] = success(await store.handle({ type: 'open', path: second })).projects;

    const secret = Buffer.from('protected-kaya-key', 'utf8').toString('base64');
    const kayaId = randomUUID();
    const afterKaya = success(await store.saveAppConnection({
        newId: kayaId,
        providerId: 'kayaai',
        label: 'Kaya AI',
        endpoint: 'https://kayaai.ir/api',
        model: 'gpt-5.4',
        auth: 'protected',
        maskedKey: 'kaya••••9999',
        protectedKey: secret,
        setActive: true,
    }));
    equal(afterKaya.activeConnectionId, kayaId);
    equal(afterKaya.connections?.length, 1);
    ok(!JSON.stringify(afterKaya).includes(secret));
    equal(await store.connectionProtectedKey(kayaId, 'https://kayaai.ir/api'), secret);

    // Both projects inherit the app-wide default connection automatically.
    const resolvedFirst = await store.resolveConnectionForProject(firstProj.id);
    const resolvedSecond = await store.resolveConnectionForProject(secondProj.id);
    equal(resolvedFirst?.connectionId, kayaId);
    equal(resolvedSecond?.connectionId, kayaId);
    equal(resolvedSecond?.model, 'gpt-5.4');

    // Add a local Ollama connection without overriding the app default.
    const ollamaId = randomUUID();
    const afterOllama = success(await store.saveAppConnection({
        newId: ollamaId,
        providerId: 'ollama',
        label: 'Ollama',
        endpoint: 'http://localhost:11434/v1',
        model: 'qwen3-coder',
        setActive: false,
    }));
    equal(afterOllama.activeConnectionId, kayaId);
    equal(afterOllama.connections?.length, 2);

    // Override ONLY secondProj to use Ollama; firstProj keeps inheriting Kaya AI.
    success(await store.handle({
        type: 'setProjectModelOverride',
        projectId: secondProj.id,
        override: { connectionId: ollamaId, model: 'qwen3-coder:32b' },
    }));
    equal((await store.resolveConnectionForProject(firstProj.id))?.connectionId, kayaId);
    const overridden = await store.resolveConnectionForProject(secondProj.id);
    equal(overridden?.connectionId, ollamaId);
    equal(overridden?.model, 'qwen3-coder:32b');

    // Reset secondProj override back to app default.
    success(await store.handle({
        type: 'setProjectModelOverride',
        projectId: secondProj.id,
        override: null,
    }));
    equal((await store.resolveConnectionForProject(secondProj.id))?.connectionId, kayaId);

    // Persist network config + offline mode + model favorites + thinking levels.
    const netCfg = { offline: true, proxyMode: 'custom' as const, proxyUrl: 'http://127.0.0.1:7897', noProxy: 'kayaai.ir,.internal' };
    success(await store.handle({ type: 'saveNetworkConfig', config: netCfg }));
    const prefs = {
        favorites: [{ engine: 'xratu' as const, provider: kayaId, model: 'gpt-5.4', label: 'GPT-5.4' }],
        thinkingLevels: { [`${kayaId}::gpt-5.4`]: 'high' as const },
    };
    success(await store.handle({ type: 'setModelPreferences', preferences: prefs }));

    const reopened = success(await new ProjectStore(data, 'en').handle({ type: 'read' }));
    deepEqual(reopened.network, netCfg);
    deepEqual(reopened.modelPrefs, prefs);

    // Deleting the active connection falls back to the remaining connection cleanly.
    const afterDelete = success(await store.handle({ type: 'deleteConnection', connectionId: kayaId }));
    equal(afterDelete.activeConnectionId, ollamaId);
    equal(afterDelete.connections?.length, 1);
    ok(!(await readFile(path.join(data, 'projects.json'), 'utf8')).includes(secret));
});

test('projects project logo assets and git branch safely without persisting transient fields', async (t) => {
    const { root, data, folder, second, store } = await fixture(t);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/></svg>';
    await mkdir(path.join(folder, 'assets'), { recursive: true });
    await writeFile(path.join(folder, 'assets', 'logo.svg'), svg, 'utf8');
    await mkdir(path.join(folder, '.git'), { recursive: true });
    await writeFile(path.join(folder, '.git', 'HEAD'), 'ref: refs/heads/feat/logo-check\n', 'utf8');

    // Escape attempt via symlink outside project root must be ignored.
    const outsideLogo = path.join(root, 'outside.svg');
    await writeFile(outsideLogo, svg, 'utf8');
    await symlink(outsideLogo, path.join(second, 'logo.svg')).catch(() => undefined);

    const openedFirst = success(await store.handle({ type: 'open', path: folder }));
    const firstProj = openedFirst.projects[0];
    ok(firstProj.logoUrl?.startsWith('data:image/svg+xml;base64,'));
    equal(firstProj.gitBranch, 'feat/logo-check');

    const openedSecond = success(await store.handle({ type: 'open', path: second }));
    const secondProj = openedSecond.projects[0];
    equal(secondProj.logoUrl, undefined);

    const rawStored = await readFile(path.join(data, 'projects.json'), 'utf8');
    ok(!rawStored.includes('logoUrl'));
    ok(!rawStored.includes('gitBranch'));
});

test('saveNetworkConfig preserves proxy credentials across trailing-slash differences and selectThreadIfActiveUnselected guards delayed model saves', async (t) => {
    const { folder, second, store } = await fixture(t);

    // 1. Proxy URL trailing-slash normalization preserves stored credentials on unrelated network saves
    const withCreds = {
        offline: false,
        proxyMode: 'custom' as const,
        proxyUrl: 'http://alice:s3cr3t@proxy.example.com:8080',
        noProxy: 'localhost',
    };
    const saved = success(await store.handle({ type: 'saveNetworkConfig', config: withCreds }));
    // Public snapshot redacts credentials (URL.toString() adds a trailing slash)
    equal(saved.network?.proxyUrl, 'http://proxy.example.com:8080/');

    // Unrelated network edit sends the redacted proxy URL WITHOUT trailing slash
    success(await store.handle({
        type: 'saveNetworkConfig',
        config: {
            offline: true,
            proxyMode: 'custom',
            proxyUrl: 'http://proxy.example.com:8080',
            noProxy: 'localhost,.internal',
        },
    }));
    const rawNet = await store.getNetworkConfig();
    ok(rawNet);
    equal(rawNet.proxyUrl, 'http://alice:s3cr3t@proxy.example.com:8080', 'stored proxy credentials must be preserved despite trailing-slash difference');
    equal(rawNet.offline, true);
    equal(rawNet.noProxy, 'localhost,.internal');

    // Explicit new credentials must replace stored credentials
    success(await store.handle({
        type: 'saveNetworkConfig',
        config: {
            offline: false,
            proxyMode: 'custom',
            proxyUrl: 'http://bob:newpass@proxy.example.com:8080',
            noProxy: 'localhost',
        },
    }));
    equal((await store.getNetworkConfig())?.proxyUrl, 'http://bob:newpass@proxy.example.com:8080');

    // 2. selectThreadIfActiveUnselected prevents delayed sessionless model save from yanking navigation
    const snapA = success(await store.handle({ type: 'open', path: folder }));
    const projectA = snapA.projects[0];
    const snapB = success(await store.handle({ type: 'open', path: second }));
    const projectB = snapB.projects[0];
    equal(snapB.projects[0].id, projectB.id);

    // User switched to projectB: delayed sessionless save for projectA must NOT pull projectA back to projects[0]
    const newSessionA = randomUUID();
    const afterDelayed = success(await store.selectThreadIfActiveUnselected(projectA.id, newSessionA));
    equal(afterDelayed.projects[0].id, projectB.id, 'must not yank active project back to projectA');
    equal(afterDelayed.projects.find((p) => p.id === projectA.id)?.sessionId, undefined);

    // While projectB is active and has no sessionId, selectThreadIfActiveUnselected DOES select it
    const firstSessionB = randomUUID();
    const afterSelectB = success(await store.selectThreadIfActiveUnselected(projectB.id, firstSessionB));
    equal(afterSelectB.projects[0].id, projectB.id);
    equal(afterSelectB.projects[0].sessionId, firstSessionB);

    // Once projectB already has a selected sessionId, another delayed sessionless save must NOT overwrite it
    const staleSessionB = randomUUID();
    const afterStaleB = success(await store.selectThreadIfActiveUnselected(projectB.id, staleSessionB));
    equal(afterStaleB.projects[0].sessionId, firstSessionB);
});

test('withFsLockRetry recovers from transient Windows EPERM/EBUSY/EACCES locks and fails fast on non-lock errors', async () => {
    const transientCodes = ['EPERM', 'EBUSY', 'EACCES'] as const;
    let attempts = 0;
    const recovered = await withFsLockRetry(async () => {
        if (attempts < transientCodes.length) {
            const err = Object.assign(new Error(`lock ${transientCodes[attempts]}`), { code: transientCodes[attempts] });
            attempts += 1;
            throw err;
        }
        attempts += 1;
        return 'saved';
    }, { delaysMs: [1, 1, 1] });
    equal(recovered, 'saved');
    equal(attempts, 4);

    let enoentAttempts = 0;
    await rejects(withFsLockRetry(async () => {
        enoentAttempts += 1;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    }, { delaysMs: [1, 1, 1] }), { code: 'ENOENT' });
    equal(enoentAttempts, 1, 'non-lock errors must not be retried');
});

test('project settings target one ID, survive restart, and archive without losing sessions or files', async t => {
    const { data, folder, second, store } = await fixture(t);
    const opened = success(await store.handle({ type: 'open', path: folder })).projects.at(0)!;
    const sessionId = randomUUID();
    await store.handle({ type: 'selectThread', projectId: opened.id, sessionId });
    const active = success(await store.handle({ type: 'open', path: second })).projects.at(0)!;
    const target = { type: 'updateProject' as const, projectId: opened.id };
    for (const patch of [{ name: ' ' }, { path: second }, { icon: { image: 'file:///secret' } }, { defaultMode: 'unsafe' }]) {
        equal(command.safeParse({ ...target, patch }).success, false);
    }
    const patch = {
        name: 'Atlas', icon: { text: 'AT', tone: 'sky' as const }, group: 'Tools',
        pinned: true, defaultMode: 'ask' as const, defaultWorkspace: 'worktree' as const,
    };
    const renamed = success(await store.handle({ ...target, patch }));
    deepEqual(renamed.projects.at(0), active);
    deepEqual(renamed.projects.find(p => p.id === opened.id), { ...opened, ...patch, sessionId });
    const archived = success(await store.handle({ ...target, patch: { archived: true } }));
    deepEqual(archived.projects, [active]);
    const restarted = new ProjectStore(data, 'en');
    const saved = success(await restarted.handle({ type: 'read' }));
    deepEqual(saved.otherProjects, [{ ...opened, ...patch, archived: true, sessionId }]);
    equal(serviceResponse.safeParse({ id: randomUUID(), reply: { status: 'ok', snapshot: saved } }).success, true);
    const restored = success(await restarted.handle({ ...target, patch: { archived: false, icon: null } }));
    equal(restored.projects.find(p => p.id === opened.id)?.sessionId, sessionId);
    equal(restored.projects.find(p => p.id === opened.id)?.icon, undefined);
    await restarted.handle({ ...target, patch: { archived: true } });
    const reopened = success(await restarted.handle({ type: 'open', path: folder }));
    equal(reopened.projects.at(0)?.id, opened.id);
    equal(reopened.otherProjects, undefined);
    equal((await restarted.handle({ ...target, projectId: randomUUID(), patch })).status, 'error');
});

test('onboarding completion survives removing the last project and a failed settings read', async t => {
    const { data, folder, store } = await fixture(t);
    equal(success(await store.handle({ type: 'read' })).onboardingCompleted, false);
    const opened = success(await store.handle({ type: 'open', path: folder }));
    equal(opened.onboardingCompleted, true);
    const file = path.join(data, 'projects.json');
    const saved = await readFile(file, 'utf8');
    await writeFile(file, '{broken');
    equal((await store.handle({ type: 'read' })).status, 'error');
    equal(await readFile(file, 'utf8'), '{broken');
    await writeFile(file, saved);
    const removed = success(await store.handle({ type: 'removeProject', id: opened.projects[0].id }));
    equal(removed.projects.length, 0);
    equal(success(await new ProjectStore(data, 'en').handle({ type: 'read' })).onboardingCompleted, true);
});
