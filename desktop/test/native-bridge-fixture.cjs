const assert = require('node:assert/strict');

const [engine, ...args] = process.argv.slice(2);
const codex = engine === 'codex';
const nativeId = codex ? 'eeeeeeee-aaaa-4bbb-8888-111111111111' : 'native-opencode-fixture';

function event(value) {
    console.log(JSON.stringify(codex ? value : { sessionID: nativeId, ...value }));
}

function text(value) {
    event(codex
        ? { type: 'item.completed', item: { type: 'agent_message', id: 'assistant', text: value } }
        : { type: 'text', part: { text: value } });
}

function bridge() {
    if (!codex) return JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).mcp.xratu;
    const config = name => JSON.parse(args.find(arg => arg.startsWith(name + '=')).slice(name.length + 1));
    return { url: config('mcp_servers.xratu.url'), headers: { Authorization: config('mcp_servers.xratu.http_headers.Authorization') } };
}

async function main() {
    if (args.includes('--version')) {
        console.log(codex ? 'codex-cli 0.150.0' : 'opencode 2.4.2');
        return;
    }
    if (args[0] === 'models' || args.includes('models') && !args.includes('run')) {
        console.log('opencode/gpt-5-nano');
        return;
    }
    const chunks = [];
    if (codex) for await (const chunk of process.stdin) chunks.push(chunk);
    const prompt = codex ? Buffer.concat(chunks).toString() : args.at(-1);
    const { url, headers } = bridge();
    async function tool(name, args = {}, error = false) {
        const response = await fetch(url, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: args } }),
        });
        assert.equal(response.status, 200);
        const { result } = await response.json();
        const output = result.content[0].text;
        assert.equal(Boolean(result.isError), error, output);
        return output;
    }

    event(codex ? { type: 'thread.started', thread_id: nativeId } : { type: 'step_start' });
    if (prompt.endsWith('Steering fixture correction')) {
        assert.ok(args.includes(nativeId), 'Steering must resume the native session');
        text('Native CLI received the correction.');
        return;
    }
    if (prompt.endsWith('Hold native run for steering')) {
        // A CLI can report the bridge call started without a corresponding
        // completion event. Its HTTP request itself has finished.
        event(codex
            ? { type: 'item.started', item: { type: 'mcp_tool_call', id: 'status', server: 'xratu', tool: 'browser_status' } }
            : { type: 'tool_use', part: { callID: 'status', tool: 'xratu_browser_status', state: { status: 'running' } } });
        await tool('browser_status');
        text('Native CLI is waiting for steering.');
        await new Promise(resolve => setTimeout(resolve, 16_000));
        text('Steering never arrived.');
        return;
    }

    const { site, sha256 } = JSON.parse(prompt.trim().split("\n").at(-1));
    await tool('browser_open', { url: `${site}/${engine}` });
    // The server releases both engines only after both browsers have opened.
    await fetch(`${site}/ready/${engine}`);
    const status = JSON.parse(await tool('browser_status'));
    assert.equal(status.url, `${site}/${engine}`);
    const snapshot = await tool('browser_snapshot');
    assert.match(snapshot, /Fixture input/);
    assert.match(snapshot, new RegExp(engine));
    assert.match(await tool('browser_click', { locator: '#hidden' }, true), /visible/);
    assert.match(await tool('browser_evaluate', { expression: '({ payload: "x".repeat(70000) })' }, true), /64 KiB/);
    const filled = JSON.parse(await tool('browser_fill', { locator: 'role=textbox[name="Fixture input"]', text: engine }));
    assert.equal(filled.error, undefined);
    const evaluated = await tool('browser_evaluate', { expression: 'document.querySelector("#field").value' });
    assert.equal(evaluated, engine);
    assert.equal(JSON.parse(await tool('browser_status')).error, undefined);
    const download = JSON.parse(await tool('download_file', { url: `${site}/artifact`, filename: `${engine}.txt`, sha256, route: 'direct' }));
    assert.ok(download.id);
    assert.ok(download.path.endsWith(`${engine}.txt`));
    assert.equal(download.status, 'completed');
    const command = `"${process.execPath}" -e "fetch('${site}/process/${engine}').then(r => r.text()).then(console.log).catch(() => process.exit(1))"`;
    let output;
    if (codex) {
        output = await tool('run_terminal_command', { command, background: true, wait: true });
    } else {
        const job = await tool('run_terminal_command', { command, background: true });
        const jobId = job.match(/job-[a-f0-9-]{36}/)?.[0];
        assert.ok(jobId, job);
        output = await tool('process', { action: 'wait', jobId });
    }
    assert.match(output, /managed job finished/);
    text(`Bridge complete for ${engine}.`);
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
