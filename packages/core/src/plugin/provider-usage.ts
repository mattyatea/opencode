export * as ProviderUsagePlugin from "./provider-usage.js"

import { define } from "@opencode/plugin/effect/plugin"
import { ProviderUsage } from "@opencode/schema/provider-usage"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Clock, Effect } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { ChildProcess } from "effect/process"
import path from "node:path"

type Meter = ProviderUsage.Meter
type Usage = ProviderUsage.Provider
type Credential =
  | { type: "oauth"; access: string; expires: number; metadata?: Record<string, unknown> }
  | { type: "key"; key: string; metadata?: Record<string, unknown> }
  | { type: "external"; metadata?: Record<string, unknown> }
type Reply = { ok: true; status: number; json: unknown } | { ok: false; status: number; error: string }

const CACHE_FOR = 300_000
const FIVE_HOURS = 18_000
const WEEK = 604_800
// Shared by every Location's instance: the usage belongs to the machine's sign-ins, not to a project.
let cached: ProviderUsage.Snapshot | undefined

export const Plugin = define({
  id: "opencode.provider-usage",
  effect: Effect.fn(function* (ctx) {
    const http = yield* HttpClient.HttpClient
    const fs = yield* FSUtil.Service
    const processes = yield* AppProcess.Service

    const getJSON = (url: string, headers: Record<string, string>): Effect.Effect<Reply> =>
      http
        .execute(
          HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders({ accept: "application/json", ...headers })),
        )
        .pipe(
          Effect.flatMap((response) =>
            response.status < 200 || response.status >= 300
              ? Effect.succeed<Reply>({ ok: false, status: response.status, error: `HTTP ${response.status}` })
              : response.json.pipe(Effect.map((json): Reply => ({ ok: true, status: response.status, json }))),
          ),
          Effect.timeout("12 seconds"),
          Effect.orElseSucceed((): Reply => ({ ok: false, status: 0, error: "取得できなかった" })),
        )

    const active = (integrationID: string) =>
      Effect.gen(function* () {
        const connection = yield* ctx.integration.connection.active(integrationID)
        if (!connection) return undefined
        // SAFETY: resolved credentials are one of the three stored credential shapes.
        return (yield* ctx.integration.connection.resolve(connection)) as Credential | undefined
      }).pipe(Effect.orElseSucceed(() => undefined))

    const readJSONFile = (file: string) =>
      fs.readFileStringSafe(file).pipe(
        Effect.map((text) => (text === undefined ? undefined : parseJSON(text))),
        Effect.orElseSucceed(() => undefined),
      )

    const readGo = Effect.gen(function* () {
      const name = "OpenCode Go"
      const credential = yield* active("opencode")
      if (!credential || credential.type === "external") return signedOut("opencode", name)
      const workspaceID = stringOf(credential.metadata?.orgID)
      if (!workspaceID) return unavailable("opencode", name, "ワークスペースがトークンにない")
      const server = stringOf(credential.metadata?.server) ?? "https://opencode.ai/console"
      const origin = originOf(server.replace(/^https:\/\/console\.opencode\.ai(?=\/|$)/, "https://opencode.ai/console"))
      if (!origin) return unavailable("opencode", name, "サーバーの URL が読めない")
      const token = credential.type === "oauth" ? credential.access : credential.key
      const body = yield* getJSON(`${origin}/zen/go/v1/usage`, {
        authorization: `Bearer ${token}`,
        "x-opencode-org-id": workspaceID,
      })
      if (body.status === 403) return unavailable("opencode", name, "このワークスペースは Go 未加入")
      if (!body.ok) return unavailable("opencode", name, body.error)
      const usage = record(record(body.json)?.usage)
      const meters = ["rolling", "weekly", "monthly"].flatMap((id) => {
        const meter = goMeter(id, usage?.[id])
        return meter ? [meter] : []
      })
      if (meters.length === 0) return unavailable("opencode", name, "使用量の形が読めない")
      return ready("opencode", name, meters)
    })

    const codexLogin = Effect.gen(function* () {
      const tokens = record(record(yield* readJSONFile(path.join(Global.Path.home, ".codex", "auth.json")))?.tokens)
      const access = stringOf(tokens?.access_token)
      if (!access) return undefined
      return { access, accountID: stringOf(tokens?.account_id) ?? accountFromToken(access) }
    })

    const readCodex = Effect.gen(function* () {
      const name = "Codex"
      const credential = yield* active("openai")
      const oauth =
        credential?.type === "oauth"
          ? {
              access: credential.access,
              accountID: stringOf(credential.metadata?.accountID) ?? accountFromToken(credential.access),
            }
          : undefined
      const login = oauth?.accountID ? oauth : ((yield* codexLogin) ?? oauth)
      if (!login) {
        if (credential?.type === "key")
          return unavailable("openai", name, "API キーではサブスクリプション使用量を取れない")
        return signedOut("openai", name)
      }
      if (!login.accountID) return unavailable("openai", name, "Codex ログインのアカウント ID がない")
      const body = yield* getJSON("https://chatgpt.com/backend-api/wham/usage", {
        authorization: `Bearer ${login.access}`,
        "ChatGPT-Account-Id": login.accountID,
      })
      if (!body.ok) return unavailable("openai", name, body.error)
      const json = record(body.json)
      const rate = record(json?.rate_limit)
      const meters = [
        windowMeter("primary", rate?.primary_window),
        windowMeter("secondary", rate?.secondary_window),
      ].filter((meter) => meter !== undefined)
      if (meters.length === 0) return unavailable("openai", name, "使用量の形が読めない")
      return ready("openai", name, meters, stringOf(json?.plan_type))
    })

    const readXAI = Effect.gen(function* () {
      const name = "xAI"
      const credential = yield* active("xai")
      if (!credential) return signedOut("xai", name)
      if (credential.type !== "oauth") return unavailable("xai", name, "API キーでは SuperGrok の使用量を取れない")
      const body = yield* getJSON("https://cli-chat-proxy.grok.com/v1/billing?format=credits", {
        authorization: `Bearer ${credential.access}`,
        "x-grok-client-mode": "cli",
      })
      if (body.status === 401 || body.status === 403)
        return unavailable("xai", name, "サブスクリプションの請求情報を拒否された")
      if (!body.ok) return unavailable("xai", name, body.error)
      const json = record(body.json)
      const config = record(json?.config)
      const raw = config?.creditUsagePercent ?? config?.credit_usage_percent
      if (typeof raw !== "number" || !Number.isFinite(raw)) return unavailable("xai", name, "使用量の形が読めない")
      const period = record(config?.currentPeriod ?? config?.current_period)
      const plan = stringOf(json?.subscription_tier ?? json?.subscriptionTier)
      const type = stringOf(period?.type)
      const end = timeOf(period?.end)
      return ready(
        "xai",
        name,
        [meterOf("period", periodLabel(type), raw, { resetsAt: end, windowSeconds: periodWindow(type, end) })],
        plan,
      )
    })

    const claudeKeychain = Effect.gen(function* () {
      if (process.platform !== "darwin") return undefined
      const result = yield* processes
        .run(
          ChildProcess.make("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], {
            stdin: "ignore",
          }),
          { timeout: "5 seconds" },
        )
        .pipe(Effect.flatMap(AppProcess.requireSuccess))
      return parseJSON(result.stdout.toString("utf8"))
    }).pipe(Effect.orElseSucceed(() => undefined))

    const claudeCodeToken = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const keychain = oauthToken(record(yield* claudeKeychain)?.claudeAiOauth, now)
      if (keychain) return keychain
      const file = yield* readJSONFile(path.join(Global.Path.home, ".claude", ".credentials.json"))
      return oauthToken(record(file)?.claudeAiOauth, now)
    })

    const readClaude = Effect.gen(function* () {
      const name = "Claude"
      const oauth = yield* active("anthropic")
      const token = oauth?.type === "oauth" ? oauth.access : yield* claudeCodeToken
      if (token === "expired") return unavailable("claude", name, "ログインの再認証が必要")
      if (!token) return signedOut("claude", name)
      const body = yield* getJSON("https://api.anthropic.com/api/oauth/usage", {
        authorization: `Bearer ${token}`,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "oauth-2025-04-20",
      })
      if (body.status === 401 || body.status === 403) return unavailable("claude", name, "ログインの再認証が必要")
      if (!body.ok) return unavailable("claude", name, body.error)
      const json = record(body.json)
      const fixed = [
        claudeMeter("five_hour", "5時間", json?.five_hour, FIVE_HOURS),
        claudeMeter("seven_day", "週間・すべてのモデル", json?.seven_day, WEEK),
        claudeMeter("seven_day_sonnet", "週間・Sonnet", json?.seven_day_sonnet, WEEK),
        claudeMeter("seven_day_opus", "週間・Opus", json?.seven_day_opus, WEEK),
      ].filter((meter) => meter !== undefined)
      const meters = [...fixed, ...claudeScopedMeters(json?.limits, fixed)]
      if (meters.length === 0) return unavailable("claude", name, "使用量の形が読めない")
      return ready("claude", name, meters)
    })

    const agyBinary = Effect.gen(function* () {
      const override = process.env.AGY_BIN?.trim()
      if (override) return override
      const dirs = [
        ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
        path.join(Global.Path.home, ".local", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
      ]
      for (const dir of dirs) {
        const candidate = path.join(dir, process.platform === "win32" ? "agy.exe" : "agy")
        if (yield* fs.isFile(candidate)) return candidate
      }
      return undefined
    })

    // An account signed in under its own directory: `agy usage` has no flag for it, so it runs with HOME pointing at a
    // directory whose `.gemini` links to the account's. Only the official CLI reads the login; nothing here touches it.
    const agyHome = (account: AgyAccount) =>
      Effect.gen(function* () {
        if (!account.geminiDir) return undefined
        const home = path.join(Global.Path.state, "provider-usage", "agy-home", account.id.replace(/[^\w.-]/g, "_"))
        const link = path.join(home, ".gemini")
        const current = yield* fs.readLink(link).pipe(Effect.orElseSucceed(() => undefined))
        if (current === account.geminiDir) return home
        yield* fs.ensureDir(home)
        if (current !== undefined || (yield* fs.existsSafe(link))) yield* fs.remove(link)
        yield* fs.symlink(account.geminiDir, link)
        return home
      }).pipe(Effect.orElseSucceed(() => null))

    const readAgyAccount = (binary: string, account: AgyAccount, single: boolean) =>
      Effect.gen(function* () {
        const id = single ? "antigravity" : `antigravity:${account.id}`
        const name = single ? "Antigravity" : `Antigravity · ${account.id}`
        if (account.geminiDir && !(yield* fs.isDir(account.geminiDir)))
          return unavailable(id, name, "アカウントのディレクトリがない")
        const home = yield* agyHome(account)
        if (home === null) return unavailable(id, name, "アカウントの準備に失敗した")
        const result = yield* processes
          .run(
            ChildProcess.make(binary, ["usage", "--json"], {
              stdin: "ignore",
              extendEnv: true,
              env: home ? { HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" } : {},
            }),
            { timeout: "25 seconds" },
          )
          .pipe(Effect.option)
        if (result._tag === "None") return unavailable(id, name, "agy usage が応答しなかった")
        const text = `${result.value.stdout.toString("utf8")}\n${result.value.stderr.toString("utf8")}`
        if (/sign in/i.test(text) && !text.includes('"groups"')) return unavailable(id, name, "agy へのログインが必要")
        const meters = agyMeters(text)
        if (meters.length === 0) return unavailable(id, name, "使用量の形が読めない")
        return ready(id, name, meters)
      })

    const readAntigravity = Effect.gen(function* () {
      const binary = yield* agyBinary
      if (!binary) return [signedOut("antigravity", "Antigravity")]
      const accounts = agyAccounts(yield* readJSONFile(agyAccountsFile()))
      return yield* Effect.all(
        accounts.map((account) => readAgyAccount(binary, account, accounts.length === 1)),
        { concurrency: "unbounded" },
      )
    })

    yield* ctx.rpc
      .register(ProviderUsage.Definition, {
        snapshot: (input) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            if (!input.fresh && cached && now - cached.checkedAt < CACHE_FOR) return cached
            const [go, codex, xai, claude, antigravity] = yield* Effect.all(
              [readGo, readCodex, readXAI, readClaude, readAntigravity],
              { concurrency: "unbounded" },
            )
            const providers = [go, codex, xai, claude, ...antigravity]
            const snapshot: ProviderUsage.Snapshot = { checkedAt: yield* Clock.currentTimeMillis, providers }
            cached = snapshot
            return snapshot
          }),
      })
      .pipe(Effect.orDie)
  }),
})

function ready(id: string, name: string, meters: Meter[], detail?: string): Usage {
  return { id, name, state: "ready", meters, ...(detail ? { detail } : {}) }
}

function signedOut(id: string, name: string): Usage {
  return { id, name, state: "signed-out", meters: [] }
}

function unavailable(id: string, name: string, detail: string): Usage {
  return { id, name, state: "unavailable", detail, meters: [] }
}

function meterOf(
  id: string,
  label: string,
  usedPercent: number,
  extra: { resetsAt?: number; limited?: boolean; windowSeconds?: number } = {},
): Meter {
  return {
    id,
    label,
    usedPercent: Math.min(100, Math.max(0, usedPercent)),
    ...(extra.resetsAt === undefined ? {} : { resetsAt: extra.resetsAt }),
    ...(extra.windowSeconds === undefined ? {} : { windowSeconds: extra.windowSeconds }),
    ...(extra.limited ? { limited: true } : {}),
  }
}

function goMeter(id: string, value: unknown): Meter | undefined {
  const meter = record(value)
  const percent = meter?.percent
  if (typeof percent !== "number" || !Number.isFinite(percent)) return undefined
  const labels: Record<string, string> = { rolling: "5時間", weekly: "週間", monthly: "月間" }
  const resetsAt = timeOf(meter?.resetsAt)
  const windows: Record<string, number | undefined> = {
    rolling: FIVE_HOURS,
    weekly: WEEK,
    monthly: monthWindow(resetsAt),
  }
  return meterOf(id, labels[id] ?? "期間", percent, {
    resetsAt,
    limited: meter?.status === "rate-limited",
    windowSeconds: windows[id],
  })
}

function windowMeter(id: string, value: unknown): Meter | undefined {
  const meter = record(value)
  const percent = meter?.used_percent
  if (typeof percent !== "number" || !Number.isFinite(percent)) return undefined
  const seconds = meter?.limit_window_seconds
  return meterOf(id, windowLabel(seconds), percent, {
    resetsAt: timeOf(meter?.reset_at),
    limited: percent >= 100,
    windowSeconds: typeof seconds === "number" && seconds > 0 ? seconds : undefined,
  })
}

function windowLabel(seconds: unknown) {
  if (seconds === 604800) return "週間"
  if (seconds === 18000) return "5時間"
  if (typeof seconds !== "number" || seconds <= 0) return "期間"
  if (seconds % 86400 === 0) return `${seconds / 86400}日間`
  if (seconds % 3600 === 0) return `${seconds / 3600}時間`
  return "期間"
}

function claudeMeter(id: string, label: string, value: unknown, windowSeconds: number): Meter | undefined {
  const meter = record(value)
  const raw = finite(meter?.utilization_precise) ?? finite(meter?.utilization)
  if (raw === undefined) return undefined
  return meterOf(id, label, raw, { resetsAt: timeOf(meter?.resets_at), windowSeconds })
}

/**
 * Limits scoped to one model or surface, such as Fable's weekly limit. Claude Code's `/usage` reads them from
 * `limits` entries whose `scope` names the model ("Current week (Fable)"); a model already shown from its own
 * `seven_day_*` field is skipped.
 */
export function claudeScopedMeters(value: unknown, shown: readonly Meter[]): Meter[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): Meter[] => {
    const limit = record(item)
    const scope = record(limit?.scope)
    const scopeName = stringOf(record(scope?.model)?.display_name) ?? stringOf(record(scope?.surface)?.display_name)
    const percent = finite(limit?.percent_precise) ?? finite(limit?.percent)
    if (!scopeName || percent === undefined) return []
    const group = stringOf(limit?.group)
    const weekly = group === "weekly"
    const label = `${weekly ? "週間" : group === "session" ? "5時間" : "期間"}・${scopeName}`
    if (shown.some((meter) => meter.label === label)) return []
    return [
      meterOf(`scoped:${group ?? "limit"}:${scopeName.toLowerCase()}`, label, percent, {
        resetsAt: timeOf(limit?.resets_at),
        limited: limit?.severity === "exceeded" || percent >= 100,
        windowSeconds: weekly ? WEEK : group === "session" ? FIVE_HOURS : undefined,
      }),
    ]
  })
}

type AgyAccount = { id: string; geminiDir?: string }

/** The accounts file the Antigravity ACP plugin rotates through; read the same way, so both see one list. */
function agyAccountsFile() {
  const override = process.env.ANTIGRAVITY_ACP_ACCOUNTS_FILE?.trim()
  if (override) return expandHome(override)
  const base = process.env.XDG_CONFIG_HOME?.trim() || path.join(Global.Path.home, ".config")
  return path.join(base, "opencode", "antigravity-acp-accounts.json")
}

/** Accounts from the accounts file, or the normal `agy` login alone when it lists none. */
export function agyAccounts(raw: unknown): AgyAccount[] {
  const list = record(raw)?.accounts
  const seen = new Set<string>()
  const accounts = (Array.isArray(list) ? list : []).flatMap((item): AgyAccount[] => {
    const entry = record(item)
    const id = stringOf(entry?.id)?.trim()
    if (!id || seen.has(id)) return []
    seen.add(id)
    const dir = stringOf(entry?.geminiDir)?.trim()
    return [dir ? { id, geminiDir: path.resolve(expandHome(dir)) } : { id }]
  })
  return accounts.length > 0 ? accounts : [{ id: "default" }]
}

const AGY_POOLS: Record<string, string> = { gemini: "Gemini", "3p": "Claude・GPT" }

/**
 * Meters from `agy usage --json`. Each group (Gemini models, Claude and GPT models) has a 5-hour and a weekly bucket
 * that report the remaining fraction; a reset at the epoch means no window is running. Falls back to the text table
 * in `response` when a bucket leaves out its fraction.
 */
export function agyMeters(output: string): Meter[] {
  const start = output.indexOf("{")
  const json = record(start < 0 ? undefined : parseJSON(output.slice(start, output.lastIndexOf("}") + 1)))
  const groups = record(record(json?.command)?.data)?.groups
  if (!Array.isArray(groups)) return []
  const table = stringOf(json?.response) ?? ""
  return groups.flatMap((item) => {
    const group = record(item)
    const groupName = stringOf(group?.name) ?? ""
    const buckets = Array.isArray(group?.buckets) ? group.buckets : []
    return buckets.flatMap((value): Meter[] => {
      const bucket = record(value)
      const id = stringOf(bucket?.id)
      if (!id) return []
      const fraction = finite(bucket?.remaining_fraction)
      const remaining = fraction === undefined ? tablePercent(table, groupName, stringOf(bucket?.name)) : fraction * 100
      if (remaining === undefined) return []
      const pool = AGY_POOLS[id.split("-")[0] ?? ""] ?? groupName
      const window = stringOf(bucket?.window)
      const windowSeconds = window === "5h" ? FIVE_HOURS : window === "weekly" ? WEEK : undefined
      const reset = timeOf(bucket?.reset_time)
      return [
        meterOf(
          id,
          `${pool} · ${windowSeconds === FIVE_HOURS ? "5時間" : windowSeconds === WEEK ? "週間" : "期間"}`,
          100 - remaining,
          {
            resetsAt: reset !== undefined && reset > 86_400_000 ? reset : undefined,
            limited: remaining <= 0,
            windowSeconds,
          },
        ),
      ]
    })
  })
}

function tablePercent(table: string, group: string, bucket: string | undefined) {
  if (!bucket) return undefined
  const row = table.split("\n").find((line) => {
    const cells = line.split("\t")
    return cells[0] === group && cells[1] === bucket
  })
  const match = row?.split("\t")[2]?.match(/^(\d+(?:\.\d+)?)%$/)
  return match ? Number(match[1]) : undefined
}

function periodWindow(type: string | undefined, end: number | undefined) {
  if (type?.endsWith("WEEKLY")) return WEEK
  if (type?.endsWith("MONTHLY")) return monthWindow(end)
  return undefined
}

/** A monthly window's length, from one calendar month before its reset. */
function monthWindow(resetsAt: number | undefined) {
  if (resetsAt === undefined) return undefined
  const start = new Date(resetsAt)
  start.setUTCMonth(start.getUTCMonth() - 1)
  return Math.round((resetsAt - start.getTime()) / 1000)
}

function expandHome(file: string) {
  if (file === "~") return Global.Path.home
  if (file.startsWith("~/")) return path.join(Global.Path.home, file.slice(2))
  return file
}

function finite(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function periodLabel(type: string | undefined) {
  if (type?.endsWith("WEEKLY")) return "週間"
  if (type?.endsWith("MONTHLY")) return "月間"
  return "期間"
}

function oauthToken(value: unknown, now: number) {
  const oauth = record(value)
  const token = stringOf(oauth?.accessToken)
  if (!token) return undefined
  const expires = oauth?.expiresAt
  if (typeof expires === "number" && Number.isFinite(expires) && (expires < 1e12 ? expires * 1000 : expires) <= now)
    return "expired" as const
  return token
}

function accountFromToken(token: string) {
  const part = token.split(".")[1]
  if (!part) return undefined
  const claims = record(parseJSON(Buffer.from(part, "base64url").toString()))
  const auth = record(claims?.["https://api.openai.com/auth"])
  const firstOrg = (value: unknown) => (Array.isArray(value) ? stringOf(record(value[0])?.id) : undefined)
  return (
    stringOf(claims?.chatgpt_account_id) ??
    stringOf(auth?.chatgpt_account_id) ??
    firstOrg(claims?.organizations) ??
    firstOrg(auth?.organizations)
  )
}

function originOf(url: string) {
  try {
    return new URL(url).origin
  } catch {
    return undefined
  }
}

function parseJSON(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function record(value: unknown) {
  // SAFETY: only object values pass; callers read fields as unknown and check each one.
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined
}

function stringOf(value: unknown) {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function timeOf(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value
  if (typeof value !== "string") return undefined
  const parsed = Date.parse(value)
  if (!Number.isNaN(parsed)) return parsed
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric
  return undefined
}
