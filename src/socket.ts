import { connect as netConnect, type Socket } from "node:net"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

// cmux's V2 socket protocol is line-delimited JSON:
//   request:  {"id":"<unique>","method":"<verb>","params":{...}}\n
//   response: {"id":"<same>","ok":true,"result":{...}}\n
//            | {"id":"<same>","ok":false,"error":{"message":"..."}}\n
//   push:    {"event":"...","data":{...}}\n  (no id; broadcast)
//
// Discovered empirically against cmux 2025-05 — see test/socket.test.ts for
// the verb signatures we depend on.

export type RpcResponse = {
  ok: boolean
  result?: unknown
  error?: { message?: string; [key: string]: unknown }
}

// The CMUX_SOCKET_PATH env var is the canonical source. cmux documents
// ~/.config/cmux/cmux.sock as a fallback but on macOS the real path is
// ~/Library/Application Support/cmux/cmux.sock; we don't try to guess that
// — if the env var isn't set, we assume cmux isn't running.
export function defaultSocketPath(): string | null {
  const fromEnv = process.env.CMUX_SOCKET_PATH
  if (fromEnv && fromEnv.trim() !== "") return fromEnv
  // Last-ditch fallback documented in cmux/docs/feed.md. Returns the path
  // even if it doesn't exist so callers can decide whether to skip.
  return join(homedir(), ".config", "cmux", "cmux.sock")
}

export function socketAvailable(path: string | null = defaultSocketPath()): boolean {
  if (!path) return false
  try {
    return existsSync(path)
  } catch {
    return false
  }
}

type Pending = {
  resolve: (r: RpcResponse) => void
  timer: ReturnType<typeof setTimeout>
}

export type RpcClient = {
  /**
   * Send an RPC. Resolves with the full response envelope (ok + result/error)
   * so callers can decide how to handle failures. Rejects only on I/O errors
   * (socket closed before reply, write failed) or timeout.
   */
  call(method: string, params?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<RpcResponse>
  /** Close the connection. Idempotent. */
  close(): void
  /** Is the connection currently usable? */
  isConnected(): boolean
}

const DEFAULT_TIMEOUT_MS = 5_000

/**
 * Build a persistent V2 socket client.
 *
 * - Lazy-connects on first call; reconnects on demand after disconnect.
 * - In-flight RPCs get rejected on disconnect with a typed error.
 * - Silently rejects every call when the socket path is missing/unset, so
 *   callers in non-cmux environments don't need to special-case.
 */
export function createRpcClient(opts?: {
  socketPath?: string | null
  /** Inject a custom connector for tests. */
  connector?: (path: string) => Socket
}): RpcClient {
  const path = opts?.socketPath ?? defaultSocketPath()
  const connector = opts?.connector ?? ((p: string) => netConnect(p))

  let socket: Socket | null = null
  let buffer = ""
  let nextId = 0
  const pending = new Map<string, Pending>()
  let closed = false

  function failAllPending(err: Error): void {
    // Resolve (not reject) with the soft-failure shape so callers don't need
    // try/catch — matches the shape returned for timeouts and write errors.
    for (const [id, p] of pending) {
      clearTimeout(p.timer)
      pending.delete(id)
      p.resolve({ ok: false, error: { message: err.message } })
    }
  }

  function handleLine(line: string): void {
    if (!line) return
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (!msg || typeof msg !== "object") return
    const m = msg as Record<string, unknown>
    const id = typeof m.id === "string" ? m.id : undefined
    if (!id) return // Push frames (no id) — we don't consume those yet.
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    clearTimeout(entry.timer)
    entry.resolve({
      ok: m.ok === true,
      result: m.result,
      error: m.error as RpcResponse["error"],
    })
  }

  function attachHandlers(s: Socket): void {
    s.setEncoding("utf8")
    s.on("data", (chunk: string) => {
      buffer += chunk
      let idx: number
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        handleLine(line)
      }
    })
    const drop = (err?: Error): void => {
      if (socket === s) socket = null
      buffer = ""
      failAllPending(err ?? new Error("cmux socket closed"))
    }
    s.on("close", () => drop())
    s.on("error", (err) => drop(err))
  }

  function ensureSocket(): Socket | null {
    if (closed) return null
    if (!path) return null
    if (socket) return socket
    try {
      const s = connector(path)
      attachHandlers(s)
      socket = s
      return s
    } catch {
      return null
    }
  }

  return {
    async call(method, params = {}, callOpts) {
      if (closed) {
        return { ok: false, error: { message: "rpc client closed" } }
      }
      const s = ensureSocket()
      if (!s) {
        return { ok: false, error: { message: "cmux socket unavailable" } }
      }
      const id = `oc-${process.pid}-${nextId++}`
      const timeoutMs = callOpts?.timeoutMs ?? DEFAULT_TIMEOUT_MS
      return new Promise<RpcResponse>((resolve) => {
        const timer = setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id)
            // Treat timeout as a soft failure — same shape as a cmux error
            // response — so callers can keep the same error-handling code
            // path without distinguishing wire-level timeouts.
            resolve({ ok: false, error: { message: `rpc timeout: ${method}` } })
          }
        }, timeoutMs)
        pending.set(id, { resolve, timer })
        const frame = JSON.stringify({ id, method, params }) + "\n"
        try {
          s.write(frame, (err) => {
            if (err) {
              const entry = pending.get(id)
              if (entry) {
                pending.delete(id)
                clearTimeout(entry.timer)
                resolve({ ok: false, error: { message: err.message } })
              }
            }
          })
        } catch (err) {
          pending.delete(id)
          clearTimeout(timer)
          const message = err instanceof Error ? err.message : String(err)
          resolve({ ok: false, error: { message } })
        }
      })
    },
    close() {
      if (closed) return
      closed = true
      const s = socket
      socket = null
      if (s) {
        try {
          s.end()
        } catch {}
        try {
          s.destroy()
        } catch {}
      }
      failAllPending(new Error("rpc client closed"))
    },
    isConnected() {
      return socket !== null && !closed
    },
  }
}
