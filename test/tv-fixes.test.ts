// The television fixes of 0.3.174, each the way it was reported:
// - holding OK on a poster on the Google TV did nothing visible: the trailer now plays as Flix's own plain video, and the card
//   opens the moment the hold completes;
// - moving Right along a row sometimes nudged the whole screen up a little and back;
// - the billboard (or a show's Play button) highlighted still left a strip of the page hidden above it;
// - the Flix logo could be highlighted;
// - the selected season's text turned white on its white pill under the highlight;
// - the account menu was see-through, with the top bar's fade drawn over it;
// - walking down Settings raised the TV's keyboard over every field it passed.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { readFileSync, existsSync, mkdtempSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'

const EXE = ['/opt/pw-browsers/chromium', process.env.CHROMIUM_PATH, '/usr/bin/chromium'].find((p) => p && existsSync(p))
const skip = !EXE ? 'needs a Chromium (CHROMIUM_PATH or /usr/bin/chromium)' : false
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url))
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Android TV FlixApp'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

/** A real few seconds of video for the trailer, made with ffmpeg when it is there (WebM: Chromium's own build has no H.264). */
let CLIP: Buffer | null = null
try {
  const dir = mkdtempSync(join(tmpdir(), 'flix-clip-'))
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15', '-t', '6', '-c:v', 'libvpx', '-b:v', '200k', '-an', join(dir, 'c.webm')])
  CLIP = readFileSync(join(dir, 'c.webm'))
} catch { /* no ffmpeg: the trailer case is skipped */ }

// Tiles that are not all the same height, as on the real home screen.
const tile = (id: number, extra: Record<string, unknown> = {}) => ({ id, name: `Show ${id}`, poster: `/api/art/${id}/poster`, banner: null, genres: ['Drama'], latest: 1, score: 7.5, ...extra })
const HOME = {
  hero: tile(4),
  sections: [
    // A show with no score yet has no line of stars under its name, so it is shorter than its neighbours: the tile whose
    // height was measured is what nudged the page.
    ...[1, 2, 3, 4, 5].map((r) => ({ title: `Row ${r}`, series: Array.from({ length: 12 }, (_, i) => tile(r * 100 + i, i % 3 === 1 ? { score: 0 } : i % 5 === 2 ? { isNew: true } : {})) })),
  ],
  // The Queue: each card is a poster with its own add/remove button beside it, which the highlight also stops on.
  myList: Array.from({ length: 8 }, (_, i) => tile(900 + i)), ready: [], picked: [], because: null, grab: [], listIds: Array.from({ length: 8 }, (_, i) => 900 + i), checking: 0,
}
const EP = { episode: 1, title: 'Pilot', available: true, onServer: true, quality: '1080p', watched: false, position: 0, duration: 1400, isPack: false, fileIndex: 1 }
const SERIES = {
  series: { id: 7, name: 'Many Seasons', rating: 'TV-14', source: 'imdb', overview: 'A show.', poster: null, banner: null, genres: [], inList: false, cast: [], score: 7.5, year: 2001, vote: 0, trailerId: null },
  seasons: Array.from({ length: 12 }, (_, i) => ({ season: i + 1, episodes: 1 })), leavesAt: null,
  episodes: Array.from({ length: 12 }, (_, i) => ({ ...EP, season: i + 1, label: `S${String(i + 1).padStart(2, '0')}E01`, torrentId: 9000 + i })),
  current: { season: 1, label: 'S01E01' },
}

let server: Server | null = null, base = '', browser: Browser | null = null
const asked: string[] = []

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
      if (p === '/api/device-token') return json({ token: 'stub' })
      if (p.startsWith('/api/art/')) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG) }
      if (p === '/api/home') return json(HOME)
      if (p === '/api/series/7') return json(SERIES)
      if (/^\/api\/trailer\/\d+$/.test(p)) return json({ ids: ['abcdefghijk'] })
      if (/^\/api\/trailer\/\d+\/prep$/.test(p)) return json({ ok: true })
      if (/^\/api\/trailer\/\d+\/video$/.test(p)) { if (!CLIP) { res.writeHead(502); return res.end() } return send('video/webm', CLIP) }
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
  browser = await chromium.launch({ executablePath: EXE, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] })
})
after(async () => { await browser?.close(); await new Promise<void>((r) => (server ? server.close(() => r()) : r())) })

async function tvPage(path = '/'): Promise<Page> {
  // A television's WebView lays a 1080p screen out at 960 x 540.
  const page = await browser!.newPage({ viewport: { width: 960, height: 540 }, userAgent: UA })
  // YouTube's script never loads here: if the TV fell back to it, nothing would play and the test would say so.
  await page.route('https://www.youtube.com/**', (r) => r.fulfill({ contentType: 'text/javascript', body: 'window.__ytLoaded = true' }))
  await page.goto(base + path)
  await page.waitForFunction(() => (document.querySelector('#app') as HTMLElement | null)?.innerHTML.trim().length! > 0, null, { timeout: 20_000 })
  await page.waitForTimeout(500)
  return page
}
const press = async (page: Page, key: string, n = 1) => { for (let i = 0; i < n; i++) { await page.keyboard.press(key); await page.waitForTimeout(340) } }
const focused = (page: Page) => page.evaluate(() => { const a = document.activeElement as HTMLElement | null; return { cls: a?.className ?? '', id: a?.id ?? '', text: (a?.textContent ?? '').trim().slice(0, 40), inHero: !!a?.closest('.hero, .s-hero') } })

test('holding OK on a poster on the TV plays the trailer as Flix\'s own video: the card opens and the picture shows', { skip: skip || (!CLIP && 'needs ffmpeg') }, async () => {
  const page = await tvPage()
  try {
    await page.evaluate(() => { const t = document.querySelector('#app .row-scroll .tile') as HTMLElement; t.focus() })
    // The remote's OK as the TV app reports it (MainActivity.dispatchKeyEvent), held down.
    await page.evaluate(() => (window as any).__flixOk(true))
    await page.waitForTimeout(400)
    assert.ok(await page.evaluate(() => !!document.activeElement?.querySelector('.pv-glow')), 'the light is round the poster while it is held')
    await page.waitForFunction(() => document.activeElement?.classList.contains('pv-grow'), null, { timeout: 4000 })
    await page.waitForFunction(() => document.activeElement?.classList.contains('pv-live'), null, { timeout: 15_000 })
    const s = await page.evaluate(() => {
      const t = document.activeElement as HTMLElement, v = t.querySelector('video.pv-vid') as HTMLVideoElement | null
      return { video: !!v, playing: !!v && !v.paused && v.currentTime > 0.5, iframe: !!t.querySelector('iframe'), yt: !!(window as any).__ytLoaded, w: t.offsetWidth, h: (t.querySelector('.poster') as HTMLElement).offsetHeight }
    })
    assert.equal(s.video, true, 'a plain <video> plays the trailer')
    assert.equal(s.playing, true, 'and it is really moving')
    assert.equal(s.iframe, false, 'no YouTube player was made')
    // A 540-line television's poster is 126 x 189; open, the card is 16:9 at that same height, so the rows never move.
    assert.ok(Math.abs(s.w - Math.round(s.h * 16 / 9)) <= 2 && s.w >= 330, `the card opened out to 16:9 (${s.w} x ${s.h}px)`)
    assert.ok(asked.some((a) => /^\/api\/trailer\/100\/video\?v=abcdefghijk/.test(a)), 'it asked Flix for the trailer')
  } finally { await page.close() }
})

test('moving Right along a row never moves the screen up or down', { skip }, async () => {
  const page = await tvPage()
  try {
    const rows = await page.evaluate(() => document.querySelectorAll('#app .rowwrap').length)
    assert.ok(rows >= 3, `rows drawn: ${rows}`)
    for (const n of [1, 2, 3]) {
      const sel = `row ${n}`
      await page.evaluate((i) => (document.querySelectorAll('#app .rowwrap')[i].querySelector('.tile') as HTMLElement).focus(), n)
      await press(page, 'ArrowDown')
      await press(page, 'ArrowUp')
      const y0 = await page.evaluate(() => scrollY)
      const ys: number[] = []
      for (let i = 0; i < 10; i++) { await press(page, 'ArrowRight'); ys.push(await page.evaluate(() => scrollY)) }
      assert.deepEqual(ys, ys.map(() => y0), `${sel}: the page stayed at ${y0}: ${ys.join(', ')}`)
    }
  } finally { await page.close() }
})

test('Up and Down on the TV home: each rail lands in the same place with the next one showing, held keys walk, the end stays still', { skip }, async () => {
  const page = await tvPage()
  try {
    // What a 540-line television shows of the rails after each press of Down: where the highlighted rail's name sits, and how
    // much of the next rail's posters is on screen under it.
    const where = () => page.evaluate(`(() => {
      const w = document.activeElement.closest('.rowwrap'), h = w.previousElementSibling
      const nextW = [...document.querySelectorAll('#app .rowwrap')][[...document.querySelectorAll('#app .rowwrap')].indexOf(w) + 1]
      const p = nextW && nextW.querySelector('.poster')
      return { head: Math.round(h.getBoundingClientRect().top), next: p ? Math.round(innerHeight - p.getBoundingClientRect().top) : null, y: Math.round(scrollY), w: document.activeElement.getBoundingClientRect().width }
    })()`) as Promise<{ head: number, next: number | null, y: number, w: number }>
    await page.evaluate(() => (document.querySelector('.hero .btn.primary') as HTMLElement).focus())
    const seen: { head: number, next: number | null, y: number, w: number }[] = []
    for (let i = 0; i < 4; i++) { await press(page, 'ArrowDown'); await page.waitForTimeout(250); seen.push(await where()) }
    const heads = seen.map((s) => s.head)
    assert.ok(heads.every((h) => h === heads[0]), `every rail's name lands at the same height: ${heads.join(', ')}`)
    assert.ok(heads[0] >= 66 && heads[0] <= 110, `just under the top bar: ${heads[0]}`)
    assert.ok(seen.every((s) => s.next == null || s.next >= 60), `the next rail's posters show below it: ${seen.map((s) => s.next).join(', ')}`)
    assert.ok(seen[1].w < 150, `a poster is a TV-sized 126 px, not half the screen: ${seen[1].w}`)
    // At the last rail Down has nowhere to go, and the page does not scroll a notch by itself.
    for (let i = 0; i < 6; i++) await press(page, 'ArrowDown')
    await page.waitForTimeout(400)
    const y = await page.evaluate(() => scrollY)
    await press(page, 'ArrowDown', 2)
    assert.equal(await page.evaluate(() => scrollY), y, 'the page stays put at the bottom')
    // Held, Up repeats at the remote's rate (every 50 ms) but walks a rail at a time, at most one every 200 ms.
    await page.evaluate(`[...document.querySelectorAll('#app .rowwrap')].pop().querySelector('.tile').focus()`)
    const rails = await page.evaluate(`(() => { const all = [...document.querySelectorAll('#app .rowwrap')]; return all.indexOf(document.activeElement.closest('.rowwrap')) })()`) as number
    await page.keyboard.down('ArrowUp')
    for (let i = 0; i < 9; i++) await page.evaluate(`dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', repeat: true, bubbles: true }))`).then(() => page.waitForTimeout(50))
    await page.keyboard.up('ArrowUp')
    const after = await page.evaluate(`(() => { const all = [...document.querySelectorAll('#app .rowwrap')]; return all.indexOf(document.activeElement.closest('.rowwrap')) })()`) as number
    const moved = rails - after
    assert.ok(moved >= 2 && moved <= 4, `about half a second held moved ${moved} rails, not ten`)
  } finally { await page.close() }
})

test('the billboard highlighted shows the page from its very top, and the logo is never highlighted', { skip }, async () => {
  const page = await tvPage()
  try {
    await page.evaluate(() => (document.querySelector('#app .row-scroll .tile') as HTMLElement).focus())
    await press(page, 'ArrowDown', 2)
    assert.ok(await page.evaluate(() => scrollY) > 0, 'scrolled down to the rows')
    await press(page, 'ArrowUp', 3)
    const f = await focused(page)
    assert.ok(f.inHero, `back on the billboard: ${JSON.stringify(f)}`)
    await page.waitForTimeout(400)
    assert.equal(await page.evaluate(() => scrollY), 0, 'nothing of the page left hidden above it')
    await press(page, 'ArrowUp', 3)
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest('.brand')), false, 'Up never lands on the logo')
    assert.equal(await page.evaluate(() => (document.querySelector('.brand') as HTMLElement).tabIndex), -1)
  } finally { await page.close() }
})

test('a show\'s Play button highlighted shows the page from its top; the chosen season stays black on white', { skip }, async () => {
  const page = await tvPage('/#/series/7')
  try {
    await page.waitForSelector('.pills .pill[aria-selected="true"]', { timeout: 10_000 })
    const pill = page.locator('.pills .pill[aria-selected="true"]')
    await pill.focus()
    await page.waitForTimeout(300)
    const c = await pill.evaluate((el) => { const s = getComputedStyle(el); return { color: s.color, bg: s.backgroundColor } })
    const lum = (rgb: string) => { const [r, g, b] = rgb.match(/[\d.]+/g)!.map(Number); return (r + g + b) / 3 }
    assert.ok(lum(c.bg) > 200 && lum(c.color) < 60, `dark text on the white pill: ${JSON.stringify(c)}`)
    await page.evaluate(() => (document.querySelector('#hp') as HTMLElement).focus())
    await press(page, 'ArrowDown')
    await press(page, 'ArrowUp')
    assert.equal((await focused(page)).id, 'hp', 'back on Play')
    await page.waitForTimeout(400)
    assert.equal(await page.evaluate(() => scrollY), 0, 'the page is at its very top')
  } finally { await page.close() }
})

test('the account menu is the same thick glass as the TV\'s other cards, above the top bar\'s fade', { skip }, async () => {
  const page = await tvPage()
  try {
    await page.evaluate(() => scrollTo(0, 400))
    await page.waitForTimeout(300)
    await page.click('#av')
    const m = await page.evaluate(() => { const s = getComputedStyle(document.querySelector('#top > .menu')!); return { z: s.zIndex, bg: s.backgroundColor } })
    assert.ok(Number(m.z) > 0, `the menu is lifted above the bar's own layers: ${m.z}`)
    // rgba(r, g, b, a) or color(srgb r g b / a), as color-mix reports it.
    const alpha = Number(/\/\s*([\d.]+)\)/.exec(m.bg)?.[1] ?? m.bg.match(/rgba?\(([^)]+)\)/)?.[1].split(',')[3] ?? 1)
    assert.ok(alpha >= 0.85 && alpha < 0.97, `readable glass, not a solid slab: ${m.bg}`)
  } finally { await page.close() }
})

test('the highlight landing on a text field does not raise the TV keyboard; OK does', { skip }, async () => {
  const page = await tvPage('/#/profile')
  try {
    await page.waitForSelector('#app input.field', { timeout: 10_000 })
    await page.evaluate(() => { const b = [...document.querySelectorAll('#app a[href], #app button')].pop() as HTMLElement; b?.focus() })
    // Walk until a text field has the highlight.
    let onField = false
    for (let i = 0; i < 12 && !onField; i++) { await press(page, 'ArrowUp'); onField = await page.evaluate(() => (document.activeElement as HTMLElement)?.matches?.('input.field')) }
    assert.ok(onField, 'the highlight reached a field')
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLInputElement).readOnly), true, 'resting on it, it is read-only: no keyboard')
    await press(page, 'ArrowUp')
    await press(page, 'ArrowDown')
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).matches('input.field')), true, 'the arrows still move on and off it')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(200)
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLInputElement).readOnly), false, 'OK makes it a field to type in')
    await page.keyboard.type('ab')
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLInputElement).value.endsWith('ab')), true)
  } finally { await page.close() }
})
