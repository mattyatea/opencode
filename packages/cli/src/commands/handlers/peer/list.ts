import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ensurePeerClient, formatPeerList, reportPeerError } from "./common"

const handler = Effect.fn("cli.peer.list")(function* () {
  const client = yield* ensurePeerClient()
  const peers = yield* Effect.tryPromise({
    try: (signal) => client.experimental.federation.peer.list({ signal }),
    catch: (cause) => cause,
  })
  process.stdout.write(formatPeerList(peers) + EOL)
})

export default Runtime.handler(Commands.commands.peer.commands.list, () =>
  handler().pipe(Effect.catch((error) => reportPeerError(error))),
)
