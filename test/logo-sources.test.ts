// A show's title logo used to come from one place only (TMDB, found by the show's TVDB id, PNG files only): a show TMDB
// knew by another id, or whose only logo was an SVG, had its name set in plain text although a logo exists. And the
// screensaver showed whatever wide picture came first, often one with the title printed across it.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'flix-logo-'))
let hasFfmpeg = true
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }) } catch { hasFfmpeg = false }
const img = (name: string, size: string) => { const f = join(dir, name); execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=${size}`, '-frames:v', '1', '-y', f]); return readFileSync(f) }

let server: Server
const asked: string[] = []
let base = ''
before(async () => {
  if (!hasFfmpeg) return
  const logo = img('logo.png', '400x100'), wide = img('wide.jpg', '1280x720')
  server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x'), p = u.pathname
    asked.push(p + u.search)
    const json = (v: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)) }
    // TMDB: not known by the TVDB id, known by the IMDb id; its only logo is an SVG; one backdrop has the title on it.
    if (p === '/tmdb/find/111') return json({ tv_results: [] })
    if (p === '/tmdb/find/tt0000001') return json({ tv_results: [{ id: 9, poster_path: '/p.jpg', backdrop_path: '/titled.jpg' }] })
    if (p === '/tmdb/tv/9/images') return json({ logos: [{ file_path: '/only.svg', iso_639_1: 'en', vote_average: 5 }],
      backdrops: [{ file_path: '/titled.jpg', iso_639_1: 'en', vote_average: 9, width: 1920 }, { file_path: '/clean.jpg', iso_639_1: null, vote_average: 4, width: 1920 }] })
    // Show 2: TMDB has it with no logo at all; Wikidata has its logo, an SVG on Commons drawn out as a PNG.
    if (p === '/tmdb/find/222') return json({ tv_results: [{ id: 10 }] })
    if (p === '/tmdb/tv/10/images') return json({ logos: [], backdrops: [] })
    if (p === '/wd/w/api.php' && u.searchParams.get('list') === 'search') return json({ query: { search: u.searchParams.get('srsearch') === 'haswbstatement:P345=tt0000002' ? [{ title: 'Q42' }] : [] } })
    if (p === '/wd/w/api.php') return json({ entities: { Q42: { claims: { P154: [{ rank: 'normal', mainsnak: { datavalue: { value: 'Show two logo.svg' } } }] } } } })
    if (p === '/commons/wiki/Special:FilePath/Show_two_logo.svg') { res.writeHead(302, { location: '/files/show-two.png' }); return res.end() }
    if (p === '/img/w500/only.png' || p === '/files/show-two.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(logo) }
    if (p === '/img/w1280/clean.jpg' || p === '/img/w1280/titled.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(wide) }
    // Show 3: TMDB does not know it; TVmaze does, with one background picture (no writing) and a banner (titled).
    if (p === '/tvmaze/lookup/shows' && u.searchParams.get('thetvdb') === '333') return json({ id: 77, image: { original: `${base}/files/p3.jpg` } })
    if (p === '/tvmaze/shows/77/images') return json([
      { type: 'banner', main: true, resolutions: { original: { url: `${base}/files/b3.jpg`, width: 1920 } } },
      { type: 'background', main: true, resolutions: { original: { url: `${base}/files/bg3.jpg`, width: 1920 } } }])
    if (p === '/files/bg3.jpg' || p === '/files/b3.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(wide) }
    res.writeHead(404); res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as any).port}`
  Object.assign(process.env, { DB_PATH: ':memory:', DATA_DIR: dir, TMDB_API_KEY: 'k', TMDB_API_URL: `${base}/tmdb`, TMDB_IMAGE_URL: `${base}/img`,
    WIKIDATA_URL: `${base}/wd`, COMMONS_URL: `${base}/commons`, TVMAZE_URL: `${base}/tvmaze`, ART_ALLOW_PRIVATE_HOSTS: 'true' })
})
after(() => server?.close())

test('a logo is found by the IMDb id when TMDB does not know the TVDB one, and an SVG-only logo is fetched as a PNG', { skip: !hasFfmpeg && 'needs ffmpeg' }, async () => {
  const { getArt } = await import('../src/art.ts')
  const { db, now } = await import('../src/db.ts')
  const add = (id: number, tvdb: number, imdb: string) => db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, info_hash, fetched_at, tvdb_id, imdb_id) VALUES (?, ?, 'Show', 'g', 'h', ?, ?, ?)`).run(id, id, now(), tvdb, imdb)
  add(1, 111, 'tt0000001'); add(2, 222, 'tt0000002')
  const logo = await getArt(1, 'logo')
  assert.ok(logo, 'a logo')
  assert.equal(logo!.type, 'image/png')
  assert.ok(asked.includes('/img/w500/only.png'), 'the SVG asked for as a PNG: ' + asked.join(' '))
  // The screensaver's picture is the backdrop with no writing on it, though the titled one has more votes.
  const clean = await getArt(1, 'clean')
  assert.ok(clean, 'a clean backdrop')
  assert.ok(asked.indexOf('/img/w1280/clean.jpg') >= 0 && !asked.includes('/img/w1280/titled.jpg'), 'the language-less backdrop, not the titled one: ' + asked.join(' '))
  // No logo on TMDB at all: Wikidata's, through Commons' redirect to the drawn-out PNG.
  const two = await getArt(2, 'logo')
  assert.ok(two, 'a logo from Wikidata')
  assert.ok(asked.includes('/files/show-two.png'), 'followed Commons to the PNG')
})

test('the screensaver picture comes from TVmaze\'s backgrounds when TMDB has none, and is never a picture with writing', { skip: !hasFfmpeg && 'needs ffmpeg' }, async () => {
  const { getArt } = await import('../src/art.ts')
  const { db, now } = await import('../src/db.ts')
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, info_hash, fetched_at, tvdb_id, imdb_id) VALUES (3, 3, 'Show three', 'g', 'h', ?, 333, NULL)`).run(now())
  const clean = await getArt(3, 'clean')
  assert.ok(clean, 'a background from TVmaze')
  assert.ok(asked.includes('/files/bg3.jpg') && !asked.includes('/files/b3.jpg'), 'the background, not the banner: ' + asked.join(' '))
  // Show 2 has no picture without writing anywhere: no answer, rather than its usual wide picture.
  assert.equal(await getArt(2, 'clean'), null)
})
