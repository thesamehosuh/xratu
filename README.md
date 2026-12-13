# Xratu

English | [فارسی](README.fa.md)

Xratu is a local-first Electron coding workbench for running coding agents across multiple projects and threads in English or Persian. It ships with Vazirmatn RTL layouts, app-wide provider connections, Iranian gateways, built-in Mihomo proxy routing, offline mode, and dual USD + Toman usage tracking.

## What it includes

- **Multi-project workbench:** Resizable sidebar, streaming conversation, per-thread drafts, and a trailing panel for Files, Diffs, Terminal, Sub-sessions, embedded Browser, Pull Requests, and Downloads.
- **Built-in harness & native runtimes:** Use Xratu's own guarded tool harness (file reads/edits, search, shell, background jobs, web tools, checkpoints, approvals, and child sessions) or connect native Claude Code, Codex, OpenCode, and Antigravity CLIs.
- **Networking & Iranian gateways:** App-wide provider connections, local runtime discovery (Ollama, LM Studio, llama.cpp, vLLM), Iranian API gateways, built-in Mihomo proxy routing with smart OpenCode rotation, and offline mode.
- **Automation & external access:** Scheduled routines, MCP servers, Skills, Rules/Instructions, Lifecycle hooks, plus a local HTTP/SSE API, MCP server, TypeScript SDK ([`packages/sdk`](packages/sdk/README.md)), and `xratu` CLI.
- **Security boundaries:** Sandboxed renderer, OS-protected secret storage (DPAPI, Keychain, libsecret) with memory-only fallback, workspace path guards, SSRF checks, and shadow-Git edit checkpoints.

## Projects and skills

Open **Settings → Projects** or use a project's sidebar menu. Change its name or icon, pin it, group local checkouts by giving them the same group name, or archive it while keeping its files and threads. Set defaults for the model, permission mode and workspace of new main threads. Worktree creation requires a Git repository with a commit. Review scripts detected in `package.json` or imported from `t3.json` before saving them.

Open **Settings → Skills, rules & hooks → Marketplace** to browse rankings or send a search to [skills.sh](https://skills.sh/). Review the publisher, `SKILL.md` and file list before installing. Xratu downloads public GitHub files, checks each against the reviewed Git tree, and saves them in the project's `.xratu/skills` or your global `~/.xratu/skills`. Other sources open on skills.sh. Installation runs no scripts. Skills can direct later agent actions, so only install skills you trust. Updates stop if local files have changed.

## Run from source

Requires Node 22.13+ or Node 24 LTS:

```sh
npm ci
npm run build
npm start
```

## Build installers

```sh
npm run fetch:mihomo
npm run package
```

Installers are written to `out/installers/`. Pre-release builds are currently unsigned, so Windows SmartScreen or macOS Gatekeeper may ask for confirmation on first launch.

Packaged startup refreshes the `xratu` CLI and its bundled SDK automatically.
For **one Hermes-managed plugin** with `/model` and `/proxy`, run `npm run package:hermes`
and use the local install command it prints in a fresh profile. Catalog publication is pending.
Existing Desktop-managed profiles can keep using `xratu integrations hermes install`.
Use one method per profile. See [the Hermes integration guide](integrations/hermes/README.md)
for setup, updates and supported capabilities.

## Verification

```sh
npm run typecheck
npm run lint
npm test
npm run test:webview
npm run test:electron
npm run test:window
```

On headless Linux, run the Electron checks under `xvfb-run -a` or with `XRATU_TEST_HEADLESS=1`.

## Repository layout

- `desktop/host` — Electron main, preload, local service, CLI, and external API/MCP server
- `desktop/shared` — Shared schemas, contracts, and EN/FA strings
- `desktop/renderer` — Renderer entry point, styles, and Vite config
- `webview-ui/src` — React workbench components and shared styles
- `packages/engine` — Portable agent engine, proxy config, and tool runtime
- `packages/sdk` — TypeScript client and runtime discovery ([SDK guide](packages/sdk/README.md))
- `scripts` — Build, packaging, localization, and smoke-test scripts

## Docs & license

- [Releasing](RELEASING.md) · [Security](SECURITY.md) · [License (Apache-2.0)](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.txt)
