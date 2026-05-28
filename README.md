# opencode-cmux

[![npm](https://img.shields.io/npm/v/opencode-cmux)](https://www.npmjs.com/package/opencode-cmux)

OpenCode plugin that adds visual workspace integration with [cmux](https://cmux.app): sidebar status pill, workspace rename, subagent splits, and done/error desktop notifications.

This plugin is designed to **complement** cmux's bundled OpenCode hooks (`cmux hooks opencode install`), which handle session restore and Feed inline approvals. The two integrations are independent — install one or both — but together they cover the full opencode↔cmux experience.

## Requirements

- OpenCode ≥ 1.0
- [cmux](https://cmux.app) (macOS app) installed and running
- For Feed approvals and session restore (strongly recommended): `cmux hooks opencode install`

The plugin is a no-op when not running inside a cmux workspace.

## Installation

### Step 1: install cmux's native bridge (recommended)

```bash
cmux hooks opencode install
```

This writes `~/.config/opencode/plugins/cmux-{session,feed}.js`. cmux upgrades these files in place on each cmux release. With them, permission and question requests appear inline in cmux's right-sidebar Feed (click Allow / Deny / Submit without leaving the sidebar), and opencode sessions resume automatically when cmux restarts.

### Step 2: install this plugin (for visual integration)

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

Make sure `opencode-cmux` is **not** also listed in `opencode.json` when using the symlink, to avoid loading it twice.

## What it does

The cmux sidebar status pill is the single source of truth for session state. Each transition flips the pill (working ⇄ idle). Desktop notifications fire for the events listed below so you get an alert when away from the terminal.

| Event | cmux action |
|---|---|
| Session starts working | Sidebar status: "working" (amber, terminal icon); tab-scoped read notifications dismissed so stale "Done:" entries don't linger under the pill |
| Session completes (primary) | Desktop notification (with last assistant message body) + clear status |
| Session completes (subagent) | Tab rename or surface close per `splitClose.success` (no notification spam) |
| Session error | Desktop notification + clear status |
| Subagent created | Optional split pane attached to the subagent session |

### What this plugin does NOT do

Permission and question approvals are deliberately delegated to cmux's native `cmux-feed.js` plugin. If you want approval popups, run `cmux hooks opencode install` — Feed's inline approval cards are a strictly better experience than the desktop-notification-and-switch-to-terminal flow this plugin used to provide. When that plugin is missing the plugin logs a one-line hint on startup.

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
| `notifications.done`       | boolean | `true`  | Show a popup when a primary session finishes             |
| `notifications.error`      | boolean | `true`  | Show a popup when a session errors                       |
| `splitClose.success`       | string  | `"keep"` | Subagent success behavior: `"keep"` or `"close"`        |
| `splitClose.error`         | string  | `"close"` | Subagent error behavior: `"keep"` or `"close"`          |
| `renameWorkspace`          | boolean | `true`  | Rename the cmux workspace to the OpenCode primary session title. Set to `false` to keep the cmux-provided title |

If the file does not exist or any key is omitted, defaults are used. Note: `notifications.permission` and `notifications.question` from earlier versions are now silently ignored — those events are handled by `cmux-feed.js`.

## Subagent splits

When `splits` is enabled and a subagent spawns, the plugin opens a cmux split with a live `opencode attach` view. Requires `--port` to expose an HTTP server (we discover the bound port via PID-scoped `lsof`, so the port value itself isn't required; set `OPENCODE_SERVER_URL` to override discovery):

```bash
opencode --port 0  # binds to first available port
```

Without `--port`, splits are silently skipped even when enabled.

By default, successful subagents keep their split and the tab is renamed with `✓`, while errored subagents are closed immediately (or renamed with `✗` when configured to keep). Before closing a split, the plugin checks `surface.health` to confirm the surface is still alive, then sends `Ctrl+C` twice so `opencode attach` exits cleanly.

## How it works

The plugin talks to cmux over its V2 Unix socket (`$CMUX_SOCKET_PATH`) using line-delimited JSON RPC — no CLI spawning, no shell-quoting hazards. Every operation (notification, status pill, surface split, workspace rename) is a single RPC call with a structured response. All operations are no-ops when cmux is not running.

## License

MIT
