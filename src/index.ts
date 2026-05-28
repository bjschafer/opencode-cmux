import { tool, type Hooks, type Plugin, type PluginInput } from "@opencode-ai/plugin"
import type { Event } from "@opencode-ai/sdk"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  CMUX_SURFACE_ID,
  CMUX_WORKSPACE_ID,
  closeSurface,
  createSplit,
  clearStatus,
  dismissReadNotifications,
  isInCmux,
  isSurfaceAlive,
  log,
  notify,
  renameTab,
  renameWorkspace,
  sendKeyToSurface,
  sendToSurface,
  setStatus,
  type SplitDirection,
  type SurfaceInfo,
} from "./cmux.js"
import { createRpcClient, type RpcClient } from "./socket.js"
import { exec } from "node:child_process"
import { promisify } from "node:util"

const execAsync = promisify(exec)

// =======================================================================
// Architecture note
//
// This plugin is one half of a two-plugin pairing with cmux's bundled
// session+feed plugins, installed via `cmux hooks opencode install`:
//
//   - cmux-session.js  : restores opencode sessions across cmux restarts
//   - cmux-feed.js     : routes permission/question requests to cmux's
//                        right-sidebar Feed for inline approvals
//
// We deliberately do NOT handle permission.* or question.* events here —
// cmux-feed.js provides a strictly better UX (inline approval cards) than
// our previous "fire a notification, hope the user switches to terminal"
// approach. If cmux-feed.js is not installed, the user falls back to
// opencode's in-TUI prompts; we just don't double-notify.
//
// What we own:
//   - Sidebar status pill (working / idle / error)
//   - Workspace title rename to track session title
//   - Desktop notifications for primary-session done/error
//   - Subagent splits (opt-in, requires --port)
//   - Subagent tab labels (✓ / ✗ on finish)
//
// What cmux native plugins own:
//   - permission.asked / permission.replied → Feed
//   - question.asked / question.replied → Feed
//   - session-restore metadata
// =======================================================================

// =========================================================================
// Plugin config (loaded from XDG path)
// =========================================================================

export type SplitCloseMode = "close" | "keep"

export type PluginConfig = {
  splits: boolean
  notifications: {
    done: boolean
    error: boolean
  }
  splitClose: {
    success: SplitCloseMode
    error: SplitCloseMode
  }
  /**
   * When true, rename the cmux workspace to the primary session title.
   * Subagent sessions are ignored — they use renameTab instead.
   */
  renameWorkspace: boolean
}

const DEFAULT_CONFIG: PluginConfig = {
  splits: false,
  notifications: { done: true, error: true },
  splitClose: { success: "keep", error: "close" },
  renameWorkspace: true,
}

function defaultConfigPath(): string {
  const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  return join(configDir, "opencode", "opencode-cmux.json")
}

/**
 * Load and validate the plugin config from disk.
 *
 * - Returns DEFAULT_CONFIG when the file is missing (ENOENT — expected case).
 * - Warns to stderr on parse/permission failures and returns defaults.
 * - Invalid field types are logged and the corresponding default kept.
 */
export function loadConfig(configPath: string = defaultConfigPath()): PluginConfig {
  const result: PluginConfig = {
    splits: DEFAULT_CONFIG.splits,
    notifications: { ...DEFAULT_CONFIG.notifications },
    splitClose: { ...DEFAULT_CONFIG.splitClose },
    renameWorkspace: DEFAULT_CONFIG.renameWorkspace,
  }

  let raw: string
  try {
    raw = readFileSync(configPath, "utf-8")
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code !== "ENOENT") {
      const message = err instanceof Error ? err.message : String(err)
      console.warn(
        `[opencode-cmux] failed to load config at ${configPath}: ${message}`,
      )
    }
    return result
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn(
      `[opencode-cmux] failed to load config at ${configPath}: ${message}`,
    )
    return result
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return result
  }
  const config = parsed as Record<string, unknown>

  if (config.splits !== undefined) {
    if (typeof config.splits === "boolean") {
      result.splits = config.splits
    } else {
      console.warn(
        `[opencode-cmux] config.splits ignored: expected boolean, got ${typeof config.splits}`,
      )
    }
  }

  if (config.renameWorkspace !== undefined) {
    if (typeof config.renameWorkspace === "boolean") {
      result.renameWorkspace = config.renameWorkspace
    } else {
      console.warn(
        `[opencode-cmux] config.renameWorkspace ignored: expected boolean, got ${typeof config.renameWorkspace}`,
      )
    }
  }

  if (config.notifications !== undefined) {
    if (
      typeof config.notifications === "object" &&
      config.notifications !== null &&
      !Array.isArray(config.notifications)
    ) {
      const n = config.notifications as Record<string, unknown>
      for (const key of ["done", "error"] as const) {
        const v = n[key]
        if (v === undefined) continue
        if (typeof v === "boolean") result.notifications[key] = v
        else {
          console.warn(
            `[opencode-cmux] config.notifications.${key} ignored: expected boolean, got ${typeof v}`,
          )
        }
      }
    } else {
      const got = Array.isArray(config.notifications)
        ? "array"
        : typeof config.notifications
      console.warn(
        `[opencode-cmux] config.notifications ignored: expected object, got ${got}`,
      )
    }
  }

  if (config.splitClose !== undefined) {
    if (
      typeof config.splitClose === "object" &&
      config.splitClose !== null &&
      !Array.isArray(config.splitClose)
    ) {
      const sc = config.splitClose as Record<string, unknown>
      for (const key of ["success", "error"] as const) {
        const v = sc[key]
        if (v === undefined) continue
        if (v === "close" || v === "keep") result.splitClose[key] = v
        else {
          console.warn(
            `[opencode-cmux] config.splitClose.${key} ignored: expected "close" | "keep", got ${typeof v}`,
          )
        }
      }
    } else {
      const got = Array.isArray(config.splitClose)
        ? "array"
        : typeof config.splitClose
      console.warn(
        `[opencode-cmux] config.splitClose ignored: expected object, got ${got}`,
      )
    }
  }

  return result
}

// =========================================================================
// Server-URL resolver
// =========================================================================

type ServerUrlResolver = () => Promise<string | null>

// Discovers the TCP port that *this* process is listening on. Injectable so
// tests can drive resolution without spawning lsof; returns null when no port
// is found.
export type PortDiscoverer = () => number | null | Promise<number | null>

// How long to remember a failed probe before re-checking. Positive results
// are cached forever (the port doesn't change once bound). Negative results
// expire so a server started after plugin init is eventually discovered.
const SERVER_URL_NEGATIVE_TTL_MS = 30_000

// Matches the "127.0.0.1:PORT (LISTEN)" tail of an lsof -iTCP line.
export const LSOF_LISTEN_RE = /:(\d+)\s+\(LISTEN\)/

/**
 * Find the port this opencode process is listening on via PID-scoped lsof.
 *
 * cmux's workspace.current.listening_ports is unusable here: it reports the
 * *focused* workspace (not the caller's) and can list several servers, so we
 * cannot tell which port is ours. lsof scoped to process.pid is unambiguous.
 * The SDK serverUrl/baseUrl are also unreliable — both report :4096 regardless
 * of the bound port because the SDK uses in-process fetch, not HTTP.
 * See: https://github.com/anomalyco/opencode/issues/9099
 *
 * `-a` ANDs the -p and -iTCP filters (macOS lsof ORs them by default). Runs
 * async with a timeout so a wedged lsof (slow filesystem, exotic OS state)
 * cannot stall the event loop on session.created.
 */
async function discoverListeningPortViaLsof(): Promise<number | null> {
  try {
    const { stdout } = await execAsync(
      `lsof -nP -a -p ${process.pid} -iTCP -sTCP:LISTEN`,
      { timeout: 3000 },
    )
    for (const line of stdout.split("\n")) {
      const match = line.match(LSOF_LISTEN_RE)
      if (match) return Number(match[1])
    }
  } catch {}
  return null
}

/**
 * Build the default server-url resolver. Discovers the port this opencode
 * process is bound to (PID-scoped lsof by default). Falls back to
 * OPENCODE_SERVER_URL when set (forward compat with anomalyco/opencode#9099)
 * and returns null when no port is found.
 *
 * Exported so the factory can wire it by default and tests can stub it.
 */
export function createDefaultServerUrlResolver(
  discoverPort: PortDiscoverer = discoverListeningPortViaLsof,
): ServerUrlResolver {
  let cache: { value: string | null; probedAt: number } | undefined
  let inflight: Promise<string | null> | undefined

  async function probe(): Promise<string | null> {
    // 1. Explicit env override wins. Useful for opencode running outside cmux
    //    or for testing against a known port.
    if (process.env.OPENCODE_SERVER_URL) {
      try {
        const parsed = new URL(process.env.OPENCODE_SERVER_URL)
        if (parsed.hostname === "0.0.0.0" || parsed.hostname === "[::]") {
          parsed.hostname = "localhost"
        }
        return parsed.toString().replace(/\/$/, "")
      } catch {}
    }

    // 2. Find the port this process is actually listening on.
    const port = await discoverPort()
    if (port && Number.isFinite(port) && port > 0) {
      return `http://localhost:${port}`
    }
    return null
  }

  return async () => {
    if (cache) {
      if (cache.value !== null) return cache.value
      if (Date.now() - cache.probedAt < SERVER_URL_NEGATIVE_TTL_MS) return null
    }
    if (inflight) return inflight
    inflight = probe().then(
      (value) => {
        cache = { value, probedAt: Date.now() }
        inflight = undefined
        return value
      },
      (err) => {
        cache = { value: null, probedAt: Date.now() }
        inflight = undefined
        throw err
      },
    )
    return inflight
  }
}

// =========================================================================
// SDK client wrappers with multi-strategy fallback
// =========================================================================

/**
 * The opencode SDK has churned through several shapes for the same operations
 * (raw client, namespaced helpers, legacy long-named methods). The cmux native
 * cmux-feed.js plugin uses a cascade pattern that tries the documented shape
 * first and falls back through older shapes — we adopt the same approach so a
 * minor SDK bump doesn't break us.
 */

/** Fetch session metadata (title, parentID). Returns null on any failure. */
async function fetchSession(
  client: PluginInput["client"],
  sessionID: string,
): Promise<{ title: string; parentID?: string } | null> {
  // Strategy 1: namespaced client.session.get (current SDK shape).
  try {
    const c = client as any
    if (c?.session?.get) {
      const result = await c.session.get({ path: { id: sessionID } })
      if (result?.data) {
        return { title: result.data.title, parentID: result.data.parentID }
      }
    }
  } catch {}

  // Strategy 2: raw client.get / postSessionIdGet style — older SDKs exposed
  // a flat `client._client.get` with options. Mirrors cmux-feed.js's pattern.
  try {
    const raw = (client as any)?._client ?? (client as any)?.client
    if (raw?.get) {
      const result = await raw.get({
        url: "/session/{sessionID}",
        path: { sessionID },
      })
      const data = result?.data ?? result
      if (data && typeof data === "object") {
        return {
          title: typeof data.title === "string" ? data.title : sessionID,
          parentID: typeof data.parentID === "string" ? data.parentID : undefined,
        }
      }
    }
  } catch {}

  return null
}

// =========================================================================
// Event router
// =========================================================================

// The SDK Event union covers production events. We additionally accept a few
// shapes that pre-date the SDK type or only fire via out-of-band code paths.
type SpeculativeEvent =
  // v2 SDK introduced global.disposed; v1 only has server.instance.disposed.
  | { type: "global.disposed"; properties: Record<string, unknown> }
type RoutedEvent = Event | SpeculativeEvent

// =========================================================================
// Plugin factory
// =========================================================================

export type CreateCmuxPluginDeps = {
  client: PluginInput["client"]
  /** Override the parsed config. Defaults to loading from XDG path. */
  config?: PluginConfig
  /** Override server-url discovery. */
  serverUrlResolver?: ServerUrlResolver
  /** Override the RPC client. Defaults to a socket-backed client. */
  rpc?: RpcClient
}

/**
 * Build the cmux plugin Hooks object. Exported with Medium DI so tests can
 * inject a fake RPC client, fake opencode client, and an in-memory config.
 */
export function createCmuxPlugin(deps: CreateCmuxPluginDeps): Hooks {
  const { client } = deps
  const cfg = deps.config ?? loadConfig()
  const rpc = deps.rpc ?? createRpcClient()
  const splitsEnabled = cfg.splits
  const notifyOn = cfg.notifications
  const suppressAutomaticNotifications = process.env.OPENCODE_CMUX_SUBAGENT_SPLIT === "1"
  const resolveServerUrl =
    deps.serverUrlResolver ?? createDefaultServerUrlResolver()

  // Read at factory invocation (not module load) so a host that adjusts the
  // env between import and plugin construction sees the latest value.
  const originalSurfaceId = process.env.CMUX_SURFACE_ID || undefined

  // activeSplits values are either a real surface id or the sentinel
  // PENDING_SPLIT, which marks a session whose split is queued but not yet
  // created. The sentinel lets `session.deleted` cancel a queued split.
  const PENDING_SPLIT = "__pending__"
  const activeSplits = new Map<string, string>()

  // Last title written to the workspace. session.updated fires for many
  // reasons (message counts, activity timestamps) so we dedupe at the
  // application layer instead of in cmux.
  let lastWorkspaceTitle: string | undefined

  // Grid frontier for subagent splits. rowFrontier[i] is the rightmost
  // surface in row i (top-right, middle-right, bottom-right). Used as
  // anchor for the next column once we expand past the initial 3×3.
  const rowFrontier: [string | undefined, string | undefined, string | undefined] =
    [undefined, undefined, undefined]
  let agentCount = 0

  // Last assistant text snippet per primary session. Captured from
  // message.part.updated so we can use it as the `Done:` notification body.
  // Bounded to 300 chars to keep notifications skim-friendly.
  const lastAssistantText = new Map<string, string>()
  // Track which messages belong to which session/role so we know whether a
  // text part is from an assistant. Bounded ring to cap memory.
  const messageRoles = new Map<string, { sessionId: string; role: string }>()
  const MAX_MESSAGE_ROLES = 200
  const MAX_ASSISTANT_TEXT = 300

  // Serialize split operations so cmux's grid stays consistent under bursts
  // of session.created events.
  let splitQueue = Promise.resolve<unknown>(undefined)
  function enqueueSplitOp<T>(fn: () => Promise<T>): Promise<T> {
    const result = splitQueue.then(fn, fn)
    splitQueue = result.then(
      () => {},
      () => {},
    )
    return result as Promise<T>
  }

  function resetGridState(): void {
    rowFrontier[0] = undefined
    rowFrontier[1] = undefined
    rowFrontier[2] = undefined
    agentCount = 0
  }

  async function removeAndClose(sessionId: string): Promise<void> {
    const surfaceId = activeSplits.get(sessionId)
    if (!surfaceId) return
    activeSplits.delete(sessionId)
    if (surfaceId !== PENDING_SPLIT) {
      // Probe the surface before we send keys. If the user already closed
      // it manually we'd otherwise spam `C-c` into the void.
      const alive = await isSurfaceAlive(rpc, surfaceId)
      if (alive) {
        // Two C-c's: first clears any buffered input, second exits the TUI.
        await sendKeyToSurface(rpc, surfaceId, "C-c")
        await new Promise((resolve) => setTimeout(resolve, 50))
        await sendKeyToSurface(rpc, surfaceId, "C-c")
        await new Promise((resolve) => setTimeout(resolve, 100))

        const result = await closeSurface(rpc, surfaceId)
        if (!result.ok) {
          await log(rpc, `close-surface failed for ${surfaceId}: ${result.error}`, {
            level: "warn",
            source: "opencode-cmux",
          })
        }
      }
      // Clear the closed surface from the row frontier so subsequent splits
      // past the initial 3x3 grid do not target a dead surface.
      for (let i = 0; i < rowFrontier.length; i++) {
        if (rowFrontier[i] === surfaceId) rowFrontier[i] = undefined
      }
    }
    if (activeSplits.size === 0) resetGridState()
  }

  /**
   * Transition the sidebar back to "working" state. Dismisses already-read
   * notifications (scoped to this tab now, not global) so stale "Done:"
   * lines don't linger under the new pill.
   */
  async function resumeWorking(): Promise<void> {
    await dismissReadNotifications(rpc)
    await setStatus(rpc, "opencode", "working", {
      icon: "terminal",
      color: "#f59e0b",
    })
  }

  /**
   * Update the workspace title for a primary session. No-op for subagents
   * (those have split tabs renamed separately) and dedupes against the last
   * title written.
   */
  async function maybeRenameWorkspace(sessionID: string): Promise<void> {
    if (!cfg.renameWorkspace) return
    const session = await fetchSession(client, sessionID)
    if (!session || session.parentID) return
    const title = session.title
    if (title === lastWorkspaceTitle) return
    lastWorkspaceTitle = title
    await renameWorkspace(rpc, title)
  }

  /**
   * Track the last assistant text per session by observing message.* events.
   * Mirrors the pattern from cmux's native cmux-feed.js but kept narrow —
   * we only care about non-empty assistant text in order to give the user a
   * useful body line in the `Done:` notification.
   */
  function trackMessage(event: RoutedEvent): void {
    if (event.type === "message.updated") {
      const props = event.properties as Record<string, unknown>
      const info = (props.info ?? props.message) as Record<string, unknown> | undefined
      if (!info) return
      const messageId = typeof info.id === "string" ? info.id : undefined
      const sessionId =
        typeof info.sessionID === "string"
          ? info.sessionID
          : typeof props.sessionID === "string"
            ? props.sessionID
            : undefined
      const role = typeof info.role === "string" ? info.role : undefined
      if (messageId && sessionId && role) {
        messageRoles.set(messageId, { sessionId, role })
        // Trim oldest entry when over budget; Map iteration is insertion
        // order so .keys().next().value is the first inserted.
        if (messageRoles.size > MAX_MESSAGE_ROLES) {
          const oldest = messageRoles.keys().next().value
          if (oldest !== undefined) messageRoles.delete(oldest)
        }
      }
      return
    }
    if (event.type !== "message.part.updated") return
    const props = event.properties as Record<string, unknown>
    const part = (props.part ?? {}) as Record<string, unknown>
    if (part.type !== "text") return
    const messageID = typeof part.messageID === "string" ? part.messageID : undefined
    if (!messageID) return
    const meta = messageRoles.get(messageID)
    if (!meta || meta.role !== "assistant") return
    const rawText =
      typeof part.text === "string"
        ? part.text
        : typeof part.textDelta === "string"
          ? part.textDelta
          : typeof part.content === "string"
            ? part.content
            : undefined
    if (!rawText) return
    const normalized = rawText.replace(/\s+/g, " ").trim()
    if (!normalized) return
    const trimmed =
      normalized.length > MAX_ASSISTANT_TEXT
        ? normalized.slice(0, MAX_ASSISTANT_TEXT - 1) + "…"
        : normalized
    lastAssistantText.set(meta.sessionId, trimmed)
  }

  return {
    async event({ event }) {
      const e = event as RoutedEvent

      trackMessage(e)

      // Shutdown cleanup: remove the cmux sidebar status pill so a lingering
      // pill does not survive past the opencode process. Listen for both v1
      // (server.instance.disposed) and v2 (global.disposed); whichever fires
      // first wins, the other is a harmless no-op.
      if (e.type === "server.instance.disposed" || e.type === "global.disposed") {
        await clearStatus(rpc, "opencode")
        rpc.close()
        return
      }

      if (e.type === "session.created") {
        const info = e.properties.info
        if (info && !info.parentID) {
          // Awaited so a fast follow-up event sees the title already
          // updated, and so tests can observe the rename deterministically.
          await maybeRenameWorkspace(info.id)
        }
        if (splitsEnabled && info?.parentID) {
          // Reserve the slot BEFORE the first await. resolveServerUrl()
          // takes 1+ RTTs, during which session.deleted can fire. Without
          // a synchronous reservation, removeAndClose finds nothing to
          // cancel and the eventual createSplit orphans a surface.
          if (activeSplits.has(info.id)) return
          activeSplits.set(info.id, PENDING_SPLIT)

          const url = await resolveServerUrl()

          if (!url || activeSplits.get(info.id) !== PENDING_SPLIT) {
            if (activeSplits.get(info.id) === PENDING_SPLIT) {
              activeSplits.delete(info.id)
              if (activeSplits.size === 0) resetGridState()
            }
            return
          }

          await enqueueSplitOp(async () => {
            if (activeSplits.get(info.id) !== PENDING_SPLIT) return

            let direction: SplitDirection
            let fromSurface: string | undefined
            const n = agentCount

            if (n === 0) {
              direction = "right"
              fromSurface = originalSurfaceId
            } else if (n === 1) {
              direction = "down"
              fromSurface = rowFrontier[0]
            } else if (n === 2) {
              direction = "down"
              fromSurface = originalSurfaceId
            } else {
              const rowIdx = (n - 3) % 3
              direction = "right"
              fromSurface = rowFrontier[rowIdx]
            }

            const surface: SurfaceInfo | null = await createSplit(
              rpc,
              direction,
              fromSurface,
            )
            if (!surface) {
              if (activeSplits.get(info.id) === PENDING_SPLIT) {
                activeSplits.delete(info.id)
                if (activeSplits.size === 0) resetGridState()
              }
              return
            }

            // Cancellation could have raced the createSplit RPC.
            if (activeSplits.get(info.id) !== PENDING_SPLIT) {
              closeSurface(rpc, surface.surface_id).catch(() => {})
              return
            }

            const surfaceId = surface.surface_id
            if (n < 3) {
              rowFrontier[n] = surfaceId
            } else {
              const rowIdx = (n - 3) % 3
              rowFrontier[rowIdx] = surfaceId
            }

            activeSplits.set(info.id, surfaceId)
            agentCount++

            const attachCmd = `CMUX_OPENCODE_HOOKS_DISABLED=1 OPENCODE_CMUX_SUBAGENT_SPLIT=1 opencode attach ${url} --session ${info.id}`
            await sendToSurface(rpc, surfaceId, attachCmd)
            await sendKeyToSurface(rpc, surfaceId, "enter")
          })
        }
        return
      }

      if (e.type === "session.deleted") {
        const info = e.properties.info
        if (info?.id) {
          lastAssistantText.delete(info.id)
          await removeAndClose(info.id)
        }
        return
      }

      // opencode refines session titles shortly after creation (derived from
      // the first user message). Re-rename on session.updated so the
      // workspace catches up; maybeRenameWorkspace dedupes against the last
      // title written, so repeat events without a title change are free.
      if (e.type === "session.updated") {
        const info = e.properties.info
        if (info?.id && !info.parentID) {
          await maybeRenameWorkspace(info.id)
        }
        return
      }

      if (e.type === "session.status") {
        const { sessionID, status } = e.properties

        if (status.type === "busy") {
          await resumeWorking()
          return
        }

        if (status.type === "idle") {
          const session = await fetchSession(client, sessionID)
          const isSubagent = activeSplits.has(sessionID) || !!session?.parentID
          const title = session?.title ?? sessionID

          if (isSubagent) {
            if (cfg.splitClose.success === "close") {
              await removeAndClose(sessionID)
            } else {
              const surfaceId = activeSplits.get(sessionID)
              if (surfaceId && surfaceId !== PENDING_SPLIT) {
                await renameTab(rpc, surfaceId, `✓ ${title}`)
              }
            }
            return
          }

          // Primary session done. Use the last assistant text as the body
          // for the notification when we have one; falls back to title only.
          if (notifyOn.done && !suppressAutomaticNotifications) {
            const body = lastAssistantText.get(sessionID)
            await notify(rpc, body ? { title: `Done: ${title}`, body } : { title: `Done: ${title}` })
          }
          await clearStatus(rpc, "opencode")
          // Re-rename in case the session title was refined between create
          // and idle. No-op when renameWorkspace is disabled.
          await maybeRenameWorkspace(sessionID)
          return
        }
      }

      if (e.type === "session.error") {
        const sessionID = e.properties.sessionID
        const session = sessionID ? await fetchSession(client, sessionID) : undefined
        const title = sessionID ? session?.title ?? sessionID : "unknown session"

        if (sessionID && (activeSplits.has(sessionID) || !!session?.parentID)) {
          if (cfg.splitClose.error === "close") {
            await removeAndClose(sessionID)
          } else {
            const surfaceId = activeSplits.get(sessionID)
            if (surfaceId && surfaceId !== PENDING_SPLIT) {
              await renameTab(rpc, surfaceId, `✗ ${title}`)
            }
          }
          return
        }

        if (notifyOn.error && !suppressAutomaticNotifications) await notify(rpc, { title: `Error: ${title}` })
        await clearStatus(rpc, "opencode")

        if (sessionID) {
          if (cfg.splitClose.error === "close") {
            await removeAndClose(sessionID)
          } else {
            const surfaceId = activeSplits.get(sessionID)
            if (surfaceId && surfaceId !== PENDING_SPLIT) {
              await renameTab(rpc, surfaceId, `✗ ${title}`)
            }
          }
        }
        return
      }
    },

    "experimental.chat.system.transform": async (_input, output) => {
      if (!isInCmux()) return
      const parts: string[] = []
      if (CMUX_WORKSPACE_ID) parts.push(`workspace:${CMUX_WORKSPACE_ID}`)
      if (CMUX_SURFACE_ID) parts.push(`surface:${CMUX_SURFACE_ID}`)
      const ctx = parts.length > 0 ? ` (${parts.join(", ")})` : ""
      output.system.push(
        `## cmux Environment\n` +
          `Running inside cmux${ctx}. ` +
          `Skills available: cmux (topology), cmux-workspace (layout automation), ` +
          `cmux-settings (configuration), cmux-customization (UI extensions). ` +
          `Load a skill before doing layout or settings work.`,
      )
    },

    // Update the status pill before each tool call so the user sees what the
    // agent is doing right now rather than what it just finished.
    "tool.execute.before": async ({ tool: toolName }) => {
      if (!isInCmux()) return
      const toolStatus: Record<string, string> = {
        bash: "running commands",
        read: "reading files",
        write: "writing files",
        edit: "editing files",
        glob: "searching files",
        grep: "searching code",
        task: "delegating to subagent",
        webfetch: "fetching content",
      }
      const text = toolStatus[toolName.toLowerCase()]
      if (!text) return
      await setStatus(rpc, "opencode", text, { icon: "terminal", color: "#f59e0b" })
    },

    tool: {
      cmux_notify: tool({
        description:
          "Send a macOS desktop notification via cmux. Use to alert the user of important events mid-task.",
        args: {
          title: tool.schema.string().describe("Notification title"),
          body: tool.schema.string().optional().describe("Notification body text"),
        },
        async execute({ title, body }) {
          if (!isInCmux()) return "Not running inside cmux."
          await notify(rpc, { title, body })
          return "Notification sent."
        },
      }),

      cmux_set_status: tool({
        description:
          "Update the cmux sidebar status pill with custom text. Visible in the workspace sidebar alongside the session.",
        args: {
          text: tool.schema.string().describe("Status text to display"),
        },
        async execute({ text }) {
          if (!isInCmux()) return "Not running inside cmux."
          await setStatus(rpc, "opencode", text, { icon: "terminal", color: "#f59e0b" })
          return `Status updated: ${text}`
        },
      }),

      cmux_clear_status: tool({
        description: "Clear the cmux sidebar status pill.",
        args: {},
        async execute() {
          if (!isInCmux()) return "Not running inside cmux."
          await clearStatus(rpc, "opencode")
          return "Status cleared."
        },
      }),

      cmux_log: tool({
        description: "Append a message to the cmux activity log sidebar.",
        args: {
          message: tool.schema.string().describe("Message to append"),
          level: tool.schema
            .enum(["info", "success", "error", "warn"])
            .optional()
            .describe("Log level (default: info)"),
        },
        async execute({ message, level }) {
          if (!isInCmux()) return "Not running inside cmux."
          await log(rpc, message, {
            level: level as "info" | "success" | "error" | "warn" | undefined,
            source: "agent",
          })
          return "Logged."
        },
      }),

      cmux_split: tool({
        description:
          "Create a new terminal split pane in the current cmux workspace. Returns the surface ID of the new pane.",
        args: {
          direction: tool.schema
            .enum(["left", "right", "up", "down"])
            .optional()
            .describe("Split direction (default: right)"),
        },
        async execute({ direction }) {
          if (!isInCmux()) return "Not running inside cmux."
          const surface = await createSplit(rpc, (direction ?? "right") as SplitDirection)
          if (!surface) return "Failed to create split."
          return `Created split surface: ${surface.surface_id}`
        },
      }),
    },
  }
}

// =========================================================================
// Native-plugin presence probe
// =========================================================================

type NativePluginStatus = {
  message: string
  /** "info" when fully integrated, "warn" when missing recommended pieces. */
  level: "info" | "warn"
}

/**
 * Check whether cmux's native opencode plugins are installed alongside ours.
 * When present, they handle session restore and Feed approvals — features we
 * deliberately don't reimplement.
 */
function describeNativePluginPresence(): NativePluginStatus {
  const configDir = process.env.OPENCODE_CONFIG_DIR || join(homedir(), ".config", "opencode")
  const sessionPath = join(configDir, "plugins", "cmux-session.js")
  const feedPath = join(configDir, "plugins", "cmux-feed.js")
  const hasSession = existsSync(sessionPath)
  const hasFeed = existsSync(feedPath)
  if (hasSession && hasFeed) {
    return {
      level: "info",
      message:
        "cmux native session+feed plugins detected; permission/question events handled by Feed",
    }
  }
  if (hasFeed) return { level: "info", message: "cmux native feed plugin detected" }
  if (hasSession) return { level: "info", message: "cmux native session plugin detected" }
  return {
    level: "warn",
    message:
      "cmux native plugins not installed — run `cmux hooks opencode install` for session restore and Feed approvals",
  }
}

// =========================================================================
// Entry point
// =========================================================================

const plugin: Plugin = async ({ client }) => {
  // Build the hooks object first so the same RPC client used for events is
  // also used for the startup log. We intentionally do NOT write to stdout
  // or stderr here — opencode's TUI commandeers stdio and any stray
  // console.* write lands in the prompt box and never goes away. cmux's
  // log.append puts the line in the activity log sidebar where it belongs.
  const rpc = createRpcClient()
  const hooks = createCmuxPlugin({ client, rpc })
  if (isInCmux()) {
    const status = describeNativePluginPresence()
    // Fire-and-forget; log() is a no-op when not in cmux.
    void log(rpc, status.message, { level: status.level, source: "opencode-cmux" })
  }
  return hooks
}

type PluginModule = { id: string; server: Plugin }

export default {
  id: "opencode-cmux",
  server: plugin,
} satisfies PluginModule
