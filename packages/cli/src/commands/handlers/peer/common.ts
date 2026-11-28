import {
  isForbiddenError,
  isInvalidRequestError,
  isMachineNotFoundError,
  OpenCode,
  type FederationPeer,
} from "@opencode/client/promise"
import { Service } from "@opencode/client/effect/service"
import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Server, Standalone } from "../../commands"
import { ServerConnection } from "../../../services/server-connection"
import { ServiceConfig } from "../../../services/service-config"
import { errorMessage } from "../../../util/error"

export const ensurePeerClient = Effect.fn("cli.peer.client")(function* () {
  const standalone = yield* Effect.serviceOption(Standalone)
  if (Option.getOrElse(standalone, () => false))
    return yield* Effect.fail(
      new Error("--standalone starts a server for this command only; peers belong to one that keeps running."),
    )
  const serverFlag = yield* Effect.serviceOption(Server).pipe(Effect.map(Option.flatten))
  const config = yield* ServiceConfig.read()
  if (Option.isNone(serverFlag) && config.disabled === true)
    return yield* Effect.fail(
      new Error("Managing peers requires the background service; run `opencode service unset disabled` first."),
    )
  const server = yield* ServerConnection.resolve()
  return OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })
})

export function formatPeerList(peers: ReadonlyArray<FederationPeer>) {
  if (peers.length === 0) return "No peers added."
  const nameWidth = Math.max(...peers.map((peer) => peer.name.length))
  const statusWidth = Math.max(...peers.map((peer) => peer.status.length))
  return peers
    .map((peer) =>
      [peer.name.padEnd(nameWidth), peer.status.padEnd(statusWidth), peer.url, peer.hostname, peer.version]
        .filter((part) => part !== undefined)
        .join("  "),
    )
    .join(EOL)
}

export function reportPeerError(error: unknown, name?: string) {
  return Effect.sync(() => {
    process.stderr.write(formatPeerError(error, name) + EOL)
    process.exitCode = 1
  })
}

function formatPeerError(error: unknown, name?: string) {
  if (isForbiddenError(error))
    return "Federation is experimental and disabled on this server. Turn it on with OPENCODE_FLAGS=federation or experimental.federation: true in your config."
  if (isInvalidRequestError(error)) return error.message
  if (isMachineNotFoundError(error)) return `No peer named ${JSON.stringify(name ?? error.machine)}.`
  return errorMessage(error)
}
