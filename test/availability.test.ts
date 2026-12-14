// A show with nothing left to watch must not be offered. Brian: "Some shows that aren't available yet show up, and they
// shouldn't." A show counts as available when `isAlive` in pick.ts says so of at least one of its releases: somebody is
// seeding it, or Flix already holds the file. A show where every copy is one BTN no longer serves (dead_at), or one
// nobody is seeding (seeders 0), opens onto a page where every episode says it cannot be played -- so it comes off the
// home rows and off Discover.
//
// A show already downloaded or seeding is alive whatever the tracker says, so it stays. A dead one in My List, or one the
// person was part-way through, does not: it comes back by itself once it can be played again. Measured against the endpoints themselves, so a surface that
// forgets to apply the rule fails here.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'flix-available-'))
process.env.DB_PATH = ':memory:'
process.env.DATA_DIR = dir
process.env.DOWNLOAD_DIR = join(dir, 'downloads')
process.env.LOG_LEVEL = 'fatal'
process.env.BTN_API_KEY = ''
process.env.TMDB_API_KEY = '' // nothing is looked up: the fixtures are what the test is about
process.env.OMDB_API_KEY = ''
process.env.TVMAZE_URL = ''
process.env.WIKI_URL = ''
process.env.YOUTUBE_SEARCH_URL = ''
process.env.YOUTUBE_OEMBED_URL = ''

const { app } = await import('../src/server.ts')
const { db, now } = await import('../src/db.ts')
const { isAlive } = await import('../src/pick.ts')
const { candidatesFor } = await import('../src/candidates.ts')

// The shows this test is about, and eight ordinary ones so the home screen has rows to fill.
const DEAD = 91001 // every copy dead: BTN no longer serves it
const UNSOWN = 91002 // every copy visible, nobody seeding it
const LIVE = 91003 // a copy with seeders: available
const LOCAL = 91004 // dead, but the file is on the box: available, and it plays
const OURS = 91005 // dead, but in My List: theirs, so it stays there
const WATCHING = 91006 // dead, but half watched: theirs, so Continue watching keeps it
const FILLER = [91101, 91102, 91103, 91104, 91105, 91106, 91107, 91108]
const NAMES: Record<number, string> = {
  [DEAD]: 'Gone Show', [UNSOWN]: 'Unseeded Show', [LIVE]: 'Seeded Show', [LOCAL]: 'Downloaded Show',
  [OURS]: 'My List Show', [WATCHING]: 'Half Watched Show',
}
const ALL = [DEAD, UNSOWN, LIVE, LOCAL, OURS, WATCHING, ...FILLER]

/** One release, the way the catalog stores an episode: 1080p H.264, English, one episode in season 1. */
function release(id: number, seriesId: number, o: { seeders?: number; dead?: boolean }) {
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, series_poster, group_name, release_name, season, episode, label, is_pack,
      resolution, codec, size, seeders, time, info_hash, genres, dead_at, fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, seriesId, NAMES[seriesId] ?? `Show ${seriesId}`, '/poster.jpg', `Show.S01.1080p`, `${NAMES[seriesId] ?? seriesId}.S01E01`, 1, 1, 'S01E01', 0,
    '1080p', 'x264', 1_000_000_000, o.seeders ?? 0, now(), `hash-${id}`, JSON.stringify(['Drama']), o.dead ? now() : null, now())
}

function show(id: number, o: { seeders?: number; dead?: boolean; onBox?: boolean } = {}) {
  release(id, id, { seeders: o.seeders ?? 0, dead: o.dead ?? false })
  db.prepare('INSERT OR REPLACE INTO series_sync (series_id, synced_at) VALUES (?,?)').run(id, now())
  db.prepare(`INSERT OR REPLACE INTO series_net (series_id, tmdb_id, streamer, network, first_air, popularity, notable, fetched_at, lang, season_counts, ver)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, id, 'HBO', 'HBO', '2024-01-01', 50, 1, now(), 'en', JSON.stringify({ 1: 1 }), 4)
  if (o.onBox) db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'active',?)`).run(id, `hash-${id}`, now())
  return id
}

let cookie = ''
const get = async (url: string) => {
  const r = await app.inject({ method: 'GET', url, headers: { cookie } })
  assert.equal(r.statusCode, 200, `${url} answered ${r.statusCode}: ${r.body}`)
  return r.json() as any
}
const ids = (list: any[]) => new Set<number>((list ?? []).map((r) => r.id))
/** Everything the home screen draws from its own picks: the billboard and every row under it. */
const homeRows = (body: any) => new Set<number>([...(body.hero ? [body.hero.id] : []), ...(body.sections ?? []).flatMap((s: any) => s.series.map((x: any) => x.id))])

test('signing in creates the admin account this test speaks as, and the library is set up', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/signup', payload: { name: 'admin', password: 'password123' } })
  assert.equal(r.statusCode, 200)
  cookie = String(r.headers['set-cookie']).split(';')[0]
  show(DEAD, { dead: true })
  show(UNSOWN, { seeders: 0 })
  show(LIVE, { seeders: 12 })
  show(LOCAL, { dead: true, onBox: true })
  show(OURS, { dead: true })
  show(WATCHING, { dead: true })
  FILLER.forEach((id) => show(id, { seeders: 5 }))
  // The person's own two: one on My List, one they are part-way through.
  db.prepare('INSERT INTO my_list (user_id, series_id, added_at) VALUES (1,?,?)').run(OURS, now())
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, file_name, created_at, updated_at, position, duration)
    VALUES (1,?,0,'Half.Watched.Show.S01E01.mkv',?,?,400,1400)`).run(WATCHING, now(), now())
  // A show becomes listable only once Flix knows its seasons, which is what a catalog change marks.
  const { catalogChanged } = await import('../src/seasons.ts')
  catalogChanged()
})

test('the rule itself: what counts as alive is exactly what the app calls available', () => {
  // isAlive is the one definition everything here follows: seeded, or already on the box.
  assert.equal(isAlive({ torrent_id: 1, resolution: '1080p', codec: 'x264', seeders: 12, size: 1, on_server: false }), true)
  assert.equal(isAlive({ torrent_id: 2, resolution: '1080p', codec: 'x264', seeders: 0, size: 1, on_server: false }), false)
  assert.equal(isAlive({ torrent_id: 3, resolution: '1080p', codec: 'x264', seeders: 0, size: 1, on_server: true }), true)
  assert.equal(isAlive({ torrent_id: 4, resolution: '1080p', codec: 'x264', seeders: 40, size: 1, on_server: false, dead: 1 }), false)
  // And the fixture says what this test thinks it says: the dead show has no living release, the live one has.
  assert.equal(candidatesFor(DEAD).filter(isAlive).length, 0, 'Gone Show has nothing alive')
  assert.equal(candidatesFor(UNSOWN).filter(isAlive).length, 0, 'Unseeded Show has nothing alive')
  assert.equal(candidatesFor(LIVE).filter(isAlive).length, 1)
  assert.equal(candidatesFor(LOCAL).filter(isAlive).length, 1, 'a copy on the box is alive whatever the tracker says')
})

test('the home screen offers a show with something to play and never one with nothing', async () => {
  const body = await get('/api/home')
  const seen = homeRows(body)
  assert.ok(seen.has(LIVE), 'a show with a seeded release is a recommendation')
  assert.ok(seen.has(LOCAL), 'and so is one whose download is on the box')
  assert.ok(!seen.has(DEAD), 'the show whose every copy is dead is not on the home screen')
  assert.ok(!seen.has(UNSOWN), 'nor the one whose every copy has nobody seeding it')
  assert.ok(seen.size >= 8, `the rows still fill up (${seen.size} shows drawn)`)
})

test('Discover lists what can be watched, and nothing else', async () => {
  const body = await get('/api/discover')
  const listed = ids(body.series)
  assert.ok(listed.has(LIVE), 'the seeded show is in Discover')
  assert.ok(listed.has(LOCAL), 'the downloaded show is in Discover')
  assert.ok(!listed.has(DEAD), 'the dead show is not in Discover')
  assert.ok(!listed.has(UNSOWN), 'the unseeded show is not in Discover')
})

// Brian, after the dead pages were kept for the person's own lists: "I don't want dead shows showing up." A show with
// nothing anyone can fetch and nothing on the box is gone everywhere, My List and Continue watching included: all it
// could offer was a page of locked episodes. It comes back by itself once a copy is seeded again or its file arrives.
test('a dead show is gone from My List too', async () => {
  const body = await get('/api/home')
  assert.ok(!ids(body.myList).has(OURS), 'not in My List')
  assert.ok(!homeRows(body).has(OURS), 'and not offered as a pick')
})

test('a dead show the person was part-way through is gone from Continue watching', async () => {
  const body = await get('/api/continue')
  const watching = new Set<number>(body.items.map((c: any) => c.seriesId))
  assert.ok(!watching.has(WATCHING))
})

test('a dead show\'s page says it is not available, rather than opening on locked episodes', async () => {
  const page = await app.inject({ method: 'GET', url: `/api/series/${DEAD}`, headers: { cookie } })
  assert.equal(page.statusCode, 404)
  assert.match(page.json().error, /not available yet/i)
})

test('a download starting puts the show back on the listings', async () => {
  // The one thing that makes a dead show available again: its file arrives. streaming.ts says the catalog changed when a
  // download starts, which is what the listing caches key on.
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'active',?)`).run(DEAD, `hash-${DEAD}`, now())
  const { catalogChanged } = await import('../src/seasons.ts')
  catalogChanged()
  const body = await get('/api/home')
  assert.ok(homeRows(body).has(DEAD) || ids(body.ready).has(DEAD), 'the show is back once its file is on the box')
})

test('a show the person has finished is not "ready to watch", even while a copy is still seeding', async () => {
  // Remove watched takes only what has met BTN's seeding goal; an episode still seeding keeps its download row, and that row
  // used to keep the finished show in the Queue.
  const FIN = 91201
  NAMES[FIN] = 'Finished Show'
  show(FIN, { seeders: 3, onBox: true })
  db.prepare('INSERT OR REPLACE INTO my_list (user_id, series_id, added_at) VALUES (1,?,?)').run(FIN, now())
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, file_name, created_at, updated_at, position, duration, watched_at)
    VALUES (1,?,0,'Finished.Show.S01E01.mkv',?,?,1400,1400,?)`).run(FIN, now(), now(), now())
  const { catalogChanged } = await import('../src/seasons.ts')
  catalogChanged()
  const body = await get('/api/home')
  assert.ok(!ids(body.ready).has(FIN), 'a finished show is not offered as ready to watch')
  assert.ok(!(body.sections ?? []).some((x: any) => x.series.some((t: any) => t.id === FIN)), 'nor as a pick')
})

test('Discover offers only shows whose page opens: one that is not listable is left out, and its page says so', async () => {
  // A show BTN has only a few uploads of: it has releases and a network row, but its catalog has never been read in full
  // (no series_sync), so it is not listable. It used to appear in Discover and then open onto "This show isn't ready yet".
  const NOSYNC = 91301
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, series_poster, group_name, release_name, season, episode, label, is_pack,
      resolution, codec, size, seeders, time, info_hash, genres, dead_at, fetched_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(NOSYNC, NOSYNC, 'Half Read Show', '/poster.jpg', 'Show.S01.1080p', 'Half.Read.Show.S01E02', 1, 2, 'S01E02', 0, '1080p', 'x264', 1e9, 9, now(), `hash-${NOSYNC}`, JSON.stringify(['Drama']), null, now())
  db.prepare(`INSERT OR REPLACE INTO series_net (series_id, tmdb_id, streamer, network, first_air, popularity, notable, fetched_at, lang, season_counts, ver) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(NOSYNC, NOSYNC, 'HBO', 'HBO', '2024-01-01', 50, 1, now(), 'en', JSON.stringify({ 1: 8 }), 4)
  const { catalogChanged } = await import('../src/seasons.ts')
  catalogChanged()
  const d = await get('/api/discover')
  assert.ok(!d.series.some((s: any) => s.id === NOSYNC), 'a show that is not listable is not in Discover')
  assert.ok(d.series.some((s: any) => s.id === LIVE), 'while a listable one still is')
  const page = await app.inject({ method: 'GET', url: `/api/series/${NOSYNC}`, headers: { cookie } })
  assert.equal(page.statusCode, 404, 'and its page would not have opened')
})

test('the download plan says what a request would fetch and what it needs, before anything starts', async () => {
  const plan = await get(`/api/series/${LIVE}/download-plan`)
  assert.equal(plan.episodes, 1, 'one episode to fetch')
  assert.equal(plan.bytes, 1_000_000_000, 'and its release is what it needs')
  assert.deepEqual(plan.seasons.map((s: any) => [s.season, s.episodes, s.bytes]), [[1, 1, 1_000_000_000]])
  assert.ok(plan.space === null || (typeof plan.space.room === 'number' && plan.space.room >= 0), 'the room is a number, or unknown')
  // an episode that is already on the box needs no new space
  const here = await get(`/api/series/${LOCAL}/download-plan`)
  assert.equal(here.bytes, 0, 'what is already downloaded costs nothing')
})

after(async () => { await app.close() })
