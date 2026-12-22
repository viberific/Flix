// The Single Ladies S01E01 stall (19:12, 2026-10-25). Two defects, both here as regressions:
//
// A. The copy plan's playlist and the media it points at disagreed (each run now lands on its first piece's own
//    keyframe and is cut from there, see copySeekAt; the history below is why). The plan is cut on the film's own keyframes (b[],
//    every 4.004 s of a 2 h 6 GB WEB-DL) and each piece is cut for exactly its declared length -- but ffmpeg's input seek
//    lands on the keyframe at or BEFORE the time asked, so a piece's picture begins up to one keyframe interval early and
//    therefore ENDS one interval short of where the playlist says it ends. Seeking to 1152.3 s asked for a place in the last
//    second of the piece [1149.148, 1153.152) where the media had already stopped at 1151.067: nothing to show, hls.js
//    re-seeked to the same second every 38 s and stalled, for ever. Measured on the box's own ffmpeg 7.1.5, not guessed.
//    The same run also proved the second half: the cached keyframe list for that file stops at 4952.9 s of a ~7568 s film,
//    so the plan's last piece spanned the remaining 43 minutes.
//
// B. The logo overlay only came down when the play clock moved FORWARD (t > seenT + 0.2, and `moving ||` in
//    ontimeupdate). A copy plan that re-seeks backwards never satisfies that, so the logo sat over a playing episode.
//
// Everything here is pure: no ffmpeg, no network, so it runs everywhere the unit tests do.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SEG, COPY_TAIL, copyBounds, copyCutTimes, copyPlanFor, copySeekAt } from '../src/transcode.ts'
import { holdsDataAt, isPlaying } from '../public/playclock.js'

// The real numbers, from the box: keyframes every 2.002 s, and b[287] / b[288] as the live job used them.
const B287 = 1149.148
const B288 = 1153.152
const GAP = 2.002
const FILM = 7568 // ~2 h 6 m, the premiere

const plan = () => {
  const b: number[] = []
  for (let t = 0; t + GAP < FILM; t += 2.002) b.push(Number(t.toFixed(3)))
  return copyBounds(b, FILM, SEG)!
}

/**
 * Where ffmpeg's input seek lands for a copied picture: on the last keyframe at or before the time asked, after ffmpeg
 * itself has taken 3/23 s off that time for a format that cannot seek to a presentation time when the picture has B-frames
 * (an MKV of a normal WEB-DL). An MP4 seeks to the time as asked. Reproduced with ffmpeg 6.1 (B44).
 */
const land = (kf: number[], ask: number, bFrames: boolean) => { const t = ask - (bFrames ? 3 / 23 : 0); return [...kf].reverse().find((k) => k <= t + 1e-9) ?? kf[0] }
/** Where the segment muxer cuts a run: at the first keyframe at or past each cut time, counted from the first packet. */
const cutsOf = (kf: number[], first: number, times: number[]) => times.map((c) => kf.find((k) => k - first >= c - 0.05 - 1e-9)!)

for (const [what, bFrames] of [['an MKV with B-frames', true], ['an MP4', false]] as const) {
  test(`a copied run lands on its first piece and cuts each later piece where the playlist says it starts: ${what}`, () => {
    const b = plan()
    const k: number[] = []
    for (let t = 0; t + GAP < FILM; t += 2.002) k.push(Number(t.toFixed(3)))
    assert.equal(b[287], B287)
    assert.equal(b[288], B288)
    for (const from of [0, 287, 1000]) {
      const last = from + 6
      const first = land(k, copySeekAt(k, b[from]), bFrames)
      assert.ok(Math.abs(first - b[from]) < 1e-6, `the run from piece ${from} begins at ${first}, the playlist says ${b[from]}`)
      const cuts = cutsOf(k, first, copyCutTimes(b, from, last))
      cuts.forEach((c, i) => assert.ok(Math.abs(c - b[from + 1 + i]) < 1e-6, `piece ${from + 1 + i} begins at ${c}, the playlist says ${b[from + 1 + i]}`))
      // The run's last piece runs on past its declared end, so the seek into 1152.3 s that stalled for ever finds picture.
      assert.ok(b[last] + COPY_TAIL > b[last])
    }
  })
}

test('scene-cut keyframes between the pieces\' own keyframes do not move a cut, and never pull the seek past the keyframe', () => {
  // Every 2 s, plus a scene cut 0.2 s after a piece's keyframe and others in between: the old overlap was the file's
  // SMALLEST gap, and here it would have been 0.2 s.
  const k = [0, 2, 4, 4.2, 6, 7.1, 8, 10, 12, 12.3, 14, 16, 18, 20]
  const b = copyBounds(k, 21, SEG)!
  for (const bFrames of [true, false]) {
    for (let from = 0; from < b.length - 2; from++) {
      const first = land(k, copySeekAt(k, b[from]), bFrames)
      // Two keyframes 0.2 s apart cannot both be told apart from a B-frame MKV's 0.13 s step back: the seek stays before the next one.
      assert.ok(copySeekAt(k, b[from]) < (k.find((t) => t > b[from]) ?? Infinity), 'the ask never reaches the next keyframe')
      if (Math.abs(first - b[from]) > 1e-6) continue
      const cuts = cutsOf(k, first, copyCutTimes(b, from, b.length - 1))
      cuts.forEach((c, i) => assert.ok(Math.abs(c - b[from + 1 + i]) < 1e-6, `piece ${from + 1 + i} begins at ${c}, not ${b[from + 1 + i]}`))
    }
  }
})

test('a probe that ran out of time cannot become a seek target', () => {
  const kf = [0, 2.002, 4.004]
  // Real report #12: "ffprobe failed (signal=SIGTERM killed=true)" -- killed at its budget, so no duration was ever read.
  assert.equal(copyPlanFor(kf, { duration: undefined }, true), null)
  assert.equal(copyPlanFor(kf, {}, true), null)
  assert.equal(copyPlanFor(kf, { duration: 0 }, true), null)
  assert.equal(copyPlanFor(kf, { duration: Number.NaN }, true), null)
  // A file still arriving has no plan either, whatever the probe said.
  assert.equal(copyPlanFor(kf, { duration: 40 }, false), null)
  // No keyframes read is not a plan.
  assert.equal(copyPlanFor(null, { duration: 40 }, true), null)
  assert.equal(copyPlanFor([], { duration: 40 }, true), null)
  // A truthful probe of a whole file is, and it starts at the file's own first timestamp.
  const healthy: number[] = []
  for (let t = 0; t < 40; t += 2.002) healthy.push(Number(t.toFixed(3)))
  const ok = copyPlanFor(healthy, { duration: 40, startTime: 0 }, true)
  assert.deepEqual(ok, [0, 4.004, 8.008, 12.012, 16.016, 20.02, 24.024, 28.028, 32.032, 36.036, 40])
})

test('a keyframe list that stops early is refused instead of becoming one 43-minute piece', () => {
  // The list on the box ended at 4952.948 s while the film runs to 7568 s.
  const truncated = [0, 2.002, 4.004, 4950.946, 4952.948]
  assert.equal(copyBounds(truncated, FILM, SEG), null, 'a plan with a 43-minute final piece must be refused')
  // A healthy list of the same film is fine.
  assert.ok(copyBounds(plan(), FILM, SEG))
  // A short tail is not a truncation: the last second folds into the piece before it.
  const tail = []
  for (let t = 0; t < 40; t += 2.002) tail.push(Number(t.toFixed(3)))
  const b = copyBounds(tail, 40.5, SEG)!
  assert.equal(b[b.length - 1], 40.5)
})

test('the logo comes down on a clock that jumped backwards, and a real wait still shows the ring', () => {
  const video = (o: Record<string, unknown> = {}) => ({
    paused: false, ended: false, readyState: 2, currentTime: 0,
    buffered: { length: 1, start: () => 1149.1, end: () => 1153.2 },
    ...o,
  })

  // The reported case: playing, readyState 2 (HAVE_CURRENT_DATA), and the clock back where it was 2 s ago.
  const jumpedBack = video({ currentTime: 1152.3 })
  assert.equal(isPlaying(jumpedBack), true, 'a backwards jump is still a picture that plays')
  // The old rule, for the record: the clock did not go forward, so it called this not playing and kept the logo up.
  assert.equal(1152.3 > 1154.9 + 0.2, false)

  // Honest waits: nothing buffered, paused, ended, or still waiting for the seek to arrive.
  assert.equal(isPlaying(video({ readyState: 1 })), false)
  assert.equal(isPlaying(video({ paused: true })), false)
  assert.equal(isPlaying(video({ ended: true })), false)
  assert.equal(isPlaying(video({ buffered: { length: 0, start: () => 0, end: () => 0 } })), false)
  assert.equal(isPlaying(video({ buffered: { length: 1, start: () => 1140, end: () => 1151 } })), false, 'a buffer that ends before the playhead is not data at it')
  assert.equal(holdsDataAt(video(), 1152.3), true)
  assert.equal(holdsDataAt(video({ buffered: { length: 0, start: () => 0, end: () => 0 } }), 1152.3), false)
})
