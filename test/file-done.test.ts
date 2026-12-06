import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DB_PATH = ':memory:'
const { db } = await import('../src/db.ts')
const { markFileDone, fileWasDone, forgetFileDone } = await import('../src/wanted.ts')

test('a file seen complete stays "on the box" while its torrent does, whatever the engine says later', () => {
  db.prepare(`INSERT INTO releases (torrent_id, series, group_name, info_hash, fetched_at) VALUES (77, 'Show', 'G', 'abc', 0)`).run()
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (77, 'abc', 'active', 0)`).run()
  assert.equal(fileWasDone(77, 2), false)
  markFileDone(77, 2)
  assert.equal(fileWasDone(77, 2), true)
  forgetFileDone(77, 2) // trimmed out of its pack
  assert.equal(fileWasDone(77, 2), false)
  markFileDone(77, 2)
  db.prepare(`UPDATE downloads SET state = 'removed' WHERE torrent_id = 77`).run()
  assert.equal(fileWasDone(77, 2), false, 'a removed torrent forgets its finished files')
  db.prepare(`UPDATE downloads SET state = 'active' WHERE torrent_id = 77`).run()
  assert.equal(fileWasDone(77, 2), false, 'and added again, it has to finish them again')
})
