// IMPORTANT: cmux.ts reads CMUX_* env vars at module-load time. Set them
// BEFORE the dynamic import so the wrappers think they're running inside
// cmux (otherwise every call short-circuits).
process.env.CMUX_WORKSPACE_ID = "test-workspace"
process.env.CMUX_TAB_ID = "test-tab"
process.env.CMUX_SURFACE_ID = "test-surface"

import { test, expect } from "bun:test"
import { makeFakeRpc } from "./_fake-rpc"

const cmux = await import("../src/cmux")
const {
  notify,
  setStatus,
  clearStatus,
  log,
  dismissReadNotifications,
  createSplit,
  focusSurface,
  sendToSurface,
  sendKeyToSurface,
  closeSurface,
  renameTab,
  renameWorkspace,
  isInCmux,
  isSurfaceAlive,
  listeningPort,
} = cmux

// ---------------------------------------------------------------------------
// Sanity
// ---------------------------------------------------------------------------

test("isInCmux is true when CMUX_WORKSPACE_ID is set at import time", () => {
  expect(isInCmux()).toBe(true)
})

// ---------------------------------------------------------------------------
// notify
// ---------------------------------------------------------------------------

test("notify calls notification.create with title and joined body", async () => {
  const { rpc, calls } = makeFakeRpc()
  await notify(rpc, { title: "Hello", subtitle: "World" })
  expect(calls).toHaveLength(1)
  expect(calls[0]).toEqual({
    method: "notification.create",
    params: { title: "Hello", body: "World" },
  })
})

test("notify omits subtitle/body when not provided", async () => {
  const { rpc, calls } = makeFakeRpc()
  await notify(rpc, { title: "Just title" })
  expect(calls[0]?.params).toEqual({ title: "Just title", body: "" })
})

test("notify joins subtitle and body with em-dash separator", async () => {
  const { rpc, calls } = makeFakeRpc()
  await notify(rpc, { title: "T", subtitle: "sub", body: "more" })
  expect(calls[0]?.params.body).toBe("sub — more")
})

test("notify with surface_id routes to notification.create_for_surface", async () => {
  const { rpc, calls } = makeFakeRpc()
  await notify(rpc, { title: "T", body: "b", surface_id: "surf:9" })
  expect(calls[0]?.method).toBe("notification.create_for_surface")
  expect(calls[0]?.params.surface_id).toBe("surf:9")
})

// ---------------------------------------------------------------------------
// setStatus / clearStatus
// ---------------------------------------------------------------------------

test("setStatus sends key, text, and optional icon/color via status.set", async () => {
  const { rpc, calls } = makeFakeRpc()
  await setStatus(rpc, "opencode", "working")
  expect(calls[0]?.method).toBe("status.set")
  expect(calls[0]?.params).toEqual({ key: "opencode", text: "working" })

  await setStatus(rpc, "opencode", "waiting", { icon: "lock", color: "#ef4444" })
  expect(calls[1]?.params).toEqual({
    key: "opencode",
    text: "waiting",
    icon: "lock",
    color: "#ef4444",
  })
})

test("setStatus falls back to workspace.action when status.set fails", async () => {
  const { rpc, calls } = makeFakeRpc([
    { ok: false, error: { message: "unknown method" } },
  ])
  await setStatus(rpc, "opencode", "idle")
  expect(calls).toHaveLength(2)
  expect(calls[1]?.method).toBe("workspace.action")
  expect(calls[1]?.params.action).toBe("set-status")
})

test("clearStatus uses status.clear and falls back on failure", async () => {
  const { rpc, calls } = makeFakeRpc([{ ok: false, error: { message: "no" } }])
  await clearStatus(rpc, "opencode")
  expect(calls[0]?.method).toBe("status.clear")
  expect(calls[1]?.method).toBe("workspace.action")
  expect(calls[1]?.params.action).toBe("clear-status")
})

// ---------------------------------------------------------------------------
// log
// ---------------------------------------------------------------------------

test("log maps 'warn' to cmux's 'warning' level", async () => {
  const { rpc, calls } = makeFakeRpc()
  await log(rpc, "uh oh", { level: "warn", source: "test" })
  expect(calls[0]?.method).toBe("log.append")
  expect(calls[0]?.params.level).toBe("warning")
})

test("log forwards a known level unchanged", async () => {
  const { rpc, calls } = makeFakeRpc()
  await log(rpc, "boom", { level: "error" })
  expect(calls[0]?.params.level).toBe("error")
})

// ---------------------------------------------------------------------------
// createSplit
// ---------------------------------------------------------------------------

test("createSplit returns SurfaceInfo on success", async () => {
  const { rpc, calls } = makeFakeRpc([
    {
      ok: true,
      result: {
        surface_id: "surf:5",
        workspace_id: "ws:1",
        surface_ref: "surface:5",
      },
    },
  ])
  const info = await createSplit(rpc, "right")
  expect(info).toEqual({ surface_id: "surf:5", workspace_id: "ws:1" })
  expect(calls[0]?.method).toBe("surface.split")
  expect(calls[0]?.params).toEqual({ direction: "right", focus: false })
})

test("createSplit passes surface_id when fromSurface is provided", async () => {
  const { rpc, calls } = makeFakeRpc([
    { ok: true, result: { surface_id: "s:9", workspace_id: "ws:1" } },
  ])
  await createSplit(rpc, "down", "surf:anchor")
  expect(calls[0]?.params).toEqual({
    direction: "down",
    focus: false,
    surface_id: "surf:anchor",
  })
})

test("createSplit returns null on rpc failure", async () => {
  const { rpc } = makeFakeRpc([{ ok: false, error: { message: "denied" } }])
  expect(await createSplit(rpc, "right")).toBeNull()
})

test("createSplit returns null when result is missing surface_id", async () => {
  const { rpc } = makeFakeRpc([{ ok: true, result: { workspace_id: "x" } }])
  expect(await createSplit(rpc, "right")).toBeNull()
})

// ---------------------------------------------------------------------------
// focus / send / send-key / close
// ---------------------------------------------------------------------------

test("focusSurface calls surface.focus with surface_id", async () => {
  const { rpc, calls } = makeFakeRpc()
  await focusSurface(rpc, "surf:7")
  expect(calls[0]?.method).toBe("surface.focus")
  expect(calls[0]?.params).toEqual({ surface_id: "surf:7" })
})

test("sendToSurface calls surface.send_text", async () => {
  const { rpc, calls } = makeFakeRpc()
  await sendToSurface(rpc, "surf:1", "opencode attach http://localhost:1234")
  expect(calls[0]?.method).toBe("surface.send_text")
  expect(calls[0]?.params).toEqual({
    surface_id: "surf:1",
    text: "opencode attach http://localhost:1234",
  })
})

test("sendKeyToSurface calls surface.send_key", async () => {
  const { rpc, calls } = makeFakeRpc()
  await sendKeyToSurface(rpc, "surf:2", "enter")
  expect(calls[0]?.method).toBe("surface.send_key")
  expect(calls[0]?.params).toEqual({ surface_id: "surf:2", key: "enter" })
})

test("closeSurface returns ok=true on success", async () => {
  const { rpc, calls } = makeFakeRpc()
  const result = await closeSurface(rpc, "surf:4")
  expect(result).toEqual({ ok: true })
  expect(calls[0]?.method).toBe("surface.close")
  expect(calls[0]?.params).toEqual({ surface_id: "surf:4" })
})

test("closeSurface surfaces the cmux error message on failure", async () => {
  const { rpc } = makeFakeRpc([{ ok: false, error: { message: "surface not found" } }])
  expect(await closeSurface(rpc, "surf:4")).toEqual({
    ok: false,
    error: "surface not found",
  })
})

// ---------------------------------------------------------------------------
// rename
// ---------------------------------------------------------------------------

test("renameTab calls tab.action with workspace + surface + title", async () => {
  const { rpc, calls } = makeFakeRpc()
  await renameTab(rpc, "surf:4", "✓ Subagent")
  expect(calls[0]?.method).toBe("tab.action")
  expect(calls[0]?.params).toEqual({
    action: "rename",
    title: "✓ Subagent",
    workspace_id: "test-workspace",
    surface_id: "surf:4",
  })
})

test("renameWorkspace calls workspace.rename with workspace id and title", async () => {
  const { rpc, calls } = makeFakeRpc()
  await renameWorkspace(rpc, "Build agent")
  expect(calls[0]?.method).toBe("workspace.rename")
  expect(calls[0]?.params).toEqual({
    workspace_id: "test-workspace",
    title: "Build agent",
  })
})

// ---------------------------------------------------------------------------
// dismissReadNotifications
// ---------------------------------------------------------------------------

test("dismissReadNotifications uses notification.mark_read scoped to tab", async () => {
  const { rpc, calls } = makeFakeRpc()
  await dismissReadNotifications(rpc)
  expect(calls[0]?.method).toBe("notification.mark_read")
  expect(calls[0]?.params).toEqual({ tab_id: "test-tab" })
})

// ---------------------------------------------------------------------------
// isSurfaceAlive
// ---------------------------------------------------------------------------

test("isSurfaceAlive returns true when surface.health echoes the id", async () => {
  const { rpc } = makeFakeRpc([
    { ok: true, result: { id: "surf:7" } },
  ])
  expect(await isSurfaceAlive(rpc, "surf:7")).toBe(true)
})

test("isSurfaceAlive returns true when surface.health returns a matching list entry", async () => {
  const { rpc } = makeFakeRpc([
    { ok: true, result: { surfaces: [{ id: "x" }, { id: "surf:7" }] } },
  ])
  expect(await isSurfaceAlive(rpc, "surf:7")).toBe(true)
})

test("isSurfaceAlive returns false when surface.health doesn't include the id", async () => {
  const { rpc } = makeFakeRpc([
    { ok: true, result: { surfaces: [{ id: "other" }] } },
  ])
  expect(await isSurfaceAlive(rpc, "surf:7")).toBe(false)
})

test("isSurfaceAlive returns false on rpc failure", async () => {
  const { rpc } = makeFakeRpc([{ ok: false, error: { message: "x" } }])
  expect(await isSurfaceAlive(rpc, "surf:7")).toBe(false)
})

// ---------------------------------------------------------------------------
// listeningPort
// ---------------------------------------------------------------------------

test("listeningPort returns the first numeric port from workspace.current", async () => {
  const { rpc } = makeFakeRpc([
    {
      ok: true,
      result: { workspace: { listening_ports: [51450, 51451] } },
    },
  ])
  expect(await listeningPort(rpc)).toBe(51450)
})

test("listeningPort returns null when workspace.current has no ports", async () => {
  const { rpc } = makeFakeRpc([
    { ok: true, result: { workspace: { listening_ports: [] } } },
  ])
  expect(await listeningPort(rpc)).toBeNull()
})

test("listeningPort returns null when workspace.current fails", async () => {
  const { rpc } = makeFakeRpc([{ ok: false, error: { message: "x" } }])
  expect(await listeningPort(rpc)).toBeNull()
})

test("listeningPort skips non-numeric port entries", async () => {
  const { rpc } = makeFakeRpc([
    {
      ok: true,
      result: { workspace: { listening_ports: ["not a port", 0, 9001] } },
    },
  ])
  expect(await listeningPort(rpc)).toBe(9001)
})
