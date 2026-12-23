import { join } from 'node:path'
import { cpus, loadavg } from 'node:os'
import { markFileDone } from './wanted.ts'
import { db } from './db.ts'
import { fileInfo } from './streaming.ts'
import { hlsBusy, keyframes, playingNow, probe } from './transcode.ts'
import { offlineReadyPath } from './offline.ts'
import { buildSprite, spriteMeta } from './sprites.ts'
import { creditsNeedsWork, measureCredits, saveCredits } from './credits.ts'
import { measureSegments, segmentsNeedWork, segmentsRow } from './segments.ts'
import { introDbFor } from './introdb.ts'
import { diag } from './diag.ts'

/**
 * What a finished episode gets once, in the background, so playing it never has to work anything out: the pictures over
 * the seek bar, where its credits begin, and (for a file that plays as a playlist) where its keyframes are.
 *
 * This is the pass 0.3.45 deleted because it took the box over: a whole-file decode for the sheet and a decode of the last
 * quarter for the credits, which together left nothing to serve the app with. It comes back cheap: both decode keyframes
 * only (a small fraction of the frames, and of the work), on one thread, at the lowest CPU and disk priority, one file at
 * a time, and not at all while the box is busy. The keyframe list is a read of the file with nothing decoded.
 *
 * Nothing tells the server when qBittorrent finishes a file, so "has it finished?" is asked on a slow timer. Never on a
 * seek or a play: the request path only reads what this has already written.
 */
const tried = new Map<string, number>()
let busy = false
/** How many episodes are measured for credits in one pass; the pass runs every few minutes, so a library fills in over hours. */
const CREDITS_PER_PASS = 4

/** How many episodes are compared with others of their season in one pass (intro and credits by shared sound). */
const SEGMENTS_PER_PASS = 3
/** How many other episodes each one is compared with: one is enough when it shares both; three settle a disagreement. */
const MAX_PARTNERS = 3

/**
 * The box is doing something else: leave it alone and try on the next pass. The load average alone missed the case that
 * matters most (I17): a direct play costs almost no CPU, so the load stayed low while this pass read whole files off the
 * same USB drive the episode on screen was being read from. Anything playing or converting now counts as busy.
 */
const tooBusy = () => loadavg()[0] > Math.max(1, cpus().length * 0.6) || playingNow() || hlsBusy()

/**
 * Files with no other finished episode of their season to be compared with yet, and when to look again. Such a file was
 * looked at again every three minutes for ever, a database walk and an engine question for each (I54): the wait doubles
 * from a quarter of an hour, up to six hours.
 */
const lonely = new Map<string, { until: number; wait: number }>()
const LONELY_FIRST_MS = 15 * 60_000, LONELY_MAX_MS = 6 * 3600_000
/** Files whose credits a better source already gives (TheIntroDB, or the shared sound): no decode is spent on them (I54). */
const creditsKnown = new Set<string>()
const creditsElsewhere = (t: number, f: number, duration?: number) =>
  segmentsRow(t, f)?.creditsAt != null || (!!duration && introDbFor(t, f, duration)?.creditsAt != null)

export async function planExtras() {
  if (busy) return
  busy = true
  try {
    // Only what is on the box. What somebody watched outlives its download, and going through all of it asked the engine about
    // shows long gone every few minutes -- and looking at a sheet marks it as used, so theirs were never cleaned up.
    const rows = db.prepare(`SELECT DISTINCT i.torrent_id, i.file_index FROM interests i JOIN downloads d ON d.torrent_id = i.torrent_id AND d.state = 'active'
      WHERE NOT EXISTS (SELECT 1 FROM pack_trimmed p WHERE p.torrent_id = i.torrent_id AND p.file_index = i.file_index)`).all() as { torrent_id: number; file_index: number }[]
    let creditsDone = 0, segmentsDone = 0
    for (const r of rows) {
      if (tooBusy()) return
      const t = r.torrent_id, f = r.file_index, key = `${t}:${f}`
      if ((tried.get(key) ?? 0) >= 2) continue // a file ffmpeg cannot read is not worth a third go
      const wantSprite = !spriteMeta(t, f)
      let wantCredits = creditsDone < CREDITS_PER_PASS && !creditsKnown.has(key) && creditsNeedsWork(t, f)
      if (wantCredits && creditsElsewhere(t, f)) { creditsKnown.add(key); wantCredits = false }
      const wantSegments = segmentsDone < SEGMENTS_PER_PASS && (lonely.get(key)?.until ?? 0) <= Date.now() && segmentsNeedWork(t, f)
      if (!wantSprite && !wantCredits && !wantSegments) continue
      const fi = await fileInfo(t, f).catch(() => null)
      if (!fi || fi.file.progress < 1) continue // still arriving: next pass
      markFileDone(t, f)
      const source = join(fi.layout.savePath, fi.file.name)
      const p = await probe(t, f, { complete: true, source, savePath: fi.layout.savePath }).catch(() => null) // one probe answers every job
      if (!p?.duration) { tried.set(key, (tried.get(key) ?? 0) + 1); continue }
      // Read before anything decodes: a playlist cut on these is what makes a copied picture seekable at once. Niced, like
      // everything else in this pass (I17).
      if (!p.direct) await keyframes(t, f, source, (p.startTime ?? 0) + p.duration, true)
      let ok = true
      if (wantSprite) {
        const sheet = await buildSprite(t, f, offlineReadyPath(t, f) ?? source, p.duration)
        if (!sheet) { ok = false; diag('extras', 'no seek pictures for this file', { torrentId: t, fileIndex: f }) }
      }
      // The shared sound first: where it finds the credits, the black-picture decode below is not needed at all.
      if (wantSegments && !tooBusy()) {
        const partners = await partnersOf(t, f)
        // The first episode of a season to finish has nobody to be compared with yet: it waits, untried, for the second,
        // and is looked at again less and less often while it waits.
        if (partners.length) {
          lonely.delete(key)
          segmentsDone++
          await measureSegments({ t, f, source, duration: p.duration }, partners)
        } else {
          const wait = Math.min(LONELY_MAX_MS, (lonely.get(key)?.wait ?? LONELY_FIRST_MS / 2) * 2)
          lonely.set(key, { until: Date.now() + wait, wait })
          if (lonely.size > 2000) lonely.delete(lonely.keys().next().value!)
        }
      }
      if (wantCredits && creditsElsewhere(t, f, p.duration)) { creditsKnown.add(key); wantCredits = false }
      if (wantCredits && !tooBusy()) {
        creditsDone++
        const at = await measureCredits(source, p.duration)
        saveCredits(t, f, at, p.duration)
      }
      if (!ok) tried.set(key, (tried.get(key) ?? 0) + 1)
    }
  } finally { busy = false }
}

/**
 * Other finished episodes of the same show and season, to be compared with this one: the NEAREST episodes first -- the one
 * before, then the one after, then outwards -- because a show that shortens its title sequence mid-season, or changes its
 * closing music, still matches its neighbours. Among episodes as near, a file of the same release (a season pack's other
 * episodes share its encode) before one from another release.
 */
async function partnersOf(t: number, f: number): Promise<Array<{ t: number; f: number; source: string; duration: number }>> {
  const me = db.prepare(`SELECT r.series_id, COALESCE(pf.season, r.season) AS season, COALESCE(pf.episode, r.episode) AS episode FROM releases r
    LEFT JOIN pack_files pf ON pf.torrent_id = r.torrent_id AND pf.idx = ? WHERE r.torrent_id = ?`).get(f, t) as { series_id: number | null; season: number | null; episode: number | null } | undefined
  if (!me?.series_id) return []
  type C = { t: number; f: number; episode: number | null; same: number }
  const siblings = db.prepare('SELECT torrent_id AS t, idx AS f, episode, 1 AS same FROM pack_files WHERE torrent_id = ? AND idx != ? AND (season IS ? OR ? IS NULL)').all(t, f, me.season, me.season) as C[]
  const others = db.prepare(`SELECT DISTINCT i.torrent_id AS t, i.file_index AS f, COALESCE(pf.episode, r.episode) AS episode, 0 AS same FROM interests i JOIN releases r ON r.torrent_id = i.torrent_id
    LEFT JOIN pack_files pf ON pf.torrent_id = i.torrent_id AND pf.idx = i.file_index
    WHERE r.series_id = ? AND COALESCE(pf.season, r.season) IS ? AND NOT (i.torrent_id = ? AND i.file_index = ?)`).all(me.series_id, me.season, t, f) as C[]
  const out: Array<{ t: number; f: number; source: string; duration: number }> = []
  const seen = new Set<string>()
  for (const c of nearestFirst(me.episode, [...siblings, ...others])) {
    if (out.length >= MAX_PARTNERS) break
    const key = `${c.t}:${c.f}`
    if (seen.has(key)) continue
    seen.add(key)
    const fi = await fileInfo(c.t, c.f).catch(() => null)
    if (!fi || fi.file.progress < 1 || !/\.(mkv|mp4|m4v|avi|ts|webm)$/i.test(fi.file.name)) continue
    const source = join(fi.layout.savePath, fi.file.name)
    const p = await probe(c.t, c.f, { complete: true, source, savePath: fi.layout.savePath }).catch(() => null)
    if (p?.duration) out.push({ t: c.t, f: c.f, source, duration: p.duration })
  }
  return out
}

/** Episodes in the order they are worth comparing with episode `mine`: the one before, the one after, the one before that,
    and so on; the same release first where two are as near; episodes with no number last. Exported for its test. */
export function nearestFirst<T extends { episode: number | null; same: number }>(mine: number | null, xs: T[]): T[] {
  const dist = (x: T) => (mine == null || x.episode == null ? 1e6 : Math.abs(x.episode - mine) * 2 - (x.episode < mine ? 1 : 0))
  return [...xs].sort((a, b) => dist(a) - dist(b) || b.same - a.same)
}

export function startExtrasPlanner() {
  setTimeout(() => void planExtras().catch(() => {}), 60_000).unref()
  setInterval(() => void planExtras().catch(() => {}), 3 * 60_000).unref()
}
