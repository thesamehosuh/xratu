# Security Policy

## Architecture & trust boundaries

- **Renderer isolation:** The UI runs in a sandboxed Chromium renderer (`contextIsolation`, no Node integration, explicit preload bridge with schema validation at every boundary).
- **Secrets:** Provider API keys and proxy subscriptions are encrypted using OS-protected storage (Windows DPAPI, macOS Keychain, Linux `libsecret`/`kwallet`) with an explicit session-only fallback when no keyring is available. Logs and exports redact credentials.
- **Workspace & network guards:** File tools enforce canonical workspace containment (including symlinks and Windows junctions), edits verify file hashes before commit, and web/download tools enforce SSRF protections and SHA-256 verification where configured.
- **Execution boundary:** Shell commands and native CLI runtimes run with the local user's OS permissions. Worktrees isolate parallel Git edits; they are not an OS sandbox.

## Reporting a vulnerability

Please do not open a public GitHub issue for security vulnerabilities. Use GitHub's **Security → Report a vulnerability** (Private Vulnerability Reporting) on this repository and include reproduction steps, affected OS/version, and impact.
