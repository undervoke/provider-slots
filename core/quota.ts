// Quota reads for the providers whose accounts provider-slots chooses between,
// reduced to the windows selection compares. Callers pass resolved request
// auth; nothing here keeps credentials.

export type Kind = "openai" | "opencode-go" | "commandcode"

export type Quota = {
  // Remaining percent of the short windows the floors compare.
  fiveHour?: number
  weekly?: number
  // Remaining long-window allowance (percent; credits for commandcode) and when it resets.
  remaining: number
  resetsAt: number
}

export type Auth = { apiKey: string; headers?: Record<string, string | null> }

export async function readQuota(kind: Kind, auth: Auth, signal?: AbortSignal): Promise<Quota> {
  if (kind === "openai") return parseOpenAi(await get("https://chatgpt.com/backend-api/wham/usage", withAccount(auth), signal))
  if (kind === "opencode-go") return parseGo(await get("https://opencode.ai/zen/go/v1/usage", auth, signal))
  const account = await get("https://api.commandcode.ai/alpha/whoami", auth, signal)
  const query = typeof account?.org?.id === "string" ? `?${new URLSearchParams({ orgId: account.org.id })}` : ""
  const [credits, subscription] = await Promise.all([
    get(`https://api.commandcode.ai/alpha/billing/credits${query}`, auth, signal),
    get(`https://api.commandcode.ai/alpha/billing/subscriptions${query}`, auth, signal),
  ])
  return parseCommandCode(credits, subscription)
}

async function get(url: string, auth: Auth, signal?: AbortSignal): Promise<any> {
  const timeout = AbortSignal.timeout(15_000)
  let response: Response
  try {
    const headers = new Headers({ Accept: "application/json" })
    for (const [name, value] of Object.entries(auth.headers ?? {})) if (value !== null) headers.set(name, value)
    if (!headers.has("Authorization")) headers.set("Authorization", `Bearer ${auth.apiKey}`)
    response = await fetch(url, { headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  } catch {
    // Header validation errors quote the rejected value, which can be the key.
    throw new Error(timeout.aborted ? "quota request timed out" : "quota request failed")
  }
  if (!response.ok) throw new Error(`quota HTTP ${response.status}`)
  return response.json().catch(() => { throw new Error("quota response is not JSON") })
}

// The usage endpoint needs the account header that Codex requests derive from the token.
function withAccount(auth: Auth): Auth {
  try {
    const claims = JSON.parse(Buffer.from(auth.apiKey.split(".")[1], "base64url").toString("utf8"))
    const account = claims["https://api.openai.com/auth"]?.chatgpt_account_id
    if (typeof account === "string") return { ...auth, headers: { "ChatGPT-Account-Id": account, ...auth.headers } }
  } catch {}
  return auth
}

function parseOpenAi(body: any): Quota {
  const short: { fiveHour?: number; weekly?: number } = {}
  let long: { remaining: number; seconds: number; raw: any } | undefined
  for (const window of [body?.rate_limit?.primary_window, body?.rate_limit?.secondary_window]) {
    if (!window) continue
    const used = within(window.used_percent, 0, 100)
    const seconds = within(window.limit_window_seconds, 0, Infinity)
    if (used === undefined || !seconds) throw new Error("unusable openai quota window")
    const remaining = 100 - used
    // Windows of the same length keep the smaller remainder.
    if (seconds === 5 * 3600) short.fiveHour = Math.min(remaining, short.fiveHour ?? 100)
    if (seconds === 7 * 86400) short.weekly = Math.min(remaining, short.weekly ?? 100)
    if (!long || seconds > long.seconds || (seconds === long.seconds && remaining < long.remaining)) long = { remaining, seconds, raw: window }
  }
  if (!long) throw new Error("no openai quota windows")
  return { ...short, remaining: long.remaining, resetsAt: resetOf(long.raw.reset_at ?? long.raw.resets_at ?? long.raw.resetsAt) }
}

function parseGo(body: any): Quota {
  const window = (key: string) => {
    const raw = body?.usage?.[key]
    const percent = within(raw?.percent, 0, 100)
    if (raw?.status === "error" || percent === undefined) throw new Error(`unusable opencode-go ${key} window`)
    return { remaining: 100 - percent, raw }
  }
  const monthly = window("monthly")
  return {
    fiveHour: window("rolling").remaining,
    weekly: window("weekly").remaining,
    remaining: monthly.remaining,
    resetsAt: resetOf(monthly.raw.resetsAt ?? monthly.raw.resets_at ?? monthly.raw.resetAt),
  }
}

function parseCommandCode(credits: any, subscription: any): Quota {
  const window = (key: string) => {
    const cap = within(credits?.windowLimits?.[key]?.cap, 0, Infinity)
    const used = cap ? within(credits?.windowLimits?.[key]?.used, 0, cap) : undefined
    if (used === undefined || !cap) throw new Error(`unusable commandcode ${key} window`)
    return ((cap - used) / cap) * 100
  }
  const remaining = within(credits?.credits?.monthlyCredits, 0, Infinity)
  if (remaining === undefined) throw new Error("no commandcode monthly credits")
  return { fiveHour: window("fiveHour"), weekly: window("weekly"), remaining, resetsAt: resetOf(subscription?.data?.currentPeriodEnd) }
}

// The value when the endpoint sent a finite number in [min, max]. An out-of-range
// value would otherwise score above every healthy slot.
function within(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : undefined
}

// Providers report resets as epoch seconds, epoch milliseconds, or ISO strings.
function resetOf(value: unknown): number {
  const ms = typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : typeof value === "string" ? Date.parse(value) : NaN
  if (!Number.isFinite(ms)) throw new Error("quota window has no reset time")
  return ms
}
