// "Whoa there, tiger!": when there is no room, Flix suggests what can go and lets a grown-up remove it. What it suggests has
// to be safe to take -- whole, done seeding, nobody partway through -- with what everyone has watched first and what can be
// fetched again after it; and removing works the list out again on the server, so a page can never name anything else.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'

const tmp = mkdtempSync(join(tmpdir(), 'flix-space-'))
process.env.DB_PATH = join(tmp, 'flix.db')
process.env.DATA_DIR = join(tmp, 'data')
process.env.DOWNLOAD_DIR = join(tmp, 'downloads')
process.env.LOG_LEVEL = 'silent'
process.env.AUTO_PAUSE_FREE_PCT = '100' // nothing is fetched ahead of time: the next episode is always held back for space

const state: Record<string, any> = {}
const deleted: string[] = []
const asked: string[] = []
const fake = createServer((req, res) => {
  const u = new URL(req.url ?? '/', 'http://x')
  asked.push(req.url ?? '')
  if (u.pathname === '/api/v2/auth/login') { res.writeHead(200, { 'set-cookie': 'SID=1' }); return res.end('Ok.') }
  if (u.pathname === '/api/v2/torrents/info') {
    const hash = u.searchParams.get('hashes') // one hash, or several joined with | (as qBittorrent takes them)
    const list = hash ? hash.split('|').filter((h) => state[h]).map((h) => state[h]) : Object.values(state)
    res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(list))
  }
  if (u.pathname === '/api/v2/torrents/delete') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => { for (const h of new URLSearchParams(body).getAll('hashes')) { deleted.push(h); delete state[h] } res.writeHead(200); res.end('') })
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}')
})
await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r))
process.env.QB_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`

const { app } = await import('../src/server.ts')
const { db, now } = await import('../src/db.ts')
const { createUser, newSession } = await import('../src/auth.ts')
after(async () => { await app.close(); fake.close() })

const admin = createUser('Parent', 'a password', true)
const kid = createUser('Kid', '', false, ['TV-Y', 'TV-G'])
const cookie = `flix_session=${newSession(admin.id)}`
const kidCookie = `flix_session=${newSession(kid.id)}`
const GB = 1e9

const rel = db.prepare(`INSERT INTO releases (torrent_id, series_id, series, series_poster, group_name, label, season, episode, episode_end, is_pack, resolution, codec, seeders, info_hash, fetched_at)
  VALUES (?,?,?,NULL,'G',?,1,?,NULL,0,'1080p','H.264',5,?,0)`)
const down = db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'active',?)`)
const seen = db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?,?,0,?,?,?)`)
const partway = db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?,?,0,?,?,NULL)`)

function add(id: number, seriesId: number, series: string, ep: number, o: { gb: number; hours: number; ratio: number; left?: number }) {
  const hash = 'h' + id, size = o.gb * GB
  rel.run(id, seriesId, series, `S01E0${ep}`, ep, hash)
  down.run(id, hash, now())
  state[hash] = { hash, name: hash, state: o.left ? 'downloading' : 'stalledUP', progress: o.left ? 1 - o.left / size : 1, size, total_size: size, amount_left: o.left ?? 0,
    uploaded: o.ratio * size, downloaded: o.left ? size - o.left : size, ratio: o.ratio, seeding_time: o.hours * 3600, dlspeed: 0, upspeed: 0, eta: 0, num_seeds: 2, num_leechs: 0,
    save_path: join(tmp, 'downloads'), added_on: 0, tags: 'flix' }
}
// Show 1: two episodes, both seeded and watched by everyone who may see it (the kid may not: Unrated is grown-up).
add(101, 1, 'Watched Show', 1, { gb: 3, hours: 200, ratio: 1.2 }); add(102, 1, 'Watched Show', 2, { gb: 3, hours: 200, ratio: 1.2 })
for (const id of [101, 102]) seen.run(admin.id, id, now(), now(), now())
// Show 2: seeded, never watched -- can be fetched again, so it comes after.
add(201, 2, 'Big Unwatched', 1, { gb: 20, hours: 200, ratio: 1.5 })
// Show 3: still owed to BTN. Show 4: still downloading. Show 5: someone is partway through. None of these may be offered.
add(301, 3, 'Still Seeding', 1, { gb: 50, hours: 2, ratio: 0.1 })
add(401, 4, 'Downloading', 1, { gb: 50, hours: 0, ratio: 0, left: 10 * GB })
add(501, 5, 'Being Watched', 1, { gb: 50, hours: 200, ratio: 2 }); partway.run(admin.id, 501, now(), now())

const get = async (url: string, c = cookie) => app.inject({ method: 'GET', url, headers: { cookie: c } })
const post = async (url: string, payload: any, c = cookie) => app.inject({ method: 'POST', url, payload, headers: { cookie: c } })

test('the picks are only what is safe to take, watched-by-everyone first, then what can be fetched again', async () => {
  const r = (await get('/api/space/advice?need=5000000000')).json()
  assert.equal(r.need, 5e9)
  assert.equal(r.canFree, true)
  assert.deepEqual(r.shows.map((x: any) => [x.name, x.tier]), [['Watched Show', 'watched'], ['Big Unwatched', 'seeded']])
  assert.equal(r.shows[0].episodes, 2)
  assert.equal(r.shows[0].bytes, 6 * GB)
  assert.ok(!('ids' in r.shows[0]), 'which torrents is the server’s business, not the page’s')
})

test('a child sees the picks but cannot remove them', async () => {
  assert.equal((await get('/api/space/advice', kidCookie)).json().canFree, false)
  const r = await post('/api/space/free', { seriesId: 1, tier: 'watched' }, kidCookie)
  assert.equal(r.statusCode, 403)
  assert.equal(deleted.length, 0)
})

test('a child is only shown picks from shows its ratings allow, and not who is still to watch them (B2)', async () => {
  // A cartoon the kid may see, seeded and unwatched: a 'seeded' pick that names who has not watched it.
  add(601, 6, 'Cartoon', 1, { gb: 1, hours: 200, ratio: 2 })
  db.prepare("INSERT OR REPLACE INTO series_meta (series_id, rating, source, fetched_at) VALUES (6, 'TV-Y', 'test', 0)").run()
  try {
    const grown = (await get('/api/space/advice')).json().shows
    const cartoon = grown.find((x: any) => x.name === 'Cartoon')
    assert.ok(cartoon, 'a grown-up sees it')
    const kids = (await get('/api/space/advice', kidCookie)).json().shows
    assert.deepEqual(kids.map((x: any) => x.name), ['Cartoon'], 'the Unrated shows are not named to the kid')
    assert.deepEqual(kids[0].waiting, [], 'nor who is still to watch')
    if (cartoon.waiting.length === 0) assert.fail('the grown-up is told who is still to watch it')
  } finally {
    db.prepare('DELETE FROM downloads WHERE torrent_id = 601').run(); delete state.h601
  }
})

test('removing is only ever of a pick: anything else is refused and nothing goes', async () => {
  for (const [seriesId, tier] of [[3, 'seeded'], [4, 'seeded'], [5, 'watched'], [2, 'watched']] as const) {
    const r = await post('/api/space/free', { seriesId, tier })
    assert.equal(r.statusCode, 409, `${seriesId}/${tier} is refused`)
  }
  assert.equal(deleted.length, 0)
})

test('removing a pick takes its episodes, and it is no longer suggested', async () => {
  const r = await post('/api/space/free', { seriesId: 1, tier: 'watched' })
  assert.equal(r.statusCode, 200, r.body)
  assert.equal(r.json().removed, 2)
  assert.deepEqual(deleted.sort(), ['h101', 'h102'])
  const after = (await get('/api/space/advice')).json()
  assert.deepEqual(after.shows.map((x: any) => x.name), ['Big Unwatched'])
})

test('a refused download says it is about space, and how much it wanted', async () => {
  const { assertSpace } = await import('../src/health.ts')
  try { assertSpace(1e18); assert.fail('a download that cannot fit is refused') } catch (e: any) { assert.equal(e.statusCode, 507); assert.equal(e.space, true); assert.equal(e.need, 1e18) }
})

test('the next episode held back for space is said back to the player, so it can stop and ask', async () => {
  const sid = 9, T = now()
  db.prepare('INSERT OR REPLACE INTO series_sync (series_id, synced_at) VALUES (?,?)').run(sid, T)
  db.prepare('INSERT OR REPLACE INTO series_net (series_id, fetched_at, lang) VALUES (?,?,?)').run(sid, T, 'en')
  const ep = db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, season, episode, episode_end, is_pack, info_hash, time, seeders, fetched_at, resolution, codec, label, size)
    VALUES (?,?,'Next Show','G',1,?,?,0,?,?,5,?,'1080p','H.264',?,?)`)
  ep.run(901, sid, 1, 1, 'h901', T - 86400, T, 'S01E01', 2 * GB)
  ep.run(902, sid, 2, 2, 'h902', T - 86400, T, 'S01E02', 3 * GB)
  ;(await import('../src/seasons.ts')).catalogChanged()
  down.run(901, 'h901', T)
  const ask = { seriesId: sid, season: 1, label: 'S01E01', torrentId: 901, fileIndex: 0 }
  const r = (await post('/api/prefetch', ask)).json()
  assert.deepEqual(r.noRoom, { need: 3 * GB, label: 'S01E02' })
  // Once it is here (or on its way) there is nothing to ask about.
  down.run(902, 'h902', T)
  assert.equal((await post('/api/prefetch', ask)).json().noRoom, undefined)
})

test('a torrent id from another show is not used to switch on that pack’s next file (B69)', async () => {
  // Show 9 (Unrated) is the one asked about; torrent 950 is a pack of show 5's with a file after file 0.
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, season, episode, is_pack, info_hash, fetched_at) VALUES (950, 5, 'Being Watched', 'G', 1, NULL, 1, 'hpack950', 0)`).run()
  db.prepare('INSERT INTO pack_files (torrent_id, idx, path, size, season, episode) VALUES (950, 0, ?, 1, 1, 1), (950, 1, ?, 1, 1, 2)').run('a/E01.mkv', 'a/E02.mkv')
  asked.length = 0
  await post('/api/space/next', { seriesId: 9, season: 1, label: 'S01E01', torrentId: 950, fileIndex: 0 })
  await post('/api/prefetch', { seriesId: 9, season: 1, label: 'S01E01', torrentId: 950, fileIndex: 0 })
  await new Promise((r) => setTimeout(r, 50))
  assert.ok(!asked.some((u) => u.includes('hpack950')), 'the engine is never asked about the other show’s pack')
})
