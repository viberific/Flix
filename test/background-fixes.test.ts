// Background media work: online subtitles out of a zip, the downloaded-subtitle sweep, and how long a subtitle sync may
// read for. Pure or nearly: unzip is the one outside program, and its test is skipped without it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'flix-background-'))
process.env.DB_PATH = ':memory:'
process.env.DATA_DIR = dir
process.env.LOG_LEVEL = 'silent'

const { pickZipMember, unzipSubtitle, sweepOnlineSubs } = await import('../src/onlinesubs.ts')
const { speechTimeoutMs, syncMayStart, noteSyncFailed } = await import('../src/subsync.ts')

let hasZip = true
try { execFileSync('zip', ['-v'], { stdio: 'ignore' }); execFileSync('unzip', ['-v'], { stdio: 'ignore' }) } catch { hasZip = false }

// B101: `unzip -p` with patterns piped every match, so a normal and an SDH subtitle came out as one jumbled file.
test('one subtitle is picked out of a zip: a plain one before one for the hard of hearing, in any case', () => {
  assert.equal(pickZipMember(['Show.S01E01.SDH.srt', 'Show.S01E01.srt']), 'Show.S01E01.srt')
  assert.equal(pickZipMember(['readme.txt', 'Subs/SHOW.S01E01.SRT']), 'Subs/SHOW.S01E01.SRT', 'upper-case extensions count')
  assert.equal(pickZipMember(['CD1/a.srt', 'CD2/b.srt']), 'CD1/a.srt')
  assert.equal(pickZipMember(['only.hi.srt']), 'only.hi.srt', 'an SDH one when it is all there is')
  assert.equal(pickZipMember(['a.nfo', 'dir/']), null)
})

test('the zip gives back exactly the one member, whatever characters its name has', { skip: hasZip ? false : 'needs zip and unzip' }, async () => {
  const z = join(dir, 'z')
  mkdirSync(z)
  writeFileSync(join(z, 'Show [CD1] *a?.SRT'), '1\n00:00:01,000 --> 00:00:02,000\nplain\n')
  writeFileSync(join(z, 'Show.SDH.srt'), '1\n00:00:01,000 --> 00:00:02,000\n[MUSIC]\n')
  execFileSync('zip', ['-q', join(dir, 'subs.zip'), 'Show [CD1] *a?.SRT', 'Show.SDH.srt'], { cwd: z })
  const out = String(await unzipSubtitle(readFileSync(join(dir, 'subs.zip')), join(dir, 'tmp.zip')))
  assert.match(out, /plain/)
  assert.doesNotMatch(out, /MUSIC/, 'not the second file run on after the first')
  assert.equal(existsSync(join(dir, 'tmp.zip')), false, 'the temporary copy is removed')
})

// I55: downloaded subtitles piled up in data/subs for ever.
test('downloaded subtitles nobody has used in two months are swept, at most once a day', async () => {
  const subs = join(dir, 'subs')
  mkdirSync(subs, { recursive: true })
  writeFileSync(join(subs, 'old.srt'), 'x')
  writeFileSync(join(subs, 'new.srt'), 'y')
  const long = new Date(Date.now() - 90 * 86400_000)
  utimesSync(join(subs, 'old.srt'), long, long)
  assert.equal(await sweepOnlineSubs(subs), 1)
  assert.equal(existsSync(join(subs, 'old.srt')), false)
  assert.equal(existsSync(join(subs, 'new.srt')), true)
  utimesSync(join(subs, 'new.srt'), long, long)
  assert.equal(await sweepOnlineSubs(subs), 0, 'not again the same day')
})

// I53: a flat six minutes timed a film out every hour, for ever.
test('a subtitle sync may read as long as the film needs, and gives up after two failed reads', () => {
  assert.equal(speechTimeoutMs(45 * 60), 6 * 60_000, 'an episode keeps the six minutes')
  assert.ok(speechTimeoutMs(2 * 3600) > 12 * 60_000, 'a two-hour film gets longer')
  const id = '1:0:embedded:0'
  assert.equal(syncMayStart(id), true)
  noteSyncFailed(id)
  assert.equal(syncMayStart(id), false, 'not straight away')
  assert.equal(syncMayStart(id, Date.now() + 2 * 3600_000), true, 'an hour later, once more')
  noteSyncFailed(id)
  assert.equal(syncMayStart(id, Date.now() + 48 * 3600_000), false, 'after the second failure, not again')
})
