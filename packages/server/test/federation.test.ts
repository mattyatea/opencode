import { expect } from "bun:test"
import { isForbiddenError, OpenCode } from "@opencode/client"
import { FEDERATION_HOP_HEADER, federationProxyBase } from "@opencode/protocol/groups/federation"
import { Effect } from "effect"
import { HttpServer } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"

const basic = (password: string) => `Basic ${btoa(`opencode:${password}`)}`

const start = Effect.fnUntraced(function* (password: string, federation: boolean) {
  const directory = (yield* tmpdirScoped("opencode-federation-")).path
  const started = yield* ServerProcess.start<never, never>({
    password,
    app: { version: "test-version" },
    database: { path: ":memory:" },
    models: { fetch: false },
    config: { directory, project: false, content: JSON.stringify({ experimental: { federation } }) },
    fs: { filewatcher: false },
    hostname: "127.0.0.1",
    port: 0,
  })
  const base = HttpServer.formatAddress(started.address)
  return { base, directory, api: OpenCode.make({ baseUrl: base, headers: { authorization: basic(password) } }) }
})

it.live("forwards a client to a peer through the server it signed in to", () =>
  Effect.gen(function* () {
    const home = yield* start("home-secret", true)
    const peer = yield* start("peer-secret", false)

    const added = yield* Effect.promise(() =>
      home.api.experimental.federation.peer.add({ name: "lab", url: peer.base, password: "peer-secret" }),
    )
    expect(added).toMatchObject({ name: "lab", url: peer.base, status: "online", version: "test-version" })
    // The password is stored, never returned.
    expect(JSON.stringify(yield* Effect.promise(() => home.api.experimental.federation.peer.list()))).not.toContain(
      "peer-secret",
    )

    // A client whose base URL is the proxy prefix talks to the peer with only the home's credential.
    const proxied = OpenCode.make({
      baseUrl: `${home.base}${federationProxyBase("lab")}`,
      headers: { authorization: basic("home-secret") },
    })
    const created = yield* Effect.promise(() =>
      proxied.session.create({ title: "made through home", location: { directory: peer.directory } }),
    )
    // The session belongs to the peer, which runs it; the home stores nothing.
    expect((yield* Effect.promise(() => peer.api.session.get({ sessionID: created.id }))).title).toBe(
      "made through home",
    )
    expect(
      (yield* Effect.promise(() => home.api.session.list({}))).data.some((session) => session.id === created.id),
    ).toBe(false)

    // Event streams pass through as they arrive.
    const events = yield* Effect.promise(() =>
      fetch(`${home.base}${federationProxyBase("lab")}/api/event`, {
        headers: { authorization: basic("home-secret") },
      }),
    )
    expect(events.headers.get("content-type")).toContain("text/event-stream")
    const reader = events.body!.getReader()
    const first = new TextDecoder().decode((yield* Effect.promise(() => reader.read())).value)
    expect(first).toContain("server.connected")
    yield* Effect.promise(() => reader.cancel())

    // Without the home's credential nothing is forwarded.
    const anonymous = yield* Effect.promise(() => fetch(`${home.base}${federationProxyBase("lab")}/api/project`))
    expect(anonymous.status).toBe(401)
  }),
)

it.live("refuses to chain peers or reach outside a peer's API", () =>
  Effect.gen(function* () {
    const home = yield* start("home-secret", true)
    const peer = yield* start("peer-secret", true)
    yield* Effect.promise(() =>
      home.api.experimental.federation.peer.add({ name: "lab", url: peer.base, password: "peer-secret" }),
    )
    const headers = { authorization: basic("home-secret") }

    // The peer's own federation routes, and anything outside /api, stay closed through the proxy.
    const statuses = yield* Effect.promise(() =>
      Promise.all(
        ["/api/experimental/federation/peer", "/openapi.json"].map((path) =>
          fetch(`${home.base}${federationProxyBase("lab")}${path}`, { headers }).then((response) => response.status),
        ),
      ),
    )
    expect(statuses).toEqual([403, 403])

    // A request that already crossed one server cannot use federation routes on the next.
    const hop = yield* Effect.promise(() =>
      fetch(`${peer.base}/api/experimental/federation/peer`, {
        headers: { authorization: basic("peer-secret"), [FEDERATION_HOP_HEADER]: "1" },
      }),
    )
    expect(hop.status).toBe(403)
  }),
)

it.live("reports a peer that rejects the stored password without asking the client to sign in", () =>
  Effect.gen(function* () {
    const home = yield* start("home-secret", true)
    const peer = yield* start("peer-secret", false)
    const added = yield* Effect.promise(() =>
      home.api.experimental.federation.peer.add({ name: "lab", url: peer.base, password: "wrong" }),
    )
    expect(added.status).toBe("unauthorized")

    const response = yield* Effect.promise(() =>
      fetch(`${home.base}${federationProxyBase("lab")}/api/project`, {
        headers: { authorization: basic("home-secret") },
      }),
    )
    expect(response.status).toBe(502)
    expect(response.headers.get("www-authenticate")).toBeNull()
    expect(yield* Effect.promise(() => response.json())).toMatchObject({ _tag: "FederationPeerUnauthorized" })
  }),
)

it.live("keeps federation routes closed while the flag is off", () =>
  Effect.gen(function* () {
    const home = yield* start("home-secret", false)
    const error = yield* Effect.promise(() =>
      home.api.experimental.federation.peer.list().then(
        () => undefined,
        (error) => error,
      ),
    )
    expect(isForbiddenError(error)).toBe(true)
  }),
)
