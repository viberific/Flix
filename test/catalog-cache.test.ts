// The cached listings (listable, unavailableSeries, unplayableSeries) are patched one show at a time when a change names
// its shows, instead of rescanning every release: the network crawler names one show every two seconds, and a full
// rescan each time is what made Home and show pages slow. A patched answer must be exactly what a full rescan gives.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'flix-catalog-cache-'))
process.env.DB_PATH = ':memory:'
process.env.DATA_DIR = dir
process.env.DOWNLOAD_DIR = join(dir, 'downloads')

const { db, now } = await import('../src/db.ts')
const { catalogChanged, changedSince, catalogVersion, listable } = await import('../src/seasons.ts')
const { unavailableSeries, unplayableSeries } = await import('../src/candidates.ts')
const { config } = await import('../src/config.ts')

let tid = 1
function addShow(id: number, { episodes = 3, seeders = 5, codec = 'x264', lang = 'en', counts = { 1: 3 } as Record<number, number> } = {}) {
  for (let e = 1; e <= episodes; e++)
    db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, season, episode, label, is_pack, resolution, codec, seeders, time, info_hash, genres, fetched_at)
      VALUES (?,?,?,?,?,?,?,0,'1080p',?,?,?,?,'["Drama"]',?)`).run(tid, id, `Show ${id}`, `S01E0${e}`, 1, e, `S01E0${e}`, codec, seeders, now(), `h${tid++}`, now())
  db.prepare('INSERT OR REPLACE INTO series_sync VALUES (?,?)').run(id, now())
  db.prepare(`INSERT OR REPLACE INTO series_net (series_id, tmdb_id, streamer, first_air, popularity, notable, fetched_at, lang, season_counts, ver) VALUES (?,?,?,?,?,?,?,?,?,4)`)
    .run(id, id, 'HBO', '2024-01-01', 10, 0, now(), lang, JSON.stringify(counts))
}

/** What every cache says, after it was patched for the change just made, and after a full rescan. */
function bothWays() {
  const patched = { listable: [...listable().keys()].sort(), empty: [...unavailableSeries()].sort(), unplayable: [...unplayableSeries()].sort() }
  catalogChanged()
  const full = { listable: [...listable().keys()].sort(), empty: [...unavailableSeries()].sort(), unplayable: [...unplayableSeries()].sort() }
  return { patched, full }
}

test('a change naming its show patches the cached listings to exactly what a full rescan gives', () => {
  config.transcode.mode = 'off' // unplayableSeries only has anything to say in copy-only mode (see copyOnly)
  for (let id = 1; id <= 6; id++) addShow(id)
  addShow(7, { seeders: 0 }) // nothing seeded: unavailable
  addShow(8, { codec: 'HEVC' }) // nothing plays without converting
  addShow(9, { episodes: 2 }) // season 1 is short of its 3 episodes: not listable
  catalogChanged(); listable(); unavailableSeries(); unplayableSeries()

  // The crawler learns that show 9's season 1 has two episodes: it becomes listable.
  db.prepare(`UPDATE series_net SET season_counts = '{"1":2}' WHERE series_id = 9`).run()
  catalogChanged([9])
  let { patched, full } = bothWays()
  assert.deepEqual(patched, full)
  assert.ok(patched.listable.includes(9), 'the show the change named was worked out again')

  // Every copy of show 2 is found dead, and show 7 gets a seeder: one leaves, one joins, in one change.
  db.prepare('UPDATE releases SET dead_at = ? WHERE series_id = 2').run(now())
  db.prepare('UPDATE releases SET seeders = 3 WHERE series_id = 7').run()
  catalogChanged([2, 7])
  ;({ patched, full } = bothWays())
  assert.deepEqual(patched, full)
  assert.ok(patched.empty.includes(2) && !patched.empty.includes(7))

  // A new show arrives, and a show turns out not to be in English.
  addShow(10)
  db.prepare(`UPDATE series_net SET lang = 'fr' WHERE series_id = 3`).run()
  catalogChanged([10, 3])
  ;({ patched, full } = bothWays())
  assert.deepEqual(patched, full)
  assert.ok(patched.listable.includes(10) && !patched.listable.includes(3))
})

test('a change naming no shows, or too many, asks for a full rescan', () => {
  const v = catalogVersion()
  catalogChanged([1])
  assert.deepEqual([...changedSince(v)!], [1])
  catalogChanged()
  assert.equal(changedSince(v), null, 'an unnamed change after v')
  const w = catalogVersion()
  catalogChanged(Array.from({ length: 500 }, (_, i) => 1000 + i))
  assert.equal(changedSince(w), null, 'hundreds of shows: rescanning is as quick')
})

test('hundreds of shows changing at once are patched, not rescanned, and still match a full rescan', () => {
  // A crawl tick names hundreds of shows, so changedSince gives up past PATCH_MAX; listable() must patch the kept answers
  // rather than scan every release (4.5 s on the box, and the home screen needs the answer on every draw).
  config.transcode.mode = 'off'
  for (let id = 1; id <= 12; id++) addShow(id)
  catalogChanged(); listable(); unavailableSeries(); unplayableSeries()
  // 300 shows change at once, and one of the ones already listed stops being seeded.
  db.prepare('UPDATE releases SET seeders = 0 WHERE series_id = 3').run()
  catalogChanged(Array.from({ length: 300 }, (_, i) => 2000 + i))
  assert.equal(changedSince(catalogVersion() - 1), null, 'past PATCH_MAX, so this is the patch path')
  const patched = [...listable().keys()].sort()
  catalogChanged()
  assert.deepEqual(patched, [...listable().keys()].sort())
  assert.deepEqual(patched, [...listable().keys()].sort()) // and the show that lost its seeders is worked out again with them
})
