# Xratu provider for Hermes

Run the Xratu agent runtime behind Hermes, using an existing Xratu Desktop API
or `xratu serve`. The provider appears as **Xratu** in Hermes' model picker.
It uses Xratu's public SDK; it does not patch Hermes or expose an imitation
OpenAI HTTP endpoint.

## Requirements and installation

- Hermes with `ProviderProfile.create_client`, streaming external-process providers
  and private native-assistant replay carriers (the installed December 2026 Hermes works).
- Node.js 22+ and `xratu` on Hermes' PATH.
- The updated Xratu server in `feat/hermes-xratu-sdk`. Its health response must
  advertise `apiFeatures: ["detachedThreads"]`. An already running older Desktop
  keeps its old server until restarted from the updated build.

Use one installation method per Hermes profile. Both include the compiled SDK bridge.

### Single plugin managed by Hermes

The catalog package has one name, `xratu`. Hermes installs its Python package and
loads the provider when you open `hermes model`. The same plugin registers `/proxy`
and its request middleware. Both features share one enable switch and update together.
This requires a Hermes environment that supports managed Python plugins and in-process
providers. Restart running gateways or sessions after installing or updating.

The catalog listing has not been published. To try the package locally, run
`npm run package:hermes` from this repository and use the single install command
it prints in a fresh Hermes profile. The command points to a local Git repository
under `out/hermes-catalog/xratu.git`. Keep it for local updates. Hermes displays
its normal warning for a source outside the catalog. For a release, publish the
built repository and submit its exact commit as the catalog pin. Once listed,
the equivalent command will be `hermes plugins install xratu --enable --yes-deps`.

Use `hermes plugins update xratu`, `hermes plugins disable xratu` or
`hermes plugins remove xratu` for the whole package. Desktop leaves this plugin
under Hermes management. The package respects existing chat command menu settings.
If Telegram's menu is full you can still type `/proxy` directly.

#### Multiple profiles on one machine

Hermes 0.23.5 refuses two separate checkouts of `xratu-hermes` in a shared
Python environment. Install once in the owning profile. On Linux, to opt another
trusted profile into that same installation, link only the plugin directory.
Replace both absolute paths below and start with an unused destination.

```bash
mkdir -p /path/to/second/plugins
ln -sT /path/to/first/plugins/xratu /path/to/second/plugins/xratu
HERMES_HOME=/path/to/second hermes plugins enable xratu --no-allow-tool-override
```

Run updates from the owning profile. Both profiles trust that copy of the code.
Settings and proxy state remain profile-specific. Remove the link before removing
the owning installation.

### Desktop-managed installation

The existing Desktop installer maintains two internal directories and enables
`xratu-controls` automatically. It needs no Python dependency changes. Keep this
method in profiles already using it. To switch, first back up the profile and
remove the Desktop-managed `xratu-controls` and `model-providers/xratu` plugins
from that profile. The catalog package uses its own proxy state namespace.

```bash
xratu integrations hermes install --home /path/to/your/hermes/profile
```

### First use

Run `hermes model` in the same profile and choose Xratu. Setup starts
`xratu serve` in the background when needed, then offers
engine → provider → model → reasoning. The reasoning step is Hermes' normal picker,
so its current-model reasoning command keeps working afterwards. Native providers
are Xratu's saved connections; CLI engines expose their account/provider catalogs.

When Desktop already owns the same Xratu profile, enable its Local API & MCP
server. The plugin reuses a running server and never stops another client's daemon.
The CLI also supports `xratu serve --background --json` directly.

Restart any existing Hermes gateway or session to load the integration.

## Desktop conversations

Open **Hermes** above **Settled** in the sidebar. This list uses your project
filter and search. Settling a Hermes chat moves it to Settled until it resumes.
Xratu shows the user message and reply, and keeps the original prompts and
tool data for replay. Background skill and memory reviews run separately.

## Automatic updates and notifications

On the first launch after an app update, packaged Xratu installs a matching CLI,
SDK bridge, bundled skills and native-runtime descriptor. The CLI switches to a
verified immutable generation; running CLI processes retain their previous files.
Linux/macOS expose `~/.local/bin/xratu`; Windows writes the managed launcher under
`%LOCALAPPDATA%/Xratu/cli/bin`. Linux needs Node.js 22+ on PATH. Add the launcher
directory to PATH if your shell does not already include it.

The Desktop install command registers the chosen Hermes profile for subsequent
app-owned updates. `--adopt` applies only to legacy directories.
Hermes itself is not installed or updated by Xratu. Local plugin edits or custom CLI
wrappers are preserved with a diagnostic; they are not silently replaced. Existing
Hermes model choices, credentials and conversation settings stay intact. Restart a
running gateway when idle after installing/updating to load new runtime files and
publish its native command menus. The Desktop installer uses Hermes's supported menu
priority setting so `/proxy` remains visible under Telegram's command cap; the same
registered command serves all clients.

External SDK/API turns, including CLI, MCP and chat-platform calls, do not produce
Xratu desktop notifications. Origin survives completion and approval/child events.
A later turn started from the desktop restores desktop notification ownership for
that thread. API-only background processes never show desktop notifications.

## Native `/model` across Hermes clients

Available engines appear as normal Hermes providers: **Xratu · Codex**,
**Xratu · Claude Code**, **Xratu · OpenCode**, **Xratu · Antigravity** and
**Xratu · Native**. Use the existing `/model` picker on Telegram, Discord, CLI,
TUI or Desktop, select the engine row, then the model. Hermes owns the picker,
reasoning options and conversation-scoped persistence. No replacement `/model`
command or framework patch is installed.

For example, `/model gpt-6.1-terra --provider xratu-codex --reasoning high`
uses Codex through Xratu for that conversation. Engine providers bind their
runtime independently of the global `xratu.engine_id`, so different chats can
use different engines. Unavailable engines are hidden once the catalog is known.
Hermes' normal catalog cache refreshes these rows; open `/model --refresh` after
installing or signing into another engine.

The original **Xratu** entry and terminal setup remain available. The setup flow
skips the provider question when there is only one provider, giving
engine → model → reasoning for Codex. Provider selection remains for engines
with multiple saved connections/providers.

## Proxy command in Telegram, Discord and other clients

```text
/proxy                 # turn on/off, choose a node, or close
/proxy on              # allow Xratu's configured proxy for this conversation
/proxy off             # Direct; the SDK default
/proxy status
/proxy list [page]
/proxy nodes           # choose by name, five per page
/proxy 2               # use number 2 from your last list
/proxy use London      # select by name
/proxy node <node-id>  # still supported for scripts
/proxy direct
/proxy auto
/proxy fastest
/proxy inherit         # return to Xratu's defaults
```

Telegram, Discord and Slack show Hermes' choice buttons; other clients use
Hermes' clarify picker or numbered replies. `/proxy` also works in local Hermes
sessions. The same synchronous command handler serves every client. If a picker
is unavailable, it returns text commands you can use directly.

Selections are saved for the calling conversation and applied at the next Xratu
provider request. SDK traffic defaults to Direct (built-in proxy off). A choice
before the first message is adopted by that chat's first session; `/new` starts
with the proxy off. Turning it back on restores your last selection. Changing a proxy keeps the
native thread and history. App-wide defaults and other conversations retain
their selections. The route controls Xratu requests, so select Xratu as the
conversation's model provider first. It does not configure Hermes' own bot
transport, cloud providers or Hermes terminal tools. Native Xratu downloads keep
their own download route controls.

The picker lists enabled nodes with their names, regions and saved latency.
It rechecks availability when selecting a node, never displays subscription
credentials, and respects Xratu's route restrictions for the selected engine.
Configure subscriptions in Xratu; `/proxy` selects from those saved nodes.
Only safe node metadata crosses into Hermes. Subscription links, credentials and
proxy execution remain in Xratu. Updated Xratu installs register the Desktop
runtime for `xratu serve`: saved proxy vaults use a windowless API service with
Desktop's existing OS-keyring broker. The proxy core starts on demand. A plain
Node host (`xratu serve --no-keyring` or a CLI without a registered native runtime)
cannot decrypt saved nodes. On Linux, a gateway without a display inherits the
user session display when available or uses the windowless Electron backend.
If the OS keyring was unavailable at startup, the next `/proxy` retries it. An unavailable vault
cannot be overwritten by a new headless subscription import.

For source development, run `npm ci && npm run build` at the Xratu repository root.
The bridge is built against the SDK source in this repository. No separate SDK
publication or sibling repository is required.

## Configuration

Add an optional `xratu` section to the active Hermes profile's `config.yaml`:

```yaml
xratu:
  auto_start: true
  # server_command: /absolute/path/to/xratu
  # data_dir: /path/to/Xratu/profile
  # url: http://127.0.0.1:43111
  # project_path: /path/to/workspace
  # project_id: existing-xratu-project-uuid
  engine_id: xratu
  # connection_id: saved-xratu-connection-id
  mode: ask
  timeout_seconds: 900
  # thinking_level: high
  # node_command: /absolute/path/to/node
```

Without project settings, each request uses Hermes' bound conversation cwd.
Use `project_id` for a project on a remote server. Explicit profile settings win;
the helper does not inherit ambient `XRATU_URL`, `XRATU_DATA_DIR`, `NODE_OPTIONS`,
or model/bot credentials. Put a scoped `XRATU_TOKEN` in Hermes' secret store or
profile `.env` for explicit token authentication. Otherwise the SDK verifies
the discovered loopback server and PID before reading the native local secret.
No token is placed in command arguments, response metadata, or ordinary logs.

The setup picker saves the chosen engine and native connection in the plugin
section, and the actual model and reasoning in Hermes' ordinary settings.
`thinking_level` is an optional manual override; ordinary setup uses Hermes' reasoning control.
The default model id `xratu` uses Xratu's configured native connection/model.
Saved connections also appear as `connection/<connection-id>/<model-id>`.
A plain model id overrides the chosen connection's model. `engine_id` can be
`xratu`, `claude`, `codex`, `opencode`, or `antigravity`.

`mode` is the ceiling for native Xratu actions. It defaults to `ask`; change it
explicitly to `plan`, `auto-edit`, `auto`, or `full` as appropriate. Calls without
Hermes tool schemas, including auxiliary generation, use native Plan mode.
Xratu's own token ceiling, workspace trust, and runtime restrictions still apply.

## Conversations, tools and pauses

Each new Hermes conversation gets a fresh detached Xratu thread. Opaque,
profile-bound replay metadata retains the project/session/run ids. Matching
follow-up history continues the same native thread, including across Hermes
client recreation. Rewritten history or changed model/connection creates a new thread.
Deferred Hermes tool discovery is appended as turn-level instructions and keeps
the native thread. An externally changed native thread is rejected instead of
silently mixing conversations.

Xratu runs its native tools. Hermes tools are also described to the native
agent through an explicit prompt bridge; its tagged requests become actual
Hermes function calls. Their tags are hidden during streaming. Hermes executes
these calls and returns tool results in the following native turn. Tool names
are checked against the supplied schema. A Hermes tool's permission checks
apply when Hermes executes it; native actions are governed by Xratu's mode.

Native approvals and questions return an explicit pause with a request id.
Reply with the exact command printed in the response:

```text
xratu:approve <approval-id>
xratu:deny <approval-id>
xratu:answer <question-batch-id> {"question-id":["answer"]}
xratu:resume
xratu:cancel
```

Approvals apply once to the current batch. They never grant session/project
permission. Ordinary conversational replies do not count as approval. A stale
id is rejected without stopping the paused run. `xratu:resume` is useful after
resolving a pause directly in Xratu. These are plain messages, not slash commands.

Xratu deliberately disables its native secret card for external-origin turns.
Use Hermes' `request_secret` through the tool bridge. The SDK can also identify
secret pauses on native Desktop turns; secrets are never accepted as inline
provider control commands.

Interrupts stop the identified remote run and reap the helper, including when
cancellation races startup. Timeouts stop owned work. Disconnect recovery only
reattaches to the existing run; inference is never automatically repeated.
After an uncertain streaming gap, the bridge buffers the remainder and checks
the authoritative final response. Errors after a run starts disable Hermes retries
and provider fallback, since replaying a native agent can repeat real actions.
Setup/connection failures before a run starts retain Hermes' configured fallback.

Text input is supported. Image/audio/file attachments currently fail explicitly;
the SDK's high-level run options do not expose attachments yet.

## Xratu capabilities

Native Xratu runs retain Xratu's download manager and proxy tools, project/global
skills, and configured MCP servers. Integration tests download a local artifact
through the manager with its Direct route, inspect proxy status, load a project
skill, and call a configured MCP server through the provider. Native approval
checks still apply, including approval of a download when the selected mode requires it.

External CLI engines receive Xratu's workbench tools through Xratu's per-turn MCP
bridge. Their own skills/authentication and tool support remain engine-specific.
These are capabilities inside the Xratu run; the plugin does not add duplicate
download/proxy/skill tools to Hermes' global tool registry.

## Verification

```bash
npm ci
npm run build
npm run test:hermes
npm run test:hermes:catalog
```

Build Xratu first with `npm run build:desktop`. The test runner launches its real
headless service against a deterministic local model, activates installed Hermes,
and uses a temporary Hermes home and Xratu profile. It exercises real discovery,
runtime resolution, AIAgent streaming, tool calls/results, replay, approvals,
questions, parallel requests, cancellation, Unicode and errors. No cloud model
or user project is used by this test fixture.

The catalog test asks Hermes to install the generated Git source into a temporary
profile, runs the same integration suite, then checks disable, re-enable and removal
in fresh processes. Hermes may download its Python environment on first use.

See [SDK_CHANGES.md](SDK_CHANGES.md) for the corresponding SDK/server changes.
