// Episodes saved on a phone for offline watching (public/downloads.js), run against an in-memory Cache Storage. Covers the
// record writes racing each other (B19, B20), a failed save that could not be tried again for 8 seconds (B75), a video left
// behind with no record (B81), one event per network chunk (I2) and the sync reading all of storage on every page (I39).
import { test } from 'node:test'
import assert from 'node:assert/strict'

/** A Cache Storage with one cache, whose bodies are read in full when put, as the real one does. */
function fakeCaches() {
  const store = new Map<string, { body: Uint8Array; headers: Headers }>()
  const path = (u: any) => new URL(typeof u === 'string' ? u : u.url, 'http://flix.test').pathname
  let opens = 0
  const cache = {
    async keys() { return [...store.keys()].map((p) => ({ url: 'http://flix.test' + p })) },
    async match(u: any) { const e = store.get(path(u)); return e ? new Response(e.body.slice(), { headers: e.headers }) : undefined },
    async put(u: any, res: Response) { const body = new Uint8Array(await res.arrayBuffer()); store.set(path(u), { body, headers: res.headers }) },
    async delete(u: any) { return store.delete(path(u)) },
  }
  return {
    store, get opens() { return opens },
    api: { open: async () => { opens++; return cache }, has: async () => true, delete: async () => { store.clear(); return true } },
  }
}

const events: any[] = []
const fc = fakeCaches()
const g = globalThis as any
g.self = globalThis
g.caches = fc.api
g.window = new EventTarget()
g.window.addEventListener('flix-dl', (e: any) => events.push(e.detail))
Object.defineProperty(globalThis.navigator, 'serviceWorker', { value: {}, configurable: true })
let fetcher: (url: string, init?: any) => Promise<Response> = async () => new Response('{}')
g.fetch = (url: string, init?: any) => fetcher(url, init)

// By address rather than a literal path: a plain browser module with no type declarations.
const dl: any = await import(new URL('../public/downloads.js', import.meta.url).href)
const meta = (id: string, extra = {}) => fc.api.open().then((c) => c.put(`/_offline/meta/${id}`, new Response(JSON.stringify({ id, seriesId: 1, season: 1, label: id, torrentId: 9, fileIndex: 0, duration: 3000, position: 0, savedAt: Date.now(), subs: [], ...extra }))))
const read = (id: string) => fc.api.open().then((c) => c.match(`/_offline/meta/${id}`)).then((r) => r?.json())

test('a video with no record (the app closed before the record was written) is thrown away once; one with a record stays', async () => {
  const c = await fc.api.open()
  await c.put('/_offline/video/orphan', new Response('x'.repeat(100)))
  await c.put('/_offline/img/orphan', new Response('p'))
  await c.put('/_offline/sub/orphan/0.vtt', new Response('WEBVTT'))
  await c.put('/_offline/video/kept', new Response('y'))
  await meta('kept')
  const l = await dl.list()
  assert.deepEqual(l.map((m: any) => m.id), ['kept'])
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual([...fc.store.keys()].sort(), ['/_offline/meta/kept', '/_offline/video/kept'])
})

test('the list is read from storage once, and again only after something is written', async () => {
  const before = fc.opens
  await dl.list(); await dl.list(); await dl.list()
  assert.equal(fc.opens, before, 'kept between calls')
  await dl.saveProgress('kept', 50, 3000, false)
  const l = await dl.list()
  assert.equal(l[0].position, 50, 'a write drops the kept copy')
})

test('played to the end: the record keeps "watched" and the end, however the writes overlap', async () => {
  await meta('e1', { position: 1200 })
  // The player's last periodic write and the "ended" one, sent without waiting for each other, as the page does.
  const a = dl.saveProgress('e1', 2990, 3000, false)
  const b = dl.saveProgress('e1', 3000, 3000, true)
  await Promise.all([a, b])
  const m = await read('e1')
  assert.equal(m.watched, true)
  assert.equal(m.position, 0, 'opens from the start next time, not at its very end')
  assert.equal(m.pending.ended, true, 'the server is still told it was finished')
})

test('a write that lands while a sync is out stays owed to the server, and goes next time', async () => {
  await meta('e2')
  await dl.saveProgress('e2', 100, 3000, false)
  const sent: number[] = []
  let release!: () => void
  const first = dl.syncPending(async (m: any) => { sent.push(m.pending.position); if (sent.length === 1) await new Promise<void>((r) => { release = r }) })
  while (!release) await new Promise((r) => setTimeout(r, 1))
  await dl.saveProgress('e2', 200, 3000, true) // lands while the first request is out
  release()
  await first
  assert.ok((await read('e2')).pending, 'the newer write is not deleted unsent')
  await dl.syncPending(async (m: any) => { sent.push(m.pending.position) })
  const e2 = sent.filter((p) => p === 100 || p === 200)
  assert.deepEqual(e2.slice(-2), [100, 200])
  assert.equal((await read('e2')).pending, undefined)
})

test('with nothing owed, a sync does not read storage again', async () => {
  await dl.syncPending(async () => {}) // clears anything left from the tests above
  const before = fc.opens
  let calls = 0
  await dl.syncPending(async () => { calls++ })
  await dl.syncPending(async () => { calls++ })
  assert.equal(calls, 0)
  assert.equal(fc.opens, before)
})

test('saving an episode sends an event when the percentage changes, not one per network chunk', async () => {
  const chunks = 2000, size = 64
  fetcher = async (url) => {
    if (url.endsWith('/offline')) return Response.json({ state: 'ready' })
    if (url.endsWith('/offline/file')) {
      let n = 0
      const body = new ReadableStream({ pull(ctl) { if (n++ < chunks) ctl.enqueue(new Uint8Array(size)); else ctl.close() } })
      return new Response(body, { headers: { 'content-length': String(chunks * size), 'content-type': 'video/mp4' } })
    }
    if (url.endsWith('/info')) return Response.json({ subs: [], duration: 3000 })
    return new Response('', { status: 404 })
  }
  events.length = 0
  const id = dl.start({ seriesId: 1, season: 2, label: 'S02E01', seriesName: 'Show' }, async () => ({ torrentId: 9, fileIndex: 3 }))
  while (dl.active.has(id)) await new Promise((r) => setTimeout(r, 5))
  const mine = events.filter((e) => e.id === id)
  assert.ok(mine.length <= 40, `${mine.length} events for ${chunks} chunks`)
  assert.equal(mine.at(-1).done, true)
  assert.ok((await dl.list()).some((m: any) => m.id === id && m.size === chunks * size))
})

test('a failed save can be tried again at once, not only after its error has been shown for 8 seconds', async () => {
  let asked = 0
  const ep = { seriesId: 1, season: 3, label: 'S03E01', seriesName: 'Show' }
  const id = dl.start(ep, async () => { asked++; throw new Error('Flix answered 500') })
  while (!dl.active.get(id)?.error) await new Promise((r) => setTimeout(r, 1))
  assert.equal(await dl.whenDone(id), false, 'a failed one is not "done"')
  dl.start(ep, async () => { asked++; throw new Error('again') })
  while (asked < 2) await new Promise((r) => setTimeout(r, 1))
  assert.equal(asked, 2)
  while (dl.active.get(id)?.text !== 'again') await new Promise((r) => setTimeout(r, 1))
  dl.cancel(id)
})

test('saves run two at a time: a third waits for a slot, and starts once one finishes (I15)', async () => {
  const gates: Array<() => void> = [], asked: number[] = []
  const ep = (n: number) => ({ seriesId: 2, season: 1, label: `S01E0${n}`, seriesName: 'Queue' })
  const ids = [1, 2, 3].map((n) => dl.start(ep(n), () => new Promise((_, no) => { asked.push(n); gates.push(() => no(new Error('stop'))) })))
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(asked, [1, 2], 'only two asked the box to start')
  gates.shift()!()
  while (asked.length < 3) await new Promise((r) => setTimeout(r, 1))
  assert.deepEqual(asked, [1, 2, 3])
  for (const g of gates) g()
  for (const id of ids) dl.cancel(id)
})
