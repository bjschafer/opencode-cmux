// IMPORTANT: cmux.ts caches isInCmux() at first call. Set the env before any
// import that pulls in cmux.ts so wrapper calls execute deterministically.
process.env.CMUX_WORKSPACE_ID = "test-workspace"
delete process.env.TMUX_PANE
delete process.env.CMUX_BUNDLED_CLI_PATH
delete process.env.CMUX_SOCKET_PATH

import { test, expect } from "bun:test"

const indexMod = await import("../src/index")
const { createDefaultServerUrlResolver } = indexMod

// A controllable shell whose lsof invocation blocks until release() is called.
// We use this to drive the timeout/in-flight code paths deterministically.
function makeBlockingShell(opts: {
  stdout?: string
  /** When set, releases automatically after this many ms; otherwise manual. */
  autoReleaseAfterMs?: number
}) {
  let release!: () => void
  const blocker = new Promise<void>((resolve) => {
    release = resolve
  })
  let calls = 0

  const promiseFactory = (): any => {
    const output = {
      stdout: Buffer.from(opts.stdout ?? ""),
      stderr: Buffer.alloc(0),
      exitCode: 0,
      text: () => opts.stdout ?? "",
    }
    const inner = blocker.then(() => output)
    const wrapped: any = Object.assign(inner, {
      quiet: () => wrapped,
      nothrow: () => wrapped,
    })
    return wrapped
  }

  const shell: any = () => {
    calls += 1
    return promiseFactory()
  }
  shell.braces = (p: string) => [p]
  shell.escape = (s: string) => s
  shell.env = () => shell
  shell.cwd = () => shell
  shell.nothrow = () => shell
  shell.throws = () => shell

  if (opts.autoReleaseAfterMs !== undefined) {
    setTimeout(release, opts.autoReleaseAfterMs)
  }

  return {
    shell,
    release: () => release(),
    callCount: () => calls,
  }
}

test("resolver times out and caches null when lsof hangs past the timeout", async () => {
  // Save originals — we mutate env to ensure the env-var branch doesn't short-circuit.
  const origUrl = process.env.OPENCODE_SERVER_URL
  const origTimeout = process.env.CMUX_PLUGIN_PROBE_TIMEOUT_MS
  delete process.env.OPENCODE_SERVER_URL
  // Shrink the timeout so this test takes ~50ms instead of ~3s.
  process.env.CMUX_PLUGIN_PROBE_TIMEOUT_MS = "50"
  try {
    const blocker = makeBlockingShell({ stdout: "" })
    const resolve = createDefaultServerUrlResolver(blocker.shell)
    const start = Date.now()
    const value = await resolve()
    const elapsed = Date.now() - start
    expect(value).toBeNull()
    // Should have timed out near 50ms, not blocked on the hung lsof.
    expect(elapsed).toBeGreaterThanOrEqual(45)
    expect(elapsed).toBeLessThan(500)
    // Subsequent immediate call hits the negative cache without re-probing.
    const before = blocker.callCount()
    const value2 = await resolve()
    expect(value2).toBeNull()
    expect(blocker.callCount()).toBe(before)
    // Release the original lsof so the test process can exit cleanly.
    blocker.release()
  } finally {
    if (origUrl !== undefined) process.env.OPENCODE_SERVER_URL = origUrl
    if (origTimeout !== undefined)
      process.env.CMUX_PLUGIN_PROBE_TIMEOUT_MS = origTimeout
    else delete process.env.CMUX_PLUGIN_PROBE_TIMEOUT_MS
  }
})

test("concurrent callers share a single in-flight lsof probe", async () => {
  const origUrl = process.env.OPENCODE_SERVER_URL
  delete process.env.OPENCODE_SERVER_URL
  try {
    // Stash a non-empty lsof line so the probe returns a URL when released.
    const blocker = makeBlockingShell({
      stdout: "opencode 1234 user 7u IPv4 ... TCP 127.0.0.1:9999 (LISTEN)",
    })
    const resolve = createDefaultServerUrlResolver(blocker.shell)

    // Fire 5 concurrent calls. They should all wait on the same probe and
    // the shell should be invoked exactly once.
    const all = Promise.all([resolve(), resolve(), resolve(), resolve(), resolve()])
    // Yield a few microtasks so all callers register before we release.
    await Promise.resolve()
    await Promise.resolve()
    expect(blocker.callCount()).toBe(1)
    blocker.release()
    const results = await all
    for (const r of results) expect(r).toBe("http://localhost:9999")
    // Still exactly one call.
    expect(blocker.callCount()).toBe(1)
  } finally {
    if (origUrl !== undefined) process.env.OPENCODE_SERVER_URL = origUrl
  }
})

test("resolver short-circuits to OPENCODE_SERVER_URL when set", async () => {
  const origUrl = process.env.OPENCODE_SERVER_URL
  process.env.OPENCODE_SERVER_URL = "http://0.0.0.0:1234/"
  try {
    const blocker = makeBlockingShell({ stdout: "" })
    const resolve = createDefaultServerUrlResolver(blocker.shell)
    const value = await resolve()
    // 0.0.0.0 is rewritten to localhost, trailing slash stripped.
    expect(value).toBe("http://localhost:1234")
    // No lsof should have been invoked.
    expect(blocker.callCount()).toBe(0)
  } finally {
    if (origUrl !== undefined) process.env.OPENCODE_SERVER_URL = origUrl
    else delete process.env.OPENCODE_SERVER_URL
  }
})
