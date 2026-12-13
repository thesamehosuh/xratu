# Xratu SDK and server changes

Implemented in the Xratu source branch `feat/hermes-xratu-sdk`:

- `xratu serve --background --json` starts or reuses the profile server and returns
  verified readiness. Readiness is sent over IPC; child logs go to a private file.
  Concurrent launchers converge on the profile lock owner. The Hermes setup and
  runtime use this command when a local server is missing.

1. `threads.createDetached(projectId)` creates a unique thread and returns its
   explicit snapshot. The `newThread` RPC accepts `select: false`, bypassing
   empty-thread reuse and preserving Desktop selection. This fixes concurrent
   clients receiving the same selected thread. The health endpoint advertises
   `detachedThreads` so the plugin can reject older servers clearly.
2. `threads.run({ runId })` accepts a caller-owned UUID. A client can identify
   and stop its run even if the start response is lost.
3. `wait()` returns `needs_secret` and its safe request metadata, matching its
   approval/question handling. CLI paused-run exit code 2 includes this outcome.
   The existing ban on native secret cards in external-origin runs is preserved.
4. SSE parsing handles CRLF split across network chunks and surfaces gap control
   frames with `seq = currentSeq`. `wait()` returns a recovered terminal snapshot,
   or throws `event_gap` with the latest thread and recovery cursor. It does not
   silently concatenate tokens across a missing portion of history.
5. Wait classification checks project/session identity as well as run identity,
   and a signal that is already aborted does not start a subscription.
6. Typed proxy/node/settings APIs: `proxy.getSettings()`, `listNodes()`,
   `setThreadRoute(projectId, sessionId, route)`, `selectThreadNode(...)`,
   `saveSettings(config)`, `selectDefaultNode(nodeId)`, `setSubsystemRoute(...)`,
   and `testNodes(...)`. Existing status/network-state methods retain their wire
   envelopes. Settings/default/node-test mutations retain the server's admin
   scope requirements; conversation routes use the existing operate scope.
   `selectThreadNode` rejects missing or disabled nodes. The Hermes `/proxy`
   companion uses conversation routes without changing app-wide defaults.
7. Built-in proxy use is off by default for SDK turns. `proxy.setEnabled(bool)`
   changes the client's default; `proxy.setThreadEnabled(projectId, sessionId, bool)`
   controls a conversation. Run options accept `builtinProxyEnabled` / `proxyRoute`.
   The CLI has `xratu run --builtin-proxy`. Hermes exposes `/proxy on` and `/proxy off`.
8. Proxy status distinguishes empty, unlocked, locked, corrupt and memory-only
   vaults. A missing keyring never makes an existing vault writable, and SDK
   `listNodes()` reports a locked vault rather than returning a misleading empty
   list. Existing encrypted keys/subscriptions are preserved.
9. Xratu Desktop supports `--api-only`: a windowless service with the existing
   native keyring broker and on-demand proxy core. Local installs register this
   runtime for `xratu serve` when saved proxy subscriptions need it. A development
   runtime descriptor can point at the built Electron project. `--no-keyring`
   retains plain Node hosting. No raw proxy credentials cross into Hermes.

10. External turn origin is persisted and projected with thread snapshots and
    attention/child events. Desktop notifications are suppressed for external
    turns across transports, including queued follow-ups and usage-limit recovery.
    API-only native hosts never show desktop notifications.
11. Packaged startup refreshes the CLI, native-runtime registration and registered
    Hermes installs. Immutable generations preserve active CLI assets and owned
    file hashes protect local plugin customizations. Hermes bridges bundle this
    release's SDK source during the normal app build.

No additional proxy server endpoint was needed: the SDK exposes existing
validated RPCs. The app-owned integration no longer depends on a separate SDK tarball.

The SDK regressions run from the root `npm test` command. The existing external
API integration suite also checks concurrent detached creation and unchanged
Desktop selection.

Remaining SDK limitation: high-level run options have no image/file attachment
fields, although `startTurn` RPC has them. The plugin reports text-only support
instead of dropping attachments. Native secret-card permissions remain an
intentional server boundary, not a missing SDK method.

Review hardening also binds per-run proxy selection to admission, propagates cancellation during start/setup, and preserves stale approval ownership. Marketplace file operations use a private Node-API directory helper (repository-owned source, no third-party code) with descriptor-relative POSIX operations and pinned Windows ancestors. Builds require the platform C++ toolchain via node-gyp. Marketplace updates retain `.previous-*` directories under `.xratu/skills` for recovery, including edits from writers holding old descriptors. Failed `.install-*` stages are retained rather than recursively deleting a path another process could replace.

Verification on Linux with Node 26.13.1 included 96 engine, 13 SDK, 176 host and 64 renderer tests, 67 Hermes tests, typecheck, lint, localization, Electron service smoke, and installer builds. npm ci used --ignore-scripts; the existing Electron distribution was restored before native and desktop builds. Windows/macOS native-helper verification remains with the PR matrix.
