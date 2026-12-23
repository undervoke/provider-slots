// Pi extension. Extra accounts are alias providers (`openai-codex02`) that
// only hold a login; the canonical provider is replaced by a routed copy that
// sends each session's calls through one slot's credentials.

import { join } from "node:path"
import { ModelRuntime, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent"
import { lazyStream, type Api, type ApiKeyAuth, type Model, type Provider, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai"
import type { Kind } from "../core/quota.ts"
import { IDLE_MS, choose, describe, measure, once } from "../core/select.ts"

const KINDS: Record<string, Kind> = { "openai-codex": "openai", "opencode-go": "opencode-go", commandcode: "commandcode" }
const ENTRY = "provider-slots"
// Marks a routed provider with the load that made it and with what it
// displaced. Another load's copy is a reload's leftover, bound to a session
// that is gone, or belongs to a session that shares Pi's runtime.
const ROUTED = Symbol.for("provider-slots.routed")
// The key a routed provider resolves when Pi hands it none and builds a
// models.json `authHeader` from it; `send` puts the slot's key in its place.
const STAND_IN = "provider-slots"
// Request headers that carry or select an account. The chosen slot's auth
// replaces them, so a models.json header cannot send another account's key.
const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "api-key", "chatgpt-account-id"])

type Entry = { type: string; timestamp: string; customType?: string; data?: unknown }
type Call = { provider?: string; slot?: string; rejected?: string }
type Resolved = NonNullable<Awaited<ReturnType<ModelRuntime["getAuth"]>>>
type Registry = ExtensionContext["modelRegistry"]
// What Pi held for a provider when a routed copy took its place.
type Displaced = {
  config: ReturnType<Registry["getRegisteredProviderConfig"]>
  native: ReturnType<Registry["getRegisteredNativeProvider"]>
}
type Routed = Provider & { [ROUTED]?: Displaced & { load: symbol } }

const withoutCredentials = <T>(headers: Record<string, T> | undefined): Record<string, T> =>
  Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => !CREDENTIAL_HEADERS.has(name.toLowerCase())))

const bears = (headers: Record<string, unknown> | undefined, key: string | undefined) => Object.values(headers ?? {}).includes(`Bearer ${key}`)

// `apiKey` resolving only a key it is given, never one from the environment
// or models.json.
const givenOnly = (apiKey: ApiKeyAuth): ApiKeyAuth => ({
  ...apiKey,
  check: undefined,
  resolve: async input => (input.credential?.key ? apiKey.resolve(input) : undefined),
})

// `provider` as Pi composed it from models.json, without the key and headers
// it had then: Pi hands its current ones to each call.
function withoutConfiguredAuth(provider: Provider): Provider {
  if (!provider.auth.apiKey) return provider
  const apiKey = givenOnly(provider.auth.apiKey)
  const resolve: ApiKeyAuth["resolve"] = async input => {
    const result = await apiKey.resolve(input)
    return result && { ...result, auth: { ...result.auth, headers: undefined } }
  }
  return { ...provider, auth: { ...provider.auth, apiKey: { ...apiKey, resolve } } }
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

export default async function providerSlots(pi: ExtensionAPI) {
  // Resolves slot credentials through the unrouted providers. It shares
  // auth.json with Pi, so /login and /logout apply to it directly, and reads
  // no models.json, so Pi applies that once, to the routed copy.
  const accounts = await ModelRuntime.create({
    authPath: join(getAgentDir(), "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  const builtins = new Map(Object.keys(KINDS).map(id => [id, accounts.getProvider(id)]))
  const load = Symbol()
  const bases = new Map<string, Provider>()
  // Why a covered provider keeps Pi's own copy.
  const unrouted = new Map<string, string>()
  // Whether Pi needs a key from each routed provider, and the composition of
  // the provider that said so.
  const standIns = new Map<string, { composed: Provider; needed: boolean }>()
  const aliases = new Set<string>()
  const pending = new Map<string, Promise<{ slot: string; resolved: Resolved }>>()
  let session: ExtensionContext["sessionManager"]
  let registry: Registry

  const isAlias = (provider: string, id: string) => new RegExp(`^${provider}\\d{2}$`).test(id)
  const stored = async () => (await accounts.listCredentials()).map(credential => credential.providerId)

  // The canonical provider, then every alias with a stored login.
  async function slots(provider: string): Promise<string[]> {
    return [provider, ...(await stored()).filter(id => isAlias(provider, id)).sort()]
  }

  // The lowest-numbered alias without a stored login.
  function nextAlias(provider: string, ids: readonly string[]): string {
    let n = 2
    let id: string
    do id = `${provider}${String(n++).padStart(2, "0")}`
    while (ids.includes(id))
    return id
  }

  // A slot's own auth. `key` is the one Pi resolved for the canonical
  // provider: its models.json key when no login is stored and no registered
  // config has a key, which both come first in Pi. Only the canonical slot
  // takes it, and each call brings its own, so none outlives its entry.
  async function authOf(slot: string, key: string | undefined): Promise<Resolved | undefined> {
    const own = !key || key === STAND_IN || !KINDS[slot] || accounts.getRegisteredProviderConfig(slot)?.apiKey !== undefined || (await stored()).includes(slot)
    if (own) return accounts.getAuth(slot)
    return accounts.getProvider(slot)?.auth.apiKey ? accounts.getAuth(slot, { apiKey: key }) : { auth: { apiKey: key } }
  }

  const quotas = (provider: string, list: readonly string[], key: string | undefined) =>
    measure(KINDS[provider], list, async slot => {
      const auth = (await authOf(slot, key))?.auth
      return auth?.apiKey ? { apiKey: auth.apiKey, headers: auth.headers } : undefined
    })

  const resolve = (slot: string, key: string | undefined) => authOf(slot, key).then(result => (result?.auth.apiKey ? result : undefined), () => undefined)

  // Keeps the session's slot while its last call is recent and its auth still
  // resolves; otherwise chooses among the slots this session has not seen
  // rejected. Concurrent calls share the choice and its auth, which no single
  // caller's cancellation stops; each call records itself when it dispatches.
  function slotFor(provider: string, key: string | undefined) {
    return once(pending, provider, async () => {
      const known = await slots(provider)
      const { slot: bound, rejected } = binding(session.getEntries(), provider, known, Date.now())
      const kept = bound && (await resolve(bound, key))
      if (bound && kept) return { slot: bound, resolved: kept }
      const slot = choose(KINDS[provider], await quotas(provider, known.filter(id => !rejected.has(id)), key), Date.now())
      if (!slot) throw new Error(`${provider}: no slot can take this session; see /slots`)
      const resolved = await resolve(slot, key)
      if (!resolved) throw new Error(`${slot}: not logged in`)
      return { slot, resolved }
    })
  }

  function addAlias(id: string, base: Provider) {
    const apiKey = base.auth.apiKey
    const alias: Provider = {
      id,
      name: `${base.name} (${id})`,
      auth: {
        ...(apiKey && { apiKey: givenOnly(apiKey) }),
        ...(base.auth.oauth && { oauth: base.auth.oauth }),
      },
      // No models: aliases appear in /login and /logout, not in model lists.
      getModels: () => [],
      stream: (model, context, options) => base.stream(model, context, options),
      streamSimple: (model, context, options) => base.streamSimple(model, context, options),
    }
    accounts.registerNativeProvider(alias)
    pi.registerProvider(alias)
    aliases.add(id)
  }

  // `model` with the endpoint a registered config gives it. Pi lays
  // models.json over the routed copy, which contains the config, while a
  // config on its own comes before models.json. A config can change its models
  // as it runs, so a value counts as its own when it states one or when the
  // built-in provider has another. An endpoint the caller changed stays.
  function endpoint(base: Provider, model: Model<Api>): Model<Api> {
    const config = accounts.getRegisteredProviderConfig(base.id)
    const listed = registry.find(base.id, model.id)
    if (!config || model.api !== listed?.api || model.baseUrl !== listed.baseUrl) return model
    const same = ({ id }: { id: string }) => id === model.id
    const entry = config.models?.find(same)
    const own = base.getModels().find(same)
    // Only models.json defines it: a config that lists models drops it in Pi.
    if (!own) return config.models ? model : { ...model, baseUrl: config.baseUrl ?? model.baseUrl }
    const shipped = builtins.get(base.id)?.getModels() ?? []
    const api = (entry && (entry.api ?? config.api)) || own.api !== shipped.find(same)?.api
    const baseUrl = entry?.baseUrl ?? config.baseUrl ?? !shipped.some(other => other.baseUrl === own.baseUrl)
    return { ...model, api: api ? own.api : model.api, baseUrl: baseUrl ? own.baseUrl : model.baseUrl }
  }

  // Sends one call of `base` through the session's slot.
  const send = (base: Provider, simple: boolean) => (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) =>
    lazyStream(model, async () => {
      const { slot, resolved } = await slotFor(base.id, options?.apiKey)
      const { apiKey, headers, baseUrl } = resolved.auth
      // Pi resolves a registered config's per-model headers from the
      // registration, which the routed copy replaced.
      const perModel = accounts.getRegisteredProviderConfig(base.id)?.models?.some(entry => entry.headers)
        ? (await accounts.getAuth(model, { apiKey, env: resolved.env }))?.auth.headers
        : undefined
      // Only a dispatched call keeps the session on its slot. This records it
      // as the shared choice settles; the dispatch below does not await.
      options?.signal?.throwIfAborted()
      pi.appendEntry(ENTRY, { provider: base.id, slot })
      // Pi built `authHeader` from the key it resolved; the slot's key takes its place.
      const bearer = bears(options?.headers, options?.apiKey)
      const request: SimpleStreamOptions = {
        ...options,
        apiKey,
        headers: {
          ...withoutCredentials({ ...perModel, ...options?.headers }),
          ...(bearer && { Authorization: `Bearer ${apiKey}` }),
          ...headers,
        },
        env: { ...options?.env, ...resolved.env },
        // A rejected credential leaves this session's next choice.
        onResponse: (response, responseModel) => {
          if (response.status === 401 || response.status === 403) pi.appendEntry(ENTRY, { provider: base.id, rejected: slot })
          return options?.onResponse?.(response, responseModel)
        },
      }
      const target = baseUrl ? { ...endpoint(base, model), baseUrl } : endpoint(base, model)
      return simple ? base.streamSimple(target, context, request) : base.stream(target, context, request)
    }, undefined, options?.signal)

  function route(base: Provider, displaced: Displaced): Provider {
    const configured = async () => {
      for (const slot of await slots(base.id)) if (await accounts.checkAuth(slot).catch(() => undefined)) return true
      return false
    }
    const standIn = () => (standIns.get(base.id)?.needed ? { apiKey: STAND_IN } : {})
    return {
      ...base,
      [ROUTED]: { load, ...displaced },
      // Pi resolves the canonical provider before every call. Report it ready
      // while any slot is logged in, so a missing canonical login does not
      // block the aliases, and leave resolution and OAuth refresh to the
      // chosen slot in `send`. A key Pi hands over, stored or from
      // models.json, goes on to `send`, which cannot read models.json.
      auth: {
        apiKey: {
          name: base.auth.apiKey?.name ?? base.name,
          login: base.auth.apiKey?.login,
          check: async ({ credential }) => (credential?.key || (await configured())) ? { type: "api_key", source: "provider slots" } : undefined,
          resolve: async ({ credential }) => {
            if (credential?.key) return { auth: { apiKey: credential.key }, source: "provider slots" }
            return (await configured()) ? { auth: standIn(), source: "provider slots" } : undefined
          },
        },
        ...(base.auth.oauth && { oauth: { ...base.auth.oauth, refresh: async credential => credential, toAuth: async () => standIn() } }),
      },
      getModels: () => base.getModels(),
      refreshModels: base.refreshModels?.bind(base),
      filterModels: base.filterModels?.bind(base),
      stream: send(base, false),
      streamSimple: send(base, true),
    } as Provider
  }

  // What Pi holds for `provider` under any routed copy; undefined while this
  // load's copy is registered. Another load's copy goes, and Pi gets back
  // what that copy displaced, which only its mark still holds.
  function held(provider: string): Displaced | undefined {
    const mark = (registry.getRegisteredNativeProvider(provider) as Routed | undefined)?.[ROUTED]
    if (mark?.load === load) return undefined
    if (mark?.config) pi.registerProvider(provider, mark.config)
    else if (mark?.native) pi.registerProvider(mark.native)
    else if (mark) pi.unregisterProvider(provider)
    return { config: registry.getRegisteredProviderConfig(provider), native: registry.getRegisteredNativeProvider(provider) }
  }

  // `provider` as Pi holds it, mirrored into the private runtime; undefined
  // when Pi has no such provider.
  function mirror(provider: string, { config, native }: Displaced): Provider | undefined {
    // A config merges in the private runtime as it would in Pi, where the
    // routed copy has since replaced the previous one. Its provider headers
    // come back in every slot's auth, so those that carry an account go.
    if (config) accounts.registerProvider(provider, { ...config, headers: config.headers && withoutCredentials(config.headers) })
    else if (native) accounts.registerNativeProvider(native)
    else if (accounts.getRegisteredProviderIds().includes(provider)) accounts.unregisterProvider(provider)
    // A provider defined only in models.json exists only as Pi composes it.
    // Pi lays models.json over the routed copy as well, which is where its
    // headers apply.
    const composed = accounts.getProvider(provider) ? undefined : registry.getProvider(provider)
    if (composed) accounts.registerNativeProvider(withoutConfiguredAuth(composed))
    return accounts.getProvider(provider)
  }

  // Puts this load's routed copy in place of what Pi holds for `provider`.
  // Nothing here awaits, so no registration arrives between reading what Pi
  // holds and replacing it.
  function place(provider: string, ids: readonly string[]) {
    const displaced = held(provider)
    if (!displaced) return
    const base = mirror(provider, displaced)
    if (!base) {
      bases.delete(provider)
      return
    }
    bases.set(provider, base)
    for (const id of ids) if (isAlias(provider, id)) addAlias(id, base)
    // Lets a host without a prompt for `/slots add` offer the next login.
    addAlias(nextAlias(provider, ids), base)
    pi.registerProvider(route(base, displaced))
  }

  // Pi builds a models.json `authHeader` from the key a provider resolves and
  // refuses the call without one, so the routed copy resolves a stand-in for
  // it. Other extensions read that key as well, so only a provider Pi asks a
  // key of resolves it: Pi's auth for one of that provider's models fails
  // without a key and carries it as a bearer with one. Asked again once Pi
  // has composed the provider anew.
  async function probe(provider: string) {
    const composed = registry.getProvider(provider)
    const model = composed?.getModels()[0]
    if (!composed || !model || standIns.get(provider)?.composed === composed) return
    const auth = await registry.getApiKeyAndHeaders(model)
    standIns.set(provider, { composed, needed: !auth.ok || bears(auth.headers, auth.apiKey) })
  }

  // Routes each covered provider, whichever way Pi got it. Pi announces no
  // registration, and another extension's replaces the routed copy (Command
  // Code registers again when its catalog refreshes), so this runs wherever
  // Pi is about to call a model. A provider that cannot be mirrored, such as
  // a registered config that is valid only together with models.json, keeps
  // Pi's own copy and leaves the others routed.
  async function attach(ctx: ExtensionContext) {
    session = ctx.sessionManager
    registry = ctx.modelRegistry
    const ids = await stored()
    for (const provider of Object.keys(KINDS)) {
      try {
        place(provider, ids)
        unrouted.delete(provider)
      } catch (error) {
        bases.delete(provider)
        unrouted.set(provider, error instanceof Error ? error.message : String(error))
      }
    }
    for (const provider of bases.keys()) await probe(provider)
  }

  pi.on("session_start", (_event, ctx) => attach(ctx))
  pi.on("input", (_event, ctx) => attach(ctx))
  pi.on("context", (_event, ctx) => attach(ctx))
  pi.on("session_before_compact", (_event, ctx) => attach(ctx))
  pi.on("session_before_tree", (_event, ctx) => attach(ctx))
  pi.on("cache_warming_decision", (_event, ctx) => attach(ctx))

  pi.registerCommand("slots", {
    description: "Provider slots: /slots shows them, /slots add <provider> adds one",
    handler: async (args, ctx) => {
      const [action, provider] = args.trim().split(/\s+/)
      try {
        await attach(ctx)
        if (action === "add") {
          const base = bases.get(provider)
          if (!base) throw new Error(`Usage: /slots add <${[...bases.keys()].join("|")}>`)
          // Reuses an alias that was added but never logged in.
          const id = nextAlias(provider, await stored())
          if (!aliases.has(id)) addAlias(id, base)
          ctx.ui.notify(`Added ${id}. Log in with /login ${id}; remove it later with /logout.`, "info")
        } else if (!action) {
          const now = Date.now()
          const lines: string[] = []
          for (const id of bases.keys()) {
            const known = await slots(id)
            const { slot, rejected } = binding(ctx.sessionManager.getEntries(), id, known, now)
            const refused = rejected.size ? `; rejected: ${[...rejected].join(", ")}` : ""
            lines.push(`${id} (this session: ${slot ?? "none"}${refused})`)
            for (const measured of await quotas(id, known, await registry.getApiKeyForProvider(id))) lines.push(`  ${measured.slot}: ${describe(KINDS[id], measured, now)}`)
          }
          for (const [id, reason] of unrouted) lines.push(`${id}: not routed, uses its own login: ${reason}`)
          ctx.ui.notify(lines.join("\n"), "info")
        } else {
          throw new Error("Usage: /slots, or /slots add <provider>")
        }
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : "provider slots failed", "error")
      }
    },
  })
}
