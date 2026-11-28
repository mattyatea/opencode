import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ensurePeerClient, reportPeerError } from "./common"

const handler = Effect.fn("cli.peer.remove")(function* (
  input: Runtime.Input<typeof Commands.commands.peer.commands.remove>,
) {
  const client = yield* ensurePeerClient()
  yield* Effect.tryPromise({
    try: (signal) => client.experimental.federation.peer.remove({ name: input.name }, { signal }),
    catch: (cause) => cause,
  })
  process.stdout.write(`Removed peer ${input.name}.${EOL}`)
})

export default Runtime.handler(Commands.commands.peer.commands.remove, (input) =>
  handler(input).pipe(Effect.catch((error) => reportPeerError(error, input.name))),
)
