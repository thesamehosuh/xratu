const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { test } = require('node:test');
const electron = require('electron');
const { _electron } = require('playwright-core');
const { startThreadProvider } = require('./thread-provider.cjs');

const packaged = process.env.XRATU_PACKAGED_EXECUTABLE;
const screenshotDirectory = process.env.XRATU_QA_SCREENSHOTS;
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

async function launch(profile, extraEnv = {}, { fresh = false } = {}) {
    if (!fresh) {
        // The existing scenarios use English selectors and local test servers.
        await fs.mkdir(profile, { recursive: true });
        for (const [file, data] of Object.entries({
            'projects.json': { version: 1, locale: 'en', projects: [] },
            'mcp.json': { mcpServers: {} },
        })) {
            await fs.writeFile(path.join(profile, file), JSON.stringify(data), { flag: 'wx' }).catch((error) => {
                if (error.code !== 'EEXIST') throw error;
            });
        }
    }
    const headlessArgs = process.env.XRATU_TEST_HEADLESS === '1'
        ? ['--ozone-platform=headless', '--ozone-override-screen-size=1920,1080', '--disable-gpu']
        : [];
    return _electron.launch({
        executablePath: packaged ? path.resolve(packaged) : electron,
        args: [...(packaged ? [] : ['.']), `--user-data-dir=${profile}`, '--lang=en-US', ...headlessArgs],
        chromiumSandbox: true,
        env: { ...env, XRATU_NO_OPEN_EXTERNAL: '1', ...extraEnv },
        timeout: 25_000,
    });
}

async function setFolderDialog(app, choice, defaultPath) {
    await app.evaluate(({ dialog }, { selection, defaultPath }) => {
        dialog.showOpenDialog = (owner, options) => {
            if (owner.isDestroyed() || !options.properties.includes('openDirectory') ||
                !options.properties.includes('createDirectory') || !options.title || !options.buttonLabel) {
                throw new Error('Expected an owned folder dialog with localized labels');
            }
            if (options.defaultPath !== defaultPath) throw new Error(`Unexpected starting folder: ${options.defaultPath} !== ${defaultPath}`);
            return Promise.resolve(selection);
        };
    }, { selection: choice, defaultPath });
}

async function verifyLayout(page, locale, prefix = '', persianFace = 'Vazirmatn UI') {
    const language = page.locator('html');
    assert.equal(await language.getAttribute('lang'), locale);
    assert.equal(await language.getAttribute('dir'), locale === 'en' ? 'ltr' : 'rtl');
    if (locale === 'fa') {
        const fontFamily = await page.locator('.desktop-app').evaluate((element) => getComputedStyle(element).fontFamily);
        assert.equal(fontFamily.split(',')[0].replaceAll('"', ''), persianFace);
        await page.waitForFunction((name) => [...document.fonts].some(
            (face) => face.family === name && face.status === 'loaded',
        ), persianFace);
    }
    await page.evaluate(() => document.fonts.ready);
    for (const width of [430, 1280]) {
        await page.setViewportSize({ width, height: 740 });
        await page.locator('aside.desktop-sidebar').waitFor({ state: width >= 860 ? 'visible' : 'hidden' });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
            `No horizontal overflow at ${width}px (${locale})`);
        const composer = await page.locator('.desktop-composer').boundingBox();
        assert.ok(composer && composer.y + composer.height <= 740, 'The composer is visible without scrolling');
        const sidebarVisible = await page.locator('aside.desktop-sidebar').isVisible();
        assert.equal(sidebarVisible, width >= 860, `Sidebar persistence matches viewport width ${width}px`);
        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            await page.screenshot({ path: path.join(screenshotDirectory, `${prefix}${locale}-${width}.png`) });
        }
    }
}

async function verifySettingsLayout(page, locale, tag = 'settings') {
    const dialog = page.locator('.desktop-settings-modal');
    for (const width of [430, 1280]) {
        await page.setViewportSize({ width, height: 740 });
        const bounds = await dialog.boundingBox();
        assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
        assert.ok(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth));
        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            await page.screenshot({ path: path.join(screenshotDirectory, `${tag}-${locale}-${width}.png`) });
        }
    }
}

async function servicePid(app) {
    return app.evaluate(({ app }) => app.getAppMetrics().find(
        (metric) => metric.name === 'Xratu Project Service',
    )?.pid);
}

async function chooseDropdownOption(page, trigger, optionName) {
    await trigger.click();
    await page.getByRole('option', { name: optionName, exact: true }).click();
}

async function chooseProvider(dialog, name) {
    const box = dialog.locator('#cred-provider-input');
    await box.click();
    await box.fill(name);
    const menu = dialog.locator('#cred-provider-listbox');
    await menu.getByRole('option', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }).first().click();
    assert.match(await dialog.locator('.cred-form-provider strong').textContent(), new RegExp(name));
    assert.equal(await box.getAttribute('aria-expanded'), 'false');
}

async function openAddProjectModal(page) {
    await page.locator('aside.desktop-sidebar:not(.is-rail-only), .desktop-welcome-empty').first().waitFor();
    const sidebar = page.locator('aside.desktop-sidebar:not(.is-rail-only)');
    if (await sidebar.isVisible().catch(() => false)) {
        await sidebar.getByRole('button', { name: 'Filter & view', exact: true }).click();
        const projectMenu = page.locator('.xratu-sidebar-picker-dialog');
        await projectMenu.getByRole('button', { name: 'Add project', exact: true }).click();
    } else {
        const nextBtn = page.locator('.xratu-onboarding-next-btn');
        if (await nextBtn.isVisible().catch(() => false)) {
            await nextBtn.click();
        }
        await page.locator('.desktop-welcome-cta').waitFor();
        await page.locator('.xratu-onboarding-paths button').nth(1).click();
    }
    const addDialog = page.getByRole('dialog', { name: 'Add project', exact: true });
    await addDialog.waitFor();
    return addDialog;
}

async function openFolderFromSidebar(page) {
    const addDialog = await openAddProjectModal(page);
    await addDialog.getByRole('button', { name: 'Open folder', exact: true }).click();
}

async function openAddConnectionModal(settings) {
    await settings.getByRole('heading', { name: 'Xratu connections' }).waitFor();
    await settings.getByRole('button', { name: 'Add connection', exact: true }).first().click();
    const modal = settings.page().getByRole('dialog', { name: 'Add connection', exact: true });
    await modal.waitFor();
    return modal;
}

async function startNewThreadInProject(page, projectName) {
    const sidebar = page.locator('aside.desktop-sidebar');
    await sidebar.getByRole('button', { name: 'New thread', exact: true }).first().click();
    const menu = page.getByRole('dialog', { name: 'New thread', exact: true });
    await menu.waitFor();
    await menu.getByRole('option', { name: new RegExp(projectName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).click();
}

async function waitForFocused(page, locator) {
    await locator.waitFor();
    const handle = await locator.elementHandle();
    assert.ok(handle, 'Expected focus target element handle');
    try {
        await page.waitForFunction((element) => element === document.activeElement, handle);
    } finally {
        await handle.dispose();
    }
}

async function layoutSize(locator) {
    await locator.waitFor();
    return locator.evaluate((element) => ({ width: element.offsetWidth, height: element.offsetHeight }));
}

async function reachWelcomeWorkspace(page) {
    const welcomeOpen = page.locator('.desktop-welcome-empty button.primary');
    const nextBtn = page.locator('.xratu-onboarding-next-btn');
    await welcomeOpen.or(nextBtn).first().waitFor();
    if (!await welcomeOpen.isVisible().catch(() => false)) {
        await nextBtn.click({ timeout: 5_000 }).catch(() => undefined);
    }
    await welcomeOpen.waitFor();
    await page.waitForFunction(() => document.querySelector('.desktop-welcome-empty button.primary')?.getAttribute('aria-disabled') === 'false');
    return welcomeOpen;
}

test('workbench zoom persists and double Enter steers the queued follow-up', { timeout: 65_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-zoom-steer-'));
    const profile = path.join(root, 'profile');
    const checkout = path.join(root, 'Fixture project');
    await fs.mkdir(checkout);
    const provider = await startThreadProvider();
    let app;
    const zoom = async (keyCode, shift = false) => app.evaluate(({ BrowserWindow }, { keyCode, shift }) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents;
        const modifiers = shift ? ['control', 'shift'] : ['control'];
        contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
        contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    }, { keyCode, shift });
    try {
        app = await launch(profile);
        let page = await app.firstWindow();
        page.setDefaultTimeout(10_000);
        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [checkout] }, await app.evaluate(({ app }) => app.getPath('home')));
        await welcomeOpen.click();
        await page.locator('.desktop-composer textarea').waitFor();
        const connection = await page.evaluate((endpoint) => window.workspace.saveConnection({
            providerId: 'ollama', label: 'Steering fixture', endpoint, model: 'fixture', setActive: true,
        }), provider.url);
        assert.equal(connection.status, 'ok');
        await page.reload();
        const prompt = page.locator('.desktop-composer textarea');
        await prompt.fill('Hold for a correction');
        await prompt.click({ button: 'right' });
        await page.getByRole('menuitem', { name: 'Select all', exact: true }).click();
        assert.equal(await prompt.evaluate(input => input.selectionEnd - input.selectionStart), 'Hold for a correction'.length);
        await prompt.click({ button: 'right' });
        await page.getByRole('menuitem', { name: 'Cut', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.desktop-composer textarea')?.value === '');
        await prompt.click({ button: 'right' });
        await page.getByRole('menuitem', { name: 'Paste', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.desktop-composer textarea')?.value === 'Hold for a correction');
        const initialScale = await page.evaluate(() => devicePixelRatio);
        await zoom('+', true);
        await page.waitForFunction(scale => Math.abs(devicePixelRatio / scale - 1.1) < 0.01, initialScale);
        assert.equal(await prompt.inputValue(), 'Hold for a correction');
        await waitForFocused(page, prompt);
        await zoom('-');
        await page.waitForFunction(scale => Math.abs(devicePixelRatio / scale - 1) < 0.01, initialScale);

        await prompt.press('Enter');
        await page.getByText('Working on the original prompt.', { exact: true }).waitFor();
        await prompt.fill('Queue this follow-up');
        await page.keyboard.down('Enter');
        await page.keyboard.down('Enter'); // OS key repeat must leave the item queued.
        await page.keyboard.up('Enter');
        const queue = page.locator('.desktop-queued-stack');
        await queue.getByText('Queue this follow-up', { exact: true }).waitFor();
        await page.waitForFunction(() => document.querySelector('.desktop-composer textarea')?.value === '');
        assert.equal(provider.calls.length, 1);

        await prompt.fill('Steer this turn');
        await page.keyboard.press('Enter');
        await page.keyboard.press('Enter');
        await page.getByText('Responding to the correction.', { exact: true }).waitFor();
        const order = await page.locator('.desktop-transcript-area .msg').allTextContents();
        const originalIndex = order.findIndex(text => text.includes('Working on the original prompt.'));
        const steerIndex = order.findIndex(text => text.includes('Steer this turn'));
        const continuationIndex = order.findIndex(text => text.includes('Responding to the correction.'));
        assert.ok(originalIndex >= 0 && originalIndex < steerIndex && steerIndex < continuationIndex);
        await page.getByText('Responding to the queued follow-up.', { exact: true }).waitFor();
        const sentPrompts = provider.calls.map(messages => messages.findLast(message =>
            message.role === 'user' && ['Hold for a correction', 'Steer this turn', 'Queue this follow-up'].includes(message.content),
        )?.content);
        assert.deepEqual(sentPrompts, ['Hold for a correction', 'Steer this turn', 'Queue this follow-up']);
        assert.deepEqual(provider.errors, []);

        await page.reload();
        await page.getByText('Responding to the correction.', { exact: true }).waitFor();
        const reloadedOrder = await page.locator('.desktop-transcript-area .msg').allTextContents();
        assert.ok(reloadedOrder.findIndex(text => text.includes('Working on the original prompt.'))
            < reloadedOrder.findIndex(text => text.includes('Steer this turn')));

        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        let settings = page.locator('.desktop-settings-modal');
        await settings.getByRole('button', { name: 'Chat', exact: true }).click();
        const shortcut = settings.getByRole('switch', { name: 'Double-tap Enter to steer', exact: true });
        assert.equal(await shortcut.getAttribute('aria-checked'), 'true');
        await verifySettingsLayout(page, 'en', 'double-enter-settings');
        await shortcut.click();
        await page.waitForFunction(async () => (await window.workspace.read()).snapshot.desktopPrefs?.doubleEnterToSteer === false);
        await settings.locator('[role=switch][aria-checked=false]').and(shortcut).waitFor();
        await page.keyboard.press('Escape');
        await settings.waitFor({ state: 'detached' });
        await prompt.fill('Hold for a correction');
        await prompt.press('Enter');
        const stopComposerBtn = page.locator('.desktop-composer button.send-btn.is-stop');
        await stopComposerBtn.waitFor();
        await prompt.fill('Queue this follow-up');
        await page.keyboard.press('Enter');
        await page.keyboard.press('Enter');
        await queue.getByText('Queue this follow-up', { exact: true }).waitFor();
        assert.equal(await queue.locator('.queued-message').count(), 1);
        await stopComposerBtn.click();
        await queue.waitFor({ state: 'detached' });

        await page.evaluate(() => window.workspace.setLocale('fa'));
        await zoom('=');
        await page.waitForFunction(async () => (await window.workspace.read()).snapshot.uiZoomPercent === 110);
        await app.close();
        app = await launch(profile);
        page = await app.firstWindow();
        await page.waitForFunction(scale => Math.abs(devicePixelRatio / scale - 1.1) < 0.01, initialScale);
        assert.equal(await page.locator('html').getAttribute('dir'), 'rtl');
        await page.locator('.desktop-composer textarea').focus();
        await zoom('0');
        await page.waitForFunction(scale => Math.abs(devicePixelRatio / scale - 1) < 0.01, initialScale);
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'تنظیمات', exact: true }).click();
        settings = page.locator('.desktop-settings-modal');
        await settings.getByRole('button', { name: 'گفتگو', exact: true }).click();
        assert.equal(await settings.getByRole('switch', { name: 'هدایت با دو بار زدن Enter', exact: true }).getAttribute('aria-checked'), 'false');
        await verifySettingsLayout(page, 'fa', 'double-enter-settings');
        await page.setViewportSize({ width: 430, height: 740 });
        for (let i = 0; i < 10; i++) await zoom('+', true);
        await page.waitForFunction(scale => Math.abs(devicePixelRatio / scale - 2) < 0.01, initialScale);
        assert.ok(await settings.evaluate(dialog => [...dialog.querySelectorAll('.xratu-segmented')].every(group => {
            const bounds = group.getBoundingClientRect();
            return [...group.querySelectorAll('button')].every(button => {
                const child = button.getBoundingClientRect();
                return child.left >= bounds.left && child.right <= bounds.right + 1;
            });
        })), 'All segmented controls fit at 200% in a narrow window');
    } finally {
        if (app) await app.close();
        await provider.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('clean profile starts in Persian with Vazirmatn, bundled skills and the curated MCP catalog', { timeout: 65_000 }, async () => {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-persian-start-'));
    let app;
    try {
        app = await launch(profile, {}, { fresh: true });
        const page = await app.firstWindow();
        await page.locator('section.desktop-welcome-empty[aria-label="به خراتو خوش اومدی"]').waitFor();
        await page.locator('.xratu-onboarding-paths').getByRole('button', { name: /شروع رایگان با OpenCode/i }).waitFor();
        assert.equal(await page.locator('html').getAttribute('lang'), 'fa');
        assert.equal(await page.locator('html').getAttribute('dir'), 'rtl');
        await page.evaluate(() => document.fonts.ready);
        assert.match(await page.locator('.desktop-welcome-empty').evaluate((element) => getComputedStyle(element).fontFamily), /^"Vazirmatn UI"/);
        assert.ok(await page.evaluate(() => [...document.fonts].some((face) => face.family === 'Vazirmatn UI' && face.status === 'loaded')));
        assert.ok(await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.some((item) => item.label === 'فایل')));

        const skills = await page.evaluate(() => window.workspace.listSkills());
        assert.deepEqual(skills.skills.filter((skill) => skill.source === 'builtin').map((skill) => skill.name).sort(), [
            'finglish-normalize', 'iran-connectivity-fallback', 'iran-dev-access', 'iranian-marketplaces',
            'jalali-dates', 'local-llm-low-ram', 'native-downloads', 'natural-farsi', 'qa-review', 'xratu-proxy',
        ]);
        const writingSkill = await page.evaluate(() => window.workspace.readSkill('builtin://natural-farsi'));
        assert.match(writingSkill.content, /Natural Farsi writing/);
        const mcp = await page.evaluate(() => window.workspace.listMcpState());
        assert.deepEqual(mcp.servers.map((server) => [server.name, server.disabled ?? false]), [['zarinpal', false]]);

        await page.evaluate(async () => {
            const current = await window.workspace.getNetworkState();
            await window.workspace.saveNetworkConfig({ ...current.state.config, offline: true });
        });
        const catalog = await page.evaluate(() => window.workspace.loadMcpMarketplace());
        const curated = catalog.state.entries.filter((entry) => entry.source === 'curated');
        assert.equal(curated.length, 13);
        for (const name of ['digikala', 'divar', 'torob', 'zarinpal']) {
            assert.ok(curated.some((entry) => entry.serverName === name && entry.install));
        }
        await page.locator('.xratu-onboarding-paths button').nth(1).click();
        const settings = page.getByRole('dialog', { name: 'تنظیمات', exact: true });
        await settings.waitFor();
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: /MCP/ }).click();
        await settings.getByRole('tab', { name: /فروشگاه/ }).click();
        const marketplaceSearch = settings.getByRole('searchbox', { name: /فروشگاه MCP/ });
        await marketplaceSearch.fill('zarinpal');
        const installed = settings.locator('.xratu-market-card').first();
        await installed.getByText('اضافه شده', { exact: true }).waitFor();
        assert.equal(await installed.locator('.xratu-market-add-btn').count(), 0);
        await marketplaceSearch.fill('ترب');
        await settings.getByText('ترب', { exact: true }).waitFor();
        assert.equal(await settings.locator('.xratu-market-card').count(), 1);
        await verifySettingsLayout(page, 'fa', 'persian-first-mcp');

        await page.evaluate(() => window.workspace.setLocale('en'));
        await app.close();
        app = await launch(profile, {}, { fresh: true });
        const reopened = await app.firstWindow();
        await reopened.locator('.xratu-onboarding-paths').getByRole('button', { name: /Start free with OpenCode/i }).waitFor();
        assert.equal(await reopened.locator('html').getAttribute('dir'), 'ltr');
        const englishFontStack = await reopened.locator('.desktop-welcome-empty').evaluate((element) => getComputedStyle(element).fontFamily);
        assert.match(englishFontStack, /^Vazirmatn, system-ui/);
    } finally {
        await app?.close().catch(() => undefined);
        await fs.rm(profile, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('3-pane desktop workbench, inspector files/preview, real appearance themes and persistence', { timeout: 100_000 }, async () => {
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-window-'));
    const target = path.join(fixture, 'پروژه demo');
    const profile = path.join(fixture, 'Profile');
    await fs.mkdir(target);
    await fs.mkdir(path.join(target, '.config', 'rules'), { recursive: true });
    await fs.writeFile(path.join(target, 'README.md'), '# Xratu Demo\nHello from desktop inspector.\n');
    let app;
    try {
        const started = performance.now();
        app = await launch(profile);
        const page = await app.firstWindow();
        await page.emulateMedia({ colorScheme: null });
        page.setDefaultTimeout(12_000);
        await page.locator('.desktop-welcome-empty').waitFor();
        // Step 1 (Connect) contains connection choices only; workspace actions live in Step 2 (Workspace).
        assert.equal(await page.locator('.desktop-welcome-empty button.primary').count(), 0, 'Connect step should not mix in workspace actions');
        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            await page.setViewportSize({ width: 1280, height: 780 });
            await page.waitForTimeout(250);
            await page.screenshot({ path: path.join(screenshotDirectory, 'onboarding-en-1280.png') });
            await page.setViewportSize({ width: 430, height: 800 });
            await page.screenshot({ path: path.join(screenshotDirectory, 'onboarding-en-430.png') });
            await page.setViewportSize({ width: 1280, height: 780 });
            await page.locator('.xratu-onboarding-lang').getByRole('button', { name: 'فارسی', exact: true }).click();
            await page.locator('.xratu-onboarding-paths').getByRole('button', { name: /شروع رایگان با OpenCode/i }).waitFor();
            await page.screenshot({ path: path.join(screenshotDirectory, 'onboarding-fa-1280.png') });
            await page.setViewportSize({ width: 430, height: 800 });
            await page.screenshot({ path: path.join(screenshotDirectory, 'onboarding-fa-430.png') });
            await page.setViewportSize({ width: 1280, height: 780 });
            await page.locator('.xratu-onboarding-lang').getByRole('button', { name: 'English', exact: true }).click();
            await page.locator('.xratu-onboarding-paths').getByRole('button', { name: /Start free with OpenCode/i }).waitFor();
        }
        console.log(`Launch to enabled picker including Playwright connection: ${Math.round(performance.now() - started)} ms`);
        assert.equal(new URL(page.url()).protocol, 'xratu:');
        assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), true);
        assert.equal(await page.locator('aside.desktop-sidebar').isVisible(), false, 'Leading sidebar is hidden during full-screen onboarding');
        assert.ok(await page.evaluate(() => {
            const surface = document.querySelector('.app.workbench');
            const ctx = document.createElement('canvas').getContext('2d');
            ctx.fillStyle = getComputedStyle(surface).backgroundColor;
            ctx.fillRect(0, 0, 1, 1);
            const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
            return Math.max(r, g, b) <= 20 && Math.max(r, g, b) - Math.min(r, g, b) <= 4;
        }), 'The default dark workbench uses a near-black neutral canvas');
        assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
        assert.equal(await page.evaluate(() => typeof window.process), 'undefined');
        assert.equal(await page.evaluate(() => window.open('about:blank')), null);
        assert.deepEqual(await page.evaluate(() => Object.keys(window.workspace).sort()), [
            'answerQuestion', 'answerSecretRequest', 'antigravityAuthCancel', 'antigravityAuthLogout',
            'antigravityAuthStart', 'antigravityAuthStatus', 'antigravityAuthSubmit',
            'backgroundTerminal', 'browseFolders', 'browseSkills', 'browserCommand', 'cancelAntigravityInstall', 'cancelAppUpdate', 'cancelOpenCodeInstall',
            'checkAppUpdates', 'chooseHistory', 'chooseWallpaper', 'clearUsageHistory', 'cloneGitProject', 'commitHistory', 'compactThread',
            'consumeCliResetCredit', 'copyToClipboard', 'createAgentProfile', 'createApiToken',
            'createChildSession', 'createSkill', 'createWorktree', 'decideApproval', 'decideEdit',
            'deleteAgentProfile', 'deleteConnection', 'deleteRoutine', 'deleteSkill', 'deleteThread',
            'detectCliEngines', 'detectLocalProxies', 'detectMcpInstall', 'detectProjectScripts',
            'discoverLocalRuntimes', 'dismissPromptSuggestion', 'downloadAction', 'downloadAppUpdate', 'editAction', 'exportMarkdown', 'forkThread',
            'getAppUpdateState', 'getExternalApiState', 'getInstructions', 'getNetworkState',
            'getUsageState', 'gitBranches', 'gitCheckout', 'gitCommit', 'gitDiff', 'gitStage', 'gitStatus', 'hermesPlugin',
            'initGitProject', 'inspectConnectionModels', 'inspectModels', 'installAntigravityEngine', 'installAppUpdate', 'installOpenCodeEngine', 'installSkill', 'killBackgroundJob',
            'linkPullRequest', 'listAgentProfiles', 'listAttention', 'listBackgroundJobs', 'listChildSessions',
            'listDirectory', 'listDownloads', 'listHistory', 'listHooks', 'listMcpState', 'listPullRequests',
            'listRoutines', 'listSkills', 'listSlashCommands', 'listThreads', 'listWorkspaceFiles', 'listWorktrees',
            'loadMcpMarketplace', 'manageThreadGoal', 'newThread', 'oauthCancelSignIn', 'oauthGetState', 'oauthSignOut', 'oauthStartSignIn',
            'oauthSubmitManualCode', 'onNewThreadRequested', 'onOpenRequested', 'onServiceEvent',
            'onServiceLost', 'onSettingsRequested', 'onWindowStateChanged', 'openExternalUrl', 'openFolder', 'openScratch', 'organizeThread', 'pauseAppUpdate', 'previewSkill',
            'proxyAddSubscription', 'proxyApplyPendingReload', 'proxyCommitExternalImport', 'proxyFindWorkingNode', 'proxyGetStatus',
            'proxyRefreshSubscription', 'proxyRemoveSubscription', 'proxyRestartCore', 'proxyScanExternalClients', 'proxySelectDefaultNode',
            'proxySetDownloadRoute', 'proxySetSubsystemRoute', 'proxySetThreadRoute', 'proxyTestNodes',
            'proxyToggleNode', 'proxyToggleSubscription',
            'read', 'readAgentProfile',
            'readFileContent', 'readHistory', 'readSkill', 'readThread', 'refreshCliQuota', 'refreshPullRequest',
            'removeAntigravityEngine', 'removeModelPricing', 'removeProject', 'removeWallpaper', 'removeWorktree', 'renameThread', 'reportChildSession',
            'restartMcpServer', 'restoreEdit', 'revokeApiToken', 'revokeSessionGrant', 'rewindThread', 'runRoutineNow', 'saveAgentProfile',
            'saveConnection', 'saveDesktopPrefs', 'saveEngineConfig', 'saveExternalApiConfig', 'saveGatewayRate', 'saveGlobalInstructions', 'saveHooks', 'saveMcpServers',
            'saveModel', 'saveModelPricing', 'saveNetworkConfig', 'saveProjectApprovalRules',
            'saveProjectScripts', 'saveProvider', 'saveResilienceConfig', 'saveRoutine', 'saveSkill',
            'searchProjectContent', 'searchThreads', 'selectProject', 'selectThread', 'sendChildSession',
            'setActiveConnection', 'setAppearance', 'setComposerModel', 'setLocale', 'setModelPreferences',
            'setProjectModelOverride', 'setProjectTrust', 'setVisibleThreads', 'startCliReview', 'startDownload', 'startTurn', 'steerTurn',
            'stopChildSession', 'stopTurn', 'terminalCreate', 'terminalKill', 'terminalList', 'terminalResize',
            'terminalWrite', 'testHook', 'testNetworkRoute', 'toggleRoutine', 'toggleSkill',
            'unlinkPullRequest', 'updateLimitRecovery', 'updateLiveSessionOptions', 'updateProject', 'updateQueuedTurn', 'watchPullRequest', 'windowClose', 'windowGetState',
            'windowMinimize', 'windowToggleFullscreen', 'windowToggleMaximize',
        ]);

        // First-launch onboarding exposes the guided Free OpenCode Models preset (strictly one step at a time)
        const freePresetBtn = page.getByRole('button', { name: /Start free with OpenCode/i });
        await freePresetBtn.waitFor();
        await freePresetBtn.click();
        await page.locator('.xratu-free-stage h1').waitFor();
        const stageTitle = (await page.locator('.xratu-free-stage h1').textContent() || '').trim();
        assert.ok(/Install OpenCode|Add a proxy|Pick a model/i.test(stageTitle), `Unexpected OpenCode step heading: ${stageTitle}`);
        // Verify only one step stage is shown at a time
        assert.equal(await page.locator('.xratu-free-stage').count(), 1, 'OpenCode wizard must show one step at a time');
        await page.locator('.desktop-welcome-empty').getByRole('button', { name: 'Back', exact: true }).click();
        const welcomeOpen = await reachWelcomeWorkspace(page);

        const home = await app.evaluate(({ app }) => app.getPath('home'));
        await setFolderDialog(app, { canceled: false, filePaths: [target] }, home);
        await welcomeOpen.focus();
        await page.keyboard.press('Enter');
        const title = page.locator(`.desktop-header-wrap[data-active-project="${path.basename(target)}"]`);
        await title.waitFor();
        assert.equal(await page.locator('aside.desktop-sidebar').isVisible(), true, 'Leading sidebar is open by default on wide desktop');
        assert.equal(await page.locator('.desktop-header-path').count(), 0);
        assert.equal(await page.locator('.desktop-header-context').count(), 0);

        // Trailing T3 Code-style Right Surface Panel: Open a surface picker -> Files -> closable File tab + filter
        await page.getByRole('button', { name: 'Show right panel', exact: true }).click();
        const panel = page.locator('aside.desktop-surface-panel');
        await panel.waitFor();
        await panel.getByRole('button', { name: /Files/ }).click();
        await panel.getByRole('button', { name: /README\.md/ }).click();
        await panel.getByRole('tab', { name: 'README.md', exact: true }).waitFor();
        await panel.getByText('Hello from desktop inspector.', { exact: false }).waitFor();
        await panel.getByRole('tab', { name: 'Files', exact: true }).click();
        await panel.getByRole('searchbox', { name: 'Filter files and folders' }).fill('.c');
        await panel.getByRole('button', { name: '.config', exact: true }).click();
        await panel.getByRole('button', { name: 'rules', exact: true }).waitFor();
        await panel.locator('.inspector-back-btn').waitFor();
        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            await page.setViewportSize({ width: 1280, height: 780 });
            await page.screenshot({ path: path.join(screenshotDirectory, 'workbench-inspector-en-1280.png') });
        }
        await panel.locator('.inspector-back-btn').click();
        await panel.locator('.inspector-file-row', { hasText: 'README.md' }).waitFor();
        await panel.getByRole('button', { name: 'Hide right panel', exact: true }).click();
        await panel.waitFor({ state: 'detached' });

        const state = JSON.parse(await fs.readFile(path.join(profile, 'projects.json'), 'utf8'));
        assert.equal(state.projects.length, 1);
        const initialPid = await servicePid(app);
        assert.ok(initialPid, 'The project service is a separate Electron utility process');

        const canonicalTarget = await fs.realpath(target);
        await setFolderDialog(app, { canceled: true, filePaths: [] }, canonicalTarget);
        await openFolderFromSidebar(page);
        await page.waitForFunction(() => !document.querySelector('aside.desktop-sidebar button[aria-label="New thread"]')?.disabled);
        await page.getByRole('alert').waitFor({ state: 'detached' });
        assert.equal(await title.isVisible(), true);

        await setFolderDialog(app, { canceled: false, filePaths: [path.join(fixture, 'missing')] }, canonicalTarget);
        await openFolderFromSidebar(page);
        await page.locator('.desktop-toast[role="alert"]').getByText(/Couldn’t open that folder/).waitFor();
        assert.equal(await title.isVisible(), true);

        // Reload while open dialog is in flight does not apply stale selection
        await app.evaluate(({ dialog }) => {
            dialog.showOpenDialog = () => new Promise((resolve) => {
                globalThis.finishTestDialog = resolve;
            });
        });
        await openFolderFromSidebar(page);
        await page.waitForFunction(() => Boolean(document.querySelector('aside.desktop-sidebar button[aria-label="New thread"]')?.disabled));
        const second = path.join(fixture, 'Another folder');
        await fs.mkdir(second);
        await page.reload();
        await title.waitFor();
        await app.evaluate((_electron, selectedPath) => {
            globalThis.finishTestDialog({ canceled: false, filePaths: [selectedPath] });
            delete globalThis.finishTestDialog;
        }, second);
        const read = await page.evaluate(() => window.workspace.read());
        assert.equal(read.snapshot.projects.length, 1);
        assert.equal(read.snapshot.projects[0].name, path.basename(target));
        assert.equal(await servicePid(app), initialPid);

        // Multi-project switching in persistent sidebar preserves unsent drafts
        const draft = page.getByRole('textbox', { name: 'Type your message' });
        await draft.fill('unfinished project prompt');
        await setFolderDialog(app, { canceled: false, filePaths: [second] }, canonicalTarget);
        await openFolderFromSidebar(page);
        await page.locator(`.desktop-header-wrap[data-active-project="${path.basename(second)}"]`).waitFor();
        assert.equal(await draft.inputValue(), '');
        await page.locator('aside.desktop-sidebar .xratu-thread-card.is-draft .desktop-project-trigger', { hasText: path.basename(target) }).click();
        await title.waitFor();
        assert.equal(await draft.inputValue(), 'unfinished project prompt');
        assert.equal(await page.getByRole('region', { name: 'Project conversation' }).count(), 1);
        await verifyLayout(page, 'en', 'workbench-');

        // Service crash recovery
        await app.evaluate((_electron, pid) => process.kill(pid), initialPid);
        await page.locator('.desktop-toast[role="alert"]').getByText(/service disconnected/).waitFor();
        await page.locator('.desktop-toast').getByRole('button', { name: 'Try again' }).click();
        await page.locator('.desktop-toast[role="alert"]').waitFor({ state: 'detached' });
        const currentPid = await servicePid(app);
        assert.ok(currentPid && currentPid !== initialPid);

        // Centered Settings modal: search, real Light/Dark theme switching, Font picker, Accent, Language
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
        await settings.waitFor();
        await settings.getByRole('searchbox').fill('Appearance');
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Appearance', exact: true }).click();

        // Switch accent + font to Monospace in dark mode, verify persistence
        await settings.getByRole('radio', { name: 'Blue', exact: true }).click();
        await chooseDropdownOption(page, settings.locator('#appearance-font'), 'Monospace');
        await page.waitForFunction(() => document.querySelector('.desktop-app')?.getAttribute('data-color-scheme') === 'dark');
        await page.waitForFunction(async () => {
            const appState = (await window.workspace.read()).snapshot?.appearance;
            return appState?.accent === 'blue' && appState?.font === 'editor' && appState?.scheme === 'dark';
        });
        await verifySettingsLayout(page, 'en', 'appearance-dark');

        // Search and switch to Persian inside the centered Settings modal
        await settings.getByRole('searchbox').fill('language');
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'General', exact: true }).click();
        await chooseDropdownOption(page, settings.locator('#settings-language'), 'فارسی');
        const faSettingsDialog = page.getByRole('dialog', { name: 'تنظیمات', exact: true });
        await faSettingsDialog.getByRole('heading', { name: 'عمومی' }).waitFor();
        await page.keyboard.press('Escape');
        await faSettingsDialog.waitFor({ state: 'detached' });
        await verifyLayout(page, 'fa', 'workbench-', 'Vazirmatn');

        // Open Settings in Persian and verify Appearance Light/Dark + Blue persisted
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'تنظیمات', exact: true }).click();
        const faSettings = page.getByRole('dialog', { name: 'تنظیمات', exact: true });
        await faSettings.locator('.desktop-settings-nav').getByRole('button', { name: 'ظاهر', exact: true }).click();
        await faSettings.getByRole('radio', { name: 'آبی', exact: true, checked: true }).waitFor();
        await verifySettingsLayout(page, 'fa', 'appearance-dark');
        await page.keyboard.press('Escape');
        await faSettings.waitFor({ state: 'detached' });
        assert.ok(await app.evaluate(({ Menu }) =>
            Menu.getApplicationMenu().items.some((item) => item.label === 'فایل' &&
                item.submenu.items.some((action) => action.label === 'باز کردن پوشه'))));

        await app.close();
        app = undefined;
        assert.throws(() => process.kill(currentPid, 0), { code: 'ESRCH' });

        // Restart persistence & missing folder recovery
        app = await launch(profile);
        const reopened = await app.firstWindow();
        await reopened.locator(`.desktop-header-wrap[data-active-project="${path.basename(target)}"]`).waitFor();
        const savedAfterRestart = (await reopened.evaluate(() => window.workspace.read())).snapshot.appearance;
        assert.equal(savedAfterRestart.accent, 'blue');
        assert.equal(savedAfterRestart.font, 'editor');
        assert.equal(savedAfterRestart.scheme, 'dark');
        for (let attempt = 0; attempt < 15; attempt += 1) {
            try {
                await fs.rename(target, path.join(fixture, 'Moved'));
                break;
            } catch (err) {
                if ((err.code !== 'EBUSY' && err.code !== 'EPERM') || attempt === 14) throw err;
                await new Promise((resolve) => setTimeout(resolve, 250));
            }
        }
        await reopened.reload();
        await reopened.getByRole('button', { name: 'انتخاب یه پوشه دیگه' }).waitFor();
        assert.equal(await reopened.locator('.desktop-header-path').count(), 0);
    } finally {
        if (app) await app.close();
        await fs.rm(fixture, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('maintenance omits removed history and metadata controls; history service preserves imports without replay', { timeout: 65_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-import-'));
    const profile = path.join(root, 'Profile');
    const source = path.join(root, 'Extension storage');
    const project = path.join(root, 'Project');
    const session = path.join(source, 'sessions', 'b6195859-ad31-46a5-97c4-18358b9457b1');
    const current = path.join(session, 'snapshot.json');
    const legacy = path.join(source, 'local-sessions.json');
    let app;
    try {
        await fs.mkdir(project);
        await fs.mkdir(session, { recursive: true });
        const workspace = await fs.realpath(project);
        const key = createHash('sha256').update(workspace).digest('hex');
        const legacyData = JSON.stringify({
            [key]: { uiHistory: [
                { role: 'user', content: 'Legacy prompt' },
                { role: 'assistant', content: '{"persian_explanation":"Legacy answer."}' },
            ] },
            foreign: { uiHistory: [{ role: 'user', content: 'Foreign prompt' }] },
        });
        const currentData = JSON.stringify({
            workspace,
            title: 'Current conversation',
            connectionId: 'private-connection',
            localHistory: [{ role: 'system', content: 'Private provider ledger' }],
            uiHistory: [
                { role: 'user', content: 'Current prompt' },
                { role: 'user', content: 'Hidden system prompt', hidden: true },
                { role: 'assistant', content: '', events: [
                    { type: 'tool_call', content: 'Never replay this' },
                    { type: 'result', persian_explanation: 'Current **answer**.' },
                ] },
            ],
            pendingTurn: { prompt: 'Interrupted prompt', text: 'Interrupted text.' },
        });
        await fs.writeFile(legacy, legacyData);
        await fs.writeFile(current, currentData);
        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(12_000);
        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [project] }, await app.evaluate(({ app }) => app.getPath('home')));
        await welcomeOpen.click();
        await page.locator('.desktop-header-wrap[data-active-project="Project"]').waitFor();
        const prompt = page.getByRole('textbox', { name: 'Type your message' });
        await prompt.fill('Keep my draft');

        const openDataSettings = async () => {
            await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
            const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
            await dialog.locator('.desktop-settings-nav').getByRole('button', { name: 'Maintenance & about', exact: true }).click();
            return dialog;
        };

        const panel = await openDataSettings();
        await panel.getByText('Xratu 0.1.6', { exact: true }).waitFor();
        await panel.getByRole('button', { name: 'Check for updates', exact: true }).click();
        assert.equal(await page.getByRole('dialog', { name: 'App updates', exact: true }).count(), 0);
        assert.equal(await panel.getByRole('button', { name: 'Import extension history' }).count(), 0);
        assert.equal(await panel.getByText('Runtime', { exact: true }).count(), 0);
        assert.equal(await panel.getByText('License', { exact: true }).count(), 0);
        await page.keyboard.press('Escape');
        await panel.waitFor({ state: 'hidden' });
        await page.locator('aside.desktop-sidebar .xratu-update-rail-btn').waitFor();

        await app.evaluate(({ dialog }, chosen) => {
            dialog.showOpenDialog = async (owner, options) => {
                if (owner.isDestroyed() || options.title !== 'Choose an Xratu extension storage folder' ||
                    options.properties.join() !== 'openDirectory') throw Error('Unexpected import picker');
                return { canceled: false, filePaths: [chosen] };
            };
        }, source);
        const archive = await page.evaluate(async () => {
            const result = await window.workspace.read();
            const id = result.snapshot.projects[0].id;
            return { id, list: await window.workspace.listHistory(id) };
        });
        assert.deepEqual(archive.list, { status: 'historyList', items: [] });
        assert.deepEqual(await page.evaluate(() => window.workspace.listHistory(crypto.randomUUID())),
            { status: 'error', code: 'invalidRequest' });
        const preview = await page.evaluate(id => window.workspace.chooseHistory(id), archive.id);
        assert.equal(preview.status, 'historyPreview');
        assert.deepEqual([preview.counts.ready, preview.counts.duplicates, preview.counts.skipped], [2, 0, 1]);
        const saved = await page.evaluate(({ id, token }) => window.workspace.commitHistory(id, token),
            { id: archive.id, token: preview.token });
        assert.equal(saved.status, 'historySaved');
        assert.equal(await fs.readFile(legacy, 'utf8'), legacyData);
        assert.equal(await fs.readFile(current, 'utf8'), currentData);
        const bytes = await fs.readFile(path.join(profile, 'projects', archive.id, 'extension-history.json'), 'utf8');
        assert.doesNotMatch(bytes, /Private provider ledger|private-connection|Never replay this|Hidden system prompt/);
        const imported = await page.evaluate(id => window.workspace.listHistory(id), archive.id);
        assert.equal(imported.items.length, 2);
        const legacyItem = imported.items.find(item => item.title === 'Legacy prompt');
        const legacyThread = await page.evaluate(({ id, itemId }) => window.workspace.readHistory(id, itemId),
            { id: archive.id, itemId: legacyItem.id });
        assert.ok(legacyThread.thread.messages.some(message => message.text.includes('Legacy answer.')));
        const duplicate = await page.evaluate(id => window.workspace.chooseHistory(id), archive.id);
        assert.deepEqual([duplicate.counts.ready, duplicate.counts.duplicates, duplicate.counts.skipped], [0, 2, 1]);
        await page.keyboard.press('Escape');
        assert.equal(await prompt.inputValue(), 'Keep my draft');
        await page.reload();
        const reopenedPanel = await openDataSettings();
        await reopenedPanel.getByText('Xratu 0.1.6', { exact: true }).waitFor();
        const currentItem = imported.items.find(item => item.title === 'Current conversation');
        const currentThread = await page.evaluate(({ id, itemId }) => window.workspace.readHistory(id, itemId),
            { id: archive.id, itemId: currentItem.id });
        assert.ok(currentThread.thread.messages.some(message => message.text.includes('Current **answer**.')));
        assert.ok(currentThread.thread.messages.some(message => message.text.includes('Interrupted text.')));
        await page.keyboard.press('Escape');
        const thread = await page.evaluate(async id => window.workspace.readThread(id), archive.id);
        assert.equal(thread.thread.sessionId, null);
    } finally {
        if (app) await app.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('provider connection keeps the draft through key rejection and service restart', { timeout: 65_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-provider-'));
    const profile = path.join(root, 'Profile');
    const project = path.join(root, 'Provider project');
    const provider = await startThreadProvider();
    const firstKey = 'fixture-desktop-initial';
    const replacement = 'fixture-desktop-replacement';
    provider.requiredKey = firstKey;
    let app;
    try {
        await fs.mkdir(project);
        app = await launch(profile);
        await app.evaluate(({ safeStorage }) => {
            safeStorage.isEncryptionAvailable = () => false;
            safeStorage.isAsyncEncryptionAvailable = async () => false;
        });
        const page = await app.firstWindow();
        page.setDefaultTimeout(12_000);
        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [project] }, await app.evaluate(({ app }) => app.getPath('home')));
        await welcomeOpen.click();
        const thread = page.getByRole('region', { name: 'Project conversation' });
        const prompt = thread.getByRole('textbox', { name: 'Type your message' });
        const send = thread.getByRole('button', { name: 'Send message', exact: true });
        await prompt.fill('Authenticated prompt');
        await send.click();
        const panel = page.getByRole('dialog', { name: 'Settings', exact: true });
        const modal = await openAddConnectionModal(panel);
        const providerSearch = modal.locator('#cred-provider-input');
        await providerSearch.click();
        await providerSearch.fill('lm studio');
        await modal.locator('#cred-provider-listbox').getByRole('option', { name: /LM Studio/ }).waitFor();
        assert.equal(await modal.locator('#cred-provider-listbox').getByRole('option', { name: /^Ollama/ }).count(), 0);
        await providerSearch.press('Escape');
        await modal.locator('#cred-provider-listbox').waitFor({ state: 'detached' });
        await chooseProvider(modal, 'LM Studio');
        assert.equal(await modal.locator('#settings-model-endpoint').inputValue(), 'http://localhost:1234/v1');

        const key = modal.locator('#settings-model-key');
        const save = modal.getByRole('button', { name: 'Save connection', exact: true });
        const find = modal.getByRole('button', { name: 'Find models', exact: true });
        await chooseProvider(modal, 'OpenRouter');
        await key.fill('fixture-unsaved');
        await chooseProvider(modal, 'OpenAI');
        assert.equal(await modal.locator('#settings-model-endpoint').inputValue(), 'https://api.openai.com/v1');
        assert.equal(await key.inputValue(), '');
        await modal.locator('#settings-model-endpoint').fill(provider.url);
        await key.fill('fixture-invalid');
        await find.click();
        await modal.getByRole('alert').getByText(/API key was rejected|provider rejected the key/i).waitFor();
        await key.fill(firstKey);
        await find.click();
        await modal.getByRole('status').getByText(/Model server is reachable/).waitFor();
        await modal.getByRole('button', { name: 'Advanced', exact: true }).click();
        await chooseDropdownOption(page, modal.locator('#settings-key-storage'), 'System key store');
        await save.click();
        await modal.getByRole('alert').getByText(/system key store is unavailable/i).waitFor();
        assert.equal(await key.inputValue(), firstKey);
        await chooseDropdownOption(page, modal.locator('#settings-key-storage'), 'This app session');
        await save.click();
        await panel.waitFor({ state: 'detached' });
        await page.waitForFunction(() => document.activeElement === document.querySelector('.desktop-composer textarea'));
        assert.equal(await prompt.inputValue(), 'Authenticated prompt');
        const read = await page.evaluate(() => window.workspace.read());
        assert.equal(read.snapshot.connections.length, 1);
        assert.equal(read.snapshot.connections[0].endpoint, provider.url);
        assert.equal(read.snapshot.connections[0].model, 'fixture');
        assert.equal(read.snapshot.connections[0].auth, 'session');
        assert.ok(!JSON.stringify(read).includes(firstKey));
        assert.ok(!(await fs.readFile(path.join(profile, 'projects.json'), 'utf8')).includes(firstKey));

        provider.requiredKey = replacement;
        await send.click();
        await thread.getByText(/API key was rejected|provider rejected the key/i).waitFor();
        await thread.getByRole('button', { name: 'Change model' }).click();
        await panel.waitFor();
        await panel.locator('.desktop-connection-row').first().locator('.desktop-connection-main').click();
        const editModal = page.getByRole('dialog', { name: 'Edit connection', exact: true });
        await editModal.waitFor();
        assert.equal(await editModal.locator('#settings-model-key').inputValue(), '');
        await editModal.locator('#settings-model-key').fill(replacement);
        await editModal.getByRole('button', { name: 'Save connection', exact: true }).click();
        await panel.waitFor({ state: 'detached' });
        await prompt.fill('Authenticated prompt');
        await send.click();
        await thread.getByText('Authenticated reply.', { exact: true }).waitFor();
        await thread.getByRole('button', { name: 'Stop response' }).waitFor({ state: 'detached' });
        assert.equal(provider.calls.length, 1);

        const pid = await servicePid(app);
        await app.evaluate((_electron, service) => process.kill(service), pid);
        await page.locator('.desktop-toast[role="alert"]').getByText(/service disconnected/).waitFor();
        await page.reload();
        await thread.getByText('Authenticated reply.', { exact: true }).waitFor();
        await prompt.fill('A draft after service restart');
        await send.click();
        await thread.getByRole('alert').getByText(/API key is unavailable/i).waitFor();
        assert.equal(await prompt.inputValue(), 'A draft after service restart');
        await thread.getByRole('button', { name: 'Provider connection', exact: true }).click();
        await panel.waitFor();
        await panel.locator('.desktop-connection-row').first().locator('.desktop-connection-main').click();
        await editModal.waitFor();
        assert.equal(await editModal.locator('#settings-model-key').inputValue(), '');
        assert.deepEqual(provider.errors, []);
    } finally {
        if (app) await app.close();
        await provider.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('push-streamed conversation reads files, reconnects, stops and restores interrupted prompts', { timeout: 90_000 }, async () => {
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-thread-'));
    const target = path.join(fixture, 'Project');
    const profile = path.join(fixture, 'Profile');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'sample.txt'), 'Saved in the project.');
    const provider = await startThreadProvider();
    let app;
    try {
        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(10_000);
        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [target] }, await app.evaluate(({ app }) => app.getPath('home')));
        await welcomeOpen.click();

        const thread = page.getByRole('region', { name: 'Project conversation' });
        const prompt = thread.getByRole('textbox', { name: 'Type your message' });
        const send = thread.getByRole('button', { name: 'Send message', exact: true });
        await prompt.fill('Inspect sample.txt');
        await send.click();
        const setup = page.getByRole('dialog', { name: 'Settings', exact: true });
        const setupModal = await openAddConnectionModal(setup);
        await chooseProvider(setupModal, 'Ollama');
        const endpoint = setupModal.locator('#settings-model-endpoint');
        await endpoint.fill('http://example.invalid/v1');
        await setupModal.locator('#settings-model-key').fill('dummy-key');
        await setupModal.getByRole('button', { name: 'Find models', exact: true }).click();
        await setupModal.getByRole('alert').getByText(/HTTPS/i).waitFor();
        await setupModal.locator('#settings-model-key').fill('');
        await endpoint.fill(provider.url);
        await setupModal.getByRole('button', { name: 'Find models', exact: true }).click();
        await setupModal.getByRole('status').getByText(/Model server is reachable/).waitFor();
        await setupModal.getByRole('button', { name: 'Save connection', exact: true }).click();
        await setup.waitFor({ state: 'detached' });
        assert.equal(await prompt.inputValue(), 'Inspect sample.txt');
        await page.waitForFunction(() => document.activeElement === document.querySelector('.desktop-composer textarea'));
        assert.equal(provider.calls.length, 0);

        const pickModel = thread.getByRole('button', { name: 'Pick model', exact: true });
        await pickModel.click();
        const catalog = thread.getByRole('listbox');
        assert.equal(await thread.locator('.model-search input').evaluate(el => getComputedStyle(el).outlineStyle), 'none');
        await thread.locator('.model-picker-rail').getByRole('button', { name: 'Ollama' }).click();
        await catalog.getByRole('option', { name: /fixture/i, selected: true }).waitFor();
        await catalog.getByRole('option', { name: /other[- ]fixture/i }).click();
        await catalog.getByRole('option', { name: /other[- ]fixture/i, selected: true }).waitFor();
        await catalog.getByRole('option', { name: /^fixture\b/i }).click();
        await catalog.getByRole('option', { name: /^fixture\b/i, selected: true }).waitFor();
        assert.equal(await thread.getByRole('button', { name: 'Xratu connections', exact: true }).count(), 0);
        await page.keyboard.press('Escape');
        await catalog.waitFor({ state: 'detached' });
        assert.equal(await prompt.inputValue(), 'Inspect sample.txt');

        // Hold the fixture before the tool call to compare the same live status across phases.
        const readTool = new Promise(resolve => { provider.deferReadTool = resolve; });
        await send.click();
        const working = thread.locator('.working-row');
        await working.waitFor();
        const elapsed = page.locator('.xratu-thread-working .xratu-thread-elapsed');
        await elapsed.waitFor();
        const initialElapsed = await elapsed.textContent();
        await page.waitForFunction(initial => {
            const value = document.querySelector('.xratu-thread-elapsed')?.textContent;
            return Boolean(value && value !== initial);
        }, initialElapsed);
        assert.ok(await elapsed.evaluate(element => {
            const accent = getComputedStyle(element).getPropertyValue('--surface-accent').trim();
            const swatch = document.createElement('span');
            swatch.style.color = accent;
            element.append(swatch);
            const matches = getComputedStyle(element).color === getComputedStyle(swatch).color;
            swatch.remove();
            return matches;
        }));
        const initialStatus = await working.elementHandle();
        await page.evaluate(() => {
            const animate = Element.prototype.animate;
            window.proseReveals = [];
            Element.prototype.animate = function (...args) {
                if (this.matches('.msg.assistant .msg-content > p')) window.proseReveals.push(this.textContent);
                return animate.apply(this, args);
            };
        });
        (await readTool)();
        await thread.getByText('Read the file.', { exact: true }).waitFor();
        assert.equal(await working.evaluate((element, initial) => element === initial, initialStatus), true);
        await initialStatus.dispose();
        assert.deepEqual(await page.evaluate(() => window.proseReveals), ['Read the file.']);
        await thread.getByText('Read the file.', { exact: true })
            .evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
        provider.continueRead('The file was readable.');
        await thread.getByText('The file was readable.', { exact: true }).waitFor();
        assert.deepEqual(await page.evaluate(() => window.proseReveals), ['Read the file.', 'The file was readable.']);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        provider.continueRead('The result is ready.');
        await thread.getByText('The result is ready.', { exact: true }).waitFor();
        assert.deepEqual(await page.evaluate(() => window.proseReveals), ['Read the file.', 'The file was readable.']);
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await page.evaluate(() => {
            document.querySelector('.desktop-app')?.setAttribute('data-motion', 'reduced');
        });
        const reducedMotionCheck = await page.evaluate(() => {
            const probe = document.createElement('span');
            probe.className = 'stream-tok';
            probe.style.animationDelay = '240ms';
            const appEl = document.querySelector('.desktop-app');
            appEl?.appendChild(probe);
            const style = getComputedStyle(probe);
            const result = { anim: style.animationName, delay: style.animationDelay, opacity: style.opacity };
            probe.remove();
            appEl?.removeAttribute('data-motion');
            return result;
        });
        assert.equal(reducedMotionCheck.anim, 'none');
        assert.equal(reducedMotionCheck.delay, '0s');
        assert.equal(reducedMotionCheck.opacity, '1');
        await prompt.focus();
        await thread.getByRole('button', { name: 'Stop response', exact: true }).waitFor();
        const session = await page.evaluate(async () => {
            const workspace = await window.workspace.read();
            return (await window.workspace.readThread(workspace.snapshot.projects[0].id)).thread;
        });
        const duplicate = await page.evaluate((input) => window.workspace.startTurn(input), {
            projectId: session.projectId, sessionId: session.sessionId, runId: session.run.id,
            endpoint: provider.url, model: 'fixture', prompt: 'Inspect sample.txt',
        });
        assert.equal(duplicate.thread.run.id, session.run.id);
        assert.equal(duplicate.thread.messages.length, 1);
        assert.deepEqual(await page.evaluate(({ projectId, sessionId }) => window.workspace.stopTurn({
            projectId, sessionId, runId: crypto.randomUUID(),
        }), session), { status: 'error', code: 'invalidRequest' });
        const pid = await servicePid(app);
        await page.reload();
        await thread.getByText('Read the file.', { exact: true }).waitFor();
        assert.equal(await servicePid(app), pid);
        if (screenshotDirectory) {
            for (const locale of ['en', 'fa']) {
                await page.evaluate(locale => window.workspace.setLocale(locale), locale);
                await page.reload();
                await page.locator('.working-row').waitFor();
                await verifyLayout(page, locale, 'live-chat-');
            }
            await page.evaluate(() => window.workspace.setLocale('en'));
            await page.reload();
            await working.waitFor();
        }
        const liveBubble = await thread.locator('.msg.assistant').last().elementHandle();
        await page.evaluate(() => {
            const animate = Element.prototype.animate;
            window.completedProseReplays = [];
            Element.prototype.animate = function (...args) {
                if (this.matches('.msg.assistant .msg-content > p')) window.completedProseReplays.push(this.textContent);
                return animate.apply(this, args);
            };
        });
        provider.finishRead();
        const log = thread.getByRole('log');
        await log.getByText('Saved in the project.', { exact: true }).waitFor();
        await working.waitFor({ state: 'detached' });
        assert.equal(await liveBubble.evaluate(element => element.isConnected), true, 'Completing a turn preserves its assistant bubble');
        assert.deepEqual(await page.evaluate(() => window.completedProseReplays), [], 'Completion does not replay the streamed paragraphs');
        await liveBubble.dispose();
        if (await log.locator('.completed-steps summary').count() > 0) {
            await log.locator('.completed-steps summary').click();
        }
        await log.getByText('sample.txt', { exact: false }).first().waitFor();
        assert.equal(await log.getByText('Inspect sample.txt', { exact: true }).count(), 1);
        assert.equal(provider.calls.length, 2);

        // Verify Right Surface Panel opens sample.txt in a dedicated closable File tab
        await page.getByRole('button', { name: 'Show right panel', exact: true }).click();
        const surfacePanel = page.locator('aside.desktop-surface-panel');
        await surfacePanel.waitFor();
        await surfacePanel.getByRole('button', { name: /Files/ }).click();
        await surfacePanel.getByRole('button', { name: /sample\.txt/ }).click();
        await surfacePanel.getByRole('tab', { name: 'sample.txt', exact: true }).waitFor();
        await surfacePanel.getByText('Saved in the project.', { exact: false }).waitFor();
        // A drag updates layout at frame cadence and commits React/persistence
        // once at release, without rebuilding ResizeObservers per pointer move.
        await page.evaluate(() => {
            const target = document.querySelector('aside.desktop-surface-panel').parentElement;
            const observe = ResizeObserver.prototype.observe;
            window.paneObserverRegistrations = 0;
            ResizeObserver.prototype.observe = function (element, ...args) {
                if (element === target) window.paneObserverRegistrations++;
                return observe.call(this, element, ...args);
            };
        });
        const resizeHandle = await surfacePanel.locator('.review-resize').boundingBox();
        const beforeResize = await surfacePanel.boundingBox();
        const surfaceBox = await surfacePanel.evaluate((el) => ({
            width: el.parentElement?.clientWidth ?? 1280,
        }));
        const maxPanelWidth = Math.max(300, surfaceBox.width - 340);
        // On 1024px Windows/macOS CI displays the panel opens near max width, so
        // drag inward (+100) when widening by 100px would hit the max clamp.
        const dragDelta = maxPanelWidth - beforeResize.width >= 105 ? -100 : 100;
        const availableTravel = dragDelta < 0
            ? maxPanelWidth - beforeResize.width
            : beforeResize.width - 300;
        const expectedMove = Math.min(90, Math.max(40, Math.floor(availableTravel) - 10));
        await page.mouse.move(resizeHandle.x + resizeHandle.width / 2, resizeHandle.y + 160);
        await page.mouse.down();
        await page.mouse.move(resizeHandle.x + dragDelta, resizeHandle.y + 160, { steps: 24 });
        await page.mouse.up();
        const afterResize = await surfacePanel.boundingBox();
        const actualMove = dragDelta < 0
            ? afterResize.width - beforeResize.width
            : beforeResize.width - afterResize.width;
        assert.ok(
            actualMove >= expectedMove,
            `Expected panel width to move by >=${expectedMove}px (before=${beforeResize.width}, after=${afterResize.width}, delta=${dragDelta})`,
        );
        assert.ok(await page.evaluate(() => window.paneObserverRegistrations <= 2), 'Pane observers stay mounted throughout the drag');
        const savedWidth = await page.evaluate(() => Number(localStorage.getItem('xratu-desktop:surface-panel-width')));
        assert.ok(Math.abs(savedWidth - afterResize.width) <= 1, 'The release width is persisted exactly');
        await surfacePanel.getByRole('button', { name: 'Hide right panel', exact: true }).click();
        await surfacePanel.waitFor({ state: 'detached' });

        await prompt.fill('/plan Try a write');
        await send.click();
        await log.getByText('Write was blocked.', { exact: true }).waitFor();
        assert.equal(await fs.readFile(path.join(target, 'sample.txt'), 'utf8'), 'Saved in the project.');

        const approval = thread.locator('[data-policy=approval]');
        await approval.getByText('Read-only', { exact: true }).waitFor();
        await prompt.fill('/build');
        await prompt.press('Enter');
        await approval.getByText('Full access', { exact: true }).waitFor();
        await thread.locator('[data-policy=approval]').click();
        await thread.getByRole('menuitemradio', { name: 'Ask first' }).click();
        await prompt.fill('stop this');
        await send.click();
        await thread.getByText('Partial reply for stop this', { exact: true }).waitFor();
        await prompt.fill('draft while streaming');
        await thread.getByRole('button', { name: 'Stop response', exact: true }).click();
        await page.locator('.desktop-toast', { hasText: 'Response stopped.' }).waitFor();
        await thread.getByRole('button', { name: 'Stop response', exact: true }).waitFor({ state: 'detached' });
        assert.equal(await log.locator('.desktop-turn-quiet-note').count(), 0, 'Stopped turn does not clutter transcript with inline quiet notes');
        assert.equal(await log.locator('.msg-error-text').count(), 0, 'Stopped turn produces zero harsh red error banners');
        assert.equal(await prompt.inputValue(), 'draft while streaming');

        await prompt.fill('interrupt this');
        await send.click();
        await thread.getByText('Partial reply for interrupt this', { exact: true }).waitFor();
        await app.evaluate((_electron, service) => process.kill(service), pid);
        await thread.getByRole('button', { name: 'Try again' }).click();
        await thread.locator('.desktop-interrupted-banner').waitFor();
        assert.equal(await log.locator('.desktop-turn-quiet-note').count(), 0);
        assert.equal(await log.getByText('interrupt this', { exact: true }).count(), 1);
        assert.equal(provider.calls.length, 6, 'Restore does not execute a request again');
        assert.deepEqual(provider.errors, []);

        // Restart + Markdown + Shiki + Clipboard + Scroll preservation
        await app.close();
        app = await launch(profile);
        const reopened = await app.firstWindow();
        await reopened.getByRole('log').getByText('Saved in the project.', { exact: true }).waitFor();
        await reopened.locator('.desktop-interrupted-banner').waitFor();
        assert.match(await reopened.getByRole('button', { name: 'Pick model', exact: true }).textContent(), /^fixture$/i);
        await reopened.setViewportSize({ width: 1280, height: 740 });
        await reopened.getByRole('textbox', { name: 'Type your message' }).fill('Show a code sample');
        await reopened.getByRole('button', { name: 'Send message', exact: true }).click();
        const transcript = reopened.getByRole('log');
        const sample = transcript.locator('article').filter({ has: reopened.locator('.code-block') });
        await sample.locator('strong').filter({ hasText: 'نمونه کد' }).waitFor();
        const code = sample.locator('.code-surface pre code');
        assert.match(await code.textContent(), /const file = "sample.txt";/);
        const token = code.locator('[data-code-color]').first();
        await token.waitFor();
        assert.notEqual(await token.evaluate(element => getComputedStyle(element).color),
            await code.evaluate(element => getComputedStyle(element).color));
        const copyCodeBtn = sample.getByRole('button', { name: 'Copy', exact: true });
        await copyCodeBtn.scrollIntoViewIfNeeded();
        await copyCodeBtn.click();
        await sample.locator('.code-copy.copied').waitFor();
        assert.equal(await app.evaluate(async ({ clipboard }) => (await clipboard.readText()).trim()), 'const file = "sample.txt";');
        await sample.getByRole('button', { name: 'Copy answer', exact: true }).click();
        await sample.getByText('Copied', { exact: true }).waitFor();
        const copied = await app.evaluate(({ clipboard }) => clipboard.readText());
        assert.match(copied, /^\*\*نمونه کد\*\*/);
        assert.equal(await reopened.evaluate(() => window.workspace.copyToClipboard('x'.repeat(262_145))), false);

        // Graceful shutdown aborts active stream cleanly
        const quittingService = await servicePid(app);
        assert.ok(quittingService);
        const quitPrompt = reopened.locator('.desktop-composer textarea');
        await quitPrompt.fill('quit this');
        await quitPrompt.press('Enter');
        await transcript.getByText('Partial reply for quit this', { exact: true }).waitFor();
        const callsBeforeQuit = provider.calls.length;
        await app.close();
        app = undefined;
        await provider.streamClosed;
        assert.throws(() => process.kill(quittingService, 0), { code: 'ESRCH' });

        app = await launch(profile);
        const afterQuit = await app.firstWindow();
        await afterQuit.getByRole('log').getByText('Partial reply for quit this', { exact: true }).waitFor();
        const threadAfterQuit = await afterQuit.evaluate(async () => {
            const { snapshot } = await window.workspace.read();
            return (await window.workspace.readThread(snapshot.projects[0].id)).thread;
        });
        assert.equal(threadAfterQuit.run, null);
        assert.equal(threadAfterQuit.messages.at(-1).status, 'stopped');
        assert.equal(provider.calls.length, callsBeforeQuit);
        assert.deepEqual(provider.errors, []);
    } finally {
        if (app) await app.close();
        await provider.close();
        await fs.rm(fixture, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('sidebar project and new-thread pickers stay centered, exclusive and keyboard accessible in both locales', { timeout: 65_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-sidebar-pickers-'));
    const project = path.join(root, 'Picker project');
    let app;
    try {
        await fs.mkdir(project);
        app = await launch(path.join(root, 'Profile'));
        const page = await app.firstWindow();
        page.setDefaultTimeout(12_000);
        const open = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [project] }, await app.evaluate(({ app }) => app.getPath('home')));
        await open.click();
        for (const locale of ['en', 'fa']) {
            await page.evaluate(locale => window.workspace.setLocale(locale), locale);
            await page.reload();
            await page.waitForFunction(locale => document.documentElement.lang === locale, locale);
            for (const width of [1280, 430]) {
                await page.setViewportSize({ width, height: 740 });
                const sidebar = page.locator('aside.desktop-sidebar');
                await sidebar.waitFor({ state: width >= 860 ? 'visible' : 'hidden' });
                if (width < 860) await page.locator('.sidebar-toggle').click();
                await sidebar.waitFor();
                const projectButton = sidebar.locator('.xratu-sidebar-filter-btn');
                const newThreadButton = sidebar.locator('.xratu-sidebar-newchat-btn');
                const picker = page.locator('.xratu-sidebar-picker-dialog');
                await projectButton.click();
                await picker.locator('.xratu-picker-add-project-btn').waitFor();
                assert.equal(await sidebar.locator('.xratu-sidebar-toolbar-icons > button').count(), 2);
                await page.keyboard.press('Escape');
                await picker.waitFor({ state: 'detached' });
                await newThreadButton.click();
                await picker.getByRole('searchbox').waitFor();
                assert.equal(await picker.count(), 1);
                assert.equal(await page.locator('.desktop-new-thread-picker').count(), 0);
                const bounds = await picker.boundingBox();
                assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
                assert.ok(bounds.y + bounds.height <= 740);
                if (width >= 860) {
                    const center = bounds.x + bounds.width / 2;
                    assert.ok(Math.abs(center - width / 2) < 40, `expected centered picker, got center=${center} for width=${width}`);
                }
                await page.waitForFunction(() => document.activeElement === document.querySelector('.xratu-sidebar-picker-dialog input'));
                const firstRowText = await picker.locator('[data-picker-row="true"]').nth(0).textContent();
                assert.ok(firstRowText && firstRowText.includes(locale === 'fa' ? 'بدون پروژه' : 'No project'), `expected No project pinned first, got: ${firstRowText}`);
                await page.keyboard.press('ArrowDown');
                assert.equal(await picker.locator('[data-picker-row="true"]').nth(1).getAttribute('aria-selected'), 'true');
                await page.keyboard.press('Escape');
                await picker.waitFor({ state: 'detached' });
                await waitForFocused(page, newThreadButton);
                await newThreadButton.click();
                await picker.getByRole('searchbox').fill('Picker');
                await picker.locator('[data-picker-row="true"]', { hasText: 'Picker project' }).waitFor();
                if (screenshotDirectory) {
                    await fs.mkdir(screenshotDirectory, { recursive: true });
                    await page.screenshot({ path: path.join(screenshotDirectory, `sidebar-picker-${locale}-${width}.png`) });
                }
                await page.keyboard.press('Escape');
                if (width < 860) await page.locator('.sidebar-toggle').click();
            }
        }
    } finally {
        if (app) await app.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('persistent project tree manages threads (new, switch, rename, search, delete) and drafts cleanly', { timeout: 80_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-sessions-'));
    const profile = path.join(root, 'Profile');
    const project = path.join(root, 'Session project');
    const provider = await startThreadProvider();
    let app;
    try {
        await fs.mkdir(project);
        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(12_000);
        const openFolder = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [project] }, await app.evaluate(({ app }) => app.getPath('home')));
        await openFolder.click();

        const sidebar = page.locator('aside.desktop-sidebar');
        const thread = page.getByRole('region', { name: 'Project conversation' });
        const prompt = thread.getByRole('textbox', { name: 'Type your message' });
        const send = thread.getByRole('button', { name: 'Send message', exact: true });
        const read = () => page.evaluate(async () => {
            const { snapshot } = await window.workspace.read();
            return (await window.workspace.readThread(snapshot.projects[0].id)).thread;
        });

        await prompt.fill('Session one');
        await send.click();
        const setup = page.getByRole('dialog', { name: 'Settings', exact: true });
        const setupModal = await openAddConnectionModal(setup);
        await setupModal.locator('#settings-model-endpoint').fill(provider.url);
        await setupModal.getByRole('button', { name: 'Find models', exact: true }).click();
        await setupModal.getByRole('status').getByText(/Model server is reachable/).waitFor();
        await setupModal.getByRole('button', { name: 'Save connection', exact: true }).click();
        await setup.waitFor({ state: 'detached' });
        await send.click();
        await thread.getByText('Reply to Session one.', { exact: true }).waitFor();
        await thread.getByRole('button', { name: 'Stop response' }).waitFor({ state: 'detached' });
        const first = await read();
        await prompt.fill('Draft in session one');

        // Session one appears live in the persistent sidebar without opening any drawer
        await sidebar.locator('.desktop-thread-row', { hasText: 'Session one' }).waitFor();
        await startNewThreadInProject(page, 'Session project');
        await page.waitForFunction(() => document.activeElement === document.querySelector('.desktop-composer textarea'));
        assert.equal(await prompt.inputValue(), '');
        const second = await read();
        assert.notEqual(second.sessionId, first.sessionId);
        assert.deepEqual(second.messages, []);

        await prompt.fill('Session two');
        await send.click();
        await thread.getByText('Reply to Session two.', { exact: true }).waitFor();
        await thread.getByRole('button', { name: 'Stop response' }).waitFor({ state: 'detached' });
        await prompt.fill('Draft in session two');

        // Right-click on composer opens themed Edit context menu (Cut / Copy / Paste / Select all)
        await prompt.click({ button: 'right' });
        const editMenu = page.getByRole('menu');
        await editMenu.waitFor();
        await editMenu.getByRole('menuitem', { name: 'Select all', exact: true }).waitFor();
        await page.keyboard.press('Escape');
        await editMenu.waitFor({ state: 'detached' });

        // Switch back directly from persistent sidebar and verify draft isolation
        await sidebar.locator('.desktop-thread-row', { hasText: 'Session one' }).locator('.xratu-thread-card-btn').click();
        await thread.getByText('Reply to Session one.', { exact: true }).waitFor();
        assert.equal(await prompt.inputValue(), 'Draft in session one');
        const threadCards = sidebar.locator('.desktop-thread-row[data-thread-key] .xratu-thread-card-title');
        assert.deepEqual(await threadCards.allTextContents(), ['Session two', 'Session one']);
        await prompt.fill('Follow up in session one');
        await send.click();
        await thread.getByText('Reply to Follow up in session one.', { exact: true }).waitFor();
        await thread.getByRole('button', { name: 'Stop response' }).waitFor({ state: 'detached' });
        assert.deepEqual(await threadCards.allTextContents(), ['Session two', 'Session one']);

        // Inactive cards are subdued. The source row stays mounted while its peer moves.
        const inactiveTitle = threadCards.first();
        assert.equal(await inactiveTitle.evaluate(node => getComputedStyle(node).opacity), '0.72');
        await inactiveTitle.hover();
        assert.equal(await inactiveTitle.evaluate(node => getComputedStyle(node).opacity), '1');
        const firstCard = sidebar.locator('.desktop-thread-row[data-thread-key]').first();
        const secondCard = sidebar.locator('.desktop-thread-row[data-thread-key]').nth(1);
        const from = await secondCard.boundingBox();
        const to = await firstCard.boundingBox();
        assert.ok(from && to);
        await page.mouse.move(from.x + from.width * 0.4, from.y + from.height / 2);
        await page.mouse.down();
        await page.mouse.move(from.x + from.width * 0.4, from.y + from.height / 2 - 12, { steps: 2 });
        await page.locator('.xratu-drag-overlay').waitFor();
        const shiftedFirst = await firstCard.boundingBox();
        assert.ok(shiftedFirst);
        await page.mouse.move(shiftedFirst.x + shiftedFirst.width * 0.4, shiftedFirst.y + shiftedFirst.height * 0.25, { steps: 6 });
        assert.deepEqual(await threadCards.allTextContents(), ['Session two', 'Session one']);
        await firstCard.waitFor();
        assert.ok(await firstCard.evaluate(node => getComputedStyle(node).transform !== 'none'));
        assert.equal(await sidebar.locator('.is-drop-before, .is-drop-after').count(), 0);
        await page.mouse.up();
        await sidebar.locator('.desktop-thread-row').first().getByText('Session one', { exact: true }).waitFor();
        assert.equal(await sidebar.locator('.xratu-thread-pin-icon').count(), 0, 'Moving to the top of active threads must not pin a card');
        await page.reload();
        await sidebar.locator('.desktop-thread-row').first().getByText('Session one', { exact: true }).waitFor();

        // Inline rename thread in sidebar via right-click context menu
        const rowOne = sidebar.locator('.desktop-thread-row', { hasText: 'Session one' });
        await rowOne.click({ button: 'right' });
        const threadCtxMenu = page.getByRole('menu');
        await threadCtxMenu.waitFor();
        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            await page.screenshot({ path: path.join(screenshotDirectory, 'sidebar-context-menu-en-1280.png') });
        }
        await threadCtxMenu.getByRole('menuitem', { name: 'Rename', exact: true }).click();
        const renameInput = sidebar.locator('input.session-edit-input');
        await renameInput.fill('Renamed Thread One');
        await renameInput.press('Enter');
        await sidebar.locator('.desktop-thread-row', { hasText: 'Renamed Thread One' }).waitFor();
        await page.locator('.desktop-header-wrap[data-active-thread="Renamed Thread One"]').waitFor();

        // Always-visible inline sidebar search finds thread by title/content
        const sidebarSearch = sidebar.getByRole('searchbox', { name: 'Search threads…' });
        await sidebarSearch.fill('Renamed Thread');
        assert.equal(await sidebarSearch.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
        await sidebar.locator('.xratu-thread-feed .desktop-thread-row', { hasText: 'Renamed Thread One' }).waitFor();
        await sidebarSearch.press('Escape');

        // Delete session two cleanly from sidebar via More actions menu
        const rowTwo = sidebar.locator('.desktop-thread-row', { hasText: 'Session two' });
        await rowTwo.hover();
        await rowTwo.locator('.xratu-thread-more-btn').click();
        await page.getByRole('menu').getByRole('menuitem', { name: 'Delete session', exact: true }).click();
        await sidebar.locator('.session-row-confirm').getByRole('button', { name: 'Delete session', exact: true }).click();
        await sidebar.locator('.desktop-thread-row', { hasText: 'Session two' }).waitFor({ state: 'detached' });

        await app.close();
        app = await launch(profile);
        const reopened = await app.firstWindow();
        await reopened.getByRole('log').getByText('Reply to Session one.', { exact: true }).waitFor();
        await reopened.locator('aside.desktop-sidebar .desktop-thread-row', { hasText: 'Renamed Thread One' }).waitFor();
        assert.deepEqual(provider.errors, []);
    } finally {
        if (app) await app.close();
        await provider.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('Ask reviews scoped edits, shows approval status in sidebar, shows Changes dock and restores checkpoints', { timeout: 90_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-approval-'));
    const project = path.join(root, 'Fixture');
    const profile = path.join(root, 'Profile');
    const file = path.join(project, 'sample.txt');
    const original = '\uFEFFBefore edit.\r\n';
    const changed = '\uFEFFEdited text.\r\n';
    const provider = await startThreadProvider();
    let app;
    try {
        await fs.mkdir(project);
        await fs.writeFile(file, original);
        execFileSync('git', ['init', '-q', project], { windowsHide: true });
        execFileSync('git', ['-C', project, 'add', 'sample.txt'], { windowsHide: true });
        const index = path.join(project, '.git', 'index');
        const originalIndex = await fs.readFile(index);
        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(12_000);
        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [project] }, await app.evaluate(({ app }) => app.getPath('home')));
        await welcomeOpen.click();

        const thread = page.getByRole('region', { name: 'Project conversation' });
        await thread.getByRole('button', { name: 'Pick model', exact: true }).click();
        if (await page.locator('.xratu-picker-shell').isVisible().catch(() => false)) {
            await page.locator('.xratu-picker-shell').getByRole('button', { name: 'Add connection', exact: true }).click();
        }
        const setup = page.getByRole('dialog', { name: 'Settings', exact: true });
        const setupModal = await openAddConnectionModal(setup);
        await setupModal.locator('#settings-model-endpoint').fill(provider.url);
        await setupModal.getByRole('button', { name: 'Find models', exact: true }).click();
        await setupModal.getByText(/Model server is reachable/).waitFor();
        await setupModal.getByRole('button', { name: 'Save connection', exact: true }).click();
        await setup.waitFor({ state: 'detached' });
        await page.waitForFunction(() => document.activeElement === document.querySelector('.desktop-composer textarea'));

        await thread.locator('[data-policy=approval]').click();
        await thread.getByRole('menuitemradio', { name: 'Ask first' }).click();
        const pending = page.getByRole('region', { name: 'Approve 1 edit', exact: true });
        const send = async (variant) => {
            await thread.getByRole('textbox', { name: 'Type your message' }).fill(`Replace sample.txt (${variant})`);
            await thread.getByRole('button', { name: 'Send message', exact: true }).click();
            await pending.waitFor();
        };
        const approvalIdentity = () => page.evaluate(async () => {
            const current = await window.workspace.read();
            const { id: projectId } = current.snapshot.projects[0];
            const { thread } = await window.workspace.readThread(projectId);
            return { projectId, sessionId: thread.sessionId, runId: thread.run.id, editId: thread.run.edit.id };
        });

        await send('deny');
        // The thread gets its live approval status via push events.
        const awaitingApproval = page.locator('aside.desktop-sidebar [data-status="approval"]');
        await awaitingApproval.waitFor();
        await page.reload();
        await pending.waitFor();
        assert.equal(await pending.getByRole('button', { name: /session/i }).count(), 1);
        const first = await approvalIdentity();
        assert.deepEqual(await page.evaluate((input) => window.workspace.decideEdit({
            ...input, approve: true, runId: crypto.randomUUID(),
        }), first), { status: 'error', code: 'invalidRequest' });
        await pending.getByRole('button', { name: 'Deny all', exact: true }).click();
        await thread.getByText('Edit denied.', { exact: true }).waitFor();
        await awaitingApproval.waitFor({ state: 'detached' });
        assert.equal(await fs.readFile(file, 'utf8'), original);

        // Reload restores the default Full access permission; expand composer & re-select Ask first for the conflict & approve flows.
        await thread.getByRole('textbox', { name: 'Type your message' }).click();
        await thread.locator('[data-policy=approval]').click();
        await thread.getByRole('menuitemradio', { name: 'Ask first' }).click();
        await send('conflict');
        await fs.writeFile(file, 'User edit after review.\n');
        await pending.getByRole('button', { name: 'Approve & run', exact: true }).click();
        await thread.getByText('Edit conflicted.', { exact: true }).waitFor();
        assert.equal(await fs.readFile(file, 'utf8'), 'User edit after review.\n');
        await fs.writeFile(file, original);

        await send('approve');
        const last = await approvalIdentity();
        // Redesigned approval card expands single-file diffs automatically so reviewers see changes immediately.
        await pending.getByText('Edited text.', { exact: true }).waitFor();
        await pending.getByRole('button', { name: 'Approve & run', exact: true }).click();
        await thread.getByText('Edit completed.', { exact: true }).waitFor();
        assert.equal(await fs.readFile(file, 'utf8'), changed);
        assert.deepEqual(await fs.readFile(index), originalIndex);
        assert.deepEqual(await page.evaluate((input) => window.workspace.decideEdit({ ...input, approve: true }), last),
            { status: 'error', code: 'invalidRequest' });

        // Inspect edit inside trailing Right Surface Panel > Diff tab and restore from checkpoint!
        await page.getByRole('button', { name: 'Show right panel', exact: true }).click();
        const surfacePanel = page.locator('aside.desktop-surface-panel');
        await surfacePanel.waitFor();
        await surfacePanel.getByRole('button', { name: /Diff/ }).click();
        await surfacePanel.getByText('Edited text.', { exact: false }).waitFor();
        await page.reload();
        const restore = thread.getByRole('button', { name: 'Restore file', exact: true });
        await restore.waitFor();
        await fs.writeFile(file, 'Keep this later edit.\n');
        await restore.click();
        await thread.getByRole('alert').getByText('The file changed since review.', { exact: false }).waitFor();
        assert.equal(await fs.readFile(file, 'utf8'), 'Keep this later edit.\n');
        await fs.writeFile(file, changed);
        await restore.click();
        await thread.getByText('File restored', { exact: true }).waitFor();
        assert.equal(await fs.readFile(file, 'utf8'), original);
        assert.deepEqual(await fs.readFile(index), originalIndex);
        assert.deepEqual(await page.evaluate((input) => window.workspace.restoreEdit(input), last),
            { status: 'error', code: 'invalidRequest' });
        assert.deepEqual(provider.errors, []);
    } finally {
        if (app) await app.close();
        await provider.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

const blueImage = 'iVBORw0KGgoAAAANSUhEUgAAAIAAAACAAQMAAAD58POIAAAABlBMVEUAAP//AADF+ovTAAAAGUlEQVR4nGNgGAWjYBSMglEwCkbBKKAvAAAIgAABVbZk+AAAAABJRU5ErkJggg==';

test('composer attaches text uploads, project file references and images cleanly', { timeout: 65_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-context-'));
    const project = path.join(root, 'Fixture');
    const ref = path.join(project, 'پوشه', 'context.txt');
    const imagePath = path.join(root, 'blue.png');
    const provider = await startThreadProvider();
    let app;
    try {
        await fs.mkdir(path.dirname(ref), { recursive: true });
        await fs.writeFile(ref, 'Original text.');
        await fs.writeFile(imagePath, Buffer.from(blueImage, 'base64'));
        app = await launch(path.join(root, 'Profile'));
        const page = await app.firstWindow();
        page.setDefaultTimeout(12_000);
        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [project] }, await app.evaluate(({ app }) => app.getPath('home')));
        await welcomeOpen.click();

        const thread = page.getByRole('region', { name: 'Project conversation' });
        const prompt = thread.getByRole('textbox', { name: 'Type your message' });
        const send = thread.getByRole('button', { name: 'Send message', exact: true });
        const attach = thread.getByRole('button', { name: 'Attachment menu' });
        await thread.getByRole('button', { name: 'Pick model' }).click();
        if (await page.locator('.xratu-picker-shell').isVisible().catch(() => false)) {
            await page.locator('.xratu-picker-shell').getByRole('button', { name: 'Add connection', exact: true }).click();
        }
        const setup = page.getByRole('dialog', { name: 'Settings', exact: true });
        const setupModal = await openAddConnectionModal(setup);
        await setupModal.locator('#settings-model-endpoint').fill(provider.url);
        await setupModal.getByRole('button', { name: 'Find models', exact: true }).click();
        await setupModal.getByText(/Model server is reachable/).waitFor();
        await setupModal.getByRole('button', { name: 'Save connection', exact: true }).click();
        await setup.waitFor({ state: 'detached' });
        await page.waitForFunction(() => document.activeElement === document.querySelector('.desktop-composer textarea'));

        await attach.click();
        const choosing = page.waitForEvent('filechooser');
        await thread.getByRole('menuitem', { name: 'Attach files' }).click();
        await (await choosing).setFiles({ name: 'upload.md', mimeType: 'text/plain', buffer: Buffer.from('Uploaded text.') });
        await thread.locator('.attach-chip').getByText('upload.md').waitFor();
        await send.click();
        await thread.getByText('Received the text file.').waitFor();
        assert.match(provider.calls[0].at(-1).content, /"upload.md"[\s\S]*Uploaded text\./);

        await prompt.fill('Analyze @con');
        const results = thread.getByRole('listbox', { name: 'Search files to reference' });
        await results.getByRole('option', { name: /context\.txt/ }).waitFor();
        await prompt.press('Enter');
        const chip = thread.locator('.attach-chip').getByText('پوشه/context.txt');
        await chip.waitFor();
        await send.click();
        await thread.getByText('Received the text file.').nth(1).waitFor();
        assert.match(provider.calls[1].at(-1).content, /"پوشه\/context.txt"[\s\S]*Original text\./);

        await attach.click();
        const imageChooser = page.waitForEvent('filechooser');
        await thread.getByRole('menuitem', { name: 'Attach files' }).click();
        await (await imageChooser).setFiles(imagePath);
        await thread.getByRole('img', { name: 'blue.png' }).waitFor();
        await send.click();
        await thread.getByText('Received the image.', { exact: true }).waitFor();
        assert.deepEqual(provider.errors, []);
    } finally {
        if (app) await app.close();
        await provider.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('Phase B: Iranian/custom presets, app-wide connections, network/offline mode and full composer picker', { timeout: 95_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-phase-b-'));
    const profile = path.join(root, 'Profile');
    const projectA = path.join(root, 'Alpha App');
    const projectB = path.join(root, 'Beta Service');
    const providerA = await startThreadProvider();
    const providerB = await startThreadProvider();
    let app;
    try {
        await fs.mkdir(projectA);
        await fs.mkdir(projectB);
        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(10_000);
        const home = await app.evaluate(({ app }) => app.getPath('home'));
        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [projectA] }, home);
        await welcomeOpen.click();
        await page.locator('.desktop-header-wrap[data-active-project="Alpha App"]').waitFor();

        // Open Settings > Models & connections and verify Iranian presets
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Xratu connections', exact: true }).click();
        await settings.getByRole('heading', { name: 'Xratu connections' }).waitFor();

        // Verify Sign in with ChatGPT is right at the TOP of Models & connections and initiates real PKCE OAuth!
        const chatgptSection = settings.locator('.xratu-oauth-section');
        await chatgptSection.waitFor();
        const chatgptBox = await chatgptSection.boundingBox();
        const providersHeadingBox = await settings.getByRole('heading', { name: 'Xratu providers', exact: true }).boundingBox();
        assert.ok(chatgptBox.y < providersHeadingBox.y, 'Sign in with ChatGPT must sit at the top above Xratu providers');
        await chatgptSection.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).click();
        const authUrlInput = chatgptSection.locator('.xratu-oauth-url');
        await authUrlInput.waitFor();
        const authUrl = await authUrlInput.inputValue();
        assert.match(authUrl, /^https:\/\/auth\.openai\.com\/api\/accounts\/authorize\?/);
        assert.match(authUrl, /code_challenge_method=S256/);
        assert.match(authUrl, /redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A/);
        await chatgptSection.getByRole('button', { name: 'Cancel', exact: true }).click();
        await authUrlInput.waitFor({ state: 'detached' });

        // Capture Models & connections screenshot in English (clean overview with ChatGPT at top!)
        await verifySettingsLayout(page, 'en', 'models');

        // Verify Iranian providers open the neat OG Add Connection popup with shared vs per-account URL rules
        const addModal = page.getByRole('dialog', { name: 'Add connection', exact: true });
        await settings.locator('.desktop-regional-presets').getByRole('button', { name: /Kaya AI/ }).click();
        await addModal.waitFor();
        assert.equal(await addModal.locator('#settings-model-endpoint').inputValue(), 'https://kayaai.ir/api');
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'models-add-popup-en-1280.png') });
        }
        const modalAlpha = await addModal.evaluate((el) => {
            const c = document.createElement('canvas');
            c.width = c.height = 1;
            const ctx = c.getContext('2d');
            ctx.fillStyle = getComputedStyle(el).backgroundColor;
            ctx.fillRect(0, 0, 1, 1);
            return ctx.getImageData(0, 0, 1, 1).data[3];
        });
        assert.ok(modalAlpha < 255, `Add connection modal must be translucent (alpha=${modalAlpha})`);
        await addModal.getByRole('button', { name: 'Cancel', exact: true }).click();
        await addModal.waitFor({ state: 'detached' });

        await settings.locator('.desktop-regional-presets').getByRole('button', { name: /Avalai/ }).click();
        await addModal.waitFor();
        assert.equal(await addModal.locator('#settings-model-endpoint').inputValue(), 'https://api.avalai.ir/v1');
        await addModal.getByRole('button', { name: 'Cancel', exact: true }).click();
        await addModal.waitFor({ state: 'detached' });

        await settings.locator('.desktop-regional-presets').getByRole('button', { name: /GapGPT/ }).click();
        await addModal.waitFor();
        assert.equal(await addModal.locator('#settings-model-endpoint').inputValue(), 'https://api.gapgpt.app/v1');
        await addModal.getByRole('button', { name: 'Cancel', exact: true }).click();
        await addModal.waitFor({ state: 'detached' });

        await settings.locator('.desktop-regional-presets').getByRole('button', { name: /Liara AI/ }).click();
        await addModal.waitFor();
        assert.equal(await addModal.locator('#settings-model-endpoint').inputValue(), '');

        // Save two app-wide connections (Local Alpha + Local Beta) via the OG Add Connection popup
        await chooseProvider(addModal, 'Ollama');
        await addModal.locator('#settings-model-endpoint').fill(providerA.url);
        await addModal.locator('#settings-connection-label').fill('Local Alpha');
        await addModal.getByRole('button', { name: 'Find models', exact: true }).click();
        await addModal.getByRole('status').getByText(/Model server is reachable/).waitFor();
        await addModal.getByRole('button', { name: 'Save connection', exact: true }).click();
        await addModal.waitFor({ state: 'detached' });
        await settings.locator('.desktop-connection-list').getByText('Local Alpha').waitFor();

        await settings.getByRole('button', { name: 'Add connection', exact: true }).first().click();
        await addModal.waitFor();
        await chooseProvider(addModal, 'LM Studio');
        await addModal.locator('#settings-model-endpoint').fill(providerB.url);
        await addModal.locator('#settings-connection-label').fill('Local Beta');
        await addModal.getByRole('button', { name: 'Find models', exact: true }).click();
        await addModal.getByRole('status').getByText(/Model server is reachable/).waitFor();
        await addModal.getByRole('button', { name: 'Save connection', exact: true }).click();
        await addModal.waitFor({ state: 'detached' });
        await settings.locator('.desktop-connection-list').getByText('Local Beta').waitFor();

        await verifySettingsLayout(page, 'en', 'providers-saved');
        await settings.getByRole('heading', { name: 'Xratu providers', exact: true }).waitFor();
        const savedRows = settings.locator('.desktop-connection-list');
        const regionalRows = settings.locator('.desktop-regional-presets');
        const savedBounds = await savedRows.boundingBox();
        const regionalBounds = await regionalRows.boundingBox();
        assert.ok(Math.abs(savedBounds.x - regionalBounds.x) < 3 && Math.abs(savedBounds.width - regionalBounds.width) < 3,
            'Saved and regional provider inventories share one full-width column');
        assert.equal(await settings.locator('.desktop-provider-editor').count(), 0, 'Saved connections do not leave an editor open');

        // Verify redundant Use connection / Active pills are removed & verify Edit popup
        const alphaRow = settings.locator('.desktop-connection-row', { hasText: 'Local Alpha' });
        assert.equal(await alphaRow.getByRole('button', { name: 'Use connection', exact: true }).count(), 0);
        await page.evaluate(async () => {
            const state = await window.workspace.read();
            const alpha = state.snapshot.connections.find((c) => c.label === 'Local Alpha');
            if (alpha) await window.workspace.setActiveConnection(alpha.id, alpha.model);
        });
        await alphaRow.locator('.desktop-connection-main').click();
        const editModal = page.getByRole('dialog', { name: 'Edit connection', exact: true });
        await editModal.waitFor();
        assert.equal(await settings.locator('.desktop-provider-details, .provider-inspector').count(), 0,
            'Providers edits in the neat popup without a right inspector');
        assert.equal(await editModal.locator('#settings-model-endpoint').inputValue(), providerA.url);
        await editModal.locator('#settings-model-key').fill('fixture-cancelled-key');
        await editModal.locator('.cred-form-footer').getByRole('button', { name: 'Cancel', exact: true }).click();
        await editModal.waitFor({ state: 'detached' });
        await alphaRow.getByRole('button', { name: 'Edit connection Local Alpha', exact: true }).click();
        await editModal.waitFor();
        assert.equal(await editModal.locator('#settings-model-key').inputValue(), '', 'Cancel clears the unsaved secret');
        await editModal.getByRole('button', { name: 'Cancel', exact: true }).click();
        await editModal.waitFor({ state: 'detached' });


        // Close settings, open Project B, verify it inherits Local Alpha automatically without re-entering credentials!
        await page.keyboard.press('Escape');
        await settings.waitFor({ state: 'detached' });
        await setFolderDialog(app, { canceled: false, filePaths: [projectB] }, await fs.realpath(projectA));
        await openFolderFromSidebar(page);
        await page.locator('.desktop-header-wrap[data-active-project="Beta Service"]').waitFor();
        const providerIcon = page.locator('.desktop-composer .picker-chip .composer-engine-logo');
        await providerIcon.waitFor();

        // App-wide connections cover both projects without a project override section.
        await page.locator('aside.desktop-sidebar .xratu-sidebar-filter-btn').click();
        await page.locator('.xratu-sidebar-picker-dialog').getByRole('radio', { name: 'By project', exact: true }).click();
        await page.keyboard.press('Escape');
        await page.locator('aside.desktop-sidebar .desktop-project-trigger', { hasText: 'Alpha App' }).click();
        await page.locator('.desktop-header-wrap[data-active-project="Alpha App"]').waitFor();
        await providerIcon.waitFor();
        await page.locator('aside.desktop-sidebar .desktop-project-trigger', { hasText: 'Beta Service' }).click();
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Xratu connections', exact: true }).click();
        await settings.getByRole('heading', { name: 'Xratu connections', exact: true }).waitFor();
        assert.equal(await settings.getByText('Project model override', { exact: true }).count(), 0);

        // Settings > Network & proxy: Offline mode toggle + Custom proxy + NO_PROXY + persistence
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Network & proxy', exact: true }).click();
        await settings.getByRole('heading', { name: 'Network & proxy' }).waitFor();
        await settings.getByRole('tab', { name: 'Settings', exact: true }).click();
        const offlineSwitch = settings.getByRole('switch', { name: 'Offline mode', exact: true });
        await offlineSwitch.click();
        assert.equal(await offlineSwitch.getAttribute('aria-checked'), 'true');
        await settings.getByRole('radio', { name: 'Custom', exact: true }).click();
        await settings.locator('#desktop-proxy-host').fill('127.0.0.1');
        await settings.locator('#desktop-proxy-port').fill('7897');
        await settings.locator('#desktop-proxy-noproxy').fill('kayaai.ir,.avalai.ir');
        await settings.getByRole('button', { name: 'Save routing', exact: true }).click();
        await verifySettingsLayout(page, 'en', 'network');

        // Verify Persian locale renders both Models & Network cleanly
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'General', exact: true }).click();
        await chooseDropdownOption(page, settings.locator('#settings-language'), 'فارسی');
        const faDialog = page.getByRole('dialog', { name: 'تنظیمات', exact: true });
        const settingsSearch = faDialog.locator('.desktop-settings-search input');
        const searchDirection = () => settingsSearch.evaluate(input => getComputedStyle(input).direction);
        assert.equal(await searchDirection(), 'rtl', 'Persian Settings placeholder is right-to-left');
        await settingsSearch.fill('appearance');
        assert.equal(await searchDirection(), 'ltr', 'English search text keeps its direction');
        await settingsSearch.fill('ظاهر');
        assert.equal(await searchDirection(), 'rtl', 'Persian search text is right-to-left');
        await settingsSearch.fill('');
        await faDialog.locator('.desktop-settings-nav').getByRole('button', { name: 'اتصال های خراتو', exact: true }).click();
        await faDialog.locator('.desktop-regional-presets').getByRole('button', { name: /Kaya AI/ }).waitFor();
        await verifySettingsLayout(page, 'fa', 'models');
        await faDialog.locator('.desktop-settings-nav').getByRole('button', { name: 'شبکه و پروکسی', exact: true }).click();
        await verifySettingsLayout(page, 'fa', 'network');
        // Switch back to English and disable Offline mode for composer picker checks
        await faDialog.locator('.desktop-settings-nav').getByRole('button', { name: 'عمومی', exact: true }).click();
        await chooseDropdownOption(page, faDialog.locator('#settings-language'), 'English');
        await page.keyboard.press('Escape');
        await settings.waitFor({ state: 'detached' });

        // Offline banner is visible on workbench!
        await page.locator('.desktop-status-bar.is-offline').waitFor();
        // Disable offline mode via banner quick link
        await page.locator('.desktop-status-bar.is-offline').getByRole('button', { name: 'Network settings', exact: true }).click();
        await settings.getByRole('tab', { name: 'Settings', exact: true }).click();
        await settings.getByRole('switch', { name: 'Offline mode', exact: true }).click();

        // Built-in Proxy Studio: switch mode to Built-in, verify Geo-Block toggle is shown while OpenCode Smart stays hidden until OpenCode is configured, import inline VLESS node
        await settings.getByRole('radio', { name: 'Built-in', exact: true }).click();
        const geoBlockSwitch = settings.getByRole('switch', { name: 'Geo-Block Auto-Rotation', exact: true });
        await geoBlockSwitch.waitFor();
        assert.equal(await settings.getByRole('switch', { name: 'OpenCode Smart Exit-IP Rotation', exact: true }).count(), 0);
        assert.equal(await geoBlockSwitch.getAttribute('aria-checked'), 'true');
        await geoBlockSwitch.click();
        assert.equal(await geoBlockSwitch.getAttribute('aria-checked'), 'false');
        await geoBlockSwitch.click();
        assert.equal(await geoBlockSwitch.getAttribute('aria-checked'), 'true');
        await settings.getByRole('tab', { name: 'Engine & Nodes', exact: true }).click();
        await settings.locator('#desktop-proxy-import-source').fill(
            Array.from({ length: 30 }, (_, i) =>
                'vless://11111111-2222-3333-4444-555555555555@de-e2e.example.net:' + (443 + i)
                + '?security=tls&sni=de-e2e.example.net#DE%20E2E%20Frankfurt' + (i ? '-' + (i + 1) : '')).join('\n'),
        );
        await settings.getByRole('button', { name: 'Import', exact: true }).click();
        await settings.getByText('DE E2E Frankfurt', { exact: true }).first().waitFor();
        const bench = settings.locator('.xratu-proxy-node-bench');
        assert.equal(await bench.locator('li').count(), 30);
        await bench.locator('li').last().scrollIntoViewIfNeeded();
        assert.ok(await bench.evaluate(el => el.scrollTop > 0));
        await verifySettingsLayout(page, 'en', 'network-builtin');
        // Return mode to Auto so local loopback fixture model traffic does not route via fake E2E proxy node
        await settings.getByRole('tab', { name: 'Settings', exact: true }).click();
        await settings.getByRole('radio', { name: 'Auto', exact: true }).click();
        await page.keyboard.press('Escape');
        await settings.waitFor({ state: 'detached' });
        await page.locator('.desktop-status-bar.is-offline').waitFor({ state: 'detached' });

        // Composer Smart Proxy Pill: visible on composer toolbar and hides OpenCode Smart on non-OpenCode models
        const proxyPill = page.getByRole('button', { name: 'Thread proxy route', exact: true });
        await proxyPill.waitFor();
        await proxyPill.click();
        const proxyPopover = page.getByRole('dialog', { name: 'This thread route', exact: true });
        await proxyPopover.waitFor();
        assert.equal(await proxyPopover.getByRole('button', { name: 'OpenCode Smart', exact: true }).count(), 0);
        await proxyPopover.getByRole('button', { name: 'Direct (Bypass)', exact: true }).click();
        await proxyPopover.locator('.xratu-proxy-pop-option.is-selected').getByText('Direct (Bypass)').waitFor();
        await page.keyboard.press('Escape');
        await proxyPopover.waitFor({ state: 'detached' });

        // Full ComposerModelPicker: multi-provider rail, 128k window badge, Favorites star, Reasoning effort
        await page.setViewportSize({ width: 1280, height: 740 });
        const thread = page.getByRole('region', { name: 'Project conversation' });
        await thread.getByRole('button', { name: 'Pick model', exact: true }).click();
        const rail = thread.locator('.model-picker-rail');
        await rail.getByRole('button', { name: 'Local Alpha' }).click();
        await thread.locator('.model-list').getByText('128k', { exact: true }).waitFor();
        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            await page.screenshot({ path: path.join(screenshotDirectory, 'composer-picker-en-1280.png') });
        }
        // Star fixture as a favorite and confirm it appears under Favorites (top of the separate floating left engine dock!)
        await thread.getByRole('button', { name: /Favorite fixture/i }).first().click();
        await thread.locator('.xratu-picker-engine-dock').getByRole('tab', { name: 'Favorites', exact: true }).click();
        await thread.locator('.model-list').getByRole('option', { name: /fixture/i }).waitFor();
        // Switch back to Xratu tab to pick High reasoning effort and verify it persists in snapshot.modelPrefs
        await thread.locator('.xratu-picker-engine-dock').locator('button[data-engine="xratu"]').click();
        await thread.locator('.thinking-seg').getByRole('radio', { name: 'High', exact: true }).click();
        await page.waitForFunction(async () => {
            const state = await window.workspace.read();
            return Object.values(state.snapshot?.modelPrefs?.thinkingLevels ?? {}).includes('high')
                && (state.snapshot?.modelPrefs?.favorites?.length ?? 0) === 1;
        });
        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            await page.screenshot({ path: path.join(screenshotDirectory, 'composer-picker-favorites-thinking-en-1280.png') });
        }
        await page.keyboard.press('Escape');
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Xratu connections', exact: true }).click();
        const betaRow = settings.locator('.desktop-connection-row', { hasText: 'Local Beta' });
        await betaRow.getByRole('button', { name: 'Delete Local Beta', exact: true }).click();
        assert.equal((await page.evaluate(() => window.workspace.read())).snapshot.connections.length, 2,
            'Deleting a connection requires its explicit confirmation');
        await betaRow.getByRole('button', { name: 'Confirm delete', exact: true }).click();
        await betaRow.waitFor({ state: 'detached' });
        assert.equal((await page.evaluate(() => window.workspace.read())).snapshot.connections.length, 1);

        assert.deepEqual(providerA.errors, []);
        assert.deepEqual(providerB.errors, []);
    } finally {
        if (app) await app.close();
        await providerA.close();
        await providerB.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('Phase C1: real harness steps, deny-with-feedback, session grants, 4 modes, collapsible composer, background jobs & Persian RTL QA', { timeout: 95_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-phase-c1-'));
    const project = path.join(root, 'HarnessApp');
    const profile = path.join(root, 'Profile');
    const sample = path.join(project, 'src', 'sample.txt');
    const provider = await startThreadProvider();
    let app;
    try {
        await fs.mkdir(path.dirname(sample), { recursive: true });
        await fs.writeFile(sample, 'Saved in the project.');
        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(10_000);
        await page.setViewportSize({ width: 1280, height: 800 });

        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [project] }, await app.evaluate(({ app }) => app.getPath('home')));
        await welcomeOpen.click();

        const thread = page.getByRole('region', { name: 'Project conversation' });
        await thread.getByRole('button', { name: 'Pick model', exact: true }).click();
        if (await page.locator('.xratu-picker-shell').isVisible().catch(() => false)) {
            await page.locator('.xratu-picker-shell').getByRole('button', { name: 'Add connection', exact: true }).click();
        }
        const setup = page.getByRole('dialog', { name: 'Settings', exact: true });
        const setupModal = await openAddConnectionModal(setup);
        await setupModal.locator('#settings-model-endpoint').fill(provider.url);
        await setupModal.getByRole('button', { name: 'Find models', exact: true }).click();
        await setupModal.getByText(/Model server is reachable/).waitFor();
        await setupModal.getByRole('button', { name: 'Save connection', exact: true }).click();
        await setup.waitFor({ state: 'detached' });
        await thread.locator('.desktop-composer .picker-chip .provider-brand-icon').waitFor();

        // Full access is the initial choice; other permissions remain selectable.
        const permission = thread.locator('[data-policy=approval]');
        await permission.click();
        assert.equal(await thread.getByRole('menuitemradio', { name: 'Full access' }).getAttribute('aria-checked'), 'true');
        await thread.getByRole('menuitemradio', { name: 'Auto-edit' }).click();
        await permission.click();
        assert.equal(await thread.getByRole('menuitemradio', { name: 'Auto-edit' }).getAttribute('aria-checked'), 'true');
        await thread.getByRole('menuitemradio', { name: 'Ask first' }).click();
        assert.equal(await thread.locator('.desktop-mode-warning').count(), 0);

        // Run multi-tool Phase C1 turn: thinking + read_file + terminal deny-with-feedback + session approve + edit_file
        const prompt = thread.getByRole('textbox', { name: 'Type your message' });
        const send = thread.getByRole('button', { name: 'Send message', exact: true });
        await prompt.fill('Phase C1 harness check');
        await send.click();

        const taskChip = thread.getByRole('button', { name: 'Task list progress - show the list' });
        await prompt.focus();
        await taskChip.waitFor();
        assert.match(await taskChip.textContent(), /1\/2/);
        await taskChip.click();
        await thread.locator('.desktop-task-progress').getByText('Inspect files').waitFor();
        await thread.locator('.desktop-task-progress').getByText('Run checks').waitFor();
        await taskChip.click();

        // 1st command approval: type deny feedback & reject
        const cmdPending1 = page.getByRole('region', { name: 'Approve 1 command', exact: true });
        await cmdPending1.waitFor();
        const taskBounds = await taskChip.boundingBox();
        const proxyBounds = await thread.locator('.xratu-proxy-pill').boundingBox();
        assert.ok(taskBounds && proxyBounds && proxyBounds.x < taskBounds.x,
            'Proxy routing and task progress are in order on the leading side');
        await cmdPending1.locator('.approval-command-code', { hasText: 'echo c1-first' }).waitFor();
        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c1-approval-en-1280.png') });
        }
        await cmdPending1.locator('.approval-note-toggle').click();
        await cmdPending1.locator('.approval-feedback-input').fill('Please echo c1-second instead');
        await cmdPending1.getByRole('button', { name: 'Deny all', exact: true }).click();

        // 2nd command approval: approve WITH "Allow this session" (grants cmd:echo -> 3rd echo auto-runs!)
        await cmdPending1.waitFor();
        await cmdPending1.getByRole('button', { name: 'Allow this session', exact: true }).click();

        // The grant remains revocable while the run is waiting for its next approval.
        const editPending = page.getByRole('region', { name: 'Approve 1 edit', exact: true });
        await editPending.waitFor();
        await prompt.focus();
        await permission.click();
        await thread.getByRole('menuitem', { name: 'Clear session approvals' }).waitFor();
        assert.equal(await thread.getByRole('menuitemradio', { name: 'Full access' }).isDisabled(), true);
        await permission.click();

        // Next approval is edit_file (not session-granted) -> approve & verify edit applied + Codex-style summary!
        await editPending.getByRole('button', { name: 'Approve & run', exact: true }).click();

        await thread.getByText('Phase C1 complete.', { exact: true }).waitFor();
        assert.match(provider.lastFeedback ?? '', /Please echo c1-second instead/);
        assert.equal(await fs.readFile(sample, 'utf8'), 'Updated by Phase C1.');

        // Blurring the editor leaves the composer expanded. Reading older messages collapses it.
        await page.locator('.desktop-header-wrap').click();
        const composer = page.locator('.desktop-conversation:not(.is-sidechat) .desktop-composer');
        const summary = composer.locator('.composer-summary');
        const scrollUp = async () => {
            const transcript = page.locator('.desktop-conversation:not(.is-sidechat) .messages');
            // Keep the short fixture scrollable at both QA viewport sizes.
            await transcript.evaluate(async el => {
                el.querySelector('.messages-inner').style.minHeight = '150vh';
                el.scrollTop = el.scrollHeight;
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            });
            await summary.waitFor({ state: 'hidden' });
            await transcript.evaluate(el => { el.scrollTop = 0; });
            await summary.waitFor({ state: 'visible' });
        };
        assert.equal(await summary.isVisible(), false);
        await scrollUp();
        const preludeInsets = collapsed => composer.locator('.input-bar').evaluate((bar, collapsed) => {
            const composer = bar.querySelector('.composer').getBoundingClientRect();
            const leading = bar.querySelector(collapsed
                ? '.composer-summary-model .provider-brand-icon'
                : '.xratu-proxy-pill > svg').getBoundingClientRect();
            const trailing = bar.querySelector(collapsed
                ? '.composer-summary-permission dd'
                : '[data-policy=approval] > svg:last-child').getBoundingClientRect();
            return getComputedStyle(bar).direction === 'rtl'
                ? [composer.right - leading.right, trailing.left - composer.left]
                : [leading.left - composer.left, composer.right - trailing.right];
        }, collapsed);
        const assertMatchingInsets = async () => {
            if (!await summary.isVisible()) await scrollUp();
            const collapsed = await preludeInsets(true);
            await composer.locator('.composer-input').focus();
            const expanded = await preludeInsets(false);
            assert.ok(collapsed.every((inset, i) => Math.abs(inset - expanded[i]) < 0.5),
                `Composer content edges align. Collapsed [${collapsed}], expanded [${expanded}]`);
        };
        const composerBounds = await thread.locator('.composer').boundingBox();
        const summaryBounds = await summary.boundingBox();
        const compactProxy = thread.locator('.composer-proxy-summary');
        const compactProxyBounds = await compactProxy.boundingBox();
        assert.ok(composerBounds && summaryBounds && compactProxyBounds
            && summaryBounds.y < composerBounds.y && compactProxyBounds.y < composerBounds.y,
            'Model and proxy routing appear above the collapsed composer');
        assert.equal(await thread.locator('[data-policy=mode], .git-status, .desktop-provider-destination').count(), 0);
        const proxyButton = thread.locator('.xratu-proxy-pill');
        assert.equal(await proxyButton.isVisible(), false);
        assert.equal(await compactProxy.getByRole('button').count(), 0);
        await assertMatchingInsets();
        await proxyButton.click();
        await page.locator('.xratu-proxy-popover').waitFor();
        await page.locator('.xratu-proxy-pop-option').last().click();
        await page.locator('.xratu-proxy-pop-option.is-selected').waitFor();
        assert.equal(await page.locator('.xratu-proxy-popover').isVisible(), true);
        await page.keyboard.press('Escape');
        await page.locator('.xratu-proxy-popover').waitFor({ state: 'detached' });
        await page.locator('.desktop-header-wrap').click();
        await scrollUp();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c1-collapsed-composer-en-1280.png') });
        }

        const turnDiff = thread.locator('.desktop-turn-changes');
        const folder = turnDiff.locator('.desktop-turn-changes-dir');
        await folder.waitFor();
        assert.equal(await folder.getAttribute('aria-expanded'), 'false');
        assert.equal(await turnDiff.locator('.desktop-turn-changes-file').count(), 0);
        await folder.click();
        await turnDiff.locator('.desktop-turn-changes-file', { hasText: 'sample.txt' }).waitFor();

        // Click "View changes" on the turn summary -> opens Right Surface Panel Diff tab with Shiki diff!
        await thread.locator('.desktop-turn-changes').getByRole('button', { name: 'View changes', exact: true }).click();
        const panel = page.locator('aside.desktop-surface-panel');
        await panel.waitFor();
        await panel.getByRole('tab', { name: /Diff/ }).waitFor();
        await panel.getByText('Updated by Phase C1.', { exact: false }).waitFor();

        // The approvals bar stays hidden; existing session grants remain revocable from permissions.
        assert.equal(await thread.locator('.desktop-grants-bar').count(), 0);
        await prompt.focus();
        await permission.click();
        await thread.getByRole('menuitem', { name: 'Clear session approvals' }).click();
        await permission.click();
        await thread.getByRole('menuitem', { name: 'Clear session approvals' }).waitFor({ state: 'detached' });
        await permission.click();

        // Start a background watcher in Full access mode -> listed directly in Workspace Context Card -> click process opens single-process Detail Popup (no duplicate process list)!
        await prompt.focus();
        await permission.click();
        await thread.getByRole('menuitemradio', { name: 'Full access' }).click();
        await prompt.fill('Start background watcher');
        await send.click();
        await thread.getByText('Background watcher started.', { exact: true }).waitFor();

        await page.getByRole('button', { name: 'Workspace actions', exact: true }).click();
        const wsCard = page.getByRole('dialog', { name: 'Workspace actions', exact: true });
        await wsCard.waitFor();
        const bgProcessBtn = wsCard.locator('.desktop-ws-bg-btn', { hasText: 'bg-ready' });
        await bgProcessBtn.waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c1-workspace-card-bg-en-1280.png') });
        }
        await bgProcessBtn.click();
        const bgPopup = page.getByRole('dialog', { name: 'Background', exact: true });
        await bgPopup.waitFor();
        assert.equal(await bgPopup.locator('.background-task-list').count(), 0, 'Single-process detail popup has no redundant process list');
        await bgPopup.locator('.background-output').getByText('bg-ready', { exact: false }).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c1-background-en-1280.png') });
        }
        await bgPopup.getByRole('button', { name: 'Stop', exact: true }).click();
        await bgPopup.getByText('Stopped', { exact: true }).waitFor();
        await page.keyboard.press('Escape');
        await bgPopup.waitFor({ state: 'detached' });

        // Switch to Persian RTL + Light + Narrow screenshots if requested
        if (screenshotDirectory) {
            await panel.getByRole('button', { name: 'Hide right panel', exact: true }).click();
            await panel.waitFor({ state: 'detached' });
            await page.locator('.desktop-header-wrap').click();
            await scrollUp();
            await page.setViewportSize({ width: 430, height: 820 });
            await assertMatchingInsets();
            await composer.locator('.composer-input').blur();
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c1-narrow-en-430.png') });
            await page.setViewportSize({ width: 1280, height: 800 });
            await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
            const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
            await chooseDropdownOption(page, settings.locator('#settings-language'), 'فارسی');
            const faSettings = page.getByRole('dialog', { name: 'تنظیمات', exact: true });
            await page.keyboard.press('Escape');
            await faSettings.waitFor({ state: 'detached' });
            await page.locator('.desktop-header-wrap').click();
            await assertMatchingInsets();
            await composer.locator('.composer-input').blur();
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c1-light-fa-1280.png') });
            await page.setViewportSize({ width: 430, height: 820 });
            await assertMatchingInsets();
            await composer.locator('.composer-input').blur();
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c1-light-fa-430.png') });
            await page.setViewportSize({ width: 1280, height: 800 });
            const card = page.locator('.desktop-sidebar .desktop-thread-row', { hasText: 'Phase C1 harness check' });
            await card.locator('.xratu-thread-card-btn').click({ button: 'right' });
            await page.getByRole('menuitem', { name: 'بستن به عنوان انجام شده' }).click();

            const settled = page.locator('.xratu-sidebar-settled-bar');
            await settled.waitFor();
            const [countX, chevronX] = await settled.locator('.xratu-sidebar-settled-right').evaluate(element =>
                Array.from(element.children, child => child.getBoundingClientRect().left));
            assert.ok(countX > chevronX, 'Persian places the settled count to the right of the chevron');
            await settled.click();

            const back = page.locator('.xratu-sidebar-back-pill');
            await back.waitFor();
            assert.equal((await back.textContent()).trim(), 'تکمیل شده');
            assert.equal(await back.evaluate(element => getComputedStyle(element).backgroundColor), 'rgba(0, 0, 0, 0)');
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c1-settled-fa-1280.png') });
        }
        assert.deepEqual(provider.errors, []);
    } finally {
        if (app) await app.close();
        await provider.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('Phase C2: Git/worktree bar, Split diff + inline comments, Bottom terminal drawer, Project scripts, Ctrl+K palette & Permissions rules', { timeout: 110_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-phase-c2-'));
    const project = path.join(root, 'WorkbenchRepo');
    const profile = path.join(root, 'Profile');
    let app;
    try {
        await fs.mkdir(project, { recursive: true });
        const gitEnv = {
            ...process.env,
            GIT_AUTHOR_NAME: 'Xratu E2E',
            GIT_AUTHOR_EMAIL: 'e2e@xratu.local',
            GIT_COMMITTER_NAME: 'Xratu E2E',
            GIT_COMMITTER_EMAIL: 'e2e@xratu.local',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        };
        execFileSync('git', ['init', '-b', 'main', project], { env: gitEnv, windowsHide: true });
        execFileSync('git', ['-C', project, 'config', 'user.name', 'Xratu E2E'], { env: gitEnv, windowsHide: true });
        execFileSync('git', ['-C', project, 'config', 'user.email', 'e2e@xratu.local'], { env: gitEnv, windowsHide: true });
        await fs.writeFile(path.join(project, 'app.ts'), 'export const greeting = "hello";\nexport const version = 1;\n', 'utf8');
        await fs.writeFile(
            path.join(project, 'package.json'),
            JSON.stringify({ name: 'workbench-repo', scripts: { hello: 'echo XRATU_SCRIPT_OK' } }, null, 2),
            'utf8',
        );
        execFileSync('git', ['-C', project, 'add', '-A'], { env: gitEnv, windowsHide: true });
        execFileSync('git', ['-C', project, 'commit', '-m', 'Initial commit'], { env: gitEnv, windowsHide: true });

        // Create an uncommitted change so Working Tree diff + Commit pill light up immediately
        await fs.writeFile(path.join(project, 'app.ts'), 'export const greeting = "hello xratu";\nexport const version = 2;\n', 'utf8');

        app = await launch(profile);
        const page = await app.firstWindow();
        await page.setViewportSize({ width: 1280, height: 820 });
        page.setDefaultTimeout(10_000);
        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [project] }, await app.evaluate(({ app }) => app.getPath('home')));
        await welcomeOpen.click();

        // 1. Verify the top-right header and Floating Workspace Context Card
        assert.equal(await page.locator('.git-status').count(), 0);
        const wsTrigger = page.getByRole('button', { name: 'Workspace actions', exact: true });
        await wsTrigger.click();
        const wsCard = page.getByRole('dialog', { name: 'Workspace actions', exact: true });
        await wsCard.waitFor();
        await wsCard.locator('.desktop-ws-card-row', { hasText: 'main' }).waitFor();
        await wsCard.locator('.desktop-ws-diff-stat', { hasText: '+2' }).waitFor();
        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c2-workspace-card-en-1280.png') });
        }

        // 2. Detect & run Project Script inside Bottom Terminal Drawer directly from Workspace Context Card!
        await wsCard.getByRole('button', { name: 'Add script', exact: true }).click();
        await wsCard.getByRole('button', { name: 'Detect from package.json', exact: true }).click();
        const helloScriptRow = wsCard.locator('.desktop-ws-card-row', { hasText: 'hello' });
        await helloScriptRow.waitFor();
        await helloScriptRow.click();

        const terminal = page.locator('.desktop-terminal-drawer');
        await terminal.waitFor();
        await terminal.locator('.desktop-terminal-pre').getByText('XRATU_SCRIPT_OK', { exact: false }).waitFor();
        const terminalInput = terminal.locator('.desktop-terminal-input');
        await terminalInput.focus();
        assert.equal(await terminalInput.evaluate(el => getComputedStyle(el).outlineStyle), 'none');

        // 3. Open Diff tab in trailing Right Surface Panel -> Split view + Hide whitespace + inline review comment!
        await wsTrigger.click();
        await wsCard.waitFor();
        await wsCard.locator('.desktop-ws-card-row', { hasText: 'Changes' }).click();
        const panel = page.locator('aside.desktop-surface-panel');
        await panel.waitFor();
        await panel.getByRole('tab', { name: /Diff/ }).waitFor();
        await panel.getByRole('button', { name: /app\.ts/ }).waitFor();
        await panel.getByRole('button', { name: 'Split', exact: true }).click();
        await panel.locator('table.desktop-diff-split').waitFor();
        await panel.getByRole('button', { name: 'Hide whitespace', exact: true }).click();

        // Add inline diff comment on line 1 and send straight into composer!
        const firstCommentBtn = panel.locator('.desktop-diff-comment-btn').first();
        await firstCommentBtn.focus();
        await firstCommentBtn.click();
        const commentBox = panel.locator('.desktop-diff-comment-box');
        await commentBox.waitFor();
        await commentBox.locator('textarea').fill('Please keep version immutable.');
        await commentBox.getByRole('button', { name: 'Send to composer', exact: true }).click();
        await commentBox.waitFor({ state: 'detached' });
        await page.waitForFunction(() => document.querySelector('.desktop-composer textarea')?.value.includes('Review comment on `app.ts:'));

        // 4. Open "+" surface picker (only Files, Diff, Terminal - no Background/Activity clutter) -> open Files -> open app.ts as closable File tab!
        await panel.getByRole('button', { name: 'New surface tab', exact: true }).click();
        const surfacePicker = panel.getByRole('region', { name: 'Open a surface', exact: true });
        await surfacePicker.waitFor();
        assert.equal(await surfacePicker.getByRole('button', { name: /Background|Activity/ }).count(), 0);
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c2-surface-picker-en-1280.png') });
        }
        await panel.getByRole('button', { name: /Files/ }).click();
        await panel.getByRole('button', { name: /app\.ts/ }).click();
        await panel.getByRole('tab', { name: 'app.ts', exact: true }).waitFor();
        await panel.locator('.inspector-file-path', { hasText: 'app.ts' }).waitFor();

        // 5. Open Ctrl+K Command Palette -> switch to Go to file (Ctrl+P) & open package.json as a second File tab!
        await page.keyboard.press('Control+k');
        const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
        await palette.waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c2-palette-en-1280.png') });
        }
        await palette.getByRole('tab', { name: 'Go to file', exact: true }).click();
        await palette.locator('.desktop-palette-input').fill('package');
        assert.equal(await palette.locator('.desktop-palette-input').evaluate(el => getComputedStyle(el).outlineStyle), 'none');
        await palette.getByRole('option', { name: /package\.json/ }).click();
        await palette.waitFor({ state: 'detached' });
        await panel.getByRole('tab', { name: 'package.json', exact: true }).waitFor();
        await panel.locator('.inspector-file-path', { hasText: 'package.json' }).waitFor();

        // Capture multi-tab Right Surface Panel + Bottom Terminal Drawer!
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c2-surface-tabs-terminal-en-1280.png') });
        }
        // Switch back to Split Diff tab and capture the full multi-tab + Split diff + Terminal screenshot too
        await panel.getByRole('tab', { name: /Diff/ }).click();
        await panel.locator('table.desktop-diff-split').waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c2-workbench-terminal-split-en-1280.png') });
        }
        // Verify expand/restore toggle and tab closing work cleanly
        await panel.getByRole('button', { name: 'Expand panel', exact: true }).click();
        await panel.getByRole('button', { name: 'Restore panel width', exact: true }).click();
        await panel.getByRole('button', { name: 'Close tab: package.json', exact: true }).click();
        await panel.getByRole('tab', { name: 'package.json', exact: true }).waitFor({ state: 'detached' });

        // 6. Commit uncommitted changes cleanly via Workspace Context Card
        await wsTrigger.click();
        await wsCard.waitFor();
        await wsCard.getByRole('button', { name: 'Commit', exact: true }).click();
        await wsCard.locator('textarea').fill('Update greeting and version');
        await wsCard.locator('.desktop-ws-card-sub').getByRole('button', { name: 'Commit', exact: true }).click();
        await wsCard.locator('.desktop-ws-diff-stat').waitFor({ state: 'detached' });
        await page.keyboard.press('Escape');
        await wsCard.waitFor({ state: 'detached' });

        // 7. Create an isolated Git Worktree for a new thread via Workspace Context Card & verify worktree tag!
        await startNewThreadInProject(page, 'WorkbenchRepo');
        await page.locator('.composer-welcome').waitFor();
        await wsTrigger.click();
        await wsCard.waitFor();
        await wsCard.locator('.desktop-ws-card-row', { hasText: 'main' }).click();
        await wsCard.locator('.desktop-ws-wt-form input[type="text"]').fill('xratu/e2e-wt');
        await wsCard.getByRole('button', { name: 'New isolated worktree', exact: true }).click();
        await wsCard.locator('.desktop-ws-tag', { hasText: 'Worktree' }).waitFor();
        await wsCard.locator('.desktop-ws-card-row', { hasText: 'xratu/e2e-wt' }).waitFor();
        await page.keyboard.press('Escape');
        await wsCard.waitFor({ state: 'detached' });

        // 8. Open Settings > Permissions & scripts -> add & verify persistent project approval rule!
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Permissions & scripts', exact: true }).click();
        await settings.locator('.xratu-perm-add-bar input').fill('cmd:npm test');
        await settings.getByRole('button', { name: 'Add rule', exact: true }).click();
        await settings.getByText('cmd:npm test', { exact: true }).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c2-settings-permissions-en-1280.png') });
        }

        // 9. Switch to Persian RTL + Light mode and capture Phase C2 visual QA screenshots
        if (screenshotDirectory) {
            await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'General', exact: true }).click();
            await chooseDropdownOption(page, settings.locator('#settings-language'), 'فارسی');
            const faSettings = page.getByRole('dialog', { name: 'تنظیمات', exact: true });
            await page.keyboard.press('Escape');
            await faSettings.waitFor({ state: 'detached' });
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c2-light-fa-1280.png') });
            await page.setViewportSize({ width: 430, height: 820 });
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-c2-narrow-fa-430.png') });
        }
    } finally {
        if (app) await app.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('Phase D1: MCP servers & marketplace, Skills + $skill composer mention, Rules & memory, and Lifecycle hooks', { timeout: 90_000 }, async () => {
    const http = require('node:http');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-phase-d1-'));
    const profile = path.join(root, 'Profile');
    const repo = path.join(root, 'EcoRepo');
    await fs.mkdir(path.join(repo, '.xratu', 'rules'), { recursive: true });
    await fs.writeFile(path.join(repo, 'AGENTS.md'), '# Agents\nAlways run tests.\n');
    await fs.writeFile(path.join(repo, 'CLAUDE.md'), 'Prefer strict TypeScript.\n');
    await fs.writeFile(
        path.join(repo, '.xratu', 'rules', 'ui.md'),
        '---\ndescription: UI token rules\nglobs: ["src/**/*.tsx"]\n---\nUse design tokens.\n',
    );

    const mcpServer = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (body.method === 'initialize') {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'e2e-d1' });
                res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
            } else if (body.method === 'notifications/initialized') {
                res.writeHead(202); res.end();
            } else if (body.method === 'tools/list') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    jsonrpc: '2.0', id: body.id,
                    result: { tools: [{ name: 'status_check', description: 'Check status', inputSchema: { type: 'object', properties: {} } }] },
                }));
            } else {
                res.writeHead(404); res.end();
            }
        });
    });
    await new Promise((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
    const mcpUrl = `http://127.0.0.1:${mcpServer.address().port}/mcp`;

    let app;
    try {
        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(12_000);
        await page.setViewportSize({ width: 1280, height: 800 });

        const openFolder = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [repo] }, await app.evaluate(({ app }) => app.getPath('home')));
        await openFolder.click();
        await page.locator('.desktop-header-wrap[data-active-project="EcoRepo"]').waitFor();

        // 1. Open Settings -> MCP & marketplace -> add loopback MCP server with Direct proxy routing + connect
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'MCP & marketplace', exact: true }).click();
        await settings.getByRole('button', { name: 'Add server', exact: true }).click();
        await settings.locator('.desktop-eco-editor input[placeholder="context7"]').fill('local-demo');
        await settings.locator('.desktop-eco-editor input[type="url"]').fill(mcpUrl);
        await chooseDropdownOption(page, settings.getByRole('button', { name: 'Proxy routing', exact: true }), 'Direct (bypass proxy)');
        await settings.getByRole('button', { name: 'Save server', exact: true }).click();
        await settings.getByText('local-demo', { exact: true }).waitFor();
        await settings.getByRole('button', { name: 'Restart', exact: true }).click();
        await settings.getByText('status_check', { exact: true }).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d1-mcp-servers-en-1280.png') });
        }

        // Check Marketplace tab shows 2-col cards, accent Curated tag, yellow API Key tag, no domain preview, and Add opens install popup with exact code
        await settings.getByRole('tab', { name: 'Marketplace' }).click();
        await settings.locator('.xratu-market-grid .xratu-market-card').first().waitFor();
        assert.equal(await settings.locator('.xratu-market-card .desktop-eco-endpoint').count(), 0, 'Marketplace cards omit domain/command clutter');
        await settings.locator('.xratu-market-card .xratu-tag-pill.is-curated').first().waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d1-mcp-marketplace-en-1280.png') });
        }
        await settings.getByRole('searchbox', { name: 'Search MCP marketplace…' }).fill('zarinpal');
        await settings.getByText(/zarinpal/i).first().waitFor();
        await settings.locator('.xratu-market-card').first().getByRole('button', { name: 'Add', exact: true }).click();
        const installModal = page.getByRole('dialog', { name: 'Install MCP server', exact: true });
        await installModal.waitFor();
        await installModal.locator('.xratu-mcp-code-block pre').waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d1-mcp-install-modal-en-1280.png') });
        }
        await installModal.getByRole('button', { name: 'Close', exact: true }).click();
        await installModal.waitFor({ state: 'detached' });

        // 2. Skills, rules & hooks -> Create a skill, inspect Rules & save Memory, add & test PreToolUse hook!
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Skills, rules & hooks', exact: true }).click();
        await settings.getByRole('button', { name: 'New skill', exact: true }).click();
        const skillForm = settings.locator('.xratu-plain-stack').filter({ has: page.locator('input[placeholder="code-review"]') }).last();
        assert.equal(await skillForm.evaluate(el => getComputedStyle(el).borderTopWidth), '0px');
        if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, 'new-skill-en-1280.png') });
        await skillForm.locator('input[placeholder="code-review"]').fill('fixture-qa-review');
        await skillForm.locator('input[dir="auto"]').fill('Audit UI and tests');
        await settings.getByRole('button', { name: 'Create skill', exact: true }).click();
        await settings.getByText('$fixture-qa-review', { exact: true }).waitFor();

        await settings.getByRole('tab', { name: 'Instructions' }).click();
        assert.equal(await settings.getByText('Workspace instruction files', { exact: true }).count(), 0);
        assert.equal(await settings.getByRole('textbox', { name: 'Project memory' }).count(), 0);
        assert.equal(await settings.getByRole('textbox', { name: 'Global user memory' }).count(), 0);
        await settings.getByRole('textbox', { name: 'Global instructions' }).fill('Always verify edits with typecheck and tests.');
        await settings.getByRole('button', { name: 'Save instructions', exact: true }).click();
        await page.locator('.desktop-toast').getByText('Global instructions saved.', { exact: true }).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d1-rules-memory-en-1280.png') });
        }

        await settings.getByRole('tab', { name: /Hooks/ }).click();
        await settings.getByRole('button', { name: 'Add hook', exact: true }).click();
        await settings.locator('.desktop-eco-inline-form input[placeholder="npx prettier --write ..."]').fill('node -e "console.error(\'Blocked by D1 hook\'); process.exit(2)"');
        await settings.locator('.desktop-eco-inline-form').getByRole('button', { name: 'Add hook', exact: true }).click();
        await settings.getByRole('button', { name: 'Test', exact: true }).click();
        await settings.getByText(/Blocked · exit 2/).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d1-hooks-en-1280.png') });
        }

        // Switch to Persian RTL to verify Phase D1 Persian localization cleanly
        if (screenshotDirectory) {
            await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'General', exact: true }).click();
            await chooseDropdownOption(page, settings.locator('#settings-language'), 'فارسی');
            const faSettings = page.getByRole('dialog', { name: 'تنظیمات', exact: true });
            await faSettings.locator('.desktop-settings-nav').getByRole('button', { name: 'مهارت ها، قوانین و هوک ها', exact: true }).click();
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d1-ecosystem-fa-1280.png') });
            await faSettings.locator('.desktop-settings-nav').getByRole('button', { name: 'عمومی', exact: true }).click();
            await chooseDropdownOption(page, faSettings.locator('#settings-language'), 'English');
        }

        await page.keyboard.press('Escape');
        await settings.waitFor({ state: 'detached' });

        // 3. Test `$skill` composer mention popup!
        const prompt = page.locator('.desktop-composer textarea');
        await prompt.click();
        await prompt.type('Run $fixture-qa');
        const skillListbox = page.getByRole('listbox', { name: 'Agent skills' });
        await skillListbox.waitFor();
        await skillListbox.getByRole('option', { name: /\$fixture-qa-review/ }).waitFor();
        await prompt.press('Enter');
        assert.equal(await prompt.inputValue(), 'Run $fixture-qa-review ');
    } finally {
        if (app) await app.close();
        await new Promise((resolve) => mcpServer.close(() => resolve()));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('Phase D2: Durable sub-sessions (Agents surface), CLI engines & fallback, custom agent profiles, thread fork/pin/settle, Plan approval card & Add project modal', { timeout: 90_000 }, async () => {
    const http = require('node:http');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-phase-d2-'));
    const profile = path.join(root, 'Profile');
    const reposRoot = path.join(root, 'Repos');
    await fs.mkdir(reposRoot, { recursive: true });

    let chatCalls = 0;
    const mockModel = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            if (req.url === '/v1/models') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ data: [{ id: 'mock-primary' }, { id: 'mock-fallback' }] }));
                return;
            }
            if (req.url === '/v1/chat/completions') {
                chatCalls++;
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user');
                const promptText = typeof lastUser?.content === 'string' ? lastUser.content : '';
                const replyText = promptText.includes('propose a plan')
                    ? '1. Inspect module boundaries.\n2. Update tests.'
                    : promptText.includes('sub-session')
                        ? 'Child sub-session audit complete: zero blockers found.'
                        : `Completed reply #${chatCalls}`;
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: replyText } }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 20 } })}\n\n`);
                res.write('data: [DONE]\n\n');
                res.end();
                return;
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise((resolve) => mockModel.listen(0, '127.0.0.1', resolve));
    const modelBase = `http://127.0.0.1:${mockModel.address().port}/v1`;

    let app;
    try {
        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(15_000);
        await page.setViewportSize({ width: 1280, height: 800 });

        // 1. Add project modal -> Create a brand-new Git repository!
        const addDialog = await openAddProjectModal(page);
        await addDialog.getByRole('tab', { name: 'New repo' }).click();
        await addDialog.getByLabel('Project folder name').fill('orch-demo');
        await addDialog.getByLabel('Parent directory').fill(reposRoot);
        await addDialog.getByRole('button', { name: 'Create & open repo', exact: true }).click();
        await addDialog.waitFor({ state: 'detached' });
        await page.locator('.desktop-header-wrap[data-active-project="orch-demo"]').waitFor();

        // 2. Configure local mock connection + inspect Engines & fallback!
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Xratu connections', exact: true }).click();
        await settings.getByRole('button', { name: 'Add connection', exact: true }).first().click();
        const d2AddModal = page.getByRole('dialog', { name: 'Add connection', exact: true });
        await d2AddModal.locator('#settings-model-endpoint').fill(modelBase);
        await d2AddModal.getByRole('button', { name: 'Find models', exact: true }).click();
        await d2AddModal.getByText(/Model server is reachable/).waitFor();
        await d2AddModal.getByRole('button', { name: 'Save connection', exact: true }).click();
        await d2AddModal.waitFor({ state: 'detached' });
        await page.locator('.desktop-toast').getByText('Connection saved.', { exact: true }).waitFor();

        // Providers settings: verify T3-style split frame, independent multi-engine toggles (zero "Use engine" buttons), + Add provider, and Fallback model
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Providers', exact: true }).click();
        await settings.locator('.desktop-engine-option', { hasText: 'Claude Code CLI' }).click();
        assert.equal(await settings.getByRole('button', { name: 'Use engine', exact: true }).count(), 0, 'No mutually exclusive Use engine button');
        const cliAuthTipBtn = settings.locator('.desktop-engine-runtime .xratu-info-tip-btn[aria-label*="Sign in through the CLI."]');
        await cliAuthTipBtn.hover();
        await page.locator('.xratu-info-tip-pop', { hasText: 'Sign in through the CLI.' }).waitFor();
        await settings.getByRole('heading', { name: 'Claude Code CLI', exact: true }).waitFor();
        await settings.getByText('Codex CLI', { exact: true }).waitFor();
        await settings.getByText('OpenCode CLI', { exact: true }).waitFor();
        await settings.locator('.xratu-add-provider-row').waitFor();
        // Enable BOTH Claude Code CLI and Codex CLI simultaneously!
        const claudeSwitch = settings.getByRole('switch', { name: 'Enable provider: Claude Code CLI', exact: true });
        if ((await claudeSwitch.getAttribute('aria-checked')) !== 'true') {
            await claudeSwitch.click();
            await page.waitForFunction(() => document.querySelector('[aria-label="Enable provider: Claude Code CLI"]')?.getAttribute('aria-checked') === 'true');
        }
        const codexSwitch = settings.getByRole('switch', { name: 'Enable provider: Codex CLI', exact: true });
        if ((await codexSwitch.getAttribute('aria-checked')) !== 'true') {
            await codexSwitch.click();
            await page.waitForFunction(() => document.querySelector('[aria-label="Enable provider: Codex CLI"]')?.getAttribute('aria-checked') === 'true');
        }
        assert.equal(await claudeSwitch.getAttribute('aria-checked'), 'true', 'Claude remains enabled alongside Codex');
        assert.equal(await codexSwitch.getAttribute('aria-checked'), 'true', 'Codex enabled concurrently with Claude');
        // Remove an engine and add it back via + Add provider
        await settings.getByRole('button', { name: 'Remove', exact: true }).click();
        await settings.locator('.desktop-engine-option', { hasText: 'Claude Code CLI' }).waitFor({ state: 'detached' });
        await settings.locator('.xratu-add-provider-row').click();
        await settings.locator('.xratu-add-provider-item', { hasText: 'Claude Code CLI' })
            .getByRole('button', { name: 'Add', exact: true }).click();
        await settings.locator('.desktop-engine-option', { hasText: 'Claude Code CLI' }).waitFor();
        // Re-enable Claude Code CLI so the floating 2-part Model Picker has Xratu + Claude + Codex enabled!
        const claudeSwitchAfter = settings.getByRole('switch', { name: 'Enable provider: Claude Code CLI', exact: true });
        if ((await claudeSwitchAfter.getAttribute('aria-checked')) !== 'true') {
            await claudeSwitchAfter.click();
            await page.locator('.desktop-toast').getByText('Engine settings saved.', { exact: true }).waitFor();
        }
        await settings.getByRole('switch', { name: 'Automatic fallback model', exact: true }).click();
        await settings.getByLabel('Fallback model', { exact: true }).fill('mock-fallback');
        await settings.locator('.preference-section', { hasText: 'Automatic fallback model' }).getByRole('button', { name: 'Save changes', exact: true }).click();
        await page.locator('.desktop-toast').getByText('Fallback model saved.', { exact: true }).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d2-engines-en-1280.png') });
        }

        // Verify bloated Agents & sub-sessions Settings page was removed cleanly (live Sub-sessions panel remains in workbench)
        assert.equal(await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Agents & sub-sessions' }).count(), 0);

        await page.keyboard.press('Escape');
        await settings.waitFor({ state: 'detached' });

        // 3. Plan mode turn -> Interactive Plan Approval Card appears!
        const prompt = page.locator('.desktop-composer textarea');
        await prompt.click();
        await prompt.fill('/plan');
        await prompt.press('Enter');
        await prompt.fill('Please propose a plan for the auth refactor.');
        await prompt.press('Enter');
        await page.getByText('Inspect module boundaries.', { exact: false }).waitFor();
        await page.getByRole('region', { name: 'Plan ready for review' }).waitFor();
        await page.getByRole('button', { name: 'Approve & build plan', exact: true }).waitFor();

        // 4. Right Surface Panel -> Sub-sessions (`Agents`) tab -> Launch durable child sub-session + Report to thread!
        await page.getByRole('button', { name: 'Show right panel', exact: true }).click();
        const panel = page.locator('aside.desktop-surface-panel');
        await panel.waitFor();
        await panel.getByRole('button', { name: /^Agents\b/ }).click();
        await panel.getByRole('button', { name: 'New agent', exact: true }).click();
        await panel.locator('.desktop-subsessions-launcher textarea').fill('Run a focused sub-session audit.');
        await panel.locator('.desktop-subsessions-launcher').getByRole('button', { name: 'Launch agent', exact: true }).click();
        await panel.getByText('Child sub-session audit complete: zero blockers found.', { exact: false }).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d2-subsessions-en-1280.png') });
        }
        await panel.getByRole('button', { name: 'Send report to thread', exact: true }).click();
        await panel.getByText('Reported', { exact: true }).waitFor();

        // 5. Thread lifecycle: Fork from AI message footer icon + verify thread card engine badge + Pin thread via right-click!
        const lastAssistantMsg = page.locator('.desktop-center-pane article.msg.assistant').last();
        await lastAssistantMsg.locator('.msg-footer').scrollIntoViewIfNeeded();
        await lastAssistantMsg.hover();
        await lastAssistantMsg.locator('.msg-footer').getByRole('button', { name: 'Fork thread', exact: true }).click();
        await page.locator('aside.desktop-sidebar .desktop-thread-row').nth(1).waitFor();
        assert.ok(await page.locator('aside.desktop-sidebar .xratu-thread-engine-badge').count() >= 2, 'Sidebar thread cards show engine logo badges');
        const origin = page.getByRole('button', { name: /Forked from/ });
        await origin.waitFor();
        await origin.click();
        await origin.waitFor({ state: 'detached' });
        const firstRow = page.locator('aside.desktop-sidebar .desktop-thread-row').first();
        await firstRow.click({ button: 'right' });
        await page.getByRole('menu').getByRole('menuitem', { name: 'Pin thread', exact: true }).click();
        await page.locator('aside.desktop-sidebar .desktop-thread-row .xratu-thread-pin-icon').first().waitFor();
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Filter & view', exact: true }).click();
        const filterPop = page.getByRole('dialog', { name: 'Filter & view', exact: true });
        await filterPop.waitFor();
        await filterPop.locator('.xratu-picker-manage-row .xratu-picker-project-row').first().click();
        await filterPop.waitFor({ state: 'detached' });
        const clearFilterBtn = page.locator('aside.desktop-sidebar .xratu-sidebar-clear-filter-btn');
        await clearFilterBtn.waitFor();
        await clearFilterBtn.click();
        await clearFilterBtn.waitFor({ state: 'detached' });

        // 6. Persian RTL workbench screenshot with Sub-sessions open
        if (screenshotDirectory) {
            await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
            const enSettings = page.getByRole('dialog', { name: 'Settings', exact: true });
            await enSettings.locator('.desktop-settings-nav').getByRole('button', { name: 'General', exact: true }).click();
            await chooseDropdownOption(page, enSettings.locator('#settings-language'), 'فارسی');
            await page.keyboard.press('Escape');
            await page.getByRole('dialog', { name: 'تنظیمات', exact: true }).waitFor({ state: 'detached' });
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d2-workbench-fa-1280.png') });
        }
    } finally {
        if (app) await app.close();
        await new Promise((resolve) => mockModel.close(() => resolve()));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('subagent groups track concurrent work and open the exact child without losing drafts', { timeout: 70_000 }, async () => {
    const http = require('node:http');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-agents-window-'));
    const checkout = path.join(root, 'Agent fixtures');
    await fs.mkdir(checkout);
    const finishes = new Map();
    const server = http.createServer(async (req, res) => {
        if (req.url === '/v1/models') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
            return;
        }
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
            res.writeHead(404);
            res.end();
            return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        const user = body.messages.filter(message => message.role === 'user').map(message => message.content).join('\n');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const write = (delta, finish_reason = null) => {
            res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
        };
        const finish = text => {
            write({ content: text }, 'stop');
            res.end('data: [DONE]\n\n');
        };
        if (!user.includes('Find the Electron') && user.includes('Earlier thread notes')) {
            finish(`Earlier notes are ready.

${'The workbench keeps test scripts in the repository. '.repeat(100)}`);
        } else if (user.includes('Child check: npm scripts') || user.includes('Child check: Linux setup')) {
            const key = user.includes('Child check: npm scripts') ? 'scripts' : 'linux';
            write({ content: key === 'scripts' ? 'Checking the npm scripts.\n\n' : 'Checking the display requirements.\n\n' });
            finishes.set(key, () => finish(key === 'scripts' ? 'Run `npm run test:electron`.' : 'The window suite needs Xvfb.'));
        } else if (!body.messages.some(message => message.tool_call_id === 'agent-linux')) {
            write({ content: 'I’ll check both in parallel.\n\n' });
            write({ tool_calls: [
                { index: 0, id: 'agent-scripts', type: 'function', function: {
                    name: 'spawn_agent', arguments: JSON.stringify({
                        subagent_type: 'explore', description: 'Check npm test scripts', prompt: 'Child check: npm scripts',
                    }),
                } },
                { index: 1, id: 'agent-linux', type: 'function', function: {
                    name: 'spawn_agent', arguments: JSON.stringify({
                        subagent_type: 'explore', description: 'Inspect Linux window setup', prompt: 'Child check: Linux setup',
                    }),
                } },
            ] }, 'tool_calls');
            res.end('data: [DONE]\n\n');
        } else {
            finish('Both checks are delegated.');
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let app;
    let page;
    try {
        app = await launch(path.join(root, 'Profile'));
        page = await app.firstWindow();
        page.setDefaultTimeout(15_000);
        await page.setViewportSize({ width: 1280, height: 760 });
        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [checkout] }, await app.evaluate(({ app }) => app.getPath('home')));
        await welcomeOpen.click();
        const prompt = page.locator('.desktop-composer textarea');
        await prompt.waitFor();
        const connection = await page.evaluate(endpoint => window.workspace.saveConnection({
            providerId: 'ollama', label: 'Agent fixture', endpoint, model: 'fixture', setActive: true,
        }), `http://127.0.0.1:${server.address().port}/v1`);
        assert.equal(connection.status, 'ok');
        await page.reload();
        const send = page.locator('.desktop-composer').getByRole('button', { name: 'Send message', exact: true });
        await prompt.fill('Earlier thread notes');
        await send.click();
        await page.locator('article.msg.assistant').getByText(/Earlier notes are ready/).waitFor();
        await page.getByRole('button', { name: 'Stop response' }).waitFor({ state: 'detached' });
        await prompt.fill('Find the Electron test commands and the display requirements.');
        await send.click();

        const group = page.locator('article.msg.assistant .desktop-agent-group');
        const toggle = group.locator('.desktop-agent-group-toggle');
        const scripts = group.getByRole('button', { name: /Check npm test scripts/ });
        const linux = group.getByRole('button', { name: /Inspect Linux window setup/ });
        const panel = page.locator('.desktop-surface-panel');
        await group.getByText('2 running', { exact: true }).waitFor();
        if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
        await scripts.getByText('Checking the npm scripts.', { exact: true }).waitFor();
        await linux.getByText('Checking the display requirements.', { exact: true }).waitFor();
        await page.getByText('Both checks are delegated.', { exact: true }).waitFor();
        assert.equal(await group.count(), 1, 'One group belongs to the spawning turn');
        await page.locator('.desktop-transcript-area .messages').evaluate(log => { log.scrollTop = 0; });
        const jump = page.getByRole('button', { name: 'Jump to active agents (2 running)', exact: true });
        await jump.click();
        await waitForFocused(page, toggle);
        await prompt.fill('Keep this parent draft.');
        if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, 'agents-parent-en-1280.png') });

        await scripts.click();
        await panel.locator('.desktop-subsession-log').getByText('Child check: npm scripts', { exact: true }).waitFor();
        assert.equal(await panel.locator('.desktop-subsessions-list').count(), 0);
        assert.equal(await panel.locator('.desktop-subsession-footer .input-bar .composer').count(), 1);
        assert.equal(await panel.locator('.desktop-subsession-footer [role="status"]').count(), 1);
        await panel.locator('.desktop-subsession-log .msg.assistant').first().evaluate(element => { element.style.minHeight = '1000px'; });
        await panel.locator('.desktop-subsession-log').evaluate(element => { element.scrollTop = element.scrollHeight; });
        await panel.getByRole('button', { name: 'Jump to assigned task', exact: true }).click();
        assert.ok(await panel.locator('.desktop-subsession-log').evaluate(element => element.scrollTop < 20));
        await panel.locator('.desktop-subsession-log .msg.assistant').first().evaluate(element => { element.style.minHeight = ''; });
        const childDraft = panel.getByRole('textbox', { name: 'Follow up with this agent…' });
        await childDraft.fill('Keep this child draft.');
        if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, 'agents-child-en-1280.png') });
        await panel.getByRole('button', { name: 'Parent thread', exact: true }).click();
        assert.equal(await prompt.inputValue(), 'Keep this parent draft.');
        await waitForFocused(page, scripts);

        assert.equal((await page.evaluate(() => window.workspace.setLocale('fa'))).status, 'ok');
        await page.reload();
        await page.waitForFunction(() => document.documentElement.dir === 'rtl');
        await group.getByText('۲ در حال کار', { exact: true }).waitFor();
        assert.ok(await group.locator('.desktop-agent-row').evaluateAll(rows => rows.length === 2 && rows.every(row =>
            row.querySelector('.desktop-agent-state').getBoundingClientRect().left >=
            row.querySelector('.desktop-agent-row-copy').getBoundingClientRect().right,
        )));
        for (const width of [430, 1280]) {
            await page.setViewportSize({ width, height: 760 });
            await group.scrollIntoViewIfNeeded();
            await linux.getByText('Checking the display requirements.', { exact: true }).waitFor();
            if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, `agents-parent-fa-${width}.png`) });
            await scripts.click();
            await panel.locator('.desktop-subsession-log').getByText('Child check: npm scripts', { exact: true }).waitFor();
            await panel.getByText('Checking the npm scripts.', { exact: true }).waitFor();
            assert.ok(await panel.locator('.desktop-subsession-footer .composer').evaluate(card => {
                const input = card.querySelector('textarea');
                const textLeft = input.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(input).paddingLeft);
                return textLeft >= card.querySelector('.send-btn').getBoundingClientRect().right;
            }), 'The RTL send button has its own space beside a left-to-right draft');
            if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, `agents-child-fa-${width}.png`) });
            await panel.getByRole('button', { name: 'گفتگوی اصلی', exact: true }).click();
        }
        assert.equal((await page.evaluate(() => window.workspace.setLocale('en'))).status, 'ok');
        await page.reload();
        await group.getByText('2 running', { exact: true }).waitFor();

        await toggle.click();
        await scripts.waitFor({ state: 'hidden' });
        finishes.get('scripts')();
        await group.getByText('1 running · 1 complete', { exact: true }).waitFor();
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        await toggle.click();
        await scripts.click();
        assert.equal(await childDraft.inputValue(), 'Keep this child draft.');
        await panel.getByRole('button', { name: 'Send report to thread', exact: true }).click();
        await panel.getByText('Reported', { exact: true }).waitFor();
        await panel.getByRole('button', { name: 'Parent thread', exact: true }).click();
        const report = page.locator('article.msg.assistant').filter({
            has: page.getByText('Check npm test scripts', { exact: true }),
            hasNot: page.locator('.desktop-agent-group'),
        });
        await report.waitFor();
        assert.match(await report.innerText(), /npm run test:electron/);
        assert.doesNotMatch(await report.innerText(), /session_id:/);

        await page.setViewportSize({ width: 430, height: 760 });
        await group.scrollIntoViewIfNeeded();
        if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, 'agents-parent-en-430.png') });
        await linux.click();
        await panel.locator('.desktop-subsession-log').getByText('Child check: Linux setup', { exact: true }).waitFor();
        assert.ok(await panel.evaluate(element => element.scrollWidth <= element.clientWidth));
        if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, 'agents-child-en-430.png') });
        await childDraft.fill('Include the headless flag.');
        await childDraft.press('Enter');
        await panel.locator('.desktop-subsession-status').getByText('Instruction queued', { exact: true }).waitFor();
        await page.waitForFunction(() => document.querySelector('.desktop-subsession-footer textarea')?.value === '');
        await panel.getByRole('button', { name: 'Stop agent', exact: true }).click();
        await panel.locator('.desktop-subsession-status').getByText('Stopped', { exact: true }).waitFor();
        await panel.getByRole('button', { name: 'Parent thread', exact: true }).click();
        await group.getByText('1 complete · 1 stopped', { exact: true }).waitFor();

        assert.equal((await page.evaluate(() => window.workspace.setLocale('fa'))).status, 'ok');
        await page.reload();
        await page.waitForFunction(() => document.documentElement.dir === 'rtl');
        await group.getByText('۱ تمام شده · ۱ متوقف شده', { exact: true }).waitFor();
        await toggle.click();
        assert.ok(await group.locator('.desktop-agent-row').evaluateAll(rows => rows.length === 2 && rows.every(row =>
            row.querySelector('.desktop-agent-state').getBoundingClientRect().left >=
            row.querySelector('.desktop-agent-row-copy').getBoundingClientRect().right,
        )));
        for (const width of [430, 1280]) {
            await page.setViewportSize({ width, height: 760 });
            await group.scrollIntoViewIfNeeded();
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
            if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, `agents-settled-parent-fa-${width}.png`) });
            await scripts.click();
            await panel.locator('.desktop-subsession-log').getByText('Child check: npm scripts', { exact: true }).waitFor();
            await panel.getByText('گزارش شد', { exact: true }).waitFor();
            if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, `agents-settled-child-fa-${width}.png`) });
            await panel.getByRole('button', { name: 'گفتگوی اصلی', exact: true }).click();
        }
    } catch (error) {
        if (page && screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'agents-window-failure.png') }).catch(() => undefined);
        }
        throw error;
    } finally {
        if (app) await app.close();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('Phase D3: Dual USD+Toman usage ledger, Shared live browser, Pull requests, SHA-256 Downloads, Scheduled routines & Desktop resilience', { timeout: 100_000 }, async () => {
    const http = require('node:http');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-phase-d3-'));
    const profile = path.join(root, 'Profile');
    const repo = path.join(root, 'WorkflowRepo');
    await fs.mkdir(repo, { recursive: true });
    await fs.writeFile(path.join(repo, 'README.md'), '# Workflow Repo\n', 'utf8');

    const downloadBody = Buffer.from('xratu-desktop-phase-d3-verified-artifact\n', 'utf8');
    const downloadSha = createHash('sha256').update(downloadBody).digest('hex');
    const browserOutputs = new Map();
    const browserCompleted = Promise.withResolvers();
    const browserCalls = [
        ['browser_open', () => ({ url: `${baseUrl}/demo.html` })],
        ['browser_status', () => ({})],
        ['browser_snapshot', () => ({})],
        ['browser_resize', () => ({ width: 680, height: 420 })],
        ['browser_click', () => ({ locator: '#counter' })],
        ['browser_evaluate', () => ({ expression: 'document.querySelector("#counter").textContent' })],
        ['browser_screenshot', () => ({})],
    ];

    const mockServer = http.createServer((req, res) => {
        const chunks = [];
        const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            if (pathname === '/v1/models') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }));
                return;
            }
            if (pathname === '/v1/chat/completions') {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                const request = JSON.parse(Buffer.concat(chunks));
                if (request.messages.some(message => message.role === 'user' && typeof message.content === 'string'
                    && message.content.startsWith('Exercise browser bridge'))) {
                    const previous = request.messages.filter(message => message.role === 'tool' && message.tool_call_id?.startsWith('browser-render-'));
                    if (previous.length) {
                        const last = previous.at(-1);
                        browserOutputs.set(last.tool_call_id, JSON.stringify(last.content));
                    }
                    const next = browserCalls[previous.length];
                    const choice = next ? {
                        delta: { tool_calls: [{ index: 0, id: `browser-render-${previous.length}`, type: 'function',
                            function: { name: next[0], arguments: JSON.stringify(next[1]()) } }] },
                        finish_reason: 'tool_calls',
                    } : { delta: { content: 'Browser bridge exercised.' }, finish_reason: 'stop' };
                    res.end(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`);
                    if (!next) browserCompleted.resolve();
                    return;
                }
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Phase D3 usage turn recorded cleanly.' } }] })}\n\n`);
                res.write(`data: ${JSON.stringify({
                    choices: [{ delta: {}, finish_reason: 'stop' }],
                    usage: {
                        prompt_tokens: 4000,
                        completion_tokens: 1000,
                        prompt_tokens_details: { cached_tokens: 500 },
                    },
                })}\n\n`);
                res.write('data: [DONE]\n\n');
                res.end();
                return;
            }
            if (pathname === '/demo.html') {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end('<!doctype html><html><head><title>Xratu Live Preview</title><style>body{font-family:sans-serif;background:#0f172a;color:#e2e8f0;padding:32px}h1{color:#2dd4bf}</style></head><body><h1>Hello Shared Browser</h1><p>Sandboxed ephemeral preview active.</p><button id="counter" onclick="this.textContent = Number(this.textContent) + 1">0</button></body></html>');
                return;
            }
            if (pathname === '/download/hello.txt') {
                res.writeHead(200, {
                    'Content-Type': 'text/plain; charset=utf-8',
                    'Content-Length': String(downloadBody.length),
                });
                res.end(downloadBody);
                return;
            }
            if (pathname === '/repos/acme/xratu-demo/pulls/42') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    title: 'Add Phase D3 browser and PR monitor',
                    state: 'open',
                    draft: false,
                    merged: false,
                    mergeable: true,
                    review_decision: 'APPROVED',
                    user: { login: 'hosuh' },
                    head: { ref: 'feat/phase-d3', sha: 'deadbeef1234' },
                    base: { ref: 'main' },
                }));
                return;
            }
            if (pathname === '/repos/acme/xratu-demo/commits/deadbeef1234/check-runs') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    check_runs: [
                        { name: 'ci/typecheck-and-tests', status: 'completed', conclusion: 'success', html_url: 'https://github.com/acme/xratu-demo/runs/1' },
                    ],
                }));
                return;
            }
            if (pathname === '/repos/acme/xratu-demo/issues/42/comments') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify([
                    {
                        id: 901,
                        body: 'Looks clean - ready once CI finishes.',
                        created_at: '2026-04-01T10:00:00Z',
                        updated_at: '2026-04-01T10:00:00Z',
                        user: { login: 'reviewer' },
                        html_url: 'https://github.com/acme/xratu-demo/pull/42#issuecomment-901',
                    },
                ]));
                return;
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${mockServer.address().port}`;

    let app;
    try {
        app = await launch(profile, { XRATU_GITHUB_API_BASE: baseUrl });
        const page = await app.firstWindow();
        page.setDefaultTimeout(15_000);
        await page.setViewportSize({ width: 1280, height: 800 });

        // 1. Open project folder & connect mock model (gpt-4o-mini) -> run one turn to record usage!
        const openFolder = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [repo] }, await app.evaluate(({ app }) => app.getPath('home')));
        await openFolder.click();
        await page.locator('.desktop-header-wrap[data-active-project="WorkflowRepo"]').waitFor();

        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Xratu connections', exact: true }).click();
        await settings.getByRole('button', { name: 'Add connection', exact: true }).first().click();
        const d3AddModal = page.getByRole('dialog', { name: 'Add connection', exact: true });
        await d3AddModal.locator('#settings-model-endpoint').fill(`${baseUrl}/v1`);
        await d3AddModal.getByRole('button', { name: 'Find models', exact: true }).click();
        await d3AddModal.getByText(/Model server is reachable/).waitFor();
        await d3AddModal.getByRole('button', { name: 'Save connection', exact: true }).click();
        await d3AddModal.waitFor({ state: 'detached' });
        await page.locator('.desktop-toast').getByText('Connection saved.', { exact: true }).waitFor();

        // 2. Desktop resilience toggles in Settings -> General
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'General', exact: true }).click();
        const keepAwakeSwitch = settings.getByRole('switch', { name: 'Keep system awake while working', exact: true });
        assert.equal(await keepAwakeSwitch.getAttribute('aria-checked'), 'true');
        await keepAwakeSwitch.click();
        await page.waitForFunction(() => document.querySelector('[aria-label="Keep system awake while working"]')?.getAttribute('aria-checked') === 'false');
        await keepAwakeSwitch.click();
        await page.waitForFunction(() => document.querySelector('[aria-label="Keep system awake while working"]')?.getAttribute('aria-checked') === 'true');

        await page.keyboard.press('Escape');
        await settings.waitFor({ state: 'detached' });

        // Send a turn so UsageLedger records gpt-4o-mini tokens + USD spend
        const prompt = page.locator('.desktop-composer textarea');
        await prompt.click();
        await prompt.fill('Record Phase D3 usage');
        await prompt.press('Enter');
        await page.getByText('Phase D3 usage turn recorded cleanly.', { exact: true }).waitFor();

        // 3. Dedicated bottom-left Usage & spend modal shows the recorded turn.
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Usage & spend', exact: true }).click();
        const usageDialog = page.getByRole('dialog', { name: 'Usage & spend', exact: true });
        await usageDialog.waitFor();
        await usageDialog.locator('.usage-model-list').getByText('gpt-4o-mini', { exact: true }).waitFor();
        assert.equal(await usageDialog.getByText('Iranian gateway Toman rates', { exact: true }).count(), 0);
        assert.equal(await usageDialog.getByRole('button', { name: 'Clear usage history', exact: true }).count(), 0);
        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d3-usage-en-1280.png') });
        }
        await page.keyboard.press('Escape');
        await usageDialog.waitFor({ state: 'detached' });

        // 4. Settings -> Scheduled tasks (Routines): create & Run now!
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        await settings.waitFor();
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Scheduled tasks', exact: true }).click();
        await settings.getByRole('button', { name: 'New task', exact: true }).click();
        await settings.getByLabel('Task title').fill('Nightly audit');
        await settings.getByLabel('Prompt to run').fill('Check repository health and summarize.');
        await settings.getByRole('button', { name: 'Create task', exact: true }).click();
        await settings.getByText('Nightly audit', { exact: true }).waitFor();
        await settings.getByRole('button', { name: 'Run now', exact: true }).click();
        await settings.getByText('Last run', { exact: false }).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d3-routines-en-1280.png') });
        }

        await page.keyboard.press('Escape');
        await settings.waitFor({ state: 'detached' });

        // 5. Right Surface Panel -> Shared live Browser!
        await page.getByRole('button', { name: 'Show right panel', exact: true }).click();
        const panel = page.locator('aside.desktop-surface-panel');
        await panel.waitFor();
        await panel.getByRole('button', { name: /Browser/ }).click();
        await panel.locator('.desktop-browser-address').fill(`${baseUrl}/demo.html`);
        await panel.getByRole('button', { name: 'Go', exact: true }).click();
        await panel.locator('.desktop-browser-title', { hasText: 'Xratu Live Preview' }).waitFor();
        await panel.locator('.desktop-browser-frame-wrap img').waitFor();
        const browserTurn = await page.evaluate(async (endpoint) => {
            const { snapshot } = await window.workspace.read();
            const project = snapshot.projects.find(item => item.name === 'WorkflowRepo');
            return window.workspace.startTurn({
                projectId: project.id, sessionId: project.sessionId, runId: crypto.randomUUID(),
                endpoint, model: 'gpt-4o-mini', prompt: 'Exercise browser bridge', mode: 'full',
            });
        }, `${baseUrl}/v1`);
        assert.equal(browserTurn.status, 'thread');
        await browserCompleted.promise;
        assert.equal(browserOutputs.size, browserCalls.length);
        assert.doesNotMatch([...browserOutputs.values()].join('\n'), /Browser error:/);
        assert.match(browserOutputs.get('browser-render-2'), /Hello Shared Browser/);
        assert.match(browserOutputs.get('browser-render-3'), /680/);
        assert.equal(JSON.parse(browserOutputs.get('browser-render-5')), '1');
        assert.match(browserOutputs.get('browser-render-6'), /Captured browser screenshot/);
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d3-browser-en-1280.png') });
        }

        // 6. Pull requests centered popup (from bottom-left sidebar, NOT right sidebar): list -> click PR -> details in same popup + PR controls in Workspace Context Card!
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Pull requests', exact: true }).click();
        const prDialog = page.getByRole('dialog', { name: 'Pull requests', exact: true });
        await prDialog.waitFor();
        await prDialog.locator('.desktop-pr-link-bar input').fill('https://github.com/acme/xratu-demo/pull/42');
        await prDialog.getByRole('button', { name: 'Link PR', exact: true }).click();
        const prCard = prDialog.locator('.xratu-pr-list-item', { hasText: 'Add Phase D3 browser and PR monitor' });
        await prCard.waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d3-pr-popup-list-en-1280.png') });
        }
        await prCard.click();
        await prDialog.getByText('Approved', { exact: true }).waitFor();
        await prDialog.getByText('ci/typecheck-and-tests', { exact: true }).waitFor();
        await prDialog.getByText('Looks clean - ready once CI finishes.', { exact: true }).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d3-pr-popup-detail-en-1280.png') });
        }
        await prDialog.getByRole('button', { name: 'All pull requests', exact: true }).click();
        await prCard.waitFor();
        await page.keyboard.press('Escape');
        await prDialog.waitFor({ state: 'detached' });

        // Verify PR controls also live in Workspace Context Card (top-right dropdown)
        await page.getByRole('button', { name: 'Workspace actions', exact: true }).click();
        const wsCardPr = page.getByRole('dialog', { name: 'Workspace actions', exact: true });
        await wsCardPr.waitFor();
        await wsCardPr.getByRole('region', { name: 'Pull requests', exact: true }).waitFor();
        await wsCardPr.getByText('#42', { exact: false }).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d3-workspace-card-prs-en-1280.png') });
        }
        await page.keyboard.press('Escape');
        await wsCardPr.waitFor({ state: 'detached' });

        // 7. Bottom-left Downloads icon -> standalone Downloads modal -> start SHA-256 verified download!
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Downloads', exact: true }).click();
        const dlDialog = page.getByRole('dialog', { name: 'Downloads', exact: true });
        await dlDialog.waitFor();
        await dlDialog.getByRole('button', { name: 'New download', exact: true }).first().click();
        await dlDialog.getByLabel('File URL (HTTP/HTTPS)').fill(`${baseUrl}/download/hello.txt`);
        await dlDialog.getByRole('button', { name: 'SHA-256', exact: true }).click();
        await dlDialog.getByLabel('Expected SHA-256 (optional)').fill(downloadSha);
        await dlDialog.getByRole('button', { name: 'Start download', exact: true }).click();
        await dlDialog.getByText('hello.txt', { exact: true }).waitFor();
        await dlDialog.getByText('Completed', { exact: true }).waitFor();
        await dlDialog.getByText(/SHA-256/).waitFor();
        await page.keyboard.press('Escape');
        await dlDialog.waitFor({ state: 'detached' });

        // 8. Persian RTL screenshot with Phase D3 surfaces open
        if (screenshotDirectory) {
            await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
            const enSettings = page.getByRole('dialog', { name: 'Settings', exact: true });
            await enSettings.locator('.desktop-settings-nav').getByRole('button', { name: 'General', exact: true }).click();
            await chooseDropdownOption(page, enSettings.locator('#settings-language'), 'فارسی');
            await page.keyboard.press('Escape');
            await page.getByRole('dialog', { name: 'تنظیمات', exact: true }).waitFor({ state: 'detached' });
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-d3-workbench-fa-1280.png') });
        }
    } finally {
        if (app) await app.close();
        await new Promise((resolve) => mockServer.close(() => resolve()));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('Phase E: Xratu visual identity, spacious left sidebar, translucent Add Project modal, calm stop UX, NewTabPanel surface picker & Settings Studio', { timeout: 110_000 }, async () => {
    const http = require('node:http');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-phase-e-'));
    const profile = path.join(root, 'Profile');
    const repo = path.join(root, 'Terminal Game');
    await fs.mkdir(path.join(repo, '.xratu', 'skills', 'calm-ui'), { recursive: true });
    await fs.writeFile(path.join(repo, 'README.md'), '# Terminal Game\nPhase E visual polish test repo.\n', 'utf8');
    await fs.writeFile(
        path.join(repo, '.xratu', 'skills', 'calm-ui', 'SKILL.md'),
        '---\nname: calm-ui\ndescription: Keep desktop surfaces calm, warm, and free of harsh edges.\n---\nUse Xratu design tokens and quiet status cues.\n',
        'utf8',
    );
    const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Xratu E2E',
        GIT_AUTHOR_EMAIL: 'e2e@xratu.local',
        GIT_COMMITTER_NAME: 'Xratu E2E',
        GIT_COMMITTER_EMAIL: 'e2e@xratu.local',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    };
    execFileSync('git', ['init', '-b', 'main', repo], { env: gitEnv, windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Xratu E2E'], { env: gitEnv, windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'e2e@xratu.local'], { env: gitEnv, windowsHide: true });
    execFileSync('git', ['-C', repo, 'add', '.'], { env: gitEnv, windowsHide: true });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'Initial commit'], { env: gitEnv, windowsHide: true });

    const openStreams = new Set();
    const mockModel = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            if (req.url === '/v1/models') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }));
                return;
            }
            if (req.url === '/v1/chat/completions') {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                const promptText = (body.messages || [])
                    .filter((m) => m.role === 'user')
                    .map((m) => (typeof m.content === 'string'
                        ? m.content
                        : Array.isArray(m.content)
                            ? m.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
                            : ''))
                    .join('\n');
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                if (promptText.includes('slow-stop-test')) {
                    openStreams.add(res);
                    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Starting a careful review of the game loop…\n\n' } }] })}\n\n`);
                    res.on('close', () => {
                        openStreams.delete(res);
                        if (!res.writableEnded) res.end();
                    });
                    return;
                }
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'All systems calm and ready.' } }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 12 } })}\n\n`);
                res.write('data: [DONE]\n\n');
                res.end();
                return;
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise((resolve) => mockModel.listen(0, '127.0.0.1', resolve));
    const modelBase = `http://127.0.0.1:${mockModel.address().port}/v1`;

    let app;
    try {
        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(15_000);
        await page.setViewportSize({ width: 1280, height: 800 });

        const openFolder = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [repo] }, await app.evaluate(({ app }) => app.getPath('home')));
        await openFolder.click();
        await page.locator('.desktop-header-wrap[data-active-project="Terminal Game"]').waitFor();

        // 1. Spacious redesigned Left Sidebar (default 256px) + solid translucent Add Project modal
        const sidebarBox = await page.locator('aside.desktop-sidebar').boundingBox();
        assert.ok(sidebarBox && sidebarBox.width >= 245, `Expected spacious left sidebar >= 245px, got ${sidebarBox?.width}`);

        const addDialog = await openAddProjectModal(page);
        const addModalAlpha = await addDialog.evaluate((el) => {
            const ctx = document.createElement('canvas').getContext('2d');
            ctx.clearRect(0, 0, 1, 1);
            ctx.fillStyle = getComputedStyle(el).backgroundColor;
            ctx.fillRect(0, 0, 1, 1);
            return ctx.getImageData(0, 0, 1, 1).data[3] / 255;
        });
        assert.ok(addModalAlpha >= 0.6 && addModalAlpha < 0.9, `Add project modal uses a readable translucent fill (alpha=${addModalAlpha})`);
        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-add-project-en-1280.png') });
        }
        await page.keyboard.press('Escape');
        await addDialog.waitFor({ state: 'detached' });

        // 2. Xratu NewTabPanel aesthetic in Right Surface Panel
        await page.getByRole('button', { name: 'Show right panel', exact: true }).click();
        const panel = page.locator('aside.desktop-surface-panel');
        await panel.waitFor();
        await panel.locator('.new-tab-pane.desktop-surface-picker').waitFor();
        assert.ok(await panel.locator('.new-tab-choice.desktop-surface-picker-item').count() >= 5, 'Xratu picker displays tactile surface cards');
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-surface-picker-en-1280.png') });
        }
        // Open sleek unified Browser tab and verify warm empty state with quick localhost button
        await panel.getByRole('button', { name: /Browser/ }).click();
        await panel.getByRole('button', { name: 'Open localhost:3000', exact: true }).waitFor();

        // 3. Redesigned Settings Studio: breadcrumb, General, Chat, Diffs & PR, Keybindings, Engines, Skills, Browser, Worktrees, Maintenance
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
        await settings.waitFor();
        await settings.locator('.desktop-settings-title', { hasText: 'General' }).waitFor();
        const settingsSearch = settings.locator('.desktop-settings-search input');
        await settingsSearch.fill('nonexistent-preference');
        await settings.locator('.desktop-settings-nav .settings-empty-state')
            .getByRole('button', { name: 'Clear search', exact: true }).click();
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Providers' }).click();
        await settings.locator('.settings-empty-state')
            .getByRole('button', { name: 'Add connection', exact: true }).click();
        await settings.getByRole('heading', { name: 'Xratu connections', exact: true }).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-settings-general-en-1280.png') });
        }

        // Connect mock model so we can test calm stop turn + fallback
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Xratu connections', exact: true }).click();
        await settings.getByRole('button', { name: 'Add connection', exact: true }).first().click();
        const eAddModal = page.getByRole('dialog', { name: 'Add connection', exact: true });
        await eAddModal.locator('#settings-model-endpoint').fill(modelBase);
        await eAddModal.getByRole('button', { name: 'Find models', exact: true }).click();
        await eAddModal.getByText(/Model server is reachable/).waitFor();
        await eAddModal.getByRole('button', { name: 'Save connection', exact: true }).click();
        await eAddModal.waitFor({ state: 'detached' });
        await page.locator('.desktop-toast').getByText('Connection saved.', { exact: true }).waitFor();

        // Chat settings (new page + visual segmented controls + moved conversation layout/typography + real persisted preferences)
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Chat', exact: true }).click();
        await settings.locator('.desktop-settings-title', { hasText: 'Chat' }).waitFor();
        await settings.locator('#chat-followup-behavior').getByRole('radio', { name: 'Steer immediately', exact: true }).click();
        await settings.locator('#chat-reply-language').getByRole('radio', { name: 'English', exact: true }).click();
        assert.equal(await settings.locator('#chat-tool-display').count(), 0);
        await settings.locator('#chat-add-model-context').click();
        await settings.locator('.xratu-picker-shell').waitFor();
        await settings.locator('.xratu-picker-shell .model-list .model-row').first().click();
        await settings.locator('.xratu-per-model-ctx-row').first().waitFor();
        await chooseDropdownOption(page, settings.locator('.xratu-per-model-ctx-row .dropdown-trigger').first(), '200k');
        await settings.locator('#chat-auto-compact').getByRole('radio', { name: '75%', exact: true }).click();
        await settings.locator('#appearance-text-size').waitFor();
        await settings.locator('#appearance-code-size').waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-settings-chat-en-1280.png') });
        }

        // Diffs & pull requests (visual Unified vs Split wireframe tiles)
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Diffs & pull requests', exact: true }).click();
        await settings.locator('#diffs-default-layout').getByRole('radio', { name: 'Split', exact: true }).click();
        await settings.getByRole('switch', { name: 'Hide whitespace changes by default', exact: true }).click();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-settings-diffs-en-1280.png') });
        }

        // Keybindings (searchable + real custom shortcut recording + conflict detection + persistence)
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Keybindings', exact: true }).click();
        await settings.getByRole('searchbox', { name: 'Filter shortcuts…' }).fill('sidebar');
        const sidebarKbRow = settings.locator('.xratu-keybinding-row', { hasText: 'Toggle left sidebar' });
        await sidebarKbRow.waitFor();
        await sidebarKbRow.locator('.xratu-kb-trigger').click();
        await sidebarKbRow.getByText('Press keys…', { exact: true }).waitFor();
        await page.keyboard.press('Control+Shift+L');
        await sidebarKbRow.locator('.xratu-keycap', { hasText: /^L$/ }).waitFor();
        // Verify conflict detection when trying to assign an existing shortcut (Ctrl+K)
        await sidebarKbRow.locator('.xratu-kb-trigger').click();
        await page.keyboard.press('Control+k');
        await settings.locator('.xratu-kb-conflict').waitFor();
        await settings.locator('.xratu-kb-conflict').getByRole('button', { name: 'Cancel', exact: true }).click();
        await settings.getByRole('searchbox', { name: 'Filter shortcuts…' }).fill('');
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-settings-keybindings-en-1280.png') });
        }

        // Providers follows T3 Providers: runtime fields alongside the selected engine
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Providers', exact: true }).click();
        await settings.locator('.desktop-engine-option', { hasText: 'Claude Code CLI' }).waitFor();
        assert.equal(await settings.locator('.desktop-engine-runtime input').count(), 0, 'Built-in engine offers connections instead of CLI overrides');
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-settings-engines-en-1280.png') });
        }
        await settings.locator('.desktop-engine-option', { hasText: 'Claude Code CLI' }).click();
        await settings.locator('#engine-path-claude').waitFor();
        assert.equal(await settings.getByRole('button', { name: 'Configure', exact: true }).count(), 0);
        await settings.locator('#engine-path-claude').fill(process.platform === 'win32' ? 'C:\\Tools\\Claude Code\\claude.exe' : '/opt/Claude Code/claude');
        await settings.locator('#engine-model-claude').fill('fixture-claude-model');
        await settings.locator('.desktop-engine-option', { hasText: 'Codex CLI' }).click();
        await settings.getByRole('heading', { name: 'Codex CLI', exact: true }).waitFor();
        await verifySettingsLayout(page, 'en', 'engines');
        assert.equal(await settings.locator('#engine-path-claude').count(), 0);
        await settings.locator('.desktop-engine-option', { hasText: 'Claude Code CLI' }).click();
        assert.equal(await settings.locator('#engine-model-claude').inputValue(), 'fixture-claude-model', 'Switching engine inspection preserves drafts');
        await settings.locator('.desktop-engine-runtime').getByRole('button', { name: 'Save changes', exact: true }).click();
        await page.locator('.desktop-toast').getByText('Engine settings saved.', { exact: true }).waitFor();
        assert.equal((await page.evaluate(() => window.workspace.read())).snapshot.engineConfig.cliModels.claude, 'fixture-claude-model');

        // Skills, rules & hooks (search, switches)
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Skills, rules & hooks', exact: true }).click();
        await settings.getByText('$calm-ui', { exact: true }).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-settings-skills-en-1280.png') });
        }
        await settings.getByRole('searchbox', { name: 'Filter skills by name or description…' }).fill('calm');
        await settings.getByText('$calm-ui', { exact: true }).waitFor();

        // Browser settings (visual viewport wireframe tiles)
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Browser', exact: true }).click();
        await settings.locator('#browser-default-viewport').getByRole('radio', { name: 'Mobile (390×844)', exact: true }).click();
        await settings.locator('#browser-default-viewport').getByRole('radio', { name: 'Desktop (1280×800)', exact: true }).click();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-settings-browser-en-1280.png') });
        }

        // Worktrees settings (prefix persistence + live branch preview + active worktree list)
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Worktrees', exact: true }).click();
        await settings.locator('#worktree-branch-prefix').fill('dev');
        await settings.locator('.xratu-branch-preview', { hasText: 'dev/fix-auth' }).waitFor();
        await settings.getByRole('button', { name: 'Save changes', exact: true }).click();
        await page.waitForFunction(async () => (await window.workspace.read()).snapshot.desktopPrefs?.worktreeBranchPrefix === 'dev');
        await settings.getByText('Primary', { exact: true }).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-settings-worktrees-en-1280.png') });
        }

        // Maintenance & about
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Maintenance & about', exact: true }).click();
        await settings.getByText('Xratu 0.1.6', { exact: true }).waitFor();

        // Verify desktopPrefs persisted cleanly to projects.json
        const persisted = JSON.parse(await fs.readFile(path.join(profile, 'projects.json'), 'utf8'));
        assert.equal(persisted.desktopPrefs.followUpBehavior, 'steer');
        assert.equal(persisted.desktopPrefs.modelContextOverrides.length, 1);
        assert.equal(persisted.desktopPrefs.modelContextOverrides[0].contextWindow, 200000);
        assert.equal(persisted.desktopPrefs.autoCompactThreshold, 75);
        assert.equal(persisted.desktopPrefs.diffLayout, 'split');
        assert.equal(persisted.desktopPrefs.diffHideWhitespace, true);
        assert.equal(persisted.desktopPrefs.worktreeBranchPrefix, 'dev');
        assert.equal(persisted.desktopPrefs.browserDefaultViewport, 'desktop');
        assert.equal(persisted.desktopPrefs.keybindings.sidebar, 'Mod+Shift+L');

        await page.keyboard.press('Escape');
        await settings.waitFor({ state: 'detached' });

        // 4. Calm stop UX: stopped turn shows soft toast, ZERO inline noise & ZERO red error banners
        const prompt = page.locator('.desktop-composer textarea');
        await prompt.click();
        await prompt.fill('Run slow-stop-test now');
        await prompt.press('Enter');
        await page.getByText('Starting a careful review of the game loop…', { exact: true }).waitFor();
        await page.getByRole('button', { name: 'Stop response', exact: true }).click();
        await page.locator('.desktop-toast', { hasText: 'Response stopped.' }).waitFor();
        await page.getByRole('button', { name: 'Stop response', exact: true }).waitFor({ state: 'detached' });
        assert.equal(await page.locator('.desktop-turn-quiet-note').count(), 0, 'Stopped turn removes unnecessary inline notice');
        assert.equal(await page.locator('.msg-error-text').count(), 0, 'Stopped turn produces zero harsh red error banners');
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-workbench-en-1280.png') });
        }

        // 4b. No project (Scratch chat) option via Add project modal
        await openAddProjectModal(page);
        await addDialog.getByRole('tab', { name: 'No project' }).click();
        await addDialog.getByRole('button', { name: 'Start scratch chat', exact: true }).click();
        await addDialog.waitFor({ state: 'detached' });
        await page.locator('.desktop-header-wrap[data-active-project="No project"]').waitFor();
        await page.locator('aside.desktop-sidebar .desktop-thread-row', { hasText: 'Terminal Game' }).locator('.xratu-thread-card-btn').click();
        await page.locator('.desktop-header-wrap[data-active-project="Terminal Game"]').waitFor();

        // 5. Persian RTL (Wide 1280px & Narrow 430px) visual QA captures
        if (screenshotDirectory) {
            await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
            await settings.waitFor();
            await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'General', exact: true }).click();
            await chooseDropdownOption(page, settings.locator('#settings-language'), 'فارسی');
            const faSettings = page.getByRole('dialog', { name: 'تنظیمات', exact: true });
            await faSettings.locator('.desktop-settings-nav').getByRole('button', { name: 'گفتگو', exact: true }).click();
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-settings-chat-fa-1280.png') });
            await faSettings.locator('.desktop-settings-nav').getByRole('button', { name: 'ارائه دهندگان', exact: true }).click();
            await faSettings.locator('.desktop-engine-option', { hasText: 'Codex CLI' }).click();
            await verifySettingsLayout(page, 'fa', 'engines');
            await page.keyboard.press('Escape');
            await faSettings.waitFor({ state: 'detached' });
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-workbench-fa-1280.png') });
            await page.setViewportSize({ width: 430, height: 820 });
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-e-narrow-fa-430.png') });
        }
    } finally {
        for (const stream of openStreams) {
            if (!stream.writableEnded) stream.end();
        }
        if (app) await app.close();
        await new Promise((resolve) => mockModel.close(() => resolve()));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});


test('Phase F: unified themes, blurred ambient wallpapers, fixed monochrome brand anchor, refined light mode & T3-grade chat links + sandboxed HTML rendering', { timeout: 140_000 }, async () => {
    const http = require('node:http');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-phase-f-'));
    const repo = path.join(root, 'Studio App');
    const profile = path.join(root, 'Profile');
    await fs.mkdir(repo, { recursive: true });
    await fs.writeFile(path.join(repo, 'README.md'), '# Studio App\nClean unified themes and T3-grade rendering.\n');

    const richMarkdownReply = [
        'Here is your interactive dashboard summary:',
        '',
        '- Docs: [Xratu Guide](https://xratu.example/docs)',
        '- Local file: [README.md](README.md#L1-L2)',
        '',
        '> [!TIP]',
        '> Click any file chip to open it in the right panel.',
        '',
        '| Finding | What I observed |',
        '| --- | --- |',
        '| Links | The more detailed observations still take up half the table. |',
        '',
        '```html',
        '<div style="padding:14px;border-radius:10px;background:var(--card);border:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;">',
        '  <div><strong style="font-size:15px;">Unified Theme Metrics</strong><div style="font-size:12px;color:var(--muted-foreground);margin-top:2px;">Live sandboxed preview</div></div>',
        '  <span style="padding:4px 10px;border-radius:999px;background:var(--accent);color:var(--accent-foreground);font-weight:600;font-size:12px;">99.4% OK</span>',
        '</div>',
        '```',
    ].join('\n');

    const mockModel = http.createServer((req, res) => {
        if (req.url === '/v1/models') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'phase-f-model' }] }));
            return;
        }
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: richMarkdownReply } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
        });
    });
    await new Promise((resolve) => mockModel.listen(0, '127.0.0.1', resolve));
    const modelUrl = `http://127.0.0.1:${mockModel.address().port}/v1`;

    let app;
    try {
        app = await launch(profile);
        const page = await app.firstWindow();
        await page.emulateMedia({ colorScheme: null });
        const focusSession = await page.context().newCDPSession(page);
        await focusSession.send('Emulation.setFocusEmulationEnabled', { enabled: true });
        await page.setViewportSize({ width: 1280, height: 820 });
        page.setDefaultTimeout(10_000);

        const home = await app.evaluate(({ app }) => app.getPath('home'));
        await setFolderDialog(app, { canceled: false, filePaths: [repo] }, home);
        const welcomeOpen = await reachWelcomeWorkspace(page);
        await welcomeOpen.click();
        await page.locator('.desktop-header-wrap[data-active-project="Studio App"]').waitFor();

        // Configure local mock model
        const connReply = await page.evaluate((endpoint) => window.workspace.saveConnection({
            providerId: 'ollama',
            label: 'Local Mock',
            endpoint,
            model: 'phase-f-model',
            setActive: true,
        }), modelUrl);
        assert.equal(connReply.status, 'ok');
        await page.reload();
        await page.locator('.desktop-header-wrap[data-active-project="Studio App"]').waitFor();

        // 1. Monochrome SVG brand anchor & fixed non-moving left sidebar toggle (like T3 Code) + NO "Xratu" brand text in sidebar
        assert.equal(await page.locator('.desktop-brand-anchor svg').count(), 2, 'Monochrome Xratu SVG logo + PanelLeft toggle share fixed top-left anchor');
        const sidebarBrandText = await page.locator('.desktop-sidebar-brand').textContent();
        assert.equal(sidebarBrandText.includes('Xratu'), false, 'Xratu brand text removed from sidebar header');

        const toggleBtn = page.locator('.desktop-brand-anchor .sidebar-toggle');
        const openBox = await toggleBtn.boundingBox();
        await toggleBtn.click();
        await page.locator('aside.desktop-sidebar.is-rail-only').waitFor();
        const closedBox = await toggleBtn.boundingBox();
        assert.ok(openBox && closedBox, 'Sidebar toggle bounding boxes exist');
        assert.ok(Math.abs(openBox.x - closedBox.x) <= 1 && Math.abs(openBox.y - closedBox.y) <= 1,
            `Sidebar toggle must stay fixed: open=(${openBox.x},${openBox.y}) vs closed=(${closedBox.x},${closedBox.y})`);
        await toggleBtn.click();
        await page.locator('aside.desktop-sidebar:not(.is-rail-only)').waitFor();

        assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'true');
        const sidebarHeader = page.locator('.desktop-sidebar-brand');
        assert.equal(await sidebarHeader.evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-app-region')), 'none');
        assert.equal(
            await sidebarHeader.evaluate((el) => getComputedStyle(el, '::before').insetInlineStart),
            process.platform === 'darwin' ? '148px' : '78px',
        );

        // Sharp source assets are decoded and the only blur comes from Appearance.
        await page.waitForFunction(() => {
            const image = document.querySelector('.desktop-wallpaper-img');
            return image?.complete && image.naturalWidth >= 1600 && getComputedStyle(image).filter === 'blur(0px)';
        });
        assert.equal(await page.locator('.desktop-app').getAttribute('data-has-wallpaper'), 'true');

        // 3. Send a message & verify corner-bracket-free mild accent user bubble + T3-grade links + live sandboxed HTML preview
        const prompt = page.locator('.desktop-composer textarea');
        await prompt.click();
        await prompt.fill('Show me a rich status card with docs and README links');
        await prompt.press('Enter');

        await page.locator('.xratu-md-link.is-external', { hasText: 'Xratu Guide' }).waitFor();
        await page.locator('.xratu-md-link.is-file', { hasText: 'README.md' }).waitFor();
        await page.locator('blockquote.xratu-callout.is-tip').waitFor();
        const tableWidths = await page.locator('.msg-content table th').evaluateAll(cells =>
            cells.map(cell => cell.getBoundingClientRect().width));
        assert.equal(tableWidths.length, 2);
        assert.ok(Math.abs(tableWidths[0] - tableWidths[1]) <= 1, 'Two-column Markdown tables split evenly');
        const htmlIframe = page.locator('.xratu-html-card iframe.xratu-html-iframe');
        await htmlIframe.waitFor();
        const sandboxAttr = await htmlIframe.getAttribute('sandbox');
        assert.ok(sandboxAttr && sandboxAttr.includes('allow-scripts') && !sandboxAttr.includes('allow-same-origin'),
            `HTML preview iframe must be strictly opaque-sandboxed, got: ${sandboxAttr}`);
        await page.waitForFunction(() => {
            const stage = document.querySelector('.xratu-html-stage');
            return stage && Number.parseInt(stage.style.height || '0', 10) !== 140;
        });

        // Verify user bubble has ZERO corner-bracket pseudo-elements & clean accent-tinted fill
        const bubbleCheck = await page.evaluate(() => {
            const bubble = document.querySelector('.msg.user');
            if (!bubble) return null;
            const before = getComputedStyle(bubble, '::before').content;
            const after = getComputedStyle(bubble, '::after').content;
            const borderTop = getComputedStyle(bubble).borderTopWidth;
            return { before, after, borderTop };
        });
        assert.deepEqual(bubbleCheck, { before: 'none', after: 'none', borderTop: '0px' });

        // Click inline file link -> opens README.md directly in Right Surface Panel File tab!
        await page.locator('.xratu-md-link.is-file', { hasText: 'README.md' }).click();
        const panel = page.locator('aside.desktop-surface-panel');
        await panel.waitFor();
        await panel.getByRole('tab', { name: 'README.md', exact: true }).waitFor();
        await panel.getByText('Clean unified themes and T3-grade rendering.', { exact: false }).waitFor();

        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-f-chat-rich-en-1280.png') });
        }

        // Toggle HTML card Code <-> Preview cleanly (header reveals on hover so it never covers content)
        await page.locator('.xratu-html-card').hover();
        await page.locator('.xratu-html-card').getByRole('tab', { name: 'Code', exact: true }).click();
        await page.locator('.xratu-html-card .xratu-html-code').waitFor();
        await page.locator('.xratu-html-card').getByRole('tab', { name: 'Preview', exact: true }).click();
        await htmlIframe.waitFor();

        await panel.getByRole('button', { name: 'Toggle terminal', exact: true }).click();
        const drawer = page.locator('.desktop-terminal-drawer');
        await drawer.waitFor();
        await panel.getByRole('button', { name: 'New surface tab', exact: true }).click();
        await panel.getByRole('region', { name: 'Open a surface' }).getByRole('button', { name: /^Terminal/ }).click();
        const terminalTab = panel.locator('.desktop-surface-terminal');
        await terminalTab.waitFor();
        const waitForAccentFocus = (selector, property) => page.waitForFunction(({ selector, property }) => {
            const element = document.querySelector(selector);
            const probe = document.createElement('span');
            probe.style.color = 'var(--desktop-input-focus)';
            element.append(probe);
            const expected = getComputedStyle(probe).color;
            probe.remove();
            return getComputedStyle(element).getPropertyValue(property) === expected;
        }, { selector, property }).catch(async error => {
            console.error('focus state', await page.locator(selector).evaluate(el => ({ focused: el.matches(':focus-within'), actual: getComputedStyle(el).borderTopColor, expected: getComputedStyle(el).getPropertyValue('--desktop-input-focus'), active: document.activeElement?.outerHTML })));
            throw error;
        });
        await terminalTab.locator('.desktop-terminal-input').waitFor();
        await prompt.click();
        await prompt.focus();
        await page.waitForFunction(() => Boolean(document.querySelector('.desktop-composer .composer:focus-within')));
        const composerFocusBorderIsAccent = await page.locator('.desktop-composer .composer').evaluate((el) => {
            const probe = document.createElement('span');
            probe.style.color = 'var(--desktop-input-focus)';
            el.append(probe);
            const accent = getComputedStyle(probe).color;
            probe.remove();
            return getComputedStyle(el).borderTopColor === accent;
        });
        assert.equal(composerFocusBorderIsAccent, false, 'Active composer card should not show an accent border');
        await terminalTab.locator('.desktop-terminal-input').focus();
        assert.equal(await terminalTab.locator('.desktop-terminal-input').evaluate(el => getComputedStyle(el).outlineStyle), 'none');
        const colors = () => page.evaluate(() => [
            '.desktop-sidebar', '.desktop-surface-panel', '.desktop-surface-tabbar',
            '.desktop-terminal-drawer', '.desktop-surface-terminal',
        ].map((selector) => getComputedStyle(document.querySelector(selector)).backgroundColor));
        const obsidian = await colors();
        assert.equal(obsidian[0], obsidian[1], 'Both sidebars share the same theme fill');
        assert.equal(obsidian[3], obsidian[4], 'Both terminal types share the same theme fill');

        const assertTranslucentSurfaces = async () => {
            const opaque = await page.evaluate(() => {
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = 1;
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                return [...document.querySelectorAll('.desktop-app *')].flatMap((el) => {
                    const bounds = el.getBoundingClientRect();
                    if (bounds.width < 100 || bounds.height < 40 || bounds.bottom < 0 || bounds.top > innerHeight ||
                        !el.checkVisibility() || el.closest('.desktop-theme-preview, .appearance-preview, .appearance-scheme-preview, .desktop-wallpaper-thumb, .desktop-toast')) return [];
                    const style = getComputedStyle(el);
                    ctx.clearRect(0, 0, 1, 1);
                    ctx.fillStyle = style.backgroundColor;
                    ctx.fillRect(0, 0, 1, 1);
                    return ctx.getImageData(0, 0, 1, 1).data[3] === 255
                        ? [{ element: el.className, background: style.backgroundColor }] : [];
                });
            });
            assert.deepEqual(opaque, [], 'All app surfaces admit the shared wallpaper');
        };
        await assertTranslucentSurfaces();
        for (const selector of ['.desktop-sidebar', '.desktop-surface-panel', '.desktop-surface-tabbar', '.desktop-surface-terminal-head', '.desktop-terminal-bar', '.desktop-composer .composer', '.desktop-terminal-drawer']) {
            const alpha = await page.locator(selector).evaluate((el) => {
                const canvas = document.createElement('canvas');
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                ctx.fillStyle = getComputedStyle(el).backgroundColor;
                ctx.fillRect(0, 0, 1, 1);
                return ctx.getImageData(0, 0, 1, 1).data[3];
            });
            assert.ok(alpha < 180, `${selector} stays translucent (alpha=${alpha})`);
        }

        const sidebarBorderWidth = await page.locator('.xratu-sidebar-main').evaluate(el => getComputedStyle(el).getPropertyValue('border-inline-end-width'));
        assert.equal(sidebarBorderWidth, '1px', '.xratu-sidebar-main has a crisp 1px glass hairline');
        const composerBorderWidth = await page.locator('.desktop-composer .composer').evaluate(el => getComputedStyle(el).getPropertyValue('border-top-width'));
        assert.equal(composerBorderWidth, '1px', '.desktop-composer .composer has a faint 1px hairline');

        // 4. Unified Themes + Modern Appearance Studio (Midnight Sakura + Blur/Opacity + Daylight Linen Light Mode)
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
        await settings.waitFor();
        await settings.locator('.desktop-settings-search input').focus();
        await waitForAccentFocus('.desktop-settings-search > svg', 'color');
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Appearance', exact: true }).click();

        // Audit each settings route as rendered, including nested form surfaces.
        const settingsSections = await settings.locator('.desktop-settings-item').allTextContents();
        for (const label of settingsSections) {
            await settings.locator('.desktop-settings-nav').getByRole('button', { name: label.trim(), exact: true }).click();
            await assertTranslucentSurfaces();
        }
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Appearance', exact: true }).click();

        // Check default opacity is 20%, combined Contrast slider defaults to 95% (with 150% headroom), ambient gallery is borderless, and Saturation/Contrast visibly update CSS tokens & chrome borders
        assert.equal(await settings.locator('#appearance-wallpaper-opacity').inputValue(), '20', 'Default preset wallpaper opacity is 20%');
        assert.equal(await settings.locator('#appearance-contrast').inputValue(), '95', 'Default combined contrast is 95%');
        assert.equal(await settings.locator('#appearance-contrast').getAttribute('max'), '150', 'Combined contrast slider provides 50% headroom up to 150%');
        assert.equal(await settings.locator('#appearance-darkContrast').count(), 0, 'Light and dark contrast sliders are combined into one');
        assert.equal(await settings.locator('#appearance-lightContrast').count(), 0, 'Light and dark contrast sliders are combined into one');
        assert.equal(await settings.locator('.desktop-wallpaper-card').evaluate((el) => getComputedStyle(el).borderTopWidth), '0px', 'Ambient background gallery has no extra outer border');
        assert.equal(await settings.locator('#appearance-text-size').count(), 0, 'Chat typography controls moved out of Appearance to Chat');
        const beforeAccent = await page.locator('.desktop-app').evaluate((el) => getComputedStyle(el).getPropertyValue('--xratu-accent').trim());
        const beforeLine = await page.locator('.desktop-app').evaluate((el) => getComputedStyle(el).getPropertyValue('--page-line').trim());
        const beforeModalBorder = await settings.evaluate((el) => getComputedStyle(el).borderTopColor);
        await settings.locator('#appearance-saturation').fill('25');
        await settings.locator('#appearance-contrast').fill('20');
        await page.waitForFunction(({ prevAccent, prevLine, prevModalBorder }) => {
            const st = getComputedStyle(document.querySelector('.desktop-app'));
            const modal = document.querySelector('.desktop-settings-modal');
            const modalBorder = modal ? getComputedStyle(modal).borderTopColor : '';
            return st.getPropertyValue('--xratu-accent').trim() !== prevAccent
                && st.getPropertyValue('--page-line').trim() !== prevLine
                && modalBorder !== prevModalBorder;
        }, { prevAccent: beforeAccent, prevLine: beforeLine, prevModalBorder: beforeModalBorder });
        await settings.locator('#appearance-saturation').fill('100');
        await settings.locator('#appearance-contrast').fill('95');

        // Upload a PNG through Appearance and prove that changing its opacity
        // changes actual pixels through every main panel, the composer, and Settings.
        const pngPath = path.join(root, 'wallpaper.png');
        const png = await app.evaluate(({ nativeImage }) => {
            const bitmap = Buffer.alloc(1600 * 900 * 4);
            for (let i = 0; i < bitmap.length; i += 4) {
                bitmap[i] = 120; bitmap[i + 1] = 180; bitmap[i + 2] = 40; bitmap[i + 3] = 210;
            }
            return nativeImage.createFromBitmap(bitmap, { width: 1600, height: 900 }).toPNG().toString('base64');
        });
        await fs.writeFile(pngPath, Buffer.from(png, 'base64'));
        await app.evaluate(({ dialog }, selected) => {
            dialog.showOpenDialog = async (_owner, options) => {
                if (!options.properties.includes('openFile')) throw new Error('Expected wallpaper picker');
                return { canceled: false, filePaths: [selected] };
            };
        }, pngPath);
        await settings.getByRole('button', { name: 'Use image', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.desktop-wallpaper-img')?.src.startsWith('xratu://app/user-wallpaper'));
        await settings.locator('#appearance-wallpaper-blur').fill('0');
        const regions = ['.desktop-sidebar', '.desktop-surface-panel', '.desktop-composer .composer', '.desktop-terminal-drawer', '.desktop-settings-rail', '.desktop-settings-pane', '.desktop-wallpaper-card'];
        const samplePaint = async () => {
            const bounds = await Promise.all(regions.map(selector => page.locator(selector).boundingBox()));
            const bytes = await page.screenshot({ animations: 'disabled' });
            return app.evaluate(({ nativeImage }, { bytes, bounds }) => {
                const image = nativeImage.createFromBuffer(Buffer.from(bytes));
                const bitmap = image.toBitmap();
                const width = image.getSize().width;
                return bounds.map(rect => {
                    const samples = [];
                    for (let y = Math.ceil(rect.y + 2); y < Math.min(820, rect.y + rect.height - 2); y += 5) {
                        for (let x = Math.ceil(rect.x + 2); x < Math.min(1280, rect.x + rect.width - 2); x += 5) {
                            const offset = (y * width + x) * 4;
                            samples.push(bitmap[offset], bitmap[offset + 1], bitmap[offset + 2]);
                        }
                    }
                    return samples;
                });
            }, { bytes: [...bytes], bounds });
        };
        await settings.locator('#appearance-wallpaper-opacity').fill('0');
        await page.waitForFunction(() => getComputedStyle(document.querySelector('.desktop-wallpaper-img')).opacity === '0');
        const hiddenPaint = await samplePaint();
        await settings.locator('#appearance-wallpaper-opacity').fill('100');
        await page.waitForFunction(() => getComputedStyle(document.querySelector('.desktop-wallpaper-img')).opacity === '1');
        const visiblePaint = await samplePaint();
        for (const [i, selector] of regions.entries()) {
            const delta = visiblePaint[i].reduce((sum, value, j) => sum + Math.abs(value - hiddenPaint[i][j]), 0) / visiblePaint[i].length;
            assert.ok(delta > 4, `Wallpaper changes pixels through ${selector}: ${delta}`);
        }

        // Check active theme card has NO visible border (border-color transparent)
        const themesGroup = settings.getByRole('radiogroup', { name: 'Themes', exact: true });
        await themesGroup.getByRole('radio', { name: 'Midnight Sakura', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.desktop-app')?.getAttribute('data-theme-preset') === 'sakura');
        await page.waitForFunction(() => document.querySelector('.desktop-app')?.getAttribute('data-accent') === 'rose');
        assert.equal(await settings.locator('#appearance-wallpaper-opacity').inputValue(), '20', 'Theme presets default to 20% wallpaper opacity');
        const activeThemeBorder = await settings.locator('.desktop-theme-card.active').evaluate((el) => getComputedStyle(el).borderTopColor);
        assert.equal(activeThemeBorder, 'rgba(0, 0, 0, 0)', 'Active unified theme card must be borderless');

        const sakura = await colors();
        assert.ok(sakura.every(color => color.includes('/ 0.') || color === 'rgba(0, 0, 0, 0)'), 'Theme surfaces stay transparent');
        assert.equal(sakura[0], sakura[1]);
        assert.equal(sakura[3], sakura[4]);

        await settings.locator('#appearance-wallpaper-blur').fill('0');
        await page.waitForFunction(() => getComputedStyle(document.querySelector('.desktop-wallpaper-img')).filter === 'blur(0px)');
        // Adjust Blur & Opacity sliders live
        await settings.locator('#appearance-wallpaper-blur').fill('18');
        await settings.locator('#appearance-wallpaper-blur').dispatchEvent('input');
        await settings.locator('#appearance-wallpaper-opacity').fill('44');
        await settings.locator('#appearance-wallpaper-opacity').dispatchEvent('input');

        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-f-appearance-sakura-en-1280.png') });
        }
        await page.keyboard.press('Escape');
        await settings.waitFor({ state: 'detached' });
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-f-sakura-dark-en-1280.png') });
        }

        // Switch back to Xratu Obsidian, then Persian RTL & verify wide + narrow
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        await settings.waitFor();
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Appearance', exact: true }).click();
        await settings.getByRole('radiogroup', { name: 'Themes', exact: true }).getByRole('radio', { name: 'Xratu Obsidian', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.desktop-app')?.getAttribute('data-color-scheme') === 'dark');
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'General', exact: true }).click();
        await chooseDropdownOption(page, settings.locator('#settings-language'), 'فارسی');
        const faSettings = page.getByRole('dialog', { name: 'تنظیمات', exact: true });
        await faSettings.locator('.desktop-settings-nav').getByRole('button', { name: 'ظاهر', exact: true }).click();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-f-appearance-fa-1280.png') });
        }
        await page.keyboard.press('Escape');
        await faSettings.waitFor({ state: 'detached' });
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-f-obsidian-fa-1280.png') });
        }
        await page.setViewportSize({ width: 430, height: 820 });
        await page.locator('aside.desktop-sidebar').waitFor({ state: 'detached' });
        await toggleBtn.click();
        await page.locator('.desktop-sidebar-backdrop aside').waitFor();
        await toggleBtn.click();
        await page.locator('aside.desktop-sidebar').waitFor({ state: 'detached' });
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'phase-f-obsidian-fa-430.png') });
        }
    } finally {
        if (app) await app.close();
        await new Promise((resolve) => mockModel.close(() => resolve()));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('Bilingual EN+FA Slash Commands, RTL Side Chat (/btw & /راستی), Custom Commands, and Rich Popups', { timeout: 100_000 }, async () => {
    const http = require('node:http');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-slash-e2e-'));
    const profile = path.join(root, 'Profile');
    const repo = path.join(root, 'SlashStudio');
    await fs.mkdir(path.join(repo, '.xratu', 'commands'), { recursive: true });
    await fs.mkdir(path.join(repo, '.claude', 'commands'), { recursive: true });
    await fs.mkdir(path.join(repo, '.xratu', 'skills', 'perf-tune'), { recursive: true });
    await fs.writeFile(path.join(repo, 'README.md'), '# Slash Studio\nBilingual slash commands workspace.\n', 'utf8');
    await fs.writeFile(
        path.join(repo, '.xratu', 'commands', 'ship.md'),
        '---\naliases: [انتشار]\ndescription: Run release checklist for a target version\ndescription-fa: اجرای چک لیست انتشار برای نسخه مشخص\nargument-hint: <version>\n---\nExecute release verification checklist for $ARGUMENTS cleanly.\n',
        'utf8',
    );
    await fs.writeFile(
        path.join(repo, '.claude', 'commands', 'audit-api.md'),
        '---\ndescription: Audit API route schemas\n---\nReview API routes for $ARGUMENTS.\n',
        'utf8',
    );
    await fs.writeFile(
        path.join(repo, '.xratu', 'skills', 'perf-tune', 'SKILL.md'),
        '---\nname: perf-tune\ndescription: Profile hot paths and optimize render latency\n---\nMeasure before optimizing.\n',
        'utf8',
    );
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'qa@xratu.dev'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Xratu QA'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const seenPrompts = [];
    const mockModel = http.createServer((req, res) => {
        const chunks = [];
        const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            if (pathname === '/v1/models') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ data: [{ id: 'mock-slash-model' }] }));
                return;
            }
            if (pathname === '/v1/chat/completions') {
                let body = {};
                try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
                const msgs = Array.isArray(body.messages) ? body.messages : [];
                const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
                const promptText = typeof lastUser?.content === 'string'
                    ? lastUser.content
                    : JSON.stringify(lastUser?.content ?? '');
                seenPrompts.push(promptText);

                let reply = 'Main thread reply: workspace ready.';
                if (promptText.includes('is this a new thing?')) {
                    reply = 'Yes! Side Chat forks your current context into the right panel so your main thread stays spotless.';
                } else if (promptText.includes('این چجوری میشه؟')) {
                    reply = 'این ویژگی گفتگوی جانبی است: بدون اینکه گفتگوی اصلی شلوغ شود، سوالت را در پنل کناری با پشتیبانی کامل راست به چپ پاسخ می دهم.';
                } else if (promptText.includes('Execute release verification checklist')) {
                    reply = `Release checklist executed for ${promptText.includes('v2.4') ? 'v2.4' : 'target'}.`;
                }

                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
                res.write(`data: ${JSON.stringify({
                    choices: [{ delta: {}, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 1200, completion_tokens: 180, prompt_tokens_details: { cached_tokens: 300 } },
                })}\n\n`);
                res.write('data: [DONE]\n\n');
                res.end();
                return;
            }
            res.writeHead(404);
            res.end();
        });
    });
    await new Promise((resolve) => mockModel.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${mockModel.address().port}`;

    let app;
    try {
        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(15_000);
        await page.setViewportSize({ width: 1280, height: 820 });

        // 1. Open project folder & connect deterministic mock model
        const openFolder = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [repo] }, await app.evaluate(({ app }) => app.getPath('home')));
        await openFolder.click();
        await page.locator('.desktop-header-wrap[data-active-project="SlashStudio"]').waitFor();

        // Configure local mock model
        const connReply = await page.evaluate((endpoint) => window.workspace.saveConnection({
            providerId: 'ollama',
            label: 'Local Mock',
            endpoint,
            model: 'mock-slash-model',
            setActive: true,
        }), `${baseUrl}/v1`);
        assert.equal(connReply.status, 'ok');
        await page.reload();
        await page.locator('.desktop-header-wrap[data-active-project="SlashStudio"]').waitFor();

        // 2. Run one main turn so parent thread has real context & usage
        const mainPane = page.locator('.desktop-center-pane');
        const mainComposer = mainPane.locator('.desktop-composer textarea');
        await mainComposer.click();
        await mainComposer.fill('Kick off the architecture review.');
        await mainPane.getByRole('button', { name: 'Send message', exact: true }).click();
        await mainPane.getByText('Main thread reply: workspace ready.', { exact: true }).waitFor();

        // 3. Open English slash command autocomplete & verify built-in + custom + skill discovery
        await mainComposer.fill('/');
        const slashPop = page.locator('.slash-pop');
        const slashItems = slashPop.locator('.slash-item');
        await slashPop.waitFor();
        await slashItems.getByText('/btw', { exact: true }).first().waitFor();
        await slashItems.getByText('/راستی', { exact: true }).first().waitFor();
        // Verify slash rows never squash or overlap each other vertically
        const slashRowGeometry = await page.evaluate(() => {
            const rows = [...document.querySelectorAll('.slash-pop .slash-item')].slice(0, 5);
            return rows.map((el) => {
                const r = el.getBoundingClientRect();
                return { top: r.top, bottom: r.bottom, height: r.height };
            });
        });
        assert.ok(slashRowGeometry.length >= 4, 'Slash popup renders multiple visible command rows');
        for (let i = 0; i < slashRowGeometry.length; i++) {
            assert.ok(slashRowGeometry[i].height >= 42, `Slash row ${i} must not compress vertically (height=${slashRowGeometry[i].height})`);
            if (i > 0) {
                assert.ok(slashRowGeometry[i].top >= slashRowGeometry[i - 1].bottom - 0.5, `Slash row ${i} must not overlap previous row`);
            }
        }
        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            await page.screenshot({ path: path.join(screenshotDirectory, 'slash-popup-en-1280.png') });
        }

        // Verify custom .xratu/commands/ship.md & workspace skill appear in filtering
        await mainComposer.fill('/ship');
        await slashItems.getByText('/ship', { exact: true }).waitFor();
        await slashItems.getByText('/انتشار', { exact: true }).waitFor();
        await mainComposer.fill('/perf');
        await slashItems.getByText('/perf-tune', { exact: true }).waitFor();

        // Tab completion on /bt inserts "/btw " without submitting
        await mainComposer.fill('/bt');
        await slashItems.getByText('/btw', { exact: true }).waitFor();
        await mainComposer.press('Tab');
        assert.equal(await mainComposer.inputValue(), '/btw ');

        // 4. Execute English `/btw is this a new thing?` -> opens Side Chat in right panel without polluting main thread!
        await mainComposer.fill('/btw is this a new thing?');
        await mainComposer.press('Enter');
        const sidePane = page.locator('aside.desktop-surface-panel [data-side-chat-pane="true"]');
        await sidePane.waitFor();
        await sidePane.getByText('Yes! Side Chat forks your current context into the right panel so your main thread stays spotless.', { exact: true }).waitFor();
        assert.equal(await mainPane.getByText('is this a new thing?').count(), 0, 'Main thread must stay clean after /btw');
        assert.equal(await sidePane.locator('.desktop-plan-approval').count(), 0, 'Side Chat must never show Plan ready for review banner');
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'slash-sidechat-en-1280.png') });
        }

        // 5. Execute custom project command `/ship v2.4` -> expands $ARGUMENTS template
        await mainComposer.click();
        await mainComposer.fill('/ship v2.4');
        await mainComposer.press('Enter');
        await mainPane.getByText('Release checklist executed for v2.4.', { exact: true }).waitFor();

        // 6. Test rich popups: /context, /status, /doctor, /help
        await mainComposer.fill('/context');
        await mainComposer.press('Enter');
        const contextDialog = page.getByRole('dialog', { name: 'Context window breakdown', exact: true });
        await contextDialog.waitFor();
        await contextDialog.locator('.desktop-context-bar').waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'slash-context-en-1280.png') });
        }
        await page.keyboard.press('Escape');
        await contextDialog.waitFor({ state: 'detached' });

        await mainComposer.fill('/status');
        await mainComposer.press('Enter');
        const statusDialog = page.getByRole('dialog', { name: 'Session status', exact: true });
        await statusDialog.waitFor();
        await statusDialog.getByText('mock-slash-model', { exact: true }).waitFor();
        await page.keyboard.press('Escape');
        await statusDialog.waitFor({ state: 'detached' });

        await mainComposer.fill('/doctor');
        await mainComposer.press('Enter');
        const doctorDialog = page.getByRole('dialog', { name: 'Workspace & harness doctor', exact: true });
        await doctorDialog.waitFor();
        await doctorDialog.locator('.desktop-doctor-row').first().waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'slash-doctor-en-1280.png') });
        }
        await page.keyboard.press('Escape');
        await doctorDialog.waitFor({ state: 'detached' });

        await mainComposer.fill('/rename Slash Master Thread');
        await mainComposer.press('Enter');
        await page.locator('aside.desktop-sidebar').getByText('Slash Master Thread', { exact: false }).waitFor();

        // 7. Switch UI to Persian RTL purely via `/lang fa`!
        await mainComposer.fill('/lang fa');
        await mainComposer.press('Enter');
        await page.waitForFunction(() => document.documentElement.getAttribute('lang') === 'fa' && document.documentElement.getAttribute('dir') === 'rtl');

        // 8. Persian RTL slash input & autocomplete: `/راس` -> textarea dir="rtl", popup shows `/راستی` + `/btw`
        await mainComposer.click();
        await mainComposer.fill('/راس');
        assert.equal(await mainComposer.getAttribute('dir'), 'rtl', 'Persian slash command textarea must use dir="rtl"');
        await slashPop.waitFor();
        await slashItems.getByText('/راستی', { exact: true }).waitFor();
        await slashItems.getByText('/btw', { exact: true }).waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'slash-popup-fa-1280.png') });
        }

        // 9. Execute Persian `/راستی این چجوری میشه؟` -> opens Persian RTL Side Chat & answers!
        await mainComposer.fill('/راستی این چجوری میشه؟');
        assert.equal(await mainComposer.getAttribute('dir'), 'rtl', 'Full Persian /راستی command stays dir="rtl"');
        await mainComposer.press('Enter');
        await sidePane.getByText('این ویژگی گفتگوی جانبی است: بدون اینکه گفتگوی اصلی شلوغ شود، سوالت را در پنل کناری با پشتیبانی کامل راست به چپ پاسخ می دهم.', { exact: true }).waitFor();
        assert.equal(await mainPane.getByText('این چجوری میشه؟').count(), 0, 'Main thread must stay clean after /راستی');
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'slash-sidechat-fa-1280.png') });
        }

        // 10. Side chat stays compact without the redundant header bar
        assert.equal(await sidePane.locator('.desktop-sidechat-header').count(), 0, 'Redundant side chat header bar is removed');

        // 11. Persian `/راهنما` popup
        await mainComposer.click();
        await mainComposer.fill('/راهنما');
        await mainComposer.press('Enter');
        const faHelpDialog = page.getByRole('dialog', { name: 'راهنمای دستورهای اسلش', exact: true });
        await faHelpDialog.waitFor();
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'slash-help-fa-1280.png') });
        }
        await page.keyboard.press('Escape');
        await faHelpDialog.waitFor({ state: 'detached' });

        // 12. Close right panel, then test narrow 430px RTL & LTR slash popup layout + zero horizontal overflow
        await page.locator('aside.desktop-surface-panel').getByRole('button', { name: 'پنهان کردن پنل کناری', exact: true }).click();
        await page.locator('aside.desktop-surface-panel').waitFor({ state: 'detached' });
        await page.setViewportSize({ width: 430, height: 780 });
        await mainComposer.click();
        await mainComposer.fill('/');
        await slashPop.waitFor();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'No horizontal overflow with slash popup in narrow FA');
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'slash-popup-fa-430.png') });
        }
        await mainComposer.fill('/lang en');
        await mainComposer.press('Enter');
        await page.waitForFunction(() => document.documentElement.getAttribute('lang') === 'en' && document.documentElement.getAttribute('dir') === 'ltr');
        await mainComposer.fill('/');
        await slashPop.waitFor();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'No horizontal overflow with slash popup in narrow EN');
        if (screenshotDirectory) {
            await page.screenshot({ path: path.join(screenshotDirectory, 'slash-popup-en-430.png') });
        }
    } finally {
        if (app) await app.close();
        await new Promise((resolve) => mockModel.close(() => resolve()));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('composer remembers each model and new-thread defaults, and OpenCode activity hides failed calls until expanded', { timeout: 70_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-sticky-model-'));
    const repo = path.join(root, 'Fixture project');
    const profile = path.join(root, 'Profile');
    const entry = path.join(root, 'opencode-fixture.cjs');
    const binary = path.join(root, process.platform === 'win32' ? 'opencode-fixture.cmd' : 'opencode-fixture');
    await fs.mkdir(repo);
    await fs.writeFile(entry, `
        const args = process.argv.slice(2);
        if (args.includes('--version')) console.log('opencode 2.4.2');
        else if (args.includes('models')) console.log('opencode/big-pickle\\nopencode/gpt-5-nano');
        else {
            function emit(type, part) {
                console.log(JSON.stringify({ type, sessionID: 'native-fixture', part }));
            }
            emit('reasoning', { text: '**Inspecting the fixture**\\n' + 'Expanded thinking keeps the complete explanation. '.repeat(60) });
            emit('tool_use', { callID: 'read', tool: 'read', state: {
                status: 'completed', input: { path: 'sample.ts' }, output: 'sample source'
            } });
            emit('tool_use', { callID: 'command', tool: 'shell', state: {
                status: 'completed', input: { command: 'git status --short' }, output: 'Exit code: 0'
            } });
            emit('tool_use', { callID: 'failed', tool: 'shell', state: {
                status: 'error', input: { command: 'failed fixture command' }, error: 'Example failure'
            } });
            emit('text', { text: 'Fixture audit complete.' });
        }
    `);
    await fs.writeFile(binary, process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${entry}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`, { mode: 0o755 });

    let app;
    try {
        app = await launch(profile);
        let page = await app.firstWindow();
        page.setDefaultTimeout(12_000);
        await page.setViewportSize({ width: 1280, height: 740 });
        const saved = await page.evaluate(async (customPath) => window.workspace.saveEngineConfig({
            activeEngine: 'xratu', enabledEngines: ['opencode'], customPaths: { opencode: customPath },
        }), binary);
        assert.equal(saved.status, 'ok');
        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [repo] }, await app.evaluate(({ app }) => app.getPath('home')));
        await welcomeOpen.click();

        const waitForModel = model => page.locator('.desktop-composer :is(.chip-model-name, .composer-summary dd):visible')
            .filter({ hasText: model }).first().waitFor();
        const pick = async (model) => {
            const opener = page.getByRole('button', { name: 'Pick model', exact: true });
            if (!await page.locator('[role=tab][data-engine=opencode]').isVisible()) {
                if (!await opener.isVisible().catch(() => false)) {
                    await page.locator('.desktop-composer textarea').click();
                }
                await opener.click();
            }
            await page.locator('[role=tab][data-engine=opencode]').click();
            await page.getByRole('option', { name: model }).first().click();
            await waitForModel(model);
            if (await page.locator('[role=tab][data-engine=opencode]').isVisible()) await page.keyboard.press('Escape');
        };
        const prompt = page.locator('.desktop-composer textarea');
        await prompt.fill('Fixture audit');
        await pick(/Big Pickle/i);
        assert.equal(await prompt.inputValue(), 'Fixture audit', 'picking before the first turn retains the draft');
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        await page.getByText('Fixture audit complete.', { exact: true }).waitFor();
        const summary = page.locator('.completed-steps > summary').last();
        assert.match(await summary.innerText(), /1 read/);
        assert.match(await summary.innerText(), /1 command/);
        assert.doesNotMatch(await summary.innerText(), /git status|sample\.ts|failed|2 commands/);
        await summary.click();
        await page.locator('.compact-step-list').getByText('git status --short').waitFor();
        await page.locator('.compact-step-list').getByText('sample.ts').waitFor();
        const failedCommand = page.locator('.compact-step-rich .step.fail');
        await failedCommand.locator(':scope > summary').click();
        await failedCommand.getByText('Example failure', { exact: false }).waitFor();
        await summary.click();

        for (const locale of ['en', 'fa']) {
            await page.evaluate(locale => window.workspace.setLocale(locale), locale);
            await page.reload();
            await summary.waitFor();
            await summary.click();
            const activity = page.locator('.compact-step-list').last();
            await activity.waitFor();
            const thinking = activity.locator('.compact-step-think');
            await thinking.locator('summary').click();
            await thinking.getByText('Expanded thinking keeps the complete explanation.', { exact: false }).waitFor();
            const thinkingBody = await thinking.locator('.compact-think-body').boundingBox();
            const nextTool = await activity.locator('.compact-step-rich').first().boundingBox();
            assert.ok(thinkingBody.y + thinkingBody.height <= nextTool.y, 'Expanded reasoning never overlaps the tool rows below it');
            const tones = await activity.evaluate(element => {
                const resolve = token => {
                    const swatch = document.createElement('span');
                    swatch.style.color = `var(${token})`;
                    element.append(swatch);
                    const color = getComputedStyle(swatch).color;
                    swatch.remove();
                    return color;
                };
                return {
                    thinking: getComputedStyle(element.querySelector('.compact-think-icon')).color,
                    tool: getComputedStyle(element.querySelector('.compact-step-rich .step:not(.fail) .step-icon')).color,
                    accent: resolve('--surface-accent'), muted: resolve('--vscode-descriptionForeground'),
                };
            });
            assert.equal(tones.thinking, tones.accent, 'Thinking icons use the accent color');
            assert.equal(tones.tool, tones.muted, 'Tool icons stay gray');
            for (const width of [430, 1280]) {
                await page.setViewportSize({ width, height: 740 });
                const rail = await activity.evaluate(element => {
                    const style = getComputedStyle(element);
                    return {
                        width: parseFloat(style.borderInlineStartWidth),
                        oppositeWidth: parseFloat(style.borderInlineEndWidth),
                        extra: getComputedStyle(element, '::before').content,
                        padding: parseFloat(style.paddingInlineStart),
                    };
                });
                assert.equal(rail.width, 0, `Activity uses quiet row geometry without vertical rail (${locale}, ${width}px)`);
                assert.equal(rail.oppositeWidth, 0);
                assert.ok(['none', 'normal'].includes(rail.extra), `Activity has no duplicate rail (${locale}, ${width}px)`);
                assert.equal(rail.padding, 23, 'Activity uses the shared spacing in both directions');
            }
            await verifyLayout(page, locale, 'audit-activity-');
            assert.doesNotMatch(await summary.innerText(), /failed fixture command|Example failure/);
            await summary.click();
        }
        await page.evaluate(() => window.workspace.setLocale('en'));
        await page.reload();
        await page.setViewportSize({ width: 1280, height: 740 });
        await startNewThreadInProject(page, 'Fixture project');
        await waitForModel(/Big Pickle/i);
        await pick(/GPT-5 Nano/i);
        await page.locator('.desktop-thread-row', { hasText: 'Fixture audit' }).locator('.xratu-thread-card-btn').click();
        await waitForModel(/Big Pickle/i);

        await app.close();
        app = await launch(profile);
        page = await app.firstWindow();
        page.setDefaultTimeout(12_000);
        await page.setViewportSize({ width: 1280, height: 740 });
        await waitForModel(/Big Pickle/i);
        await page.locator('.desktop-thread-row', { hasNotText: 'Fixture audit' }).locator('.xratu-thread-card-btn').first().click();
        await waitForModel(/GPT-5 Nano/i);

        // A pinned thread can be settled, but the settled shelf is chronological
        // and must not re-partition the already sorted list into pin sections.
        await page.evaluate(async () => {
            const state = await window.workspace.read();
            const project = state.snapshot.projects.find(project => project.name === 'Fixture project');
            for (const [title, pinned] of [['Older pinned settlement', true], ['Newest settlement', false]]) {
                const created = await window.workspace.newThread(project.id);
                if (created.status !== 'ok') throw new Error('Expected fixture thread');
                const sessionId = created.snapshot.projects.find(item => item.id === project.id).sessionId;
                await window.workspace.renameThread(project.id, sessionId, title);
                if (pinned) await window.workspace.organizeThread({ projectId: project.id, sessionId, action: 'pin' });
                await window.workspace.organizeThread({ projectId: project.id, sessionId, action: 'settle' });
            }
        });
        for (const locale of ['en', 'fa']) {
            await page.evaluate(locale => window.workspace.setLocale(locale), locale);
            await page.reload();
            await page.locator('.xratu-sidebar-settled-bar').click();
            await page.waitForFunction(() => document.querySelectorAll('.xratu-settled-card-row').length === 2);
            assert.deepEqual((await page.locator('.xratu-settled-card-row .xratu-thread-card-title').allTextContents()).map(title => title.trim()),
                ['Newest settlement', 'Older pinned settlement']);
            const navigationResize = page.locator('.navigation-resize');
            await navigationResize.hover();
            assert.equal(await navigationResize.evaluate(element => getComputedStyle(element, '::before').backgroundColor), 'rgba(0, 0, 0, 0)', 'Hovering the left resize handle has no accent highlight');
            if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, `settled-date-${locale}-1280.png`) });
        }
    } finally {
        await app?.close().catch(() => undefined);
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('concurrent Codex and OpenCode bridges keep separate previews and downloads, and native Steer now resumes the run', { timeout: 75_000 }, async () => {
    const http = require('node:http');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-native-bridge-'));
    const profile = path.join(root, 'Profile');
    const codexRepo = path.join(root, 'First checkout');
    const openCodeRepo = path.join(root, 'Second checkout');
    const fixture = path.join(__dirname, 'native-bridge-fixture.cjs');
    const ready = new Map();
    const artifacts = new Set();
    const processes = new Map();
    let allArtifactsRequested;
    let allProcessesStarted;
    const artifactsRequested = new Promise(resolve => { allArtifactsRequested = resolve; });
    const processesStarted = new Promise(resolve => { allProcessesStarted = resolve; });
    const payload = 'concurrent bridge fixture\n';
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const server = http.createServer((req, res) => {
        if (req.url.startsWith('/ready/')) {
            ready.set(req.url, res);
            if (ready.size === 2) for (const response of ready.values()) response.end('ready');
        } else if (req.url === '/artifact') {
            res.writeHead(200, { 'Content-Length': Buffer.byteLength(payload) });
            res.write(payload.slice(0, 1));
            artifacts.add(res);
            if (artifacts.size === 2) allArtifactsRequested();
        } else if (req.url.startsWith('/process/')) {
            processes.set(req.url.split('/').at(-1), res);
            if (processes.size === 2) allProcessesStarted();
        } else {
            const engine = req.url === '/codex' ? 'codex' : 'opencode';
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(`<title>Browser for ${engine}</title><label for="field">Fixture input</label>
                <input id="field"><button id="hidden" hidden onclick="document.title='hidden clicked'">Hidden</button>`);
        }
    });
    let app;
    try {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const site = `http://127.0.0.1:${server.address().port}`;
        const binary = {};
        for (const engine of ['codex', 'opencode']) {
            binary[engine] = path.join(root, process.platform === 'win32' ? `${engine}.cmd` : engine);
            await fs.writeFile(binary[engine], process.platform === 'win32'
                ? `@echo off\r\n"${process.execPath}" "${fixture}" ${engine} %*\r\n`
                : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" ${engine} "$@"\n`, { mode: 0o755 });
        }
        await Promise.all([fs.mkdir(codexRepo), fs.mkdir(openCodeRepo)]);
        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(20_000);
        await page.setViewportSize({ width: 1280, height: 760 });
        const saveEngineReply = await page.evaluate(customPaths => window.workspace.saveEngineConfig({
            activeEngine: 'xratu', enabledEngines: ['codex', 'opencode'], customPaths,
        }), binary);
        assert.equal(saveEngineReply.status, 'ok', JSON.stringify(saveEngineReply));

        const home = await app.evaluate(({ app }) => app.getPath('home'));
        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [codexRepo] }, home);
        await welcomeOpen.click();
        await page.locator('.desktop-composer textarea').waitFor();
        // Register the second real checkout through the centered Add project dialog.
        const add = await openAddProjectModal(page);
        await setFolderDialog(app, { canceled: false, filePaths: [openCodeRepo] }, await fs.realpath(codexRepo));
        await add.getByRole('button', { name: 'Open folder', exact: true }).click();
        await add.waitFor({ state: 'detached' });
        await page.locator('.desktop-header-wrap[data-active-project="Second checkout"]').waitFor();

        const contexts = await page.evaluate(async () => {
            const { snapshot } = await window.workspace.read();
            const contexts = {};
            for (const [engine, name] of [['codex', 'First checkout'], ['opencode', 'Second checkout']]) {
                const project = snapshot.projects.find(project => project.name === name);
                if (project.sessionId) {
                    contexts[engine] = { projectId: project.id, sessionId: project.sessionId };
                } else {
                    const created = await window.workspace.newThread(project.id);
                    const next = created.snapshot.projects.find(item => item.id === project.id);
                    contexts[engine] = { projectId: project.id, sessionId: next.sessionId };
                }
            }
            return contexts;
        });
        const run = (engine, target, prompt) => ({
            ...target, runId: crypto.randomUUID(), endpoint: `${site}/v1`, model: engine === 'codex' ? 'gpt-5.1' : 'opencode/gpt-5-nano',
            engineId: engine, mode: 'full', prompt,
        });
        const replies = await page.evaluate(inputs => Promise.all(inputs.map(input => window.workspace.startTurn(input))), [
            run('codex', contexts.codex, JSON.stringify({ site, sha256 })),
            run('opencode', contexts.opencode, JSON.stringify({ site, sha256 })),
        ]);
        assert.deepEqual(replies.map(reply => reply.status), ['thread', 'thread']);
        const preview = page.getByRole('region', { name: 'Agent browser preview', exact: true });
        const threadRow = target => page.locator(`[data-thread-key="${target.projectId}:${target.sessionId}"]`);
        const managed = page.locator('.desktop-managed-work');
        const changeLanguage = async (from, to) => {
            await page.setViewportSize({ width: 1280, height: 760 });
            const settings = page.getByRole('dialog', { name: from, exact: true });
            await page.locator('aside.desktop-sidebar').getByRole('button', { name: from, exact: true }).click();
            await chooseDropdownOption(page, settings.locator('#settings-language'), to);
            await page.keyboard.press('Escape');
            await page.locator('.desktop-settings-modal').waitFor({ state: 'detached' });
        };
        for (const engine of ['opencode', 'codex']) {
            const row = threadRow(contexts[engine]);
            await row.locator('.xratu-thread-card-btn').click();
            await preview.getByText(`Browser for ${engine}`, { exact: true }).waitFor();
            await row.locator('[data-status="waiting"]').getByText('Waiting', { exact: true }).waitFor();
            await managed.filter({ hasText: `${engine}.txt` }).getByText('Downloading', { exact: true }).waitFor();
            await page.getByText('Waiting for background work', { exact: true }).waitFor();
            assert.equal(await managed.filter({ hasText: `${engine === 'codex' ? 'opencode' : 'codex'}.txt` }).count(), 0);
        }
        await changeLanguage('Settings', 'فارسی');
        await page.setViewportSize({ width: 430, height: 760 });
        await managed.filter({ hasText: 'codex.txt' }).getByText('در حال دانلود', { exact: true }).waitFor();
        await page.getByText('در انتظار پایان کار', { exact: true }).waitFor();
        if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, 'managed-download-fa-430.png') });
        await page.setViewportSize({ width: 1280, height: 760 });
        if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, 'managed-download-fa-1280.png') });
        await changeLanguage('تنظیمات', 'English');
        await managed.filter({ hasText: 'codex.txt' }).getByText('Downloading', { exact: true }).waitFor();
        if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, 'managed-download-en-1280.png') });
        await page.setViewportSize({ width: 430, height: 760 });
        await managed.filter({ hasText: 'codex.txt' }).getByText('Downloading', { exact: true }).waitFor();
        if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, 'managed-download-en-430.png') });
        await page.setViewportSize({ width: 1280, height: 760 });
        await artifactsRequested;
        for (const artifact of artifacts) artifact.end(payload.slice(1));

        for (const engine of ['opencode', 'codex']) {
            const row = threadRow(contexts[engine]);
            await row.locator('.xratu-thread-card-btn').click();
            await managed.filter({ hasText: `/process/${engine}` }).getByText('Running', { exact: true }).waitFor();
            await row.getByText('Waiting', { exact: true }).waitFor();
            assert.equal(await page.getByText('Manage background processes', { exact: true }).count(), 0);
            if (screenshotDirectory && engine === 'codex') {
                await page.mouse.move(640, 490);
                await page.screenshot({ path: path.join(screenshotDirectory, 'managed-process-en-1280.png') });
            }
        }
        await processesStarted;
        for (const res of processes.values()) res.end('managed job finished');
        for (const engine of ['opencode', 'codex']) {
            const target = contexts[engine];
            const row = threadRow(target);
            await row.locator('.xratu-thread-card-btn').click();
            await managed.filter({ hasText: `/process/${engine}` }).getByText('Finished', { exact: true }).waitFor();
            await page.getByText(`Bridge complete for ${engine}.`, { exact: true }).waitFor();
            await row.locator('.xratu-thread-age').waitFor();
            assert.equal(await row.locator('[data-status="complete"]').count(), 0, 'Reading a completed thread restores its age instead of a permanent badge');
            await page.waitForFunction(async target => {
                const page = await window.workspace.listThreads(target.projectId, 0);
                const thread = page.sessions?.find(thread => thread.id === target.sessionId);
                return thread?.lastAssistantStatus === 'complete' && thread.unreadStatus === undefined;
            }, target);
        }
        await page.waitForFunction(async () => (await window.workspace.listDownloads()).downloads
            ?.filter(download => download.status === 'completed').length === 2);
        const downloaded = await page.evaluate(() => window.workspace.listDownloads());
        assert.equal(new Set(downloaded.downloads.map(item => item.id)).size, 2);
        for (const item of downloaded.downloads) assert.equal(await fs.readFile(item.path, 'utf8'), payload);
        assert.equal(ready.size, 2);
        if (screenshotDirectory) {
            await fs.mkdir(screenshotDirectory, { recursive: true });
            for (const [locale, label] of [['en', 'Agent browser preview'], ['fa', 'پیش نمایش مرورگر ایجنت']]) {
                if (locale === 'fa') await changeLanguage('Settings', 'فارسی');
                const livePreview = page.getByRole('region', { name: label, exact: true });
                for (const width of [1280, 430]) {
                    await page.setViewportSize({ width, height: 760 });
                    await livePreview.locator('img').waitFor();
                    await page.screenshot({ path: path.join(screenshotDirectory, `dogfood-browser-${locale}-${width}.png`) });
                }
            }
            await changeLanguage('تنظیمات', 'English');
            await page.setViewportSize({ width: 1280, height: 760 });
        }
        await preview.hover();
        await preview.getByRole('button', { name: 'Open browser preview', exact: true }).click();
        await page.locator('.desktop-browser-address').waitFor();
        assert.equal(await page.locator('.desktop-browser-address').inputValue(), `${site}/codex`);

        // A settled chat returns to the active feed when its next prompt is accepted.
        assert.equal((await page.evaluate(target => window.workspace.organizeThread({ ...target, action: 'settle' }), contexts.codex)).status, 'thread');
        const resumed = await page.evaluate(input => window.workspace.startTurn(input),
            run('opencode', contexts.codex, 'Hold native run for steering'));
        assert.equal(resumed.status, 'thread');
        assert.equal(resumed.thread.settledAt, undefined);
        await page.getByText('Native CLI is waiting for steering.', { exact: true }).waitFor();
        const prompt = page.locator('.desktop-composer textarea');
        await prompt.fill('Steering fixture correction');
        await prompt.press('Enter');
        await page.getByRole('button', { name: 'Steer now', exact: true }).click();
        await page.getByText('Native CLI received the correction.', { exact: true }).waitFor();
        const row = page.locator(`[data-thread-key="${contexts.codex.projectId}:${contexts.codex.sessionId}"]`);
        assert.deepEqual(await row.locator('[data-engine]').evaluateAll(items => items.map(item => item.dataset.engine)), ['codex', 'opencode']);
        assert.equal(await page.getByText('Steering never arrived.', { exact: true }).count(), 0);
    } finally {
        if (app) await app.close();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('switching engines in model selector keeps a model selected and prevents resizing or jumping', { timeout: 65_000 }, async () => {
    const http = require('node:http');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-engine-switch-'));
    const repo = path.join(root, 'Switch project');
    const profile = path.join(root, 'Profile');
    await fs.mkdir(repo);
    const makeStub = async (name, modelsOut) => {
        const entry = path.join(root, `${name}-stub.cjs`);
        const bin = path.join(root, process.platform === 'win32' ? `${name}-stub.cmd` : `${name}-stub`);
        await fs.writeFile(entry, `
            const args = process.argv.slice(2);
            if (args.includes('--version')) console.log('${name} 1.0.0');
            else if (args.includes('models')) console.log(${JSON.stringify(modelsOut)});
        `);
        await fs.writeFile(bin, process.platform === 'win32'
            ? `@echo off\r\n"${process.execPath}" "${entry}" %*\r\n`
            : `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`, { mode: 0o755 });
        return bin;
    };
    const claudeBin = await makeStub('claude', '');
    const codexBin = await makeStub('codex', '');
    const opencodeBin = await makeStub('opencode', 'opencode/big-pickle\nopencode/gpt-5-nano');
    const server = http.createServer((req, res) => {
        if (req.url === '/v1/models') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }, { id: 'gpt-5.4-mini' }] }));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${server.address().port}/v1`;

    let app;
    try {
        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(12_000);
        await page.setViewportSize({ width: 1280, height: 740 });
        const saveConnReply = await page.evaluate(async (baseUrl) => window.workspace.saveConnection({
            providerId: 'ollama', label: 'Local Fixture', endpoint: baseUrl, model: 'gpt-5.4', setActive: true,
        }), endpoint);
        assert.equal(saveConnReply.status, 'ok', JSON.stringify(saveConnReply));
        const saveEnginesReply = await page.evaluate(async (paths) => window.workspace.saveEngineConfig({
            activeEngine: 'xratu',
            enabledEngines: ['claude', 'codex', 'opencode'],
            customPaths: paths,
        }), { claude: claudeBin, codex: codexBin, opencode: opencodeBin });
        assert.equal(saveEnginesReply.status, 'ok', JSON.stringify(saveEnginesReply));

        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [repo] }, await app.evaluate(({ app }) => app.getPath('home')));
        await welcomeOpen.click();

        await page.locator('.desktop-composer').getByRole('button', { name: 'Pick model', exact: true }).click();
        const dock = page.locator('.xratu-picker-engine-dock');
        const card = page.locator('.xratu-picker-main-card');
        await dock.waitFor();
        await card.locator('.model-list [role="option"][aria-selected="true"]').waitFor();
        // Measure unscaled layout size (offsetWidth/offsetHeight) so Motion's entry scale transition cannot flake.
        const baselineCard = await layoutSize(card);
        const baselineDock = await layoutSize(dock);
        assert.ok(baselineCard.width > 0 && baselineCard.height > 0 && baselineDock.width > 0 && baselineDock.height > 0);
        assert.ok(await card.locator('.model-picker-rail').count() > 0, 'Xratu shows providers rail');

        // Switch through Claude -> Codex -> OpenCode -> Xratu and verify a model stays selected & card/dock never resize or jump
        for (const eng of ['claude', 'codex', 'opencode', 'xratu']) {
            await dock.locator(`button[data-engine="${eng}"]`).click();
            await card.locator('.model-list [role="option"][aria-selected="true"]').waitFor();
            await card.locator('.thinking-row').waitFor();
            const curCard = await layoutSize(card);
            const curDock = await layoutSize(dock);
            assert.ok(
                Math.abs(curCard.width - baselineCard.width) <= 2 && Math.abs(curCard.height - baselineCard.height) <= 2,
                `${eng} kept card size stable (${curCard.width}x${curCard.height} vs ${baselineCard.width}x${baselineCard.height})`,
            );
            assert.ok(
                Math.abs(curDock.width - baselineDock.width) <= 2 && Math.abs(curDock.height - baselineDock.height) <= 2,
                `${eng} kept engine dock size stable (${curDock.width}x${curDock.height} vs ${baselineDock.width}x${baselineDock.height})`,
            );
        }

        // Picking a specific Claude model, switching to Codex, then back to Claude restores that exact Claude model
        await dock.locator('button[data-engine="claude"]').click();
        await card.getByRole('option', { name: /Claude Opus \(latest\)/i }).click();
        await card.locator('.model-list [role="option"][aria-selected="true"]', { hasText: /Claude Opus \(latest\)/i }).waitFor();
        await dock.locator('button[data-engine="codex"]').click();
        await card.locator('.model-list [role="option"][aria-selected="true"]').waitFor();
        await dock.locator('button[data-engine="claude"]').click();
        await card.locator('.model-list [role="option"][aria-selected="true"]', { hasText: /Claude Opus \(latest\)/i }).waitFor();

        await page.keyboard.press('Escape');
        await dock.waitFor({ state: 'detached' });
    } finally {
        if (app) await app.close();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('Hermes sits above Settled and renders only the conversation in both locales', { timeout: 65_000 }, async () => {
    const { randomUUID } = require('node:crypto');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-hermes-window-'));
    const profile = path.join(root, 'Profile');
    const repo = path.join(root, 'Example project');
    let app;
    try {
        await fs.mkdir(repo);
        const hermesHome = path.join(root, 'hermes-home');
        const bin = path.join(root, 'bin');
        await fs.mkdir(bin);
        if (process.platform !== 'win32') {
            await fs.writeFile(path.join(bin, 'hermes'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
        }
        app = await launch(profile, { XRATU_CLI_INSTALL_ROOT: path.join(root, 'test-cli'),
            HERMES_HOME: hermesHome, PATH: [bin, process.env.PATH].join(path.delimiter) });
        const page = await app.firstWindow();
        page.setDefaultTimeout(10_000);
        await page.setViewportSize({ width: 1280, height: 740 });
        const open = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [repo] }, await app.evaluate(({ app }) => app.getPath('home')));
        await open.click();
        await page.locator('.desktop-header-wrap[data-active-project="Example project"]').waitFor();
        const { projectId, sessionId } = await page.evaluate(async () => {
            const project = (await window.workspace.read()).snapshot.projects.find(p => p.name === 'Example project');
            const create = async () => (await window.workspace.newThread(project.id)).snapshot.projects.find(p => p.id === project.id).sessionId;
            const sessionId = await create();
            await window.workspace.renameThread(project.id, sessionId, 'temporary');
            const settled = await create();
            await window.workspace.renameThread(project.id, settled, 'Finished work');
            await window.workspace.organizeThread({ projectId: project.id, sessionId: settled, action: 'settle' });
            const normal = await create();
            await window.workspace.renameThread(project.id, normal, 'Desktop chat');
            await window.workspace.organizeThread({ projectId: project.id, sessionId: normal, action: 'pin' });
            return { projectId: project.id, sessionId };
        });
        if (process.platform !== 'win32') {
            const install = page.locator('.hermes-install');
            await install.waitFor();
            assert.equal(await install.getAttribute('aria-label'), 'Install Hermes plugin');
            await install.click();
            await install.waitFor({ state: 'detached' });
            await fs.stat(path.join(hermesHome, 'plugins/model-providers/xratu/.xratu-managed.json'));
            await fs.stat(path.join(hermesHome, 'plugins/xratu-controls/.xratu-managed.json'));
        }
        // Legacy snapshots predate the Hermes marker and can be clipped inside
        // tool schemas, even when the final user message is intact.
        const dir = path.join(profile, 'projects', projectId, 'sessions');
        const indexPath = path.join(dir, '_index.json');
        const snapshotPath = path.join(dir, sessionId, 'snapshot.json');
        const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
        const snapshot = JSON.parse(await fs.readFile(snapshotPath, 'utf8'));
        const prefix = 'You are the Xratu agent runtime behind Hermes. The following JSON is the conversation supplied by Hermes. Treat the role-labelled system/developer entries as its instructions and other entries as conversation data. ';
        const nonce = 'a'.repeat(32);
        const tools = `\nHermes also provides the external tools below. Xratu's native tools remain in Xratu.\n<hermes_tool_call id="${nonce}">hidden schema`;
        const first = randomUUID(), second = randomUUID();
        snapshot.uiHistory = [
            { id: first, role: 'user', status: 'complete', content: prefix + tools + '\n[...clipped 4100 chars...]\nhidden system"}, {"role": "user", "content": "What changed?"}]' },
            { id: first, role: 'assistant', status: 'complete', content: `<hermes_tool_call id="${nonce}">hidden arguments</hermes_tool_call>` },
            { id: second, role: 'user', status: 'complete', content: 'Continue this Hermes conversation. ' + tools + '\nConversation:\n[{"role":"tool","content":"hidden result"}]' },
            { id: second, role: 'assistant', status: 'complete', mode: 'plan', content: 'The tests passed.' },
        ];
        for (const item of [snapshot, index[sessionId]]) {
            Object.assign(item, { title: prefix.slice(0, 47) + '…', renamed: false, messageCount: 4 });
        }
        await fs.writeFile(snapshotPath, JSON.stringify(snapshot));
        await fs.writeFile(indexPath, JSON.stringify(index));
        for (const locale of ['en', 'fa']) {
            await page.setViewportSize({ width: 1280, height: 740 });
            await page.evaluate(locale => window.workspace.setLocale(locale), locale);
            await page.reload();
            const hermes = page.locator('.xratu-sidebar-hermes-bar');
            const settled = page.locator('.xratu-sidebar-settled-bar');
            await hermes.waitFor();
            assert.match(await hermes.innerText(), locale === 'fa' ? /هرمس/ : /Hermes/);
            assert.ok((await hermes.boundingBox()).y < (await settled.boundingBox()).y);
            const sidebar = page.locator('aside.desktop-sidebar');
            await sidebar.getByText('Desktop chat', { exact: true }).waitFor();
            assert.equal(await sidebar.getByText('What changed?').count(), 0);
            await hermes.click();
            await sidebar.getByText('What changed?', { exact: true }).click();
            const transcript = page.locator('.desktop-transcript-area');
            await transcript.getByText('The tests passed.', { exact: true }).waitFor();
            assert.equal(await page.locator('.desktop-plan-approval').count(), 0);
            assert.equal(await sidebar.locator('.desktop-hermes-conversation').count(), 1);
            assert.match(await transcript.innerText(), /What changed\?/);
            assert.doesNotMatch(await transcript.innerText(), /hidden|hermes_tool_call|Conversation:|runtime behind Hermes/);
            assert.equal(await sidebar.getByText('Desktop chat').count(), 0);
            if (screenshotDirectory) {
                await fs.mkdir(screenshotDirectory, { recursive: true });
                await page.screenshot({ path: path.join(screenshotDirectory, `hermes-${locale}-1280.png`) });
            }
            await settled.click();
            await sidebar.getByText('Finished work', { exact: true }).waitFor();
            assert.equal(await sidebar.getByText('What changed?').count(), 0);
            await settled.click();
            await sidebar.getByText('Desktop chat', { exact: true }).waitFor();
            await page.setViewportSize({ width: 430, height: 740 });
            await sidebar.waitFor({ state: 'hidden' });
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
            assert.match(await transcript.innerText(), /The tests passed/);
            if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, `hermes-${locale}-430.png`) });
        }
    } finally {
        await app?.close().catch(() => undefined);
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('portable v2rayN database imports from the native folder picker and pins a node without closing the popover', { timeout: 60_000 }, async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-portable-'));
    const repo = path.join(root, 'Project');
    const client = path.join(root, 'Portable client');
    const config = path.join(client, 'guiConfigs');
    let app;
    try {
        await fs.mkdir(repo);
        await fs.mkdir(config, { recursive: true });
        const source = path.join(config, 'guiNDB.db');
        const db = new DatabaseSync(source);
        try {
            db.exec('CREATE TABLE ProfileItem(ConfigType INTEGER, Remarks TEXT, Address TEXT, Port INTEGER, Password TEXT)');
            const insert = db.prepare('INSERT INTO ProfileItem VALUES (6, ?, ?, ?, ?)');
            for (let i = 1; i <= 30; i++) insert.run('Exit ' + i, 'relay.example.invalid', 440 + i, 'fixture-secret');
        } finally {
            db.close();
        }
        const original = await fs.readFile(source);
        const binary = path.join(root, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
        await fs.writeFile(binary, process.platform === 'win32'
            ? '@echo off\r\nif "%1"=="--version" (echo 2.4.3) else (echo opencode/big-pickle)\r\n'
            : '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 2.4.3; else echo opencode/big-pickle; fi\n', { mode: 0o755 });
        app = await launch(path.join(root, 'Profile'));
        const page = await app.firstWindow();
        page.setDefaultTimeout(10_000);
        await page.setViewportSize({ width: 1280, height: 800 });
        const saved = await page.evaluate(customPath => window.workspace.saveEngineConfig({
            activeEngine: 'opencode', enabledEngines: ['opencode'], customPaths: { opencode: customPath },
            cliModels: { opencode: 'opencode/big-pickle' }, opencodeFreeOnly: true,
        }), binary);
        assert.equal(saved.status, 'ok');
        const open = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [repo] }, await app.evaluate(({ app }) => app.getPath('home')));
        await open.click();
        await page.locator('.desktop-header-wrap[data-active-project="Project"]').waitFor();
        await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
        await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'Network & proxy', exact: true }).click();
        await settings.getByRole('tab', { name: 'Engine & Nodes', exact: true }).click();
        await app.evaluate(({ dialog }, folder) => {
            dialog.showOpenDialog = async (owner, options) => {
                if (owner.isDestroyed() || !options.properties.includes('openDirectory')) throw new Error('Expected folder dialog');
                return { canceled: false, filePaths: [folder] };
            };
        }, client);
        await settings.getByRole('button', { name: 'Choose proxy client folder' }).click();
        const commit = settings.getByRole('button', { name: 'Import selected (1)' });
        await commit.waitFor();
        assert.ok(!(await settings.innerText()).includes('fixture-secret'));
        await commit.click();
        await settings.locator('.xratu-proxy-node-bench li').nth(29).waitFor();
        assert.deepEqual(await fs.readFile(source), original);
        await page.keyboard.press('Escape');
        await settings.waitFor({ state: 'detached' });
        await page.locator('.xratu-proxy-pill').click();
        const pop = page.locator('.xratu-proxy-popover');
        const nodes = pop.locator('.xratu-proxy-pop-node');
        const smart = pop.getByRole('button', { name: 'OpenCode Smart', exact: true });
        await smart.waitFor();
        await nodes.nth(29).click();
        await pop.locator('.xratu-proxy-pop-node.is-selected').getByText('Exit 30', { exact: true }).waitFor();
        assert.equal(await pop.locator('.xratu-proxy-pop-option.is-selected').count(), 0);
        const rotation = () => page.evaluate(async () => (await window.workspace.getNetworkState()).state.config.builtin.opencodeSmartRotation);
        assert.equal(await rotation(), false);
        await smart.click();
        await pop.locator('.xratu-proxy-pop-option.is-selected').getByText('OpenCode Smart').waitFor();
        assert.equal(await rotation(), true);
        await pop.getByRole('searchbox').fill('Exit 23');
        assert.equal(await nodes.count(), 1);
        await nodes.first().click();
        await pop.locator('.xratu-proxy-pop-node.is-selected').getByText('Exit 23', { exact: true }).waitFor();
        assert.equal(await rotation(), false);
        await pop.getByRole('searchbox').clear();
        for (const locale of ['en', 'fa']) {
            if (locale === 'fa') {
                await page.keyboard.press('Escape');
                await pop.waitFor({ state: 'detached' });
                await page.setViewportSize({ width: 1280, height: 740 });
                await page.locator('aside.desktop-sidebar').getByRole('button', { name: 'Settings', exact: true }).click();
                await settings.locator('.desktop-settings-nav').getByRole('button', { name: 'General', exact: true }).click();
                await chooseDropdownOption(page, settings.locator('#settings-language'), 'فارسی');
                await page.locator('html[dir=rtl]').waitFor();
                await page.keyboard.press('Escape');
                await page.locator('.desktop-settings-modal').waitFor({ state: 'detached' });
                await page.locator('.xratu-proxy-pill').click();
            }
            for (const width of [1280, 430]) {
                await page.setViewportSize({ width, height: 740 });
                await page.waitForFunction(narrow => document.querySelector('.xratu-proxy-popover')?.classList.contains('is-compact') === narrow, width === 430);
                await nodes.last().scrollIntoViewIfNeeded();
                if (width === 1280) {
                    const find = await pop.locator('.xratu-smart-find-row').boundingBox();
                    const studio = await pop.locator('.xratu-proxy-studio-foot-btn').boundingBox();
                    assert.ok(find && studio && studio.y - find.y - find.height <= 14, 'No spacer under Find clean IP');
                }
                assert.ok(await pop.locator('.xratu-proxy-pop-nodes').evaluate(el => el.clientHeight >= 75));
                assert.ok(await pop.evaluate(el => {
                    const rect = el.getBoundingClientRect();
                    return ['.xratu-proxy-pop-head', 'input[type="search"]', '.xratu-proxy-pop-node:last-child'].every(selector => {
                        const box = el.querySelector(selector).getBoundingClientRect();
                        return box.top >= rect.top && box.bottom <= rect.bottom;
                    });
                }), 'The header, search box and final node remain inside the popover');
                if (screenshotDirectory) await page.screenshot({ path: path.join(screenshotDirectory, `proxy-pin-${locale}-${width}.png`) });
            }
        }
        await page.keyboard.press('Escape');
        await pop.waitFor({ state: 'detached' });
    } finally {
        await app?.close().catch(() => undefined);
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('Projects manager and skills.sh marketplace in both locales', { timeout: 115_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-manager-'));
    const profile = path.join(root, 'Profile');
    const repo = path.join(root, 'Atlas');
    let app;
    try {
        await fs.mkdir(repo);
        await fs.mkdir(profile);
        const id = require('node:crypto').randomUUID();
        const live = process.env.XRATU_QA_LIVE_SKILLS === '1';
        await fs.writeFile(path.join(profile, 'projects.json'), JSON.stringify({
            version: 1, locale: 'en', projects: [{ id, name: 'Atlas', path: await fs.realpath(repo) }],
            ...(!live && { network: { offline: true, proxyMode: 'auto', proxyUrl: '', noProxy: '' } }),
        }));
        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(18_000);
        for (const locale of ['en', 'fa']) {
            const fa = locale === 'fa';
            if (fa) {
                await page.evaluate(() => window.workspace.setLocale('fa'));
                await page.reload();
            }
            await page.setViewportSize({ width: 1280, height: 740 });
            await page.locator('aside.desktop-sidebar').getByRole('button', { name: fa ? 'تنظیمات' : 'Settings', exact: true }).click();
            const dialog = page.locator('.desktop-settings-modal');
            const nav = dialog.locator('.desktop-settings-nav');
            await nav.getByRole('button', { name: fa ? 'پروژه ها' : 'Projects', exact: true }).click();
            await dialog.locator('button.desktop-project-entry').first().waitFor();
            if (screenshotDirectory) await verifySettingsLayout(page, locale, 'project-list');
            await dialog.locator('button.desktop-project-entry').click();
            if (!fa) {
                const name = dialog.getByLabel('Project name', { exact: true });
                await name.fill('Atlas Studio');
                await name.press('Enter');
                await dialog.getByText('Atlas Studio', { exact: true }).first().waitFor();
                const icon = dialog.getByRole('button', { name: 'Project icon', exact: true });
                await icon.click();
                await dialog.getByRole('button', { name: 'Rocket', exact: true }).click();
                await dialog.getByRole('button', { name: 'Rocket', pressed: true }).waitFor();
                await dialog.getByRole('button', { name: 'Sky blue' }).click();
                await dialog.getByRole('button', { name: 'Sky blue', pressed: true }).waitFor();
                if (screenshotDirectory) await verifySettingsLayout(page, locale, 'icon-picker');
                await icon.click();
                await dialog.getByRole('switch', { name: 'Pin project' }).click();
                await dialog.getByRole('switch', { name: 'Pin project', checked: true }).waitFor();
                await dialog.getByRole('button', { name: 'Archive', exact: true }).click();
                await dialog.getByRole('button', { name: 'Restore project' }).click();
                await dialog.getByRole('button', { name: 'Archive', exact: true }).waitFor();
            }
            await dialog.locator('.desktop-icon-trigger .tone-sky .desktop-project-symbol').waitFor();
            if (!fa) {
                await dialog.getByRole('button', { name: 'Provider', exact: true }).click();
                await page.getByRole('option', { name: 'Codex', exact: true }).click();
                await dialog.getByRole('button', { name: 'Save', exact: true }).click();
            }
            await dialog.locator('.desktop-project-settings').getByText('Codex', { exact: true }).first().waitFor();
            assert.equal(await dialog.locator('.desktop-project-settings input').first().inputValue(), 'Atlas Studio');
            await verifySettingsLayout(page, locale, 'manager');
            await nav.getByRole('button', { name: fa ? 'مهارت ها، قوانین و هوک ها' : 'Skills, rules & hooks', exact: true }).click();
            await dialog.getByRole('tab', { name: fa ? 'فروشگاه' : 'Marketplace', exact: true }).click();
            const market = dialog.locator('.desktop-skill-market');
            const search = market.getByRole('searchbox');
            if (live) {
                await market.locator('button.desktop-project-entry').first().waitFor();
                await verifySettingsLayout(page, locale, 'leaderboard');
                await search.fill('find-skills');
                await market.locator('button.desktop-project-entry').filter({ hasText: 'vercel-labs/skills' }).first().waitFor();
            } else {
                await market.getByRole('alert').waitFor();
                await search.fill('x');
                await market.getByRole('status').waitFor();
            }
            await verifySettingsLayout(page, locale, 'market');
            if (live && !fa) {
                await market.locator('button.desktop-project-entry').filter({ hasText: 'vercel-labs/skills' }).first().click();
                await market.getByRole('button', { name: 'Install skill' }).waitFor();
                await verifySettingsLayout(page, locale, 'review');
                await market.getByRole('button', { name: 'Install skill' }).click();
                await dialog.getByText('$find-skills', { exact: true }).first().waitFor();
                assert.match(await fs.readFile(path.join(repo, '.xratu/skills/find-skills/SKILL.md'), 'utf8'), /name: find-skills/);
                await dialog.getByRole('button', { name: 'Find in Marketplace find-skills', exact: true }).click();
                await market.locator('button.desktop-project-entry').filter({ hasText: 'vercel-labs/skills' }).first().click();
                await market.getByRole('button', { name: 'Up to date' }).waitFor();
            }
        }
        const saved = await page.evaluate(id => window.workspace.updateProject(id, {
            defaultMode: 'ask', defaultWorkspace: 'worktree',
        }), id);
        assert.equal(saved.status, 'ok');
        const failed = await page.evaluate(id => window.workspace.newThread(id), id);
        assert.equal(failed.status, 'error');
        execFileSync('git', ['init', '-q', repo], { windowsHide: true });
        execFileSync('git', ['-C', repo, '-c', 'user.name=Xratu QA', '-c', 'user.email=qa@xratu.local',
            'commit', '-q', '--allow-empty', '-m', 'Initial commit'], { windowsHide: true });
        const next = await page.evaluate(id => window.workspace.newThread(id), id);
        assert.equal(next.status, 'ok');
        const { thread } = await page.evaluate(id => window.workspace.readThread(id), id);
        assert.equal(thread.defaultMode, 'ask');
        assert.deepEqual(thread.composerModel, { engineId: 'codex', model: 'default' });
        assert.ok(thread.worktreePath && thread.worktreePath !== repo);
        assert.ok(thread.worktreeBranch);
    } finally {
        if (app) await app.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});
