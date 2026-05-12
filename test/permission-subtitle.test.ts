import { test, expect } from "bun:test"
import { permissionSubtitle, PERMISSION_SUBTITLE_MAX } from "../src/index"

test("prefers explicit title when present", () => {
  expect(
    permissionSubtitle({
      title: "Edit src/foo.ts",
      permission: "edit",
      patterns: ["src/foo.ts"],
    }),
  ).toBe("Edit src/foo.ts")
})

test("ignores empty/whitespace title and falls through", () => {
  expect(
    permissionSubtitle({
      title: "   ",
      permission: "bash",
      patterns: ["ls -la"],
    }),
  ).toBe("ls -la")
})

// Real-world bash payload that previously rendered as "bash":
// shell.ts calls ctx.ask({ permission: "bash", patterns, always, metadata: {} })
test("surfaces the actual shell command instead of the bare tool name", () => {
  expect(
    permissionSubtitle({
      permission: "bash",
      patterns: ["git push origin main"],
      always: ["git *"],
      metadata: {},
    }),
  ).toBe("git push origin main")
})

test("handles singular `pattern` as a string (older SDK shape)", () => {
  expect(
    permissionSubtitle({
      permission: "bash",
      pattern: "rm -rf node_modules",
      metadata: {},
    }),
  ).toBe("rm -rf node_modules")
})

test("handles singular `pattern` as an array", () => {
  expect(
    permissionSubtitle({
      permission: "bash",
      pattern: ["", "  ", "make build"],
    }),
  ).toBe("make build")
})

test("annotates permission with metadata hint when no patterns are present", () => {
  expect(
    permissionSubtitle({
      permission: "external_directory",
      patterns: [],
      metadata: { path: "/Users/me/secret" },
    }),
  ).toBe("external_directory: /Users/me/secret")
})

test("metadata hint walks into array values too", () => {
  expect(
    permissionSubtitle({
      permission: "external_directory",
      metadata: { paths: ["", "/etc/hosts"] },
    }),
  ).toBe("external_directory: /etc/hosts")
})

test("falls back to bare permission when nothing else is available", () => {
  expect(permissionSubtitle({ permission: "webfetch" })).toBe("webfetch")
})

test("returns 'command' when the payload is unrecognisable", () => {
  expect(permissionSubtitle({})).toBe("command")
  expect(permissionSubtitle(null)).toBe("command")
  expect(permissionSubtitle(undefined)).toBe("command")
})

test("truncates absurdly long commands with an ellipsis", () => {
  const long = "echo " + "x".repeat(PERMISSION_SUBTITLE_MAX * 2)
  const out = permissionSubtitle({ permission: "bash", patterns: [long] })
  expect(out.length).toBe(PERMISSION_SUBTITLE_MAX)
  expect(out.endsWith("…")).toBe(true)
  expect(out.startsWith("echo xxx")).toBe(true)
})

test("does not touch commands within the length budget", () => {
  const cmd = "ls -la"
  expect(permissionSubtitle({ permission: "bash", patterns: [cmd] })).toBe(cmd)
})

test("ignores non-string entries in patterns array", () => {
  expect(
    permissionSubtitle({
      permission: "bash",
      patterns: [null, 42, "ok command"],
    }),
  ).toBe("ok command")
})
