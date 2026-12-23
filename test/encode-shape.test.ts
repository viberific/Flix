// The 0.3.100 bug was a mismatch, not a wrong flag: the probe ladder chose a session with `-low_power 1` (low-power
// Quick Sync, VDEnc) and then handed the conversion's hwupload + vpp_qsv filter chain to an h264_qsv session opened
// without it. Every real encode on the box then failed to open -- "Current resolution is unsupported", "Current pixel
// format is unsupported" -- and the app retried on libx264, so the settings page said hardware and the process cmdline
// said nothing of the kind. Twice in the box's log, at boot and again on the next attempt.
//
// So the rule this file holds is not "the flag is present": it is that the flags and the filter chain a REAL conversion
// builds agree with the rung that chose them, for every rung of the ladder, with no GPU and no ffmpeg in sight.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DATA_DIR ??= mkdtempSync(join(tmpdir(), 'flix-shape-'))
process.env.DB_PATH ??= ':memory:'

const { probePlan, videoEncode, useCapsForTest, resetEncoder, hwEncodeParts, encodeShape } = await import('../src/encode.ts')

/** `['-vf', 'a,b,c']` -> 'a,b,c', or '' when the plan carries no filter chain. */
const chainOf = (filterArgs: string[]) => (filterArgs[0] === '-vf' ? filterArgs[1] : '')

/** The real conversion a rung would produce: 720p target, the resize as both pixels and an expression, 4 s keyframes. */
async function encodeFor(rung: { encoder: string; lowPower: boolean; gpuScale: boolean; rated: boolean }) {
  useCapsForTest(rung.encoder as any, { encoder: rung.encoder as any, lowPower: rung.lowPower, gpuScale: rung.gpuScale, rated: rung.rated })
  return videoEncode(720, 24, { scale: { w: 1280, h: 720 }, scaleExpr: 'scale=1280:720' }, 4)
}

test('every rung of the ladder is internally consistent: what it uploads, it can also drive', () => {
  for (const rung of probePlan()) {
    const args = rung.args
    const lowPower = args.includes('-low_power')
    const uploads = args.includes('-vf') && /hwupload/.test(args[args.indexOf('-vf') + 1])
    if (rung.encoder === 'h264_qsv' && uploads) {
      assert.ok(lowPower, `${rung.encoder} rung uploads frames without -low_power: ${args.join(' ')}`)
    }
    assert.equal(lowPower, rung.lowPower, 'the rung reports the low-power mode its args ask for')
    assert.equal(/vpp_qsv|scale_vaapi/.test(args.join(' ')), rung.gpuScale, 'the rung scales on the GPU exactly when it says so')
    if (rung.encoder === 'h264_qsv' && lowPower) {
      assert.ok(args.includes('-b:v') && !args.includes('-global_quality'), 'low-power Quick Sync is rate-driven, never ICQ')
    }
  }
})

test('the conversion built from a rung has the same session shape as the rung that passed', async () => {
  for (const rung of probePlan()) {
    const plan = await encodeFor(rung)
    const chain = chainOf(plan.filterArgs)
    const lowPower = plan.codecArgs.includes('-low_power')
    const uploads = /hwupload/.test(chain)
    const rungLowPower = rung.args.includes('-low_power')
    assert.equal(plan.encoder, rung.encoder)
    assert.equal(lowPower, rungLowPower, `${rung.encoder}: the conversion must open the session the probe proved (rung low-power=${rungLowPower})`)
    // VAAPI always uploads (a vaapi encoder needs frames on the device even when the CPU did the resize); Quick Sync
    // uploads only for the VPP scale, which is the pair this bug was about.
    assert.equal(uploads, rung.gpuScale || rung.encoder === 'h264_vaapi', `${rung.encoder}: frames are uploaded exactly when the rung does`)
    assert.equal(/vpp_qsv|scale_vaapi/.test(chain), rung.gpuScale, `${rung.encoder}: the GPU scaler is in the chain exactly when the rung has it`)
    if (rung.encoder === 'h264_qsv' && uploads) {
      // The 0.3.100 failure, as one line: an uploaded frame and a low-power session go together or not at all.
      assert.ok(lowPower, `an h264_qsv conversion uploads frames without -low_power, which is the box's bug: ${plan.codecArgs.join(' ')}`)
    }
    // The device has to be named before the input whenever frames are uploaded, or ffmpeg rejects the chain outright.
    assert.equal(plan.inputArgs.includes('-init_hw_device'), plan.encoder === 'h264_qsv' && uploads)
    assert.equal(plan.inputArgs.includes('-vaapi_device'), plan.encoder === 'h264_vaapi')
    assert.ok(plan.codecArgs.some((a) => a.startsWith('expr:gte(t,n_forced*4)')), 'keyframes still land every segment')
  }
})

test('no plan for Quick Sync ever scales on the GPU without the low-power session it was probed with', async () => {
  // The same bug wearing a different hat: caps that claim a GPU resize but no low-power mode. The resize falls back to
  // the CPU rather than being asked of a session that will not take an uploaded, scaled frame.
  const shape = encodeShape('h264_qsv', { lowPower: false, gpuScale: true, rated: false })
  assert.deepEqual(shape, { lowPower: false, gpuScale: false, rated: false })
  const parts = hwEncodeParts('h264_qsv', shape, { capped: false, rate: '3500k', buf: '7000k', quality: 22, scale: { w: 1280, h: 720 }, scaleExpr: 'scale=1280:720', seg: 4 })
  assert.equal(/hwupload|vpp_qsv/.test(parts.filterArgs.join(' ')), false, 'no GPU upload on a session that cannot take it')
  assert.equal(parts.inputArgs.length, 0, 'and no qsv device arguments for a chain that uploads nothing')
  assert.ok(parts.filterArgs[1].startsWith('scale=1280:720'), 'the resize still happens, on the CPU')

  // VAAPI has no low-power mode: its GPU scale is the path it was probed with, and must survive.
  assert.equal(encodeShape('h264_vaapi', { lowPower: false, gpuScale: true, rated: true }).gpuScale, true)
})

test('the low-power flag is what the encoder is opened with, not just what it was probed with', async () => {
  resetEncoder()
  const plan = await encodeFor({ encoder: 'h264_qsv', lowPower: true, gpuScale: true, rated: false })
  assert.deepEqual(plan.codecArgs.slice(0, 4), ['-c:v', 'h264_qsv', '-low_power', '1'])
  assert.match(chainOf(plan.filterArgs), /hwupload=extra_hw_frames=64/, 'the upload the low-power session was chosen for')
  assert.ok(plan.inputArgs.includes('-filter_hw_device'), 'vpp_qsv needs the device named before the input')
})

test('a hardware conversion never walks away from the caps without saying so', async () => {
  // Not a shape the ladder produces any more, but if one ever gets in, the CPU resize is logged rather than silent.
  resetEncoder()
  const plan = await encodeFor({ encoder: 'h264_qsv', lowPower: false, gpuScale: true, rated: false })
  assert.equal(/hwupload/.test(chainOf(plan.filterArgs)), false)
  assert.equal(plan.codecArgs.includes('-low_power'), false)
})

// I3: the GPU decodes a source only where the startup probe proved that codec, and never under a software filter.
test('a source the probe proved is decoded on the GPU, straight into the resize; anything else keeps the CPU decoder', async () => {
  for (const encoder of ['h264_qsv', 'h264_vaapi'] as const) {
    resetEncoder()
    useCapsForTest(encoder, { encoder, lowPower: encoder === 'h264_qsv', gpuScale: true, rated: encoder === 'h264_vaapi', decode: ['h264'] })
    const gpu = await videoEncode(720, 24, { scale: { w: 1280, h: 720 }, scaleExpr: 'scale=1280:720', codec: 'h264', pixFmt: 'yuv420p' }, 4)
    assert.equal(gpu.hwDecode, true)
    assert.ok(gpu.inputArgs.includes('-hwaccel') && gpu.inputArgs.includes('-hwaccel_output_format'), `${encoder}: decoded on the GPU`)
    assert.match(chainOf(gpu.filterArgs), encoder === 'h264_qsv' ? /^vpp_qsv=w=1280:h=720:format=nv12$/ : /^scale_vaapi=w=1280:h=720:format=nv12$/)
    assert.equal(/hwupload/.test(chainOf(gpu.filterArgs)), false, 'nothing is uploaded: the frames never left the GPU')
    const cases: [string, { codec: string; pixFmt: string; filters?: string[] }][] = [
      ['a codec the probe did not prove', { codec: 'hevc', pixFmt: 'yuv420p' }],
      ['a 10-bit source', { codec: 'h264', pixFmt: 'yuv420p10le' }],
      ['a software filter in the chain', { codec: 'h264', pixFmt: 'yuv420p', filters: ['tonemap'] }],
    ]
    for (const [why, opts] of cases) {
      const cpu = await videoEncode(720, 24, { scale: { w: 1280, h: 720 }, scaleExpr: 'scale=1280:720', ...opts }, 4)
      assert.equal(cpu.inputArgs.includes('-hwaccel'), false, `${encoder}: ${why} is decoded on the CPU`)
    }
  }
  resetEncoder()
})

test('the decoder probe runs the same chain a conversion builds', async () => {
  const { decodeProbeArgs } = await import('../src/encode.ts')
  const args = decodeProbeArgs({ encoder: 'h264_qsv', lowPower: true, gpuScale: true, rated: false }, '/tmp/sample.mkv')
  assert.deepEqual(args.slice(args.indexOf('-i') - 6, args.indexOf('-i')), ['-hwaccel', 'qsv', '-hwaccel_device', 'qsv', '-hwaccel_output_format', 'qsv'])
  assert.ok(args.includes('-low_power'), 'the session the encode probe proved')
})

// B45: the profile is stepped down only on timings that measure the encoder.
test('a slow run steps the CPU profile down, but not a short run, and never a hardware encode', async () => {
  const { notePace, encoderStatus } = await import('../src/encode.ts')
  const { config } = await import('../src/config.ts')
  config.transcode.profile = 'balanced'
  resetEncoder()
  useCapsForTest('h264_qsv', { encoder: 'h264_qsv', lowPower: true, gpuScale: true, rated: false })
  notePace('segment', 60_000, 40_000, 'h264_qsv') // slower than real time, on the GPU: the bitrate would only drop
  assert.equal((await encoderStatus()).profile, 'balanced')
  notePace('segment', 8_000, 4_000, 'libx264') // one piece: mostly ffmpeg starting up
  assert.equal((await encoderStatus()).profile, 'balanced')
  notePace('segment', 60_000, 40_000, 'libx264')
  assert.equal((await encoderStatus()).profile, 'economy', 'a real run that fell behind on the CPU')
  await (await import('../src/encode.ts')).encoderInfo().then((i) => i.retest()).catch(() => {})
  resetEncoder()
})

// B94: one odd file, or a run stopped on purpose, no longer sends every later conversion to the CPU.
test('a hardware failure on one file sends that file to the CPU, and only several files take the GPU away', async () => {
  const { hardwareFailedOn, pickEncoder } = await import('../src/encode.ts')
  resetEncoder()
  useCapsForTest('h264_qsv', { encoder: 'h264_qsv', lowPower: true, gpuScale: true, rated: false })
  const cpu = await videoEncode(720, 24, { cpu: true }, 4)
  assert.equal(cpu.encoder, 'libx264', 'the file that failed is converted on the CPU')
  hardwareFailedOn('1:0', 'Error while opening encoder for output stream')
  hardwareFailedOn('2:0', 'Error while opening encoder for output stream')
  assert.equal(await pickEncoder(), 'h264_qsv', 'two files are two odd files')
  hardwareFailedOn('3:0', 'Error while opening encoder for output stream')
  assert.equal(await pickEncoder(), 'libx264', 'three files are the hardware')
  resetEncoder()
})

// I3: HDR is tone-mapped on the GPU only where the startup probe proved it, for the source the probe used; anywhere else the
// CPU chain is exactly what it was.
const TONEMAP_CPU = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=mobius:desat=2,zscale=t=bt709:m=bt709:r=tv,format=yuv420p'
const hdr10 = { scale: { w: 1920, h: 1080 }, scaleExpr: 'scale=-2:1080', codec: 'hevc', pixFmt: 'yuv420p10le', toneMap: { kind: 'pq' as const, cpu: TONEMAP_CPU } }

test('an HDR10 source is decoded, resized, tone-mapped and encoded on the GPU where the probe proved it', async () => {
  for (const encoder of ['h264_qsv', 'h264_vaapi'] as const) {
    resetEncoder()
    useCapsForTest(encoder, { encoder, lowPower: encoder === 'h264_qsv', gpuScale: true, rated: encoder === 'h264_vaapi', decode: [], tonemap: true })
    const gpu = await videoEncode(1080, 24, hdr10, 4)
    assert.equal(gpu.gpuToneMap, true)
    assert.equal(gpu.hwDecode, true, 'the tone-map probe decoded the 10-bit HEVC itself, whatever the 8-bit decode probe said')
    assert.ok(gpu.inputArgs.includes('-hwaccel') && gpu.inputArgs.includes('-hwaccel_output_format'), `${encoder}: decoded on the GPU`)
    const chain = chainOf(gpu.filterArgs)
    assert.equal(chain, encoder === 'h264_qsv'
      ? 'vpp_qsv=w=1920:h=1080:format=nv12:tonemap=1'
      : 'scale_vaapi=w=1920:h=1080,tonemap_vaapi=format=nv12:t=bt709:m=bt709:p=bt709')
    assert.doesNotMatch(chain, /zscale|gbrpf32le|hwupload/, 'no float tone-map, and nothing goes back to the CPU')
    for (const [flag, v] of [['-color_primaries', 'bt709'], ['-color_trc', 'bt709'], ['-colorspace', 'bt709']]) {
      assert.equal(gpu.codecArgs[gpu.codecArgs.indexOf(flag) + 1], v, `${encoder}: the output is named SDR BT.709`)
    }
  }
  resetEncoder()
})

test('the tone-map probe runs exactly the chain an HDR conversion builds, on an HDR10 sample made for it', async () => {
  const { toneMapProbeArgs, hdrSampleArgs } = await import('../src/encode.ts')
  for (const rung of probePlan()) {
    const args = toneMapProbeArgs(rung, '/tmp/hdr.mkv')
    useCapsForTest(rung.encoder, { encoder: rung.encoder, lowPower: rung.lowPower, gpuScale: rung.gpuScale, rated: rung.rated, tonemap: true })
    const real = await videoEncode(720, 24, { ...hdr10, scale: { w: 320, h: 180 }, scaleExpr: 'scale=320:180' }, 0)
    // Same input flags, same filter chain, same codec flags: what passed at startup is what a conversion opens.
    assert.deepEqual(args.slice(4, args.indexOf('-i')), real.inputArgs)
    assert.deepEqual(args.slice(args.indexOf('-i') + 2, args.indexOf('-i') + 4), real.filterArgs, `${rung.encoder}: the probe's filter chain is the conversion's`)
    // The codec flags are the same flags; only the rate and quality values (the probe's tiny picture) differ.
    const flags = (xs: string[]) => xs.filter((x) => x.startsWith('-'))
    assert.deepEqual(flags(args.slice(args.indexOf('-i') + 4, args.indexOf('-f'))), flags(real.codecArgs), `${rung.encoder}: the probe opens the session the conversion opens`)
    assert.match(args.join(' '), /tonemap/)
  }
  resetEncoder()
  const sample = hdrSampleArgs('/tmp/s.mkv').join(' ')
  // HEVC Main 10, BT.2020, PQ, with the mastering display and light level metadata a real HDR10 file carries.
  for (const want of [/-c:v libx265/, /-pix_fmt yuv420p10le/, /transfer=smpte2084/, /colorprim=bt2020/, /master-display=/, /max-cll=/, /-color_trc smpte2084/]) assert.match(sample, want)
})

test('without the probe, or for a source the probe did not cover, HDR keeps the CPU chain exactly as before', async () => {
  // The old call: the CPU tone-map passed as a software filter after the resize. Every case below must build exactly that.
  const old = async () => videoEncode(1080, 24, { scale: hdr10.scale, scaleExpr: hdr10.scaleExpr, codec: 'hevc', pixFmt: 'yuv420p10le', filters: [TONEMAP_CPU] }, 4)
  for (const encoder of ['h264_qsv', 'h264_vaapi'] as const) {
    const caps = { encoder, lowPower: encoder === 'h264_qsv', gpuScale: true, rated: encoder === 'h264_vaapi', decode: ['h264', 'hevc'] }
    const cases: [string, boolean, object][] = [
      ['the probe failed', false, {}],
      ['an HLG source', true, { toneMap: { kind: 'hlg', cpu: TONEMAP_CPU } }],
      ['an 8-bit source', true, { pixFmt: 'yuv420p' }],
      ['an AV1 source', true, { codec: 'av1' }],
      ['another software filter in the chain', true, { filters: ['eq=gamma=1.1'] }],
    ]
    for (const [why, tonemap, change] of cases) {
      resetEncoder()
      useCapsForTest(encoder, { ...caps, tonemap })
      const got = await videoEncode(1080, 24, { ...hdr10, ...change }, 4)
      assert.ok(!got.gpuToneMap && !got.hwDecode, `${encoder}: ${why} stays on the CPU`)
      assert.equal(got.inputArgs.includes('-hwaccel'), false)
      assert.match(chainOf(got.filterArgs), /zscale=t=linear/, `${encoder}: ${why} gets the CPU tone-map`)
      if (!Object.keys(change).length || 'pixFmt' in change || 'codec' in change) {
        const was = await old()
        assert.deepEqual(got.filterArgs, was.filterArgs, `${encoder}: ${why}: the same chain as before`)
        assert.deepEqual(got.codecArgs, was.codecArgs); assert.deepEqual(got.inputArgs, was.inputArgs)
      }
    }
  }
  // The file that failed on the GPU goes to x264 with the CPU tone-map, as before.
  resetEncoder()
  useCapsForTest('h264_qsv', { encoder: 'h264_qsv', lowPower: true, gpuScale: true, rated: false, tonemap: true })
  const cpu = await videoEncode(1080, 24, { ...hdr10, cpu: true }, 4)
  assert.equal(cpu.encoder, 'libx264')
  assert.equal(chainOf(cpu.filterArgs), `scale=-2:1080,${TONEMAP_CPU}`)
  // No zscale in this ffmpeg and no GPU tone-map: passed through, as before.
  resetEncoder()
  useCapsForTest('libx264', null)
  assert.equal(chainOf((await videoEncode(1080, 24, { ...hdr10, toneMap: { kind: 'pq', cpu: null } }, 4)).filterArgs), 'scale=-2:1080')
  resetEncoder()
})
