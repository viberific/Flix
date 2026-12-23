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
// Clips to play after the trailers while a first download is waited for: featurettes, behind the scenes, the cast talking
// about the show (a JSON array of YouTube ids, English only, each checked to play). NULL = not looked up yet (version 7).
try { db.exec('ALTER TABLE series_details ADD COLUMN clips TEXT') } catch { /* already present */ }
/** The lookup's version: 7 keeps only English videos and finds clips too. Rows written by an older one are read again. */
const DETAILS_V = 7

export interface Details { overview: string | null; cast: { name: string; role: string; photo?: string | null }[]; trailer: string | null; trailers: string[]; clips: string[]; year: number | null }

const YT_ID = /^[\w-]{11}$/
/** The 11-character YouTube video id out of a bare id or any youtube URL; null when it isn't one. */
export function youtubeId(v?: string | null): string | null {
  if (!v) return null
  if (YT_ID.test(v)) return v
  return /(?:v=|youtu\.be\/|embed\/)([\w-]{11})/.exec(v)?.[1] ?? null
}

export function getDetails(seriesId: number): Details | null {
  const r = db.prepare('SELECT overview, cast_json, trailer, trailers, clips, year FROM series_details WHERE series_id = ?').get(seriesId) as any
  if (!r) return null
  let cast: Details['cast'] = []
  try { cast = JSON.parse(r.cast_json ?? '[]') } catch { /* keep empty */ }
  let trailers: string[] = []
  // A row from before trailers were listed has only its one trailer.
  try { trailers = (r.trailers === null ? [youtubeId(r.trailer)] : JSON.parse(r.trailers) as unknown[]).filter((x): x is string => typeof x === 'string' && YT_ID.test(x)) } catch { /* keep empty */ }
  let clips: string[] = []
  try { clips = (JSON.parse(r.clips ?? '[]') as unknown[]).filter((x): x is string => typeof x === 'string' && YT_ID.test(x) && !trailers.includes(x)) } catch { /* keep empty */ }
  return { overview: r.overview, cast, trailer: r.trailer, trailers, clips, year: r.year }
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

/**
 * Whether a video's title reads as an English one: the only videos Flix plays are in English (Brian: "the only videos that
 * should play for trailers are English"). Written in another script (Japanese, Korean, Cyrillic, Arabic...), or saying it
 * is dubbed, subtitled or in another language -- or an English-subtitled one, which is still in another language, and a
 * Japanese "PV" -- it is not. An English dub is.
 */
const OTHER_SCRIPT = /[\u0370-\u03ff\u0400-\u04ff\u0590-\u05ff\u0600-\u06ff\u0900-\u0dff\u0e00-\u0e7f\u1100-\u11ff\u3040-\u30ff\u3130-\u318f\u3400-\u9fff\uac00-\ud7af\uff66-\uff9f]/
const OTHER_LANGUAGE = / (?:sub(?:s|bed|titled|titles)?|eng ?subs?|english sub(?:s|bed|titled|titles)?|subtitulad[oa]|legendad[oa]|doblad[oa]|dublad[oa]|dublado|vostfr|vost|vf|vo|vose|deutsch|german|francais|french|espanol|spanish|latino|castellano|italiano|italian|portugues|portuguese|brasil|hindi|tamil|telugu|japanese|korean|chinese|mandarin|cantonese|russian|turkish|arabic|polish|dutch|nederlands|svenska|swedish|norsk|danish|dansk|thai|tagalog|indonesian|pv\d*|cm\d*|trailer oficial|trailer officiel|bande annonce|avance|teaser oficial) /
export function looksEnglish(title: string | null | undefined): boolean {
  if (!title) return true // nothing to go on: given the benefit of the doubt, as for playing
  if (OTHER_SCRIPT.test(title)) return false
  const t = words(title).replace(/ english dub(?:bed)? /g, ' ')
  return !OTHER_LANGUAGE.test(t)
}

/** Words that say a video is the cast or the makers talking about the show, or a look behind it: what plays after the trailers. */
const CLIP_WORDS = /\b(?:interviews?|cast|behind[- ]the[- ]scenes|featurettes?|first look|sneak peek|inside|making of|bts|panel|comic[- ]?con|sdcc|talks?|discuss(?:es)?|on set|exclusive|bloopers?|gag reel|clips?)\b/i
/** Videos about a show that the clips leave out all the same: other people's opinions of it, and anything that gives it away. */
const NOT_A_CLIP = / (?:reaction|reacts?|review|explained|ending|recap|breakdown|fan ?made|concept|parody|analysis|theories|theory|easter eggs?|full episode|music video|lyrics?|spoilers?|ranking|ranked|vs|podcast|live stream|livestream) /
/**
 * Whether a video's YouTube title says it is this show's cast or makers talking about it, or a look behind the scenes: the
 * same test of the show's own name as a trailer's (another show or film of the same name is told apart the same way), with
 * one of the clip words in place of "trailer", nothing that is someone else's opinion of it, and in English.
 */
export function clipTitleFits(title: string, series: string, facts: ShowFacts | number | null = null): boolean {
  if (!CLIP_WORDS.test(title) || NOT_A_CLIP.test(words(title)) || !looksEnglish(title)) return false
  // Read as a trailer's title with its clip words standing in for "trailer", so the name, year, network and country rules
  // are the trailer's own: "Severance Cast Interview" becomes "Severance Trailer Trailer".
  return trailerTitleFits(title.replace(new RegExp(CLIP_WORDS.source, 'gi'), 'trailer'), series, facts)
}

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

/** YouTube's top hits for "<name> [network] cast interview", best first: what the cast and makers have said about the show. */
async function searchYoutubeClips(name: string, facts: ShowFacts): Promise<string[]> {
  if (!config.art.youtubeSearch) return []
  const q = [bareName(name), facts.ambiguous ? facts.network : null, facts.movieNamed ? 'tv series' : null, 'cast interview'].filter(Boolean).join(' ')
  const res = await fetch(`${config.art.youtubeSearch}?search_query=${encodeURIComponent(q)}&sp=EgIQAQ%253D%253D`, {
    headers: { 'accept-language': 'en-US,en;q=0.9', cookie: 'CONSENT=YES+1', 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36' },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`YouTube HTTP ${res.status}`)
  return [...new Set([...(await res.text()).matchAll(/"videoRenderer":\{"videoId":"([\w-]{11})"/g)].map((m) => m[1]))].slice(0, 12)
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
  if (have && have.fetched_at > now() - 14 * 86400 && have.trailers !== null && have.v >= DETAILS_V) return Promise.resolve()
  if ((failedAt.get(seriesId) ?? 0) > Date.now() - 6 * 3600_000) return Promise.resolve()
  const p = (async () => {
    try {
      const t = db.prepare('SELECT series, tvdb_id, imdb_id FROM releases WHERE series_id = ? ORDER BY tvdb_id IS NULL LIMIT 1').get(seriesId) as any
      if (!t) return
      let d: any = null
      // TMDB's show, by its TVDB id, else by its IMDb id (some shows on BTN carry only one of them, or a TVDB id TMDB lacks).
      // TMDB answers an id it does not know with an empty list, so an error here is TMDB failing (slow, rate limited, down),
      // not "no such show". Swallowed, it wrote an empty summary and cast and marked them fresh for two weeks. Now the
      // summary and cast already kept stay, and the row is asked about again within hours (see `tmdbFailed` below).
      let tmdbFailed = false
      const find = (q: string) => tmdb(q).catch((e) => { tmdbFailed = true; console.warn(`[details] TMDB for series ${seriesId}: ${e.message}`); return null })
      let id = config.tmdb.apiKey && t.tvdb_id ? (await find(`/find/${t.tvdb_id}?external_source=tvdb_id`))?.tv_results?.[0]?.id : null
      if (!id && config.tmdb.apiKey && /^tt\d+$/.test(t.imdb_id ?? '')) id = (await find(`/find/${t.imdb_id}?external_source=imdb_id`))?.tv_results?.[0]?.id ?? null
      // Videos with no language set are asked for too: many shows' only trailers carry none, and were never seen.
      if (id) d = await tmdb(`/tv/${id}?append_to_response=aggregate_credits,videos&include_video_language=en,null`)
      const cast = (d?.aggregate_credits?.cast ?? []).slice(0, 12).map((c: any) => ({ name: String(c.name), role: String(c.roles?.[0]?.character ?? ''), photo: c.profile_path ? `${config.art.tmdbImages}/w185${c.profile_path}` : null }))
      // English only. TMDB marks most videos with their language; one marked with none is let through when its name reads as
      // English (anime's Japanese trailers often carry no language and a Japanese name).
      const english = (v: any) => (v.iso_639_1 === 'en' || !v.iso_639_1 || v.iso_639_1 === 'xx') && looksEnglish(v.name) && (v.iso_639_1 === 'en' || !/^(?:jp|kr|cn|tw|hk)$/i.test(String(v.iso_3166_1 ?? '')))
      const isClip = (v: any) => v.site === 'YouTube' && YT_ID.test(v.key) && (v.type === 'Trailer' || v.type === 'Teaser') && english(v)
      /** The cast and makers talking about it, or a look behind it: TMDB files those under these types. */
      const isExtra = (v: any) => v.site === 'YouTube' && YT_ID.test(v.key) && ['Featurette', 'Behind the Scenes', 'Clip', 'Bloopers'].includes(v.type) && english(v)
      let vids = (d?.videos?.results ?? []).filter((v: any) => v.site === 'YouTube' && YT_ID.test(v.key) && english(v))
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
        // English, whoever found it: TMDB's language mark is not always right, and a search finds every dub.
        if (!looksEnglish(c.title)) continue
        trailers.push(id)
      }
      // After the trailers, while a first download is waited for: the cast and makers talking about the show, and looks
      // behind it. TMDB's first (its own, by the show's id: Featurette, Behind the Scenes...), Featurettes and interviews
      // ahead of plain scenes; then, when that is thin, a YouTube search for the cast's interviews, each kept only when its
      // title says it is this show's (clipTitleFits) and it is in English. As many as there are, up to eight, so there is
      // something playing for as long as the wait goes on.
      const extraRank = (v: any) => ({ Featurette: 0, 'Behind the Scenes': 1, Clip: 2, Bloopers: 3 } as Record<string, number>)[v.type] ?? 4
      const ownClips = new Set<string>([...vids].filter(isExtra).sort((a: any, b: any) => extraRank(a) - extraRank(b) || Number(!b.official) - Number(!a.official)).map((v: any) => v.key as string))
      const clipCands: string[] = [...ownClips]
      if (ownClips.size < 5 && t.series) clipCands.push(...await searchYoutubeClips(t.series, facts).catch((e) => { console.warn(`[details] clip search for series ${seriesId}: ${e.message}`); return [] as string[] }))
      const clips: string[] = []
      for (const id of new Set(clipCands)) {
        if (clips.length >= 8) break
        if (trailers.includes(id)) continue
        const c = await trailerCheck(id)
        if (!c.playable || !looksEnglish(c.title)) continue
        if (!ownClips.has(id) && (!c.title || !clipTitleFits(c.title, t.series, facts))) continue // a stranger's video needs its title to say so
        clips.push(id)
      }
      // TMDB failed: what was kept stays, and the row goes stale in six hours rather than two weeks.
      const kept = tmdbFailed ? db.prepare('SELECT overview, cast_json FROM series_details WHERE series_id = ?').get(seriesId) as { overview: string | null; cast_json: string | null } | undefined : undefined
      const overview = d?.overview || kept?.overview || null
      const castJson = cast.length || !kept?.cast_json ? JSON.stringify(cast) : kept.cast_json
      db.prepare('INSERT OR REPLACE INTO series_details (series_id, overview, cast_json, trailer, year, fetched_at, trailers, clips, v) VALUES (?,?,?,?,?,?,?,?,?)').run(seriesId, overview, castJson, trailers[0] ?? null, year, tmdbFailed ? now() - 14 * 86400 + 6 * 3600 : now(), JSON.stringify(trailers), JSON.stringify(clips), DETAILS_V)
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
