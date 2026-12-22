// Intro and credits found by the sound episodes of one season share (src/segments.ts). The matcher is tested on made-up
// fingerprints, where the right answer is known exactly; then the whole thing runs through the real ffmpeg on two made-up
// "episodes" that carry the same theme and the same closing music at different seconds, with different sound around them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const tmp = mkdtempSync(join(tmpdir(), 'flix-segments-'))
process.env.DB_PATH = join(tmp, 'flix.db')
process.env.DATA_DIR = join(tmp, 'data')
process.env.LOG_LEVEL = 'silent'

const { sharedRun, introFrom, introAgreed, creditsFrom, pickAgreed, measureSegments, segmentsFor, segmentsNeedWork, PRINT_STEP, tailWindow } = await import('../src/segments.ts')

/** A repeatable stream of 32-bit values: what fingerprints of unrelated sound look like to the matcher. */
function noise(n: number, seed: number) {
  const out = new Uint32Array(n)
  let x = seed >>> 0 || 1
  for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x }
  return out
}
/** The same sound heard through another encode: a few bits of each value flipped. */
function blur(a: Uint32Array, seed: number) {
  const r = noise(a.length, seed)
  return a.map((v, i) => v ^ (1 << (r[i] % 32)) ^ (r[i] % 3 === 0 ? 1 << ((r[i] >>> 8) % 32) : 0))
}
const sec = (s: number) => Math.round(s / PRINT_STEP)

test('the shared stretch is found at its own place in each episode, through a different encode', () => {
  const theme = noise(sec(40), 7)
  const a = new Uint32Array([...noise(sec(30), 1), ...theme, ...noise(sec(60), 2)])
  const b = new Uint32Array([...noise(sec(55), 3), ...blur(theme, 9), ...noise(sec(20), 4)])
  const r = sharedRun(a, b)!
  assert.ok(r, 'found')
  assert.ok(Math.abs(r.a[0] - sec(30)) <= 2 && Math.abs(r.a[1] - sec(70)) <= 2, `in A: ${r.a}`)
  assert.ok(Math.abs(r.b[0] - sec(55)) <= 2, `in B: ${r.b}`)
})

test('nothing in common is nothing found, and a jingle is too short to be an intro', () => {
  assert.equal(sharedRun(noise(sec(120), 1), noise(sec(120), 2)), null)
  const sting = noise(sec(6), 5)
  assert.equal(sharedRun(new Uint32Array([...noise(sec(20), 1), ...sting, ...noise(sec(20), 2)]), new Uint32Array([...sting, ...noise(sec(40), 3)])), null)
})

test('two silences are not a shared intro', () => {
  // Silence fingerprints as one value held; two episodes that both open on it agree perfectly, and must not count.
  const hush = new Uint32Array(sec(30)).fill(0x12345678)
  assert.equal(sharedRun(new Uint32Array([...hush, ...noise(sec(60), 1)]), new Uint32Array([...hush, ...noise(sec(60), 2)])), null)
})

test('an intro is a plausible title sequence; credits are near the end', () => {
  const theme = noise(sec(50), 7)
  const head = new Uint32Array([...noise(sec(20), 1), ...theme, ...noise(sec(30), 2)])
  const other = new Uint32Array([...noise(sec(40), 3), ...theme, ...noise(sec(10), 4)])
  const i = introFrom(head, other)!
  assert.ok(Math.abs(i.start - 21) <= 1 && Math.abs(i.end - 71) <= 1, JSON.stringify(i))
  // A shared stretch four minutes long is not a title sequence (two episodes sharing a recap, say).
  const long = noise(sec(240), 8)
  assert.equal(introFrom(new Uint32Array([...long, ...noise(sec(20), 1)]), new Uint32Array([...noise(sec(5), 2), ...long])), null)
  // Credits: the closing music begins 90 s before the end of a 1320 s episode.
  const dur = 1320, w = tailWindow(dur)
  const music = noise(sec(80), 11)
  const tail = new Uint32Array([...noise(sec(w.dur - 90), 12), ...music, ...noise(sec(10), 13)])
  const tail2 = new Uint32Array([...noise(sec(w.dur - 120), 14), ...music, ...noise(sec(40), 15)])
  const c = creditsFrom(tail, tail2, dur)!
  assert.ok(Math.abs(c - (dur - 90 + 1)) <= 1, `credits at ${c}`)
})

test('a quiet beat inside the title sequence does not cut the intro short', () => {
  // The theme, six seconds of silence (a held value, never agreement), then the rest of the theme.
  const one = noise(sec(25), 7), two = noise(sec(20), 8), hush = new Uint32Array(sec(6)).fill(0x2468ace0)
  const head = new Uint32Array([...noise(sec(20), 1), ...one, ...hush, ...two, ...noise(sec(30), 2)])
  const other = new Uint32Array([...noise(sec(40), 3), ...blur(one, 5), ...hush, ...blur(two, 6), ...noise(sec(10), 4)])
  const i = introFrom(head, other)!
  assert.ok(Math.abs(i.start - 21) <= 1 && Math.abs(i.end - 72) <= 1, 'the whole of it: ' + JSON.stringify(i))
})

test('of the comparisons that agree where the intro starts, the intro runs to the latest end any of them found', () => {
  assert.deepEqual(introAgreed([{ start: 10, end: 40 }, { start: 11, end: 62 }, { start: 10, end: 45 }, { start: 300, end: 330 }]), { start: 11, end: 62 })
  assert.equal(introAgreed([]), null)
})

test('where episodes disagree, the answer most of them give wins', () => {
  // Three agree to within a second (the fourth is a stray): of those, the earliest -- the credits start no later than that.
  assert.equal(pickAgreed([1300, 1240, 1301, 1299], (x) => x, () => 0), 1299)
  const spans = [{ start: 10, end: 60 }, { start: 200, end: 290 }, { start: 11, end: 61 }]
  assert.deepEqual(pickAgreed(spans, (x) => x.start, (x) => x.end - x.start), { start: 10, end: 60 })
})

// ---- through ffmpeg ------------------------------------------------------------------------------------------------

const hasPrint = (() => { try { return execFileSync('ffmpeg', ['-hide_banner', '-buildconf'], { encoding: 'utf8' }).includes('chromaprint') } catch { return false } })()

/** A short tune made of stepped tones, distinct per (base, step, rate): sound with the structure a fingerprint keys on. */
const tune = (base: number, step: number, rate: number, d: number) => `aevalsrc='0.35*sin(2*PI*(${base}+${step}*floor(mod(t*${rate},7)))*t)+0.2*sin(2*PI*(${base * 2 + 37}+${step}*floor(mod(t*${rate + 2},5)))*t)':s=22050:d=${d}`
/** An "episode": filler, the theme, filler, the closing music, filler -- each a lavfi source, joined and encoded once. */
function episode(path: string, parts: string[], codec: string[]) {
  const inputs = parts.flatMap((p) => ['-f', 'lavfi', '-i', p])
  const join = parts.map((_, i) => `[${i}:a]`).join('') + `concat=n=${parts.length}:v=0:a=1[o]`
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...inputs, '-filter_complex', join, '-map', '[o]', '-ac', '1', ...codec, '-y', path])
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path], { encoding: 'utf8' }))
}

test('through ffmpeg: two episodes find their intro and credits to within a second, across two encodes', { skip: hasPrint ? false : 'needs an ffmpeg with chromaprint' }, async () => {
  const theme = tune(220, 110, 3, 30), closing = tune(180, 90, 2, 40)
  const A = join(tmp, 'a.mkv'), B = join(tmp, 'b.mkv')
  // Long enough that the opening 30% (where an intro is looked for) holds the whole theme, as any real episode's does.
  // A: theme at 25 s, closing music at 25+30+220 = 275 s.  B: theme at 40 s, closing music at 40+30+200 = 270 s.
  const da = episode(A, [tune(150, 30, 4, 25), theme, tune(300, 40, 7, 220), closing, tune(170, 25, 5, 8)], ['-c:a', 'aac', '-b:a', '128k'])
  const db = episode(B, [tune(140, 35, 3, 40), theme, tune(260, 60, 6, 200), closing, tune(190, 20, 2, 6)], ['-c:a', 'libopus', '-b:a', '48k'])
  const a = await measureSegments({ t: 1, f: 0, source: A, duration: da }, [{ t: 2, f: 0, source: B, duration: db }])
  const b = await measureSegments({ t: 2, f: 0, source: B, duration: db }, [{ t: 1, f: 0, source: A, duration: da }])
  assert.ok(a.intro && Math.abs(a.intro.start - 25) <= 1 && Math.abs(a.intro.end - 55) <= 1, `A intro ${JSON.stringify(a.intro)}`)
  assert.ok(b.intro && Math.abs(b.intro.start - 40) <= 1 && Math.abs(b.intro.end - 70) <= 1, `B intro ${JSON.stringify(b.intro)}`)
  assert.ok(a.creditsAt != null && Math.abs(a.creditsAt - 275) <= 1, `A credits ${a.creditsAt}`)
  assert.ok(b.creditsAt != null && Math.abs(b.creditsAt - 270) <= 1, `B credits ${b.creditsAt}`)
  // Kept, and served for the file's own runtime only.
  assert.deepEqual(segmentsFor(1, 0, da).intro, a.intro)
  assert.equal(segmentsFor(1, 0, da).creditsAt, a.creditsAt)
  assert.equal(segmentsFor(1, 0, da + 60).creditsAt, null, 'a file whose length changed is not trusted with old markers')
  assert.equal(segmentsNeedWork(1, 0), false, 'found both: not compared again')
})

test('an episode is compared with its neighbours first: the one before, then the one after, then outwards', async () => {
  const { nearestFirst } = await import('../src/extras.ts')
  // Episode 4, with 5 not on the box yet: 3 (just before), then 2, then 6, 1, 7 -- by distance, the earlier of two as near.
  const eps = [1, 2, 3, 6, 7, null].map((episode, i) => ({ episode, same: i % 2, id: i }))
  assert.deepEqual(nearestFirst(4, eps).map((e) => e.episode), [3, 2, 6, 1, 7, null])
  assert.deepEqual(nearestFirst(5, eps).map((e) => e.episode), [6, 3, 7, 2, 1, null], 'from 5: 6 (one after) is nearer than 3 (two before)')
  assert.deepEqual(nearestFirst(4, [{ episode: 3, same: 0 }, { episode: 5, same: 0 }, { episode: 3, same: 1 }]).map((e) => [e.episode, e.same]), [[3, 1], [3, 0], [5, 0]],
    'the one before first, and the same release first among copies of it')
})

// B98: a print that could not be read this time (a timeout on a busy box, a file not there) is not "no sound" for good.
test('a fingerprint that failed is not kept as no sound; a file that really has none is', { skip: hasPrint ? false : 'needs an ffmpeg with chromaprint' }, async () => {
  const { storedPrint, printOf } = await import('../src/segments.ts')
  const { db } = await import('../src/db.ts')
  const row = (t: number) => db.prepare('SELECT data FROM audio_print WHERE torrent_id = ? AND part = ?').get(t, 'head') as { data: unknown } | undefined
  assert.equal(await printOf(join(tmp, 'not-there.mkv'), 0, 30), undefined)
  assert.equal(await storedPrint(31, 0, 'head', join(tmp, 'not-there.mkv'), 600), undefined)
  assert.equal(row(31), undefined, 'nothing kept: the next pass asks again')
  const silent = join(tmp, 'picture-only.mkv')
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=5:size=160x90:rate=5', '-c:v', 'mpeg4', '-y', silent])
  assert.equal(await storedPrint(32, 0, 'head', silent, 5), null)
  assert.ok(row(32) && row(32)!.data === null, 'a file with no sound track is kept as such')
  // A comparison whose own print could not be read saves nothing, so it does not use up one of its three goes.
  await measureSegments({ t: 33, f: 0, source: join(tmp, 'gone.mkv'), duration: 600 }, [])
  assert.equal(segmentsNeedWork(33, 0), true)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM segment_marker WHERE torrent_id = 33').get()!.n, 0)
})
