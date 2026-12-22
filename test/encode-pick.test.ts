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
fs.writeFileSync(join(dir, 'ffmpeg'), `#!/bin/sh\necho "$*" >> '${tries}'\nsleep 0.3\nexit 0\n`, { mode: 0o755 })
process.env.PATH = `${dir}:${process.env.PATH}`
const real = fs.existsSync
fs.existsSync = (p) => String(p).startsWith('/dev/dri') || real(p)
syncBuiltinESMExports()

const { pickEncoder, resetEncoder, videoEncode, encoderStatus } = await import('../src/encode.ts')
const { config } = await import('../src/config.ts')
/** The encoder probes run: each is a tiny encode of a test picture straight into the hardware encoder. The decode probes
    that follow a passing rung (a sample made on the CPU, then decoded on the GPU) are counted apart. */
const runs = () => (real(tries) ? fs.readFileSync(tries, 'utf8').trim().split('\n') : [])
const tried = () => runs().filter((l) => /lavfi/.test(l) && /h264_(qsv|vaapi)/.test(l)).length

test('two conversions that start together both get the GPU, and it is tried once', async () => {
  config.transcode.hardware = true
  resetEncoder()
  const [a, b] = await Promise.all([videoEncode(720, 24), videoEncode(720, 24)])
  assert.equal(a.encoder, 'h264_qsv')
  assert.equal(b.encoder, 'h264_qsv', 'the second is not sent to the CPU because the first is still looking')
  assert.deepEqual(b.codecArgs, a.codecArgs, 'and it opens the session that was tried')
  assert.equal(tried(), 1, 'one look, shared')
  // The GPU's decoder is proved the same way, once, for H.264 and HEVC: a sample made on the CPU, then decoded on the GPU
  // straight into the encode that was chosen (I3). Both pass here, so both are used.
  assert.equal(runs().filter((l) => /-hwaccel qsv/.test(l)).length, 2, 'each codec decoded once, by the shared look')
  assert.deepEqual((await encoderStatus()).hwDecode, ['h264', 'hevc'])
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
