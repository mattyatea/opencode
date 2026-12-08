import { expect, test } from "bun:test"
import { commonPrefix, DictationWriter, withTranscript } from "./transcript"

test("appends the transcript to the prompt it started from", () => {
  expect(withTranscript("", "こんにちは")).toBe("こんにちは")
  expect(withTranscript("修正して。", "")).toBe("修正して。")
  expect(withTranscript("修正して。", "次に")).toBe("修正して。次に")
  expect(withTranscript("Fix", "useEffect")).toBe("Fix useEffect")
  expect(withTranscript("Fix ", "useEffect")).toBe("Fix useEffect")
  expect(withTranscript("修正", "useEffect")).toBe("修正useEffect")
})

test("replaces its partial transcript while the prompt is untouched", () => {
  const writer = new DictationWriter("")

  expect(writer.update("", { text: "こんにちは", committed: "" })).toEqual({
    text: "こんにちは",
    pendingStart: 0,
    pendingEnd: 5,
  })
  expect(writer.update("こんにちは", { text: "こんにちは世界", committed: "こんにちは" })).toEqual({
    text: "こんにちは世界",
    pendingStart: 5,
    pendingEnd: 7,
  })
  expect(writer.edited).toBe(false)
})

test("keeps text typed at the end and appends what is said next", () => {
  const writer = new DictationWriter("")
  writer.update("", { text: "こんにちは世界", committed: "こんにちは世界" })

  expect(writer.update("こんにちは世界！", { text: "こんにちは世界", committed: "こんにちは世界" }).text).toBe(
    "こんにちは世界！",
  )
  expect(writer.update("こんにちは世界！", { text: "こんにちは世界です", committed: "こんにちは世界" }).text).toBe(
    "こんにちは世界！です",
  )
  expect(writer.edited).toBe(true)
})

test("keeps a deleted word deleted while new words arrive", () => {
  const writer = new DictationWriter("")
  writer.update("", { text: "こんにちは世界", committed: "こんにちは世界" })

  expect(writer.update("こんにちは", { text: "こんにちは世界", committed: "こんにちは世界" }).text).toBe("こんにちは")
  expect(writer.update("こんにちは", { text: "こんにちは世界です", committed: "こんにちは世界" }).text).toBe(
    "こんにちはです",
  )
})

test("keeps a word replaced by hand", () => {
  const writer = new DictationWriter("")
  writer.update("", { text: "こんにちは世界", committed: "こんにちは世界" })

  expect(writer.update("こんにちは日本", { text: "こんにちは世界", committed: "こんにちは世界" }).text).toBe(
    "こんにちは日本",
  )
  expect(writer.update("こんにちは日本", { text: "こんにちは世界です", committed: "こんにちは世界" }).text).toBe(
    "こんにちは日本です",
  )
})

test("appends new speech after the prompt is cleared", () => {
  const writer = new DictationWriter("")
  writer.update("", { text: "こんにちは世界", committed: "こんにちは世界" })

  expect(writer.update("", { text: "こんにちは世界", committed: "こんにちは世界" }).text).toBe("")
  expect(writer.update("", { text: "こんにちは世界です", committed: "こんにちは世界" }).text).toBe("です")
})

test("keeps text typed while the model is preparing", () => {
  const writer = new DictationWriter("")

  expect(writer.update("メモ: ", { text: "テスト", committed: "" }).text).toBe("メモ: テスト")
  expect(writer.edited).toBe(true)
})

test("marks only the unsettled tail as pending after an edit", () => {
  const writer = new DictationWriter("")
  writer.update("", { text: "こんにちは世界", committed: "こんにちは" })
  writer.update("こんにちは日本", { text: "こんにちは世界", committed: "こんにちは" })

  expect(writer.update("こんにちは日本", { text: "こんにちは世界です", committed: "こんにちは世界" })).toEqual({
    text: "こんにちは日本です",
    pendingStart: 7,
    pendingEnd: 9,
  })
  expect(writer.update("こんにちは日本です", { text: "こんにちは世界です", committed: "こんにちは世界です" })).toEqual({
    text: "こんにちは日本です",
    pendingStart: 9,
    pendingEnd: 9,
  })
})

test("measures the shared start of two transcripts", () => {
  expect(commonPrefix("こんにちは世界", "こんにちは世界です")).toBe(7)
  expect(commonPrefix("abc", "abd")).toBe(2)
  expect(commonPrefix("", "abc")).toBe(0)
})
