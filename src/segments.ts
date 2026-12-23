import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { db, now } from './db.ts'
import { lowPriority } from './sprites.ts'

/**
 * Where an episode's intro and end credits are, found by what episodes of the same season SHARE.
 *
 * A show's title sequence and its end-credits music are the same few minutes of sound in every episode; nothing else in
 * an episode is. So the opening and closing stretches of each finished file are fingerprinted once (ffmpeg's chromaprint:
 * one 32-bit value per ~0.124 s of sound, robust to a different encode of the same audio), and two episodes are compared:
 * the longest run where their fingerprints agree, at one fixed offset between them, is the part they have in common.
 * Near the start, that is the intro; near the end, the credits. This is what makes "Skip intro" possible at all, and it is
 * what the black-picture test in credits.ts could not do: it took a fade to black before the last scene for the credits,
 * and missed credits whose text kept the picture from being black.
 *
 * All of it runs in the background pass (extras.ts), at the lowest priority, on finished files only. Fingerprints are kept
 * (`audio_print`), so each file is decoded once however many episodes it is compared with; what was found is kept per
 * file (`segment_marker`) and read by /info.
 */

/** Seconds of sound per fingerprint value: chromaprint's default algorithm hops 4096/3 samples at 11025 Hz. */
export const PRINT_STEP = 4096 / 3 / 11025
/** Two values this close (bits that differ, of 32) are the same moment of sound heard through two encodes. */
const SAME_BITS = 6
/** Agreement may break for this long (a sound effect over the theme, a cut in one encode) and still be one run. */
const GAP_S = 3.5
/** Inside a title sequence the break can be longer: a quiet beat between the cold open's sting and the theme, a title card
    held in silence, a bar where the music drops out. With the 3.5 s above, the run ended at the first such beat and Skip
    intro landed partway through the intro. Both episodes still have to share the sound on each side of the break at the
    same offset, so this never reaches into the episode itself. */
const INTRO_GAP_S = 10
/** Bumped whenever what is measured changes, so files measured the old way are measured again. */
const SEG_ALGO = 2
/** Each fingerprint value describes a little of the sound AFTER its own moment (chromaprint's filters look ahead), so a
    shared stretch reads about a second early at both ends; measured on test files with the theme at a known second. */
export const PRINT_LEAD_S = 1.0
/** Shared sound shorter than this is a logo sting or a jingle, not an intro or credits. */
export const MIN_SHARED_S = 15
/** The intro is looked for in the first part of an episode, the credits in the last. */
export const HEAD = { share: 0.3, max: 600 }
export const TAIL = { share: 0.4, max: 600 }
/** An intro longer than this is not one (a recap shared by two episodes, say). */
const MAX_INTRO_S = 180

const TIMEOUT_MS = 4 * 60_000

/** A stretch of an episode, in seconds. */
export type Span = { start: number; end: number }

/** What ffmpeg says when the file has no sound track to fingerprint: a real answer, kept, unlike a failure. */
const NO_SOUND = /matches no streams|does not contain any stream|no audio/i

/**
 * The chromaprint values of `dur` seconds of the file's first audio track from `from`. null: the file has no usable sound
 * (no track, or one that comes out empty). undefined: it could not be read this time -- a timeout on a busy box, a file
 * not there, an ffmpeg that failed -- which says nothing about the file and must not be remembered as "no sound" (B98).
 */
export function printOf(source: string, from: number, dur: number): Promise<Uint32Array | null | undefined> {
  if (!existsSync(source)) return Promise.resolve(undefined)
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-threads', '1', '-ss', String(Math.max(0, Math.floor(from))), '-t', String(Math.ceil(dur)),
    '-i', source, '-map', '0:a:0', '-vn', '-ac', '1', '-f', 'chromaprint', '-fp_format', 'raw', '-']
  return new Promise((resolve) => {
    const proc = spawn(...lowPriority(args), { stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    let said = ''
    let done = false
    const finish = (v: Uint32Array | null | undefined) => { if (done) return; done = true; clearTimeout(timer); try { proc.kill('SIGKILL') } catch { /* gone */ } resolve(v) }
    const timer = setTimeout(() => finish(undefined), TIMEOUT_MS)
    proc.stdout!.on('data', (d: Buffer) => chunks.push(d))
    proc.stderr!.on('data', (d: Buffer) => { said = (said + String(d)).slice(-2000) })
    proc.on('error', () => finish(undefined))
    proc.on('close', (code) => {
      if (code !== 0) return finish(NO_SOUND.test(said) ? null : undefined)
      const buf = Buffer.concat(chunks)
      const out = new Uint32Array(Math.floor(buf.length / 4))
      for (let i = 0; i < out.length; i++) out[i] = buf.readUInt32LE(i * 4)
      finish(out.length ? out : null)
    })
  })
}

const popcount = (x: number) => { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24 }

/**
 * The longest stretch two fingerprints share, as positions in each (values, not seconds), or null when they share nothing
 * of MIN_SHARED_S. Candidate offsets come from values that are exactly equal in both (cheap, and plentiful wherever the
 * sound really is the same); at each of the best few, the values are compared bit by bit and the longest run of agreement,
 * allowing short breaks, wins.
 */
export function sharedRun(a: Uint32Array, b: Uint32Array, gapS = GAP_S): { a: [number, number]; b: [number, number] } | null {
  if (!a.length || !b.length) return null
  const where = new Map<number, number[]>()
  for (let j = 0; j < b.length; j++) { const l = where.get(b[j]); if (l) { if (l.length < 64) l.push(j) } else where.set(b[j], [j]) }
  const votes = new Map<number, number>()
  for (let i = 0; i < a.length; i++) for (const j of where.get(a[i]) ?? []) votes.set(j - i, (votes.get(j - i) ?? 0) + 1)
  const shifts = [...votes].filter(([, n]) => n >= 3).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([s]) => s)
  const gap = Math.round(gapS / PRINT_STEP), min = Math.round(MIN_SHARED_S / PRINT_STEP)
  let best: { a: [number, number]; b: [number, number] } | null = null
  const EDGE = 16 // ~2 s: a run's ends are moved in to where agreement is dense, not left on a stray chance match
  for (const s of new Set(shifts.flatMap((x) => [x - 1, x, x + 1]))) {
    const lo = Math.max(0, -s), hi = Math.min(a.length, b.length - s)
    if (hi - lo < min) continue
    const good = new Uint8Array(a.length)
    // Silence fingerprints as one value over and over, and two silences agree perfectly: a held value is never agreement.
    for (let i = lo; i < hi; i++) good[i] = popcount(a[i] ^ b[i + s]) <= SAME_BITS && !(a[i] === a[i - 1] && a[i] === a[i + 1]) ? 1 : 0
    const dense = (i: number, dir: 1 | -1) => { let n = 0; for (let k = 0; k < EDGE; k++) n += good[i + dir * k] ?? 0; return n >= EDGE / 2 }
    let runStart = -1, lastGood = -1
    const close = () => {
      if (runStart < 0) return
      let st = runStart, en = lastGood
      while (st < en && !(good[st] && dense(st, 1))) st++
      while (en > st && !(good[en] && dense(en, -1))) en--
      const len = en - st + 1
      if (len >= min && (!best || len > best.a[1] - best.a[0])) best = { a: [st, en + 1], b: [st + s, en + 1 + s] }
      runStart = -1
    }
    for (let i = lo; i < hi; i++) {
      if (!good[i]) { if (runStart >= 0 && i - lastGood > gap) close(); continue }
      if (runStart < 0) runStart = i
      lastGood = i
    }
    close()
  }
  return best
}

/** Where the head and tail windows of an episode of `duration` seconds start, and how long they are. */
export const headWindow = (duration: number) => ({ from: 0, dur: Math.min(HEAD.max, duration * HEAD.share) })
export const tailWindow = (duration: number) => { const dur = Math.min(TAIL.max, duration * TAIL.share); return { from: Math.max(0, duration - dur), dur } }

/** The intro in episode A, from its head print and another episode's: null unless it is a plausible title sequence. */
export function introFrom(a: Uint32Array, b: Uint32Array): Span | null {
  const r = sharedRun(a, b, INTRO_GAP_S)
  if (!r) return null
  const start = r.a[0] * PRINT_STEP + PRINT_LEAD_S, end = r.a[1] * PRINT_STEP + PRINT_LEAD_S
  if (end - start > MAX_INTRO_S) return null
  return { start: Math.round(start * 10) / 10, end: Math.round(end * 10) / 10 }
}

/** Where the credits begin in episode A (seconds of the file), from its tail print and another episode's. */
export function creditsFrom(a: Uint32Array, b: Uint32Array, duration: number): number | null {
  const r = sharedRun(a, b)
  if (!r) return null
  const at = tailWindow(duration).from + r.a[0] * PRINT_STEP + PRINT_LEAD_S
  if (at < 0.55 * duration || at > duration - MIN_SHARED_S) return null
  return Math.round(at)
}

// ---- remembered --------------------------------------------------------------------------------------------------------

db.exec(`CREATE TABLE IF NOT EXISTS audio_print (
  torrent_id INTEGER NOT NULL, file_index INTEGER NOT NULL, part TEXT NOT NULL,
  start REAL NOT NULL, duration REAL NOT NULL, data BLOB, made_at INTEGER NOT NULL,
  PRIMARY KEY (torrent_id, file_index, part)
)`)
db.exec(`CREATE TABLE IF NOT EXISTS segment_marker (
  torrent_id INTEGER NOT NULL, file_index INTEGER NOT NULL, duration REAL NOT NULL,
  intro_start REAL, intro_end REAL, credits_at REAL, partners INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, made_at INTEGER NOT NULL,
  PRIMARY KEY (torrent_id, file_index)
)`)
try { db.exec('ALTER TABLE segment_marker ADD COLUMN algo INTEGER NOT NULL DEFAULT 1') } catch { /* already there */ }
// Before B98 a print that timed out was kept as "no sound" for good. The first start with this column forgets those rows
// once, so each such file is fingerprinted again; a file that really has no sound is found to have none again, and kept.
try { db.exec('ALTER TABLE audio_print ADD COLUMN v2 INTEGER NOT NULL DEFAULT 0'); db.exec('DELETE FROM audio_print WHERE data IS NULL') } catch { /* done already */ }

/** A file's kept print for one part ('head' or 'tail'), made now if it never was. Null when the file has no usable sound,
    undefined when it could not be read just now: nothing is kept then, and a later pass asks again. */
export async function storedPrint(t: number, f: number, part: 'head' | 'tail', source: string, duration: number): Promise<Uint32Array | null | undefined> {
  const row = db.prepare('SELECT data, duration FROM audio_print WHERE torrent_id = ? AND file_index = ? AND part = ?').get(t, f, part) as any
  if (row && Math.abs(Number(row.duration) - duration) <= Math.max(3, duration * 0.02)) {
    if (!row.data) return null
    const b = Buffer.from(row.data as Uint8Array)
    return new Uint32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length - (b.length % 4)))
  }
  const w = part === 'head' ? headWindow(duration) : tailWindow(duration)
  const p = await printOf(source, w.from, w.dur)
  if (p === undefined) return undefined
  db.prepare('INSERT OR REPLACE INTO audio_print (torrent_id, file_index, part, start, duration, data, made_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(t, f, part, w.from, duration, p ? Buffer.from(p.buffer, p.byteOffset, p.byteLength) : null, now())
  return p
}

export type Segments = { intro: Span | null; creditsAt: number | null; partners: number; tries: number; duration: number; algo: number }

/** What is known for a file, or null when it has not been compared with any other episode yet. */
export function segmentsRow(t: number, f: number): Segments | null {
  try {
    const r = db.prepare('SELECT * FROM segment_marker WHERE torrent_id = ? AND file_index = ?').get(t, f) as any
    if (!r) return null
    return { intro: r.intro_start != null && r.intro_end != null ? { start: r.intro_start, end: r.intro_end } : null, creditsAt: r.credits_at ?? null, partners: r.partners, tries: r.tries, duration: r.duration, algo: r.algo ?? 1 }
  } catch { return null }
}

export function saveSegments(t: number, f: number, s: { intro: Span | null; creditsAt: number | null; partners: number; duration: number }) {
  const was = segmentsRow(t, f)
  // A file measured the old way starts its count of goes again.
  const tries = (was && was.algo === SEG_ALGO ? was.tries : 0) + 1
  db.prepare(`INSERT OR REPLACE INTO segment_marker (torrent_id, file_index, duration, intro_start, intro_end, credits_at, partners, tries, made_at, algo)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(t, f, Math.round(s.duration), s.intro?.start ?? null, s.intro?.end ?? null, s.creditsAt, s.partners, tries, now(), SEG_ALGO)
}

/**
 * Whether a file still wants comparing: never compared, or compared with too few other episodes to have found both parts
 * (the first episode of a season to finish has nothing to be compared with until the second does). Three goes at most.
 */
export function segmentsNeedWork(t: number, f: number): boolean {
  const r = segmentsRow(t, f)
  if (!r || r.algo !== SEG_ALGO) return true
  if (r.intro && r.creditsAt != null) return false
  return r.tries < 3 && r.partners < 3
}

/** The playing file's markers for /info, kept only while they still fit its runtime. */
export function segmentsFor(t: number, f: number, duration: number): { intro: Span | null; creditsAt: number | null } {
  const r = segmentsRow(t, f)
  if (!r || !Number.isFinite(duration) || duration <= 0) return { intro: null, creditsAt: null }
  if (Math.abs(r.duration - duration) > Math.max(3, duration * 0.02)) return { intro: null, creditsAt: null }
  const intro = r.intro && r.intro.end > r.intro.start && r.intro.end < duration * 0.5 ? r.intro : null
  const creditsAt = r.creditsAt != null && r.creditsAt >= 0.55 * duration && r.creditsAt <= duration - 3 ? r.creditsAt : null
  return { intro, creditsAt }
}

/**
 * Compare one finished file with other finished episodes of its season (`partners`: each a way to get that episode's
 * prints). Every partner that shares an intro or credits with it gives an answer; where several do, the one most of them
 * agree with (to within a couple of seconds) is kept, else the longest. Saved, and returned.
 */
export async function measureSegments(self: { t: number; f: number; source: string; duration: number },
  partners: Array<{ t: number; f: number; source: string; duration: number }>): Promise<Segments> {
  const head = await storedPrint(self.t, self.f, 'head', self.source, self.duration)
  const tail = await storedPrint(self.t, self.f, 'tail', self.source, self.duration)
  // This file could not be read just now: nothing is saved, so the try is not used up and the next pass asks again (B98).
  if (head === undefined || tail === undefined) {
    const was = segmentsRow(self.t, self.f)
    return { intro: was?.intro ?? null, creditsAt: was?.creditsAt ?? null, partners: was?.partners ?? 0, tries: was?.tries ?? 0, duration: self.duration, algo: was?.algo ?? SEG_ALGO }
  }
  const intros: Span[] = [], credits: number[] = []
  let compared = 0
  for (const p of partners) {
    const ph = head ? await storedPrint(p.t, p.f, 'head', p.source, p.duration) : null
    const pt = tail ? await storedPrint(p.t, p.f, 'tail', p.source, p.duration) : null
    if (!ph && !pt) continue
    compared++
    const i = head && ph ? introFrom(head, ph) : null
    if (i) intros.push(i)
    const c = tail && pt ? creditsFrom(tail, pt, self.duration) : null
    if (c != null) credits.push(c)
  }
  const intro = introAgreed(intros)
  const creditsAt = pickAgreed(credits, (x) => x, () => 0)
  const out = { intro, creditsAt, partners: compared, duration: self.duration }
  saveSegments(self.t, self.f, out)
  return { ...out, tries: (segmentsRow(self.t, self.f)?.tries ?? 1), algo: SEG_ALGO }
}

/**
 * The intro most comparisons agree on, running to the latest end any of those agreeing comparisons found. A comparison
 * that found less of it (the shared sound broke off early in that pair) is the one that is short, not the one that went
 * on: two episodes only share what is really the same in both, so the longer answer is still the title sequence.
 */
export function introAgreed(xs: Span[]): Span | null {
  const best = pickAgreed(xs, (x) => x.start, (x) => x.end - x.start)
  if (!best) return null
  const end = Math.max(...xs.filter((y) => Math.abs(y.start - best.start) <= 2 && y.end - best.start <= MAX_INTRO_S).map((y) => y.end), best.end)
  return { start: best.start, end }
}

/** The answer most of the others agree with (within 2 s of where it starts); ties go to the longest, then the earliest. */
export function pickAgreed<T>(xs: T[], at: (x: T) => number, len: (x: T) => number): T | null {
  if (!xs.length) return null
  const score = (x: T) => xs.filter((y) => Math.abs(at(y) - at(x)) <= 2).length
  return [...xs].sort((p, q) => score(q) - score(p) || len(q) - len(p) || at(p) - at(q))[0]
}
