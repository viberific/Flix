// "Shows that are already downloaded still sometimes show the start of the downloading screen." Taking a watched episode out
// of a season pack (packtrim.ts) deletes its file, and the engine's re-check then finds the pieces that ran across its edges
// broken: the episode after it, whole until then and maybe never opened, reads 99-point-something percent and "downloading"
// until those are fetched again. Flix took that for a first download. Seen with a real qBittorrent 4.6.3: E02 at 0.9839,
// torrent pausedDL, then forcedDL once E02 is played.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DB_PATH = ':memory:'
const { db, now } = await import('../src/db.ts')
const { qb } = await import('../src/qb.ts')
const { episodeOnBox, fileOnBox, fileWasDone, forgetEngineFiles, markFileDone, noteWholeFiles, trimmedPackWhole, withFileProgress } = await import('../src/wanted.ts')
const { fileInfo, readRange, bufferStatus, shortOnlyBeside } = await import('../src/streaming.ts')
const { whyKept, removeDownload, sweep } = await import('../src/retention.ts')
const { config } = await import('../src/config.ts')

// Three episodes of 1000 bytes in pieces of 40: E02 (1000-1999) starts exactly on a piece unless the first file is odd-sized.
const PIECE = 40, SIZES = [1010, 1000, 1000], names = SIZES.map((_, i) => `Show.S01/Show.S01E0${i + 1}.mkv`)
const dir = mkdtempSync(join(tmpdir(), 'flix-trim-')); mkdirSync(join(dir, 'Show.S01'))
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
const bytes = SIZES.map((n, i) => Buffer.alloc(n, 65 + i))
const offs = [0, 1010, 2010], pieceOf = (b: number) => Math.floor(b / PIECE)
const total = SIZES.reduce((a, b) => a + b)

let tid = 60000
/** A pack on the box that the engine describes as `states` (its pieces) and `prog` (its files). */
function pack(o: { trimmed?: number[]; done?: number[]; prog: number[]; missing?: number[]; state?: string }) {
  const id = ++tid, hash = String(id).padStart(40, 'a')
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, season, is_pack, info_hash, fetched_at, label) VALUES (?,?,'Show','G',1,1,?,0,'Season 1')`).run(id, id, hash)
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'active',?)`).run(id, hash, now() - 1e6)
  SIZES.forEach((n, i) => db.prepare('INSERT INTO pack_files (torrent_id, idx, path, size, season, episode, episode_end) VALUES (?,?,?,?,1,?,?)').run(id, i, names[i], n, i + 1, i + 1))
  for (const i of o.trimmed ?? []) db.prepare('INSERT INTO pack_trimmed (torrent_id, file_index, trimmed_at, bytes) VALUES (?,?,0,1)').run(id, i)
  for (const i of o.done ?? []) markFileDone(id, i)
  const states = Array.from({ length: Math.ceil(total / PIECE) }, (_, i) => (o.missing?.includes(i) ? 0 : 2))
  const files = SIZES.map((size, i) => ({ index: i, name: names[i], size, progress: o.prog[i], priority: o.trimmed?.includes(i) ? 0 : 1, piece_range: [pieceOf(offs[i]), pieceOf(offs[i] + size - 1)] as [number, number] }))
  Object.assign(qb as any, { files: async () => files.map((f) => ({ ...f })), pieceStates: async () => states, properties: async () => ({ piece_size: PIECE, save_path: dir }), info: async () => ({ hash, state: o.state ?? 'forcedDL', dlspeed: 0 }) })
  forgetEngineFiles()
  return { id, hash, files }
}
const bytesOf = async (r: AsyncIterable<Buffer>) => { const out: Buffer[] = []; for await (const c of r) out.push(c as Buffer); return Buffer.concat(out) }
const edge = pieceOf(offs[1]) // the piece E01 and E02 share

test('the episode next to a trimmed one is on the box, though nobody ever opened it', async () => {
  const p = pack({ trimmed: [0], prog: [0, 0.97, 1], missing: [...Array(edge + 1).keys()] })
  // trimPack notes every file of the pack as whole before it deletes anything (the pack was all here, or nothing is trimmed).
  noteWholeFiles(p.hash, p.files.map((f, i) => ({ ...f, progress: i === 0 ? 0 : 1 })))
  assert.equal(await episodeOnBox(p.id, 1), true, 'short of the shared piece only: not a first download')
  assert.equal(await episodeOnBox(p.id, 0), false, 'the trimmed one really has to be fetched again')
  const eps = await withFileProgress([0, 1, 2].map((i) => ({ torrentId: p.id, isPack: true, fileIndex: i, onServer: true })))
  assert.deepEqual(eps.map((e) => e.onServer), [false, true, true], 'the show page says the same')
})

test('a file still arriving is not noted as here, however little of it is missing (B30)', async () => {
  // E02 was trimmed and is now played again: it comes back front to back, and at 99.7% its own last bytes are still missing,
  // though all it is short of is a piece it shares with the trimmed E03.
  const p = pack({ trimmed: [2], prog: [1, 0.997, 0], missing: [pieceOf(offs[2])] })
  assert.equal(await episodeOnBox(p.id, 1), false, 'not on the box until the engine holds all of it')
  assert.equal(fileWasDone(p.id, 1), false, 'and not noted as here for good')
  assert.equal(trimmedPackWhole(p.id), false, 'so the pack is not whole either')
  const q = pack({ prog: [1, 0.999, 1] })
  noteWholeFiles(q.hash, q.files)
  assert.equal(fileWasDone(q.id, 1), false, '99.9% of an episode is not the episode')
  assert.equal(fileOnBox(q.id, { index: 1, progress: 0.999 }), false)
  assert.equal(fileOnBox(q.id, { index: 1, progress: 1 }), true)
  assert.equal(fileWasDone(q.id, 1), true, 'all of it: noted')
})

test('an episode missing more than a neighbour could have taken is still a download', async () => {
  assert.equal(await episodeOnBox(pack({ trimmed: [0], prog: [0, 0.6, 1] }).id, 1), false)
  assert.equal(await episodeOnBox(pack({ prog: [1, 0.97, 1] }).id, 1), false, 'nothing was trimmed: this pack is only just arriving')
})

test('it plays from the file at once, with nobody sharing the pack any more', async () => {
  writeFileSync(join(dir, names[1]), bytes[1]); writeFileSync(join(dir, names[2]), bytes[2])
  const p = pack({ trimmed: [0], done: [1, 2], prog: [0, 0.97, 1], missing: [...Array(edge + 1).keys()] })
  const fi = (await fileInfo(p.id, 1))!
  assert.equal(fi.file.progress, 1, 'all of its own bytes are in it')
  const got = await bytesOf(readRange(p.hash, dir, fi.file, 0, 99, AbortSignal.timeout(3000)))
  assert.ok(got.equals(bytes[1].subarray(0, 100)), 'read across the piece the engine calls missing')
  const s = (await bufferStatus(p.id, 1))!
  assert.equal(s.onBox, true); assert.equal(s.fileProgress, 1); assert.equal(s.bufferedPct, 100)
})

test('only a file that is really whole on disk is read that way', async () => {
  const missing = [...Array(edge + 1).keys()]
  writeFileSync(join(dir, names[1]), bytes[1].subarray(0, 500))
  assert.equal((await fileInfo(pack({ trimmed: [0], done: [1], prog: [0, 0.97, 1], missing }).id, 1))!.file.progress, 0.97, 'cut short on disk')
  writeFileSync(join(dir, names[1]), bytes[1])
  assert.equal((await fileInfo(pack({ trimmed: [0], done: [1], prog: [0, 0.9, 1], missing: [...missing, edge + 5] }).id, 1))!.file.progress, 0.9, 'a piece missing in the middle')
  assert.equal((await fileInfo(pack({ done: [1], prog: [1, 0.97, 1], missing: [edge] }).id, 1))!.file.progress, 0.97, 'nothing trimmed beside it')
  const off = new Map(offs.map((o, i) => [i, o])), all = SIZES.map((size, index) => ({ index, size })), st = (bad: number[]) => Array.from({ length: 76 }, (_, i) => (bad.includes(i) ? 0 : 2))
  assert.equal(shortOnlyBeside(all[1], all, new Set([0]), off, PIECE, st([edge])), true)
  assert.equal(shortOnlyBeside(all[1], all, new Set([0]), off, PIECE, st([pieceOf(1999)])), false, 'its far edge is not shared with the trimmed one')
})

test('a trimmed file is never noted as here, and a sample is not the episode', () => {
  const p = pack({ trimmed: [0], prog: [1, 1, 0.5] }) // the engine still says 100% of the deleted file until it has looked again
  noteWholeFiles(p.hash, p.files)
  assert.deepEqual([0, 1, 2].map((i) => fileWasDone(p.id, i)), [false, true, false])
  assert.equal(fileOnBox(p.id, { index: 1, progress: 0.2 }), true, 'seen whole: a re-check does not make it a download')
  const id = ++tid
  db.prepare(`INSERT INTO releases (torrent_id, series, group_name, is_pack, info_hash, fetched_at) VALUES (?,'Show','G',0,?,0)`).run(id, 'single' + id)
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'active',0)`).run(id, 'single' + id)
  noteWholeFiles('single' + id, [{ index: 0, name: 'extras/interview.mkv', size: 10, progress: 1 }, { index: 1, name: 'Show.S01E01.mkv', size: 1000, progress: 0.4 }])
  assert.equal(fileWasDone(id, 0) || fileWasDone(id, 1), false, 'only the extra arrived')
})

test('a trimmed pack is not "still downloading" for ever', () => {
  const p = pack({ trimmed: [0], done: [1, 2], prog: [0, 0.97, 1] })
  assert.equal(trimmedPackWhole(p.id), true)
  const t = { hash: p.hash, state: 'stoppedDL', progress: 0.99, amount_left: 30, size: 2000, total_size: total, downloaded: total, uploaded: total * 2, seeding_time: 1e7 } as any
  assert.ok(!whyKept(t, p.id).reasons.includes('still downloading'))
  assert.equal(trimmedPackWhole(pack({ trimmed: [0], done: [1], prog: [0, 1, 0.5] }).id), false, 'one that is still arriving is')
  assert.equal(trimmedPackWhole(pack({ done: [0, 1, 2], prog: [1, 1, 1] }).id), false, 'only a trimmed pack is read this way')
})

// Real qBittorrent, for a torrent whose files were there before it was added: downloaded=0 always, and progress=0 with everything
// "left" while it reads them back in (checkingResumeData, checkingDL) or cannot find their folder (then stalledDL).
test('a season that was never downloaded here is not deleted as empty while the engine checks it, or its folder is away', async () => {
  const p = pack({ done: [0, 1, 2], prog: [0, 0, 0] })
  const t = (o: any) => ({ hash: p.hash, name: 'Show', progress: 0, amount_left: total, size: total, total_size: total, downloaded: 0, uploaded: 0, seeding_time: 0, save_path: dir, ...o }) as any
  for (const state of ['checkingResumeData', 'checkingDL', 'checkingUP', 'moving', 'missingFiles', 'stalledDL']) assert.equal(whyKept(t({ state }), p.id).deletable, false, state)
  const removed: string[] = []; (qb as any).remove = async (h: string) => { removed.push(h) }
  ;(qb as any).info = async () => t({ state: 'checkingDL' })
  await assert.rejects(removeDownload(p.id, p.hash, 'test'), /still checking/)
  assert.deepEqual(removed, [])
  // One that truly never got a byte, and was never seen here, still goes.
  const id = ++tid
  db.prepare(`INSERT INTO releases (torrent_id, series, group_name, is_pack, info_hash, fetched_at) VALUES (?,'Show','G',0,?,0)`).run(id, 'dead' + id)
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (?,?,'active',0)`).run(id, 'dead' + id)
  assert.equal(whyKept(t({ state: 'stalledDL', hash: 'dead' + id }), id).deletable, true)
})

test('the sweep asks the engine once for all downloads, and notes the finished ones nobody opened', async () => {
  db.exec(`UPDATE downloads SET state = 'removed'`)
  const p = pack({ prog: [1, 1, 1] }), q = pack({ prog: [1, 1, 1] })
  let lists = 0, singles = 0
  const t = (hash: string) => ({ hash, name: 'Show', state: 'stalledUP', progress: 1, amount_left: 0, size: total, total_size: total, downloaded: total, uploaded: 0, seeding_time: 60, save_path: join(dir, 'elsewhere'), dlspeed: 0, tags: 'flix' }) as any
  ;(qb as any).listAll = async () => { lists++; return [t(p.hash.toUpperCase()), t(q.hash)] }
  ;(qb as any).info = async (h: string) => { singles++; return t(h) }
  const grace = config.sweepGraceSec; config.sweepGraceSec = 0
  try { assert.deepEqual(await sweep(), []) } finally { config.sweepGraceSec = grace }
  assert.equal(singles, 0, 'no download asked about on its own')
  assert.equal(lists, 1, 'one read of the list, shared with the folder sync (I14)')
  for (const x of [p, q]) assert.deepEqual([0, 1, 2].map((i) => fileWasDone(x.id, i)), [true, true, true])
})
