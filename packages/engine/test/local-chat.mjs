import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import fixture from '../../../test/loopback.cjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../out/localChat.js', import.meta.url));

test('compiled CLI streams a real loopback response', async () => {
    const provider = await fixture.startProvider();
    try {
        const result = await run(process.execPath, [cli, provider.url, 'fixture', 'hello'], { timeout: 10000 });
        assert.equal(result.stdout, 'Hello desktop\n');
        assert.equal(provider.calls.length, 1);
    } finally {
        await provider.close();
    }
});

test('local-only process rejects a remote provider before transport', async () => {
    await assert.rejects(run(process.execPath, [cli, 'https://example.invalid', 'fixture', 'hello']),
        error => error.code === 1 && error.stderr.includes('loopback'));
});

test('an already running request can be stopped without waiting for a reply', async () => {
    const { createServer } = await import('node:http');
    const { once } = await import('node:events');
    const { streamLocalChat } = await import('../out/localChat.js');
    const controller = new AbortController();
    const server = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders();
        controller.abort();
    });
    server.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        await assert.rejects(streamLocalChat('http://127.0.0.1:' + server.address().port,
            'fixture', 'stop', AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]), () => {}),
        { name: 'AbortError' });
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});
