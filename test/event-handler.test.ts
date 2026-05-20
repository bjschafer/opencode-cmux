// IMPORTANT: src/cmux.ts captures CMUX_* env at module load. Set them before
// importing so the wrappers think they're inside cmux. We also pin
// CMUX_SURFACE_ID so the originalSurfaceId baseline is deterministic across
// tests (some tests delete it intentionally to exercise the "no anchor"
// path; afterEach restores).
process.env.CMUX_WORKSPACE_ID = "test-workspace"
process.env.CMUX_TAB_ID = "test-tab"
process.env.CMUX_SURFACE_ID = "test-surface"

import { test, expect, afterEach } from "bun:test"
import type { Hooks } from "@opencode-ai/plugin"
import { makeFakeRpc, type ScriptEntry, type RecordedCall } from "./_fake-rpc"

const indexMod = await import("../src/index")
const { createCmuxPlugin } = indexMod
type PluginConfig = ReturnType<typeof indexMod.loadConfig>

afterEach(() => {
  // Some tests delete CMUX_SURFACE_ID to exercise the "no anchor surface"
  // path; restore so subsequent tests start clean.
  process.env.CMUX_SURFACE_ID = "test-surface"
  delete process.env.OPENCODE_CMUX_SUBAGENT_SPLIT
})

// ===========================================================================
// Test harness
// ===========================================================================

const DEFAULT_CONFIG: PluginConfig = {
  splits: false,
  notifications: { done: true, error: true },
  splitClose: { success: "keep", error: "close" },
  renameWorkspace: false,
}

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

function build(opts: {
  config?: {
    splits?: boolean
    notifications?: Partial<PluginConfig["notifications"]>
    splitClose?: Partial<PluginConfig["splitClose"]>
    renameWorkspace?: boolean
  }
  sessions?: Record<string, { title: string; parentID?: string }>
  resolverReturns?: string | null
  /** Override the resolver wholesale (e.g. for delay scenarios). */
  serverUrlResolver?: () => Promise<string | null>
  scripts?: ScriptEntry[]
}) {
  const { rpc, calls, callsFor } = makeFakeRpc(opts.scripts ?? [])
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
    rpc,
    config,
    serverUrlResolver:
      opts.serverUrlResolver ?? (async () => opts.resolverReturns ?? null),
  })
  return { hooks: hooks as Required<Hooks>, rpc, calls, callsFor, client }
}

function findCall(calls: RecordedCall[], method: string): RecordedCall | undefined {
  return calls.find((c) => c.method === method)
}

function countCalls(calls: RecordedCall[], method: string): number {
  return calls.filter((c) => c.method === method).length
}

// ===========================================================================
// session.status
// ===========================================================================

test("session.status:busy sets the 'working' status (no permission state in this plugin anymore)", async () => {
  const { hooks, calls } = build({})
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    } as any,
  })
  const setStatus = findCall(calls, "status.set")
  expect(setStatus?.params.text).toBe("working")
})

test("session.status:idle on a primary session notifies Done and clears the pill", async () => {
  const { hooks, calls } = build({
    sessions: { s1: { title: "My Primary" } },
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "idle" } },
    } as any,
  })
  const notif = findCall(calls, "notification.create")
  expect(notif?.params.title).toBe("Done: My Primary")
  expect(findCall(calls, "status.clear")).toBeDefined()
})

test("session.status:idle on a subagent emits no Done notification", async () => {
  const { hooks, calls } = build({
    sessions: { s2: { title: "Subagent", parentID: "s1" } },
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s2", status: { type: "idle" } },
    } as any,
  })
  expect(findCall(calls, "notification.create")).toBeUndefined()
})

test("notifications.done=false suppresses the Done notification but still clears the pill", async () => {
  const { hooks, calls } = build({
    config: { notifications: { done: false } },
    sessions: { s1: { title: "Quiet" } },
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "idle" } },
    } as any,
  })
  expect(findCall(calls, "notification.create")).toBeUndefined()
  expect(findCall(calls, "status.clear")).toBeDefined()
})

// ===========================================================================
// Last-assistant-text → Done notification body
// ===========================================================================

test("Done notification uses last assistant text as the body when present", async () => {
  const { hooks, calls } = build({ sessions: { s1: { title: "T" } } })
  // First record a message.updated to establish role=assistant.
  await hooks.event!({
    event: {
      type: "message.updated",
      properties: {
        info: { id: "m1", sessionID: "s1", role: "assistant" },
      } as any,
    } as any,
  })
  // Then a text part attached to that message.
  await hooks.event!({
    event: {
      type: "message.part.updated",
      properties: {
        part: { type: "text", messageID: "m1", text: "All done — refactor landed." },
      } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "idle" } },
    } as any,
  })
  const notif = findCall(calls, "notification.create")
  expect(notif?.params.title).toBe("Done: T")
  expect(notif?.params.body).toBe("All done — refactor landed.")
})

test("user-role messages do not pollute the assistant snippet", async () => {
  const { hooks, calls } = build({ sessions: { s1: { title: "T" } } })
  await hooks.event!({
    event: {
      type: "message.updated",
      properties: {
        info: { id: "m-user", sessionID: "s1", role: "user" },
      } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "message.part.updated",
      properties: {
        part: { type: "text", messageID: "m-user", text: "Please fix it" },
      } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "idle" } },
    } as any,
  })
  const notif = findCall(calls, "notification.create")
  // No assistant text recorded → body should be empty, not the user's prompt.
  expect(notif?.params.body).toBe("")
})

test("assistant text snippet is truncated past 300 chars with an ellipsis", async () => {
  const { hooks, calls } = build({ sessions: { s1: { title: "T" } } })
  const long = "x".repeat(500)
  await hooks.event!({
    event: {
      type: "message.updated",
      properties: { info: { id: "m1", sessionID: "s1", role: "assistant" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "message.part.updated",
      properties: { part: { type: "text", messageID: "m1", text: long } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "idle" } },
    } as any,
  })
  const body = String(findCall(calls, "notification.create")?.params.body)
  expect(body.length).toBeLessThanOrEqual(300)
  expect(body.endsWith("…")).toBe(true)
})

// ===========================================================================
// session.error
// ===========================================================================

test("session.error emits an Error notification and clears the pill", async () => {
  const { hooks, calls } = build({
    sessions: { s1: { title: "Boom" } },
  })
  await hooks.event!({
    event: {
      type: "session.error",
      properties: { sessionID: "s1" } as any,
    } as any,
  })
  expect(findCall(calls, "notification.create")?.params.title).toBe("Error: Boom")
  expect(findCall(calls, "status.clear")).toBeDefined()
})

test("notifications.error=false suppresses the error notification", async () => {
  const { hooks, calls } = build({
    config: { notifications: { error: false } },
    sessions: { s1: { title: "Boom" } },
  })
  await hooks.event!({
    event: {
      type: "session.error",
      properties: { sessionID: "s1" } as any,
    } as any,
  })
  expect(findCall(calls, "notification.create")).toBeUndefined()
  // Pill still cleared.
  expect(findCall(calls, "status.clear")).toBeDefined()
})

test("session.error without a sessionID falls back to 'unknown session'", async () => {
  const { hooks, calls } = build({})
  await hooks.event!({
    event: {
      type: "session.error",
      properties: {} as any,
    } as any,
  })
  expect(findCall(calls, "notification.create")?.params.title).toBe("Error: unknown session")
})

// ===========================================================================
// Shutdown cleanup
// ===========================================================================

test("server.instance.disposed clears the sidebar status", async () => {
  const { hooks, calls } = build({})
  await hooks.event!({
    event: { type: "server.instance.disposed", properties: {} as any } as any,
  })
  expect(findCall(calls, "status.clear")).toBeDefined()
})

test("global.disposed (v2 SDK) also clears the sidebar status", async () => {
  const { hooks, calls } = build({})
  await hooks.event!({
    event: { type: "global.disposed", properties: {} } as any,
  })
  expect(findCall(calls, "status.clear")).toBeDefined()
})

// ===========================================================================
// Subagent splits
// ===========================================================================

const SPLIT_OK: ScriptEntry = {
  method: "surface.split",
  ok: true,
  result: { surface_id: "surf:new", workspace_id: "ws:1" },
}

test("splits do nothing when config.splits is false", async () => {
  const { hooks, calls } = build({
    resolverReturns: "http://localhost:4096",
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  expect(findCall(calls, "surface.split")).toBeUndefined()
})

test("splits do nothing when serverUrlResolver returns null", async () => {
  const { hooks, calls } = build({
    config: { splits: true },
    resolverReturns: null,
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  expect(findCall(calls, "surface.split")).toBeUndefined()
})

test("first subagent split (n=0) goes right anchored on the original surface", async () => {
  const { hooks, calls } = build({
    config: { splits: true },
    resolverReturns: "http://localhost:4096",
    scripts: [SPLIT_OK],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  const split = findCall(calls, "surface.split")
  expect(split?.params.direction).toBe("right")
  expect(split?.params.surface_id).toBe("test-surface")
  expect(split?.params.focus).toBe(false)
  expect(findCall(calls, "surface.focus")).toBeUndefined()
  expect(findCall(calls, "surface.send_text")?.params.text).toBe(
    "CMUX_OPENCODE_HOOKS_DISABLED=1 OPENCODE_CMUX_SUBAGENT_SPLIT=1 opencode attach http://localhost:4096 --session sub",
  )
})

test("split with no anchor surface omits surface_id (cmux uses focused)", async () => {
  // createCmuxPlugin reads CMUX_SURFACE_ID at factory invocation time, so
  // mutating the env right before build() is enough — no module reimport
  // needed.
  delete process.env.CMUX_SURFACE_ID
  const { hooks, calls } = build({
    config: { splits: true },
    resolverReturns: "http://localhost:4096",
    scripts: [SPLIT_OK],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  const split = findCall(calls, "surface.split")
  expect(split?.params.surface_id).toBeUndefined()
})

test("session.deleted while split is PENDING cancels before new-split runs", async () => {
  let releaseResolver!: () => void
  const resolverBlocker = new Promise<void>((res) => {
    releaseResolver = res
  })
  const { hooks, calls } = build({
    config: { splits: true },
    scripts: [SPLIT_OK], // Should never be consumed.
    serverUrlResolver: async () => {
      await resolverBlocker
      return "http://localhost:4096"
    },
  })
  const createdPromise = hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  // Yield microtasks so the reservation lands before deletion.
  await Promise.resolve()
  await hooks.event!({
    event: {
      type: "session.deleted",
      properties: { info: { id: "sub" } } as any,
    } as any,
  })
  releaseResolver()
  await createdPromise
  // surface.split should never have fired — the cancellation bailed first.
  expect(findCall(calls, "surface.split")).toBeUndefined()
})

test("subagent idle closes when splitClose.success is set to close", async () => {
  const { hooks, calls } = build({
    config: { splits: true, splitClose: { success: "close" } },
    resolverReturns: "http://localhost:4096",
    sessions: { sub: { title: "Subagent", parentID: "parent" } },
    scripts: [
      SPLIT_OK,
      // sendToSurface, sendKeyToSurface — accept defaults
      { method: "surface.send_text" },
      { method: "surface.send_key" },
      // session.status:idle path: isSurfaceAlive returns truthy
      { method: "surface.health", ok: true, result: { id: "surf:new" } },
      // Two C-c sends + close
      { method: "surface.send_key" },
      { method: "surface.send_key" },
      { method: "surface.close", ok: true },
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
  expect(findCall(calls, "surface.close")).toBeDefined()
})

test("subagent idle keeps split and renames tab when splitClose.success is keep", async () => {
  const { hooks, calls } = build({
    config: { splits: true, splitClose: { success: "keep" } },
    resolverReturns: "http://localhost:4096",
    sessions: { sub: { title: "Subagent", parentID: "parent" } },
    scripts: [SPLIT_OK],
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
  const rename = findCall(calls, "tab.action")
  expect(rename?.params.title).toBe("✓ Subagent")
  expect(findCall(calls, "surface.close")).toBeUndefined()
})

test("subagent idle skips C-c sequence when surface.health says surface is dead", async () => {
  const { hooks, calls } = build({
    config: { splits: true, splitClose: { success: "close" } },
    resolverReturns: "http://localhost:4096",
    sessions: { sub: { title: "Subagent", parentID: "parent" } },
    scripts: [
      SPLIT_OK,
      { method: "surface.send_text" }, // attach cmd
      { method: "surface.send_key" }, // enter
      // surface.health returns no match → isSurfaceAlive=false → no C-c, no close
      { method: "surface.health", ok: true, result: { surfaces: [] } },
    ],
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  const before = calls.length
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "sub", status: { type: "idle" } },
    } as any,
  })
  const afterCalls = calls.slice(before)
  // Should NOT have sent send_key (C-c) or surface.close after the health check.
  expect(afterCalls.some((c) => c.method === "surface.send_key")).toBe(false)
  expect(afterCalls.some((c) => c.method === "surface.close")).toBe(false)
  // But surface.health was called.
  expect(afterCalls.some((c) => c.method === "surface.health")).toBe(true)
})

test("session.error keeps subagent split and renames tab with ✗ when keep mode", async () => {
  const { hooks, calls } = build({
    config: { splits: true, splitClose: { error: "keep" } },
    resolverReturns: "http://localhost:4096",
    sessions: { sub: { title: "Subagent", parentID: "parent" } },
    scripts: [SPLIT_OK],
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
  const rename = findCall(calls, "tab.action")
  expect(rename?.params.title).toBe("✗ Subagent")
  expect(findCall(calls, "notification.create")).toBeUndefined()
  expect(findCall(calls, "status.clear")).toBeUndefined()
})

test("session.error closes active subagent split without notification when close mode", async () => {
  const { hooks, calls } = build({
    config: { splits: true, splitClose: { error: "close" } },
    resolverReturns: "http://localhost:4096",
    sessions: { sub: { title: "Subagent", parentID: "parent" } },
    scripts: [
      SPLIT_OK,
      { method: "surface.send_text" },
      { method: "surface.send_key" },
      { method: "surface.health", ok: true, result: { id: "surf:new" } },
      { method: "surface.send_key" },
      { method: "surface.send_key" },
      { method: "surface.close", ok: true },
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
      type: "session.error",
      properties: { sessionID: "sub" } as any,
    } as any,
  })
  expect(findCall(calls, "surface.close")).toBeDefined()
  expect(findCall(calls, "notification.create")).toBeUndefined()
  expect(findCall(calls, "status.clear")).toBeUndefined()
})

test("OPENCODE_CMUX_SUBAGENT_SPLIT suppresses automatic idle/error notifications", async () => {
  process.env.OPENCODE_CMUX_SUBAGENT_SPLIT = "1"
  const { hooks, calls } = build({
    sessions: { s1: { title: "Attached" } },
  })

  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "idle" } },
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.error",
      properties: { sessionID: "s1" } as any,
    } as any,
  })

  expect(findCall(calls, "notification.create")).toBeUndefined()
  expect(countCalls(calls, "status.clear")).toBe(2)
})

// ===========================================================================
// Workspace rename
// ===========================================================================

test("renameWorkspace=false never calls workspace.rename", async () => {
  const { hooks, calls } = build({
    config: { renameWorkspace: false },
    sessions: { s1: { title: "primary" } },
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "s1" } } as any,
    } as any,
  })
  expect(findCall(calls, "workspace.rename")).toBeUndefined()
})

test("renameWorkspace=true renames on primary session.created", async () => {
  const { hooks, calls } = build({
    config: { renameWorkspace: true },
    sessions: { s1: { title: "branch-name" } },
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "s1" } } as any,
    } as any,
  })
  const rename = findCall(calls, "workspace.rename")
  expect(rename?.params.title).toBe("branch-name")
})

test("renameWorkspace=true skips subagent session.created", async () => {
  const { hooks, calls } = build({
    config: { renameWorkspace: true },
    sessions: { sub: { title: "should not be used", parentID: "parent" } },
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  expect(findCall(calls, "workspace.rename")).toBeUndefined()
})

test("renameWorkspace dedupes when the resolved title has not changed", async () => {
  const { hooks, calls } = build({
    config: { renameWorkspace: true },
    sessions: { s1: { title: "same" } },
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "s1" } } as any,
    } as any,
  })
  await hooks.event!({
    event: {
      type: "session.updated",
      properties: { info: { id: "s1" } } as any,
    } as any,
  })
  expect(countCalls(calls, "workspace.rename")).toBe(1)
})

test("renameWorkspace re-renames when the session title actually changes", async () => {
  const sessions = { s1: { title: "first" } } as Record<
    string,
    { title: string; parentID?: string }
  >
  const { hooks, calls } = build({
    config: { renameWorkspace: true },
    sessions,
  })
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "s1" } } as any,
    } as any,
  })
  // Mutate the session title and re-trigger.
  sessions.s1.title = "second"
  await hooks.event!({
    event: {
      type: "session.updated",
      properties: { info: { id: "s1" } } as any,
    } as any,
  })
  const renames = calls.filter((c) => c.method === "workspace.rename")
  expect(renames).toHaveLength(2)
  expect(renames[0]?.params.title).toBe("first")
  expect(renames[1]?.params.title).toBe("second")
})

test("session.updated for a subagent does not rename the workspace", async () => {
  const { hooks, calls } = build({
    config: { renameWorkspace: true },
    sessions: { sub: { title: "x", parentID: "parent" } },
  })
  await hooks.event!({
    event: {
      type: "session.updated",
      properties: { info: { id: "sub", parentID: "parent" } } as any,
    } as any,
  })
  expect(findCall(calls, "workspace.rename")).toBeUndefined()
})

// ===========================================================================
// Resumption flow (idle → busy)
// ===========================================================================

test("session.status:busy dismisses tab-scoped notifications before flipping the pill", async () => {
  const { hooks, calls } = build({})
  await hooks.event!({
    event: {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    } as any,
  })
  const dismiss = findCall(calls, "notification.mark_read")
  expect(dismiss?.params.tab_id).toBe("test-tab")
  expect(findCall(calls, "status.set")?.params.text).toBe("working")
})

// ===========================================================================
// SDK client fallback
// ===========================================================================

test("fetchSession falls back to raw client.get when namespaced session.get is missing", async () => {
  // Build a client that exposes only the legacy `_client.get` shape.
  const rawClient = {
    async get({ path }: { path: { sessionID: string } }) {
      return { data: { id: path.sessionID, title: "from-raw", parentID: undefined } }
    },
  }
  const legacy = {
    _client: rawClient,
    // No `session.get` at the top level — forces fallback.
  } as any
  const { rpc, calls } = makeFakeRpc()
  const hooks = createCmuxPlugin({
    client: legacy,
    rpc,
    config: { ...DEFAULT_CONFIG, renameWorkspace: true },
    serverUrlResolver: async () => null,
  }) as Required<Hooks>
  await hooks.event!({
    event: {
      type: "session.created",
      properties: { info: { id: "s1" } } as any,
    } as any,
  })
  // workspace.rename should have been called with the title returned by the
  // legacy shape, proving fallback works.
  expect(findCall(calls, "workspace.rename")?.params.title).toBe("from-raw")
})
