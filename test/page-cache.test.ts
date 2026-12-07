// Show pages and Home took a second or more to come back to on the TV: every page waited for the sign-in check, then for
// its own answers, and drew nothing new until both were in. A page seen before is now drawn at once from its last visit
// and updated in place when the fresh answers differ; and the page's own requests go out with the sign-in check.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { chromium, type Browser, type Page } from 'playwright-core'

const EXE = ['/opt/pw-browsers/chromium', process.env.CHROMIUM_PATH, '/usr/bin/chromium'].find((p) => p && existsSync(p))
const skip = !EXE ? 'needs a Chromium (CHROMIUM_PATH or /usr/bin/chromium)' : false
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url))

const tile = (id: number, name: string) => ({ id, name, poster: null, latest: 0, rating: 'TV-14', score: null })
/** The show's name as the server has it now: changed by a test to see the page update in place. */
let showName = 'First Name'
/** How long the show page and the sign-in check take to answer. */
let seriesDelay = 0, meDelay = 0
/** Whether show 9's lookups have finished on the server. */
let nineLooked = false
const hits: string[] = []

let server: Server | null = null, base = '', browser: Browser | null = null

before(async () => {
  if (skip) return
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const p = url.pathname
    const send = (type: string, body: string | Buffer) => { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body) }
    const json = (v: unknown, ms = 0) => setTimeout(() => send('application/json', JSON.stringify(v)), ms)
    if (p.startsWith('/api/')) {
      hits.push(p)
      if (p === '/api/me') return json({ user: { id: 1, name: 'Viewer', is_admin: 0, avatar: null }, needsSetup: false }, meDelay)
      if (p === '/api/device-token') return json({ token: 'stub' })
      if (p === '/api/home') return json({ sections: [{ title: 'Trending', series: [tile(7, 'Seven'), tile(8, 'Eight')] }], myList: [], ready: [], picked: [], because: null, hero: null, listIds: [], continue: [] })
      if (p === '/api/leaving') return json({ items: [] })
      if (p === '/api/series/7') return json({ series: { name: showName, rating: 'TV-14', genres: [], cast: [], vote: 0, inList: false }, current: null, leavesAt: null,
        episodes: [{ label: 'S01E01', season: 1, episode: 1, available: true, watched: false, position: 0, duration: 0, still: null, title: 'Pilot' }] }, seriesDelay)
      // A show opened for the first time: the server answers before its lookups are done (`filling`), and ?wait=1 brings them.
      if (p === '/api/series/9') {
        const wait = url.searchParams.get('wait') === '1', done = wait || nineLooked
        if (wait) setTimeout(() => { nineLooked = true }, 800)
        return json({ ...(done ? {} : { filling: true }), series: { name: 'Nine', rating: 'TV-14', genres: [], cast: [], vote: 0, inList: false, overview: done ? 'Looked up at last.' : null }, current: null, leavesAt: null,
          episodes: [{ label: 'S01E01', season: 1, episode: 1, available: true, watched: false, position: 0, duration: 0, still: null, title: done ? 'Pilot' : null }] }, wait ? 800 : 0)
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
    if (p === '/sw.js') return send('text/javascript', '')
    res.writeHead(404); res.end()
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server!.address() as any).port}`
  browser = await chromium.launch({ executablePath: EXE, headless: true, args: ['--no-sandbox'] })
})
after(async () => { await browser?.close(); await new Promise<void>((r) => (server ? server.close(() => r()) : r())) })

async function home(): Promise<Page> {
  const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } })
  await page.goto(`${base}/`)
  await page.waitForSelector('#app .tile', { timeout: 15_000 })
  return page
}
const title = (page: Page) => page.evaluate(() => document.querySelector('.s-meta h1')?.textContent ?? null)

test('a show seen before is drawn at once, then updated in place when the server has something new', { skip }, async () => {
  showName = 'First Name'; seriesDelay = 0; meDelay = 0
  const page = await home()
  try {
    await page.evaluate(() => { location.hash = '#/series/7' })
    await page.waitForFunction(() => document.querySelector('.s-meta h1')?.textContent === 'First Name', null, { timeout: 10_000 })
    await page.evaluate(() => { location.hash = '#/' })
    await page.waitForSelector('#app .tile', { timeout: 10_000 })
    // The second visit: the server is slow now, and has a new name for the show.
    showName = 'Second Name'; seriesDelay = 1500; meDelay = 600
    await page.evaluate(() => { location.hash = '#/series/7' })
    await page.waitForTimeout(250)
    assert.equal(await title(page), 'First Name', 'drawn at once from the last visit, not after the slow answers')
    assert.equal(await page.evaluate(() => !!document.querySelector('.skeleton')), false, 'no loading placeholder')
    await page.evaluate(() => { (window as any).__mark = document.querySelector('.s-meta'); (document.querySelector('#hp') as HTMLElement)?.focus() })
    await page.waitForFunction(() => document.querySelector('.s-meta h1')?.textContent === 'Second Name', null, { timeout: 5000 })
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'hp', 'the highlight stays where it was')
  } finally { await page.close(); seriesDelay = 0; meDelay = 0 }
})

test('the page\'s own request goes out with the sign-in check, not after it', { skip }, async () => {
  showName = 'First Name'; seriesDelay = 0; meDelay = 0
  const page = await home()
  try {
    meDelay = 800
    hits.length = 0
    await page.evaluate(() => { location.hash = '#/series/8' })
    await page.waitForTimeout(300)
    assert.ok(hits.includes('/api/series/8'), `asked for the show while the sign-in check was still out (${hits.join(', ')})`)
    assert.equal(hits.filter((h) => h === '/api/series/8').length, 1, 'and only once')
    await page.waitForTimeout(900)
    assert.equal(hits.filter((h) => h === '/api/series/8').length, 1, 'the page used that answer rather than asking again')
  } finally { await page.close(); meDelay = 0 }
})

test('Home comes back at once and does not ask for Continue watching on its own', { skip }, async () => {
  meDelay = 0
  const page = await home()
  try {
    await page.evaluate(() => { location.hash = '#/series/7' })
    await page.waitForSelector('.s-meta h1', { timeout: 10_000 })
    meDelay = 1200; hits.length = 0
    await page.evaluate(() => { location.hash = '#/' })
    await page.waitForTimeout(250)
    assert.equal(await page.evaluate(() => document.querySelectorAll('#app .tile').length > 0), true, 'Home is back before the sign-in check answers')
    await page.waitForTimeout(1400)
    assert.equal(hits.includes('/api/continue'), false, 'the rows to resume came with /api/home')
  } finally { await page.close(); meDelay = 0 }
})

test('a show whose lookups are still running is drawn at once, then filled in place when they are done', { skip }, async () => {
  meDelay = 0
  const page = await home()
  try {
    hits.length = 0
    await page.evaluate(() => { location.hash = '#/series/9' })
    await page.waitForFunction(() => document.querySelector('.s-meta h1')?.textContent === 'Nine', null, { timeout: 5000 })
    assert.equal(await page.evaluate(() => !!document.querySelector('.summary')), false, 'no summary yet')
    await page.evaluate(() => (document.querySelector('#hp') as HTMLElement)?.focus())
    await page.waitForFunction(() => document.querySelector('.summary')?.textContent === 'Looked up at last.', null, { timeout: 5000 })
    assert.match(await page.evaluate(() => document.querySelector('#eps')?.textContent ?? ''), /Pilot/, 'the episode titles arrive too')
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'hp', 'the highlight stays where it was')
    assert.equal(hits.filter((h) => h === '/api/series/9').length, 2, 'asked once, then once more for the lookups')
    // Back to it later: drawn from the filled-in answer, and the follow-up is not asked for again.
    await page.evaluate(() => { location.hash = '#/' })
    await page.waitForSelector('#app .tile', { timeout: 10_000 })
    hits.length = 0
    await page.evaluate(() => { location.hash = '#/series/9' })
    await page.waitForTimeout(1500)
    assert.equal(await page.evaluate(() => document.querySelector('.summary')?.textContent), 'Looked up at last.')
    assert.equal(hits.filter((h) => h === '/api/series/9').length, 1, 'only the usual refresh')
  } finally { await page.close() }
})
