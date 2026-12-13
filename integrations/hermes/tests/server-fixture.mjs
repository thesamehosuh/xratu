// Real Xratu service + deterministic model, isolated from the user's profile.
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { watch } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { startHeadlessXratuServer } = require(process.env.XRATU_HEADLESS_ENTRY);
const root = await mkdtemp(path.join(os.tmpdir(), 'hermes-xratu-e2e-'));
const projectPath = path.join(root, 'workspace with spaces $test');
const dataDir = path.join(root, 'xratu');
await mkdir(projectPath);
await writeFile(path.join(projectPath, 'fixture.txt'), 'original\n');
let requests = 0;
const model = http.createServer(async (req, res) => {
  if (req.url === '/artifact') {
    res.end('downloaded through Xratu');
    return;
  }
  if (req.url === '/mcp') {
    if (req.method === 'DELETE') {res.writeHead(204);res.end();return;}
    const buffers=[]; for await (const chunk of req) buffers.push(chunk);
    const rpc=JSON.parse(Buffer.concat(buffers).toString());
    if (!rpc.id) {res.writeHead(202);res.end();return;}
    const result=rpc.method==='initialize' ? {protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}
      : rpc.method==='tools/list' ? {tools:[{name:'greet',description:'Fixture greeting',inputSchema:{type:'object',properties:{}}}]}
      : {content:[{type:'text',text:'fixture-mcp-greeting'}]};
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({jsonrpc:'2.0',id:rpc.id,result})); return;
  }
  if (req.url === '/v1/models' || req.url === '/models') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'fixture-model' }] }));
    return;
  }
  if (req.method !== 'POST') {res.writeHead(404);res.end();return;}
  const buffers = [];
  for await (const chunk of req) buffers.push(chunk);
  const body = JSON.parse(Buffer.concat(buffers).toString());
  requests++;
  const last = body.messages.filter(m => m.role === 'user').at(-1)?.content || '';
  const content = typeof last === 'string' ? last : JSON.stringify(last);
  const task = [...body.messages.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
    .join('\n').matchAll(/TEST:([A-Z_]+)/g)].at(-1)?.[1];
  const afterTool = body.messages.at(-1)?.role === 'tool';
  let text = `fixture:${task || 'HELLO'} — سلام`;
  let tool;
  if (task === 'BRIDGE' && !content.includes('tool_call_id')) {
    const tag = content.match(/<hermes_tool_call id="[a-f0-9]+">/g)?.at(-1);
    text = `${tag}{"name":"fixture_echo","arguments":{"text":"echo from Hermes"}}</hermes_tool_call>`;
  }
  if (task === 'CORE_TOOL') {
    if (!content.includes('tool_call_id')) {
      const tag = content.match(/<hermes_tool_call id="[a-f0-9]+">/g)?.at(-1);
      text = `${tag}${JSON.stringify({name:'read_file', arguments:{path:path.join(projectPath, 'fixture.txt')}})}</hermes_tool_call>`;
    } else text = 'fixture:CORE_TOOL_RESULT';
  }
  if (task === 'APPROVAL' && !afterTool) tool = { name: 'write_file', arguments: JSON.stringify({ path: 'fixture.txt', new_content: 'changed by Xratu\n' }) };
  if (task === 'QUESTION' && !afterTool) tool = { name: 'ask_user_question', arguments: JSON.stringify({ question: 'Choose a color', options: [{ label: 'Blue' }, { label: 'Green' }] }) };
  if (task === 'SECRET' && !afterTool) tool = { name: 'request_secret', arguments: JSON.stringify({ label: 'Fixture password', reason: 'Test secret pause', delivery: 'file' }) };
  const nativeTools = {
    DOWNLOAD:{name:'download_file',arguments:{url:`http://127.0.0.1:${model.address().port}/artifact`,filename:'plugin-download.txt',route:'direct'}},
    PROXY:{name:'proxy_status',arguments:{}},
    SKILL:{name:'skill',arguments:{name:'fixture-skill'}},
    MCP:{name:'mcp__demo__greet',arguments:{}},
  };
  if (nativeTools[task]) {
    if (!afterTool) tool={...nativeTools[task],arguments:JSON.stringify(nativeTools[task].arguments)};
    else text=`FEATURE_RESULT ${JSON.stringify(body.messages.at(-1))}`;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const chunk = delta => res.write(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  if (tool) chunk({ tool_calls: [{ index: 0, id: `tool_${requests}`, type: 'function', function: tool }] });
  else {
    let release;
    if (task === 'STREAM') release = new Promise(resolve => {
      const watcher = watch(root, (_event, file) => {
        if (file === 'release-stream') { watcher.close(); resolve(); }
      });
    });
    for (const [index, part] of [text.slice(0, 8), text.slice(8)].entries()) {
      chunk({ content: part });
      if (index === 0 && release) await release;
      await new Promise(resolve => setTimeout(resolve, task === 'SLOW' ? 3000 : 25));
    }
  }
  res.write(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 17, completion_tokens: 9, total_tokens: 26 } })}\n\n`);
  res.end('data: [DONE]\n\n');
});
await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
const { core, status } = await startHeadlessXratuServer({ dataDir, port: 0, defaultModeLimit: 'full' });
await core.handle({type:'saveNetworkConfig',config:{offline:false,proxyMode:'off',proxyUrl:'',noProxy:''}});
const saved = await core.handle({ type: 'saveConnection', label: 'Fixture', endpoint: `http://127.0.0.1:${model.address().port}/v1`, model: 'fixture-model', setActive: true });
if (saved.status !== 'ok') throw new Error(JSON.stringify(saved));
const opened=await core.handle({type:'open',path:projectPath});
const projectId=opened.snapshot.projects.find(p=>p.path===projectPath).id;
const skill=await core.handle({type:'createSkill',projectId,scope:'project',name:'fixture-skill',description:'Integration test skill',body:'fixture-skill-instructions'});
if(skill.status!=='skillCreated')throw new Error(JSON.stringify(skill));
const mcp=await core.handle({type:'saveMcpServers',projectId,target:'global',servers:[{name:'demo',type:'streamableHttp',url:`http://127.0.0.1:${model.address().port}/mcp`,proxy:'direct',autoApprove:['greet']}]});
if(mcp.status!=='mcpState')throw new Error(JSON.stringify(mcp));
const proxy=await core.handle({type:'proxyAddSubscription',name:'Fixture nodes',
  source:Array.from({length:10},(_,i)=>`socks5://fixture-user:fixture-password@8.8.8.8:${19000+i}#${i<2?'Duplicate%20name':`Fixture%20${i+1}`}`).join('\n')});
if(proxy.status!=='proxyStatus')throw new Error(JSON.stringify(proxy));
process.stdout.write(JSON.stringify({ root, dataDir, projectPath, origin: status.origin }) + '\n');
const stop = async () => {
  await core.shutdown();
  model.closeAllConnections();
  await new Promise(resolve => model.close(resolve));
  await rm(root, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
