import { createResource } from "solid-js"
import { type ServerSDK, useServerSDK } from "@/runtime/server/client"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"

/** Prefer recognition on the app's own server, including when the draft belongs to an SSH or federation peer. */
export function useDictationTarget() {
  const session = useServerSDK()
  const servers = useServers()
  const global = useGlobal()
  const [target] = createResource(
    () => {
      const own = servers.list.find(servers.current)
      return (own && global.serverCtx(ServerConnection.key(own))?.sdk) ?? session
    },
    async (own) => {
      const first = await probe(own)
      if (first.status?.available || own === session) return first
      // A device without a speech model can still use a capable session server, as before.
      return probe(session)
    },
  )

  return () => (target.state === "ready" ? target() : undefined)
}

async function probe(sdk: ServerSDK) {
  const status = await sdk.api.experimental.dictation.status().catch(() => undefined)
  return { sdk, status }
}
