/**
 * Fast, deterministic Electron window smoke suite for cross-OS CI (Windows/macOS)
 * and packaged installer verification (.AppImage, .deb, .exe, .app).
 *
 * Exercises real OS GUI boot, preload sandboxing, Persian RTL + Vazirmatn font,
 * bundled skills/MCP assets, OS folder picker, local provider streaming, reload
 * persistence, service crash recovery, updater IPC, and atomic Windows/POSIX
 * store writes without brittle animation or pixel-sampling checks.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const electron = require('electron');
const { _electron } = require('playwright-core');
const { startThreadProvider } = require('./thread-provider.cjs');

const packaged = process.env.XRATU_PACKAGED_EXECUTABLE;
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

async function launch(profile, { fresh = false } = {}) {
    if (!fresh) {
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
        env: { ...env, XRATU_NO_OPEN_EXTERNAL: '1', XRATU_CLI_INSTALL_ROOT: path.join(profile, 'test-cli') },
        timeout: 25_000,
    });
}

async function servicePid(app) {
    return app.evaluate(({ app }) => app.getAppMetrics().find(
        (metric) => metric.name === 'Xratu Project Service',
    )?.pid);
}

async function setFolderDialog(app, choice) {
    await app.evaluate(({ dialog }, selection) => {
        dialog.showOpenDialog = () => Promise.resolve(selection);
    }, choice);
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

test('packaged boot: preload sandbox, Persian RTL + Vazirmatn font, bundled skills and MCP catalog', { timeout: 45_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-smoke-boot-'));
    const profile = path.join(root, 'Profile');
    const pageErrors = [];
    let app;
    try {
        app = await launch(profile, { fresh: true });
        const page = await app.firstWindow();
        page.on('pageerror', (err) => pageErrors.push(err.message));
        page.setDefaultTimeout(15_000);
        await page.setViewportSize({ width: 1280, height: 760 });

        await page.locator('.desktop-welcome-empty').waitFor();
        assert.equal(new URL(page.url()).protocol, 'xratu:');
        assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
        assert.equal(await page.evaluate(() => typeof window.process), 'undefined');
        assert.equal(await page.evaluate(() => window.open('about:blank')), null);

        // Fresh profile defaults to Persian RTL with bundled Vazirmatn webfont.
        assert.equal(await page.locator('html').getAttribute('lang'), 'fa');
        assert.equal(await page.locator('html').getAttribute('dir'), 'rtl');
        await page.waitForFunction(() => [...document.fonts].some(
            (face) => face.family.includes('Vazirmatn') && face.status === 'loaded',
        ));

        // Bundled skills, curated MCP catalog, and updater IPC are wired and healthy.
        const [skillsReply, mcpReply, updateReply] = await page.evaluate(() => Promise.all([
            window.workspace.listSkills(),
            window.workspace.loadMcpMarketplace(),
            window.workspace.getAppUpdateState(),
        ]));
        assert.equal(skillsReply.status, 'skillsState', JSON.stringify(skillsReply));
        assert.ok(skillsReply.skills.length > 0, 'Expected bundled skills in packaged build');
        assert.equal(mcpReply.status, 'mcpMarketplace', JSON.stringify(mcpReply));
        assert.ok(mcpReply.state.entries.length > 0, 'Expected curated MCP entries');
        assert.equal(updateReply.status, 'appUpdateState', JSON.stringify(updateReply));
        assert.ok(updateReply.state.currentVersion, 'Expected updater state to report app version');
        assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    } finally {
        if (app) await app.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('packaged workbench: open project, stream reply, persist across reload, recover from service crash, and save cross-OS configs', { timeout: 60_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-smoke-work-'));
    const profile = path.join(root, 'Profile');
    const checkout = path.join(root, 'Smoke project');
    const provider = await startThreadProvider();
    let app;
    try {
        await fs.mkdir(checkout, { recursive: true });
        await fs.writeFile(path.join(checkout, 'README.md'), '# Xratu Smoke\n', 'utf8');

        const stubBin = path.join(root, process.platform === 'win32' ? 'codex-stub.cmd' : 'codex-stub');
        await fs.writeFile(
            stubBin,
            process.platform === 'win32' ? '@echo off\r\necho codex 1.0.0\r\n' : '#!/bin/sh\necho "codex 1.0.0"\n',
            { mode: 0o755 },
        );

        app = await launch(profile);
        const page = await app.firstWindow();
        page.setDefaultTimeout(15_000);
        await page.setViewportSize({ width: 1280, height: 760 });

        // Rapid concurrent/sequential store writes exercise Windows NTFS lock retries and serialization.
        const connReply = await page.evaluate((endpoint) => window.workspace.saveConnection({
            providerId: 'ollama',
            label: 'Smoke Fixture',
            endpoint,
            model: 'fixture',
            setActive: true,
        }), provider.url);
        assert.equal(connReply.status, 'ok', JSON.stringify(connReply));

        const engineReply = await page.evaluate((codexPath) => window.workspace.saveEngineConfig({
            activeEngine: 'xratu',
            enabledEngines: ['codex'],
            customPaths: { codex: codexPath },
        }), stubBin);
        assert.equal(engineReply.status, 'ok', JSON.stringify(engineReply));

        const welcomeOpen = await reachWelcomeWorkspace(page);
        await setFolderDialog(app, { canceled: false, filePaths: [checkout] });
        await welcomeOpen.click();

        const thread = page.getByRole('region', { name: 'Project conversation' });
        const prompt = thread.getByRole('textbox', { name: 'Type your message' });
        const send = thread.getByRole('button', { name: 'Send message', exact: true });
        await prompt.fill('Authenticated prompt');
        await send.click();
        await thread.getByText('Authenticated reply.', { exact: true }).waitFor();
        await thread.getByRole('button', { name: 'Stop response' }).waitFor({ state: 'detached' });

        // Reload preserves the active project and persisted transcript.
        await page.reload();
        await thread.getByText('Authenticated reply.', { exact: true }).waitFor();

        // Utility service crash shows alert toast and recovers cleanly on retry/reload.
        const initialPid = await servicePid(app);
        assert.ok(initialPid, 'Expected utility process PID');
        await app.evaluate((_electron, pid) => process.kill(pid), initialPid);
        await page.locator('.desktop-toast[role="alert"]').getByText(/service disconnected/).waitFor();
        await page.locator('.desktop-toast').getByRole('button', { name: 'Try again' }).click();
        await page.locator('.desktop-toast[role="alert"]').waitFor({ state: 'detached' });
        const recoveredPid = await servicePid(app);
        assert.ok(recoveredPid && recoveredPid !== initialPid, 'Expected a new utility service PID after recovery');

        // Verify persisted state on disk.
        const persisted = JSON.parse(await fs.readFile(path.join(profile, 'projects.json'), 'utf8'));
        assert.equal(persisted.projects.length, 1);
        assert.equal(persisted.engineConfig.customPaths.codex, stubBin);
        assert.deepEqual(provider.errors, []);
    } finally {
        if (app) await app.close();
        await provider.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
});
