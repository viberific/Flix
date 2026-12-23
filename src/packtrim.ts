import { rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { db, now } from './db.ts'
import { config } from './config.ts'
import { qb, type QbTorrent } from './qb.ts'
import { engineFiles, engineFailure, fileOnBox, forgetFileDone, noteWholeFiles, trimmedPackWhole, type EngineFile } from './wanted.ts'
import { canView, getRating, parseAllowed } from './ratings.ts'
import { inside } from './folder.ts'
import { seedStatus, PRUNE_BUSY_SEC } from './retention.ts'
import { stopJobsFor } from './transcode.ts'
import { stopOfflineFor } from './offline.ts'
import { freeFloor } from './health.ts'

/**
 * Taking the WATCHED episodes out of a season pack, and nothing else.
 *
 * A pack is one torrent holding a whole season, so watching three episodes used to keep all of it (and all of it seeding)
 * until everybody had seen everything. Here the pack stays, but the episodes that are done with are deleted from disk and
 * the torrent is stopped, so it no longer seeds. That is only allowed once BTN has what it asked for from the pack, because
 * stopping the torrent ends the seeding of every file in it.
 *
 * "Watched" is defined narrowly, because a wrong delete is not undoable. An episode in a pack is trimmable only when ALL hold:
 *  - the whole pack is on disk (nothing left to download) and BTN's seeding goal is met on it (never broken: see seedStatus);
 *  - nobody is playing an episode of the pack right now, i.e. touched it in the last PRUNE_BUSY_SEC (stopping the torrent could
 *    stall them). An episode only lined up, queued, or left partway days ago does not hold the pack: playing it later starts
 *    the torrent again;
 *  - nobody is holding THIS episode (started, lined up or kept, and not since watched or let go);
 *  - somebody really watched THIS episode (watched_at on it: finished or marked watched). Letting an episode go
 *    (released_at) does not count as watching it, so an episode nobody watched is never trimmed;
 *  - every person allowed to see the show has watched or let go of THIS episode, or the pack's "Leaving soon" window ran out
 *    for the people who never opened it (the same rule the whole pack already follows);
 *  - nobody touched it in the last PRUNE_BUSY_SEC (it may be playing right now);
 *  - the engine lists the file and holds all of it.
 */

/** Touched this long after it was first watched, an episode is being watched again rather than finishing. */
const REWATCH_SEC = 600

export interface TrimFile { index: number; label: string; bytes: number }
/** One episode of a pack and where it stands, so the Torrents page counts episodes instead of calling a 23-episode pack "1". */
export interface PackEpisode {
  index: number
  label: string
  bytes: number
  /** trimmed: already taken out. ready: everyone is done with it, it can go now. some: somebody watched it, others have
   *  not, and that is the only thing keeping it (Remove anyway takes it). kept: watched, but held for another reason (`why`).
   *  unwatched: nobody has watched it. */
  status: 'trimmed' | 'ready' | 'some' | 'kept' | 'unwatched'
  why: string
  /** Who has watched it (finished or marked watched). */
  watchedBy: string[]
  /** For 'some': who has not watched it yet. */
  waiting: string[]
}
export interface TrimPlan {
  ok: boolean
  why: string
  files: TrimFile[]
  /** Watched episodes that cannot go yet, each with the reason, so Settings can say why instead of showing nothing. */
  skipped: { label: string; why: string }[]
  /** Episodes already taken out of this pack. */
  trimmed: string[]
  /** How many episodes the pack has, and how many somebody has watched. */
  episodes: number
  watched: number
  /** Every episode of the pack, with its status. */
  list: PackEpisode[]
  /** Episodes somebody watched that only wait on people who have not: what Remove anyway may take. */
  anyway: TrimFile[]
}

const two = (n: number) => String(n).padStart(2, '0')

/** "S02E05" for a file of a pack. */
function fileLabel(torrentId: number, idx: number, season: number | null): string {
  const f = db.prepare('SELECT season, episode, episode_end FROM pack_files WHERE torrent_id = ? AND idx = ?').get(torrentId, idx) as { season: number | null; episode: number | null; episode_end: number | null } | undefined
  const s = f?.season ?? season
  if (s == null || f?.episode == null) return `File ${idx + 1}`
  return `S${two(s)}E${two(f.episode)}${f.episode_end != null && f.episode_end > f.episode ? `E${two(f.episode_end)}` : ''}`
}

/**
 * The engine's file for one episode, when the stored index does not match. A pack's indexes are qBittorrent's own and are
 * stable, but a re-added or re-checked torrent can come back with different ones, and then every episode looks missing.
 * The file name is the reliable key: the episode number is in it. Only an unambiguous single hit is taken.
 */
function matchByName(torrentId: number, idx: number, engine: EngineFile[]): EngineFile | undefined {
  const f = db.prepare('SELECT season, episode FROM pack_files WHERE torrent_id = ? AND idx = ?').get(torrentId, idx) as { season: number | null; episode: number | null } | undefined
  if (!f?.episode) return undefined
  const rel = db.prepare('SELECT season FROM releases WHERE torrent_id = ?').get(torrentId) as { season: number | null } | undefined
  const season = f.season ?? rel?.season ?? null
  const ep = `E${two(f.episode)}`
  const hits = engine.filter((e) => {
    const n = e.name.toUpperCase()
    if (!n.includes(ep)) return false
    // Guard against E01 matching E010/E011: the episode number must not be followed by another digit.
    if (/E\d{2}\d/.test(n.slice(n.indexOf(ep), n.indexOf(ep) + 6))) return false
    if (season == null) return true
    const s = `S${two(season)}`
    return n.includes(s)
  })
  return hits.length === 1 ? hits[0] : undefined
}

/**
 * What can be trimmed from this pack right now, given the engine's state of it. `t` is the engine's view of the torrent.
 * `anyway`: an episode somebody watched may go even though other people allowed to see the show have not watched it (the
 * admin's "Remove anyway", never the automatic passes). Every other rule still holds: BTN's seeding goal, nobody playing or
 * holding it, and somebody really watched it.
 * `strict`: the automatic pass that runs whatever the free space. An episode goes only when EVERY person allowed to see the
 * show has watched it: letting it go does not count, and neither does the "Leaving soon" window running out. Never with
 * `anyway`.
 */
export async function trimPlan(torrentId: number, t: Pick<QbTorrent, 'hash' | 'amount_left' | 'uploaded' | 'total_size' | 'seeding_time' | 'downloaded' | 'progress'>, opts: { anyway?: boolean; strict?: boolean } = {}): Promise<TrimPlan> {
  if (opts.strict && opts.anyway) throw new Error('strict and anyway cannot be combined')
  // The sweep asks this of every download it keeps, every minute: a release that is not a pack Flix holds has nothing to
  // trim and no episode list, so it is answered before any per-file work.
  const rel = db.prepare('SELECT is_pack, season, series_id FROM releases WHERE torrent_id = ?').get(torrentId) as { is_pack: number; season: number | null; series_id: number | null } | undefined
  const d = db.prepare("SELECT leaving_at, origin FROM downloads WHERE torrent_id = ? AND state = 'active'").get(torrentId) as { leaving_at: number | null; origin: string } | undefined
  if (!rel || !rel.is_pack || !d) return { ok: false, why: 'not a season pack that Flix holds', files: [], skipped: [], trimmed: [], episodes: 0, watched: 0, list: [], anyway: [] }
  // Found in the engine outside the Downloads folder: played where it is, and nothing of it is Flix's to delete or stop.
  if (d.origin === 'external') return { ok: false, why: 'its files are outside the Downloads folder, where Flix did not put them', files: [], skipped: [], trimmed: [], episodes: 0, watched: 0, list: [], anyway: [] }
  const episodes = (db.prepare('SELECT COUNT(*) AS n FROM pack_files WHERE torrent_id = ?').get(torrentId) as { n: number }).n
  const watched = (db.prepare('SELECT COUNT(DISTINCT file_index) AS n FROM interests WHERE torrent_id = ? AND watched_at IS NOT NULL').get(torrentId) as { n: number }).n
  const trimmedIdx = (db.prepare('SELECT file_index FROM pack_trimmed WHERE torrent_id = ? ORDER BY file_index').all(torrentId) as { file_index: number }[]).map((r) => r.file_index)
  const rel0 = db.prepare('SELECT season FROM releases WHERE torrent_id = ?').get(torrentId) as { season: number | null } | undefined
  const trimmed = trimmedIdx.map((i) => fileLabel(torrentId, i, rel0?.season ?? null))
  // Every episode of the pack, who watched each, and where each stands. Filled in below as the rules are checked; an
  // episode no rule got to (the pack itself is not ready) stays 'kept' with the pack's reason, or 'unwatched'.
  const whoWatched = new Map<number, string[]>()
  for (const r of db.prepare(`SELECT i.file_index AS i, u.name FROM interests i JOIN users u ON u.id = i.user_id
    WHERE i.torrent_id = ? AND i.watched_at IS NOT NULL ORDER BY u.name`).all(torrentId) as { i: number; name: string }[])
    (whoWatched.get(r.i) ?? whoWatched.set(r.i, []).get(r.i)!).push(r.name)
  const trimmedSet = new Set(trimmedIdx)
  const list: PackEpisode[] = (db.prepare('SELECT idx, size FROM pack_files WHERE torrent_id = ? ORDER BY idx').all(torrentId) as { idx: number; size: number }[])
    .map((f) => ({ index: f.idx, label: fileLabel(torrentId, f.idx, rel0?.season ?? null), bytes: f.size, watchedBy: whoWatched.get(f.idx) ?? [], waiting: [],
      status: trimmedSet.has(f.idx) ? 'trimmed' as const : whoWatched.has(f.idx) ? 'kept' as const : 'unwatched' as const, why: '' }))
  const sortList = () => list.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
  const no = (why: string): TrimPlan => {
    for (const e of list) if (e.status === 'kept' && !e.why) e.why = why
    return { ok: false, why, files: [], skipped: [], trimmed, episodes, watched, list: sortList(), anyway: [] }
  }
  // A pack trimmed before is short of the edges those episodes took with them, and is still a whole pack.
  if ((t.amount_left > 0 || t.progress < 1) && !trimmedPackWhole(torrentId)) return no('the pack is not fully downloaded yet')
  if (!seedStatus(t).met) return no('the pack has not met BTN’s seeding goal yet')
  if (!watched) return no('nobody has watched an episode of it yet')
  const since = now() - PRUNE_BUSY_SEC
  // Playing an episode of this pack right now: stopping the torrent under them could stall the picture. That includes
  // somebody watching an episode again: pressing play on a watched one keeps it watched, but it is playing all the same. It
  // is told from an episode just finished (its own rule below leaves that one alone) by being touched well after it was
  // first watched, longer after than the end credits run.
  const playing = (db.prepare(`SELECT DISTINCT u.name FROM interests i JOIN users u ON u.id = i.user_id WHERE i.torrent_id = ?
    AND i.released_at IS NULL AND i.updated_at > ? AND (i.watched_at IS NULL OR i.updated_at > i.watched_at + ?)`).all(torrentId, since, REWATCH_SEC) as { name: string }[]).map((r) => r.name)
  if (playing.length) return no(`${playing.join(', ')} is watching an episode of it right now`)
  const cutoff = config.abandonDays > 0 ? now() - config.abandonDays * 86400 : -1
  // Somebody holding one particular episode: started it, had it lined up, or kept it, and not since watched or let go of it.
  const autoCutoff = now() - config.auto.expireDays * 86400
  const held = db.prepare(`SELECT 1 FROM interests WHERE torrent_id = ? AND file_index = ? AND watched_at IS NULL AND released_at IS NULL
    AND updated_at > CASE WHEN auto = 1 THEN ? ELSE ? END`)

  const rating = rel.series_id != null ? getRating(rel.series_id).rating : 'Unrated'
  const users = (db.prepare('SELECT id, name, is_admin, allowed_ratings FROM users').all() as { id: number; name: string; is_admin: number; allowed_ratings: string | null }[])
    .filter((u) => canView({ is_admin: u.is_admin, allowed: parseAllowed(u.allowed_ratings) }, rating))
  const windowPassed = d.leaving_at != null && d.leaving_at <= now()
  const already = new Set(trimmedIdx)
  const idxs = (db.prepare('SELECT DISTINCT file_index AS i FROM interests WHERE torrent_id = ? AND watched_at IS NOT NULL').all(torrentId) as { i: number }[]).map((r) => r.i)
    .filter((i) => !already.has(i))
  // Every watched episode already gone: nothing to ask the engine about.
  const engine = idxs.length ? await engineFiles(t.hash) : []
  // The engine could not be asked at all: every episode would otherwise be blamed on the file not being in the pack.
  const engineDown = engineFailure(t.hash)
  const files: TrimFile[] = [], skipped: TrimPlan['skipped'] = [], anyway: TrimFile[] = []
  const entry = (i: number) => list.find((e) => e.index === i)
  for (const i of idxs) {
    const label = fileLabel(torrentId, i, rel.season)
    const skip = (why: string) => { skipped.push({ label, why }); const e = entry(i); if (e) { e.status = 'kept'; e.why = why } }
    const ef = engine.find((f) => f.index === i) ?? matchByName(torrentId, i, engine)
    if (!ef || ef.size <= 0) {
      // Distinguish a dead engine from a pack that genuinely lacks the file: the first is a retry, the second is not.
      skip(engineDown ? `the download engine could not be asked (${engineDown})` : 'the download engine does not list this file')
      continue
    }
    if (!fileOnBox(torrentId, ef)) { skip('the file is not all on disk'); continue }
    if (db.prepare('SELECT 1 FROM interests WHERE torrent_id = ? AND file_index = ? AND updated_at > ?').get(torrentId, i, since)) { skip('watched in the last half hour'); continue }
    if (held.get(torrentId, i, autoCutoff, cutoff)) { skip('somebody has it lined up to watch'); continue }
    // Everyone allowed to see it has watched or let go of this episode, unless the Leaving soon window already ran out.
    // Strict: everyone has actually watched it, window or not.
    const done = opts.strict
      ? db.prepare('SELECT 1 FROM interests WHERE user_id = ? AND torrent_id = ? AND file_index = ? AND watched_at IS NOT NULL')
      : db.prepare('SELECT 1 FROM interests WHERE user_id = ? AND torrent_id = ? AND file_index = ? AND (watched_at IS NOT NULL OR released_at IS NOT NULL)')
    const missing = windowPassed && !opts.strict ? [] : users.filter((u) => !done.get(u.id, torrentId, i)).map((u) => u.name)
    const file = { index: ef.index, label: fileLabel(torrentId, i, rel.season), bytes: ef.size }
    if (missing.length) {
      skip(`not watched yet by ${missing.join(', ')}`)
      const e = entry(i); if (e) { e.status = 'some'; e.waiting = missing; e.bytes = ef.size }
      anyway.push(file)
      if (!opts.anyway) continue
    }
    const e = entry(i); if (e && !missing.length) { e.status = 'ready'; e.bytes = ef.size }
    files.push(file)
  }
  sortList()
  files.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
  skipped.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
  anyway.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
  if (files.length) return { ok: true, why: '', files, skipped, trimmed, episodes, watched, list, anyway }
  return { ...no(skipped.length ? 'no watched episode of it can go yet' : 'every watched episode is already removed'), skipped, anyway }
}

/**
 * Delete these episodes from the pack and stop the torrent. Re-checks the plan itself, so a request made by hand cannot get past
 * it. The files are switched off in the engine first (so it never goes looking for them or fetches them again), then removed from
 * disk, then the torrent is stopped and re-checked so its numbers match what is left.
 */
export async function trimPack(torrentId: number, wanted: number[], reason: string, opts: { anyway?: boolean; strict?: boolean } = {}): Promise<{ trimmed: TrimFile[]; freed: number }> {
  const d = db.prepare("SELECT info_hash FROM downloads WHERE torrent_id = ? AND state = 'active'").get(torrentId) as { info_hash: string } | undefined
  if (!d) throw new Error('that download is not here any more')
  const t = await qb.info(d.info_hash) // fail closed: an engine that cannot answer proves nothing about seeding
  if (!t) throw new Error('could not confirm BTN seeding requirement (torrent not in engine); not removing anything')
  const plan = await trimPlan(torrentId, t, opts)
  if (!plan.ok) throw new Error(`Nothing was removed: ${plan.why}`)
  const picked = plan.files.filter((f) => wanted.includes(f.index))
  if (!picked.length) throw new Error(`Nothing was removed: ${opts.anyway ? 'nobody has watched those episodes, or someone is watching or holding them' : 'those episodes are not ones everyone has finished'}`)
  const all = await qb.files(d.info_hash)
  const props = await qb.properties(d.info_hash)
  // The whole pack is here at this moment (trimPlan checked), and the re-check below will say otherwise of the episodes next
  // to the ones deleted: they lose the pieces they shared with them. Noted first, so they still count as on the box.
  noteWholeFiles(d.info_hash, all)
  stopJobsFor(torrentId, picked.map((f) => f.index)) // only the episodes going: one of the others may be on screen (B43)
  stopOfflineFor(torrentId, picked.map((f) => f.index)) // likewise: a phone may be saving another episode of the pack (I15)
  await qb.filePrio(d.info_hash, picked.map((f) => f.index), 0)
  const ins = db.prepare('INSERT OR REPLACE INTO pack_trimmed (torrent_id, file_index, trimmed_at, bytes) VALUES (?,?,?,?)')
  let freed = 0
  for (const f of picked) {
    const name = all.find((x) => x.index === f.index)?.name
    if (!name) continue
    const path = join(props.save_path, name)
    if (!inside(path)) { console.warn(`[packtrim] refusing to delete ${path}: outside the Downloads folder`); continue }
    try { if (existsSync(path)) rmSync(path, { force: true }) } catch (e: any) { console.warn(`[packtrim] could not delete ${path}: ${e.message}`); continue }
    ins.run(torrentId, f.index, now(), f.bytes)
    forgetFileDone(torrentId, f.index)
    freed += f.bytes
  }
  // Nothing deleted (every file was refused, or had gone): the torrent is left running, seeding as before.
  if (!freed) throw new Error('Nothing was removed: none of those files could be deleted')
  await qb.pause(d.info_hash)
  await qb.recheck(d.info_hash).catch(() => {})
  console.log(`[packtrim] torrent ${torrentId}: removed ${picked.map((f) => f.label).join(', ')} (${(freed / 1073741824).toFixed(1)} GB), stopped seeding: ${reason}`)
  return { trimmed: picked, freed }
}

/** A pack with watched episodes ready to go, as the pressure pass sees it. */
export interface TrimCandidate { torrentId: number; hash: string; addedAt: number; files: TrimFile[] }

export interface TrimHooks {
  free: () => { free: number; total: number } | null
  trim: (c: TrimCandidate) => Promise<void>
}

/** Free space as a share of the volume, or null when it cannot be read. */
const share = (d: { free: number; total: number } | null) => (d && d.total > 0 ? (d.free / d.total) * 100 : null)

/** The share free below which watched pack episodes start to go: the prune threshold when it is on, else the "Getting low" warning level. */
export const trimTriggerPct = () => (config.pruneFreePct > 0 ? config.pruneFreePct : config.warnFreePct)

/**
 * Whether space is low enough for watched pack episodes to go. Also below the floor where new plays are refused
 * (freeFloor: 10 GB or 10%), which is above the warning level: between the two the family was told "out of storage" while
 * watched episodes that could go stayed, and since nothing new is added below the floor the disk seldom got lower.
 */
export function trimNeeded(d: { free: number; total: number } | null): boolean {
  const pct = share(d)
  return pct !== null && (pct < trimTriggerPct() || d!.free < freeFloor(d!))
}

/** Free bytes a trim under pressure stops at: PRUNE_TARGET_PCT, and at least some way above the floor so the next play fits. */
export function trimTarget(d: { total: number }): number {
  return Math.max((config.pruneTargetPct / 100) * d.total, freeFloor(d) + 0.05 * d.total)
}

/**
 * Under low space, delete watched pack episodes until the volume is back above trimTarget. These go BEFORE any whole
 * download is pruned, whatever its age, because only what has been watched is lost. Fails closed on an unreadable disk, and
 * stops when the volume has not yet reflected the space it just freed.
 */
export async function trimUnderPressure(cands: TrimCandidate[], hooks: TrimHooks): Promise<number[]> {
  const done: number[] = []
  if (!trimNeeded(hooks.free())) return done
  for (const c of [...cands].sort((a, b) => a.addedAt - b.addedAt)) {
    const d = hooks.free()
    const before = share(d)
    if (before === null || d!.free >= trimTarget(d!)) break
    try { await hooks.trim(c) } catch (e: any) { console.warn(`[packtrim] kept ${c.hash}: ${e.message}`); continue }
    done.push(c.torrentId)
    const after = share(hooks.free())
    if (after !== null && after <= before) break
  }
  return done
}
