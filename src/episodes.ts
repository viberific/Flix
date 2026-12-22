import { db, dbStamp, now } from './db.ts'
import { META_JOIN, canViewSeries, ratingClause } from './ratings.ts'
import type { User } from './auth.ts'
import { isAlive, pickRelease, qualityLabel } from './pick.ts'
import { parseEpisodeTag } from './btn/parse.ts'
import { candidatesFor, type Row } from './candidates.ts'
import { catalogVersion, seasonsOf } from './seasons.ts'
import { config } from './config.ts'
import { packEpisodes, packFor } from './packs.ts'
import { STARTED_AT } from './gate.ts'
import { doneFiles } from './wanted.ts'

export { candidatesFor }
export interface Episode {
  season: number | null; episode: number | null; label: string
  /** True when the episode lives inside a season pack (fetched one episode at a time, as it is watched, so it can be seeded). */
  isPack: boolean
  torrentId: number; quality: string; available: boolean; onServer: boolean
  /** Which file inside the torrent this episode plays. Null for a single-file release (whose own progress is the
   *  file's), and for a pack whose .torrent could not be read yet. */
  fileIndex: number | null
  watched: boolean; position: number; duration: number
  /** When this person last played any of it (unix seconds), 0 never: what "the episode they were on" is decided by. */
  lastAt: number
}

const epLabel = (season: number, episode: number) => `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`

/**
 * An interest on a pack is keyed by the episode its file holds, not by the pack's own "Season N" label. The pack's own
 * file list (pack_episode) is what buildEpisodes labels the episodes by, so it leads: a file with no tag in its name is
 * numbered by its place in the pack there, and only the file name is left to go on when the pack was never listed.
 */
function episodeKey(r: { season: number | null; label: string; is_pack: number; file_name: string | null; pack_episode?: number | null }): { season: number | null; label: string } {
  if (r.is_pack && r.season !== null && r.pack_episode != null) return { season: r.season, label: epLabel(r.season, r.pack_episode) }
  const tag = r.is_pack && r.file_name ? parseEpisodeTag(r.file_name.split('/').pop()!) : null
  return tag ? { season: tag.season, label: epLabel(tag.season, tag.episode) } : { season: r.season, label: r.label }
}

/** The season and label buildEpisodes gives the episode this file of this torrent plays, so the one after it can be found. */
export function episodeOfFile(userId: number, torrentId: number, fileIndex: number): { seriesId: number; season: number | null; label: string } | null {
  const r = db.prepare(`SELECT r.series_id, r.season, r.label, r.is_pack, i.file_name, pf.episode AS pack_episode FROM releases r
    LEFT JOIN interests i ON i.torrent_id = r.torrent_id AND i.user_id = ? AND i.file_index = ?
    LEFT JOIN pack_files pf ON pf.torrent_id = r.torrent_id AND pf.idx = ? WHERE r.torrent_id = ?`).get(userId, fileIndex, fileIndex, torrentId) as any
  if (!r || r.series_id == null) return null
  const k = episodeKey(r)
  // A pack whose file could not be placed would come back as its own "Season N": that is no episode to follow on from.
  if (r.is_pack && k.label === r.label) return null
  return k.label ? { seriesId: r.series_id, ...k } : null
}

/**
 * One entry per episode, best source chosen automatically, for the seasons that may be listed (see seasons.ts):
 * individual episode releases whenever they can carry the season (all of it, or the newest season as far as it has
 * arrived), otherwise the season pack expanded into its episodes.
 * Call ensurePackFiles() first so packs can be expanded.
 */
/** `avoid` lists sources that did not work for this viewer; the next-best release is used instead. */
export function buildEpisodes(seriesId: number, userId: number, avoid?: Set<number>): Episode[] {
  if (avoid?.size) return listEpisodes(seriesId, userId, avoid)
  // The Home screen asks for the same show up to three times (what is finished, what is being watched, what is next), and the
  // page's other requests ask again a moment later: worked out once for as long as nothing has been written.
  const at = `${dbStamp()} ${catalogVersion()} ${config.transcode.mode}`
  if (at !== builtAt) { built.clear(); builtAt = at }
  const key = `${userId} ${seriesId}`
  let eps = built.get(key)
  if (!eps) built.set(key, eps = listEpisodes(seriesId, userId))
  return eps.slice()
}
let builtAt = ''
const built = new Map<string, Episode[]>()

function listEpisodes(seriesId: number, userId: number, avoid?: Set<number>): Episode[] {
  const seasons = seasonsOf(seriesId)
  if (!seasons) return []
  const rows = candidatesFor(seriesId).filter((r) => !avoid?.has(r.torrent_id))
  const prog = (db.prepare(`SELECT r.season, r.label, r.is_pack, i.file_name, pf.episode AS pack_episode, i.watched_at, i.position, i.duration, i.updated_at FROM interests i
    JOIN releases r ON r.torrent_id = i.torrent_id LEFT JOIN pack_files pf ON pf.torrent_id = i.torrent_id AND pf.idx = i.file_index WHERE i.user_id = ? AND r.series_id = ? AND i.released_at IS NULL ORDER BY i.updated_at DESC`).all(userId, seriesId) as any[])
    .map((p) => ({ ...p, ...episodeKey(p) }))
  const out: Episode[] = []
  const add = (e: Omit<Episode, 'watched' | 'position' | 'duration' | 'lastAt'>) => {
    // Progress is keyed by label, so it carries over whichever release (single or pack) the episode came from.
    const mine = prog.filter((p) => p.season === e.season && p.label === e.label)
    // Where they left off. A copy downloaded FRESH holds 0 until it is played, and its row is the newest one, so taking it
    // blindly threw away the position the deleted copy had -- delete a show partway through an episode and download it
    // again, and it started over. The newest row that actually has a position wins instead; a real restart writes a small
    // one, which is not 0, so an intentional start-from-the-beginning is not undone by an older copy.
    const cur = mine.find((p) => !p.watched_at)
    const at = cur && cur.position > 0 ? cur : mine.find((p) => !p.watched_at && p.position > 0) ?? cur
    out.push({ ...e, watched: mine.some((p) => p.watched_at), position: at?.position ?? 0, duration: at?.duration ?? 0, lastAt: Number(mine[0]?.updated_at ?? 0) })
  }
  for (const [season, source] of seasons) {
    if (source === 'episodes') {
      const groups = new Map<string, Row[]>()
      for (const r of rows) if (!r.is_pack && r.season === season && r.episode !== null) (groups.get(r.label) ?? groups.set(r.label, []).get(r.label)!).push(r)
      for (const g of groups.values()) {
        // No pick means every release of this episode would have to be re-encoded, and Flix is set never to
        // convert the picture: it is left out rather than offered as a tile that cannot play. The show is hidden
        // entirely by unplayableSeries() when it has nothing playable at all.
        const pick = pickRelease(g)
        if (!pick) continue
        add({ season, episode: pick.episode, label: pick.label, isPack: false, torrentId: pick.torrent_id, quality: qualityLabel(pick.resolution), available: isAlive(pick), onServer: pick.on_server, fileIndex: null })
      }
      continue
    }
    const packId = packFor(seriesId, season, avoid, rows)
    const pack = rows.find((r) => r.torrent_id === packId)
    if (!pack) continue
    const files = packEpisodes(pack.torrent_id)
    if (!files.length) { // pack not readable yet: one "Season N" entry that resumes at the next unfinished file
      add({ season, episode: null, label: `Season ${season}`, isPack: true, torrentId: pack.torrent_id, quality: qualityLabel(pack.resolution), available: isAlive(pack), onServer: pack.on_server, fileIndex: null })
      continue
    }
    // A single of this episode already on the box plays before the pack's copy, which may not be here: a season moves to its
    // pack when its singles stop covering it (one of them went dead), and the episodes already downloaded as singles then
    // opened on the pack's file -- a fresh download and the first-download screen, for an episode that was here all along.
    // When the pack is here too, its own file plays as soon as it is whole (it is the one the box keeps, and trims: see
    // packtrim.ts); until then a whole single still does. A pack counts as here from the moment it is asked for, and every
    // episode already downloaded as a single was then a download again until the pack had got to it.
    const held = new Map<string, Row[]>()
    for (const r of rows) if (r.on_server && !r.is_pack && r.season === season && r.episode !== null && (!pack.on_server || r.whole)) (held.get(r.label) ?? held.set(r.label, []).get(r.label)!).push(r)
    const inPack = held.size && pack.on_server ? doneFiles(pack.torrent_id) : null
    for (const f of files) {
      // A "Season 1-3" pack is listed under its first season, and its other seasons' files used to come out as more S01E01s
      // whose progress collided. Only this season's files are its episodes here.
      if (f.season !== season) continue
      const single = held.size && !inPack?.has(f.idx) ? pickRelease(held.get(epLabel(season, f.episode)) ?? []) : undefined
      if (single) {
        add({ season, episode: single.episode, label: single.label, isPack: false, torrentId: single.torrent_id, quality: qualityLabel(single.resolution), available: true, onServer: true, fileIndex: null })
        continue
      }
      add({ season, episode: f.episode, label: epLabel(season, f.episode), isPack: true,
        torrentId: pack.torrent_id, quality: qualityLabel(pack.resolution), available: isAlive(pack), onServer: pack.on_server, fileIndex: f.idx })
    }
  }
  return out.sort((a, b) => (a.season ?? 1e9) - (b.season ?? 1e9) || (a.episode ?? 1e9) - (b.episode ?? 1e9) || a.label.localeCompare(b.label))
}

/**
 * The episode this person is on: the one they played last. Still partway through, it is resumed; finished, the next
 * available one they have not watched is. -1 when they have not started the show.
 *
 * "Last played", never "first in the list with some progress": that rule resumed an episode left two minutes from its end
 * weeks ago, after the three that followed it had been watched, and a show whose next episode had been started showed
 * the old one under Continue Watching with the new one nowhere.
 */
export function currentEpisode(eps: Pick<Episode, 'watched' | 'position' | 'available' | 'lastAt'>[]): number {
  let last = -1
  eps.forEach((e, i) => { if ((e.watched || e.position > STARTED_AT) && (last < 0 || e.lastAt >= eps[last].lastAt)) last = i })
  if (last < 0) return -1
  const e = eps[last]
  if (!e.watched) return last
  return eps.findIndex((x, j) => j > last && x.available && !x.watched)
}

/** One entry per show, newest first: the episode that show is on (see currentEpisode), with where it was left. */
/** `exclude` is the shows to leave out -- a hidden one has no business in the Queue (see hidden.ts in server.ts). */
export function continueWatching(user: User, exclude?: Set<number>) {
  const f = ratingClause(user)
  const shows = db.prepare(`SELECT r.series_id AS id, r.series AS name, MAX(i.updated_at) AS u FROM interests i JOIN releases r ON r.torrent_id = i.torrent_id ${META_JOIN}r.series_id
    WHERE i.user_id = ? AND i.released_at IS NULL AND ((i.watched_at IS NULL AND i.position > ?) OR i.watched_at > ?) AND ${f.sql}
    GROUP BY r.series_id ORDER BY u DESC LIMIT 20`).all(user.id, STARTED_AT, now() - 60 * 86400, ...f.params) as { id: number; name: string }[]
  const out: any[] = []
  for (const s of shows) {
    if (out.length >= 12) break
    if (exclude?.has(s.id)) continue
    if (!seasonsOf(s.id) || !canViewSeries(user, s.id)) continue
    const eps = buildEpisodes(s.id, user.id)
    const k = currentEpisode(eps)
    if (k < 0) continue
    const e = eps[k]
    const started = !e.watched && e.position > STARTED_AT
    out.push({ seriesId: s.id, series: s.name, poster: `/api/art/${s.id}/poster`, season: e.season, label: e.label, position: started ? e.position : 0, duration: started ? e.duration : 0, ...(started ? {} : { next: true }) })
  }
  return out
}
