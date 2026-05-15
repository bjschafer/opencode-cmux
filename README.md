# opencode-cmux

[![npm](https://img.shields.io/npm/v/opencode-cmux)](https://www.npmjs.com/package/opencode-cmux)

OpenCode plugin that bridges OpenCode events to cmux notifications and sidebar metadata.

## Requirements

- OpenCode ≥ 1.0
- [cmux](https://cmux.app) (macOS app) installed; the plugin invokes `cmux` via `$CMUX_BUNDLED_CLI_PATH` (set by cmux's shell integration), falling back to `cmux` on `$PATH`
- The plugin is a no-op when not running inside a cmux workspace

## Installation

Add to `~/.config/opencode/opencode.json`:

```json
{
  "plugin": ["opencode-cmux"]
}
```

OpenCode will download the package automatically on next start.

### Local / development

Build the package, then symlink the output directly into OpenCode's plugin directory:

```bash
ln -sf ~/path/to/opencode-cmux/dist/index.js ~/.config/opencode/plugins/cmux.js
```

Make sure `opencode-cmux` is **not** listed in `opencode.json` when using the symlink, to avoid loading it twice.

## Configuration

Create `~/.config/opencode/opencode-cmux.json` to customize plugin behavior:

```json
{
  "splits": true,
  "splitClose": {
    "success": "keep",
    "error": "close"
  },
  "notifications": {
    "done": false
  },
  "renameWorkspace": true
}
```

| Option                     | Type    | Default | Description                                              |
|----------------------------|---------|---------|----------------------------------------------------------|
| `splits`                   | boolean | `false` | Open cmux split panes for subagent sessions              |
| `notifications.done`       | boolean | `true`  | Show a popup when a session finishes                     |
| `notifications.permission` | boolean | `true`  | Show a popup when OpenCode requests a permission         |
| `notifications.question`   | boolean | `true`  | Show a popup when OpenCode asks a clarifying question    |
| `notifications.error`      | boolean | `true`  | Show a popup when a session errors                       |
| `splitClose.success`       | string  | `"keep"` | Subagent success behavior: `"keep"` or `"close"`      |
| `splitClose.error`         | string  | `"close"` | Subagent error behavior: `"keep"` or `"close"`        |
| `renameWorkspace`          | boolean | `true`  | Rename the cmux workspace to `"<branch> · <title>"` so the sidebar surfaces the session's actual branch (cmux's auto-derived branch line is unreliable for worktrees) and drops the `"OC \| "` prefix `cmux omo` writes by default. Set to `false` to keep the cmux-provided title |

If the file does not exist or any key is omitted, defaults are used. Each notification type can be toggled independently — useful when running multiple agents in parallel and per-turn `Done` popups become noisy.

## Subagent splits

When `splits` is enabled and a subagent spawns, the plugin opens a cmux split with a live `opencode attach` view. Requires `--port` to expose an HTTP server:

```bash
opencode --port 0  # binds to first available port
```

Without `--port`, splits are silently skipped even when enabled.

By default, successful subagents keep their split and the tab is renamed with `✓`, while errored subagents are closed immediately (or renamed with `✗` when configured to keep). Before closing a split, the plugin sends `Ctrl+C` to `opencode attach` twice so the TUI exits cleanly; if there is buffered input in that attach session, the first keypress clears it.

## What it does

The cmux sidebar status pill is the single source of truth for session state. Each transition just flips the pill (working / waiting / question / cleared); routine "Done"/"Permission requested"/"Question" sidebar log lines are intentionally not emitted because they duplicated the pill and lingered out-of-sync. Desktop notifications still fire for the events listed below so you get an alert when away from the terminal.

| Event | cmux action |
|---|---|
| Session starts working | Sidebar status: "working" (amber, terminal icon); already-read notifications are dismissed so stale "Done:" entries don't linger under the pill |
| Session completes (primary) | Desktop notification + clear status |
| Session completes (subagent) | Tab rename or surface close per `splitClose.success` (no notification spam) |
| Session error | Desktop notification + clear status (unless another session is still waiting) |
| Permission requested | Desktop notification + sidebar status: "waiting" (red, lock icon) |
| Permission/question answered | Already-read notifications dismissed, status flipped back to "working" |
| AI has a question (`ask` tool) | Desktop notification + sidebar status: "question" (purple) |

## How it works

The plugin responds to OpenCode lifecycle events by firing cmux CLI commands (`cmux rpc notification.create`, `cmux set-status`, etc.). Each action targets the current cmux workspace, providing ambient awareness of what OpenCode is doing without requiring you to switch context. All commands are no-ops when cmux is not running.

## License

MIT
