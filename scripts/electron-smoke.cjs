// Developer-only process test. No project files, provider credentials or windows are involved.
const { app, utilityProcess } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startProvider } = require('../test/loopback.cjs');

app.setPath('userData', process.argv[2]);

async function smoke() {
    await app.whenReady();
    const provider = await startProvider();
    let child;
    try {
        child = utilityProcess.fork(path.join(__dirname, 'electron-worker.cjs'));
        let output = '';
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Worker timed out')), 15000);
            child.once('spawn', () => child.postMessage({ url: provider.url }));
            child.once('exit', code => {
                clearTimeout(timer);
                reject(new Error('Worker exited before completion: ' + code));
            });
            child.on('message', event => {
                if (typeof event.text === 'string') output += event.text;
                if (event.error || event.done) {
                    clearTimeout(timer);
                    if (event.error) reject(new Error(event.error));
                    else resolve();
                }
            });
        });
        assert.equal(output, 'Hello desktop');
        assert.equal(provider.calls.length, 1);
        console.log('Passed Electron utility process → Xratu engine → local HTTP → streamed reply');
    } finally {
        child?.kill();
        await provider.close();
    }
}
smoke().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
