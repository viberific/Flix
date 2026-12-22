// What is kept in memory to save work must never be out of date, and what is made in the background must never leave
// half a file behind or be made twice.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'flix-fresh-'))
process.env.DB_PATH = join(dir, 'flix.db')
process.env.DATA_DIR = join(dir, 'data')
process.env.DOWNLOAD_DIR = join(dir, 'downloads')
process.env.LOG_LEVEL = 'silent'
mkdirSync(process.env.DATA_DIR, { recursive: true })
after(() => rmSync(dir, { recursive: true, force: true }))

const { db, now } = await import('../src/db.ts')
const { storeTorrents } = await import('../src/catalog.ts')
const { catalogChanged, releasesChanged } = await import('../src/seasons.ts')

const T = now()
let id = 5000
/** One upload as BTN sends it. */
const btn = (series: number, name: string, episode: number, o: Record<string, unknown> = {}) => {
  const t = ++id
  return { GroupName: `S01E0${episode}`, GroupID: String(t), TorrentID: String(t), SeriesID: String(series), Series: name, ReleaseName: `r${t}`, Category: 'Episode', Codec: 'H.264',
    Container: 'MKV', Source: 'WEB-DL', Resolution: '1080p', Origin: 'P2P', Size: '1000', Seeders: '5', Leechers: '2', Time: String(T - 5000 + t % 1000), InfoHash: t.toString(16).padStart(40, '0'), Genres: ['Drama'], ...o } as any
}

test('a change to one show leaves the kept lists exactly as reading everything again would', async () => {
  const { allShows, peersByShow, searchIndex } = await import('../src/server.ts')
  const lists = () => ({ shows: allShows(), peers: [...peersByShow()].sort((a, b) => a[0] - b[0]), names: [...searchIndex()].sort((a, b) => a.id - b.id) })
  const bothWays = (what: string) => {
    const patched = structuredClone(lists())
    releasesChanged() // no shows named: everything is read again
    assert.deepEqual(patched, structuredClone(lists()), what)
    return patched
  }
  storeTorrents([1, 2, 3, 4].flatMap((s) => [btn(s, `Show ${s}`, 1), btn(s, `Show ${s}`, 2)]))
  // Two shows with their newest upload at the same second, so the order of equals is held to as well.
  storeTorrents([btn(2, 'Show 2', 3, { Time: String(T) }), btn(4, 'Show 4', 3, { Time: String(T) })])
  assert.deepEqual(bothWays('a new episode').shows.slice(0, 2).map((r) => r.id), [2, 4])
  storeTorrents([btn(9, 'Brand New Thing', 1, { Time: String(T + 10), Leechers: '80' })])
  const l = bothWays('a new show')
  assert.equal(l.shows[0].id, 9)
  assert.ok(l.names.some((n) => n.name === 'Brand New Thing'), 'and search knows it at once')
  assert.equal(new Map(l.peers).get(9), 80)
})

test('an episode list is worked out again as soon as anything it is made from is written', async () => {
  const { buildEpisodes } = await import('../src/episodes.ts')
  const sid = 700
  const [a, b] = [btn(sid, 'Kept List', 1), btn(sid, 'Kept List', 2)]
  storeTorrents([a, b])
  db.prepare('INSERT OR REPLACE INTO series_sync VALUES (?,?)').run(sid, T)
  db.prepare('INSERT OR REPLACE INTO series_net (series_id, fetched_at, lang) VALUES (?,?,?)').run(sid, T, 'en')
  catalogChanged()
  const u = Number(db.prepare(`INSERT INTO users (name, pass_hash, is_admin, created_at) VALUES ('fresh', 'x', 0, ?)`).run(T).lastInsertRowid)
  const eps = () => buildEpisodes(sid, u)
  assert.deepEqual(eps().map((e) => [e.label, e.position, e.onServer]), [['S01E01', 0, false], ['S01E02', 0, false]])
  eps().pop() // the list handed out is the caller's own
  assert.equal(eps().length, 2)
  db.prepare('INSERT INTO interests (user_id, torrent_id, file_index, file_name, position, duration, created_at, updated_at) VALUES (?,?,0,?,600,1800,?,?)').run(u, Number(a.TorrentID), 'e1.mkv', T, T)
  assert.equal(eps()[0].position, 600, 'where they are in it')
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'active',?)`).run(Number(b.TorrentID), b.InfoHash, T)
  assert.equal(eps()[1].onServer, true, 'what is on the box')
})

test('the daily backup is a whole copy, and one that fails leaves nothing under its name', async () => {
  const { backupNow, lastBackup } = await import('../src/health.ts')
  const folder = join(process.env.DATA_DIR!, 'backups')
  const bad = join(dir, 'not-a-database'); writeFileSync(bad, 'x'.repeat(8192))
  await assert.rejects(backupNow(bad))
  assert.equal(lastBackup(), null, 'a failed copy does not count as today’s')
  assert.deepEqual(readdirSync(folder), [])
  writeFileSync(join(folder, 'flix-2020-01-01.db.part'), 'cut off by a restart')
  const file = (await backupNow())!
  assert.deepEqual(readdirSync(folder), [lastBackup()])
  const copy = new DatabaseSync(file, { readOnly: true })
  assert.equal((copy.prepare('SELECT COUNT(*) AS n FROM releases').get() as any).n, (db.prepare('SELECT COUNT(*) AS n FROM releases').get() as any).n)
  copy.close()
})

test('a subtitle file that could not be read once is read again the next time', async () => {
  const { fileSubtitleVtt } = await import('../src/transcode.ts')
  const srt = join(dir, 'e1.srt')
  writeFileSync(srt, Buffer.alloc(64, 1))
  assert.ok(!(await fileSubtitleVtt(srt)).includes('Hello'))
  writeFileSync(srt, '1\n00:00:01,000 --> 00:00:02,000\nHello there\n')
  assert.match(await fileSubtitleVtt(srt), /Hello there/)
})

test('two devices asking for the same copy of an episode at once start one conversion', async () => {
  const { offlineCopy, stopOfflineFor } = await import('../src/offline.ts')
  const p = { direct: false, container: 'matroska', videoCodec: 'hevc', audioCodec: 'eac3', height: 1080, duration: 60, hdr: true, copyVideo: false } as any
  const both = await Promise.all([offlineCopy(1, 0, p, join(dir, 'none.mkv')), offlineCopy(1, 0, p, join(dir, 'none.mkv'))])
  assert.equal(both.filter((s: any) => s.started).length, 1)
  stopOfflineFor(1)
})

test('the seek pictures of a show that has been removed are left to be cleaned up', async () => {
  const { metaPath, spritePath } = await import('../src/sprites.ts')
  const { planExtras } = await import('../src/extras.ts')
  const gone = btn(800, 'Long Gone', 1), t = Number(gone.TorrentID), folder = join(spritePath(t, 0), '..')
  storeTorrents([gone])
  const u = Number(db.prepare(`INSERT INTO users (name, pass_hash, is_admin, created_at) VALUES ('watched_it', 'x', 0, ?)`).run(T).lastInsertRowid)
  db.prepare('INSERT INTO interests (user_id, torrent_id, file_index, file_name, created_at, updated_at) VALUES (?,?,0,?,?,?)').run(u, t, 'gone.mkv', T, T)
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at, removed_at) VALUES (?,?,'removed',?,?)`).run(t, gone.InfoHash, T, T)
  mkdirSync(folder, { recursive: true })
  writeFileSync(spritePath(t, 0), 'jpeg')
  writeFileSync(metaPath(t, 0), JSON.stringify({ cols: 1, rows: 1, interval: 10, count: 1 }))
  const old = new Date(Date.now() - 20 * 86400_000)
  utimesSync(folder, old, old)
  await planExtras()
  assert.equal(Math.round(statSync(folder).mtimeMs / 1000), Math.round(old.getTime() / 1000), 'not marked as used')
})
