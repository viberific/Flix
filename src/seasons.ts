import { db } from './db.ts'
import { convertCost } from './pick.ts'
import { copyOnly } from './settings.ts'

/**
 * Which seasons of a show may be listed.
 *
 * - Season 1 has to be complete, or the show is not listed at all.
 * - After that only the next sequential season can follow: the first season that is missing or incomplete ends the list,
 *   so a show with seasons 1 and 3 shows season 1 only.
 * - A season is complete when it has a season pack (a pack is the whole season by definition), or when single episodes
 *   run from E01 to its last episode with nothing missing. Singles count when they reach the season's known length
 *   (`expected`, from TMDB/TVmaze): "just E01" is not a whole season. When the length is not known they count when they
 *   run unbroken from E01.
 * - Single episodes are preferred over a pack: a whole season of living, playable singles is played from them even when a
 *   pack is alive too, because one episode is fetched at a time instead of a season's worth of disk. The pack carries the
 *   season only when the singles do not cover it -- or when we already hold the pack, so nothing is downloaded twice.
 * - Dead releases (BTN no longer serves them, or nobody seeds them) carry no season unless they are already on the box: a
 *   dead pack lists nothing, and a season of singles needs at least one living one. A show with a dead season 1 is gone.
 * - In copy-only mode a release whose picture would have to be converted (H.265, 10-bit, 4K: most anime) carries no
 *   season, because pickRelease never chooses it and the season would open on nothing.
 * - The newest season may be partial: one still airing (or still being uploaded) that has only single episodes, unbroken
 *   from E01, is listed with the episodes there are, and ends the list. Season 1 is never listed partial.
 */
export interface SeasonRow { season: number | null; episode: number | null; episode_end?: number | null; is_pack: number | boolean
  /** Whether somebody is seeding it, or we hold it. Left out = alive. */
  alive?: boolean
  /** A pack: whether we already hold it on disk. Left out = no. */
  held?: boolean
  /** A single: whether it could be played as the season's source (not 4K, and needing no conversion in copy-only mode).
   *  Left out = yes. */
  playable?: boolean
  /** Whether pickRelease could ever choose it: false only for one needing its picture converted in copy-only mode, which
   *  is never downloaded. Such a release carries no season. Left out = yes. */
  usable?: boolean }
export type SeasonSource = 'episodes' | 'pack'

export function visibleSeasons(rows: SeasonRow[], expected?: Map<number, number>): Map<number, SeasonSource> {
  const covered = new Map<number, Set<number>>()
  /** Episodes covered by singles that can actually be fetched and played: what beats a living pack. */
  const good = new Map<number, Set<number>>()
  // Only sources that could ever play count (see SeasonRow.usable). Anime in particular is mostly H.265 or 10-bit: in
  // copy-only mode pickRelease never chooses such a release, so a season carried by one was listed and then opened on
  // nothing, or on a lone pack entry that could not play.
  const livePacks = new Set<number>()
  const heldPacks = new Set<number>()
  /** Seasons with at least one living single: a season whose singles are all dead is a dead season, not a listed one. */
  const anyGood = new Set<number>()
  /** The last episode any single names, playable or not: how long the season is when nobody has told us. */
  const named = new Map<number, number>()
  for (const r of rows) {
    if (r.season === null || r.season < 1) continue // specials and unnumbered releases never count
    if (r.is_pack) {
      if (r.usable === false) continue
      if (r.held) heldPacks.add(r.season)
      else if (r.alive !== false) livePacks.add(r.season)
      continue
    }
    if (r.episode === null) continue // date-named releases carry no episode number, so completeness can't be judged
    named.set(r.season, Math.max(named.get(r.season) ?? 0, r.episode, r.episode_end ?? r.episode))
    if (r.usable === false) continue
    const sets = [covered.get(r.season) ?? covered.set(r.season, new Set()).get(r.season)!]
    if (r.alive !== false) anyGood.add(r.season)
    if (r.alive !== false && r.playable !== false) sets.push(good.get(r.season) ?? good.set(r.season, new Set()).get(r.season)!)
    for (const set of sets) for (let e = r.episode; e <= Math.max(r.episode, r.episode_end ?? r.episode); e++) set.add(e)
  }
  /**
   * Unbroken from E01: 'whole' when it also reaches the season's known length, 'partial' when it falls short of it. With
   * the length unknown, the playable singles still have to reach the last episode any single names, or a dead E02 would
   * leave a living E01 looking like a whole season.
   */
  const run = (n: number, eps?: Set<number>): 'whole' | 'partial' | null => {
    if (!eps?.size) return null
    const last = Math.max(...eps)
    for (let e = 1; e <= last; e++) if (!eps.has(e)) return null
    const want = expected?.get(n) ?? named.get(n)!
    return last < want ? 'partial' : 'whole'
  }
  const out = new Map<number, SeasonSource>()
  for (let n = 1; ; n++) {
    const all = run(n, covered.get(n))
    if (heldPacks.has(n)) out.set(n, 'pack') // already on disk: playing it costs nothing, singles would fetch it again
    else if (run(n, good.get(n)) === 'whole') out.set(n, 'episodes')
    else if (livePacks.has(n)) out.set(n, 'pack')
    // Whole as singles with some of them unseeded right now: listed, as long as one of them can be fetched. A season where
    // nothing can be (every pack and every single dead, nothing on the box) ends the list, and a show whose season 1 is
    // like that is not listed at all: nobody wants a show offered that opens on a page of locked episodes.
    else if (all === 'whole' && anyGood.has(n)) out.set(n, 'episodes')
    else if (n > 1 && run(n, good.get(n)) === 'partial') { out.set(n, 'episodes'); break } // the newest season, still arriving
    else break
  }
  return out
}

// ---- which shows are listable -----------------------------------------------------------------

/** Bumped whenever the network crawler learns something new about how a show is read (see networks.ts); older rows are read again. */
export const NET_VER = 5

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
  if (!seriesIds) { fullAt = version; changedAt.clear(); return }
  for (const id of seriesIds) if (id != null) { changedAt.delete(id); changedAt.set(id, version) } // kept oldest first
  fullAt = Math.max(fullAt, trimChanges(changedAt))
}
/** Past this many shows, a whole rescan is about as quick as redoing them one at a time. */
const PATCH_MAX = 200
/** How many change records are kept. A cache older than the oldest dropped one starts again in full, as it would have. */
const KEEP_CHANGES = 20_000
/**
 * Drop the oldest change records past KEEP_CHANGES, and answer the version of the newest one dropped (0 for none). Every
 * show the crawler ever named stayed in the map for good, and each lookup walked all of them.
 */
function trimChanges(m: Map<number, number>): number {
  let dropped = 0
  for (const [id, at] of m) {
    if (m.size <= KEEP_CHANGES) break
    m.delete(id); dropped = at
  }
  return dropped
}
/**
 * The shows that changed after version `v`, for a cache to redo just those; null when it has to start again in full
 * (a change that named no shows came after `v`, or more than `max` shows changed: by default, too many to be worth
 * patching one at a time).
 */
export function changedSince(v: number, max = PATCH_MAX): Set<number> | null {
  if (fullAt > v) return null
  const out = new Set<number>()
  for (const [id, at] of changedAt) if (at > v && out.add(id).size > max) return null
  return out
}
export const catalogVersion = () => version

let relVersion = 0, relFullAt = 0
const relChangedAt = new Map<number, number>()
/** Bumped when the release rows themselves are written (see storeTorrents, and markDead in streaming.ts), which is the
 *  only thing that changes "the newest upload per show". Kept apart from catalogChanged so a crawl learning a show's
 *  network does not make the crawler re-read every release row on its next tick. Pass the shows written, as there, and
 *  the lists built from these rows redo only those shows (see releasesChangedSince). */
export const releasesChanged = (seriesIds?: Iterable<number | null | undefined>) => {
  relVersion++
  if (!seriesIds) { relFullAt = relVersion; relChangedAt.clear(); return }
  for (const id of seriesIds) if (id != null) { relChangedAt.delete(id); relChangedAt.set(id, relVersion) }
  relFullAt = Math.max(relFullAt, trimChanges(relChangedAt))
}
/** changedSince(), for the release rows: the shows written after `v`, or null to start again in full. */
export function releasesChangedSince(v: number): Set<number> | null {
  if (relFullAt > v) return null
  const out = new Set<number>()
  for (const [id, at] of relChangedAt) if (at > v && out.add(id).size > PATCH_MAX) return null
  return out
}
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
/** A release row as visibleSeasons reads it. Playable follows pickRelease: 4K is never chosen while anything else is
 *  alive, and in copy-only mode a release that would need its picture converted is never chosen at all. */
function seasonRow(r: any): SeasonRow {
  const cost = convertCost(r)
  // A release already on the box always counts (see pickRelease): copy-only and the 4K rule decide what is downloaded, and
  // this one needs no download. A held HEVC pack was "unusable", so its season moved to H.264 singles and every episode of
  // it was fetched again, with the first-download screen, while the whole season sat on the box.
  const held = !!r.held
  return { season: r.season, episode: r.episode, episode_end: r.episode_end, is_pack: r.is_pack, alive: !!r.alive, held,
    playable: held || (copyOnly() ? cost === 0 : cost < 2), usable: held || !copyOnly() || cost === 0 }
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
  // However many shows changed: patchListable decides for itself when a patch would cost as much as the scan. With
  // changedSince's own cap of 200 the patch never ran past it, and a few idle hours of crawling sent Home back to the full
  // scan -- 4.5 s on the box, for an answer the home screen needs on every draw.
  const only = cache ? changedSince(cache.v, Infinity) : null
  const patched = only && cache ? patchListable(cache.map, [...only]) : null
  if (patched) { cache = { v: version, map: patched }; return patched }
  // The full scan.
  const by = new Map<number, SeasonRow[]>()
  // The same rule as isAlive() in pick.ts: a release BTN no longer serves (dead_at) is not alive however many seeders its
  // stale listing still shows, or a dead pack would keep a season on it and lock every episode that whole singles could play.
  for (const r of db.prepare(`SELECT series_id, season, episode, episode_end, is_pack,
        codec, resolution,
        ((dead_at IS NULL AND COALESCE(seeders, 0) > 0) OR EXISTS(SELECT 1 FROM downloads d WHERE d.torrent_id = releases.torrent_id AND d.state = 'active')) AS alive,
        EXISTS(SELECT 1 FROM downloads d WHERE d.torrent_id = releases.torrent_id AND d.state = 'active') AS held FROM releases
      WHERE series_id IN (SELECT series_id FROM series_sync)`).all() as any[]) {
    const l = by.get(r.series_id) ?? by.set(r.series_id, []).get(r.series_id)!
    l.push(seasonRow(r))
  }
  const facts = netFacts()
  let genres: Map<number, string[]> | null = null // read only if a non-English show turns up
  const map = new Map<number, Map<number, SeasonSource>>()
  for (const [id, rows] of by) {
    const f = facts.get(id)
    if (!f) continue
    if (!isEnglish(f.lang) && !isAnime((genres ??= genresBySeries()).get(id) ?? [], f.lang)) continue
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
  // Its cost follows the shows named, the scan's every show read: past half of them the scan is as quick.
  const shows = (db.prepare('SELECT COUNT(*) AS n FROM series_sync').get() as { n: number }).n
  if (list.length > Math.max(PATCH_MAX, shows / 2)) return null
  const marks = list.map(() => '?').join(',')
  const by = new Map<number, SeasonRow[]>()
  for (const r of db.prepare(`SELECT series_id, season, episode, episode_end, is_pack,
        codec, resolution,
        ((dead_at IS NULL AND COALESCE(seeders, 0) > 0) OR EXISTS(SELECT 1 FROM downloads d WHERE d.torrent_id = releases.torrent_id AND d.state = 'active')) AS alive,
        EXISTS(SELECT 1 FROM downloads d WHERE d.torrent_id = releases.torrent_id AND d.state = 'active') AS held FROM releases
      WHERE series_id IN (SELECT series_id FROM series_sync) AND series_id IN (${marks})`).all(...list) as any[]) {
    const l = by.get(r.series_id) ?? by.set(r.series_id, []).get(r.series_id)!
    l.push(seasonRow(r))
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
let unsynced: { at: string; n: number } | null = null
export function unsyncedCount(): number {
  // A look at every release, for a number on the Home screen: kept until a release or a show's reading is written.
  const at = `${version} ${relVersion}`
  if (unsynced?.at !== at) unsynced = { at, n: countUnsynced() }
  return unsynced.n
}
function countUnsynced(): number {
  return (db.prepare('SELECT COUNT(DISTINCT series_id) AS n FROM releases WHERE series_id NOT IN (SELECT series_id FROM series_sync)').get() as any).n
}
