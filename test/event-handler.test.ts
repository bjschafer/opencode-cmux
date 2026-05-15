// IMPORTANT: cmux.ts caches isInCmux() on first call. Set the env before
// any import that pulls in cmux.ts so wrapper calls execute (and we can
// observe them on the fake shell). Also pin a known TMUX_PANE so the pane
// label is deterministic in tests.
process.env.CMUX_WORKSPACE_ID = "test-workspace"
delete process.env.TMUX_PANE
delete process.env.CMUX_BUNDLED_CLI_PATH
delete process.env.CMUX_SOCKET_PATH

import { test, expect, afterEach } from "bun:test"
import type { Hooks } from "@opencode-ai/plugin"

// Reset env vars that individual tests mutate so a failing assertion can't
// leak state into subsequent tests in this file (Bun runs tests serially
// within a file but stops cleanup at the first throw if it lives in the
// test body). CMUX_SURFACE_ID is captured by createCmuxPlugin at build time
// so each new build() reads a clean value.
afterEach(() => {
  delete process.env.CMUX_SURFACE_ID
})

const indexMod = await import("../src/index")
const { createCmuxPlugin } = indexMod
type PluginConfig = ReturnType<typeof indexMod.loadConfig>

// ---------------------------------------------------------------------------
// makeFakeShell (mirror of test/cmux.test.ts so each test file is standalone)
// ---------------------------------------------------------------------------

type Recorded = { command: string }
type ResponseScript = { stdout?: string; stderr?: string; exitCode?: number }

function makeFakeShell(scripts: Array<ResponseScript> = []) {
  const recorded: Recorded[] = []
  let scriptIdx = 0

  function flatten(expr: unknown): string {
    if (typeof expr === "string") return expr
    if (typeof expr === "number" || typeof expr === "boolean") return String(expr)
    if (Array.isArray(expr)) return expr.map(flatten).join(" ")
    if (expr && typeof expr === "object") {
      const raw = (expr as { raw?: unknown }).raw
      if (typeof raw === "string") return raw
      const toS = (expr as { toString?: () => string }).toString
      if (typeof toS === "function") return toS.call(expr)
    }
    return String(expr)
  }

  function buildCommand(strings: TemplateStringsArray, exprs: unknown[]): string {
    let out = strings[0] ?? ""
    for (let i = 0; i < exprs.length; i++) {
      out += flatten(exprs[i]) + (strings[i + 1] ?? "")
    }
    return out.replace(/\s+/g, " ").trim()
  }

  function makePromise(): any {
    const script = scripts[scriptIdx++] ?? {}
    const stdoutStr = script.stdout ?? ""
    const stderrStr = script.stderr ?? ""
    const exitCode = script.exitCode ?? 0
    const output = {
      stdout: Buffer.from(stdoutStr),
      stderr: Buffer.from(stderrStr),
      exitCode,
      text: () => stdoutStr,
      json: () => JSON.parse(stdoutStr),
      arrayBuffer: () => Buffer.from(stdoutStr).buffer,
      bytes: () => new Uint8Array(Buffer.from(stdoutStr)),
      blob: () => new Blob([stdoutStr]),
    }
    const p: any = Promise.resolve(output)
    p.quiet = () => p
    p.nothrow = () => p
    p.text = async () => stdoutStr
    p.json = async () => JSON.parse(stdoutStr)
    p.cwd = () => p
    p.env = () => p
    p.throws = () => p
    return p
  }

  const shell: any = (strings: TemplateStringsArray, ...exprs: unknown[]) => {
    recorded.push({ command: buildCommand(strings, exprs) })
    return makePromise()
  }
  shell.braces = (p: string) => [p]
  shell.escape = (s: string) => s
  shell.env = () => shell
  shell.cwd = () => shell
  shell.nothrow = () => shell
  shell.throws = () => shell

  return { shell, recorded }
}

// ---------------------------------------------------------------------------
// makeFakeClient — a minimal client.session.get that returns canned sessions
// ---------------------------------------------------------------------------

function makeFakeClient(
  sessions: Record<string, { title: string; parentID?: string }>,
) {
  return {
    session: {
      get: async ({ path }: { path: { id: string } }) => {
        const s = sessions[path.id]
        if (!s) return { data: null }
        return { data: { id: path.id, title: s.title, parentID: s.parentID } }
      },
    },
  } as any
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG: PluginConfig = {
  splits: false,
  notifications: { done: true, permission: true, question: true, error: true },
  splitClose: { success: "keep", error: "close" },
  renameWorkspace: false,
}

function build(opts: {
  config?: {
    splits?: PluginConfig["splits"]
    notifications?: Partial<PluginConfig["notifications"]>
    splitClose?: Partial<PluginConfig["splitClose"]>
    renameWorkspace?: PluginConfig["renameWorkspace"]
  }
  sessions?: Record<string, { title: string; parentID?: string }>
  resolverReturns?: string | null
  /** When set, takes precedence over resolverReturns. Useful for delays. */
  serverUrlResolver?: () => Promise<string | null>
  shellScripts?: Array<ResponseScript>
}) {
  const { shell, recorded } = makeFakeShell(opts.shellScripts ?? [])
  const config: PluginConfig = {
    splits: opts.config?.splits ?? DEFAULT_CONFIG.splits,
    notifications: {
      ...DEFAULT_CONFIG.notifications,
      ...(opts.config?.notifications ?? {}),
    },
    splitClose: {
      ...DEFAULT_CONFIG.splitClose,
      ...(opts.config?.splitClose ?? {}),
    },
    renameWorkspace: opts.config?.renameWorkspace ?? DEFAULT_CONFIG.renameWorkspace,
  }
  const client = makeFakeClient(opts.sessions ?? {})
  const hooks = createCmuxPlugin({
    client,
    $: shell,
    config,
    serverUrlResolver:
      opts.serverUrlResolver ?? (async () => opts.resolverReturns ?? null),
  })
  return { hooks: hooks as Required<Hooks>, shell, recorded, client }
}

function findCmd(recorded: Recorded[], needle: string): Recorded | undefined {
  return recorded.find((r) => r.command.includes(needle))
}

function countCmd(recorded: Recorded[], needle: string): number {
  return recorded.filter((r) => r.command.includes(needle)).length
}

// ===========================================================================
// session.status
// ===========================================================================

test("session.status busy sets the 'working' status", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    } as any,
  })
  expect(findCmd(recorded, "set-status opencode working")).toBeDefined()
})

test("session.status busy is suppressed while a permission is pending", async () => {
  const { hooks, recorded } = build({})
  // First seed a pending permission.
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p1", sessionID: "s1", title: "Edit foo.ts" } as any,
    } as any,
  })
  const before = recorded.length
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    } as any,
  })
  // No new set-status working entries (the pending state holds "waiting").
  expect(countCmd(recorded.slice(before), "set-status opencode working")).toBe(0)
})

test("session.status idle on a primary session notifies and clears the pill", async () => {
  const { hooks, recorded } = build({
    sessions: { s1: { title: "My Primary" } },
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "idle" } },
    } as any,
  })
  expect(findCmd(recorded, "notification.create")?.command).toContain("Done: My Primary")
  expect(findCmd(recorded, "clear-status opencode")).toBeDefined()
  // No sidebar log line — the status pill clearing is the sole in-cmux signal.
  expect(findCmd(recorded, "cmux log")).toBeUndefined()
})

test("session.status idle on a subagent emits no notification and no log", async () => {
  const { hooks, recorded } = build({
    sessions: { s2: { title: "Subagent", parentID: "s1" } },
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s2", status: { type: "idle" } },
    } as any,
  })
  expect(findCmd(recorded, "notification.create")).toBeUndefined()
  expect(findCmd(recorded, "cmux log")).toBeUndefined()
})

test("subagent idle closes when splitClose.success is set to close", async () => {
  delete process.env.CMUX_SURFACE_ID
  const { hooks, recorded } = build({
    config: { splits: true, splitClose: { success: "close" } },
    resolverReturns: "http://localhost:4096",
    sessions: { sub: { title: "Subagent", parentID: "parent" } },
    shellScripts: [{ stdout: "OK surface:2 workspace:1" }],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "sub", status: { type: "idle" } },
    } as any,
  })
  expect(findCmd(recorded, "close-surface --surface surface:2")).toBeDefined()
})

test("subagent idle keeps split and renames tab when splitClose.success is keep", async () => {
  delete process.env.CMUX_SURFACE_ID
  const { hooks, recorded } = build({
    config: { splits: true, splitClose: { success: "keep" } },
    resolverReturns: "http://localhost:4096",
    sessions: { sub: { title: "Subagent", parentID: "parent" } },
    shellScripts: [{ stdout: "OK surface:3 workspace:1" }],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "sub", status: { type: "idle" } },
    } as any,
  })
  expect(findCmd(recorded, "rename-tab --surface surface:3 ✓ Subagent")).toBeDefined()
  expect(findCmd(recorded, "close-surface --surface surface:3")).toBeUndefined()
})

test("tracked subagent idle closes when session lookup returns null", async () => {
  delete process.env.CMUX_SURFACE_ID
  const { hooks, recorded } = build({
    config: { splits: true, splitClose: { success: "close" } },
    resolverReturns: "http://localhost:4096",
    shellScripts: [{ stdout: "OK surface:4 workspace:1" }],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "sub", status: { type: "idle" } },
    } as any,
  })
  expect(findCmd(recorded, "close-surface --surface surface:4")).toBeDefined()
  expect(findCmd(recorded, "notification.create")).toBeUndefined()
  expect(findCmd(recorded, "clear-status opencode")).toBeUndefined()
})

test("tracked subagent idle closes while parent permission is pending", async () => {
  delete process.env.CMUX_SURFACE_ID
  const { hooks, recorded } = build({
    config: { splits: true, splitClose: { success: "close" } },
    resolverReturns: "http://localhost:4096",
    shellScripts: [{ stdout: "OK surface:6 workspace:1" }],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p-parent", sessionID: "parent", title: "Parent perm" } as any,
    } as any,
  })

  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "sub", status: { type: "idle" } },
    } as any,
  })
  expect(findCmd(recorded, "close-surface --surface surface:6")).toBeDefined()

  const before = recorded.length
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "parent", status: { type: "busy" } },
    } as any,
  })
  expect(countCmd(recorded.slice(before), "set-status opencode working")).toBe(0)
})

test("tracked subagent idle keep mode renames with id when session lookup returns null", async () => {
  delete process.env.CMUX_SURFACE_ID
  const { hooks, recorded } = build({
    config: { splits: true, splitClose: { success: "keep" } },
    resolverReturns: "http://localhost:4096",
    shellScripts: [{ stdout: "OK surface:5 workspace:1" }],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "sub", status: { type: "idle" } },
    } as any,
  })
  expect(findCmd(recorded, "rename-tab --surface surface:5 ✓ sub")).toBeDefined()
  expect(findCmd(recorded, "notification.create")).toBeUndefined()
  expect(findCmd(recorded, "clear-status opencode")).toBeUndefined()
})

test("notifications.done=false suppresses the desktop notification", async () => {
  const { hooks, recorded } = build({
    config: { notifications: { ...DEFAULT_CONFIG.notifications, done: false } },
    sessions: { s1: { title: "Quiet" } },
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "idle" } },
    } as any,
  })
  expect(findCmd(recorded, "notification.create")).toBeUndefined()
  // The status pill still clears on idle.
  expect(findCmd(recorded, "clear-status opencode")).toBeDefined()
})

// ===========================================================================
// permission.updated / permission.replied
// ===========================================================================

test("permission.updated tracks the pending request and notifies", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: {
        id: "p1",
        sessionID: "s1",
        title: "Edit foo.ts",
      } as any,
    } as any,
  })
  expect(findCmd(recorded, "set-status opencode waiting")).toBeDefined()
  expect(findCmd(recorded, "notification.create")?.command).toContain("Needs your permission")
  expect(findCmd(recorded, "notification.create")?.command).toContain("Edit foo.ts")
})

test("duplicate permission.updated does not re-notify", async () => {
  const { hooks, recorded } = build({})
  const evt = {
    event: {
      type: "permission.updated",
      properties: { id: "p1", sessionID: "s1", title: "Edit foo.ts" } as any,
    } as any,
  }
  await hooks.event!(evt)
  await hooks.event!(evt)
  expect(countCmd(recorded, "notification.create")).toBe(1)
})

test("permission.replied clears the pending entry and resumes 'working'", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p1", sessionID: "s1", title: "Edit foo.ts" } as any,
    } as any,
  })
  const before = recorded.length
  await hooks.event!({
    event: {
      type: "permission.replied",
      properties: { id: "p1", sessionID: "s1" } as any,
    } as any,
  })
  expect(
    recorded.slice(before).some((r) => r.command.includes("set-status opencode working")),
  ).toBe(true)
})

// ===========================================================================
// permission.ask hook + event dedupe
// ===========================================================================

test("permission.ask hook + permission.updated event together produce one notification", async () => {
  const { hooks, recorded } = build({})
  await hooks["permission.ask"]!({
    id: "p1",
    sessionID: "s1",
    title: "Edit foo.ts",
  } as any, { status: "ask" } as any)
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p1", sessionID: "s1", title: "Edit foo.ts" } as any,
    } as any,
  })
  expect(countCmd(recorded, "notification.create")).toBe(1)
})

test("event-first then hook also produces a single notification", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p1", sessionID: "s1", title: "Edit foo.ts" } as any,
    } as any,
  })
  await hooks["permission.ask"]!({
    id: "p1",
    sessionID: "s1",
    title: "Edit foo.ts",
  } as any, { status: "ask" } as any)
  expect(countCmd(recorded, "notification.create")).toBe(1)
})

// ===========================================================================
// question.* (speculative events)
// ===========================================================================

test("question.asked tracks pending and notifies with the header", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "question.asked",
      properties: {
        id: "q1",
        sessionID: "s1",
        questions: [{ header: "Pick a model" }],
      } as any,
    } as any,
  })
  expect(findCmd(recorded, "set-status opencode question")).toBeDefined()
  expect(findCmd(recorded, "notification.create")?.command).toContain("Pick a model")
})

test("question.rejected clears the pending entry", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "question.asked",
      properties: { id: "q1", sessionID: "s1", questions: [] } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "question.rejected",
      properties: { id: "q1", sessionID: "s1" } as any,
    } as any,
  })
  // Now an idle event on the same session should notify done.
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "idle" } },
    } as any,
  })
  // We don't have a session fixture, so title falls back to sessionID.
  expect(findCmd(recorded, "Done: s1")).toBeDefined()
})

// ===========================================================================
// session.error scoping (Commit 6 regression lock)
// ===========================================================================

test("session.error with a sessionID only clears that session's pending state", async () => {
  const { hooks, recorded } = build({})
  // Parent has a pending permission, subagent has a pending question.
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p-parent", sessionID: "parent", title: "Parent perm" } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "question.asked",
      properties: { id: "q-sub", sessionID: "sub", questions: [] } as any,
    } as any,
  })
  const beforeError = recorded.length
  // Subagent errors.
  await hooks.event!({
    event: {
      type: "session.error",
      properties: { sessionID: "sub" } as any,
    } as any,
  })
  // The parent still has a pending permission, so the visible status must
  // not be cleared — otherwise the user loses the "waiting" indicator.
  expect(countCmd(recorded.slice(beforeError), "clear-status opencode")).toBe(0)

  const before = recorded.length
  // Parent should still be in 'waiting' state — a new busy event must NOT
  // flip the status to 'working'.
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "parent", status: { type: "busy" } },
    } as any,
  })
  expect(
    countCmd(recorded.slice(before), "set-status opencode working"),
  ).toBe(0)
})

test("session.error closes split when splitClose.error is set to close", async () => {
  delete process.env.CMUX_SURFACE_ID
  const { hooks, recorded } = build({
    config: { splits: true, splitClose: { error: "close" } },
    resolverReturns: "http://localhost:4096",
    sessions: { sub: { title: "Subagent", parentID: "parent" } },
    shellScripts: [{ stdout: "OK surface:4 workspace:1" }],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.error",
      properties: { sessionID: "sub" } as any,
    } as any,
  })
  expect(findCmd(recorded, "close-surface --surface surface:4")).toBeDefined()
})

test("session.error keeps split and renames tab when splitClose.error is keep", async () => {
  delete process.env.CMUX_SURFACE_ID
  const { hooks, recorded } = build({
    config: { splits: true, splitClose: { error: "keep" } },
    resolverReturns: "http://localhost:4096",
    sessions: { sub: { title: "Subagent", parentID: "parent" } },
    shellScripts: [{ stdout: "OK surface:5 workspace:1" }],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.error",
      properties: { sessionID: "sub" } as any,
    } as any,
  })
  expect(findCmd(recorded, "rename-tab --surface surface:5 ✗ Subagent")).toBeDefined()
  expect(findCmd(recorded, "close-surface --surface surface:5")).toBeUndefined()
})

test("session.error without a sessionID clears everything (historical behavior)", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p1", sessionID: "s1", title: "x" } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.error",
      properties: {} as any,
    } as any,
  })
  const before = recorded.length
  // Pending was cleared globally, so a busy event now flips to working.
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    } as any,
  })
  expect(
    countCmd(recorded.slice(before), "set-status opencode working"),
  ).toBe(1)
})

// ===========================================================================
// Stale-pending recovery (the "stuck working pill" regression)
//
// Both gates below guard the same symptom: an entry leaks into
// pendingPermissions / pendingQuestions, isWaitingForInput() returns true
// forever, and every subsequent session.status:idle short-circuits without
// calling clearStatus. The pill never clears — including across /new, which
// reuses the same opencode runtime and therefore preserves the plugin's
// in-memory state.
// ===========================================================================

test("session.deleted drops pending entries owned by the deleted session", async () => {
  const { hooks, recorded } = build({
    sessions: { s2: { title: "Another" } },
  })
  // Subagent (or any session) had a pending permission when it was killed
  // without ever emitting permission.replied — exactly the leak path that
  // jammed the working pill across /new before the fix.
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p-orphan", sessionID: "sub", title: "Edit x" } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.deleted",
      properties: { info: { id: "sub" } } as any,
    } as any,
  })

  // A fresh primary session going idle must now clear the pill — proves
  // the leaked entry was dropped, otherwise isWaitingForInput stays true
  // and the early-return at the top of the idle branch suppresses
  // clearStatus.
  const before = recorded.length
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s2", status: { type: "idle" } },
    } as any,
  })
  expect(countCmd(recorded.slice(before), "clear-status opencode")).toBe(1)
})

test("session.deleted leaves other sessions' pending entries intact", async () => {
  const { hooks, recorded } = build({})
  // Two sessions with outstanding permissions; deleting one must not nuke
  // the other (the parent still needs its "waiting" indicator).
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p-parent", sessionID: "parent", title: "x" } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p-sub", sessionID: "sub", title: "y" } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.deleted",
      properties: { info: { id: "sub" } } as any,
    } as any,
  })
  // Parent's pending permission survives → busy still suppressed.
  const before = recorded.length
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "parent", status: { type: "busy" } },
    } as any,
  })
  expect(countCmd(recorded.slice(before), "set-status opencode working")).toBe(0)
})

test("session.status idle drops stale pending entries for the now-idle session", async () => {
  const { hooks, recorded } = build({
    sessions: { s1: { title: "Primary" } },
  })
  // Simulate a dropped permission.replied: the entry is in the map, but
  // the session itself transitions to idle. The session cannot be idle
  // while still actually waiting on its own input, so the entry is stale.
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p-stale", sessionID: "s1", title: "Edit x" } as any,
    } as any,
  })
  const before = recorded.length
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "idle" } },
    } as any,
  })
  // Idle clears the pill — proving the stale entry was dropped before
  // the isWaitingForInput() guard.
  expect(countCmd(recorded.slice(before), "clear-status opencode")).toBe(1)
})

test("session.status idle does not drop another session's pending entries", async () => {
  const { hooks, recorded } = build({
    sessions: { sub: { title: "Subagent", parentID: "parent" } },
  })
  // Parent is waiting on its own permission; a subagent goes idle. The
  // parent's entry must survive so the "waiting" pill is preserved.
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p-parent", sessionID: "parent", title: "x" } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "sub", status: { type: "idle" } },
    } as any,
  })
  // Parent's pending permission survives → busy still suppressed.
  const before = recorded.length
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "parent", status: { type: "busy" } },
    } as any,
  })
  expect(countCmd(recorded.slice(before), "set-status opencode working")).toBe(0)
})

// ===========================================================================
// Shutdown cleanup (server.instance.disposed / global.disposed)
// ===========================================================================

test("server.instance.disposed clears the sidebar status", async () => {
  const { hooks, recorded } = build({})
  // Seed a 'waiting' status via a pending permission so the dispose has
  // something to clean up.
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p1", sessionID: "s1", title: "Edit foo.ts" } as any,
    } as any,
  })
  const before = recorded.length
  await hooks.event!({
    event: {
      type: "server.instance.disposed",
      properties: { directory: "/tmp/x" } as any,
    } as any,
  })
  expect(
    countCmd(recorded.slice(before), "clear-status opencode"),
  ).toBe(1)
})

test("server.instance.disposed drops pending requests so the next session starts clean", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p1", sessionID: "s1", title: "Edit foo.ts" } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "server.instance.disposed",
      properties: { directory: "/tmp/x" } as any,
    } as any,
  })
  const before = recorded.length
  // After dispose a fresh busy event must flip back to 'working' — proving
  // the pending map was cleared (otherwise isWaitingForInput would suppress).
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s2", status: { type: "busy" } },
    } as any,
  })
  expect(
    countCmd(recorded.slice(before), "set-status opencode working"),
  ).toBe(1)
})

test("global.disposed (v2 SDK) also clears the sidebar status", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p1", sessionID: "s1", title: "Edit foo.ts" } as any,
    } as any,
  })
  const before = recorded.length
  await hooks.event!({
    event: {
      type: "global.disposed",
      properties: {} as any,
    } as any,
  })
  expect(
    countCmd(recorded.slice(before), "clear-status opencode"),
  ).toBe(1)
})

// ===========================================================================
// Splits: gated by config + resolver
// ===========================================================================

test("splits do nothing when config.splits is false", async () => {
  const { hooks, recorded } = build({
    config: { splits: false },
    resolverReturns: "http://localhost:1234",
    shellScripts: [{ stdout: "OK surface:5 workspace:1" }],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  expect(findCmd(recorded, "new-split")).toBeUndefined()
})

test("splits do nothing when serverUrlResolver returns null", async () => {
  const { hooks, recorded } = build({
    config: { splits: true, splitClose: { success: "close" } },
    resolverReturns: null,
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  expect(findCmd(recorded, "new-split")).toBeUndefined()
})

test("first split (n=0) goes right from the original surface", async () => {
  process.env.CMUX_SURFACE_ID = "surface:0"
  const { hooks, recorded } = build({
    config: { splits: true, splitClose: { success: "close" } },
    resolverReturns: "http://localhost:4096",
    shellScripts: [{ stdout: "OK surface:1 workspace:1" }],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub-a", parentID: "parent" } } as any,
    } as any,
  })
  const cmd = findCmd(recorded, "new-split")
  expect(cmd?.command).toContain("new-split right")
  expect(cmd?.command).toContain("--surface surface:0")
  // attach command was sent to the new surface
  expect(findCmd(recorded, "opencode attach http://localhost:4096 --session sub-a")).toBeDefined()
})

test("session.deleted while split is PENDING cancels and does not orphan", async () => {
  process.env.CMUX_SURFACE_ID = "surface:0"
  // Scripted output is consumed only if new-split actually runs.
  const { hooks, recorded } = build({
    config: { splits: true, splitClose: { success: "close" } },
    resolverReturns: "http://localhost:4096",
    shellScripts: [{ stdout: "OK surface:99 workspace:1" }],
  })
  // Kick off the create, but immediately call session.deleted *synchronously*
  // before awaiting the queued op. session.created reserves PENDING
  // synchronously and only awaits the queue inside. So we issue both events
  // back-to-back without awaiting the first.
  const p = hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub-a", parentID: "parent" } } as any,
    } as any,
  })
  // session.deleted runs synchronously up to the removeAndClose call —
  // because PENDING is set synchronously by the time `event` yields, the
  // delete will land before the queued op proceeds. We schedule the delete
  // on a microtask that runs after the synchronous reserve but before the
  // queued op resumes.
  await Promise.resolve()
  await hooks.event!({
    event: {
      type: "session.deleted",
      properties: { info: { id: "sub-a" } } as any,
    } as any,
  })
  await p
  // Critical: even if new-split did run (race), the surface must be closed,
  // not orphaned. Either we see no new-split, or we see new-split followed
  // by close-surface for surface:99.
  const createdSurface = findCmd(recorded, "new-split")
  if (createdSurface) {
    expect(findCmd(recorded, "close-surface --surface surface:99")).toBeDefined()
  } else {
    // No surface was created at all — also a valid outcome.
    expect(findCmd(recorded, "opencode attach")).toBeUndefined()
  }
})

test("session.deleted during URL resolution cancels split before new-split runs", async () => {
  process.env.CMUX_SURFACE_ID = "surface:0"
  // A controllable resolver: blocks on `gate` until we choose to resolve.
  let releaseResolver!: (value: string | null) => void
  const gate = new Promise<string | null>((resolve) => {
    releaseResolver = resolve
  })
  const { hooks, recorded } = build({
    config: { splits: true },
    serverUrlResolver: () => gate,
    // No shell scripts — new-split must not run.
  })

  // 1. session.created starts; reservation lands synchronously, then it
  //    awaits the resolver.
  const created = hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub-a", parentID: "parent" } } as any,
    } as any,
  })
  // Yield once so session.created reaches its `await resolveServerUrl()`.
  await Promise.resolve()

  // 2. session.deleted fires while URL resolution is still pending. The
  //    fix guarantees the reservation is already in activeSplits, so this
  //    cancels the queued split.
  await hooks.event!({
    event: {
      type: "session.deleted",
      properties: { info: { id: "sub-a" } } as any,
    } as any,
  })

  // 3. Now release the resolver. The post-await guard must see the
  //    reservation is gone and bail.
  releaseResolver("http://localhost:4096")
  await created

  // No new-split. No attach. No orphan.
  expect(findCmd(recorded, "new-split")).toBeUndefined()
  expect(findCmd(recorded, "opencode attach")).toBeUndefined()
})

test("removeAndClose clears rowFrontier so later splits do not target a dead surface", async () => {
  process.env.CMUX_SURFACE_ID = "surface:0"
  const { hooks, recorded } = build({
    config: { splits: true, splitClose: { success: "close" } },
    resolverReturns: "http://localhost:4096",
    sessions: {
      "sub-a": { title: "A", parentID: "parent" },
      "sub-b": { title: "B", parentID: "parent" },
    },
    shellScripts: [
      // first new-split (sub-a) returns surface:1
      { stdout: "OK surface:1 workspace:1" },
      // second new-split (sub-b) — must not target surface:1 (already closed)
      { stdout: "OK surface:2 workspace:1" },
    ],
  })
  // Create sub-a → surface:1 lands in rowFrontier[0].
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub-a", parentID: "parent" } } as any,
    } as any,
  })
  // Close sub-a via subagent idle (the established subagent-finish path).
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "sub-a", status: { type: "idle" } },
    } as any,
  })
  // Create sub-b → without the fix this would target surface:1 (dead).
  // With the fix, agentCount is back to 0 (activeSplits is empty after
  // removeAndClose hit zero) so it targets the original surface again.
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub-b", parentID: "parent" } } as any,
    } as any,
  })
  const subB = recorded.find((r) =>
    r.command.includes("new-split") && r.command.includes("--surface surface:0"),
  )
  expect(subB).toBeDefined()
})

test("session.deleted sends Ctrl+C twice before closing the split", async () => {
  delete process.env.CMUX_SURFACE_ID
  const { hooks, recorded } = build({
    config: { splits: true },
    resolverReturns: "http://localhost:4096",
    shellScripts: [{ stdout: "OK surface:7 workspace:1" }],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.deleted",
      properties: { info: { id: "sub" } } as any,
    } as any,
  })
  const firstCtrlC = recorded.findIndex((r) =>
    r.command.includes("send-key --surface surface:7 C-c"),
  )
  const secondCtrlC = recorded.findIndex(
    (r, idx) => idx > firstCtrlC && r.command.includes("send-key --surface surface:7 C-c"),
  )
  const close = recorded.findIndex((r) =>
    r.command.includes("close-surface --surface surface:7"),
  )
  expect(firstCtrlC).toBeGreaterThanOrEqual(0)
  expect(secondCtrlC).toBeGreaterThan(firstCtrlC)
  expect(close).toBeGreaterThan(secondCtrlC)
})

test("session.deleted always closes even when splitClose keeps both outcomes", async () => {
  delete process.env.CMUX_SURFACE_ID
  const { hooks, recorded } = build({
    config: {
      splits: true,
      splitClose: { success: "keep", error: "keep" },
    },
    resolverReturns: "http://localhost:4096",
    shellScripts: [{ stdout: "OK surface:8 workspace:1" }],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.deleted",
      properties: { info: { id: "sub" } } as any,
    } as any,
  })
  expect(findCmd(recorded, "close-surface --surface surface:8")).toBeDefined()
})

test("failed close-surface emits a warning log with the cmux error", async () => {
  delete process.env.CMUX_SURFACE_ID
  const { hooks, recorded } = build({
    config: { splits: true, splitClose: { success: "close" } },
    resolverReturns: "http://localhost:4096",
    sessions: { sub: { title: "Subagent", parentID: "parent" } },
    // Scripts cover, in order, the calls fired by session.created
    // (new-split, send, send-key) and the cleanup half of subagent idle
    // (sendKey C-c, sendKey C-c, close-surface). The 6th script returns
    // an error so we can assert the warning log fires.
    shellScripts: [
      { stdout: "OK surface:9 workspace:1" },
      {},
      {},
      {},
      {},
      { exitCode: 1, stderr: "surface is busy" },
    ],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "sub", status: { type: "idle" } },
    } as any,
  })
  const warningLog = findCmd(recorded, "close-surface failed for surface:9")
  expect(warningLog).toBeDefined()
  expect(warningLog?.command).toContain("--level warning")
  expect(warningLog?.command).toContain("--source opencode-cmux")
})

// ===========================================================================
// dismiss read notifications on resume transitions
//
// cmux's sidebar surfaces the most recent notification under the status pill
// regardless of read state, so a stale "Done: <title>" lingers next to a
// fresh "working" pill on the next turn. resumeWorking dismisses already-read
// notifications first, which removes that line from the sidebar.
// ===========================================================================

const DISMISS = "cmux dismiss-notification --all-read"

test("session.status busy dismisses read notifications before flipping the pill", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    } as any,
  })
  const dismissIdx = recorded.findIndex((r) => r.command.includes(DISMISS))
  const workingIdx = recorded.findIndex((r) =>
    r.command.includes("set-status opencode working"),
  )
  expect(dismissIdx).toBeGreaterThanOrEqual(0)
  expect(workingIdx).toBeGreaterThan(dismissIdx)
})

test("session.status busy does not dismiss notifications when waiting for input", async () => {
  const { hooks, recorded } = build({})
  // Seed a pending permission so isWaitingForInput() is true.
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p1", sessionID: "s1", title: "Edit foo" } as any,
    } as any,
  })
  const before = recorded.length
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    } as any,
  })
  expect(countCmd(recorded.slice(before), DISMISS)).toBe(0)
})

test("permission.replied dismisses read notifications when no other requests pending", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p1", sessionID: "s1", title: "Edit foo" } as any,
    } as any,
  })
  const before = recorded.length
  await hooks.event!({
    event: {
      type: "permission.replied",
      properties: { id: "p1", sessionID: "s1" } as any,
    } as any,
  })
  const after = recorded.slice(before)
  const dismissIdx = after.findIndex((r) => r.command.includes(DISMISS))
  const workingIdx = after.findIndex((r) =>
    r.command.includes("set-status opencode working"),
  )
  expect(dismissIdx).toBeGreaterThanOrEqual(0)
  expect(workingIdx).toBeGreaterThan(dismissIdx)
})

test("permission.replied does not dismiss when another permission is still pending", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p1", sessionID: "s1", title: "First" } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "permission.updated",
      properties: { id: "p2", sessionID: "s1", title: "Second" } as any,
    } as any,
  })
  const before = recorded.length
  await hooks.event!({
    event: {
      type: "permission.replied",
      properties: { id: "p1", sessionID: "s1" } as any,
    } as any,
  })
  expect(countCmd(recorded.slice(before), DISMISS)).toBe(0)
})

test("question.replied dismisses read notifications and flips the pill back", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "question.asked",
      properties: {
        id: "q1",
        sessionID: "s1",
        questions: [{ header: "Pick one" }],
      } as any,
    } as any,
  })
  const before = recorded.length
  await hooks.event!({
    event: {
      type: "question.replied",
      properties: { id: "q1", sessionID: "s1" } as any,
    } as any,
  })
  const after = recorded.slice(before)
  expect(after.some((r) => r.command.includes(DISMISS))).toBe(true)
  expect(after.some((r) => r.command.includes("set-status opencode working"))).toBe(true)
})

test("question.rejected also dismisses read notifications", async () => {
  const { hooks, recorded } = build({})
  await hooks.event!({
    event: {
      type: "question.asked",
      properties: {
        id: "q1",
        sessionID: "s1",
        questions: [{ header: "Pick one" }],
      } as any,
    } as any,
  })
  const before = recorded.length
  await hooks.event!({
    event: {
      type: "question.rejected",
      properties: { id: "q1", sessionID: "s1" } as any,
    } as any,
  })
  expect(countCmd(recorded.slice(before), DISMISS)).toBe(1)
})

// ===========================================================================
// renameWorkspace
// ===========================================================================

test("renameWorkspace=false never calls cmux rename-workspace", async () => {
  const { hooks, recorded } = build({
    sessions: { s1: { title: "My session" } },
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "s1", directory: "/tmp/repo" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "idle" } },
    } as any,
  })
  expect(findCmd(recorded, "rename-workspace")).toBeUndefined()
})

test("renameWorkspace=true on primary session.created sets the session title", async () => {
  const { hooks, recorded } = build({
    config: { renameWorkspace: true },
    sessions: { s1: { title: "New branch for issue #46" } },
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "s1", directory: "/tmp/repo" } } as any,
    } as any,
  })
  const rename = findCmd(recorded, "rename-workspace")
  expect(rename).toBeDefined()
  expect(rename?.command).toMatch(/rename-workspace -- New branch for issue #46$/)
  expect(findCmd(recorded, "git -C")).toBeUndefined()
})

test("renameWorkspace=true does not inspect git before renaming", async () => {
  const { hooks, recorded } = build({
    config: { renameWorkspace: true },
    sessions: { s1: { title: "Plain title" } },
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "s1", directory: "/tmp/not-a-repo" } } as any,
    } as any,
  })
  const rename = findCmd(recorded, "rename-workspace")
  expect(rename).toBeDefined()
  expect(rename?.command).toMatch(/rename-workspace -- Plain title$/)
  expect(findCmd(recorded, "git -C")).toBeUndefined()
})

test("renameWorkspace=true skips subagent session.created", async () => {
  const { hooks, recorded } = build({
    config: { renameWorkspace: true, splits: false },
    sessions: { sub: { title: "Subagent", parentID: "parent" } },
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: {
        info: { id: "sub", parentID: "parent", directory: "/tmp/wt" },
      } as any,
    } as any,
  })
  expect(findCmd(recorded, "rename-workspace")).toBeUndefined()
})

test("renameWorkspace=true dedupes when the resolved title has not changed", async () => {
  const { hooks, recorded } = build({
    config: { renameWorkspace: true },
    sessions: { s1: { title: "Stable title" } },
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "s1", directory: "/tmp/repo" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "idle" } },
    } as any,
  })
  expect(countCmd(recorded, "rename-workspace")).toBe(1)
})

test("renameWorkspace=true re-renames when the session title actually changes", async () => {
  const sessions: Record<string, { title: string; parentID?: string }> = {
    s1: { title: "New session - 2026-05-15T22:00:00Z" },
  }
  const { hooks, recorded } = build({
    config: { renameWorkspace: true },
    sessions,
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "s1", directory: "/tmp/repo" } } as any,
    } as any,
  })
  // opencode refines the title once the first user message lands.
  sessions.s1.title = "Refactor sidebar channels"
  await hooks.event!({
    event: {
      type: "session.updated",
      properties: { info: { id: "s1", directory: "/tmp/repo" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "idle" } },
    } as any,
  })
  const renames = recorded.filter((r) => r.command.includes("rename-workspace"))
  expect(renames).toHaveLength(2)
  expect(renames[0].command).toMatch(/rename-workspace -- New session/)
  expect(renames[1].command).toMatch(
    /rename-workspace -- Refactor sidebar channels$/,
  )
  expect(findCmd(recorded, "git -C")).toBeUndefined()
})

test("session.updated for a subagent does not rename the workspace", async () => {
  const { hooks, recorded } = build({
    config: { renameWorkspace: true, splits: false },
    sessions: { sub: { title: "Subagent", parentID: "parent" } },
  })
  await hooks.event!({
    event: {
      type: "session.updated",
      properties: {
        info: { id: "sub", parentID: "parent", directory: "/tmp/repo" },
      } as any,
    } as any,
  })
  expect(findCmd(recorded, "rename-workspace")).toBeUndefined()
})

test("session.updated is a no-op when renameWorkspace=false", async () => {
  const { hooks, recorded } = build({
    config: { renameWorkspace: false },
    sessions: { s1: { title: "Real title" } },
  })
  await hooks.event!({
    event: {
      type: "session.updated",
      properties: { info: { id: "s1", directory: "/tmp/repo" } } as any,
    } as any,
  })
  expect(findCmd(recorded, "rename-workspace")).toBeUndefined()
})

test("renameWorkspace=true ignores missing session directory", async () => {
  const { hooks, recorded } = build({
    config: { renameWorkspace: true },
    sessions: { s1: { title: "No dir" } },
  })
  await hooks.event!({
    event: {
      // info.directory omitted on purpose.
      type: "session.created",
      properties: { info: { id: "s1" } } as any,
    } as any,
  })
  const rename = findCmd(recorded, "rename-workspace")
  expect(rename).toBeDefined()
  expect(rename?.command).toMatch(/rename-workspace -- No dir$/)
  expect(findCmd(recorded, "git -C")).toBeUndefined()
})
