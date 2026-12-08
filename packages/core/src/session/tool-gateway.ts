export * as SessionToolGateway from "./tool-gateway.js"

import { StreamEvent, type ToolDefinition } from "@opencode/ai/effect"
import { Identifier } from "@opencode/schema/identifier"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Cause, Context, Effect, Layer, Result } from "effect"
import { CodeModeCatalog } from "../codemode/catalog.js"
import { CodeModeInstructions } from "../codemode/instructions.js"
import { Permission } from "../permission.js"
import { Tool } from "../tool.js"
import { ToolOutput } from "../tool-output.js"
import { QuestionTool } from "../tool/plugin/question.js"
import { SessionContext } from "./context.js"
import type { AgentNotFoundError } from "./error.js"
import { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"

/**
 * Which tools a listing holds. `session` is what a model in the Session is offered: its direct tools and Code Mode's
 * `execute`, which reaches the rest. `all` also lists every Code Mode tool as a tool of its own.
 */
export type Scope = "session" | "all"

export interface ListOptions {
  readonly tools?: Scope
  /** Effective tool names to leave out of the listing. They can still be called by name. */
  readonly exclude?: ReadonlyArray<string>
}

export interface Listing {
  readonly tools: ReadonlyArray<ToolDefinition>
  /** How to use the listed tools: the Code Mode catalog, when `execute` is listed. */
  readonly instructions?: string
}

export interface ExecuteInput {
  readonly sessionID: SessionSchema.ID
  /** An effective tool name, a Code Mode path such as `acme.greeting`, or `execute` for Code Mode. */
  readonly name: string
  readonly input?: unknown
  /** The call's ID, which permission requests name; generated when absent. */
  readonly id?: string
  /** The assistant message the call belongs to; the Session's newest assistant message when absent. */
  readonly messageID?: SessionMessage.ID
}

/**
 * Runs a Session's tools outside a model step, for clients that drive them over a protocol such as MCP. A call takes
 * the same path a call the Session's model makes: the tool snapshot of the Session's agent and permissions,
 * `execute.before` and `execute.after` hooks, Code Mode, each tool's own permission requests (shown on the Session
 * like any other), the server's MCP connections and credentials, and the Session's output bounding.
 */
export interface Interface {
  readonly list: (sessionID: SessionSchema.ID, options?: ListOptions) => Effect.Effect<Listing, AgentNotFoundError>
  /** Fails with `Tool.Error` when the tool fails, is unknown, or the user declines its permission request. */
  readonly execute: (input: ExecuteInput) => Effect.Effect<Tool.NormalizedResult, Tool.Error | AgentNotFoundError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionToolGateway") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const context = yield* SessionContext.Service
    const store = yield* SessionStore.Service
    const toolOutput = yield* ToolOutput.Service

    const latestAssistant = (sessionID: SessionSchema.ID) =>
      store.messages({ sessionID, limit: 1, order: "desc", type: "assistant" }).pipe(
        Effect.map((messages) => messages[0]?.id),
        Effect.orElseSucceed(() => undefined),
      )

    return Service.of({
      list: Effect.fn("SessionToolGateway.list")(function* (sessionID, options) {
        const { tools } = yield* context.tools(sessionID)
        const exclude = new Set(options?.exclude ?? [])
        const listed = [
          ...tools.definitions,
          ...(options?.tools === "all" ? (tools.codeModeDefinitions?.() ?? []) : []),
        ].filter((definition) => !exclude.has(definition.name))
        const instructions =
          tools.codeModeCatalog !== undefined && listed.some((definition) => definition.name === "execute")
            ? CodeModeInstructions.render(CodeModeCatalog.summarize(tools.codeModeCatalog))
            : undefined
        return { tools: listed, ...(instructions === undefined ? {} : { instructions }) }
      }),
      execute: Effect.fn("SessionToolGateway.execute")(function* (input) {
        const { agent, tools } = yield* context.tools(input.sessionID)
        const messageID = input.messageID ?? (yield* latestAssistant(input.sessionID)) ?? SessionMessage.ID.create()
        const result = yield* tools
          .execute({
            sessionID: input.sessionID,
            agent: agent.id,
            messageID,
            call: StreamEvent.toolCall({
              id: input.id ?? `call_${Identifier.ascending()}`,
              name: input.name,
              input: input.input ?? {},
            }),
          })
          .pipe(
            // Declines travel as defects so a tool cannot turn a "no" into output (see SessionModelRequest); here the
            // caller is a client, so they become the call's error.
            Effect.catchCauseFilter(
              (cause) => {
                const decline = cause.reasons
                  .map((r) => (Cause.isDieReason(r) ? r.defect : Cause.isFailReason(r) ? r.error.error : undefined))
                  .find(
                    (value): value is Permission.DeclinedError | QuestionTool.CancelledError =>
                      value instanceof Permission.DeclinedError || value instanceof QuestionTool.CancelledError,
                  )
                return decline ? Result.succeed(decline) : Result.fail(cause)
              },
              (decline) =>
                Effect.fail(
                  new Tool.Error({
                    message:
                      decline instanceof QuestionTool.CancelledError
                        ? decline.message
                        : "The user declined this tool call",
                    error: decline,
                  }),
                ),
            ),
          )
        return yield* toolOutput.truncate(result)
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [SessionContext.node, SessionStore.node, ToolOutput.node],
})
