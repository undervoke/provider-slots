// Which slot a session should use. Hosts keep the binding and call these
// when a session has none.

import type { Kind, Quota } from "./quota.ts"

// A session keeps its slot until it goes this long without a model call; the
// next call then chooses again.
export const IDLE_MS = 60 * 60 * 1000

// Minimum remaining percent of a short window for a slot to take a session.
// The rate reads only the long window, so without these a slot whose
// five-hour window is spent could rank first and hold the session.
const FLOORS: Record<Kind, { fiveHour?: number; weekly?: number }> = {
  openai: { fiveHour: 20 },
  "opencode-go": { fiveHour: 10, weekly: 3 },
  commandcode: { fiveHour: 10, weekly: 3 },
}

// Long-window allowance left per second until it resets, or why the slot
// cannot take a session.
export function rate(kind: Kind, quota: Quota, now: number): number | string {
  for (const window of ["fiveHour", "weekly"] as const) {
    const floor = FLOORS[kind][window]
    const left = quota[window]
    if (floor !== undefined && left !== undefined && left <= floor) return `${window} ${Math.round(left)}% left, floor ${floor}%`
  }
  if (quota.resetsAt <= now) return "long window reset has passed"
  const value = quota.remaining / Math.ceil((quota.resetsAt - now) / 1000)
  return value > 0 ? value : "long window spent"
}

export type Measured = { slot: string; quota?: Quota; error?: string }

// The slot with the highest rate, or undefined when none qualifies.
export function choose(kind: Kind, measured: readonly Measured[], now: number): string | undefined {
  let best: { slot: string; value: number } | undefined
  for (const { slot, quota } of measured) {
    const value = quota && rate(kind, quota, now)
    if (typeof value === "number" && (!best || value > best.value)) best = { slot, value }
  }
  return best?.slot
}

// Runs one assignment per key at a time, so concurrent first calls of a
// session (a reply and its title, say) end up on the same slot.
export function once<T>(pending: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> {
  let promise = pending.get(key)
  if (!promise) {
    promise = run().finally(() => pending.delete(key))
    pending.set(key, promise)
  }
  return promise
}
