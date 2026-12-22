// The wait before an episode starts (Brian):
//  - an episode already on the box must never get the download screen, however long it takes to open: the Flix logo stays
//    (slowing down) and the show zooms out of it. A 20-second timer used to put the download screen over it whenever the
//    engine said the file was short of whole (a re-check after a restart);
//  - the wait's ambient sound must go once the episode plays, by whatever path it starts;
//  - the download screen is for a first download only: an episode the server says is already here never gets it, even while
//    the engine is busy with its file, and a "first time" never gets it while the engine is only re-checking a finished file;
//  - the facts card is always beside "Watch this while you wait": with no facts about the show, the episode's summary;
//  - an episode really being downloaded shows its facts and "Watch this while you wait" from the moment the download
//    screen is up, not only once the wait has run past twenty seconds or a minute.
// The player runs for real in Chromium against a stubbed server and a stubbed media element, on Playwright's clock.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { chromium, type Browser, type Page } from 'playwright-core'

const EXE = ['/opt/pw-browsers/chromium', process.env.CHROMIUM_PATH, '/usr/bin/chromium'].find((p) => p && existsSync(p))
const skip = !EXE ? 'needs a Chromium (CHROMIUM_PATH or /usr/bin/chromium)' : false
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url))

/** The media element of player-bar.test.ts, except that while window.__hold is set play() does nothing (a slow open). */
const MEDIA = `(() => {
  const S = new WeakMap()
  const st = (el) => { let x = S.get(el); if (!x) { x = { paused: true, t: 0, dur: 1400, rs: 4, seeking: false, src: '' }; S.set(el, x) } return x }
  const P = HTMLMediaElement.prototype
  const def = (k, o) => Object.defineProperty(P, k, Object.assign({ configurable: true }, o))
  def('paused', { get() { return st(this).paused } })
  def('currentTime', { get() { return st(this).t }, set(v) { st(this).t = Number(v) || 0 } })
  def('duration', { get() { return st(this).dur } })
  def('readyState', { get() { return st(this).rs } })
  def('seeking', { get() { return st(this).seeking } })
  def('src', { get() { return st(this).src }, set(v) { st(this).src = String(v) } })
  def('currentSrc', { get() { return st(this).src } })
  def('videoWidth', { get() { return 1920 } })
  def('videoHeight', { get() { return 1080 } })
  def('buffered', { get() { return { length: 0, start() { return 0 }, end() { return 0 } } } })
  P.play = function () { const x = st(this); if (window.__hold) { window.__wanted = true; return Promise.resolve() } if (x.paused) { x.paused = false; this.dispatchEvent(new Event('play')); this.dispatchEvent(new Event('playing')) } return Promise.resolve() }
  P.pause = function () { const x = st(this); if (!x.paused) { x.paused = true; this.dispatchEvent(new Event('pause')) } }
  P.load = function () { const el = this, x = st(this); x.t = 0; this.dispatchEvent(new Event('loadstart')); setTimeout(() => { el.dispatchEvent(new Event('loadedmetadata')); el.dispatchEvent(new Event('durationchange')); el.dispatchEvent(new Event('canplay')) }, 0) }
  P.fastSeek = function (t) { st(this).t = Number(t) || 0 }
  setInterval(() => {
    for (const el of document.querySelectorAll('video')) { const x = st(el); if (x.paused) continue; x.t += 0.5; el.dispatchEvent(new Event('timeupdate')) }
  }, 500)
})()`

/** Every oscillator started and not yet told to stop: the ambience's run until it is ended; the sting's are stopped as made. */
const AUDIO = `(() => {
  window.__osc = new Set()
  const O = OscillatorNode.prototype, start = O.start, stop = O.stop
  O.start = function (...a) { window.__osc.add(this); return start.apply(this, a) }
  O.stop = function (...a) { window.__osc.delete(this); return stop.apply(this, a) }
})()`

let watch: Record<string, unknown> = {}
let status: Record<string, unknown> = {}
let facts: Record<string, unknown> = { facts: [{ tag: 'Cast', text: 'A fact about the show.' }], source: { name: 'Wikipedia' } }
const INFO = { url: '/media.mp4', mode: 'direct', duration: 1400, seekable: true, audio: [], audioIndex: 0, subs: [], qualities: [1080], quality: 1080 }

let infoFails = 0
let infoArriving = 0
let freed = false
let trailerReel: Record<string, unknown> = {}
let meanCount = 3
let server: Server | null = null, base = '', browser: Browser | null = null
before(async () => {
  if (skip) return
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const p = url.pathname
    const send = (type: string, body: string | Buffer) => { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body) }
    const json = (v: unknown) => send('application/json', JSON.stringify(v))
    if (p.startsWith('/api/')) {
      if (p === '/api/me') return json({ user: { id: 1, name: 'Viewer', is_admin: 0, avatar: null }, needsSetup: false })
      if (p === '/api/device-token') return json({ token: 'stub' })
      if (p === '/api/home') return json({ sections: [], myList: [], ready: [], picked: [], because: null, hero: null, listIds: [] })
      if (p === '/api/continue' || p === '/api/leaving') return json({ items: [] })
      if (p === '/api/watch') {
        if (watch.noRoom) { res.writeHead(507, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'No room', space: true, need: 2e9 })); return }
        return json(watch)
      }
      if (p === '/api/space/advice') return json(freed
        ? { space: { total: 1e12, free: 6e10, floor: 5e10, room: 1e10 }, shows: [], canFree: true }
        : { space: { total: 1e12, free: 1e9, floor: 5e10, room: 0 }, shows: [{ seriesId: 6, name: 'Other Show', tier: 'watched', waiting: [], bytes: 3e10, episodes: 10 }, { seriesId: 7, name: 'Third Show', tier: 'watched', waiting: [], bytes: 2e9, episodes: 2 }], canFree: true })
      if (p === '/api/space/free') { freed = true; watch = { ...watch, noRoom: false }; return json({ ok: true, freed: 3e10 }) }
      if (p === '/api/series/5/facts') return json(facts)
      if (p === '/api/meanwhile') {
        const items = [{ seriesId: 6, series: 'Other Show', season: 1, label: 'S01E02', title: 'Two', left: 0 },
          { seriesId: 7, series: 'Third Show', season: 2, label: 'S02E05', title: 'Five', left: 12 },
          { seriesId: 8, series: 'Fourth Show', season: 1, label: 'S01E01', title: 'Pilot', left: 0 }].slice(0, meanCount)
        return json({ item: items[0] ?? null, items })
      }
      if (p === '/api/trailer/5') return json(trailerReel)
      if (p === '/api/series/5') return json({ series: { rating: 'TV-MA', ratingSource: 'imdb' }, seasons: [], episodes: [] })
      if (/^\/api\/stream\/\d+\/\d+\/info/.test(p)) {
        // A proxy giving up on a slow answer (Cloudflare's 524): its own HTML page, not Flix's JSON.
        if (infoArriving > 0) { infoArriving--; res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'Still arriving: ffprobe failed (code=1 signal=null killed=false budgetMs=900000): http://127.0.0.1:8096/api/stream/1/1/raw?k=***: End of file', arriving: true })); return }
        if (infoFails > 0) { infoFails--; res.writeHead(524, { 'content-type': 'text/html' }); res.end('<html>A timeout occurred</html>'); return }
        return json(INFO)
      }
      // A real download: the file's own progress grows a little with every answer (the player waits to see bytes arriving).
      if (/^\/api\/stream\/\d+\/\d+\/status$/.test(p)) {
        if (status.state === 'downloading' && !status.still && typeof status.fileProgress === 'number' && status.fileProgress < 1) status = { ...status, fileProgress: Math.min(0.998, (status.fileProgress as number) + 0.0005) }
        return json(status)
      }
      return json({})
    }
    const files: Record<string, [string, string]> = {
      '/': ['public/index.html', 'text/html'],
      '/app.js': ['public/app.js', 'text/javascript'], '/player.js': ['public/player.js', 'text/javascript'],
      '/style.css': ['public/style.css', 'text/css'], '/downloads.js': ['public/downloads.js', 'text/javascript'],
      '/playclock.js': ['public/playclock.js', 'text/javascript'], '/nativevideo.js': ['public/nativevideo.js', 'text/javascript'],
      '/manifest.webmanifest': ['public/manifest.webmanifest', 'application/manifest+json'],
    }
    const f = files[p]
    if (f) return send(f[1], read(f[0]))
    if (p === '/sw.js' || p.startsWith('/vendor/')) return send('text/javascript', '')
    res.writeHead(404); res.end()
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server!.address() as any).port}`
  browser = await chromium.launch({ executablePath: EXE, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] })
})
after(async () => { await browser?.close(); await new Promise<void>((r) => (server ? server.close(() => r()) : r())) })

/** Open the episode with its start held back (window.__hold), on Playwright's clock. */
async function open(viewport = { width: 1280, height: 800 }, ready = '#pl video'): Promise<Page> {
  const page = await browser!.newPage({ viewport })
  await page.clock.install()
  await page.addInitScript({ content: MEDIA })
  await page.addInitScript({ content: AUDIO })
  await page.addInitScript({ content: 'window.__hold = true' })
  await page.goto(`${base}/`)
  await page.clock.runFor(500)
  await page.waitForFunction(() => !!document.getElementById('av'), null, { timeout: 15_000 })
  await page.evaluate(() => { location.hash = '#/play/5/1/S01E01' })
  await page.clock.runFor(500)
  await page.waitForSelector(ready, { timeout: 15_000 })
  return page
}
/** The held start goes ahead: the picture plays. */
const release = (page: Page) => page.evaluate(() => { (window as any).__hold = false; for (const v of document.querySelectorAll('video')) (v as HTMLVideoElement).play() })
const run = async (page: Page, ms: number) => { for (let t = 0; t < ms; t += 1000) { await page.clock.runFor(1000); await page.waitForTimeout(5) } }
const screen = (page: Page) => page.evaluate(() => ({
  intro: !!document.querySelector('#pintro'), first: !!document.querySelector('#wait.first'), bar: !(document.querySelector('#pnow') as HTMLElement)?.hidden,
  facts: (document.querySelector('#pwhile') as HTMLElement)?.hidden === false ? document.querySelector('#pwo')?.textContent : null, mean: !!document.querySelector('#pmean'),
  osc: (window as any).__osc.size as number,
}))

test('an episode on the box that is slow to open keeps the logo, never the download screen, and its sound goes when it plays', { skip }, async () => {
  watch = { torrentId: 9001, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: false }
  // The engine re-checking the finished file: well short of whole, nothing arriving.
  status = { fileProgress: 0.4, dlspeed: 0, seeds: 9, peers: 2, size: 1e9, state: 'checkingUP' }
  const page = await open()
  try {
    await run(page, 30_000)
    const s = await screen(page)
    assert.equal(s.intro, true, 'the Flix logo is still up after thirty seconds')
    assert.equal(s.bar, false, 'no download bar')
    assert.equal(s.first, false, 'no download screen')
    assert.ok(s.osc > 0, 'the wait has its ambience (the test can see it)')
    await release(page)
    await run(page, 8000)
    const after = await screen(page)
    assert.equal(after.osc, 0, 'the ambience has stopped now the episode plays')
    assert.equal(await page.evaluate(() => document.querySelector('#wait')?.classList.contains('gone')), true, 'the wait screen has gone')
  } finally { await page.close() }
})

test('an episode really being downloaded shows its facts and "Watch this while you wait" from the start', { skip }, async () => {
  watch = { torrentId: 9002, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: true }
  // A quick one: about nine seconds left, which never offered something to watch before.
  status = { fileProgress: 0.1, dlspeed: 1e7, seeds: 9, peers: 2, size: 1e8, state: 'downloading' }
  const page = await open()
  try {
    await run(page, 4000)
    const s = await screen(page)
    assert.equal(s.bar, true, 'the download screen is up')
    assert.equal(s.facts, 'A fact about the show.', 'its facts are on it')
    assert.equal(s.mean, true, '"Watch this while you wait" is on it')
    await release(page)
    await run(page, 8000)
    assert.equal((await screen(page)).osc, 0, 'nothing of the wait is still sounding')
  } finally { await page.close() }
})

test('the ambience never starts once the picture is moving, even when the first frame was never announced', { skip }, async () => {
  watch = { torrentId: 9003, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: false }
  status = { fileProgress: 1, dlspeed: 0, seeds: 9, peers: 2, size: 1e9, state: 'uploading' }
  const page = await open()
  try {
    await run(page, 7000)
    assert.ok((await screen(page)).osc > 0, 'a wait past six seconds has its ambience')
    // A WebView that plays without ever saying 'playing': the clock moves, the element is not paused.
    await page.evaluate(`(() => { window.__hold = false; for (const v of document.querySelectorAll('video')) { let t = 0
      Object.defineProperty(v, 'paused', { configurable: true, get: () => false })
      Object.defineProperty(v, 'buffered', { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => 1e4 }) })
      Object.defineProperty(v, 'currentTime', { configurable: true, get: () => (t += 0.25), set() {} }) } })()`)
    await run(page, 6000)
    assert.equal((await screen(page)).osc, 0, 'the moving picture silenced it')
  } finally { await page.close() }
})

test('an episode on the box never gets the download screen, even while the engine is busy fetching around it', { skip }, async () => {
  watch = { torrentId: 9004, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: false }
  status = { fileProgress: 0.5, dlspeed: 4e6, seeds: 9, peers: 2, size: 1e9, state: 'downloading' }
  const page = await open()
  try {
    await run(page, 40_000)
    const s = await screen(page)
    assert.equal(s.intro, true, 'the Flix logo is still up')
    assert.equal(s.first || s.bar, false, 'no download screen')
  } finally { await page.close() }
})

test('the engine saying "downloading" while nothing of the file arrives keeps the logo, not the download screen', { skip }, async () => {
  // The server could not confirm the file was whole (firstTime), and the engine reports the torrent as fetching (re-adding
  // it, or busy with other files), but this file's progress never moves: the server is only slow to open it.
  watch = { torrentId: 9013, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: true }
  status = { fileProgress: 0.4, dlspeed: 3e6, seeds: 9, peers: 2, size: 1e9, state: 'stalledDL', still: true }
  const page = await open()
  try {
    await run(page, 20_000)
    assert.equal((await screen(page)).first, false, 'no download screen while nothing of the file arrives')
    // Bytes of it start arriving: now it is a download.
    status = { ...status, state: 'downloading', still: false }
    await run(page, 4000)
    assert.equal((await screen(page)).first, true, 'the download screen, once the file is seen growing')
  } finally { await page.close() }
})

test('a "first time" whose file the engine is only re-checking keeps the logo', { skip }, async () => {
  watch = { torrentId: 9005, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: true }
  status = { fileProgress: 0.3, dlspeed: 0, seeds: 9, peers: 2, size: 1e9, state: 'checkingResumeData' }
  const page = await open()
  try {
    await run(page, 10_000)
    // ...and then is seen whole: still the logo, never a download screen with a full bar.
    status = { fileProgress: 1, dlspeed: 0, seeds: 9, peers: 2, size: 1e9, state: 'uploading' }
    await run(page, 5000)
    const s = await screen(page)
    assert.equal(s.intro, true, 'the Flix logo is still up')
    assert.equal(s.first || s.bar, false, 'no download screen')
  } finally { await page.close() }
})

// The two ways an episode that was on the box still got "the start of the downloading show screen (large image in the middle)".
const framed = (page: Page) => page.evaluate(() => { const f = document.querySelector('#pframe') as HTMLElement | null; return !!f && f.offsetHeight > 0 })

test('the server saying the file is on the box outranks a "first time" guessed as it was opened, whatever the engine is fetching', { skip }, async () => {
  // The episode after one trimmed out of its pack: 98% and growing, downloading, and on the box all along.
  watch = { torrentId: 9020, fileIndex: 1, seriesName: 'Test Show', label: 'S01E02', quality: '1080p', position: 0, next: null, firstTime: true }
  status = { fileProgress: 0.98, dlspeed: 4e6, seeds: 9, peers: 2, size: 1e9, state: 'downloading', onBox: true }
  const page = await open()
  try {
    await run(page, 12_000)
    const s = await screen(page)
    assert.equal(s.intro, true, 'the Flix logo is still up')
    assert.equal(s.first || s.bar || await framed(page), false, 'no download screen')
  } finally { await page.close() }
  // And the other way: thought to be here, but it is still being fetched. That is a download, and says so.
  watch = { ...watch, torrentId: 9021, firstTime: false }
  status = { fileProgress: 0.1, dlspeed: 4e6, seeds: 9, peers: 2, size: 1e9, state: 'downloading', onBox: false }
  const page2 = await open()
  try {
    await run(page2, 6000)
    assert.equal((await screen(page2)).first, true, 'a download gets the download screen')
    assert.equal(await framed(page2), true)
  } finally { await page2.close() }
})

test('swapping to another copy that is on the box shows the logo, never the framed picture', { skip }, async () => {
  watch = { torrentId: 9022, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: false }
  status = { fileProgress: 1, dlspeed: 0, seeds: 9, peers: 2, size: 1e9, state: 'stalledUP', onBox: true }
  const page = await open()
  try {
    await run(page, 5000); await release(page); await run(page, 5000)
    assert.equal(await page.evaluate(() => !!document.querySelector('#pintro')), false, 'the opening is over')
    const swap = async () => {
      await page.evaluate(() => { (window as any).__hold = true; (document.querySelector('#rep') as HTMLElement).click() })
      await page.clock.runFor(500)
      await page.locator('button', { hasText: 'Try another copy' }).click()
    }
    await swap(); await run(page, 3000)
    const at = await page.evaluate(() => ({ up: !document.querySelector('#wait')!.classList.contains('gone'), msg: document.querySelector('#msg')!.textContent }))
    assert.deepEqual(at, { up: true, msg: 'Finding a faster source…' })
    assert.equal(await framed(page), false, 'no framed picture over a copy that is here')
    // The next copy is one to download: now it is the download screen's turn, starting from that copy's own progress.
    watch = { ...watch, torrentId: 9023, firstTime: true }
    status = { fileProgress: 0.1, dlspeed: 2e5, seeds: 9, peers: 2, size: 1e9, state: 'downloading', onBox: false }
    await swap(); await run(page, 6000)
    assert.equal((await screen(page)).first, true)
    assert.equal(await framed(page), true)
    assert.ok(await page.evaluate(() => parseFloat((document.querySelector('#pfill') as HTMLElement).style.width) < 50), 'the bar is not left where the last copy had it')
  } finally { await page.close() }
})

test("with nothing known about the show, the facts card holds the episode's summary beside the suggestion", { skip }, async () => {
  const kept = facts
  facts = { facts: [], source: null }
  watch = { torrentId: 9006, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: true, overview: 'A long enough summary of what happens in this episode of the show.' }
  status = { fileProgress: 0.1, dlspeed: 1e6, seeds: 9, peers: 2, size: 1e9, state: 'downloading' }
  const page = await open()
  try {
    await run(page, 5000)
    const s = await screen(page)
    assert.equal(s.facts, 'A long enough summary of what happens in this episode of the show.')
    assert.equal(s.mean, true)
    assert.equal(await page.evaluate(() => document.querySelector('#wait')!.classList.contains('nofacts')), false)
  } finally { facts = kept; await page.close() }
})

test('the opening keeps its work off the main thread, and leaves nothing running once the player closes', { skip }, async () => {
  const page = await open()
  try {
    const state = await page.evaluate(() => {
      const streaks = [...document.querySelectorAll('#pintro .pi-fx i')] as HTMLElement[]
      const anims = streaks.flatMap((el) => el.getAnimations())
      ;(window as any).__warp = anims
      const mark = [...document.querySelectorAll('#wait > .mark, #wait > .mark *')].flatMap((el) => el.getAnimations())
      return {
        streaks: streaks.length,
        // Web Animations, not the stylesheet's looping piWarp (a CSS animation reports every loop to the page).
        waapi: anims.filter((a) => a.constructor.name === 'Animation').length,
        cssOff: streaks.every((el) => el.style.animation === 'none' || el.style.animationName === 'none'),
        intro: document.getElementById('wait')!.classList.contains('intro'),
        // Hidden under the opening, the wait screen's logo is laid out but its animations wait, paused.
        markRunning: mark.filter((a) => a.playState === 'running').map((a) => (a as any).animationName),
        markPaused: mark.filter((a) => a.playState === 'paused').length,
      }
    })
    assert.ok(state.streaks > 0, 'the opening has its streaks')
    assert.equal(state.waapi, state.streaks, 'every streak is a Web Animation')
    assert.ok(state.cssOff, "the stylesheet's piWarp is off on them")
    assert.ok(state.intro, 'still the opening')
    assert.deepEqual(state.markRunning, [], 'nothing of the hidden logo runs under the opening')
    assert.ok(state.markPaused > 0, "the hidden logo's animations are there, paused")
    // Leaving the player: an animation outlives its element, so the streaks must have been cancelled, not just taken off the page.
    await page.evaluate(() => { location.hash = '#/' })
    await page.clock.runFor(1500)
    const left = await page.evaluate(() => ((window as any).__warp as Animation[]).filter((a) => a.playState !== 'idle').length)
    assert.equal(left, 0, 'every streak was cancelled')
  } finally { await page.close() }
})

test('a proxy timing out the opening of a file still arriving is waited out, never shown as "Flix answered 524"', { skip }, async () => {
  watch = { torrentId: 9006, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: true }
  status = { fileProgress: 0.2, dlspeed: 1e6, seeds: 9, peers: 2, size: 1e9, state: 'downloading' }
  infoFails = 2
  const page = await open()
  try {
    await run(page, 15_000)
    assert.equal(infoFails, 0, 'the opening was asked again after each timeout')
    assert.equal(await page.evaluate(() => !!document.querySelector('#again')), false, 'no error screen')
    assert.equal((await screen(page)).bar, true, 'the download screen is still up')
    await release(page)
    await run(page, 8000)
    assert.equal(await page.evaluate(() => document.querySelector('#wait')?.classList.contains('gone')), true, 'the episode plays')
  } finally { infoFails = 0; await page.close() }
})

test('a partly downloaded episode the server cannot read yet is waited for, never "Flix couldn\'t open this episode"', { skip }, async () => {
  watch = { torrentId: 9007, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: true }
  status = { fileProgress: 0.3, dlspeed: 1e6, seeds: 9, peers: 2, size: 1e9, state: 'downloading' }
  infoArriving = 50 // past the 40 asks a proxy timeout gets: this one is waited out for as long as it takes
  const page = await open(undefined, '#wait.first').catch(async (e) => { infoArriving = 0; throw e })
  try {
    await run(page, 160_000)
    assert.equal(infoArriving, 0, 'asked again after every "still arriving"')
    assert.equal(await page.evaluate(() => !!document.querySelector('#again')), false, 'no error screen')
    assert.equal((await screen(page)).bar, true, 'the download screen is still up')
    await run(page, 4000)
    await page.waitForSelector('#pl video', { timeout: 15_000 })
    await release(page)
    await run(page, 8000)
    assert.equal(await page.evaluate(() => document.querySelector('#wait')?.classList.contains('gone')), true, 'the episode plays')
  } finally { infoArriving = 0; await page.close() }
})

test('the bar runs to when the episode can start, not to the whole file', { skip }, async () => {
  // 2 GB, 20 minutes long: 1.67 MB/s of picture. At 1 MB/s it can start once 1 - 0.8 / 1.67 = 52% is here, so a file 26%
  // downloaded is halfway along the bar, and the time shown is to that point, not to the end.
  watch = { torrentId: 9009, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: true, runtime: 20 }
  status = { fileProgress: 0.26, dlspeed: 1e6, seeds: 9, peers: 2, size: 2e9, state: 'downloading' }
  const page = await open()
  try {
    await run(page, 6000)
    const bar = await page.evaluate("Math.round(parseFloat(document.querySelector('#pfill').style.width))") as number
    assert.ok(bar >= 48 && bar <= 52, `the bar is about halfway (${bar}%)`)
    assert.match(await page.evaluate("document.querySelector('#pstats').textContent"), /^26% downloaded/)
    assert.match(await page.evaluate("document.querySelector('#peta').textContent"), /About (8|9) minutes to go/) // 26% of 2 GB at 1 MB/s
    // Fast enough to keep ahead of the picture: the bar is full though most of the file has still to come.
    status = { ...status, fileProgress: 0.3, dlspeed: 4e6 }
    await run(page, 8000)
    assert.equal(await page.evaluate("document.querySelector('#pfill').style.width"), '100%')
    assert.equal(await page.evaluate("document.querySelector('#msg').textContent"), 'Ready — opening it now')
    // It never runs backwards when the speed drops again.
    status = { ...status, fileProgress: 0.31, dlspeed: 2e5 }
    await run(page, 4000)
    assert.equal(await page.evaluate("document.querySelector('#pfill').style.width"), '100%')
  } finally { await page.close() }
})

test('no room for the episode: "Whoa there, tiger!" comes up over the player, fullscreen or not, not behind it', { skip }, async () => {
  watch = { noRoom: true }
  const page = await browser!.newPage({ viewport: { width: 1000, height: 445 } })
  try {
    await page.clock.install()
    await page.addInitScript({ content: MEDIA })
    await page.addInitScript({ content: AUDIO })
    // A phone's player is fullscreen from the moment it opens (headless Chromium can't be, so the page is told it is).
    await page.addInitScript({ content: `Object.defineProperty(Document.prototype, 'fullscreenElement', { configurable: true, get() { return document.getElementById('pl') } })` })
    await page.goto(`${base}/`)
    await page.clock.runFor(500)
    await page.waitForFunction(() => !!document.getElementById('av'), null, { timeout: 15_000 })
    await page.evaluate(`location.hash = '#/play/5/1/S01E01'`)
    await page.clock.runFor(500)
    await page.waitForSelector('#pl', { timeout: 15_000 })
    await run(page, 4000)
    await page.waitForSelector('.space-box', { timeout: 20_000 })
    await page.waitForTimeout(500) // its fade-in, which runs on real time
    const r = await page.evaluate(`(() => {
      const box = document.querySelector('.space-box'), b = box.getBoundingClientRect()
      const top = document.elementFromPoint(b.left + b.width / 2, b.top + 20)
      return { title: document.getElementById('spt')?.textContent, inPlayer: !!box.closest('#pl'), onTop: !!top && box.contains(top) }
    })()`) as { title: string, inPlayer: boolean, onTop: boolean }
    assert.equal(r.title, 'Whoa there, tiger!')
    assert.equal(r.inPlayer, true, 'it is inside the fullscreen player, the only thing a fullscreen page shows')
    assert.equal(r.onTop, true, 'nothing of the player is drawn over it')
  } finally { watch = {}; await page.close() }
})

test('"Whoa there, tiger!": removing enough closes it by itself and the episode starts; Back always closes it', { skip }, async () => {
  const ep = { torrentId: 9010, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: true }
  status = { fileProgress: 0.1, dlspeed: 1e6, seeds: 9, peers: 2, size: 1e9, state: 'downloading' }
  freed = false; watch = { ...ep, noRoom: true }
  const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } })
  try {
    await page.clock.install()
    await page.addInitScript({ content: MEDIA }); await page.addInitScript({ content: AUDIO }); await page.addInitScript({ content: 'window.__hold = true' })
    await page.goto(`${base}/`); await page.clock.runFor(500)
    await page.waitForFunction(() => !!document.getElementById('av'), null, { timeout: 15_000 })
    await page.evaluate(`location.hash = '#/play/5/1/S01E01'`)
    await page.clock.runFor(500)
    await page.waitForSelector('.space-box [data-rm]', { timeout: 20_000 })
    // Back (Android's, through the page) closes the box and leaves the player where it is.
    assert.equal(await page.evaluate('window.__flixBack()'), true)
    assert.equal(await page.evaluate("!!document.querySelector('.space-box')"), false, 'Back closed the box')
    assert.equal(await page.evaluate("!!document.querySelector('#pl')"), true, 'and did not leave the player under it')
    // Again, this time making room.
    await page.evaluate(`location.hash = '#/'`); await run(page, 1000)
    await page.evaluate(`location.hash = '#/play/5/1/S01E01'`); await run(page, 1000)
    await page.waitForSelector('.space-box [data-rm]', { timeout: 20_000 })
    await page.click('.space-box [data-rm="0"]')
    assert.equal(await page.evaluate("document.querySelector('.space-box').contains(document.activeElement)"), true, 'the focus stays in the box when its button goes')
    await run(page, 1000)
    await page.waitForSelector('.sp-ready', { timeout: 10_000 })
    await run(page, 1500)
    assert.equal(await page.evaluate("!!document.querySelector('.space-box')"), false, 'it closed by itself once there was room')
    for (let i = 0; i < 12 && !(await page.evaluate("!!document.querySelector('#wait.first')")); i++) await run(page, 1000)
    assert.equal(await page.evaluate("!!document.querySelector('#wait.first')"), true, 'and the episode went ahead: its download screen is up')
  } finally { watch = {}; freed = false; await page.close() }
})

/** YouTube's player API, faked: each player plays a 12-second video on the page's clock once asked, and says so. */
const FAKE_YT = `(() => {
  window.__ytLog = []
  window.YT = { Player: function (id, o) {
    const el = document.getElementById(id), f = document.createElement('iframe'); f.dataset.v = o.videoId; el.replaceWith(f)
    let state = -1, t = 0, iv = null, vid = o.videoId
    const set = (x) => { state = x; o.events.onStateChange?.({ data: x, target: api }) }
    const api = {
      mute() {}, unMute() {}, isMuted() { return true }, setVolume() {}, getVolume() { return 0 },
      getIframe() { return f }, getPlayerState() { return state }, getCurrentTime() { return t }, getDuration() { return 12 },
      playVideo() { if (iv) return; window.__ytLog.push(vid); set(1); iv = setInterval(() => { t += 0.25; if (t >= 12) { clearInterval(iv); iv = null; set(0) } }, 250) },
      pauseVideo() { clearInterval(iv); iv = null; set(2) }, destroy() { clearInterval(iv); f.remove() },
    }
    setTimeout(() => { o.events.onReady?.({ target: api }); if (o.playerVars?.autoplay) api.playVideo() }, 50)
    return api
  } }
})()`

test('the first download plays the trailer, then the clips, each fading into the next, round and round, at 720p or more', { skip }, async () => {
  trailerReel = { ids: ['TRAILER0001'], clips: ['CLIPCLIP001', 'CLIPCLIP002'] }
  watch = { torrentId: 9012, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: true }
  status = { fileProgress: 0.1, dlspeed: 1e6, seeds: 9, peers: 2, size: 1e9, state: 'downloading' }
  const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } })
  try {
    await page.clock.install()
    await page.addInitScript({ content: MEDIA }); await page.addInitScript({ content: AUDIO }); await page.addInitScript({ content: FAKE_YT }); await page.addInitScript({ content: 'window.__hold = true' })
    await page.goto(`${base}/`); await page.clock.runFor(500)
    await page.waitForFunction(() => !!document.getElementById('av'), null, { timeout: 15_000 })
    await page.evaluate(`location.hash = '#/play/5/1/S01E01'`)
    await page.clock.runFor(500)
    await page.waitForSelector('#pl video', { timeout: 15_000 })
    // Watched every quarter second for 45 s: what is showing, and whether the window ever dropped back to the banner.
    const seen: string[] = []
    let gaps = 0, wasOn = false
    for (let i = 0; i < 180; i++) {
      await page.clock.runFor(250)
      const on = await page.evaluate("[...document.querySelectorAll('#pframe .pf-tr.on iframe')].map((f) => f.dataset.v)") as string[]
      if (on.length) { wasOn = true; const last = on[on.length - 1]; if (seen[seen.length - 1] !== last) seen.push(last) } else if (wasOn) gaps++
    }
    assert.deepEqual(seen.slice(0, 4), ['TRAILER0001', 'CLIPCLIP001', 'CLIPCLIP002', 'TRAILER0001'], 'the trailer, then the clips, then round again')
    assert.equal(gaps, 0, 'never back to the banner between them: each fades in over the one before')
    const w = await page.evaluate("getComputedStyle(document.querySelector('#pframe .pf-tr iframe')).width") as string
    assert.ok(parseFloat(w) >= 1280, `YouTube's player is laid out at 720p or more (${w}), scaled down to fit`)
  } finally { trailerReel = {}; await page.close() }
})

test('the facts card holds as many whole facts as fit, and turns to the next ones every twenty seconds', { skip }, async () => {
  const kept = facts
  facts = { facts: [
    { tag: 'One', text: 'The first fact about the show, long enough to take a few lines of the card on its own.' },
    { tag: 'Two', text: 'The second fact about the show, also long enough to take a few lines of the card.' },
    { tag: 'Three', text: 'The third fact about the show.' },
    { tag: 'Four', text: 'The fourth fact about the show, which runs on for a while so that it takes some room as well.' },
    { tag: 'Five', text: 'The fifth fact about the show, the last of them, and as long as the others are.' },
    { tag: 'Six', text: 'The sixth fact about the show, which there is no room for on a short screen at the same time as the rest.' },
  ], source: { name: 'Wikipedia' } }
  watch = { torrentId: 9010, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: true }
  status = { fileProgress: 0.1, dlspeed: 1e6, seeds: 9, peers: 2, size: 1e9, state: 'downloading' }
  // A phone on its side: room for some of the facts, not all.
  const page = await open({ width: 1000, height: 445 })
  try {
    await run(page, 5000)
    const card = () => page.evaluate(`(() => { const p = document.querySelector('#pwo')
      const fx = [...p.querySelectorAll('.fx')].map((x) => x.textContent)
      return { texts: fx.length ? fx : [p.textContent], whole: p.scrollHeight <= p.clientHeight + 1, hint: document.querySelector('#phint').textContent } })()`) as Promise<{ texts: string[], whole: boolean, hint: string }>
    const a = await card()
    assert.ok(a.texts.length >= 2 && a.texts.length < 6, `several facts, not all six (${a.texts.length})`)
    assert.ok(a.whole, 'nothing is cut off or scrolls')
    assert.match(a.texts[0], /^The first fact/)
    assert.match(a.hint, new RegExp(`^Wikipedia · 1–${a.texts.length} of 6$`))
    await run(page, 15_000)
    assert.deepEqual((await card()).texts, a.texts, 'still the same facts at fifteen seconds')
    await run(page, 6000); await page.waitForTimeout(500)
    const b = await card()
    const next = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'][a.texts.length]
    assert.match(b.texts[0] ?? '', new RegExp(`^The ${next} fact`), 'after twenty seconds, the facts after the ones shown')
    assert.ok(b.whole || b.texts.length === 1, 'whole facts, or the one cut to whole lines')
  } finally { facts = kept; await page.close() }
})

test('"watch this while you wait" is a carousel: the arrows and a remote\'s Left and Right turn it, round and round, and Play plays the one showing', { skip }, async () => {
  watch = { torrentId: 9011, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: true }
  status = { fileProgress: 0.1, dlspeed: 1e6, seeds: 9, peers: 2, size: 1e9, state: 'downloading' }
  const page = await open({ width: 1000, height: 445 })
  try {
    await run(page, 5000)
    const showing = () => page.evaluate(`(() => { const s = [...document.querySelectorAll('#pmean .pm-item')].pop()
      return { name: s?.querySelector('b')?.textContent, dot: [...document.querySelectorAll('#pmean .pm-dots i')].findIndex((d) => d.classList.contains('on')) } })()`) as Promise<{ name: string, dot: number }>
    assert.deepEqual(await showing(), { name: 'Other Show', dot: 0 })
    assert.equal(await page.evaluate(`document.querySelectorAll('#pmean .pm-dots i').length`), 3, 'a dot for each')
    await page.click('#pmean .pm-arrow[data-d="1"]')
    assert.deepEqual(await showing(), { name: 'Third Show', dot: 1 })
    await page.focus('#pmgo')
    await page.keyboard.press('ArrowRight')
    assert.deepEqual(await showing(), { name: 'Fourth Show', dot: 2 })
    await page.keyboard.press('ArrowRight')
    assert.deepEqual(await showing(), { name: 'Other Show', dot: 0 }, 'round to the first again')
    await page.keyboard.press('ArrowLeft')
    assert.deepEqual(await showing(), { name: 'Fourth Show', dot: 2 }, 'and back to the last')
    assert.equal(await page.evaluate(`document.activeElement?.id`), 'pmgo', 'Play keeps the highlight')
    await page.waitForTimeout(600)
    assert.equal(await page.evaluate(`document.querySelectorAll('#pmean .pm-item').length`), 1, 'the ones slid away are gone')
    await page.click('#pmgo')
    assert.match(await page.evaluate(`location.hash`), /^#\/play\/8\//, 'Play plays the one showing')
  } finally { await page.close() }
})

test('with one thing to watch meanwhile there are no arrows or dots', { skip }, async () => {
  meanCount = 1
  watch = { torrentId: 9012, fileIndex: 1, seriesName: 'Test Show', label: 'S01E01', quality: '1080p', position: 0, next: null, firstTime: true }
  status = { fileProgress: 0.1, dlspeed: 1e6, seeds: 9, peers: 2, size: 1e9, state: 'downloading' }
  const page = await open({ width: 1000, height: 445 })
  try {
    await run(page, 5000)
    assert.equal(await page.evaluate(`document.querySelector('#pmean b')?.textContent`), 'Other Show')
    assert.equal(await page.evaluate(`document.querySelectorAll('#pmean .pm-arrow, #pmean .pm-dots').length`), 0)
  } finally { meanCount = 3; await page.close() }
})

