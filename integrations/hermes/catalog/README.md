# Xratu for Hermes

Run [Xratu](https://github.com/thesamehosuh/xratu) behind [Hermes Agent](https://github.com/NousResearch/hermes-agent) as a native model provider and per-chat proxy controller.

One Hermes plugin adds Xratu's engines (**Xratu · Native**, **Xratu · Codex**, **Xratu · Claude Code**, **Xratu · OpenCode**, and **Xratu · Antigravity**) directly into Hermes's native `/model` picker and registers a `/proxy` command for per-conversation routing across CLI, TUI, Desktop, Telegram, Discord, and Slack.

> Source code lives in [`thesamehosuh/xratu/integrations/hermes`](https://github.com/thesamehosuh/xratu/tree/main/integrations/hermes). This standalone repository is the packaged Hermes plugin distribution built from that source.

## Requirements

- [Xratu Desktop / CLI](https://github.com/thesamehosuh/xratu/releases) with `xratu` available on Hermes's `PATH`
- Node.js 22+
- Hermes Agent `>=0.23.5` with managed Python plugins and in-process provider support

Install this plugin in a Hermes profile that does not already have the Desktop-managed Xratu integration (`model-providers/xratu` + `xratu-controls`). Use one installation method per profile.

## Installation

From the Hermes Plugin Catalog (once listed):

```bash
hermes plugins install xratu --enable --yes-deps
```

Or directly from this repository:

```bash
hermes plugins install https://github.com/thesamehosuh/hermes-xratu.git --enable --yes-deps
```

Restart existing Hermes sessions and gateways to load the provider, then run `hermes model` and choose **Xratu** (or select any **Xratu · …** engine row in `/model`). Use `/proxy` to turn Xratu's proxy on/off or choose a saved node for the current conversation. If a chat platform truncates its command menu, type `/proxy` directly.

Use `hermes plugins update xratu`, `hermes plugins disable xratu`, or `hermes plugins remove xratu` to manage the integration. Removing the plugin leaves Xratu Desktop, its server, and saved conversations intact.

## Profiles sharing a Python environment

Hermes 0.23.5 rejects a second checkout of the same Python distribution in one environment. Install once. On Linux, if both profiles trust the same code, link the second profile's `plugins/xratu` to the first profile's `plugins/xratu` and run `hermes plugins enable xratu` in the second profile. Update from the owning profile. Each profile still uses its own settings. The owning installation must stay in place while other profiles link to it.

## Access and data (Disclosure)

- **Subprocess & local API:** The plugin spawns a local Node.js 22+ helper (`dist/bridge.cjs`, built from `@xratu/sdk`) that talks to your configured local or remote Xratu API. When no local server is running, it can start `xratu serve --background` unless `xratu.auto_start: false` is set in the Hermes profile's `config.yaml`. When Xratu Desktop is already running for that profile, enable **Local API & MCP** in Desktop.
- **Authentication:** Optional `XRATU_TOKEN` is read through Hermes's profile secret scope (`agent.secret_scope`). For a verified local loopback server (loopback origin and PID match), the SDK reads Xratu's `runtime-state.json` and `local-api-secret` from Xratu's data directory (`xratu.data_dir`, or default `~/.config/Xratu` on Linux, `~/Library/Application Support/Xratu` / legacy `Xratu Desktop` on macOS, `%APPDATA%/Xratu` on Windows) for local auto-auth. No subscription links or raw proxy credentials cross into Hermes.
- **Data flow & storage:** Xratu receives conversation prompts, tool schemas, project workspace paths, and model/proxy routing settings; the chosen engine contacts its configured upstream model provider and runs tools under Xratu's configured permission mode (`ask` by default). Xratu stores its conversations in its own workspace; Hermes stores per-chat proxy selections and cached model metadata inside the active Hermes profile.
- **Hermes surfaces used:** Registers native `ProviderProfile` entries (`xratu` and engine rows), the `/proxy` slash command, and `llm_request` middleware to bind per-chat proxy routing to Xratu requests. No telemetry is sent by this plugin.
