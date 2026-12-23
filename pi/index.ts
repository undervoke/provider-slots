// Pi extension. `<provider>-slots` lists a provider's models and sends each
// session's calls through one of its accounts. The provider itself stays as Pi
// and other extensions register it and uses its own login. Extra accounts are
// alias providers (`openai-codex02`) that only hold a login.

import { randomUUID } from "node:crypto"
import { readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ModelRuntime, getAgentDir, type ExtensionAPI, type ExtensionContext, type ProviderModelConfig } from "@earendil-works/pi-coding-agent"
import { lazyStream, type Api, type ApiKeyAuth, type AssistantMessageEvent, type Model, type Provider, type ProviderHeaders, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai"
import type { Kind } from "../core/quota.ts"
import { IDLE_MS, choose, describe, measure, once } from "../core/select.ts"

const KINDS: Record<string, Kind> = { "openai-codex": "openai", "opencode-go": "opencode-go", commandcode: "commandcode" }
const ENTRY = "provider-slots"
const SUFFIX = "-slots"
// Request headers that carry or select an account. Only the chosen slot's own
// pass, so a models.json header cannot send another account's key.
const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "api-key", "chatgpt-account-id"])

type Entry = { type: string; timestamp: string; customType?: string; data?: unknown }
type Call = { provider?: string; slot?: string; rejected?: string }
type Registry = ExtensionContext["modelRegistry"]
type Resolved = NonNullable<Awaited<ReturnType<Registry["getProviderAuth"]>>>
type Session = {
  pi: ExtensionAPI
  registry: Registry
  manager: ExtensionContext["sessionManager"]
  pending: Map<string, Promise<{ slot: string; resolved: Resolved }>>
}

// Live sessions by id, the one that acted last at the end. Every load in the
// process shares them: sessions can share Pi's runtime, where the provider the
// latest load registered answers for all of them.
const sessions: Map<string, Session> = ((globalThis as Record<symbol, unknown>)[Symbol.for("provider-slots.sessions")] ??= new Map()) as Map<string, Session>

const isAlias = (provider: string, id: string) => new RegExp(`^${provider}\\d{2}$`).test(id)

// The lowest-numbered alias not in `ids`.
function nextAlias(provider: string, ids: readonly string[]): string {
  let n = 2
  let id: string
  do id = `${provider}${String(n++).padStart(2, "0")}`
  while (ids.includes(id))
  return id
}

// What this session's calls within IDLE_MS say about provider: the slot of the
// last call unless the provider rejected that slot after it, and every slot
// rejected. Slots outside `known` are ignored: a session file can come from
// elsewhere, and resolving a foreign id would send another provider's key.
function binding(entries: readonly Entry[], provider: string, known: readonly string[], now: number) {
  let slot: string | undefined
  let last = true
  const rejected = new Set<string>()
  for (let i = entries.length - 1; i >= 0; i--) {
    const { type, customType, data, timestamp } = entries[i]
    const call = data as Call | undefined
    if (type !== "custom" || customType !== ENTRY || call?.provider !== provider) continue
    if (now - Date.parse(timestamp) >= IDLE_MS) break
    if (call.rejected) rejected.add(call.rejected)
    else if (last) {
      last = false
      // `rejected` holds only rejections that came after this call so far.
      if (call.slot && known.includes(call.slot) && !rejected.has(call.slot)) slot = call.slot
    }
  }
  return { slot, rejected }
}

// `apiKey` resolving only a key it is given, never one from the environment
// or models.json.
const givenOnly = (apiKey: ApiKeyAuth): ApiKeyAuth => ({
  name: apiKey.name,
  login: apiKey.login,
  resolve: async input => (input.credential?.key ? apiKey.resolve(input) : undefined),
})

// The provider's models without what only a request needs, some of which can
// hold a secret.
const outline = (provider: Provider | undefined): ProviderModelConfig[] =>
  (provider?.getModels() ?? []).map(({ provider: _provider, api: _api, baseUrl: _baseUrl, headers: _headers, ...model }) => model)

// `headers` without another account's credentials.
const ownAccount = <T>(headers: Record<string, T>, apiKey: string | undefined): Record<string, T> =>
  Object.fromEntries(Object.entries(headers).filter(([name, value]) => !CREDENTIAL_HEADERS.has(name.toLowerCase()) || value === `Bearer ${apiKey}`))

// The conversation as `provider` holds it: it sends a reply's reasoning back
// only when the reply is its own.
const ownHistory = (context: TranscriptContext, provider: string): TranscriptContext => ({
  ...context,
  messages: context.messages.map(message => (message.role === "assistant" && message.provider === provider + SUFFIX ? { ...message, provider } : message)),
})

// `provider`'s reply under the name the session selected.
async function* asSlots(events: AsyncIterable<AssistantMessageEvent>, provider: string) {
  for await (const event of events) {
    const message = event.type === "done" ? event.message : event.type === "error" ? event.error : event.partial
    message.provider = provider + SUFFIX
    yield event
  }
}

export default async function providerSlots(pi: ExtensionAPI) {
  // Lists stored logins, which a session's registry does not, and stands in
  // for that registry until a session starts.
  const accounts = await ModelRuntime.create({ refreshOnCreate: false })
  let session: Session

  const stored = async () => (await accounts.listCredentials()).map(credential => credential.providerId)

  // Whether any slot has a login, or the provider a key from elsewhere.
  async function ready(provider: string, registry?: Registry): Promise<boolean> {
    if ((await stored()).some(id => id === provider || isAlias(provider, id))) return true
    return registry ? registry.getProviderAuthStatus(provider).configured : !!(await accounts.checkAuth(provider))
  }

  // Lists an account in /login and /logout. It signs in the way the provider
  // does when asked, since another extension can register that provider later.
  function addAlias({ pi, registry }: Session, provider: string, id: string) {
    const unusable = () => {
      throw new Error(`${id} only holds a login; use ${provider}${SUFFIX}`)
    }
    pi.registerProvider({
      id,
      get name() {
        return `${registry.getProviderDisplayName(provider)} (${id})`
      },
      get auth() {
        const { apiKey, oauth } = registry.getProvider(provider)?.auth ?? {}
        return { ...(apiKey && { apiKey: givenOnly(apiKey) }), ...(oauth && { oauth }) }
      },
      getModels: () => [],
      stream: unusable,
      streamSimple: unusable,
    })
  }

  // The provider itself, then every alias with a stored login. Another Pi
  // process may have stored one this session does not list yet.
  async function slots(session: Session, provider: string): Promise<string[]> {
    const aliases = (await stored()).filter(id => isAlias(provider, id)).sort()
    for (const id of aliases) if (!session.registry.getProvider(id)) addAlias(session, provider, id)
    return [provider, ...aliases]
  }

  const resolve = ({ registry }: Session, slot: string) =>
    registry.getProviderAuth(slot).then(result => (result?.auth.apiKey ? result : undefined), () => undefined)

  // Without the request headers, which are for the provider's endpoint.
  const quotas = (session: Session, provider: string, list: readonly string[]) =>
    measure(KINDS[provider], list, async slot => {
      const apiKey = (await resolve(session, slot))?.auth.apiKey
      return apiKey ? { apiKey } : undefined
    })

  // Keeps the session's slot while its last call is recent and its auth still
  // resolves; otherwise chooses among the slots this session has not seen
  // rejected. Concurrent calls share the choice and its auth, which no single
  // caller's cancellation stops; each call records itself when it dispatches.
  const slotFor = (session: Session, provider: string) =>
    once(session.pending, provider, async () => {
      const known = await slots(session, provider)
      const { slot: bound, rejected } = binding(session.manager.getEntries(), provider, known, Date.now())
      const kept = bound && (await resolve(session, bound))
      if (bound && kept) return { slot: bound, resolved: kept }
      const slot = choose(KINDS[provider], await quotas(session, provider, known.filter(id => !rejected.has(id))), Date.now())
      if (!slot) throw new Error(`${provider}: no slot can take this session; see /slots`)
      const resolved = await resolve(session, slot)
      if (!resolved) throw new Error(`${slot}: not logged in`)
      return { slot, resolved }
    })

  // Sends one call through the session's slot and the provider as it is
  // registered now, under that provider's own name.
  const send = (id: string, simple: boolean) => (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) =>
    lazyStream(model, async () => {
      // Compaction and other extensions call without the session's id.
      const session = (sessions.get(options?.sessionId ?? "") ?? [...sessions.values()].at(-1))!
      const { slot, resolved } = await slotFor(session, id)
      const { apiKey, headers, baseUrl } = resolved.auth
      // Only a dispatched call keeps the session on its slot. Recorded before
      // anything else awaits, so the next choice finds it.
      options?.signal?.throwIfAborted()
      session.pi.appendEntry(ENTRY, { provider: id, slot })
      const request: SimpleStreamOptions = {
        ...options,
        apiKey,
        env: { ...options?.env, ...resolved.env },
        // A rejected credential leaves this session's next choice.
        onResponse: (response, responseModel) => {
          if (response.status === 401 || response.status === 403) session.pi.appendEntry(ENTRY, { provider: id, rejected: slot })
          return options?.onResponse?.(response, responseModel)
        },
      }
      const provider = session.registry.getProvider(id)!
      const target = { ...model, provider: id }
      const history = ownHistory(context, id)
      if (provider.auth.apiKey) {
        // Pi adds the provider's current endpoint and headers to the slot's key.
        const keyed = { ...request, transformHeaders: (all: ProviderHeaders) => ownAccount(all, apiKey) }
        return asSlots(simple ? session.registry.streamSimple(target, history, keyed) : session.registry.stream(target, history, keyed), id)
      }
      // For a provider that only has a sign-in, Pi takes no key.
      const signedIn = { ...request, headers: ownAccount({ ...headers, ...options?.headers }, apiKey) }
      const endpoint = baseUrl ? { ...target, baseUrl } : target
      return asSlots(simple ? provider.streamSimple(endpoint, history, signedIn) : provider.stream(endpoint, history, signedIn), id)
    }, undefined, options?.signal)

  function slotsProvider({ registry }: Session, id: string): Provider {
    const source = "provider slots"
    return {
      id: id + SUFFIX,
      name: `${registry.getProviderDisplayName(id)} (${id}${SUFFIX})`,
      auth: {
        apiKey: {
          name: source,
          login: async () => {
            throw new Error(`log in to ${id} or one of its slots, such as ${id}02`)
          },
          check: async () => ((await ready(id, registry)) ? { type: "api_key", source } : undefined),
          resolve: async () => ((await ready(id, registry)) ? { auth: {}, source } : undefined),
        },
      },
      getModels: () => (registry.getProvider(id)?.getModels() ?? []).map(model => ({ ...model, provider: id + SUFFIX })),
      stream: send(id, false) as Provider["stream"],
      streamSimple: send(id, true),
    }
  }

  // Pi resolves `--provider` and the start-up model before a session starts,
  // when no other extension's provider can be read. Until then each
  // `<provider>-slots` lists the models the last session saw. A provider given
  // with a key counts as usable at once; one that has to be asked can miss
  // that choice.
  const file = join(getAgentDir(), "provider-slots-models.json")
  let saved = await readFile(file, "utf8").catch(() => "{}")
  let lists: Record<string, ProviderModelConfig[]> = {}
  try {
    lists = JSON.parse(saved)
  } catch {}
  for (const id of Object.keys(KINDS)) {
    const models = lists[id] ?? outline(accounts.getProvider(id))
    if (!models.length || !(await ready(id))) continue
    pi.registerProvider(id + SUFFIX, {
      name: id + SUFFIX,
      apiKey: "provider-slots",
      baseUrl: "https://provider-slots.invalid",
      api: id + SUFFIX,
      models,
    })
  }

  // Keeps the list of a provider that is not registered at the moment: one can
  // register late, or fail to load once.
  async function remember(registry: Registry) {
    for (const id of Object.keys(KINDS)) {
      const models = outline(registry.getProvider(id))
      if (models.length) lists[id] = models
    }
    const text = JSON.stringify(lists)
    if (text === saved) return
    saved = text
    const draft = `${file}.${randomUUID()}`
    await writeFile(draft, text)
    await rename(draft, file)
  }

  const enter = (_event: unknown, { sessionManager }: ExtensionContext) => {
    sessions.delete(sessionManager.getSessionId())
    sessions.set(sessionManager.getSessionId(), session)
  }

  pi.on("session_start", async (event, ctx) => {
    const registry = ctx.modelRegistry
    session = { pi, registry, manager: ctx.sessionManager, pending: new Map() }
    enter(event, ctx)
    const ids = await stored()
    for (const provider of Object.keys(KINDS)) {
      // The empty one lets a host without a prompt for `/slots add` offer the next login.
      for (const id of [...ids.filter(id => isAlias(provider, id)), nextAlias(provider, ids)]) addAlias(session, provider, id)
      pi.registerProvider(slotsProvider(session, provider))
    }
    // The first model list a host asks for has these.
    await registry.refresh({ allowNetwork: false, providers: Object.keys(KINDS).map(id => id + SUFFIX) })
    await remember(registry)
  })
  pi.on("context", enter)
  pi.on("session_before_compact", enter)
  pi.on("session_before_tree", enter)
  pi.on("session_shutdown", async (_event, ctx) => {
    sessions.delete(ctx.sessionManager.getSessionId())
    await remember(ctx.modelRegistry)
  })

  const present = () => Object.keys(KINDS).filter(id => session.registry.getProvider(id))

  // Reuses an alias that was added but never logged in.
  async function add(provider: string): Promise<string> {
    if (!present().includes(provider)) throw new Error(`Usage: /slots add <${present().join("|")}>`)
    const id = nextAlias(provider, await stored())
    addAlias(session, provider, id)
    return `Added ${id}. Log in with /login ${id}; remove it later with /logout.`
  }

  async function status(): Promise<string> {
    const now = Date.now()
    const lines: string[] = []
    for (const id of present()) {
      const known = await slots(session, id)
      const { slot, rejected } = binding(session.manager.getEntries(), id, known, now)
      const refused = rejected.size ? `; rejected: ${[...rejected].join(", ")}` : ""
      lines.push(`${id}${SUFFIX} (this session: ${slot ?? "none"}${refused})`)
      for (const measured of await quotas(session, id, known)) lines.push(`  ${measured.slot}: ${describe(KINDS[id], measured, now)}`)
    }
    return lines.join("\n")
  }

  pi.registerCommand("slots", {
    description: "Provider slots: /slots shows them, /slots add <provider> adds one",
    handler: async (args, ctx) => {
      const [action, provider] = args.trim().split(/\s+/)
      try {
        if (action && action !== "add") throw new Error("Usage: /slots, or /slots add <provider>")
        ctx.ui.notify(action ? await add(provider) : await status(), "info")
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : "provider slots failed", "error")
      }
    },
  })
}
