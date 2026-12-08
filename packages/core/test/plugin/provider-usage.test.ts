import { describe, expect, test } from "bun:test"
import { ProviderUsagePlugin } from "@opencode/core/plugin/provider-usage"
import { Global } from "@opencode/util/global"
import path from "node:path"

// Trimmed from `agy usage --json` (agy 1.5.26).
const agyOutput = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response:
    "Gemini Models\tWeekly Limit Remaining\t25%\t2026-12-12T21:54:11Z\nGemini Models\tFive Hour Limit Remaining\t0%\t2026-12-08T09:00:29Z\nClaude and GPT models\tWeekly Limit Remaining\t50%\t2026-12-11T08:40:23Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.25,
              reset_time: "2026-12-12T21:54:11Z",
            },
            // An exhausted bucket can leave out its fraction; the text table still has it.
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", reset_time: "2026-12-08T09:00:29Z" },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.5,
              reset_time: "2026-12-11T08:40:23Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
})

describe("agyMeters", () => {
  test("turns remaining fractions into used meters per pool and window", () => {
    expect(ProviderUsagePlugin.agyMeters(agyOutput)).toEqual([
      {
        id: "gemini-weekly",
        label: "Gemini · 週間",
        usedPercent: 75,
        resetsAt: Date.parse("2026-12-12T21:54:11Z"),
        windowSeconds: 604_800,
      },
      {
        id: "gemini-5h",
        label: "Gemini · 5時間",
        usedPercent: 100,
        resetsAt: Date.parse("2026-12-08T09:00:29Z"),
        windowSeconds: 18_000,
        limited: true,
      },
      {
        id: "3p-weekly",
        label: "Claude・GPT · 週間",
        usedPercent: 50,
        resetsAt: Date.parse("2026-12-11T08:40:23Z"),
        windowSeconds: 604_800,
      },
      // The epoch reset means no 5-hour window is running.
      { id: "3p-5h", label: "Claude・GPT · 5時間", usedPercent: 0, windowSeconds: 18_000 },
    ])
  })

  test("reads nothing from a sign-in error", () => {
    expect(
      ProviderUsagePlugin.agyMeters("Error: Please sign in to view account usage. Launch the CLI without arguments."),
    ).toEqual([])
  })
})

describe("agyAccounts", () => {
  test("keeps the accounts file's order, drops duplicates and expands the home directory", () => {
    expect(
      ProviderUsagePlugin.agyAccounts({
        accounts: [{ id: "main" }, { id: "sub", geminiDir: "~/.agy-accounts/sub" }, { id: "main" }, { id: " " }],
      }),
    ).toEqual([{ id: "main" }, { id: "sub", geminiDir: path.join(Global.Path.home, ".agy-accounts/sub") }])
  })

  test.each([undefined, {}, { accounts: [] }])("falls back to the normal login for %p", (raw) => {
    expect(ProviderUsagePlugin.agyAccounts(raw)).toEqual([{ id: "default" }])
  })
})

describe("claudeScopedMeters", () => {
  // Trimmed from GET /api/oauth/usage on 2026-12-08.
  const limits = [
    { kind: "session", group: "session", percent: 46, resets_at: "2026-12-08T10:20:00Z", scope: null },
    { kind: "weekly_all", group: "weekly", percent: 35, resets_at: "2026-12-12T12:00:00Z", scope: null },
    {
      kind: "weekly_scoped",
      group: "weekly",
      percent: 6,
      percent_precise: 5.9,
      severity: "normal",
      resets_at: "2026-12-12T12:00:00Z",
      scope: { model: { id: null, display_name: "Fable" }, surface: null },
    },
  ]

  test("shows the Fable weekly limit and skips unscoped ones", () => {
    expect(ProviderUsagePlugin.claudeScopedMeters(limits, [])).toEqual([
      {
        id: "scoped:weekly:fable",
        label: "週間・Fable",
        usedPercent: 5.9,
        resetsAt: Date.parse("2026-12-12T12:00:00Z"),
        windowSeconds: 604_800,
      },
    ])
  })

  test("skips a model already shown from its own field", () => {
    const sonnet = [{ ...limits[2], scope: { model: { display_name: "Sonnet" } } }]

    expect(
      ProviderUsagePlugin.claudeScopedMeters(sonnet, [
        { id: "seven_day_sonnet", label: "週間・Sonnet", usedPercent: 3 },
      ]),
    ).toEqual([])
  })

  test("reads nothing when the field is missing", () => {
    expect(ProviderUsagePlugin.claudeScopedMeters(null, [])).toEqual([])
  })
})
