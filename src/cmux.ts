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
 * Dismiss every already-read notification across cmux. cmux's sidebar shows
 * the most recent notification as a secondary line under the status pill
 * regardless of read state, so just marking-as-read leaves a stale "Done:
 * <title>" entry contradicting a fresh "working" pill on the next turn.
 * Dismiss actually removes the entry from the sidebar.
 *
 * The dismiss flag is global (cmux dismiss-notification --all-read has no
 * --workspace selector), so this removes already-read notifications across
 * every workspace. Acceptable: those notifications have already been seen
 * by definition, and we own the opencode↔cmux integration that produced
 * them.
 */
export async function dismissReadNotifications($: Shell): Promise<void> {
  if (!isInCmux()) return
  try {
    await $`${CMUX} dismiss-notification --all-read`.quiet().nothrow()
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
