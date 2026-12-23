// Round two of the page fixes, each held in a real Chromium:
// - I8: the light behind the glass holds still after 20 s with no input (and while the page is hidden), and drifts on at
//   the next input;
// - I10: the billboard is drawn from /api/home's own summary and Play button, without asking for the show;
// - I11: the show page moves its download rings from /api/series/:id/progress, and reads the whole show again only when
//   something changed in kind;
// - I30: while a TV's rail glides sideways its right-hand fade is an overlay, not a mask, and looks the same.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { chromium, type Browser, type Page } from 'playwright-core'

const EXE = ['/opt/pw-browsers/chromium', process.env.CHROMIUM_PATH, '/usr/bin/chromium'].find((p) => p && existsSync(p))
const skip = !EXE ? 'needs a Chromium (CHROMIUM_PATH or /usr/bin/chromium)' : false
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url))
const TV_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Android TV FlixApp'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

const tile = (id: number) => ({ id, name: `Show ${id}`, poster: `/api/art/${id}/poster`, banner: null, genres: ['Drama'], latest: 1, score: 7.5 })
const DETAIL = { overview: 'A billboard summary from the home answer.', rating: 'TV-14', score: 8.4, year: 2019, genres: ['Drama', 'Crime'], label: 'Play', episode: { season: 2, episode: 3, label: 'S02E03' } }
let withDetail = true
const home = () => ({
  hero: withDetail ? { ...tile(4), detail: DETAIL } : tile(4),
  sections: [1, 2, 3].map((r) => ({ title: `Row ${r}`, series: Array.from({ length: 14 }, (_, i) => tile(r * 100 + i)) })),
  myList: [], ready: [], picked: [], because: null, grab: [], listIds: [], checking: 0,
})
const DISC = { rows: ['Drama', 'Comedy', 'Crime'].map((g, k) => ({ genre: g, total: 40, series: Array.from({ length: 20 }, (_, i) => tile(1000 + k * 100 + i)) })) }
const EP = { title: null, available: true, quality: '1080p', watched: false, position: 0, duration: 1400, isPack: false, fileIndex: null }
/** The show page's show: E01 on the box, E02 arriving at 30%, E03 not asked for. */
let progress = { episodes: 3, done: 1, files: [{ season: 1, label: 'S01E02', torrentId: 9002, fileIndex: null, progress: 0.5, state: 'downloading' }] }
const series = () => ({
  series: { id: 7, name: 'Arriving Show', rating: 'TV-14', source: 'imdb', overview: 'A show.', poster: null, banner: null, genres: [], inList: false, cast: [], score: 7.5, year: 2001, vote: 0, trailerId: null },
  leavesAt: null, current: null,
  episodes: [1, 2, 3].map((n) => ({ ...EP, season: 1, episode: n, label: `S01E0${n}`, torrentId: 9000 + n, onServer: n === 1, fileProgress: n === 1 ? 1 : n === 2 ? 0.3 : 0 })),
})

let server: Server | null = null, base = '', browser: Browser | null = null
let asked: string[] = []

before(async () => {
  if (skip) return
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const p = url.pathname
    asked.push(p + url.search)
    const send = (type: string, body: string | Buffer) => { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body) }
    const json = (v: unknown) => send('application/json', JSON.stringify(v))
    if (p.startsWith('/api/')) {
      if (p === '/api/me') return json({ user: { id: 1, name: 'Viewer', is_admin: 1, avatar: null }, needsSetup: false, profiles: [] })
      if (p.startsWith('/api/art/')) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG) }
      if (p === '/api/home') return json(home())
      if (p === '/api/discover') return json(DISC)
      if (p === '/api/series/4') return json({ ...series(), series: { ...series().series, id: 4, overview: 'From the show itself.' } })
      if (p === '/api/series/7') return json(series())
      if (p === '/api/series/7/progress') return json(progress)
      if (/^\/api\/trailer\/\d+$/.test(p)) return json({ ids: [] })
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
    res.writeHead(404); res.end()
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server!.address() as any).port}`
  browser = await chromium.launch({ executablePath: EXE, headless: true, args: ['--no-sandbox'] })
})
after(async () => { await browser?.close(); await new Promise<void>((r) => (server ? server.close(() => r()) : r())) })

async function open(path: string, o: { tv?: boolean, clock?: boolean } = {}): Promise<Page> {
  const page = await browser!.newPage({ viewport: o.tv ? { width: 960, height: 540 } : { width: 1200, height: 800 }, ...(o.tv ? { userAgent: TV_UA } : {}) })
  await page.route('https://www.youtube.com/**', (r) => r.fulfill({ contentType: 'text/javascript', body: '' }))
  if (o.clock) await page.clock.install()
  asked = []
  await page.goto(base + path)
  await page.waitForFunction(() => (document.querySelector('#app') as HTMLElement | null)?.innerHTML.trim().length! > 0, null, { timeout: 20_000 })
  return page
}

test('I8: the light holds still after 20 s with nothing touched, and while hidden; any input sets it drifting again', { skip }, async () => {
  const page = await open('/', { clock: true })
  try {
    await page.clock.pauseAt(await page.evaluate('Date.now()') as number + 100)
    const state = () => page.evaluate(`({ still: document.documentElement.classList.contains('amb-still'), play: getComputedStyle(document.querySelector('#ambient i')).animationPlayState })`) as Promise<{ still: boolean, play: string }>
    const hide = (h: boolean) => page.evaluate(`Object.defineProperty(document, 'hidden', { configurable: true, value: ${h} }); document.dispatchEvent(new Event('visibilitychange'))`)
    // The page at the top: the bar is see-through, so nothing else holds the light.
    assert.deepEqual(await state(), { still: false, play: 'running' })
    await page.clock.runFor(15_000)
    assert.equal((await state()).still, false, 'not yet at 15 s')
    await page.mouse.move(200, 200) // input at 15 s: the 20 s start again from here
    await page.clock.runFor(15_000)
    assert.equal((await state()).still, false, 'input put it off')
    await page.clock.runFor(6_000)
    assert.deepEqual(await state(), { still: true, play: 'paused' }, 'held where it is (paused, not stopped)')
    await page.keyboard.press('Shift')
    assert.deepEqual(await state(), { still: false, play: 'running' }, 'a key sets it going again')
    // Hidden: held at once, whatever the clock.
    await hide(true)
    assert.equal((await state()).still, true, 'held while the page is hidden')
    await hide(false)
    assert.equal((await state()).still, false, 'and drifting again once it shows')
  } finally { await page.close() }
})

test('I10: the billboard is drawn from the home answer, and the show is not asked for', { skip }, async () => {
  withDetail = true
  const page = await open('/')
  try {
    await page.waitForTimeout(800)
    const b = await page.evaluate(() => ({ ov: document.querySelector('#hov')?.textContent, wait: document.querySelector('#hov')?.classList.contains('wait'), meta: document.querySelector('#hmeta')?.textContent, play: document.querySelector('#hwatch span')?.textContent, href: document.querySelector('#hwatch')?.getAttribute('href') }))
    assert.equal(b.ov, DETAIL.overview)
    assert.equal(b.wait, false)
    assert.match(b.meta ?? '', /TV-14.*8\.4.*2019.*Drama · Crime/)
    assert.equal(b.play, 'Play S2:E3')
    assert.equal(b.href, '#/play/4/2/S02E03')
    assert.ok(!asked.includes('/api/series/4'), `the billboard's show was not asked for: ${asked.filter((a) => a.startsWith('/api/series')).join(', ')}`)
  } finally { await page.close() }
})

test('I10: from a server whose home answer has no such field, the billboard asks the show, as before', { skip }, async () => {
  withDetail = false
  const page = await open('/')
  try {
    await page.waitForFunction(() => document.querySelector('#hov')?.textContent === 'From the show itself.', null, { timeout: 5000 })
    assert.ok(asked.includes('/api/series/4'))
    assert.equal(await page.evaluate(() => document.querySelector('#hwatch span')?.textContent), 'Play S1:E1', 'Play from the show: its first episode not watched and available')
  } finally { withDetail = true; await page.close() }
})

test('I11: the show page moves its rings from the progress answer, in place, and reads the whole show only when one finishes', { skip }, async () => {
  progress = { episodes: 3, done: 1, files: [{ season: 1, label: 'S01E02', torrentId: 9002, fileIndex: null, progress: 0.5, state: 'downloading' }] }
  const page = await open('#/series/7', { clock: true })
  try {
    await page.waitForSelector('.ep .dlb.srv.busy')
    await page.clock.pauseAt(await page.evaluate('Date.now()') as number + 100) // time moves only when the test says
    const ring = () => page.evaluate(`(() => { const b = document.querySelectorAll('.ep')[1].querySelector('.dlb'); window.__btn ??= b; return { text: b?.textContent?.trim(), same: window.__btn === b } })()`) as Promise<{ text?: string, same: boolean }>
    assert.deepEqual(await ring(), { text: '30%', same: true })
    const full = () => asked.filter((a) => a === '/api/series/7').length, small = () => asked.filter((a) => a === '/api/series/7/progress').length
    const full0 = full()
    await page.clock.runFor(4100)
    await page.waitForFunction(() => document.querySelectorAll('.ep')[1].querySelector('.dlb')?.textContent?.trim() === '50%', null, { timeout: 5000 })
    assert.deepEqual(await ring(), { text: '50%', same: true }, 'the same button, moved on: nothing redrawn')
    assert.equal(small(), 1, 'one small read')
    assert.equal(full(), full0, 'and not the whole show')
    // E02 finishes: the count of files here moves, so the whole show is read once to draw what that changes.
    progress = { episodes: 3, done: 2, files: [] }
    await page.clock.runFor(4100)
    await page.waitForFunction(() => !document.querySelectorAll('.ep')[1].querySelector('.dlb.srv'), null, { timeout: 5000 }).catch(() => {})
    assert.equal(small(), 2)
    assert.equal(full(), full0 + 1, 'the whole show, once, when something changed in kind')
  } finally { await page.close() }
})

test('I30: a TV rail glides with an overlay in place of its mask, and the overlay looks the same as the mask', { skip }, async () => {
  const page = await open('/', { tv: true })
  try {
    await page.waitForTimeout(1200)
    await page.keyboard.press('ArrowDown'); await page.waitForTimeout(600)
    await page.keyboard.press('ArrowDown'); await page.waitForTimeout(600)
    // Along the rail until it has to glide.
    for (let i = 0; i < 8; i++) { await page.keyboard.press('ArrowRight'); await page.waitForTimeout(450) }
    const rail = await page.evaluate(() => {
      const w = document.activeElement!.closest('.rowwrap')!, s = w.querySelector('.row-scroll')!.getBoundingClientRect()
      return { more: w.classList.contains('more'), gliding: w.classList.contains('gliding'), fade: !!w.querySelector(':scope > .rw-fade'), mask: getComputedStyle(w.querySelector('.row-scroll')!).maskImage !== 'none', top: Math.round(s.top), bottom: Math.round(s.bottom), right: Math.round(s.right) }
    })
    assert.ok(rail.fade && rail.more, `the rail glided and made its overlay: ${JSON.stringify(rail)}`)
    assert.equal(rail.gliding, false, 'at rest: the mask, not the overlay')
    assert.equal(rail.mask, true)
    // During a glide: no mask, the overlay up.
    await page.keyboard.down('ArrowRight')
    const mid = await page.evaluate(() => { const w = document.activeElement!.closest('.rowwrap')!; return { gliding: w.classList.contains('gliding'), mask: getComputedStyle(w.querySelector('.row-scroll')!).maskImage, fade: getComputedStyle(w.querySelector('.rw-fade')!).display } })
    await page.keyboard.up('ArrowRight')
    assert.deepEqual(mid, { gliding: true, mask: 'none', fade: 'block' })
    await page.waitForTimeout(700)
    assert.equal(await page.evaluate(() => document.activeElement!.closest('.rowwrap')!.classList.contains('gliding')), false, 'and back to the mask when it lands')
    // The same rail at rest, drawn with the mask and then with the overlay: the edge looks the same.
    const a = await page.screenshot()
    await page.evaluate(() => document.activeElement!.closest('.rowwrap')!.classList.add('gliding'))
    const b = await page.screenshot()
    const cmp = await browser!.newPage()
    try {
      const d = await cmp.evaluate(`(async ([a, b, x0, y0, x1, y1]) => {
        const img = async (s) => { const i = new Image(); i.src = 'data:image/png;base64,' + s; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const g = c.getContext('2d'); g.drawImage(i, 0, 0); return g.getImageData(0, 0, i.width, i.height) }
        const A = await img(a), B = await img(b)
        let sum = 0, n = 0, off = 0
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { let m = 0; for (let k = 0; k < 3; k++) { const v = Math.abs(A.data[(y * A.width + x) * 4 + k] - B.data[(y * A.width + x) * 4 + k]); sum += v; m = Math.max(m, v) } n++; if (m > 10) off++ }
        return { mean: sum / n / 3, off: off / n }
      })(${JSON.stringify([a.toString('base64'), b.toString('base64'), rail.right - 72, Math.max(0, rail.top), Math.min(960, rail.right), Math.min(540, rail.bottom)])})`) as { mean: number, off: number }
      assert.ok(d.mean < 2 && d.off < 0.01, `the overlay matches the mask over the edge: mean ${d.mean.toFixed(2)}, ${(d.off * 100).toFixed(2)}% of pixels off by more than 10`)
    } finally { await cmp.close() }
  } finally { await page.close() }
})
