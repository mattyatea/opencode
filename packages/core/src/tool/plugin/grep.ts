export * as GrepTool from "./grep.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import path from "path"
import { Config } from "../../config.js"
import { FileSystem } from "../../filesystem.js"
import { Location } from "../../location.js"
import { FileAccess } from "../../file-access.js"
import { Permission } from "../../permission.js"
import { Ripgrep } from "../../ripgrep.js"
import { ToolOutput } from "../../tool-output.js"
import { NonNegativeInt, RelativePath } from "../../schema.js"
import { ToolSearch } from "../search.js"

export const name = "grep"

export const Input = Schema.Struct({
  pattern: FileSystem.GrepInput.fields.pattern
    .check(Schema.isMinLength(1, { message: "Pattern must not be empty" }))
    .annotate({
      description: "Regular expression or literal text to match in file contents.",
    }),
  path: Schema.optionalKey(RelativePath).annotate({
    description: "File or directory to search. Defaults to the current working directory.",
  }),
  include: FileSystem.GrepInput.fields.include.annotate({
    description: 'Glob pattern to filter files (for example, "*.js" or "*.{ts,tsx}")',
  }),
  literal: FileSystem.GrepInput.fields.literal.annotate({
    description:
      "Treat `pattern` as exact text instead of a regular expression (default: false). When true, alternation (`|`) and other regex operators are matched literally; omit `literal` for regex searches.",
  }),
  caseSensitive: FileSystem.GrepInput.fields.caseSensitive.annotate({
    description: "Use case-sensitive matching (default: true).",
  }),
  limit: FileSystem.GrepInput.fields.limit.annotate({
    description: `Maximum matching lines, or files with output="files" (default: ${FileSystem.DEFAULT_SEARCH_LIMIT}). Context output is additionally capped at 1,000 total lines and 200,000 preview characters.`,
  }),
  context: Schema.optionalKey(NonNegativeInt.check(Schema.isLessThanOrEqualTo(20))).annotate({
    description:
      'Neighboring lines before and after each match (0–20, default: 0). Overlapping context is merged. Ignored with output="files".',
  }),
  output: Schema.optionalKey(Schema.Literals(["content", "files"])).annotate({
    description:
      'Use "content" (default) for code or values; use "files" only to locate distinct matching file paths, without their contents.',
  }),
})

export const Output = Schema.Array(
  Schema.Union([
    Schema.Struct({ ...FileSystem.Match.fields, context: Schema.optionalKey(Schema.Boolean) }),
    FileSystem.Entry,
  ]),
)
type EncodedOutput = typeof Output.Encoded

type EncodedMatch = Extract<EncodedOutput[number], { readonly entry: unknown }>

const isContext = (match: EncodedOutput[number]) => "context" in match && match.context === true

// A line longer than the limit is previewed as a window around its first match, which can hide the others.
const note = (match: EncodedMatch) => {
  const count = match.submatches.length
  if (count < 2 || match.text.length <= Ripgrep.MAX_LINE_CHARS) return ""
  return ` (${count < Ripgrep.MAX_SUBMATCHES ? count : `${count}+`} matches, showing the first)`
}

const notice = (shown: number) =>
  `(Results are truncated: showing first ${shown} results. Consider using a more specific path or pattern.)`

// Shows whole matches up to the tool output byte limit, leaving room for the truncation notice. Context lines and
// file paths (output="files") are shown as they come, but only matches count toward "Found" and the notice.
const render = (matches: EncodedOutput, truncated: boolean, maxBytes = ToolOutput.MAX_BYTES) => {
  const total = matches.filter((match) => !isContext(match)).length
  const lines =
    matches.length === 0
      ? ["No matches found"]
      : matches.some((match) => "entry" in match)
        ? [`Found ${total} matches`]
        : []
  const budget = maxBytes - Buffer.byteLength(`\n\n${notice(total)}`)
  let bytes = lines.reduce((size, line) => size + Buffer.byteLength(line) + 1, 0)
  let current = ""
  let shown = 0
  let rendered = 0
  for (const match of matches) {
    const next = !("entry" in match)
      ? [match.path]
      : [
          ...(current === match.entry.path ? [] : [...(current ? [""] : []), `${match.entry.path}:`]),
          match.context
            ? `  Context ${match.line}: ${match.text}`
            : `  Line ${match.line}${note(match)}: ${match.text}`,
        ]
    const size = next.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0)
    if (bytes + size > budget) break
    bytes += size
    lines.push(...next)
    if ("entry" in match) current = match.entry.path
    rendered++
    if (!isContext(match)) shown++
  }
  const cut = truncated || rendered < matches.length
  if (cut) lines.push("", notice(shown))
  return { content: lines.join("\n"), truncated: cut }
}

/** Format raw search matches into concise model content. */
export const toModelContent = (matches: EncodedOutput, truncated = false) => render(matches, truncated).content

/** Grep leaf that defaults its filesystem root to the active Location. */
export const Plugin = {
  id: "opencode.tool.grep",
  effect: Effect.fn("GrepTool.Plugin")(function* (ctx: Context) {
    const ripgrep = yield* Ripgrep.Service
    const location = yield* Location.Service
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const config = yield* Config.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false, readOnly: true },
          description:
            'Search file contents with ripgrep regex or literal text; reuse known owner paths via `path`/`include`, widen scope if needed, and match declaration syntax—not references/imports—when locating definitions. Use output="files" only to locate files, not matched code or nearby values; use default content with `context` for local facts, and read the file for larger bodies.',
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const target = yield* access.resolve({ path: input.path ?? "." })
              yield* ToolSearch.available(target.environment)
              yield* access.authorizeExternal([target], context)
              yield* permission.assert({
                action: name,
                resources: [input.pattern],
                save: ["*"],
                metadata: {
                  root: ".",
                  path: input.path,
                  include: input.include,
                  literal: input.literal,
                  caseSensitive: input.caseSensitive,
                  limit: input.limit,
                  context: input.context,
                  output: input.output,
                },
                ...Permission.invocation(context),
              })
              const root = target.absolute
              const type = yield* ToolSearch.pathType(target.environment.files, root, input.path ?? ".")
              const cwd = type === "directory" ? root : path.dirname(root)
              const search = {
                environment: target.environment,
                cwd,
                pattern: input.pattern,
                file: type === "file" ? path.basename(root) : undefined,
                include: input.include,
                literal: input.literal,
                caseSensitive: input.caseSensitive,
                limit: input.limit ?? FileSystem.DEFAULT_SEARCH_LIMIT,
              }
              const result =
                input.output === "files"
                  ? yield* ToolSearch.bounded(search.limit, (limit) => ripgrep.grepFiles({ ...search, limit })).pipe(
                      Effect.map((result) => ({
                        ...result,
                        items: result.items.map((entry) => ({
                          ...entry,
                          path: RelativePath.make(path.relative(location.directory, path.resolve(cwd, entry.path))),
                        })),
                      })),
                    )
                  : input.context
                    ? yield* ripgrep.grepContext({ ...search, context: input.context }).pipe(
                        Effect.timeoutOrElse({
                          duration: FileSystem.DEFAULT_SEARCH_TIMEOUT_MS,
                          orElse: () =>
                            Effect.fail(
                              new ToolFailure({
                                message: "Search timed out. Consider using a more specific path or pattern.",
                              }),
                            ),
                        }),
                      )
                    : yield* ToolSearch.bounded(search.limit, (limit) => ripgrep.grep({ ...search, limit }))
              return {
                matches: result.items.map((match) =>
                  !("entry" in match)
                    ? match
                    : {
                        ...match,
                        entry: FileSystem.Entry.make({
                          ...match.entry,
                          path: RelativePath.make(
                            path.relative(location.directory, path.resolve(cwd, match.entry.path)),
                          ),
                        }),
                      },
                ),
                truncated: result.truncated,
                maxBytes: Config.latest(yield* config.entries(), "tool_output")?.max_bytes,
              }
            }).pipe(
              Effect.map((result) => {
                const rendered = render(
                  result.matches.map((match) => ({
                    ...match,
                    ...("entry" in match
                      ? { entry: { ...match.entry, path: path.resolve(location.directory, match.entry.path) } }
                      : { path: path.resolve(location.directory, match.path) }),
                  })),
                  result.truncated,
                  result.maxBytes,
                )
                return {
                  output: result.matches,
                  content: rendered.content,
                  metadata: {
                    matches: result.matches.filter((match) => !isContext(match)).length,
                    truncated: rendered.truncated,
                  },
                }
              }),
              Effect.mapError((error) => {
                if (error instanceof ToolFailure) return error
                if (error instanceof Ripgrep.InvalidGlobError)
                  return new ToolFailure({ message: `Invalid glob in include ${error.message}` })
                if (error instanceof Ripgrep.InvalidPatternError)
                  return new ToolFailure({ message: `Invalid regex pattern: ${error.message}` })
                return new ToolFailure({ message: `Unable to grep for ${input.pattern}`, error })
              }),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
