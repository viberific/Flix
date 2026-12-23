// The home screen's billboard used to ask for the whole show (/api/series/<id>: every episode, a pack read and the lookups)
// on each visit to Home, only for its summary and the episode its Play button starts; /api/home now carries both
// (hero.detail). And each /api/home queued every drawn show's details and trailers again (I10).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'flix-home-hero-'))
Object.assign(process.env, {
  DB_PATH: ':memory:', DATA_DIR: dir, DOWNLOAD_DIR: join(dir, 'downloads'), LOG_LEVEL: 'fatal', BTN_API_KEY: '', TMDB_API_KEY: '', OMDB_API_KEY: '',
  TVMAZE_URL: '', WIKI_URL: '', YOUTUBE_SEARCH_URL: '', YOUTUBE_OEMBED_URL: '',
})
const { app, homeDue } = await import('../src/server.ts')
const { db, now } = await import('../src/db.ts')

const ID = 91001
function addEpisode(ep: number) {
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, series_poster, group_name, release_name, season, episode, label, is_pack,
      resolution, codec, size, seeders, time, info_hash, genres, fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ID * 10 + ep, ID, 'Harbour Lights', '/poster.jpg', `Harbour.Lights.S01E0${ep}.1080p`, `Harbour.Lights.S01E0${ep}`,
    1, ep, `S01E0${ep}`, 0, '1080p', 'x264', 1_000_000_000, 5, now(), `hash-${ID}-${ep}`, JSON.stringify(['Drama', 'Crime']), now())
}

let cookie = ''
test('setup', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/signup', payload: { name: 'admin', password: 'password123' } })
  assert.equal(r.statusCode, 200)
  cookie = String(r.headers['set-cookie']).split(';')[0]
  addEpisode(1); addEpisode(2)
  db.prepare('INSERT OR REPLACE INTO series_sync (series_id, synced_at) VALUES (?,?)').run(ID, now())
  db.prepare(`INSERT OR REPLACE INTO series_net (series_id, tmdb_id, streamer, network, first_air, popularity, notable, fetched_at, lang, season_counts, ver)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(ID, ID, 'HBO', 'HBO', '2024-01-01', 50, 1, now(), 'en', JSON.stringify({ 1: 2 }), 4)
  db.prepare(`INSERT OR REPLACE INTO series_meta (series_id, rating, source, imdb_score, fetched_at) VALUES (?, 'TV-14', 'test', 8.1, ?)`).run(ID, now())
  db.prepare(`INSERT OR REPLACE INTO series_details (series_id, overview, cast_json, trailer, year, fetched_at, trailers, clips, v) VALUES (?, 'Lights on a harbour.', '[]', NULL, 2024, ?, '[]', '[]', 7)`).run(ID, now())
})

const home = async () => {
  const r = await app.inject({ method: 'GET', url: '/api/home', headers: { cookie } })
  assert.equal(r.statusCode, 200, r.body)
  return r.json() as any
}

test('the billboard carries its summary and the episode its Play button starts', async () => {
  const body = await home()
  assert.equal(body.hero?.id, ID)
  const d = body.hero.detail
  assert.equal(d.overview, 'Lights on a harbour.')
  assert.equal(d.year, 2024)
  assert.equal(d.rating, 'TV-14')
  assert.equal(d.score, 8.1)
  assert.deepEqual(d.genres, ['Drama', 'Crime'])
  assert.equal(d.label, 'Play S1:E1')
  assert.equal(d.playHref, `#/play/${ID}/1/S01E01`)
  assert.deepEqual(d.episode, { season: 1, episode: 1, label: 'S01E01' })
  assert.equal(d.current, null)
  assert.ok(!d.filling)
})

test('an episode watched long ago (out of Continue Watching): the billboard goes on at the next, as the show page would', async () => {
  const user = (db.prepare("SELECT id FROM users WHERE name = 'admin'").get() as any).id
  const then = now() - 90 * 86400
  db.prepare('INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, position, duration, watched_at) VALUES (?,?,0,?,?,?,?,?)')
    .run(user, ID * 10 + 1, then, then, 2500, 2600, then)
  // ...and the next one asked for but not begun, so the show is not one they are done with.
  db.prepare('INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, position, duration) VALUES (?,?,0,?,?,0,0)').run(user, ID * 10 + 2, then, then)
  const d = (await home()).hero.detail
  assert.equal(d.label, 'Resume S1:E2')
  assert.equal(d.playHref, `#/play/${ID}/1/S01E02`)
  assert.deepEqual(d.current, { season: 1, label: 'S01E02' })
})

test('a show whose details are not looked up yet says so, and has no summary', async () => {
  db.prepare('DELETE FROM series_details WHERE series_id = ?').run(ID)
  const d = (await home()).hero.detail
  assert.equal(d.overview, null)
  assert.equal(d.filling, true)
})

test('each drawn show is looked up ahead at most once an hour', () => {
  const seen = new Map<number, number>()
  const t = Date.now()
  assert.equal(homeDue(seen, 5, t), true)
  assert.equal(homeDue(seen, 5, t + 60_000), false, 'a redraw a minute later queues nothing')
  assert.equal(homeDue(seen, 6, t + 60_000), true, 'another show still is')
  assert.equal(homeDue(seen, 5, t + 3601_000), true, 'and an hour on, the first is due again')
})
