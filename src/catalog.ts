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

/**
 * Read a few shows a search turned up, so their seasons can be judged: one at a time, in the background, and only while
 * the hour's budget is above the crawl's reserve. Waits at most `waitMs` for them, so the search can answer with what is
 * read by then; the rest carries on behind it. A search used to wait on up to five syncs of up to six calls each, every
 * time, which on a remote typing a name letter by letter was the whole hour's budget.
 */
export function syncSome(ids: number[], sync: (id: number) => Promise<unknown>, waitMs = 4000): Promise<void> {
  const all = (async () => {
    for (const id of ids) {
      if (btnBudgetLeft() <= RESERVE) break
      await sync(id).catch(() => {})
    }
  })()
  let timer: NodeJS.Timeout | undefined
  return Promise.race([all, new Promise<void>((r) => { timer = setTimeout(r, waitMs); timer.unref?.() })]).finally(() => clearTimeout(timer))
}

/** Pages of 1,000 one sync may read: a cap, so a name matching half of BTN cannot spend the hour on one show. */
const SYNC_PAGES = 6
/** Shows whose last read stopped at the page cap (ms): see syncSeries. */
const partialAt = new Map<number, number>()
/** Whether BTN honours a search by TVDB id: false once it answered one with other shows' rows, so it is not asked again. */
let tvdbFilterWorks: boolean | undefined

/**
 * Pull every release BTN has for one series, at most once per hour. A show is only listed once this has run
 * (until then we may have seen a few recent uploads but not its first season).
 *
 * By the show's TVDB id when it has one: asking by name matched every series whose name contains it, and for a show
 * called "House" (House Hunters, House of Cards ...) the 6,000 rows read could all be other shows', so its own season 1
 * was never stored though it was marked as read. BTN's answer is checked to be that show's before it is trusted; the
 * name is the fallback, using the series' newest name (a show BTN renamed matched nothing under the old one). Every row
 * paid for is kept, other series' too. When the name read stopped at the page cap with rows left over, the show is not
 * marked read (it would only ever be listed short) and `complete` comes back false.
 */
export async function syncSeries(seriesId: number, force = false): Promise<{ complete: boolean } | undefined> {
  const row = db.prepare('SELECT series, tvdb_id FROM releases WHERE series_id = ? ORDER BY tvdb_id IS NULL, time DESC LIMIT 1').get(seriesId) as { series: string; tvdb_id: number | null } | undefined
  if (!row) return
  const last = db.prepare('SELECT synced_at FROM series_sync WHERE series_id = ?').get(seriesId) as { synced_at: number } | undefined
  if (!force && last && last.synced_at > now() - 3600) return { complete: true }
  // A show too big to read whole is not asked about again on every visit to its page: the crawler retries it.
  if (!force && (partialAt.get(seriesId) ?? 0) > Date.now() - 12 * 3600_000) return { complete: false }
  const named = (db.prepare('SELECT series FROM releases WHERE series_id = ? ORDER BY time DESC LIMIT 1').get(seriesId) as { series: string }).series
  const tvdb = row.tvdb_id
  const byTvdb = tvdb && tvdbFilterWorks !== false ? await readPages({ tvdb }, (t) => Number(t.TvdbID) === tvdb) : null
  const { complete } = byTvdb ?? (await readPages({ series: like(named) }, () => true))!
  if (!complete) {
    partialAt.set(seriesId, Date.now())
    console.warn(`[catalog] series ${seriesId} (${named}) has more releases than one sync reads; it is not marked as read`)
    return { complete }
  }
  partialAt.delete(seriesId)
  db.prepare('INSERT OR REPLACE INTO series_sync VALUES (?,?)').run(seriesId, now())
  catalogChanged([seriesId])
  return { complete }
}

/**
 * Read every page BTN has for `search`, storing every row. `fits` is what each row has to be for BTN to have honoured the
 * filter: a filter BTN does not know is ignored and the newest uploads of every show come back instead, so a first page
 * holding anything else answers null for the caller to ask another way (BTN is then not asked by TVDB id again).
 */
async function readPages(search: Record<string, unknown>, fits: (t: BtnTorrent) => boolean): Promise<{ complete: boolean } | null> {
  for (let page = 0; page < SYNC_PAGES; page++) {
    const { torrents, total } = await getTorrents(search, 1000, page * 1000)
    storeTorrents(torrents) // paid for either way, and every row is a real release
    if (page === 0 && torrents.some((t) => !fits(t))) { tvdbFilterWorks = search.tvdb !== undefined ? false : tvdbFilterWorks; return null }
    if (page === 0 && !torrents.length && search.tvdb !== undefined) return null // nothing under that id: ask by name
    if ((page + 1) * 1000 >= total || torrents.length < 1000) return { complete: true }
  }
  return { complete: false }
}

/** API calls the background crawl leaves free for searches and show pages. */
const RESERVE = 30
let crawling = false
/** Shows the crawler leaves alone until the time given (ms): one that just failed, or one too big to read whole. */
const crawlWaitUntil = new Map<number, number>()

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

/** Read the next show we have not fully fetched yet (newest first), or refresh the stalest one. Never dips into the reserve. */
export async function crawlOnce(): Promise<boolean> {
  if (crawling || btnBudgetLeft() <= RESERVE) return false
  crawling = true
  try {
    const skip = (id: number) => (crawlWaitUntil.get(id) ?? 0) > Date.now()
    let next = (db.prepare(`SELECT r.series_id AS id FROM releases r LEFT JOIN series_sync s ON s.series_id = r.series_id
        WHERE s.series_id IS NULL GROUP BY r.series_id ORDER BY MAX(r.time) DESC LIMIT 25`).all() as { id: number }[]).find((r) => !skip(r.id))
    if (!next) {
      const stale = db.prepare(`SELECT series_id AS id, synced_at AS at FROM series_sync WHERE synced_at < ? ORDER BY synced_at`).all(now() - 12 * 3600) as { id: number; at: number }[]
      if (stale.length) {
        const kept = keptShows(), week = now() - 7 * 86400
        next = stale.find((r) => !skip(r.id) && (kept.has(r.id) || r.at < week))
      }
    }
    if (!next) return false
    const id = next.id
    try {
      const r = await syncSeries(id, true)
      if (r && !r.complete) crawlWaitUntil.set(id, Date.now() + 12 * 3600_000)
    } catch (e: any) { crawlWaitUntil.set(id, Date.now() + 30 * 60_000); throw e }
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
