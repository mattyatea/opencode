import { createInterface } from "node:readline"
import { Effect, Option } from "effect"
import { OpenCode, type OpenCodeClient } from "@opencode/client/promise"
import { Service } from "@opencode/client/effect/service"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"
import { findSession } from "../../../session-target"
import { errorMessage } from "../../../util/error"

// stdout carries only MCP messages, one JSON-RPC message per line; everything else goes to stderr.
export default Runtime.handler(
  Commands.commands.mcp.commands.serve,
  Effect.fn("cli.mcp.serve")(function* (input) {
    const { endpoint } = yield* ServerConnection.resolve()
    const headers = Service.headers(endpoint) ?? {}
    const client = OpenCode.make({ baseUrl: endpoint.url, headers })
    const sessionID = yield* Effect.tryPromise({
      try: () => target(client, Option.getOrUndefined(input.session), Option.getOrUndefined(input.agent)),
      catch: (cause) => new Error(`opencode mcp serve: ${errorMessage(cause)}`),
    })
    process.stderr.write(`opencode mcp serve: serving the tools of session ${sessionID}\n`)
    const url = new URL(`api/experimental/session/${encodeURIComponent(sessionID)}/mcp`, withSlash(endpoint.url))
    url.searchParams.set("tools", input.tools)
    const exclude = Option.getOrUndefined(input.exclude)
    if (exclude) url.searchParams.set("exclude", exclude)
    yield* Effect.promise(() => relay(url, headers))
  }),
)

async function target(client: OpenCodeClient, session: string | undefined, agent: string | undefined) {
  if (session) {
    const found = await findSession(client, session)
    if (!found) throw new Error(`Session not found: ${session}`)
    return found.id
  }
  const created = await client.session.create({
    title: "MCP server",
    agent,
    location: { directory: process.cwd() },
  })
  return created.id
}

/** Forwards each stdin line to the session's MCP endpoint and writes each response as a line, as they finish. */
async function relay(url: URL, headers: Record<string, string>) {
  const pending = new Set<Promise<void>>()
  const controller = new AbortController()
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const write = (message: unknown) => {
    process.stdout.write(JSON.stringify(message) + "\n")
  }
  const send = async (line: string) => {
    const id = requestID(line)
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: line,
        signal: controller.signal,
      })
      if (response.status === 202) return
      const text = await response.text()
      const body = parse(text)
      if (body !== undefined && (response.ok || isRpcResponse(body))) return write(body)
      if (id !== undefined) write(rpcError(id, `OpenCode server answered ${response.status}: ${text.slice(0, 500)}`))
    } catch (error) {
      if (controller.signal.aborted) return
      if (id !== undefined) write(rpcError(id, `OpenCode server unreachable: ${errorMessage(error)}`))
    }
  }
  for await (const line of lines) {
    if (line.trim() === "") continue
    const task = send(line).finally(() => pending.delete(task))
    pending.add(task)
  }
  // The client closed stdin: finish the calls in flight, then exit.
  await Promise.all(pending)
}

function withSlash(base: string) {
  return base.endsWith("/") ? base : `${base}/`
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function requestID(line: string): string | number | undefined {
  const message = parse(line)
  if (typeof message !== "object" || message === null || Array.isArray(message)) return undefined
  const id = (message as { id?: unknown }).id
  return typeof id === "string" || typeof id === "number" ? id : undefined
}

function isRpcResponse(body: unknown) {
  return typeof body === "object" && body !== null && (body as { jsonrpc?: unknown }).jsonrpc === "2.0"
}

function rpcError(id: string | number, message: string) {
  return { jsonrpc: "2.0", id, error: { code: -32603, message } }
}
