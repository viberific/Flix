import { db, now } from './db.ts'
import { parseEpisodeTag } from './btn/parse.ts'
import { getRelease } from './streaming.ts'

/**
 * Where an episode's recap, intro and end credits are, as people have marked them on TheIntroDB (theintrodb.org).
 *
 * This is the first answer the player gets. What Flix works out for itself -- the sound episodes of a season share
 * (segments.ts), a black card with silence (credits.ts), the closing stretch of the runtime -- is only the fallback for an
 * episode nobody has marked yet. One GET /v4/media per file, asked while /info is being answered, and kept: a found answer
 * for a week, "nobody has submitted this yet" for half a day (someone may mark it tomorrow), a failed call for a few
 * minutes. No key is needed (5,000 lookups a day per IP); INTRODB_API_KEY, when set, is sent for the larger budget.
 */

const API = (process.env.INTRODB_API_URL ?? 'https://api.theintrodb.org/v4').replace(/\/$/, '')
const KEY = process.env.INTRODB_API_KEY ?? ''
const FOUND_S = 7 * 86400
const NONE_S = 12 * 3600
const FAILED_S = 10 * 60

db.exec(`CREATE TABLE IF NOT EXISTS introdb (
  torrent_id INTEGER NOT NULL, file_index INTEGER NOT NULL,
  json TEXT, fetched_at INTEGER NOT NULL, keep_s INTEGER NOT NULL,
  PRIMARY KEY (torrent_id, file_index)
)`)

export type Span = { start: number; end: number }
export type IntroDb = { intro: Span | null; recap: Span | null; creditsAt: number | null }

type Raw = { start_ms?: number | null; end_ms?: number | null }

/** One segment of a /media answer, in seconds. A missing start is the top of the file, a missing end the end of it. */
function span(list: unknown, duration: number, needEnd: boolean): Span | null {
  if (!Array.isArray(list)) return null
  for (const x of list as Raw[]) {
    const start = typeof x?.start_ms === 'number' ? x.start_ms / 1000 : 0
    const end = typeof x?.end_ms === 'number' ? x.end_ms / 1000 : needEnd ? NaN : duration || Infinity
    if (Number.isFinite(start) && end > start && start >= 0) return { start, end }
  }
  return null
}

/** What a 200 from GET /media says, as the player wants it: the intro and recap as spans, the credits as where they begin. */
export function parseIntroDb(json: any, duration: number): IntroDb | null {
  if (!json || typeof json !== 'object') return null
  const intro = span(json.intro, duration, true)
  const recap = span(json.recap, duration, true)
  // The first credits segment that has a start: a show with a scene after its credits has two, and "Up next" belongs to
  // the first. The countdown still waits for the file's last 15 seconds, so the scene after them is not cut off.
  const credits = Array.isArray(json.credits)
    ? (json.credits as Raw[]).map((c) => (typeof c?.start_ms === 'number' ? c.start_ms / 1000 : NaN)).filter((s) => s > 0 && (!duration || s < duration)).sort((a, b) => a - b)[0] ?? null
    : null
  if (!intro && !recap && credits == null) return null
  return { intro, recap, creditsAt: credits }
}

const readRow = db.prepare('SELECT json, fetched_at, keep_s FROM introdb WHERE torrent_id = ? AND file_index = ?')
const writeRow = db.prepare(`INSERT INTO introdb (torrent_id, file_index, json, fetched_at, keep_s) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (torrent_id, file_index) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at, keep_s = excluded.keep_s`)

/** What is kept for this file, read without asking anyone: the answer, or null when there is none (yet). */
export function introDbFor(t: number, f: number, duration: number): IntroDb | null {
  const row = readRow.get(t, f) as { json: string | null } | undefined
  if (!row?.json) return null
  try { return parseIntroDb(JSON.parse(row.json), duration) } catch { return null }
}

/** Whether this file is due a (new) question: never asked, or what was kept has run its time. */
function due(t: number, f: number) {
  const row = readRow.get(t, f) as { fetched_at: number; keep_s: number } | undefined
  return !row || now() - row.fetched_at >= row.keep_s
}

/** The query that names this file's episode on TheIntroDB, or null when it cannot be named. */
export function mediaQuery(rel: { tvdb_id?: number | null; imdb_id?: string | null; season?: number | null; episode?: number | null; is_pack?: number } | undefined,
  fileName: string | null, duration: number): URLSearchParams | null {
  if (!rel) return null
  const tag = fileName ? parseEpisodeTag(fileName.split('/').pop() ?? '') : null
  const season = tag?.season ?? (rel.is_pack ? null : rel.season ?? null)
  const episode = tag?.episode ?? (rel.is_pack ? null : rel.episode ?? null)
  if (season == null || episode == null) return null
  const q = new URLSearchParams()
  if (rel.tvdb_id) q.set('tvdb_id', String(rel.tvdb_id))
  else if (/^tt\d+$/.test(rel.imdb_id ?? '')) q.set('imdb_id', rel.imdb_id!)
  else return null
  q.set('season', String(season)); q.set('episode', String(episode))
  if (duration > 0) q.set('duration_ms', String(Math.round(duration * 1000)))
  return q
}

const inflight = new Map<string, Promise<void>>()

/** Ask TheIntroDB about this file, once, and keep what it says. Never throws. */
function ask(t: number, f: number, q: URLSearchParams): Promise<void> {
  const k = `${t}:${f}`
  let p = inflight.get(k)
  if (p) return p
  p = (async () => {
    try {
      const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'Flix' }
      if (KEY) headers.authorization = `Bearer ${KEY}`
      const res = await fetch(`${API}/media?${q}`, { headers, signal: AbortSignal.timeout(8000) })
      if (res.ok) { const j = await res.json(); writeRow.run(t, f, JSON.stringify(j), now(), FOUND_S); return }
      // 404 is "nobody has marked this yet" (or an episode TVDB cannot place): ask again another day, not on every play.
      writeRow.run(t, f, null, now(), res.status === 404 ? NONE_S : FAILED_S)
    } catch {
      writeRow.run(t, f, null, now(), FAILED_S)
    } finally { inflight.delete(k) }
  })()
  inflight.set(k, p)
  return p
}

/**
 * Make sure this file has been asked about, waiting at most `waitMs` for the answer (a play must not stall on it). The
 * question carries on in the background after that, and the next /info for the file has it.
 */
export async function lookupIntroDb(t: number, f: number, fileName: string | null, duration: number, waitMs = 2500): Promise<void> {
  if (!due(t, f)) return
  const q = mediaQuery(getRelease(t) as any, fileName, duration)
  if (!q) return
  await Promise.race([ask(t, f, q), new Promise((r) => setTimeout(r, waitMs).unref?.())])
}
