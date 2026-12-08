const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xratu-electron-smoke-'));
try {
    // GUI development hosts can export this flag to their child terminals.
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const run = spawnSync(electron, [path.join(__dirname, 'electron-smoke.cjs'), profile], {
        env, stdio: 'inherit', timeout: 45000,
    });
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
} finally {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
