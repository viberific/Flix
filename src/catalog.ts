import { db, now } from './db.ts'
import { RateLimitError, btnBudgetLeft, getTorrents, type BtnTorrent } from './btn/client.ts'
import { parseGroupName } from './btn/parse.ts'
import { queueRating } from './ratings.ts'
import { catalogChanged, listable, releasesChanged } from './seasons.ts'

/**
 * A release BTN lists again is taken as BTN has it now: a torrent moved to another series, a corrected episode number, a
 * renamed series or a newly added TVDB or IMDb id used to keep their first values for good (and after a rename the next
 * sync by name could match nothing). An id BTN stops sending is kept rather than wiped. And a release BTN lists is
 * alive: `dead_at` is cleared, so one marked dead over a passing problem comes back with the next sync instead of
 * staying out of the library for ever.
 */
const upsert = db.prepare(`INSERT INTO releases (torrent_id, group_id, series_id, series, series_poster, series_banner, tvdb_id, imdb_id,
  group_name, release_name, season, episode, label, is_pack, resolution, codec, container, source, origin, size, seeders, time,
  info_hash, torrent_link, genres, fetched_at, youtube_trailer, episode_end, leechers)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(torrent_id) DO UPDATE SET seeders=excluded.seeders, leechers=excluded.leechers, torrent_link=excluded.torrent_link, series_poster=excluded.series_poster,
    series_banner=excluded.series_banner, youtube_trailer=excluded.youtube_trailer, fetched_at=excluded.fetched_at, episode_end=excluded.episode_end,
    group_id=excluded.group_id, series_id=excluded.series_id, series=excluded.series, tvdb_id=COALESCE(excluded.tvdb_id, tvdb_id),
    imdb_id=COALESCE(excluded.imdb_id, imdb_id), group_name=excluded.group_name, release_name=COALESCE(excluded.release_name, release_name),
    season=excluded.season, episode=excluded.episode, label=excluded.label, is_pack=excluded.is_pack, resolution=excluded.resolution,
    codec=excluded.codec, container=excluded.container, source=excluded.source, origin=excluded.origin, size=excluded.size,
    genres=excluded.genres, dead_at=NULL`)

/** BTN gives either a bare video id or a URL; only ever keep a youtube.com watch link we build ourselves. */
export function youtubeUrl(v?: string | null): string | null {
  if (!v) return null
  const m = /^[\w-]{11}$/.exec(v) ?? /(?:v=|youtu\.be\/|embed\/)([\w-]{11})/.exec(v)
  return m ? `https://www.youtube.com/watch?v=${m[1] ?? m[0]}` : null
}

const int = (v: unknown) => (v === undefined || v === null || v === '' ? null : Number(v))

export function storeTorrents(list: BtnTorrent[]) {
  if (!list.length) return
  const t = now()
  // The shows these rows belong to, and the ones they belonged to before (a torrent BTN has moved to another series), so
  // the listings redo just those shows rather than the whole catalog.
  const touched = new Set(list.map((x) => int(x.SeriesID)))
  const before = db.prepare('SELECT series_id FROM releases WHERE torrent_id = ?')
  for (const x of list) touched.add((before.get(int(x.TorrentID)) as { series_id: number | null } | undefined)?.series_id ?? null)
  db.exec('BEGIN')
  try {
    for (const x of list) {
      if (!x.InfoHash || !x.TorrentID || !x.Series) continue
      const p = parseGroupName(x.GroupName, x.Category)
      upsert.run(int(x.TorrentID), int(x.GroupID), int(x.SeriesID), x.Series, x.SeriesPoster ?? null, x.SeriesBanner ?? null,
        int(x.TvdbID), x.ImdbID ?? null, x.GroupName, x.ReleaseName ?? null, p.season, p.episode, p.label, p.isPack ? 1 : 0,
        x.Resolution ?? null, x.Codec ?? null, x.Container ?? null, x.Source ?? null, x.Origin ?? null,
        int(x.Size), int(x.Seeders), int(x.Time), x.InfoHash.toLowerCase(), x.TorrentLink ?? null,
        JSON.stringify(x.Genres ?? []), t, youtubeUrl(x.YoutubeTrailer), p.episodeEnd, int(x.Leechers))
    }
    db.exec('COMMIT')
    catalogChanged(touched)
    releasesChanged(touched) // the newest-upload-per-show order is built from these rows: it has to be built again
    // Ratings only for shows that are listed: the OMDb day (1,000 lookups) went on every series BTN returned, most of which
    // are never shown, so the listed ones waited days for their stars. The rest are left to the backlog sweep.
    const listed = listable()
    for (const id of new Set(list.map((x) => Number(x.SeriesID)).filter(Boolean))) if (listed.has(id)) queueRating(id)
  } catch (e) { db.exec('ROLLBACK'); throw e }
}

/**
 * BTN's string filters are SQL LIKE and apply no wildcards of their own: `{series: 'Firefly'}`
 * matches nothing, `{series: '%Firefly%'}` matches. Wrap the term, and escape a wildcard the
 * name itself contains (LIKE escapes a literal % or _ with a backslash) so it stays literal.
 */
const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`

// When each term was last searched, and whether BTN's answer held every match (fewer than the 200 asked for).
const searchCache = new Map<string, { at: number; complete: boolean }>()

/**
 * Search BTN by series name (cached 10 min to protect the API budget) and store results. Typing "breaking" would
 * otherwise spend a call on every prefix: once a shorter term came back complete, everything a longer one could
 * match is already stored, so it is not asked again.
 */
export async function searchBtn(q: string) {
  const key = q.toLowerCase(), fresh = Date.now() - 600_000
  for (const [k, c] of searchCache) {
    if (c.at <= fresh) searchCache.delete(k)
    else if (k === key || (c.complete && key.includes(k))) return
  }
  const { torrents, total } = await getTorrents({ series: like(q) }, 200, 0)
  storeTorrents(torrents)
  searchCache.set(key, { at: Date.now(), complete: total <= torrents.length })
}

/** Pages of 1,000 one sync reads at a time. A show with more than that is read over several turns (see syncSeries). */
const SYNC_PAGES = 6
/** Rows each turn after the first steps back over, so a release BTN deleted meanwhile cannot make the next page skip one. */
const OVERLAP = 100
/** How long a show page or a search waits before asking for more of a show that is part read (s). */
const PASS_GAP_ASKED = 3600
/** How long the crawler leaves a part-read show before reading its next pages, so other shows get their turn (s). */
const PASS_GAP_CRAWL = 120
/**
 * Whether BTN honours a search by TVDB id: false once it answered one with other shows' rows, so it is not asked again
 * for a day (then once more, in case BTN has learnt the filter since).
 */
let tvdbFilterWorks: boolean | undefined
let tvdbFilterFailedAt = 0
/** For tests: forget what BTN's answers said about the TVDB filter. */
export function forgetTvdbProbe() { tvdbFilterWorks = undefined; tvdbFilterFailedAt = 0 }

/**
 * Where a read of a show too big for one turn has got to: the search it is reading (`query`, as sent), the row to go on
 * from, and the oldest release the last page held (`last_id`, `last_time`) so a page that moved under it can be noticed.
 * Kept in the database, so a restart goes on where it left off rather than starting the show again.
 */
db.exec(`CREATE TABLE IF NOT EXISTS sync_pass (series_id INTEGER PRIMARY KEY, query TEXT NOT NULL, next_row INTEGER NOT NULL,
  last_id INTEGER, last_time INTEGER, chunk_at INTEGER NOT NULL)`)
type Pass = { query: string; next_row: number; last_id: number | null; last_time: number | null; chunk_at: number }
const passOf = (seriesId: number) => db.prepare('SELECT query, next_row, last_id, last_time, chunk_at FROM sync_pass WHERE series_id = ?').get(seriesId) as Pass | undefined
const savePass = (seriesId: number, p: Pass) =>
  db.prepare('INSERT OR REPLACE INTO sync_pass (series_id, query, next_row, last_id, last_time, chunk_at) VALUES (?,?,?,?,?,?)').run(seriesId, p.query, p.next_row, p.last_id, p.last_time, p.chunk_at)

/** The oldest row of a page (BTN lists newest first; a page's own key order is the torrent id's, not BTN's). */
function oldest(list: BtnTorrent[]): { id: number; time: number } | null {
  let o: { id: number; time: number } | null = null
  for (const t of list) {
    const x = { id: Number(t.TorrentID), time: Number(t.Time) }
    if (!o || x.time < o.time || (x.time === o.time && x.id < o.id)) o = x
  }
  return o
}

/**
 * Pull every release BTN has for one series. A show is only listed once this has run to the end (until then we may have
 * seen a few recent uploads but not its first season), and a read that has not reached the end never marks it as read.
 *
 * By the show's TVDB id first: asking by name matched every series whose name contains it, and for a show called "House"
 * (House Hunters, House of Cards ...) the 6,000 rows one read could afford could all be other shows'. BTN's answer is
 * checked to be that show's before it is trusted (BTN may not know the filter, and then answers with everything); the
 * name is the fallback, using the series' newest name. Every row paid for is kept, other series' too.
 *
 * Either way a show with more rows than one turn reads (SYNC_PAGES) is read over several: where the read got to is kept
 * (sync_pass) and the next turn goes on from there -- the crawler's a couple of minutes later, budget allowing, or a show
 * page's or a search's after an hour -- until BTN's rows run out, and only then is the show marked as read. Each turn
 * steps back OVERLAP rows and checks that the oldest release it last read is still where it was (or that the page is all
 * newer than it): a page that moved up because BTN deleted releases meanwhile is read again a page earlier rather than
 * leaving the rows that moved past it unread.
 *
 * `floor`: stop between pages once the hour's budget is down to this (the crawl's and a search's reserve; 0 for a show
 * page). Answers `complete: false` while the show is still part read.
 */
export function syncSeries(seriesId: number, force = false, opts: { floor?: number } = {}): Promise<{ complete: boolean } | undefined> {
  // One read of a show at a time: a show page, a search's queue and the crawler asking at once would read the same pages twice.
  const on = syncing.get(seriesId)
  if (on) return on
  const p = readSeries(seriesId, force, opts).finally(() => syncing.delete(seriesId))
  syncing.set(seriesId, p)
  return p
}
const syncing = new Map<number, Promise<{ complete: boolean } | undefined>>()

async function readSeries(seriesId: number, force: boolean, { floor = 0 }: { floor?: number }): Promise<{ complete: boolean } | undefined> {
  const row = db.prepare('SELECT series, tvdb_id FROM releases WHERE series_id = ? ORDER BY tvdb_id IS NULL, time DESC LIMIT 1').get(seriesId) as { series: string; tvdb_id: number | null } | undefined
  if (!row) return
  const last = db.prepare('SELECT synced_at FROM series_sync WHERE series_id = ?').get(seriesId) as { synced_at: number } | undefined
  let pass = passOf(seriesId)
  if (!force && !pass && last && last.synced_at > now() - 3600) return { complete: true }
  // A show part read is not asked about again on every visit to its page: the crawler carries the read on.
  if (!force && pass && pass.chunk_at > now() - PASS_GAP_ASKED) return { complete: false }
  const named = (db.prepare('SELECT series FROM releases WHERE series_id = ? ORDER BY time DESC LIMIT 1').get(seriesId) as { series: string }).series
  const byName = JSON.stringify({ series: like(named) })
  // A read by name under a name BTN has since changed would match nothing from here on: start again under the new one.
  if (pass && pass.query !== byName && 'series' in JSON.parse(pass.query)) { db.prepare('DELETE FROM sync_pass WHERE series_id = ?').run(seriesId); pass = undefined }
  const tvdb = row.tvdb_id
  if (tvdbFilterWorks === false && tvdbFilterFailedAt < Date.now() - 86400_000) tvdbFilterWorks = undefined
  let search: Record<string, unknown> = pass ? JSON.parse(pass.query) : tvdb && tvdbFilterWorks !== false ? { tvdb } : { series: like(named) }
  let start = pass ? Math.max(0, pass.next_row - OVERLAP) : 0
  let lastId = pass?.last_id ?? null, lastTime = pass?.last_time ?? null
  // Whether the first page of this turn still has to show that nothing moved past the place the last turn stopped.
  let verify = !!pass && pass.next_row > 0 && lastId != null
  let done = false
  const keep = () => savePass(seriesId, { query: JSON.stringify(search), next_row: start, last_id: lastId, last_time: lastTime, chunk_at: now() })
  try {
    for (let page = 0; page < SYNC_PAGES; page++) {
      if (page > 0 && btnBudgetLeft() <= floor) break
      const { torrents, total } = await getTorrents(search, 1000, start)
      storeTorrents(torrents) // paid for either way, and every row is a real release
      if (start === 0 && 'tvdb' in search && !pass) {
        // The fast path, checked: a filter BTN does not know is ignored and the newest uploads of every show come back.
        const honoured = torrents.length > 0 && torrents.every((t) => Number(t.TvdbID) === tvdb)
        if (!honoured) {
          if (torrents.length) { tvdbFilterWorks = false; tvdbFilterFailedAt = Date.now() }
          search = { series: like(named) }; lastId = lastTime = null
          continue // this page is spent; the next one asks by name from the start
        }
        tvdbFilterWorks = true
      }
      if (verify) {
        const o = oldest(torrents)
        const held = torrents.some((t) => Number(t.TorrentID) === lastId) || (o != null && lastTime != null && o.time >= lastTime)
        if (!held && start > 0) {
          // Rows moved up past where this turn started (BTN deleted some): a page earlier, and check again there.
          start = Math.max(0, start - (1000 - OVERLAP))
          continue
        }
        verify = false
      }
      const o = oldest(torrents)
      if (o) { lastId = o.id; lastTime = o.time }
      start += torrents.length
      if (torrents.length < 1000 || start >= total) { done = true; break }
    }
  } catch (e) {
    if (start > 0 || pass) keep() // what was read stays read; the next turn goes on from here
    throw e
  }
  if (!done) {
    keep()
    console.warn(`[catalog] series ${seriesId} (${named}) is being read in turns: ${start} rows so far; it is listed once all are read`)
    return { complete: false }
  }
  db.prepare('DELETE FROM sync_pass WHERE series_id = ?').run(seriesId)
  db.prepare('INSERT OR REPLACE INTO series_sync VALUES (?,?)').run(seriesId, now())
  catalogChanged([seriesId])
  return { complete: true }
}

/** API calls the background reads leave free for show pages (and BTN searches): neither the crawl nor a search's syncs dip into it. */
export const RESERVE = 30
let crawling = false
/** Shows the crawler leaves alone until the time given (ms): one whose read just failed. */
const crawlWaitUntil = new Map<number, number>()

/**
 * Shows a search turned up that have not been read yet, best match first, with what to do once each is read (its
 * language and season lengths). Read in the background, one at a time, ahead of the crawl's own picks and only while
 * the hour's budget is above the reserve: a search used to wait on up to five syncs of up to six calls each, which on
 * a remote typing a name letter by letter was the whole hour's budget, and the matches past the fifth waited for the crawl.
 */
const wanted = new Map<number, ((id: number) => Promise<unknown>) | undefined>()
const WANTED_MAX = 500
let draining = false

/** Queue shows to be read in the background (see `wanted`); answers at once. */
export function queueSync(ids: number[], after?: (id: number) => Promise<unknown>) {
  for (const id of ids) if (Number.isInteger(id) && id > 0 && !wanted.has(id)) wanted.set(id, after)
  while (wanted.size > WANTED_MAX) wanted.delete(wanted.keys().next().value!)
  void drain()
}
/** How many shows a search queued are still to be read. */
export const queuedSyncs = () => wanted.size

async function drain() {
  if (draining) return
  draining = true
  try { while (wanted.size && (await crawlOnce(true))) { /* one show per turn, until the queue is empty or the budget is at the reserve */ } } finally { draining = false }
}

/**
 * The shows that are refreshed often: the ones listed, in someone's My List, or that someone has played. Everything else
 * BTN has (most of the ~2,400 series, never listed) is refreshed weekly. Re-reading every series every 12 hours needed
 * over 200 calls an hour against the 70 the crawl may use, so it ran at the cap around the clock and searches and show
 * pages were left only the reserve.
 */
function keptShows(): Set<number> {
  const ids = new Set<number>(listable().keys())
  for (const r of db.prepare(`SELECT series_id AS id FROM my_list UNION SELECT DISTINCT r.series_id AS id FROM interests i JOIN releases r ON r.torrent_id = i.torrent_id`).all() as { id: number }[]) ids.add(r.id)
  return ids
}

/**
 * Read one show in the background: one a search queued, else the next turn of a show part read, else the next show not
 * read yet (newest first), else the stalest one due a refresh. Never dips into the reserve. False when there was nothing
 * to do or no budget for it. `queuedOnly`: only a show a search queued (the queue's own drain; the crawl keeps its pace).
 */
export async function crawlOnce(queuedOnly = false): Promise<boolean> {
  if (crawling || btnBudgetLeft() <= RESERVE) return false
  crawling = true
  try {
    const waiting = new Set((db.prepare('SELECT series_id AS id FROM sync_pass WHERE chunk_at > ?').all(now() - PASS_GAP_CRAWL) as { id: number }[]).map((r) => r.id))
    const skip = (id: number) => (crawlWaitUntil.get(id) ?? 0) > Date.now() || waiting.has(id)
    let next: { id: number } | undefined
    let after: ((id: number) => Promise<unknown>) | undefined
    let queued = false
    for (const [id, fn] of wanted) {
      if (skip(id)) continue
      wanted.delete(id)
      next = { id }; after = fn; queued = true
      break
    }
    if (!next && queuedOnly) return false
    next ??= (db.prepare('SELECT series_id AS id FROM sync_pass ORDER BY chunk_at').all() as { id: number }[]).find((r) => !skip(r.id))
    next ??= (db.prepare(`SELECT r.series_id AS id FROM releases r LEFT JOIN series_sync s ON s.series_id = r.series_id
        WHERE s.series_id IS NULL AND r.series_id IS NOT NULL GROUP BY r.series_id ORDER BY MAX(r.time) DESC LIMIT 25`).all() as { id: number }[]).find((r) => !skip(r.id))
    if (!next) {
      const stale = db.prepare(`SELECT series_id AS id, synced_at AS at FROM series_sync WHERE synced_at < ? ORDER BY synced_at`).all(now() - 12 * 3600) as { id: number; at: number }[]
      if (stale.length) {
        const kept = keptShows(), week = now() - 7 * 86400
        next = stale.find((r) => !skip(r.id) && (kept.has(r.id) || r.at < week))
      }
    }
    if (!next) return false
    const id = next.id
    // A queued show read within the hour needs nothing asked (not forced); the crawl's own picks are due by its rules.
    try { await syncSeries(id, !queued, { floor: RESERVE }) } catch (e: any) {
      // Turned away for the budget, a queued show goes back in the queue; any other failure waits half an hour.
      if (e instanceof RateLimitError) { if (queued) wanted.set(id, after) } else crawlWaitUntil.set(id, Date.now() + 30 * 60_000)
      throw e
    }
    if (after) void after(id).catch(() => {})
    return true
  } catch (e: any) {
    if (!(e instanceof RateLimitError)) console.warn(`[crawl] ${e.message}`)
    return false
  } finally { crawling = false }
}

/** Keep reading shows from BTN in the background, one at a time, so the library fills in without anyone opening each show. */
export function startCrawler(everyMs = 20_000) {
  const t = setInterval(() => void crawlOnce(), everyMs)
  t.unref()
  return t
}

/** Newest uploads, so the home page has something to show. */
export async function syncLatest() {
  for (let page = 0; page < 3; page++) {
    const { torrents, total } = await getTorrents({}, 100, page * 100)
    storeTorrents(torrents)
    if ((page + 1) * 100 >= total) break
  }
}
