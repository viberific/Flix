// Two pieces of the player that decide something on their own, lifted out of the shipped browser code between their markers
// and run here, as the resume-hold and credits tests do:
//
// 1. Subtitle text on the TV's native player (public/nativevideo.js). ffmpeg writes "&" and "<" in WebVTT as "&amp;" and
//    "&lt;", and the native layer showed them as written ("Tom &amp; Jerry").
// 2. When a copy that is delivering nothing is given up on (public/player.js): the README promises a switch to the next-best
//    release after about 25 seconds with no data, and nothing in the player ever made it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const lift = (file: string, from: string, to: string, names: string[]) => {
  const src = readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8')
  const m = new RegExp(`/\\* ${from} \\*/([\\s\\S]*?)/\\* ${to} \\*/`).exec(src)
  assert.ok(m, `public/${file} still marks the ${from} block`)
  return new Function(`${m![1].replace(/\bexport /g, '')}; return { ${names.join(', ')} }`)()
}

// ---- 1. cue text ----------------------------------------------------------------------------------------

const { vttText, parseVtt } = lift('nativevideo.js', 'vtt-text', 'end-vtt-text', ['vttText', 'parseVtt']) as { vttText: (s: string) => string; parseVtt: (s: string) => { start: number; end: number; text: string }[] }

test('character references in a cue come back as the characters they stand for', () => {
  assert.equal(vttText('Tom &amp; Jerry'), 'Tom & Jerry')
  assert.equal(vttText('a &lt;b&gt; c'), 'a <b> c')
  assert.equal(vttText('&#39;quoted&#x27; &quot;too&quot;'), '\'quoted\' "too"')
  assert.equal(vttText('non&nbsp;breaking'), 'non\u00a0breaking')
})

test('tags go, but a "<" that was written as text stays text', () => {
  assert.equal(vttText('<i>Hello</i> <c.yellow>there</c>'), 'Hello there')
  assert.equal(vttText('&lt;i&gt;not a tag&lt;/i&gt;'), '<i>not a tag</i>')
})

test('an unknown or broken reference is left as it was written', () => {
  assert.equal(vttText('R&D &bogus; &#0;'), 'R&D &bogus; &#0;')
})

test('parseVtt reads the timing and gives the text as it reads', () => {
  const cues = parseVtt('WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nFish &amp; chips\n<i>with &lt;salt&gt;</i>\n\n01:02.000 --> 01:03.000 line:90%\nLater')
  assert.deepEqual(cues, [
    { start: 1, end: 2.5, text: 'Fish & chips\nwith <salt>' },
    { start: 62, end: 63, text: 'Later' },
  ])
})

// ---- 2. a copy that delivers nothing --------------------------------------------------------------------

type Seen = { frac: number; at: number } | null
const { noDataStep } = lift('player.js', 'no-data', 'end-no-data', ['noDataStep']) as { noDataStep: (seen: Seen, s: unknown, now: number) => { seen: Seen; dead: boolean } }
const fetching = (fileProgress: number, extra: Record<string, unknown> = {}) => ({ state: 'stalledDL', fileProgress, dlspeed: 0, ...extra })

test('nothing for 25 seconds while the engine fetches the file: the copy is given up on', () => {
  let seen: Seen = null
  let r = noDataStep(seen, fetching(0), 0); seen = r.seen
  assert.equal(r.dead, false)
  r = noDataStep(seen, fetching(0), 24_000); seen = r.seen
  assert.equal(r.dead, false)
  r = noDataStep(seen, fetching(0), 25_000)
  assert.equal(r.dead, true)
  assert.equal(r.seen, null, 'the wait starts afresh for whatever comes next')
})

test('any byte of the file, or any speed at all, starts the wait again', () => {
  let seen = noDataStep(null, fetching(0.01), 0).seen
  seen = noDataStep(seen, fetching(0.0101), 20_000).seen
  assert.equal(noDataStep(seen, fetching(0.0101), 40_000).dead, false, '20 s since the last byte, not 40')
  seen = noDataStep(seen, fetching(0.0101, { dlspeed: 1200 }), 44_000).seen
  assert.equal(noDataStep(seen, fetching(0.0101), 60_000).dead, false)
  assert.equal(noDataStep(seen, fetching(0.0101), 69_000).dead, true)
})

test('never for a file that is whole, or one the engine is checking, moving or has queued', () => {
  for (const s of [fetching(1), fetching(0.9995), fetching(0, { state: 'checkingDL' }), fetching(0, { state: 'queuedDL' }), fetching(0, { state: 'moving' }), fetching(0, { state: 'pausedDL' })]) {
    let seen: Seen = null
    for (const at of [0, 30_000, 60_000, 120_000]) {
      const r = noDataStep(seen, s, at)
      assert.equal(r.dead, false, JSON.stringify(s))
      seen = r.seen
    }
  }
})

test('a look the engine could not answer is not counted as nothing arriving', () => {
  const seen = noDataStep(null, fetching(0), 0).seen
  assert.equal(noDataStep(seen, null, 30_000).dead, false)
})
