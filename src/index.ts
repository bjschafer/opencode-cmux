import type { Hooks, Plugin, PluginInput } from "@opencode-ai/plugin"
import type { Event, Permission } from "@opencode-ai/sdk"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  notify,
  setStatus,
  clearStatus,
  log,
  dismissReadNotifications,
  createSplit,
  closeSurface,
  focusSurface,
  sendToSurface,
  sendKeyToSurface,
  renameTab,
  renameWorkspace,
  type SplitDirection,
} from "./cmux.js"

export const LSOF_LISTEN_RE = /:(\d+)\s+\(LISTEN\)/

// How long to remember a failed server-url probe before re-probing.
// Positive results (a real URL) are cached forever — the port a process
// listens on does not change. Negative results expire so a server started
// after plugin init (e.g. lazy --port binding) is eventually discovered.
const SERVER_URL_NEGATIVE_TTL_MS = 30_000

// Max time to wait for the lsof probe before giving up and treating the
// probe as "no server found". The previous execSync used a 3s timeout;
// preserving it here keeps a stuck/hung lsof from blocking session.created
// indefinitely. Result is cached as a negative entry on timeout so we don't
// re-probe immediately under a burst of events.
const SERVER_URL_PROBE_TIMEOUT_DEFAULT_MS = 3_000
function serverUrlProbeTimeoutMs(): number {
  // Allow tests to shrink the timeout so they don't wait full wall-clock
  // seconds. Read at call time so a test can set the env after import.
  const override = Number(process.env.CMUX_PLUGIN_PROBE_TIMEOUT_MS)
  return Number.isFinite(override) && override > 0
    ? override
    : SERVER_URL_PROBE_TIMEOUT_DEFAULT_MS
}

// Max length for a permission notification subtitle. Notification UIs
// (macOS, Linux libnotify) truncate aggressively past ~150 chars, so we
// trim earlier and add an ellipsis to keep the prefix readable.
export const PERMISSION_SUBTITLE_MAX = 120

/**
 * Build a human-readable subtitle for a permission notification.
 *
 * The shape of `permission.asked` / `permission.updated` event properties
 * has shifted across opencode versions:
 *   - older tools set `title` to something descriptive
 *   - the modern shell tool calls `ctx.ask({ permission: "bash", patterns, always, metadata: {} })`
 *     and never sets `title`, so the previous `title ?? permission ?? "command"`
 *     fallback surfaced the bare string "bash" in notifications.
 *
 * Preference order:
 *   1. `title` if it's a non-empty string
 *   2. first entry of `patterns` (the actual command for shell, e.g. "ls -la")
 *   3. `permission` annotated with a hint from `metadata` when present
 *      (e.g. external_directory has the target path in metadata)
 *   4. bare `permission`
 *   5. "command" as a last resort
 */
export function permissionSubtitle(props: unknown): string {
  const p = (props ?? {}) as Record<string, unknown>

  const title = p.title
  if (typeof title === "string" && title.trim() !== "") {
    return truncateSubtitle(title.trim())
  }

  const patterns = p.patterns
  if (Array.isArray(patterns)) {
    for (const item of patterns) {
      if (typeof item === "string" && item.trim() !== "") {
        return truncateSubtitle(item.trim())
      }
    }
  }
  // The SDK type uses singular `pattern`, which may be a string or string[].
  // Support both so we don't drop information across version skews.
  const pattern = p.pattern
  if (typeof pattern === "string" && pattern.trim() !== "") {
    return truncateSubtitle(pattern.trim())
  }
  if (Array.isArray(pattern)) {
    for (const item of pattern) {
      if (typeof item === "string" && item.trim() !== "") {
        return truncateSubtitle(item.trim())
      }
    }
  }

  const permission = typeof p.permission === "string" ? p.permission : undefined

  const metadata = p.metadata
  if (permission && metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const hint = firstStringValue(metadata as Record<string, unknown>)
    if (hint) return truncateSubtitle(`${permission}: ${hint}`)
  }

  if (permission && permission.trim() !== "") return truncateSubtitle(permission)
  return "command"
}

function truncateSubtitle(text: string): string {
  // Use Array.from to split by Unicode code point so a surrogate pair (emoji,
  // astral characters) cannot be cleaved in half at the boundary, which would
  // produce a malformed string. PERMISSION_SUBTITLE_MAX is interpreted as a
  // code-point budget; for ASCII it matches the previous .length semantics.
  const chars = Array.from(text)
  if (chars.length <= PERMISSION_SUBTITLE_MAX) return text
  return chars.slice(0, PERMISSION_SUBTITLE_MAX - 1).join("") + "…"
}

function firstStringValue(obj: Record<string, unknown>): string | undefined {
  for (const v of Object.values(obj)) {
    if (typeof v === "string" && v.trim() !== "") return v.trim()
    if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === "string" && item.trim() !== "") return item.trim()
      }
    }
  }
  return undefined
}

// Event router type.
//
// The SDK's `Event` union covers all production events. We also accept a few
// shapes that are not (yet) in the SDK union — historically the plugin has
// handled "permission.asked" (pre-SDK-typed name for what is now
// "permission.updated") and "question.*" events that may come from out-of-band
// code paths. Keep these as a small local extension so the event router can
// narrow off the discriminant without dropping back to `any`.
type SpeculativeEvent =
  | { type: "permission.asked"; properties: Permission }
  | {
      type: "question.asked"
      properties: {
        sessionID?: string
        id?: string
        requestID?: string
        questions?: Array<{ header?: string }>
      }
    }
  | {
      type: "question.replied" | "question.rejected"
      properties: { sessionID?: string; id?: string; requestID?: string }
    }
  // Forward-compat: v2 of the SDK emits "global.disposed" on full opencode
  // shutdown. The v1 Event union does not include it, so declare it here so
  // we can react to it today and drop this branch once we bump to v2.
  | { type: "global.disposed"; properties: Record<string, unknown> }
type RoutedEvent = Event | SpeculativeEvent

// Sentinel sessionID stored when a pending request's sessionID cannot be
// determined from the runtime payload. session.error uses this value to
// fall back to the historical "clear everything for an unknown session"
// behavior so we never strand a pending entry that we can't otherwise scope.
const UNKNOWN_SESSION_ID = "__unknown__"

function getSessionID(source: unknown): string {
  if (source && typeof source === "object") {
    const sid = (source as Record<string, unknown>).sessionID
    if (typeof sid === "string" && sid.trim() !== "") return sid.trim()
  }
  return UNKNOWN_SESSION_ID
}

export type PluginConfig = {
  splits: boolean
  notifications: {
    done: boolean
    permission: boolean
    question: boolean
    error: boolean
  }
  splitClose: {
    success: SplitCloseMode
    error: SplitCloseMode
  }
  /**
   * When true, rename the cmux workspace to "<branch> · <session-title>" on
   * primary session create/idle. Drops the "OC | " prefix that cmux's omo
   * integration writes by default and surfaces the actual git branch (which
   * cmux's auto-derived sidebar line gets wrong for worktrees).
   *
   * Subagent sessions are ignored — they live in their own splits whose tab
   * titles are managed separately via renameTab.
   */
  renameWorkspace: boolean
}

export type SplitCloseMode = "close" | "keep"

const DEFAULT_CONFIG: PluginConfig = {
  splits: false,
  notifications: { done: true, permission: true, question: true, error: true },
  splitClose: { success: "keep", error: "close" },
  renameWorkspace: true,
}

function defaultConfigPath(): string {
  // Respect XDG_CONFIG_HOME, fall back to ~/.config per the XDG Base
  // Directory Specification (https://specifications.freedesktop.org/basedir-spec/).
  const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  return join(configDir, "opencode", "opencode-cmux.json")
}

/**
 * Load and validate the plugin config from disk.
 *
 * - Returns DEFAULT_CONFIG when the file is missing (ENOENT, expected case).
 * - Warns to stderr and returns DEFAULT_CONFIG on any other failure
 *   (permissions, malformed JSON, etc.) so the user is not left wondering
 *   why a setting was ignored.
 * - Invalid field types are logged and the corresponding default kept.
 *
 * Exported so the plugin factory can call it directly and tests can supply
 * a fixture path.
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
    if (config.splits === true || config.splits === false) {
      result.splits = config.splits
    } else {
      // Match the per-key warnings used for config.notifications so a user
      // who types "splits": "yes" or "splits": 1 sees why their setting was
      // ignored. The default (false) is preserved.
      console.warn(
        `[opencode-cmux] config.splits ignored: expected boolean, got ${typeof config.splits}`,
      )
    }
  }

  if (config.renameWorkspace !== undefined) {
    if (config.renameWorkspace === true || config.renameWorkspace === false) {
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
      for (const key of ["done", "permission", "question", "error"] as const) {
        const v = n[key]
        if (v === undefined) continue
        if (v === false) result.notifications[key] = false
        else if (v === true) result.notifications[key] = true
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
            `[opencode-cmux] config.splitClose.${key} ignored: expected \"close\" | \"keep\", got ${typeof v}`,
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

type ServerUrlResolver = () => Promise<string | null>

/**
 * Build the default server-url resolver that probes lsof for the listening
 * port and caches the result. Exported so the factory can wire it by
 * default and tests can replace it with a stub.
 *
 * - Positive results are cached forever (a process's port does not change).
 * - Negative results expire after SERVER_URL_NEGATIVE_TTL_MS so a server
 *   started after plugin init is eventually picked up.
 */
export function createDefaultServerUrlResolver(
  $: PluginInput["$"],
): ServerUrlResolver {
  // Discover the actual server URL for `opencode attach`.
  //
  // The TUI does not start an HTTP server unless --port is passed.
  // Neither the serverUrl plugin input nor the SDK client baseUrl are
  // reliable — both report http://localhost:4096 regardless of the
  // actual bound port (the SDK uses in-process fetch, not HTTP).
  //
  // We use lsof to find the TCP port this process is actually listening on.
  // Returns null when no HTTP server is running (splits are skipped).
  // See: https://github.com/anomalyco/opencode/issues/9099
  let cache: { value: string | null; probedAt: number } | undefined
  // In-flight probe. Concurrent callers (e.g. a burst of session.created
  // events) all await the same promise so we only spawn one lsof at a time.
  let inflight: Promise<string | null> | undefined

  async function probe(): Promise<string | null> {
    // 1. Env var (future-proof for when anomalyco/opencode#9099 lands)
    if (process.env.OPENCODE_SERVER_URL) {
      try {
        const parsed = new URL(process.env.OPENCODE_SERVER_URL)
        if (parsed.hostname === "0.0.0.0" || parsed.hostname === "[::]") {
          parsed.hostname = "localhost"
        }
        return parsed.toString().replace(/\/$/, "")
      } catch {}
    }

    // 2. Find the TCP port this process is listening on via lsof.
    //    Use -a to AND the -p and -iTCP filters (macOS lsof ORs by default).
    //    Run via the async Bun shell so a slow/hanging lsof does not block
    //    the OpenCode event loop. Race against a timeout so a wedged lsof
    //    (slow filesystem, exotic OS state) cannot stall session.created.
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => resolve(null), serverUrlProbeTimeoutMs())
    })
    const lsof = (async () => {
      try {
        const result = await $`lsof -nP -a -p ${process.pid} -iTCP -sTCP:LISTEN`
          .quiet()
          .nothrow()
        const out = result.stdout?.toString() ?? ""
        for (const line of out.split("\n")) {
          const match = line.match(LSOF_LISTEN_RE)
          if (match) return `http://localhost:${match[1]}`
        }
      } catch {}
      return null
    })()
    try {
      return await Promise.race([lsof, timeout])
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId)
    }
  }

  return async () => {
    if (cache) {
      if (cache.value !== null) return cache.value
      if (Date.now() - cache.probedAt < SERVER_URL_NEGATIVE_TTL_MS) return null
      // Negative cache expired — fall through and re-probe.
    }

    // Collapse concurrent probes into a single in-flight call. Without this,
    // a burst of session.created events would each spawn its own lsof before
    // the first one populated the cache.
    if (inflight) return inflight

    inflight = probe().then(
      (value) => {
        cache = { value, probedAt: Date.now() }
        inflight = undefined
        return value
      },
      (err) => {
        // Defensive — probe() already swallows its own errors, but make sure
        // an unexpected rejection still clears inflight and caches a miss.
        cache = { value: null, probedAt: Date.now() }
        inflight = undefined
        throw err
      },
    )
    return inflight
  }
}

export type CreateCmuxPluginDeps = {
  client: PluginInput["client"]
  $: PluginInput["$"]
  /** Override the parsed config. Defaults to loading from XDG path. */
  config?: PluginConfig
  /** Override server-url discovery. Defaults to an lsof-based probe. */
  serverUrlResolver?: ServerUrlResolver
}

/**
 * Build the cmux plugin Hooks object. Exported with Medium DI so tests can
 * inject a fake shell, fake client, in-memory config, and a stub resolver
 * without touching the filesystem or spawning lsof.
 *
 * The default `plugin` export wires real dependencies (filesystem config +
 * lsof resolver) — production behavior is unchanged.
 */
export function createCmuxPlugin(deps: CreateCmuxPluginDeps): Hooks {
  const { client, $ } = deps
  const cfg = deps.config ?? loadConfig()
  const splitsEnabled = cfg.splits
  const notifyOn = cfg.notifications
  const resolveServerUrl =
    deps.serverUrlResolver ?? createDefaultServerUrlResolver($)

  // requestID -> sessionID owning the request. Tracking the owner lets
  // session.error scope its cleanup so a subagent error does not nuke the
  // parent session's outstanding permission/question state.
  const pendingPermissions = new Map<string, string>()
  const pendingQuestions = new Map<string, string>()

  // sessionID -> cwd reported by opencode on session.created. Used by the
  // renameWorkspace path to look up the git branch for the session's actual
  // working directory (which for subagents is a worktree, not the parent
  // repo cmux's sidebar reads from).
  const sessionDirectories = new Map<string, string>()

  const originalSurfaceId = process.env.CMUX_SURFACE_ID

  // activeSplits values are either a real surface id (e.g. "surface:5") or the
  // sentinel PENDING_SPLIT, which marks a session whose split is queued but
  // not yet created. The sentinel lets `session.deleted` cancel a queued split
  // before it allocates a surface, which would otherwise orphan a terminal
  // (the session id never reappears so cleanup would never run).
  const PENDING_SPLIT = "__pending__"
  const activeSplits = new Map<string, string>()

  // Last title we wrote to the cmux workspace, used to skip no-op
  // rename-workspace shell calls. session.updated fires for many reasons
  // beyond title changes (message count, last activity, etc.), so we
  // dedupe here rather than hitting the cmux CLI for every event.
  let lastWorkspaceTitle: string | undefined

  // Rightmost surface in each of the 3 rows (top-right, bottom-right, bottom-left)
  // Used as split targets when adding new columns. Typed as a fixed 3-tuple so
  // the grid layout invariant is enforced at the type level.
  const rowFrontier: [string | undefined, string | undefined, string | undefined] =
    [undefined, undefined, undefined]
  let agentCount = 0

  // Serialize split operations so cmux's grid stays consistent under bursts of
  // `session.created` events. `then(fn, fn)` makes the queue resilient: if a
  // previous op rejected, the next op still runs (the rejection value is
  // passed as the resolved value to `fn`, which ignores its argument).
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
    // If the split was still queued (no real surface yet), just dropping the
    // entry is enough — the queued op will see the missing PENDING marker and
    // bail before calling createSplit. Avoid issuing closeSurface for the
    // sentinel since cmux does not know about it.
    if (surfaceId !== PENDING_SPLIT) {
      await sendKeyToSurface($, surfaceId, "C-c")
      await new Promise((resolve) => setTimeout(resolve, 50))
      await sendKeyToSurface($, surfaceId, "C-c")
      await new Promise((resolve) => setTimeout(resolve, 100))

      const result = await closeSurface($, surfaceId)
      if (!result.ok) {
        await log($, `close-surface failed for ${surfaceId}: ${result.error}`, {
          level: "warn",
          source: "opencode-cmux",
        })
      }
      // Clear the closed surface from the row frontier so subsequent splits
      // past the initial 3x3 grid (n >= 3) do not target a dead surface,
      // which would cause cmux new-split to fail and silently abort split
      // creation for every later subagent.
      for (let i = 0; i < rowFrontier.length; i++) {
        if (rowFrontier[i] === surfaceId) rowFrontier[i] = undefined
      }
    }
    if (activeSplits.size === 0) {
      resetGridState()
    }
  }

  function isWaitingForInput(): boolean {
    return pendingPermissions.size > 0 || pendingQuestions.size > 0
  }

  function getPermissionRequestID(source: any): string | undefined {
    if (!source) return undefined
    const rawID = source.id ?? source.requestID ?? source.permissionID
    if (typeof rawID !== "string") return undefined
    const trimmed = rawID.trim()
    return trimmed === "" ? undefined : trimmed
  }

  function getQuestionRequestID(source: any): string | undefined {
    if (!source) return undefined
    const rawID = source.id ?? source.requestID
    if (typeof rawID !== "string") return undefined
    const trimmed = rawID.trim()
    return trimmed === "" ? undefined : trimmed
  }

  async function fetchSession(
    sessionID: string,
  ): Promise<{ title: string; parentID?: string } | null> {
    try {
      const result = await client.session.get({ path: { id: sessionID } })
      if (result.data) {
        return { title: result.data.title, parentID: result.data.parentID }
      }
      return null
    } catch {
      return null
    }
  }

  /**
   * Resolve the current git branch for `dir` via `git rev-parse`. Returns
   * undefined when the directory is not a git repository, HEAD is detached
   * (rev-parse returns the literal "HEAD"), or the call fails. Used to
   * populate the workspace title with the branch the session is actually on
   * — cmux's auto-derived sidebar line is unreliable for worktrees, but
   * `git -C <worktree-dir>` consistently resolves the right ref.
   */
  async function getGitBranch(dir: string): Promise<string | undefined> {
    try {
      const result = await $`git -C ${dir} rev-parse --abbrev-ref HEAD`
        .quiet()
        .nothrow()
      if (result.exitCode !== 0) return undefined
      const branch = result.text().trim()
      if (!branch || branch === "HEAD") return undefined
      return branch
    } catch {
      return undefined
    }
  }

  /**
   * Update the cmux workspace title for a primary session, when enabled.
   * Format: "<branch> · <title>" — branch first so the truncated visible
   * region surfaces the discriminator. Falls back to just the title when
   * the branch is unavailable (non-git dir, detached HEAD, etc.).
   *
   * No-op for subagent sessions; they have their own split tabs.
   */
  async function maybeRenameWorkspace(sessionID: string): Promise<void> {
    if (!cfg.renameWorkspace) return
    const session = await fetchSession(sessionID)
    if (!session || session.parentID) return
    const dir = sessionDirectories.get(sessionID)
    const branch = dir ? await getGitBranch(dir) : undefined
    const title = branch ? `${branch} · ${session.title}` : session.title
    if (title === lastWorkspaceTitle) return
    lastWorkspaceTitle = title
    await renameWorkspace($, title)
  }

  /**
   * Transition the sidebar back to the "working" state. cmux surfaces the
   * most recent notification as a secondary line under the status pill
   * regardless of read state, so without dismissing it a stale "Done: …"
   * notification keeps contradicting the pill on the next turn. Dismiss
   * already-read notifications, then set the pill. Called from every code
   * path that flips the pill back to working: session.status:busy,
   * permission.replied, question.replied|rejected.
   */
  async function resumeWorking(): Promise<void> {
    await dismissReadNotifications($)
    await setStatus($, "opencode", "working", {
      icon: "terminal",
      color: "#f59e0b",
    })
  }

  return {
    async event({ event }) {
      const e = event as RoutedEvent

      // Shutdown cleanup: remove the cmux sidebar status pill so a lingering
      // "working" / "waiting" / "question" entry does not survive past the
      // opencode process. The plugin owns the "opencode" key (it is the only
      // writer), so a blind clear is safe. We listen for both the v1
      // server.instance.disposed and the v2 global.disposed events; whichever
      // fires first wins and the second is a harmless no-op against an
      // already-cleared key. Pending request maps are also dropped so a
      // restart in the same surface starts clean.
      if (e.type === "server.instance.disposed" || e.type === "global.disposed") {
        pendingPermissions.clear()
        pendingQuestions.clear()
        sessionDirectories.clear()
        await clearStatus($, "opencode")
        return
      }

      if (e.type === "session.created") {
        const info = e.properties.info
        // Capture directory for branch resolution. Subagents commonly run
        // in a different worktree than the primary; storing per session lets
        // us look up the right path later regardless of which session fires
        // the next event. The field is optional in the SDK type, so guard.
        const dir = (info as { directory?: unknown } | undefined)?.directory
        if (info?.id && typeof dir === "string" && dir.trim() !== "") {
          sessionDirectories.set(info.id, dir.trim())
        }
        if (info && !info.parentID) {
          // Awaited so tests can observe the rename and so a fast follow-up
          // event sees the title already updated. renameWorkspace is opt-in
          // and short — three shell calls at most — and the splits branch
          // below only runs for subagents (info.parentID set), so awaiting
          // here cannot stall subagent split creation.
          await maybeRenameWorkspace(info.id)
        }
        if (splitsEnabled && info?.parentID) {
          // Reserve the slot BEFORE the first await. resolveServerUrl() may
          // take dozens of milliseconds (lsof), during which session.deleted
          // can fire — without a synchronous reservation, removeAndClose
          // would find nothing to cancel and the eventual createSplit would
          // orphan a terminal.
          if (activeSplits.has(info.id)) return
          activeSplits.set(info.id, PENDING_SPLIT)

          const url = await resolveServerUrl()

          // Cancelled during URL resolution (session.deleted fired and
          // cleared our entry), or no URL — drop the reservation and bail.
          if (!url || activeSplits.get(info.id) !== PENDING_SPLIT) {
            if (activeSplits.get(info.id) === PENDING_SPLIT) {
              activeSplits.delete(info.id)
              if (activeSplits.size === 0) resetGridState()
            }
            return
          }

          await enqueueSplitOp(async () => {
            // Cancelled while queued — caller already cleared the entry.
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

            const surfaceId = await createSplit($, direction, fromSurface)
            if (!surfaceId) {
              // Drop the reservation so we don't leak a PENDING entry.
              if (activeSplits.get(info.id) === PENDING_SPLIT) {
                activeSplits.delete(info.id)
                if (activeSplits.size === 0) resetGridState()
              }
              return
            }

            // Re-check: cancellation could have raced the createSplit call.
            if (activeSplits.get(info.id) !== PENDING_SPLIT) {
              // We created a surface for a session that is already gone.
              // Close it to avoid an orphaned terminal.
              closeSurface($, surfaceId).catch(() => {})
              return
            }

            if (n < 3) {
              rowFrontier[n] = surfaceId
            } else {
              const rowIdx = (n - 3) % 3
              rowFrontier[rowIdx] = surfaceId
            }

            activeSplits.set(info.id, surfaceId)
            agentCount++

            const attachCmd = `opencode attach ${url} --session ${info.id}`
            await sendToSurface($, surfaceId, attachCmd)
            await sendKeyToSurface($, surfaceId, "enter")

            if (originalSurfaceId) {
              await focusSurface($, originalSurfaceId)
            }
          })
        }
        return
      }

      if (e.type === "session.deleted") {
        const info = e.properties.info
        if (info?.id) {
          sessionDirectories.delete(info.id)
          await removeAndClose(info.id)
        }
        return
      }

      // opencode refines the session title shortly after creation (derived
      // from the first user message), but only fires session.updated to
      // surface it — there is no dedicated title-changed event. We rename
      // here so the cmux workspace title catches up while the session is
      // still mid-turn; without this, the workspace stays on opencode's
      // placeholder "New session - <timestamp>" until the session idles
      // and our session.status:idle path re-renames. maybeRenameWorkspace
      // dedupes against the last title written, so repeat session.updated
      // events without a title change are no-ops.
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
          if (!isWaitingForInput()) {
            await resumeWorking()
          }
          return
        }

        if (status.type === "idle") {
          if (isWaitingForInput()) {
            return
          }

          const session = await fetchSession(sessionID)
          const title = session?.title ?? sessionID

          if (!session?.parentID) {
            if (notifyOn.done) await notify($, { title: `Done: ${title}` })
            await clearStatus($, "opencode")
            // Re-rename in case the session title changed between create and
            // idle (opencode refines titles as it learns more). No-op when
            // renameWorkspace is disabled.
            await maybeRenameWorkspace(sessionID)
          } else {
            if (cfg.splitClose.success === "close") {
              await removeAndClose(sessionID)
            } else {
              const surfaceId = activeSplits.get(sessionID)
              if (surfaceId && surfaceId !== PENDING_SPLIT) {
                await renameTab($, surfaceId, `✓ ${title}`)
              }
            }
          }
          return
        }
      }

      if (e.type === "session.error") {
        const sessionID = e.properties.sessionID

        if (sessionID) {
          // Scoped cleanup: only drop pending entries that belong to the
          // erroring session, plus anything we couldn't scope (UNKNOWN_*)
          // which preserves the prior global-clear behavior for those edge
          // payloads. This stops a subagent error from flipping the parent
          // session's pending status away.
          for (const [id, owner] of pendingPermissions) {
            if (owner === sessionID || owner === UNKNOWN_SESSION_ID) {
              pendingPermissions.delete(id)
            }
          }
          for (const [id, owner] of pendingQuestions) {
            if (owner === sessionID || owner === UNKNOWN_SESSION_ID) {
              pendingQuestions.delete(id)
            }
          }
        } else {
          // No sessionID on the error event — fall back to the historical
          // global clear, since we cannot tell which session is erroring.
          pendingPermissions.clear()
          pendingQuestions.clear()
        }

        const title = sessionID
          ? (await fetchSession(sessionID))?.title ?? sessionID
          : "unknown session"

        if (notifyOn.error) await notify($, { title: `Error: ${title}` })
        // Only clear the visible status if no other session is still waiting
        // on input. Otherwise we'd hide a parent's "waiting" indicator when
        // a subagent errors, leaving the user confused about what the UI
        // means. The scoped pending-cleanup above guarantees entries that
        // belong to this session are already gone.
        if (!isWaitingForInput()) {
          await clearStatus($, "opencode")
        }

        if (sessionID) {
          if (cfg.splitClose.error === "close") {
            await removeAndClose(sessionID)
          } else {
            const surfaceId = activeSplits.get(sessionID)
            if (surfaceId && surfaceId !== PENDING_SPLIT) {
              await renameTab($, surfaceId, `✗ ${title}`)
            }
          }
        }
        return
      }

      if (e.type === "permission.asked" || e.type === "permission.updated") {
        const id = getPermissionRequestID(e.properties)
        if (id && !pendingPermissions.has(id)) {
          pendingPermissions.set(id, getSessionID(e.properties))
          const subtitle = permissionSubtitle(e.properties)
          await setStatus($, "opencode", "waiting", {
            icon: "lock",
            color: "#ef4444",
          })
          if (notifyOn.permission)
            await notify($, { title: "Needs your permission", subtitle })
        }
        return
      }

      if (e.type === "permission.replied") {
        const id = getPermissionRequestID(e.properties)
        if (id) {
          pendingPermissions.delete(id)
        }

        if (!isWaitingForInput()) {
          await resumeWorking()
        }
        return
      }

      if (e.type === "question.asked") {
        const id = getQuestionRequestID(e.properties)
        if (id) {
          pendingQuestions.set(id, getSessionID(e.properties))
        }

        const header = e.properties.questions?.[0]?.header ?? "Question"
        await setStatus($, "opencode", "question", {
          icon: "help-circle",
          color: "#a855f7",
        })
        if (notifyOn.question)
          await notify($, { title: "Has a question", subtitle: header })
        return
      }

      if (e.type === "question.replied" || e.type === "question.rejected") {
        const id = getQuestionRequestID(e.properties)
        if (id) {
          pendingQuestions.delete(id)
        }

        if (!isWaitingForInput()) {
          await resumeWorking()
        }
        return
      }
    },

    async "permission.ask"(input) {
      const id = getPermissionRequestID(input as any)

      // Dedupe against an already-pending request. The "permission.updated"
      // event path and this hook can both fire for the same Permission;
      // without this guard, whichever ran second emitted a duplicate
      // notification and status update. The event path has the mirror guard
      // at the top of its branch. When no id is available (malformed
      // payload) we fall through so the user still gets a notification —
      // better noisy than silently dropped.
      if (id && pendingPermissions.has(id)) return

      if (id) {
        // SDK Permission type guarantees sessionID, but getSessionID falls
        // back to UNKNOWN_SESSION_ID for malformed runtime payloads.
        pendingPermissions.set(id, getSessionID(input))
      }

      const subtitle = permissionSubtitle(input)
      await setStatus($, "opencode", "waiting", {
        icon: "lock",
        color: "#ef4444",
      })
      if (notifyOn.permission)
        await notify($, { title: "Needs your permission", subtitle })
    },
  }
}

/**
 * The opencode plugin entry point. Wires real production dependencies
 * (filesystem config + lsof-based server-url discovery) and delegates to
 * createCmuxPlugin for the hook implementation.
 */
const plugin: Plugin = async ({ client, $ }) => createCmuxPlugin({ client, $ })

// The shape opencode expects at the default export. @opencode-ai/plugin
// does not export a public type for this (the loader inspects the module
// structurally), so declare it locally and apply with `satisfies` to keep
// the literal's inferred type intact while still catching shape drift.
type PluginModule = { id: string; server: Plugin }

export default {
  id: "opencode-cmux",
  server: plugin,
} satisfies PluginModule
