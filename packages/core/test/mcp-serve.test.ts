import { expect } from "bun:test"
import { ToolDefinition } from "@opencode/ai/effect"
import { Effect, Layer } from "effect"
import { McpServe } from "@opencode/core/mcp/serve"
import { Service as PluginService } from "@opencode/core/plugin/service"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionToolGateway } from "@opencode/core/session/tool-gateway"
import { Tool } from "@opencode/core/tool"
import { testEffect } from "./lib/effect"

const sessionID = SessionSchema.ID.make("ses_mcp_serve")
const calls: Array<{ readonly name: string; readonly input: unknown }> = []

const gateway = Layer.mock(SessionToolGateway.Service, {
  list: (_, options) =>
    Effect.succeed({
      tools: [
        ToolDefinition.make({
          name: "read",
          description: "Read a file",
          inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", properties: { path: {} } },
          readOnly: true,
        }),
        ToolDefinition.make({ name: "execute", description: "Run Code Mode", inputSchema: { type: "object" } }),
        ...(options?.tools === "all"
          ? [ToolDefinition.make({ name: "acme_hello", description: "Hello", inputSchema: { type: "object" } })]
          : []),
      ].filter((tool) => !options?.exclude?.includes(tool.name)),
      instructions: "# Code Mode catalog",
    }),
  execute: (input) => {
    calls.push({ name: input.name, input: input.input })
    if (input.name === "fail") return Effect.fail(new Tool.Error({ message: "it failed" }))
    if (input.name === "die") return Effect.die(new Error("boom"))
    return Effect.succeed({
      content: [
        { type: "text" as const, text: "done" },
        { type: "file" as const, uri: "data:image/png;base64,iVBORw0K", mime: "image/png" },
        { type: "file" as const, uri: "file:///tmp/report.pdf", mime: "application/pdf", name: "report.pdf" },
      ],
    })
  },
})

const plugins = Layer.mock(PluginService, { awaitActivation: Effect.void })

const it = testEffect(Layer.mergeAll(gateway, plugins))

it.effect("negotiates the protocol version and returns the tool instructions", () =>
  Effect.gen(function* () {
    const known = yield* McpServe.handle(
      sessionID,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { version: "1.2.3" },
    )
    expect(known).toMatchObject({
      id: 1,
      result: {
        protocolVersion: "2024-11-05",
        serverInfo: { name: "opencode", version: "1.2.3" },
        capabilities: { tools: { listChanged: false } },
      },
    })
    expect((known as any).result.instructions).toContain("# Code Mode catalog")

    const unknown = yield* McpServe.handle(sessionID, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    })
    expect((unknown as any).result.protocolVersion).toBe(McpServe.PROTOCOL_VERSIONS[0])
  }),
)

it.effect("lists tools with object schemas, read-only hints, scope, and exclusions", () =>
  Effect.gen(function* () {
    const listed: any = yield* McpServe.handle(sessionID, { jsonrpc: "2.0", id: 1, method: "tools/list" })
    expect(listed.result.tools).toEqual([
      {
        name: "read",
        description: "Read a file",
        inputSchema: { type: "object", properties: { path: {} } },
        annotations: { readOnlyHint: true },
      },
      { name: "execute", description: "Run Code Mode", inputSchema: { type: "object", properties: {} } },
    ])
    const all: any = yield* McpServe.handle(
      sessionID,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { tools: "all", exclude: ["execute"] },
    )
    expect(all.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["read", "acme_hello"])
  }),
)

it.effect("runs tools/call and maps content and failures", () =>
  Effect.gen(function* () {
    const ok: any = yield* McpServe.handle(sessionID, {
      jsonrpc: "2.0",
      id: "a",
      method: "tools/call",
      params: { name: "read", arguments: { path: "/x" } },
    })
    expect(calls.at(-1)).toEqual({ name: "read", input: { path: "/x" } })
    expect(ok.result).toEqual({
      content: [
        { type: "text", text: "done" },
        { type: "image", data: "iVBORw0K", mimeType: "image/png" },
        { type: "resource_link", uri: "file:///tmp/report.pdf", name: "report.pdf", mimeType: "application/pdf" },
      ],
    })

    const failed: any = yield* McpServe.handle(sessionID, {
      jsonrpc: "2.0",
      id: "b",
      method: "tools/call",
      params: { name: "fail" },
    })
    expect(failed.result).toEqual({ content: [{ type: "text", text: "it failed" }], isError: true })

    const died: any = yield* McpServe.handle(sessionID, {
      jsonrpc: "2.0",
      id: "c",
      method: "tools/call",
      params: { name: "die" },
    })
    expect(died.result).toEqual({ content: [{ type: "text", text: "boom" }], isError: true })
  }),
)

it.effect("ignores notifications and rejects malformed requests", () =>
  Effect.gen(function* () {
    expect(yield* McpServe.handle(sessionID, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined()
    expect(yield* McpServe.handle(sessionID, [{ jsonrpc: "2.0", method: "notifications/cancelled" }])).toBeUndefined()
    expect(yield* McpServe.handle(sessionID, { id: 1, method: "ping" })).toMatchObject({
      id: 1,
      error: { code: McpServe.ErrorCode.InvalidRequest },
    })
    expect(yield* McpServe.handle(sessionID, [])).toMatchObject({ error: { code: McpServe.ErrorCode.InvalidRequest } })
  }),
)
