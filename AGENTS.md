# Working on Xratu

Keep reference repositories read-only. Reuse proven engine and UI logic where it fits desktop and avoid editor-specific assumptions. Record third-party notices and corresponding tests in PRs.

## Anti-slop & quality bar (mandatory)

- **Match or beat modern desktop coding harnesses while keeping Xratu's identity.** Use T3 Code as the desktop UX benchmark, Claude Code/Codex/T3 Code as the agent harness capability bar, and Xratu 3.2 for brand identity (including Xratu's collapsible composer card, teal theme, Vazirmatn RTL, Iranian gateways, proxy routing, and USD+Toman usage). Do not blindly copy VS Code extension quirks, and do not build throwaway raw-HTML drawers (`<details>`, `<select>`, bare forms) or parallel `.xr-*` CSS hacks when Xratu's real components and design tokens already live in `webview-ui/src/components/` and `webview-ui/src/styles/`.
- **Build a real desktop workbench, not a modal-wrapped toy.** Wide desktop windows (`>= 860px`) use a persistent, resizable leading sidebar (projects + threads + attention + settings footer), a central conversation/work surface, and a collapsible resizable trailing `DesktopSurfacePanel` for Files, Diff, Terminal, and other workbench surfaces. Use drawers or a single visible surface on narrow viewports.
- **No polling, no `projects[0]` hacks, no per-project credential silos.** Stream run/tool/approval state via push events with sequence numbers. Address every project and thread explicitly by ID so multiple projects can run concurrently. Keep provider connections/credentials app-wide (with optional per-project model overrides), supporting all Xratu presets including Iranian gateways, local runtimes, and custom OpenAI-compatible endpoints.
- **Never silently cripple UI controls or ship toy runtime caps.** Never overwrite user selections (like forcing dark mode/font in `AppearancePage`), never swallow real provider errors into opaque generic codes when `errorExplain.ts` applies, and do not hardcode toy limits (1 edit/turn, 32 KiB overwrite-only, 6 rounds, 2 cloud URLs) and mark a stage done.
- **Build cohesive vertical slices.** Exercise the full path from the user action through service behavior and recovery. Keep delivery notes focused on the outcome, evidence, and remaining gates.

## Where code belongs

- Use TypeScript, Electron, React and Vite with npm workspaces. Desktop main owns OS integration, preload exposes named methods, the local service runs engines and tools, and React renders state. Core and contract tests must run without an editor or Electron window.
- Put shared runtime validation at every privileged boundary. Bind commands to the originating window, project, session and current run. Never expose Node, raw IPC, arbitrary process execution or credential retrieval to renderer code.
- Keep all implementation, build assets, fixtures, versioning and release work in this repository. A checkout of Xratu, T3 Code or Codex must never be a build dependency. Introduce directories and dependencies as the current slice needs them.
- Build new handlers by porting one behavior and its fixtures together. Remove editor assumptions at the call site. Do not ship a fake VS Code API. Preserve provider replay data, capability differences and native session identity.

## Rules for user data and agent work

- Store history and settings under the desktop app identity. The local service owns writes and schema upgrades. Keep credentials in OS-protected storage, offer memory-only use when unavailable and redact logs and exports. Keep native engine authentication in the native runtime.
- Import extension data by explicit user choice into staging. Validate, deduplicate and report skipped records. Preserve source files and never replay imported actions or permissions.
- Default main-thread permissions to Full access. Never change this default unless the user explicitly requests it; preserve explicit user selections and the dedicated side chat's Plan mode. Enforce Plan, trust, offline and child tool restrictions in the service and engine. Treat repository configuration, tool output and web content as untrusted. Give every approval or question a scoped, single-use identity. Scope automatic approvals and honor revocation.
- Retain workspace path guards, SSRF checks, HTML sanitization and checksum verification. Resolve canonical checkout identity including symlinks and Windows junctions. Reject stale file writes and reviews. Guard rollback and cleanup against uncommitted or untracked user work.
- Checkpoints use private shadow Git storage. Explicit user Git operations have separate handlers. Coordinate writers by canonical checkout across sessions and windows. A live writer lease cannot expire by age. Preserve child approval attribution, decision receipts and stop scope.
- Spawn argument arrays with cross-platform executable resolution. Use the approved process-tree helper, bounded cancellation and identity checks before reclaiming an old PID. Reconnect the UI after window reload. Mark ambiguous actions interrupted after service failure.
- Keep a clear distinction between OS-level isolation and tools running with the user's own permissions. Worktrees protect parallel edits; renderer sandboxing protects the UI boundary. Expose the actual execution boundary in settings and approvals.

## Interface and compatibility

- Use computer use to inspect the installed Codex and Claude Code apps when designing or reviewing desktop workflows. Compare their UI with T3 Code and the Xratu extension. Carry Xratu's visual identity and distinctive interactions forward while refining the layout for desktop.
- Put project and session first. Keep drafts, scroll and pane state during navigation. Show decisions in context and let users jump to outstanding approvals. Use controls, compact labels and actionable errors.
- Localize every visible string and accessible label in English and Persian, including native menus and dialogs under app control. Resolve strings when rendering, use logical layout properties, LTR paths/code and auto-direction for user text. Preserve the extension's Persian orthography checks.
- Test Windows path and process behavior in each relevant change. Support macOS GUI launch and Linux environments without a working keyring. Provide capability-specific recovery for missing Git, CLI, model runtime or browser.

## Verification and delivery

- Run `npm ci`, `npm run typecheck`, `npm run lint`, and `npm test` for foundation changes. Use `npm run test:webview` for the standalone renderer suite, `npm run test:electron` for the Electron smoke check, and `npm run test:window` for built-app or packaged-window scenarios. Electron checks need a desktop session or Xvfb on Linux. Use `npm run package` for installer verification. Report OS, runtime, and the checks actually run.
- Add regressions for changed policy, persistence, recovery and platform behavior. Use deterministic model/CLI fixtures. Run host and UI checks separately. For visual changes inspect the real app in both locales at narrow and wide widths. For native dependencies or lifecycle changes exercise installed artifacts.
- Work on short branches with conventional commits and scoped PRs. Include verification evidence and limits. Triage reviews before merge. Release jobs keep publishing/signing privileges separate from dependency installation and testing.
