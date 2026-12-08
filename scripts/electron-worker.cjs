const { streamLocalChat } = require('../packages/engine/out/localChat.js');

process.parentPort.once('message', async ({ data }) => {
    try {
        await streamLocalChat(data.url, 'fixture', 'hello', AbortSignal.timeout(10000),
            text => process.parentPort.postMessage({ text }));
        process.parentPort.postMessage({ done: true });
    } catch (error) {
        process.parentPort.postMessage({ error: error.message });
    }
});
