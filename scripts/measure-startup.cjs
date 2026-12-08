const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { _electron } = require('playwright-core');
const { MAX_STORED_TURNS } = require('../packages/engine/out/local/historyBounds.js');
const { LocalSessionStore } = require('../packages/engine/out/local/localSessionStore.js');

const savedThreads = 1_000;
const projectFiles = 10_000;
const lastReply = `Startup fixture reply ${MAX_STORED_TURNS}`;

async function preparePopulatedProfile(root, profile) {
    const workspace = path.join(root, 'Startup fixture project');
    await fs.mkdir(workspace);
    await fs.mkdir(profile);
    const project = { id: randomUUID(), name: path.basename(workspace), path: workspace };
    await fs.writeFile(path.join(profile, 'projects.json'), JSON.stringify({ version: 1, locale: 'en', projects: [project] }));
    const store = new LocalSessionStore(path.join(profile, 'projects', project.id));

    const history = Array.from({ length: MAX_STORED_TURNS }, (_, index) => {
        const id = randomUUID();
        const createdAt = Date.now();
        return [
            { id, role: 'user', content: `Startup fixture prompt ${index + 1}`, status: 'complete', createdAt },
            { id, role: 'assistant', content: `Startup fixture reply ${index + 1}`, status: 'complete', createdAt },
        ];
    }).flat();
    const snapshot = { workspace, model: null, summary: null, localHistory: [], uiHistory: history.slice(0, 2) };
    for (let index = 1; index < savedThreads; index++) {
        assert.ok(await store.save(randomUUID(), snapshot));
    }
    // Group files so preparing the fixture has bounded filesystem concurrency.
    const filesPerFolder = 100;
    for (let folder = 0; folder < projectFiles / filesPerFolder; folder++) {
        const directory = path.join(workspace, `folder-${folder}`);
        await fs.mkdir(directory);
        await Promise.all(Array.from({ length: filesPerFolder }, (_, index) =>
            fs.writeFile(path.join(directory, `file-${index}.txt`), 'Startup fixture file\n')));
    }
    const latest = randomUUID();
    assert.ok(await store.save(latest, { ...snapshot, uiHistory: history }));
    const sessions = await store.list(workspace);
    assert.equal(sessions.length, savedThreads);
    assert.equal(sessions[0]?.id, latest);
    assert.equal((await store.load(latest))?.uiHistory.length, history.length);
}

function summarize(values) {
    const sorted = values.toSorted((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    const lowerMiddle = Math.floor((sorted.length - 1) / 2);
    return {
        min: sorted[0],
        median: (sorted[lowerMiddle] + sorted[middle]) / 2,
        p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
        max: sorted.at(-1),
    };
}

async function sample(executablePath, profile, populated) {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const started = performance.now();
    const app = await _electron.launch({
        executablePath,
        args: [`--user-data-dir=${profile}`, '--lang=en-US'],
        env,
        chromiumSandbox: true,
        timeout: 25_000,
    });
    try {
        const page = await app.firstWindow();
        await page.locator('button[aria-disabled="false"]').and(page.getByRole('button', { name: 'Open folder', exact: true }))
            .waitFor({ timeout: 15_000 });
        const pickerMs = Math.round(performance.now() - started);
        let transcriptMs;
        if (populated) {
            await page.getByRole('log').getByText(lastReply, { exact: true }).waitFor({ timeout: 15_000 });
            transcriptMs = Math.round(performance.now() - started);
        }
        assert.equal(await page.getByRole('alert').count(), 0, 'Startup reached the workbench without an error');
        const workingSetKiB = await app.evaluate(({ app }) => {
            const metrics = app.getAppMetrics();
            return {
                main: metrics.find(entry => entry.type === 'Browser')?.memory.workingSetSize,
                renderer: metrics.filter(entry => entry.type === 'Tab').reduce((sum, entry) => sum + entry.memory.workingSetSize, 0),
                service: metrics.find(entry => entry.name === 'Xratu Project Service')?.memory.workingSetSize,
            };
        });
        assert.ok(workingSetKiB.main && workingSetKiB.renderer && workingSetKiB.service);
        return { pickerMs, transcriptMs, workingSetKiB };
    } finally {
        await app.close();
    }
}

async function main() {
    const executable = process.env.XRATU_PACKAGED_EXECUTABLE;
    assert.ok(executable, 'Set XRATU_PACKAGED_EXECUTABLE to a packaged app executable');
    const executablePath = path.resolve(executable);
    const sampleCount = Number(process.env.XRATU_BENCH_RUNS ?? 20);
    assert.ok(Number.isSafeInteger(sampleCount) && sampleCount > 0, 'XRATU_BENCH_RUNS must be a positive integer');
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-startup-')));
    try {
        console.log(JSON.stringify({ executablePath, platform: process.platform, architecture: process.arch,
            node: process.version, kernel: os.release(), cpu: os.cpus()[0]?.model, memoryBytes: os.totalmem(),
            fixture: { savedThreads, projectFiles, maxStoredTurns: MAX_STORED_TURNS }, sampleCount }));
        for (const label of ['empty', 'populated']) {
            const profile = path.join(root, label);
            const populated = label === 'populated';
            if (populated) await preparePopulatedProfile(root, profile);
            const samples = [];
            for (let run = 1; run <= sampleCount; run++) {
                const measurement = await sample(executablePath, profile, populated);
                samples.push(measurement);
                console.log(JSON.stringify({ profile: label, run, ...measurement }));
            }
            const statistics = { pickerMs: summarize(samples.map(row => row.pickerMs)) };
            if (populated) statistics.transcriptMs = summarize(samples.map(row => row.transcriptMs));
            const workingSetKiB = Object.fromEntries(['main', 'renderer', 'service'].map(name =>
                [name, summarize(samples.map(row => row.workingSetKiB[name]))]));
            console.log(JSON.stringify({ profile: label, statistics, workingSetKiB }));
        }
    } finally {
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
