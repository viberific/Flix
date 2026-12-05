// The remote's arrow keys on a television (the Android TV app's own user agent): where the highlight goes, and the search page that
// replaces the search box there. Each case is a way the highlight used to land on the wrong thing.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { chromium, type Browser, type Page } from 'playwright-core'

const EXE = ['/opt/pw-browsers/chromium', process.env.CHROMIUM_PATH, '/usr/bin/chromium'].find((p) => p && existsSync(p))
const skip = !EXE ? 'needs a Chromium (CHROMIUM_PATH or /usr/bin/chromium)' : false
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url))
// The Android app's own user agent (MainActivity appends this), which is how the page knows it is in a shell with no
// browser bar -- the case where Back must never be allowed to fall out of the app.
const UA = 'Mozilla/5.0 (Linux; Android 12; AFTKA) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Android TV FlixApp'

const MEDIA = `(() => {
  const S = new WeakMap()
  const st = (el) => { let x = S.get(el); if (!x) { x = { paused: true, t: 0, dur: 1400, rs: 4, src: '' }; S.set(el, x) } return x }
  const P = HTMLMediaElement.prototype
  const def = (k, o) => Object.defineProperty(P, k, Object.assign({ configurable: true }, o))
  def('paused', { get() { return st(this).paused } })
  def('currentTime', { get() { return st(this).t }, set(v) { st(this).t = Number(v) || 0 } })
  def('duration', { get() { return st(this).dur } })
  def('readyState', { get() { return st(this).rs } })
  def('seeking', { get() { return this.seeking } })
  def('src', { get() { return st(this).src }, set(v) { st(this).src = String(v) } })
  def('currentSrc', { get() { return st(this).src } })
  def('videoWidth', { get() { return 1920 } })
  def('videoHeight', { get() { return 1080 } })
  def('buffered', { get() { return { length: 0, start() { return 0 }, end() { return 0 } } } })
  P.play = function () { const x = st(this); if (x.paused) { x.paused = false; this.dispatchEvent(new Event('play')); this.dispatchEvent(new Event('playing')) } return Promise.resolve() }
  P.pause = function () { const x = st(this); if (!x.paused) { x.paused = true; this.dispatchEvent(new Event('pause')) } }
  P.load = function () { const el = this, x = st(this); x.t = 0; this.dispatchEvent(new Event('loadstart')); setTimeout(() => { el.dispatchEvent(new Event('loadedmetadata')); el.dispatchEvent(new Event('durationchange')); el.dispatchEvent(new Event('canplay')) }, 0) }
  setInterval(() => { for (const el of document.querySelectorAll('video')) { const x = st(el); if (x.paused) continue; x.t += 0.5; el.dispatchEvent(new Event('timeupdate')) } }, 500)
})()`

const WATCH = { torrentId: 9001, fileIndex: 1, seriesName: 'Test Show', episodeTitle: 'Pilot', label: 'S01E01', quality: '1080p', position: 0, next: null }
const INFO = {
  url: '/media.mp4', mode: 'direct', duration: 1400, seekable: true,
  audio: [{ n: 0, label: 'English', lang: 'en' }], audioIndex: 0, subs: [], qualities: [1080], quality: 1080,
}
const SERIES = {
  series: { id: 5, name: 'Test Show', rating: 'TV-MA', ratingSource: 'imdb', overview: 'A show.', poster: null, banner: null, genres: [], inList: false, cast: [], score: 7.5, year: 2024, vote: 0, trailerId: null, source: 'imdb' },
  seasons: [{ season: 1, episodes: 1 }], leavesAt: null,
  episodes: [{ season: 1, episode: 1, label: 'S01E01', title: 'Pilot', available: true, onServer: true, quality: '1080p', watched: false, position: 0, duration: 1400, isPack: false, torrentId: 9001, fileIndex: 1 }],
  current: { season: 1, label: 'S01E01' },
}
const TWO = {
  ...SERIES, series: { ...SERIES.series, id: 6, name: 'Two Seasons' },
  seasons: [{ season: 1, episodes: 1 }, { season: 2, episodes: 1 }],
  episodes: [{ ...SERIES.episodes[0], season: 1, label: 'S01E01' }, { ...SERIES.episodes[0], season: 2, label: 'S02E01', torrentId: 9002 }],
  current: { season: 2, label: 'S02E01' },
}
/** Enough home rows that the screen is taller than the window: "remember where you were" means the scroll as well. */
const tile = (id: number) => ({ id, name: `Show ${id}`, poster: null, banner: null, genres: ['Drama'], latest: 1 })
const HOME = {
  hero: tile(4),
  sections: [
    { title: 'Row 5', series: [tile(5), ...Array.from({ length: 9 }, (_, i) => tile(500 + i))] },
    ...[6, 7, 8, 9, 10].map((base) => ({ title: `Row ${base}`, series: Array.from({ length: 10 }, (_, i) => tile(base * 100 + i)) })),
  ],
  myList: [], ready: [], picked: [], because: null, grab: [], listIds: [], checking: 0,
}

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
      if (p === '/api/discover') return json({ total: 0, page: 0, per: 60, sort: 'trending', genre: null, genres: [], series: [] })
      if (p === '/api/watch') return json(WATCH)
      if (p === '/api/series/5') return json(SERIES)
      if (p === '/api/series/6') return json(TWO)
      if (p === '/api/series' && url.searchParams.get('q')) { (globalThis as any).__searched = url.searchParams.get('q'); return json({ series: [tile(31), tile(32), tile(33)] }) }
      if (/^\/api\/stream\/\d+\/\d+\/info/.test(p)) return json(INFO)
      if (/^\/api\/stream\/\d+\/\d+\/status$/.test(p)) return json({ fileProgress: 1, dlspeed: 0, seeds: 9, peers: 2, downloaded: 1, size: 1 })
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
    if (p === '/sw.js') return send('text/javascript', '')
    if (p.endsWith('.png') || p.endsWith('.svg') || p.endsWith('.jpg')) { res.writeHead(404); return res.end() }
    if (p.startsWith('/vendor/')) return send('text/javascript', '')
    res.writeHead(404); res.end()
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server!.address() as any).port}`
  browser = await chromium.launch({ executablePath: EXE, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] })
})
after(async () => { await browser?.close(); await new Promise<void>((r) => (server ? server.close(() => r()) : r())) })

/** A fresh page in the Android shell: its own user agent, the media element stubbed, nothing inherited. */
async function shellPage(path = '/'): Promise<Page> {
  const page = await browser!.newPage({ viewport: { width: 1280, height: 800 }, userAgent: UA })
  await page.addInitScript({ content: MEDIA })
  await page.goto(base + path)
  // The first drawn page (a television's top bar has no avatar, so the page itself is what is waited for).
  await page.waitForFunction(() => (document.querySelector('#app') as HTMLElement | null)?.innerHTML.trim().length! > 0, null, { timeout: 20_000 })
  await page.waitForTimeout(400)
  return page
}
/** Where the app is: the address it is showing, and how long its history is. */
const here = (page: Page) => page.evaluate(() => ({ hash: location.hash, len: history.length }))
/**
 * MainActivity.onBackPressed, exactly. The page is asked first (window.__flixBack: the player closes a list or leaves for
 * the show, and answers true when it used the press); then the WebView goes back; with nothing behind it the activity
 * finishes. In Chromium the entry behind the page's own is about:blank, so leaving the app is a URL that is not Flix's.
 */
async function back(page: Page): Promise<'page' | 'closed'> {
  const used = await page.evaluate(() => { const f = (window as any).__flixBack; return !!(f && f()) })
  if (used) { await page.waitForTimeout(300); return 'page' }
  await page.goBack({ timeout: 5000 }).catch(() => { /* nothing behind: about:blank */ })
  await page.waitForTimeout(400)
  return page.url().startsWith(base) ? 'page' : 'closed'
}


const where = (page: Page) => page.evaluate(() => { const e = document.activeElement as HTMLElement | null; return e ? (e.id || e.getAttribute('data-k') || e.className || e.tagName) : 'none' })
const press = async (page: Page, k: string, n = 1) => { for (let i = 0; i < n; i++) { await page.keyboard.press(k); await page.waitForTimeout(250) } }

test('Up from the first rail reaches the billboard, and Down from the avatar does not jump to the far right', { skip }, async () => {
  const page = await shellPage()
  try {
    await page.waitForFunction(() => document.activeElement?.id === 'hwatch', null, { timeout: 8000 })
    await press(page, 'ArrowDown')
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.rowwrap')), 'Down from Watch now is the first rail')
    await press(page, 'ArrowUp')
    assert.equal(await where(page), 'hwatch', 'Up from the first rail is the billboard, not the search box')
    await page.focus('#av')
    await press(page, 'ArrowDown', 2)
    const left = await page.evaluate(() => { const r = document.activeElement!.getBoundingClientRect(); return r.left })
    assert.ok(left < 300, `the second Down after the avatar lands on the first card, not one at the far right (x=${left})`)
  } finally { await page.close() }
})

test('Down from Resume lands on the season that is chosen, and Up from the episodes comes back to the buttons', { skip }, async () => {
  const page = await shellPage('/#/series/6')
  try {
    await page.waitForSelector('.pill[aria-selected="true"]', { timeout: 10_000 })
    await page.focus('#hp')
    await press(page, 'ArrowDown')
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-selected')), 'true', 'the chosen season, not whichever pill sits under the column')
    await press(page, 'ArrowDown')
    await press(page, 'ArrowUp', 2)
    assert.equal(await where(page), 'hp', 'Up past the seasons is the Resume button, not the search box')
  } finally { await page.close() }
})

test('search on a television is a page with a keyboard on it, not a field that raises the system keyboard', { skip }, async () => {
  const page = await shellPage()
  try {
    assert.equal(await page.evaluate(() => document.querySelector('#sf')?.hasAttribute('hidden')), true, 'the field is not on screen')
    assert.equal(await page.evaluate(() => !!document.querySelector('a#tvs')), true, 'the header has a Search button instead')
    await page.click('a#tvs')
    await page.waitForSelector('.tvs-kb .key', { timeout: 8000 })
    assert.equal(await where(page), 'a', 'the highlight starts on the keys')
    await press(page, 'Enter')
    await press(page, 'ArrowRight')
    await press(page, 'Enter')
    assert.equal(await page.evaluate(() => document.querySelector('#tvst')?.textContent), 'ab', 'OK types a letter and the highlight stays on the keys')
    await page.waitForSelector('#tvsg .tile', { timeout: 8000 })
    assert.equal((globalThis as any).__searched, 'ab')
    assert.equal(await page.evaluate(() => !!document.querySelector('[data-act="sys"]') || /TV keyboard/.test(document.body.textContent ?? '')), false, 'no "TV keyboard" button')
    // The keyboard is down the left of the screen, the results to its right: Right from the end of a row of keys goes into them.
    const geo = await page.evaluate(() => { const k = document.querySelector('.tvs-kb')!.getBoundingClientRect(), g = document.querySelector('#tvsg')!.getBoundingClientRect(); return { kRight: k.right, gLeft: g.left, w: innerWidth } })
    assert.ok(geo.kRight <= geo.gLeft && geo.kRight < geo.w * 0.4, `keyboard on the left, results on the right: ${JSON.stringify(geo)}`)
    await press(page, 'ArrowDown', 1) // down a row of keys: stays on the keyboard
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.tvs-kb')), 'Down stays on the keyboard')
    await press(page, 'ArrowRight', 4) // to the last key of the row
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.tvs-kb')), 'still on the keys at the end of a row')
    await press(page, 'ArrowRight', 1)
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest('#tvsg')), 'Right from the keys goes into the results')
    await press(page, 'ArrowLeft', 1)
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.tvs-kb')), 'and Left comes back to the keys')
  } finally { await page.close() }
})
