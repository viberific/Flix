// The sound track /info picks when the player names none and says which language it prefers ("al"). The player used to
// take the first track, then throw that answer away -- and any conversion it had started -- and ask again for the track
// in its language: two asks for nearly every anime episode, whose first track is Japanese and the English dub second.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'flix-audio-pick-'))
process.env.DB_PATH = join(tmp, 'flix.db')
process.env.DATA_DIR = join(tmp, 'data')
process.env.DOWNLOAD_DIR = join(tmp, 'downloads')
process.env.LOG_LEVEL = 'silent'

const { app, preferredAudio } = await import('../src/server.ts')
after(async () => { await app.close() })

const tr = (lang: string, label = '', dflt = false) => ({ lang, label, default: dflt })

test('the dub in the preferred language, however the file spells it', () => {
  assert.equal(preferredAudio([tr('jpn', 'Japanese'), tr('eng', 'English')], 'eng'), 1)
  assert.equal(preferredAudio([tr('ja'), tr('en')], 'eng'), 1)
  assert.equal(preferredAudio([tr('jpn'), tr('English')], 'en'), 1)
})

test('the first track when it already is that language, or when none is', () => {
  assert.equal(preferredAudio([tr('eng'), tr('jpn')], 'eng'), 0)
  assert.equal(preferredAudio([tr('jpn'), tr('kor')], 'eng'), 0)
  assert.equal(preferredAudio([], 'eng'), 0)
  assert.equal(preferredAudio(undefined, 'eng'), 0)
  assert.equal(preferredAudio([tr('jpn'), tr('eng')], undefined), 0, 'no language asked for: the file decides, as before')
})

test('never a commentary over the programme, and the default among several', () => {
  assert.equal(preferredAudio([tr('jpn'), tr('eng', 'English · Commentary'), tr('eng', 'English')], 'eng'), 2)
  assert.equal(preferredAudio([tr('jpn'), tr('eng', 'Commentary')], 'eng'), 0)
  assert.equal(preferredAudio([tr('jpn'), tr('eng', 'English 2.0'), tr('eng', 'English 5.1', true)], 'eng'), 2)
})
