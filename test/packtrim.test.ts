import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DB_PATH = ':memory:'
const { trimUnderPressure, trimTriggerPct } = await import('../src/packtrim.ts')
const { config } = await import('../src/config.ts')

const GB = 1e9
const vol = (freeGb: number, totalGb = 100) => { let free = freeGb * GB; return { read: () => ({ free, total: totalGb * GB }), give: (g: number) => { free += g * GB } } }
const cand = (id: number, addedAt: number, gb = 2) => ({ torrentId: id, hash: `h${id}`, addedAt, files: [{ index: 0, label: 'S01E01', bytes: gb * GB }] })

test('trim trigger: the prune threshold when it is on, else the Getting low level', () => {
  const was = config.pruneFreePct
  config.pruneFreePct = 0; assert.equal(trimTriggerPct(), config.warnFreePct)
  config.pruneFreePct = 8; assert.equal(trimTriggerPct(), 8)
  config.pruneFreePct = was
})

test('trim: below the floor where plays are refused it trims, though above the warning level (B33)', async () => {
  const was = config.pruneFreePct
  config.pruneFreePct = 0 // the defaults: warning at 5%, plays refused below 10 GB / 10%
  try {
    const v = vol(8), asked: number[] = []
    const r = await trimUnderPressure([cand(1, 1, 4), cand(2, 2, 4), cand(3, 3, 4)], { free: v.read, trim: async (c) => { asked.push(c.torrentId); v.give(4) } })
    assert.deepEqual(r, [1, 2]) // 8% -> 12% -> 16%, at least 5% above the 10% floor
  } finally { config.pruneFreePct = was }
})

test('trim: nothing happens while there is room', async () => {
  const v = vol(50), asked: number[] = []
  const r = await trimUnderPressure([cand(1, 1)], { free: v.read, trim: async (c) => { asked.push(c.torrentId) } })
  assert.deepEqual(r, []); assert.deepEqual(asked, [])
})

test('trim: low space trims oldest pack first and stops at the target', async () => {
  const was = { f: config.pruneFreePct, t: config.pruneTargetPct }
  config.pruneFreePct = 5; config.pruneTargetPct = 10
  try {
    const v = vol(3), asked: number[] = []
    const r = await trimUnderPressure([cand(2, 200, 4), cand(1, 100, 4), cand(3, 300, 4)], { free: v.read, trim: async (c) => { asked.push(c.torrentId); v.give(4) } })
    // 3% -> 7% -> 11% -> 15%: past the 10% target, and 5% clear of the 10 GB / 10% floor where new plays are refused, so the
    // next one fits (B33).
    assert.deepEqual(asked, [1, 2, 3])
    assert.deepEqual(r, [1, 2, 3])
  } finally { config.pruneFreePct = was.f; config.pruneTargetPct = was.t }
})

test('trim: unreadable disk deletes nothing; a refused trim moves on; unreflected space stops the pass', async () => {
  const asked: number[] = []
  assert.deepEqual(await trimUnderPressure([cand(1, 1)], { free: () => null, trim: async (c) => { asked.push(c.torrentId) } }), [])
  assert.deepEqual(asked, [])
  const was = config.pruneFreePct; config.pruneFreePct = 5
  try {
    const v = vol(3), tried: number[] = []
    const r = await trimUnderPressure([cand(1, 1), cand(2, 2), cand(3, 3)], { free: v.read, trim: async (c) => { if (c.torrentId === 1) throw new Error('no'); tried.push(c.torrentId) } })
    assert.deepEqual(r, [2]); assert.deepEqual(tried, [2]) // space never changed: stops after one
  } finally { config.pruneFreePct = was }
})

// ---- which episodes of a pack count as watched and can go ----------------------------------------------------------------
const { db, now } = await import('../src/db.ts')
const { qb } = await import('../src/qb.ts')
const { trimPlan } = await import('../src/packtrim.ts')
const { forgetEngineFiles } = await import('../src/wanted.ts')

const T = 7001, HASH = 'p'.repeat(40)
const { createUser } = await import('../src/auth.ts')
createUser('me', 'password123', true)
const me = (db.prepare(`SELECT id FROM users WHERE name = 'me'`).get() as { id: number }).id
db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, label, season, episode, episode_end, is_pack, resolution, codec, seeders, info_hash, fetched_at)
  VALUES (?, 1, 'Show', 'Show S01', 'S01', 1, NULL, NULL, 1, '1080p', 'H.264', 5, ?, 0)`).run(T, HASH)
db.prepare(`INSERT INTO downloads (torrent_id, info_hash, added_at) VALUES (?, ?, ?)`).run(T, HASH, now() - 30 * 86400)
for (let i = 0; i < 6; i++) db.prepare('INSERT INTO pack_files VALUES (?,?,?,?,?,?,?)').run(T, i, `Show/S01E0${i + 1}.mkv`, GB, 1, i + 1, i + 1)
;(qb as any).files = async () => Array.from({ length: 6 }, (_, i) => ({ index: i, name: `Show/S01E0${i + 1}.mkv`, size: GB, progress: 1, priority: 1 }))
const engine = { hash: HASH, amount_left: 0, progress: 1, downloaded: 6 * GB, uploaded: 6 * GB, total_size: 6 * GB, seeding_time: 200 * 3600 }
const old = now() - 2 * 86400
const interest = (i: number, o: { watched?: boolean; position?: number; auto?: number; at?: number } = {}) =>
  db.prepare(`INSERT OR REPLACE INTO interests (user_id, torrent_id, file_index, created_at, updated_at, position, duration, watched_at, auto) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(me, T, i, old, o.at ?? old, o.position ?? 0, 2700, o.watched ? o.at ?? old : null, o.auto ?? 0) // watched when it was last touched

test('pack: watched episodes go even though Flix lined up the next one', async () => {
  for (const i of [0, 1, 2]) interest(i, { watched: true, position: 2690 })
  interest(3, { auto: 1 }) // lined up at 60% of episode 3, never started
  const p = await trimPlan(T, engine)
  assert.equal(p.ok, true, p.why)
  assert.deepEqual(p.files.map((f) => f.label), ['S01E01', 'S01E02', 'S01E03'])
})

test('pack: an episode lined up but never watched is never taken', async () => {
  const p = await trimPlan(T, engine)
  assert.ok(!p.files.some((f) => f.index === 3))
})

test('pack: an episode left partway days ago does not hold the rest of the pack', async () => {
  interest(4, { position: 600 })
  const p = await trimPlan(T, engine)
  assert.equal(p.ok, true, p.why)
  assert.deepEqual(p.files.map((f) => f.label), ['S01E01', 'S01E02', 'S01E03'])
})

test('pack: nothing goes while someone is watching an episode of it right now', async () => {
  interest(4, { position: 600, at: now() })
  const p = await trimPlan(T, engine)
  assert.equal(p.ok, false)
  assert.match(p.why, /right now/)
  db.prepare('DELETE FROM interests WHERE torrent_id = ? AND file_index = 4').run(T)
})

test('pack: a pack the engine never downloaded itself (re-added, adopted) still qualifies once its seeding goal is met', async () => {
  const p = await trimPlan(T, { ...engine, downloaded: 0, uploaded: 0, seeding_time: 140 * 3600 })
  assert.equal(p.ok, true, p.why)
})

test('pack: it says how many episodes are watched', async () => {
  const p = await trimPlan(T, engine)
  assert.equal(p.episodes, 6)
  assert.equal(p.watched, 3)
})

test('pack: nothing goes before BTN’s seeding goal is met, or before the pack is all here', async () => {
  assert.equal((await trimPlan(T, { ...engine, uploaded: 0, seeding_time: 10 * 3600 })).ok, false)
  assert.equal((await trimPlan(T, { ...engine, amount_left: GB, progress: 0.8 })).ok, false)
})

test('pack: nothing goes while someone watches an episode of it again (watched days ago, played now)', async () => {
  // Pressing play on a watched episode keeps it watched, so it is not "unwatched and recent"; it is playing all the same, and
  // trimming another episode stops and re-checks the torrent under them (B28).
  db.prepare(`INSERT OR REPLACE INTO interests (user_id, torrent_id, file_index, created_at, updated_at, position, duration, watched_at, auto) VALUES (?,?,?,?,?,?,?,?,0)`)
    .run(me, T, 5, old, now(), 300, 2700, old)
  const p = await trimPlan(T, engine)
  assert.equal(p.ok, false)
  assert.match(p.why, /right now/)
  db.prepare('DELETE FROM interests WHERE torrent_id = ? AND file_index = 5').run(T)
})

test('pack: an episode watched in the last half hour is left alone (it may still be on screen)', async () => {
  interest(2, { watched: true, position: 2690, at: now() })
  const p = await trimPlan(T, engine)
  assert.deepEqual(p.files.map((f) => f.label), ['S01E01', 'S01E02'])
})

test('pack: with a second person, only episodes both have watched (or let go of) go', async () => {
  createUser('kid', 'password123', false)
  const kid = (db.prepare(`SELECT id FROM users WHERE name = 'kid'`).get() as { id: number }).id
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?,?,?,?,?,?)`).run(kid, T, 0, old, old, old)
  const p = await trimPlan(T, engine)
  assert.deepEqual(p.files.map((f) => f.label), ['S01E01'])
  // ...and the others say why, instead of silently not being listed
  assert.deepEqual(p.skipped.map((k) => k.label), ['S01E02', 'S01E03'])
  assert.match(p.skipped.find((k) => k.label === 'S01E02')!.why, /not watched yet by kid/)
  assert.match(p.skipped.find((k) => k.label === 'S01E03')!.why, /half hour/)
})

test('pack: every episode is listed with where it stands, so the page counts episodes and not one pack', async () => {
  const p = await trimPlan(T, engine)
  assert.equal(p.list.length, 6)
  const st = Object.fromEntries(p.list.map((e) => [e.label, e.status]))
  assert.deepEqual(st, { S01E01: 'ready', S01E02: 'some', S01E03: 'kept', S01E04: 'unwatched', S01E05: 'unwatched', S01E06: 'unwatched' })
  const e2 = p.list.find((e) => e.label === 'S01E02')!
  assert.deepEqual(e2.watchedBy, ['me']); assert.deepEqual(e2.waiting, ['kid'])
  assert.deepEqual(p.anyway.map((f) => f.label), ['S01E02'])
})

test('pack: Remove anyway takes an episode only somebody watched, and still never one nobody watched or one just played', async () => {
  const p = await trimPlan(T, engine, { anyway: true })
  assert.equal(p.ok, true, p.why)
  assert.deepEqual(p.files.map((f) => f.label), ['S01E01', 'S01E02'])
})

test('pack: a pack that cannot be trimmed yet still lists its episodes', async () => {
  const p = await trimPlan(T, { ...engine, uploaded: 0, seeding_time: 10 * 3600 })
  assert.equal(p.ok, false)
  assert.equal(p.list.length, 6)
  assert.equal(p.list.filter((e) => e.status === 'unwatched').length, 3)
  assert.match(p.list.find((e) => e.label === 'S01E01')!.why, /seeding goal/)
})

// ---- an engine that cannot answer, and a re-indexed pack ----------------------------------------------------------------
test('pack: an engine that cannot be asked says so, not "does not list this file"', async () => {
  const before = (qb as any).files
  forgetEngineFiles()
  ;(qb as any).files = async () => { throw new Error('ECONNREFUSED') }
  try {
    const p = await trimPlan(T, engine)
    assert.equal(p.ok, false)
    // The pack is fine, the engine is not: the reason must not blame the file.
    assert.ok(p.skipped.length > 0, 'watched episodes are still listed')
    for (const s of p.skipped) assert.match(s.why, /could not be asked/)
    assert.doesNotMatch(p.skipped[0].why, /does not list this file/)
  } finally { (qb as any).files = before }
})

test('pack: a file found by name when the engine index does not match', async () => {
  const before = (qb as any).files
  forgetEngineFiles()
  // Own clean state: the tests above leave episodes held.
  db.prepare('DELETE FROM interests WHERE torrent_id = ?').run(T)
  // Every other user allowed to see it must have watched too, or the gate holds the episode.
  const others = db.prepare('SELECT id FROM users WHERE id != ?').all(me) as { id: number }[]
  for (const i of [0, 1, 2]) {
    interest(i, { watched: true })
    for (const u of others) db.prepare(`INSERT OR REPLACE INTO interests (user_id, torrent_id, file_index, created_at, updated_at, position, duration, watched_at, auto) VALUES (?,?,?,?,?,?,?,?,?)`).run(u.id, T, i, old, old, 0, 2700, old, 0)
  }
  // Every index shifted by 10, as a re-added torrent comes back: the stored index misses for all of them.
  ;(qb as any).files = async () => Array.from({ length: 6 }, (_, i) => ({ index: i + 10, name: `Show/S01E0${i + 1}.mkv`, size: GB, progress: 1, priority: 1 }))
  try {
    const p = await trimPlan(T, engine)
    assert.equal(p.ok, true, `${p.why} :: ${JSON.stringify(p.skipped)}`)
    assert.deepEqual(p.files.map((f) => f.label), ['S01E01', 'S01E02', 'S01E03'])
    // The engine's own index is what gets switched off and deleted, not the stale stored one.
    assert.deepEqual(p.files.map((f) => f.index), [10, 11, 12])
  } finally { (qb as any).files = before }
})

test('pack, strict (the automatic pass): only episodes every allowed viewer actually watched; letting go or the window running out does not count', async () => {
  const kid = (db.prepare(`SELECT id FROM users WHERE name = 'kid'`).get() as { id: number }).id
  // Own clean state: me watched E01-E03, kid watched E01 only.
  forgetEngineFiles()
  db.prepare('DELETE FROM interests WHERE torrent_id = ?').run(T)
  for (const i of [0, 1, 2]) interest(i, { watched: true, position: 2690 })
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?,?,?,?,?,?)`).run(kid, T, 0, old, old, old)
  // kid let go of E02 without watching it: the low-space pass may take it, the automatic pass may not.
  db.prepare(`INSERT OR REPLACE INTO interests (user_id, torrent_id, file_index, created_at, updated_at, released_at) VALUES (?,?,?,?,?,?)`).run(kid, T, 1, old, old, old)
  assert.deepEqual((await trimPlan(T, engine)).files.map((f) => f.label), ['S01E01', 'S01E02'])
  assert.deepEqual((await trimPlan(T, engine, { strict: true })).files.map((f) => f.label), ['S01E01'])
  // The Leaving soon window ran out: the low-space pass counts kid as done everywhere, the automatic pass still does not.
  db.prepare('UPDATE downloads SET leaving_at = ? WHERE torrent_id = ?').run(now() - 60, T)
  assert.deepEqual((await trimPlan(T, engine)).files.map((f) => f.label), ['S01E01', 'S01E02', 'S01E03'])
  assert.deepEqual((await trimPlan(T, engine, { strict: true })).files.map((f) => f.label), ['S01E01'])
  db.prepare('UPDATE downloads SET leaving_at = NULL WHERE torrent_id = ?').run(T)
  // Every other rule still holds: nothing before the whole pack met its seeding goal, or while someone is watching.
  assert.equal((await trimPlan(T, { ...engine, uploaded: 0, seeding_time: 10 * 3600 }, { strict: true })).ok, false)
  interest(5, { position: 600, at: now() })
  assert.equal((await trimPlan(T, engine, { strict: true })).ok, false)
  db.prepare('DELETE FROM interests WHERE torrent_id = ? AND file_index = 5').run(T)
  await assert.rejects(trimPlan(T, engine, { strict: true, anyway: true }))
})

// I15: trimming watched episodes stops the device-save conversions of those episodes only. It used to stop every save of the
// pack, so a phone saving the next episode to watch offline lost it halfway, every time a watched episode was trimmed.
test('trimming a pack stops only the trimmed episodes\' saves to a device; another episode keeps saving', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const bin = mkdtempSync(join(tmpdir(), 'flix-trim-ff-'))
  writeFileSync(join(bin, 'ffmpeg'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 }) // a conversion that is still going
  const PATH = process.env.PATH
  process.env.PATH = `${bin}:${PATH}`
  const { offlineCopy, stopOfflineFor } = await import('../src/offline.ts')
  const { trimPack } = await import('../src/packtrim.ts')
  const p = { direct: false, container: 'matroska', videoCodec: 'hevc', audioCodec: 'eac3', height: 1080, duration: 60, hdr: false, copyVideo: false } as any
  const saved = { info: (qb as any).info, properties: (qb as any).properties, filePrio: (qb as any).filePrio, pause: (qb as any).pause, recheck: (qb as any).recheck }
  Object.assign(qb as any, { info: async () => engine, properties: async () => ({ piece_size: 1 << 20, save_path: config.downloadDir }), filePrio: async () => {}, pause: async () => {}, recheck: async () => {} })
  try {
    forgetEngineFiles()
    assert.equal(((await offlineCopy(T, 0, p, '/none.mkv')) as any).started, true, 'a watched episode being saved')
    assert.equal(((await offlineCopy(T, 4, p, '/none.mkv')) as any).started, true, 'and the next one, nobody has watched yet')
    const { trimmed } = await trimPack(T, [0], 'test')
    assert.deepEqual(trimmed.map((f) => f.index), [0])
    assert.deepEqual(await offlineCopy(T, 4, p, '/none.mkv'), { state: 'working', progress: 0 }, 'the save of the episode that stays carries on')
    assert.equal(((await offlineCopy(T, 0, p, '/none.mkv')) as any).started, true, 'the trimmed one was stopped (asked again, it starts afresh)')
  } finally {
    stopOfflineFor(T)
    Object.assign(qb as any, saved)
    process.env.PATH = PATH
    db.prepare('DELETE FROM pack_trimmed WHERE torrent_id = ?').run(T)
  }
})
