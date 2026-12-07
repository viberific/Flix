// On a phone there is no hover and no focus to rest on, so pressing and holding a show is what plays its trailer in the
// row (the TV plays it after resting on a show). A quick tap still opens the show, a swipe still just scrolls, and the
// rows glide under a flick instead of snapping at every poster.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { chromium, devices, type Browser, type Page } from 'playwright-core'

const EXE = ['/opt/pw-browsers/chromium', process.env.CHROMIUM_PATH, '/usr/bin/chromium'].find((p) => p && existsSync(p))
const skip = !EXE ? 'needs a Chromium (CHROMIUM_PATH or /usr/bin/chromium)' : false
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url))
const ID = 501
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const tile = (id: number) => ({ id, name: `Show ${id}`, poster: `/api/art/${id}/poster`, score: 7.5 })
const HOME = {
  featured: { seriesId: ID, name: 'Show 501', overview: '', poster: null },
  // Nine of them, so the row is wider than the 1280 window and a grown card at its right-hand end really has to be
  // scrolled round to rather than merely fitting.
  sections: [{ title: 'Row', series: Array.from({ length: 9 }, (_, i) => tile(ID + i)) }],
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
/** Every diagnostic the page posted, so what it says about a trailer that failed can be read rather than assumed. */
const diags: any[] = []

before(async () => {
  if (skip) return
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const p = url.pathname
    const send = (type: string, body: string | Buffer) => { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body) }
    const json = (v: unknown) => send('application/json', JSON.stringify(v))
    if (p.startsWith('/api/')) {
      if (p === '/api/diag/client') {
        let raw = ''
        req.on('data', (c) => { raw += c })
        req.on('end', () => { try { diags.push(JSON.parse(raw || '{}')) } catch { /* a line we cannot read is still a line */ } ; json({ ok: true }) })
        return
      }
      if (p === '/api/me') return json({ user: { id: 1, name: 'Viewer', is_admin: 0, avatar: null }, needsSetup: false, profiles: [] })
      if (p === '/api/device-token') return json({ token: 'stub' })
      // A real (1x1) picture, so a tile really has a still in it and how that still fills the grown box can be read.
      if (p.startsWith('/api/art/')) { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); return res.end(PNG) }
      if (p === '/api/home') return json(HOME)
      if (/^\/api\/trailer\/\d+$/.test(p)) return json({ ids: ['vid1', 'vid2'] })
      if (/^\/api\/series\/\d+$/.test(p)) return json({ series: { id: ID, name: 'Show 501', overview: '' }, episodes: [], leavesAt: null, current: null })
      if (/^\/api\/stream\/\d+\/\d+\/info/.test(p)) return json({})
      return json({ items: [] })
    }
    const files: Record<string, [string, string]> = {
      '/': ['public/index.html', 'text/html'], '/index.html': ['public/index.html', 'text/html'],
      '/app.js': ['public/app.js', 'text/javascript'], '/player.js': ['public/player.js', 'text/javascript'], '/style.css': ['public/style.css', 'text/css'],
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

/** The home page on a phone (touch, no hover), with YouTube stubbed. */
async function page(): Promise<Page> {
  const ctx = await browser!.newContext({ ...devices['Pixel 7'] })
  const p = await ctx.newPage()
  await p.route('https://www.youtube.com/iframe_api', (r) => r.fulfill({ contentType: 'text/javascript', body: YT_STUB }))
  await p.addInitScript({ content: `window.__ytState = 1; window.__errs = []; addEventListener('error', (e) => window.__errs.push(String(e.message)))` })
  await p.goto(base + '/')
  await p.waitForFunction(() => !!document.querySelector('#app .row-scroll .tile'), null, { timeout: 20_000 })
  await p.waitForTimeout(300)
  return p
}
/** Where the first tile of the row is, to put a finger on. */
async function spot(p: Page) {
  await p.evaluate(() => (document.querySelector('#app .row-scroll .tile') as HTMLElement).scrollIntoView({ block: 'center', behavior: 'instant' }))
  await p.waitForTimeout(400) // the page's own rise-in animation and any scroll settle first
  return p.evaluate(() => {
    const b = (document.querySelector('#app .row-scroll .tile') as HTMLElement).getBoundingClientRect()
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 3) }
  })
}
/** A real finger, through the browser's own input pipeline: touch events, then the click a tap makes. */
async function finger(p: Page, at: { x: number; y: number }, holdMs: number, moveTo?: { x: number; y: number }) {
  const cdp = await p.context().newCDPSession(p)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] })
  if (moveTo) for (let i = 1; i <= 5; i++) {
    await p.waitForTimeout(16)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at.x + (moveTo.x - at.x) * i / 5, y: at.y + (moveTo.y - at.y) * i / 5 }] })
  }
  await p.waitForTimeout(holdMs)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await p.waitForTimeout(300)
}
const state = (p: Page) => p.evaluate(() => ({
  hash: location.hash,
  grown: !!document.querySelector('#app .tile.pv-grow'),
  lifted: !!document.querySelector('.pv-float:not(.pv-gone) > .pv-stage'),
  live: !!document.querySelector('#app .tile.pv-live'),
  players: ((window as any).__ytLog || []).filter((x: any) => x.id === 'pvt').length,
  errs: (window as any).__errs,
}))

test('pressing and holding a show lifts its trailer out to the middle of the screen, and does not open the show', { skip }, async () => {
  const p = await page()
  try {
    const before = (await state(p)).hash
    await finger(p, await spot(p), 2300)
    await p.waitForFunction(() => !!document.querySelector('#app .tile.pv-live'), null, { timeout: 5000 })
    const s = await state(p)
    assert.ok(s.lifted && s.live, 'the trailer lifted out and is playing: ' + JSON.stringify(s))
    assert.equal(s.grown, false, 'the tile does not grow in its row on a phone (it wrapped onto a line of its own in a grid)')
    assert.equal(s.hash, before, 'letting go after a hold is not a tap: the show did not open')
    assert.deepEqual(s.errs, [])
    // A touch on the dimmed page around it puts it away.
    await finger(p, { x: 20, y: 20 }, 50)
    assert.equal((await state(p)).lifted, false, 'a touch elsewhere puts the trailer away')
    assert.equal((await state(p)).hash, before, 'without opening anything')
  } finally { await p.context().close() }
})

test('a quick tap still opens the show, with no trailer', { skip }, async () => {
  const p = await page()
  try {
    await finger(p, await spot(p), 60)
    await p.waitForTimeout(700)
    const s = await state(p)
    assert.match(s.hash, /series\/501|play\/501/, 'the tap opened the show: ' + s.hash)
    assert.equal(s.players, 0, 'no trailer was asked for')
  } finally { await p.context().close() }
})

test('a finger that moves is a swipe, not a hold', { skip }, async () => {
  const p = await page()
  try {
    const at = await spot(p)
    await finger(p, at, 2300, { x: at.x - 120, y: at.y })
    const s = await state(p)
    assert.equal(s.players, 0, 'no trailer for a swipe')
    assert.equal(s.grown, false)
  } finally { await p.context().close() }
})

test('a finger that barely moves while the row scrolls under it is a swipe, not a hold', { skip }, async () => {
  const p = await page()
  try {
    const at = await spot(p)
    const cdp = await p.context().newCDPSession(p)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] })
    await p.waitForTimeout(150)
    // The row (or the page) scrolls while the finger is down: whatever its own movement says, that is a swipe.
    await p.evaluate(() => { document.querySelector('#app .row-scroll')!.scrollLeft += 40 })
    await p.waitForTimeout(1400)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await p.waitForTimeout(400)
    const s = await state(p)
    assert.equal(s.players, 0, 'no trailer for a swipe: ' + JSON.stringify(s))
    assert.equal(await p.evaluate(() => !!document.querySelector('.pv-glow')), false, 'no light left on the poster')
  } finally { await p.context().close() }
})

test('a finger put down on a poster while the rows are still gliding from a flick catches the scroll, it is not a hold', { skip }, async () => {
  const p = await page()
  try {
    const at = await spot(p)
    await p.evaluate(() => { document.querySelector('#app .row-scroll')!.scrollLeft += 30 })
    const cdp = await p.context().newCDPSession(p)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] })
    await p.waitForTimeout(1400)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await p.waitForTimeout(400)
    assert.equal((await state(p)).players, 0, 'no trailer')
  } finally { await p.context().close() }
})

test('nothing lights for the first quarter second of a press, then the light gathers', { skip }, async () => {
  const p = await page()
  try {
    const at = await spot(p)
    const cdp = await p.context().newCDPSession(p)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] })
    await p.waitForTimeout(120)
    assert.equal(await p.evaluate(() => !!document.querySelector('.pv-glow')), false, 'not lit yet')
    await p.waitForTimeout(300)
    assert.equal(await p.evaluate(() => !!document.querySelector('.pv-glow')), true, 'lit by now')
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  } finally { await p.context().close() }
})

test('on a phone the rows glide under a flick instead of snapping at each poster', { skip }, async () => {
  const p = await page()
  try {
    const css = await p.evaluate(() => { const r = getComputedStyle(document.querySelector('#app .row-scroll')!); return { snap: r.scrollSnapType, over: r.overscrollBehaviorX, behavior: r.scrollBehavior } })
    assert.equal(css.snap, 'none', 'no snapping to grab the flick')
    assert.equal(css.over, 'contain', 'a sideways swipe stays in the row')
    assert.equal(css.behavior, 'auto')
  } finally { await p.context().close() }
})

test('a hold the phone itself cancels (its own long-press, or a drag of the picture) still plays the trailer', { skip }, async () => {
  const p = await page()
  try {
    const before = (await state(p)).hash
    const at = await spot(p)
    const cdp = await p.context().newCDPSession(p)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] })
    // Android's long-press is 400 ms, well before the two-second hold: the browser takes the touch over and cancels it.
    await p.waitForTimeout(400)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    await p.waitForFunction(() => !!document.querySelector('#app .tile.pv-live'), null, { timeout: 6000 })
    const s = await state(p)
    assert.ok(s.lifted && s.live, 'the trailer plays: ' + JSON.stringify(s))
    assert.equal(s.hash, before, 'and the show did not open')
    // On a phone the trailer is a 16:9 card centred on the screen both ways, with a gutter either side, wherever the poster was.
    await p.waitForTimeout(600)
    const box = await p.evaluate(() => { const b = document.querySelector('.pv-float > .pv-stage')!.getBoundingClientRect(); return { l: b.left, t: b.top, w: b.width, h: b.height, vw: innerWidth, vh: innerHeight } })
    assert.ok(Math.abs(box.l + box.w / 2 - box.vw / 2) <= 1, 'centred across: ' + JSON.stringify(box))
    assert.ok(Math.abs(box.t + box.h / 2 - box.vh / 2) <= 1, 'centred up and down: ' + JSON.stringify(box))
    assert.ok(Math.abs(box.w / box.h - 16 / 9) < 0.02, '16:9: ' + JSON.stringify(box))
    assert.ok(box.w <= box.vw - 32 + 1, 'a 16 px gutter either side: ' + JSON.stringify(box))
  } finally { await p.context().close() }
})

test('a touch cancelled at once is not a hold', { skip }, async () => {
  const p = await page()
  try {
    const at = await spot(p)
    const cdp = await p.context().newCDPSession(p)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] })
    await p.waitForTimeout(60)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    await p.waitForTimeout(2600)
    assert.equal((await state(p)).players, 0, 'no trailer')
  } finally { await p.context().close() }
})

test('a quick tap is a tap: the show opens, no trailer', { skip }, async () => {
  const p = await page()
  try {
    await finger(p, await spot(p), 120)
    await p.waitForTimeout(500)
    const s = await state(p)
    assert.match(s.hash, /series\/501/, 'opened: ' + s.hash)
    assert.ok(!s.lifted && !s.live && !s.grown, 'no trailer')
    assert.equal(await p.evaluate(() => !!document.querySelector('.pv-float, .pv-stage')), false, 'nothing left behind')
  } finally { await p.context().close() }
})

test('a slower tap opens the show even when the phone makes no click for it (its own long-press)', { skip }, async () => {
  const p = await page()
  try {
    // A real phone sends no click for a finger held past its long-press time; stand in for that by dropping the browser's own.
    await p.evaluate(() => addEventListener('click', (e) => { if (e.isTrusted) { e.preventDefault(); e.stopImmediatePropagation() } }, true))
    await finger(p, await spot(p), 450)
    await p.waitForTimeout(300)
    const s = await state(p)
    assert.match(s.hash, /series\/501/, 'opened: ' + JSON.stringify(s))
    assert.ok(!s.lifted && !s.live, 'no trailer')
  } finally { await p.context().close() }
})

test('a tap opens the show once, not twice', { skip }, async () => {
  const p = await page()
  try {
    // Every click that reaches a show's tile, whichever tile is drawn at the time.
    await p.evaluate(() => document.addEventListener('click', (e) => { if ((e.target as Element).closest?.('#app .tile')) (window as any).__clicks++ }))
    for (const ms of [60, 200, 450]) {
      if (ms !== 60) {
        await p.evaluate(() => { location.hash = '#/' })
        await p.waitForFunction(() => !!document.querySelector('#app .row-scroll .tile'), null, { timeout: 10_000 })
        await p.waitForTimeout(500)
      }
      await p.evaluate(() => { (window as any).__clicks = 0 })
      await finger(p, await spot(p), ms)
      const s = await state(p)
      assert.match(s.hash, /series\/501/, `a ${ms} ms tap opened the show: ` + s.hash)
      assert.equal(await p.evaluate(() => (window as any).__clicks), 1, `a ${ms} ms tap is one click`)
    }
  } finally { await p.context().close() }
})

test('a finger held but let go a moment before the hold completes still plays the trailer, and the show does not open', { skip }, async () => {
  const p = await page()
  try {
    await finger(p, await spot(p), 700)
    await p.waitForFunction(() => !!document.querySelector('#app .tile.pv-live'), null, { timeout: 5000 })
    const s = await state(p)
    assert.doesNotMatch(s.hash, /series\/501/, 'the show did not open: ' + s.hash)
    assert.ok(s.lifted, 'the trailer lifted out')
  } finally { await p.context().close() }
})

test('tapping the trailer that is playing opens the show\'s page', { skip }, async () => {
  const p = await page()
  try {
    await finger(p, await spot(p), 2300)
    await p.waitForFunction(() => !!document.querySelector('#app .tile.pv-live'), null, { timeout: 5000 })
    await p.waitForTimeout(700)
    const mid = await p.evaluate(() => { const b = document.querySelector('.pv-float > .pv-stage')!.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) } })
    await finger(p, mid, 60)
    await p.waitForTimeout(300)
    const s = await state(p)
    assert.match(s.hash, /series\/501/, 'the show opened: ' + s.hash)
    assert.equal(s.lifted, false, 'and the trailer is put away')
  } finally { await p.context().close() }
})
