// OpenCode plugin. Each root session keeps one of an integration's
// connections; its model requests carry that connection's credential in place
// of the active connection's.

import { Plugin, type Credential } from "@opencode/plugin"
import type { Auth, Kind } from "../core/quota.ts"
import { IDLE_MS, choose, describe, measure, once } from "../core/select.ts"

type Connection = NonNullable<Awaited<ReturnType<Plugin.Context["integration"]["connection"]["active"]>>>
// The slot a root session uses for an integration, when it last made a model
// request, and when the provider rejected each slot it tried.
type Binding = { slot?: string; at: number; rejected: Record<string, number> }
type Credentials = { value: Credential.Value; secret: string }
type Slot = Credentials & { key: string; slot: string }

// Each covered integration and the sign-in methods that take part: their
// credentials reach the same model endpoint and the quota endpoint accepts
// them. The Codex sign-ins use the OAuth client of Pi's openai-codex.
const PROVIDERS: Record<string, { kind: Kind; methods: ReadonlySet<string> }> = {
  openai: { kind: "openai", methods: new Set(["oauth:chatgpt-browser", "oauth:chatgpt-headless"]) },
  "opencode-go": { kind: "opencode-go", methods: new Set(["key"]) },
  commandcode: { kind: "commandcode", methods: new Set(["key"]) },
}
// Request headers that carry the credential, and the one that selects a ChatGPT account.
const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "api-key"])
const ACCOUNT_HEADER = "chatgpt-account-id"

const slotOf = (connection: Connection) => (connection.type === "credential" ? connection.id : `env:${connection.name}`)
const labelOf = (connection: Connection) => (connection.type === "credential" ? connection.label : connection.name)
const secretOf = (value: Credential.Value) => (value.type === "key" ? value.key : value.type === "oauth" ? value.access : undefined)
const methodOf = (value: Credential.Value) => (value.type === "key" ? "key" : `${value.type}:${value.methodID}`)
const accountOf = (value: Credential.Value) => (typeof value.metadata?.accountID === "string" ? value.metadata.accountID : undefined)
// Quota is read for the account the slot's model requests name.
const quotaAuth = ({ value, secret }: Credentials): Auth => {
  const account = accountOf(value)
  return { apiKey: secret, ...(account && { headers: { [ACCOUNT_HEADER]: account } }) }
}

// Puts these credentials in place of the active connection's: each
// credential header keeps its scheme ("Bearer ") around the slot's secret.
function rewrite(headers: Headers, { value, secret }: Credentials) {
  const account = accountOf(value)
  for (const [name, current] of [...headers]) {
    if (CREDENTIAL_HEADERS.has(name)) headers.set(name, current.replace(/\S+$/, () => secret))
    else if (name === ACCOUNT_HEADER && account) headers.set(name, account)
    else if (name === ACCOUNT_HEADER) headers.delete(name)
  }
}

export default Plugin.define({
  id: "provider-slots",
  async setup(ctx) {
    const pending = new Map<string, Promise<Slot | undefined>>()
    // Requests this plugin rewrote, so a rejection is charged to their slot.
    const sent = new WeakMap<Request, Slot>()

    // The connection's credential, when its sign-in method takes part.
    async function credentials(integrationID: string, connection: Connection): Promise<Credentials | undefined> {
      const value = await ctx.integration.connection.resolve(connection).catch(() => undefined)
      const secret = value && PROVIDERS[integrationID].methods.has(methodOf(value)) && secretOf(value)
      return value && secret ? { value, secret } : undefined
    }

    // Subagents share the root session's prompt cache, so they use its slot.
    async function root(sessionID: string): Promise<string> {
      const { parentID } = await ctx.session.get({ sessionID })
      return parentID ? root(parentID) : sessionID
    }

    async function read(key: string, now: number): Promise<Binding> {
      const stored = (await ctx.storage.get(key)) as Binding | undefined
      if (!stored || now - stored.at >= IDLE_MS) return { at: now, rejected: {} }
      return { ...stored, rejected: Object.fromEntries(Object.entries(stored.rejected).filter(([, at]) => now - at < IDLE_MS)) }
    }

    // The slot for this request's root session: the bound one while its last
    // request is recent and it still takes part, otherwise the best one the
    // provider has not rejected. Undefined when OpenCode's own choice stands:
    // the active connection does not take part, which leaves the endpoint and
    // model list to another sign-in, or it is the only one that does.
    async function slotFor(sessionID: string, integrationID: string): Promise<Slot | undefined> {
      const key = `${await root(sessionID)}/${integrationID}`
      return once(pending, key, async () => {
        const { data } = await ctx.integration.get({ integrationID })
        if (data.connections.length < 2) return undefined
        const active = await ctx.integration.connection.active(integrationID)
        if (!active || !(await credentials(integrationID, active))) return undefined
        const now = Date.now()
        const binding = await read(key, now)
        const connections = new Map(data.connections.map(connection => [slotOf(connection), connection]))
        const save = async (slot: string, auth: Credentials): Promise<Slot> => {
          await ctx.storage.set(key, { slot, at: now, rejected: binding.rejected })
          return { key, slot, ...auth }
        }
        const bound = binding.slot && connections.get(binding.slot)
        const kept = bound && (await credentials(integrationID, bound))
        if (binding.slot && kept) return save(binding.slot, kept)
        const resolved = await Promise.all([...connections].map(async ([slot, connection]) => [slot, await credentials(integrationID, connection)] as const))
        const usable = new Map(resolved.filter((entry): entry is readonly [string, Credentials] => !!entry[1]))
        if (usable.size < 2) return undefined
        const { kind } = PROVIDERS[integrationID]
        const candidates = [...usable.keys()].filter(slot => !(slot in binding.rejected))
        const slot = choose(kind, await measure(kind, candidates, async slot => quotaAuth(usable.get(slot)!)), now)
        if (!slot) throw new Error(`${integrationID}: no connection can take this session; see /slots`)
        return save(slot, usable.get(slot)!)
      })
    }

    for (const providerID of Object.keys(PROVIDERS)) {
      await ctx.session.hook(
        "http.request",
        async event => {
          const slot = await slotFor(event.sessionID, providerID)
          if (!slot) return
          // In place: a new Request makes OpenCode copy the whole body.
          rewrite(event.request.headers, slot)
          sent.set(event.request, slot)
        },
        { providerID },
      )
      // A rejected credential leaves this session's next choice.
      await ctx.session.hook(
        "http.response",
        async event => {
          const slot = sent.get(event.request)
          if (!slot || (event.response.status !== 401 && event.response.status !== 403)) return
          const now = Date.now()
          const binding = await read(slot.key, now)
          // A late rejection of an earlier slot leaves the session's newer one bound.
          const bound = binding.slot === slot.slot ? undefined : binding.slot
          await ctx.storage.set(slot.key, { ...(bound && { slot: bound }), at: now, rejected: { ...binding.rejected, [slot.slot]: now } })
        },
        { providerID },
      )
      await ctx.session.hook(
        "experimental.ws.handshake",
        async event => {
          const slot = await slotFor(event.sessionID, providerID)
          if (!slot) return
          const headers = new Headers(event.headers)
          rewrite(headers, slot)
          event.headers = Object.fromEntries(headers)
        },
        { providerID },
      )
    }

    await ctx.command.transform(editor => {
      editor.add({
        name: "slots",
        description: "show each provider's connections, their quota, and the one this session uses",
        execute: async ({ sessionID }) => {
          const now = Date.now()
          const id = await root(sessionID)
          const lines: string[] = []
          for (const [integrationID, { kind }] of Object.entries(PROVIDERS)) {
            const connections = (await ctx.integration.get({ integrationID }).catch(() => undefined))?.data.connections ?? []
            if (connections.length === 0) continue
            const bySlot = new Map(connections.map(connection => [slotOf(connection), connection]))
            const label = (slot: string) => {
              const connection = bySlot.get(slot)
              return connection ? labelOf(connection) : slot
            }
            const { slot: bound, rejected } = await read(`${id}/${integrationID}`, now)
            const refused = Object.keys(rejected).length ? `; rejected: ${Object.keys(rejected).map(label).join(", ")}` : ""
            lines.push(`${integrationID} (this session: ${bound ? label(bound) : "none"}${refused})`)
            const measured = await measure(kind, [...bySlot.keys()], async slot => {
              const found = await credentials(integrationID, bySlot.get(slot)!)
              return found && quotaAuth(found)
            })
            for (const entry of measured) lines.push(`  ${label(entry.slot)}: ${describe(kind, entry, now)}`)
          }
          // OpenCode shows what a command fails with and nothing it returns;
          // its own /goal reports status the same way.
          throw new Error(lines.join("\n") || "No provider connections to choose between")
        },
      })
    })

    // Bindings idle past IDLE_MS no longer apply.
    const prune = async (now: number) => {
      let after: string | undefined
      do {
        const page = await ctx.storage.scan({ prefix: "", after })
        for (const { key, value } of page.entries) if (now - (value as Binding).at >= IDLE_MS) await ctx.storage.remove(key)
        after = page.next
      } while (after)
    }
    prune(Date.now()).catch(() => {})
  },
})
