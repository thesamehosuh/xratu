const http = require('node:http');
const assert = require('node:assert/strict');

async function startProvider() {
    const calls = [];
    const server = http.createServer(async (req, res) => {
        try {
            assert.equal(req.method, 'POST');
            assert.equal(req.url, '/v1/chat/completions');
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = JSON.parse(Buffer.concat(chunks));
            assert.equal(body.model, 'fixture');
            assert.equal(body.stream, true);
            assert.equal(body.messages.at(-1).content, 'hello');
            calls.push(body);
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            for (const delta of [{ content: 'Hello' }, { content: ' desktop' }]) {
                res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
            }
            res.end('data: [DONE]\n\n');
        } catch (error) {
            res.writeHead(400);
            res.end(error.message);
        }
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        url: 'http://127.0.0.1:' + server.address().port, calls,
        close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
    };
}
module.exports = { startProvider };
