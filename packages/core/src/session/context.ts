export * as SessionContext from "./context.js"

import { Model } from "../model.js"
import { Permission } from "../permission.js"
import type { Message, ToolEntry } from "@opencode/ai/effect"
import { Context, Effect, Layer } from "effect"
import { Agent } from "../agent.js"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { CodeModeCatalog } from "../codemode/catalog.js"
import { CodeModeAgents } from "../codemode/agents.js"
import { CodeModeApi } from "../codemode/api.js"
import { CodeModeInstructions } from "../codemode/instructions.js"
import { CodeModeRepl } from "../codemode/repl.js"
import { CodeModeTool } from "../codemode/tool.js"
import { BlobStore } from "../blob-store.js"
import { Config } from "../config.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { FileMutation } from "../file-mutation.js"
import { FileWrite } from "../file-write.js"
import { Flag } from "../flag.js"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { InstructionDiscovery } from "../instruction-discovery.js"
import { Instructions } from "../instructions/index.js"
import { AgentInstructions } from "../instructions/agent.js"
import { InstructionBuiltIns } from "../instructions/builtins.js"
import { Location } from "../location.js"
import { Mcp } from "../mcp/index.js"
import { MachineInstructions } from "../machine/instructions.js"
import { Environments } from "../environments.js"
import { McpInstructions } from "../mcp/instructions.js"
import { McpTool } from "../tool/mcp.js"
import { EnvSecretInstructions } from "../env-secret/instructions.js"
import { ReferenceInstructions } from "../reference/instructions.js"
import { SkillInstructions } from "../skill/instructions.js"
import { Tool } from "../tool.js"
import { Token } from "../util/token.js"
import { modelTools } from "../tool/model-policy.js"
import { WebSearch } from "../websearch.js"
import { SessionCwd } from "./cwd.js"
import { SessionCwdInstructions } from "./cwd-instructions.js"
import { AgentNotFoundError } from "./error.js"
import { estimateMessage, estimateTool } from "./estimate.js"
import { SessionHistory } from "./history.js"
import { InstructionEntry } from "./instruction-entry.js"
import { SessionMessage } from "./message.js"
import { SessionModelRequest } from "./model-request.js"
import { SessionRunnerModel } from "./runner/model.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { ThinkingSignature } from "./thinking-signature.js"
import { SessionBlob } from "./blob.js"
import type { AttachmentPaths } from "./runner/to-llm-message.js"
import { SubagentDepth } from "./subagent-depth.js"

export interface Selection {
  readonly session: SessionSchema.Info
  readonly agent: Agent.Selection & { readonly info: Agent.Info }
  readonly instructions: Instructions.List
  readonly tools: Tool.Snapshot
  readonly replModeKey?: string
}

export interface Loaded {
  readonly session: SessionSchema.Info
  readonly agent: Agent.Selection & { readonly info: Agent.Info }
  readonly model: SessionRunnerModel.Resolved
  readonly initial: ReadonlyArray<Instructions.Rendered>
  readonly messages: ReadonlyArray<SessionMessage.Info>
  readonly tools: Tool.Snapshot
  /** Where pasted attachments are stored, for the request to name; see {@link Interface.attachmentPaths}. */
  readonly attachmentPaths?: AttachmentPaths
}

/** One part of the next request, sized in tokens. */
export interface BreakdownPart {
  /** A stable id the client translates: `system-prompt`, `system-tools`, `mcp-tools`, `mcp-instructions`, `skills`, `instructions`, `references`, `session`, `messages`, or `other`. */
  readonly id: string
  readonly tokens: number
  /** The sources inside the part, such as tool names or instruction keys. */
  readonly entries: ReadonlyArray<{ readonly id: string; readonly tokens: number }>
}

/** What the next request spends the context window on, measured against the model's window. */
export interface Breakdown {
  /** The model's context window; 0 when the catalog has none. */
  readonly limit: number
  /** The model's input limit, when it differs from the context window; 0 when unknown. */
  readonly inputLimit: number
  /** Tokens the provider counted for the last prompt, which anchors the estimate. */
  readonly measured: number
  /** Tokens estimated for messages added after that prompt. */
  readonly estimated: number
  /** The prompt's size: measured plus estimated, or the whole estimate before the first response. */
  readonly used: number
  /** The largest prompt the model takes: the smaller of `limit` and `inputLimit`, or whichever is known; 0 when neither is. */
  readonly window: number
  /** `window - used`, never negative; 0 when the window is unknown. */
  readonly free: number
  /** The parts of the request, in display order. */
  readonly parts: ReadonlyArray<BreakdownPart>
}

/**
 * Resolves model-request state in two phases: `select` fixes the Session,
 * agent, instruction sources, and tool snapshot; `load` adds the model and
 * active history for that selection. Auxiliary operations resolve only the
 * capabilities they need; request preparation stays separate from selection.
 */
export interface Interface {
  /** Selects the Session, agent, instructions, and tools used by subsequent work. */
  readonly select: (sessionID: SessionSchema.ID) => Effect.Effect<Selection, AgentNotFoundError>
  /**
   * Selects only the Session, agent, and tool snapshot `select` would, skipping instruction loading. For callers that
   * run the Session's tools outside a model step, such as `opencode mcp serve`.
   */
  readonly tools: (sessionID: SessionSchema.ID) => Effect.Effect<Omit<Selection, "instructions">, AgentNotFoundError>
  /** Replay a primary checkpoint without tool or instruction preflight. A skipped native checkpoint returns undefined. */
  readonly replay: (
    sessionID: SessionSchema.ID,
    checkpoint: SessionMessage.ID,
  ) => Effect.Effect<ReadonlyArray<Message> | undefined, AgentNotFoundError | SessionRunnerModel.Error>
  /** Resolves the model and active history for that selection. */
  readonly load: (selection: Selection) => Effect.Effect<Loaded, SessionRunnerModel.Error>
  /** Sizes the request `load` would send, split into the parts that spend the context window. */
  readonly breakdown: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<
    Breakdown,
    AgentNotFoundError | SessionRunnerModel.Error | Instructions.InitializationBlocked
  >
  /**
   * Where the stored file of each pasted attachment in `messages` is, while `media_blob` is on. Every request built
   * from the same history names the same files, so the runner, compaction and generate share a cacheable prefix.
   */
  readonly attachmentPaths: (messages: ReadonlyArray<SessionMessage.Info>) => Effect.Effect<AttachmentPaths | undefined>
  readonly resolveModel: (
    session: SessionSchema.Info,
    request: { readonly kind: SessionRequestKind; readonly agent: Agent.ID },
  ) => Effect.Effect<SessionRunnerModel.Resolved, SessionRunnerModel.Error>
  /** Selects auxiliary title capabilities without instruction or tool preflight. */
  readonly selectTitle: (session: SessionSchema.Info) => Effect.Effect<
    | {
        readonly agent: Agent.Info
        readonly primary: SessionRunnerModel.Resolved | undefined
        readonly selected: SessionRunnerModel.Resolved
      }
    | undefined
  >
  readonly request: SessionModelRequest.Interface
}

/** Location-scoped model-context loader for durable Session Steps. */
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionContext") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const builtins = yield* InstructionBuiltIns.Service
    const model = yield* Model.Service
    const db = (yield* Database.Service).db
    const discovery = yield* InstructionDiscovery.Service
    const entries = yield* InstructionEntry.Service
    const flags = yield* Flag.Service
    const blobs = yield* BlobStore.Service
    const config = yield* Config.Service
    const environment = yield* Environment.Service
    const location = yield* Location.Service
    const mcp = yield* Mcp.Service
    const sessionCwd = yield* SessionCwd.make
    const cwdInstructions = yield* SessionCwdInstructions.Service
    const machineInstructions = yield* MachineInstructions.Service
    const mcpInstructions = yield* McpInstructions.Service
    const mcpTools = yield* McpTool.Service
    const models = yield* SessionRunnerModel.Service
    const request = yield* SessionModelRequest.Service
    const envSecretInstructions = yield* EnvSecretInstructions.Service
    const referenceInstructions = yield* ReferenceInstructions.Service
    const skillInstructions = yield* SkillInstructions.Service
    const store = yield* SessionStore.Service
    const registry = yield* Tool.Service
    const services = yield* CodeModeTool.services
    const api = yield* CodeModeApi.Service
    const agentRunner = yield* CodeModeAgents.Service
    const websearch = yield* WebSearch.Service
    const signatures = yield* ThinkingSignature.Service

    const resolveModel = (
      session: SessionSchema.Info,
      request: { readonly kind: SessionRequestKind; readonly agent: Agent.ID },
    ) => models.resolve(session, model.available, request).pipe(Effect.map(signatures.apply))

    const selectTitle = Effect.fn("SessionContext.selectTitle")(function* (session: SessionSchema.Info) {
      const agent = yield* agents.get(Agent.ID.make("title"))
      if (!agent) return
      // Never use persistent reasoning just to generate a session title.
      const titleSession =
        session.model?.variant === "persistent"
          ? { ...session, model: Model.Ref.make({ id: session.model.id, providerID: session.model.providerID }) }
          : session
      const primary = yield* resolveModel(titleSession, { kind: "title", agent: agent.id }).pipe(
        Effect.orElseSucceed(() => undefined),
      )
      const candidate = yield* Effect.gen(function* () {
        if (agent.model) {
          const info = yield* model.get(agent.model.providerID, agent.model.id)
          return info && { info, variant: agent.model.variant ?? minimalVariant(info) }
        }
        if (!primary) return
        const small = yield* model.small(primary.ref.providerID)
        if (small) return { info: small, variant: minimalVariant(small) }
        // Without a lower variant, the primary model at its selected variant is already the fallback.
        const info = yield* model.get(primary.ref.providerID, primary.ref.id)
        const variant = info && lowerVariant(info, primary.ref.variant)
        return variant && { info, variant }
      })
      const preferred =
        candidate &&
        (yield* resolveModel(
          {
            ...session,
            model: Model.Ref.make({
              providerID: candidate.info.providerID,
              id: candidate.info.id,
              ...(candidate.variant ? { variant: candidate.variant } : {}),
            }),
          },
          { kind: "title", agent: agent.id },
        ).pipe(Effect.orElseSucceed(() => undefined)))
      const selected = preferred ?? primary
      if (!selected) return
      return { agent, primary, selected }
    })

    const selectSession = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const session = yield* store.get(sessionID)
      if (!session) return yield* Effect.die(new Error(`Session not found: ${sessionID}`))
      if (session.location.directory !== location.directory || session.location.workspaceID !== location.workspaceID)
        return yield* Effect.interrupt
      return session
    })

    const selectAgent = Effect.fnUntraced(function* (session: SessionSchema.Info) {
      const agent = yield* agents.select(session.agent)
      if (!agent.info) return yield* new AgentNotFoundError({ sessionID: session.id, agent: session.agent ?? agent.id })
      return { ...agent, info: agent.info }
    })

    const selectTools = Effect.fnUntraced(function* (session: SessionSchema.Info) {
      yield* mcpTools.flush
      const agent = yield* selectAgent(session)
      // Session permissions narrow discovery the same way they narrow the tool snapshot.
      const policy = Permission.Policy.fromRules(agent.info.permissions, session.permissions ?? [])
      const [selected, hasWebSearch, fullCodeMode, replFlag, opencodeApi, agentsFlag, agentsImplementation] =
        yield* Effect.all(
          [
            models.select(session, model.available).pipe(Effect.orElseSucceed(() => undefined)),
            websearch.available(),
            flags.enabled("full_codemode"),
            flags.enabled("codemode_repl"),
            flags.enabled("opencode_api"),
            flags.enabled("codemode_agents"),
            agentRunner.current,
          ],
          { concurrency: "unbounded" },
        )
      // The flag alone isn't enough: the plugin that runs agent() and llm() registers only if it was on at startup.
      const codeModeAgents = agentsFlag && agentsImplementation !== undefined
      const fallbackRef = session.model ?? agent.info.model
      const policyModel = selected?.info ?? (fallbackRef && Model.Info.default(fallbackRef.providerID, fallbackRef.id))
      const full = fullCodeMode && Tool.codeModeAvailable(policy)
      const mode = {
        full,
        agents: codeModeAgents,
        ...(full && replFlag ? { repl: true, ...(session.parentID !== undefined ? { subagent: true } : {}) } : {}),
      }
      const available = modelTools({ model: policyModel, websearch: hasWebSearch, fullCodeMode: mode.full })
      const delegate =
        !Permission.Policy.isActionDenied(policy, "subagent") &&
        (yield* SubagentDepth.reached(session, store, config)) === undefined
      if (!delegate) available.hidden.add("subagent")
      const tools = yield* registry.snapshot(policy, {
        mode,
        services,
        // `opencode://` reaches this server's own API, which a confined workspace environment must not.
        api: Context.make(
          CodeModeApi.Service,
          environment.id === Environment.localID ? (opencodeApi ? api : CodeModeApi.disabled) : CodeModeApi.unavailable,
        ).pipe(Context.add(Location.Service, location)),
        agents: agentRunner,
        // An agent that can't run `execute` keeps every tool direct, so give it the flag-off policy.
        tools: available,
      })
      return { agent: { ...agent, info: agent.info }, policy, delegate, mode, tools }
    })

    const select = Effect.fn("SessionContext.select")(function* (sessionID: SessionSchema.ID) {
      const session = yield* selectSession(sessionID)
      const { agent, policy, delegate, mode, tools } = yield* selectTools(session)
      const cwd = yield* sessionCwd.current(session.id)
      const loaded = yield* Effect.all(
        {
          builtins: builtins.load({ cwd: cwd && SessionCwd.describe(cwd, environment.id) }),
          cwd: cwdInstructions.load(cwd, session.id),
          secrets: envSecretInstructions.load(),
          discovery: discovery.load(),
          skills: skillInstructions.load(policy),
          references: referenceInstructions.load(),
          mcp: mcpInstructions.load(tools),
          machines: machineInstructions.load(),
          entries: entries.load(sessionID),
        },
        { concurrency: "unbounded" },
      )
      return {
        session,
        agent,
        // Ordered from most to least shared across sessions so the baseline stays a reusable
        // prompt-cache prefix: user-level catalog and guidance, then project instructions, then
        // the date and environment, which vary by day and directory.
        instructions: Instructions.combine([
          CodeModeInstructions.make(tools.codeModeCatalog),
          CodeModeAgents.instructions(mode.agents && tools.codeModeCatalog !== undefined, delegate),
          loaded.mcp,
          loaded.references,
          loaded.skills,
          loaded.machines,
          loaded.discovery,
          loaded.builtins,
          loaded.cwd,
          loaded.secrets,
          loaded.entries,
          // Last: it changes whenever the user switches agents, so the sources above stay cached.
          AgentInstructions.make(agent.info),
        ]),
        tools,
        ...(mode.repl === true ? { replModeKey: CodeModeRepl.modeKey(mode.agents) } : {}),
      }
    })

    const attachmentPaths = Effect.fn("SessionContext.attachmentPaths")(function* (
      messages: ReadonlyArray<SessionMessage.Info>,
    ) {
      if (!blobs.supported || !(yield* flags.enabled("media_blob"))) return undefined
      return SessionBlob.attachmentPaths(blobs, messages)
    })

    const primary = Effect.fnUntraced(function* (
      session: SessionSchema.Info,
      agent: Selection["agent"],
      instructions?: Instructions.List,
    ) {
      const model = yield* resolveModel(session, { kind: "primary", agent: agent.id })
      const history = yield* SessionHistory.entriesForRunner(db, session.id, instructions, model)
      const messages = history.entries.map((entry) => entry.message)
      return { model, initial: history.initial, messages, attachmentPaths: yield* attachmentPaths(messages) }
    })

    const replay = Effect.fn("SessionContext.replay")(function* (
      sessionID: SessionSchema.ID,
      checkpoint: SessionMessage.ID,
    ) {
      const session = yield* selectSession(sessionID)
      const agent = yield* selectAgent(session)
      const loaded = yield* primary(session, agent)
      if (loaded.messages[0]?.id !== checkpoint) return
      return SessionModelRequest.replay(loaded).messages
    })

    const load = Effect.fn("SessionContext.load")(function* (selection: Selection) {
      return {
        session: selection.session,
        agent: selection.agent,
        tools: selection.tools,
        ...(yield* primary(selection.session, selection.agent, selection.instructions)),
      }
    })

    return Service.of({
      select,
      tools: Effect.fn("SessionContext.tools")(function* (sessionID: SessionSchema.ID) {
        const session = yield* selectSession(sessionID)
        const { agent, tools } = yield* selectTools(session)
        return { session, agent, tools }
      }),
      load,
      replay,
      attachmentPaths,
      breakdown: Effect.fn("SessionContext.breakdown")(function* (sessionID) {
        const selection = yield* select(sessionID)
        const model = yield* resolveModel(selection.session, { kind: "primary", agent: selection.agent.id })
        // A session that has never run has no durable instruction baseline; the preview renders the current sources
        // without writing one.
        const history = yield* SessionHistory.preview(db, sessionID, selection.instructions, model)
        const loaded: Loaded = {
          session: selection.session,
          agent: selection.agent,
          model,
          initial: history.initial,
          messages: history.messages,
          tools: selection.tools,
          attachmentPaths: yield* attachmentPaths(history.messages),
        }
        const mcpNamespaces = new Set((yield* mcp.servers()).map((server) => McpTool.namespace(server.name)))
        return breakdownOf(loaded, mcpNamespaces)
      }),
      resolveModel,
      selectTitle,
      request,
    })
  }),
)

type BreakdownParts = Map<string, { tokens: number; entries: Array<{ id: string; tokens: number }> }>

const BREAKDOWN_ORDER = [
  "system-prompt",
  "system-tools",
  "mcp-tools",
  "mcp-instructions",
  "skills",
  "instructions",
  "references",
  "session",
  "messages",
  "other",
] as const

const INSTRUCTION_PART: Record<Instructions.Category, string> = {
  system: "system-prompt",
  tools: "system-tools",
  mcp: "mcp-instructions",
  skills: "skills",
  instructions: "instructions",
  references: "references",
  session: "session",
}

/** The request `loaded` would send, split into the parts that spend the context window. */
const breakdownOf = (loaded: Loaded, mcpNamespaces: ReadonlySet<string>): Breakdown => {
  const limit = loaded.model.limit.context
  const inputLimit = loaded.model.limit.input ?? 0
  const anchorIndex = loaded.messages.findLastIndex((message) =>
    SessionHistory.hasMeasuredPrompt(message, loaded.model.ref),
  )
  const anchor = anchorIndex === -1 ? undefined : loaded.messages[anchorIndex]
  const measured = anchor?.type === "assistant" && anchor.tokens ? tokenTotal(anchor.tokens) : 0
  // The anchor's count covers the prompt before its own response: the base system prompt, instructions, tools, and
  // every message before it.
  const before = SessionModelRequest.baseTranscript({
    agent: loaded.agent.info,
    model: loaded.model,
    tools: loaded.tools,
    initial: loaded.initial,
    messages: anchor ? loaded.messages.slice(0, anchorIndex) : loaded.messages,
    attachmentPaths: loaded.attachmentPaths,
  })
  const anchored = composition({
    system: before.system,
    tools: loaded.tools.definitions,
    messages: before.messages,
    initial: loaded.initial,
    namespaces: loaded.tools.namespaces,
    mcpNamespaces,
    codeModeCatalog: loaded.tools.codeModeCatalog,
  })
  const after = anchor
    ? SessionModelRequest.baseTranscript({
        agent: loaded.agent.info,
        model: loaded.model,
        tools: loaded.tools,
        initial: [],
        messages: loaded.messages.slice(anchorIndex),
        attachmentPaths: loaded.attachmentPaths,
      })
    : undefined
  const added = after
    ? composition({
        system: [],
        tools: [],
        // `measured` covers the anchor's reply, but not its local tool results, which the provider never saw.
        messages: after.messages.filter((message) => message.role !== "assistant" || message.id !== anchor?.id),
        initial: [],
        namespaces: undefined,
        mcpNamespaces,
        codeModeCatalog: undefined,
      })
    : undefined
  // The provider's count is exact for the prompt it saw; the character estimate only spreads it across the parts.
  // `measured` also covers the anchor's own reply, which is next request's history but not part of `anchored`.
  const prompt =
    anchor?.type === "assistant" && anchor.tokens
      ? anchor.tokens.input + anchor.tokens.cache.read + anchor.tokens.cache.write
      : 0
  const scale = prompt > 0 && anchored.total > 0 ? prompt / anchored.total : 1
  const parts: BreakdownParts = new Map()

  for (const [id, part] of anchored.parts) {
    addPart(
      parts,
      id,
      Math.round(part.tokens * scale),
      part.entries.map((entry) => ({
        id: entry.id,
        tokens: Math.round(entry.tokens * scale),
      })),
    )
  }
  if (measured > prompt) addPart(parts, "messages", measured - prompt, [{ id: "assistant", tokens: measured - prompt }])
  for (const [id, part] of added?.parts ?? []) addPart(parts, id, part.tokens, part.entries)

  const estimated = added?.total ?? 0
  const used = anchor ? measured + estimated : anchored.total
  const rounded = Array.from(parts.values()).reduce((sum, part) => sum + part.tokens, 0)
  adjustParts(parts, used - rounded)
  // Matches the window automatic compaction measures against: an input limit below the context window caps the prompt.
  const window = inputLimit && limit ? Math.min(inputLimit, limit) : inputLimit || limit

  return {
    limit,
    inputLimit,
    measured,
    estimated,
    used,
    window,
    free: window > 0 ? Math.max(0, window - used) : 0,
    parts: BREAKDOWN_ORDER.flatMap((id) => {
      const part = parts.get(id)

      return part && part.tokens > 0 ? [{ id, tokens: part.tokens, entries: part.entries }] : []
    }),
  }
}

const composition = (input: {
  readonly system: ReadonlyArray<{ readonly text: string }>
  readonly tools: ReadonlyArray<ToolEntry>
  readonly messages: ReadonlyArray<Message>
  readonly initial: ReadonlyArray<Instructions.Rendered>
  readonly namespaces: ReadonlyMap<string, string> | undefined
  readonly mcpNamespaces: ReadonlySet<string>
  readonly codeModeCatalog: CodeModeCatalog.Inventory | undefined
}): { readonly parts: BreakdownParts; readonly total: number } => {
  const parts: BreakdownParts = new Map()
  const systemPrompt = input.system[0]?.text
  if (systemPrompt)
    addPart(parts, "system-prompt", Token.estimate(systemPrompt), [
      { id: "base", tokens: Token.estimate(systemPrompt) },
    ])

  let instructionTokens = 0
  for (const rendered of input.initial) {
    const tokens = Token.estimate(rendered.text)
    instructionTokens += tokens
    if (rendered.category === "tools") {
      for (const part of codeModeParts(input.codeModeCatalog, input.mcpNamespaces, tokens)) {
        addPart(parts, part.id, part.tokens, part.entries)
      }
      continue
    }
    addPart(parts, INSTRUCTION_PART[rendered.category ?? "instructions"], tokens, [{ id: rendered.key, tokens }])
  }
  // Join separators, and any instruction text the stored initial rendering does not carry, such as an update in history.
  const joined = input.system[1]?.text
  const remainder = Math.max(0, Token.estimate(joined ?? "") - instructionTokens)
  if (remainder > 0) addPart(parts, "other", remainder, [{ id: "instructions", tokens: remainder }])

  for (const tool of input.tools) {
    const tokens = estimateTool(tool)
    const namespace = input.namespaces?.get(tool.name)
    const id = namespace !== undefined && input.mcpNamespaces.has(namespace) ? "mcp-tools" : "system-tools"
    addPart(parts, id, tokens, [{ id: tool.name, tokens }])
  }

  if (input.messages.length > 0) {
    const roles = new Map<string, number>()
    let tokens = 0
    for (const message of input.messages) {
      const size = estimateMessage(message)
      tokens += size
      roles.set(message.role, (roles.get(message.role) ?? 0) + size)
    }
    addPart(
      parts,
      "messages",
      tokens,
      Array.from(roles, ([id, tokens]) => ({ id, tokens })),
    )
  }

  return { parts, total: Array.from(parts.values()).reduce((sum, part) => sum + part.tokens, 0) }
}

/**
 * Code Mode delivers tool definitions as catalog blocks. Group the rendered blocks by their top-level namespace,
 * and account for the shared catalog instructions as system tools.
 */
const codeModeParts = (
  inventory: CodeModeCatalog.Inventory | undefined,
  mcpNamespaces: ReadonlySet<string>,
  total: number,
): ReadonlyArray<{
  readonly id: string
  readonly tokens: number
  readonly entries: Array<{ id: string; tokens: number }>
}> => {
  if (!inventory || total <= 0) return []
  const catalog = CodeModeCatalog.build(inventory)
  const rendered = catalog.blocks.map((block) => {
    const path = "path" in block ? block.path : []
    const tokens = Token.estimate(block.text)
    return {
      id: mcpNamespaces.has(path[0] ?? "") ? "mcp-tools" : "system-tools",
      tokens,
      entry: path.join(".") || "core/codemode",
    }
  })
  const blockTokens = rendered.reduce((sum, part) => sum + part.tokens, 0)
  const scale = blockTokens > total ? total / blockTokens : 1
  const scaled = rendered.map((part) => {
    const tokens = Math.floor(part.tokens * scale)
    return { id: part.id, tokens, entries: [{ id: part.entry, tokens }] }
  })
  const remainder = total - scaled.reduce((sum, part) => sum + part.tokens, 0)
  return remainder > 0
    ? [...scaled, { id: "system-tools", tokens: remainder, entries: [{ id: "core/codemode", tokens: remainder }] }]
    : scaled
}

const addPart = (parts: BreakdownParts, id: string, tokens: number, entries: Array<{ id: string; tokens: number }>) => {
  const part = parts.get(id) ?? { tokens: 0, entries: [] }
  part.tokens += tokens
  for (const entry of entries) {
    const existing = part.entries.find((item) => item.id === entry.id)
    if (!existing) {
      part.entries.push({ ...entry })
      continue
    }
    existing.tokens += entry.tokens
  }
  parts.set(id, part)
}

/** Rounding can leave the parts a few tokens off the measured total; the largest part absorbs the difference. */
const adjustParts = (parts: BreakdownParts, difference: number) => {
  if (difference === 0) return
  const largest = Array.from(parts.entries()).reduce<readonly [string, { tokens: number }] | undefined>(
    (best, entry) => (!best || entry[1].tokens > best[1].tokens ? entry : best),
    undefined,
  )
  if (!largest) return
  const part = parts.get(largest[0])
  if (!part) return
  part.tokens = Math.max(0, part.tokens + difference)
}

const tokenTotal = (tokens: {
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cache: { readonly read: number; readonly write: number }
}) => tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write

/** Variant IDs that minimize reasoning output, in preference order. */
const MINIMAL_REASONING_VARIANTS = ["none", "minimal", "low"].map((id) => Model.VariantID.make(id))

const minimalVariant = (info: Model.Info) =>
  MINIMAL_REASONING_VARIANTS.find((id) => info.variants.some((item) => item.id === id))

/**
 * `none` and `minimal` always reduce reasoning. `low` can enable reasoning on a model whose default
 * does not reason, so it is only used when it ranks below the variant the session selected.
 */
const lowerVariant = (info: Model.Info, selected: Model.VariantID | undefined) => {
  const rank = (id: Model.VariantID | undefined) => info.variants.findIndex((item) => item.id === id)
  return MINIMAL_REASONING_VARIANTS.find((id) => rank(id) !== -1 && (id !== "low" || rank(id) < rank(selected)))
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Agent.node,
    BlobStore.node,
    CodeModeAgents.node,
    CodeModeApi.node,
    Config.node,
    Model.node,
    Database.node,
    Environment.node,
    FileAccess.node,
    FileMutation.node,
    FileWrite.node,
    Flag.node,
    InstructionBuiltIns.node,
    InstructionDiscovery.node,
    InstructionEntry.node,
    Location.node,
    Mcp.node,
    MachineInstructions.node,
    Environments.node,
    McpInstructions.node,
    McpTool.node,
    EnvSecretInstructions.node,
    ReferenceInstructions.node,
    SessionCwdInstructions.node,
    SessionRunnerModel.node,
    SessionModelRequest.node,
    SessionStore.node,
    SkillInstructions.node,
    ThinkingSignature.node,
    Tool.node,
    WebSearch.node,
  ],
})
