// JSON-lines transport between Hermes' synchronous client and Xratu's public SDK.
import { managedCliInvocation } from '../../desktop/host/cli-install';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { XratuClient, XratuRunHandle } from '@xratu/sdk';

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const terminal = new Set(['completed', 'stopped', 'interrupted', 'failed']);
let active;
let cancelled = false;
let stopping;
let stopOnFailure = false;
let startSubmitted = false;
const controller = new AbortController();

async function stop() {
  cancelled = true;
  controller.abort(new Error('Xratu request cancelled'));
  if (active && !stopping) stopping = active.stop();
  await stopping;
}

function checked(reply, expected) {
  if (reply.status !== expected) {
    throw Object.assign(new Error(reply.detail || reply.code || `Expected ${expected}, got ${reply.status}`),
      { code: reply.code || 'unexpected_reply' });
  }
  return reply;
}

async function getProject(client, options) {
  let snapshot = await client.snapshot();
  if (options.projectId) {
    const project = snapshot.projects.find(p => p.id === options.projectId);
    if (!project) throw new Error(`Xratu project ${options.projectId} does not exist`);
    return project;
  }
  const wanted = await realpath(options.projectPath);
  const matches = async (p) => {
    try { return await realpath(p.path) === wanted; } catch { return false; }
  };
  for (const project of snapshot.projects) if (await matches(project)) return project;
  // Do not borrow the selected project/thread from another window.
  snapshot = checked(await client.rpc({ type: 'open', path: wanted }), 'ok').snapshot;
  for (const project of snapshot.projects) if (await matches(project)) return project;
  throw new Error(`Xratu did not open the requested project ${wanted}`);
}

function selection(options, model) {
  const opts = { engineId: options.engineId, mode: options.mode, thinkingLevel: options.thinkingLevel };
  if (options.connectionId) opts.connectionId = options.connectionId;
  if (model?.startsWith('connection/')) {
    if (options.engineId !== 'xratu') throw new Error('Connection-qualified models require the Xratu native provider');
    const [, id, ...parts] = model.split('/');
    if (!id || !parts.length) throw new Error('Invalid Xratu connection model id');
    opts.connectionId = id;
    opts.engineId = 'xratu';
    opts.model = parts.join('/');
  } else if (model && model !== 'xratu') opts.model = model;
  return opts;
}

function inspect(snapshot, health) {
  return {
    detail: `Connected to Xratu ${health.version} (${health.headless ? 'headless' : 'Desktop'})`,
    models: ['xratu', ...(snapshot.connections || []).map(c => `connection/${c.id}/${c.model}`)],
  };
}

async function catalog(client, request) {
  const snapshot = await client.snapshot();
  if (!request.engine || request.engine !== 'xratu') {
    const detected = checked(await client.engines.detect(), 'cliEngines');
    if (!request.engine) return { engines: [{id:'xratu', label:'Xratu native', available:true,
      models:(snapshot.connections || []).map(c=>({id:`connection/${c.id}/${c.model}`,label:`${c.label} / ${c.model}`}))},
      ...detected.engines], activeEngine:snapshot.engineConfig?.activeEngine };
    const engine = detected.engines.find(e => e.id === request.engine);
    if (!engine?.available) throw new Error(engine?.installHint || `${request.engine} is not available in Xratu`);
    const models = engine.models?.length ? engine.models : snapshot.engineConfig?.cliModels?.[request.engine]
      ? [{id:snapshot.engineConfig.cliModels[request.engine]}] : [];
    const providerOf = row => row.provider || (request.engine === 'opencode' && row.id.includes('/') ? row.id.split('/')[0] : request.engine);
    if (!request.provider) return {providers:[...new Set(models.map(providerOf).concat(models.length ? [] : [request.engine]))].map(id=>({id,label:id}))};
    return {models:models.filter(row=>providerOf(row)===request.provider)};
  }
  const connections = snapshot.connections || [];
  if (!request.provider) return {providers:connections.map(c=>({id:c.id,label:`${c.label} (${c.providerId})`, model:c.model})), activeProvider:snapshot.activeConnectionId};
  const connection = connections.find(c=>c.id === request.provider);
  if (!connection) throw new Error('The saved Xratu provider connection no longer exists');
  let models = [], warning;
  try {
    const reply = checked(await client.rpc({type:'inspectConnectionModels',connectionId:connection.id}), 'models');
    models = reply.catalog || reply.models.map(id=>({id}));
  } catch (error) { warning = error.message; }
  if (!models.some(m=>m.id === connection.model)) models.unshift({id:connection.model});
  return {models, defaultModel:connection.model, warning};
}

async function connect(options, timeoutMs) {
  const settings = {url:options.url,dataDir:options.dataDir,token:options.token,
    modeLimit:options.modeLimit || options.mode,timeoutMs:Math.min(timeoutMs,30000)};
  try { return await XratuClient.connect(settings); }
  catch (error) {
    if (error.code !== 'server_not_running' || options.url || !options.autoStart) throw error;
    const args = ['serve','--background','--json'];
    if (options.dataDir) args.push('--data-dir',options.dataDir);
    const invocation = managedCliInvocation(options.serverCommand || 'xratu', args);
    try { await promisify(execFile)(invocation.file,invocation.args,{env:invocation.env,timeout:25000,windowsHide:true}); }
    catch (startup) { throw new Error(`Could not start xratu serve: ${startup.stderr || startup.message}`); }
    return XratuClient.connect(settings);
  }
}

const proxyRoutes = new Set(['inherit','auto','direct','proxy','fastest','opencode-smart']);
async function validateRoute(client, route) {
  if (proxyRoutes.has(route)) return;
  if (typeof route === 'string' && /^node:[A-Za-z0-9_-]{4,64}$/.test(route) &&
      (await client.proxy.listNodes()).some(n => n.id === route.slice(5) && n.enabled)) return;
  throw new Error('Proxy node is missing or disabled, or the route is invalid. Use /proxy to choose again.');
}

async function proxyCommand(client, request) {
  const status = (await client.proxy.status()).proxy;
  let thread;
  if (request.target) thread = await client.threads.read(request.target.projectId,request.target.sessionId);
  if (request.route != null) {
    await validateRoute(client,request.route);
    if (thread) thread = await client.proxy.setThreadRoute(thread.projectId,thread.sessionId,request.route);
  }
  // Only return picker data, never proxy URLs, subscription sources or credentials.
  return {mode:status.mode,coreState:status.coreState,offline:status.offline,
    vaultMode:status.vaultMode,
    vaultState:status.vaultState,
    activeNodeName:status.activeNodeName,threadDefault:status.subsystemDefaults.threads,
    threadRoute:thread?.proxyRoute,
    nodes:status.nodes.filter(n=>n.enabled).map(({id,name,region,latencyMs})=>({id,name,region,latencyMs}))};
}

async function control(handle, request, thread) {
  const command = request.control;
  if (!command || command.action === 'resume') return;
  const run = thread.run;
  if (!run || run.id !== handle.runId) throw new Error('This Xratu run is no longer waiting');
  if (command.action === 'approve' || command.action === 'deny') {
    if (run.pendingApproval?.approvalId !== command.id) throw new Error('Stale Xratu approval id');
    const decisions = Object.fromEntries(run.pendingApproval.approvals.map(a => [a.toolCallId, command.action === 'approve']));
    stopOnFailure = true;
    try { await handle.approve(command.id, { decisions }); }
    catch (error) { if (error.details?.status === 'error') stopOnFailure = false; throw error; }
  } else if (command.action === 'answer') {
    if (run.pendingQuestion?.questionId !== command.id) throw new Error('Stale Xratu question id');
    const ids = new Set(run.pendingQuestion.questions.map(q => q.id));
    if (Object.keys(command.answers).some(id => !ids.has(id))) throw new Error('Unknown Xratu question id');
    stopOnFailure = true;
    try { await handle.answerQuestion(command.id, command.answers); }
    catch (error) { if (error.details?.status === 'error') stopOnFailure = false; throw error; }
  } else if (command.action === 'cancel') await handle.stop();
  else throw new Error('Unsupported Xratu control command');
}

async function wait(handle, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let live = true;
  // Reconnect only after an actual stream failure/gap. Never restart inference.
  for (let attempt = 0; ; attempt++) {
    if (cancelled) throw new Error('Xratu request cancelled');
    try {
      return await handle.wait({
        timeoutMs: Math.max(1, deadline - Date.now()), signal: controller.signal,
        onDelta: delta => { if (live) send({ type: 'delta', text: delta }); },
        onEvent: event => {
          if (live && event.type === 'runDelta' && event.runId === handle.runId && event.channel === 'thinking') {
            send({ type: 'reasoning', text: event.delta });
          }
        },
      });
    } catch (error) {
      if (cancelled || attempt >= 2 || Date.now() >= deadline ||
          !['event_gap', 'event_stream_failed'].includes(error.code) && !(error instanceof TypeError)) throw error;
      // Following a lost stream, deliver the authoritative final text instead of
      // duplicating uncertain token deltas. The run stays the same.
      live = false;
      const seq = (await handleClient.health({ signal: controller.signal, timeoutMs: Math.max(1, deadline - Date.now()) })).currentSeq ?? 0;
      handle = new XratuRunHandle(handleClient, handle.projectId, handle.sessionId, handle.runId, seq);
    }
  }
}

let handleClient;
async function run(request) {
  const options = request.options;
  const client = await connect(options, request.timeoutMs);
  handleClient = client;
  if (cancelled) throw new Error('Xratu request cancelled');
  const health = await client.health();
  if (request.action === 'proxy') {
    send({type:'result',...await proxyCommand(client,request)});
    return;
  }
  if (!health.apiFeatures?.includes('detachedThreads')) {
    throw new Error('This Xratu server needs the detachedThreads API update. Rebuild and restart Xratu or xratu serve from the updated source.');
  }
  if (request.action === 'inspect') {
    send({ type: 'result', ...inspect(await client.snapshot(), health) });
    return;
  }
  if (request.action === 'catalog') {
    send({type:'result',...await catalog(client,request)});
    return;
  }
  const project = await getProject(client, options);
  const resume = request.resume;
  let thread;
  let handle;
  if (resume) {
    if (resume.projectId !== project.id) throw new Error('Xratu project changed; start a new Hermes conversation');
    thread = await client.threads.read(project.id, resume.sessionId);
    if (resume.outcome !== 'completed') {
      if (thread.run && thread.run.id !== resume.runId) throw new Error('Another run replaced the paused Xratu run');
      handle = new XratuRunHandle(client, project.id, resume.sessionId, resume.runId, (await client.health()).currentSeq ?? 0);
      active = handle;
      send({ type: 'started', projectId: project.id, sessionId: handle.sessionId, runId: handle.runId });
      send({ type: 'accepted', projectId: project.id, sessionId: handle.sessionId, runId: handle.runId });
      await control(handle, request, thread);
    } else {
      const last = [...thread.messages].reverse().find(m => m.role === 'assistant');
      if (thread.run || last?.id !== resume.runId) throw new Error('Xratu thread changed outside Hermes; start a new Hermes conversation');
    }
  }
  if (!handle) {
    if (request.control) throw new Error('There is no paused Xratu run to control');
    // The SDK applies the route once, after validating the selected model.
    // Never mutate a stale thread or require node availability to cancel a run.
    if (request.proxyRoute != null) await validateRoute(client, request.proxyRoute);
    const selected = selection(options, request.model);
    const sessionId = resume?.sessionId || (await client.threads.createDetached(project.id)).sessionId;
    const runId = randomUUID();
    // Install cancellation identity BEFORE startTurn so a lost response is recoverable.
    active = new XratuRunHandle(client, project.id, sessionId, runId, 0);
    send({ type: 'started', projectId: project.id, sessionId, runId });
    if (cancelled) throw new Error('Xratu request cancelled');
    stopOnFailure = true;
    startSubmitted = true;
    try {
      handle = await client.threads.run({
        projectId: project.id, sessionId, runId, prompt: request.prompt,
      proxyRoute:request.proxyRoute ?? 'direct',
      ...selected,
    });
    } catch (error) {
      if (error.details?.status === 'error' || ['connection_not_found', 'no_model_connection', 'project_not_found', 'missing_session_id'].includes(error.code)) {
        startSubmitted = false;
        active = undefined;
      }
      throw error;
    }
    active = handle;
    send({ type: 'accepted', projectId: project.id, sessionId: handle.sessionId, runId: handle.runId });
  }
  if (cancelled) { await handle.stop(); throw new Error('Xratu request cancelled'); }
  const result = await wait(handle, request.timeoutMs);
  if (result.outcome === 'timeout') {
    await handle.stop();
    throw new Error(`Xratu run ${handle.runId} timed out and was stopped`);
  }
  if (result.outcome === 'stopped' && request.control?.action === 'cancel') {
    result.outcome = 'completed';
    result.text = 'Xratu run stopped.';
  }
  if (terminal.has(result.outcome) && result.outcome !== 'completed') {
    const row = result.thread.messages.find(m => m.id === result.runId && m.role === 'assistant');
    throw new Error(`Xratu run ${result.outcome}: ${row?.errorDetail || row?.errorKey || result.text || result.runId}`);
  }
  send({ type: 'result', outcome: result.outcome, text: result.text,
    cancelled: result.outcome === 'completed' && request.control?.action === 'cancel',
    projectId: result.projectId, sessionId: result.sessionId, runId: result.runId,
    pendingApproval: result.pendingApproval, pendingQuestion: result.pendingQuestion,
    pendingSecretRequest: result.pendingSecretRequest,
    usage: result.thread.messages.find(m => m.role === 'assistant' && m.id === result.runId)?.usage,
  });
  active = undefined;
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let started = false;
let request;
lines.on('line', line => {
  try {
    const message = JSON.parse(line);
    if (started) {
      if (message.action === 'cancel') void stop().catch(() => undefined);
      return;
    }
    started = true;
    request = message;
    void run(message).catch(async error => {
      const prestart = !startSubmitted && !active;
      // Ambiguous starts/errors must not leave unattended remote work running.
      if (active && stopOnFailure) await active.stop().catch(() => undefined);
      active = undefined;
      const token = request?.options?.token;
      const detail = token ? String(error.message).split(token).join('[redacted]') : String(error.message);
      send({ type: 'error', message: detail, prestart, code: error.code || 'xratu_error' });
      process.exitCode = 1;
    }).finally(() => { lines.close(); process.stdin.destroy(); });
  } catch {
    send({ type: 'error', message: 'Invalid bridge request', code: 'invalid_request' });
    process.exitCode = 1;
    lines.close(); process.stdin.destroy();
  }
});
lines.on('close', () => { if (active) void stop().catch(() => undefined); });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void stop().catch(() => undefined); });
