import { Tool } from "@opencode/schema/tool"
import type { Agent } from "@opencode/schema/agent"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Effect, Types } from "effect"
import type { Hooks, Transform } from "./registration.js"

export interface ToolEditor {
  list(): readonly (Tool.Info & { readonly id: string })[]
  get(id: string): (Tool.Info & { readonly id: string }) | undefined
  namespace(namespace: Tool.Namespace): void
  add<
    Input extends Tool.ValueSchema<any>,
    Output extends Tool.ValueSchema<any> | undefined = undefined,
    CMInput extends Tool.ValueSchema<any> = Input,
    CMOutput extends Tool.ValueSchema<any> | undefined = Output,
  >(
    tool: Tool.Info<Input, Output, CMInput, CMOutput>,
  ): void
  /** Updates an existing tool; missing IDs are ignored. */
  update(id: string, update: (tool: Types.Mutable<Tool.Info>) => void): void
  remove(id: string): void
}

export interface ToolHooks {
  readonly "execute.before": {
    tool: string
    readonly info?: Tool.Info
    readonly codemode: boolean
    readonly sessionID: Session.ID
    readonly agent: Agent.ID
    readonly messageID: SessionMessage.ID
    readonly id: Tool.CallID
    input: unknown
  }
  readonly "execute.after": {
    readonly tool: string
    readonly info?: Tool.Info
    readonly codemode: boolean
    readonly sessionID: Session.ID
    readonly agent: Agent.ID
    readonly messageID: SessionMessage.ID
    readonly id: Tool.CallID
    readonly input: unknown
  } & (
    | {
        readonly status: "completed"
        result: Tool.Result
      }
    | {
        readonly status: "error"
        error: Tool.Error
      }
  )
}

// Only execute.before may fail: a Tool.Error rejects the call before the tool runs.
export interface ToolFailures extends Record<keyof ToolHooks, unknown> {
  readonly "execute.before": Tool.Error
  readonly "execute.after": never
}

export interface ToolExecuteInput {
  readonly sessionID: Session.ID
  /** An effective tool name (`read`, `acme_greeting`), a Code Mode path (`acme.greeting`), or `execute` for Code Mode. */
  readonly name: string
  readonly input?: unknown
  /** The call's ID, which permission requests name; generated when absent. */
  readonly id?: string
  /** The assistant message the call belongs to; the Session's newest assistant message when absent. */
  readonly messageID?: SessionMessage.ID
}

export interface ToolDomain {
  readonly transform: Transform<ToolEditor>
  readonly reload: () => Effect.Effect<void>
  /** Currently registered tools, after every transform, keyed by effective name. */
  readonly list: () => Effect.Effect<readonly (Tool.Info & { readonly id: string })[]>
  /**
   * Runs a tool for a Session outside a model step, the way a call from the Session's model runs: with the tools,
   * agent, and permissions of the Session, `execute.before` and `execute.after` hooks, Code Mode, and the server's MCP
   * connections. Permission requests show on the Session and the call waits for them. Fails with `Tool.Error` when
   * the tool fails, is not available to the Session, or the user declines it.
   */
  readonly execute: (input: ToolExecuteInput) => Effect.Effect<Tool.Result, Tool.Error>
  readonly hook: Hooks<ToolHooks, ToolFailures>
}
