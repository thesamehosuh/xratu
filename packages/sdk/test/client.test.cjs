const assert = require('node:assert/strict');
const test = require('node:test');
const { XratuClient, XratuRunHandle, openXratuEventStream } = require('../out/index.js');

test('proxy helpers expose settings and nodes while preserving RPC reply envelopes', async () => {
  const commands = [];
  const config = { offline: false, proxyMode: 'auto', proxyUrl: '', noProxy: '' };
  const nodes = [{ id: 'node-enabled', enabled: true }, { id: 'node-disabled', enabled: false }];
  const client = new XratuClient('http://127.0.0.1', 'test', { fetchImpl: async (_url, init) => {
    const command = JSON.parse(init.body); commands.push(command);
    if (command.type === 'getNetworkState') return Response.json({ status: 'networkState', state: { config } });
    if (command.type === 'proxyGetStatus') return Response.json({ status: 'proxyStatus', proxy: { nodes } });
    if (command.type === 'proxySetThreadRoute') return Response.json({ status: 'thread', thread: { ...identity, proxyRoute: command.route } });
    if (command.type === 'saveNetworkConfig') return Response.json({ status: 'ok', snapshot: { network: { config } } });
    return Response.json({ status: 'proxyStatus', proxy: { nodes } });
  } });
  assert.equal((await client.proxy.networkState()).status, 'networkState');
  assert.deepEqual(await client.proxy.getSettings(), config);
  assert.deepEqual(await client.proxy.listNodes(), nodes);
  assert.equal((await client.proxy.selectThreadNode('project', 'session', 'node-enabled')).proxyRoute, 'node:node-enabled');
  assert.deepEqual(commands.find(c => c.type === 'proxySetThreadRoute'), {
    type: 'proxySetThreadRoute', projectId: 'project', sessionId: 'session', route: 'node:node-enabled',
  });
  await assert.rejects(() => client.proxy.selectThreadNode('project', 'session', 'node-disabled'), e => e.code === 'proxy_node_unavailable');
  await assert.rejects(() => client.proxy.selectThreadNode('project', 'session', 'missing'), e => e.code === 'proxy_node_unavailable');
  assert.equal(commands.filter(c => c.type === 'proxySetThreadRoute').length, 1);
  await client.proxy.saveSettings(config);
  await client.proxy.selectDefaultNode(null);
  await client.proxy.setSubsystemRoute('downloads', 'direct');
  await client.proxy.testNodes({ nodeIds: ['node-enabled'], passive: true });
  assert.deepEqual(commands.at(-1), { type: 'proxyTestNodes', nodeIds: ['node-enabled'], passive: true });
});

test('proxy mutations propagate service errors instead of claiming success', async () => {
  const client = new XratuClient('http://127.0.0.1', 'test', { fetchImpl: async () =>
    Response.json({ status: 'error', code: 'invalidRequest', detail: 'No such thread' }) });
  await assert.rejects(() => client.proxy.setThreadRoute('project', 'missing', 'direct'), e => e.code === 'invalidRequest' && /No such thread/.test(e.message));
});

const identity = { projectId: 'project', sessionId: 'session' };
const pending = { requestId: 'secret-1', label: 'Login', reason: 'Connect provider', delivery: 'file', createdAt: 1 };
const thread = (run, messages = []) => ({ ...identity, messages, run, model: 'test' });
const handle = (initial, events = []) => new XratuRunHandle({
  threads: { read: async () => initial },
  events: async function* () { yield* events; },
}, 'project', 'session', 'run', 0);

test('wait surfaces a secret pause without waiting for another event', async () => {
  const result = await handle(thread({ id: 'run', text: 'Signing in', pendingSecretRequest: pending })).wait();
  assert.equal(result.outcome, 'needs_secret');
  assert.deepEqual(result.pendingSecretRequest, pending);
  assert.equal(result.runId, 'run');
});

test('live secret pauses and terminal rows are scoped to project, session and run', async () => {
  const result = await handle(thread({ id: 'run', text: '' }), [
    { type: 'threadUpdated', seq: 1, thread: { ...thread(null, [{ id: 'run', role: 'assistant', content: 'WRONG' }]), projectId: 'other' } },
    { type: 'threadUpdated', seq: 2, thread: thread({ id: 'another-run', text: '', pendingSecretRequest: pending }) },
    { type: 'threadUpdated', seq: 3, thread: thread({ id: 'run', text: '', pendingSecretRequest: pending }) },
  ]).wait();
  assert.equal(result.outcome, 'needs_secret');
});

test('an aborted wait does not subscribe or hang until its timeout', async () => {
  const controller = new AbortController();
  controller.abort(new Error('cancelled by test'));
  await assert.rejects(() => handle(thread({ id: 'run', text: '' })).wait({ signal: controller.signal }), /cancelled by test/);
});

test('a stream gap surfaces a recovery cursor instead of silently dropping output', async () => {
  await assert.rejects(() => handle(thread({ id: 'run', text: 'partial' }), [
    { type: 'gap', seq: 90, currentSeq: 90, earliestAvailableSeq: 80 },
  ]).wait(), error => error.code === 'event_gap' && error.details.currentSeq === 90 && error.details.thread.run.id === 'run');
});

test('a terminal snapshot recovers a response after the event ring has expired', async () => {
  let reads = 0;
  const h = new XratuRunHandle({
    threads: { read: async () => ++reads === 1 ? thread({ id: 'run', text: '' }) : thread(null, [
      { id: 'run', role: 'assistant', content: 'Recovered', status: 'complete' },
    ]) },
    events: async function* () { yield { type: 'gap', seq: 90, currentSeq: 90 }; },
  }, 'project', 'session', 'run', 0);
  const result = await h.wait();
  assert.equal(result.outcome, 'completed');
  assert.equal(result.text, 'Recovered');
});

test('SSE handles split CRLF, split Persian UTF-8, comments, and gap control frames', async () => {
  const data = new TextEncoder().encode(': ping\r\n\r\ndata: {"type":"runDelta","seq":1,"delta":"سلام"}\r\n\r\nevent: gap\r\ndata: {"type":"gap","currentSeq":70}\r\n\r\n');
  const response = new Response(new ReadableStream({ start(controller) {
    for (const byte of data) controller.enqueue(new Uint8Array([byte]));
    controller.close();
  } }));
  const received = [];
  for await (const event of openXratuEventStream({ origin: 'http://127.0.0.1', headers: {}, fetchImpl: async () => response })) received.push(event);
  assert.equal(received[0].delta, 'سلام');
  assert.deepEqual(received[1], { type: 'gap', currentSeq: 70, seq: 70 });
});

test('run uses the caller runId, explicit project/session, and supplied mode', async () => {
  const commands = [];
  const client = new XratuClient('http://127.0.0.1:1234', 'test-token', { fetchImpl: async (url, init) => {
    const command = JSON.parse(init.body);
    commands.push(command);
    if (command.type === 'read') return Response.json({ status: 'ok', snapshot: {
      projects: [{ id: 'other' }, { id: 'project' }], engineConfig: { activeEngine: 'xratu' },
      connections: [{ id: 'conn', endpoint: 'http://127.0.0.1:9999', model: 'model' }], activeConnectionId: 'conn',
    } });
    if (command.type === 'readThread') return Response.json({ status: 'thread', thread: thread(null) });
    if (command.type === 'proxySetThreadRoute') return Response.json({ status: 'thread', thread: { ...thread(null), proxyRoute: command.route } });
    if (command.type === 'startTurn') return Response.json({ status: 'thread', thread: thread({ id: 'caller-run', text: '' }) });
    throw new Error(`Unexpected command ${command.type}`);
  } });
  const result = await client.threads.run({ prompt: 'Hello', projectId: 'project', sessionId: 'session', runId: 'caller-run', mode: 'plan' });
  assert.equal(result.runId, 'caller-run');
  assert.equal(commands.some(c => c.type === 'proxySetThreadRoute'), false);
  assert.deepEqual(commands.find(c => c.type === 'startTurn'), {
    type: 'startTurn', proxyRoute: 'direct', projectId: 'project', sessionId: 'session', runId: 'caller-run',
    endpoint: 'http://127.0.0.1:9999', model: 'model', connectionId: 'conn', engineId: 'xratu', mode: 'plan', prompt: 'Hello',
  });
});

test('SDK proxy defaults off, supports client and conversation toggles, and preserves explicit routes', async () => {
  const routes=[];
  const client=new XratuClient('http://127.0.0.1','test',{fetchImpl:async(_url,init)=>{
    const c=JSON.parse(init.body);
    if(c.type==='read')return Response.json({status:'ok',snapshot:{projects:[{id:'project'}],engineConfig:{activeEngine:'codex'}}});
    if(c.type==='proxySetThreadRoute'){routes.push(c.route);return Response.json({status:'thread',thread:{...thread(null),proxyRoute:c.route}});}
    if(c.type==='startTurn')routes.push(c.proxyRoute);
    if(c.type==='readThread'||c.type==='startTurn')return Response.json({status:'thread',thread:thread(null)});
    throw new Error(c.type);
  }});
  const run=options=>client.threads.run({projectId:'project',sessionId:'session',engineId:'codex',model:'test',prompt:'Hello',...options});
  assert.equal(client.proxy.isEnabled(),false);
  await run();assert.equal(routes.at(-1),'direct');
  client.proxy.setEnabled(true);await run();assert.equal(routes.at(-1),'inherit');
  client.proxy.setEnabled(false);await run();assert.equal(routes.at(-1),'direct');
  await run({sessionId:undefined,newThread:false});assert.equal(routes.at(-1),'direct');
  await client.proxy.setThreadEnabled('project','session',true);await run();assert.equal(routes.at(-1),'inherit');
  await client.proxy.setThreadRoute('project','session','node:chosen-node');await run();assert.equal(routes.at(-1),'node:chosen-node');
  await run({builtinProxyEnabled:false});assert.equal(routes.at(-1),'direct');
  await run({proxyRoute:'fastest'});assert.equal(routes.at(-1),'fastest');
  client.proxy.setEnabled(false);await run();assert.equal(routes.at(-1),'direct');
});

test('SDK reports a locked proxy vault instead of an empty node list',async()=>{
  const client=new XratuClient('http://127.0.0.1','test',{fetchImpl:async()=>Response.json({status:'proxyStatus',proxy:{vaultState:'locked',nodes:[]}})});
  await assert.rejects(()=>client.proxy.listNodes(),e=>e.code==='proxy_vault_locked');
});


test('runtime discovery rejects remote origins before health requests', async () => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const { discoverRuntimeState } = require('../out/index.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-discovery-'));
  try {
    for (const origin of ['https://example.com', 'http://example.com', 'file:///tmp/test']) {
      await fs.writeFile(path.join(dir, 'runtime-state.json'), JSON.stringify({ version: 1, pid: process.pid, origin }));
      assert.equal(await discoverRuntimeState(dir), undefined);
    }
    await fs.writeFile(path.join(dir, 'runtime-state.json'), JSON.stringify({ version: 1, pid: process.pid, origin: 'http://127.0.0.1:1234' }));
    assert.equal((await discoverRuntimeState(dir)).origin, 'http://127.0.0.1:1234');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});


test('local health probes accept only the literal loopback origin and a valid port', () => {
  const { localRuntimeHealthUrl } = require('../out/index.js');
  assert.equal(localRuntimeHealthUrl('http://127.0.0.1:1234'), 'http://127.0.0.1:1234/v1/health');
  for (const origin of ['http://example.com:1234', 'http://localhost:1234', 'https://127.0.0.1:1234',
    'http://127.0.0.1:0', 'http://127.0.0.1:99999', 'http://127.0.0.1:1234/private',
    'http://user:secret@127.0.0.1:1234', 'http://127.0.0.1:1234/?token=secret', 'http://127.0.0.1:1234/#secret']) {
    assert.throws(() => localRuntimeHealthUrl(origin));
  }
});
