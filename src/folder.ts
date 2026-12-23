import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { db, now } from './db.ts'
import { config } from './config.ts'
import { qb, type QbTorrent } from './qb.ts'
import { catalogChanged } from './seasons.ts'

/**
 * Flix and the Downloads folder stay in step. Flix puts its torrents straight into that folder (each torrent in its own named
 * folder, as qBittorrent does), takes over torrents of BTN releases it knows that were downloaded there by hand, and removes
 * only what it put there, leaving the folder clean. It never deletes a file it did not download or adopt.
 */

/** True when `dir` really sits under `root` -- and never when it is `root` itself or a `..` away from it. */
export const inside = (dir: string, root = config.downloadDir) => { const r = relative(root, dir); return !!r && !r.startsWith('..') && !r.startsWith(sep) && r !== '' }

/** True when a folder (and everything under it) holds no files at all. */
function hasNoFiles(dir: string): boolean {
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) return false
      if (!hasNoFiles(join(dir, e.name))) return false
    }
    return true
  } catch { return true }
}

/** True when a torrent's save path is the Downloads folder or a folder under it: the only place Flix takes a torrent over from. */
export const inDownloads = (savePath: string | undefined | null): boolean => {
  if (!savePath) return false
  const p = savePath.replace(/[\\/]+$/, '')
  return p === config.downloadDir.replace(/[\\/]+$/, '') || inside(p)
}

/** Drop the empty folders at `content` and above it, up to but never including the Downloads folder. True when nothing of it is left. */
function tidyUp(content: string): boolean {
  for (let dir = content; inside(dir); dir = dirname(dir)) {
    if (!existsSync(dir)) continue // already gone (a single file the engine deleted): look at the folder it was in
    try {
      if (!statSync(dir).isDirectory()) return false // a file still there: the engine has not deleted it (yet)
      if (!hasNoFiles(dir)) return false // something else lives here: not ours to remove
      rmSync(dir, { recursive: true, force: true })
    } catch { return false }
  }
  return true
}

/**
 * Folders still to tidy, with when the torrent was removed. qBittorrent deletes a torrent's files after its delete call has
 * returned, so the first look usually finds them still there; each sweep looks again for a while.
 */
const toTidy = new Map<string, number>()
const TIDY_FOR_MS = 30 * 60_000

/** After the engine deleted a torrent's files: drop the (empty) folders it leaves behind, up to but never including the Downloads folder. */
export function tidyAfterRemoval(t: Pick<QbTorrent, 'content_path' | 'save_path' | 'name'>) {
  const content = t.content_path || join(t.save_path, t.name)
  if (!inside(content)) return
  if (!tidyUp(content)) toTidy.set(content, Date.now())
}

/** Another look at folders whose files the engine was still deleting last time. */
export function retryTidy(at = Date.now()) {
  for (const [content, since] of toTidy) {
    if (tidyUp(content) || at - since > TIDY_FOR_MS) toTidy.delete(content)
  }
}

/**
 * Torrents Flix is putting into the engine right now. Between the add and the downloads row being written (that waits for
 * the torrent's file list) the folder sync would otherwise take Flix's own new download for one added by hand.
 */
const adding = new Set<string>()
export function addingNow(hash: string): () => void {
  const h = hash.toLowerCase()
  adding.add(h)
  return () => { adding.delete(h) }
}

/** The 40-hex folders earlier versions of Flix used (one per torrent) and any now-empty ones are removed once a torrent has been moved out. */
const HASH_DIR = /^[0-9a-f]{40}$/i
function removeEmptyHashDirs() {
  let names: string[] = []
  try { names = readdirSync(config.downloadDir) } catch { return }
  for (const n of names.filter((x) => HASH_DIR.test(x))) {
    const dir = join(config.downloadDir, n)
    try { if (statSync(dir).isDirectory() && hasNoFiles(dir)) rmSync(dir, { recursive: true, force: true }) } catch { /* leave it */ }
  }
}

const moveTried = new Map<string, number>()

/**
 * One pass: adopt, move old layouts into the Downloads folder, tidy. Cheap enough to run on every sweep. `listed` is the
 * engine's list when the caller already has it (the sweep does), so the whole list is not read twice a minute.
 */
export async function syncFolder(listed?: QbTorrent[]) {
  const all = listed ?? await qb.listAll()
  const dl = config.downloadDir
  const underDl = (t: QbTorrent) => inDownloads(t.save_path)

  // 1. Torrents of releases we know that are in the engine and in the Downloads folder but not managed by Flix: take them over.
  const active = new Set((db.prepare(`SELECT info_hash FROM downloads WHERE state = 'active'`).all() as { info_hash: string }[]).map((r) => r.info_hash.toLowerCase()))
  // Looked up only for a torrent Flix does not already have: this used to read the hash of every release there is, on every
  // sweep, to find that there was nothing to take over.
  const known = db.prepare('SELECT torrent_id, series_id FROM releases WHERE info_hash = ? COLLATE NOCASE LIMIT 1')
  for (const t of all) {
    const hash = t.hash.toLowerCase()
    if (active.has(hash) || adding.has(hash) || !underDl(t)) continue
    const rel = known.get(hash) as { torrent_id: number; series_id: number | null } | undefined
    if (!rel) continue
    const torrentId = rel.torrent_id
    db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at, origin) VALUES (?,?, 'active', ?, 'adopted')
      ON CONFLICT(torrent_id) DO UPDATE SET state='active', removed_at=NULL, remove_reason=NULL, origin='adopted'`).run(torrentId, hash, now())
    await qb.addTags(t.hash, 'flix').catch(() => {})
    catalogChanged([rel.series_id])
    console.log(`[folder] took over ${t.name} from the Downloads folder`)
  }

  // 2. Old layout: <Downloads>/<hash>/... becomes <Downloads>/... (only for torrents nobody has touched in the last half hour, since moving interrupts reading).
  const quiet = (hash: string) => !db.prepare(`SELECT 1 FROM interests i JOIN releases r ON r.torrent_id = i.torrent_id WHERE lower(r.info_hash) = ? AND i.updated_at > ?`).get(hash, now() - 1800)
  for (const t of all) {
    const hash = t.hash.toLowerCase()
    if (!active.has(hash) || t.save_path.replace(/[\\/]+$/, '') !== join(dl, t.hash) && t.save_path.replace(/[\\/]+$/, '') !== join(dl, hash)) continue
    if ((moveTried.get(hash) ?? 0) > Date.now() - 6 * 3600_000 || !quiet(hash)) continue
    moveTried.set(hash, Date.now())
    await qb.setLocation(t.hash, dl).catch((e) => console.warn(`[folder] could not move ${t.name}: ${e.message}`))
  }

  // 3. Empty leftovers of the old layout, and folders of removed torrents the engine had not finished deleting last time.
  removeEmptyHashDirs()
  retryTidy()
}
