// The player's position writes (saveProgress in public/app.js), lifted out between their markers and run against a box that
// answers slowly. On 2026-11-30 one write took 14 s while the box was busy, and the one after it went out anyway: two in
// flight can land in either order, so an older position could overwrite a newer one, and the show page opened before
// either landed offered to resume the episode before the one just watched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = ['app', 'player'].map((f) => readFileSync(new URL(`../public/${f}.js`, import.meta.url), 'utf8')).join('\n')
const code = src.slice(src.indexOf('/* progress-begin */'), src.indexOf('/* progress-end */'))

/** A fresh copy of the real code, with a server whose answers the test releases by hand. */
function harness() {
  const sent: any[] = [], pending: Array<() => void> = [], logs: any[] = []
  const fetch = (_url: string, init: any) => { sent.push({ ...JSON.parse(init.body), keepalive: init.keepalive }); return new Promise<void>((r) => pending.push(r)) }
  const clog = (...a: any[]) => logs.push(a)
  const api: { saveProgress: (b: any, w?: any) => Promise<void>; progressSettled: (ms: number) => Promise<void>; freshCurrent: (id: string, c: any) => any } = new Function('fetch', 'clog', `${code}; return { saveProgress, progressSettled, freshCurrent }`)(fetch, clog)
  const answer = async () => { pending.shift()?.(); await new Promise((r) => setTimeout(r, 0)) }
  return { ...api, sent, answer, logs }
}
const at = (pos: number, file = 1, ended = false) => ({ torrentId: 7, fileIndex: file, position: pos, duration: 3000, ended })
const ep4 = { seriesId: '91680', season: 1, label: 'S01E04' }

test('one write at a time: while one is out, only the newest position waits, and none lands out of order', async () => {
  const h = harness()
  h.saveProgress(at(100), ep4)
  h.saveProgress(at(110), ep4)
  h.saveProgress(at(120), ep4)
  assert.deepEqual(h.sent.map((b) => b.position), [100], 'nothing goes out behind a write that has not been answered')
  await h.answer()
  assert.deepEqual(h.sent.map((b) => b.position), [100, 120], 'then only the newest; 110 is never sent late')
  await h.answer()
  assert.ok(h.sent.every((b) => b.keepalive), 'every write survives leaving the page')
})

test('two files waiting both go out, in the order they were left', async () => {
  const h = harness()
  h.saveProgress(at(50, 1), ep4)
  h.saveProgress(at(3000, 2, true), { ...ep4, label: 'S01E03' })
  h.saveProgress(at(60, 3), ep4)
  await h.answer(); await h.answer()
  assert.deepEqual(h.sent.map((b) => [b.fileIndex, b.position, b.ended]), [[1, 50, false], [2, 3000, true], [3, 60, false]])
})

test('the show page waits a moment for the last write, then trusts what this device just played', async () => {
  const h = harness()
  const told = { season: 1, label: 'S01E03' } // what the box still says: it has not heard about S01E04 yet
  h.saveProgress(at(137), ep4)
  assert.deepEqual(h.freshCurrent('91680', told), { season: 1, label: 'S01E04' }, 'the episode just played, while its write is out')
  assert.deepEqual(h.freshCurrent('12345', told), told, 'another show is untouched')
  const t0 = Date.now()
  await h.progressSettled(150)
  assert.ok(Date.now() - t0 >= 140, 'a write that is still out is waited for, but only so long')
  await h.answer()
  await h.progressSettled(150)
  assert.deepEqual(h.freshCurrent('91680', told), told, 'once it has landed, the server is the one to believe')
})

test('a write that is slow to be answered says so in the log', async () => {
  const h = harness()
  const real = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    h.saveProgress(at(10), ep4)
    now += 14_283
    await h.answer()
  } finally { Date.now = real }
  assert.equal(h.logs.length, 1)
  assert.equal(h.logs[0][0], 'slowapi')
  assert.equal(h.logs[0][2].ms, 14_283)
})

test('every write has a time limit, and one that fails is tried again unless a newer position for that file is waiting (B18)', async () => {
  const sent: any[] = [], answers: Array<(ok: boolean) => void> = [], signals: any[] = []
  const fetch = (_url: string, init: any) => {
    sent.push(JSON.parse(init.body)); signals.push(init.signal)
    return new Promise((ok, no) => answers.push((good) => (good ? ok({ ok: true, status: 200 }) : no(new Error('timed out')))))
  }
  const api: any = new Function('fetch', 'clog', `${code}; return { saveProgress }`)(fetch, () => {})
  const step = async (good: boolean) => { answers.shift()?.(good); await new Promise((r) => setTimeout(r, 0)) }
  const done = api.saveProgress(at(100), ep4)
  assert.ok(signals[0] instanceof AbortSignal, 'a hung write is given up on rather than holding the queue')
  api.saveProgress(at(110), ep4) // a newer position for the same file is waiting
  await step(false)
  assert.deepEqual(sent.map((b) => b.position), [100, 110], 'the failed one is not sent again: the newer one carries the position')
  await step(false)
  await new Promise((r) => setTimeout(r, 2100))
  assert.deepEqual(sent.map((b) => b.position), [100, 110, 110], 'with nothing newer, it is tried again a little later')
  await step(true)
  await done
})
