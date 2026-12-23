import { db, dbStamp, now } from './db.ts'
import { config } from './config.ts'
import { NET_VER, catalogChanged, catalogVersion, releasesVersion } from './seasons.ts'
import { tvmazeGet, tvmazeNotFound } from './tvmaze.ts'

/**
 * What the home screen and the library rules are built from: which streaming service a show belongs to (Disney+, HBO, Crave,
 * Showcase, Apple TV+, Paramount+), when it premiered, how popular it is, whether it is trending, what language it is in and how many
 * episodes each season has. BTN knows none of that, so it comes from TMDB (needs the optional key) and, as a fallback, from
 * TVmaze (no key). Read in the background for every show BTN has been fully read for (the `series_net` table lives in db.ts).
 */
db.exec(`
CREATE TABLE IF NOT EXISTS trending_tv (tmdb_id INTEGER PRIMARY KEY, rank INTEGER NOT NULL, fetched_at INTEGER NOT NULL);
`)

/** The services the home screen is made of, in the order of its rows. A show on none of them is not on the home screen. */
export const STREAMERS = ['HBO', 'Crave', 'Showcase', 'Apple TV+', 'Paramount+'] as const
const PATTERNS: [string, RegExp][] = [['HBO', /\bhbo\b|^max$/i], ['Crave', /\bcrave\b/i], ['Showcase', /\bshowcase\b/i], ['Netflix', /netflix/i],
  // Disney brands its shows across several channels, and TMDB files most Disney+ series under "Disney Channel"; Hulu and
  // National Geographic are Disney's too. Matching the family, not just the words "Disney+", is what puts them on the row.
  ['Disney+', /disney|hulu|national\s*geographic|natgeo/i], ['Apple TV+', /apple\s*tv/i], ['Paramount+', /paramount\s*(\+|plus)/i],
  // Prime Video: TMDB files it as "Amazon" on some shows and "Amazon Prime Video" on others. "Amazon Freevee" is a
  // different, free service, and "Amazon Studios" is a production company, so the word Amazon alone is not enough.
  ['Prime Video', /prime\s*video|^amazon(\s+prime(\s+video)?)?$/i]]

/**
 * Services Flix recognises and keeps in the library, but never lists: the person watches these in the
 * service's own app, and Flix is there to supplement them. Netflix, Disney+ and Prime Video are those. Their shows still
 * open, play, and stay in My List and Continue watching; they get no row, no billboard and no place in Discover or search.
 * A show counts as theirs when it streams on one of them in the watch region (config.tmdb.watchRegion, Canada by default)
 * as well as when it is their own original: see lookup().
 */
export const HIDDEN_STREAMERS: readonly string[] = ['Netflix', 'Disney+', 'Prime Video']
/** True for a show on a service the home screen leaves out (see HIDDEN_STREAMERS). */
export function isHiddenService(streamer?: string | null): boolean {
  return !!streamer && HIDDEN_STREAMERS.includes(streamer)
}
/**
 * Whether a show may be LISTED on the browse surfaces: the home rows, Discover and search. This is the only rule those
 * three use, and it is deliberately not the rule for what the person put somewhere themselves: a show on a hidden
 * service that is in My List, or that they are part-way through, stays where they can see it. Their own choice outranks
 * a recommendation rule; a show vanishing out of their own row would read as a bug.
 */
export function isBrowsableService(streamer?: string | null): boolean {
  return !isHiddenService(streamer)
}

/** The subscription services TMDB (from JustWatch) says carry a show in one country: provider names, as TMDB spells them. */
export function streamsOn(providers: any, region: string): string[] {
  const r = providers?.results?.[region]
  return Array.isArray(r?.flatrate) ? r.flatrate.map((p: any) => String(p?.provider_name ?? '')).filter(Boolean) : []
}

/** A network name as TMDB or TVmaze spells it, mapped onto one of our rows ('Disney Plus' and 'Disney+' are the same row). */
export function normalizeStreamer(name?: string | null): string | null {
  if (!name) return null
  return PATTERNS.find(([, rx]) => rx.test(name))?.[0] ?? null
}

/**
 * A show sits under one genre row only: the most specific of its genres. "Documentary" beats "Drama", "Animation" beats "Comedy",
 * and the broad ones (Drama, Comedy) are what is left when nothing more specific applies.
 */
const SPECIFIC = ['Animation', 'Anime', 'Documentary', 'Reality', 'Game Show', 'Talk Show', 'News', 'Sport', 'Sports', 'Kids', 'Children', 'Horror', 'Science Fiction', 'Sci-Fi', 'Fantasy',
  'Crime', 'Mystery', 'Thriller', 'Western', 'War', 'History', 'Biography', 'Music', 'Musical', 'Action', 'Adventure', 'Romance', 'Family', 'Comedy', 'Drama']
export function primaryGenre(genres: string[]): string | null {
  const lower = new Map(genres.map((g) => [g.trim().toLowerCase(), g.trim()]))
  for (const g of SPECIFIC) if (lower.has(g.toLowerCase())) return lower.get(g.toLowerCase())!
  return genres.find((g) => g.trim()) ?.trim() ?? null
}

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, { headers: { 'user-agent': 'Flix/0.1', accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

interface Net { lang: string | null; counts: Record<number, number>; tmdb_id: number | null; streamer: string | null; network: string | null; first_air: string | null; popularity: number | null; notable: boolean
  /** A source failed rather than answered: what is known is kept, and read again soon instead of in two weeks. */
  partial?: boolean }

/**
 * The show on TVmaze: by its TVDB id, then its IMDb id, then (unless `byName` is false) by its name. Null only when TVmaze
 * answered that it knows none of those; any other failure (a refusal, a timeout) is thrown, so a caller does not take an
 * outage for "TVmaze has no such show". A name match can be a different show of the same name, so a caller that stores
 * what it learns as the show's own (ratings) asks by id only.
 */
export async function tvmazeLookup(t: { series: string; tvdb_id: number | null; imdb_id: string | null }, opts: { byName?: boolean } = {}): Promise<any | null> {
  if (!config.art.tvmazeUrl) return null
  const ask = (q: string) => tvmazeGet(`/${q}`).catch((e) => { if (tvmazeNotFound(e)) return null; throw e })
  if (t.tvdb_id) { const s = await ask(`lookup/shows?thetvdb=${t.tvdb_id}`); if (s) return s }
  if (/^tt\d+$/.test(t.imdb_id ?? '')) { const s = await ask(`lookup/shows?imdb=${t.imdb_id}`); if (s) return s }
  if (opts.byName === false || !t.series) return null
  return ask(`singlesearch/shows?q=${encodeURIComponent(t.series)}`)
}

async function lookup(seriesId: number): Promise<Net> {
  const t = db.prepare('SELECT series, tvdb_id, imdb_id FROM releases WHERE series_id = ? ORDER BY tvdb_id IS NULL LIMIT 1').get(seriesId) as any
  const out: Net = { lang: null, counts: {}, tmdb_id: null, streamer: null, network: null, first_air: null, popularity: null, notable: false }
  if (!t) return out
  const { apiKey, apiUrl } = config.tmdb
  // A TMDB error (a mistyped or expired key, its rate limit, an outage) used to throw out of here before TVmaze was asked,
  // so no language or season lengths were written and no new show could be listed while it lasted. It now falls through.
  if (apiKey && t.tvdb_id) try {
    const key = `api_key=${encodeURIComponent(apiKey)}`
    const id = (await getJson(`${apiUrl}/find/${t.tvdb_id}?external_source=tvdb_id&${key}`)).tv_results?.[0]?.id
    if (id) {
      const d = await getJson(`${apiUrl}/tv/${id}?append_to_response=watch%2Fproviders&${key}`)
      const names: string[] = (d.networks ?? []).map((n: any) => String(n.name))
      out.tmdb_id = id; out.network = names[0] ?? null
      out.streamer = names.map(normalizeStreamer).find(Boolean) ?? null
      // Where it streams HERE, not who first aired it: an ABC or BBC show that Disney+ or Netflix carries in Canada is one
      // to watch there, and was showing up on the home screen as if Flix were the place for it. A subscription service
      // that Flix hides wins over the network's own name. "Netflix basic with Ads" and "Amazon Prime Video with Ads" match too.
      const here = streamsOn(d['watch/providers'], config.tmdb.watchRegion)
      const hidden = here.map(normalizeStreamer).find((s) => isHiddenService(s))
      if (hidden) out.streamer = hidden
      out.first_air = d.first_air_date || null
      out.popularity = typeof d.popularity === 'number' ? d.popularity : null
      out.notable = (out.popularity ?? 0) >= 20
      out.lang = d.original_language ? String(d.original_language).toLowerCase() : null
      for (const x of d.seasons ?? []) if (x.season_number >= 1 && x.episode_count > 0) out.counts[x.season_number] = x.episode_count
      // The season on the air has episodes still to come; "whole" for it means everything that has aired so far.
      const aired = d.last_episode_to_air
      if (aired?.season_number >= 1 && aired.episode_number > 0) out.counts[aired.season_number] = Math.min(out.counts[aired.season_number] ?? Infinity, aired.episode_number)
    }
  } catch (e: any) {
    out.partial = true
    console.warn(`[networks] TMDB for series ${seriesId}: ${e.message}`)
  }
  // TVmaze answers without a key, and knows web channels ("Netflix") that TMDB sometimes files under a production company.
  if (!out.streamer || out.popularity === null || !out.lang || !Object.keys(out.counts).length) {
    // A TVmaze that failed (a 429, a timeout) is not "no language, no season lengths": that was stored for two weeks, and
    // an unknown language counts as English and unknown lengths let a lone E01 pass as a season.
    let show: any = null
    try { show = await tvmazeLookup(t) } catch (e: any) { out.partial = true; console.warn(`[networks] TVmaze for series ${seriesId}: ${e.message}`) }
    if (show) {
      out.lang ??= show.language ? String(show.language).toLowerCase() : null
      if (!Object.keys(out.counts).length && show.id) {
        try {
          const seasons = await tvmazeGet(`/shows/${show.id}/seasons`)
          for (const x of Array.isArray(seasons) ? seasons : []) if (x.number >= 1 && x.episodeOrder > 0) out.counts[x.number] = x.episodeOrder
          // As on TMDB: the season on the air is whole when everything that has aired so far is there. episodeOrder is the
          // planned length, and a new show part-way through its first season was hidden until the finale.
          const prev = /\/episodes\/(\d+)/.exec(String(show._links?.previousepisode?.href ?? ''))?.[1]
          if (prev && show.status !== 'Ended') {
            const e = await tvmazeGet(`/episodes/${prev}`)
            if (e?.season >= 1 && e.number > 0) out.counts[e.season] = Math.min(out.counts[e.season] ?? Infinity, e.number)
          }
        } catch (e: any) { if (!tvmazeNotFound(e)) { out.partial = true; console.warn(`[networks] TVmaze seasons for series ${seriesId}: ${e.message}`) } }
      }
      const net = show.webChannel?.name ?? show.network?.name ?? null
      out.network ??= net
      out.streamer ??= normalizeStreamer(show.webChannel?.name) ?? normalizeStreamer(show.network?.name)
      out.first_air ??= show.premiered || null
      if (out.popularity === null && typeof show.weight === 'number') { out.popularity = show.weight; out.notable = show.weight >= 70 }
    }
  }
  // Nothing worth keeping: a failure left the language or the season lengths unknown. Writing that down would let the show
  // be judged on it for two weeks; throwing leaves the show unread, to be tried again in an hour.
  if (out.partial && (!out.lang || !Object.keys(out.counts).length)) throw new Error('TMDB or TVmaze did not answer; the show is read again later')
  return out
}

const failedAt = new Map<number, number>()
let busy = false

/**
 * The newest upload per show, which is only the ORDER the unread ones are read in. It is one statement over every release
 * row, so it is kept and remade only when the catalogue actually moves: the crawler ticks every two seconds, and asking
 * for it each time was ~490 MB of page-cache reads a second and a steady 10% of a core on an idle box (fixed 0.3.130).
 */
let latestCache: { v: number; map: Map<number, number> } | null = null
export function latestBySeries(): Map<number, number> {
  const v = releasesVersion()
  if (latestCache?.v === v) return latestCache.map
  const map = new Map((db.prepare('SELECT series_id, MAX(time) AS t FROM releases GROUP BY series_id').all() as any[]).map((r) => [r.series_id as number, r.t as number]))
  latestCache = { v, map }
  return map
}

/** Read one show's service/language/season lengths and keep them. */
async function readNet(seriesId: number) {
  const n = await lookup(seriesId)
  // A reading some source failed during is kept, but dated so it goes stale within the hour and is read again then.
  const at = n.partial ? now() - NET_FRESH + 3600 : now()
  db.prepare(`INSERT OR REPLACE INTO series_net (series_id, tmdb_id, streamer, network, first_air, popularity, notable, fetched_at, lang, season_counts, ver)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(seriesId, n.tmdb_id, n.streamer, n.network, n.first_air, n.popularity, n.notable ? 1 : 0, at, n.lang, JSON.stringify(n.counts), NET_VER)
  catalogChanged([seriesId]) // the show's language and season lengths decide whether, and how much of it, is listed
}

/** For a show someone just searched for or opened: read it now unless we already have, rather than wait for the background crawl. Never throws. */
export async function ensureNet(seriesId: number): Promise<void> {
  if (db.prepare('SELECT 1 FROM series_net WHERE series_id = ?').get(seriesId)) return
  await readNet(seriesId).catch((e) => console.warn(`[networks] series ${seriesId}: ${e.message}`))
}

/** How long a show's reading is kept before it is read again (seconds). */
const NET_FRESH = 14 * 86400

let nothingAt: { stamp: number; at: number } | null = null
/** Read one more show's service/premiere/popularity (newest first; a show not yet read, else the stalest). True when it did something. */
export async function crawlNetworksOnce(): Promise<boolean> {
  if (busy) return false
  // Nothing to read, and the catalog unchanged since: the same answer, until a minute has passed (a show going stale, or a
  // failed one's wait running out). This is asked every two seconds, and sorting through every show that often was for
  // nothing. Keyed on the catalog's version, which moves when a show is read from BTN, not on every database write: a
  // playing episode writes its progress every few seconds, which made the crawler sort every series 30 times a minute.
  if (nothingAt?.stamp === catalogVersion() && Date.now() - nothingAt.at < 60_000) return false
  busy = true
  try {
    const skip = (id: number) => (failedAt.get(id) ?? 0) > Date.now() - 3600_000
    const ids = (db.prepare('SELECT series_id FROM series_sync').all() as any[]).map((r) => r.series_id as number)
    if (!ids.length) return false
    // A row written by an older version counts as unread, so it is read again for the language and season lengths.
    const have = new Map((db.prepare('SELECT series_id, fetched_at FROM series_net WHERE ver >= ?').all(NET_VER) as any[]).map((r) => [r.series_id as number, r.fetched_at as number]))
    const latest = latestBySeries()
    const byNew = (a: number, b: number) => (latest.get(b) ?? 0) - (latest.get(a) ?? 0)
    const next = ids.filter((id) => !have.has(id) && !skip(id)).sort(byNew)[0]
      ?? ids.filter((id) => (have.get(id) ?? 0) < now() - NET_FRESH && !skip(id)).sort((a, b) => (have.get(a) ?? 0) - (have.get(b) ?? 0))[0]
    if (next === undefined) { nothingAt = { stamp: catalogVersion(), at: Date.now() }; return false }
    try { await readNet(next) } catch (e: any) { failedAt.set(next, Date.now()); console.warn(`[networks] series ${next}: ${e.message}`); return false }
    return true
  } finally { busy = false }
}

/** TMDB's trending shows this week (top ~60), refreshed twice a day. Needs the TMDB key; without it there is simply no "Trending" row. */
let trendingBusy = false
let trendingFailedAt = 0
/** How long a failed refresh waits before the next try. The crawler ticks every two seconds, and without this a TMDB that
 *  was down (or a key it refused) was asked three times every two seconds for as long as it lasted. */
const TRENDING_RETRY_MS = 10 * 60_000
export async function refreshTrending(): Promise<number> {
  const { apiKey, apiUrl } = config.tmdb
  if (!apiKey) return 0
  // One at a time: a slow answer used to be overtaken by the next tick's request, and the one after that.
  if (trendingBusy || Date.now() - trendingFailedAt < TRENDING_RETRY_MS) return 0
  const have = db.prepare('SELECT MAX(fetched_at) AS t FROM trending_tv').get() as any
  if (have?.t && have.t > now() - 12 * 3600) return 0
  trendingBusy = true
  const ids: number[] = []
  try {
    for (let page = 1; page <= 3; page++) {
      const r = await getJson(`${apiUrl}/trending/tv/week?page=${page}&api_key=${encodeURIComponent(apiKey)}`)
      for (const x of r.results ?? []) ids.push(Number(x.id))
    }
  } catch (e) {
    trendingFailedAt = Date.now()
    throw e
  } finally { trendingBusy = false }
  // Nothing came back: keep the row we have rather than wiping it, and ask again later instead of every tick.
  if (!ids.length) { trendingFailedAt = Date.now(); return 0 }
  db.exec('BEGIN')
  try {
    db.exec('DELETE FROM trending_tv')
    const ins = db.prepare('INSERT OR IGNORE INTO trending_tv VALUES (?,?,?)')
    ids.forEach((id, i) => ins.run(id, i + 1, now()))
    db.exec('COMMIT')
  } catch (e) { db.exec('ROLLBACK'); throw e }
  return ids.length
}

export function startNetworkCrawler(everyMs = 2000) {
  const tick = () => { void crawlNetworksOnce(); void refreshTrending().catch((e) => console.warn(`[networks] trending: ${e.message}`)) }
  const t = setInterval(tick, everyMs)
  t.unref()
  return t
}

export interface NetRow { streamer: string | null; first_air: string | null; notable: boolean; popularity: number; trending: number | null; lang?: string | null }
/** Everything the home screen needs about every show we have read: service, premiere, popularity, trending rank. */
let netKept: { at: number; map: Map<number, NetRow> } | null = null
export function netInfo(): Map<number, NetRow> {
  const at = dbStamp()
  if (netKept?.at === at) return netKept.map
  const m = new Map<number, NetRow>()
  for (const r of db.prepare(`SELECT n.series_id, n.streamer, n.first_air, n.notable, n.popularity, n.lang, t.rank FROM series_net n LEFT JOIN trending_tv t ON t.tmdb_id = n.tmdb_id`).all() as any[])
    m.set(r.series_id, { streamer: r.streamer, first_air: r.first_air, notable: !!r.notable, popularity: r.popularity ?? 0, trending: r.rank ?? null, lang: r.lang ?? null })
  netKept = { at, map: m }
  return m
}
