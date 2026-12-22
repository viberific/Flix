import { db } from './db.ts'
import { qb } from './qb.ts'
import { isVideo } from './btn/parse.ts'

/**
 * What a DOWNLOAD holds, as opposed to what the engine holds.
 *
 * A season pack is a 38 GB torrent with fourteen episodes in it; Flix fetches it whole, front to back, once an episode in it
 * is tapped. Until then the engine can report the torrent as barely started, and a pack added stopped has nothing
 * switched on yet. So the wanted files are the ones somebody asked for (`interests`) plus everything the engine has
 * switched on, with sizes and per-file progress from qBittorrent's own file list. Everything the Torrents page, the storage graph and the show page say comes from here.
 */

/** One file inside a torrent, as qBittorrent reports it. */
export interface EngineFile { index: number; size: number; progress: number; priority: number; name: string
  /** The first and last piece of the torrent this file lies in: pieces are shared with the files either side of it. */
  piece_range?: [number, number] }

const TTL = 4000
const cache = new Map<string, { at: number; files: EngineFile[] }>()

/** The last engine answer that was a FAILURE rather than a list, per hash, so a caller can tell "no files" from "could not ask". */
const failed = new Map<string, string>()

/** Why the engine could not be asked about this torrent, or null if the last list came back fine. */
export function engineFailure(hash: string): string | null {
  return failed.get(hash) ?? null
}

/** Forget every cached engine answer and failure. For tests, and for a caller that has just changed the torrent. */
export function forgetEngineFiles(): void {
  cache.clear()
  settled.clear()
  failed.clear()
}

/**
 * The engine's file list for a torrent, cached for a few seconds: one show page asks about every episode on it, and a
 * pack is one call for all of them. An empty answer is not cached -- the engine may be starting up.
 */
export async function engineFiles(hash: string): Promise<EngineFile[]> {
  const hit = cache.get(hash)
  if (hit && Date.now() - hit.at < TTL) return hit.files
  let raw: EngineFile[]
  try {
    raw = (await qb.files(hash)) as EngineFile[]
    failed.delete(hash)
  } catch (e: any) {
    // An engine that cannot answer is not the same as a torrent with no files: say which, so a caller does not blame the pack.
    failed.set(hash, e?.message ?? 'the download engine did not answer')
    return hit?.files ?? []
  }
  const files = raw.map((f) => ({ index: f.index, size: f.size, progress: f.progress, priority: f.priority, name: f.name, ...(f.piece_range ? { piece_range: f.piece_range } : {}) }))
  if (files.length) {
    if (cache.size > 200) cache.delete(cache.keys().next().value!)
    cache.set(hash, { at: Date.now(), files })
    noteWholeFiles(hash, files)
  }
  return files
}

/**
 * The same list for a job that goes through every download again and again (prebuild.ts, each minute): a torrent whose files
 * are all here has nothing new to say, so it is asked about every ten minutes, not every time. Never for anything a viewer
 * is waiting on: a file that has gone since is only noticed when the job comes to use it.
 */
const SETTLED_MS = 10 * 60_000
const settled = new Map<string, { at: number; files: EngineFile[] }>()
export async function settledFiles(hash: string): Promise<EngineFile[]> {
  const hit = settled.get(hash)
  if (hit && Date.now() - hit.at < SETTLED_MS) return hit.files
  settled.delete(hash)
  const files = await engineFiles(hash)
  if (files.length && files.every((f) => f.progress >= 1 && f.priority > 0)) settled.set(hash, { at: Date.now(), files })
  return files
}

/** The files anybody has asked for on this torrent -- the episodes somebody pressed play on, or Flix fetched for them. */
export function wantedIndexes(torrentId: number): number[] {
  const rows = db.prepare('SELECT DISTINCT file_index AS i FROM interests WHERE torrent_id = ?').all(torrentId) as { i: number }[]
  return rows.map((r) => r.i)
}

export interface Wanted {
  /** Bytes of the files somebody asked for -- not the torrent's total_size. */
  wanted: number
  /** How much of that is on disk now. */
  held: number
  /** held / wanted, 0..1. */
  progress: number
  /** wanted - held, in bytes. */
  left: number
  files: number[]
}

/**
 * What this download is for, in bytes. Null when the engine cannot say (torrent not in it, or the engine is down): the
 * caller then keeps the engine's own numbers rather than showing a zero.
 */
export async function wantedBytes(torrentId: number): Promise<Wanted | null> {
  const rel = db.prepare('SELECT info_hash, is_pack FROM releases WHERE torrent_id = ?').get(torrentId) as { info_hash: string; is_pack: number } | undefined
  if (!rel) return null
  // A single-file release needs nothing done to it: the torrent's own size and progress ARE its file's, so the caller's
  // numbers are already right and there is no reason to ask the engine for a file list.
  if (!rel.is_pack) return null
  const files = await engineFiles(rel.info_hash)
  if (!files.length) return null
  const gone = new Set((db.prepare('SELECT file_index FROM pack_trimmed WHERE torrent_id = ?').all(torrentId) as { file_index: number }[]).map((r) => r.file_index))
  const want = wantedIndexes(torrentId).filter((i) => !gone.has(i))
  // Files somebody asked for. Before the first interest is written (a pack added but not yet played, an adopted torrent)
  // the files the engine has enabled are the ones Flix selected, so those stand in.
  // A season is fetched whole, so every file the engine has switched on counts, not just the ones somebody played.
  const list = files.filter((f) => !gone.has(f.index) && (want.includes(f.index) || f.priority > 0))
  if (!list.length) return null
  const wanted = list.reduce((n, f) => n + f.size, 0)
  const held = list.reduce((n, f) => n + f.size * Math.min(1, Math.max(0, f.progress)), 0)
  return { wanted, held, progress: wanted ? Math.min(1, held / wanted) : 0, left: Math.max(0, wanted - held), files: list.map((f) => f.index) }
}

/**
 * Files known to have finished downloading, kept so that "is this episode already on the box?" does not depend on what
 * the engine says at that moment. qBittorrent can be slow to answer, or report a finished file below 100% while it
 * re-checks it after a restart, and the player then put the first-download screen over an episode that was there all
 * along. A row goes when its torrent is removed (trigger below) or the file is trimmed out of its pack (packtrim.ts).
 */
db.exec(`CREATE TABLE IF NOT EXISTS file_done (torrent_id INTEGER NOT NULL, file_index INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (torrent_id, file_index));
CREATE TRIGGER IF NOT EXISTS file_done_gone AFTER UPDATE OF state ON downloads WHEN NEW.state = 'removed'
  BEGIN DELETE FROM file_done WHERE torrent_id = NEW.torrent_id; END;`)
// Which episodes were trimmed out of a pack (packtrim.ts) is about that copy of it, so it goes with the copy. Kept after the
// download was removed, a season downloaded whole again months later still had those episodes marked gone: left out of its
// size and progress, never noted as here, never trimmed again, and the pack called whole while they were still arriving.
db.exec(`CREATE TRIGGER IF NOT EXISTS pack_trimmed_gone AFTER UPDATE OF state ON downloads WHEN NEW.state = 'removed'
  BEGIN DELETE FROM pack_trimmed WHERE torrent_id = NEW.torrent_id; END;
DELETE FROM pack_trimmed WHERE torrent_id NOT IN (SELECT torrent_id FROM downloads WHERE state = 'active');`)
// Never for a file trimmed out of its pack: it is deleted before the engine is told to look again, and until it has the
// engine still says 100% about it.
const doneIns = db.prepare(`INSERT OR IGNORE INTO file_done (torrent_id, file_index, at) SELECT ?1, ?2, ?3
  WHERE NOT EXISTS (SELECT 1 FROM pack_trimmed WHERE torrent_id = ?1 AND file_index = ?2)`)
const doneGet = db.prepare(`SELECT 1 FROM file_done fd JOIN downloads d ON d.torrent_id = fd.torrent_id AND d.state = 'active'
  WHERE fd.torrent_id = ? AND fd.file_index = ?`)
/** Note that a file is all on the box (called wherever its progress is seen at 100%). */
export function markFileDone(torrentId: number, fileIndex: number) { try { doneIns.run(torrentId, fileIndex, Math.floor(Date.now() / 1000)) } catch { /* only a hint */ } }
/** Whether this file was seen complete on the box, and its torrent is still there. */
export function fileWasDone(torrentId: number, fileIndex: number): boolean { try { return !!doneGet.get(torrentId, fileIndex) } catch { return false } }
/** A file deleted from its pack: no longer on the box. */
export function forgetFileDone(torrentId: number, fileIndex: number) { try { db.prepare('DELETE FROM file_done WHERE torrent_id = ? AND file_index = ?').run(torrentId, fileIndex) } catch { /* fine */ } }
/**
 * A torrent put into the engine afresh, though it was thought to be there: nothing of it is on the box until it is seen again,
 * and nothing of it was trimmed either (every file of a new copy is there to be fetched).
 */
export function forgetTorrentDone(torrentId: number) {
  try { db.prepare('DELETE FROM file_done WHERE torrent_id = ?').run(torrentId) } catch { /* fine */ }
  try { db.prepare('DELETE FROM pack_trimmed WHERE torrent_id = ?').run(torrentId) } catch { /* fine */ }
}

const heldByHash = db.prepare(`SELECT d.torrent_id AS id, r.is_pack FROM downloads d JOIN releases r ON r.torrent_id = d.torrent_id WHERE d.state = 'active' AND lower(d.info_hash) = lower(?)`)
const doneOf = db.prepare('SELECT file_index AS i FROM file_done WHERE torrent_id = ?')
const trimmedOf = db.prepare('SELECT file_index AS i FROM pack_trimmed WHERE torrent_id = ?')
const indexes = (q: typeof doneOf, torrentId: number) => new Set((q.all(torrentId) as { i: number }[]).map((r) => r.i))

/**
 * Note every episode of a torrent that is all on the box, whichever file was asked about. Only the file somebody opened
 * used to be noted, so an episode that arrived with the rest of its season and was never opened was not known to be here:
 * the moment the engine said less than 100% about it, it was taken for a first download.
 * In a single-file release only the episode itself counts, not a sample or a subtitle that arrived before it.
 */
export function noteWholeFiles(hash: string, files: Pick<EngineFile, 'index' | 'name' | 'size' | 'progress'>[]): void {
  try {
    const d = heldByHash.get(hash) as { id: number; is_pack: number } | undefined
    if (!d) return
    let vids = files.filter((f) => isVideo(f.name))
    if (!d.is_pack) vids = vids.sort((a, b) => b.size - a.size).slice(0, 1)
    vids = vids.filter((f) => f.progress >= 1) // noted for good, so only a file the engine holds all of: 99.9% of an episode is not it
    if (!vids.length) return
    const known = indexes(doneOf, d.id)
    for (const f of vids) if (!known.has(f.index)) markFileDone(d.id, f.index)
  } catch { /* only a hint */ }
}

/**
 * Whether an episode's file is on the box, from what the engine says of it now: all here, or seen all here before (the engine
 * reports less while it re-checks a finished file, and an episode beside one trimmed out of its pack reads a little short of
 * the pieces it shared with it: trimPack notes every file whole before it deletes anything). Everything that decides between
 * the opening logo and the download screen asks this, so the two cannot disagree.
 *
 * Only a file the engine holds ALL of is noted. Guessing from how little was missing (the last piece or two of an episode)
 * also passed a file still arriving front to back -- a trimmed episode played again, say -- and noted it as here for good.
 */
export function fileOnBox(torrentId: number, f: Pick<EngineFile, 'index' | 'progress'>): boolean {
  if (f.progress >= 1) { if (!fileWasDone(torrentId, f.index)) markFileDone(torrentId, f.index); return true }
  return fileWasDone(torrentId, f.index)
}

/** fileOnBox for a file by its index, or null when the engine cannot say (it has no such torrent, or did not answer). */
export async function episodeOnBox(torrentId: number, fileIndex: number): Promise<boolean | null> {
  if (fileWasDone(torrentId, fileIndex)) return true
  const rel = db.prepare('SELECT info_hash FROM releases WHERE torrent_id = ?').get(torrentId) as { info_hash: string } | undefined
  const f = rel && (await engineFiles(rel.info_hash)).find((x) => x.index === fileIndex)
  return f ? fileOnBox(torrentId, f) : null
}

/** The episodes taken out of a pack that is on the box, or null when nothing was: for telling what a trim did to the files left. */
export function trimmedFrom(hash: string): { torrentId: number; gone: Set<number> } | null {
  try {
    const d = heldByHash.get(hash) as { id: number; is_pack: number } | undefined
    const gone = d?.is_pack ? indexes(trimmedOf, d.id) : null
    return gone?.size ? { torrentId: d!.id, gone } : null
  } catch { return null }
}

const packIdx = db.prepare('SELECT idx AS i FROM pack_files WHERE torrent_id = ?')
/**
 * A pack that episodes were trimmed from, with every other episode of it known to be here. The engine counts it as short for
 * good, by the pieces the deleted files shared with their neighbours, and stopped as it is it never fetches them: it read
 * "still downloading" for ever, so no more of its episodes could go and neither could the pack.
 */
export function trimmedPackWhole(torrentId: number): boolean {
  try {
    const gone = indexes(trimmedOf, torrentId)
    if (!gone.size) return false
    const all = indexes(packIdx, torrentId), done = indexes(doneOf, torrentId)
    return all.size > 0 && [...all].every((i) => gone.has(i) || done.has(i))
  } catch { return false }
}

/** Whether every episode of a torrent is already noted as seen whole (or trimmed since), so there is nothing left to note. */
export function allNoted(torrentId: number): boolean {
  const all = indexes(packIdx, torrentId), done = indexes(doneOf, torrentId)
  if (!all.size) return done.size > 0
  const gone = indexes(trimmedOf, torrentId)
  return [...all].every((i) => done.has(i) || gone.has(i))
}

/** The files of a torrent that have been seen whole on the box. */
export const doneFiles = (torrentId: number): Set<number> => indexes(doneOf, torrentId)

/** Whether any episode of this torrent has been seen whole on the box. */
export function anyFileDone(torrentId: number): boolean { return indexes(doneOf, torrentId).size > 0 }

/** One episode's place in a pack, before its file state is filled in. */
export interface EpisodeFile { torrentId: number; isPack: boolean; fileIndex: number | null }

/**
 * Fill in, for every episode, whether ITS OWN file is on disk in full -- ready to watch -- how far it has got, and
 * whether the pack holds it at all without anybody having asked for it. A release that merely exists in the engine (or
 * a pack whose download has only just started) is not ready to watch, and saying so is the whole point.
 */
export async function withFileProgress<T extends EpisodeFile & { onServer: boolean }>(eps: T[]): Promise<(T & { fileProgress: number | null; inPack: boolean })[]> {
  const relOf = db.prepare('SELECT info_hash, is_pack FROM releases WHERE torrent_id = ?')
  const rels = new Map<number, { info_hash: string; is_pack: number }>()
  for (const id of new Set(eps.map((e) => e.torrentId))) {
    const r = relOf.get(id) as { info_hash: string; is_pack: number } | undefined
    if (r) rels.set(id, r)
  }
  // One call for every single-file release on the page: for those the torrent's own progress IS the file's. Only those are
  // asked for, not every torrent in the engine (hundreds on a full box, most of them not Flix's).
  const singles = [...new Set([...rels.values()].filter((r) => !r.is_pack).map((r) => r.info_hash.toLowerCase()))]
  const all = await qb.infoMany(singles).catch(() => [] as { hash: string; progress: number }[])
  const whole = new Map(all.map((t) => [String(t.hash).toLowerCase(), Number(t.progress ?? 0)]))
  // Every pack on the page asked about at once (each is cached for the loop below), not one after another.
  await Promise.all([...new Set(eps.filter((e) => e.fileIndex !== null).map((e) => rels.get(e.torrentId)).filter((r) => r?.is_pack).map((r) => r!.info_hash))].map((h) => engineFiles(h)))
  const out: (T & { fileProgress: number | null; inPack: boolean })[] = []
  for (const e of eps) {
    const rel = rels.get(e.torrentId)
    if (!rel) { out.push({ ...e, fileProgress: null, inPack: false }); continue }
    if (!rel.is_pack) {
      const p = whole.get(rel.info_hash.toLowerCase())
      // Seen whole before counts here as it does in the player (fileOnBox): an engine that is down, or re-checking the file,
      // made episodes that were on the box look as if they still had to be fetched.
      const here = (p !== undefined && p >= 1) || anyFileDone(e.torrentId)
      out.push({ ...e, fileProgress: here ? 1 : p ?? 0, onServer: here, inPack: false })
      continue
    }
    if (e.fileIndex === null) { out.push({ ...e, fileProgress: null, inPack: false }); continue } // a pack that could not be listed: leave as it was
    const files = await engineFiles(rel.info_hash)
    const f = files.find((x) => x.index === e.fileIndex)
    if (!f) { const here = !files.length && fileWasDone(e.torrentId, e.fileIndex); out.push({ ...e, fileProgress: here ? 1 : files.length ? 0 : null, onServer: here, inPack: files.length > 0 }); continue }
    const here = fileOnBox(e.torrentId, f)
    out.push({ ...e, fileProgress: here ? 1 : f.progress, onServer: here, inPack: f.priority <= 0 && !here })
  }
  return out
}
