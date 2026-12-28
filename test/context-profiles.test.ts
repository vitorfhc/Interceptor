import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  closedContextLine,
  closedContexts,
  contextsOpenLockName,
  findContextProfiles,
  focusKeeper,
  reconnectGraceMs,
  logEntries,
  pickContextProfile,
  readLevelDbValue,
  runContextsOpen,
  snappyUncompress,
  waitForContext,
  MIN_POLL_MS,
  type ContextProfile,
  type FocusControl,
} from "../cli/lib/context-profiles"
import { REPAIR_BROWSERS, inSandbox } from "../cli/lib/extension-repair"
import { reopenCommand } from "../daemon/outbound-routing"
import { LEGACY_DEVELOPMENT_EXTENSION_ID, STORE_EXTENSION_ID } from "../shared/extension-identity"

// `contexts open` finds the profile that holds a context in the extension's
// chrome.storage.local, a LevelDB. These two files were written by Chrome for
// Testing 156: contextId "fixture-ctx" was flushed into the table (snappy
// blocks), then renamed to "renamed-ctx" in the log that followed.
const CHROME_TABLE_000005_LDB_GZ_B64 =
  "H4sICHblG2sCAzAwMDAwNS5sZGIA7dzPa9NnAMfx56lJm6S1WlHKkFUIHsZQl6TfmeQ28CBehgxhIMKgtv4Af5bIuttEHYIgeBk4" +
  "BsMNFDzMCWIPImhPQ8fA80DwvMHmWC8O1G9ATBP1L3he4fXA09JDe3z3gc+fS1OtMLF6//FjnbmFzq7ZOBSKcbZ64PBC59T83Nb9" +
  "nYVqGL+xNHXg8JEjc/NxtLipFKoLz2MAAABS8F4MAgAAAFLxLAYFAAAACgAAAFAAAACAAgAAABQAAACgAACAt/o0hj31Znt7u12b" +
  "rjdq9Xo15J/YPR99s3Pjg6WpbOWidyUUY8GiNwAAJOO6f+MBAICHfAAAQAEAAAAKAAAAUAAAAIACAAAAFAAApO7Byj3vWtbMenve" +
  "92du3R7c8y7b8wYAgKTY8wYAAK/4AACAAgAAABQAAACgAAAAAAUAAAAoAABI3so971qrPd3q7XnviP98MLjnXbLnDQAASbHnDQAA" +
  "XvEBAAAFAAAAKAAAAEABAAAACgAAAFAAAJC8vj3vZlbLenvelw+deTS45z1izxsAAJJizxsAALziAwAACgAAAFAAAACAAgAAABQA" +
  "AACgAAAgeX173h+3mtO9Pe8Pf/rtzuCe97A9bwAASIo9bwAA8IoPAAAoAAAAQAEAAAAKAAAAUAAAAIACAIDk9e15Z9NZ1tvzni9e" +
  "fGPPu2jPGwAAkmLPGwAAvOIDAAAKAAAAUAAAAIACAAAAFAAAAKAAACB5fXvejVa91tvz3v3Z0O7BPe+CPW8AAEiKPW8AAPCKDwAA" +
  "KAAAAEABAAAACgAAAFAAAACAAgCA5PXtedcbze29Pe8vptZMDO55r7LnDQAASbHnDQAAXvEBAAAFAAAAKAAAAEABAAAACgAAAFAA" +
  "AJC8FXvejXa7mdV6e97nOp9UwprKifnjM3O7ZmP3e/mnemLrl0frM18de/2D4eDyj5XXX9z798ovZ4e2hPHCqwnw0VCO6/9ajGF8" +
  "ePWGUCmvX/t0MT5cfH8ylMuTpft/DzUmQyjl10vXCt3rSH598rjYvQ7n15vfjnSvxfx6+vdS91rIr4/OVeLk2vLwwfiiHEtX7o4W" +
  "1xUKJyfWjT39b2xz3Pb9hvw32ZKfHfnZm5+T+Tmfnx/yczs/v+an+zvHqz9f3vfd8ljp2vLY9Vd/4Ts/n///9YXNp3b+8RIIW1j+" +
  "hjsDAA=="
const CHROME_LOG_000004_LOG_GZ_B64 =
  "H4sICHblG2sCAzAwMDAwNC5sb2cA7dAxSgMwAEDR1ogg2AsoCBYchRZR6RGEbK4uohUErVA6dIvg5ujoniVL7+AVvECukU2KZ3DK" +
  "e/Av8G9vng5b2jkY/Blu23t8en6eLzffx+M1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPSgxpJbCkYAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAA0LUaS24pGAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABA12osuaVgBAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAABdq7HkloIRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHStxpJbCkYAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0LUaS24pGAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABA12osuaVgBAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABdq7HkloIRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHStxpJbCkYAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0LUaS24pGAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABA12osuaVgBAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABdq7HkloIRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHStxpJbCkYA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0LUaS24pGAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABA194/P742" +
  "J7tGAAAAAAAAAAD8s+nV7HI2m5xPzy8uJuPJz9Hb6WA4GvwZbtu/f12s5uvV9cNovJwv7l7mD2f3q/X4F3WOm+7ioQcA"
const unpack = (b64: string) => Bun.gunzipSync(Buffer.from(b64, "base64"))

let root: string
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ctx-profiles-"))
  // Every browser points at an empty folder unless a test fills it: the real
  // profiles on the machine running the tests are never read.
  for (const b of REPAIR_BROWSERS) {
    saved[b.overrideEnv] = process.env[b.overrideEnv]
    process.env[b.overrideEnv] = join(root, b.key)
  }
})
afterEach(() => {
  for (const b of REPAIR_BROWSERS) {
    if (saved[b.overrideEnv] === undefined) delete process.env[b.overrideEnv]
    else process.env[b.overrideEnv] = saved[b.overrideEnv]
  }
  rmSync(root, { recursive: true, force: true })
})

function db(files: Record<string, Uint8Array>): string {
  const dir = mkdtempSync(join(root, "db-"))
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes)
  return dir
}

/** A one-record LevelDB log holding one write batch (puts, or deletes with value null). */
function logFile(seq: number, ops: Array<[string, string | null]>): Uint8Array {
  const body: number[] = []
  const u32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]
  body.push(...u32(seq), 0, 0, 0, 0, ...u32(ops.length))
  for (const [key, value] of ops) {
    body.push(value === null ? 0 : 1, key.length, ...Buffer.from(key, "latin1"))
    if (value !== null) body.push(value.length, ...Buffer.from(value))
  }
  return Uint8Array.from([0, 0, 0, 0, body.length & 255, body.length >>> 8, 1, ...body])
}

function profile(browser: string, profileDir: string, name: string, contextId: string): void {
  const userData = join(root, browser)
  mkdirSync(join(userData, profileDir, "Local Extension Settings", STORE_EXTENSION_ID), { recursive: true })
  let state: { profile: { info_cache: Record<string, { name: string }> } } = { profile: { info_cache: {} } }
  try { state = JSON.parse(require("node:fs").readFileSync(join(userData, "Local State"), "utf8")) } catch {}
  state.profile.info_cache[profileDir] = { name }
  writeFileSync(join(userData, "Local State"), JSON.stringify(state))
  writeFileSync(join(userData, profileDir, "Local Extension Settings", STORE_EXTENSION_ID, "000003.log"), logFile(1, [["contextId", JSON.stringify(contextId)]]))
}

describe("reading Chrome's extension storage", () => {
  test("the newest value wins across the table and the log", () => {
    const dir = db({ "000005.ldb": unpack(CHROME_TABLE_000005_LDB_GZ_B64), "000004.log": unpack(CHROME_LOG_000004_LOG_GZ_B64) })
    expect(readLevelDbValue(dir, "contextId")).toBe('"renamed-ctx"')
  })

  test("a snappy-compressed table alone", () => {
    expect(readLevelDbValue(db({ "000005.ldb": unpack(CHROME_TABLE_000005_LDB_GZ_B64) }), "contextId")).toBe('"fixture-ctx"')
  })

  test("a record that spans many 32 KiB log blocks", () => {
    const entries = logEntries(new Uint8Array(unpack(CHROME_LOG_000004_LOG_GZ_B64)))
    expect(entries.find((e) => e.key === "filler")?.value?.length).toBeGreaterThan(500_000)
  })

  test("a later deletion means no id", () => {
    const dir = db({ "000005.ldb": unpack(CHROME_TABLE_000005_LDB_GZ_B64), "000009.log": logFile(1_000_000, [["contextId", null]]) })
    expect(readLevelDbValue(dir, "contextId")).toBeNull()
  })

  test("an older log does not override a newer table entry", () => {
    const dir = db({ "000005.ldb": unpack(CHROME_TABLE_000005_LDB_GZ_B64), "000001.log": logFile(1, [["contextId", '"stale"']]) })
    expect(readLevelDbValue(dir, "contextId")).toBe('"fixture-ctx"')
  })

  test("a damaged file is skipped, a missing folder reads as no id", () => {
    const dir = db({ "000005.ldb": Uint8Array.from([1, 2, 3]), "000006.log": logFile(7, [["contextId", '"ok"']]) })
    expect(readLevelDbValue(dir, "contextId")).toBe('"ok"')
    expect(readLevelDbValue(join(root, "nope"), "contextId")).toBeNull()
  })

  test("snappy literals and overlapping copies", () => {
    // "abcabcabcabcX": literal "abc", copy offset 3 length 9 (1-byte-offset form), literal "X".
    const src = Uint8Array.from([13, 2 << 2, 97, 98, 99, 1 | ((9 - 4) << 2), 3, 0, 88])
    expect(new TextDecoder().decode(snappyUncompress(src))).toBe("abcabcabcabcX")
    expect(() => snappyUncompress(Uint8Array.from([4, 1 | (0 << 2), 9]))).toThrow()
  })
})

describe("which profile holds a context", () => {
  test("finds each profile's id with the browser's profile name", () => {
    profile("chrome", "Profile 1", "Work", "work")
    profile("chrome", "Profile 2", "Test", "test")
    profile("brave", "Default", "Brave", "brave-main")
    const found = findContextProfiles().map((p) => `${p.browser.key}/${p.profileDir}/${p.profileName}=${p.contextId}`).sort()
    expect(found).toEqual(["brave/Default/Brave=brave-main", "chrome/Profile 1/Work=work", "chrome/Profile 2/Test=test"])
    expect(findContextProfiles("brave").map((p) => p.contextId)).toEqual(["brave-main"])
  })

  test("one unreadable profile does not hide the browser's other profiles", () => {
    profile("chrome", "Profile 1", "Work", "work")
    profile("chrome", "Profile 2", "Test", "test")
    const locked = join(root, "chrome", "Profile 1", "Local Extension Settings", STORE_EXTENSION_ID)
    chmodSync(locked, 0o000)
    try {
      const blocked: unknown[] = []
      expect(findContextProfiles(undefined, blocked as never).map((p) => p.contextId)).toEqual(["test"])
      expect(blocked.length).toBe(1)
    } finally {
      chmodSync(locked, 0o755)
    }
  })

  test("a profile the browser no longer lists is not offered", () => {
    profile("chrome", "Profile 1", "Work", "work")
    mkdirSync(join(root, "chrome", "Profile 9", "Local Extension Settings", STORE_EXTENSION_ID), { recursive: true })
    writeFileSync(join(root, "chrome", "Profile 9", "Local Extension Settings", STORE_EXTENSION_ID, "000003.log"), logFile(1, [["contextId", '"ghost"']]))
    expect(findContextProfiles().map((p) => p.contextId)).toEqual(["work"])
  })

  test("pick: one match, two matches, none", () => {
    profile("chrome", "Profile 1", "Work", "work")
    profile("brave", "Default", "Brave", "work")
    profile("chrome", "Profile 2", "Test", "test")
    const all = findContextProfiles()
    expect((pickContextProfile("test", all) as { profile: ContextProfile }).profile.profileDir).toBe("Profile 2")
    expect((pickContextProfile("work", all) as { error: string }).error).toMatch(/more than one profile.*--browser/)
    expect((pickContextProfile("gone", all) as { error: string }).error).toMatch(/no browser profile holds context 'gone'.*test = Google Chrome profile "Test"/)
  })
})

describe("listing closed contexts", () => {
  const list = (connected: string[], graceMs = 0) => closedContexts(connected, [], () => graceMs).map(closedContextLine)

  test("each context that is not connected is marked closed, with the command that reopens it", () => {
    profile("chrome", "Profile 1", "Work", "work")
    profile("chrome", "Profile 2", "Home", "home laptop")
    expect(list(["work", "cdp:9222"])).toEqual([`home laptop  CLOSED (Google Chrome profile "Home"), reopen it: ${reopenCommand("home laptop")}`])
    expect(list([])).toHaveLength(2)
    expect(list(["work", "home laptop"])).toEqual([])
  })

  test("while a running browser may still be reconnecting, the context is not called closed", () => {
    profile("chrome", "Profile 1", "Work", "work")
    expect(list([], 3_000)[0]).toContain("CLOSED")
    expect(list([], 20_000)).toEqual([`work  RECONNECTING (Google Chrome profile "Work"), wait for it: interceptor contexts open work`])
  })

  test("the old id of an open profile's other extension copy is not a closed context", () => {
    profile("chrome", "Profile 1", "Work", "work")
    const old = join(root, "chrome", "Profile 1", "Local Extension Settings", LEGACY_DEVELOPMENT_EXTENSION_ID)
    mkdirSync(old, { recursive: true })
    writeFileSync(join(old, "000003.log"), logFile(1, [["contextId", JSON.stringify("work-old")]]))
    expect(list(["work"])).toEqual([])
  })

  /** The extension settings Chrome keeps for a profile: a store copy is location 1; a person switching it off adds reason 1. */
  const installed = (profileDir: string, copies: Record<string, number[]>) =>
    writeFileSync(join(root, "chrome", profileDir, "Secure Preferences"), JSON.stringify({ extensions: { settings:
      Object.fromEntries(Object.entries(copies).map(([id, disable_reasons]) => [id, { location: 1, path: `${id}/1`, disable_reasons }])) } }))
  const oldCopy = (profileDir: string, contextId: string) => {
    const dir = join(root, "chrome", profileDir, "Local Extension Settings", LEGACY_DEVELOPMENT_EXTENSION_ID)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "000003.log"), logFile(1, [["contextId", JSON.stringify(contextId)]]))
  }

  test("a closed profile lists only the id of the copy that can come back", () => {
    profile("chrome", "Profile 1", "Work", "work")
    oldCopy("Profile 1", "work-old")
    installed("Profile 1", { [STORE_EXTENSION_ID]: [] }) // the old copy is gone, its storage stayed
    expect(closedContexts([], [], () => 0).map((c) => c.contextId)).toEqual(["work"])
    installed("Profile 1", { [STORE_EXTENSION_ID]: [], [LEGACY_DEVELOPMENT_EXTENSION_ID]: [1] }) // still there, switched off
    expect(closedContexts([], [], () => 0).map((c) => c.contextId)).toEqual(["work"])
    installed("Profile 1", { [LEGACY_DEVELOPMENT_EXTENSION_ID]: [] }) // only the old copy runs
    expect(closedContexts([], [], () => 0).map((c) => c.contextId)).toEqual(["work-old"])
  })

  test("a profile with Interceptor switched off is OFF, with no reopen command", () => {
    profile("chrome", "Profile 1", "Work", "work")
    installed("Profile 1", { [STORE_EXTENSION_ID]: [1] })
    expect(closedContexts([], [], () => 20_000).map((c) => c.state)).toEqual(["off"])
    expect(list([])[0]).toStartWith('work  OFF (Google Chrome profile "Work")')
    expect(list([])[0]).not.toContain("contexts open")
    installed("Profile 1", { [STORE_EXTENSION_ID]: [4] }) // off only for a reload: on again at the next start
    expect(list([])[0]).toContain("CLOSED")
  })

  // The mark macOS 27 puts on a browser's folder; reading past it shows the user an alert.
  test.skipIf(process.platform !== "darwin")("a browser folder macOS protects is named, not read", () => {
    profile("chrome", "Profile 1", "Work", "work")
    profile("brave", "Default", "Brave", "brave-main")
    const mark = Bun.spawnSync(["/usr/bin/xattr", "-w", "com.apple.macl", "x", join(root, "chrome")])
    expect(mark.exitCode, mark.stderr.toString()).toBe(0)
    const blocked: typeof REPAIR_BROWSERS = []
    expect(closedContexts([], blocked, () => 0).map((c) => c.contextId)).toEqual(["brave-main"])
    expect(blocked.map((b) => b.key)).toEqual(["chrome"])
    expect(findContextProfiles().map((p) => p.contextId).sort()).toEqual(["brave-main", "work"]) // contexts open still looks
  })
})

describe("contexts open", () => {
  let openedAt = Number.POSITIVE_INFINITY
  /** `before`: what each poll sees until the open; `after`: from the open on. */
  function run(args: string[], opts: { before?: string[][]; after?: string[][]; fallback?: string; focus?: FocusControl; graceMs?: number; extra?: () => void; lock?: (name: string) => boolean; viaBridge?: (argv: string[], extraEnv: Record<string, string>) => Promise<number | null>; sandboxed?: boolean; skipProfile?: boolean }) {
    if (!opts.skipProfile) profile("chrome", "Profile 1", "Work", "work")
    opts.extra?.()
    openedAt = Number.POSITIVE_INFINITY
    const opened: string[] = []
    const out: string[] = []
    const seq = (list: string[][]) => { let i = 0; return () => list[Math.min(i++, list.length - 1)] ?? [] }
    const before = seq(opts.before ?? [[]])
    const after = seq(opts.after ?? [[]])
    const connected = async () => (openedAt === Number.POSITIVE_INFINITY ? before() : after())
    return runContextsOpen(args, false, opts.fallback, connected, {
      focus: opts.focus ?? null, // never the real front app
      graceMs: opts.graceMs ?? 0,
      viaBridge: opts.viaBridge ?? null, // never the real bridge
      sandboxed: opts.sandboxed ?? false,
      lock: opts.lock ?? (() => true), // never the real state folder
      open: (p) => { opened.push(`${p.browser.key}/${p.profileDir}`); openedAt = Date.now(); return null },
      log: (l) => out.push(l),
      err: (l) => out.push(l),
    }).then((code) => ({ code, opened, out: out.join("\n") }))
  }

  test("opens the profile once and waits until the context connects", async () => {
    const r = await run(["work"], { after: [[], ["work"]] })
    expect(r).toMatchObject({ code: 0, opened: ["chrome/Profile 1"] })
    expect(r.out).toMatch(/context 'work' is back: opened Google Chrome profile "Work"/)
  })

  test("an id that is connected opens nothing", async () => {
    const r = await run(["work"], { before: [["work"]] })
    expect(r).toMatchObject({ code: 0, opened: [] })
  })

  test("a context that reconnects by itself opens nothing", async () => {
    // Its extension was reconnecting (the daemon restarted): the profile is open.
    const r = await run(["work"], { before: [[], [], ["work"]], graceMs: 3_000 })
    expect(r).toMatchObject({ code: 0, opened: [] })
    expect(r.out).toMatch(/came back by itself/)
  })

  test("with no id it uses the --context / INTERCEPTOR_CONTEXT one", async () => {
    const r = await run([], { after: [["work"]], fallback: "work" })
    expect(r).toMatchObject({ code: 0, opened: ["chrome/Profile 1"] })
  })

  // scripts/install.sh sets Interceptor up in these on a Mac, so a context there can close like any other.
  test("a context in Chrome Beta, Dev or Canary is found, listed as closed and opened", async () => {
    const installer = await Bun.file(join(import.meta.dir, "..", "scripts", "install.sh")).text()
    for (const channel of ["Beta", "Dev", "Canary"]) {
      const key = `chrome-${channel.toLowerCase()}`
      const browser = REPAIR_BROWSERS.find((b) => b.key === key)
      expect(browser).toMatchObject({ dirs: { darwin: `Google/Chrome ${channel}` }, bundleId: `com.google.Chrome.${channel.toLowerCase()}` })
      expect(installer).toContain(`echo "$HOME/Library/Application Support/${browser!.dirs.darwin}"`)
      const extra = () => profile(key, "Default", "Person 1", `${key}-ctx`)
      const r = await run([`${key}-ctx`], { after: [[`${key}-ctx`]], extra })
      expect(r).toMatchObject({ code: 0, opened: [`${key}/Default`] })
      expect(closedContexts([], [], () => 0).map((c) => c.contextId)).toContain(`${key}-ctx`)
    }
  })

  test("a context no profile holds opens nothing", async () => {
    const r = await run(["other"], {})
    expect(r.code).toBe(1)
    expect(r.opened).toEqual([])
    expect(r.out).toMatch(/no browser profile holds context 'other'.*work = Google Chrome profile "Work"/)
  })

  test("two profiles of one browser with the same id: --profile picks one, by folder or name", async () => {
    const copy = () => profile("chrome", "Profile 3", "Copy", "work")
    const both = await run(["work"], { extra: copy })
    expect(both.code).toBe(1)
    expect(both.opened).toEqual([])
    expect(both.out).toMatch(/more than one profile.*--profile <dir>/)
    for (const pick of ["Profile 3", "Copy"]) {
      const r = await run(["work", "--profile", pick], { after: [["work"]], extra: copy })
      expect(r).toMatchObject({ code: 0, opened: ["chrome/Profile 3"] })
    }
  })

  test("a context that never connects is reported once, not retried", async () => {
    const r = await run(["work", "--timeout", "300"], {})
    expect(r.code).toBe(1)
    expect(r.opened).toEqual(["chrome/Profile 1"])
    expect(r.out).toMatch(/did not connect within 300 ms\. Do not open it again: run 'interceptor diagnose extension'/)
  })

  test("with no id and one context on this computer, that context is the one", async () => {
    const r = await run([], { after: [["work"]] })
    expect(r).toMatchObject({ code: 0, opened: ["chrome/Profile 1"] })
  })

  test("with no id and several contexts, it names them and opens nothing", async () => {
    const r = await run([], { extra: () => profile("chrome", "Profile 2", "Test", "test") })
    expect(r.code).toBe(1)
    expect(r.opened).toEqual([])
    expect(r.out).toMatch(/name the context to open \(found: (work, test|test, work)\)/)
  })

  test("a daemon that cannot answer opens nothing", async () => {
    profile("chrome", "Profile 1", "Work", "work")
    const out: string[] = []
    const opened: string[] = []
    const code = await runContextsOpen(["work"], false, undefined, async () => { throw new Error("connection refused") }, {
      focus: null, graceMs: 0, viaBridge: null, sandboxed: false, lock: () => true,
      open: (p) => { opened.push(p.profileDir); return null },
      log: (l) => out.push(l), err: (l) => out.push(l),
    })
    expect(code).toBe(1)
    expect(opened).toEqual([])
    expect(out.join("\n")).toMatch(/could not ask the daemon .*connection refused.*nothing was opened/)
  })

  test("a --profile that matches nothing says only that profile was searched", async () => {
    const r = await run(["work", "--profile", "Nope"], {})
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/searched only --profile "Nope"; drop it to search every profile/)
  })

  test("a second command opening the same context waits for the first, and never opens it too", async () => {
    const lockNames: string[] = []
    const r = await run(["work"], { before: [[], [], ["work"]], lock: (name) => { lockNames.push(name); return false } })
    expect(r).toMatchObject({ code: 0, opened: [] })
    expect(r.out).toMatch(/another command opened/)
    expect(lockNames).toEqual([contextsOpenLockName("work")])
  })

  test("contexts whose names differ only in punctuation get their own locks", () => {
    expect(contextsOpenLockName("a/b")).not.toBe(contextsOpenLockName("a:b"))
    expect(contextsOpenLockName("a/b")).toMatch(/^contexts-open-[0-9a-f]{32}$/)
  })

  test("a context that came back between the last poll and the lock is not opened again", async () => {
    // The other command opened the profile, saw it connect and gave the lock back.
    const r = await run(["work"], { before: [[], ["work"]], lock: () => true })
    expect(r).toMatchObject({ code: 0, opened: [] })
    expect(r.out).toMatch(/context 'work' came back .*nothing opened/)
  })

  test("a daemon that stops answering once the lock is taken opens nothing", async () => {
    profile("chrome", "Profile 1", "Work", "work")
    const out: string[] = []
    const opened: string[] = []
    let locked = false
    const code = await runContextsOpen(["work"], false, undefined, async () => { if (locked) throw new Error("connection refused"); return [] }, {
      focus: null, graceMs: 0, viaBridge: null, sandboxed: false, lock: () => (locked = true),
      open: (p) => { opened.push(p.profileDir); return null },
      log: (l) => out.push(l), err: (l) => out.push(l),
    })
    expect(code).toBe(1)
    expect(opened).toEqual([])
    expect(out.join("\n")).toMatch(/could not ask the daemon whether context 'work' came back .*nothing was opened/)
  })

  test("with no lock to be had, nothing is opened", async () => {
    const r = await run(["work"], { lock: () => { throw new Error("EACCES: permission denied") } })
    expect(r).toMatchObject({ code: 1, opened: [] })
    expect(r.out).toMatch(/could not take the lock .*EACCES.*nothing was opened/)
  })

  test("a daemon that stops answering during the reconnect wait opens nothing", async () => {
    profile("chrome", "Profile 1", "Work", "work")
    const out: string[] = []
    const opened: string[] = []
    let calls = 0
    const code = await runContextsOpen(["work"], false, undefined, async () => { if (calls++ === 0) return []; throw new Error("the daemon did not answer") }, {
      focus: null, graceMs: 3_000, viaBridge: null, sandboxed: false, lock: () => true,
      open: (p) => { opened.push(p.profileDir); return null },
      log: (l) => out.push(l), err: (l) => out.push(l),
    })
    expect(code).toBe(1)
    expect(opened).toEqual([])
    expect(out.join("\n")).toMatch(/could not ask the daemon whether context 'work' reconnected .*did not answer.*nothing was opened/)
  })

  test("after the open, a poll that fails only means the context is not back yet", async () => {
    profile("chrome", "Profile 1", "Work", "work")
    let opened = false
    let polls = 0
    const code = await runContextsOpen(["work"], false, undefined, async () => {
      if (!opened) return []
      if (polls++ === 0) throw new Error("the daemon did not answer")
      return ["work"]
    }, {
      focus: null, graceMs: 0, viaBridge: null, sandboxed: false, lock: () => true,
      open: () => { opened = true; return null },
      log: () => {}, err: () => {},
    })
    expect(code).toBe(0)
  })

  test("a profile whose name starts with dashes can still be picked by name", async () => {
    const r = await run(["work", "--profile", "--Work"], { after: [["work"]], extra: () => profile("chrome", "Profile 3", "--Work", "work") })
    expect(r).toMatchObject({ code: 0, opened: ["chrome/Profile 3"] })
  })

  test("a browser whose data this process cannot read is asked through the bridge, with the same flags", async () => {
    const asked: string[][] = []
    const chromeDir = join(root, "chrome", "Profile 1", "Local Extension Settings", STORE_EXTENSION_ID)
    const r = await run(["work", "--timeout", "500"], {
      viaBridge: async (argv) => { asked.push(argv); return 0 },
      extra: () => chmodSync(chromeDir, 0o000),
    })
    chmodSync(chromeDir, 0o755)
    expect(asked).toEqual([["contexts", "open", "work", "--timeout", "500"]])
    expect(r).toMatchObject({ code: 0, opened: [] })
  })

  test("from a sandbox the bridge opens the profile, since `open` drops its name there", async () => {
    const asked: string[][] = []
    const r = await run(["work"], { sandboxed: true, viaBridge: async (argv) => { asked.push(argv); return 0 } })
    expect(asked).toEqual([["contexts", "open", "work"]])
    expect(r).toMatchObject({ code: 0, opened: [] })
  })

  test("from a sandbox with no bridge nothing is opened, so no profile picker shows", async () => {
    const r = await run(["work"], { sandboxed: true, viaBridge: async () => null })
    expect(r).toMatchObject({ code: 1, opened: [] })
    expect(r.out).toMatch(/cannot open Google Chrome profile "Work" from a macOS sandbox.*nothing was opened.*: interceptor contexts open work$/)
  })

  test.if(process.platform === "darwin")("a sandboxed process knows it is one", () => {
    const code = `console.log((await import(${JSON.stringify(join(import.meta.dir, "../cli/lib/extension-repair"))})).inSandbox())`
    const said = (command: string[]) => Bun.spawnSync(command).stdout.toString().trim()
    // Run from a sandboxed shell, both are true.
    expect(said([process.execPath, "-e", code])).toBe(String(inSandbox()))
    expect(said(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", process.execPath, "-e", code])).toBe("true")
  })

  test("from a sandbox an id that starts with dashes reaches the bridge child as a setting, not as a flag", async () => {
    const asked: unknown[] = []
    await run([], { sandboxed: true, fallback: "--work", viaBridge: async (...a) => { asked.push(a); return 0 } })
    expect(asked).toEqual([[["contexts", "open"], { INTERCEPTOR_CONTEXT: "--work" }]])
  })

  /** runViaBridge in a sandbox with `rule`; the bridge is played by a server on its socket that runs the shell command it is sent. */
  async function sandboxedCaller(rule: string): Promise<{ out: string; err: string }> {
    const script = join(root, "caller.ts")
    writeFileSync(script, `
      if (process.argv.at(-1) === "child") {
        await Bun.sleep(1_000)
        console.log(["CHROME_USER_DATA", "WS_TOKEN", "CONTEXT"].map((k) => process.env["INTERCEPTOR_" + k]).join(", "))
        process.exit(7)
      }
      const { runViaBridge } = await import(${JSON.stringify(join(import.meta.dir, "../cli/lib/extension-repair"))})
      console.log("exit " + await runViaBridge([${JSON.stringify(script)}, "child"], { INTERCEPTOR_CONTEXT: "--work" }))`)
    const server = Bun.listen({
      unix: join(root, "interceptor-bridge.sock"),
      socket: {
        data(socket, chunk) {
          const { action } = JSON.parse(chunk.subarray(4).toString())
          const host = { shell: (command: string, args: string[]) => ({ stdout: Bun.spawnSync([command, ...args]).stdout.toString() }) }
          const body = Buffer.from(JSON.stringify({ result: { data: { result: new Function("host", `return ${action.jsc}`)(host) } } }))
          const head = Buffer.alloc(4)
          head.writeUInt32LE(body.length)
          socket.write(Buffer.concat([head, body]))
        },
      },
    })
    try {
      const caller = Bun.spawn(["/usr/bin/sandbox-exec", "-p", `(version 1)(allow default)${rule}`, process.execPath, script], {
        env: { ...process.env, HOME: root, INTERCEPTOR_BRIDGE_RUNTIME_DIR: root, INTERCEPTOR_CHROME_USER_DATA: "/some folder", INTERCEPTOR_WS_TOKEN: "secret", INTERCEPTOR_CONTEXT: "other" },
        stderr: "pipe",
      })
      const [out, err] = await Promise.all([new Response(caller.stdout).text(), new Response(caller.stderr).text()])
      return { out: out.trim(), err }
    } finally {
      server.stop(true)
    }
  }

  test.if(process.platform === "darwin")("a sandbox that blocks signals still gets the bridge child's whole answer, and the child its caller's settings but no token", async () => {
    expect(await sandboxedCaller("(deny signal)")).toEqual({ out: "/some folder, , --work\nexit 7", err: "" })
  })

  test.if(process.platform === "darwin")("a sandbox that cannot read the bridge child's answer says so", async () => {
    mkdirSync(join(root, ".interceptor"))
    const r = await sandboxedCaller(`(deny file-read* (subpath ${JSON.stringify(realpathSync(join(root, ".interceptor")))}))`)
    expect(r.out).toBe("exit 1")
    expect(r.err).toMatch(/could not be read from here, so its outcome is unknown/)
  })

  test("a launch that fails after it starts is reported as a failed open", async () => {
    profile("chrome", "Profile 1", "Work", "work")
    const out: string[] = []
    const code = await runContextsOpen(["work"], false, undefined, async () => [], {
      focus: null,
      graceMs: 0,
      viaBridge: null,
      sandboxed: false,
      lock: () => true,
      open: async () => "ENOENT: no such file or directory, posix_spawn '/usr/bin/google-chrome'",
      log: (l) => out.push(l),
      err: (l) => out.push(l),
    })
    expect(code).toBe(1)
    expect(out.join("\n")).toMatch(/could not open Google Chrome profile "Work": ENOENT/)
  })

  test("bad flags are refused before anything opens", async () => {
    for (const args of [["work", "--bogus"], ["work", "--browser", "netscape"], ["work", "--timeout", "0"], ["work", "--timeout", "Infinity"], ["work", "--timeout", "1e3"], ["work", "--timeout", "0x10"], ["work", "--timeout", "10s"], ["work", "--timeout", "9".repeat(309)], ["a", "b"], ["work", "--timeout"], ["work", "--profile"], ["work", "--browser", "--json"]]) {
      const r = await run(args, {})
      expect(r.code).toBe(1)
      expect(r.opened).toEqual([])
    }
  })

  test("the app in front goes back in front when the browser takes it", async () => {
    const term = { pid: 10, bundleId: "dev.term", name: "Term" }
    const chrome = { pid: 20, bundleId: "com.google.Chrome", name: "Google Chrome" }
    const restored: number[] = []
    // The browser comes forward right after the open.
    const focus: FocusControl = {
      front: () => (restored.length === 0 && Date.now() > openedAt ? chrome : term),
      restore: (app) => { restored.push(app.pid); return true },
    }
    const r = await run(["work"], { after: [[], ["work"]], focus })
    expect(restored).toEqual([10])
    expect(r.out).toMatch(/Google Chrome came forward; Term is back in front/)
  })

  test("nothing is restored when the browser stays behind, or when it was in front already", async () => {
    for (const before of [{ pid: 10, bundleId: "dev.term" }, { pid: 20, bundleId: "com.google.Chrome" }]) {
      const restored: number[] = []
      const r = await run(["work"], { after: [[], ["work"]], focus: { front: () => before, restore: (app) => { restored.push(app.pid); return true } } })
      expect(restored).toEqual([])
      expect(r.out).not.toMatch(/came forward/)
    }
  })
})

describe("waiting for a context", () => {
  test("each poll gets only the time left, so a slow answer cannot run past the deadline", async () => {
    const asked: number[] = []
    const started = Date.now()
    const back = await waitForContext("work", 300, async (ms) => {
      asked.push(ms ?? Number.POSITIVE_INFINITY)
      await new Promise((r) => setTimeout(r, Math.min(ms ?? 0, 120)))
      return []
    }, 50)
    expect(back).toBe(false)
    expect(asked.length).toBeGreaterThan(1)
    expect(Math.max(...asked)).toBeLessThanOrEqual(300)
    expect(Math.min(...asked)).toBeGreaterThanOrEqual(MIN_POLL_MS)
    expect(asked.every((ms, i) => i === 0 || ms < asked[i - 1])).toBe(true)
    expect(Date.now() - started).toBeLessThan(450)
  })

  test("an answer that names the context after the deadline does not count", async () => {
    let polls = 0
    const back = await waitForContext("work", 200, async (ms) => {
      polls++
      await new Promise((r) => setTimeout(r, (ms ?? 0) + 30)) // a daemon slower than the probe's own limit
      return ["work"]
    }, 50)
    expect(back).toBe(false)
    expect(polls).toBe(1)
  })

  test("no poll starts with less than the least poll time left", async () => {
    let polls = 0
    expect(await waitForContext("work", MIN_POLL_MS - 1, async () => { polls++; return ["work"] })).toBe(false)
    expect(polls).toBe(0)
  })
})

describe("how long contexts open waits for a reconnect first", () => {
  const now = 1_000_000
  test("not at all when the browser is not running: nothing can be reconnecting", () => {
    expect(reconnectGraceMs(false, now - 1_000, now)).toBe(0)
  })
  test("until the daemon has been up for the whole reconnect backoff", () => {
    expect(reconnectGraceMs(true, now - 2_000, now)).toBe(38_000)
    expect(reconnectGraceMs(true, now + 5_000, now)).toBe(40_000) // a clock step never waits longer
  })
  test("a few seconds once the daemon is old, or when its start is unknown", () => {
    expect(reconnectGraceMs(true, now - 600_000, now)).toBe(3_000)
    expect(reconnectGraceMs(true, null, now)).toBe(3_000)
    expect(reconnectGraceMs(true, Number.NaN, now)).toBe(3_000)
  })
})

describe("the focus keeper never fights the person", () => {
  const term = { pid: 10, bundleId: "dev.term", name: "Term" }
  const chrome = { pid: 20, bundleId: "com.google.Chrome" }
  const other = { pid: 30, bundleId: "dev.notes" }
  function keeper(fronts: Array<typeof term | typeof chrome>, restoreWorks = true, clock = { t: 0 }) {
    let i = 0
    const restored: number[] = []
    const focus: FocusControl = { front: () => fronts[Math.min(i++, fronts.length - 1)], restore: (app) => { restored.push(app.pid); return restoreWorks } }
    return { k: focusKeeper(focus, "com.google.Chrome", () => clock.t), restored, clock }
  }

  test("at most twice, however often the browser comes forward", () => {
    const { k, restored } = keeper([term, chrome])
    for (let n = 0; n < 6; n++) k.check()
    expect(restored).toEqual([10, 10])
    expect(k.watching).toBe(false)
  })

  test("a restore that fails is not tried again", () => {
    const { k, restored } = keeper([term, chrome], false)
    for (let n = 0; n < 4; n++) k.check()
    expect(restored).toEqual([10])
    expect(k.state).toBe("lost")
  })

  test("not after the first seconds: a person who picks the browser keeps it", () => {
    const { k, restored, clock } = keeper([term, chrome])
    clock.t = 60_000
    k.check()
    expect(restored).toEqual([])
    expect(k.watching).toBe(false)
  })

  test("the first seconds count from when the open returned, not from before it", () => {
    const { k, restored, clock } = keeper([term, chrome])
    clock.t = 10_000 // a slow launch
    k.started()
    k.check()
    expect(restored).toEqual([10])
  })

  test("not once the person moved to another app", () => {
    const { k, restored } = keeper([term, other, chrome])
    k.check()
    k.check()
    expect(restored).toEqual([])
  })
})
