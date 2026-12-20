import { createMemo, createSignal, onCleanup, Show, untrack } from "solid-js"
import { Tooltip } from "@opencode/ui/tooltip"
import type { ComposerEditorModel } from "@/composer/editor/interaction"
import { useLanguage } from "@/runtime/i18n/language"
import { useSettings } from "@/settings/model"
import { errorMessage } from "@/shell/layout/helpers"
import { showToast } from "@/shell/notifications/toast"
import { createTextRange } from "@/composer/editor/dom"
import { encodeChunks, level, RATE, toPcm16 } from "./pcm"
import { DictationWriter } from "./transcript"
import { useDictationTarget } from "./target"
import "./dictation.css"

/**
 * How often a new partial transcript is requested. A tick while a pass runs is skipped, so a slow pass delays only the
 * next tick rather than queueing behind it.
 */
const PARTIAL_MS = 150

/** A model that has not answered `prepare` by then is loading or downloading; say so. */
const LOADING_TOAST_MS = 1500

/** Words the model may still revise are drawn muted through this CSS highlight until they settle. */
const PENDING = "composer-dictation-pending"

type Phase = "idle" | "preparing" | "listening" | "finishing" | "cleaning"

/**
 * Dictation beside the send button: speech is transcribed on the server by a local MLX model and written into the
 * prompt while the user speaks. Shown only while the server offers dictation.
 */
export function ComposerDictation(props: { controller: ComposerEditorModel }) {
  const language = useLanguage()
  const target = useDictationTarget()
  const settings = useSettings()

  const [phase, setPhase] = createSignal<Phase>("idle")
  const [meter, setMeter] = createSignal(0)

  const state: { stop?: (cleanup: boolean) => Promise<void>; abort?: () => void; done?: Promise<void> } = {}

  // A cleanup button beside stop replaces cleanup on stop.
  const cleanupButton = createMemo(() => settings.dictation.cleanup() && settings.dictation.trigger() === "button")

  const fail = (error: unknown) =>
    showToast({
      title: language.t("composer.dictation.error.title"),
      description: errorMessage(error, language.t("common.requestFailed")),
      variant: "error",
    })

  const cleanupModel = () => {
    const key = settings.dictation.model()
    const slash = key?.indexOf("/") ?? -1

    if (!key || slash < 1) return undefined

    return { providerID: key.slice(0, slash), id: key.slice(slash + 1), variant: settings.dictation.variant() }
  }

  const start = async () => {
    // Keep prepare, partials, final transcription and cancellation on the same server for this recording.
    const destination = target()
    if (!destination?.status?.available) return
    const api = destination.sdk.api.experimental.dictation
    const controller = props.controller
    const draft = controller.draft()
    const id = `${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`
    const base = controller.value()
    // One language per recording, even if settings change while the user speaks.
    const recognition = settings.dictation.language()
    const spoken = recognition === "auto" ? undefined : recognition
    setPhase("preparing")

    const stream = await navigator.mediaDevices
      ?.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
      .catch(() => undefined)

    if (!stream) {
      reset()
      showToast({
        title: language.t("composer.dictation.error.title"),
        description: language.t("composer.dictation.error.microphone"),
        variant: "error",
      })

      return
    }

    // Capture starts before the model is ready, so words spoken while it loads are kept.
    const audio = new AudioContext({ sampleRate: RATE })
    const source = audio.createMediaStreamSource(stream)
    const processor = audio.createScriptProcessor(2048, 1, 1)
    const chunks: Int16Array[] = []
    processor.onaudioprocess = (event) => {
      const samples = event.inputBuffer.getChannelData(0)
      chunks.push(toPcm16(samples))
      setMeter(Math.min(1, level(samples) * 8))
    }

    source.connect(processor)
    processor.connect(audio.destination)

    const progress = { busy: false, ended: false }
    // Writes only into the draft dictation started in; another session's draft is left alone.
    const current = () => controller.draft() === draft
    // Keeps text the user types or deletes while dictating instead of replacing it with the next partial pass.
    const writer = new DictationWriter(base)

    const write = (result: { text: string; committed: string }) => {
      if (!current()) return undefined

      const written = writer.update(controller.value(), result)
      controller.setText(written.text)

      return written
    }

    // A partial transcript lands with its unsettled end muted. The editor renders it synchronously, so the range is
    // set in a microtask rather than a frame, which a hidden or occluded window may never run.
    const writePartial = (result: { text: string; committed: string }) => {
      const written = write(result)

      if (!written || !current()) return

      queueMicrotask(() => markPending(controller.editorElement(), written.pendingStart, written.pendingEnd))
    }

    const take = () => encodeChunks(chunks.splice(0))

    const release = () => {
      clearPending()
      clearInterval(timer)
      clearTimeout(loading)
      processor.disconnect()
      source.disconnect()
      stream.getTracks().forEach((track) => track.stop())
      void audio.close()
      setMeter(0)
    }

    const loading = setTimeout(() => {
      if (progress.ended || phase() !== "preparing") return
      showToast({
        title: language.t("composer.dictation.loading.title"),
        description: language.t("composer.dictation.loading.description"),
        variant: "loading",
        duration: 8000,
      })
    }, LOADING_TOAST_MS)

    // Partial passes never overlap: a tick while one runs is skipped, and its audio goes into the next pass.
    const partial = async () => {
      if (progress.busy || progress.ended || phase() !== "listening") return
      progress.busy = true
      await api
        .transcribe({ session: id, audio: take(), final: false, language: spoken })
        .then((result) => {
          if (!progress.ended) writePartial(result)
        })
        .catch((error: unknown) => {
          if (progress.ended) return
          abort()
          fail(error)
        })
      progress.busy = false
    }

    const timer = setInterval(() => void partial(), PARTIAL_MS)

    const abort = () => {
      if (progress.ended) return
      progress.ended = true
      release()
      void api
        .cancel({ session: id })
        .catch(() => undefined)
      reset()
    }

    const stop = (cleanup: boolean) => {
      if (progress.ended) return state.done ?? Promise.resolve()
      progress.ended = true
      state.done = finish(cleanup)

      return state.done
    }

    const finish = async (cleanup: boolean) => {
      release()
      setPhase("finishing")

      // Let a running partial pass land first, so the final pass gets the remaining audio in order.
      while (progress.busy) await new Promise((resolve) => setTimeout(resolve, 20))

      const final = await api
        .transcribe({ session: id, audio: take(), final: true, language: spoken })
        .catch((error: unknown) => {
          fail(error)

          return undefined
        })

      if (final === undefined) return reset()

      // The transcript as spoken lands first; cleanup replaces it only if nobody edited it meanwhile.
      const written = write(final)

      if (!written) return reset()

      // Cleanup rewrites the whole transcript, so it must not run once the user has changed any of it.
      if (cleanup && final.text.trim() && !writer.edited) {
        setPhase("cleaning")
        await api
          .cleanup({
            text: final.text,
            model: cleanupModel(),
            instructions: settings.dictation.instructions().trim() || undefined,
          })
          .then((result) => {
            if (controller.value() !== written.text) return

            const cleaned = writer.update(controller.value(), { text: result.text, committed: result.text })

            if (current()) controller.setText(cleaned.text)
          })
          .catch((error: unknown) =>
            showToast({
              title: language.t("composer.dictation.error.cleanup"),
              description: errorMessage(error, language.t("common.requestFailed")),
              variant: "error",
            }),
          )
      }

      if (current()) controller.restoreFocus()
      reset()
    }

    state.stop = stop
    state.abort = abort

    await api
      .prepare()
      .then(
        () => {
          clearTimeout(loading)

          if (!progress.ended) setPhase("listening")
        },
        (error: unknown) => {
          abort()
          fail(error)
        },
      )
  }

  const reset = () => {
    state.stop = undefined
    state.abort = undefined
    state.done = undefined
    setPhase("idle")
  }

  const toggle = () => {
    const current = phase()

    if (current === "idle") return void start().catch(fail)

    if (current === "preparing") return state.abort?.()

    if (current === "listening")
      return void state.stop?.(untrack(() => settings.dictation.cleanup() && settings.dictation.trigger() === "stop"))
  }

  // Send ends dictation like the stop button, then goes out once the final transcript is written.
  onCleanup(
    props.controller.guardSubmit(() => {
      const current = phase()

      if (current === "preparing") return void state.abort?.()

      if (current === "listening")
        return state.stop?.(untrack(() => settings.dictation.cleanup() && settings.dictation.trigger() === "stop"))

      if (current === "finishing" || current === "cleaning") return state.done
    }),
  )

  onCleanup(() => state.abort?.())

  const label = () =>
    language.t(
      (
        {
          idle: "composer.dictation.start",
          preparing: "composer.dictation.preparing",
          listening: "composer.dictation.stop",
          finishing: "composer.dictation.finishing",
          cleaning: "composer.dictation.cleaning",
        } as const
      )[phase()],
    )

  return (
    // Reading the status only once it has loaded keeps the session view from suspending while it is requested.
    <Show when={target()?.status?.available || phase() !== "idle"}>
      <div data-component="composer-dictation" class="composer-dictation">
        <Show when={phase() === "listening" && cleanupButton()}>
          <Tooltip placement="top" value={language.t("composer.dictation.cleanup")}>
            <button
              type="button"
              data-action="composer-dictation-cleanup"
              class="composer-dictation-button"
              aria-label={language.t("composer.dictation.cleanup")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void state.stop?.(true)}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M2.5 4h11M2.5 8h7M2.5 12h4.5" />
                <path d="M12 9.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z" class="composer-dictation-fill" />
              </svg>
            </button>
          </Tooltip>
        </Show>
        <Tooltip placement="top" value={label()}>
          <button
            type="button"
            data-action="composer-dictation"
            class="composer-dictation-button"
            data-phase={phase()}
            aria-label={label()}
            aria-pressed={phase() === "listening"}
            disabled={phase() === "finishing" || phase() === "cleaning"}
            style={{ "--composer-dictation-level": String(meter()) }}
            onMouseDown={(event) => event.preventDefault()}
            onClick={toggle}
          >
            <span class="composer-dictation-ring" aria-hidden="true" />
            <Show
              when={phase() === "listening"}
              fallback={
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <rect x="5.5" y="1.5" width="5" height="8.5" rx="2.5" />
                  <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5V15M5.5 15h5" />
                </svg>
              }
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <rect x="4.5" y="4.5" width="7" height="7" rx="1.5" class="composer-dictation-fill" />
              </svg>
            </Show>
          </button>
        </Tooltip>
      </div>
    </Show>
  )
}

function markPending(editor: HTMLElement | undefined, start: number, end: number) {
  const highlights = globalThis.CSS?.highlights

  if (!highlights || typeof Highlight === "undefined") return

  if (!editor || start >= end) return clearPending()

  highlights.set(PENDING, new Highlight(createTextRange(editor, start, end)))
}

function clearPending() {
  globalThis.CSS?.highlights?.delete(PENDING)
}
