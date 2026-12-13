# Hermes integration verification

Verified on Linux x64 with Node 26.13.1, Electron 45.4.1 and Hermes
`a428f5344f`. Final regression and installed-runtime checks passed on 2026-12-12.
Hermes's source checkout is unchanged.

## Changes and their causes

- Hermes threads have a separate sidebar list above Settled. The transcript
  displays user messages and assistant replies. Search and default titles use
  the same text. Existing clipped envelopes use a complete final message when
  recoverable. The underlying SDK transcript remains available for replay.
- Hermes background reviews used to resume the interactive session. They now
  use an independent Plan session and leave the chat's proxy target alone.
- The proxy picker offers one toggle, node selection and close. Tests cover
  navigation, duplicate node names, numbered fallback, saved choices and
  English and Persian labels.

- Desktop notification routing did not retain the origin of a turn. External
  origin now survives completion and is carried through attention, child events,
  queued turns and usage-limit recovery. All SDK/API clients share this policy.
  API-only processes suppress desktop notifications entirely; a later desktop
  turn restores that thread's desktop notification ownership.
- `/proxy` was registered in Hermes's shared command registry, but fell outside
  its 60-entry published Telegram menu. The Desktop installer uses Hermes's supported
  command-menu priority setting. Dispatch remains native across clients.
- App updates previously left the separately installed CLI behind. Packaged
  startup now verifies and activates a matching immutable CLI generation,
  including bundled skills, the SDK bridge and native-runtime registration.
  Desktop-managed profiles receive the matching provider and controls files.
  Local edits and custom wrappers are preserved.
- Signalling the AppImage launcher bypassed native service cleanup. The CLI now
  identifies its own native host by process ancestry and incarnation token,
  signals that host gracefully and bounds fallback process-tree cleanup.

## Single Hermes package

`npm run package:hermes` builds a separate Git source under `out/hermes-catalog/xratu.git`.
The standalone manifest owns `/proxy` and `llm_request`. A bundled Python entry
point with the same name loads the engine providers before the model picker starts.
Both use the same release of the SDK bridge. No second plugin directory is required.

On Hermes 0.23.5, installation from a local Git URL created one `xratu` entry.
The full integration suite ran with that entry alone. Separate processes checked
provider and command discovery after install, disable, re-enable and removal.
An update from a test Git source advanced to the intended commit and both features
loaded again. Validation reported a safe scan and identified the provider as
in-process only. These checks cover installation from Git before catalog publication.

Hermes rejected another checkout of the same Python package in a second profile
sharing the environment. Linking the second profile to the first checkout on Linux
and enabling `xratu` there loaded both features with the second profile's settings.
The [integration guide](README.md) includes the tested setup.

## Automated checks

| Check | Result |
| --- | --- |
| `npm test` | 330 passed across 88 engine, 11 SDK, 169 desktop, 62 renderer |
| `npm run test:hermes` | 64 passed against real Hermes and an isolated Xratu service |
| `npm run typecheck` | Passed |
| `npm run lint` | Passed |
| Localization checks | Passed within `npm test` |
| Packaged AppImage API-only smoke | Passed |
| Packaged Electron smoke | 2 passed |
| Packaged Hermes sidebar and transcript | Passed at 430 and 1280 pixels in English and Persian |
| `git diff --check` | Passed |

The Hermes suite covers native provider/model registration, reasoning choices,
replay, streaming, tools/results, approvals, questions, cancellation, parallel
requests, errors and proxy isolation. It exercises Xratu downloads, skills and a
configured MCP server. Gateway dispatch and picker replies run through the
Telegram, Discord and Slack paths with simulated taps. Local clients use the same registered handler.

The installed AppImage smoke seeds an older CLI and both registered Hermes
plugins, then verifies automatic upgrades, preserved previous CLI assets and
unchanged model configuration. It also checks the keyring broker, proxy-off
default, preservation of a locked vault and graceful shutdown through both the
native app and `xratu serve`.

Upgrade regressions cover corrupted inputs, unchanged current generations after
failure, idempotency, runtime path changes, explicit adoption, local plugin edits,
custom wrappers, Windows launcher quoting and paths containing spaces/apostrophes.

## Installed environment

- The installed service returned four existing Hermes threads with eight
  user messages and eight replies after filtering. The installed picker
  opened, listed five nodes on its first page, went back and closed without
  changing a route. The gateway reconnected to Telegram after restart.

- Xratu 0.1.4 AppImage and the matching CLI are installed locally. Both registered
  Hermes plugin manifests and all owned file hashes match the CLI payload.
- The native API starts successfully after the machine restart. All 15 enabled
  proxy nodes are unlocked; the SDK defaults to Direct and the proxy core is
  stopped. The previous live on/off check preserved Desktop settings, selection
  and encrypted vault hashes, and removed its temporary thread.
- Telegram's `getMyCommands` confirms `/proxy` and `/model` in default,
  private-chat and group-chat scopes. This check sends no chat messages.
- Earlier verification also passed `npm ci`, Linux AppImage/deb packaging,
  Electron utility-process smoke and both installed-plugin validators
  (15 checks each, no warnings).

The latest local checks and screenshots are in `out/verification/hermes-followup/` (ignored by Git).

## Limits

Windows launcher/path behavior has deterministic coverage; Windows and macOS
installers were not run on this Linux host. Running Hermes processes load new
plugin files on their normal reload/restart; Xratu does not force-interrupt them.
Hermes itself and separately managed npm dependencies are outside Xratu's updater.
High-level SDK run options still lack attachment fields, so the provider rejects
attachments explicitly. Native secret-card restrictions remain enforced.
