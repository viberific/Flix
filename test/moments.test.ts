import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Lifted out of public/app.js by its markers, so the code tested is the code the browser runs (see credits.test.ts).
const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
const from = appJs.indexOf('/* moments-begin */'), to = appJs.indexOf('/* moments-end */')
assert.ok(from > 0 && to > from, 'public/app.js still marks the moments block')
const m = new Function(`${appJs.slice(from, to)}\nreturn { vttCues, findMoments, nextMoment, MOMENT_MAX }`)() as {
  vttCues: (v: string) => { start: number; end: number; text: string }[]
  findMoments: (c: any[], d: number, skip?: any[], credits?: number | null) => { moments: number[]; packed: boolean }
  nextMoment: (ms: number[], t: number) => number | null
  MOMENT_MAX: number
}

const ts = (s: number) => { const h = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = (s % 60).toFixed(3).padStart(6, '0'); return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${ss}` }
/** A 44-minute episode of ordinary talk, a line every 5 s, with a dramatic scene at each of `at`. */
function episode(at: number[], dur = 2640) {
  const cues: string[] = []
  for (let t = 5; t < dur - 10; t += 5) {
    const near = at.find((a) => t >= a && t < a + 30)
    const text = near != null
      ? ['[gasps]', 'You have been BANISHED!', '[dramatic music]', '- No way!\n- How dare you!', '[sobbing]', 'I am a Faithful!'][(t / 5) % 6]
      : ['So what did you think of breakfast?', 'I think it went well.', 'We should go for a walk.', 'Sure, sounds good.'][(t / 5) % 4]
    cues.push(`${ts(t)} --> ${ts(t + 4)}\n${text}`)
  }
  return 'WEBVTT\n\n' + cues.join('\n\n')
}

test('a WebVTT file is read into cues', () => {
  const c = m.vttCues('WEBVTT\n\n00:01:02.500 --> 00:01:04.000 line:90%\n<i>[gasps]</i>\nNo!\n\n1\n00:00:05,000 --> 00:00:06,000\nHi')
  assert.deepEqual(c, [{ start: 62.5, end: 64, text: '[gasps]\nNo!' }, { start: 5, end: 6, text: 'Hi' }])
})

test('the dramatic scenes are the moments, a few seconds before each begins', () => {
  const r = m.findMoments(m.vttCues(episode([600, 1500, 2200])), 2640)
  assert.equal(r.packed, false)
  assert.equal(r.moments.length, 3)
  r.moments.forEach((t, i) => assert.ok(Math.abs(t - [600, 1500, 2200][i]) <= 10, `moment ${t}`))
})

test('ordinary talk has no moments', () => {
  assert.deepEqual(m.findMoments(m.vttCues(episode([])), 2640), { moments: [], packed: false })
})

test('more than MOMENT_MAX standing out: worth watching straight through, so none are marked', () => {
  const r = m.findMoments(m.vttCues(episode([300, 600, 900, 1200, 1500, 1800, 2100])), 2640)
  assert.deepEqual(r, { moments: [], packed: true })
  assert.equal(m.findMoments(m.vttCues(episode([300, 800, 1300, 1800])), 2640).moments.length, m.MOMENT_MAX, 'exactly the most is fine')
})

test('the intro, the first minute and a half and the credits are never marked', () => {
  assert.equal(m.findMoments(m.vttCues(episode([30, 1200])), 2640).moments.length, 1)
  assert.equal(m.findMoments(m.vttCues(episode([400, 1200])), 2640, [{ start: 390, end: 440 }]).moments.length, 1)
  assert.equal(m.findMoments(m.vttCues(episode([1200, 2400])), 2640, [], 2350).moments.length, 1)
})

test('Down goes to the next moment, not the one just jumped to', () => {
  assert.equal(m.nextMoment([600, 1500], 0), 600)
  assert.equal(m.nextMoment([600, 1500], 601), 1500)
  assert.equal(m.nextMoment([600, 1500], 1600), null)
})
