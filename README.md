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
- **Privacy chains.** Agent `private` and projects whose `HANDOFF.md` starts with
  `Privacy: private` can only fall back to local models.
- **Optional session guard.** A cap on how many main sessions may run at the same time
  (disabled by default).
- **TUI console.** `/control` (or `<leader>p`) lists running, failed, parked and idle
  sessions; `Ctrl+O` changes a session's model by hand and `Ctrl+X` clears all current
  TUI toast notifications. A clickable **✕ borrar avisos** control also appears in the
  prompt/home footer while any toast is visible.

## Install

Local plugin directory (recommended while developing):

```text
<global-config>/plugins/mission-control/        # ~/.config/opencode/plugins/mission-control
```

OpenCode discovers it automatically. A published package can be loaded from
`opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-mission-control",
      "options": {
        "autoSwitch": true,
        "resume": true
      }
    }
  ]
}
```

The TUI part is loaded by the client automatically; no entry is needed in `cli.json`.

## Configuration

All options are optional and are read from `ctx.options` during setup.

| Option              | Type                        | Default | Meaning                                                                 |
| ------------------- | --------------------------- | ------- | ----------------------------------------------------------------------- |
| `autoSwitch`        | boolean                     | `true`  | Switch the session to the next healthy model when the current one fails. |
| `resume`            | boolean                     | `true`  | Send a "continue" prompt after switching.                               |
| `maxRunning`        | number                      | `0`     | Maximum main sessions running at once. `0` disables the cap.             |
| `maxAutoPerWindow`  | number                      | `3`     | Automatic switches allowed per session and window.                      |
| `windowMinutes`     | number                      | `30`    | Length of that window in minutes.                                       |
| `chains`            | `Record<string, string[]>`  | see below | Fallback chains keyed by agent (`default`, `claude`, ...).            |

Default chains:

```jsonc
{
  "default": [
    "opencode/deepseek-v4.1-flash-free",
    "openrouter/google/gemma-4-31b-it:free",
    "openrouter/nvidia/nemotron-3.5-lightning:free",
    "google/gemini-flash-lite-latest",
    "google/gemini-flash-latest",
    "ollama/local-model",
    "ollama/local-model-alt"
  ],
  "claude": [
    "claude-agent/sonnet",
    "google/gemini-flash-latest",
    "google/gemini-flash-lite-latest",
    "opencode/deepseek-v4.1-flash-free",
    "openrouter/google/gemma-4-31b-it:free",
    "ollama/local-model"
  ]
}
```

Model keys use the `providerID/modelID` format shown by `opencode models`. Override the chain
to match the providers you actually have configured.

## State and logs

The server part and the TUI exchange state through the filesystem so the log survives
restarts and can be read by hand:

```text
~/.local/share/opencode/mission-control/events.jsonl   # one JSON object per line
~/.local/share/opencode/mission-control/health.json    # parked models and cooldowns
~/.local/share/opencode/mission-control/locks/         # cross-process event claims
```

Event types: `failure`, `fallback`, `fallback-skipped`, `recovered`, `manual`, `blocked`.

## Privacy notes

The plugin never sends data anywhere. It only inspects provider errors and writes local
JSON files. The privacy rule is implemented by reading the project's `HANDOFF.md` and
restricting the fallback chain to local models when it contains `Privacy: private`.

## Development

```sh
npm install
```

OpenCode resolves `@opencode/plugin` at runtime for discovered plugins, so no build step is
required. Reload the plugin with `/reload` after changing the source.

## License

MIT

## Related project

For TUI activity indicators, elapsed time, terminal-title status, and optional
completion notifications, see
[OpenCode Work Indicator](https://github.com/AlexDBdevops/opencode-work-indicator).
