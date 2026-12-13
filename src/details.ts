import { db, now } from './db.ts'
import { config } from './config.ts'
import { tvmazeGet } from './tvmaze.ts'

db.exec(`CREATE TABLE IF NOT EXISTS series_details (
  series_id INTEGER PRIMARY KEY, overview TEXT, cast_json TEXT, trailer TEXT, year INTEGER, fetched_at INTEGER NOT NULL
)`)
// Every trailer worth trying, best first, each checked to be playable when found (a JSON array of YouTube ids). NULL = not looked up this way yet.
try { db.exec('ALTER TABLE series_details ADD COLUMN trailers TEXT') } catch { /* already present */ }
// Which version of the lookup wrote the row; older rows are read again (2 added the cast's photos, 3 checks that a trailer is the show's own, 4 tells it from another show of the same name, 5 from a film of the same name).
try { db.exec('ALTER TABLE series_details ADD COLUMN v INTEGER NOT NULL DEFAULT 0') } catch { /* already present */ }

export interface Details { overview: string | null; cast: { name: string; role: string; photo?: string | null }[]; trailer: string | null; trailers: string[]; year: number | null }

const YT_ID = /^[\w-]{11}$/
/** The 11-character YouTube video id out of a bare id or any youtube URL; null when it isn't one. */
export function youtubeId(v?: string | null): string | null {
  if (!v) return null
  if (YT_ID.test(v)) return v
  return /(?:v=|youtu\.be\/|embed\/)([\w-]{11})/.exec(v)?.[1] ?? null
}

export function getDetails(seriesId: number): Details | null {
  const r = db.prepare('SELECT overview, cast_json, trailer, trailers, year FROM series_details WHERE series_id = ?').get(seriesId) as any
  if (!r) return null
  let cast: Details['cast'] = []
  try { cast = JSON.parse(r.cast_json ?? '[]') } catch { /* keep empty */ }
  let trailers: string[] = []
  // A row from before trailers were listed has only its one trailer.
  try { trailers = (r.trailers === null ? [youtubeId(r.trailer)] : JSON.parse(r.trailers) as unknown[]).filter((x): x is string => typeof x === 'string' && YT_ID.test(x)) } catch { /* keep empty */ }
  return { overview: r.overview, cast, trailer: r.trailer, trailers, year: r.year }
}

async function tmdb(path: string): Promise<any> {
  const { apiKey, apiUrl } = config.tmdb
  const res = await fetch(`${apiUrl}${path}${path.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(apiKey)}`, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`TMDB HTTP ${res.status}`)
  return res.json()
}

/** A show's name as BTN gives it, without the "(US)" or "(2005)" it carries to tell it from another of the same name. */
export function bareName(series: string): string {
  return series.replace(/\s*[([](?:\d{4}|[A-Z]{2,3})[)\]]\s*$/, '').trim()
}

const words = (s: string) => ` ${s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()} `
/** Videos about a show that are not its trailer. */
const NOT_A_TRAILER = / (?:reaction|reacts?|review|explained|ending|recap|breakdown|fan ?made|concept|parody|analysis|theories|theory|easter eggs?|behind the scenes|interview|clip|scene|full episode|music video|lyrics?|movie|film|full movie|in theaters|in theatres|theatrical|cinemas?|box office|imax|dvd|blu ray) /

/** What tells one show from another of the same name: the years it ran, where it was made and who showed it. */
export interface ShowFacts {
  year?: number | null
  ended?: number | null
  /** Two-letter country, e.g. 'US', 'GB'. */
  country?: string | null
  network?: string | null
  /** Another show has exactly this name, so a trailer's title must say which one it is. */
  ambiguous?: boolean
  /** A film goes by exactly this name too ("Survivor"), so a trailer's title must say it is the series. */
  movieNamed?: boolean
}

/** Words that say a video is about a television series rather than a film. */
const SHOW_CUE = / (?:season|series|tv|television|s\d{1,2}|episodes?|premieres?|returns?|streaming|miniseries|limited series|original series) /

/** Networks and services a trailer's title often names; naming one that isn't the show's marks another show's trailer. */
const NETWORKS = ['hbo', 'netflix', 'bbc', 'itv', 'channel 4', 'channel 5', 'sky', 'cbs', 'nbc', 'abc', 'fox', 'fx', 'amc', 'showtime', 'starz', 'hulu', 'apple tv', 'prime video', 'amazon', 'disney', 'peacock', 'paramount', 'the cw', 'syfy', 'usa network', 'tbs', 'tnt', 'britbox', 'acorn', 'stan', 'cbc', 'crave', 'abc iview']
/** The words a title would use for a network: "BBC One" is "bbc", "Apple TV+" is "apple tv", "Channel 4" stays whole. */
function networkMarks(network: string): string[] {
  const n = words(network).trim()
  const known = NETWORKS.filter((k) => ` ${n} `.includes(` ${k} `))
  return [...new Set([n, ...known])].filter((x) => x.length >= 2)
}
/** Country codes as a title writes them, in capitals ("Ghosts (US)", "Ghosts UK"): "us" in "Join Us" is not one. */
const COUNTRY_MARKS: Record<string, string[]> = { US: ['US', 'USA'], GB: ['UK'], AU: ['AU', 'AUS'], NZ: ['NZ'], CA: ['CA', 'CAN'], IE: ['IE'] }
const hasCode = (raw: string, code: string) => new RegExp(`(?:^|[^A-Za-z])${code}(?![A-Za-z])`).test(raw)
const countryOf = (series: string) => { const m = /[([]([A-Z]{2,3})[)\]]\s*$/.exec(series)?.[1]; return m === 'UK' ? 'GB' : m ?? null }

/**
 * Whether a video's YouTube title says it is this show's trailer: the show's whole name as words in it, not running on into
 * another title ("Dark" is not "Dark Matter"), the word trailer, teaser or promo, nothing that marks it as a review or a
 * reaction, and no year from outside the years the show ran.
 * When another show has the same name ("Ghosts" on the BBC and on CBS), the title also has to say which one it is -- the
 * show's network, a year it ran, or its country -- and must not name another network or country.
 */
export function trailerTitleFits(title: string, series: string, facts: ShowFacts | number | null = null): boolean {
  const f: ShowFacts = typeof facts === 'number' ? { year: facts } : facts ?? {}
  const { year, ended } = f
  const t = words(title), name = words(bareName(series)).replace(/^ the /, ' ')
  if (name.trim().length < 2 || !t.includes(name)) return false
  if (!/ (?:trailer|teaser|promo|preview) /.test(t) || NOT_A_TRAILER.test(t)) return false
  // "Industry Baby (Official Video)" or "Severance Pay Explained" also contain the name: the words straight after it must not continue another title.
  const after = t.slice(t.indexOf(name) + name.length).trim().split(' ')[0] ?? ''
  // ...unless the title breaks off right after the name, as in "Ghosts: Join Us" or "Dark | Netflix".
  const brk = new RegExp(`${bareName(series).replace(/^the\s+/i, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:|\\-–—(\\[]`, 'i').test(title)
  if (after && !brk && !/^(?:season|series|s\d+|official|trailer|teaser|promo|preview|final|new|first|main|tv|hbo|netflix|bbc|amc|fx|apple|prime|hulu|disney|peacock|paramount|starz|showtime|max|itv|channel|\d{4}|part|volume|vol|chapter|the|a|an|limited|miniseries|uk|us|\d+)$/.test(after)) return false
  const years = [...t.matchAll(/ ((?:19|20)\d{2}) /g)].map((m) => Number(m[1]))
  const inRun = (y: number) => !!year && y >= year - 1 && y <= (ended ?? new Date().getFullYear()) + 1
  if (year && years.some((y) => !inRun(y))) return false
  // The marks are looked for in what is left once the show's own name is taken out ("Sky Rojo" does not name Sky).
  const rest = t.replace(name, ' '), raw = title.replace(new RegExp(bareName(series).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), ' ')
  const country = f.country ?? countryOf(series)
  if (country && Object.entries(COUNTRY_MARKS).some(([c, ms]) => c !== country && ms.some((m) => hasCode(raw, m)))) return false
  // A film of the same name ("Survivor"): the title has to say it is the series -- a season, TV, or the show's own network --
  // since a bare "Survivor (2015) Official Trailer" is the film.
  const sharedWithFilm = f.movieNamed === true
  if (sharedWithFilm && !SHOW_CUE.test(t) && !(f.network && networkMarks(f.network).some((o) => rest.includes(` ${o} `)))) return false
  if (!f.ambiguous) return true
  const ours = f.network ? networkMarks(f.network) : []
  if (ours.length && NETWORKS.some((k) => rest.includes(` ${k} `) && !ours.some((o) => o.includes(k) || k.includes(o)))) return false
  return ours.some((o) => rest.includes(` ${o} `)) || years.some(inRun) || (!!country && (COUNTRY_MARKS[country] ?? []).some((m) => hasCode(raw, m)))
}

/**
 * The show as TVmaze knows it by its TVDB or IMDb id: when it began and ended, its country and network, and whether another
 * show goes by exactly the same name. Null when TVmaze can't say (it is free and keyless, but may be switched off or down).
 */
async function showFacts(series: string, tvdbId: number | null, imdbId: string | null): Promise<ShowFacts | null> {
  if (!config.art.tvmazeUrl || (!tvdbId && !/^tt\d+$/.test(imdbId ?? ''))) return null
  const show = await tvmazeGet(tvdbId ? `/lookup/shows?thetvdb=${tvdbId}` : `/lookup/shows?imdb=${imdbId}`).catch(() => null) as any
  if (!show?.id) return null
  const yr = (d: unknown) => Number(String(d ?? '').slice(0, 4)) || null
  const ch = show.network ?? show.webChannel
  const same = words(bareName(series))
  const hits = await tvmazeGet(`/search/shows?q=${encodeURIComponent(bareName(series))}`).catch(() => []) as any[]
  const ambiguous = (Array.isArray(hits) ? hits : []).some((h) => h?.show?.id && h.show.id !== show.id && words(bareName(String(h.show.name ?? ''))) === same)
  return { year: yr(show.premiered), ended: yr(show.ended), country: ch?.country?.code ?? null, network: ch?.name ?? null, ambiguous }
}

/** YouTube's top hits for "<name> [network] <year> official trailer", best first; no API key needed. Empty when nothing parses. */
async function searchYoutube(name: string, facts: ShowFacts): Promise<string[]> {
  if (!config.art.youtubeSearch) return []
  // The network only when the name is shared: it is what tells "Ghosts" on the BBC from "Ghosts" on CBS, and otherwise only narrows the search.
  const q = [bareName(name), facts.ambiguous ? facts.network : null, facts.year, facts.movieNamed ? 'tv series' : null, 'official trailer'].filter(Boolean).join(' ')
  const res = await fetch(`${config.art.youtubeSearch}?search_query=${encodeURIComponent(q)}&sp=EgIQAQ%253D%253D`, {
    headers: { 'accept-language': 'en-US,en;q=0.9', cookie: 'CONSENT=YES+1', 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36' },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`YouTube HTTP ${res.status}`)
  return [...new Set([...(await res.text()).matchAll(/"videoRenderer":\{"videoId":"([\w-]{11})"/g)].map((m) => m[1]))].slice(0, 8)
}

/**
 * Whether a video can be played in an embedded player: YouTube's oEmbed answers 401/403/404 for private, removed and
 * embedding-disabled videos. If YouTube can't be reached the video gets the benefit of the doubt (the player tries the next one if it fails).
 */
export async function trailerPlayable(id: string): Promise<boolean> {
  return (await trailerCheck(id)).playable
}

/** Whether a video plays embedded, and its title when YouTube said (null when it could not be asked). */
export async function trailerCheck(id: string): Promise<{ playable: boolean; title: string | null }> {
  if (!config.art.youtubeOembed) return { playable: true, title: null }
  try {
    const res = await fetch(`${config.art.youtubeOembed}?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}`, { signal: AbortSignal.timeout(6_000) })
    if (!res.ok) return { playable: res.status >= 500, title: null }
    const j = await res.json().catch(() => null) as { title?: unknown } | null
    return { playable: true, title: typeof j?.title === 'string' ? j.title : null }
  } catch { return { playable: true, title: null } }
}

const failedAt = new Map<number, number>()
/** Lookups running now, so a second caller waits on the same one rather than being told it is done. */
const pending = new Map<number, Promise<void>>()

/** Fill in summary, cast and a trailer (TMDB by TVDB id when keyed, else a YouTube search) when we have none or only a stale copy. */
export function queueDetails(seriesId: number): Promise<void> {
  const running = pending.get(seriesId)
  if (running) return running
  const have = db.prepare('SELECT fetched_at, trailers, v FROM series_details WHERE series_id = ?').get(seriesId) as any
  // Version 6 looks in more places (the IMDb id, season trailers, videos with no language): a show that came up empty under
  // version 5 is looked at again, one that already has trailers keeps them until its usual refresh.
  if (have && have.fetched_at > now() - 14 * 86400 && have.trailers !== null && (have.v >= 6 || (have.v >= 5 && have.trailers !== '[]'))) return Promise.resolve()
  if ((failedAt.get(seriesId) ?? 0) > Date.now() - 6 * 3600_000) return Promise.resolve()
  const p = (async () => {
    try {
      const t = db.prepare('SELECT series, tvdb_id, imdb_id FROM releases WHERE series_id = ? ORDER BY tvdb_id IS NULL LIMIT 1').get(seriesId) as any
      if (!t) return
      let d: any = null
      // TMDB's show, by its TVDB id, else by its IMDb id (some shows on BTN carry only one of them, or a TVDB id TMDB lacks).
      let id = config.tmdb.apiKey && t.tvdb_id ? (await tmdb(`/find/${t.tvdb_id}?external_source=tvdb_id`).catch(() => null))?.tv_results?.[0]?.id : null
      if (!id && config.tmdb.apiKey && /^tt\d+$/.test(t.imdb_id ?? '')) id = (await tmdb(`/find/${t.imdb_id}?external_source=imdb_id`).catch(() => null))?.tv_results?.[0]?.id ?? null
      // Videos with no language set are asked for too: many shows' only trailers carry none, and were never seen.
      if (id) d = await tmdb(`/tv/${id}?append_to_response=aggregate_credits,videos&include_video_language=en,null`)
      const cast = (d?.aggregate_credits?.cast ?? []).slice(0, 12).map((c: any) => ({ name: String(c.name), role: String(c.roles?.[0]?.character ?? ''), photo: c.profile_path ? `${config.art.tmdbImages}/w185${c.profile_path}` : null }))
      const isClip = (v: any) => v.site === 'YouTube' && YT_ID.test(v.key) && (v.type === 'Trailer' || v.type === 'Teaser')
      let vids = (d?.videos?.results ?? []).filter((v: any) => v.site === 'YouTube' && YT_ID.test(v.key))
      // TMDB files many shows' trailers under a season rather than the show: the first season's (what a new viewer starts
      // on) and then the latest one's are added when the show's own list is thin. Still found by the show's own id, so trusted.
      if (id && vids.filter(isClip).length < 3) {
        const seasons = [...new Set([1, Number(d?.number_of_seasons) || 0].filter((n) => n > 0))]
        for (const n of seasons) {
          const sv = await tmdb(`/tv/${id}/season/${n}/videos?include_video_language=en,null`).catch(() => null)
          vids = [...vids, ...((sv?.results ?? []) as any[]).filter(isClip)]
        }
      }
      // Which show this is, to tell its trailer from another show's of the same name.
      // Whether a film goes by the same name, so a film's trailer is not taken for the series'.
      const sameName = words(bareName(t.series))
      const films = config.tmdb.apiKey ? await tmdb(`/search/movie?query=${encodeURIComponent(bareName(t.series))}`).then((r: any) => (r?.results ?? []) as any[]).catch(() => null) : null
      const movieNamed = films ? films.some((m) => words(String(m?.title ?? '')) === sameName || words(String(m?.original_title ?? '')) === sameName) : undefined
      const tv = await showFacts(t.series, t.tvdb_id, t.imdb_id).catch(() => null)
      const year = Number(String(d?.first_air_date ?? '').slice(0, 4)) || tv?.year || null
      const facts: ShowFacts = { ...tv, year, ended: Number(String(d?.last_air_date ?? '').slice(0, 4)) && d?.in_production === false ? Number(String(d.last_air_date).slice(0, 4)) : tv?.ended ?? null, network: d?.networks?.[0]?.name ?? tv?.network ?? null, country: d?.origin_country?.[0] ?? tv?.country ?? null, movieNamed }
      // Every candidate, best first: TMDB's trailers then teasers (found by the show's own TVDB id, so they are its own), then
      // BTN's link and a YouTube search for its name. Those two were where the wrong trailers came from -- a link pasted onto
      // the wrong show, a search that turned up a film or another show of the same name -- so they are kept only when
      // YouTube's title for the video says it is this show's trailer. The first few that actually play are kept.
      const rank = (v: any) => (v.type === 'Trailer' ? 0 : 2) + (v.official ? 0 : 1)
      const own = db.prepare('SELECT MAX(youtube_trailer) AS u FROM releases WHERE series_id = ?').get(seriesId) as any
      const trusted = new Set<string>([...vids].filter(isClip).sort((a: any, b: any) => rank(a) - rank(b)).map((v: any) => v.key as string))
      const candidates: (string | null)[] = [...trusted, youtubeId(own?.u)]
      if (trusted.size < 3 && t.series) candidates.push(...await searchYoutube(t.series, facts).catch((e) => { console.warn(`[details] trailer search for series ${seriesId}: ${e.message}`); return [] as string[] }))
      const trailers: string[] = []
      for (const id of new Set(candidates)) {
        if (!id || trailers.length >= 4) continue
        const c = await trailerCheck(id)
        if (!c.playable) continue
        // No title means YouTube could not be asked: the video gets the benefit of the doubt, as for playing.
        if (!trusted.has(id) && t.series && c.title && !trailerTitleFits(c.title, t.series, facts)) continue
        trailers.push(id)
      }
      db.prepare('INSERT OR REPLACE INTO series_details (series_id, overview, cast_json, trailer, year, fetched_at, trailers, v) VALUES (?,?,?,?,?,?,?,6)').run(seriesId, d?.overview || null, JSON.stringify(cast), trailers[0] ?? null, year, now(), JSON.stringify(trailers))
    } catch (e: any) { failedAt.set(seriesId, Date.now()); console.warn(`[details] series ${seriesId}: ${e.message}`) }
  })().finally(() => { pending.delete(seriesId) }) // always after the set below: a finally never runs synchronously
  pending.set(seriesId, p)
  return p
}

/** Whether a show's trailer lookup is running right now (so "no trailers" may still change in a moment). */
export const detailsPending = (seriesId: number) => pending.has(seriesId)

/**
 * The shows on a home screen, looked up ahead in the background, one at a time, top of the screen first: holding a poster
 * then finds its trailer already known, instead of waiting on TMDB, YouTube's search and its checks while the light goes
 * round (and, past six seconds, giving up with nothing). A show already looked up costs one row read.
 */
const warmQueue: number[] = []
const warmSeen = new Set<number>()
let warming = false
const warmAfter = new Map<number, (id: number) => void>()
/** `after` (optional) is called with each show once it has been looked up, or at once for one already in hand -- the TV's
    home screen uses it to have the top shows' trailers saved on the box before anyone holds one. */
export function warmDetails(ids: number[], after?: (id: number) => void) {
  for (const id of ids) {
    if (!Number.isInteger(id) || id <= 0) continue
    if (after) {
      if (!warmSeen.has(id) || warmQueue.includes(id)) warmAfter.set(id, after)
      else void (pending.get(id) ?? Promise.resolve()).then(() => after(id)).catch(() => {})
    }
    if (!warmSeen.has(id)) { warmSeen.add(id); warmQueue.push(id) }
  }
  if (warmSeen.size > 5000) warmSeen.clear()
  if (warming) return
  warming = true
  void (async () => {
    try {
      while (warmQueue.length) {
        const id = warmQueue.shift()!
        await queueDetails(id).catch(() => {})
        const then = warmAfter.get(id); warmAfter.delete(id)
        try { then?.(id) } catch { /* a follow-up never stops the queue */ }
      }
    } finally { warming = false }
  })()
}
