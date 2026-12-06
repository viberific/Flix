// Two things a family hit on the TV: the next-episode pill (since removed: Up next's thumbnail is the one way on) and "Up next"
// moved on to the next episode while the credits had barely begun (or a reality show was still playing under them).
// The player runs for real, as in player-bar.test.ts, with a television's user agent.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { chromium, type Browser, type Page } from 'playwright-core'

const EXE = ['/opt/pw-browsers/chromium', process.env.CHROMIUM_PATH, '/usr/bin/chromium'].find((p) => p && existsSync(p))
const skip = !EXE ? 'needs a Chromium (CHROMIUM_PATH or /usr/bin/chromium)' : false
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url))

/** A media element that is really "playing" without a file: the player reads paused/readyState/currentTime and listens
    for `playing` and `timeupdate`, and every one of them is what decides whether the bar may go. */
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
  P.play = function () { const x = st(this); if (x.paused) { x.paused = false; this.dispatchEvent(new Event('play')); this.dispatchEvent(new Event('playing')) } return Promise.resolve() }
  P.pause = function () { const x = st(this); if (!x.paused) { x.paused = true; this.dispatchEvent(new Event('pause')) } }
  P.load = function () { const el = this, x = st(this); x.t = 0; this.dispatchEvent(new Event('loadstart')); setTimeout(() => { el.dispatchEvent(new Event('loadedmetadata')); el.dispatchEvent(new Event('durationchange')); el.dispatchEvent(new Event('canplay')) }, 0) }
  P.fastSeek = function (t) { st(this).t = Number(t) || 0 }
  setInterval(() => {
    for (const el of document.querySelectorAll('video')) { const x = st(el); if (x.paused) continue; x.t += 0.5; el.dispatchEvent(new Event('timeupdate')) }
  }, 500)
})()`

// What the stubbed server answers. One episode, two audio tracks (so the audio list is offered) and two picture sizes (so
// the quality list is), which together are the two lists a viewer opens over the picture.
const WATCH = { torrentId: 9001, fileIndex: 1, seriesName: 'Test Show', episodeTitle: 'Middle', title: 'S01E02', label: 'S01E02', quality: '1080p', position: 0, next: { label: 'S01E03', season: 1, title: 'Last' } }
const INFO = {
  url: '/media.mp4', mode: 'direct', duration: 1400, seekable: true,
  audio: [{ n: 0, label: 'English', lang: 'en' }, { n: 1, label: 'French', lang: 'fr' }], audioIndex: 0,
  subs: [], qualities: [1080, 720], quality: 1080, creditsAt: 1200,
}

// Which /info answer is given, and the audio track each ask was for.
let info: Record<string, unknown> = INFO
let watch: Record<string, unknown> = WATCH
const asked: number[] = []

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
      if (p === '/api/continue') return json({ items: [] })
      if (p === '/api/leaving') return json({ items: [] })
      if (p === '/api/watch') return json(watch)
      if (p === '/api/series') return json({ series: url.searchParams.get('q') === 'nowhere' ? [] : [{ id: 7, name: 'The Other One' }, { id: 5, name: 'Undertow' }] })
      if (p === '/api/series/5') return json({ series: { rating: 'TV-MA', ratingSource: 'imdb' }, seasons: [], episodes: ['S01E01', 'S01E02', 'S01E03'].map((label, i) => ({ label, season: 1, episode: i + 1, available: true,
        still: `/api/still/5/1/${i + 1}`, overview: label === 'S01E03' ? 'The one where everything that was set up comes to a head, at last.' : null })) })
      if (p.startsWith('/api/still/')) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')) }
      if (/^\/api\/stream\/\d+\/\d+\/info/.test(p)) { const a = Number(url.searchParams.get('a') ?? 0); asked.push(a); return json({ ...info, audioIndex: a }) }
      if (/^\/api\/stream\/\d+\/\d+\/status$/.test(p)) return json({ fileProgress: 1, dlspeed: 0, seeds: 9, peers: 2, downloaded: 1, size: 1 })
      return json({})
    }
    const files: Record<string, [string, string]> = {
      '/': ['public/index.html', 'text/html'],
      '/app.js': ['public/app.js', 'text/javascript'], '/player.js': ['public/player.js', 'text/javascript'],
      '/style.css': ['public/style.css', 'text/css'],
      '/downloads.js': ['public/downloads.js', 'text/javascript'],
      '/playclock.js': ['public/playclock.js', 'text/javascript'], '/nativevideo.js': ['public/nativevideo.js', 'text/javascript'],
      '/manifest.webmanifest': ['public/manifest.webmanifest', 'application/manifest+json'],
    }
    const f = files[p]
    if (f) return send(f[1], read(f[0]))
    if (p === '/sw.js') return send('text/javascript', '')
    if (p.endsWith('.png') || p.endsWith('.svg')) { res.writeHead(404); return res.end() }
    if (p.startsWith('/vendor/')) return send('text/javascript', '') // no hls.js: this episode is a plain file
    res.writeHead(404); res.end()
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server!.address() as any).port}`
  browser = await chromium.launch({ executablePath: EXE, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] })
})
after(async () => { await browser?.close(); await new Promise<void>((r) => (server ? server.close(() => r()) : r())) })

/** Open the player and wait until the episode is really playing (the intro holds the picture for four seconds first). */
const TV_UA = 'Mozilla/5.0 (Linux; Android 12; BRAVIA 4K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36'
const DESKTOP_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36'
async function playing(init = '', userAgent = TV_UA): Promise<Page> {
  const page = await browser!.newPage({ viewport: { width: 1920, height: 1080 }, userAgent })
  await page.addInitScript({ content: MEDIA + ';' + init })
  // Home first, then the episode: opening the app straight onto a deep page is a separate path (the app puts Home behind it
  // in the history), and this test is about the player, not the router.
  await page.goto(`${base}/`)
  await page.waitForFunction(() => !!document.getElementById('av'), null, { timeout: 15_000 })
  await page.evaluate(() => { location.hash = '#/play/5/1/S01E02' })
  await page.waitForSelector('#pl video', { timeout: 15_000 })
  await page.waitForFunction(() => { const v = document.querySelector('#pl video') as HTMLVideoElement | null; return !!v && !v.paused }, null, { timeout: 20_000 })
  return page
}

const focused = (page: Page) => page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName)
async function press(page: Page, k: string) { await page.keyboard.press(k); await page.waitForTimeout(120) }

test('there is no next-episode pill: moving on is Up next\'s thumbnail, and the bar walks as before', { skip }, async () => {
  const page = await playing()
  try {
    await page.waitForTimeout(1500)
    assert.equal(await page.$('#pl #peps, #pl #pnext, #pl .p-ep'), null, 'no pill above the bar')
    await press(page, 'ArrowUp')
    assert.equal(await focused(page), 'ppp', 'up from the picture lands on play/pause')
    await press(page, 'ArrowLeft'); await press(page, 'ArrowLeft'); await press(page, 'ArrowLeft')
    assert.equal(await focused(page), 'pbw', 'left along the bar stops at back-10')
  } finally { await page.close() }
})

/** Jump the picture, then wait for the control bar to go of its own accord: Skip intro and Up next only show without it. */
const seek = async (page: Page, t: number) => {
  await page.evaluate((t) => { (document.querySelector('#pl video') as HTMLVideoElement).currentTime = t }, t)
  await page.waitForFunction(() => document.getElementById('pl')?.classList.contains('p-quiet'), null, { timeout: 10_000 })
}
/** Whether this element is really on screen (not merely un-hidden). */
const shown = (page: Page, sel: string) => page.$eval(sel, (el) => { const c = getComputedStyle(el); return !(el as HTMLElement).hidden && c.visibility !== 'hidden' && Number(c.opacity) > 0.5 })

test('up next comes with the credits, but only moves on as the file runs out', { skip }, async () => {
  const page = await playing()
  try {
    await seek(page, 1210) // in the credits, three minutes before the end of the file
    await page.waitForSelector('#pl .p-next', { timeout: 5000 })
    assert.equal(await page.$eval('#pl .p-next', (b) => b.classList.contains('counting')), false, 'no countdown while the file has minutes left')
    await page.waitForTimeout(17_000)
    assert.equal(await page.evaluate(() => location.hash), '#/play/5/1/S01E02', 'still on this episode after more than fifteen seconds')
    await seek(page, 1390) // ten seconds of file left
    await page.waitForFunction(() => document.querySelector('#pl .p-next')?.classList.contains('counting'), null, { timeout: 3000 })
    await page.waitForFunction(() => location.hash === '#/play/5/1/S01E03', null, { timeout: 15_000 })
  } finally { await page.close() }
})

test('Play now still moves on at once during the credits', { skip }, async () => {
  const page = await playing()
  try {
    await seek(page, 1210)
    await page.waitForSelector('#pl .p-next #nn', { timeout: 5000 })
    assert.equal(await focused(page), 'nn', 'on a television Play now has the focus')
    await press(page, 'Enter')
    await page.waitForFunction(() => location.hash === '#/play/5/1/S01E03', null, { timeout: 5000 })
  } finally { await page.close() }
})

test('credits found by the closing theme start the countdown with the box, not three minutes later', { skip }, async () => {
  info = { ...INFO, creditsFrom: 'print' }
  const page = await playing()
  try {
    await seek(page, 1206) // the box comes 5 s into the credits (a moment's grace past the last frame of the scene)
    await page.waitForSelector('#pl .p-next', { timeout: 5000 })
    assert.equal(await page.$eval('#pl .p-next', (b) => b.classList.contains('counting')), true, 'counting from the moment it is up')
    await page.waitForFunction(() => location.hash === '#/play/5/1/S01E03', null, { timeout: 20_000 })
  } finally { await page.close(); info = INFO }
})

test('Skip intro appears over the intro, takes the remote, and one OK jumps to where it ends', { skip }, async () => {
  info = { ...INFO, intro: { start: 40, end: 95 } }
  const page = await playing()
  try {
    assert.equal(await page.$eval('#pskip', (b) => (b as HTMLElement).hidden), true, 'not before the intro')
    await seek(page, 42)
    await page.waitForFunction(() => !(document.getElementById('pskip') as HTMLElement).hidden, null, { timeout: 4000 })
    assert.equal(await focused(page), 'pskip', 'on a television it has the focus')
    await press(page, 'Enter')
    const t = await page.evaluate(() => (document.querySelector('#pl video') as HTMLVideoElement).currentTime)
    assert.ok(t >= 95 && t < 97, `at the end of the intro (${t})`)
    await page.waitForFunction(() => (document.getElementById('pskip') as HTMLElement).hidden, null, { timeout: 2000 })
    assert.notEqual(await focused(page), 'pskip', 'and the focus is handed back')
  } finally { await page.close(); info = INFO }
})

test('Skip intro sits bottom left, only while the control bar is away, and an arrow brings the bar back instead', { skip }, async () => {
  info = { ...INFO, intro: { start: 40, end: 400 } }
  const page = await playing()
  try {
    await seek(page, 42)
    await page.waitForFunction(() => !(document.getElementById('pskip') as HTMLElement).hidden, null, { timeout: 4000 })
    await page.waitForTimeout(500)
    assert.equal(await shown(page, '#pskip'), true, 'on screen with the bar away')
    assert.equal(await focused(page), 'pskip')
    const b = await page.$eval('#pskip', (el) => { const r = el.getBoundingClientRect(); return { left: r.left, bottom: innerHeight - r.bottom } })
    assert.ok(b.left < 200 && b.bottom < 120, `bottom left (${JSON.stringify(b)})`)
    // Up: the bar comes back, the button goes, and the highlight is on play/pause; the picture is not touched.
    const t0 = await page.evaluate(() => (document.querySelector('#pl video') as HTMLVideoElement).currentTime)
    await press(page, 'ArrowLeft')
    await page.waitForTimeout(300)
    assert.equal(await page.evaluate(() => document.getElementById('pl')!.classList.contains('p-quiet')), false, 'the bar is back')
    assert.equal(await shown(page, '#pskip'), false, 'and Skip intro is out of sight under it')
    assert.equal(await focused(page), 'ppp')
    const t1 = await page.evaluate(() => (document.querySelector('#pl video') as HTMLVideoElement).currentTime)
    assert.ok(t1 >= t0, `no seek back (${t0} -> ${t1})`)
    // Left alone, the bar goes again and Skip intro is back with the remote on it.
    await page.waitForFunction(() => document.getElementById('pl')?.classList.contains('p-quiet') && document.activeElement?.id === 'pskip', null, { timeout: 10_000 })
    await page.waitForTimeout(400)
    assert.equal(await shown(page, '#pskip'), true)
  } finally { await page.close(); info = INFO }
})

test('Up next sits bottom right with Play now highlighted, only while the control bar is away', { skip }, async () => {
  const page = await playing()
  try {
    await seek(page, 1210)
    await page.waitForSelector('#pl .p-next #nn', { timeout: 5000 })
    assert.equal(await focused(page), 'nn')
    const b = await page.$eval('#pl .p-next', (el) => innerWidth - el.getBoundingClientRect().right)
    assert.ok(b < 200, `right side (${b})`)
    await press(page, 'ArrowUp')
    await page.waitForTimeout(300)
    assert.equal(await shown(page, '#pl .p-next'), false, 'out of sight while the bar is up')
  } finally { await page.close() }
})

test('Skip intro goes by itself once the intro is over', { skip }, async () => {
  info = { ...INFO, intro: { start: 40, end: 50 } }
  const page = await playing()
  try {
    await seek(page, 41)
    await page.waitForFunction(() => !(document.getElementById('pskip') as HTMLElement).hidden, null, { timeout: 4000 })
    await page.waitForFunction(() => (document.getElementById('pskip') as HTMLElement).hidden, null, { timeout: 10_000 })
  } finally { await page.close(); info = INFO }
})

test('the Up next card says what the next episode is about, with no picture (the same card every time)', { skip }, async () => {
  const page = await playing()
  try {
    await seek(page, 1210)
    await page.waitForSelector('#pl .p-next .p-next-o', { timeout: 6000 })
    assert.equal(await page.$('#pl .p-next img, #pl .p-next.has-still'), null, 'no thumbnail')
    assert.match(await page.$eval('#pl .p-next .p-next-o', (p) => p.textContent ?? ''), /comes to a head/)
  } finally { await page.close() }
})

test('an episode opened partway says where it resumes, and Start over takes it back to the beginning', { skip }, async () => {
  watch = { ...WATCH, position: 754 }
  const page = await playing()
  try {
    await page.waitForFunction(() => !(document.getElementById('presume') as HTMLElement).hidden, null, { timeout: 5000 })
    assert.equal(await page.$eval('#prt', (e) => e.textContent), 'Resuming from 12:34')
    assert.equal(await focused(page), 'prgo', 'on a television Resume has the remote, so a stray OK changes nothing')
    await page.waitForFunction(() => (document.querySelector('#pl video') as HTMLVideoElement).currentTime > 750, null, { timeout: 10_000 })
    await press(page, 'ArrowRight')
    assert.equal(await focused(page), 'prso', 'right walks to Start over')
    await press(page, 'Enter')
    const t = await page.evaluate(() => (document.querySelector('#pl video') as HTMLVideoElement).currentTime)
    assert.ok(t < 2, `back at the start (${t})`)
    await page.waitForFunction(() => (document.getElementById('presume') as HTMLElement).hidden, null, { timeout: 2000 })
  } finally { await page.close(); watch = WATCH }
})

test('the resume card goes by itself a few seconds into the picture', { skip }, async () => {
  watch = { ...WATCH, position: 300 }
  const page = await playing()
  try {
    await page.waitForFunction(() => !(document.getElementById('presume') as HTMLElement).hidden, null, { timeout: 5000 })
    await page.waitForFunction(() => (document.getElementById('presume') as HTMLElement).hidden, null, { timeout: 15_000 })
    const t = await page.evaluate(() => (document.querySelector('#pl video') as HTMLVideoElement).currentTime)
    assert.ok(t >= 300, `and it resumed (${t})`)
  } finally { await page.close(); watch = WATCH }
})

test('a recap chapter gets Skip recap, then the intro after it gets Skip intro', { skip }, async () => {
  info = { ...INFO, chapters: [{ start: 0, end: 45, title: 'Previously on' }, { start: 45, end: 1400, title: 'Episode' }], intro: { start: 50, end: 95 } }
  const page = await playing()
  try {
    await seek(page, 3)
    await page.waitForFunction(() => !(document.getElementById('pskip') as HTMLElement).hidden, null, { timeout: 4000 })
    assert.match(await page.$eval('#pskip', (b) => b.textContent ?? ''), /Skip recap/)
    await press(page, 'Enter')
    const t = await page.evaluate(() => (document.querySelector('#pl video') as HTMLVideoElement).currentTime)
    assert.ok(t >= 45 && t < 47, `past the recap (${t})`)
    await page.waitForFunction(() => /Skip intro/.test(document.getElementById('pskip')!.textContent ?? '') && !(document.getElementById('pskip') as HTMLElement).hidden, null, { timeout: 10_000 })
  } finally { await page.close(); info = INFO }
})

test('a show set to always skip its intro skips it, and Watch intro brings it back', { skip }, async () => {
  info = { ...INFO, intro: { start: 40, end: 95 } }
  const page = await playing(`localStorage.setItem('flix.autoskip', JSON.stringify({ 5: 1 }))`)
  try {
    await seek(page, 39)
    await page.waitForFunction(() => (document.querySelector('#pl video') as HTMLVideoElement).currentTime >= 95, null, { timeout: 6000 })
    await page.waitForFunction(() => /Watch intro/.test(document.getElementById('pskip')!.textContent ?? '') && !(document.getElementById('pskip') as HTMLElement).hidden, null, { timeout: 3000 })
    await press(page, 'Enter')
    const t = await page.evaluate(() => (document.querySelector('#pl video') as HTMLVideoElement).currentTime)
    assert.ok(t >= 40 && t < 42, `back to where it began (${t})`)
    await page.waitForTimeout(1500)
    const t2 = await page.evaluate(() => (document.querySelector('#pl video') as HTMLVideoElement).currentTime)
    assert.ok(t2 < 90, `and left to play this time (${t2})`)
  } finally { await page.close(); info = INFO }
})

test('skipping the intro in a second episode in a row offers to always skip it', { skip }, async () => {
  info = { ...INFO, intro: { start: 40, end: 95 } }
  const page = await playing(`localStorage.setItem('flix.skipruns', JSON.stringify({ 5: { n: 1, last: 'S01E01' } }))`)
  try {
    await seek(page, 41)
    await page.waitForFunction(() => !(document.getElementById('pskip') as HTMLElement).hidden, null, { timeout: 4000 })
    await press(page, 'Enter')
    await page.waitForFunction(() => !(document.getElementById('pask') as HTMLElement).hidden, null, { timeout: 3000 })
    assert.match(await page.$eval('#pakt', (e) => e.textContent ?? ''), /Always skip the intro of Test Show\?/)
    assert.equal(await focused(page), 'paky')
    await press(page, 'Enter')
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('flix.autoskip') || '{}')), { 5: 1 })
  } finally { await page.close(); info = INFO }
})

test('after ten episodes that started themselves, the next one asks "Still watching?" first', { skip }, async () => {
  info = { ...INFO, creditsFrom: 'print' }
  const page = await playing(`localStorage.setItem('flix.stillAfter', '0')`) // the same check, reached without ten real episodes
  try {
    await seek(page, 1206)
    await page.waitForFunction(() => !(document.getElementById('pstill') as HTMLElement).hidden, null, { timeout: 25_000 })
    assert.equal(await page.evaluate(() => location.hash), '#/play/5/1/S01E02', 'nothing more opened by itself')
    assert.match(await page.$eval('#pstt', (e) => e.textContent ?? ''), /Still watching Test Show\?/)
    assert.equal(await focused(page), 'pstg')
    await press(page, 'Enter')
    await page.waitForFunction(() => location.hash === '#/play/5/1/S01E03', null, { timeout: 5000 })
  } finally { await page.close(); info = INFO }
})

test('seeking while paused puts the pause card away, and it comes back once the seeking stops', { skip }, async () => {
  const page = await playing()
  try {
    await page.waitForTimeout(4500) // past the logo's hold
    await page.evaluate(() => (document.getElementById('ppp') as HTMLButtonElement).click())
    await page.waitForFunction(() => !document.getElementById('pinfo')?.hidden, null, { timeout: 5000 })
    await page.evaluate(() => (document.getElementById('pfw') as HTMLButtonElement).click())
    assert.equal(await page.$eval('#pinfo', (el) => (el as HTMLElement).hidden), true, 'skipping ahead hides the card at once')
    await page.waitForTimeout(800)
    assert.equal(await page.$eval('#pinfo', (el) => (el as HTMLElement).hidden), true, 'and it stays down just after')
    await page.waitForFunction(() => !document.getElementById('pinfo')?.hidden, null, { timeout: 5000 })
  } finally { await page.close() }
})

test('once the show starts, the way out plays to its end (not cut short by "playing") and the layer is then put away', { skip }, async () => {
  const page = await playing('', DESKTOP_UA) // a television fades the layer away at once instead, by design
  try {
    const state = () => page.$eval('#wait', (w) => ({ gone: w.classList.contains('gone'), settled: w.classList.contains('settled') }))
    await page.waitForFunction(() => document.getElementById('wait')?.classList.contains('gone'), null, { timeout: 8000 })
    await page.waitForTimeout(600)
    assert.deepEqual(await state(), { gone: true, settled: false }, 'still flying a moment after the show started')
    await page.waitForFunction(() => document.getElementById('wait')?.classList.contains('settled'), null, { timeout: 4000 })
  } finally { await page.close() }
})

test('the TV app\'s media session (Google Assistant) drives the player, and is told what is playing', { skip }, async () => {
  // window.FlixMedia stands in for the Android app's bridge (FlixMedia.java): it records what the page tells it.
  const page = await playing(`window.__told = []; window.FlixMedia = { state: (j) => window.__told.push(JSON.parse(j)), end: () => window.__told.push('end'), ready: () => {} }`)
  try {
    await page.waitForFunction(() => (window as any).__told.some((o: any) => o.state === 'playing'), null, { timeout: 10_000 })
    const last = await page.evaluate(() => (window as any).__told.at(-1))
    assert.equal(typeof last.title, 'string', 'a title is told')
    assert.ok(last.dur > 0, 'and the length, in ms')
    assert.equal(await page.evaluate(() => (window as any).__flixMedia('pause')), true)
    await page.waitForFunction(() => (document.querySelector('#pl video') as HTMLVideoElement).paused)
    await page.waitForFunction(() => (window as any).__told.at(-1).state === 'paused', null, { timeout: 5000 })
    // "Skip forward 30 seconds" comes as an absolute position worked out from what the session was told
    await page.evaluate(() => (window as any).__flixMedia('seek', 300))
    await page.waitForFunction(() => Math.abs((document.querySelector('#pl video') as HTMLVideoElement).currentTime - 300) < 1)
    await page.evaluate(() => (window as any).__flixMedia('play'))
    await page.waitForFunction(() => !(document.querySelector('#pl video') as HTMLVideoElement).paused)
    // "Next episode"
    await page.evaluate(() => (window as any).__flixMedia('next'))
    await page.waitForFunction(() => location.hash === '#/play/5/1/S01E03', null, { timeout: 5000 })
  } finally { await page.close() }
})

test('"Play <show> on Flix" plays the closest match from where the viewer is; an unknown name opens search', { skip }, async () => {
  const page = await playing()
  try {
    await page.evaluate(() => { location.hash = '#/' })
    await page.waitForFunction(() => !document.querySelector('#pl'))
    await page.evaluate(() => (window as any).__flixVoice('play', 'undertow'))
    await page.waitForFunction(() => location.hash.startsWith('#/play/5/1/'), null, { timeout: 8000 })
    await page.evaluate(() => (window as any).__flixVoice('play', 'nowhere'))
    await page.waitForFunction(() => location.hash === '#/search', null, { timeout: 8000 })
    assert.equal(await page.evaluate(() => sessionStorage.getItem('flix.tvq')), 'nowhere')
  } finally { await page.close() }
})
