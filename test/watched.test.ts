// When an episode counts as watched (src/server.ts watchedAt). It decides where "Resume" goes: marked watched too early,
// a viewer who stopped before the last scene was sent on to the next episode. Once the credits have begun, where they are
// known; otherwise only in the closing stretch the player itself takes for the credits -- never the old flat 92%.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'flix-watched-'))
process.env.DB_PATH = join(tmp, 'flix.db')
process.env.DATA_DIR = join(tmp, 'data')
process.env.DOWNLOAD_DIR = join(tmp, 'downloads')
process.env.LOG_LEVEL = 'silent'
delete process.env.WATCHED_THRESHOLD

const { app } = await import('../src/server.ts')
const { db, now } = await import('../src/db.ts')
const { createUser, newSession } = await import('../src/auth.ts')
const { saveSegments } = await import('../src/segments.ts')
after(async () => { await app.close() })

const me = createUser('Viewer', 'a password', true)
const cookie = `flix_session=${newSession(me.id)}`
const progress = (t: number, position: number, duration: number) => app.inject({ method: 'POST', url: '/api/progress', headers: { cookie, 'content-type': 'application/json' }, payload: JSON.stringify({ torrentId: t, fileIndex: 0, position, duration, ended: false }) })
const watched = (t: number) => !!(db.prepare('SELECT watched_at FROM interests WHERE user_id = ? AND torrent_id = ?').get(me.id, t) as any)?.watched_at
const rel = db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, label, season, episode, episode_end, is_pack, resolution, codec, seeders, info_hash, fetched_at)
  VALUES (?, 1, 'Show', 'G', ?, 1, ?, ?, 0, '1080p', 'H.264', 5, ?, 0)`)
function episode(t: number) {
  rel.run(t, `S01E0${t % 10}`, t % 10, t % 10, `h${t}`)
  db.prepare('INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run(me.id, t, now(), now())
}

test('with nothing known, 92% of a 45-minute episode is not watched: only its last minute is', async () => {
  episode(101)
  await progress(101, 2484, 2700) // 92%, with 3.6 minutes left
  assert.equal(watched(101), false, 'the last scene is still to come')
  await progress(101, 2645, 2700)
  assert.equal(watched(101), true, 'in the closing minute')
})

test('where the credits are known, the episode is watched once they begin, and not before', async () => {
  episode(102)
  saveSegments(102, 0, { intro: null, creditsAt: 2550, partners: 2, duration: 2700 })
  await progress(102, 2500, 2700)
  assert.equal(watched(102), false)
  await progress(102, 2551, 2700)
  assert.equal(watched(102), true, 'two and a half minutes of credits are not story')
})

test('a short episode is still watched at its end', async () => {
  episode(103)
  await progress(103, 1318, 1320)
  assert.equal(watched(103), true)
})
