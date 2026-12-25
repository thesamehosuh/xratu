---
name: xratu-downloads
description: Use Xratu's managed downloads for public HTTP(S) files, especially large files or interrupted transfers. Choose direct or configured proxy routing and recover saved progress without shell download commands or repeated model polling.
---

# Managed downloads in Xratu

Use `download_file` for public HTTP(S) files and `fetch_url` for reading web
pages. Supply the publisher's `sha256` when available. Xratu verifies the
digest before making the completed file available. The optional `filename`
is a single filename in the project's `downloads` folder. Downloading a file
does not authorize executing, installing or extracting it.

The tool is available inside Xratu, through the desktop MCP bridge in supported
CLI engines, and from external agents via Xratu's headless CLI (`xratu mcp-call
download_file '<json-args>'` / `xratu mcp-call wait_for_download '<json-args>'`
against a running `xratu serve` instance). Use the tool name shown in the
current catalog.

## Routing on Iranian networks

- Use the configured route by default. With automatic routing and the built-in
  proxy, Xratu checks the download server through enabled nodes and uses the
  fastest responsive node it finds. Choose `direct` for a known domestic mirror
  if the proxy slows it down. A `.ir` suffix alone does not prove reachability.
- Use `proxy` for a source shown to be blocked on the direct route. When the
  built-in proxy is active, `fastest` or `node:<id>` selects a route for this
  transfer without changing the conversation's route.
- Honor an explicit user route preference. Diagnose HTTP 401/403 before
  assuming a network block. An expired signed URL, insufficient disk space
  or a checksum mismatch needs a different fix.

## Follow-up and recovery

The tool waits for the completed or failed download by default. Set
`background: true` when you have independent work, then call
`wait_for_download` once with the returned ID when you need the file or have
finished the other work. Chat streams progress while you wait. The Downloads
panel has a route picker and Resume action for an interrupted transfer.
Use Restart only when a clean retry is necessary.

Offline mode blocks remote downloads. Resume the saved transfer after the
user turns offline mode off. Avoid starting duplicate downloads or repeatedly
checking for changes. If another task depends on the file, check that the
download completed before using it.
