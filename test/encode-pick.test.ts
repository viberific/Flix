// Which encoder this box has is found out by trying it, which takes a moment. Two conversions that start together (an
// episode, and the next one being made ready) both ask, and the second used to be told "the CPU" because the first was
// still trying: it then ran on the CPU to its end, on a box whose GPU works.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = fs.mkdtempSync(join(tmpdir(), 'flix-pick-'))
process.env.DATA_DIR ??= dir
process.env.DB_PATH ??= ':memory:'
// An ffmpeg that says yes to everything, after a moment, and keeps count; and a GPU that is there.
const tries = join(dir, 'tries')
fs.writeFileSync(join(dir, 'ffmpeg'), `#!/bin/sh\necho x >> '${tries}'\nsleep 0.3\nexit 0\n`, { mode: 0o755 })
process.env.PATH = `${dir}:${process.env.PATH}`
const real = fs.existsSync
fs.existsSync = (p) => String(p).startsWith('/dev/dri') || real(p)
syncBuiltinESMExports()

const { pickEncoder, resetEncoder, videoEncode } = await import('../src/encode.ts')
const { config } = await import('../src/config.ts')
const tried = () => (real(tries) ? fs.readFileSync(tries, 'utf8').trim().split('\n').length : 0)

test('two conversions that start together both get the GPU, and it is tried once', async () => {
  config.transcode.hardware = true
  resetEncoder()
  const [a, b] = await Promise.all([videoEncode(720, 24), videoEncode(720, 24)])
  assert.equal(a.encoder, 'h264_qsv')
  assert.equal(b.encoder, 'h264_qsv', 'the second is not sent to the CPU because the first is still looking')
  assert.deepEqual(b.codecArgs, a.codecArgs, 'and it opens the session that was tried')
  assert.equal(tried(), 1, 'one look, shared')
})

test('switching the GPU off while it is still being tried is not undone by the answer', async () => {
  config.transcode.hardware = true
  resetEncoder()
  const early = pickEncoder()
  config.transcode.hardware = false
  resetEncoder()
  assert.equal(await pickEncoder(), 'libx264')
  await early
  assert.equal(await pickEncoder(), 'libx264', 'the late answer belongs to the old setting')
})
