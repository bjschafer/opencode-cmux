import type { RpcClient, RpcResponse } from "../src/socket"

export type RecordedCall = {
  method: string
  params: Record<string, unknown>
}

export type ScriptEntry =
  | { method?: string; result?: unknown; ok?: boolean; error?: { message?: string } }

/**
 * Build a fake RpcClient that records every call() and returns scripted
 * responses. Each scripted entry is consumed in order; if a script entry
 * specifies `method`, the next call is asserted to match (handy for catching
 * regressions in call ordering).
 *
 * When the script is exhausted, calls resolve with `{ok: true, result: {}}`
 * so tests can grow without re-padding the script.
 */
export function makeFakeRpc(scripts: ScriptEntry[] = []): {
  rpc: RpcClient
  calls: RecordedCall[]
  /** Convenience for filtering recorded calls by method. */
  callsFor: (method: string) => RecordedCall[]
} {
  const calls: RecordedCall[] = []
  let idx = 0
  const rpc: RpcClient = {
    async call(method, params = {}): Promise<RpcResponse> {
      calls.push({ method, params: params as Record<string, unknown> })
      const entry = scripts[idx++]
      if (!entry) return { ok: true, result: {} }
      if (entry.method && entry.method !== method) {
        return {
          ok: false,
          error: {
            message: `script mismatch: expected ${entry.method}, got ${method}`,
          },
        }
      }
      return {
        ok: entry.ok ?? true,
        result: entry.result,
        error: entry.error,
      }
    },
    close() {},
    isConnected() {
      return true
    },
  }
  return {
    rpc,
    calls,
    callsFor: (method) => calls.filter((c) => c.method === method),
  }
}
