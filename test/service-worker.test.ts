// The service worker (public/sw.js), run in a sandbox with a Cache Storage and a network that a test controls: an update
// must never throw away the only copy of a file it could not fetch (B72), a slow box must not hold the app up when a copy
// is in hand, and the cache write must be part of the event's work (I36), and a saved episode is read once for a run of
// byte ranges, not once per range (I37).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const SRC = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
const ORIGIN = 'http://flix.test'
const abs = (r: string | Request) => new URL(typeof r === 'string' ? r : r.url, ORIGIN).href

/** A response as the network gives it to a service worker: same-origin ("basic"), from the address it was asked at. */
function netRes(path: string, body: string, { redirected = false, status = 200 } = {}) {
  const r = new Response(body, { status })
  Object.defineProperties(r, { type: { value: 'basic' }, url: { value: ORIGIN + path }, redirected: { value: redirected } })
  return r
}

/** A Cache Storage in memory: caches in the order they were made, entries by absolute URL. `reads` counts the bodies read
    as a whole (blob()) from what it hands out. */
function cacheStorage() {
  const all = new Map<string, Map<string, Response>>()
  const counted = (r: Response | undefined) => {
    if (!r) return r
    const c = r.clone(), blob = c.blob.bind(c)
    c.blob = () => { store.reads++; return blob() }
    return c
  }
  const cache = (m: Map<string, Response>) => ({
    put: async (req: string | Request, res: Response) => { m.set(abs(req), res) },
    match: async (req: string | Request) => counted(m.get(abs(req))),
  })
  const store = {
    reads: 0,
    all,
    open: async (name: string) => { if (!all.has(name)) all.set(name, new Map()); return cache(all.get(name)!) },
    keys: async () => [...all.keys()],
    delete: async (name: string) => all.delete(name),
    match: async (req: string | Request) => { for (const m of all.values()) { const r = m.get(abs(req)); if (r) return counted(r) } return undefined },
  }
  return store
}

function load(fetchImpl: (req: any, init?: any) => Promise<Response>) {
  const handlers: Record<string, (e: any) => void> = {}
  const caches = cacheStorage()
  const self = { addEventListener: (k: string, f: (e: any) => void) => { handlers[k] = f }, skipWaiting: async () => {}, clients: { claim: async () => {} } }
  // Timers run 100 times faster, so the network's three-second allowance is 30 ms here.
  const ctx = vm.createContext({ self, caches, fetch: fetchImpl, location: { origin: ORIGIN }, Response, Request, URL, Promise,
    setTimeout: (f: () => void, ms: number) => setTimeout(f, ms / 100), clearTimeout })
  vm.runInContext(SRC, ctx)
  /** Fires an event and returns what it was answered with (respondWith) and the work it asked to finish (waitUntil). */
  const fire = (kind: string, request?: Request) => {
    const work: Promise<unknown>[] = []
    let answer: Promise<Response> | null = null
    handlers[kind]({ request, waitUntil: (p: Promise<unknown>) => { work.push(p) }, respondWith: (p: Promise<Response>) => { answer = p } })
    return { answer: answer as Promise<Response> | null, done: () => Promise.all(work) }
  }
  return { caches, fire }
}

test('an update that cannot fetch a file keeps the copy from the version before, and never keeps a redirect', async () => {
  const { caches, fire } = load(async (u: string) => {
    if (u === '/player.js') throw new TypeError('Failed to fetch') // the box restarting
    if (u === '/style.css') return netRes('/style.css', 'umbrel sign-in page', { redirected: true }) // a lapsed Umbrel session
    return netRes(u, `new ${u}`)
  })
  const old = await caches.open('flix-shell-v1')
  await old.put('/player.js', new Response('old player'))
  await old.put('/style.css', new Response('old style'))
  await fire('install').done()
  const kept = [...caches.all.keys()].find((k) => k !== 'flix-shell-v1')!
  const now = await caches.open(kept)
  assert.equal(await (await now.match('/app.js'))!.text(), 'new /app.js')
  assert.equal(await (await now.match('/player.js'))!.text(), 'old player', 'the only copy of player.js is carried over')
  assert.equal(await (await now.match('/style.css'))!.text(), 'old style', 'and the sign-in page is not kept as the app')
  await fire('activate').done()
  assert.deepEqual([...caches.all.keys()], [kept], 'the old version is gone only once its files are safe')
})

test('a slow box: the cached copy answers after the wait, and the late answer is still kept, inside the event', async () => {
  let release!: (r: Response) => void
  const { caches, fire } = load((req: Request) => (req.url.endsWith('/app.js') ? new Promise<Response>((r) => { release = r }) : Promise.reject(new TypeError('offline'))))
  await (await caches.open('flix-shell-v104')).put('/app.js', new Response('cached app'))
  const ev = fire('fetch', new Request(ORIGIN + '/app.js'))
  const t0 = Date.now()
  const res = await ev.answer!
  assert.equal(await res.text(), 'cached app')
  assert.ok(Date.now() - t0 < 1000)
  release(netRes('/app.js', 'fresh app'))
  await ev.done() // the cache write is part of the event's own work
  assert.equal(await (await (await caches.open('flix-shell-v104')).match('/app.js'))!.text(), 'fresh app')
})

test('a quick box answers from the network, and with nothing cached a slow one is waited for', async () => {
  const { fire } = load(async (req: Request) => { await new Promise((r) => setTimeout(r, 80)); return netRes(new URL(req.url).pathname, 'from the box') })
  const ev = fire('fetch', new Request(ORIGIN + '/player.js'))
  assert.equal(await (await ev.answer!).text(), 'from the box', 'nothing kept: the slow answer is the one given')
  await ev.done()
  const offline = load(async () => { throw new TypeError('offline') })
  await (await offline.caches.open('flix-shell-v104')).put('/', new Response('the app page'))
  const nav = offline.fire('fetch', new Request(ORIGIN + '/somewhere'))
  assert.equal(await (await nav.answer!).text(), 'the app page', 'offline, an unknown page is answered with the app')
})

test('a saved episode is read once for a run of byte ranges, and afresh once it is saved again', async () => {
  const { caches, fire } = load(async () => { throw new TypeError('no network') })
  const saved = await caches.open('flix-downloads')
  const episode = (body: string) => new Response(body, { headers: { 'content-type': 'video/mp4', 'content-length': String(body.length) } })
  await saved.put('/_offline/v/1', episode('0123456789'))
  const range = (r: string) => fire('fetch', new Request(ORIGIN + '/_offline/v/1', { headers: { range: r } })).answer!
  const a = await range('bytes=0-3')
  assert.equal(a.status, 206)
  assert.equal(await a.text(), '0123')
  assert.equal(await (await range('bytes=4-')).text(), '456789')
  assert.equal(await (await range('bytes=-2')).text(), '89')
  assert.equal(caches.reads, 1, 'three ranges, one read of the file')
  await saved.put('/_offline/v/1', episode('abcdefghijkl'))
  assert.equal(await (await range('bytes=10-')).text(), 'kl', 'saved again: read afresh')
  assert.equal(caches.reads, 2)
  assert.equal((await range('bytes=99-')).status, 416)
})
