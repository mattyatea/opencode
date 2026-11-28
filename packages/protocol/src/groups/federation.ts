import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
import { ConflictError, ForbiddenError, InvalidRequestError, MachineNotFoundError } from "../errors.js"

const root = "/api/experimental/federation"

export const FEDERATION_PROXY_PATH = `${root}/proxy/:name/*`

/** The prefix a client puts before a peer's own paths to reach that peer through this server. */
export const federationProxyBase = (name: string) => `${root}/proxy/${encodeURIComponent(name)}`

/**
 * Set on every request a server forwards to a peer. A peer refuses federation routes that carry it, so a proxied
 * client can neither list the peer's own peers nor bounce a request back.
 */
export const FEDERATION_HOP_HEADER = "x-opencode-federation-hop"

const EXPERIMENTAL = "Behind the federation flag. Experimental: may change without compatibility guarantees."

const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.federation.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

export const FederationPeerName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{1,62}$/)).annotate({
  identifier: "Federation.PeerName",
  description: "Lowercase letters, digits and hyphens, starting with a letter, 2 to 63 characters.",
})

export const FederationPeerStatus = Schema.Literals(["online", "offline", "unauthorized"]).annotate({
  identifier: "Federation.PeerStatus",
})

export const FederationPeer = Schema.Struct({
  name: FederationPeerName,
  url: Schema.String,
  status: FederationPeerStatus,
  /** When the status was last checked, in Unix milliseconds. */
  checked: Schema.Number,
  /** The peer's hostname and version from its /api/info, while it answers. */
  hostname: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Federation.Peer" })
export type FederationPeer = typeof FederationPeer.Type

export const FederationPeerAddPayload = Schema.Struct({
  name: FederationPeerName,
  url: Schema.String.annotate({ description: "The peer server's base URL, such as http://100.87.11.19:49374." }),
  password: Schema.String.annotate({ description: "The peer server's password. Stored, never returned." }),
}).annotate({ identifier: "Federation.PeerAddPayload" })
export type FederationPeerAddPayload = typeof FederationPeerAddPayload.Type

const proxy = {
  params: { name: FederationPeerName },
  success: Schema.Unknown,
  error: [ForbiddenError, MachineNotFoundError],
}

const proxyAnnotations = (method: string) =>
  annotations(
    `proxy.${method}`,
    `Proxy a ${method.toUpperCase()} request to a peer`,
    "Forward the request after the peer name to that peer with this server's credential for it, and stream its response back. Only /api paths are forwarded.",
  )

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const FederationEndpoints = [
  HttpApiEndpoint.get("federation.peer.list", `${root}/peer`, {
    success: Schema.Struct({ data: Schema.Array(FederationPeer) }),
    error: [ForbiddenError],
  }).annotateMerge(
    annotations("peer.list", "List peers", "List the peer servers this server federates with and whether each answers."),
  ),
  HttpApiEndpoint.post("federation.peer.add", `${root}/peer`, {
    payload: FederationPeerAddPayload,
    success: Schema.Struct({ data: FederationPeer }),
    error: [ForbiddenError, InvalidRequestError, ConflictError],
  }).annotateMerge(
    annotations(
      "peer.add",
      "Add or replace a peer",
      "Store a peer server's URL and password in the credential store, replacing a peer of the same name.",
    ),
  ),
  HttpApiEndpoint.delete("federation.peer.remove", `${root}/peer/:name`, {
    params: { name: FederationPeerName },
    success: HttpApiSchema.NoContent,
    error: [ForbiddenError, MachineNotFoundError],
  }).annotateMerge(annotations("peer.remove", "Remove a peer", "Forget a peer server and its stored password.")),
  HttpApiEndpoint.get("federation.proxy.get", FEDERATION_PROXY_PATH, proxy).annotateMerge(proxyAnnotations("get")),
  HttpApiEndpoint.post("federation.proxy.post", FEDERATION_PROXY_PATH, proxy).annotateMerge(proxyAnnotations("post")),
  HttpApiEndpoint.put("federation.proxy.put", FEDERATION_PROXY_PATH, proxy).annotateMerge(proxyAnnotations("put")),
  HttpApiEndpoint.patch("federation.proxy.patch", FEDERATION_PROXY_PATH, proxy).annotateMerge(
    proxyAnnotations("patch"),
  ),
  HttpApiEndpoint.delete("federation.proxy.delete", FEDERATION_PROXY_PATH, proxy).annotateMerge(
    proxyAnnotations("delete"),
  ),
] as const
