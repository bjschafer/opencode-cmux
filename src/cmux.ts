import { existsSync } from "node:fs"
import type { PluginInput } from "@opencode-ai/plugin"

type Shell = PluginInput["$"]

const CMUX = ((): string => {
  const fromEnv = process.env.CMUX_BUNDLED_CLI_PATH
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  return "cmux"
})()

// Cache the cmux-detection result. Every wrapper in this file consults
// isInCmux() before shelling out, so without caching we'd call existsSync
// on every notification, log, and status update. cmux is a workspace-defining
// wrapper that brackets the process lifetime — it does not start or stop
// underneath us — so a one-shot probe is safe.
let cachedIsInCmux: boolean | undefined

export function isInCmux(): boolean {
  if (cachedIsInCmux === undefined) {
    cachedIsInCmux =
      existsSync(process.env.CMUX_SOCKET_PATH ?? "/tmp/cmux.sock") ||
      !!process.env.CMUX_WORKSPACE_ID
  }
  return cachedIsInCmux
}

async function getPaneLabel($: Shell): Promise<string> {
  const tmuxPane = process.env.TMUX_PANE
  if (!tmuxPane) return ""
  try {
    const result =
      await $`tmux display-message -p -t ${tmuxPane} -F '#{session_name}:#{window_index} #{pane_id}'`
        .quiet()
        .nothrow()
    if (result.exitCode === 0) {
      const text = result.stdout?.toString?.()?.trim?.()
      if (text) return `[${text}]`
    }
  } catch {}
  return `[${tmuxPane}]`
}

export async function notify(
  $: Shell,
  opts: { title: string; subtitle?: string; body?: string },
): Promise<void> {
  if (!isInCmux()) return
  try {
    const prefix = await getPaneLabel($)
    const bodyParts: string[] = []
    if (opts.subtitle !== undefined) bodyParts.push(opts.subtitle)
    if (opts.body !== undefined) bodyParts.push(opts.body)
    const baseBody = bodyParts.join(" — ")
    const body = prefix
      ? baseBody
        ? `${prefix} ${baseBody}`
        : prefix
      : baseBody
    const payload = JSON.stringify({ title: opts.title, body })
    await $`${CMUX} rpc notification.create ${payload}`.quiet().nothrow()
  } catch {
    // swallow errors silently
  }
}

export async function setStatus(
  $: Shell,
  key: string,
  text: string,
  opts?: { icon?: string; color?: string },
): Promise<void> {
  if (!isInCmux()) return
  try {
    const args: string[] = [key, text]
    if (opts?.icon !== undefined) args.push("--icon", opts.icon)
    if (opts?.color !== undefined) args.push("--color", opts.color)
    await $`${CMUX} set-status ${args}`.quiet().nothrow()
  } catch {
    // swallow errors silently
  }
}

export async function clearStatus($: Shell, key: string): Promise<void> {
  if (!isInCmux()) return
  try {
    await $`${CMUX} clear-status ${key}`.quiet().nothrow()
  } catch {
    // swallow errors silently
  }
}

export async function log(
  $: Shell,
  message: string,
  opts?: { level?: "info" | "success" | "error" | "warn"; source?: string },
): Promise<void> {
  if (!isInCmux()) return
  try {
    const args: string[] = []
    if (opts?.level !== undefined) {
      // cmux uses "warning" but we expose "warn" for ergonomics
      const level = opts.level === "warn" ? "warning" : opts.level
      args.push("--level", level)
    }
    if (opts?.source !== undefined) args.push("--source", opts.source)
    args.push("--", message)
    await $`${CMUX} log ${args}`.quiet().nothrow()
  } catch {
    // swallow errors silently
  }
}

export async function clearLog($: Shell): Promise<void> {
  if (!isInCmux()) return
  try {
    await $`${CMUX} clear-log`.quiet().nothrow()
  } catch {
    // swallow errors silently
  }
}

/**
 * Mark every notification in the current cmux workspace as read. cmux shows
 * the most recent unread notifications as secondary lines under the sidebar
 * status pill, so without this they linger (e.g. "Done: <title>") after the
 * session has resumed work. The notifications remain in history; they just
 * stop dominating the sidebar entry.
 *
 * No-op when CMUX_WORKSPACE_ID is unset because the cmux CLI requires an
 * explicit selector for this command and does not fall back to the env var
 * the way most other cmux commands do.
 */
export async function markWorkspaceNotificationsRead(
  $: Shell,
): Promise<void> {
  if (!isInCmux()) return
  const workspace = process.env.CMUX_WORKSPACE_ID
  if (!workspace) return
  try {
    await $`${CMUX} mark-notification-read --workspace ${workspace}`
      .quiet()
      .nothrow()
  } catch {
    // swallow errors silently
  }
}

export type SplitDirection = "right" | "down"

/**
 * Create a new split pane. Returns the new surface ref (e.g. "surface:5"),
 * or `null` on failure. When `fromSurface` is provided the split is created
 * relative to that surface instead of the currently focused one.
 */
export async function createSplit(
  $: Shell,
  direction: SplitDirection,
  fromSurface?: string,
): Promise<string | null> {
  if (!isInCmux()) return null
  try {
    const args: string[] = [direction]
    if (fromSurface) args.push("--surface", fromSurface)
    const result = await $`${CMUX} new-split ${args}`.quiet().nothrow()
    const text = result.text().trim()
    if (!text) return null
    // Output format: "OK surface:<n> workspace:<n>"
    const match = text.match(/surface:\S+/)
    return match ? match[0] : null
  } catch {
    return null
  }
}

export async function focusSurface(
  $: Shell,
  surfaceId: string,
): Promise<void> {
  if (!isInCmux()) return
  try {
    await $`${CMUX} focus-surface --surface ${surfaceId}`.quiet().nothrow()
  } catch {
    // swallow errors silently
  }
}

export async function sendToSurface(
  $: Shell,
  surfaceId: string,
  text: string,
): Promise<void> {
  if (!isInCmux()) return
  try {
    const args = ["--surface", surfaceId, text]
    await $`${CMUX} send ${args}`.quiet().nothrow()
  } catch {
    // swallow errors silently
  }
}

export async function sendKeyToSurface(
  $: Shell,
  surfaceId: string,
  key: string,
): Promise<void> {
  if (!isInCmux()) return
  try {
    await $`${CMUX} send-key --surface ${surfaceId} ${key}`.quiet().nothrow()
  } catch {
    // swallow errors silently
  }
}

export async function closeSurface(
  $: Shell,
  surfaceId: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!isInCmux()) return { ok: true }
  try {
    const result = await $`${CMUX} close-surface --surface ${surfaceId}`.quiet().nothrow()
    if (result.exitCode !== 0) {
      const stderr = result.stderr?.toString().trim() ?? ""
      return { ok: false, error: stderr || `exit ${result.exitCode}` }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function renameTab(
  $: Shell,
  surfaceId: string,
  title: string,
): Promise<void> {
  if (!isInCmux()) return
  try {
    await $`${CMUX} rename-tab --surface ${surfaceId} ${title}`.quiet().nothrow()
  } catch {
    // swallow — rename is a best-effort UX hint
  }
}

export async function renameWorkspace($: Shell, title: string): Promise<void> {
  if (!isInCmux()) return
  try {
    // cmux rename-workspace defaults to $CMUX_WORKSPACE_ID. We use `--` so a
    // title that begins with `-` is not parsed as a flag.
    await $`${CMUX} rename-workspace -- ${title}`.quiet().nothrow()
  } catch {
    // swallow — rename is a best-effort UX hint
  }
}
