// IMPORTANT: cmux.ts reads CMUX_* env vars at module-load time and caches
// the result of isInCmux(). Set the env before the dynamic import so every
// wrapper in cmux.ts believes we are inside cmux.
process.env.CMUX_WORKSPACE_ID = "test-workspace"
// Clear any pane label that would otherwise prefix notification bodies.
delete process.env.TMUX_PANE
delete process.env.CMUX_BUNDLED_CLI_PATH
delete process.env.CMUX_SOCKET_PATH

import { test, expect } from "bun:test"

// Dynamic import after env mutation so the module's top-level env reads see
// the test values.
const cmux = await import("../src/cmux")
const {
  notify,
  setStatus,
  clearStatus,
  log,
  clearLog,
  markWorkspaceNotificationsRead,
  createSplit,
  focusSurface,
  sendToSurface,
  sendKeyToSurface,
  closeSurface,
  renameTab,
  renameWorkspace,
  isInCmux,
} = cmux

// ---------------------------------------------------------------------------
// makeFakeShell — records every $-tagged command and returns scripted output.
// ---------------------------------------------------------------------------

type Recorded = {
  /** The reassembled command after flattening string/array expressions. */
  command: string
  /** Whether .quiet() and .nothrow() were called on the BunShellPromise. */
  quiet: boolean
  nothrow: boolean
}

type ResponseScript = {
  stdout?: string
  stderr?: string
  exitCode?: number
  throwError?: Error
}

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

  function makePromise(rec: Recorded): any {
    const script = scripts[scriptIdx++] ?? {}
    if (script.throwError) {
      const p: any = Promise.reject(script.throwError)
      p.quiet = () => {
        rec.quiet = true
        return p
      }
      p.nothrow = () => {
        rec.nothrow = true
        return p
      }
      p.cwd = () => p
      p.env = () => p
      p.throws = () => p
      return p
    }
    const stdoutStr = script.stdout ?? ""
    const stderrStr = script.stderr ?? ""
    const exitCode = script.exitCode ?? 0
    const output = {
      stdout: Buffer.from(stdoutStr),
      stderr: Buffer.from(stderrStr),
      exitCode,
      text: (_enc?: BufferEncoding) => stdoutStr,
      json: () => JSON.parse(stdoutStr),
      arrayBuffer: () => Buffer.from(stdoutStr).buffer,
      bytes: () => new Uint8Array(Buffer.from(stdoutStr)),
      blob: () => new Blob([stdoutStr]),
    }
    const promise: any = Promise.resolve(output)
    promise.quiet = () => {
      rec.quiet = true
      return promise
    }
    promise.nothrow = () => {
      rec.nothrow = true
      return promise
    }
    promise.text = async (_enc?: BufferEncoding) => stdoutStr
    promise.json = async () => JSON.parse(stdoutStr)
    promise.cwd = () => promise
    promise.env = () => promise
    promise.throws = () => promise
    return promise
  }

  const shell: any = (strings: TemplateStringsArray, ...exprs: unknown[]) => {
    const rec: Recorded = {
      command: buildCommand(strings, exprs),
      quiet: false,
      nothrow: false,
    }
    recorded.push(rec)
    return makePromise(rec)
  }
  shell.braces = (p: string) => [p]
  shell.escape = (s: string) => s
  shell.env = () => shell
  shell.cwd = () => shell
  shell.nothrow = () => shell
  shell.throws = () => shell

  return { shell, recorded, reset: () => recorded.splice(0, recorded.length) }
}

// ---------------------------------------------------------------------------
// Sanity check
// ---------------------------------------------------------------------------

test("isInCmux is true when CMUX_WORKSPACE_ID is set", () => {
  expect(isInCmux()).toBe(true)
})

// ---------------------------------------------------------------------------
// notify
// ---------------------------------------------------------------------------

test("notify shells out via cmux rpc notification.create with title and body", async () => {
  const { shell, recorded } = makeFakeShell()
  await notify(shell, { title: "Hello", subtitle: "World" })
  expect(recorded).toHaveLength(1)
  expect(recorded[0].quiet).toBe(true)
  expect(recorded[0].nothrow).toBe(true)
  // Command begins with the cmux binary and routes to notification.create
  expect(recorded[0].command).toContain("cmux rpc notification.create")
  // JSON payload includes title and body
  expect(recorded[0].command).toContain('"title":"Hello"')
  expect(recorded[0].command).toContain('"body":"World"')
})

test("notify omits subtitle when not provided", async () => {
  const { shell, recorded } = makeFakeShell()
  await notify(shell, { title: "Just a title" })
  expect(recorded[0].command).toContain('"title":"Just a title"')
  expect(recorded[0].command).toContain('"body":""')
})

test("notify joins subtitle and body with em-dash separator", async () => {
  const { shell, recorded } = makeFakeShell()
  await notify(shell, {
    title: "T",
    subtitle: "sub",
    body: "more",
  })
  expect(recorded[0].command).toContain("sub — more")
})

// ---------------------------------------------------------------------------
// setStatus
// ---------------------------------------------------------------------------

test("setStatus includes --icon and --color only when provided", async () => {
  const { shell, recorded } = makeFakeShell()
  await setStatus(shell, "opencode", "working")
  expect(recorded[0].command).toContain("cmux set-status opencode working")
  expect(recorded[0].command).not.toContain("--icon")
  expect(recorded[0].command).not.toContain("--color")

  await setStatus(shell, "opencode", "waiting", { icon: "lock", color: "#ef4444" })
  expect(recorded[1].command).toContain("--icon lock")
  expect(recorded[1].command).toContain("--color #ef4444")
})

// ---------------------------------------------------------------------------
// clearStatus
// ---------------------------------------------------------------------------

test("clearStatus invokes cmux clear-status with the key", async () => {
  const { shell, recorded } = makeFakeShell()
  await clearStatus(shell, "opencode")
  expect(recorded[0].command).toBe("cmux clear-status opencode")
})

// ---------------------------------------------------------------------------
// log
// ---------------------------------------------------------------------------

test("log maps the 'warn' alias to the cmux 'warning' level", async () => {
  const { shell, recorded } = makeFakeShell()
  await log(shell, "something happened", { level: "warn", source: "opencode" })
  expect(recorded[0].command).toContain("--level warning")
  expect(recorded[0].command).toContain("--source opencode")
  expect(recorded[0].command).toContain("-- something happened")
})

test("log forwards a known level unchanged", async () => {
  const { shell, recorded } = makeFakeShell()
  await log(shell, "boom", { level: "error" })
  expect(recorded[0].command).toContain("--level error")
})

// ---------------------------------------------------------------------------
// createSplit
// ---------------------------------------------------------------------------

test("createSplit parses surface:<n> out of the OK response", async () => {
  const { shell } = makeFakeShell([
    { stdout: "OK surface:5 workspace:2", exitCode: 0 },
  ])
  const sid = await createSplit(shell, "right")
  expect(sid).toBe("surface:5")
})

test("createSplit passes --surface when fromSurface is provided", async () => {
  const { shell, recorded } = makeFakeShell([
    { stdout: "OK surface:9 workspace:1" },
  ])
  await createSplit(shell, "down", "surface:3")
  expect(recorded[0].command).toContain("cmux new-split down --surface surface:3")
})

test("createSplit returns null on empty output", async () => {
  const { shell } = makeFakeShell([{ stdout: "" }])
  expect(await createSplit(shell, "right")).toBeNull()
})

test("createSplit returns null when output has no surface token", async () => {
  const { shell } = makeFakeShell([{ stdout: "ERROR something went wrong" }])
  expect(await createSplit(shell, "right")).toBeNull()
})

// ---------------------------------------------------------------------------
// focus / send / send-key / close
// ---------------------------------------------------------------------------

test("focusSurface invokes cmux focus-surface --surface <id>", async () => {
  const { shell, recorded } = makeFakeShell()
  await focusSurface(shell, "surface:7")
  expect(recorded[0].command).toBe("cmux focus-surface --surface surface:7")
})

test("sendToSurface invokes cmux send with --surface and the payload", async () => {
  const { shell, recorded } = makeFakeShell()
  await sendToSurface(shell, "surface:1", "opencode attach http://localhost:1234")
  expect(recorded[0].command).toBe(
    "cmux send --surface surface:1 opencode attach http://localhost:1234",
  )
})

test("sendKeyToSurface invokes cmux send-key with --surface and the key", async () => {
  const { shell, recorded } = makeFakeShell()
  await sendKeyToSurface(shell, "surface:2", "enter")
  expect(recorded[0].command).toBe("cmux send-key --surface surface:2 enter")
})

test("closeSurface returns ok=true on a successful close", async () => {
  const { shell, recorded } = makeFakeShell()
  const result = await closeSurface(shell, "surface:4")
  expect(recorded[0].command).toBe("cmux close-surface --surface surface:4")
  expect(result).toEqual({ ok: true })
})

test("closeSurface returns stderr when cmux exits non-zero", async () => {
  const { shell } = makeFakeShell([{ exitCode: 7, stderr: "surface not found" }])
  const result = await closeSurface(shell, "surface:4")
  expect(result).toEqual({ ok: false, error: "surface not found" })
})

test("closeSurface returns thrown error messages", async () => {
  const { shell } = makeFakeShell([{ throwError: new Error("boom") }])
  const result = await closeSurface(shell, "surface:4")
  expect(result).toEqual({ ok: false, error: "boom" })
})

test("renameTab invokes cmux rename-tab with surface and title", async () => {
  const { shell, recorded } = makeFakeShell()
  await renameTab(shell, "surface:4", "✓ Subagent")
  expect(recorded[0].command).toBe("cmux rename-tab --surface surface:4 ✓ Subagent")
})

test("renameTab swallows shell errors", async () => {
  const { shell } = makeFakeShell([{ throwError: new Error("rename failed") }])
  await expect(renameTab(shell, "surface:4", "x")).resolves.toBeUndefined()
})

test("clearLog invokes cmux clear-log", async () => {
  const { shell, recorded } = makeFakeShell()
  await clearLog(shell)
  expect(recorded[0].command).toBe("cmux clear-log")
})

test("clearLog swallows shell errors", async () => {
  const { shell } = makeFakeShell([{ throwError: new Error("clear failed") }])
  await expect(clearLog(shell)).resolves.toBeUndefined()
})

test("markWorkspaceNotificationsRead targets CMUX_WORKSPACE_ID", async () => {
  const { shell, recorded } = makeFakeShell()
  await markWorkspaceNotificationsRead(shell)
  expect(recorded[0].command).toBe(
    `cmux mark-notification-read --workspace ${process.env.CMUX_WORKSPACE_ID}`,
  )
})

test("markWorkspaceNotificationsRead is a no-op when CMUX_WORKSPACE_ID is unset", async () => {
  const saved = process.env.CMUX_WORKSPACE_ID
  delete process.env.CMUX_WORKSPACE_ID
  try {
    const { shell, recorded } = makeFakeShell()
    await markWorkspaceNotificationsRead(shell)
    expect(recorded).toEqual([])
  } finally {
    process.env.CMUX_WORKSPACE_ID = saved
  }
})

test("markWorkspaceNotificationsRead swallows shell errors", async () => {
  const { shell } = makeFakeShell([
    { throwError: new Error("mark failed") },
  ])
  await expect(markWorkspaceNotificationsRead(shell)).resolves.toBeUndefined()
})

test("renameWorkspace passes title after -- so leading dashes are safe", async () => {
  const { shell, recorded } = makeFakeShell()
  await renameWorkspace(shell, "-weird title")
  expect(recorded[0].command).toBe("cmux rename-workspace -- -weird title")
})

test("renameWorkspace swallows shell errors", async () => {
  const { shell } = makeFakeShell([{ throwError: new Error("rename failed") }])
  await expect(renameWorkspace(shell, "x")).resolves.toBeUndefined()
})
