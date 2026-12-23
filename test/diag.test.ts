// Flix's own log is written off the event loop, a few hundred milliseconds later, except an error, which is written at once
// (I51); and what it keeps never holds a key, token or password from an address (B70).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'flix-diag-'))
process.env.DATA_DIR = dir
process.env.DB_PATH = ':memory:'
const { diag, diagAll, redact } = await import('../src/diag.ts')
const file = join(dir, 'logs', 'flix.log')
const lines = () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).msg) : [])

test('ordinary events are gathered and written together a moment later; an error at once, after what came before it', async () => {
  diag('stream', 'opened one')
  diag('stream', 'opened two')
  assert.deepEqual(lines(), [], 'nothing written on the spot')
  await new Promise((r) => setTimeout(r, 500))
  assert.deepEqual(lines(), ['opened one', 'opened two'])
  diag('stream', 'opened three')
  diag('server', 'crashed', {}, 'error')
  assert.deepEqual(lines().slice(-2), ['opened three', 'crashed'], 'an error is on disk before diag returns')
})

test('the log an admin downloads includes what was still waiting to be written', () => {
  diag('stream', 'just now')
  assert.ok(diagAll().includes('"just now"'))
})

test('keys, tokens, PINs and passwords in an address are taken out', () => {
  for (const u of ['/raw?k=abc123', '/x?token=abc123', '/x?a=1&password=abc123', '/x?pin=abc123', '/api/tv/abc123/x'])
    assert.ok(!redact(u).includes('abc123'), u)
  assert.equal(redact('/x?keep=1&q=abc'), '/x?keep=1&q=abc', 'other parameters stay')
})
