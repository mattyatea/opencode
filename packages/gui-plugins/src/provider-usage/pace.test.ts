import { describe, expect, test } from "bun:test"
import type { ProviderUsage } from "@opencode/schema/provider-usage"
import { paceOf } from "./pace"

const HOUR = 3_600_000

const now = Date.UTC(2026, 11, 8, 12)

function meter(usedPercent: number, hoursLeft: number | undefined, windowSeconds: number | null = 18_000) {
  const value: ProviderUsage.Meter = { id: "five_hour", label: "5時間", usedPercent }

  if (hoursLeft !== undefined) Object.assign(value, { resetsAt: now + hoursLeft * HOUR })

  if (windowSeconds !== null) Object.assign(value, { windowSeconds })

  return value
}

describe("paceOf", () => {
  test.each([
    // used, hours left of 5, kind, projected at reset
    [20, 3, "ok", 50],
    [34, 3, "tight", 85],
    [40, 4, "over", 200],
  ] as const)("%d%% with %dh left is %s", (used, left, kind, projected) => {
    const pace = paceOf(meter(used, left), now)

    expect(pace?.kind).toBe(kind)
    expect(pace?.projected).toBeCloseTo(projected, 5)
  })

  test("runs out when the average rate reaches 100%", () => {
    // 40% in the first hour of five: 40% an hour, so the remaining 60% lasts 1.5 hours.
    const pace = paceOf(meter(40, 4), now)

    expect(pace?.exhaustsAt).toBe(now + 1.5 * HOUR)
    expect(pace?.ratio).toBeCloseTo(2, 5)
    expect(pace?.expected).toBeCloseTo(20, 5)
  })

  test.each([
    ["no reset time", meter(50, undefined)],
    ["no window length", meter(50, 2, null)],
    ["a reset in the past", meter(50, -1)],
    ["just after a reset", meter(5, 4.95)],
    ["no use yet", meter(0, 2)],
    ["a full limit", meter(100, 2)],
  ])("has no pace with %s", (_, value) => {
    expect(paceOf(value, now)).toBeUndefined()
  })
})
