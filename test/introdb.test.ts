// TheIntroDB (src/introdb.ts): what a GET /v4/media answer means to the player, and how a file's episode is named to it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'flix-introdb-'))
process.env.DB_PATH = join(tmp, 'flix.db')
process.env.DATA_DIR = join(tmp, 'data')
process.env.LOG_LEVEL = 'silent'

const { parseIntroDb, mediaQuery } = await import('../src/introdb.ts')

test('an answer with an intro and open-ended credits', () => {
  const r = parseIntroDb({ tvdb_id: 121361, type: 'tv', intro: [{ start_ms: 435985, end_ms: 535607 }], credits: [{ start_ms: 3629912, end_ms: null }] }, 3700)
  assert.deepEqual(r, { intro: { start: 435.985, end: 535.607 }, recap: null, creditsAt: 3629.912 })
})

test('a missing intro start is the top of the file; a recap is read too', () => {
  const r = parseIntroDb({ intro: [{ start_ms: null, end_ms: 23000 }], recap: [{ start_ms: 25000, end_ms: 134000 }] }, 2700)
  assert.deepEqual(r, { intro: { start: 0, end: 23 }, recap: { start: 25, end: 134 }, creditsAt: null })
})

test('with a scene after the credits, "Up next" goes with the first credits', () => {
  const r = parseIntroDb({ credits: [{ start_ms: 6408000, end_ms: null }, { start_ms: 5801777, end_ms: 6371111 }] }, 7200)
  assert.equal(r?.creditsAt, 5801.777)
})

test('nothing usable is no answer, so the box falls back on its own guess', () => {
  assert.equal(parseIntroDb({ intro: [{ start_ms: 5000, end_ms: null }], credits: [] }, 2700), null)
  assert.equal(parseIntroDb({ error: 'no submissions for this media' }, 2700), null)
  assert.equal(parseIntroDb(null, 2700), null)
})

test('the episode comes from the file name in a pack, and TVDB is preferred over IMDb', () => {
  const q = mediaQuery({ tvdb_id: 81189, imdb_id: 'tt0903747', season: 1, episode: null, is_pack: 1 }, 'Show.S02/Show.S02E05.1080p.mkv', 2820.5)
  assert.equal(q?.toString(), 'tvdb_id=81189&season=2&episode=5&duration_ms=2820500')
  const i = mediaQuery({ tvdb_id: null, imdb_id: 'tt0903747', season: 3, episode: 7, is_pack: 0 }, null, 0)
  assert.equal(i?.toString(), 'imdb_id=tt0903747&season=3&episode=7')
  assert.equal(mediaQuery({ tvdb_id: null, imdb_id: null, season: 1, episode: 1, is_pack: 0 }, null, 0), null)
  assert.equal(mediaQuery({ tvdb_id: 1, season: 1, episode: null, is_pack: 1 }, 'Show.Special.mkv', 0), null)
})
