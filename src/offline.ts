import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { config } from './config.ts'
import { AUDIO_LEVEL, canToneMap, MP4_CARRY, TONEMAP, type Probe } from './transcode.ts'

/**
 * A single MP4 of an episode, no bigger than 1080p, for saving on a device to watch without a connection.
 * A file that is already H.264/AAC in an MP4 is sent as it is; anything else (MKV, HEVC, AC3, 4K) is converted once and kept
 * for a while in Flix's own data folder (never in Downloads), so a second device or a retry doesn't convert it again.
 */
export type OfflineState = { state: 'working'; progress: number; started?: boolean } | { state: 'ready'; path: string; size: number; type: string } | { state: 'error'; message: string }

interface Job { proc: ChildProcess; progress: number; error?: string; out: string; last: number }
const jobs = new Map<string, Job>()
const root = () => join(config.dataDir, 'offline')
const KEEP_MS = 2 * 3600_000
/**
 * Conversions running at once. Saving a season to a phone asked for every episode together, and each started its own
 * ffmpeg (a full encode when the picture cannot be copied) on a box that is also serving playback. The rest wait their turn:
 * the device keeps asking, and an ask that finds a free place starts its copy.
 */
const MAX_RUNNING = 2
/** A conversion nobody has asked about for this long is stopped: the device gave up on it (it asks every few seconds while it waits). */
const IDLE_MS = 5 * 60_000
const outFor = (t: number, f: number) => join(root(), `${t}-${f}.mp4`)

export function isPlainMp4(p: Probe) {
  return p.direct && /mp4/.test(p.container ?? '') && p.videoCodec === 'h264' && (!p.audioCodec || p.audioCodec === 'aac')
}

/** The finished single-file copy for this episode, if one is already on disk. A frame is far cheaper to cut from it. */
export function offlineReadyPath(t: number, f: number): string | null {
  const out = outFor(t, f)
  return existsSync(out) ? out : null
}

/** Where the finished copy is, or the state of making it. `source` is the downloaded video file on disk. */
export async function offlineCopy(t: number, f: number, p: Probe, source: string): Promise<OfflineState> {
  if (isPlainMp4(p)) return { state: 'ready', path: source, size: statSync(source).size, type: 'video/mp4' }
  const tone = p.hdr && (await canToneMap()) // waited for before looking at the jobs, so two people asking together share one
  const out = outFor(t, f), key = `${t}:${f}`
  const j = jobs.get(key)
  if (j) {
    j.last = Date.now()
    return j.error ? { state: 'error', message: j.error } : { state: 'working', progress: j.progress }
  }
  if (existsSync(out)) { touch(out); return { state: 'ready', path: out, size: statSync(out).size, type: 'video/mp4' } }
  stopIdle()
  if ([...jobs.values()].filter((x) => !x.error).length >= MAX_RUNNING) return { state: 'working', progress: 0 } // queued: asked again shortly
  mkdirSync(root(), { recursive: true })
  // A codec MP4 can carry is copied. Anything else is converted, on the CPU: only copies that play as they are get
  // downloaded in the first place, so this is rare, and when it is needed it simply happens.
  const copies = p.copyVideo || (config.transcode.mode === 'off' && MP4_CARRY.has(String(p.videoCodec ?? '')))
  const filters = [...((p.height ?? 0) > 1080 ? ['scale=-2:1080'] : []), ...(tone ? [TONEMAP] : [])]
  const part = out + '.part.mp4'
  rmSync(part, { force: true })
  const args = ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-i', source, '-map', '0:v:0', '-map', '0:a:0?', '-sn',
    ...(copies
      ? ['-c:v', 'copy', ...(/hevc|h265/i.test(String(p.videoCodec ?? '')) ? ['-tag:v', 'hvc1'] : []),
        // An HDR picture is copied, never converted, so its colour has to be named on the container or the TV shows it grey.
        ...(p.hdr ? ['-color_primaries', 'bt2020', '-color_trc', p.hdrKind === 'hlg' ? 'arib-std-b67' : 'smpte2084', '-colorspace', 'bt2020nc'] : [])]
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', ...(filters.length ? ['-vf', filters.join(',')] : [])]),
    ...AUDIO_LEVEL, '-c:a', 'aac', '-ac', '2', '-b:a', '160k', '-movflags', '+faststart', '-f', 'mp4', part]
  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const job: Job = { proc, progress: 0, out, last: Date.now() }
  jobs.set(key, job)
  let buf = ''
  proc.stdout!.on('data', (d) => {
    buf += d
    const m = [...buf.matchAll(/out_time_us=(\d+)/g)].pop()
    buf = buf.slice(-200)
    if (m && p.duration) job.progress = Math.min(0.99, Number(m[1]) / 1e6 / p.duration)
  })
  let err = ''
  proc.stderr!.on('data', (d) => { err = (err + d).slice(-500) })
  const failed = (why: string) => { job.error ??= `ffmpeg failed: ${why}`; setTimeout(() => { if (jobs.get(key) === job) jobs.delete(key) }, 60_000).unref() }
  proc.on('error', (e) => failed(e.message))
  proc.on('exit', (code) => {
    if (jobs.get(key) !== job) return // stopped, because its download was removed: a newer copy of it may be under way
    if (code === 0 && existsSync(part)) { renameSync(part, out); jobs.delete(key) } else { rmSync(part, { force: true }); failed(err.trim() || String(code)) }
  })
  return { state: 'working', progress: 0, started: true }
}

/** Stop conversions no device has asked about lately, so they free their place (and the CPU) for one somebody is waiting on. */
export function stopIdle(at = Date.now()) {
  for (const [k, j] of jobs) if (!j.error && at - j.last > IDLE_MS) { j.proc.kill('SIGKILL'); jobs.delete(k); rmSync(j.out + '.part.mp4', { force: true }) }
}

function touch(path: string) { const t = new Date(); try { utimesSync(path, t, t) } catch { /* gone */ } }

/** Converted copies nobody has asked for lately are removed; they are cheap to make again. */
export function sweepOffline() {
  if (!existsSync(root())) return
  for (const n of readdirSync(root())) {
    const p = join(root(), n)
    try { if (Date.now() - statSync(p).mtimeMs > KEEP_MS && ![...jobs.values()].some((j) => j.out === p || j.out + '.part.mp4' === p)) rmSync(p, { force: true }) } catch { /* gone */ }
  }
}
export function startOfflineSweeper() {
  rmSync(root(), { recursive: true, force: true })
  setInterval(sweepOffline, 15 * 60_000).unref()
  setInterval(() => stopIdle(), 60_000).unref()
}
/**
 * Stop the device-save conversions reading this torrent's files. `files` names the files that are going, when it is not the
 * whole torrent: trimming a pack's watched episodes used to stop the save of every episode in it, including ones a phone was
 * still saving to watch next (I15).
 */
export function stopOfflineFor(t: number, files?: number[]) {
  for (const [k, j] of jobs) {
    const [jt, jf] = k.split(':').map(Number)
    if (jt !== t || (files && !files.includes(jf))) continue
    j.proc.kill('SIGKILL'); jobs.delete(k); rmSync(j.out + '.part.mp4', { force: true })
  }
}
