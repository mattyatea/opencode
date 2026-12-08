import type { McpApi } from "@opencode/client/effect/api"
import type { Mcp } from "@opencode/schema/mcp"
import type { Session } from "@opencode/schema/session"
import type { Effect, Types } from "effect"
import type { Transform } from "./registration.js"

export interface MCPEditor {
  list(): readonly [string, Types.DeepMutable<Mcp.ServerConfig>][]
  get(name: string): Types.DeepMutable<Mcp.ServerConfig> | undefined
  set(name: string, config: Mcp.ServerConfig): void
  update(name: string, update: (config: Types.DeepMutable<Mcp.ServerConfig>) => void): void
  remove(name: string): void
}

export interface MCPServeInput {
  readonly sessionID: Session.ID
  /** One MCP JSON-RPC message or a batch, as received. */
  readonly message: unknown
  /** `session` (default) lists the Session model's own tools and Code Mode's `execute`; `all` lists every tool flat. */
  readonly tools?: "session" | "all"
  /** Tool names left out of `tools/list`. */
  readonly exclude?: ReadonlyArray<string>
}

export interface MCPDomain extends Pick<McpApi<unknown>, "list"> {
  readonly transform: Transform<MCPEditor>
  readonly reload: () => Effect.Effect<void>
  /**
   * Answers a message as OpenCode's own MCP server for a Session, the server `opencode mcp serve` and
   * `POST /api/experimental/session/:sessionID/mcp` expose: `initialize`, `tools/list`, `tools/call`, and `ping`.
   * Calls run as `tool.execute` runs them. Resolves to the JSON-RPC response, or `undefined` for a notification.
   */
  readonly serve: (input: MCPServeInput) => Effect.Effect<unknown>
}
