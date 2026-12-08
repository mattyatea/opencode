export * as McpServe from "./serve.js"

import type { ToolDefinition } from "@opencode/ai/effect"
import { isRecord } from "@opencode/util/record"
import { Cause, Effect } from "effect"
import { awaitActivation } from "../plugin/service.js"
import type { SessionSchema } from "../session/schema.js"
import { SessionToolGateway } from "../session/tool-gateway.js"
import type { Tool } from "../tool.js"

/**
 * The MCP server OpenCode offers over its Session tools (`opencode mcp serve` and
 * `POST /api/experimental/session/:sessionID/mcp`): one JSON-RPC message in, its response out. It speaks the tools
 * capability of MCP only, without server-sent requests, so it works over request/response transports.
 */

/** Newest first; an unknown requested version gets the newest. */
export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const

export interface Options extends SessionToolGateway.ListOptions {
  readonly version?: string
}

type Id = string | number | null

export interface Response {
  readonly jsonrpc: "2.0"
  readonly id: Id
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown }
}

export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
} as const

export const error = (id: Id, code: number, message: string): Response => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
})

/**
 * Answers one JSON-RPC message, or a batch. Notifications and batches of only notifications answer `undefined`, which
 * an HTTP transport sends as 202 Accepted.
 */
export const handle = Effect.fn("McpServe.handle")(function* (
  sessionID: SessionSchema.ID,
  message: unknown,
  options: Options = {},
) {
  // Like a model step, wait for plugins so an early request sees the agents and tools they register.
  yield* awaitActivation
  if (Array.isArray(message)) {
    if (message.length === 0) return error(null, ErrorCode.InvalidRequest, "Empty batch")
    const responses = yield* Effect.forEach(message, (item) => guarded(sessionID, item, options), { concurrency: 8 })
    const answered = responses.filter((response) => response !== undefined)
    return answered.length === 0 ? undefined : answered
  }
  return yield* guarded(sessionID, message, options)
})

// A failure or defect outside a tool call, such as a Session whose agent no longer exists, answers that request with an
// error; an interruption stays one. (An interrupt-only cause carries no typed failure.)
const guarded = (sessionID: SessionSchema.ID, message: unknown, options: Options) =>
  one(sessionID, message, options).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.succeed(
            error(
              isRecord(message) && isId(message.id) ? message.id : null,
              ErrorCode.InternalError,
              causeMessage(cause),
            ),
          ),
    ),
  )

const causeMessage = (cause: Cause.Cause<unknown>) => {
  const squashed = Cause.squash(cause)
  if (squashed instanceof globalThis.Error) return squashed.message
  if (isRecord(squashed) && typeof squashed.message === "string") return squashed.message
  return String(squashed)
}

const one = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, message: unknown, options: Options) {
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    const id = isRecord(message) && isId(message.id) ? message.id : null
    return error(id, ErrorCode.InvalidRequest, "Invalid JSON-RPC request")
  }
  // A notification (no id), such as notifications/initialized or notifications/cancelled, gets no response.
  if (!("id" in message) || message.id === undefined) return undefined
  if (!isId(message.id)) return error(null, ErrorCode.InvalidRequest, "Invalid JSON-RPC id")
  const id = message.id
  const params = isRecord(message.params) ? message.params : {}
  const gateway = yield* SessionToolGateway.Service
  switch (message.method) {
    case "initialize": {
      const listing = yield* gateway.list(sessionID, options)
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : undefined
      return result(id, {
        protocolVersion: PROTOCOL_VERSIONS.find((version) => version === requested) ?? PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "opencode", title: "OpenCode", version: options.version ?? "unknown" },
        instructions: [INSTRUCTIONS, listing.instructions].filter(Boolean).join("\n\n"),
      })
    }
    case "ping":
      return result(id, {})
    case "tools/list": {
      const listing = yield* gateway.list(sessionID, options)
      return result(id, { tools: listing.tools.map(listed) })
    }
    case "tools/call": {
      if (typeof params.name !== "string" || params.name === "")
        return error(id, ErrorCode.InvalidParams, "tools/call needs a tool name")
      // A tool's failure, or a defect, answers as a failed call, as a model step records it; an interruption stays one.
      return yield* gateway
        .execute({ sessionID, name: params.name, input: isRecord(params.arguments) ? params.arguments : {} })
        .pipe(
          Effect.map((value) => result(id, called(value))),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.succeed(result(id, { content: [{ type: "text", text: causeMessage(cause) }], isError: true })),
          ),
        )
    }
    default:
      return error(id, ErrorCode.MethodNotFound, `Method not found: ${message.method}`)
  }
})

const INSTRUCTIONS =
  "OpenCode's tools for one OpenCode session: they run inside OpenCode with that session's agent, permissions, hooks, and MCP connections. A call that needs approval waits until someone answers it in OpenCode."

const isId = (value: unknown): value is Id => typeof value === "string" || typeof value === "number" || value === null

const result = (id: Id, value: unknown): Response => ({ jsonrpc: "2.0", id, result: value })

const listed = (definition: ToolDefinition) => ({
  name: definition.name,
  description: definition.description,
  inputSchema: objectSchema(definition.inputSchema),
  ...(definition.readOnly === true ? { annotations: { readOnlyHint: true } } : {}),
})

// MCP requires an object schema at the top level.
function objectSchema(schema: unknown) {
  if (!isRecord(schema)) return { type: "object", properties: {} }
  const { $schema: _, ...rest } = schema
  if (rest.type === undefined && rest.properties !== undefined) return { ...rest, type: "object" }
  if (rest.type === "object" && rest.properties === undefined) return { ...rest, properties: {} }
  if (rest.type !== "object") return { type: "object", properties: {} }
  return rest
}

const called = (value: Tool.NormalizedResult) => {
  const content = value.content.map((item) => {
    if (item.type === "text") return { type: "text", text: item.text }
    const inline = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s.exec(item.uri)
    if (inline && item.mime.startsWith("image/")) return { type: "image", data: inline[2], mimeType: item.mime }
    if (inline && item.mime.startsWith("audio/")) return { type: "audio", data: inline[2], mimeType: item.mime }
    if (inline)
      return { type: "resource", resource: { uri: item.name ?? "data:", mimeType: item.mime, blob: inline[2] } }
    return { type: "resource_link", uri: item.uri, name: item.name ?? item.uri, mimeType: item.mime }
  })
  return { content: content.length === 0 ? [{ type: "text", text: "" }] : content }
}
