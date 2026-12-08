/** The prompt dictation would write, and the part of it that later audio may still revise. */
export interface DictationWrite {
  readonly text: string
  readonly pendingStart: number
  readonly pendingEnd: number
}

/**
 * The prompt with the dictation so far: the text the prompt held when dictation started, then the transcript. A
 * space separates them only when the prompt ends in Latin text and the transcript starts with Latin text, since
 * Japanese runs together.
 */
export function withTranscript(base: string, transcript: string) {
  if (!transcript) return base

  if (!base || /\s$/.test(base)) return base + transcript
  const latin = /[\x21-\x7e]$/.test(base) && /^[\x21-\x7e]/.test(transcript)

  return latin ? `${base} ${transcript}` : base + transcript
}

/**
 * Builds the prompt while keeping edits the user makes by hand. Dictation normally replaces its transcript on every
 * partial pass, which would undo a word typed or deleted mid-recording. Once the editor no longer holds what dictation
 * wrote, the user's text becomes the new base and only transcript beyond what they saw is appended.
 */
export class DictationWriter {
  private base: string
  /** The transcript the user last edited; later passes append only what follows it. */
  private frozen: string | undefined
  private transcript = ""
  private written: string
  private changed = false

  constructor(base: string) {
    this.base = base
    this.written = base
  }

  /** The text dictation last wrote, so the caller can tell whether the user has edited it. */
  value() {
    return this.written
  }

  /** Whether the user changed the prompt while dictating. Cleanup replaces the whole transcript, so it must not run. */
  get edited() {
    return this.changed
  }

  update(current: string, result: { readonly text: string; readonly committed: string }): DictationWrite {
    if (current !== this.written) {
      this.changed = true
      this.base = current
      this.frozen = this.transcript
    }

    const skip = this.frozen === undefined ? 0 : commonPrefix(this.frozen, result.text)
    const text = withTranscript(this.base, result.text.slice(skip))
    // The settled part never changes again; only the tail may still be rewritten by the next pass.
    const pending = Math.max(0, result.text.length - result.committed.length)
    this.transcript = result.text
    this.written = text

    return {
      text,
      pendingStart: Math.max(this.base.length, text.length - pending),
      pendingEnd: text.length,
    }
  }
}

/** Length of the start two strings share, in the UTF-16 units the editor's ranges use. */
export function commonPrefix(left: string, right: string) {
  let index = 0
  const length = Math.min(left.length, right.length)

  while (index < length && left.charCodeAt(index) === right.charCodeAt(index)) index++

  return index
}
