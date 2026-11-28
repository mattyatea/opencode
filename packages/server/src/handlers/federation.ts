import { Credential } from "@opencode/core/credential"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { AbsolutePath } from "@opencode/core/schema"
import { ForbiddenError, InvalidRequestError, MachineNotFoundError } from "@opencode/protocol/errors"
import {
  FEDERATION_HOP_HEADER,
  federationProxyBase,
  type FederationPeer,
  type FederationPeerAddPayload,
} from "@opencode/protocol/groups/federation"
import { ServerInfo } from "@opencode/protocol/groups/server"
import { IntegrationID } from "@opencode/schema/integration-id"
import { Global } from "@opencode/util/global"
import { Base64 } from "effect/encoding"
import { Clock, Effect, Option, Schema } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiSchema } from "effect/http-api"

/** Peers live in the credential store under this integration: the label is the name, the key the password. */
const INTEGRATION = IntegrationID.make("opencode-federation")
/** How long a peer's status is reused before the next list checks it again. */
const STATUS_TTL = 15_000
/** How long a status check waits for the peer's /api/info. */
const CHECK_TIMEOUT = 3_000

// Hop-by-hop headers, our own credentials, and what would let the peer tie the request to the browser's session.
const REQUEST_HEADERS_DROPPED = new Set([
  "host",
  "authorization",
  "cookie",
  "connection",
  "keep-alive",
  "content-length",
  "transfer-encoding",
  "upgrade",
  "origin",
  "referer",
  // Bun's fetch decodes compressed bodies but keeps the header, so ask the peer for none.
  "accept-encoding",
])
const RESPONSE_HEADERS_DROPPED = new Set([
  "connection",
  "keep-alive",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "set-cookie",
  "www-authenticate",
])

const decodeInfo = Schema.decodeUnknownOption(ServerInfo)

type Peer = { readonly id: Credential.ID; readonly name: string; readonly url: string; readonly password: string }
type Status = Omit<FederationPeer, "name" | "url">

/** Whether the `federation` flag is on in the server's base configuration. */
const federationEnabled = Effect.gen(function* () {
  const global = yield* Global.Service
  const locations = yield* LocationServiceMap.Service
  return Flag.enabled("federation").pipe(
    Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(global.config) }))),
    Effect.orElseSucceed(() => false),
  )
})

export const makeFederation = Effect.gen(function* () {
  const enabled = yield* federationEnabled
  const credential = yield* Credential.Service
  const statuses = new Map<string, Status>()

  const requireEnabled = Effect.gen(function* () {
    if (yield* enabled) return
    return yield* new ForbiddenError({ message: "Federation is disabled; enable experimental.federation" })
  })

  // A proxied request must not reach this server's own peers: that would expose a peer's peers and allow loops.
  const requireDirect = (request: HttpServerRequest.HttpServerRequest) =>
    request.headers[FEDERATION_HOP_HEADER]
      ? Effect.fail(new ForbiddenError({ message: "Federation routes are not available through a peer" }))
      : Effect.void

  const peers = Effect.map(credential.list(INTEGRATION), (items) =>
    items.flatMap((item): Peer[] => {
      if (item.value.type !== "key") return []
      const url = item.value.metadata?.url
      return typeof url === "string" ? [{ id: item.id, name: item.label, url, password: item.value.key }] : []
    }),
  )

  const find = (name: string) =>
    Effect.flatMap(peers, (list) => {
      const peer = list.find((item) => item.name === name)
      if (peer) return Effect.succeed(peer)
      return Effect.fail(new MachineNotFoundError({ machine: name, message: `No peer named ${JSON.stringify(name)}.` }))
    })

  const check = (peer: Peer) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const cached = statuses.get(peer.name)
      if (cached && now - cached.checked < STATUS_TTL) return cached
      const response = yield* Effect.tryPromise((signal) =>
        fetch(`${trimmed(peer.url)}/api/info`, {
          headers: { authorization: basic(peer.password), [FEDERATION_HOP_HEADER]: "1" },
          signal: AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT)]),
        }).then(async (response) => ({ status: response.status, body: response.ok ? await response.json() : undefined })),
      ).pipe(Effect.option)
      const status = statusFrom(response._tag === "Some" ? response.value : undefined, now)
      statuses.set(peer.name, status)
      return status
    })

  const describe = (peer: Peer) => Effect.map(check(peer), (status) => ({ name: peer.name, url: peer.url, ...status }))

  return {
    list: Effect.fn("FederationHandler.list")(function* (request: HttpServerRequest.HttpServerRequest) {
      yield* requireEnabled
      yield* requireDirect(request)
      return { data: yield* Effect.forEach(yield* peers, describe, { concurrency: "unbounded" }) }
    }),
    add: Effect.fn("FederationHandler.add")(function* (
      payload: FederationPeerAddPayload,
      request: HttpServerRequest.HttpServerRequest,
    ) {
      yield* requireEnabled
      yield* requireDirect(request)
      const url = URL.parse(payload.url)
      if (!url || (url.protocol !== "http:" && url.protocol !== "https:"))
        return yield* new InvalidRequestError({ message: "The peer URL must be http or https", field: "url" })
      const value = { type: "key" as const, key: payload.password, metadata: { url: trimmed(url.href) } }
      const existing = (yield* peers).find((item) => item.name === payload.name)
      if (existing) yield* credential.update(existing.id, { value })
      if (!existing) yield* credential.create({ integrationID: INTEGRATION, label: payload.name, value })
      statuses.delete(payload.name)
      // Just stored, so it is found.
      return { data: yield* describe(yield* find(payload.name).pipe(Effect.orDie)) }
    }),
    remove: Effect.fn("FederationHandler.remove")(function* (
      name: string,
      request: HttpServerRequest.HttpServerRequest,
    ) {
      yield* requireEnabled
      yield* requireDirect(request)
      yield* credential.remove((yield* find(name)).id)
      statuses.delete(name)
      return HttpApiSchema.NoContent.make()
    }),
    proxy: Effect.fn("FederationHandler.proxy")(function* (
      name: string,
      request: HttpServerRequest.HttpServerRequest,
    ) {
      yield* requireEnabled
      yield* requireDirect(request)
      const peer = yield* find(name)
      const url = new URL(request.url, "http://localhost")
      const path = url.pathname.slice(federationProxyBase(name).length)
      // Only the peer's API, and never its federation routes, which would refuse the hop anyway.
      if (!path.startsWith("/api/") || path.startsWith("/api/experimental/federation"))
        return yield* new ForbiddenError({ message: "Only a peer's /api routes can be proxied" })
      // A browser can put the credential in the query; it is ours, not the peer's.
      url.searchParams.delete("auth_token")
      const headers = new Headers()
      for (const [key, value] of Object.entries(request.headers))
        if (!REQUEST_HEADERS_DROPPED.has(key.toLowerCase())) headers.set(key, value)
      headers.set("authorization", basic(peer.password))
      headers.set(FEDERATION_HOP_HEADER, "1")
      // The router already parsed this request's URL, so converting it cannot fail.
      const body = hasBody(request.method) ? (yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie)).body : undefined
      const response = yield* Effect.tryPromise((signal) =>
        fetch(`${trimmed(peer.url)}${path}${url.search}`, {
          method: request.method,
          headers,
          body,
          // @ts-expect-error Bun and undici need it to stream a request body.
          duplex: "half",
          redirect: "manual",
          signal,
        }),
      ).pipe(Effect.option)
      const now = yield* Clock.currentTimeMillis
      if (response._tag === "None") {
        statuses.set(peer.name, { status: "offline", checked: now })
        return unavailable("FederationPeerUnavailable", `${peer.name} is not reachable`)
      }
      // The peer rejecting our stored password must not look like this server asking the browser to sign in.
      if (response.value.status === 401) {
        statuses.set(peer.name, { status: "unauthorized", checked: now })
        return unavailable("FederationPeerUnauthorized", `${peer.name} rejected the stored password`)
      }
      const forwarded = new Headers()
      response.value.headers.forEach((value, key) => {
        if (!RESPONSE_HEADERS_DROPPED.has(key.toLowerCase())) forwarded.set(key, value)
      })
      return HttpServerResponse.fromWeb(
        new Response(response.value.body, {
          status: response.value.status,
          statusText: response.value.statusText,
          headers: forwarded,
        }),
      )
    }),
  }
})

function statusFrom(response: { status: number; body: unknown } | undefined, checked: number): Status {
  if (!response) return { status: "offline", checked }
  if (response.status === 401) return { status: "unauthorized", checked }
  const info = decodeInfo(response.body)
  if (response.status !== 200 || Option.isNone(info)) return { status: "offline", checked }
  return {
    status: "online",
    checked,
    version: info.value.version,
    ...(info.value.hostname ? { hostname: info.value.hostname } : {}),
  }
}

function unavailable(tag: string, message: string) {
  return HttpServerResponse.jsonUnsafe({ _tag: tag, message }, { status: 502 })
}

function basic(password: string) {
  return `Basic ${Base64.encode(`opencode:${password}`)}`
}

function trimmed(url: string) {
  return url.replace(/\/+$/, "")
}

function hasBody(method: string) {
  return method !== "GET" && method !== "HEAD"
}
