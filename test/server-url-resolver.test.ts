// IMPORTANT: cmux.ts caches isInCmux() at module-load. Set env first.
process.env.CMUX_WORKSPACE_ID = "test-workspace"

import { test, expect } from "bun:test"
import type { RpcClient, RpcResponse } from "../src/socket"

const indexMod = await import("../src/index")
const { createDefaultServerUrlResolver } = indexMod

/**
 * Build a controllable RpcClient whose workspace.current call blocks until
 * `release()` is invoked. Lets us drive negative-cache and in-flight
 * coalescing tests deterministically without real I/O.
 */
function makeBlockingRpc(opts: {
  /** When set, listening_ports value cmux returns after release. */
  port?: number | null
  /** Auto-release after this many ms (otherwise manual via .release()). */
  autoReleaseAfterMs?: number
}): { rpc: RpcClient; release: () => void; callCount: () => number } {
  let release!: () => void
  const blocker = new Promise<void>((resolve) => {
    release = resolve
  })
  let calls = 0
  const rpc: RpcClient = {
    async call(method): Promise<RpcResponse> {
      calls += 1
      await blocker
      if (method === "workspace.current") {
        const ports = opts.port ? [opts.port] : []
        return { ok: true, result: { workspace: { listening_ports: ports } } }
      }
      return { ok: true, result: {} }
    },
    close() {},
    isConnected() {
      return true
    },
  }
  if (opts.autoReleaseAfterMs !== undefined) {
    setTimeout(release, opts.autoReleaseAfterMs)
  }
  return {
    rpc,
    release: () => release(),
    callCount: () => calls,
  }
}

test("resolver short-circuits to OPENCODE_SERVER_URL when set", async () => {
  const orig = process.env.OPENCODE_SERVER_URL
  process.env.OPENCODE_SERVER_URL = "http://0.0.0.0:1234/"
  try {
    const blocker = makeBlockingRpc({ port: 9999 })
    const resolve = createDefaultServerUrlResolver(blocker.rpc)
    const value = await resolve()
    // 0.0.0.0 rewritten to localhost, trailing slash stripped.
    expect(value).toBe("http://localhost:1234")
    // No socket RPC invoked — env var wins.
    expect(blocker.callCount()).toBe(0)
  } finally {
    if (orig !== undefined) process.env.OPENCODE_SERVER_URL = orig
    else delete process.env.OPENCODE_SERVER_URL
  }
})

test("resolver caches a positive result forever (one RPC call across many waits)", async () => {
  delete process.env.OPENCODE_SERVER_URL
  const blocker = makeBlockingRpc({ port: 9999 })
  const resolve = createDefaultServerUrlResolver(blocker.rpc)
  blocker.release()
  const a = await resolve()
  const b = await resolve()
  const c = await resolve()
  expect(a).toBe("http://localhost:9999")
  expect(b).toBe("http://localhost:9999")
  expect(c).toBe("http://localhost:9999")
  expect(blocker.callCount()).toBe(1)
})

test("resolver caches null results for a brief TTL then re-probes", async () => {
  delete process.env.OPENCODE_SERVER_URL
  const blocker = makeBlockingRpc({ port: null })
  const resolve = createDefaultServerUrlResolver(blocker.rpc)
  blocker.release()
  expect(await resolve()).toBeNull()
  // Immediate re-call should hit negative cache (no extra RPC).
  const beforeCount = blocker.callCount()
  expect(await resolve()).toBeNull()
  expect(blocker.callCount()).toBe(beforeCount)
})

test("concurrent callers share one in-flight RPC", async () => {
  delete process.env.OPENCODE_SERVER_URL
  const blocker = makeBlockingRpc({ port: 9999 })
  const resolve = createDefaultServerUrlResolver(blocker.rpc)
  const pending = Promise.all([resolve(), resolve(), resolve(), resolve(), resolve()])
  // Yield microtasks so all callers register before release.
  await Promise.resolve()
  await Promise.resolve()
  // Exactly one workspace.current call should have been issued.
  expect(blocker.callCount()).toBe(1)
  blocker.release()
  const results = await pending
  for (const r of results) expect(r).toBe("http://localhost:9999")
  expect(blocker.callCount()).toBe(1)
})

test("resolver returns null when the RPC fails", async () => {
  delete process.env.OPENCODE_SERVER_URL
  const rpc: RpcClient = {
    async call() {
      return { ok: false, error: { message: "bad day" } }
    },
    close() {},
    isConnected() {
      return true
    },
  }
  const resolve = createDefaultServerUrlResolver(rpc)
  expect(await resolve()).toBeNull()
})
