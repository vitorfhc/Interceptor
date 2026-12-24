// `interceptor contexts` lists the connected contexts and, marked CLOSED, the
// ones whose browser profile is closed. Runs a real daemon under an isolated
// temp dir and port pair, with a fake extension and made-up browser profiles.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { spawn } from "bun"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { REPAIR_BROWSERS } from "../cli/lib/extension-repair"
import { STORE_EXTENSION_ID } from "../shared/extension-identity"
import { captureShell } from "./helpers/shell-capture"

const TEMP = mkdtempSync(join(tmpdir(), "interceptor-list-"))
const WS_PORT = 38442
const ENV = {
  ...process.env,
  INTERCEPTOR_TEMP: TEMP,
  INTERCEPTOR_WS_PORT: String(WS_PORT),
  INTERCEPTOR_IPC_PORT: "38441",
  ...Object.fromEntries(REPAIR_BROWSERS.map((b) => [b.overrideEnv, join(TEMP, b.key)])), // never the real profiles
}
const LOG = join(TEMP, "interceptor.log")
const running: Array<ReturnType<typeof spawn>> = []
const log = () => existsSync(LOG) ? readFileSync(LOG, "utf-8") : ""

async function waitFor(what: string, pred: () => boolean) {
  for (const end = Date.now() + 15_000; !pred();) {
    if (Date.now() > end) throw new Error(`${what}; log:\n${log()}`)
    await Bun.sleep(50)
  }
}
function contexts(...args: string[]) {
  const r = captureShell(process.execPath, ["run", "cli/index.ts", "contexts", ...args], { env: ENV, timeout: 30_000 })
  expect(r.status).toBe(0)
  return r.stdout.trim()
}
/** A profile whose extension storage holds `contextId`: a LevelDB log with one put. */
function profile(dir: string, name: string, contextId: string) {
  const value = Buffer.from(JSON.stringify(contextId))
  const body = [1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 9, ...Buffer.from("contextId"), value.length, ...value]
  const storage = join(TEMP, "chrome", dir, "Local Extension Settings", STORE_EXTENSION_ID)
  mkdirSync(storage, { recursive: true })
  writeFileSync(join(storage, "000003.log"), Uint8Array.from([0, 0, 0, 0, body.length, 0, 1, ...body]))
  return [dir, { name }]
}

beforeAll(async () => {
  const cache = Object.fromEntries([profile("Profile 1", "Work", "work"), profile("Profile 2", "Home", "home")])
  writeFileSync(join(TEMP, "chrome", "Local State"), JSON.stringify({ profile: { info_cache: cache } }))
  running.push(spawn({ cmd: ["bun", "run", "daemon/index.ts", "--", "--standalone"], env: ENV, stdin: "ignore", stdout: "ignore", stderr: "ignore" }))
  await waitFor("the isolated daemon never became ready", () => existsSync(join(TEMP, "interceptor.pid")) && (process.platform === "win32" || existsSync(join(TEMP, "interceptor.sock"))))
})
afterAll(async () => {
  for (const p of running.reverse()) { p.kill("SIGTERM"); await p.exited }
  rmSync(TEMP, { recursive: true, force: true })
})

// Windows cannot tell that no browser runs, so there a fresh daemon's contexts read RECONNECTING.
test.skipIf(process.platform === "win32")("contexts marks what is closed, and keeps connected ids and --json as they were", async () => {
  const closed = (id: string, name: string) => `${id}  CLOSED (Google Chrome profile "${name}"), reopen it: interceptor contexts open ${id}`
  expect(contexts().split("\n")).toEqual(["no browser contexts connected", closed("work", "Work"), closed("home", "Home")])
  expect(contexts("--json")).toBe("[]")

  running.push(spawn({ cmd: ["bun", "run", "test/fixtures/fake-extension.ts"], env: { ...ENV, FAKE_EXT_WS_PORT: String(WS_PORT), FAKE_EXT_CONTEXT: "work", FAKE_EXT_VERSION: "0.0.0-fake" }, stdout: "ignore", stderr: "ignore" }))
  await waitFor("the fake extension never registered", () => log().includes("ws extension registered [context: work]"))
  expect(contexts().split("\n")).toEqual(["work", closed("home", "Home")])
  expect(contexts("--json")).toBe('["work"]')
  expect(JSON.parse(contexts("--verbose", "--json")).map((c: { contextId: string; state: string }) => [c.contextId, c.state])).toEqual([["work", "connected"], ["home", "closed"]])
})
