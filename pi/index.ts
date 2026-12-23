// Pi extension. Extra accounts are alias providers (`openai-codex02`) that
// only hold a login; the canonical provider is replaced by a routed copy that
// sends each session's calls through one slot's credentials.

import { join } from "node:path"
import { ModelRuntime, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent"
import { lazyStream, type Api, type Model, type Provider, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai"
import type { Kind } from "../core/quota.ts"
import { IDLE_MS, choose, describe, measure, once } from "../core/select.ts"

const KINDS: Record<string, Kind> = { "openai-codex": "openai", "opencode-go": "opencode-go", commandcode: "commandcode" }
const ENTRY = "provider-slots"
// Marks a routed provider, so a reload routes the unrouted provider again.
const ROUTED = Symbol.for("provider-slots.routed")
// Request headers that carry or select an account. The chosen slot's auth
// replaces them, so a models.json header cannot send another account's key.
const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "api-key", "chatgpt-account-id"])

type Entry = { type: string; timestamp: string; customType?: string; data?: unknown }
type Call = { provider?: string; slot?: string; rejected?: string }
type Resolved = NonNullable<Awaited<ReturnType<ModelRuntime["getAuth"]>>>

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
  const bases = new Map<string, Provider>()
  const aliases = new Set<string>()
  const pending = new Map<string, Promise<{ slot: string; resolved: Resolved }>>()
  let session: ExtensionContext["sessionManager"]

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

  const quotas = (provider: string, list: readonly string[]) =>
    measure(KINDS[provider], list, async slot => {
      const auth = (await accounts.getAuth(slot))?.auth
      return auth?.apiKey ? { apiKey: auth.apiKey, headers: auth.headers } : undefined
    })

  const resolve = (slot: string) => accounts.getAuth(slot).then(result => (result?.auth.apiKey ? result : undefined), () => undefined)

  // Keeps the session's slot while its last call is recent and its auth still
  // resolves; otherwise chooses among the slots this session has not seen
  // rejected. Concurrent calls share the choice and its auth, which no single
  // caller's cancellation stops; each call records itself when it dispatches.
  function slotFor(provider: string) {
    return once(pending, provider, async () => {
      const known = await slots(provider)
      const { slot: bound, rejected } = binding(session.getEntries(), provider, known, Date.now())
      const kept = bound && (await resolve(bound))
      if (bound && kept) return { slot: bound, resolved: kept }
      const slot = choose(KINDS[provider], await quotas(provider, known.filter(id => !rejected.has(id))), Date.now())
      if (!slot) throw new Error(`${provider}: no slot can take this session; see /slots`)
      const resolved = await resolve(slot)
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
        // An alias resolves only its own stored key, never the canonical
        // provider's environment variables.
        ...(apiKey && {
          apiKey: { ...apiKey, check: undefined, resolve: async input => input.credential?.key ? apiKey.resolve(input) : undefined },
        }),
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

  // Sends one call of `base` through the session's slot.
  const send = (base: Provider, simple: boolean) => (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) =>
    lazyStream(model, async () => {
      const { slot, resolved } = await slotFor(base.id)
      // Only a dispatched call keeps the session on its slot. This records it
      // as the shared choice settles; the dispatch below does not await.
      options?.signal?.throwIfAborted()
      pi.appendEntry(ENTRY, { provider: base.id, slot })
      const { apiKey, headers, baseUrl } = resolved.auth
      const inherited = Object.entries(options?.headers ?? {}).filter(([name]) => !CREDENTIAL_HEADERS.has(name.toLowerCase()))
      const request: SimpleStreamOptions = {
        ...options,
        apiKey,
        headers: { ...Object.fromEntries(inherited), ...headers },
        env: { ...options?.env, ...resolved.env },
        // A rejected credential leaves this session's next choice.
        onResponse: (response, responseModel) => {
          if (response.status === 401 || response.status === 403) pi.appendEntry(ENTRY, { provider: base.id, rejected: slot })
          return options?.onResponse?.(response, responseModel)
        },
      }
      const target = baseUrl ? { ...model, baseUrl } : model
      return simple ? base.streamSimple(target, context, request) : base.stream(target, context, request)
    }, undefined, options?.signal)

  function route(base: Provider): Provider {
    const configured = async () => {
      for (const slot of await slots(base.id)) if (await accounts.checkAuth(slot).catch(() => undefined)) return true
      return false
    }
    return {
      ...base,
      [ROUTED]: true,
      // Pi resolves the canonical provider before every call. Report it ready
      // while any slot is logged in, so a missing canonical login does not
      // block the aliases, and leave resolution and OAuth refresh to the
      // chosen slot in `send`.
      auth: {
        apiKey: {
          name: base.auth.apiKey?.name ?? base.name,
          login: base.auth.apiKey?.login,
          check: async () => (await configured()) ? { type: "api_key", source: "provider slots" } : undefined,
          resolve: async () => (await configured()) ? { auth: {}, source: "provider slots" } : undefined,
        },
        ...(base.auth.oauth && { oauth: { ...base.auth.oauth, refresh: async credential => credential, toAuth: async () => ({}) } }),
      },
      getModels: () => base.getModels(),
      refreshModels: base.refreshModels?.bind(base),
      filterModels: base.filterModels?.bind(base),
      stream: send(base, false),
      streamSimple: send(base, true),
    } as Provider
  }

  // Routes each covered provider.
  async function attach(ctx: ExtensionContext) {
    session = ctx.sessionManager
    const ids = await stored()
    for (const provider of Object.keys(KINDS)) {
      // Another extension's provider (Command Code) is the base as registered;
      // built-ins come from the private runtime.
      const native = ctx.modelRegistry.getRegisteredNativeProvider(provider)
      const base = native && !(ROUTED in native) ? native : accounts.getProvider(provider)
      if (!base) continue
      if (base === native) accounts.registerNativeProvider(base)
      bases.set(provider, base)
      for (const id of ids) if (isAlias(provider, id)) addAlias(id, base)
      // Lets a host without a prompt for `/slots add` offer the next login.
      addAlias(nextAlias(provider, ids), base)
      pi.registerProvider(route(base))
    }
  }

  pi.on("session_start", (_event, ctx) => attach(ctx))

  pi.registerCommand("slots", {
    description: "Provider slots: /slots shows them, /slots add <provider> adds one",
    handler: async (args, ctx) => {
      const [action, provider] = args.trim().split(/\s+/)
      try {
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
            for (const measured of await quotas(id, known)) lines.push(`  ${measured.slot}: ${describe(KINDS[id], measured, now)}`)
          }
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
