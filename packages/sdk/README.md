# @xratu/sdk

The TypeScript SDK connects to the local HTTP/SSE API in Xratu or a standalone `xratu serve` process. The same service exposes MCP tools for external clients. SSE streams support reconnecting with `afterSeq`.

## Proxy settings and conversation routes

SDK turns use the Direct route by default: Xratu's built-in proxy is off for SDK
traffic until explicitly enabled. This does not change Desktop's app-wide setting.

```ts
const client = await XratuClient.connect(); // built-in proxy off
client.proxy.setEnabled(true);             // client default for subsequent turns
client.proxy.setEnabled(false);
await client.proxy.setThreadEnabled(projectId, sessionId, true);
await client.proxy.setThreadEnabled(projectId, sessionId, false);
// Or opt in for one run: client.threads.run({ ..., builtinProxyEnabled: true })
```

```ts
const settings = await client.proxy.getSettings();
const nodes = await client.proxy.listNodes(); // safe names, regions, latency; no credentials
// Present nodes as buttons in your gateway, then use the returned stable node ID:
await client.proxy.selectThreadNode(projectId, sessionId, chosenNodeId);
await client.proxy.setThreadRoute(projectId, sessionId, 'direct');
await client.proxy.setThreadRoute(projectId, sessionId, 'inherit');
```

Conversation routes require an operate-scoped token and explicit project/session
IDs. They leave app-wide defaults alone. Missing/disabled nodes are rejected by
`selectThreadNode`. Route restrictions (including Claude's static-route rules)
are enforced by the service. Changes apply to subsequent provider requests.

`proxy.status()` and `proxy.networkState()` retain their RPC reply envelopes and
now have typed proxy/node/config fields. Read settings redact proxy credentials.
`proxy.saveSettings(config)`, `selectDefaultNode(nodeId)`,
`setSubsystemRoute(subsystem, route)` and `testNodes(options)` require an
admin-scoped token. Redacted settings can be read/modified/saved without erasing
the service's existing proxy credentials. API permission errors propagate to the
caller; these helpers do not widen token permissions.

`proxy.status().proxy.vaultState` distinguishes a locked saved vault from a fresh
empty configuration. `listNodes()` throws `proxy_vault_locked` if saved nodes
cannot be unlocked. Updated local installs register a Desktop runtime for
`xratu serve`: saved vaults use a windowless API-only host with the existing
Electron safeStorage broker. The proxy core stays stopped until needed.
`xratu serve --no-keyring` forces a plain Node host; without a desktop session,
connect to an already running keyring-backed API to access saved nodes. Neither
the SDK node picker nor the Hermes gateway needs raw subscription URLs or keys.

## Install from source

From the [repository root](../..), with Node 24 LTS and npm, build the SDK and create its npm tarball. Build the desktop bundle to generate the CLI entry point.

```sh
npm ci
npm run build
npm pack -w @xratu/sdk
```

In your application, run `npm install /path/to/xratu-sdk-0.1.4.tgz`, using the tarball path and filename printed by npm. To put the CLI on `PATH`, run `npm link` from the built repository root and ensure npm's global executable directory is on `PATH`. You can also run `node out/desktop/host/xratu-cli.cjs` directly from the repository root.

## Quick start (TypeScript SDK)

Open **Settings → Code & workspace → API & SDK** and turn on **Enable local API & MCP server**, or run `xratu serve`. Inspect the running server without starting a task or resolving approvals.

```ts
import { XratuClient } from '@xratu/sdk';

const xratu = await XratuClient.connect();
console.log(await xratu.health());
```

For local auto-auth, run the SDK or CLI under an account with access to the enabled server's app data directory. The client reads `runtime-state.json` and `local-api-secret` and checks the health response against the discovered loopback address and PID before sending the local secret. Use `XRATU_DATA_DIR` or the SDK's `dataDir` option for a custom profile. If local auto-auth is disabled, supply the origin and a scoped token via `XRATU_URL` and `XRATU_TOKEN` or SDK connection options.

## Connect other coding agents via MCP

### Stdio MCP bridge

The MCP client launches `xratu mcp-stdio` and connects through it to an already-running Desktop or headless server. For automatic discovery the subprocess needs `xratu` on its own `PATH`, the correct app data directory, and read access to the runtime state and local secret with local auto-auth enabled. Use an absolute executable path if the client does not inherit your shell's `PATH`.

```json
{
  "mcpServers": {
    "xratu": {
      "command": "xratu",
      "args": ["mcp-stdio"]
    }
  }
}
```

### Streamable HTTP MCP

In **API & SDK**, create a token under **Scoped API tokens**, copy the secret when shown, and use the loopback origin shown in Settings. For inspection, choose `mcp,read` and a `plan` ceiling. An authorized CLI session can also mint it with `xratu token create "Inspection client" --scopes mcp,read --mode-limit plan`.

Replace `<port>` with the active port. The example uses a placeholder for the token. Environment-variable interpolation depends on your MCP client. Configure the token through your client's supported secret or header mechanism if it does not expand `${XRATU_TOKEN}`.

```json
{
  "mcpServers": {
    "xratu": {
      "url": "http://127.0.0.1:<port>/mcp",
      "headers": {
        "Authorization": "Bearer ${XRATU_TOKEN}"
      }
    }
  }
}
```

Xratu exposes eager orchestration tools (`xratu_capabilities`, `xratu_run_task`, `xratu_thread_read`, `xratu_thread_wait`, `xratu_tool_search`, `xratu_tool_call`) and loads deferred workbench toolkits (projects, files, git, worktrees, subagents, browser, proxy, skills, PRs, downloads, routines, usage) progressively on demand.

Tool discovery and execution depend on the selected engine, token scopes, the caller's effective mode ceiling, and runtime policy such as trust and offline mode. Use `xratu_capabilities` and `xratu_tool_search` to inspect what is available. Desktop-only surfaces require the desktop host. In particular, agent use of the embedded browser also requires agent browser access to be enabled in Settings.

## CLI

```bash
xratu status --json
xratu serve --port 0 --mode-limit ask
xratu run "Summarize git diff" --project . --mode plan --json
xratu mcp-call xratu_capabilities '{}'
xratu mcp-stdio
xratu token create "Claude Code" --scopes mcp,read,operate --mode-limit ask
```

### Independent external-client threads

Use a detached thread when another client or Desktop window may be using the same
project. It creates a unique thread without reusing the selected empty thread or
changing Desktop's selection. Updated servers advertise `detachedThreads` in
`health().apiFeatures`.

```ts
const projectId = 'existing-project-uuid';
const thread = await xratu.threads.createDetached(projectId);
const run = await xratu.threads.run({
    projectId,
    sessionId: thread.sessionId!,
    runId: crypto.randomUUID(), // optional caller-owned identity, useful after a lost start response
    prompt: 'Summarize this project',
    mode: 'plan',
});
const result = await run.wait();
```

`wait()` returns `needs_approval`, `needs_answer`, or `needs_secret` when a run is
paused, with the corresponding safe request metadata. A native secret card remains
unavailable for externally started runs; this outcome lets clients observe native
Desktop turns without hanging.

SSE gap control frames are surfaced with `type: 'gap'` and `seq: currentSeq`.
If the run has finished, `wait()` recovers its terminal snapshot. Otherwise it
throws `XratuApiError` with code `event_gap` and `details.thread`/`details.currentSeq`,
so clients can resynchronize without restarting inference. CRLF and UTF-8 may
cross arbitrary network chunk boundaries.

Exit codes for `xratu run`:
- `0` - completed
- `1` - error or failed run
- `2` - paused waiting for human approval, question, or secret
