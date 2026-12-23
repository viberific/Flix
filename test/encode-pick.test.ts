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
// A file named fail-<word> next to it makes every run whose arguments hold that word fail: a GPU without a tone-map, or an
// ffmpeg without libx265.
fs.writeFileSync(join(dir, 'ffmpeg'), `#!/bin/sh\necho "$*" >> '${tries}'\nfor f in '${dir}'/fail-*; do [ -e "$f" ] || continue; w=\${f##*/fail-}; case "$*" in *"$w"*) exit 1;; esac; done\nsleep 0.3\nexit 0\n`, { mode: 0o755 })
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
  assert.equal(runs().filter((l) => /-hwaccel qsv/.test(l) && !/tonemap/.test(l)).length, 2, 'each codec decoded once, by the shared look')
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

// I3: HDR is tone-mapped on the GPU only when a startup probe has put a real HDR10 sample through the whole chain.
const { videoEncode: ve } = await import('../src/encode.ts')
const hdr = { scale: { w: 1920, h: 1080 }, scaleExpr: 'scale=-2:1080', codec: 'hevc', pixFmt: 'yuv420p10le', toneMap: { kind: 'pq' as const, cpu: 'zscale=t=linear' } }
const fresh = async () => { fs.rmSync(tries, { force: true }); config.transcode.hardware = true; resetEncoder(); await pickEncoder() }

test('the tone-map probe makes an HDR10 sample and runs the conversion\'s own chain on it; passing, HDR goes to the GPU', async () => {
  await fresh()
  const made = runs().filter((l) => /libx265/.test(l) && /yuv420p10le/.test(l))
  assert.equal(made.length, 1, 'one HDR10 sample made')
  assert.match(made[0], /smpte2084/); assert.match(made[0], /bt2020/); assert.match(made[0], /master-display/)
  const sample = made[0].split(' ').pop()!
  const probe = runs().filter((l) => /tonemap=1/.test(l))
  assert.equal(probe.length, 1, 'and put through the GPU chain once')
  assert.ok(probe[0].includes(`-i ${sample}`), 'the sample that was just made')
  assert.equal((await encoderStatus()).hdrToneMap, true)
  const e = await ve(1080, 24, hdr, 4)
  assert.equal(e.gpuToneMap, true)
  assert.doesNotMatch(e.filterArgs.join(' '), /zscale/)
  assert.equal(fs.existsSync(sample), false, 'the sample is not left behind')
})

test('a GPU that fails the tone-map probe keeps HDR on the CPU chain, and the rest of the GPU is still used', async () => {
  fs.writeFileSync(join(dir, 'fail-tonemap=1'), '')
  try {
    await fresh()
    assert.equal(runs().filter((l) => /libx265/.test(l) && /yuv420p10le/.test(l)).length, 1, 'the sample was made')
    assert.equal(runs().filter((l) => /tonemap=1/.test(l)).length, 1, 'and the probe ran on it, and failed')
    assert.equal((await encoderStatus()).hdrToneMap, false)
    assert.equal(await pickEncoder(), 'h264_qsv', 'the encoder itself still passed')
    const e = await ve(1080, 24, hdr, 4)
    assert.ok(!e.gpuToneMap && !e.inputArgs.includes('-hwaccel'), 'decoded on the CPU')
    assert.match(e.filterArgs.join(' '), /zscale=t=linear/, 'and tone-mapped there, as before')
  } finally { fs.rmSync(join(dir, 'fail-tonemap=1'), { force: true }) }
})

test('an ffmpeg that cannot make the HDR sample (no libx265) never runs the tone-map probe and keeps HDR on the CPU', async () => {
  fs.writeFileSync(join(dir, 'fail-libx265'), '')
  try {
    await fresh()
    assert.deepEqual(runs().filter((l) => /tonemap=1|tonemap_vaapi/.test(l)), [], 'nothing to prove it on: not tried')
    assert.equal((await encoderStatus()).hdrToneMap, false)
    assert.equal((await ve(1080, 24, hdr, 4)).gpuToneMap, undefined)
  } finally { fs.rmSync(join(dir, 'fail-libx265'), { force: true }); config.transcode.hardware = false; resetEncoder() }
})
