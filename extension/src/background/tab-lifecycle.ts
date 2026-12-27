/**
 * extension/src/background/tab-lifecycle.ts — runtime tab lifecycle policy.
 *
 * Three knobs, resolved at RUNTIME from chrome.storage key "tabLifecycle" with precedence
 * `managed` > `local` > built-in default
 * `{ reuse: true, idleCloseMinutes: 10, closeGroupWhenDone: false }`,
 * mirroring the brand-tab-group.ts pattern. The popup is the only writer.
 *
 *   reuse            `open --group <label>` navigates that group's most-recent tab
 *                    instead of creating one. Applies to NAMED groups only — in the
 *                    shared default group "most recent tab" can be a sibling agent's,
 *                    so the policy never engages there (explicit --reuse still works).
 *   idleCloseMinutes Close a managed group with no tab activity for N minutes.
 *                    0 = off. Swept via a 1-minute chrome.alarms tick (30s-floor
 *                    alarms need Chrome 120; manifest floor is 116).
 *   closeGroupWhenDone
 *                    Opt-in. Turns the guarded sweep into a FULL PURGE: when a
 *                    managed group goes idle, every tab in it is removed and the
 *                    group disappears from the tab strip: no last-tab or dirty-form
 *                    exceptions, and an active tab goes too unless a person is on it
 *                    (a pinned tab is never in a group: Chrome ungroups it when it is
 *                    pinned, so G3 has nothing to guard). It exists because the guarded
 *                    sweep routinely leaves a group standing forever: an agent that
 *                    typed into any form makes its tab permanently "dirty" (and an
 *                    all-dirty pass re-stamps the idle clock), and the last tab of
 *                    a dedicated Interceptor window is never closed. Off by default;
 *                    requires idleCloseMinutes > 0 (idle is the only "done" signal
 *                    the extension has: the CLI is one process per command).
 *                    "Idle" means no CLI command, not no person, so the purge WAITS
 *                    (no re-stamp, re-checked next tick) while the group holds the
 *                    OS-focused window's active tab or an audible tab.
 *
 * This module is module-load SIDE-EFFECT-FREE. It is transitively bundled into the MV2
 * `background-electron.js` (via capabilities/tabs.ts), so it must NOT touch `chrome.*`
 * at import time. ALL chrome access happens inside registerTabLifecycle() / the
 * accessors, and registerTabLifecycle() is called ONLY from the MV3 background.ts entry.
 */

import {
  hasTabGroupApi, ensureInterceptorGroup, ensureNamedGroup, hydrateNamedGroups, namedGroups, readoptNamedGroups,
  removeTabsAndEmptiedGroups
} from "./tab-group"

export type TabLifecycle = { reuse: boolean; idleCloseMinutes: number; closeGroupWhenDone: boolean; maxTabs: number }
export type TabLifecycleSource = "managed" | "local" | "default"

export const DEFAULT_TAB_LIFECYCLE: TabLifecycle = {
  reuse: true,
  idleCloseMinutes: 10,
  closeGroupWhenDone: false,
  maxTabs: 0,
}

const STORAGE_KEY = "tabLifecycle"
const SWEEP_ALARM = "tabLifecycleSweep"
const SWEEP_LOG_KEY = "tabLifecycleSweepLog"
const SWEEP_LOG_CAP = 50
const DIRTY_CHECK_TIMEOUT_MS = 2_000
// Liveness stamps live in storage.session: same lifetime as tab/group ids (both die
// with the browser), so a stamp can never describe ids that no longer exist.
const GROUP_LAST_SEEN_PREFIX = "groupLastSeen:"

/** Validate/clamp a raw stored value into a complete policy. Never throws. */
export function normalizeTabLifecycle(raw: unknown): TabLifecycle {
  const obj = raw && typeof raw === "object"
    ? (raw as { reuse?: unknown; idleCloseMinutes?: unknown; closeGroupWhenDone?: unknown; maxTabs?: unknown })
    : {}
  const reuse = typeof obj.reuse === "boolean" ? obj.reuse : DEFAULT_TAB_LIFECYCLE.reuse
  let idle = DEFAULT_TAB_LIFECYCLE.idleCloseMinutes
  if (typeof obj.idleCloseMinutes === "number" && Number.isFinite(obj.idleCloseMinutes)) {
    idle = Math.max(0, Math.round(obj.idleCloseMinutes))
  }
  const closeGroupWhenDone = typeof obj.closeGroupWhenDone === "boolean"
    ? obj.closeGroupWhenDone
    : DEFAULT_TAB_LIFECYCLE.closeGroupWhenDone
  const maxTabs = typeof obj.maxTabs === "number" && Number.isFinite(obj.maxTabs) ? Math.max(0, Math.round(obj.maxTabs)) : 0
  return { reuse, idleCloseMinutes: idle, closeGroupWhenDone, maxTabs }
}

let opening = 0
/**
 * Open tabs or a window only while the browser stays within maxTabs tabs
 * (0 = no limit). `count` is how many tabs `open` adds. Tabs being opened count
 * too, so parallel opens cannot pass the limit together. Tabs a page opens
 * itself count but are never refused.
 */
export async function withinTabLimit<T>(open: () => Promise<T>, { count = 1, group }: { count?: number; group?: unknown } = {}): Promise<T> {
  opening += count
  try {
    const { maxTabs } = (await resolveTabLifecycle()).policy
    if (maxTabs > 0) {
      const tabs = await chrome.tabs.query({})
      if (tabs.length + opening > maxTabs) throw new Error(await tabLimitError(maxTabs, tabs, opening - count, count, group))
    }
    return await open()
  } finally {
    opening -= count
  }
}

/**
 * Names only the tabs of the caller's own group: the others are the person's or
 * another agent's, and what this lists is what an agent closes. Ids and no
 * addresses: errors reach an MCP client outside the untrusted-data fence, and a
 * page address can carry text.
 */
async function tabLimitError(maxTabs: number, tabs: chrome.tabs.Tab[], alsoOpening: number, count: number, group: unknown): Promise<string> {
  const named = typeof group === "string" && group.length > 0
  const groupId = await (named ? ensureNamedGroup(group) : ensureInterceptorGroup()).catch(() => -1)
  const own = groupId === -1 ? [] : tabs.filter((t) => t.groupId === groupId).map((t) => t.id)
  const full = `tab limit: this browser may hold ${maxTabs} tabs and has ${tabs.length}${alsoOpening > 0 ? `, with ${alsoOpening} more opening` : ""}${count > 1 ? `; this would add ${count}` : ""}.`
  if (!hasTabGroupApi()) return `${full} Close a tab you opened and no longer need ('interceptor tabs' lists the open ones), or load the page in your last tab with 'open <url> --reuse'.`
  return own.length > 0
    ? `${full} Tabs in your group: ${own.join(", ")}. Close one you no longer need with 'interceptor tab close <id>', or load the page in your last tab with 'open <url> --reuse'.`
    : `${full} None of the open tabs is in your group, so close none of them: tell the user that the limit is reached.`
}

/**
 * True when a tab_create is reuse-undecided AND the policy is allowed to decide:
 * the CLI marked it `reusePolicy` (only `open` does) AND a named group is set.
 * Explicit --reuse/--no-reuse (action.reuse boolean) always wins; the shared
 * default group never gets policy reuse (a sibling agent's tab could be "most
 * recent" there).
 */
export function policyMayDecideReuse(action: Record<string, unknown>): boolean {
  return action.reuse === undefined
    && action.reusePolicy === true
    && typeof action.group === "string"
    && action.group.length > 0
}

/** Defensive read of one storage area; miss/absent-API/throw all yield undefined. */
async function readArea(area: "managed" | "local"): Promise<TabLifecycle | undefined> {
  try {
    const storageArea = (chrome.storage as unknown as Record<string, chrome.storage.StorageArea | undefined>)[area]
    if (!storageArea || typeof storageArea.get !== "function") return undefined
    const stored = (await storageArea.get(STORAGE_KEY)) as Record<string, unknown>
    const raw = stored?.[STORAGE_KEY]
    if (raw === undefined || raw === null) return undefined
    return normalizeTabLifecycle(raw)
  } catch {
    return undefined
  }
}

/** Resolve policy + which tier supplied it, precedence managed > local > default. */
export async function resolveTabLifecycle(): Promise<{ policy: TabLifecycle; source: TabLifecycleSource }> {
  const managed = await readArea("managed")
  if (managed) return { policy: managed, source: "managed" }
  const local = await readArea("local")
  if (local) return { policy: local, source: "local" }
  return { policy: { ...DEFAULT_TAB_LIFECYCLE }, source: "default" }
}

function sessionArea(): chrome.storage.StorageArea {
  const storage = chrome.storage as typeof chrome.storage & { session?: chrome.storage.StorageArea }
  return storage.session ?? chrome.storage.local
}

function stampKey(label: string): string {
  return `${GROUP_LAST_SEEN_PREFIX}${label}`
}

/**
 * Liveness stamp: called on every group-resolving dispatch ("" = the default
 * group). Two agents sharing a group both refresh the same stamp, so a shared
 * group stays alive while either is working. Fire-and-forget.
 */
export function recordGroupActivity(label: string | undefined): void {
  try {
    void sessionArea().set({ [stampKey(label ?? "")]: Date.now() }).catch(() => {})
  } catch {}
}

/**
 * Drop a group's liveness stamp. Called after a full purge: the group no longer
 * exists, so a leftover stamp would only make the next group minted under the
 * same label look instantly idle (its grace-stamp branch never runs).
 */
export async function clearGroupActivity(label: string | undefined): Promise<void> {
  try {
    await sessionArea().remove(stampKey(label ?? ""))
  } catch {}
}

// --- sweep decision (pure — unit-testable without Chrome) --------------------

export type SweepTab = {
  id: number
  windowId: number
  active: boolean
  pinned: boolean
  audible: boolean
}

export type SweepContext = {
  // null = focus unknown → treat every window as focused (skip all active tabs).
  focusedWindowId: number | null
  // total tab count per window (all tabs, not just this group's)
  windowTabCounts: Map<number, number>
}

/**
 * Guards G2–G5 over one idle group's tabs (G1 — managed-group-only — is upstream:
 * callers only ever pass tabs queried by a managed groupId). Returns the tab ids
 * safe to close:
 *   G2 never the active tab of the focused window (focus unknown → any active tab)
 *   G3 never a pinned tab
 *   G4 never an audible tab
 *   G5 never the last tab of a window (tabs.remove on it closes the window)
 */
export function selectSweepCandidates(tabs: SweepTab[], ctx: SweepContext): number[] {
  const candidates = tabs.filter((t) => {
    if (t.pinned || t.audible) return false
    if (t.active && (ctx.focusedWindowId === null || t.windowId === ctx.focusedWindowId)) return false
    return true
  })
  // G5: leave at least one tab per window. Keep the highest id (most recent) so
  // the survivor is the tab the agent's auto-target most likely points at.
  const byWindow = new Map<number, SweepTab[]>()
  for (const t of candidates) {
    const list = byWindow.get(t.windowId) ?? []
    list.push(t)
    byWindow.set(t.windowId, list)
  }
  const out: number[] = []
  for (const [windowId, list] of byWindow) {
    const total = ctx.windowTabCounts.get(windowId) ?? Number.POSITIVE_INFINITY
    let removable = list
    if (list.length >= total) {
      removable = [...list].sort((a, b) => a.id - b.id).slice(0, -1)
    }
    for (const t of removable) out.push(t.id)
  }
  return out
}

/**
 * Full-purge plan for `closeGroupWhenDone`: every tab in the idle group goes.
 * The last-tab and dirty-form guards are deliberately absent: an opt-in "delete
 * the group when the session is done" that still spares those tabs does not
 * delete the group, which is the complaint this option answers.
 *
 * The one thing it will not do is take the profile down with the group: the
 * close goes through removeTabsAndEmptiedGroups, which opens a blank tab first
 * when these are the profile's last tabs, inside the close queue.
 *
 * And it waits for a person. The idle stamp only sees CLI commands, so someone
 * who took over an agent tab (login, captcha, watching a render, listening to a
 * result) looks idle. `deferred` is true while the group holds the active tab of
 * the OS-focused window or an audible tab; the caller skips the group WITHOUT
 * re-stamping, so it is deleted on the first tick where neither holds. Unknown
 * focus (browser not frontmost: the overnight-run case) does not defer.
 */
export function planGroupPurge(
  tabs: SweepTab[],
  focusedWindowId: number | null = null
): { closeIds: number[]; deferred: boolean } {
  const deferred = tabs.some((t) =>
    t.audible || (t.active && focusedWindowId !== null && t.windowId === focusedWindowId))
  return { closeIds: deferred ? [] : tabs.map((t) => t.id), deferred }
}

// --- G9: dirty-form guard -----------------------------------------------------
// Verified live (2026-08-07): chrome.tabs.remove BYPASSES beforeunload — the
// handler never runs, no dialog appears, the tab closes silently. So the sweep
// must detect unsaved user state itself. Keep documents with observed edits
// or a page-assigned window.onbeforeunload property
// (addEventListener-registered handlers are undetectable — accepted gap).
// Injection failure = not dirty (an unreachable page holds no typed state we
// can preserve). Conservative by design: a skipped-but-closable tab lingers
// until `group close`; a closed-but-dirty tab is silent data loss.

function pageHasDirtyState(): boolean {
  try {
    if (typeof document.__interceptorEdited === "boolean") return document.__interceptorEdited
    // Documents opened before the tracker was installed can already contain drafts.
    for (const el of Array.from(document.querySelectorAll("input, textarea, select"))) {
      if (el instanceof HTMLTextAreaElement) {
        if (el.value !== el.defaultValue) return true
      } else if (el instanceof HTMLInputElement) {
        if (el.type === "checkbox" || el.type === "radio") {
          if (el.checked !== el.defaultChecked) return true
        } else if (el.type !== "hidden" && el.value !== el.defaultValue) {
          return true
        }
      } else if (el instanceof HTMLSelectElement) {
        for (const o of Array.from(el.options)) {
          if (o.selected !== o.defaultSelected) return true
        }
      }
    }
  } catch {}
  return false
}

/**
 * Bound page inspection so one wedged renderer cannot block every group later
 * in the sweep. A timeout is treated as dirty, preserving the uncertain tab;
 * an explicit inspection failure keeps the existing "not dirty" behavior.
 */
export async function boundedDirtyInspection(
  inspection: Promise<boolean>,
  timeoutMs = DIRTY_CHECK_TIMEOUT_MS
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      inspection.catch(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), Math.max(0, timeoutMs))
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function isTabDirty(tabId: number): Promise<boolean> {
  try {
    const scripting = (chrome as unknown as { scripting?: typeof chrome.scripting }).scripting
    if (typeof scripting?.executeScript !== "function") return false
    const inspect = async (world: "ISOLATED" | "MAIN", func: () => boolean) => {
      const results = await scripting.executeScript({ target: { tabId, allFrames: true }, world, func })
      return results.some(r => r.result === true)
    }
    const inspections = [
      inspect("ISOLATED", pageHasDirtyState),
      inspect("MAIN", () => typeof window.onbeforeunload === "function"),
    ]
    return await boundedDirtyInspection(Promise.allSettled(inspections).then(results =>
      results.some(result => result.status === "fulfilled" && result.value)))
  } catch {
    return false
  }
}

// --- sweeper -----------------------------------------------------------------

async function readStamp(label: string): Promise<number | undefined> {
  try {
    const key = stampKey(label)
    const stored = (await sessionArea().get(key)) as Record<string, unknown>
    const v = stored?.[key]
    return typeof v === "number" ? v : undefined
  } catch {
    return undefined
  }
}

async function appendSweepLog(entry: Record<string, unknown>): Promise<void> {
  // G7: every sweep records what it closed (url + group + idle age). The
  // extension has no unsolicited event lane to the daemon, so the log lives in
  // storage.local (survives restarts) and is also mirrored to the SW console.
  try {
    const stored = (await chrome.storage.local.get(SWEEP_LOG_KEY)) as Record<string, unknown>
    const log = Array.isArray(stored?.[SWEEP_LOG_KEY]) ? (stored[SWEEP_LOG_KEY] as unknown[]) : []
    log.push(entry)
    await chrome.storage.local.set({ [SWEEP_LOG_KEY]: log.slice(-SWEEP_LOG_CAP) })
  } catch {}
}

type IdleGroup = { label: string; groupId: number; purge: boolean; /** The newest last use that still counts as idle. */ idleSince: number }

/**
 * What the sweep may close in an idle group right now: null when it is not idle
 * any more, empty, or in use by a person. Changes nothing. Reads the last use
 * last, so a command that arrived while the rest was read still counts.
 */
async function sweepPlan({ label, groupId, purge, idleSince }: IdleGroup): Promise<{ stamp: number; tabs: Array<SweepTab & { url: string }>; closeIds: number[] } | null> {
  let focusedWindowId: number | null = null
  try {
    const win = await chrome.windows.getLastFocused()
    focusedWindowId = win?.focused && win.id !== undefined ? win.id : null
  } catch {}
  const windowTabCounts = new Map<number, number>()
  for (const t of await chrome.tabs.query({})) {
    if (t.windowId === undefined) continue
    windowTabCounts.set(t.windowId, (windowTabCounts.get(t.windowId) ?? 0) + 1)
  }
  const tabs = (await chrome.tabs.query({ groupId }).catch(() => [] as chrome.tabs.Tab[]))
    .filter((t): t is chrome.tabs.Tab & { id: number; windowId: number } =>
      typeof t.id === "number" && typeof t.windowId === "number")
    .map((t) => ({
      id: t.id,
      windowId: t.windowId,
      active: t.active === true,
      pinned: t.pinned === true,
      audible: t.audible === true,
      url: t.url ?? "",
    }))
  const stamp = await readStamp(label)
  if (tabs.length === 0 || stamp === undefined || stamp > idleSince) return null
  if (!purge) return { stamp, tabs, closeIds: selectSweepCandidates(tabs, { focusedWindowId, windowTabCounts }) }
  const plan = planGroupPurge(tabs, focusedWindowId)
  if (plan.deferred) {
    console.log(`tab-lifecycle purge: '${label || "(default)"}' is in use (focused or playing sound), re-checking next tick`)
    return null
  }
  return { stamp, tabs, closeIds: plan.closeIds }
}

/** The tabs of `ids` that hold unsaved user state. */
async function dirtyTabs(ids: number[]): Promise<Set<number>> {
  const checks = await Promise.all(ids.map(async (id) => ({ id, dirty: await isTabDirty(id) })))
  return new Set(checks.filter((c) => c.dirty).map((c) => c.id))
}

/** One sweep tick. Exposed for tests/diagnostics; normally driven by the alarm. */
export async function runTabLifecycleSweep(now = Date.now()): Promise<void> {
  if (!hasTabGroupApi()) return
  const { policy } = await resolveTabLifecycle()
  if (policy.idleCloseMinutes <= 0) return
  const idleSince = now - policy.idleCloseMinutes * 60_000
  const purge = policy.closeGroupWhenDone === true

  // Candidate groups: the default brand group ("") + every registered named group.
  await hydrateNamedGroups()
  const groups: Array<{ label: string; groupId: number }> = []
  const defaultGid = await ensureInterceptorGroup()
  if (defaultGid !== -1) groups.push({ label: "", groupId: defaultGid })
  // A group that changed id (moved to another window, re-created by the
  // browser's own restore) is otherwise invisible here until `group list` runs.
  await readoptNamedGroups()
  for (const [label, gid] of namedGroups) groups.push({ label, groupId: gid })

  for (const { label, groupId } of groups) {
    const lastUse = await readStamp(label)
    if (lastUse === undefined) {
      // No stamp (pre-existing group, or stamps lost with the session): grace-stamp
      // now so the group gets one full idle window before it is ever a candidate.
      recordGroupActivity(label)
      continue
    }
    if (lastUse > idleSince) continue

    const group: IdleGroup = { label, groupId, purge, idleSince }
    const candidates = (await sweepPlan(group))?.closeIds ?? []
    if (candidates.length === 0) continue

    // G9: tabs.remove bypasses beforeunload (T5-proven), so screen for unsaved
    // user state ourselves and keep any dirty tab. Skipped under purge: the
    // whole point of that mode is that nothing in the group survives, and the
    // check's timeout-is-dirty bias would veto the purge on a wedged page.
    const dirty = purge ? new Set<number>() : await dirtyTabs(candidates)
    if (dirty.size > 0) console.log(`tab-lifecycle sweep: keeping ${dirty.size} dirty tab(s) in '${label || "(default)"}':`, [...dirty])
    const clean = candidates.filter((id) => !dirty.has(id))
    if (clean.length === 0) {
      // Everything idle-eligible is dirty: re-stamp so the group isn't re-scanned
      // every tick, and leave it for the agent's own `group close`.
      recordGroupActivity(label)
      continue
    }

    let summary: Record<string, unknown> | undefined
    // Every check again once this close has its turn: other closes can hold the
    // queue for seconds, and in that time an agent can have typed into a tab
    // chosen above, or a person can have switched to it. The slow check first,
    // so nothing but the close itself comes after the rest.
    const pick = async (): Promise<number[]> => {
      const edited = purge ? new Set<number>() : await dirtyTabs(clean)
      const plan = await sweepPlan(group)
      if (!plan) return []
      const closeIds = purge ? plan.closeIds : plan.closeIds.filter((id) => clean.includes(id) && !edited.has(id))
      summary = {
        at: new Date(now).toISOString(),
        group: label || "(default)",
        mode: purge ? "purge" : "guarded",
        idleMinutes: Math.round((now - plan.stamp) / 60_000),
        closed: closeIds.length,
        kept: plan.tabs.length - closeIds.length,
        urls: plan.tabs.filter((t) => closeIds.includes(t.id)).map((t) => t.url),
      }
      return closeIds
    }
    // Runs once the tabs are gone, also when the close outlived its run limit
    // and the await below already failed: without the log entry, a hard-group
    // read could not reopen the page this closed (lastReapedUrl).
    const afterRemoval = async () => {
      // Survivors (guard-vetoed tabs) get a fresh idle window rather than a
      // re-attack on every subsequent tick. A purged group has no survivors, so
      // its stamp is dropped instead — tabGroups.onRemoved purges the registry
      // entry, and a fresh group under the same label starts from a grace stamp.
      if (purge) await clearGroupActivity(label)
      else recordGroupActivity(label)
      console.log("tab-lifecycle sweep:", JSON.stringify(summary))
      if (summary) await appendSweepLog(summary)
    }
    try {
      // Ungroups first when this empties the group, so Chrome deletes it instead
      // of keeping a closed saved group per session (issue #301).
      await removeTabsAndEmptiedGroups(pick, afterRemoval)
    } catch (err) {
      console.warn(`tab-lifecycle sweep: remove failed for group '${label || "(default)"}':`, err)
    }
  }
}

/**
 * Seed + arm. Called ONLY from the MV3 background.ts entry. Alarms "may be
 * cleared when the browser is restarted" (alarms docs), so existence is checked
 * on every SW startup exactly like the docs' own checkAlarmState sample.
 */
export function registerTabLifecycle(): void {
  const alarms = (chrome as unknown as { alarms?: typeof chrome.alarms }).alarms
  if (typeof alarms?.create === "function" && alarms.onAlarm?.addListener) {
    void (async () => {
      try {
        const existing = await alarms.get(SWEEP_ALARM)
        if (!existing) await alarms.create(SWEEP_ALARM, { periodInMinutes: 1 })
      } catch (err) {
        console.warn("tab-lifecycle sweep alarm unavailable:", err)
      }
    })()
    alarms.onAlarm.addListener((alarm) => {
      if (alarm.name !== SWEEP_ALARM) return
      void runTabLifecycleSweep().catch((err) => console.warn("tab-lifecycle sweep failed:", err))
    })
  }
}

// ── Reopen after the idle sweep ─────────────────────────────────
// "group … has no tabs" hit 72 times in 40 sessions since 2026-10-15, most of
// them a group the 10-minute idle sweep had closed under a working agent. The
// sweep log already records the URLs it closed, so the dispatcher can bring the
// last one back. A group the agent closed itself must stay closed: `group
// close` and each reopen move a floor, and only sweep closures after it count.
export const REOPEN_WINDOW_MS = 24 * 60 * 60 * 1000
// Floors live in storage.local next to the sweep log: an extension reload
// clears storage.session, which would let an older sweep entry reopen a group
// the agent closed. One key, pruned to the reopen window on each write.
const REOPEN_FLOORS_KEY = "groupReopenFloors"

type SweepEntry = { at?: unknown; group?: unknown; urls?: unknown }

export function pickReopen(log: unknown[], label: string, now: number, floor = 0): { url: string; closedAt: number; minutesAgo: number } | null {
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i] as SweepEntry
    if (!e || e.group !== label) continue
    const closedAt = typeof e.at === "string" ? Date.parse(e.at) : NaN
    if (!Number.isFinite(closedAt) || closedAt <= floor || now - closedAt > REOPEN_WINDOW_MS) return null
    const urls = Array.isArray(e.urls) ? (e.urls as unknown[]).filter((u): u is string => typeof u === "string" && /^https?:|^file:/.test(u)) : []
    if (!urls.length) return null
    return { url: urls[urls.length - 1], closedAt, minutesAgo: Math.max(0, Math.round((now - closedAt) / 60_000)) }
  }
  return null
}

async function readReopenFloors(): Promise<Record<string, number>> {
  const stored = (await chrome.storage.local.get(REOPEN_FLOORS_KEY)) as Record<string, unknown>
  const floors = stored?.[REOPEN_FLOORS_KEY]
  // Null prototype: a group label such as __proto__ must be an own key.
  const out: Record<string, number> = Object.create(null)
  if (floors && typeof floors === "object") for (const [k, v] of Object.entries(floors)) out[k] = Number(v)
  return out
}

// Writes are chained so two labels closing at once do not drop each other's floor.
let floorWrites: Promise<void> = Promise.resolve()

export function setReopenFloor(label: string, at = Date.now()): Promise<void> {
  floorWrites = floorWrites.then(async () => {
    const floors = await readReopenFloors()
    for (const [key, t] of Object.entries(floors)) if (!(at - Number(t) < REOPEN_WINDOW_MS)) delete floors[key]
    floors[label] = Math.max(at, Number(floors[label]) || 0)
    await chrome.storage.local.set({ [REOPEN_FLOORS_KEY]: floors })
  }).catch(() => {})
  return floorWrites
}

/** The time before which sweep closures of this group no longer reopen it. */
export async function reopenFloor(label: string): Promise<number> {
  await floorWrites
  try { return Number((await readReopenFloors())[label]) || 0 } catch { return 0 }
}

export async function lastReapedUrl(label: string, now = Date.now()): Promise<{ url: string; closedAt: number; minutesAgo: number } | null> {
  if (!label) return null
  try {
    const stored = (await chrome.storage.local.get(SWEEP_LOG_KEY)) as Record<string, unknown>
    const log = Array.isArray(stored?.[SWEEP_LOG_KEY]) ? (stored[SWEEP_LOG_KEY] as unknown[]) : []
    return pickReopen(log, label, now, await reopenFloor(label))
  } catch {
    return null
  }
}
