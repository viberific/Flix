/**
 * What the encoder is allowed to do, and which encoder it is.
 *
 * The box Flix runs on is an Intel N95 (Alder Lake-N): four slow cores, Quick Sync on the integrated graphics, and the
 * container is given /dev/dri. Measured there with libx264 at 1080p24, one job on its own, speed relative to real time:
 *
 *   libx264 veryfast 3.56x   superfast 4.84x   ultrafast 8.51x      (720p is roughly double each)
 *
 * A single stream was never the problem. Two at once halve those numbers, and a third leaves them all behind real time,
 * which is what a hitch is: pieces arrive after the player needs them. So the profile defaults to a cheap one, the number
 * of jobs at once is capped, and the GPU's encoder is used when it is reachable.
 *
 * Two things had to be got right on this chip (measured 2026-10-31 on one 60 s 1080p->720p piece):
 *
 * 1. Low-power Quick Sync has no ICQ. Asking for -global_quality is what "parameters not supported by the QSV runtime"
 *    was, and it is why every probe failed and every conversion ran on the CPU. Low-power mode is bitrate-driven:
 *    -low_power 1 with -b:v works -- 14.7 s wall and ~30 s CPU against x264's 17.2 s and ~49 s.
 * 2. The 1080->720 resize was still on the CPU and dominated the cost of the piece. On the GPU (hwupload then vpp_qsv,
 *    which needs -init_hw_device qsv=qsv:hw -filter_hw_device qsv to be accepted at all) the scale stops costing cores.
 *
 * Everything here is measured, not guessed: `encoderInfo()` reports what was chosen and the mode it uses, and the
 * Settings page shows it so a wrong assumption is visible rather than silent. A probe that fails is never fatal: every
 * rung below it is tried, x264 is the floor, and a hardware encode that fails on a real file demotes itself to the CPU
 * rather than failing the transcode.
 */
import { spawn } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from './config.ts'
import { diag, hitch } from './diag.ts'

export type Encoder = 'h264_qsv' | 'h264_vaapi' | 'libx264'
export type ProfileName = 'economy' | 'balanced' | 'best'

/** Per 1080p job. Rates are capped so a cheap preset does not spend the saving on bitrate instead. */
const PROFILES: Record<ProfileName, { x264: string; crf: Record<number, number>; rate: Record<number, string>; buf: Record<number, string> }> = {
  // 4.8x real time at 1080p on its own: still ahead of the player with two jobs going.
  economy: { x264: 'superfast', crf: { 1080: 22, 720: 23, 480: 24 }, rate: { 1080: '5000k', 720: '3000k', 480: '1600k' }, buf: { 1080: '10000k', 720: '6000k', 480: '3200k' } },
  // 3.6x on its own, the old default: the best picture that still keeps up with a single stream.
  balanced: { x264: 'veryfast', crf: { 1080: 20, 720: 21, 480: 22 }, rate: { 1080: '6500k', 720: '3500k', 480: '1800k' }, buf: { 1080: '13000k', 720: '7000k', 480: '3600k' } },
  // For a bigger machine or a file being converted to keep: not expected to hold real time here.
  best: { x264: 'faster', crf: { 1080: 19, 720: 20, 480: 21 }, rate: { 1080: '8000k', 720: '4000k', 480: '2000k' }, buf: { 1080: '16000k', 720: '8000k', 480: '4000k' } },
}

/** The rung below this one, for the step-down when an encode is measured falling behind. */
const CHEAPER: Record<ProfileName, ProfileName | null> = { best: 'balanced', balanced: 'economy', economy: null }

const bucket = (height?: number) => ((height ?? 720) >= 1080 ? 1080 : (height ?? 720) >= 720 ? 720 : 480)

/** The profile in force. A step-down changes this for the rest of the process, never the saved setting. */
let runtimeProfile: ProfileName | null = null
const profileName = (): ProfileName => runtimeProfile ?? config.transcode.profile

const GPU_DEVICE = '/dev/dri/renderD128'
export const gpuPresent = () => existsSync(GPU_DEVICE) || existsSync('/dev/dri/card0')

/** What the encoder that was actually chosen can do, which decides the flags below. */
export interface HwCaps {
  encoder: Exclude<Encoder, 'libx264'>
  /** Quick Sync's low-power (VDEnc) mode: bitrate rate control only. It cannot do ICQ. */
  lowPower: boolean
  /** The resize runs on the GPU (vpp_qsv / scale_vaapi) rather than on the CPU. */
  gpuScale: boolean
  /** VAAPI: the firmware takes a bitrate target (VBR) instead of a fixed quantiser. */
  rated: boolean
  /** The source codecs the GPU was proved to decode straight into this encode (I3): nothing is decoded there unproved. */
  decode?: string[]
  /**
   * The GPU was proved to decode a 10-bit PQ (HDR10, BT.2020) HEVC sample, tone-map it to SDR BT.709 and encode it, all on
   * the device (I3). Without this an HDR source keeps the CPU chain: CPU decode, the float zscale tone-map, upload.
   */
  tonemap?: boolean
}

/** One rung worth trying at startup, and what it proves when it works. */
export interface ProbeStep extends HwCaps { args: string[] }

/**
 * The shape a hardware encode takes, as one thing rather than three loose booleans. 0.3.100 shipped with a probe that
 * asked for low-power Quick Sync and a real encode that did not, so the probe proved one session and the encode opened
 * another: "Current resolution is unsupported", "pixel format is unsupported", and a demotion to the CPU on every file.
 * The shape is derived once, here, and both ends of the ladder read it.
 */
export interface HwShape {
  lowPower: boolean
  gpuScale: boolean
  rated: boolean
}

/**
 * What a real encode may use, from what its probe proved. Two rules, and the second is the same bug wearing a hat:
 *
 *  1. Quick Sync in low-power (VDEnc) mode only takes the flags it was probed with. A probe that passed with
 *     -low_power 1 says nothing about a session opened without it.
 *  2. A GPU resize needs a session that will take an uploaded, vpp_qsv-scaled frame. No low-power means no such
 *     session on this ladder, so the resize goes back to the CPU rather than being asked of an encoder that refuses it.
 *
 * VAAPI is unaffected: it never has a low-power mode, and scale_vaapi is the upload path it was probed with.
 */
export function encodeShape(encoder: Exclude<Encoder, 'libx264'>, caps: Omit<HwCaps, 'encoder'>): HwShape {
  if (encoder !== 'h264_qsv') return { lowPower: false, gpuScale: caps.gpuScale, rated: caps.rated }
  return { lowPower: caps.lowPower, gpuScale: caps.gpuScale && caps.lowPower, rated: false }
}

/** A resize target in pixels, for the GPU to do. */
export interface EncodeTarget { w: number; h: number }

/**
 * The rungs to try, best first. Each is a real tiny encode (8 frames of 640x360, well under a second) of the exact flag
 * shape a conversion would use, so a probe that passes means the conversion passes:
 *
 *   1. Quick Sync low-power, bitrate, resize in VPP   -- what this box takes, and the fastest of them
 *   2. Quick Sync low-power, resize left to the CPU  -- an older chip whose VPP cannot scale an uploaded frame
 *   3. Quick Sync with ICQ (global_quality)          -- older Quick Sync: no low-power mode, but it does have ICQ
 *   4. VAAPI, VBR, resize in scale_vaapi             -- Quick Sync without the iHD/oneVPL runtime
 *   5. VAAPI, VBR, resize on the CPU
 *   6. VAAPI with a fixed quantiser                  -- when the HuC firmware will not take a bitrate target
 *
 * Exported so a test can hold the order and the flags still without an ffmpeg to run them on.
 */
export function probePlan(): ProbeStep[] {
  const src = (pre: string[] = []) => ['-hide_banner', '-loglevel', 'error', '-nostdin', ...pre, '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-frames:v', '8']
  const out = ['-f', 'null', '-']
  const q = 26
  // Each rung is a SHAPE; its ffmpeg args come from hwEncodeParts, the same builder a real conversion uses. That is the
  // whole point: a probe that is written out by hand can prove a session the encode never opens, which is what happened.
  const rung = (encoder: Exclude<Encoder, 'libx264'>, caps: Omit<HwCaps, 'encoder'>): ProbeStep => {
    // The rung REPORTS the shape its args were built from, not the one it wished for, so what pickEncoder stores can never
    // be wider than what the probe proved.
    const shape = encodeShape(encoder, caps)
    const parts = hwEncodeParts(encoder, shape, { capped: false, rate: '1000k', buf: '2000k', quality: q, scale: { w: 320, h: 180 }, scaleExpr: 'scale=320:180', seg: 0 })
    return { encoder, ...shape, args: [...src(parts.inputArgs), ...parts.filterArgs, ...parts.codecArgs, ...out] }
  }
  return [
    rung('h264_qsv', { lowPower: true, gpuScale: true, rated: false }),
    rung('h264_qsv', { lowPower: true, gpuScale: false, rated: false }),
    rung('h264_qsv', { lowPower: false, gpuScale: false, rated: false }),
    rung('h264_vaapi', { lowPower: false, gpuScale: true, rated: true }),
    rung('h264_vaapi', { lowPower: false, gpuScale: false, rated: true }),
    rung('h264_vaapi', { lowPower: false, gpuScale: false, rated: false }),
  ]
}

/**
 * Run one probe with ffmpeg. An encoder that is advertised but cannot open a session is worse than none, and so is one
 * that opens a session and then rejects the rate control -- which is exactly what happened here.
 */
function runProbe(args: string[], what = 'encoder probe failed'): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false
    const finish = (ok: boolean, why?: string) => {
      if (done) return
      done = true
      if (!ok && why) diag('encode', what, { why, encoder: args.includes('h264_qsv') ? 'h264_qsv' : args.includes('h264_vaapi') ? 'h264_vaapi' : 'libx264' })
      resolve(ok)
    }
    try {
      const p = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] })
      let err = ''
      p.stderr?.on('data', (d) => { err = (err + String(d)).slice(-400) })
      p.on('error', () => finish(false, 'ffmpeg missing'))
      p.on('exit', (code) => finish(code === 0, err.trim().split('\n').pop()))
      setTimeout(() => { p.kill('SIGKILL'); finish(false, 'timed out') }, 12_000).unref()
    } catch (e) {
      finish(false, String(e))
    }
  })
}

let caps: HwCaps | null = null
let chosen: Encoder | null | undefined

/**
 * The encoder to use: Quick Sync (low-power first), else VAAPI, else libx264. Tested once per process -- or again after
 * the admin changes the switch or presses Test, because the answer depends on the container's devices and is the same
 * for every job afterwards. Nothing here can fail a conversion: no /dev/dri, no working encoder, or hardware switched
 * off all end at libx264, which is the floor.
 */
export function pickEncoder(force = false): Promise<Encoder> {
  // Asked again while the first look is still going on: the same look is waited for. Answering "the CPU" meanwhile had a
  // conversion that started beside another one done the slow way on a box with a working GPU.
  if (picking) return picking
  if (chosen !== undefined && !force) return Promise.resolve(chosen ?? 'libx264')
  const look = findEncoder().then((found) => {
    if (picking === look) { caps = found; chosen = found?.encoder ?? null } // else the switch was changed meanwhile (resetEncoder)
    return found?.encoder ?? 'libx264'
  }).finally(() => { if (picking === look) picking = null })
  return (picking = look)
}
let picking: Promise<Encoder> | null = null

async function findEncoder(): Promise<HwCaps | null> {
  if (config.transcode.hardware && gpuPresent()) {
    for (const step of probePlan()) {
      if (!(await runProbe(step.args))) continue
      const decode = await probeDecode(step)
      const tonemap = await probeToneMap(step)
      diag('encode', `using hardware encoder ${step.encoder}`, { device: GPU_DEVICE, lowPower: step.lowPower, gpuScale: step.gpuScale, rated: step.rated, decode, tonemap })
      return { encoder: step.encoder, lowPower: step.lowPower, gpuScale: step.gpuScale, rated: step.rated, decode, tonemap }
    }
    hitch('encode', 'GPU is present but no hardware encoder opened a session; using the CPU', { device: GPU_DEVICE })
  } else if (config.transcode.hardware) {
    hitch('encode', 'no /dev/dri in this container, so transcoding is on the CPU', { hint: 'the app needs the GPU permission for /dev/dri' })
  }
  return null
}

/**
 * The ffmpeg args that prove the GPU decodes `sample` straight into the encode `step` chose, resize included: the same
 * builder a real conversion uses, with the decode turned on. Exported so a test can hold the shape still without a GPU.
 */
export function decodeProbeArgs(step: HwCaps, sample: string): string[] {
  const parts = hwEncodeParts(step.encoder, encodeShape(step.encoder, step), { capped: false, rate: '1000k', buf: '2000k', quality: 26, scale: { w: 320, h: 180 }, scaleExpr: 'scale=320:180', seg: 0, decode: true })
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', ...parts.inputArgs, '-i', sample, ...parts.filterArgs, ...parts.codecArgs, '-f', 'null', '-']
}

/**
 * Which source codecs the GPU decodes into the chosen encode (I3). Every conversion used to decode on the CPU, which on four
 * slow cores is most of the cost of a 1080p or 4K source. Nothing is assumed: a few frames of each codec are made on the CPU
 * (x264 is always here; x265 when ffmpeg has it), and each is decoded and encoded by exactly the chain a conversion would
 * use. A codec that fails, or a sample that cannot be made, simply stays on the CPU decoder.
 */
async function probeDecode(step: HwCaps): Promise<string[]> {
  const ok: string[] = []
  for (const [codec, lib] of [['h264', 'libx264'], ['hevc', 'libx265']] as const) {
    const sample = join(tmpdir(), `flix-decode-${codec}-${process.pid}.mkv`)
    try {
      const made = await runProbe(['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-frames:v', '24',
        '-c:v', lib, '-pix_fmt', 'yuv420p', '-y', sample], 'could not make a sample for the decoder probe')
      if (made && (await runProbe(decodeProbeArgs(step, sample), `the GPU did not decode ${codec}`))) ok.push(codec)
    } finally { rmSync(sample, { force: true }) }
  }
  return ok
}

/**
 * A few frames of HDR10 made on the CPU: HEVC Main 10 (yuv420p10le), BT.2020 primaries, the PQ transfer, and the mastering
 * display and light level metadata a real HDR10 file carries (Quick Sync's tone-map only acts on a frame that has them).
 * Exported so a test can hold the shape still.
 */
export function hdrSampleArgs(out: string): string[] {
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-frames:v', '12',
    '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le',
    '-x265-params', 'log-level=error:hdr10=1:repeat-headers=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400',
    '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc', '-y', out]
}

/**
 * The ffmpeg args that prove the GPU decodes an HDR10 sample, tone-maps it and encodes it: the same builder a real HDR
 * conversion uses, with the decode and the tone-map turned on, resize included. Exported so a test can hold it still.
 */
export function toneMapProbeArgs(step: HwCaps, sample: string): string[] {
  const parts = hwEncodeParts(step.encoder, encodeShape(step.encoder, step), { capped: false, rate: '1000k', buf: '2000k', quality: 26, scale: { w: 320, h: 180 }, scaleExpr: 'scale=320:180', seg: 0, decode: true, tonemap: true })
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', ...parts.inputArgs, '-i', sample, ...parts.filterArgs, ...parts.codecArgs, '-f', 'null', '-']
}

/**
 * Whether the GPU tone-maps HDR into the chosen encode (I3). An HDR source used to put the whole chain on the CPU: decode,
 * a float tone-map (zscale to linear light in 32-bit planar RGB) and only then the upload, which on four slow cores is far
 * below real time at 4K. Proved the same way as the decoder: an HDR10 sample is made on the CPU (libx265 10-bit, which
 * Debian's ffmpeg has) and put through exactly the chain a conversion would use. If ffmpeg cannot make the sample, the
 * filter is missing (vpp_qsv's tone-map came with FFmpeg 6), or the GPU refuses any step, HDR stays on the CPU path.
 */
async function probeToneMap(step: HwCaps): Promise<boolean> {
  const sample = join(tmpdir(), `flix-hdr10-${process.pid}.mkv`)
  try {
    if (!(await runProbe(hdrSampleArgs(sample), 'could not make an HDR sample for the tone-map probe'))) return false
    return await runProbe(toneMapProbeArgs(step, sample), 'the GPU did not tone-map HDR')
  } finally { rmSync(sample, { force: true }) }
}

/** Forget the answer: the switch changed, so the next conversion decides again. */
export function resetEncoder() {
  picking = null
  chosen = undefined
  caps = null
}

/**
 * A hardware encode passed its probe and then failed on a real file. Flix never fails a conversion over hardware: the
 * caller rebuilds its flags from here (they come back as libx264), retries the piece it was making, and every
 * conversion afterwards uses the CPU.
 */
export function demoteHardware(why: string) {
  if (chosen && chosen !== 'libx264') hitch('encode', 'a hardware encode failed on a real file, finishing on the CPU', { encoder: chosen, why: why.slice(0, 200) })
  chosen = 'libx264'
  caps = null
}

/** Files a hardware encode failed on in this process. */
const hwFailed = new Set<string>()
/** A GPU that fails this many different files is taken away from every file; fewer is a problem with those files. */
const HW_FAILS = 3
/**
 * A hardware encode failed on this file with an error that names the hardware. That file is converted on the CPU (the
 * caller asks videoEncode with `cpu`), and the GPU is kept for every other file: one odd file, a run that was stopped on
 * purpose or a raw input that gave up used to send every later conversion to the CPU until a restart (B94). Only when
 * several different files have failed is the hardware itself taken to be the problem.
 */
export function hardwareFailedOn(file: string, why: string) {
  hwFailed.add(file)
  hitch('encode', 'a hardware encode failed on this file, which finishes on the CPU', { file, failedFiles: hwFailed.size, why: why.trim().split('\n').slice(-2).join(' | ').slice(0, 200) })
  if (hwFailed.size >= HW_FAILS) { demoteHardware(`${hwFailed.size} files failed on the hardware encoder`); hwFailed.clear() }
}

/**
 * The filter chain for a hardware encoder. `scale` is the numeric target the GPU can be given; `scaleExpr` is the same
 * resize as ffmpeg's software expression, used when the GPU cannot scale -- or when a software-only filter has to be in
 * the chain, since a filter that wants system memory cannot run after hwupload.
 */
export function hwFilters(kind: 'h264_qsv' | 'h264_vaapi', gpuScale: boolean, scale: EncodeTarget | null, scaleExpr: string | undefined, filters: string[] = []): string[] {
  const software = [...(scaleExpr ? [scaleExpr] : []), ...filters]
  const onGpu = gpuScale && !!scale && filters.length === 0
  if (kind === 'h264_qsv') {
    return onGpu
      ? ['format=nv12', 'hwupload=extra_hw_frames=64', `vpp_qsv=w=${scale!.w}:h=${scale!.h}`]
      : [...software, 'format=nv12']
  }
  return onGpu
    ? ['format=nv12', 'hwupload', `scale_vaapi=w=${scale!.w}:h=${scale!.h}`]
    : [...software, 'format=nv12', 'hwupload']
}

/** Whether a chain uploads frames, which needs the device named before the input for Quick Sync. */
export const uploadsFrames = (chain: string[]) => chain.some((f) => f.startsWith('hwupload'))

/** What one hardware encode needs to know, whichever end of the ladder is asking (the probe, or a real conversion). */
export interface HwParams {
  capped: boolean
  rate: string
  buf: string
  quality: number
  /** The resize as pixels, for the GPU to do. `null` leaves it to the software expression. */
  scale: EncodeTarget | null
  /** The same resize as an ffmpeg expression, for the CPU chain. */
  scaleExpr: string | undefined
  /** Software-only filters. Their presence forces the CPU chain: they want system memory, which hwupload has left behind. */
  filters?: string[]
  /** Seconds between keyframes; 0 leaves the flag off (a probe wants none). */
  seg: number
  /** Decode the source on the GPU too, straight into the resize and the encoder (I3). Only with no software filter. */
  decode?: boolean
  /** And tone-map it from HDR10 to SDR BT.709 there (I3). Only with `decode`. */
  tonemap?: boolean
}

/**
 * ONE builder for a hardware encode's flags, used by the probe ladder and by every real conversion. The probe runs a
 * real tiny encode of exactly what it builds here, so what passed is what the conversion gets. Before this existed the
 * ladder and the conversion each had their own copy of the flags, and the copies disagreed.
 */
export function hwEncodeParts(kind: 'h264_qsv' | 'h264_vaapi', shape: HwShape, p: HwParams): { inputArgs: string[]; filterArgs: string[]; codecArgs: string[] } {
  const keyframes = p.seg > 0 ? ['-force_key_frames', `expr:gte(t,n_forced*${p.seg})`] : []
  const video = kind === 'h264_qsv'
    ? qsvCodecArgs({ lowPower: shape.lowPower, capped: p.capped, rate: p.rate, buf: p.buf, quality: p.quality })
    : vaapiCodecArgs({ rated: shape.rated, capped: p.capped, rate: p.rate, buf: p.buf, quality: p.quality })
  // Decoded on the GPU: the frames never come back to system memory, so the resize (or just the move to 8-bit NV12 the
  // encoder takes) is the GPU's filter too. A software filter (the tone-map) wants system memory, so it keeps the CPU path.
  if (p.decode && !(p.filters ?? []).length) {
    const size = p.scale ? `w=${p.scale.w}:h=${p.scale.h}:` : ''
    // Tone-mapped on the GPU (I3): Quick Sync's VPP does the resize, the move to 8-bit and the HDR10 tone-map in one pass;
    // VAAPI resizes first (keeping the 10-bit surface) and tone-maps to BT.709 NV12 after. The output is named BT.709 so
    // the player does not guess.
    const sdr = p.tonemap ? ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'] : []
    const vf = kind === 'h264_qsv'
      ? `vpp_qsv=${size}format=nv12${p.tonemap ? ':tonemap=1' : ''}`
      : p.tonemap
        ? `${p.scale ? `scale_vaapi=w=${p.scale.w}:h=${p.scale.h},` : ''}tonemap_vaapi=format=nv12:t=bt709:m=bt709:p=bt709`
        : `scale_vaapi=${size}format=nv12`
    return kind === 'h264_qsv'
      ? { inputArgs: ['-init_hw_device', 'qsv=qsv:hw', '-hwaccel', 'qsv', '-hwaccel_device', 'qsv', '-hwaccel_output_format', 'qsv'], filterArgs: ['-vf', vf], codecArgs: [...video, ...sdr, ...keyframes] }
      : { inputArgs: ['-hwaccel', 'vaapi', '-hwaccel_device', GPU_DEVICE, '-hwaccel_output_format', 'vaapi'], filterArgs: ['-vf', vf], codecArgs: [...video, ...sdr, ...keyframes] }
  }
  const chain = hwFilters(kind, shape.gpuScale, p.scale, p.scaleExpr, p.filters ?? [])
  return {
    // Quick Sync names the device before the input, and only when something is uploaded. VAAPI always names it.
    inputArgs: kind === 'h264_qsv'
      ? (uploadsFrames(chain) ? ['-init_hw_device', 'qsv=qsv:hw', '-filter_hw_device', 'qsv'] : [])
      : ['-vaapi_device', GPU_DEVICE],
    filterArgs: ['-vf', chain.join(',')],
    codecArgs: [...video, ...keyframes],
  }
}

/**
 * Only for a test: make the process believe the ladder chose this, so the args a REAL conversion builds can be held
 * against the rung that chose it without an ffmpeg, a GPU or a file. Never called by the app.
 */
export function useCapsForTest(encoder: Encoder, c: HwCaps | null) {
  chosen = encoder
  caps = c
}

/**
 * Quick Sync's video flags. Low-power mode has no ICQ at all, so the bitrate is named instead of a quality level; that is
 * the difference between "parameters not supported by the QSV runtime" and a working encode. And low-power has to be ASKED
 * FOR: the flags below are the ones the VDEnc session was probed with, and leaving -low_power off while keeping the
 * low-power probe's GPU-scaled filter chain is what made 0.3.100 fail every real file with "Current resolution is
 * unsupported" / "pixel format is unsupported".
 */
export function qsvCodecArgs(o: { lowPower: boolean; capped: boolean; rate: string; buf: string; quality: number }): string[] {
  const rate = ['-b:v', o.rate, '-maxrate', o.rate, '-bufsize', o.buf]
  return ['-c:v', 'h264_qsv', ...(o.lowPower ? ['-low_power', '1'] : []), '-preset', 'veryfast', '-look_ahead', '0',
    // The segment muxer can only cut on an IDR, and Quick Sync's -force_key_frames frames are not IDR unless this is set:
    // without it a 20 s piece came out as TWO segments of 10.7 s and 9.3 s instead of five of 4 s, which is the whole
    // point of the forced keyframes and of SEG = 4 in transcode.ts.
    '-forced_idr', '1',
    ...(o.lowPower || o.capped ? rate : ['-global_quality', String(o.quality)]),
    '-profile:v', 'high', '-pix_fmt', 'nv12']
}

/** VAAPI's video flags: a fixed quantiser, or a bitrate target when the firmware takes one and the cut is capped. */
export function vaapiCodecArgs(o: { rated: boolean; capped: boolean; rate: string; buf: string; quality: number }): string[] {
  const rate = ['-rc_mode', 'VBR', '-b:v', o.rate, '-maxrate', o.rate, '-bufsize', o.buf]
  return ['-c:v', 'h264_vaapi', ...(o.capped ? (o.rated ? rate : ['-qp', String(o.quality + 3)]) : ['-qp', String(o.quality)]), '-profile:v', 'high']
}

export interface VideoEncode {
  encoder: Encoder
  profile: ProfileName
  /** Flags that must come before `-i` (the device, when frames are uploaded). */
  inputArgs: string[]
  /** `-vf` when there is a filter chain. */
  filterArgs: string[]
  /** The video codec flags. */
  codecArgs: string[]
  /** The source is decoded on the GPU (I3). */
  hwDecode?: boolean
  /** And its HDR is tone-mapped there, not by the CPU's float tone-map (I3). */
  gpuToneMap?: boolean
}

/**
 * An HDR source that has to come out as SDR. `cpu` is the software tone-map (null when this ffmpeg has none, in which case
 * the CPU path passes HDR through as before). The GPU's tone-map is used instead only where the startup probe proved it,
 * for the kind of source the probe used: HEVC, 10-bit 4:2:0, PQ. HLG and anything else keep the CPU path exactly.
 */
export interface ToneMap { kind: 'pq' | 'hlg'; cpu: string | null }

/** The 10-bit 4:2:0 layouts the tone-map probe's sample is decoded as. */
const TEN_BIT_420 = new Set(['yuv420p10le', 'p010le'])

/**
 * The video side of an encode: the GPU when there is one, otherwise x264 at the current profile, threaded so two jobs at
 * once do not each try to use all four cores and fight. `scale` is the resize as pixels, so the GPU can do it, and
 * `scaleExpr` the same resize as an ffmpeg expression, so software can. `capped` is a smaller cut for a slow connection:
 * its point is the bitrate, so the GPU is held to the profile's rate for that size instead of a quality level (x264 is
 * capped either way).
 */
export async function videoEncode(height: number | undefined, _fps: number | undefined, opts: { capped?: boolean; scale?: EncodeTarget | null; scaleExpr?: string; filters?: string[]; codec?: string; pixFmt?: string; cpu?: boolean; toneMap?: ToneMap } = {}, seg = 4): Promise<VideoEncode> {
  const h = bucket(height)
  // The software chain an HDR source gets anywhere the GPU's tone-map is not used: the CPU tone-map first, as it always was.
  const swFilters = [...(opts.toneMap?.cpu ? [opts.toneMap.cpu] : []), ...(opts.filters ?? [])]
  // `cpu`: this file failed on the hardware encoder, so it alone goes to x264 (see hardwareFailedOn).
  const encoder = opts.cpu ? 'libx264' : await pickEncoder()
  const profile = profileName()
  const rate = PROFILES[profile].rate[h], buf = PROFILES[profile].buf[h]
  const q = PROFILES[profile].crf[h] + 1
  if (encoder === 'h264_qsv' || encoder === 'h264_vaapi') {
    // The shape is what the probe chose, narrowed to what that session can actually be handed. A rung that proved a GPU
    // resize without the low-power session it needs is not a rung at all, so the resize goes to the CPU and says so.
    const shape = encodeShape(encoder, { lowPower: caps?.lowPower ?? false, gpuScale: caps?.gpuScale ?? false, rated: caps?.rated ?? false })
    if (caps?.gpuScale && !shape.gpuScale) hitch('encode', 'the resize is on the CPU: the GPU resize needs the low-power session, which this encoder did not prove', { encoder, lowPower: shape.lowPower })
    // Decoded on the GPU only where the startup probe proved this codec, in the plain 8-bit 4:2:0 layout the probe used, and
    // with no software filter in the chain. Anything else is decoded on the CPU exactly as before.
    // An HDR source is tone-mapped on the GPU only where the probe proved it, for the source the probe used (HEVC, 10-bit
    // 4:2:0, PQ), and with no other software filter: then decode, resize, tone-map and encode all stay on the device.
    const gpuToneMap = !!opts.toneMap && opts.toneMap.kind === 'pq' && !!caps?.tonemap && opts.codec === 'hevc' && TEN_BIT_420.has(opts.pixFmt ?? '') && !(opts.filters ?? []).length
    if (gpuToneMap) {
      return {
        encoder, profile, hwDecode: true, gpuToneMap: true,
        ...hwEncodeParts(encoder, shape, { capped: !!opts.capped, rate, buf, quality: q, scale: opts.scale ?? null, scaleExpr: opts.scaleExpr, filters: [], seg, decode: true, tonemap: true }),
      }
    }
    const hwDecode = !!opts.codec && !!caps?.decode?.includes(opts.codec) && (!opts.pixFmt || opts.pixFmt === 'yuv420p') && !swFilters.length
    return {
      encoder, profile, ...(hwDecode ? { hwDecode } : {}),
      ...hwEncodeParts(encoder, shape, { capped: !!opts.capped, rate, buf, quality: q, scale: opts.scale ?? null, scaleExpr: opts.scaleExpr, filters: swFilters, seg, decode: hwDecode }),
    }
  }
  const P = PROFILES[profile]
  // One core left for the server, qBittorrent and the stream itself.
  const threads = Math.max(1, Math.min(4, cpus().length - Math.max(1, config.transcode.maxJobs - 1)))
  const filters = [...(opts.scaleExpr ? [opts.scaleExpr] : []), ...swFilters]
  return {
    encoder, profile, inputArgs: [],
    filterArgs: filters.length ? ['-vf', filters.join(',')] : [],
    codecArgs: ['-c:v', 'libx264', '-preset', P.x264, '-crf', String(P.crf[h]), '-maxrate', P.rate[h], '-bufsize', P.buf[h],
      '-profile:v', 'high', '-level', h === 1080 ? '4.1' : '4.0', '-pix_fmt', 'yuv420p', '-sc_threshold', '0',
      '-threads', String(threads), ...(seg > 0 ? ['-force_key_frames', `expr:gte(t,n_forced*${seg})`] : [])],
  }
}

/** The least video a run must have made for its timing to say anything about the encoder's speed. */
export const PACE_MIN_MS = 30_000

/**
 * One encode took this long for this much video. If it could not keep up and there is a cheaper rung, take it
 * for the rest of the process (the saved setting is untouched), so the next job is not queued behind the same
 * mistake. Called by the transcode path with real timings, never on a guess.
 */
export function notePace(label: string, tookMs: number, videoMs: number, encoder?: Encoder) {
  // A run of a piece or two is mostly ffmpeg starting up, not encoding: it says nothing about the encoder's speed (B45).
  if (videoMs < PACE_MIN_MS || tookMs <= 0) return
  const speed = videoMs / tookMs
  if (speed >= 1.1) return
  const from = profileName()
  const to = CHEAPER[from]
  hitch('encode', `encode fell behind real time (${speed.toFixed(2)}x)`, { label, profile: from, tookMs, videoMs, encoder: encoder ?? null })
  // On the GPU the profile only sets the bitrate, so a cheaper one costs picture quality and buys no speed at all (B45).
  if (!to || (encoder && encoder !== 'libx264')) return
  runtimeProfile = to
  diag('encode', `stepped the encoder down from ${from} to ${to}`, { label, speed: Number(speed.toFixed(2)) })
}

/** What the Settings page and the diag endpoint show: what is actually being used, how, and why. */
export async function encoderInfo() {
  const encoder = await pickEncoder()
  const rateControl = encoder === 'libx264' ? 'crf' : caps?.lowPower ? 'bitrate (low-power Quick Sync has no ICQ)' : encoder === 'h264_vaapi' ? (caps?.rated ? 'vbr' : 'fixed quantiser') : 'icq'
  return {
    encoder,
    hardware: encoder !== 'libx264',
    hardwareAllowed: config.transcode.hardware,
    gpuDevice: gpuPresent() ? GPU_DEVICE : null,
    /** Whether the resize is being done by the GPU, which is where most of the saving is on this box. */
    gpuScale: !!caps?.gpuScale,
    lowPower: !!caps?.lowPower,
    /** The source codecs decoded on the GPU (I3). */
    hwDecode: caps?.decode ?? [],
    /** HDR10 is tone-mapped on the GPU, proved at startup (I3). */
    hdrToneMap: !!caps?.tonemap,
    rateControl,
    profile: profileName(),
    savedProfile: config.transcode.profile,
    steppedDown: runtimeProfile !== null,
    maxJobs: config.transcode.maxJobs,
    cores: cpus().length,
    /** Measure again (the admin pressed Test): the answer can change when compose gains /dev/dri. */
    retest: async () => { runtimeProfile = null; resetEncoder(); return { encoder: await pickEncoder(true) } },
  }
}

/** The same, without the functions, for a JSON response. */
export async function encoderStatus() {
  const e = await encoderInfo()
  const { retest: _retest, ...rest } = e
  void _retest
  return rest
}
