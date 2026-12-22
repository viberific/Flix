// Resting on a show grows the tile where it stands, inside its row, and the player inside it must actually be seen. The
// second case is the regression that made trailers play invisibly: YouTube gives its iframe the id it was handed, and an
// id selector (`.pv-stage #pvp { opacity: 0 }`) outranks any chain of classes, so `.live` could never reveal the picture.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { chromium, type Browser, type Page } from 'playwright-core'

const EXE = ['/opt/pw-browsers/chromium', process.env.CHROMIUM_PATH, '/usr/bin/chromium'].find((p) => p && existsSync(p))
const skip = !EXE ? 'needs a Chromium (CHROMIUM_PATH or /usr/bin/chromium)' : false
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url))
const UA = 'Mozilla/5.0 (Linux; Android 12; AFTKA) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Android TV FlixApp'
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
    // The sound, as Flix drives it: every mute, unmute, volume and play is written down, in order, per player.
    const snd = { muted: true, vol: 100, log: [] }
    const api = { destroy() {}, getIframe: () => ifr, loadVideoById() {},
      mute() { snd.muted = true; snd.log.push(['mute']) }, unMute() { snd.muted = false; snd.log.push(['unMute']) },
      isMuted: () => snd.muted, getVolume: () => snd.vol, setVolume(v) { snd.vol = v; snd.log.push(['vol', v]) },
      seekTo(s) { snd.log.push(['seek', s]) }, playVideo() { snd.log.push(['play']) }, pauseVideo() { snd.log.push(['pause']) } }
    ;(window.__ytPlayers ??= []).push({ el, snd })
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

/** The home page on a television, with YouTube stubbed; `state` is what its player reports (-1: nothing ever plays). */
async function page(state = 1, opts: { reducedMotion?: 'reduce'; init?: string; hero?: boolean } = {}): Promise<Page> {
  const p = await browser!.newPage({ viewport: { width: 1280, height: 800 }, userAgent: UA, reducedMotion: opts.reducedMotion })
  await p.route('https://www.youtube.com/iframe_api', (r) => r.fulfill({ contentType: 'text/javascript', body: YT_STUB }))
  // The billboard is drawn from `hero`; only the test about its trailer has one, so it never adds a second player to the others.
  if (opts.hero) await p.route('**/api/home', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...HOME, hero: tile(ID) }) }))
  await p.addInitScript({ content: `${opts.init ?? ''}; window.__ytState = ${state}; window.__errs = []; addEventListener('error', (e) => window.__errs.push(String(e.message))); addEventListener('unhandledrejection', (e) => window.__errs.push('rej:' + String((e.reason && e.reason.message) || e.reason)))` })
  await p.goto(base + '/')
  await p.waitForFunction(() => (document.querySelector('#app') as HTMLElement | null)?.innerHTML.trim().length! > 0, null, { timeout: 20_000 })
  await p.waitForTimeout(300)
  return p
}
const firstTile = (p: Page) => p.evaluate(() => {
  const t = document.querySelector(`#app .row-scroll .tile[data-s="501"], #app .row-scroll .tile[href="#/series/501"]`) as HTMLElement | null
  if (t) { t.focus(); t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) }
  return !!t
})
/** The remote's OK, held down on the highlighted card (no key-up: it is still held). */
const holdOk = (p: Page) => p.evaluate(() => { const t = document.activeElement as HTMLElement; t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
/** Focus the card at the far end of the row, where growing it has to bring the row round. */
const lastTile = (p: Page) => p.evaluate(() => {
  const tiles = [...document.querySelectorAll('#app .row-scroll .tile')] as HTMLElement[]
  const t = tiles[tiles.length - 1]
  if (t) { t.focus(); t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) }
  return !!t
})
const snap = (p: Page) => p.evaluate(() => {
  const t = document.activeElement as HTMLElement | null
  const stage = t?.querySelector('.pv-stage') as HTMLElement | null
  const ifr = stage?.querySelector('iframe') as HTMLIFrameElement | null
  const poster = t?.querySelector('.poster') as HTMLElement | null
  const row = t?.closest('.row-scroll') as HTMLElement | null
  // No nested functions in here: tsx's esbuild wraps a named function in a __name() helper that does not exist in the page.
  // Layout sizes only (offset*), never the rect: on a television the focused card's picture is scaled 1.07 by a transform,
  // which would report a 448 px card as 479 and its 252 px box as 270.
  const b = t?.getBoundingClientRect(), rb = row?.getBoundingClientRect()
  const posterImg = poster?.querySelector('img') as Element | null
  return {
    grown: !!t?.classList.contains('pv-grow'),
    live: !!t?.classList.contains('pv-live'),
    rowGrown: !!t?.closest('.row-scroll')?.classList.contains('pv-row'),
    stage: !!stage,
    ifrId: ifr?.id ?? null,
    ifrOpacity: ifr ? getComputedStyle(ifr).opacity : null,
    veilOpacity: stage?.querySelector('.pv-veil') ? getComputedStyle(stage.querySelector('.pv-veil') as Element).opacity : null,
    errs: ((window as any).__errs || []).slice(-3),
    width: t?.offsetWidth ?? 0,
    height: t?.offsetHeight ?? 0,
    posterW: poster?.offsetWidth ?? 0,
    posterH: poster?.offsetHeight ?? 0,
    posterRatio: poster ? getComputedStyle(poster).aspectRatio : null,
    posterFit: posterImg ? getComputedStyle(posterImg).objectFit : null,
    rowH: row?.offsetHeight ?? 0,
    rowRight: Math.round(rb?.right ?? 0),
    cardRight: Math.round(b?.right ?? 0),
    posterVisible: !!poster && !!poster.querySelector('img, .ph-t'),
    ifrCount: document.querySelectorAll('.pv-stage iframe').length,
    stub: Array.isArray((window as any).__ytLog),
  }
})

test('holding OK pops the card open in its own row to a 16:9 box as tall as the poster', { skip }, async () => {
  const p = await page()
  try {
    assert.ok(await firstTile(p), 'a tile of the first row')
    await p.waitForTimeout(300)
    assert.equal((await snap(p)).grown, false, 'nothing before the hold is up')
    const before = await snap(p)
    assert.equal(before.width, 168, 'a poster is 168 wide')
    assert.equal(before.posterH, 252, 'and its picture 252 tall (2/3)')
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-grow'), null, { timeout: 6000 })
    await p.waitForTimeout(600) // the width transition is .3s and the row is brought round after it
    const s = await snap(p)
    assert.ok(s.grown, 'the tile itself grows')
    assert.ok(s.rowGrown, 'its row knows')
    assert.equal(s.width, 448, 'grown, the card is 448 wide -- exactly 252 x 16/9')
    assert.equal(s.posterW, 448, 'the picture fills the card')
    assert.equal(s.posterH, 252, 'and is still exactly as tall as the poster it was, so the row does not grow')
    assert.equal(s.rowH, before.rowH, `the row never changes height (${before.rowH}px -> ${s.rowH}px)`)
    assert.ok(Math.abs(s.posterW / s.posterH - 16 / 9) < 0.01, `the box is 16:9 (${s.posterW}x${s.posterH})`)
    assert.equal(s.posterFit, 'cover', 'the still crops into the wider box rather than squashing')
    assert.ok(s.stage, 'a stage in the tile: ' + JSON.stringify(s))
    assert.ok(s.stub, 'the stub player is in use: ' + JSON.stringify(s))
    assert.equal(s.ifrId, 'pvt', 'the player keeps the id it was handed -- the id-selector trap: ' + JSON.stringify(s))
  } finally { await p.close() }
})

test('a card at the far end of a row is brought into view when it grows', { skip }, async () => {
  const p = await page()
  try {
    assert.ok(await lastTile(p), 'the last tile of the row')
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-grow'), null, { timeout: 8000 })
    await p.waitForTimeout(1600) // transition .9s, then the one scroll
    const s = await snap(p)
    assert.equal(s.width, 448, 'grown: ' + JSON.stringify({ w: s.width, h: s.height }))
    assert.ok(s.cardRight <= s.rowRight + 1, `the whole card is inside the row (${s.cardRight} <= ${s.rowRight})`)
  } finally { await p.close() }
})

test('a wide card in the Queue grows to a 16:9 box of its own, not to a poster\'s', { skip }, async () => {
  const p = await page()
  try {
    // A queue card, built the way public/app.js builds one: the .qcard is the flex item that carries the width (300 px for a
    // wide one), so growing the tile inside it without growing the card would put it over its neighbours.
    const before = await p.evaluate(() => {
      const w = document.createElement('div')
      w.className = 'rowwrap'
      w.innerHTML = '<div class="row-scroll qgrid qwide"><div class="qcard wide" data-id="501"><button class="tile wide rise" data-s="501" data-season="1" data-label="S1E1"><div class="poster ph" style="--h:200"><img class="fade in" alt="" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"><span class="wide-play"></span></div><div class="tt">Show 501</div><div class="ts">S1E1</div></button></div></div>'
      document.querySelector('#app')!.append(w)
      const t = w.querySelector('.tile') as HTMLElement
      t.focus(); t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      const r = t.getBoundingClientRect(), pr = t.querySelector('.poster') as HTMLElement
      return { w: Math.round(r.width), h: pr.offsetHeight }
    })
    assert.deepEqual(before, { w: 300, h: 169 }, 'a wide card is 300 x 169 to begin with')
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-grow'), null, { timeout: 8000 })
    await p.waitForTimeout(1000) // the card grows over .9s
    const s = await snap(p)
    assert.ok(s.grown, 'the wide card grows too')
    assert.equal(s.width, 450, 'its own width, 1.5 x 300')
    assert.equal(s.posterW, 450, 'the picture fills it')
    assert.equal(s.posterH, 253, 'its own height: 450 x 9/16')
    assert.ok(Math.abs(s.posterW / s.posterH - 16 / 9) < 0.02, `still 16:9 (${s.posterW}x${s.posterH})`)
    assert.equal(s.posterVisible, true, 'and the artwork is what is behind the player')
  } finally { await p.close() }
})

test('a plain Queue card (Ready to watch) grows to the same 16:9 box, not to a sliver', { skip }, async () => {
  const p = await page()
  try {
    // The regression: --pv-w was set on .tile and .qcard.wide only, so a plain .qcard grew to var() of nothing, fell back to
    // its content's width and shrank to 68 x 38 on the television instead of opening out.
    await p.evaluate(() => {
      const w = document.createElement('div')
      w.className = 'rowwrap'
      w.innerHTML = '<div class="row-scroll qgrid"><div class="qcard" data-id="501"><a class="tile rise" href="#/series/501"><div class="poster ph" style="--h:200"><img class="fade in" alt="" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></div><div class="tt">Show 501</div></a></div><div class="qcard" data-id="502"><a class="tile rise" href="#/series/502"><div class="poster"></div><div class="tt">Show 502</div></a></div></div>'
      document.querySelector('#app')!.prepend(w)
      ;(w.querySelector('.tile') as HTMLElement).focus()
    })
    await holdOk(p)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-grow'), null, { timeout: 8000 })
    await p.waitForTimeout(1000) // the card grows over .9s
    const s = await snap(p)
    const card = await p.evaluate(() => (document.activeElement!.parentElement as HTMLElement).offsetWidth)
    assert.equal(card, 448, 'the card itself is 448 wide')
    assert.equal(s.width, 448, 'and the tile fills it')
    assert.equal(s.posterH, 252, 'as tall as the poster was')
  } finally { await p.close() }
})

test('the picture is really shown once the player is playing, and the poster is what it grows out of', { skip }, async () => {
  const p = await page(1)
  try {
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    await p.waitForTimeout(1100) // the picture fades in over .5s after a .35s wait for the card to open: snapped at once, it is still opacity 0
    const s = await snap(p)
    assert.equal(s.ifrOpacity, '1', 'the iframe is visible, not an invisible player behind a black stage')
    assert.equal(s.veilOpacity, '0', 'and the poster veil over it has faded away')
    assert.ok(s.posterVisible, 'the artwork is still behind it')
  } finally { await p.close() }
})

test('it snaps back to poster size when you leave it (Back)', { skip }, async () => {
  const p = await page(1)
  try {
    await firstTile(p)
    const beforeRow = (await snap(p)).rowH
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    await p.waitForTimeout(400)
    const wide = await snap(p)
    assert.equal(wide.width, 448, 'grown first')
    await p.keyboard.press('Escape')
    await p.waitForFunction(() => !document.activeElement?.classList.contains('pv-grow'), null, { timeout: 4000 })
    await p.waitForTimeout(500) // the width has .3s to come back
    const s = await snap(p)
    assert.equal(s.grown, false)
    assert.equal(s.stage, false, 'the player is gone')
    assert.equal(s.width, 168, 'back to a 168 px poster')
    assert.equal(s.posterH, 252, 'and a 252 px tall picture')
    assert.equal(s.rowH, beforeRow, 'the row is the height it was')
    assert.ok(s.posterVisible, 'the artwork is what is left')
  } finally { await p.close() }
})

test('a Queue card never changes the row\'s height while it grows or comes back -- no bounce', { skip }, async () => {
  const p = await page(1)
  try {
    // A .qcard animates its own width (.3s); given its 2:3 shape back while still 448 wide, the picture was 672 tall for a
    // moment on every close and the row and everything under it jumped down and back up.
    await p.evaluate(() => {
      const w = document.createElement('div')
      w.className = 'rowwrap'
      w.innerHTML = '<div class="row-scroll qgrid">' + [501, 502, 503].map((id) => `<div class="qcard" data-id="${id}"><a class="tile" href="#/series/${id}"><div class="poster"></div><div class="tt">Show ${id}</div></a></div>`).join('') + '</div>'
      document.querySelector('#app')!.prepend(w)
      ;(w.querySelector('.tile') as HTMLElement).focus()
    })
    await holdOk(p)
    const rowH = await p.evaluate(() => (document.querySelector('#app .qgrid') as HTMLElement).offsetHeight)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    await p.waitForTimeout(500)
    // A string, not a function: tsx wraps named functions in a __name() helper the page does not have (see snap).
    const heights: number[] = await p.evaluate(`new Promise((done) => {
      const row = document.querySelector('#app .qgrid'), out = [], t0 = performance.now()
      document.dispatchEvent(new WheelEvent('wheel', { deltaY: 40 }))
      const tick = () => { out.push(row.offsetHeight, row.querySelector('.poster').offsetHeight); if (performance.now() - t0 < 700) requestAnimationFrame(tick); else done(out) }
      requestAnimationFrame(tick)
    })`)
    const rows = heights.filter((_, i) => i % 2 === 0), posters = heights.filter((_, i) => i % 2 === 1)
    assert.ok(rows.every((h) => h === rowH), `the row stays ${rowH} px on every frame: ${[...new Set(rows)].join(', ')}`)
    assert.ok(posters.every((h) => h === 252), `and the picture 252 px: ${[...new Set(posters)].join(', ')}`)
  } finally { await p.close() }
})

test('a player that never plays is put away after a while, opens the card on the TV meanwhile, and says so once in the log', { skip }, async () => {
  const p = await page(-1)
  try {
    diags.length = 0
    await firstTile(p)
    // On a television the card opens out the moment the hold completes, with the light still round it, so the hold is seen
    // to work while the trailer loads; a trailer that never starts then closes it back to its poster.
    await p.waitForFunction(() => !!document.activeElement?.querySelector('.pv-stage'), null, { timeout: 8000 })
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-grow'), null, { timeout: 8000 })
    assert.equal((await snap(p)).live, false, 'opened, but no picture is shown while nothing plays')
    await p.waitForFunction(() => !document.activeElement?.querySelector('.pv-stage'), null, { timeout: 32_000 })
    await p.waitForFunction(() => !document.activeElement?.classList.contains('pv-grow'), null, { timeout: 4000 })
    const s = await snap(p)
    assert.equal(s.stage, false, 'no player left behind')
    assert.ok(s.posterVisible, 'the poster is showing, never a black box')
    await p.waitForTimeout(200)
    const mine = diags.filter((d) => d?.area === 'trailer' && d?.ctx?.where === 'preview' && !d?.ctx?.why)
    assert.equal(mine.length, 1, 'one line per attempt, not one per frame: ' + JSON.stringify(diags))
    assert.equal(mine[0].kind, 'trailer')
    assert.equal(mine[0].ctx?.video, 'vid1', 'which video it was')
    assert.equal(mine[0].ctx?.state, null, 'the stub never reported a state, so the player had none to give')
    assert.equal(mine[0].ctx?.code, null, 'no error was reported: the wait simply ran out')
    assert.ok(diags.some((d) => d?.ctx?.why === 'direct-fail'), 'the TV tried Flix\'s own copy first, and the log says it could not: ' + JSON.stringify(diags))
  } finally { await p.close() }
})

test('inside the TV app, when Flix\'s own copies cannot be had, YouTube\'s player still plays the trailer -- never "No trailer"', { skip }, async () => {
  // The app's WebView hands the page its FlixNative bridge. Taking YouTube's player away there (0.3.178) left a box that
  // could not get its own copies saying "No trailer for this show" for every show, while the phone played them all.
  const p = await page(1, { init: `window.FlixNative = { caps: () => '{}' }` })
  try {
    diags.length = 0
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.querySelector('.pv-stage'), null, { timeout: 8000 })
    // Flix's own copies are refused (this server has none): each of the show's trailers is tried that way, then YouTube's.
    await p.waitForFunction(() => ((window as any).__ytPlayers ?? []).length > 0, null, { timeout: 40_000 })
    assert.ok(diags.some((d) => d?.ctx?.why === 'direct-fail'), 'Flix\'s own copy was tried first, and the log says it could not: ' + JSON.stringify(diags))
    assert.equal(await p.evaluate(() => /No trailer/.test(document.body.textContent ?? '')), false, 'never "No trailer for this show"')
  } finally { await p.close() }
})

test('a refused embed falls back to the artwork, and the refusal is recorded', { skip }, async () => {
  const p = await page(-1)
  try {
    diags.length = 0
    await firstTile(p)
    await p.waitForFunction(() => !!(window as any).__ytLast, null, { timeout: 12_000 })
    await p.evaluate(() => (window as any).__ytError(150))
    await p.waitForTimeout(150)
    assert.equal(diags.filter((d) => d?.ctx?.code === 150).length, 1, 'one line for the first attempt: ' + JSON.stringify(diags))
    await p.evaluate(() => (window as any).__ytError(150)) // the second video is refused too, which is the end of the list
    await p.waitForFunction(() => !document.activeElement?.classList.contains('pv-grow'), null, { timeout: 5000 })
    assert.ok((await snap(p)).posterVisible, 'still the show, not a black box')
    await p.waitForTimeout(200)
    const refused = diags.filter((d) => d?.ctx?.code === 150)
    assert.deepEqual(refused.map((d) => d?.ctx?.video), ['vid1', 'vid2'], 'one line per attempt, each naming its video')
    assert.equal(refused[0].ctx?.where, 'preview')
  } finally { await p.close() }
})

test('the trailer player tells YouTube which site it is on, and the page sends its origin (no error 153)', { skip }, async () => {
  const p = await page(1)
  try {
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    const got = await p.evaluate(() => ({ vars: (window as any).__ytLast?.opts?.playerVars, origin: location.origin, meta: document.querySelector('meta[name="referrer"]')?.getAttribute('content'), policy: (document as any).referrerPolicy ?? null }))
    assert.equal(got.vars?.origin, got.origin, 'the player is given the site it is on: ' + JSON.stringify(got.vars))
    assert.equal(got.vars?.widget_referrer, got.origin + '/')
    assert.equal(got.meta, 'strict-origin-when-cross-origin', 'the page itself says to send its origin')
  } finally { await p.close() }
})

test('a television set to remove animations still plays the trailer, and the first one to play says so', { skip }, async () => {
  // Android TV's own "remove animations" reports prefers-reduced-motion, and that alone used to stop every trailer silently.
  const p = await page(1, { reducedMotion: 'reduce' })
  try {
    diags.length = 0
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    const s = await snap(p)
    assert.ok(s.grown && s.live, 'grown and playing')
    await p.waitForTimeout(3500) // it reports what YouTube says a few seconds in, not the instant it starts
    const lines = diags.filter((d) => d?.ctx?.why === 'playing')
    assert.equal(lines.length, 1, 'one line when a trailer really plays: ' + JSON.stringify(diags))
    assert.equal(lines[0].ctx.video, 'vid1', 'naming the video')
    assert.ok('quality' in lines[0].ctx && 'time' in lines[0].ctx && 'loaded' in lines[0].ctx, 'with what YouTube says it is doing')
  } finally { await p.close() }
})

test('with the Profile switch off nothing is lit or grown, and the log says why once', { skip }, async () => {
  const p = await page(1, { init: `try { localStorage.setItem('flix.previews', 'false') } catch {}` })
  try {
    diags.length = 0
    await firstTile(p)
    await p.waitForTimeout(400)
    await lastTile(p)
    await p.waitForTimeout(6000)
    const s = await snap(p)
    assert.equal(s.grown, false)
    assert.equal(s.stage, false)
    assert.equal(await p.evaluate(() => !!document.querySelector('.pv-glow')), false, 'no light either')
    const off = diags.filter((d) => d?.area === 'trailer' && d?.ctx?.why === 'off')
    assert.equal(off.length, 1, 'one line for the page, not one per show: ' + JSON.stringify(diags))
  } finally { await p.close() }
})

test('the player is never made invisible while it starts: a veil with the poster lies over it instead', { skip }, async () => {
  // A WebView can give a video that starts inside an opacity-0 frame no picture at all, while YouTube reports it playing.
  const p = await page(-1)
  try {
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.querySelector('.pv-stage iframe'), null, { timeout: 12_000 })
    const s = await snap(p)
    assert.equal(s.ifrOpacity, '1', 'the player itself is fully opaque from the start')
    assert.equal(s.veilOpacity, '1', 'covered by the veil until it plays')
    assert.equal(s.grown, false, 'and the card has not opened out')
    const bg = await p.evaluate(() => getComputedStyle(document.activeElement!.querySelector('.pv-veil')!).backgroundImage)
    assert.match(bg, /\/api\/art\/501\/poster/, 'the veil is the poster itself')
  } finally { await p.close() }
})

test('the billboard trailer plays under its backdrop at full opacity, and the backdrop is what fades away', { skip }, async () => {
  const p = await page(1, { hero: true })
  try {
    await p.waitForFunction(() => !!document.querySelector('.hero.tr-on'), null, { timeout: 15_000 })
    await p.waitForTimeout(1600) // the backdrop fades off over 1.4s
    const s = await p.evaluate(() => {
      const box = document.querySelector('.hero .hero-tr') as HTMLElement, bd = document.querySelector('.hero .bd') as HTMLElement
      return { box: getComputedStyle(box).opacity, ifr: getComputedStyle(box.querySelector('iframe')!).opacity, bd: getComputedStyle(bd).opacity, under: !!(box.compareDocumentPosition(bd) & Node.DOCUMENT_POSITION_FOLLOWING) }
    })
    assert.deepEqual(s, { box: '1', ifr: '1', bd: '0', under: true })
  } finally { await p.close() }
})

/** The sound log of the row trailer's player (#pvt), the last one made. */
const rowSound = (p: Page) => p.evaluate(() => ((window as any).__ytPlayers as any[]).filter((x) => x.el === 'pvt').at(-1)?.snd)

test('a trailer plays with its sound, swelling in from silence once the picture shows, never all at once', { skip }, async () => {
  const p = await page(1)
  try {
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    await p.waitForTimeout(400)
    const early = await rowSound(p)
    assert.equal(early.muted, false, 'unmuted once the picture is up')
    assert.ok(early.vol > 0 && early.vol < 40, `still quiet a moment in (${early.vol})`)
    await p.waitForTimeout(1800)
    const later = await rowSound(p)
    assert.equal(later.vol, 70, 'the trailer volume (70%) once the swell is over')
    const vols = later.log.filter((x: any[]) => x[0] === 'vol').map((x: any[]) => x[1])
    assert.ok(vols.length >= 10, `a gradual rise, not a jump (${vols.length} steps)`)
    assert.ok(vols.every((v: number, i: number) => i === 0 || v >= vols[i - 1]), 'only ever rising')
    assert.ok(later.log.findIndex((x: any[]) => x[0] === 'vol') < later.log.findIndex((x: any[]) => x[0] === 'unMute'), 'the volume is set to silence before it is unmuted')
  } finally { await p.close() }
})

test('leaving, the sound eases out with the picture, and the card waits for that before it comes back', { skip }, async () => {
  const p = await page(1)
  try {
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    await p.waitForTimeout(2300)
    const at = (await rowSound(p)).log.length
    await p.keyboard.press('Escape') // put away
    await p.waitForTimeout(60)
    assert.equal((await snap(p)).grown, true, 'still open while the trailer fades back to the poster')
    await p.waitForTimeout(700)
    assert.equal((await snap(p)).grown, false, 'then it comes back')
    const out = (await rowSound(p)).log.slice(at)
    const vols = out.filter((x: any[]) => x[0] === 'vol').map((x: any[]) => x[1])
    assert.ok(vols.length >= 5 && vols.every((v: number, i: number) => i === 0 || v <= vols[i - 1]), `eased down, not cut (${vols.join(',')})`)
    assert.deepEqual(out.at(-1), ['mute'], 'and silent at the end')
  } finally { await p.close() }
})

test('a browser that will not have sound yet: the trailer goes on silently instead of stopping', { skip }, async () => {
  const p = await page(1)
  try {
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    await p.waitForTimeout(150)
    await p.evaluate(() => (window as any).__ytFire(2)) // what YouTube does when an unmuted autoplay is refused
    await p.waitForTimeout(400)
    const s = await snap(p)
    assert.equal(s.live, true, 'still playing in its card')
    const log = (await rowSound(p)).log
    assert.deepEqual(log.slice(-2), [['mute'], ['play']], 'muted and started again')
  } finally { await p.close() }
})

test('the card opens out and closes back by sliding, never by animating its width, for a Queue card too', { skip }, async () => {
  // A width animated frame by frame lays the whole row out on every frame, which a television cannot keep up with (and on
  // the TV a focus rule's own transition replaced it, so the card jumped). The width changes once; the rest is transforms.
  const p = await page(1)
  try {
    const r = await p.evaluate(async () => {
      const w = document.createElement('div')
      w.innerHTML = '<div class="row-scroll qgrid"><div class="qcard"><a class="tile" href="#/series/1"><div class="poster"></div></a></div><div class="qcard"><a class="tile" href="#/series/2"><div class="poster"></div></a></div></div>'
      document.querySelector('#app')!.append(w)
      const cards = [...w.querySelectorAll('.qcard')] as HTMLElement[], tile = cards[0].querySelector('.tile') as HTMLElement
      // Each property that transitions, with its duration ("all 0s" is the browser's way of saying none).
      const trans = [cards[0], tile].map((el) => { const cs = getComputedStyle(el), d = cs.transitionDuration.split(', '); return cs.transitionProperty.split(', ').map((q, i) => q + ' ' + (d[i % d.length])).join(', ') })
      tile.focus()
      const x0 = cards[1].getBoundingClientRect().left
      cards[0].classList.add('pv-grow'); tile.classList.add('pv-grow')
      return { trans, widthNow: cards[0].offsetWidth, x0, x1: cards[1].getBoundingClientRect().left }
    })
    assert.ok(r.trans.every((t) => !/(width|all) (?!0s)/.test(t)), 'no width transition on the card or the tile: ' + r.trans.join(' | '))
    assert.equal(r.widthNow, 448, 'the Queue card takes its grown width at once')
    assert.ok(r.x1 - r.x0 > 200, 'and the card beside it is laid out past it')
  } finally { await p.close() }
})

test('opening, the tiles beside the card slide aside by transform while the stage opens as a window', { skip }, async () => {
  const p = await page(1)
  try {
    assert.ok(await firstTile(p))
    // Slowed right down, so the middle of the opening can be looked at.
    // A string, not a function: tsx wraps named functions in a __name() helper the page does not have.
    await p.evaluate(`(() => {
      window.__pvSeen = null
      const t = document.activeElement
      const anims = (el) => (el && el.getAnimations ? el.getAnimations() : []).map((a) => Object.keys(a.effect.getKeyframes()[0]).filter((k) => !['offset', 'easing', 'composite', 'computedOffset'].includes(k)).join(','))
      new MutationObserver(() => {
        if (window.__pvSeen || !t.classList.contains('pv-grow')) return
        const st = t.querySelector('.pv-stage')
        window.__pvSeen = { next: anims(t.nextElementSibling), stage: anims(st), pane: anims(st && st.querySelector('.pv-pane')), ghost: !!t.querySelector('.pv-ghost'), w: t.offsetWidth }
      }).observe(t, { attributes: true, attributeFilter: ['class'] })
    })()`)
    await p.waitForFunction(() => !!(window as any).__pvSeen, null, { timeout: 8000 })
    const seen = await p.evaluate(() => (window as any).__pvSeen)
    assert.equal(seen.w, 448, 'the width is the grown one from the first frame')
    assert.deepEqual(seen.next, ['transform'], 'the next tile slides by transform: ' + JSON.stringify(seen))
    assert.deepEqual(seen.stage, ['transform'], 'the stage slides')
    assert.deepEqual(seen.pane, ['transform'], 'and its pane slides back, so the picture stands still')
    assert.ok(seen.ghost, 'the poster fades away over it')
  } finally { await p.close() }
})

test('on a television the billboard\'s player is put away while a row trailer plays, and started afresh after', { skip }, async () => {
  // A television has one or two video decoders, and a paused billboard keeps its own: the row's trailer then never showed a picture.
  const p = await page(1, { hero: true })
  try {
    await p.waitForFunction(() => !!document.querySelector('.hero.tr-on'), null, { timeout: 15_000 })
    const players = () => p.evaluate(() => ((window as any).__ytPlayers as any[]).filter((x) => x.el === 'htp').length)
    assert.equal(await players(), 1)
    await p.evaluate(() => document.dispatchEvent(new CustomEvent('flix:preview', { detail: { on: true } })))
    await p.waitForTimeout(300)
    assert.equal(await p.evaluate(() => !!document.querySelector('.hero-tr')), false, 'its player is gone, not just paused')
    assert.equal(await p.evaluate(() => document.querySelector('.hero')!.classList.contains('tr-on')), false, 'its still is back')
    await p.evaluate(() => document.dispatchEvent(new CustomEvent('flix:preview', { detail: { on: false } })))
    await p.waitForFunction(() => !!document.querySelector('.hero.tr-on'), null, { timeout: 8000 })
    assert.equal(await players(), 2, 'a fresh player once the row trailer has gone')
  } finally { await p.close() }
})

test('the billboard steps aside the moment a hold begins, before the row\'s player is made', { skip }, async () => {
  const p = await page(1, { init: `window.__pv = []; document.addEventListener('flix:preview', (e) => window.__pv.push([e.detail.on, !!document.querySelector('.pv-stage')]))` })
  try {
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    const ev = await p.evaluate(() => (window as any).__pv)
    assert.deepEqual(ev[0], [true, false], 'asked before there is a row player: ' + JSON.stringify(ev))
    assert.equal(ev.length, 1, 'once: ' + JSON.stringify(ev))
    await p.keyboard.press('Escape')
    await p.waitForTimeout(300)
    assert.equal((await p.evaluate(() => (window as any).__pv)).at(-1)[0], false, 'and told when it is put away')
  } finally { await p.close() }
})

test('a television set to remove animations still shows the light round the poster during a hold', { skip }, async () => {
  const p = await page(1, { reducedMotion: 'reduce' })
  try {
    await firstTile(p)
    await p.waitForSelector('.pv-glow', { timeout: 2000 })
    const g = await p.evaluate(() => { const el = document.querySelector('.pv-glow') as HTMLElement; const b = getComputedStyle(el.querySelector('b') as Element, '::before'); return { display: getComputedStyle(el).display, spin: b.animationName, dur: b.animationDuration, runs: b.animationIterationCount } })
    assert.notEqual(g.display, 'none', 'the light is drawn')
    assert.equal(g.spin, 'pvSpin', 'and the tracer goes round')
    // The page-wide reduced-motion blanket (.01ms, once) used to outrank this on a TV, leaving the tracer still.
    assert.equal(g.dur, '2.4s', 'at its own pace')
    assert.equal(g.runs, 'infinite', 'for as long as the hold lasts')
  } finally { await p.close() }
})

test('a trailer that reaches its end shrinks back to the poster, the highlight still on it', { skip }, async () => {
  const p = await page(1)
  try {
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    await p.evaluate(() => (window as any).__ytFire(0))
    await p.waitForTimeout(900)
    const s = await snap(p)
    assert.equal(s.grown, false, 'back to a poster')
    assert.equal(await p.evaluate(() => !!document.activeElement?.closest('#app .tile')), true, 'the highlight stays on the show')
    assert.equal(await p.evaluate(() => !!document.querySelector('.pv-load.no')), false, 'and nothing says it would not start')
  } finally { await p.close() }
})

test('OK let go before the hold has really begun is an ordinary press: the show opens, no trailer', { skip }, async () => {
  const p = await page(1)
  try {
    await firstTile(p)
    await p.waitForTimeout(100)
    await p.evaluate(() => (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true, cancelable: true })))
    await p.waitForTimeout(400)
    assert.match(await p.evaluate(() => location.hash), /series\/501/)
    // A player may have started loading under the poster during the hold; letting go puts it away unseen.
    assert.equal(await p.evaluate(() => !!document.querySelector('.pv-stage, .pv-grow, .pv-live')), false, 'no trailer left')
  } finally { await p.close() }
})

test('OK held but let go a moment before the hold completes still plays the trailer, and the show does not open', { skip }, async () => {
  const p = await page(1)
  try {
    await firstTile(p)
    await p.waitForTimeout(600)
    await p.evaluate(() => (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true, cancelable: true })))
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    assert.doesNotMatch(await p.evaluate(() => location.hash), /series/, 'the show did not open')
  } finally { await p.close() }
})

test('OK on the open trailer goes to the show\'s page', { skip }, async () => {
  const p = await page(1)
  try {
    await firstTile(p)
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    await p.evaluate(() => (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true, cancelable: true })))
    await p.waitForTimeout(200)
    assert.doesNotMatch(await p.evaluate(() => location.hash), /series/, 'letting go of the hold does not open the show')
    await p.keyboard.press('Enter')
    await p.waitForTimeout(400)
    assert.match(await p.evaluate(() => location.hash), /series\/501/)
  } finally { await p.close() }
})

/** What a Google TV's WebView does with OK: nothing while it is held, then keydown and keyup together as it is let go. */
const lateOk = (p: Page) => p.evaluate(() => {
  for (const type of ['keydown', 'keyup']) (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent(type, { key: 'Enter', bubbles: true, cancelable: true }))
})
const focusFirst = (p: Page) => p.evaluate(() => { (document.querySelector('#app .row-scroll .tile[data-s="501"], #app .row-scroll .tile[href="#/series/501"]') as HTMLElement).focus() })

test('the app on a TV says when OK goes down: holding it plays the trailer, and the late keys from letting go do not open the show', { skip }, async () => {
  const p = await page(1)
  try {
    await focusFirst(p)
    assert.equal(await p.evaluate(() => (window as any).__flixOk(true)), true, 'the page took the press')
    await p.waitForTimeout(300)
    assert.equal(await p.evaluate(() => !!document.querySelector('#app .tile .pv-glow')), true, 'the light gathers while held')
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    await p.evaluate(() => (window as any).__flixOk(false))
    await lateOk(p)
    await p.waitForTimeout(300)
    assert.doesNotMatch(await p.evaluate(() => location.hash), /series/, 'letting go leaves the trailer playing')
    assert.equal(await p.evaluate(() => !!document.activeElement?.classList.contains('pv-live')), true)
    // Pressed again: the show's page, and that press's own late keys press nothing on it.
    await p.evaluate(() => (window as any).__flixOk(true))
    await p.waitForTimeout(100)
    await lateOk(p)
    await p.evaluate(() => (window as any).__flixOk(false))
    await p.waitForTimeout(400)
    assert.match(await p.evaluate(() => location.hash), /series\/501/)
  } finally { await p.close() }
})

test('the app on a TV: the WebView\'s keys for a hold, however late they come, do not open the show', { skip }, async () => {
  const p = await page(1)
  try {
    await focusFirst(p)
    await p.evaluate(() => (window as any).__flixOk(true))
    await p.waitForFunction(() => !!document.activeElement?.classList.contains('pv-live'), null, { timeout: 12_000 })
    await p.evaluate(() => (window as any).__flixOk(false))
    // A busy page: the WebView's keydown and keyup for the press come a second and a half after it was let go.
    await p.waitForTimeout(1500)
    await lateOk(p)
    await p.waitForTimeout(400)
    assert.doesNotMatch(await p.evaluate(() => location.hash), /series/, 'the trailer carries on')
    assert.equal(await p.evaluate(() => !!document.activeElement?.classList.contains('pv-live')), true)
  } finally { await p.close() }
})

test('the app on a TV: OK tapped is an ordinary press, opening the show once', { skip }, async () => {
  const p = await page(1)
  try {
    await focusFirst(p)
    await p.evaluate(() => { (window as any).__clicks = 0; document.addEventListener('click', () => (window as any).__clicks++, true); (window as any).__flixOk(true) })
    await p.waitForTimeout(100)
    await lateOk(p)
    await p.evaluate(() => (window as any).__flixOk(false))
    await p.waitForTimeout(400)
    assert.match(await p.evaluate(() => location.hash), /series\/501/)
    assert.equal(await p.evaluate(() => (window as any).__clicks), 1, 'one press, one click')
    assert.equal(await p.evaluate(() => !!document.querySelector('.pv-stage, .pv-grow, .pv-live')), false, 'no trailer left')
  } finally { await p.close() }
})

test('a mouse held on a show for two seconds opens its trailer too, and its click does not open the show', { skip }, async () => {
  const p = await page(1)
  try {
    const b = await p.evaluate(() => { const t = document.querySelector('#app .row-scroll .tile') as HTMLElement; t.scrollIntoView({ block: 'center' }); const r = t.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 3 } })
    await p.mouse.move(b.x, b.y)
    await p.mouse.down()
    await p.waitForTimeout(2300)
    await p.mouse.up()
    await p.waitForFunction(() => !!document.querySelector('#app .tile.pv-live'), null, { timeout: 8000 })
    assert.doesNotMatch(await p.evaluate(() => location.hash), /series/)
  } finally { await p.close() }
})

/*
 * The remote as Android's WebView really delivers it: real key input (not an event made up inside the page), with Blink's
 * spatial navigation switched on -- the WebView turns it on at the first d-pad press -- and the key repeating while held.
 * The tests above dispatch a KeyboardEvent from script, which skips everything the browser itself does with a key (its
 * default actions, spatial navigation's own handling of Enter), and that is where a hold on the TV went wrong.
 */
const realOk = async (p: Page, holdMs: number) => {
  const cdp = await p.context().newCDPSession(p)
  const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
  await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', unmodifiedText: '\r', ...key })
  const t0 = Date.now()
  // Android repeats a held key after 400 ms, then every 50 ms, each one a keydown (and a char) with autoRepeat set.
  if (holdMs > 400) {
    await p.waitForTimeout(400)
    while (Date.now() - t0 < holdMs) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', autoRepeat: true, ...key })
      await cdp.send('Input.dispatchKeyEvent', { type: 'char', autoRepeat: true, text: '\r', unmodifiedText: '\r', ...key })
      await p.waitForTimeout(50)
    }
  } else await p.waitForTimeout(holdMs)
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
  await cdp.detach()
}
async function spatnavPage(): Promise<{ p: Page; close: () => Promise<void> }> {
  const b = await chromium.launch({ executablePath: EXE, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--enable-spatial-navigation'] })
  const p = await b.newPage({ viewport: { width: 1280, height: 800 }, userAgent: UA })
  await p.route('https://www.youtube.com/iframe_api', (r) => r.fulfill({ contentType: 'text/javascript', body: YT_STUB }))
  await p.addInitScript({ content: `window.__ytState = 1; window.__errs = []` })
  await p.goto(base + '/')
  await p.waitForFunction(() => (document.querySelector('#app') as HTMLElement | null)?.innerHTML.trim().length! > 0, null, { timeout: 20_000 })
  await p.waitForTimeout(300)
  await p.evaluate(() => { (document.querySelector('#app .row-scroll .tile[data-s="501"], #app .row-scroll .tile[href="#/series/501"]') as HTMLElement).focus() })
  return { p, close: () => b.close() }
}

test('the real remote, as the WebView delivers it: OK held two and a half seconds plays the trailer and letting go does not open the show', { skip }, async () => {
  const { p, close } = await spatnavPage()
  try {
    const glowSeen = p.waitForFunction(() => !!document.querySelector('#app .tile .pv-glow'), null, { timeout: 1500 })
    const holding = realOk(p, 2600)
    await glowSeen // the light gathers while the button is still down
    await p.waitForFunction(() => !!document.querySelector('#app .tile.pv-live'), null, { timeout: 12_000 })
    await holding
    await p.waitForTimeout(500)
    assert.doesNotMatch(await p.evaluate(() => location.hash), /series/, 'letting go leaves the trailer playing')
    assert.equal(await p.evaluate(() => !!document.querySelector('#app .tile.pv-live')), true)
  } finally { await close() }
})

test('the real remote: a quick OK opens the show, with no trailer', { skip }, async () => {
  const { p, close } = await spatnavPage()
  try {
    await realOk(p, 120)
    await p.waitForFunction(() => /series\/501/.test(location.hash), null, { timeout: 5000 })
    assert.equal(await p.evaluate(() => !!document.querySelector('.pv-stage, .pv-live')), false)
  } finally { await close() }
})

test('the real remote with the app\'s word on OK (the WebView holding its keydown back to the release): the hold still plays the trailer', { skip }, async () => {
  const { p, close } = await spatnavPage()
  try {
    await p.evaluate(() => (window as any).__flixOk(true))
    await p.waitForFunction(() => !!document.querySelector('#app .tile.pv-live'), null, { timeout: 12_000 })
    await p.evaluate(() => (window as any).__flixOk(false))
    await realOk(p, 30) // the WebView's own keydown and keyup, arriving only now
    await p.waitForTimeout(500)
    assert.doesNotMatch(await p.evaluate(() => location.hash), /series/)
    assert.equal(await p.evaluate(() => !!document.querySelector('#app .tile.pv-live')), true)
  } finally { await close() }
})

test('the WebView turning the release of a held OK into a click of its own does not open the show under the trailer', { skip }, async () => {
  const { p, close } = await spatnavPage()
  try {
    await p.evaluate(() => (window as any).__flixOk(true))
    await p.waitForFunction(() => !!document.querySelector('#app .tile.pv-live'), null, { timeout: 12_000 })
    await p.evaluate(() => (window as any).__flixOk(false))
    const b = await p.evaluate(() => { const r = document.querySelector('#app .tile.pv-live')!.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })
    await p.mouse.click(b.x, b.y) // a trusted click, as the WebView's own would be
    await p.waitForTimeout(500)
    assert.doesNotMatch(await p.evaluate(() => location.hash), /series/)
    assert.equal(await p.evaluate(() => !!document.querySelector('#app .tile.pv-live')), true)
  } finally { await close() }
})
