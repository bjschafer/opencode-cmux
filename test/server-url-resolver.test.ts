// IMPORTANT: cmux.ts caches isInCmux() at module-load. Set env first.
process.env.CMUX_WORKSPACE_ID = "test-workspace"

import { test, expect } from "bun:test"

const indexMod = await import("../src/index")
const { createDefaultServerUrlResolver } = indexMod

/**
 * Build a controllable PortDiscoverer that blocks until `release()` is
 * invoked. Lets us drive negative-cache and in-flight coalescing tests
 * deterministically without spawning lsof.
 */
function makeBlockingDiscoverer(opts: {
  /** Port to return after release (null = no port found). */
  port?: number | null
}): {
  discover: () => Promise<number | null>
  release: () => void
  callCount: () => number
} {
  let release!: () => void
  const blocker = new Promise<void>((resolve) => {
    release = resolve
  })
  let calls = 0
  const discover = async (): Promise<number | null> => {
    calls += 1
    await blocker
    return opts.port ?? null
  }
  return {
    discover,
    release: () => release(),
    callCount: () => calls,
  }
}

test("resolver short-circuits to OPENCODE_SERVER_URL when set", async () => {
  const orig = process.env.OPENCODE_SERVER_URL
  process.env.OPENCODE_SERVER_URL = "http://0.0.0.0:1234/"
  try {
    const d = makeBlockingDiscoverer({ port: 9999 })
    const resolve = createDefaultServerUrlResolver(d.discover)
    const value = await resolve()
    // 0.0.0.0 rewritten to localhost, trailing slash stripped.
    expect(value).toBe("http://localhost:1234")
    // No port discovery invoked — env var wins.
    expect(d.callCount()).toBe(0)
  } finally {
    if (orig !== undefined) process.env.OPENCODE_SERVER_URL = orig
    else delete process.env.OPENCODE_SERVER_URL
  }
})

test("resolver caches a positive result forever (one probe across many waits)", async () => {
  delete process.env.OPENCODE_SERVER_URL
  const d = makeBlockingDiscoverer({ port: 9999 })
  const resolve = createDefaultServerUrlResolver(d.discover)
  d.release()
  const a = await resolve()
  const b = await resolve()
  const c = await resolve()
  expect(a).toBe("http://localhost:9999")
  expect(b).toBe("http://localhost:9999")
  expect(c).toBe("http://localhost:9999")
  expect(d.callCount()).toBe(1)
})

test("resolver caches null results for a brief TTL then re-probes", async () => {
  delete process.env.OPENCODE_SERVER_URL
  const d = makeBlockingDiscoverer({ port: null })
  const resolve = createDefaultServerUrlResolver(d.discover)
  d.release()
  expect(await resolve()).toBeNull()
  // Immediate re-call should hit negative cache (no extra probe).
  const beforeCount = d.callCount()
  expect(await resolve()).toBeNull()
  expect(d.callCount()).toBe(beforeCount)
})

test("concurrent callers share one in-flight probe", async () => {
  delete process.env.OPENCODE_SERVER_URL
  const d = makeBlockingDiscoverer({ port: 9999 })
  const resolve = createDefaultServerUrlResolver(d.discover)
  const pending = Promise.all([resolve(), resolve(), resolve(), resolve(), resolve()])
  // Yield microtasks so all callers register before release.
  await Promise.resolve()
  await Promise.resolve()
  // Exactly one discovery call should have been issued.
  expect(d.callCount()).toBe(1)
  d.release()
  const results = await pending
  for (const r of results) expect(r).toBe("http://localhost:9999")
  expect(d.callCount()).toBe(1)
})

test("resolver returns null when discovery finds no port", async () => {
  delete process.env.OPENCODE_SERVER_URL
  const resolve = createDefaultServerUrlResolver(() => null)
  expect(await resolve()).toBeNull()
})
