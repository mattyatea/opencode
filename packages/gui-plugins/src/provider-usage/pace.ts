import type { ProviderUsage } from "@opencode/schema/provider-usage"

/**
 * How fast a limit is being used against its window, assuming the rest of the window goes on at the average rate so
 * far.
 *
 * - `over`: at this rate the limit runs out before the reset, at `exhaustsAt`.
 * - `tight`: it lasts, but ends the window at 80% or more.
 * - `ok`: it ends the window below 80%.
 */
export type Pace = {
  readonly kind: "over" | "tight" | "ok"
  /** Used share divided by the share of the window that has passed: 1 means exactly on pace to hit 100% at reset. */
  readonly ratio: number
  /** The used share at reset, 0 to 100 or more. */
  readonly projected: number
  /** Where the bar would be now if the limit were used evenly, 0 to 100. */
  readonly expected: number
  /** When the limit runs out at this rate, in epoch milliseconds; only for `over`. */
  readonly exhaustsAt?: number
}

// Too early in a window, such as just after a reset, one request swings the rate; the pace waits for 2% of it.
const MIN_ELAPSED = 0.02

/** The pace of a meter at `now`; undefined without a running window, before 2% of it, unused, or already full. */
export function paceOf(meter: ProviderUsage.Meter, now: number): Pace | undefined {
  const { resetsAt, windowSeconds, usedPercent } = meter

  if (resetsAt === undefined || windowSeconds === undefined || windowSeconds <= 0) return undefined

  const window = windowSeconds * 1000
  const left = resetsAt - now

  if (left <= 0) return undefined
  const elapsed = Math.max(0, window - left)
  const share = elapsed / window

  if (share < MIN_ELAPSED || usedPercent <= 0 || usedPercent >= 100 || meter.limited) return undefined
  const ratio = usedPercent / (share * 100)
  const projected = usedPercent / share
  const expected = share * 100

  if (projected >= 100) {
    const perMs = usedPercent / elapsed

    return { kind: "over", ratio, projected, expected, exhaustsAt: now + (100 - usedPercent) / perMs }
  }

  return { kind: projected >= 80 ? "tight" : "ok", ratio, projected, expected }
}
