// Opening a show was slow: the server held the page up to 4 s for TMDB / TVmaze / YouTube lookups (episode titles and
// pictures, the summary, cast and trailer), which on a show's first open almost always took longer than that, so the page
// sat on its placeholder for the whole 4 s. Now the page is answered at once, marked `filling`, and a second request
// (?wait=1) waits for the lookups so the page can redraw in place.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** How long the fake TMDB takes to answer anything. */
const TMDB_DELAY = 3000
const tmdbServer = createServer((req, res) => {
  const p = new URL(req.url ?? '/', 'http://x').pathname
  const body = p.startsWith('/find/') ? { tv_results: [{ id: 555 }] }
    : p === '/tv/555' ? { overview: 'A show about testing.', first_air_date: '2024-01-01', aggregate_credits: { cast: [] }, videos: { results: [] } }
    : p === '/tv/555/season/1' ? { episodes: [{ episode_number: 1, name: 'Pilot', overview: 'It begins.', still_path: '/a.jpg', runtime: 30 }] }
    : {}
  setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }, TMDB_DELAY)
})
await new Promise<void>((r) => tmdbServer.listen(0, '127.0.0.1', r))

const dir = mkdtempSync(join(tmpdir(), 'flix-showspeed-'))
process.env.DB_PATH = ':memory:'
process.env.DATA_DIR = dir
process.env.DOWNLOAD_DIR = join(dir, 'downloads')
process.env.LOG_LEVEL = 'fatal'
process.env.BTN_API_KEY = ''
process.env.TMDB_API_KEY = 'testkey'
process.env.TMDB_API_URL = `http://127.0.0.1:${(tmdbServer.address() as any).port}`
process.env.OMDB_API_KEY = ''
process.env.TVMAZE_URL = ''
process.env.WIKI_URL = ''
process.env.YOUTUBE_SEARCH_URL = ''
process.env.YOUTUBE_OEMBED_URL = ''
process.env.QB_URL = 'http://127.0.0.1:9' // nothing there: refused at once

const { app } = await import('../src/server.ts')
const { db, now } = await import('../src/db.ts')
const { catalogChanged } = await import('../src/seasons.ts')
after(() => { tmdbServer.closeAllConnections(); tmdbServer.close() })

const SHOW = 92001
let cookie = ''

test('set up: an admin and one show nobody has opened yet', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/signup', payload: { name: 'admin', password: 'password123' } })
  assert.equal(r.statusCode, 200)
  cookie = String(r.headers['set-cookie']).split(';')[0]
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, series_poster, group_name, release_name, season, episode, label, is_pack,
      resolution, codec, size, seeders, time, info_hash, genres, tvdb_id, fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(SHOW, SHOW, 'Speed Show', null, 'Speed.Show.S01.1080p', 'Speed.Show.S01E01', 1, 1, 'S01E01', 0,
    '1080p', 'x264', 1_000_000_000, 10, now(), `hash-${SHOW}`, JSON.stringify(['Drama']), 4242, now())
  db.prepare('INSERT OR REPLACE INTO series_sync (series_id, synced_at) VALUES (?,?)').run(SHOW, now())
  db.prepare(`INSERT OR REPLACE INTO series_net (series_id, tmdb_id, streamer, network, first_air, popularity, notable, fetched_at, lang, season_counts, ver)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(SHOW, 555, 'HBO', 'HBO', '2024-01-01', 50, 1, now(), 'en', JSON.stringify({ 1: 1 }), 4)
  catalogChanged()
})

test('a first open answers at once, without waiting for the lookups, and says they are still running', async () => {
  const t0 = Date.now()
  const r = await app.inject({ method: 'GET', url: `/api/series/${SHOW}`, headers: { cookie } })
  const ms = Date.now() - t0
  assert.equal(r.statusCode, 200, r.body)
  const body = r.json()
  assert.ok(ms < 1500, `the show page took ${ms} ms; it must not wait on TMDB (${TMDB_DELAY} ms)`)
  assert.equal(body.filling, true, 'the page is told the lookups are still running, so it asks again')
  assert.equal(body.episodes.length, 1)
  assert.equal(body.episodes[0].title, null, 'no title yet: TMDB has not answered')
})

test('?wait=1 waits for the lookups and brings the titles and summary, with no `filling`', async () => {
  const r = await app.inject({ method: 'GET', url: `/api/series/${SHOW}?wait=1`, headers: { cookie } })
  assert.equal(r.statusCode, 200, r.body)
  const body = r.json()
  assert.equal(body.filling, undefined)
  assert.equal(body.episodes[0].title, 'Pilot')
  assert.equal(body.series.overview, 'A show about testing.')
})

test('once looked up, the page answers at once and is not marked filling', async () => {
  const t0 = Date.now()
  const r = await app.inject({ method: 'GET', url: `/api/series/${SHOW}`, headers: { cookie } })
  assert.ok(Date.now() - t0 < 1500)
  const body = r.json()
  assert.equal(body.filling, undefined)
  assert.equal(body.episodes[0].title, 'Pilot')
})
