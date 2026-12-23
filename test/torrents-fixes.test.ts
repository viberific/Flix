// Torrents, retention and storage: what Flix may delete or move, what it fetches ahead of time, and the space it counts.
// qBittorrent is a stub object here (its methods replaced per test), and BTN's .torrent links point at a local server.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'

const tmp = mkdtempSync(join(tmpdir(), 'flix-torrents-'))
process.env.DB_PATH = ':memory:'
process.env.DATA_DIR = join(tmp, 'data')
process.env.DOWNLOAD_DIR = join(tmp, 'downloads')
mkdirSync(join(tmp, 'downloads'), { recursive: true })

// A BTN that hands out a (tiny, valid-looking) .torrent for any link.
const btn = createServer((_q, r) => { r.writeHead(200); r.end('d4:infod4:name4:teste') })
await new Promise<void>((r) => btn.listen(0, '127.0.0.1', r))
const link = (id: number) => `http://127.0.0.1:${(btn.address() as AddressInfo).port}/${id}`
after(() => { btn.close(); rmSync(tmp, { recursive: true, force: true }) })

const { db, now } = await import('../src/db.ts')
const { config } = await import('../src/config.ts')
const { qb } = await import('../src/qb.ts')
const real = { ...qb }
const { startPlayback } = await import('../src/streaming.ts')
const { whyKept, removeDownload, relocateDownloads, updateLeaving, sweep, holdsNothing } = await import('../src/retention.ts')
const { markFileDone, forgetTorrentDone, forgetEngineFiles } = await import('../src/wanted.ts')
const { assertSpace, noteStillToFetch, reserveSpace, stillToFetch, freeFloor, diskInfo } = await import('../src/health.ts')
const { autoFetch } = await import('../src/autodl.ts')
const { forceNextFile } = await import('../src/ahead.ts')
const { syncFolder, addingNow, tidyAfterRemoval, retryTidy } = await import('../src/folder.ts')
const { createUser } = await import('../src/auth.ts')

const me = createUser('owner', 'password123', true).id

let seq = 70000
/** A release row; `pack` gives it a file list of `eps` episodes. */
function release(o: { pack?: boolean; eps?: number; season?: number; episode?: number } = {}) {
  const id = ++seq, hash = String(id).padStart(40, 'c')
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, season, episode, is_pack, label, info_hash, torrent_link, size, fetched_at, resolution, codec, container)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'1080p','H.264','MKV')`).run(id, id, 'Show', 'G', o.season ?? 1, o.pack ? null : o.episode ?? 1, o.pack ? 1 : 0,
    o.pack ? 'Season 1' : `S01E0${o.episode ?? 1}`, hash, link(id), (o.eps ?? 1) * 1000, now())
  for (let i = 0; i < (o.pack ? o.eps ?? 3 : 0); i++)
    db.prepare('INSERT INTO pack_files (torrent_id, idx, path, size, season, episode, episode_end) VALUES (?,?,?,?,1,?,?)').run(id, i, `Show.S01/Show.S01E0${i + 1}.mkv`, 1000, i + 1, i + 1)
  return { id, hash }
}
const files = (n: number, o: { progress?: number; priority?: number } = {}) => Array.from({ length: n }, (_, i) =>
  ({ index: i, name: n > 1 ? `Show.S01/Show.S01E0${i + 1}.mkv` : 'Show.S01E01.mkv', size: 1000, progress: o.progress ?? 1, priority: o.priority ?? 1, piece_range: [0, 0] as [number, number] }))
const engineRow = (hash: string, o: Record<string, any> = {}) => ({ hash, name: 'Show', state: 'stalledUP', progress: 1, amount_left: 0, size: 1000, total_size: 1000,
  downloaded: 1000, uploaded: 0, seeding_time: 0, save_path: config.downloadDir, dlspeed: 0, tags: '', ...o }) as any

/** Replace the engine's methods for one test; `calls` records what was asked of it. */
function engine(m: Record<string, any>) {
  const calls: string[] = []
  const rec = (name: string, fn?: (...a: any[]) => any) => async (...a: any[]) => { calls.push(`${name} ${a.map((x) => (Buffer.isBuffer(x) ? 'file' : JSON.stringify(x))).join(' ')}`); return fn?.(...a) }
  Object.assign(qb as any, {
    info: rec('info'), files: rec('files', () => []), add: rec('add'), addTags: rec('addTags'), filePrio: rec('filePrio'), resume: rec('resume'), pause: rec('pause'),
    reannounce: rec('reannounce'), prioritize: rec('prioritize'), remove: rec('remove'), setLocation: rec('setLocation'), recheck: rec('recheck'), listAll: rec('listAll', () => []),
    ...Object.fromEntries(Object.entries(m).map(([k, f]) => [k, rec(k, f)])),
  })
  forgetEngineFiles()
  return calls
}
const origin = (id: number) => (db.prepare('SELECT origin FROM downloads WHERE torrent_id = ?').get(id) as { origin: string } | undefined)?.origin

test('a torrent already in the engine outside Downloads is played where it is, and never tagged, deleted or moved (B6)', async () => {
  const r = release()
  const elsewhere = engineRow(r.hash, { save_path: '/media/tv', uploaded: 5000, seeding_time: 200 * 3600 })
  const calls = engine({ info: () => elsewhere, files: () => files(1) })
  const out = await startPlayback(me, r.id)
  assert.equal(out.torrentId, r.id)
  assert.equal(origin(r.id), 'external')
  assert.ok(!calls.some((c) => c.startsWith('addTags')), 'not tagged as Flix’s')
  assert.ok(!calls.some((c) => c.startsWith('add ')), 'not fetched again either')
  db.prepare('UPDATE interests SET watched_at = 1, updated_at = 1 WHERE torrent_id = ?').run(r.id)
  const k = whyKept(elsewhere, r.id)
  assert.equal(k.deletable, false, 'watched and seeded, but not Flix’s files')
  assert.match(k.reasons[0], /outside the Downloads folder/)
  await assert.rejects(removeDownload(r.id, r.hash, 'test'), /outside the Downloads folder/)
  assert.ok(!calls.some((c) => c.startsWith('remove')), 'the engine was never asked to delete it')
  engine({ listAll: () => [{ ...elsewhere, tags: 'flix' }] })
  assert.equal((await relocateDownloads()).moved, 0, 'nor moved into Downloads at start')
})

test('one already in the engine inside Downloads is taken over, as the folder sync does (B6)', async () => {
  const r = release()
  const calls = engine({ info: () => engineRow(r.hash, { save_path: join(config.downloadDir, 'Show') }), files: () => files(1) })
  await startPlayback(me, r.id)
  assert.equal(origin(r.id), 'adopted')
  assert.ok(calls.some((c) => c.startsWith('addTags')))
  // One an earlier version took over from elsewhere is kept the same way, once the engine says where it is.
  db.prepare(`UPDATE downloads SET origin = 'adopted' WHERE torrent_id = ?`).run(r.id)
  db.prepare('UPDATE interests SET watched_at = 1, updated_at = 1 WHERE torrent_id = ?').run(r.id)
  assert.match(whyKept(engineRow(r.hash, { save_path: '/media/tv', uploaded: 5000 }), r.id).reasons.join(), /outside the Downloads folder/)
})

test('"downloaded 0" is not "owes BTN nothing": only a torrent that holds nothing skips the seeding goal (B7)', async () => {
  const r = release()
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'active',0)`).run(r.id, r.hash)
  markFileDone(r.id, 0) // seen whole here: its data was on disk when it was added again
  const rechecked = engineRow(r.hash, { downloaded: 0, uploaded: 0, seeding_time: 3600 })
  const calls = engine({ info: () => rechecked })
  assert.equal(holdsNothing(rechecked, r.id), false)
  await assert.rejects(removeDownload(r.id, r.hash, 'test'), /seeding requirement/)
  assert.ok(!calls.some((c) => c.startsWith('remove')))
  // A torrent that never got a byte, and was never seen here, still goes.
  const dead = release()
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'active',0)`).run(dead.id, dead.hash)
  const empty = engineRow(dead.hash, { downloaded: 0, progress: 0, amount_left: 1000, state: 'stalledDL' })
  const c2 = engine({ info: () => empty })
  await removeDownload(dead.id, dead.hash, 'test')
  assert.ok(c2.some((c) => c.startsWith('remove')))
})

test('trimmed-episode records go with the download, and with a copy added afresh (B29)', () => {
  const r = release({ pack: true })
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'active',0)`).run(r.id, r.hash)
  const trim = () => db.prepare('INSERT OR REPLACE INTO pack_trimmed (torrent_id, file_index, trimmed_at, bytes) VALUES (?,0,0,1)').run(r.id)
  const count = () => (db.prepare('SELECT COUNT(*) AS n FROM pack_trimmed WHERE torrent_id = ?').get(r.id) as { n: number }).n
  trim()
  forgetTorrentDone(r.id)
  assert.equal(count(), 0, 'a new copy in the engine has every file again')
  trim()
  db.prepare(`UPDATE downloads SET state = 'removed' WHERE torrent_id = ?`).run(r.id)
  assert.equal(count(), 0, 'removed: nothing of it is trimmed any more')
})

test('an ahead-of-time fetch of an episode this person finished is refused before anything is added (B31)', async () => {
  const r = release({ episode: 4 })
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?,?,0,1,1,1)`).run(me, r.id)
  const calls = engine({})
  await assert.rejects(startPlayback(me, r.id, undefined, { episodeLabel: 'S01E04', auto: true }), /already finished/)
  assert.deepEqual(calls, [], 'the engine was not asked anything: not added, not started')
  const p = release({ pack: true })
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, released_at) VALUES (?,?,1,1,1,1)`).run(me, p.id)
  await assert.rejects(startPlayback(me, p.id, undefined, { episodeLabel: 'S01E02', auto: true }), /already finished/, 'let go of counts too, by the pack’s own file')
  assert.deepEqual(calls, [])
  const was = config.auto.enabled; config.auto.enabled = true
  try { assert.equal(await autoFetch(me, { torrentId: r.id, label: 'S01E04', isPack: false, episode: 4, season: 1, watched: true }, 'test'), false) } finally { config.auto.enabled = was }
  assert.deepEqual(calls, [])
})

test('an ahead-of-time fetch out of a season pack is that one episode, never the season (B32)', async () => {
  const p = release({ pack: true, eps: 4 })
  let added = false
  const calls = engine({ info: () => (added ? engineRow(p.hash, { state: 'stoppedDL', progress: 0, amount_left: 4000 }) : undefined), add: () => { added = true },
    files: () => (added ? files(4, { progress: 0 }) : []) })
  const got = await startPlayback(me, p.id, undefined, { episodeLabel: 'S01E03', auto: true })
  assert.equal(got.fileIndex, 2)
  assert.ok(calls.some((c) => c.startsWith('add ')))
  assert.ok(calls.includes('filePrio "' + p.hash + '" [0,1,3] 0'), `the other episodes are switched off before it starts: ${calls.filter((c) => c.startsWith('filePrio')).join('; ')}`)
  const on = calls.filter((c) => c.startsWith('filePrio') && !c.endsWith(' 0'))
  assert.ok(on.every((c) => !/\[[^\]]*[013][^\]]*\]/.test(c)), `nothing else switched on: ${on.join('; ')}`)
  assert.ok(calls.findIndex((c) => c.startsWith('filePrio')) < calls.findIndex((c) => c.startsWith('resume')), 'files chosen before it starts')
})

test('a download whose holds all lapsed gets the Leaving soon clock; a hand-added one still waits for a watch (B34)', () => {
  const seeded = { amount_left: 0, uploaded: 2000, total_size: 1000, seeding_time: 0 }
  const r = release()
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at, origin) VALUES (?,?,'active',0,'auto')`).run(r.id, r.hash)
  const old = now() - (config.auto.expireDays + 1) * 86400
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, auto) VALUES (?,?,0,?,?,1)`).run(me, r.id, old, old)
  assert.ok(updateLeaving(r.id, seeded), 'fetched ahead of time, never opened, lapsed: it starts to leave')
  const a = release()
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at, origin) VALUES (?,?,'active',0,'adopted')`).run(a.id, a.hash)
  assert.equal(updateLeaving(a.id, seeded), null)
})

test('the space check counts what running downloads still have to fetch (B35)', () => {
  const d = diskInfo()!
  const keep = { gb: config.minFreeGb, pct: config.minFreePct }
  config.minFreeGb = 0; config.minFreePct = 0
  try {
    noteStillToFetch(0, Date.now() + 1)
    assert.doesNotThrow(() => assertSpace(d.free / 2))
    noteStillToFetch(d.free * 0.6)
    assert.throws(() => assertSpace(d.free / 2), /out of storage/, 'a pack still arriving has taken that space already')
    noteStillToFetch(0, Date.now() + 1)
    reserveSpace(d.free * 0.6) // started since the last sweep
    assert.ok(stillToFetch() >= d.free * 0.6)
    assert.throws(() => assertSpace(d.free / 2), /out of storage/)
    noteStillToFetch(0, Date.now() + 1) // a sweep read after it took over
    assert.equal(stillToFetch(), 0)
    assert.ok(freeFloor(d) === 0)
  } finally { config.minFreeGb = keep.gb; config.minFreePct = keep.pct; noteStillToFetch(0, Date.now() + 1) }
})

test('the next file of a pack skips an episode already trimmed out of it (B90)', async () => {
  const p = release({ pack: true, eps: 4 })
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'active',0)`).run(p.id, p.hash)
  db.prepare('INSERT INTO pack_trimmed (torrent_id, file_index, trimmed_at, bytes) VALUES (?,1,0,1000)').run(p.id)
  const keep = { gb: config.minFreeGb, pct: config.minFreePct }
  config.minFreeGb = 0; config.minFreePct = 0
  try {
    const calls = engine({ files: () => files(4, { progress: 0, priority: 0 }) })
    assert.equal(await forceNextFile(p.id, 0), true)
    assert.deepEqual(calls.filter((c) => c.startsWith('filePrio')), [`filePrio "${p.hash}" [2] 1`], 'E03, not the trimmed E02')
  } finally { config.minFreeGb = keep.gb; config.minFreePct = keep.pct; noteStillToFetch(0, Date.now() + 1) }
})

test('the folder sync never takes Flix’s own new download for one added by hand (B91)', async () => {
  const r = release()
  const inDl = engineRow(r.hash, { save_path: config.downloadDir })
  const done = addingNow(r.hash)
  engine({})
  await syncFolder([inDl])
  assert.equal(origin(r.id), undefined, 'not adopted while it is being added')
  done()
  await syncFolder([inDl])
  assert.equal(origin(r.id), 'adopted', 'one really added by hand still is')
})

test('folders the engine was still emptying are tidied on a later sweep (B92)', () => {
  const dir = join(config.downloadDir, 'Late.S01')
  mkdirSync(join(dir, 'Subs'), { recursive: true })
  writeFileSync(join(dir, 'Late.S01E01.mkv'), 'x')
  tidyAfterRemoval({ save_path: config.downloadDir, name: 'Late.S01', content_path: dir })
  assert.equal(existsSync(dir), true, 'the engine has not deleted the file yet')
  rmSync(join(dir, 'Late.S01E01.mkv'))
  retryTidy()
  assert.equal(existsSync(dir), false, 'gone once the engine has')
})

test('a torrent Flix removed and somebody added again is theirs: not moved at start (B93)', async () => {
  const r = release()
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'removed',0)`).run(r.id, r.hash)
  const calls = engine({ listAll: () => [engineRow(r.hash, { save_path: '/media/elsewhere' })] })
  assert.equal((await relocateDownloads()).moved, 0)
  assert.ok(!calls.some((c) => c.startsWith('setLocation')))
  // One Flix downloaded itself still is moved when DOWNLOAD_DIR changed.
  const mine = release()
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at, origin) VALUES (?,?,'active',0,'flix')`).run(mine.id, mine.hash)
  engine({ listAll: () => [engineRow(mine.hash, { save_path: '/old/downloads' })] })
  assert.equal((await relocateDownloads()).moved, 1)
})

test('the sweep reads the engine once, and leaves a download somebody is watching again right now (B28, I14)', async () => {
  db.exec(`UPDATE downloads SET state = 'removed'`)
  const r = release()
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'active',0)`).run(r.id, r.hash)
  for (const u of db.prepare('SELECT id FROM users').all() as { id: number }[])
    db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?,?,0,1,?,1)`).run(u.id, r.id, now()) // watched long ago, played again now
  const t = engineRow(r.hash, { uploaded: 5000, seeding_time: 200 * 3600 })
  const calls = engine({ listAll: () => [t], info: () => t })
  const grace = config.sweepGraceSec; config.sweepGraceSec = 0
  try {
    assert.deepEqual(await sweep(), [], 'not deleted from under the player')
    assert.equal(calls.filter((c) => c.startsWith('listAll')).length, 1, 'one read of the engine’s list, shared with the folder sync')
    db.prepare('UPDATE interests SET updated_at = 1 WHERE torrent_id = ?').run(r.id)
    assert.deepEqual(await sweep(), [r.hash], 'once nobody has touched it for half an hour it goes')
  } finally { config.sweepGraceSec = grace }
})

test('the touch that marks an episode watched does not hold it: it goes as soon as the last viewer finishes (B28)', async () => {
  db.exec(`UPDATE downloads SET state = 'removed'`)
  const r = release()
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'active',0)`).run(r.id, r.hash)
  for (const u of db.prepare('SELECT id FROM users').all() as { id: number }[])
    db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?,?,0,1,?,?)`).run(u.id, r.id, now(), now() - 30)
  const t = engineRow(r.hash, { uploaded: 5000, seeding_time: 200 * 3600 })
  engine({ listAll: () => [t], info: () => t })
  const grace = config.sweepGraceSec; config.sweepGraceSec = 0
  try {
    assert.deepEqual(await sweep(), [r.hash])
  } finally { config.sweepGraceSec = grace }
})

test('resume and stop remember which of qBittorrent’s two endpoints this engine answers (I49)', async () => {
  const hits: string[] = []
  const fake = createServer((q, s) => { hits.push(q.url!); const ok = /\/(start|stop)$/.test(q.url!); s.writeHead(ok ? 200 : 404); s.end('') })
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r))
  const url = config.qb.url
  config.qb.url = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
  try {
    await real.resume('h'); await real.resume('h'); await real.pause('h'); await real.pause('h')
    assert.deepEqual(hits.map((h) => h.split('/').pop()), ['resume', 'start', 'start', 'stop', 'stop'])
  } finally { config.qb.url = url; fake.close() }
})

test('conversions for saving to a device run two at a time, and one nobody asks about is stopped (I15)', async () => {
  const { offlineCopy, stopIdle, stopOfflineFor } = await import('../src/offline.ts')
  const p = { direct: false, container: 'matroska', videoCodec: 'hevc', audioCodec: 'eac3', height: 1080, duration: 60, hdr: false, copyVideo: false } as any
  const src = join(tmp, 'none.mkv')
  const a = await offlineCopy(901, 0, p, src), b = await offlineCopy(901, 1, p, src), c = await offlineCopy(901, 2, p, src)
  assert.equal((a as any).started, true); assert.equal((b as any).started, true)
  assert.deepEqual(c, { state: 'working', progress: 0 }, 'the third waits its turn')
  stopIdle(Date.now() + 10 * 60_000)
  const d = await offlineCopy(901, 2, p, src)
  assert.equal((d as any).started, true, 'the idle ones were stopped and gave up their places')
  stopOfflineFor(901)
})
