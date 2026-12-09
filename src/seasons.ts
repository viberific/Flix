import { db } from './db.ts'

/**
 * Which seasons of a show may be listed.
 *
 * - Season 1 has to be complete, or the show is not listed at all.
 * - After that only the next sequential season can follow: the first season that is missing or incomplete ends the list,
 *   so a show with seasons 1 and 3 shows season 1 only.
 * - A season is complete when it has a season pack (a pack is the whole season by definition), or when single episodes
 *   run from E01 to its last episode with nothing missing. A living pack always wins (a dead one gives way to whole singles): seasons are downloaded whole, and single
 *   episodes are only the fallback for a season that has no pack. Singles count when they reach the season's known length
 *   (`expected`, from TMDB/TVmaze): "just E01" is not a whole season. When the length is not known they count when they
 *   run unbroken from E01.
 */
export interface SeasonRow { season: number | null; episode: number | null; episode_end?: number | null; is_pack: number | boolean
  /** Whether somebody is seeding it, or we hold it. Left out = alive. */
  alive?: boolean }
export type SeasonSource = 'episodes' | 'pack'

export function visibleSeasons(rows: SeasonRow[], expected?: Map<number, number>): Map<number, SeasonSource> {
  const covered = new Map<number, Set<number>>()
  const packs = new Set<number>()
  const livePacks = new Set<number>()
  for (const r of rows) {
    if (r.season === null || r.season < 1) continue // specials and unnumbered releases never count
    if (r.is_pack) { packs.add(r.season); if (r.alive !== false) livePacks.add(r.season); continue }
    if (r.episode === null) continue // date-named releases carry no episode number, so completeness can't be judged
    const set = covered.get(r.season) ?? covered.set(r.season, new Set()).get(r.season)!
    for (let e = r.episode; e <= Math.max(r.episode, r.episode_end ?? r.episode); e++) set.add(e)
  }
  const out = new Map<number, SeasonSource>()
  for (let n = 1; ; n++) {
    const eps = covered.get(n)
    let whole = false
    if (eps?.size) {
      const last = Math.max(...eps)
      whole = true
      for (let e = 1; e <= last; e++) if (!eps.has(e)) { whole = false; break }
      const want = expected?.get(n)
      if (whole && want !== undefined) whole = last >= want
    }
    // A dead pack (nobody seeding, nothing on disk) gives way to whole single episodes; with no such singles it stays listed.
    if (livePacks.has(n)) out.set(n, 'pack')
    else if (whole) out.set(n, 'episodes')
    else if (packs.has(n)) out.set(n, 'pack')
    else break
  }
  return out
}

// ---- which shows are listable -----------------------------------------------------------------

/** Bumped whenever the network crawler learns something new about how a show is read (see networks.ts); older rows are read again. */
export const NET_VER = 4

let version = 0
let cache: { v: number; map: Map<number, Map<number, SeasonSource>> } | null = null
/** The version of the last change that named no shows: everything cached before it has to be worked out again in full. */
let fullAt = 0
/** The version at which each show last changed, for a change that named its shows. */
const changedAt = new Map<number, number>()
/**
 * Call whenever releases, sync state or what we know about a show change, so the next listing recomputes.
 *
 * Pass the shows it touched when that is known. The network crawler reads one show every two seconds, and a change with
 * no shows named makes every cache keyed on the catalog version rescan every release row (~0.5 s on a fast machine, far
 * more on the box) -- which the next Home or show page then sat through. A named change lets those caches redo only
 * the shows in it (see changedSince).
 */
export const catalogChanged = (seriesIds?: Iterable<number | null | undefined>) => {
  version++
  if (!seriesIds) { fullAt = version; return }
  for (const id of seriesIds) if (id != null) changedAt.set(id, version)
}
/** Past this many shows, a whole rescan is about as quick as redoing them one at a time. */
const PATCH_MAX = 200
/**
 * The shows that changed after version `v`, for a cache to redo just those; null when it has to start again in full
 * (a change that named no shows came after `v`, or too many shows changed to be worth patching).
 */
export function changedSince(v: number): Set<number> | null {
  if (fullAt > v) return null
  const out = new Set<number>()
  for (const [id, at] of changedAt) if (at > v && out.add(id).size > PATCH_MAX) return null
  return out
}
export const catalogVersion = () => version

let relVersion = 0
/** Bumped when the release rows themselves are written (see storeTorrents, and markDead in streaming.ts), which is the
 *  only thing that changes "the newest upload per show". Kept apart from catalogChanged so a crawl learning a show's
 *  network does not make the crawler re-read every release row on its next tick. */
export const releasesChanged = () => { relVersion++ }
/** Released rows' revision, for anything caching an answer built from them (see latestBySeries in networks.ts, and
 *  allShows / peersByShow in server.ts). */
export const releasesVersion = () => relVersion

/** True when a show is in English: TMDB's original language, or TVmaze's. A show whose language nobody could tell is let through. */
export const isEnglish = (lang: string | null | undefined) => !lang || /^(en|english)$/i.test(lang.trim())

/**
 * Anime: a show filed under Anime, or a Japanese animated one. It is let into the library whatever its language (it is
 * usually Japanese with English subtitles or an English dub), and gets its own row on the home screen.
 */
export function isAnime(genres: string[], lang?: string | null): boolean {
  const g = genres.map((x) => String(x).trim().toLowerCase())
  return g.includes('anime') || (/^(ja|japanese)$/i.test((lang ?? '').trim()) && g.includes('animation'))
}
/** A WHERE clause keeping only these ids (one `?` each), or none at all when no ids are given. */
const whereIn = (col: string, ids: number[] | null) => ids ? ` WHERE ${col} IN (${ids.map(() => '?').join(',')})` : ''

const genresBySeries = (ids: number[] | null = null): Map<number, string[]> => {
  const m = new Map<number, string[]>()
  for (const r of db.prepare(`SELECT series_id, MAX(genres) AS genres FROM releases${whereIn('series_id', ids)} GROUP BY series_id`).all(...(ids ?? [])) as any[]) {
    try { m.set(r.series_id, (JSON.parse(r.genres ?? '[]') as unknown[]).map(String)) } catch { /* none */ }
  }
  return m
}

/** What the crawler learned per show: its language and how many episodes each season has. Absent = not read yet. */
function netFacts(ids: number[] | null = null): Map<number, { lang: string | null; counts: Map<number, number> }> {
  const m = new Map<number, { lang: string | null; counts: Map<number, number> }>()
  for (const r of db.prepare(`SELECT series_id, lang, season_counts FROM series_net${whereIn('series_id', ids)}`).all(...(ids ?? [])) as any[]) {
    const counts = new Map<number, number>()
    try { for (const [k, v] of Object.entries(JSON.parse(r.season_counts ?? '{}'))) if (Number(v) > 0) counts.set(Number(k), Number(v)) } catch { /* unknown */ }
    m.set(r.series_id, { lang: r.lang, counts })
  }
  return m
}

/**
 * Every English-language show (or anime, see isAnime) whose catalog we have fully read (a series_sync row), whose season 1 is complete, and that
 * the network crawler has looked at (language and season lengths are needed to judge), with its visible seasons.
 * A show we have only seen a few recent uploads of is not listed yet: its season 1 simply may not have been fetched.
 */
export function listable(): Map<number, Map<number, SeasonSource>> {
  if (cache?.v === version) return cache.map
  const only = cache ? changedSince(cache.v) : null
  // Too many shows changed to redo one at a time (a crawl tick touches hundreds, so changedSince gives up past PATCH_MAX):
  // patch the show-level answers kept beside the full one instead of scanning every release again. The full scan is
  // 4.5 s on the box, and the home screen needs this answer on every draw, so it must not be paid for a busy catalog.
  const ids = only ? [...only] : null
  const patched = only && cache ? patchListable(cache.map, ids!) : null
  if (patched) { cache = { v: version, map: patched }; return patched }
  const by = new Map<number, SeasonRow[]>()
  // The same rule as isAlive() in pick.ts: a release BTN no longer serves (dead_at) is not alive however many seeders its
  // stale listing still shows, or a dead pack would keep a season on it and lock every episode that whole singles could play.
  for (const r of db.prepare(`SELECT series_id, season, episode, episode_end, is_pack,
        ((dead_at IS NULL AND COALESCE(seeders, 0) > 0) OR EXISTS(SELECT 1 FROM downloads d WHERE d.torrent_id = releases.torrent_id AND d.state = 'active')) AS alive FROM releases
      WHERE series_id IN (SELECT series_id FROM series_sync)${ids ? ` AND series_id IN (${ids.map(() => '?').join(',')})` : ''}`).all(...(ids ?? [])) as any[]) {
    const l = by.get(r.series_id) ?? by.set(r.series_id, []).get(r.series_id)!
    l.push({ ...r, alive: !!r.alive })
  }
  const facts = netFacts(ids)
  let genres: Map<number, string[]> | null = null // read only if a non-English show turns up
  // Only some shows changed: start from the last answer, drop those shows from it and work them out again. A new Map, not
  // the old one changed in place, so whoever still holds the last answer keeps a consistent one.
  const map = only ? new Map(cache!.map) : new Map<number, Map<number, SeasonSource>>()
  for (const id of only ?? []) map.delete(id)
  for (const [id, rows] of by) {
    const f = facts.get(id)
    if (!f) continue
    if (!isEnglish(f.lang) && !isAnime((genres ??= genresBySeries(ids)).get(id) ?? [], f.lang)) continue
    const s = visibleSeasons(rows, f.counts)
    if (s.has(1)) map.set(id, s)
  }
  cache = { v: version, map }
  return map
}

/**
 * `last` with `ids` worked out again: what listable() would have answered if only those shows had changed.
 *
 * Only the changed shows are read (one query for their releases, one for their network facts), because a full scan is
 * what this is here to avoid. Returns null when the patch would cost as much as the scan (most of the catalog changed).
 */
function patchListable(last: Map<number, Map<number, SeasonSource>>, ids: number[]): Map<number, Map<number, SeasonSource>> | null {
  const list = [...new Set(ids)]
  if (list.length > Math.max(PATCH_MAX, last.size / 2)) return null
  const marks = list.map(() => '?').join(',')
  const by = new Map<number, SeasonRow[]>()
  for (const r of db.prepare(`SELECT series_id, season, episode, episode_end, is_pack,
        ((dead_at IS NULL AND COALESCE(seeders, 0) > 0) OR EXISTS(SELECT 1 FROM downloads d WHERE d.torrent_id = releases.torrent_id AND d.state = 'active')) AS alive FROM releases
      WHERE series_id IN (SELECT series_id FROM series_sync) AND series_id IN (${marks})`).all(...list) as any[]) {
    const l = by.get(r.series_id) ?? by.set(r.series_id, []).get(r.series_id)!
    l.push({ ...r, alive: !!r.alive })
  }
  const facts = netFacts(list)
  let genres: Map<number, string[]> | null = null // read only if a non-English show turns up
  // A new Map, not the old one changed in place, so whoever still holds the last answer keeps a consistent one.
  const map = new Map(last)
  for (const id of list) map.delete(id)
  for (const [id, rows] of by) {
    const f = facts.get(id)
    if (!f) continue
    if (!isEnglish(f.lang) && !isAnime((genres ??= genresBySeries(list)).get(id) ?? [], f.lang)) continue
    const s = visibleSeasons(rows, f.counts)
    if (s.has(1)) map.set(id, s)
  }
  return map
}
export const seasonsOf = (seriesId: number) => listable().get(seriesId)

/** How many shows still have to be read from BTN before the catalog is complete (for the "still checking" notice). */
export function unsyncedCount(): number {
  return (db.prepare('SELECT COUNT(DISTINCT series_id) AS n FROM releases WHERE series_id NOT IN (SELECT series_id FROM series_sync)').get() as any).n
}
