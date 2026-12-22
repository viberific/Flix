// "Flix is still showing the downloading episode screen on shows that are already downloaded." The player's screen was
// patched again and again, but the server was really choosing another copy of the episode: a sharper or English-named
// release listed after the download, or the season's pack once its singles stopped covering it. That copy was not on the
// box, so it was a real download and the first-download screen was honest about it. The copy on the box has to win.
import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DB_PATH = ':memory:'

const T = Math.floor(Date.now() / 1000)
let seq = 0

const rel = (db: any, sid: number, season: number, episode: number | null, o: { pack?: number; seeders?: number; dead?: number | null; res?: string; name?: string } = {}) => {
  const tid = 920000 + ++seq
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, season, episode, episode_end, is_pack, info_hash, time, seeders, dead_at, fetched_at, resolution, codec, label, release_name)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'H.264',?,?)`)
    .run(tid, sid, `Show ${sid}`, `grp ${tid}`, season, episode, episode, o.pack ?? 0, 'h' + tid, T - 86400, o.seeders ?? 5, o.dead ?? null, T, o.res ?? '1080p',
      o.pack ? `Season ${season}` : `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`, o.name ?? `Show.${tid}`)
  return tid
}
const onBox = (db: any, tid: number) =>
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at, removed_at) VALUES (?,?,'active',?,NULL)`).run(tid, 'h' + tid, T - 1e5)
const show = (db: any, sid: number) => {
  db.prepare('INSERT OR REPLACE INTO series_sync (series_id, synced_at) VALUES (?,?)').run(sid, T)
  db.prepare('INSERT OR REPLACE INTO series_net (series_id, fetched_at, lang) VALUES (?,?,?)').run(sid, T, 'en')
}
const user = (db: any, name: string) => {
  db.prepare('INSERT INTO users (name, pass_hash, is_admin, created_at) VALUES (?,?,0,?)').run(name, 'x', T)
  return (db.prepare('SELECT id FROM users WHERE name = ?').get(name) as any).id as number
}

test('the copy already on the box beats a sharper or English-named one listed later', async () => {
  const { pickRelease } = await import('../src/pick.ts')
  const c = (id: number, resolution: string, o: any = {}) => ({ torrent_id: id, resolution, codec: 'H.264', seeders: 10, size: 1, on_server: false, ...o })
  assert.equal(pickRelease([c(1, '1080p', { seeders: 99 }), c(2, '720p', { on_server: true })])!.torrent_id, 2)
  assert.equal(pickRelease([c(1, '1080p', { release_name: 'Show.S01E01.ENGLISH.1080p' }), c(2, '1080p', { release_name: 'Show.S01E01.1080p', on_server: true })])!.torrent_id, 2)
  // Nothing on the box: the 1080p, when it is reasonably shared.
  assert.equal(pickRelease([c(1, '1080p', { size: 2.5e9, seeders: 8 }), c(2, '720p', { size: 1.2e9, seeders: 99 })])!.torrent_id, 1)
})

test('an episode downloaded at 720p keeps playing from the box when a 1080p copy turns up', async () => {
  const { db } = await import('../src/db.ts')
  const { catalogChanged } = await import('../src/seasons.ts')
  const { buildEpisodes } = await import('../src/episodes.ts')
  const u = user(db, 'onbox_res')
  const sid = 930100
  show(db, sid)
  const held = rel(db, sid, 1, 1, { res: '720p' }); onBox(db, held)
  rel(db, sid, 1, 1, { res: '1080p', seeders: 80 })
  catalogChanged()
  const e = buildEpisodes(sid, u).find((x) => x.label === 'S01E01')!
  assert.equal(e.torrentId, held)
  assert.equal(e.onServer, true)
})

test('a single on the box is played even after its season moved to a pack', async () => {
  const { db } = await import('../src/db.ts')
  const { catalogChanged, seasonsOf } = await import('../src/seasons.ts')
  const { buildEpisodes } = await import('../src/episodes.ts')
  const u = user(db, 'onbox_pack')
  const sid = 930200
  show(db, sid)
  const e1 = rel(db, sid, 1, 1); onBox(db, e1)
  rel(db, sid, 1, 2, { dead: T }) // E02's single went dead: the singles no longer cover the season
  const pack = rel(db, sid, 1, null, { pack: 1, seeders: 30 })
  for (const [idx, ep] of [[0, 1], [1, 2]]) db.prepare('INSERT INTO pack_files (torrent_id, idx, path, size, season, episode, episode_end) VALUES (?,?,?,?,1,?,?)').run(pack, idx, `Show.S01E0${ep}.mkv`, 1, ep, ep)
  catalogChanged()
  assert.equal(seasonsOf(sid)?.get(1), 'pack', 'the season is carried by its pack')
  const eps = buildEpisodes(sid, u)
  const a = eps.find((x) => x.label === 'S01E01')!, b = eps.find((x) => x.label === 'S01E02')!
  assert.equal(a.torrentId, e1, 'E01 plays from the single already here')
  assert.equal(a.isPack, false)
  assert.equal(a.onServer, true)
  assert.equal(b.torrentId, pack, 'E02 comes from the pack')
  assert.equal(eps.length, 2, 'no episode listed twice')
})

// Copy-only has been the default since 0.3.164, and it decides what is worth DOWNLOADING. An HEVC or 4K copy fetched
// before then and still on the box was filtered out ahead of the "on the box wins" rule, so an H.264 copy was fetched in
// its place and the episode got the first-download screen. A held HEVC pack lost its season to the singles the same way.
test('a copy on the box is kept even when copy-only or the 4K rule would never download it', async () => {
  const { pickRelease } = await import('../src/pick.ts')
  const { config } = await import('../src/config.ts')
  const c = (id: number, resolution: string, codec: string, o: any = {}) => ({ torrent_id: id, resolution, codec, seeders: 10, size: 1, on_server: false, ...o })
  const was = config.transcode.mode
  try {
    config.transcode.mode = 'off'
    assert.equal(pickRelease([c(1, '1080p', 'H.264', { seeders: 99 }), c(2, '1080p', 'H.265', { on_server: true })])!.torrent_id, 2)
    // Nothing on the box: copy-only still never picks the HEVC copy.
    assert.equal(pickRelease([c(1, '720p', 'H.264'), c(2, '1080p', 'H.265')])!.torrent_id, 1)
    config.transcode.mode = 'auto'
    assert.equal(pickRelease([c(1, '1080p', 'H.264', { seeders: 99 }), c(2, '2160p', 'H.265', { on_server: true })])!.torrent_id, 2)
    assert.equal(pickRelease([c(1, '1080p', 'H.264'), c(2, '2160p', 'H.265')])!.torrent_id, 1)
  } finally { config.transcode.mode = was }
})

test('a held HEVC pack keeps its season in copy-only mode', async () => {
  const { db } = await import('../src/db.ts')
  const { config } = await import('../src/config.ts')
  const { catalogChanged, seasonsOf } = await import('../src/seasons.ts')
  const { buildEpisodes } = await import('../src/episodes.ts')
  const was = config.transcode.mode
  config.transcode.mode = 'off'
  try {
    const u = user(db, 'onbox_hevc')
    const sid = 930300
    show(db, sid)
    rel(db, sid, 1, 1); rel(db, sid, 1, 2) // whole H.264 singles, which copy-only would otherwise prefer
    const pack = rel(db, sid, 1, null, { pack: 1, seeders: 30 })
    db.prepare("UPDATE releases SET codec = 'H.265' WHERE torrent_id = ?").run(pack)
    onBox(db, pack)
    for (const [idx, ep] of [[0, 1], [1, 2]]) db.prepare('INSERT INTO pack_files (torrent_id, idx, path, size, season, episode, episode_end) VALUES (?,?,?,?,1,?,?)').run(pack, idx, `Show.S01E0${ep}.mkv`, 1, ep, ep)
    catalogChanged()
    assert.equal(seasonsOf(sid)?.get(1), 'pack', 'the season stays on the pack already here')
    const eps = buildEpisodes(sid, u)
    assert.deepEqual(eps.map((e) => [e.label, e.torrentId, e.onServer]), [['S01E01', pack, true], ['S01E02', pack, true]])
  } finally { config.transcode.mode = was; catalogChanged() }
})

// A copy counts as "on the server" from the moment it is asked for. One only just started then beat one that was all here.
test('a copy that is all on the box beats one still arriving', async () => {
  const { pickRelease } = await import('../src/pick.ts')
  const c = (id: number, resolution: string, o: any = {}) => ({ torrent_id: id, resolution, codec: 'H.264', seeders: 10, size: 1, on_server: true, ...o })
  assert.equal(pickRelease([c(1, '1080p', { seeders: 99 }), c(2, '720p', { whole: true })])!.torrent_id, 2)
  assert.equal(pickRelease([c(1, '1080p', { whole: true }), c(2, '720p', { whole: true })])!.torrent_id, 1, 'both here: the sharper one')
})

test('an episode here as a single plays from it until the pack that was started has its own copy', async () => {
  const { db } = await import('../src/db.ts')
  const { catalogChanged, seasonsOf } = await import('../src/seasons.ts')
  const { buildEpisodes } = await import('../src/episodes.ts')
  const { markFileDone } = await import('../src/wanted.ts')
  const u = user(db, 'onbox_startedpack')
  const sid = 930700
  show(db, sid)
  const e1 = rel(db, sid, 1, 1); onBox(db, e1); markFileDone(e1, 0)
  rel(db, sid, 1, 2, { dead: T })
  const pack = rel(db, sid, 1, null, { pack: 1, seeders: 30 }); onBox(db, pack)
  for (const [idx, ep] of [[0, 1], [1, 2]]) db.prepare('INSERT INTO pack_files (torrent_id, idx, path, size, season, episode, episode_end) VALUES (?,?,?,?,1,?,?)').run(pack, idx, `Show.S01E0${ep}.mkv`, 1, ep, ep)
  catalogChanged()
  assert.equal(seasonsOf(sid)?.get(1), 'pack')
  const of = () => buildEpisodes(sid, u).map((e) => [e.label, e.torrentId])
  assert.deepEqual(of(), [['S01E01', e1], ['S01E02', pack]])
  markFileDone(pack, 0) // the pack's own E01 has arrived
  assert.deepEqual(of(), [['S01E01', pack], ['S01E02', pack]])
})
