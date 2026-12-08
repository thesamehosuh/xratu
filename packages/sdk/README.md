# @xratu/sdk

The TypeScript SDK connects to the local HTTP/SSE API in Xratu or a standalone `xratu serve` process. The same service exposes MCP tools for external clients. SSE streams support reconnecting with `afterSeq`.

## Install from source

From the [repository root](../..), with Node 24 LTS and npm, build the SDK and create its npm tarball. Build the desktop bundle to generate the CLI entry point.

```sh
npm ci
npm run build
npm pack -w @xratu/sdk
```

In your application, run `npm install /path/to/xratu-sdk-0.1.1.tgz`, using the tarball path and filename printed by npm. To put the CLI on `PATH`, run `npm link` from the built repository root and ensure npm's global executable directory is on `PATH`. You can also run `node out/desktop/host/xratu-cli.cjs` directly from the repository root.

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

Exit codes for `xratu run`:
- `0` - completed
- `1` - error or failed run
- `2` - paused waiting for human approval or question
