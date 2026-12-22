import { config } from './config.ts'

/**
 * TVmaze is a free public API and needs no key: it answers anyone, rate limited to about 20 calls every 10 seconds per
 * address (https://www.tvmaze.com/api). A key exists only for their paid Premium *user* API, which tracks one person's
 * watchlist -- Flix never uses that. So there is nothing to paste in Settings here; what is worth telling the admin is
 * whether it is answering, when it last did, and what went wrong if it did not.
 */
export const TVMAZE_DEFAULT = 'https://api.tvmaze.com'

let lastOkAt: number | null = null
let lastAt: number | null = null
let lastError: string | null = null

/** Seconds since the epoch, which is what the page's `ago()` expects. */
const secs = () => Math.floor(Date.now() / 1000)

export function tvmazeStatus() {
  return { url: config.art.tvmazeUrl, defaultUrl: TVMAZE_DEFAULT, lastOkAt, lastAt, lastError }
}

/** TVmaze's own limit is 20 calls in 10 seconds per address; every part of Flix that asks shares this one window. */
const WINDOW_MS = 10_000
const WINDOW_CALLS = 18
const sent: number[] = []
/** Wait until one more call fits in the window, then count it. */
async function turn() {
  for (;;) {
    const t = Date.now()
    while (sent.length && sent[0] <= t - WINDOW_MS) sent.shift()
    if (sent.length < WINDOW_CALLS) { sent.push(t); return }
    await new Promise((r) => setTimeout(r, sent[0] + WINDOW_MS - t + 5))
  }
}

/**
 * TVmaze answered that it has nothing under that address (404). Every other failure -- a refusal, a timeout, an outage --
 * is not an answer, and a caller must not store it as "TVmaze knows nothing about this show".
 */
export const tvmazeNotFound = (e: unknown) => /^HTTP 404$/.test(String((e as any)?.message ?? ''))

/**
 * One GET against the configured base URL, recorded so Settings can say how it is going. Throws what its callers already
 * catch -- `HTTP 404`, or the network error's own message -- so it drops in where the plain fetch used to be.
 *
 * Several background workers share TVmaze, and nothing paced them: a 429 is now waited out (its Retry-After, else two
 * seconds) and asked again, twice at most, and the calls are kept inside TVmaze's own window.
 */
export async function tvmazeGet<T = any>(path: string, ms = 15_000): Promise<T> {
  const base = config.art.tvmazeUrl
  if (!base) throw new Error('TVmaze is switched off (the base URL is empty)')
  const url = `${base}${path.startsWith('/') ? path : `/${path}`}`
  let res: Response
  for (let tries = 0; ; tries++) {
    await turn()
    lastAt = secs()
    try {
      res = await fetch(url, { headers: { 'user-agent': 'Flix/0.1', accept: 'application/json' }, signal: AbortSignal.timeout(ms) })
    } catch (e: any) {
      lastError = `Could not reach ${base}: ${e?.message ?? e}`
      throw e instanceof Error ? e : new Error(lastError)
    }
    if (res.status !== 429 || tries >= 2) break
    res.body?.cancel().catch(() => {})
    const wait = Math.min(10, Math.max(1, Number(res.headers.get('retry-after')) || 2))
    await new Promise((r) => setTimeout(r, wait * 1000))
  }
  if (!res.ok) {
    lastError = `HTTP ${res.status} from ${base}`
    throw new Error(`HTTP ${res.status}`)
  }
  lastOkAt = secs()
  lastError = null
  return await res.json() as T
}
