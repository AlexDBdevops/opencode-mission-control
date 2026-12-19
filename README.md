# opencode-mission-control

A model-failure control plugin for [OpenCode](https://opencode.ai) V2.

When a provider runs out of quota, hits a rate limit, rejects credentials or becomes
unavailable, OpenCode normally stops the run. This plugin records the failure, parks the
failing model for as long as the provider asks, switches the session to the next healthy
model in a configurable chain and asks it to continue where the previous one stopped.

It also ships a small TUI console to see every session and every parked model.

## What it does

- **Retry policy.** Quota and authentication errors are not retried: they are parked
  immediately, so a dead quota does not burn requests. Short rate limits (for example
  `retry in 35s`) are left to OpenCode's own retry logic.
- **Automatic fallback.** When an execution finally fails, the session is switched to the
  first healthy model in its chain and resumed with a one-line "continue where you left off"
  prompt.
- **Anti-loop guard.** At most `maxAutoPerWindow` automatic switches per session inside a
  time window (default: 3 every 30 minutes).
- **Shared quotas.** Free tiers are usually limited per account, not per model. When one
  `*-free` model of a provider runs out, every model of that group is parked at once.
- **Private sessions.** Sessions of the agents listed in `privateAgents`, their subagents,
  and sessions inside a project marked as private can only fall back to `privateChain`.
  The marker is searched from the session's folder up to the repository root. If the
  folder of a session is unknown, it is treated as private. In the console, `Ctrl+O` only
  offers models from `privateChain` for private sessions.
- **Optional session guard.** A cap on how many main sessions may run at the same time
  (disabled by default).
- **TUI console.** `/control` (or `<leader>p`) lists running, failed, parked and idle
  sessions; `Ctrl+O` changes a session's model by hand and `Ctrl+X` clears all current
  TUI toast notifications. A clickable **✕ borrar avisos** control also appears in the
  prompt/home footer while any toast is visible.

## Install

Local plugin directory:

```text
<global-config>/plugins/mission-control/        # ~/.config/opencode/plugins/mission-control
```

OpenCode discovers it automatically, and the TUI part is loaded by the client.

## Configuration

The plugin ships **without any model list**: until you configure a chain it only records
failures and parks models. Settings are merged in this order (later wins):

1. built-in defaults (below);
2. a local file, `~/.config/opencode/mission-control.json`, which is never part of the
   repository (keep your own models and privacy rules there);
3. the plugin `options`, when it is loaded as a package.

| Option             | Type                       | Default                         | Meaning                                                                  |
| ------------------ | -------------------------- | ------------------------------- | ------------------------------------------------------------------------ |
| `chains`           | `Record<string, string[]>` | `{}`                            | Fallback chains keyed by agent; `default` applies to every other agent.  |
| `privateChain`     | `string[]`                 | `[]`                            | The only models private sessions may switch to. Empty: they never switch. |
| `privateAgents`    | `string[]`                 | `[]`                            | Agents whose sessions (and subagents) are private.                      |
| `privacyMarker`    | `string` (regex)           | `^\s*Privacy:\s*private\b`     | Line that marks a project as private (case-insensitive, multiline).      |
| `privacyFiles`     | `string[]`                 | `["AGENTS.md"]`                 | Files searched for the marker.                                           |
| `autoSwitch`       | boolean                    | `true`                          | Switch the session to the next healthy model when the current one fails. |
| `resume`           | boolean                    | `true`                          | Send a "continue" prompt after switching.                                |
| `maxRunning`       | number                     | `0`                             | Maximum main sessions running at once. `0` disables the cap.             |
| `maxAutoPerWindow` | number                     | `3`                             | Automatic switches allowed per session and window.                       |
| `windowMinutes`    | number                     | `30`                            | Length of that window in minutes.                                        |

Example `~/.config/opencode/mission-control.json`:

```jsonc
{
  "chains": {
    "default": ["provider-a/fast-model", "provider-b/free-model:free", "provider-c/backup-model"],
    "build": ["provider-c/strong-model", "provider-a/fast-model"]
  },
  "privateChain": ["local/your-local-model"],
  "privateAgents": ["private"],
  "privacyFiles": ["AGENTS.md"]
}
```

Model keys use the `providerID/modelID` format shown by `opencode models`. Free tiers of
OpenCode Zen (`opencode/*-free`) and OpenRouter (`*:free`) are treated as one shared quota
each, so when one runs out the whole group is parked.

## State and logs

The server part and the TUI exchange state through the filesystem so the log survives
restarts and can be read by hand:

```text
~/.local/share/opencode/mission-control/events.jsonl   # one JSON object per line
~/.local/share/opencode/mission-control/health.json    # parked models and cooldowns
~/.local/share/opencode/mission-control/locks/         # cross-process event claims
```

The folder is created with `0700` and the files with `0600`. Anything that looks like a
credential is removed from provider error messages before they are written. The event log
is trimmed to its last 2000 lines when it grows past 1 MB.

Event types: `failure`, `fallback`, `fallback-skipped`, `recovered`, `manual`, `blocked`.

## Privacy notes

The plugin never sends data anywhere. It only inspects provider errors and writes local
files. Private sessions are restricted to `privateChain`; nothing in the code names a
model, so the restriction is exactly what you configure.

## Development

```sh
npm install
npm run typecheck
```

OpenCode resolves `@opencode/plugin` at runtime for discovered plugins, so no build step is
required. Reload the plugin with `/reload` after changing the source.

## License

MIT

## Related project

For TUI activity indicators, elapsed time, terminal-title status, and optional
completion notifications, see
[OpenCode Work Indicator](https://github.com/AlexDBdevops/opencode-work-indicator).
