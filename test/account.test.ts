// Signing in, changing your own account, the internal key, and search: measured against the endpoints themselves.
// - A sign-in is limited (per name and per address) and a kids profile with a PIN needs it (B16, B67).
// - A change to your own account that is refused writes nothing, the password included (B68).
// - The internal ffmpeg key is only taken from this machine, and never written to the request log (B70).
// - Search answers from the cached, rating-filtered rows, and still never shows a child what its ratings keep from it (I1).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'flix-account-'))
process.env.DB_PATH = ':memory:'
process.env.DATA_DIR = dir
process.env.DOWNLOAD_DIR = join(dir, 'downloads')
process.env.LOG_LEVEL = 'silent'
process.env.BTN_API_KEY = ''
process.env.TMDB_API_KEY = ''
process.env.OMDB_API_KEY = ''
process.env.TVMAZE_URL = ''
process.env.WIKI_URL = ''
process.env.YOUTUBE_SEARCH_URL = ''
process.env.YOUTUBE_OEMBED_URL = ''

const { app, logReq } = await import('../src/server.ts')
const { db, now } = await import('../src/db.ts')
const { config } = await import('../src/config.ts')
const { createUser, newSession, setPin, resetLoginLimits } = await import('../src/auth.ts')
after(async () => { await app.close() })

const admin = createUser('Parent', 'a password', true)
const kid = createUser('Kiddo', '', false, ['TV-Y', 'TV-G'])
const cookieOf = (id: number) => `flix_session=${newSession(id)}`

const send = (method: 'GET' | 'POST' | 'PATCH', url: string, o: { cookie?: string; payload?: any; from?: string } = {}) =>
  app.inject({ method, url, payload: o.payload, headers: o.cookie ? { cookie: o.cookie } : {}, ...(o.from ? { remoteAddress: o.from } : {}) })

test('sign-in: a wrong password is refused, and after ten the name waits even for the right one', async () => {
  resetLoginLimits()
  assert.equal((await send('POST', '/api/login', { payload: { name: 'Parent', password: 'nope' } })).statusCode, 401)
  for (let i = 0; i < 9; i++) await send('POST', '/api/login', { payload: { name: 'Parent', password: 'nope' + i } })
  const r = await send('POST', '/api/login', { payload: { name: 'Parent', password: 'a password' } })
  assert.equal(r.statusCode, 429)
  assert.match(r.json().error, /Too many/)
  resetLoginLimits()
  const ok = await send('POST', '/api/login', { payload: { name: 'Parent', password: 'a password' } })
  assert.equal(ok.statusCode, 200)
  assert.equal(ok.json().user.name, 'Parent')
})

test('sign-in: a kids profile with a PIN says so, and takes the PIN in the password box', async () => {
  resetLoginLimits()
  setPin(kid.id, '1234')
  const asked = await send('POST', '/api/login', { payload: { name: 'Kiddo', password: '' } })
  assert.equal(asked.statusCode, 401)
  assert.equal(asked.json().pin, true)
  assert.match(asked.json().error, /PIN/)
  assert.ok(!asked.headers['set-cookie'], 'no session without the PIN')
  const ok = await send('POST', '/api/login', { payload: { name: 'Kiddo', password: '1234' } })
  assert.equal(ok.statusCode, 200)
  assert.equal(ok.json().user.id, kid.id)
  setPin(kid.id, null)
})

test('changing the password with a name that is taken changes nothing, and keeps this browser signed in', async () => {
  const me = createUser('Changer', 'old password', false)
  const cookie = cookieOf(me.id)
  const r = await send('PATCH', '/api/me', { cookie, payload: { currentPassword: 'old password', newPassword: 'new password 1', name: 'Parent' } })
  assert.equal(r.statusCode, 400)
  assert.match(r.json().error, /taken/)
  assert.equal((await send('GET', '/api/me', { cookie })).json().user?.id, me.id, 'still signed in')
  resetLoginLimits()
  assert.equal((await send('POST', '/api/login', { payload: { name: 'Changer', password: 'old password' } })).statusCode, 200, 'the old password still works')
  // A wrong current password, a bad picture or a bad preference also writes nothing.
  for (const payload of [{ currentPassword: 'wrong', newPassword: 'new password 1', avatar: 'fox' }, { avatar: 'dragon', name: 'Renamed' }, { prefs: { 'cueSize.tv': 'huge' }, name: 'Renamed' }]) {
    assert.equal((await send('PATCH', '/api/me', { cookie, payload })).statusCode, 400)
    const u = (await send('GET', '/api/me', { cookie })).json().user
    assert.equal(u.name, 'Changer'); assert.equal(u.avatar, null)
  }
  // All fine: everything is written, and this browser gets a new session.
  const done = await send('PATCH', '/api/me', { cookie, payload: { currentPassword: 'old password', newPassword: 'new password 1', name: 'Changed' } })
  assert.equal(done.statusCode, 200)
  assert.equal(done.json().user.name, 'Changed')
  assert.ok(String(done.headers['set-cookie']).startsWith('flix_session='))
})

test('the internal key only works from this machine, and the request log never shows it', async () => {
  const url = `/api/series?k=${config.internalKey}`
  assert.equal((await send('GET', url, { from: '10.0.0.5' })).statusCode, 401, 'from another machine it is no key at all')
  assert.equal((await send('GET', url, { from: '::ffff:192.168.1.4' })).statusCode, 401)
  assert.equal((await send('GET', url, { from: '127.0.0.1' })).statusCode, 200, 'our own ffmpeg reads from 127.0.0.1')
  assert.equal((await send('GET', url, { from: '::1' })).statusCode, 200)
  const logged = logReq({ method: 'GET', url: `/api/stream/1/0/raw?k=${config.internalKey}&x=1`, host: 'box', ip: '10.0.0.5', socket: { remotePort: 5 } })
  assert.ok(!logged.url.includes(config.internalKey))
  assert.equal(logged.method, 'GET'); assert.equal(logged.remoteAddress, '10.0.0.5')
  for (const u of ['/api/tv/1.2.abcdef/stream/1/0/hls/x.m3u8', '/x?token=secret1', '/x?password=secret1&a=1', '/x?a=1&pin=1234'])
    assert.ok(!/abcdef|secret1|1234/.test(logReq({ method: 'GET', url: u }).url), u)
})

/** One show Flix can list (see discovery.test.ts), with a rating. */
function addShow(id: number, name: string, rating: string) {
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, series_poster, group_name, release_name, season, episode, label, is_pack,
      resolution, codec, size, seeders, time, info_hash, genres, fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, id, name, '/poster.jpg', 'Show.S01.1080p', `${name}.S01E01`, 1, 1, 'S01E01', 0, '1080p', 'x264', 1_000_000_000, 5, now() - id, `hash-${id}`, JSON.stringify(['Drama']), now())
  db.prepare('INSERT OR REPLACE INTO series_sync (series_id, synced_at) VALUES (?,?)').run(id, now())
  db.prepare(`INSERT OR REPLACE INTO series_net (series_id, tmdb_id, streamer, network, first_air, popularity, notable, fetched_at, lang, season_counts, ver)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, id, 'HBO', 'HBO', '2024-01-01', 50, 1, now(), 'en', JSON.stringify({ 1: 1 }), 4)
  db.prepare('INSERT OR REPLACE INTO series_meta (series_id, rating, source, fetched_at, imdb_score) VALUES (?,?,?,?,?)').run(id, rating, 'test', now(), 7.5)
}

test('search answers from the cached rows: newest first with nothing typed, best match first with, and by rating', async () => {
  addShow(70001, 'Garden Friends', 'TV-Y')
  addShow(70002, 'Grim Harbour', 'TV-MA')
  addShow(70003, 'Garden Wars', 'TV-14')
  const seasons = await import('../src/seasons.ts')
  seasons.releasesChanged([70001, 70002, 70003]); seasons.catalogChanged()
  const adminCookie = cookieOf(admin.id), kidCookie = cookieOf(kid.id)
  const all = (await send('GET', '/api/series?local=1', { cookie: adminCookie })).json().series
  assert.deepEqual(all.map((s: any) => s.id), [70001, 70002, 70003], 'newest upload first')
  assert.deepEqual(Object.keys(all[0]).filter((k) => ['id', 'name', 'poster', 'banner', 'releases', 'latest', 'rating', 'score'].includes(k)).length, 8, 'the same fields as before')
  assert.equal(all[1].rating, 'TV-MA'); assert.equal(all[1].score, 7.5)
  const garden = (await send('GET', '/api/series?local=1&q=garden%20wars', { cookie: adminCookie })).json().series
  assert.equal(garden[0].id, 70003, 'the best match leads')
  assert.ok(!garden.some((s: any) => s.id === 70002))
  const kids = (await send('GET', '/api/series?local=1', { cookie: kidCookie })).json().series
  assert.deepEqual(kids.map((s: any) => s.id), [70001], 'a child sees only what its ratings allow')
  assert.deepEqual((await send('GET', '/api/series?local=1&q=grim', { cookie: kidCookie })).json().series, [])
})
