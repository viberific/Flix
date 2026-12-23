// I11: while episodes arrive, the show page read the whole show every few seconds (BTN sync check, pack listing, lookups,
// rating, cast, every episode's title and summary) just to move its download rings. It now reads
// /api/series/:id/progress: only the episodes whose file is arriving, with how far each has got, and two counts that tell
// the page when something changed in kind so it reads the whole show again only then.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'flix-progress-'))
process.env.DB_PATH = ':memory:'
process.env.DATA_DIR = dir
process.env.DOWNLOAD_DIR = join(dir, 'downloads')
process.env.LOG_LEVEL = 'fatal'
process.env.BTN_API_KEY = ''
process.env.TMDB_API_KEY = ''
process.env.OMDB_API_KEY = ''
process.env.TVMAZE_URL = ''
process.env.WIKI_URL = ''
process.env.YOUTUBE_SEARCH_URL = ''
process.env.YOUTUBE_OEMBED_URL = ''
process.env.QB_URL = 'http://127.0.0.1:9' // nothing there: every engine call is stubbed below

const { app } = await import('../src/server.ts')
const { db, now } = await import('../src/db.ts')
const { qb } = await import('../src/qb.ts')
const { catalogChanged } = await import('../src/seasons.ts')
const { createUser } = await import('../src/auth.ts')

const SHOW = 93001
const hash = (ep: number) => `${SHOW}${ep}`.padStart(40, 'c')
/** What the engine says of each episode's torrent: its progress (absent: not in the engine). */
const engine = new Map<string, number>()
let asked: string[][] = []
Object.assign(qb as any, {
  infoMany: async (hs: string[]) => { asked.push(hs); return hs.filter((h) => engine.has(h)).map((h) => ({ hash: h, progress: engine.get(h), state: 'downloading' })) },
})

const login = async (name: string, password: string) => {
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { name, password } })
  assert.equal(r.statusCode, 200, r.body)
  return String(r.headers['set-cookie']).split(';')[0]
}
let admin = ''
const get = (url: string, cookie = admin) => app.inject({ method: 'GET', url, headers: { cookie } })

test('set up: an admin and a show of three episodes', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/signup', payload: { name: 'admin', password: 'password123' } })
  assert.equal(r.statusCode, 200)
  admin = String(r.headers['set-cookie']).split(';')[0]
  for (const ep of [1, 2, 3]) {
    db.prepare(`INSERT INTO releases (torrent_id, series_id, series, series_poster, group_name, release_name, season, episode, label, is_pack,
        resolution, codec, size, seeders, time, info_hash, genres, tvdb_id, fetched_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(SHOW * 10 + ep, SHOW, 'Progress Show', null, 'Progress.Show.S01.1080p', `Progress.Show.S01E0${ep}`, 1, ep, `S01E0${ep}`, 0,
      '1080p', 'x264', 1_000_000_000, 10, now(), hash(ep), JSON.stringify(['Drama']), 4343, now())
  }
  db.prepare('INSERT OR REPLACE INTO series_sync (series_id, synced_at) VALUES (?,?)').run(SHOW, now())
  db.prepare(`INSERT OR REPLACE INTO series_net (series_id, tmdb_id, streamer, network, first_air, popularity, notable, fetched_at, lang, season_counts, ver)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(SHOW, 556, 'HBO', 'HBO', '2024-01-01', 50, 1, now(), 'en', JSON.stringify({ 1: 3 }), 4)
  db.prepare('INSERT OR REPLACE INTO series_meta (series_id, rating, source, fetched_at, imdb_score) VALUES (?,?,?,?,?)').run(SHOW, 'TV-MA', 'test', now(), 8.0)
  catalogChanged()
})

test('the progress answer lists only what is arriving, with how far each file has got, and counts the rest', async () => {
  engine.set(hash(1), 1).set(hash(2), 0.42) // E01 here in full, E02 on its way, E03 not asked for
  asked = []
  const r = await get(`/api/series/${SHOW}/progress`)
  assert.equal(r.statusCode, 200, r.body)
  const body = r.json()
  assert.equal(body.episodes, 3)
  assert.equal(body.done, 1)
  assert.deepEqual(body.files, [{ season: 1, label: 'S01E02', torrentId: SHOW * 10 + 2, fileIndex: null, progress: 0.42, state: 'downloading' }])
  assert.equal(asked.length, 1, 'one engine call for the whole show')
  assert.deepEqual(new Set(asked[0]), new Set([1, 2, 3].map(hash)), 'and only for this show\'s own torrents')
  // The same numbers the whole show gives, so the page's rings agree with what a full read would draw.
  const full = (await get(`/api/series/${SHOW}`)).json()
  const e2 = full.episodes.find((e: any) => e.label === 'S01E02')
  assert.equal(e2.fileProgress, 0.42)
  assert.equal(full.episodes.filter((e: any) => e.onServer).length, body.done)
})

test('a file that finishes moves from the list to the count', async () => {
  engine.set(hash(2), 1)
  const body = (await get(`/api/series/${SHOW}/progress`)).json()
  assert.equal(body.done, 2)
  assert.deepEqual(body.files, [])
})

test('the answer is small: a fraction of the whole show', async () => {
  engine.set(hash(2), 0.5)
  const small = (await get(`/api/series/${SHOW}/progress`)).body.length
  const full = (await get(`/api/series/${SHOW}`)).body.length
  assert.ok(small * 4 < full, `progress ${small} bytes vs the show ${full}`)
})

test('it is rating-checked like the show itself', async () => {
  createUser('kid', 'password123', false, ['TV-Y', 'TV-G'])
  const kid = await login('kid', 'password123')
  assert.equal((await get(`/api/series/${SHOW}`, kid)).statusCode, 404, 'a TV-MA show is hidden from a TV-Y/TV-G profile')
  assert.equal((await get(`/api/series/${SHOW}/progress`, kid)).statusCode, 404, 'and so is its progress')
  assert.equal((await get(`/api/series/${SHOW}/progress`, '')).statusCode, 401, 'and nothing without signing in')
})
