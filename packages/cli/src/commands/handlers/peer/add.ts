import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ensurePeerClient, formatPeerList, reportPeerError } from "./common"

const handler = Effect.fn("cli.peer.add")(function* (input: Runtime.Input<typeof Commands.commands.peer.commands.add>) {
  // Read from stdin so the password never appears in the process list or shell history.
  if (process.stdin.isTTY)
    return yield* Effect.fail(
      new Error(
        "Pipe the peer's password on stdin, for example: ssh peer opencode service get password | opencode peer add <name> <url>",
      ),
    )
  const password = (yield* Effect.promise(() => Bun.stdin.text())).trim()
  if (!password) return yield* Effect.fail(new Error("No password on stdin."))
  const client = yield* ensurePeerClient()
  const peer = yield* Effect.tryPromise({
    try: (signal) => client.experimental.federation.peer.add({ name: input.name, url: input.url, password }, { signal }),
    catch: (cause) => cause,
  })
  process.stdout.write(formatPeerList([peer]) + EOL)
})

export default Runtime.handler(Commands.commands.peer.commands.add, (input) =>
  handler(input).pipe(Effect.catch((error) => reportPeerError(error, input.name))),
)
