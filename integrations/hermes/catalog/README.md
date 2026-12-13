# Xratu for Hermes

One Hermes plugin adds Xratu to `/model` and a per-chat `/proxy` picker. Install it in a profile without the Desktop-managed Xratu integration. Use one installation method per profile.

## Setup

Have Node.js 22+ and the `xratu` CLI from Xratu Desktop available on the Hermes process's PATH. Use a Hermes release with managed Python plugins and external-process provider support. The provider runs in process and requires a profile that allows in-process plugins.

Install **xratu** with dependencies enabled and accept Hermes' dependency prompt. Hermes installs the bundled Python package in its environment. The JavaScript SDK bridge is included. Restart existing Hermes sessions and gateways to load the provider, then run `hermes model` and choose **Xratu**. Select an engine, provider and model. `/proxy` changes routing for the current conversation. If a chat platform truncates its command menu, type `/proxy` directly.

Use `hermes plugins update xratu`, `hermes plugins disable xratu` or `hermes plugins remove xratu` for the whole integration. Restart running processes after changes. Removing the plugin leaves Xratu Desktop, its server and saved conversations intact.

## Profiles sharing a Python environment

Hermes 0.23.5 rejects a second checkout of the same Python distribution in one environment. Install once. On Linux, if both profiles trust the same code, link the second profile's `plugins/xratu` to the first profile's `plugins/xratu` and run `hermes plugins enable xratu` in the second profile. Update from the owning profile. Each profile still uses its own settings. The owning installation must stay in place while other profiles link to it.

## Access and data

The plugin runs a Node.js process to use Xratu's SDK. It connects to the configured Xratu API and can start `xratu serve` in the background if needed. Enable Local API & MCP in a running Desktop instance. Set `xratu.auto_start` to `false` in the Hermes profile to prevent automatic startup. Use the profile secret `XRATU_TOKEN` for a configured endpoint that requires one.

Xratu receives conversation content, tool schemas, project context and model settings. The selected engine can contact its configured upstream service and run tools under the chosen Xratu permissions. Xratu stores conversations in its own workspace. Hermes stores proxy choices and cached model metadata in the profile. The plugin also uses Hermes request middleware to bind routing to Xratu conversations.
