import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { handleSessionActions } from "../extension/src/background/capabilities/sessions"
import { handleTabActions } from "../extension/src/background/capabilities/tabs"
import { handleWindowActions } from "../extension/src/background/capabilities/windows"
import { namedGroups } from "../extension/src/background/tab-group"

// `sessions restore <id>` must not change what the person is looking at.
// chrome.sessions.restore makes the restored tab the active tab of its window,
// so the default reopens the entry's pages as background tabs in the caller's
// group and only `--activate` (action.active) reaches the browser's own restore.

const g = globalThis as unknown as { chrome?: unknown }
let savedChrome: unknown

type Calls = {
  restored: string[]
  created: Record<string, unknown>[]
  updated: Array<[number, Record<string, unknown>]>
  sessionSet: Record<string, unknown>[]
}

const RECENT = [
  { lastModified: 3, tab: { sessionId: "11", url: "https://a.example/", title: "A" } },
  {
    lastModified: 2,
    window: {
      sessionId: "20",
      tabs: [
        { sessionId: "21", url: "https://w1.example/" },
        { sessionId: "22", url: "https://w2.example/" },
      ],
    },
  },
]

function installChrome(): Calls {
  const calls: Calls = { restored: [], created: [], updated: [], sessionSet: [] }
  const session: Record<string, unknown> = {}
  let nextTabId = 100
  g.chrome = {
    sessions: {
      getRecentlyClosed: async () => RECENT,
      restore: async (id: string) => { calls.restored.push(id); return { lastModified: 9, tab: { id: 7, active: true } } },
    },
    windows: {
      getAll: async () => [{ id: 1, focused: true, type: "normal" }],
      get: async (id: number) => ({ id, type: "normal" }),
    },
    tabs: {
      create: async (props: Record<string, unknown>) => {
        calls.created.push(props)
        return { id: nextTabId++, url: props.url, windowId: 1 }
      },
      get: async (id: number) => ({ id, windowId: 1 }),
      group: async () => 555,
      update: async (id: number, props: Record<string, unknown>) => { calls.updated.push([id, props]); return { id } },
      query: async () => [],
    },
    tabGroups: {
      query: async () => [],
      get: async () => { throw new Error("no such group") },
      update: async () => {},
    },
    storage: {
      managed: { get: async () => ({}) },
      local: { get: async () => ({}), set: async () => {} },
      session: {
        get: async (key: unknown) => (typeof key === "string" && key in session ? { [key]: session[key] } : {}),
        set: async (items: Record<string, unknown>) => { calls.sessionSet.push(items); Object.assign(session, items) },
        remove: async () => {},
      },
    },
  }
  return calls
}

beforeEach(() => { savedChrome = g.chrome; namedGroups.clear() })
afterEach(() => { g.chrome = savedChrome; namedGroups.clear() })

const restore = (extra: Record<string, unknown>) =>
  handleSessionActions({ type: "session_restore", group: "lane1", ...extra }, 0)

// Every command that opens tabs asks withinTabLimit, with the number it opens.
describe("maxTabs holds for the browser's own restore, duplicates and windows of several pages", () => {
  function limited(maxTabs: number, open: number) {
    const calls = installChrome()
    const windows: unknown[] = [], duplicated: number[] = []
    const chromeMock = g.chrome as { storage: Record<string, unknown>; tabs: Record<string, unknown>; windows: Record<string, unknown> }
    chromeMock.storage.managed = { get: async () => ({ tabLifecycle: { maxTabs } }) }
    chromeMock.tabs.query = async () => Array.from({ length: open }, (_, i) => ({ id: i + 1, groupId: -1, url: "https://person.example/" }))
    chromeMock.tabs.duplicate = async (id: number) => { duplicated.push(id); return { id: 50 } }
    chromeMock.windows.create = async (data: { url?: unknown }) => { windows.push(data.url); return { id: 4, tabs: [] } }
    return { calls, windows, duplicated }
  }

  test("sessions restore --activate counts every page of the closed window", async () => {
    const refused = limited(3, 2)
    await expect(restore({ sessionId: "20", active: true })).rejects.toThrow("tab limit: this browser may hold 3 tabs and has 2; this would add 2")
    expect(refused.calls.restored).toEqual([])
    const fits = limited(4, 2)
    expect((await restore({ sessionId: "20", active: true })).success).toBe(true)
    expect(fits.calls.restored).toEqual(["20"])
  })

  test("a duplicate is one more tab", async () => {
    const full = limited(2, 2)
    await expect(handleTabActions({ type: "tab_duplicate" }, 1)).rejects.toThrow("tab limit")
    expect(full.duplicated).toEqual([])
    const fits = limited(3, 2)
    expect(await handleTabActions({ type: "tab_duplicate" }, 1)).toEqual({ success: true, data: { tabId: 50 } })
    expect(fits.duplicated).toEqual([1])
  })

  test("a window opened with several addresses counts them all", async () => {
    const url = ["https://a.example/", "https://b.example/", "https://c.example/"]
    const refused = limited(3, 1)
    const answer = await handleWindowActions({ type: "window_create", url, incognito: true }, 0)
    expect(answer).toMatchObject({ success: false, error: expect.stringContaining("this would add 3") })
    expect(refused.windows).toEqual([])
    const fits = limited(4, 1)
    expect((await handleWindowActions({ type: "window_create", url, incognito: true }, 0)).success).toBe(true)
    expect(fits.windows).toEqual([url])
  })
})

describe("sessions restore is background-first", () => {
  test("default reopens the closed tab in the background and never calls the browser's restore", async () => {
    const calls = installChrome()
    const result = await restore({ sessionId: "11" })
    expect(result.success).toBe(true)
    expect(calls.restored).toEqual([])
    expect(calls.created).toEqual([{ url: "https://a.example/", active: false, windowId: 1 }])
    expect(calls.updated.some(([, props]) => props.active === true)).toBe(false)
    const data = result.data as { method: string; tabs: Array<{ group: string; reused: boolean }>; note: string }
    expect(data.method).toBe("reopen")
    expect(data.tabs).toHaveLength(1)
    expect(data.tabs[0]).toMatchObject({ group: "lane1", reused: false, url: "https://a.example/" })
    expect(data.note).toContain("--activate")
  })

  test("default refreshes the caller group's idle stamp so the sweep does not take the tab straight back", async () => {
    const calls = installChrome()
    await restore({ sessionId: "11" })
    await Promise.resolve()
    expect(calls.sessionSet.some((s) => "groupLastSeen:lane1" in s)).toBe(true)
  })

  test("a window entry reopens every one of its pages, all in the background", async () => {
    const calls = installChrome()
    const result = await restore({ sessionId: "20" })
    expect(calls.created.map((c) => [c.url, c.active])).toEqual([
      ["https://w1.example/", false],
      ["https://w2.example/", false],
    ])
    expect((result.data as { tabs: unknown[] }).tabs).toHaveLength(2)
  })

  test("the id of one tab inside a closed window reopens only that tab", async () => {
    const calls = installChrome()
    await restore({ sessionId: "22" })
    expect(calls.created.map((c) => c.url)).toEqual(["https://w2.example/"])
  })

  test("an unknown id fails, opens nothing, and points at the list", async () => {
    const calls = installChrome()
    const result = await restore({ sessionId: "999" })
    expect(result.success).toBe(false)
    expect(result.error).toContain("interceptor sessions")
    expect(calls.created).toEqual([])
    expect(calls.restored).toEqual([])
  })

  test("--activate uses the browser's own restore and opens nothing itself", async () => {
    const calls = installChrome()
    const result = await restore({ sessionId: "11", active: true })
    expect(calls.restored).toEqual(["11"])
    expect(calls.created).toEqual([])
    expect(result.data).toMatchObject({ method: "native", tab: { id: 7 } })
  })
})
