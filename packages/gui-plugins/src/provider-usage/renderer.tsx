import { HoverCard } from "@kobalte/core/hover-card"
import { createKeyed, Style, type Plugin } from "@opencode/plugin/gui"
import { BuiltinSlot } from "@opencode/plugin/gui/builtin"
import { ProviderUsage } from "@opencode/schema/provider-usage"
import { createSignal, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import css from "./provider-usage.css?inline"
import type ProviderUsageDefinition from "./index"
import { paceOf, type Pace } from "./pace"

type Mode = "used" | "remaining"

type Tone = "warn" | "hot" | "full" | undefined

const REFRESH_EVERY = 300_000

// A failed fetch, as when the window starts before its server answers, retries after 5 s, doubling up to the refresh.
const RETRY_FIRST = 5_000

/**
 * The usage entry (`ProviderUsage.Provider.id`) behind a model provider; undefined for providers without one. With
 * several Antigravity accounts each is its own entry, `antigravity:<account>`.
 */
function usageFor(providerID: string) {
  switch (providerID) {
    case "claude-agent":
    case "anthropic":
      return "claude"
    case "opencode-go":
      return "opencode"
    case "openai":
      return "openai"
    case "xai":
      return "xai"
    case "antigravity-acp":
      return "antigravity"
    default:
      return undefined
  }
}

/**
 * Subscription usage of the composer's selected model beside its model and variant selects: a ring with the most-used
 * limit of that model's provider, and a popover with every limit, its reset time and a refresh. The server's provider usage
 * plugin reads the providers and caches them for five minutes.
 */
const setup: Plugin.Setup<typeof ProviderUsageDefinition> = (ctx) => {
  const [state, setState] = createStore<{
    snapshot?: ProviderUsage.Snapshot
    failed: boolean
    loading: boolean
  }>({ failed: false, loading: false })

  const mode = (): Mode => ctx.stores.display.value.mode

  // The routed session's server, else the app's own server on Home and drafts.
  const server = () => {
    const session = ctx.sessions.current()

    if (session) return session.server

    return ctx.servers
      .list()
      .map((id) => ctx.servers.get(id))
      .find((ref) => ref?.builtin)
  }

  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryDelay = RETRY_FIRST

  onCleanup(() => clearTimeout(retryTimer))

  // The pace moves with the clock, not only with new usage.
  const [now, setNow] = createSignal(Date.now())
  const clockTimer = setInterval(() => setNow(Date.now()), 60_000)

  onCleanup(() => clearInterval(clockTimer))

  const load = (fresh: boolean) => {
    const ref = server()

    if (!ref?.connected || state.loading) return
    clearTimeout(retryTimer)
    setState("loading", true)
    void ref.client
      .rpc(ProviderUsage.Definition)
      .snapshot({ fresh }, { signal: ctx.signal })
      .then(
        (snapshot) => {
          if (ctx.signal.aborted) return
          retryDelay = RETRY_FIRST
          setNow(Date.now())
          setState({ snapshot, failed: false, loading: false })
        },
        () => {
          if (ctx.signal.aborted) return
          setState({ failed: true, loading: false })
          retryTimer = setTimeout(() => load(false), retryDelay)
          retryDelay = Math.min(retryDelay * 2, REFRESH_EVERY)
        },
      )
  }

  // Fetches from the server in use whenever it changes or reconnects, then every five minutes while it stays.
  createKeyed(
    () => {
      const ref = server()

      return ref?.connected ? ref.id : undefined
    },
    () => {
      load(false)
      const timer = setInterval(() => load(false), REFRESH_EVERY)
      onCleanup(() => clearInterval(timer))
    },
  )

  const toggleMode = () =>
    void ctx.stores.display.update((draft) => {
      draft.mode = draft.mode === "used" ? "remaining" : "used"
    })

  // The usage of the subscription behind the composer's selected model, one entry per account; none for providers
  // without one.
  const routed = (providerID: string | undefined) => {
    const id = providerID === undefined ? undefined : usageFor(providerID)

    if (!id) return undefined

    const providers = state.snapshot?.providers.filter(
      (provider) => (provider.id === id || provider.id.startsWith(`${id}:`)) && provider.state !== "signed-out",
    )

    return providers && providers.length > 0 ? providers : undefined
  }

  // The limit the ring shows: the most-used one of the selected model's provider. Antigravity counts only the quota
  // pool the model draws from (Gemini, or Claude and GPT) and, as the ACP plugin moves to the next account when one
  // runs out, the first account in the accounts file that still has room in that pool.
  const ringMeter = (providers: readonly ProviderUsage.Provider[], modelID: string | undefined) => {
    const top = (meters: readonly ProviderUsage.Meter[]) => meters.toSorted((a, b) => b.usedPercent - a.usedPercent)[0]

    if (!providers[0]?.id.startsWith("antigravity")) return top(providers.flatMap((provider) => provider.meters))

    const pool = /^(claude|gpt)/i.test(modelID ?? "") ? "3p-" : "gemini-"

    const binding = providers.flatMap((provider) => {
      const meter = top(provider.meters.filter((item) => item.id.startsWith(pool)))

      return meter ? [meter] : []
    })

    return binding.find((meter) => meter.usedPercent < 100) ?? top(binding)
  }

  const Meters = (props: { provider: ProviderUsage.Provider }) => (
    <For each={props.provider.meters}>
      {(meter) => {
        const pace = () => paceOf(meter, now())

        return (
          <div class="row" data-tone={tone(meter.usedPercent, mode())}>
            <div class="line">
              <span>{meter.label}</span>
              <span class="meta">
                <Show when={meter.resetsAt}>{(at) => <span>{resetText(at())}</span>}</Show>
                <span class="value">{percentText(meter.usedPercent, mode())}</span>
              </span>
            </div>
            <div class="bar">
              <div class="fill" style={{ width: `${shown(meter.usedPercent, mode())}%` }} />
              <Show when={pace()}>
                {(value) => (
                  // Where the bar would be now if the limit were used evenly across its window.
                  <div class="expected" style={{ left: `${shown(value().expected, mode())}%` }} />
                )}
              </Show>
            </div>
            <Show when={pace()}>
              {(value) => (
                <div class="pace" data-pace={value().kind} title={ctx.t("pace.hint")}>
                  {paceText(value())}
                </div>
              )}
            </Show>
          </div>
        )
      }}
    </For>
  )

  const Section = (props: { provider: ProviderUsage.Provider; title?: string }) => (
    <section>
      <div class="head">
        <span>
          <strong>{props.title ?? props.provider.name}</strong>
          <Show when={props.provider.state === "ready" && props.provider.detail}>
            {(plan) => <span> · {capitalize(plan())}</span>}
          </Show>
        </span>
        <Show when={props.provider.state === "unavailable"}>
          <span class="muted">{props.provider.detail ?? ctx.t("unavailable")}</span>
        </Show>
      </div>
      <Meters provider={props.provider} />
    </section>
  )

  ctx.add(Style, css)
  ctx.add(BuiltinSlot, {
    at: "composer.controls",
    order: 10,
    render: (input) => (
      <Show when={routed(input.providerID)}>
        {(providers) => (
          // The card opens on hover or focus, like a tooltip, and stays open while the pointer is over it.
          <HoverCard
            placement="top-end"
            gutter={8}
            overflowPadding={16}
            openDelay={150}
            closeDelay={200}
            onOpenChange={(open) => {
              if (open) load(false)
            }}
          >
            <HoverCard.Trigger
              as="button"
              type="button"
              data-slot="provider-usage-trigger"
              aria-label={ctx.t("title")}
              onMouseDown={(event: MouseEvent) => event.preventDefault()}
            >
              <Show when={ringMeter(providers(), input.modelID)}>
                {(meter) => (
                  <span
                    data-slot="provider-usage-ring"
                    data-tone={
                      tone(meter().usedPercent, mode()) ??
                      (paceOf(meter(), now())?.kind === "over" ? "warn" : undefined)
                    }
                  >
                    <svg viewBox="0 0 20 20" aria-hidden="true">
                      <circle class="track" cx="10" cy="10" r="8" stroke-width="3" />
                      <circle
                        class="progress"
                        cx="10"
                        cy="10"
                        r="8"
                        stroke-width="3"
                        pathLength="100"
                        stroke-dasharray={`${shown(meter().usedPercent, mode())} 100`}
                      />
                    </svg>
                  </span>
                )}
              </Show>
            </HoverCard.Trigger>
            <HoverCard.Portal>
              <HoverCard.Content data-slot="provider-usage-panel" aria-label={ctx.t("title")}>
                <For each={providers()}>
                  {(provider) => (
                    <Section provider={provider} title={providers().length > 1 ? provider.name : ctx.t("title")} />
                  )}
                </For>
                <Show
                  when={state.snapshot?.providers.filter(
                    (other) =>
                      !providers().some((provider) => provider.id === other.id) && other.state !== "signed-out",
                  )}
                >
                  {(others) => (
                    <Show when={others().length > 0}>
                      <details class="other-providers">
                        <summary>{ctx.t("otherProviders")}</summary>
                        <For each={others()}>{(other) => <Section provider={other} />}</For>
                      </details>
                    </Show>
                  )}
                </Show>
                <footer>
                  <span>
                    {state.failed
                      ? ctx.t("failed")
                      : ctx.t("checkedAt", { time: clock(state.snapshot?.checkedAt ?? Date.now()) })}
                  </span>
                  <span class="actions">
                    <button type="button" title={ctx.t("mode.toggle")} onClick={toggleMode}>
                      {ctx.t(mode() === "used" ? "mode.used" : "mode.remaining")}
                    </button>
                    <button type="button" disabled={state.loading} onClick={() => load(true)}>
                      {ctx.t("refresh")}
                    </button>
                  </span>
                </footer>
              </HoverCard.Content>
            </HoverCard.Portal>
          </HoverCard>
        )}
      </Show>
    ),
  })

  function paceText(pace: Pace) {
    const ratio = pace.ratio.toFixed(1)

    if (pace.kind === "over" && pace.exhaustsAt !== undefined)
      return ctx.t("pace.over", { time: when(pace.exhaustsAt), ratio })

    const percent = Math.round(mode() === "used" ? pace.projected : 100 - pace.projected)

    return ctx.t(mode() === "used" ? "pace.used" : "pace.remaining", { percent: String(percent), ratio })
  }

  function resetText(at: number) {
    if (at <= Date.now()) return ctx.t("reset")

    return ctx.t("resetsAt", { time: when(at) })
  }

  function when(at: number) {
    const date = new Date(at)
    const now = new Date()
    const sameDay = date.toDateString() === now.toDateString()
    const locale = ctx.locale.locale()
    const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(date)

    if (sameDay) return time

    const day =
      at - now.getTime() < 6 * 86_400_000
        ? new Intl.DateTimeFormat(locale, { weekday: "short" }).format(date)
        : new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric" }).format(date)

    return `${day} ${time}`
  }

  function clock(at: number) {
    return new Intl.DateTimeFormat(ctx.locale.locale(), { hour: "2-digit", minute: "2-digit" }).format(new Date(at))
  }
}

export default setup

function capitalize(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function shown(usedPercent: number, mode: Mode) {
  return mode === "used" ? usedPercent : Math.min(100, Math.max(0, 100 - usedPercent))
}

function percentText(usedPercent: number, mode: Mode) {
  return `${Math.round(shown(usedPercent, mode))}%`
}

function tone(usedPercent: number, mode: Mode): Tone {
  if (usedPercent >= 95) return "hot"

  if (usedPercent >= 80) return "warn"

  if (mode === "remaining" && Math.round(shown(usedPercent, mode)) === 100) return "full"

  return undefined
}
