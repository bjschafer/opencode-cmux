import { test, expect, beforeEach, afterEach } from "bun:test"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadConfig } from "../src/index"

let tmpDir: string
let configPath: string
let originalWarn: typeof console.warn
let warnings: string[]

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "opencode-cmux-config-"))
  configPath = join(tmpDir, "opencode-cmux.json")
  warnings = []
  originalWarn = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "))
  }
})

afterEach(() => {
  console.warn = originalWarn
  rmSync(tmpDir, { recursive: true, force: true })
})

test("missing file returns defaults without warning (ENOENT is the expected case)", () => {
  const cfg = loadConfig(join(tmpDir, "does-not-exist.json"))
  expect(cfg.splits).toBe(false)
  expect(cfg.notifications.done).toBe(true)
  expect(cfg.splitClose.success).toBe("keep")
  expect(cfg.splitClose.error).toBe("close")
  expect(warnings).toHaveLength(0)
})

test("valid splitClose config is honoured", () => {
  writeFileSync(
    configPath,
    JSON.stringify({ splitClose: { success: "close", error: "keep" } }),
    "utf-8",
  )
  const cfg = loadConfig(configPath)
  expect(cfg.splitClose.success).toBe("close")
  expect(cfg.splitClose.error).toBe("keep")
  expect(warnings).toHaveLength(0)
})

test("missing splitClose keeps defaults", () => {
  writeFileSync(configPath, JSON.stringify({ splits: true }), "utf-8")
  const cfg = loadConfig(configPath)
  expect(cfg.splitClose.success).toBe("keep")
  expect(cfg.splitClose.error).toBe("close")
})

test("invalid splitClose.success warns and falls back to default", () => {
  writeFileSync(
    configPath,
    JSON.stringify({ splitClose: { success: "later", error: "keep" } }),
    "utf-8",
  )
  const cfg = loadConfig(configPath)
  expect(cfg.splitClose.success).toBe("keep")
  expect(cfg.splitClose.error).toBe("keep")
  expect(warnings.some((w) => w.includes("config.splitClose.success ignored"))).toBe(
    true,
  )
})

test("invalid splitClose.error warns and falls back to default", () => {
  writeFileSync(
    configPath,
    JSON.stringify({ splitClose: { success: "close", error: 1 } }),
    "utf-8",
  )
  const cfg = loadConfig(configPath)
  expect(cfg.splitClose.success).toBe("close")
  expect(cfg.splitClose.error).toBe("close")
  expect(warnings.some((w) => w.includes("config.splitClose.error ignored"))).toBe(
    true,
  )
})

test("non-object splitClose warns and keeps defaults", () => {
  writeFileSync(configPath, JSON.stringify({ splitClose: [] }), "utf-8")
  const cfg = loadConfig(configPath)
  expect(cfg.splitClose.success).toBe("keep")
  expect(cfg.splitClose.error).toBe("close")
  expect(
    warnings.some((w) => w.includes("config.splitClose ignored") && w.includes("array")),
  ).toBe(true)
})

test("malformed JSON warns and returns defaults", () => {
  writeFileSync(configPath, "{ this is not json", "utf-8")
  const cfg = loadConfig(configPath)
  expect(cfg.splits).toBe(false)
  expect(warnings.some((w) => w.includes("failed to load config"))).toBe(true)
})

test("splits=true is honoured", () => {
  writeFileSync(configPath, JSON.stringify({ splits: true }), "utf-8")
  const cfg = loadConfig(configPath)
  expect(cfg.splits).toBe(true)
  expect(warnings).toHaveLength(0)
})

test("splits=false is honoured (explicit opt-out)", () => {
  writeFileSync(configPath, JSON.stringify({ splits: false }), "utf-8")
  const cfg = loadConfig(configPath)
  expect(cfg.splits).toBe(false)
  expect(warnings).toHaveLength(0)
})

test("non-boolean splits is rejected with a warning", () => {
  writeFileSync(configPath, JSON.stringify({ splits: "yes" }), "utf-8")
  const cfg = loadConfig(configPath)
  expect(cfg.splits).toBe(false)
  expect(warnings.some((w) => w.includes("config.splits ignored"))).toBe(true)
  expect(warnings.some((w) => w.includes("expected boolean, got string"))).toBe(true)
})

test("non-boolean notifications.error is rejected with a warning", () => {
  writeFileSync(
    configPath,
    JSON.stringify({ notifications: { error: 1 } }),
    "utf-8",
  )
  const cfg = loadConfig(configPath)
  // Default preserved.
  expect(cfg.notifications.error).toBe(true)
  expect(
    warnings.some((w) => w.includes("config.notifications.error ignored")),
  ).toBe(true)
})

test("unknown notification keys are silently ignored (forward-compat with cmux-feed.js)", () => {
  // permission/question used to be tracked here; cmux-feed.js owns those
  // events now, so the config keys are no-ops. Make sure unrecognised keys
  // don't cause warnings — that would create noise on config files written
  // against the old plugin schema.
  writeFileSync(
    configPath,
    JSON.stringify({ notifications: { permission: false, question: true } }),
    "utf-8",
  )
  const cfg = loadConfig(configPath)
  expect(cfg.notifications.done).toBe(true)
  expect(cfg.notifications.error).toBe(true)
  expect(warnings).toHaveLength(0)
})

test("non-object notifications is rejected with a warning", () => {
  writeFileSync(configPath, JSON.stringify({ notifications: [] }), "utf-8")
  const cfg = loadConfig(configPath)
  expect(cfg.notifications.done).toBe(true)
  expect(
    warnings.some(
      (w) => w.includes("config.notifications ignored") && w.includes("array"),
    ),
  ).toBe(true)
})

test("renameWorkspace defaults to true when omitted", () => {
  const cfg = loadConfig(join(tmpDir, "does-not-exist.json"))
  expect(cfg.renameWorkspace).toBe(true)
})

test("renameWorkspace=false is honoured", () => {
  writeFileSync(configPath, JSON.stringify({ renameWorkspace: false }), "utf-8")
  const cfg = loadConfig(configPath)
  expect(cfg.renameWorkspace).toBe(false)
  expect(warnings).toHaveLength(0)
})

test("non-boolean renameWorkspace warns and falls back to default", () => {
  writeFileSync(configPath, JSON.stringify({ renameWorkspace: "yes" }), "utf-8")
  const cfg = loadConfig(configPath)
  expect(cfg.renameWorkspace).toBe(true)
  expect(
    warnings.some(
      (w) =>
        w.includes("config.renameWorkspace ignored") &&
        w.includes("expected boolean, got string"),
    ),
  ).toBe(true)
})
