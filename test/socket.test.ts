import { test, expect } from "bun:test"
import { EventEmitter } from "node:events"
import type { Socket } from "node:net"
import { createRpcClient } from "../src/socket"

// =======================================================================
// FakeSocket — a controllable stand-in for net.Socket. Tests drive its
// `data` events and inspect what was written to drive the RpcClient.
// =======================================================================

class FakeSocket extends EventEmitter {
  written: string[] = []
  ended = false
  destroyed = false
  setEncoding(_: BufferEncoding): this {
    return this
  }
  write(
    data: string | Buffer,
    cb?: (err?: Error | null) => void,
  ): boolean {
    this.written.push(typeof data === "string" ? data : data.toString("utf8"))
    if (cb) queueMicrotask(() => cb(null))
    return true
  }
  end(): void {
    this.ended = true
  }
  destroy(): void {
    this.destroyed = true
  }
  /** Emit a server response line (line-terminator included if you want). */
  reply(obj: unknown): void {
    this.emit("data", JSON.stringify(obj) + "\n")
  }
  /** Emit an arbitrary string chunk to test buffering. */
  chunk(text: string): void {
    this.emit("data", text)
  }
}

function makeClient() {
  const sock = new FakeSocket()
  const rpc = createRpcClient({
    socketPath: "/tmp/fake.sock",
    connector: () => sock as unknown as Socket,
  })
  return { sock, rpc }
}

// =======================================================================

test("call sends a framed request and resolves on matching reply", async () => {
  const { sock, rpc } = makeClient()
  const pending = rpc.call("notification.create", { title: "hi" })
  // Wait one microtask so the call frame is written.
  await Promise.resolve()
  expect(sock.written).toHaveLength(1)
  const frame = JSON.parse(sock.written[0]!.trim())
  expect(frame.method).toBe("notification.create")
  expect(frame.params).toEqual({ title: "hi" })
  expect(typeof frame.id).toBe("string")
  // Reply on the same id.
  sock.reply({ id: frame.id, ok: true, result: { foo: 1 } })
  const res = await pending
  expect(res.ok).toBe(true)
  expect(res.result).toEqual({ foo: 1 })
})

test("call surfaces error responses with ok=false", async () => {
  const { sock, rpc } = makeClient()
  const pending = rpc.call("surface.split", {})
  await Promise.resolve()
  const id = JSON.parse(sock.written[0]!).id
  sock.reply({ id, ok: false, error: { message: "missing direction" } })
  const res = await pending
  expect(res.ok).toBe(false)
  expect(res.error?.message).toBe("missing direction")
})

test("multiple in-flight calls multiplex by id", async () => {
  const { sock, rpc } = makeClient()
  const a = rpc.call("a")
  const b = rpc.call("b")
  await Promise.resolve()
  const idA = JSON.parse(sock.written[0]!).id
  const idB = JSON.parse(sock.written[1]!).id
  expect(idA).not.toBe(idB)
  // Reply out of order.
  sock.reply({ id: idB, ok: true, result: "B" })
  sock.reply({ id: idA, ok: true, result: "A" })
  expect((await a).result).toBe("A")
  expect((await b).result).toBe("B")
})

test("buffered data across chunk boundaries still parses", async () => {
  const { sock, rpc } = makeClient()
  const pending = rpc.call("ping")
  await Promise.resolve()
  const id = JSON.parse(sock.written[0]!).id
  // Send the response in two chunks split inside the JSON.
  const full = JSON.stringify({ id, ok: true, result: 42 }) + "\n"
  sock.chunk(full.slice(0, 10))
  sock.chunk(full.slice(10))
  expect((await pending).result).toBe(42)
})

test("push frames (no id) are ignored without disturbing pending calls", async () => {
  const { sock, rpc } = makeClient()
  const pending = rpc.call("x")
  await Promise.resolve()
  const id = JSON.parse(sock.written[0]!).id
  // Push frame the cmux socket might emit (no id field).
  sock.reply({ event: "feed.item.received", data: {} })
  // The reply we care about still arrives.
  sock.reply({ id, ok: true, result: "ok" })
  expect((await pending).result).toBe("ok")
})

test("call resolves with a soft-failure shape on timeout instead of hanging", async () => {
  const { sock: _sock, rpc } = makeClient()
  const res = await rpc.call("never", {}, { timeoutMs: 25 })
  expect(res.ok).toBe(false)
  expect(res.error?.message).toContain("rpc timeout")
})

test("socket close rejects all pending calls and clears the connection", async () => {
  const { sock, rpc } = makeClient()
  const pending = rpc.call("x")
  await Promise.resolve()
  sock.emit("close")
  const res = await pending
  expect(res.ok).toBe(false)
  // After close, isConnected returns false.
  expect(rpc.isConnected()).toBe(false)
})

test("calling close() ends the underlying socket and fails further calls", async () => {
  const { sock, rpc } = makeClient()
  // Force a connect so close() has something to end.
  void rpc.call("first")
  await Promise.resolve()
  expect(rpc.isConnected()).toBe(true)
  rpc.close()
  expect(sock.ended).toBe(true)
  const res = await rpc.call("x")
  expect(res.ok).toBe(false)
  expect(res.error?.message).toBe("rpc client closed")
})

test("write errors fail the call with the error message", async () => {
  const { sock, rpc } = makeClient()
  // Patch write to fail on the next call.
  sock.write = (_data, cb) => {
    if (cb) queueMicrotask(() => cb(new Error("EPIPE")))
    return false
  }
  const res = await rpc.call("x")
  expect(res.ok).toBe(false)
  expect(res.error?.message).toBe("EPIPE")
})

test("connector returns null path → calls fail with socket unavailable", async () => {
  const rpc = createRpcClient({
    socketPath: null,
    connector: () => {
      throw new Error("should not be called")
    },
  })
  const res = await rpc.call("x")
  expect(res.ok).toBe(false)
  expect(res.error?.message).toBe("cmux socket unavailable")
})

test("connector throwing during connect → calls fail with socket unavailable", async () => {
  const rpc = createRpcClient({
    socketPath: "/tmp/fake.sock",
    connector: () => {
      throw new Error("ENOENT")
    },
  })
  const res = await rpc.call("x")
  expect(res.ok).toBe(false)
  expect(res.error?.message).toBe("cmux socket unavailable")
})
