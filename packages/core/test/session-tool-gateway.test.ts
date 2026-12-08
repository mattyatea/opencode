import { expect } from "bun:test"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Permission } from "@opencode/core/permission"
import { SessionContext } from "@opencode/core/session/context"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionStore } from "@opencode/core/session/store"
import { SessionToolGateway } from "@opencode/core/session/tool-gateway"
import { Tool } from "@opencode/core/tool"
import { ToolOutput } from "@opencode/core/tool-output"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Exit, Layer } from "effect"
import { testEffect } from "./lib/effect"

const sessionID = SessionSchema.ID.make("ses_tool_gateway")
const seen: any[] = []

// What each tool name does when the snapshot runs it.
const behaviour: Record<string, () => Effect.Effect<any, any>> = {
  ok: () => Effect.succeed({ content: [{ type: "text", text: "fine" }] }),
  declined: () => Effect.die(new Permission.DeclinedError()),
  failed: () => Effect.fail(new Tool.Error({ message: "tool failed" })),
  broken: () => Effect.die(new Error("boom")),
}

const context = Layer.mock(SessionContext.Service, {
  // A non-function member, which Layer.mock cannot stub; the gateway never reads it.
  request: {} as SessionContext.Interface["request"],
  tools: () =>
    Effect.succeed({
      session: {} as any,
      agent: { id: "build" } as any,
      tools: {
        definitions: [],
        execute: (input: any) => {
          seen.push(input)
          return behaviour[input.call.name]()
        },
      },
    }),
})

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([SessionToolGateway.node]), [
    SessionContext.node.replace(context),
    SessionStore.node.replace(Layer.mock(SessionStore.Service, { messages: () => Effect.succeed([]) })),
    ToolOutput.node.replace(Layer.mock(ToolOutput.Service, { truncate: (result) => Effect.succeed(result) })),
  ]),
)

it.effect("runs a call through the session's snapshot with a fresh call and message ID", () =>
  Effect.gen(function* () {
    const gateway = yield* SessionToolGateway.Service
    const result = yield* gateway.execute({ sessionID, name: "ok", input: { a: 1 } })
    expect(result.content).toEqual([{ type: "text", text: "fine" }])
    const call = seen.at(-1)
    expect(call).toMatchObject({ sessionID, agent: "build", call: { name: "ok", input: { a: 1 } } })
    expect(call.call.id).toStartWith("call_")
    expect(call.messageID).toStartWith("msg_")
  }),
)

it.effect("turns a declined permission request into a tool error", () =>
  Effect.gen(function* () {
    const gateway = yield* SessionToolGateway.Service
    const exit = yield* gateway.execute({ sessionID, name: "declined" }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(JSON.stringify(exit.cause)).toContain("The user declined this tool call")
    const failed = yield* gateway.execute({ sessionID, name: "failed" }).pipe(Effect.flip)
    expect(failed.message).toBe("tool failed")
  }),
)

it.effect("leaves other defects as defects", () =>
  Effect.gen(function* () {
    const gateway = yield* SessionToolGateway.Service
    const exit = yield* gateway.execute({ sessionID, name: "broken" }).pipe(Effect.exit)
    expect(Exit.isFailure(exit) && exit.cause.reasons.some((reason) => reason._tag === "Die")).toBe(true)
  }),
)
