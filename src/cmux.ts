import type { RpcClient } from "./socket.js"

// All cmux interactions in this plugin go through the V2 socket — no CLI
// spawning. This eliminates ~10 process forks per turn, removes shell-
// quoting failure modes, and gives us structured responses instead of
// regex-parsing stdout. See src/socket.ts for the wire protocol.

// We capture the workspace/tab/surface ids at module load. cmux exports them
// into every child shell; they don't change for the lifetime of the process.
export const CMUX_WORKSPACE_ID = process.env.CMUX_WORKSPACE_ID ?? ""
export const CMUX_TAB_ID = process.env.CMUX_TAB_ID ?? ""
export const CMUX_SURFACE_ID = process.env.CMUX_SURFACE_ID ?? ""

export function isInCmux(): boolean {
  return CMUX_WORKSPACE_ID !== "" || CMUX_SURFACE_ID !== ""
}

export type SplitDirection = "left" | "right" | "up" | "down"

// Surface info returned by surface.split. We expose the surface id directly
// for use as a reference in subsequent calls.
export type SurfaceInfo = {
  surface_id: string
  workspace_id: string
}

type Notify = {
  title: string
  subtitle?: string
  body?: string
  /** Scope the notification to a specific surface (e.g. a subagent split). */
  surface_id?: string
}

/**
 * Build the body for a notification. cmux's notification.create accepts
 * separate title/body; we keep title pristine and join subtitle + body with
 * an em-dash so the body line stays compact.
 */
function buildNotificationBody(opts: Notify): string {
  const parts: string[] = []
  if (opts.subtitle) parts.push(opts.subtitle)
  if (opts.body) parts.push(opts.body)
  return parts.join(" — ")
}

export async function notify(rpc: RpcClient, opts: Notify): Promise<void> {
  if (!isInCmux()) return
  const params: Record<string, unknown> = {
    title: opts.title,
    body: buildNotificationBody(opts),
  }
  // notification.create_for_surface scopes the notification to a surface so
  // closing that surface also clears its notifications. Use it whenever the
  // notification is about a specific subagent split.
  if (opts.surface_id) {
    params.surface_id = opts.surface_id
    await rpc.call("notification.create_for_surface", params)
    return
  }
  await rpc.call("notification.create", params)
}

export async function setStatus(
  rpc: RpcClient,
  key: string,
  text: string,
  opts?: { icon?: string; color?: string },
): Promise<void> {
  if (!isInCmux()) return
  const params: Record<string, unknown> = { key, text }
  if (opts?.icon !== undefined) params.icon = opts.icon
  if (opts?.color !== undefined) params.color = opts.color
  // status.set is the V2 verb; falls back to the surface.action shape if the
  // server is older. We try the documented verb first.
  const res = await rpc.call("status.set", params)
  if (!res.ok) {
    // Older cmux builds expose status as set-status under workspace.action;
    // attempt the alias before giving up.
    await rpc.call("workspace.action", {
      action: "set-status",
      workspace_id: CMUX_WORKSPACE_ID,
      key,
      text,
      icon: opts?.icon,
      color: opts?.color,
    })
  }
}

export async function clearStatus(rpc: RpcClient, key: string): Promise<void> {
  if (!isInCmux()) return
  const res = await rpc.call("status.clear", { key })
  if (!res.ok) {
    await rpc.call("workspace.action", {
      action: "clear-status",
      workspace_id: CMUX_WORKSPACE_ID,
      key,
    })
  }
}

export type LogLevel = "info" | "success" | "error" | "warn"

export async function log(
  rpc: RpcClient,
  message: string,
  opts?: { level?: LogLevel; source?: string },
): Promise<void> {
  if (!isInCmux()) return
  // cmux uses "warning" internally; we expose "warn" for ergonomic parity
  // with the rest of the codebase.
  const level = opts?.level === "warn" ? "warning" : opts?.level
  await rpc.call("log.append", {
    message,
    level,
    source: opts?.source,
  })
}

/**
 * Mark already-read notifications scoped to *this* workspace+tab as read.
 * Previously we used `dismiss-notification --all-read` which is global; this
 * version stays local. Used when transitioning the sidebar pill back to
 * "working" so stale "Done:" lines don't linger under the new pill.
 */
export async function dismissReadNotifications(rpc: RpcClient): Promise<void> {
  if (!isInCmux()) return
  // notification.mark_read accepts exactly one of {id, tab_id, all}. Scoping
  // to tab_id keeps us from clobbering notifications in unrelated workspaces.
  if (CMUX_TAB_ID) {
    await rpc.call("notification.mark_read", { tab_id: CMUX_TAB_ID })
    return
  }
  // Fall through to the old behavior only when we genuinely have no scope.
  await rpc.call("notification.mark_read", { all: true })
}

/**
 * Create a split surface. Returns the new surface info, or `null` on
 * failure. When `fromSurface` is provided, the split is anchored relative
 * to that surface; otherwise cmux uses the currently focused one.
 */
export async function createSplit(
  rpc: RpcClient,
  direction: SplitDirection,
  fromSurface?: string,
): Promise<SurfaceInfo | null> {
  if (!isInCmux()) return null
  const params: Record<string, unknown> = { direction, focus: false }
  if (fromSurface) params.surface_id = fromSurface
  const res = await rpc.call("surface.split", params)
  if (!res.ok || !res.result || typeof res.result !== "object") return null
  const r = res.result as Record<string, unknown>
  const surfaceId = typeof r.surface_id === "string" ? r.surface_id : undefined
  const workspaceId = typeof r.workspace_id === "string" ? r.workspace_id : undefined
  if (!surfaceId || !workspaceId) return null
  return { surface_id: surfaceId, workspace_id: workspaceId }
}

export async function focusSurface(rpc: RpcClient, surfaceId: string): Promise<void> {
  if (!isInCmux()) return
  await rpc.call("surface.focus", { surface_id: surfaceId })
}

export async function sendToSurface(
  rpc: RpcClient,
  surfaceId: string,
  text: string,
): Promise<void> {
  if (!isInCmux()) return
  await rpc.call("surface.send_text", { surface_id: surfaceId, text })
}

export async function sendKeyToSurface(
  rpc: RpcClient,
  surfaceId: string,
  key: string,
): Promise<void> {
  if (!isInCmux()) return
  await rpc.call("surface.send_key", { surface_id: surfaceId, key })
}

/**
 * Check whether a surface is still alive. Used before sending keys/closing
 * so we don't blast `C-c` into a surface the user already closed manually.
 */
export async function isSurfaceAlive(
  rpc: RpcClient,
  surfaceId: string,
): Promise<boolean> {
  if (!isInCmux()) return false
  const res = await rpc.call("surface.health", { surface_id: surfaceId })
  if (!res.ok || !res.result || typeof res.result !== "object") return false
  // surface.health returns either a single surface object or a list. Walk
  // the result and look for a matching id.
  const r = res.result as Record<string, unknown>
  if (r.id === surfaceId) return true
  const surfaces = r.surfaces
  if (Array.isArray(surfaces)) {
    for (const s of surfaces) {
      if (s && typeof s === "object" && (s as Record<string, unknown>).id === surfaceId) {
        return true
      }
    }
  }
  return false
}

export async function closeSurface(
  rpc: RpcClient,
  surfaceId: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!isInCmux()) return { ok: true }
  const res = await rpc.call("surface.close", { surface_id: surfaceId })
  if (res.ok) return { ok: true }
  return {
    ok: false,
    error: res.error?.message ?? "unknown error",
  }
}

export async function renameTab(
  rpc: RpcClient,
  surfaceId: string,
  title: string,
): Promise<void> {
  if (!isInCmux()) return
  // tab.action with rename requires workspace_id + surface_id + title.
  // We have the workspace id from env at module load.
  await rpc.call("tab.action", {
    action: "rename",
    title,
    workspace_id: CMUX_WORKSPACE_ID,
    surface_id: surfaceId,
  })
}

export async function renameWorkspace(rpc: RpcClient, title: string): Promise<void> {
  if (!isInCmux() || !CMUX_WORKSPACE_ID) return
  await rpc.call("workspace.rename", {
    workspace_id: CMUX_WORKSPACE_ID,
    title,
  })
}

/**
 * Read the currently listening TCP ports on this workspace, as observed by
 * cmux's port scanner. Returns the first port (we assume opencode binds one)
 * or null if cmux hasn't seen any yet.
 *
 * This replaces the previous lsof probe — it's faster, doesn't require a
 * subprocess, and works regardless of which process under the surface is
 * the listener (so wrapper scripts / debuggers don't confuse it).
 */
export async function listeningPort(rpc: RpcClient): Promise<number | null> {
  if (!isInCmux()) return null
  const res = await rpc.call("workspace.current", {})
  if (!res.ok || !res.result || typeof res.result !== "object") return null
  const r = res.result as Record<string, unknown>
  const ws = r.workspace
  if (!ws || typeof ws !== "object") return null
  const ports = (ws as Record<string, unknown>).listening_ports
  if (!Array.isArray(ports) || ports.length === 0) return null
  // Filter to numeric entries — cmux always reports numbers but be defensive.
  for (const p of ports) {
    if (typeof p === "number" && Number.isFinite(p) && p > 0) return p
  }
  return null
}
