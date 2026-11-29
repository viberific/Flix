// Resting on a show grows the tile where it stands, inside its row, and the player inside it must actually be seen. The
// second case is the regression that made trailers play invisibly: YouTube gives its iframe the id it was handed, and an
// id selector (`.pv-stage #pvp { opacity: 0 }`) outranks any chain of classes, so `.live` could never reveal the picture.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { readFileSync } from 'node:fs'
import { chromium, type Browser, type Page } from 'playwright-core'

const EXE = process.env.CHROMIUM_PATH || '/usr/bin/chromium'
const skip = !EXE ? 'needs a Chromium (CHROMIUM_PATH or /usr/bin/chromium)' : false
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url))
const UA = 'Mozilla/5.0 (Linux; Android 12; AFTKA) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Android TV FlixApp'
const ID = 501
const tile = (id: number) => ({ id, name: `Show ${id}`, poster: null, score: 7.5 })
const HOME = {
  featured: { seriesId: ID, name: 'Show 501', overview: '', poster: null },
  sections: [{ title: 'Row', series: [tile(ID), tile(502), tile(503), tile(504)] }],
  myList: [], ready: [], picked: [], because: null, grab: [], listIds: [], checking: 0,
}
// YouTube's player script, as far as Flix uses it: an iframe that keeps the id it was handed, and the events the app
// listens for. Which state it reports (and when) is what each test changes.
const YT_STUB = `(() => {
  window.__ytLog = []
  function mk(el, opts) {
    if (typeof el === 'string' && opts === undefined) { window.__ytLog.push({ id: el }); return }
    const host = document.getElementById(el)
    const ifr = document.createElement('iframe')
    ifr.id = el
    if (host) host.replaceWith(ifr)
    const api = { destroy() {}, mute() {}, playVideo() {}, getIframe: () => ifr, loadVideoById() {} }
    window.__ytLast = { opts, ifr }
    window.__ytLog.push({ id: el })
    if (window.__ytState === undefined) window.__ytState = 1
    setTimeout(() => opts.events?.onReady?.({ target: api }), 20)
    if (window.__ytState > 0) setTimeout(() => opts.events?.onStateChange?.({ data: window.__ytState }), 60)
    return api
  }
  window.YT = { Player: mk }
  window.__ytFire = (data) => window.__ytLast?.opts?.events?.onStateChange?.({ data })
  window.__ytError = (data) => window.__ytLast?.opts?.events?.onError?.({ data })
  window.onYouTubeIframeAPIReady?.()
})()`

let server: Server | null = null, base = '', browser: Browser | null = null

before(async () => {
  if (skip) return
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const p = url.pathname
    const send = (type: string, body: string | Buffer) => { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body) }
    const json = (v: unknown) => send('application/json', JSON.stringify(v))
    if (p.startsWith('/api/')) {
      if (p === '/api/me') return json({ user: { id: 1, name: 'Viewer', is_admin: 0, avatar: null }, needsSetup: false, profiles: [] })
      if (p === '/api/device-token') return json({ token: 'stub' })
      if (p === '/api/home') return json(HOME)
      if (p === `/api/trailer/${ID}`) return json({ ids: ['vid1', 'vid2'] })
      if (/^\/api\/series\/\d+$/.test(p)) return json({ series: { id: ID, name: 'Show 501', overview: '' }, episodes: [], leavesAt: null, current: null })
      if (/^\/api\/stream\/\d+\/\d+\/info/.test(p)) return json({})
      return json({ items: [] })
    }
    const files: Record<string, [string, string]> = {
      '/': ['public/index.html', 'text/html'], '/index.html': ['public/index.html', 'text/html'],
      '/app.js': ['public/app.js', 'text/javascript'], '/style.css': ['public/style.css', 'text/css'],
      '/downloads.js': ['public/downloads.js', 'text/javascript'], '/playclock.js': ['public/playclock.js', 'text/javascript'], '/nativevideo.js': ['public/nativevideo.js', 'text/javascript'],
      '/manifest.webmanifest': ['public/manifest.webmanifest', 'application/manifest+json'],
    }
    const f = files[p]
    if (f) return send(f[1], read(f[0]))
    res.writeHead(p === '/sw.js' ? 200 : 404); res.end()
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server!.address() as any).port}`
  browser = await chromium.launch({ executablePath: EXE, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] })
})
after(async () => { await browser?.close(); await new Promise<void>((r) => (server ? server.close(() => r()) : r())) })

/** The home page on a television, with YouTube stubbed; `state` is what its player reports (-1: nothing ever plays). */
async function page(state = 1): Promise<Page> {
  const p = await browser!.newPage({ viewport: { width: 1280, height: 800 }, userAgent: UA })
  await p.route('https://www.youtube.com/iframe_api', (r) => r.fulfill({ contentType: 'text/javascript', body: YT_STUB }))
  await p.addInitScript({ content: `window.__ytState = ${state}; window.__errs = []; addEventListener('error', (e) => window.__errs.push(String(e.message))); addEventListener('unhandledrejection', (e) => window.__errs.push('rej:' + String((e.reason && e.reason.message) || e.reason)))` })
  await p.goto(base + '/')
  await p.waitForFunction(() => (document.querySelector('#app') as HTMLElement | null)?.innerHTML.trim().length! > 0, null, { timeout: 20_000 })
  await p.waitForTimeout(300)
  return p
}
const firstTile = (p: Page) => p.evaluate(() => {
  const t = document.querySelector(`#app .row-scroll .tile[data-s="501"], #app .row-scroll .tile[href="#/series/501"]`) as HTMLElement | null
  if (t) t.focus()
  return !!t
})
const snap = (p: Page) => p.evaluate(() => {
  const t = document.activeElement as HTMLElement | null
  const stage = t?.querySelector('.pv-stage') as HTMLElement | null
  const ifr = stage?.querySelector('iframe') as HTMLIFrameElement | null
  const poster = t?.querySelector('.poster') as HTMLElement | null
  return {
    grown: !!t?.classList.contains('pv-grow'),
    live: !!t?.classList.contains('pv-live'),
    rowGrown: !!t?.closest('.row-scroll')?.classList.contains('pv-row'),
    stage: !!stage,
    ifrId: ifr?.id ?? null,
    ifrOpacity: ifr ? getComputedStyle(ifr).opacity : null,
    errs: ((window as any).__errs || []).slice(-3),
    width: Math.round(t?.getBoundingClientRect().width ?? 0),
    posterVisible: !!poster && !!poster.querySelector('img, .ph-t'),
    ifrCount: document.querySelectorAll('.pv-stage iframe').length,
    stub: Array.isArray((window as any).__ytLog),
  }
})

test('the card waits five seconds, then grows in its own row', { skip }, async () => {
  const p = await page()
  try {
    assert.ok(await firstTile(p), 'a tile of the first row')
    await p.waitForTimeout(3500)
    assert.equal((await snap(p)).grown, false, 'nothing before the rest')
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-grow'), null, { timeout: 6000 })
    const s = await snap(p)
    assert.ok(s.grown, 'the tile itself grows')
    assert.ok(s.rowGrown, 'its row knows')
    assert.ok(s.width > 200, `wider than a poster (${s.width}px)`)
    assert.ok(s.stage, 'a stage in the tile: ' + JSON.stringify(s))
    assert.ok(s.stub, 'the stub player is in use: ' + JSON.stringify(s))
    await p.waitForTimeout(600)
    assert.equal(s.ifrId, 'pvt', 'the player keeps the id it was handed -- the id-selector trap: ' + JSON.stringify(s))
  } finally { await p.close() }
})

test('the picture is really shown once the player is playing, and the poster is what it grows out of', { skip }, async () => {
  const p = await page(1)
  try {
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    await p.waitForTimeout(700) // the picture fades in over .45s: snapped at once, it is still opacity 0
    const s = await snap(p)
    assert.equal(s.ifrOpacity, '1', 'the iframe is visible, not an invisible player behind a black stage')
    assert.ok(s.posterVisible, 'the artwork is still behind it')
  } finally { await p.close() }
})

test('it contracts to poster size when the trailer ends', { skip }, async () => {
  const p = await page(1)
  try {
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    const wide = (await snap(p)).width
    await p.evaluate(() => (window as any).__ytFire(0))
    await p.waitForFunction(() => !document.activeElement?.classList.contains('pv-grow'), null, { timeout: 4000 })
    const s = await snap(p)
    assert.equal(s.grown, false)
    assert.equal(s.stage, false, 'the player is gone')
    assert.ok(s.width < wide, `back to a poster (${s.width}px, was ${wide}px)`)
    assert.ok(s.posterVisible, 'the artwork is what is left')
  } finally { await p.close() }
})

test('a player that never plays is put away after a while, leaving the artwork', { skip }, async () => {
  const p = await page(-1)
  try {
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-grow'), null, { timeout: 8000 })
    await p.waitForFunction(() => !document.activeElement?.classList.contains('pv-grow'), null, { timeout: 12_000 })
    const s = await snap(p)
    assert.equal(s.stage, false, 'no player left behind')
    assert.ok(s.posterVisible, 'the poster is showing, never a black box')
  } finally { await p.close() }
})

test('a refused embed falls back to the artwork', { skip }, async () => {
  const p = await page(-1)
  try {
    await firstTile(p)
    await p.waitForFunction(() => !!(window as any).__ytLast, null, { timeout: 12_000 })
    await p.evaluate(() => { (window as any).__ytError(150); (window as any).__ytError(150) })
    await p.waitForFunction(() => !document.activeElement?.classList.contains('pv-grow'), null, { timeout: 5000 })
    assert.ok((await snap(p)).posterVisible, 'still the show, not a black box')
  } finally { await p.close() }
})
