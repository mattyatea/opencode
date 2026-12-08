import type { McpApi } from "@opencode/client/promise/api"
import type { Mcp } from "@opencode/schema/mcp"
import type { Types } from "effect"
import type { MCPServeInput } from "../effect/mcp.js"
import type { Transform } from "./registration.js"

export interface MCPEditor {
  list(): readonly [string, Types.DeepMutable<Mcp.ServerConfig>][]
  get(name: string): Types.DeepMutable<Mcp.ServerConfig> | undefined
  set(name: string, config: Mcp.ServerConfig): void
  update(name: string, update: (config: Types.DeepMutable<Mcp.ServerConfig>) => void): void
  remove(name: string): void
}

export type { MCPServeInput } from "../effect/mcp.js"

export interface MCPDomain extends Pick<McpApi, "list"> {
  readonly transform: Transform<MCPEditor>
  readonly reload: () => Promise<void>
  /**
   * Answers a message as OpenCode's own MCP server for a Session (see the Effect SDK's `mcp.serve`). Resolves to the
   * JSON-RPC response, or `undefined` for a notification. Aborting `signal` interrupts a running tool call.
   */
  readonly serve: (input: MCPServeInput & { readonly signal?: AbortSignal }) => Promise<unknown>
}
