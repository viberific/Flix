// The "Up next" box is meant to appear when the credits start, not when the file ends. Two things have to be right for
// that: the moment has to be found (measured once, from ffmpeg, when the file finished downloading) and the player has to
// be willing to use it (the gate that decides whether there is anything to work with yet).
//
// So these pin three things. The picker: what a real ffmpeg stderr looks like, and which black run among them is the
// credits. The clock: ffmpeg reports from where it was told to seek, and those times have to go back onto the file's own
// timeline. And the client's own code, lifted out of public/app.js between its two markers and run here, which is the only
// way to test the gate that used to leave nothing but the end of the file able to raise the box.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'flix-credits-'))
process.env.DB_PATH = join(tmp, 'flix.db')
process.env.DATA_DIR = join(tmp, 'data')
process.env.DOWNLOAD_DIR = join(tmp, 'downloads')
process.env.LOG_LEVEL = 'silent'

const { parseBlackdetect, parseSilencedetect, shiftRuns, pickCreditsAt, saveCredits, creditsAt, creditsNeedsWork, creditsRow } =
  await import('../src/credits.ts')
const await_db = await import('../src/db.ts')

// ---- what ffmpeg actually says -------------------------------------------------------------------------------------

// A 45-minute episode (2700s), looked at from 2025s -- three quarters of it. The credits go black at 2640 and stay black
// to the end, and the sound stops at 2605. Times are relative to the seek, which is ffmpeg's own habit.
const SEEK = 2025
const VLOG = `ffmpeg version 6.1.1 Copyright (c) 2000-2023 the FFmpeg developers
  built with gcc 13.2.0 (Alpine 13.2.1_git20231014)
[blackdetect @ 0x55c1f4e2d300] black_start:615 black_end:675 black_duration:60
`
const ALOG = `[silencedetect @ 0x55c1f4e2d8c0] silence_start: 580.2
[silencedetect @ 0x55c1f4e2d8c0] silence_end: 675 | silence_duration: 94.8
`

test('a black run and a silence run are read out of the lines ffmpeg prints', () => {
  assert.deepEqual(parseBlackdetect(VLOG), [{ start: 615, end: 675 }])
  assert.deepEqual(parseSilencedetect(ALOG, 675), [{ start: 580.2, end: 675 }])
  // Nothing to find in a log with nothing in it, and never a throw: a file with no black at all is an ordinary file.
  assert.deepEqual(parseBlackdetect(''), [])
  assert.deepEqual(parseSilencedetect('', 100), [])
})

test('a silence that never ends runs to the end of what was looked at', () => {
  // A file that ends quiet never prints silence_end: that is the shape of silence over end credits.
  assert.deepEqual(parseSilencedetect('[silencedetect @ 0x1] silence_start: 42.5\n', 675), [{ start: 42.5, end: 675 }])
})

test('times come back onto the file\'s own clock, not the seek\'s', () => {
  assert.deepEqual(shiftRuns([{ start: 615, end: 675 }], SEEK), [{ start: 2640, end: 2700 }])
  assert.deepEqual(shiftRuns([{ start: 1, end: 2 }], 0), [{ start: 1, end: 2 }])
})

// ---- which run is the credits --------------------------------------------------------------------------------------

test('black from 2640s of a 2700s episode, with silence -> the credits start at 2640', () => {
  const black = shiftRuns(parseBlackdetect(VLOG), SEEK)
  const silence = shiftRuns(parseSilencedetect(ALOG, 675), SEEK)
  assert.equal(pickCreditsAt(black, silence, 2700), 2640)
})

test('black in the middle of an episode is not the credits', () => {
  // 30% into a 2700s episode: a scene change, a cut to black, a title card. Not what the box is waiting for.
  assert.equal(pickCreditsAt([{ start: 810, end: 900 }], [{ start: 810, end: 900 }], 2700), null)
})

test('black with no silence, well short of the end, is not the credits either', () => {
  // 600..680 of 2700: black and quiet is not enough on its own, because it has to run out of episode or be followed by
  // silence that is where the credits are.
  assert.equal(pickCreditsAt([{ start: 600, end: 680 }], [], 2700), null)
})

test('a black that is held to the end is the credits even with the theme still playing', () => {
  assert.equal(pickCreditsAt([{ start: 2660, end: 2700 }], [], 2700), 2660)
})

test('a silence that starts just after the picture comes back still counts', () => {
  // Fade to black, then the music stops a few seconds in.
  assert.equal(pickCreditsAt([{ start: 2400, end: 2440 }], [{ start: 2444, end: 2700 }], 2700), 2400)
})

test('a black run too short to be a card is passed over for the one after it', () => {
  const black = [{ start: 2500, end: 2502 }, { start: 2620, end: 2700 }]
  assert.equal(pickCreditsAt(black, [], 2700), 2620)
})

test('a very black episode under 55% of its runtime is never called credits', () => {
  // Half an episode of night footage that runs to the end: the sanity rule is what stops the box arriving at the interval.
  assert.equal(pickCreditsAt([{ start: 1350, end: 2700 }], [{ start: 1350, end: 2700 }], 2700), null)
})

test('no runtime, no answer', () => {
  assert.equal(pickCreditsAt([{ start: 2640, end: 2700 }], [], 0), null)
  assert.equal(pickCreditsAt([{ start: 2640, end: 2700 }], [], NaN), null)
})

// ---- the marker as it is remembered --------------------------------------------------------------------------------

test('a measured marker survives, and a marker measured for a different runtime is not used', () => {
  saveCredits(101, 0, 2640, 2700)
  assert.equal(creditsAt(101, 0, 2700), 2640)
  // The file was replaced by a longer cut: the stored second means nothing now, so the player estimates instead.
  assert.equal(creditsAt(101, 0, 3300), null)
  // 2% of slack either way, because a probe and a remux round differently.
  assert.equal(creditsAt(101, 0, 2710), 2640)
})

test('a file looked at twice with nothing to find is left alone', () => {
  assert.equal(creditsNeedsWork(202, 1), true) // never looked at
  saveCredits(202, 1, null, 2700)
  // One retry: a pass can hit a file the box was still busy with, and one quiet failure should not be final.
  assert.equal(creditsNeedsWork(202, 1), true)
  saveCredits(202, 1, null, 2700)
  assert.equal(creditsNeedsWork(202, 1), false)
  assert.equal(creditsAt(202, 1, 2700), null)
  assert.deepEqual(creditsRow(202, 1), { at: null, duration: 2700, tries: 2, method: 2 })
})

test('a marker that lands somewhere absurd is refused however it got stored', () => {
  saveCredits(303, 0, 100, 2700) // under 55%: a corrupt row, or a file that is not what it was
  assert.equal(creditsAt(303, 0, 2700), null)
  saveCredits(303, 1, 2699, 2700) // the last second is not a credits sequence
  assert.equal(creditsAt(303, 1, 2700), null)
})

// ---- the gate in the player itself ----------------------------------------------------------------------------------

// public/app.js is served as it is, not compiled, so the shipped code is lifted out of the file by its markers and run.
// That is deliberate: a copy of the function here would pass while the file the browser loads was still wrong.
const appJs = ['app', 'player'].map((f) => readFileSync(new URL(`../public/${f}.js`, import.meta.url), 'utf8')).join('\n')
const from = appJs.indexOf('/* credits-begin */'), to = appJs.indexOf('/* credits-end */')
assert.ok(from > 0 && to > from, 'public/app.js still marks the credits block')
type Moment = { at: number | null; dur: number; from: string | null }
const make = new Function(`${appJs.slice(from, to)}\nreturn { knownDuration, creditMoment }`) as () =>
  { knownDuration: (i: any, e: any) => number; creditMoment: (i: any, e: any) => Moment }
const { knownDuration, creditMoment } = make()

test('the gate: no probe duration, but the player knows one -> there is a moment to wait for', () => {
  // This is the bug. /info came back with no duration (HLS, some direct plays) and there were no chapters, so the moment
  // was never worked out and nothing but the `ended` event could raise the box.
  const m = creditMoment({ chapters: [] }, { duration: 2700 })
  assert.equal(m.at, 2700 - 60)
  assert.equal(m.from, 'estimate')
  assert.equal(knownDuration({}, { duration: 2700 }), 2700)
})

test('the gate: nothing known at all is still null, so the box waits rather than guessing', () => {
  assert.equal(creditMoment({}, { duration: NaN }).at, null)
  assert.equal(creditMoment({}, { duration: 0 }).at, null)
  assert.equal(creditMoment(null, null).at, null)
})

test('a chapter named for the credits beats the measured marker, which beats the estimate', () => {
  const info = { duration: 2700, creditsAt: 2610, chapters: [{ start: 2655, end: 2700, title: 'End Credits' }] }
  assert.deepEqual(creditMoment(info, { duration: 2700 }), { at: 2655, dur: 2700, from: 'chapter' })
  assert.deepEqual(creditMoment({ duration: 2700, creditsAt: 2610 }, { duration: 2700 }), { at: 2610, dur: 2700, from: 'marker' })
  assert.equal(creditMoment({ duration: 2700 }, { duration: 2700 }).from, 'estimate')
})

test('a marker past the end of the episode is ignored in favour of the estimate', () => {
  assert.equal(creditMoment({ duration: 2700, creditsAt: 2699 }, { duration: 2700 }).from, 'estimate')
  assert.equal(creditMoment({ duration: 2700, creditsAt: 0 }, { duration: 2700 }).from, 'estimate')
})

test('the estimate is the closing 3.5% of the runtime, held between 25 seconds and a minute', () => {
  // The old 8% (45 s to 2.5 min) brought "Up next" up over the last scene of most episodes, before any credits.
  assert.equal(creditMoment({ duration: 1320 }, null).at, 1320 - 46.2) // a 22-minute sitcom: 3.5% is inside the clamp
  assert.equal(creditMoment({ duration: 2700 }, null).at, 2700 - 60) // clamped down to a minute
  assert.equal(creditMoment({ duration: 10800 }, null).at, 10800 - 60) // a film: the same minute
  assert.equal(creditMoment({ duration: 400 }, null).at, 400 - 25) // clamped up to 25
  assert.equal(creditMoment({ duration: 20 }, null).at, 0) // never a negative second
})

test('the credits pass decodes keyframes only, on one thread, at the lowest priority', () => {
  const src = readFileSync(new URL('../src/credits.ts', import.meta.url), 'utf8')
  assert.match(src, /'-skip_frame', 'nokey'/, 'the picture is read from its keyframes alone')
  assert.match(src, /spawn\(\.\.\.lowPriority\(args\)/, 'run under nice/ionice')
  const sprites = readFileSync(new URL('../src/sprites.ts', import.meta.url), 'utf8')
  assert.match(sprites, /'-skip_frame', 'nokey'/, 'the seek pictures are keyframes too')
  assert.match(sprites, /spawn\(\.\.\.lowPriority\(args\)/)
})

test('a fade to black before the last scene is not the credits: they begin in the closing minutes', () => {
  // A 45-minute episode with a black card and silence at 36:00 (80%), then the last act, then the real credits at 43:20.
  const black = [{ start: 2160, end: 2166 }, { start: 2600, end: 2700 }]
  const silence = [{ start: 2160, end: 2165 }, { start: 2605, end: 2700 }]
  assert.equal(pickCreditsAt(black, silence, 2700), 2600)
  // With only the early one there is no answer, rather than a wrong one: the player falls back to its estimate.
  assert.equal(pickCreditsAt([black[0]], [silence[0]], 2700), null)
})

test('a marker from the old black test is measured again, and not used meanwhile', () => {
  const { db } = await_db
  saveCredits(404, 0, 2600, 2700)
  db.prepare('UPDATE credits_marker SET method = 1 WHERE torrent_id = 404').run()
  assert.equal(creditsAt(404, 0, 2700), null, 'an old row is not trusted')
  assert.equal(creditsNeedsWork(404, 0), true, 'and is looked at again')
  saveCredits(404, 0, 2610, 2700)
  assert.equal(creditsAt(404, 0, 2700), 2610)
  assert.equal(creditsRow(404, 0)?.tries, 1, 'counted afresh under the new method')
})

test('credits found by the closing theme itself say so, and outrank a black card', () => {
  assert.deepEqual(creditMoment({ duration: 2700, creditsAt: 2590, creditsFrom: 'print' }, { duration: 2700 }), { at: 2590, dur: 2700, from: 'print' })
  assert.equal(creditMoment({ duration: 2700, creditsAt: 2590, creditsFrom: 'black' }, { duration: 2700 }).from, 'marker')
  // A chapter named for the credits is still the surest answer of all.
  const info = { duration: 2700, creditsAt: 2590, creditsFrom: 'print', chapters: [{ start: 0, end: 2600, title: 'Episode' }, { start: 2600, end: 2700, title: 'Credits' }] }
  assert.equal(creditMoment(info, { duration: 2700 }).from, 'chapter')
})

// ---- Skip intro: where the button belongs ----------------------------------------------------------------------------
const iFrom = appJs.indexOf('/* intro-begin */'), iTo = appJs.indexOf('/* intro-end */')
const intro = new Function(`${appJs.slice(iFrom, iTo)}\nreturn { introSpan, skipShows }`)() as {
  introSpan: (i: any) => { start: number; end: number } | null; skipShows: (s: any, t: number) => boolean }

test('Skip intro comes from a chapter named for it, else from what the box found the season shares', () => {
  assert.deepEqual(intro.introSpan({ duration: 2700, chapters: [{ start: 0, end: 62, title: 'Cold open' }, { start: 62, end: 120, title: 'Opening' }] }), { start: 62, end: 120 })
  assert.deepEqual(intro.introSpan({ duration: 1420, chapters: [{ start: 90, end: 179.5, title: 'OP' }] }), { start: 90, end: 179.5 }, 'anime names its opening OP')
  assert.deepEqual(intro.introSpan({ duration: 2700, intro: { start: 95.2, end: 140.1 } }), { start: 95.2, end: 140.1 })
  assert.equal(intro.introSpan({ duration: 2700 }), null, 'nothing known: no button')
  assert.equal(intro.introSpan({ duration: 2700, intro: { start: 10, end: 14 } }), null, 'a few seconds is not worth a button')
  assert.equal(intro.introSpan({ duration: 2700, intro: { start: 1300, end: 1400 } }), null, 'nor is anything past half the episode')
})

test('the button is up from the intro\'s start until three seconds before it ends', () => {
  const s = { start: 95, end: 140 }
  assert.equal(intro.skipShows(s, 94.9), false)
  assert.equal(intro.skipShows(s, 95), true)
  assert.equal(intro.skipShows(s, 136.9), true)
  assert.equal(intro.skipShows(s, 137), false, 'skipping the last moments would save nothing')
  assert.equal(intro.skipShows(null, 100), false)
})
