import { expect } from "bun:test"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const setup = Effect.gen(function* () {
  const tmp = yield* tmpdirScoped("opencode-session-mcp-")
  const home = yield* tmpdirScoped("opencode-session-mcp-config-")
  yield* Effect.promise(() => writeFile(path.join(tmp.path, "hello.txt"), "hello from mcp\n"))
  const handler = yield* ServerFetch.make({
    app: { version: "test" },
    database: { path: ":memory:" },
    fs: { filewatcher: false },
    models: { fetch: false },
    // Keep the developer's own config, plugins, and MCP servers out.
    config: { project: false, directory: home.path },
  })
  const created = yield* Effect.promise(async () => {
    const response = await handler(
      new Request("http://opencode.local/api/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "MCP", location: { directory: tmp.path } }),
      }),
    )
    expect(response.status).toBe(200)
    return ((await response.json()) as { data: { id: string } }).data
  })
  const url = (query = "") => `http://opencode.local/api/experimental/session/${created.id}/mcp${query}`
  const post = (body: unknown, query?: string) =>
    Effect.promise(() =>
      handler(
        new Request(url(query), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: typeof body === "string" ? body : JSON.stringify(body),
        }),
      ),
    )
  const rpc = (method: string, params: unknown = {}, query?: string) =>
    post({ jsonrpc: "2.0", id: 1, method, params }, query).pipe(
      Effect.flatMap((response) => {
        expect(response.status).toBe(200)
        return Effect.promise(() => response.json() as Promise<{ id: number; result?: any; error?: any }>)
      }),
    )
  return { tmp, handler, url, post, rpc }
})

it.live("serves a session's tools over MCP", () =>
  Effect.gen(function* () {
    const { tmp, rpc } = yield* setup

    const initialized = yield* rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {} })
    expect(initialized.result).toMatchObject({
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "opencode", version: "test" },
    })

    const listed = yield* rpc("tools/list")
    const names: string[] = listed.result.tools.map((tool: { name: string }) => tool.name)
    expect(names.length).toBeGreaterThan(0)
    for (const tool of listed.result.tools) expect(tool.inputSchema.type).toBe("object")

    const read = yield* rpc("tools/call", { name: "read", arguments: { path: path.join(tmp.path, "hello.txt") } })
    expect(read.result.isError).toBeUndefined()
    expect(JSON.stringify(read.result.content)).toContain("hello from mcp")

    const missing = yield* rpc("tools/call", { name: "no_such_tool", arguments: {} })
    expect(missing.result.isError).toBe(true)
  }).pipe(Effect.scoped),
)

it.live("lists every tool flat with tools=all and leaves out excluded tools", () =>
  Effect.gen(function* () {
    const { rpc } = yield* setup
    const session: string[] = (yield* rpc("tools/list")).result.tools.map((tool: { name: string }) => tool.name)
    const all: string[] = (yield* rpc("tools/list", {}, "?tools=all")).result.tools.map(
      (tool: { name: string }) => tool.name,
    )
    expect(all.length).toBeGreaterThanOrEqual(session.length)
    for (const name of session) expect(all).toContain(name)

    const excluded = session[0]
    const rest: string[] = (yield* rpc("tools/list", {}, `?exclude=${excluded},unknown`)).result.tools.map(
      (tool: { name: string }) => tool.name,
    )
    expect(rest).not.toContain(excluded)
    expect(rest.length).toBe(session.length - 1)
  }).pipe(Effect.scoped),
)

it.live("answers notifications, batches, bad JSON, unknown methods, and the transport's other verbs", () =>
  Effect.gen(function* () {
    const { handler, url, post, rpc } = yield* setup

    expect((yield* post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202)

    const batch = yield* post([
      { jsonrpc: "2.0", id: "a", method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: "b", method: "nope" },
    ])
    expect(batch.status).toBe(200)
    expect(yield* Effect.promise(() => batch.json())).toEqual([
      { jsonrpc: "2.0", id: "a", result: {} },
      { jsonrpc: "2.0", id: "b", error: { code: -32601, message: "Method not found: nope" } },
    ])

    const bad = yield* post("{not json")
    expect(bad.status).toBe(400)
    expect(yield* Effect.promise(() => bad.json())).toMatchObject({ error: { code: -32700 } })

    expect((yield* rpc("tools/call", {})).error).toMatchObject({ code: -32602 })

    const stream = yield* Effect.promise(() => handler(new Request(url())))
    expect(stream.status).toBe(405)
    const close = yield* Effect.promise(() => handler(new Request(url(), { method: "DELETE" })))
    expect(close.status).toBe(204)
  }).pipe(Effect.scoped),
)

it.live("answers 404 for a session that does not exist", () =>
  Effect.gen(function* () {
    const { handler } = yield* setup
    const response = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/api/experimental/session/ses_missing/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        }),
      ),
    )
    expect(response.status).toBe(404)
  }).pipe(Effect.scoped),
)
