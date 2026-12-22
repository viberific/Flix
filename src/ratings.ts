import { db, now } from './db.ts'
import { config } from './config.ts'
import { backgroundRunAllowed } from './transcode.ts'
import { tvmazeLookup } from './networks.ts'
import { listable } from './seasons.ts'

/** US TV Parental Guidelines (BTN is TV-only). Movie-style ratings are mapped onto these. */
export const RATINGS = ['TV-Y', 'TV-Y7', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA', 'Unrated'] as const
export type Rating = (typeof RATINGS)[number]
export const isRating = (v: unknown): v is Rating => RATINGS.includes(v as Rating)

export function normalizeRating(raw?: string | null): Rating {
  const r = (raw ?? '').trim().toUpperCase().replace(/\s+/g, '')
  if (/^(TV-?Y)$/.test(r)) return 'TV-Y'
  if (/^TV-?Y7(-FV)?$/.test(r)) return 'TV-Y7'
  if (/^(TV-?G|G)$/.test(r)) return 'TV-G'
  if (/^(TV-?PG|PG)$/.test(r)) return 'TV-PG'
  if (/^(TV-?14|PG-?13|14\+?)$/.test(r)) return 'TV-14'
  if (/^(TV-?MA|R|NC-?17|MA|17\+?|18\+?)$/.test(r)) return 'TV-MA'
  return 'Unrated'
}

db.exec(`CREATE TABLE IF NOT EXISTS series_meta (
  series_id INTEGER PRIMARY KEY, rating TEXT NOT NULL, source TEXT NOT NULL, fetched_at INTEGER NOT NULL
)`)
try { db.exec('ALTER TABLE series_meta ADD COLUMN imdb_score REAL') } catch { /* already present */ }
try { db.exec('ALTER TABLE users ADD COLUMN allowed_ratings TEXT') } catch { /* already present */ }
// The backlog sweep's own bookkeeping. `rating_tries` is its cursor as well as its backoff: the shows tried longest ago
// come first, so a sweep stopped by a restart, a play or the daily cap carries on where it left off instead of starting over.
db.exec(`CREATE TABLE IF NOT EXISTS rating_tries (
  series_id INTEGER PRIMARY KEY, tries INTEGER NOT NULL DEFAULT 0, last_try INTEGER NOT NULL, last_error TEXT
)`)
// How many OMDb lookups have been spent on each day (UTC). The free plan is 1,000 and going over it is not polite.
db.exec(`CREATE TABLE IF NOT EXISTS rating_calls (day TEXT PRIMARY KEY, calls INTEGER NOT NULL)`)
try { db.exec('ALTER TABLE series_meta ADD COLUMN imdb_id TEXT') } catch { /* already present */ }
// Where the score came from: 'imdb' (through OMDb), else 'tmdb' or 'tvmaze' when those are all that knew. NULL on a row with a score is 'imdb'.
try { db.exec('ALTER TABLE series_meta ADD COLUMN score_src TEXT') } catch { /* already present */ }
// Ratings are always automatic now: a rating an admin once set by hand is dropped and looked up again.
db.exec(`DELETE FROM series_meta WHERE source = 'admin'`)
// OMDb's refusals (HTTP 401: the daily limit, or a bad key) were once recorded against the show itself and pushed it back
// by up to sixteen days. They were never the show's fault: forget them, so those shows are asked again now.
db.exec(`DELETE FROM rating_tries WHERE last_error LIKE '%HTTP 401%' OR last_error LIKE '%HTTP 429%' OR last_error LIKE '%limit%' OR last_error LIKE '%Invalid API key%'`)

export function getRating(seriesId: number): { rating: Rating; source: string; score: number | null; scoreSource: string | null } {
  const r = db.prepare('SELECT rating, source, imdb_score, score_src FROM series_meta WHERE series_id = ?').get(seriesId) as any
  return r ? { rating: r.rating, source: r.source, score: r.imdb_score ?? null, scoreSource: r.imdb_score == null ? null : r.score_src ?? 'imdb' } : { rating: 'Unrated', source: 'none', score: null, scoreSource: null }
}

/** null = no restriction. An empty array blocks everything. */
export type Allowed = Rating[] | null
export function parseAllowed(json: string | null | undefined): Allowed {
  if (!json) return null
  try { const a = JSON.parse(json); return Array.isArray(a) ? a.filter(isRating) : null } catch { return null }
}
export function cleanAllowed(v: unknown): Allowed {
  if (v === null || v === undefined) return null
  if (!Array.isArray(v) || !v.every(isRating)) throw Object.assign(new Error('Invalid ratings list'), { statusCode: 400 })
  return RATINGS.every((r) => v.includes(r)) ? null : [...new Set(v)] // everything ticked == unrestricted
}

interface Viewer { is_admin: number; allowed: Allowed }
export function canView(u: Viewer | null | undefined, rating: Rating): boolean {
  return !u || !!u.is_admin || u.allowed === null || u.allowed.includes(rating)
}
export function canViewSeries(u: Viewer | null | undefined, seriesId: number): boolean {
  return canView(u, getRating(seriesId).rating)
}

/** SQL fragment restricting a query that joins `series_meta` as (m_sid, m_rating). */
export const META_JOIN = `LEFT JOIN (SELECT series_id AS m_sid, rating AS m_rating, imdb_score AS m_score FROM series_meta) m ON m.m_sid = `
export function ratingClause(u: Viewer | null | undefined): { sql: string; params: string[] } {
  if (!u || u.is_admin || u.allowed === null) return { sql: '1=1', params: [] }
  if (!u.allowed.length) return { sql: '0', params: [] }
  return { sql: `COALESCE(m.m_rating, 'Unrated') IN (${u.allowed.map(() => '?').join(',')})`, params: [...u.allowed] }
}

//---- automatic lookup (IMDb through OMDb, then TMDB) ------------------------------------------------------

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/**
 * OMDb's free plan is 1,000 lookups a day, and going over it is not polite: the key simply stops answering. The count is
 * kept in the database under the UTC day, so a restart does not start the day's thousand over again.
 */
const utcDay = (at = now()) => new Date(at * 1000).toISOString().slice(0, 10)
export function omdbCallsToday(at = now()): number {
  const r = db.prepare('SELECT calls FROM rating_calls WHERE day = ?').get(utcDay(at)) as any
  return Number(r?.calls ?? 0)
}
export const omdbBudgetLeft = (at = now()) => Math.max(0, config.ratings.omdbDailyCap - omdbCallsToday(at))
/** OMDb has refused us (a wrong key, or its own daily limit): stop asking until the day is out, not once per show. */
let omdbPausedUntil = 0
/** When the sweep last said it was standing down for a play, so it says so once an hour and not once every ten minutes. */
let heldLoggedAt = 0
const pausedError = (why: string) => Object.assign(new Error(`OMDb: ${why}`), { paused: true })
const tomorrow = (at = now()) => (Math.floor(at / 86_400) + 1) * 86_400

/** One OMDb lookup, counted against the day's cap before it is made. null: OMDb does not know this title or id. */
async function omdbGet(query: string, at = now()): Promise<any | null> {
  const { apiKey, apiUrl } = config.omdb
  if (!apiKey) throw pausedError('no key')
  if (Date.now() / 1000 < omdbPausedUntil) throw pausedError('paused after a refusal')
  if (omdbBudgetLeft(at) <= 0) { pauseOmdb(tomorrow(at), 'the day\'s lookups are used up'); throw pausedError(`the ${config.ratings.omdbDailyCap} a day are used up`) }
  db.prepare('INSERT INTO rating_calls (day, calls) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET calls = calls + 1').run(utcDay(at))
  // OMDb answers its refusals ("Request limit reached!", "Invalid API key!") with HTTP 401 and the reason in the body. Read
  // as a plain HTTP error, a refusal used to be charged to the show itself: it went to the back of the queue for a day,
  // then two, four ... sixteen, and that is why shows sat with no stars long after the limit had lifted.
  const res = await fetch(`${apiUrl}/?${query}&apikey=${encodeURIComponent(apiKey)}`, { signal: AbortSignal.timeout(15_000) })
  let j: any = null
  try { j = await res.json() } catch { /* not JSON */ }
  const why = String(j?.Error ?? (res.ok ? '' : `HTTP ${res.status}`))
  if (res.status === 401 || res.status === 429 || /invalid api key|limit reached|request limit|exceeded|too many/i.test(why)) {
    // Refused: nothing else will answer for a while. OMDb's own day does not start at our midnight, so rather than sit out
    // the whole UTC day, one lookup is tried again an hour later (and the hour after that ...) until it answers.
    pauseOmdb(Math.min(tomorrow(at), Math.floor(Date.now() / 1000) + OMDB_PROBE_SEC), why || `HTTP ${res.status}`)
    throw pausedError(why || `HTTP ${res.status}`)
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  if (j?.Response === 'False') return null
  return j
}
/** How long OMDb is left alone after it refuses, before one lookup tries it again. */
const OMDB_PROBE_SEC = 3600
let resumeTimer: NodeJS.Timeout | null = null
/** OMDb is resting until `until` (unix seconds): the shows that were waiting on it are asked again the moment it is back. */
function pauseOmdb(until: number, why: string) {
  if (until <= omdbPausedUntil) return
  omdbPausedUntil = until
  console.log(`[ratings] OMDb refused (${why}): trying again at ${new Date(until * 1000).toISOString()}`)
  if (resumeTimer) clearTimeout(resumeTimer)
  resumeTimer = setTimeout(() => { resumeTimer = null; resumeWaiting() }, Math.min(2 ** 31 - 1, Math.max(1000, until * 1000 - Date.now() + 2000)))
  resumeTimer.unref?.()
}
/** When OMDb will answer again (unix seconds), or 0 when it is answering now. */
export const omdbResumesAt = () => (omdbPausedUntil > Date.now() / 1000 ? omdbPausedUntil : 0)

/** IMDb's own certificate ("TV-MA") and score for a title. IMDb has no public API and blocks scraping; OMDb serves its data. */
export async function lookupImdb(imdb: string, at = now()): Promise<{ rating: Rating | null; score: number | null }> {
  const j = await omdbGet(`i=${encodeURIComponent(imdb)}`, at)
  return j ? splitOmdb(j) : { rating: null, score: null } // an id OMDb does not know says nothing, and costs one lookup
}

function splitOmdb(j: any) {
  const rated = String(j.Rated ?? '')
  const score = Number(j.imdbRating)
  return { rating: !rated || rated === 'N/A' ? null : normalizeRating(rated), score: Number.isFinite(score) && score > 0 ? score : null }
}

/**
 * OMDb by title (`?t=`): what is asked when no release of a show carries an IMDb id and nothing else resolves one. Only
 * series (`type=series`, and the year it began when known): without it a film of the same name answered. Even so it is
 * a name match, which can be another show, so only its score is used: see lookUp.
 */
async function lookupImdbTitle(title: string, year: number | null, at = now()): Promise<{ rating: Rating | null; score: number | null }> {
  const j = await omdbGet(`t=${encodeURIComponent(title)}&type=series${year ? `&y=${year}` : ''}`, at)
  return j ? splitOmdb(j) : { rating: null, score: null }
}

/** TMDB's US certificate and its audience score (only when enough people voted for it to mean something), by TMDB id or else TVDB id. */
async function lookupTmdb(ids: { tmdb: number | null; tvdb: number | null }): Promise<{ rating: Rating | null; score: number | null }> {
  const { apiKey, apiUrl } = config.tmdb
  const j = (path: string) => getJson(`${apiUrl}${path}${path.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(apiKey)}`)
  let id = ids.tmdb
  if (!id && ids.tvdb) id = (await j(`/find/${ids.tvdb}?external_source=tvdb_id`)).tv_results?.[0]?.id ?? null
  if (!id) return { rating: null, score: null }
  const d = await j(`/tv/${id}?append_to_response=content_ratings`)
  const us = (d.content_ratings?.results ?? []).find((x: any) => x.iso_3166_1 === 'US')
  const avg = Number(d.vote_average)
  return { rating: us?.rating ? normalizeRating(us.rating) : null, score: Number.isFinite(avg) && avg > 0 && Number(d.vote_count) >= 50 ? Math.round(avg * 10) / 10 : null }
}

/** BTN gives either "tt0903747" or the bare number. */
const imdbId = (v: unknown) => { const m = /^(?:tt)?(\d{5,10})$/i.exec(String(v ?? '').trim()); return m ? `tt${m[1]}` : null }

const failedAt = new Map<number, number>()
const pending = new Set<number>()
let active = 0
const queue: number[] = []
/** Shows that were asked about while OMDb was resting: asked again, first, as soon as it is back (see pauseOmdb). */
const waiting = new Set<number>()
/**
 * What the home screen is showing right now, in the order it is drawn (the billboard, then the rows from the top): these are
 * the shows whose missing stars are noticed, so every lookup -- a page's and the backlog sweep's -- goes to them first.
 */
let onScreen: number[] = []
export function prioritizeRatings(ids: number[]) {
  const seen = new Set<number>(), list: number[] = []
  for (const id of ids) if (Number.isInteger(id) && id > 0 && !seen.has(id)) { seen.add(id); list.push(id) }
  onScreen = list.slice(0, 400)
  // Only the ones still missing something, front of the queue in screen order (what is already queued moves up).
  const missing = needsLookup(onScreen)
  for (let i = missing.length - 1; i >= 0; i--) queueRating(missing[i], false, true)
}
/** Of these shows, the ones with no score or no age rating, in the order given. */
function needsLookup(ids: number[]): number[] {
  if (!ids.length) return []
  const have = new Map<number, any>()
  const get = db.prepare('SELECT series_id, rating, imdb_score, score_src FROM series_meta WHERE series_id = ?')
  for (const id of ids) { const r = get.get(id); if (r) have.set(id, r) }
  return ids.filter((id) => { const r = have.get(id); return !r || r.imdb_score == null || r.rating === 'Unrated' })
}
function resumeWaiting() {
  // The shows turned away while OMDb rested are asked at once; the rest of what is on screen keeps its usual retry schedule.
  const held = [...waiting]
  waiting.clear()
  for (let i = held.length - 1; i >= 0; i--) queueRating(held[i], true, true)
  const missing = needsLookup(onScreen)
  for (let i = missing.length - 1; i >= 0; i--) queueRating(missing[i], false, true)
  void sweepRatings().catch(() => {})
}
/** What a lookup found: a score, a rating, both, or nothing -- and whether it was even asked. */
interface Looked { rating: Rating | null; score: number | null; source: string; asked: boolean; error: string | null; paused: boolean }

/**
 * Everything known about one show, asked in the cheapest order there is: OMDb by the IMDb id a release already carries;
 * failing that a free TVmaze lookup (by TVDB id, then by title) to find one -- 724 of the box's 2,425 shows carry no IMDb
 * id on any release, and with nothing to ask OMDb about they could never get a score; OMDb by title if that found nothing;
 * and TMDB's certificate for the rating alone, which needs a TVDB id. Nothing is written down unless something was learnt,
 * so a show asked while OMDb was refusing is not left looking answered.
 */
async function lookUp(seriesId: number, at: number): Promise<Looked> {
  const row = db.prepare('SELECT series, tvdb_id, imdb_id FROM releases WHERE series_id = ? ORDER BY tvdb_id IS NULL LIMIT 1').get(seriesId) as any
  const stored = db.prepare('SELECT imdb_id, rating, source, imdb_score, score_src FROM series_meta WHERE series_id = ?').get(seriesId) as any
  const net = db.prepare('SELECT tmdb_id, first_air FROM series_net WHERE series_id = ?').get(seriesId) as any
  const tmdbId = Number(net?.tmdb_id) || null
  const year = Number(String(net?.first_air ?? '').slice(0, 4)) || null
  const title = row?.series ?? null
  const tvdb = Number(row?.tvdb_id) || null
  let imdb = imdbId(stored?.imdb_id) ?? imdbId(row?.imdb_id)
  let rating: Rating | null = null, score: number | null = null, source = 'imdb', error: string | null = null, asked = false, paused = false
  let tmdbScore: number | null = null, tvmazeScore: number | null = null
  let tv: any | null | undefined // TVmaze's record of the show, fetched once
  // TVmaze by the show's own ids first. Only when it has none of those (or TVmaze knows neither) is it asked by name, and a
  // name match can be another show of that name: it may lend a score, never the age rating, and its IMDb id is not kept.
  // A TV-MA show sharing a name with a PG one would otherwise have been rated for a TV-PG profile.
  let tvByName = false
  const tvmaze = async () => {
    if (tv !== undefined) return tv
    tv = null
    if (!config.art.tvmazeUrl || !(tvdb || title)) return tv
    const who = { series: title ?? '', tvdb_id: tvdb, imdb_id: imdb }
    tv = await tvmazeLookup(who, { byName: false }).catch(() => null)
    if (!tv && title) { tv = await tvmazeLookup({ ...who, tvdb_id: null, imdb_id: null }).catch(() => null); tvByName = !!tv }
    return tv
  }
  const ask = async (fn: () => Promise<{ rating: Rating | null; score: number | null }>, trusted = true) => {
    try { const r = await fn(); asked = true; if (trusted) rating = rating ?? r.rating; score = score ?? r.score } catch (e: any) { asked = true; if (e?.paused) paused = true; error ??= String(e?.message ?? e) }
  }
  if (config.omdb.apiKey) {
    if (imdb) await ask(() => lookupImdb(imdb!, at))
    // No id on any release: TVmaze knows one for most shows and asks nothing of the OMDb budget.
    if (!score && !rating && !imdb && (tvdb || title)) {
      const found = imdbId((await tvmaze())?.externals?.imdb)
      if (found && tvByName) await ask(() => lookupImdb(found, at), false)
      else if (found) { imdb = found; await ask(() => lookupImdb(found, at)) }
    }
    // Still nothing known about it: ask OMDb about the title itself (`?t=`), for a score only.
    if (!score && !rating && !imdb && title) await ask(() => lookupImdbTitle(title, year, at), false)
  }
  // What the free sources know, for whatever OMDb did not give (or was not asked, with no key or no budget left): TMDB's certificate
  // and audience score, by its own id when the crawler has it, and TVmaze's score. Without these a show had no stars at all whenever
  // OMDb's thousand a day were spent or there was no OMDb key, which is what looked like ratings "flaking".
  if (config.tmdb.apiKey && (tmdbId || tvdb) && (!rating || score == null)) {
    try { const r = await lookupTmdb({ tmdb: tmdbId, tvdb }); if (!rating && r.rating) { rating = r.rating; source = 'tmdb' } tmdbScore = r.score; asked = true } catch (e: any) { error ??= String(e?.message ?? e) }
  }
  if (score == null && (await tvmaze())) {
    const avg = Number((await tvmaze())?.rating?.average)
    if (Number.isFinite(avg) && avg > 0) tvmazeScore = Math.round(avg * 10) / 10
    asked = true
    if (!tvByName) imdb ??= imdbId((await tvmaze())?.externals?.imdb) // kept, so OMDb can be asked by id later
  }
  let scoreSrc: string | null = score != null ? 'imdb' : null
  if (score == null) { if (tmdbScore != null) { score = tmdbScore; scoreSrc = 'tmdb' } else if (tvmazeScore != null) { score = tvmazeScore; scoreSrc = 'tvmaze' } }
  // While OMDb is resting, what the free sources knew is still written down (marked as theirs, so the sweep asks OMDb again
  // for the IMDb score once it is back): a show on the home screen gets stars now rather than tomorrow.
  if (rating || score) {
    // What is already known is never made worse by a lookup that knew less: an IMDb score is kept over a fallback, and a real
    // certificate over "Unrated" when this answer had a score but no certificate.
    const keepScore = stored?.imdb_score != null && (stored.score_src ?? 'imdb') === 'imdb' && scoreSrc !== 'imdb'
    const finalRating = rating ?? (stored?.rating && stored.rating !== 'Unrated' ? stored.rating : 'Unrated')
    const finalSource = rating ? source : (stored?.rating && stored.rating !== 'Unrated' ? stored.source : 'imdb')
    db.prepare(`INSERT OR REPLACE INTO series_meta (series_id, rating, source, fetched_at, imdb_score, imdb_id, score_src) VALUES (?,?,?,?,?,?,?)`)
      .run(seriesId, finalRating, finalSource, at, keepScore ? stored.imdb_score : score, imdb, keepScore ? 'imdb' : scoreSrc)
  }
  return { rating, score, source, asked, error, paused }
}

/** The shows with no score, never tried first and then the ones tried longest ago: the sweep's cursor, kept in the table.
    The retry windows in the SQL below are the same schedule retryAfterSec documents: a day, then two, four, eight, sixteen. */
export const retryAfterSec = (tries: number) => 86_400 * Math.min(16, 2 ** Math.max(0, tries - 1))
export function nextRatingCandidates(limit: number, at = now()) {
  // The listed shows first, then the rest: the OMDb day went on every series BTN returned, most never listed, so the
  // first crawl of a library used more than the thousand and the listed shows waited days for their stars.
  const listed = listable()
  const rows = candidateRows(at)
  return [...rows.filter((r) => listed.has(r.id)), ...rows.filter((r) => !listed.has(r.id))].slice(0, limit)
}
function candidateRows(at: number) {
  return db.prepare(`SELECT r.series_id AS id, MAX(r.series) AS series, COALESCE(t.tries, 0) AS tries, t.last_try AS last_try
    FROM releases r
    LEFT JOIN series_meta m ON m.series_id = r.series_id
    LEFT JOIN rating_tries t ON t.series_id = r.series_id
    WHERE r.series_id IS NOT NULL AND (m.imdb_score IS NULL OR m.rating = 'Unrated' OR (m.score_src IS NOT NULL AND m.score_src <> 'imdb' AND ${config.omdb.apiKey ? 1 : 0} = 1))
      AND (t.last_try IS NULL OR t.last_try + 86_400 * CASE WHEN t.tries <= 1 THEN 1 WHEN t.tries = 2 THEN 2 WHEN t.tries = 3 THEN 4 WHEN t.tries = 4 THEN 8 ELSE 16 END <= ?)
    GROUP BY r.series_id
    ORDER BY COALESCE(t.last_try, 0) ASC, r.series_id ASC`).all(at) as { id: number; series: string | null; tries: number; last_try: number | null }[]
}

/** How many shows still have no IMDb score at all. */
export const missingScores = () => (db.prepare(`SELECT COUNT(DISTINCT series_id) AS n FROM releases
  WHERE series_id IS NOT NULL AND series_id NOT IN (SELECT series_id FROM series_meta WHERE imdb_score IS NOT NULL)`).get() as any).n as number

export interface SweepReport { tried: number; filled: number; unrated: number; left: number; calls: number; cap: number; paused: boolean }

/**
 * One pass of the backlog: the shows with no score, oldest attempt first, two at a time, and never past OMDb's daily cap.
 * Resumable by construction -- what it learned is the `rating_tries` row that puts a show at the back of the queue -- and
 * it does nothing at all while somebody is watching, because this is background work and the box has four cores.
 */
export async function sweepRatings(opts: { limit?: number; at?: number } = {}): Promise<SweepReport | null> {
  const at = opts.at ?? now()
  if (!config.omdb.apiKey && !config.tmdb.apiKey && !config.art.tvmazeUrl) return null
  if (!backgroundRunAllowed({ low: true })) {
    // Once an hour at most: a line per sweep would be noise while a show is on.
    if (Date.now() - heldLoggedAt > 3600_000) { heldLoggedAt = Date.now(); console.log('[ratings] sweep: held, somebody is watching') }
    return null
  }
  // A fifth of the day is kept back for the shows somebody actually opens: a page's own score matters more than a
  // backlog row, and the page lookups share the same cap. Never more than 200, and nothing at all on a small cap.
  const reserve = Math.min(200, Math.floor(config.ratings.omdbDailyCap * 0.2))
  const budget = Math.max(0, omdbBudgetLeft(at) - reserve)
  const want = Math.max(0, Math.min(opts.limit ?? config.ratings.sweepBatch, budget))
  // The home screen's own shows first (prioritizeRatings), then the backlog, oldest attempt first.
  const first = want ? needsLookup(onScreen).filter((id) => !pending.has(id) && !retryWaiting(id, at)).slice(0, want).map((id) => ({ id })) : []
  const taken = new Set(first.map((x) => x.id))
  const batch = want ? [...first, ...nextRatingCandidates(want, at).filter((x) => !taken.has(x.id))].slice(0, want) : []
  let tried = 0, filled = 0, unrated = 0, paused = !!config.omdb.apiKey && budget <= 0
  for (let i = 0; i < batch.length; i += 2) {
    await Promise.all(batch.slice(i, i + 2).map(async ({ id }: { id: number }) => {
      const r = await lookUp(id, at)
      tried++
      if (r.score != null) filled++
      else if (r.rating) unrated++
      if (r.paused) { paused = true; return } // OMDb is out for the day: the rest keep their place
      // A refusal from OMDb is not this show's fault, so no try is recorded for it and it comes back first tomorrow.
      if (r.asked || r.error) db.prepare(`INSERT INTO rating_tries (series_id, tries, last_try, last_error) VALUES (?,1,?,?)
        ON CONFLICT(series_id) DO UPDATE SET tries = tries + 1, last_try = excluded.last_try, last_error = excluded.last_error`).run(id, at, r.error)
      if (r.error) console.warn(`[ratings] series ${id}: ${r.error}`)
    }))
    if (paused) break
  }
  const left = missingScores()
  db.prepare('DELETE FROM rating_calls WHERE day < ?').run(utcDay(at - 7 * 86_400))
  // One line per sweep, so the backlog can be watched in flix.log: `docker logs flix` / the log file beside the app.
  console.log(`[ratings] sweep: ${tried} asked, ${filled} scored, ${unrated} rated only, ${left} still missing, OMDb ${omdbCallsToday(at)}/${config.ratings.omdbDailyCap} today${paused ? ' (paused)' : ''}`)
  return { tried, filled, unrated, left, calls: omdbCallsToday(at), cap: config.ratings.omdbDailyCap, paused }
}

/** The sweep on its own clock: a first pass a minute and a half in (not while the box is still starting up), then every
    RATINGS_SWEEP_SEC. Nothing it does is urgent, and it never runs while the picture has the box. */
export function startRatingSweeper() {
  const run = () => sweepRatings().catch((e: any) => console.warn(`[ratings] sweep failed: ${e.message}`))
  setTimeout(run, 90_000).unref()
  setInterval(run, Math.max(60, config.ratings.sweepIntervalSec) * 1000).unref()
  return run
}

/** A show asked about recently enough that asking again now would only spend the budget on the same answer. */
function retryWaiting(seriesId: number, at = now()) {
  const tried = db.prepare('SELECT tries, last_try FROM rating_tries WHERE series_id = ?').get(seriesId) as any
  return !!tried && tried.last_try + retryAfterSec(tried.tries) > at
}

/**
 * Fire-and-forget: fetch a rating for a show if we have none, or only an old one. A row with no score is not an answer --
 * the score is what the sweep exists to fill -- so it is asked again a day later rather than a week (an 'Unrated' written
 * while OMDb was rate limited used to look fresh for a week and was never asked again).
 */
export function queueRating(seriesId: number, force = false, front = false) {
  if (!config.omdb.apiKey && !config.tmdb.apiKey && !config.art.tvmazeUrl) return
  if (pending.has(seriesId)) {
    // Already waiting its turn: a show the home screen is showing moves to the front.
    if (front) { const i = queue.indexOf(seriesId); if (i > 0) { queue.splice(i, 1); queue.unshift(seriesId) } }
    return
  }
  const have = db.prepare('SELECT fetched_at, imdb_score FROM series_meta WHERE series_id = ?').get(seriesId) as any
  const keep = have && have.imdb_score != null ? 7 * 86_400 : 86_400
  if (!force && have && have.fetched_at > now() - keep) return
  if (!force && (failedAt.get(seriesId) ?? 0) > Date.now() - 6 * 3600_000) return
  // A show nobody knows anything about is asked again on the sweep's schedule (a day, two, four ... sixteen), not every time a page that
  // lists it is drawn: that spent OMDb's daily thousand on hopeless titles, so the shows that could have had stars did not.
  const tried = db.prepare('SELECT tries, last_try FROM rating_tries WHERE series_id = ?').get(seriesId) as any
  if (!force && tried && tried.last_try + retryAfterSec(tried.tries) > now()) return
  pending.add(seriesId)
  if (front) queue.unshift(seriesId); else queue.push(seriesId)
  pump()
}
function pump() {
  while (active < 2 && queue.length) {
    const id = queue.shift()!
    active++
    ;(async () => {
      try {
        const r = await lookUp(id, now())
        if (r.paused) waiting.add(id)
        if (r.asked && !r.paused) db.prepare(`INSERT INTO rating_tries (series_id, tries, last_try, last_error) VALUES (?,1,?,?)
          ON CONFLICT(series_id) DO UPDATE SET tries = tries + 1, last_try = excluded.last_try, last_error = excluded.last_error`).run(id, now(), r.error)
        if (r.error && !r.paused) console.warn(`[ratings] series ${id}: ${r.error}`)
      } catch (e: any) { failedAt.set(id, Date.now()); console.warn(`[ratings] series ${id}: ${e.message}`) }
      finally { active--; pending.delete(id); pump() }
    })()
  }
}

/**
 * Look up every show that has no IMDb score yet, whatever was fetched before. Called when an OMDb key is saved -- the
 * backlog of shows nobody has opened a page for is the sweep's job, and this drops the retry windows so it starts now
 * rather than in a day.
 */
export function refreshRatings() {
  failedAt.clear(); omdbPausedUntil = 0
  db.exec('DELETE FROM rating_tries') // a new (or fixed) key: ask about everything missing again, never-tried first
  const n = missingScores()
  void sweepRatings()
  return n
}

/** What the admin sees: how many shows have stars and an age rating, and what is feeding them. */
export function ratingsStatus() {
  const shows = (db.prepare('SELECT COUNT(DISTINCT series_id) AS n FROM releases WHERE series_id IS NOT NULL').get() as any).n as number
  const by = Object.fromEntries((db.prepare(`SELECT COALESCE(score_src, 'imdb') AS src, COUNT(*) AS n FROM series_meta WHERE imdb_score IS NOT NULL AND series_id IN (SELECT series_id FROM releases) GROUP BY src`).all() as any[]).map((r) => [r.src, r.n as number]))
  const rated = (db.prepare(`SELECT COUNT(*) AS n FROM series_meta WHERE rating <> 'Unrated' AND series_id IN (SELECT series_id FROM releases)`).get() as any).n as number
  const scored = Object.values(by).reduce((a: number, b) => a + (b as number), 0)
  return {
    shows, scored, rated, scoredBy: by, missingScores: shows - scored, missingAges: shows - rated,
    omdb: { configured: !!config.omdb.apiKey, today: omdbCallsToday(), cap: config.ratings.omdbDailyCap, resumesAt: omdbResumesAt() || null },
    tmdb: !!config.tmdb.apiKey, tvmaze: !!config.art.tvmazeUrl,
  }
}
